#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { addIndex, loadConfig, selectIndex, selectScope, configCandidates, duplicateCaveats, expandPath, type Config } from "./config.js";
import { getAdapter, clearAdapterCache, detectAdapter, requireCapability, resolveRoots } from "./adapters/registry.js";
import { acrossScope, acrossScopeAsync } from "./adapters/scope.js";
import type { EdgeKind, ResolutionEdge } from "./adapters/types.js";
import { existsSync } from "node:fs";
import { NoteStore, type RootsLookup } from "./notes/store.js";
import { openFunctions } from "./notes/functions.js";
import { functionRepos, noteWrite, noteSearch, noteGet, noteSupersede, noteQuery, noteSchemas } from "./notes/tools.js";
import { NOTE_SCHEMAS } from "./notes/schemas.js";
import { booleanArg, callGraphArg, countArg, stringArg } from "./args.js";
import { COMPARATORS } from "./notes/query.js";
import { openStore } from "../scripts/plan-store.mjs";
import {
  planAddTask, planClose, planCreate, planList, planResolveTask, planSelect, planStatus, planUpdateTask,
} from "./plans/tools.js";

const SCOPE_ARG = {
  scope: {
    type: "array",
    items: { type: "string" },
    minItems: 1,
    description: "Project names to search, in order; every root of each project is searched. Omit to use defaultIndex, or the only enabled project.",
  },
} as const;

/** Declared on every plan_* tool so the hook's stamp passes argument checking. Never set it yourself. */
const STAMP_ARG = {
  _stackmap: {
    type: "object",
    description: "Caller identity, set by the stackmap plan-identity hook on every call. Do not set it; any value you pass is replaced.",
  },
} as const;

const DELIVERABLE_ARG = {
  type: "object",
  description:
    'What closing the plan produces: {"kind": "in-place"} for changes in the working copy; {"kind": "document", "path": "<absolute path>"} for a file for the user; ' +
    '{"kind": "branch", "repo": "<absolute repo path>", "base": "<ref the work starts from>", "branch": "<name>" | null} for a feature branch. Checked when the plan closes.',
} as const;

const PLAN_TOOLS = [
  {
    name: "plan_status",
    description:
      "This session's plans: the active plan with its open tasks, the parent plans above it (each with the task it resumes at), open child plans, and plans that are paused, delivered, or drafts. " +
      "With 'id', instead returns that one plan's full record with its parent plans. The edit tools answer with ids and progress only; call this for the task text.",
    inputSchema: {
      type: "object",
      properties: {
        ...STAMP_ARG,
        id: { type: "string", description: "A plan id: return its full record instead of the session overview." },
        source_text: { type: "boolean", description: "With 'id': include the markdown an imported plan came from (default false; its length is always given)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "plan_create",
    description:
      "Create a plan and make it this session's active plan. With no active plan this creates a root plan. With one, pass 'from_task' to open a child: " +
      "the active plan is paused at that task and becomes active again when the child closes. Refused when a plan is active and 'from_task' is missing. " +
      "With 'plan_mode', imports an approved plan-mode plan once: its unchecked top-level checklist items become the tasks, and the plan file is not read again. " +
      "Returns the new plan's id and task ids; an import's tasks are listed with their first line.",
    inputSchema: {
      type: "object",
      properties: {
        ...STAMP_ARG,
        title: { type: "string", description: "What the plan delivers." },
        deliverable: DELIVERABLE_ARG,
        tasks: { type: "array", items: { type: "string" }, description: "Steps, in order. More can be added with plan_add_task. Not with plan_mode." },
        plan_mode: {
          type: "object",
          description:
            'Import an approved plan-mode plan: {"plan_file": "<absolute path>", "sha256": "<hex>"}, as given by the stackmap plan-mode-import hook. ' +
            "Refused if the file's sha256 has changed since approval, if it has no unchecked top-level checklist item, or with 'tasks'.",
        },
        projects: { type: "array", items: { type: "string" }, description: "stackmap project names the plan touches." },
        from_task: { type: "string", description: "Opens a child of the active plan: its task (e.g. t3) to resume at when the child closes. Refused when the session has no active plan." },
      },
      required: ["title", "deliverable"],
      additionalProperties: false,
    },
  },
  {
    name: "plan_select",
    description:
      "Make a plan this session's active plan; the currently active one is paused. A plan owned by another session moves here only with take_over: true, and then its whole open tree (parents and children) moves with it. Returns the plan's open tasks with their text.",
    inputSchema: {
      type: "object",
      properties: {
        ...STAMP_ARG,
        id: { type: "string" },
        take_over: { type: "boolean", description: "Take ownership from another session (default false)." },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "plan_list",
    description: "List plans, newest state per file, sorted by id. Closed plans are left out unless 'status' names closed. Unreadable plan files are listed in 'malformedFiles'.",
    inputSchema: {
      type: "object",
      properties: {
        ...STAMP_ARG,
        status: { type: "array", items: { type: "string", enum: ["draft", "active", "paused", "delivered", "closed"] } },
        project: { type: "string", description: "Only plans that list this project." },
        owner: { type: "string", description: 'A session id, or "me" for this session.' },
        under: { type: "string", description: "Only plans below this plan id (children, grandchildren, …)." },
        limit: { type: "number", description: "Max plans (default 50)." },
        offset: { type: "number", description: "Plans to skip, for paging (default 0)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "plan_add_task",
    description: "Add tasks to a plan you own, at the end or after a given task. Returns the new task ids and the plan's progress.",
    inputSchema: {
      type: "object",
      properties: {
        ...STAMP_ARG,
        id: { type: "string", description: "Plan id." },
        tasks: { type: "array", items: { type: "string" }, minItems: 1 },
        after: { type: "string", description: "Insert after this task id; default is the end." },
      },
      required: ["id", "tasks"],
      additionalProperties: false,
    },
  },
  {
    name: "plan_update_task",
    description:
      "Change a task's text, or move it between todo, doing, and done. Done needs 'evidence' (a test run, a commit sha, a file). " +
      "Final states other than done (not_needed, wont_deliver, already_done) go through plan_resolve_task, and only after the user says so. " +
      "Returns the task's new state and the plan's progress (final count, doing, next todo), by id.",
    inputSchema: {
      type: "object",
      properties: {
        ...STAMP_ARG,
        id: { type: "string", description: "Plan id." },
        task: { type: "string", description: "Task id, e.g. t2." },
        text: { type: "string" },
        state: { type: "string", enum: ["todo", "doing", "done"] },
        evidence: { type: "string", description: "Required with state done." },
      },
      required: ["id", "task"],
      additionalProperties: false,
    },
  },
  {
    name: "plan_resolve_task",
    description:
      "Mark tasks not_needed, wont_deliver, or already_done. Only after discussing it with the user and the user explicitly saying so: " +
      "'user_quote' must be words the user typed in chat this session, copied exactly, and is checked against the transcript: pasted text and question-dialog answers don't count. The user is also asked to approve every call. Never call this on your own initiative.",
    inputSchema: {
      type: "object",
      properties: {
        ...STAMP_ARG,
        id: { type: "string", description: "Plan id." },
        tasks: { type: "array", items: { type: "string" }, minItems: 1, description: "Task ids; all get the same state and reason." },
        state: { type: "string", enum: ["not_needed", "wont_deliver", "already_done"] },
        reason: { type: "string", description: "Why, in a sentence." },
        user_quote: { type: "string", description: "The user's words authorizing this, copied exactly from a message they typed." },
      },
      required: ["id", "tasks", "state", "reason", "user_quote"],
      additionalProperties: false,
    },
    _meta: { "anthropic/requiresUserInteraction": true },
  },
  {
    name: "plan_close",
    description:
      "Close a plan. Refused while any task isn't final, any child plan is open, or the deliverable doesn't exist. When a child plan closes, its parent becomes active again at the task it was paused on.",
    inputSchema: {
      type: "object",
      properties: {
        ...STAMP_ARG,
        id: { type: "string" },
        summary: { type: "string", description: "What the plan delivered." },
      },
      required: ["id", "summary"],
      additionalProperties: false,
    },
  },
] as const;

const TOOLS = [
  ...PLAN_TOOLS,
  {
    name: "stackmap_indexes",
    description:
      "List the configured projects, their roots, their detected stack, and structure counts, plus any config entries that were not loaded. Use this first when unsure which project to query.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "stackmap_add_index",
    description:
      "Add a project to the stackmap config file (created if none exists). Refuses a name already used by any entry. Other config sections are kept as written.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Unique project name." },
        root: { type: "string", description: "The project's main root directory. `~` is expanded." },
        include: { type: "array", items: { type: "string" }, description: "Directories to scan, relative to each root. Adapter defaults when omitted." },
        exclude: { type: "array", items: { type: "string" }, description: "Directory names (or root-relative paths with a /) never scanned." },
        aliases: {
          type: "array",
          items: {
            type: "object",
            properties: { path: { type: "string" }, include: { type: "array", items: { type: "string" } }, exclude: { type: "array", items: { type: "string" } } },
            required: ["path"],
            additionalProperties: false,
          },
          description: "Extra roots of the same project; without their own include/exclude they inherit the project's.",
        },
      },
      required: ["name", "root"],
      additionalProperties: false,
    },
  },
  {
    name: "stackmap_resolve",
    description:
      "Resolve a class/interface name to its files and every edge stackmap has for it, per project in scope, kept in separate fields because they are different kinds of evidence: " +
      "`implementedBy`/`implements` are container bindings only — bind/singleton/scoped/instance calls, a service provider's `$bindings`/`$singletons`, and #[Bind]/#[BindWhen]/#[Singleton]/#[Scoped] attributes — each with a `lifetime` (bind, singleton, scoped) and, for #[Bind], any `environments`; " +
      "`subtypes`/`supertypes` are PHP `extends`/`implements` declarations; " +
      "`injections`/`injectedInto` are contextual overrides: when()->needs()->give() chains and #[Give]/contextual attributes (#[Config], #[Tag], …) on constructor parameters; " +
      "`extensions` are extend() decorators applied when this abstract resolves; `tags` are the container tags a tag() call puts this symbol in. Every file carries the root it belongs to. " +
      "Read `caveats` before treating any empty list as 'nothing does this' — runtime-computed binding sites and unscanned directories are reported there.",
    inputSchema: {
      type: "object",
      properties: {
        ...SCOPE_ARG,
        symbol: { type: "string", description: "Class or interface name, fully qualified (e.g. App\\\\Contracts\\\\FooContract)." },
      },
      required: ["symbol"],
      additionalProperties: false,
    },
  },
  {
    name: "stackmap_bindings",
    description:
      "Return the resolution table as abstract -> concrete -> root/declaringFile:line, across every project in scope, each edge tagged with its project. Defaults to the container binding table: global bindings " +
      "(container calls, provider `$bindings`/`$singletons`, #[Bind]/#[BindWhen]/#[Singleton]/#[Scoped]; each with a `lifetime`, and `environments` for #[Bind]) plus " +
      "contextual overrides (when()->needs()->give() and #[Give]/contextual constructor-parameter attributes, which carry a `context` — the class being resolved; a tag given carries `tagMembers`) plus " +
      "extend() decorators (kind 'extension', concrete null). " +
      "Pass kind='declaration' for PHP extends/implements edges, kind='contextual' to answer 'what gets injected into X', or kind='extension' for decorators. " +
      "Edges with `computedAbstract: true` are sites whose abstract is decided at runtime; `inferredFrom` marks an edge derived from an iterated const rather than written literally. " +
      "`caveats` gives each project's counts of sites read but not turned into edges; stackmap_resolve on a class names the ones in it.",
    inputSchema: {
      type: "object",
      properties: {
        ...SCOPE_ARG,
        kind: {
          type: "string",
          enum: ["bindings", "container", "contextual", "extension", "declaration", "all"],
          description: "Which edge kinds to return. Default 'bindings' = container + contextual + extension.",
        },
        filter: { type: "string", description: "Case-insensitive substring matched against abstract, concrete, context, and declaring file." },
        limit: { type: "number", description: "Max rows to return (default 100)." },
        offset: { type: "number", description: "Rows to skip in the joined list, for paging (default 0)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "stackmap_get_function",
    description:
      "A compiled function from a Ghidra project's export: its signature, plate comment, decompiled pseudocode, callers, callees, data references, and optionally its disassembly with each instruction's comments (pre, eol, post, repeatable, marked by kind). " +
      "`comments_outside_disassembly` counts comments at instructions the returned disassembly doesn't reach, and `other_comments` lists ones at addresses that are no instruction (a jump table). A repeatable comment is shown only at its own address; set related_comments to also get the comments at the data and functions this one references. " +
      "`hash` identifies the function's code without where it is: it survives a relink or a move, and changes with an instruction, register or constant (null when the export has no instructions for it). Every answer names the program and the root it came from. A function whose pseudocode is absent says why (the export records each decompile failure and timeout), and an export whose Ghidra project has been saved since is answered with a stale caveat — never silently. " +
      "To trace how code is reached, pass `callgraph`: each match is then only its name, entry and a tree of the functions it calls or is called by, without pseudocode (`details: true` adds the rest back). A node has a marker only where one applies: `seen` (already in the tree, expanded there), `thunk`, `external` (imported; the export has no name for it), `no_function` (the call goes where Ghidra has no function), `not_shown` (how many direct callees or callers depth or max_nodes kept out), and counts of what can't be followed: `computed_calls_unresolved` and `jumps_to_functions` for callees, `calls_outside_functions` and `other_references` for callers. `cut` is there when max_nodes cut the tree. " +
      "stackmap does not run Ghidra: the export is written by ghidra_scripts/StackmapExport.java, run by whoever owns the project.",
    inputSchema: {
      type: "object",
      properties: {
        ...SCOPE_ARG,
        name: { type: "string", description: "Function name. An exact match ranks first, then names containing it (Ghidra names carry namespaces and templates)." },
        address: { type: "string", description: "Entry address, or any address inside the body, as hex (0x401080). Pass this or 'name', not both." },
        limit: { type: "number", description: "Max functions per project: default 5, each with its pseudocode, or 1 with callgraph, each with its own tree. `total` counts every match." },
        disassembly: { type: "number", description: "Instructions of the body to include, from the entry, each with its comments (default 0 = none)." },
        related_comments: { type: "boolean", description: "Also return the comments (repeatable ones included) at the data and functions this function references, each with its address and kind (default false)." },
        callgraph: {
          type: "object",
          description: "Return the tree of calls from (callees) or to (callers) each matched function, nearest functions first.",
          properties: {
            direction: { type: "string", enum: ["callees", "callers"] },
            depth: { type: "integer", minimum: 1, description: "How many calls to follow from the matched function. Passing through a thunk takes one." },
            max_nodes: { type: "integer", minimum: 1, description: "Most nodes in one match's tree, the matched function and `seen` repeats included (default 100). The deepest are dropped first, and `cut` says how many functions were left out." },
          },
          required: ["direction", "depth"],
          additionalProperties: false,
        },
        details: { type: "boolean", description: "With callgraph: also return each matched function's details (pseudocode, signature, callers, …), as without callgraph (default false). Needed for disassembly and related_comments." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "stackmap_get_type",
    description:
      "A type's memory layout from a Ghidra project's export: size, alignment, packing, and fields with their offsets, sizes, and bitfield positions. Nested by-value members carry their own layout. " +
      "An enum returns its `values` (name, value as a decimal string, comment), and a typedef its `base_type` with that type's layout. " +
      "An anonymous member has no name, is marked `anonymous`, and holds its members in `layout` at offsets relative to the containing type. " +
      "A program with no imported debug info (no PDB or DWARF) says so rather than returning an empty layout.",
    inputSchema: {
      type: "object",
      properties: {
        ...SCOPE_ARG,
        name: { type: "string", description: "Type name. An exact match ranks first, then names containing it. Pass this or 'path'." },
        path: { type: "string", description: "Full type path as the export records it, e.g. /program.pdb/Header." },
        limit: { type: "number", description: "Max types per project (default 5)." },
        depth: { type: "number", description: "How many levels of nested by-value members to expand (default 1)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "stackmap_get_data",
    description:
      "A data label or global from a Ghidra project's export: its type, size, value, comments, and references. " +
      "The value is Ghidra's own rendering (numbers, strings, pointers as the labels they point at; a struct or array as its components), cut at max_bytes of UTF-8, and `value_cut` gives the full size whenever it is cut. " +
      "`references.to` and `references.from` are every reference in the export to or from the item, data to data included: Ghidra's references, and pointer words from stackmap's string-pointer scan (`via` says which). " +
      "A label on bytes Ghidra hasn't typed has type null and no size or value; `inside` names the defined item that contains it, if any. " +
      "A name or address that matches nothing says what the data section leaves out (labels on code, external symbols, unlabeled data).",
    inputSchema: {
      type: "object",
      properties: {
        ...SCOPE_ARG,
        name: { type: "string", description: "Label or global name, with its namespace if it has one. An exact match ranks first, then names containing it. Pass this or 'address', not both." },
        address: { type: "string", description: "The label's address, or any address inside a typed data item, as hex (0x403000)." },
        max_bytes: { type: "number", description: "Most bytes of the value's rendering to return (default 256)." },
        related_comments: { type: "boolean", description: "Also return the comments at what this data references and what references it, each with its address and kind (default false)." },
        limit: { type: "number", description: "Max data items per project (default 5)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "stackmap_xref",
    description:
      "Find where a constant or a string is used, with the surrounding disassembly or source lines. Each project in scope answers in its own terms: " +
      "a Ghidra project from its export's instruction operands, strings and pointers; a PHP project from the string and number literals written in the source it scans (with file, line and column). " +
      "A string is matched exactly first, then as a case-insensitive substring, and is reached three ways: a reference to it, a data word holding its address (one pointer hop, which is how PPC64 reaches a string with no direct reference), and a reference to that word. " +
      "A constant is matched against instruction operands, in decimal or hex, including a negative value's two's complement. " +
      "In PHP, a literal in a comment is not a use, heredoc bodies and backtick strings are stepped over and counted, and a hit inside an interpolated string says so. " +
      "Byte-pattern search is not offered: an export carries instructions, strings, pointers and types, not raw memory (user decision). " +
      "The caveats state each search's blind spots.",
    inputSchema: {
      type: "object",
      properties: {
        ...SCOPE_ARG,
        constant: { type: "string", description: "A number in decimal (416) or hex (0x1a0); the same value is found however each project writes it. Pass this or 'string', not both." },
        string: { type: "string", description: "Text to look for: an exact match first, then any string containing it, case-insensitively." },
        limit: { type: "number", description: "Max hits per project (default 50)." },
        context: { type: "number", description: "Instructions or source lines of context on each side of a hit (default 2)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "note_write",
    description:
      "Record a durable cross-session conclusion. Stamps the content hash of every file, and the code hash of every compiled function, the conclusion is about, so a later search can report whether the code has changed underneath it. Use this instead of leaving a finding only in the current conversation.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short statement of the conclusion." },
        body: { type: "string", description: "The conclusion, the evidence for it, and how it was verified." },
        files: { type: "array", items: { type: "string" }, description: "Files this conclusion is about; each is content-hashed at write time. Relative paths resolve against the roots of the project named by 'repo'." },
        functions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              program: { type: "string", description: "The program's path in its Ghidra project, as stackmap_get_function names it (/game.exe)." },
              function: { type: "string", description: "Exact function name, with its namespace, or its entry address (0x401000)." },
              root: { type: "string", description: "The project root holding the program, as the config writes it. Only needed when several hold it." },
            },
            required: ["program", "function"],
            additionalProperties: false,
          },
          description: "Compiled functions this conclusion is about. Each is stamped with a hash of its instructions that ignores where the code is, so only a change to the function itself makes the note stale. 'repo' must name a Ghidra project. Use this rather than stamping an export file, which changes on every export.",
        },
        tags: { type: "array", items: { type: "string" } },
        repo: { type: "string", description: "Project this applies to (a configured project name)." },
        status: { type: "string", enum: ["current", "superseded", "retracted"], description: "Default current. Use retracted for a recorded wrong turn — it is kept at low weight so it is not repeated." },
        supersedes: { type: "array", items: { type: "string" }, description: "Note ids this replaces; they must exist, and they are demoted and back-linked automatically." },
        id: { type: "string", description: "Stable id. Omit to derive from the title; pass an existing id to update. Can't contain '/', '\\', or '..'." },
        verified_on: { type: "string", description: "ISO 8601 date or date-time the conclusion was verified. Default: now." },
        schema: {
          type: "string",
          enum: NOTE_SCHEMAS.map((s) => s.name),
          description: "Makes this a typed note: the record in 'data' is validated against this shipped schema (see note_schemas) and stored beside the note. Requires 'data'. An existing typed note can't change schema.",
        },
        data: { type: "object", description: "The typed record for 'schema', returned exactly as stored. Requires 'schema'. Omit both to keep an existing note's record." },
      },
      required: ["title", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "note_query",
    description:
      "Return typed records of one schema that match a filter, exactly as stored, sorted by id. Unranked, unlike note_search. " +
      "Records that no longer validate are listed in 'invalid', and unreadable note files in 'malformedFiles' — neither is dropped silently.",
    inputSchema: {
      type: "object",
      properties: {
        schema: { type: "string", enum: NOTE_SCHEMAS.map((s) => s.name) },
        filter: {
          type: "object",
          description:
            'A group: { "operator": "and" | "or", "conditions": [condition | group, ...] } (empty conditions match everything). ' +
            'A condition: { "parameter": "fields[].type", "comparator": "EQUAL", "value": "u32" }. A parameter is dotted field names; "name[]" means any element of list "name". ' +
            `Comparators: ${COMPARATORS.join(", ")}. EXISTS/MISSING take no value; IN/NOTIN take a list. ` +
            "A value at any [] element counts; NOT_* and MISSING mean no element matches. Strings and REGEX are case-insensitive; ranges compare numbers numerically and strings as text. An unknown parameter or comparator is an error.",
        },
        repo: { type: "string", description: "Only records for this project (records with no repo also match, as in note_search)." },
        include_retracted: { type: "boolean", description: "Include retracted records (default false)." },
        limit: { type: "number", description: "Max records (default 100)." },
        offset: { type: "number", description: "Records to skip, for paging (default 0)." },
      },
      required: ["schema"],
      additionalProperties: false,
    },
  },
  {
    name: "note_schemas",
    description: "List the typed-note schemas shipped with stackmap, each with its version, description, and the JSON Schema a record must satisfy.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "note_search",
    description:
      "Search prior cross-session conclusions. Results are ranked by standing (current > superseded > retracted) and demoted when the files or compiled functions a conclusion describes have changed since it was written. Check this BEFORE re-investigating something.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Free text. Omit to list everything by standing." },
        repo: { type: "string" },
        include_retracted: { type: "boolean", description: "Include recorded wrong turns (default false)." },
        limit: { type: "number" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "note_get",
    description: "Fetch one note by id, with a report per file and per compiled function of whether it has changed since the note was written. A function can also be moved or renamed with its code unchanged.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
  },
  {
    name: "note_supersede",
    description: "Mark one note as superseded by another. The old note is demoted, not deleted — the earlier belief is still evidence.",
    inputSchema: {
      type: "object",
      properties: { old_id: { type: "string" }, new_id: { type: "string" } },
      required: ["old_id", "new_id"], additionalProperties: false,
    },
  },
] as const;

const KIND_SETS: Record<string, EdgeKind[]> = {
  bindings: ["container", "contextual", "extension"],
  container: ["container"],
  contextual: ["contextual"],
  extension: ["extension"],
  declaration: ["declaration"],
  all: ["container", "contextual", "extension", "declaration"],
};

/** Compact on purpose: indentation is context the model pays for on every answer and doesn't need. */
function text(value: unknown) {
  return { content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }] };
}
function failure(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

/** Arguments a tool doesn't declare are errors, never ignored; `index` gets its own message. */
function checkArguments(tool: string, args: Record<string, unknown>) {
  const def = TOOLS.find((t) => t.name === tool);
  if (!def) return;
  const known = Object.keys(def.inputSchema.properties);
  for (const key of Object.keys(args)) {
    if (known.includes(key)) continue;
    if (key === "index" && known.includes("scope")) throw new Error(`${tool}: "index" was replaced by "scope", a list of project names (e.g. "scope": ["my-app"]).`);
    throw new Error(`${tool}: unknown argument "${key}". Known: ${known.join(", ") || "(none)"}.`);
  }
}

/** The roots of a named project (or the default one), or why they can't be found. */
function rootsFor(config: Config, repo: string | null): RootsLookup {
  try {
    return { roots: resolveRoots(selectIndex(config, repo ?? undefined)) };
  } catch (err) {
    return { roots: null, reason: (err as Error).message };
  }
}

/**
 * One note store per notes directory for the life of the process, so its caches actually serve
 * repeat calls. The config is re-read on every call; a changed notesDir gets a new store and the old
 * one's watcher is closed.
 */
let notes: { dir: string; store: NoteStore } | null = null;
function noteStoreFor(notesDir: string): NoteStore {
  const dir = expandPath(notesDir);
  if (notes?.dir === dir) return notes.store;
  notes?.store.close();
  notes = { dir, store: new NoteStore(dir) };
  return notes.store;
}

const server = new Server(
  { name: "stackmap", version: "0.1.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS as unknown as any[] }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const args = (req.params.arguments ?? {}) as Record<string, any>;
  try {
    checkArguments(req.params.name, args);

    if (req.params.name === "stackmap_add_index") {
      const entry: Record<string, unknown> = { name: args.name, root: args.root };
      for (const key of ["include", "exclude", "aliases"]) if (args[key] !== undefined) entry[key] = args[key];
      if (typeof args.name === "string" && typeof args.root === "string") {
        // Check the directories now, so a bad root is reported when it's added rather than on first use.
        resolveRoots({ name: args.name, root: args.root, adapter: "auto", options: {}, enabled: true, aliases: Array.isArray(args.aliases) ? args.aliases : [] });
      }
      return text(addIndex(entry));
    }

    if (req.params.name.startsWith("plan_")) {
      // The store reads its own config section on every call, so a changed plans.dir takes effect at once.
      const plans = openStore();
      if (req.params.name === "plan_status") return text(planStatus(plans, args));
      if (req.params.name === "plan_create") return text(planCreate(plans, args));
      if (req.params.name === "plan_select") return text(planSelect(plans, args));
      if (req.params.name === "plan_list") return text(planList(plans, args));
      if (req.params.name === "plan_add_task") return text(planAddTask(plans, args));
      if (req.params.name === "plan_update_task") return text(planUpdateTask(plans, args));
      if (req.params.name === "plan_resolve_task") return text(planResolveTask(plans, args));
      if (req.params.name === "plan_close") return text(planClose(plans, args));
    }

    const { config, path } = loadConfig();

    if (req.params.name === "stackmap_indexes") {
      clearAdapterCache();
      if (config.indexes.length === 0 && config.indexErrors.length === 0) {
        return text({
          configPath: path,
          searched: configCandidates(),
          indexes: [],
          hint: `No indexes configured. Create ${configCandidates().at(-1)} — see config.example.json in the stackmap repo.`,
        });
      }
      const rows = config.indexes.map((idx) => {
        const root = expandPath(idx.root);
        if (!existsSync(root)) return { name: idx.name, root, enabled: idx.enabled, error: "root does not exist" };
        if (!idx.enabled) return { name: idx.name, root, enabled: false, detected: detectAdapter(root) };
        try {
          return { name: idx.name, enabled: true, ...getAdapter(config, idx).stats() };
        } catch (err) {
          return { name: idx.name, root, enabled: true, detected: detectAdapter(root), error: (err as Error).message };
        }
      });
      return text({ configPath: path, defaultIndex: config.defaultIndex ?? null, indexes: rows, notLoaded: config.indexErrors });
    }

    if (req.params.name === "note_schemas") return text(noteSchemas());

    if (req.params.name.startsWith("note_")) {
      const store = noteStoreFor(config.notesDir);
      const lookup = (repo: string | null) => rootsFor(config, repo);
      if (req.params.name === "note_supersede") return text(noteSupersede(store, args));
      // Through the registry's adapter, never one of our own: it is the one that gets closed.
      const functions = await openFunctions(functionRepos(store, req.params.name, args), async (repo) => {
        const idx = selectIndex(config, repo ?? undefined);
        return requireCapability(getAdapter(config, idx), "functions", idx.name, req.params.name).snapshot();
      });
      if (req.params.name === "note_write") return text(noteWrite(store, args, lookup, functions));
      if (req.params.name === "note_search") return text(noteSearch(store, args, lookup, functions));
      if (req.params.name === "note_get") return text(noteGet(store, args, lookup, functions));
      if (req.params.name === "note_query") return text(noteQuery(store, args, lookup, functions));
    }

    const scope = selectScope(config, args.scope);
    const caveats = duplicateCaveats(config);

    if (req.params.name === "stackmap_resolve") {
      if (typeof args.symbol !== "string" || !args.symbol.trim()) return failure("stackmap_resolve requires a non-empty 'symbol'.");
      const results = acrossScope(config, scope, (adapter, idx) => {
        const hit = requireCapability(adapter, "resolve", idx.name, "stackmap_resolve").resolveSymbol(args.symbol);
        const edgeCount =
          hit.implementedBy.length + hit.implements.length + hit.subtypes.length +
          hit.supertypes.length + hit.injections.length + hit.injectedInto.length +
          hit.extensions.length + hit.tags.length;
        if (!hit.exists && edgeCount === 0) {
          return {
            ...hit,
            note: `No file and no edge found for "${hit.symbol}" in project "${idx.name}". ` +
              `Check the namespace, or run stackmap_indexes to confirm the project covers this code. ` +
              `This is not a claim that nothing implements it — see caveats.`,
          };
        }
        return hit;
      }).map((r) => ("value" in r ? { index: r.index, ...r.value } : r));
      return text({ scope: scope.map((s) => s.name), caveats, results });
    }

    if (req.params.name === "stackmap_bindings") {
      const kindArg = stringArg("stackmap_bindings", "kind", args.kind) ?? "bindings";
      const kinds = KIND_SETS[kindArg];
      if (!kinds) return failure(`stackmap_bindings: unknown kind "${kindArg}". Known: ${Object.keys(KIND_SETS).join(", ")}.`);
      const limit = countArg("stackmap_bindings", "limit", args.limit, 100, 1);
      const offset = countArg("stackmap_bindings", "offset", args.offset, 0, 0);
      const needle = stringArg("stackmap_bindings", "filter", args.filter)?.toLowerCase() ?? null;
      const outcomes = acrossScope(config, scope, (adapter, idx) => {
        const resolve = requireCapability(adapter, "resolve", idx.name, "stackmap_bindings");
        return { table: resolve.resolutionTable(kinds), caveats: resolve.tableCaveats() };
      });
      const tableCaveats: string[] = [];

      const totalByIndex: Record<string, number> = {};
      const matchedByIndex: Record<string, number> = {};
      const errors: Array<{ index: string; error: string }> = [];
      const matched: Array<ResolutionEdge & { index: string }> = [];
      for (const o of outcomes) {
        if ("error" in o) {
          errors.push(o);
          continue;
        }
        totalByIndex[o.index] = o.value.table.length;
        tableCaveats.push(...o.value.caveats.map((c) => `${o.index}: ${c}`));
        const hits = needle
          ? o.value.table.filter((e) =>
              e.abstract.toLowerCase().includes(needle) ||
              (e.concrete?.toLowerCase().includes(needle) ?? false) ||
              (e.context?.toLowerCase().includes(needle) ?? false) ||
              e.declaredIn.toLowerCase().includes(needle))
          : o.value.table;
        matchedByIndex[o.index] = hits.length;
        matched.push(...hits.map((e) => ({ index: o.index, ...e })));
      }
      const byKind: Record<string, number> = {};
      for (const e of matched) byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
      return text({
        scope: scope.map((s) => s.name),
        kind: kindArg,
        caveats: [...caveats, ...tableCaveats],
        errors,
        total: Object.values(totalByIndex).reduce((a, b) => a + b, 0),
        totalByIndex,
        matched: matched.length,
        matchedByIndex,
        matchedByKind: byKind,
        computedAbstract: matched.filter((e) => e.computedAbstract).length,
        offset,
        limit,
        returned: Math.min(limit, Math.max(0, matched.length - offset)),
        edges: matched.slice(offset, offset + limit),
      });
    }

    /** Exactly one of two arguments, so a query can't silently mean something else. */
    const oneOf = (tool: string, a: string, b: string): [string | undefined, string | undefined] => {
      const first = stringArg(tool, a, args[a]);
      const second = stringArg(tool, b, args[b]);
      if ((first === undefined) === (second === undefined)) {
        throw new Error(`${tool}: pass exactly one of '${a}' or '${b}'.`);
      }
      return [first, second];
    };

    if (req.params.name === "stackmap_get_function") {
      const tool = "stackmap_get_function";
      const [name, address] = oneOf(tool, "name", "address");
      const callgraph = callGraphArg(tool, args.callgraph);
      // A loose name can match several functions, and each tree can be thousands of characters.
      const limit = countArg(tool, "limit", args.limit, callgraph ? 1 : 5, 1);
      const disassembly = countArg(tool, "disassembly", args.disassembly, 0, 0);
      const relatedComments = booleanArg(tool, "related_comments", args.related_comments, false);
      const details = booleanArg(tool, "details", args.details, false);
      if (args.details !== undefined && !callgraph) throw new Error(`${tool}: 'details' goes with 'callgraph'; without it, a function's details are always returned.`);
      const needsDetails = [disassembly > 0 && "disassembly", relatedComments && "related_comments"].filter(Boolean);
      if (callgraph && !details && needsDetails.length) {
        throw new Error(`${tool}: '${needsDetails.join("' and '")}' can't be returned with 'callgraph' alone, which leaves out the functions' details; pass details: true too.`);
      }
      const results = await acrossScopeAsync(config, scope, (adapter, idx) =>
        requireCapability(adapter, "functions", idx.name, tool).getFunction({ name, address, limit, context: disassembly, relatedComments, callgraph, details }));
      return text({ scope: scope.map((s) => s.name), caveats, results });
    }

    if (req.params.name === "stackmap_get_type") {
      const tool = "stackmap_get_type";
      const [name, path] = oneOf(tool, "name", "path");
      const limit = countArg(tool, "limit", args.limit, 5, 1);
      const depth = countArg(tool, "depth", args.depth, 1, 0);
      const results = await acrossScopeAsync(config, scope, (adapter, idx) =>
        requireCapability(adapter, "types", idx.name, tool).getType({ name, path, limit, depth }));
      return text({ scope: scope.map((s) => s.name), caveats, results });
    }

    if (req.params.name === "stackmap_get_data") {
      const tool = "stackmap_get_data";
      const [name, address] = oneOf(tool, "name", "address");
      const limit = countArg(tool, "limit", args.limit, 5, 1);
      const maxBytes = countArg(tool, "max_bytes", args.max_bytes, 256, 1);
      const relatedComments = booleanArg(tool, "related_comments", args.related_comments, false);
      const results = await acrossScopeAsync(config, scope, (adapter, idx) =>
        requireCapability(adapter, "data", idx.name, tool).getData({ name, address, limit, maxBytes, relatedComments }));
      return text({ scope: scope.map((s) => s.name), caveats, results });
    }

    if (req.params.name === "stackmap_xref") {
      const tool = "stackmap_xref";
      const [constant, string] = oneOf(tool, "constant", "string");
      const limit = countArg(tool, "limit", args.limit, 50, 1);
      const context = countArg(tool, "context", args.context, 2, 0);
      const results = await acrossScopeAsync(config, scope, (adapter, idx) =>
        requireCapability(adapter, "xref", idx.name, tool).findRefs({ constant, string, limit, context }));
      return text({ scope: scope.map((s) => s.name), caveats, results });
    }

    return failure(`stackmap: unknown tool "${req.params.name}".`);
  } catch (err) {
    return failure((err as Error).message);
  }
});

await server.connect(new StdioServerTransport());
