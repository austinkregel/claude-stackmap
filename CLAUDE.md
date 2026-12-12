# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`stackmap` is a Claude Code **plugin** (not a library or app). It ships four surfaces from one
repo, each with a different runtime and different failure semantics:

| Surface | Entry point | Runs from | Needs a build? |
|---|---|---|---|
| MCP server (`stackmap_*`, `note_*`, `plan_*` tools) | `scripts/launch` (`launch.cmd` on Windows) → `dist/index.js` | compiled TS | **yes** |
| Hooks (guards, house rules, freshness, fetch sanity, audit checks) | `hooks/hooks.json` → `scripts/guard` / `scripts/hook-open` (`.cmd` on Windows) → `scripts/*.mjs` | plain `.mjs`, never `dist/` | no |
| `sm` CLI | `bin/sm` (`bin/sm.cmd` on Windows) → `scripts/cli/main.mjs` | plain `.mjs` | no |
| Skills | `skills/*/SKILL.md` | markdown | no |
| Agents | `agents/*.md` (auto-discovered; no `agents` key in `plugin.json`) | markdown | no |

Every guard rule is narrow enough not to fire on ordinary work, with a test for the safe lookalike
it must not catch. Every blind spot is reported as a count or a caveat.

## Commands

```bash
npm install
npm run build          # tsc -> dist/  (required before the MCP server, config-test, extract-test, notes-test, smoke)
npm run check          # typecheck only
npm run watch          # tsc --watch
npm test               # every suite below, in order
npm run bench          # note retrieval latency + rank quality
```

Run a single suite directly — they are standalone scripts, and there is no test-name filter:

```bash
node scripts/plugin-test.mjs        # hooks.json wiring, launcher twins and line endings, name agreement, closing-block drift, npm test coverage
node scripts/shell-tokens-test.mjs  # shell parser the Bash guards evaluate (no build needed)
node scripts/guard-test.mjs         # destructive commands, commit messages, plan-identity stamping, the guard launcher's fail-closed paths
node scripts/truncate-test.mjs      # no-truncate
node scripts/suppress-test.mjs      # no-suppress + suppression catalog integrity
node scripts/house-rules-test.mjs   # house rules: extend/replace/disable and every failure path
node scripts/hooks-test.mjs         # the hook-open launcher, freshness, fetch sanity, plan-mode import, config.example.json
node scripts/audit-test.mjs         # the auditor's report check, Reproducers against transcript fixtures, lag retries
node scripts/cli-test.mjs           # every sm subcommand through bin/sm: output, counts, --json, exit codes
node scripts/config-test.mjs        # config resolution, per-entry validation, scope, detection, roots, cache, addIndex  (needs dist/)
node scripts/extract-test.mjs       # PHP extractors + adapter wiring, several roots, inline fixtures  (needs dist/)
node scripts/notes-test.mjs         # note store: supersession, drift, stamps across roots, file format, migration, typed notes, note_query, tokenizer  (needs dist/)
node scripts/plans-test.mjs         # plan store: plans config section, record validation, nesting, ownership, final states, closing, plan-mode import
node scripts/smoke.mjs              # every MCP tool over stdio: scope, aliases, duplicates, add-index, typed notes, notesDir change, plan tools, a plan-mode import through the hooks, plus a no-config server  (needs dist/)
```

Every suite uses temporary config, state, notes, and fixtures (`$STACKMAP_CONFIG`,
`HOME` and `USERPROFILE`); keep it that way in any new test, so none reads your real config.

Suites must run on Linux, macOS, and Windows (CI runs all three, `.github/workflows/test.yml`):
- run launchers with `crossSpawn.sync(join(scripts, "guard"), …)`, never `spawnSync` on a launcher
  path. On Windows, cross-spawn resolves the extensionless name to the `.cmd` twin through `cmd.exe`,
  as Claude Code does for the MCP server. Node refuses to spawn a `.cmd` without a shell.
- import `dist/` with `pathToFileURL(...).href`, since a `C:\` path isn't a valid ESM specifier.
- set `USERPROFILE` wherever you set `HOME`, because `os.homedir()` reads it on Windows.

Each suite prints `PASS`/`FAIL` per check and exits non-zero if any failed; add a `check(...)` call
to extend one. A new `*-test.mjs` needs an npm script in the `test` chain; `plugin-test` fails
otherwise.

After `npm run build`, run `/reload-plugins` in Claude Code to pick up the new `dist/`.

## Config lives outside the repo

Resolution order, first hit wins: `$STACKMAP_CONFIG`, `$XDG_CONFIG_HOME/stackmap/config.json`,
`~/.config/stackmap/config.json`. Copy `config.example.json` there; see the README for fields.
Adding a project is a config edit, or the `stackmap_add_index` tool, as long as its stack has an
adapter.

Notes live under `notesDir` (default `~/.config/stackmap/notes/`): one markdown file per note, plus a
`<id>.json` data file beside each typed note.
Plans live under `plans.dir` (default `~/.config/stackmap/plans/`): one `<id>.json` per plan.
No hook keeps per-session state.

## Architecture invariants

### Node resolution

Every launcher is a pair (user decision): an extensionless POSIX sh file and a `.cmd` twin for
Windows. The pairs are `scripts/launch`, `scripts/guard`, `scripts/hook-open`, and `bin/sm`.
- **Node resolution.** `scripts/find-node.sh` is sourced by the sh launchers. `scripts/find-node.cmd`
  is `call`ed by the `.cmd` twins and looks on PATH, then in `%ProgramFiles%\nodejs\node.exe`.
- **One Node minimum, stated three times.** `engines.node` in package.json, `NODE_MIN_MAJOR`/
  `NODE_MIN_MINOR` in `find-node.sh`, and the same pair in `find-node.cmd` must agree; plugin-test
  checks it. It is **22.13**, where `node:sqlite` stopped needing `--experimental-sqlite` (the Ghidra
  adapter's index; user decision). Each candidate node is run and an older one is rejected, so the
  launcher reports the version instead of `dist/` failing on an import.
- **Change both twins together.** They share script-name validation, messages' meaning, and exit
  codes.
- **Wiring.** `plugin.json` and `hooks.json` name the extensionless path. Hooks use exec form
  (`"command": "${CLAUDE_PLUGIN_ROOT}/scripts/guard"`, `"args": ["guard.mjs"]`): shell-form hooks need
  Git Bash on Windows, and Claude Code refuses to run them without it.
- **No `.mcp.json`.** The server is declared in `plugin.json`. Claude Code also loads a `.mcp.json` as the
  config of the folder it is in, without `CLAUDE_PLUGIN_ROOT`, so sessions opened in this repo got a
  second `stackmap` server that failed to start. plugin-test checks the file stays gone.
- **Never** replace a launcher with a bare `node` command or a shell-form command.
- **Line endings.** `.gitattributes` keeps text LF and `*.cmd` CRLF. The `.cmd` files stay ASCII.
  plugin-test checks both twins, the git executable bit, and line endings.
- **Proven vs unverified** (from Claude Code 2.1.231's Windows build):
  - PROVEN: the MCP server's `scripts/launch` resolves to `launch.cmd` through cross-spawn's PATHEXT
    lookup.
  - UNVERIFIED: exec-form hooks are spawned with plain `child_process.spawn` in Bun, and whether that
    resolves `.cmd` has not been checked on Windows yet.
  - A hook-open entry that fails to spawn is non-blocking. A guard entry that fails to spawn blocks,
    through its `onFailure: "block"` (stated in Claude Code's hooks docs, 2.1.295+; not observed on
    Windows, where whether exec form resolves `.cmd` stays UNVERIFIED as above).

### Two-tier hook failure semantics — do not mix them

Both wrappers accept only `[a-z0-9-]+.mjs` script names.

- `scripts/guard <script>` (and `guard.cmd`) → **fails closed** (exit 2). Wraps `guard.mjs`,
  `no-truncate.mjs`, `no-suppress.mjs`, `plan-identity.mjs`. Any failure to evaluate a call blocks
  it; the suites assert those paths. Every guard entry in `hooks.json` also sets
  `"onFailure": "block"`, so on Claude Code 2.1.295+ a guard that fails to start, times out, exits
  other than 0 or 2, or prints unparseable output blocks the call instead of letting it through.
- `scripts/hook-open <script>` (and `hook-open.cmd`) → **fails open, visibly** (exit 1 with a
  `systemMessage`). Wraps `freshness.mjs`, `house-rules.mjs`, `fetch-sanity.mjs`,
  `audit-check.mjs`, `plan-mode-import.mjs`. Its entries must not set `onFailure`. plugin-test checks both.

`scripts/hook-lib.mjs` owns the wire protocol. Its helpers set `process.exitCode` and return; never
call `process.exit()` after writing a decision. Stop blocks use top-level `{ "decision": "block", "reason" }`.

`scripts/hook-config.mjs` is the only owner of the `guard` and `houseRules` sections (src/config.ts
does not model them). Keep it dependency-free and never import `dist/` from a hook. It validates
strictly: an unknown key is an error.

Every entry in `hooks.json` sets a short explicit `timeout`; keep guard work bounded.

### Guards evaluate parsed commands, never raw text

`scripts/shell-tokens.mjs` parses commands the way the shell does; guards walk its stages with
`walkStages`. Never add a guard rule that regex-matches the raw command. Syntax the shell would
reject throws `ShellParseError`, which guards turn into a block.

### Guard rules stay narrow

Each allowance has a test:

- `git merge` blocks, `git merge-base` does not.
- `--force` / `-f` block, `--force-with-lease` does not.
- `rm -rf` is not blocked.
- `cmd | tee f | tail` passes; `cmd | tail | tee f` and `cmd | sort | tee f | tail` block.
- Suppression patterns are scoped by file type in `scripts/suppression-rules.mjs`, so an iterator's
  `skip(n)` in Rust or Java is not a skipped test.

Branch detection tries `symbolic-ref --short HEAD` before `rev-parse --abbrev-ref HEAD` (the latter
prints `HEAD` on an unborn branch). A value only known at runtime fails closed only where a rule
needs it.

Every program `guard.mjs` runs goes through its `lookup()`, which gives them all one deadline
(`LOOKUP_DEADLINE_MS`, 10 s) inside the hook's 15 s timeout. Never give a lookup a limit of its own: how
many one call makes has no maximum. A lookup out of time blocks; it is never read as "no branch".
guard-test reads both numbers from source.

### The suppression catalog stays free of literal directives

Patterns in `suppression-rules.mjs` are assembled from fragments with `re(...)`, rule ids avoid
directive text, and test fixtures use `F(...)`. `suppress-test.mjs` asserts that the catalog, the
guard, and the suite match none of their own rules. `no-suppress` blocks only when a rule's match
count rises; for `Write`, "before" is the file on disk.

### House rules never inject a partial set

`house-rules.mjs` runs on SessionStart and SubagentStart. `houseRules.mode` is `extend` (shipped
`house-rules/default.md` minus `disable` ids, then `files`) or `replace` (`files` only). Every `## `
section in the default needs a `<!-- id: … -->` line under its heading; those ids are public names,
so don't rename them. A missing/empty file, unknown id, or a total over the 10,000-character hook
output limit injects nothing and reports why. The enforcement list at the end is generated from the
`guard` config; keep it generated.

An `<!-- enforced-by: name -->` line directly above a `## ` heading or `- ` bullet in the default
leaves that text out while the named guard (`guard`, `noTruncate`, `commitMessage`, `noSuppress`, or
`noSuppress:<category>`) is enabled. Tag only text the guard's block message fully covers. An
unknown name or a misplaced tag injects nothing. `houseRules.subagents: false` skips SubagentStart.

A guard's block message is read by the agent and costs it tokens: keep it to the violation, the
reason in a sentence or two, and the permitted alternative. The `no-truncate` message has a length
budget that `truncate-test` asserts. Its purpose (a filtered result isn't evidence, and the rule
outranks advice to trim output) is stated in the message and in the `command-output` house rule,
which is therefore not tagged `enforced-by`. Don't add detection for workarounds (a container, a
script that filters); say why the rule exists instead.

### The auditor's closing block is checked by a hook, defined in one place

`scripts/deliverables.mjs` owns the audit report block and the checks that name what a report is
missing. The agent text and the check must change together. Hooks import it; no hook imports another
hook. There is no skill or hook that enforces a closing block on the main session: the `review` and
`double-blind` skills and the hooks that armed them were removed, because a mandated review ritual is
the kind of harness structure newer models don't need. The auditor stays, since its Reproducers are
checked against its own transcript, which is ground truth and not another model's opinion.

- `audit-check.mjs` (SubagentStop, matcher `^stackmap:adversarial-auditor$`) blocks the auditor
  until its report is complete. FALSIFIED and SURVIVED require PROVEN and at least one Reproducer.
  Called for any other agent type, it reports an error rather than passing.
  - Each Reproducer after the last `Claim:` is checked against the auditor's own transcript:
    `sameShellCommand` compares the command via `shell-tokens.mjs`, and `Actual` must be an exact run
    of output lines (`verifyReproducers`).
  - Two outcomes, never mixed. What the auditor can fix blocks. What it can't is surfaced to the user
    in a `systemMessage` with the report, never blocked: a missing or unreadable transcript, an
    unparseable command, `Actual` in an excerpt's cut, a result unwritten after the lag window.
  - Reproducers on UNTESTED are not verified. The hook's 60 s timeout covers the 50 s lag window.
- `scripts/agent-transcript.mjs` reads subagent transcripts. It is a library, not a hook: it never
  reads a payload, and plugin-test asserts that.
  - The record shapes and the `<persisted-output>` and error-excerpt formats come from captures of
    Claude Code 2.1.231. The saved-output file name is parsed from the content, never derived from
    the tool_use id.
  - Anything unexpected is a `TranscriptError`, not a partial read.
- The auditor's report block in `agents/adversarial-auditor.md` must equal `AUDIT_BLOCK` exactly;
  plugin-test compares the text, not just labels.
- On `stop_hook_active` it does not block again: the agent ends and a `systemMessage` names what
  is still missing.

### Agents audit `main` unless a ref is named

Claude Code starts an `isolation: worktree` agent at the remote's default branch (e.g.
`origin/main`), not local `main` or the current branch. Agents therefore check out explicitly: the
ref the brief names, or `main`, and report `<ref>@<sha>`. When no ref is named and the current
branch isn't `main`, the auditor uses `main`. Don't make an agent silently switch to the current
branch.

### Four kinds of edge, never conflated

| kind | Source | `via` |
|---|---|---|
| `container` | `$this->app->bind/singleton/scoped/instance`; a service provider's `$bindings`/`$singletons`; `#[Bind]`/`#[BindWhen]`, or only `#[Singleton]`/`#[Scoped]`, on a class or interface | `container:bind`, …, `container:bindings-property`, `container:singletons-property`, `container:attribute-bind`, `container:attribute-bind-when`, `container:attribute-singleton`, `container:attribute-scoped` |
| `contextual` | `when(X)->needs(Y)->give(Z)`; `#[Give(Z)]` or another contextual attribute on a constructor parameter | `container:when-needs-give`, `container:attribute-give`, `container:attribute-contextual` |
| `declaration` | PHP `extends` / `implements` | `php:implements`, `php:extends` |
| `extension` | `$this->app->extend(X, closure)` | `container:extend` |

`resolveSymbol` keeps them in seven separate fields (`implementedBy`/`implements`,
`subtypes`/`supertypes`, `injections`/`injectedInto`, `extensions`), plus `tags` for `tag()`
membership; never merge them. Container edges carry a `lifetime` (bind, singleton, scoped). An
extension's concrete is null: the decorator is a closure. `resolutionTable()` defaults to
container + contextual + extension; declaration edges come only when asked for.

### `caveats` keeps an empty result from reading as a negative

`SymbolHit.caveats` reports runtime-computed binding sites (with file:line), calls skipped for a
non-container receiver, and which directories were scanned. Any code path that cannot extract
something adds a caveat or a `stats()` counter (`computedAbstractSites`,
`skippedNonContainerCalls`, `closureBindings`, `computedTagCalls`, `undeterminedProviderProperties`,
`undeterminedParameterAttributes`, `methodParameterAttributes`, `unownedConstructorAttributes`) —
never `continue` silently. For the last four, a resolve names only the sites in the class being
resolved, plus the project-wide count; `tableCaveats()` (what `stackmap_bindings` returns) gives the
counts only.

### PHP extraction: receiver whitelist, and what may be inferred

`CONTAINER_RECEIVER_RE` in [src/php/bindings.ts](src/php/bindings.ts) whitelists receivers
(`$this->app`, `$app`, `$container`, `$this->container`, `app()`, `App::`,
`Container::getInstance()`), read backwards over a 96-char window:

- container receiver → an edge;
- some other receiver (`Route::bind`, `$query->when`, `$validator->extend`, `$event->tag`) → a
  `SkippedCall`, counted and surfaced;
- no receiver at all (a method declaration, a bare call) → ignored.

The same whitelist decides `extend(` and `tag(`.

A computed abstract is emitted with the source text and `computedAbstract: true`, never dropped.
The only inference allowed is expanding a `foreach` over a class-const array declared in the same
file, with `inferredFrom` set. Do not extend it to properties, method returns, merged arrays, or
other files.

Reading a service provider's `$bindings`/`$singletons` and the container attributes is direct
extraction of bindings as written, not that inference. An entry that isn't a literal
`Abstract::class => Concrete::class` pair is a computed abstract with its source text, except a
`$singletons` list entry `Foo::class`, which Application binds to itself. Whether a
class is a service provider (extends `Illuminate\Support\ServiceProvider` directly or through
scanned parents) and whether a constructor-parameter attribute is contextual (in
`Illuminate\Container\Attributes\`, or a scanned class implementing
`Illuminate\Contracts\Container\ContextualAttribute`) are decided over every root's
declarations. A chain that leaves the scanned code is counted and named in caveats, never guessed.
PHP's own attributes (`\SensitiveParameter`, …) are neither edges nor counted. A contextual
attribute on a constructor parameter whose type isn't a single class needs `$name` (needsKind
`variable`), as `needs('$name')` does. One on a method, function, or closure parameter is counted
in `methodParameterAttributes`, never an edge.

Declarations are parsed from every file matching `DECL_HINT`. `DECL_RE` is line-anchored so
`Foo::class`, `self::class`, and docblock prose can't match; it steps over attribute groups written
on the declaration's own line.

`src/php/literals.ts` is what `stackmap_xref` searches in a PHP project: a one-pass scanner that knows
whether it is in code, a comment, or a string, so a literal in a comment is not reported as a use. What
it steps over is counted and surfaced as a caveat — heredoc/nowdoc bodies and backtick shell-exec
strings — and a hit inside an interpolated double-quoted string is marked, because its run-time text is
not what is written. Numbers are compared by value (`literalValue`), so `416` and `0x1a0` find each
other. Files are read per search, never cached: a search must see the code as it is now.

### Stack adapters: the seam for new languages

`src/adapters/types.ts` defines `StackAdapter` (`resolveSymbol`, `resolutionTable`, `stats`),
`IndexedAdapter`, and `AdapterFactory` (`detect`, `create(cfg, roots, globalExclude)`).

To add a stack:
- implement the interface;
- give the factory a `detect` that reads the root's own manifest;
- register it in `FACTORIES` in `src/adapters/registry.ts`, moving it out of `PLANNED`.

Detection is first match in `FACTORIES` order, then the `PLANNED` markers.

**Capabilities are declared, never assumed.** An `IndexedAdapter` names every capability (`resolve`,
`functions`, `types`, `data`, `xref`), with `null` when the adapter lacks it: Laravel has no `functions`,
`types` or `data`, and Ghidra has no `resolve`. Tools get one through `requireCapability`, which
fails naming the tool, the index, the adapter, and the capability. The config and the tool surface
are stack-neutral. `index.ts`'s resolve and bindings descriptions, and its edge-count sum, are
PHP-specific because Laravel is the only `resolve` provider; keep new tools stack-neutral.

Laravel is the only implemented adapter. Edges are built in one pass and memoized per adapter
instance. The registry cache is keyed by index name plus a fingerprint of the resolved config (roots'
real paths and rules, adapter, include, exclude, options, globalExclude), so a config edit rebuilds on
the next query. `clearAdapterCache()` (called by `stackmap_indexes`) also rebuilds, which is what
re-reads changed source files.

Every `IndexedAdapter` has `close()`, which releases what it holds open (the Ghidra adapter's SQLite
indexes). The registry closes an adapter when a config change replaces it and in
`clearAdapterCache()`, and a closed adapter refuses lookups rather than reopening. Tests close every
adapter they create: Windows refuses to delete or rename over a file that is still open, so a leaked
handle breaks sandbox cleanup and a reindex.

### Projects, roots, and scope

An index entry is a **project**: its `root` (which owns the index) plus `aliases`, each an extra root
`{ path, include?, exclude? }`.
- `resolveRoots` resolves every root to a real path, and a missing, non-directory, or duplicated root
  is an error.
- Each file is indexed once, grouped under the innermost root containing it, with paths relative to
  that root. Only that root's walk, under its own rules, indexes it, so a child root's rules win over
  its parent's.
- Groups are ordered aliases first, then the main root. A nested alias precedes the alias containing
  it (deepest first), and siblings are in path order.
- `FileRef`, `ResolutionEdge.root`, and `RootStats` carry the root. Never report a path without its
  root.

Config entries are validated one at a time (`parseConfig`):
- An unknown key, any invalid field, or a root whose own (or inherited) `include` names a directory
  its `exclude` rules out leaves only that entry out, recorded in `indexErrors`.
- A contradiction with `globalExclude` or an adapter default is not a config error: the walker skips
  the directory and the adapter warns.
- A later entry reusing a name is ignored (the first wins) and reported in `stackmap_indexes` and in
  every query's `caveats` (`duplicateCaveats`).
- `addIndex` edits the file's JSON as written, because `guard` and `houseRules` aren't modelled
  here. It refuses names used by any entry, valid or not.

`scope` (a list of project names, `selectScope`) replaces `index` on every `stackmap_*` tool.
- Omitted means `selectIndex`'s default.
- `acrossScope` gives each project its own outcome, and a project that can't answer is an error
  entry, never dropped.
- `index.ts` rejects arguments a tool doesn't declare. Argument values go through `src/args.ts`
  (`countArg`, `stringArg`, `stringListArg`, `booleanArg`). A value of the wrong type is an error that
  shows it as JSON. Never coerce an argument with `String()`, `Boolean()`, or a template (an object
  becomes `[object Object]`), and never fall back to a default for anything but an absent value.

`walkFiles` returns sorted files, and reports missing, unreadable, and excluded configured
directories.
- An exclude with a `/` is a root-relative path.
- An exclude also applies to configured include directories. Config validation rejects an entry's
  own contradictions, so the walker only sees ones from global or default excludes.

Laravel reads `composer.json` per root:
- a main root without one, or any root whose file can't be read, is an error for that root;
- an alias without one is indexed with a warning.

Report unknowns as unknown: a closure binding yields `concrete: null` plus a `note`; a PSR-4 path
that isn't on disk yields `exists: false` with the candidate path.

### Plans: one store, identity from hooks only

- `scripts/plan-store.mjs` is the only implementation of the plan format and lifecycle. Hooks import
  it; `src/plans/tools.ts` imports it at runtime with types from `plan-store.d.mts`. Change the
  `.d.mts` with every export; plans-test compares the two lists. It is a library and never reads a
  payload (plugin-test asserts that). It is the only owner of the config file's `plans` section.
- The MCP server has no reliable session identity: its `CLAUDE_CODE_SESSION_ID` keeps the startup id
  after `/clear`, and it gets no `CLAUDE_PID` (verified on Claude Code 2.1.231 and 2.1.270). Every
  `plan_*` call carries `_stackmap`, stamped by `plan-identity.mjs` from the hook payload; the server
  refuses a call without it. Never read session identity from the server's environment.
- A plan tool's answer is context the agent pays for on every call. An edit answers with what it
  changed and `progress` (final count, doing, next todo, by id), never the task list; `plan_status`
  and `plan_select` are how an agent catches up on task text, and an imported plan's markdown comes
  back only with `source_text`. smoke fails if an edit's answer grows with the plan.
- `plan-identity.mjs` sets no `permissionDecision` (user decision): the user's permission prompts
  apply to plan tools. `plan_resolve_task` is marked `_meta["anthropic/requiresUserInteraction"]`,
  and it is the only tool that may set `not_needed`, `wont_deliver`, or `already_done` (user
  decision: only after the user explicitly says so).
- For `plan_resolve_task`, `plan-identity.mjs` also finds `user_quote` in the session transcript and
  stamps that message's uuid as `transcript_uuid`; the server refuses a null one.
  `scripts/user-quote.mjs` (a library) holds the rules, and guard-test has a case for each.
  - Only text the user typed counts (user decision): records marked `origin.kind: "human"`, either a
    `user` record or a `queued_command` attachment (a message sent mid-turn). Shapes captured from
    Claude Code 2.1.345's VS Code sessions; terminal sessions are unchecked. Never accept a record
    with no origin: a session started from a suggested prompt, which Claude wrote, has none.
  - Question-dialog answers are tool results, so they don't count. Neither do pasted text, system
    reminders, or attached editor selections and terminal output inside a typed message.
  - The quote must match exactly and not start or end inside a word. When several messages contain it,
    the most recent is recorded (user decision).
  - A quote that isn't found, a subagent's call, and a transcript that can't be read in full all block.
  - smoke runs this hook into the server. A test that hands the server a made-up `transcript_uuid`
    checks only the server; that is how this tool shipped unable to succeed.
- Refusals throw `PlanError` naming what is missing. A plan file that can't be read is listed in
  `malformedFiles` and makes `get()` throw; a leftover `.tmp-*` write is reported too.
- Opening a child plan requires the parent task to resume at; there is no default (user decision).
  A handed-off plan closes only after its subagent delivers it (user decision).

Plan-mode import (user decisions). An approved plan-mode plan is imported once into a stackmap plan;
after that all work goes through the `plan_*` tools and the plan file is never synced or read again.
- `plan-mode-import.mjs` (PostToolUse, matcher `^ExitPlanMode$`, through `hook-open`) never imports
  and never blocks. It tells Claude to ask the user for the deliverable and gives the exact
  `plan_create` arguments, including `plan_mode: {plan_file, sha256}`. No active plan means a root
  plan; an active plan with exactly one `doing` task means a child of that task (`from_task`). With
  none or several, or with no unchecked top-level checklist item, it says why and nothing is offered.
- The approved text reaches the server through the plan file and its sha256, never hook state:
  re-entering plan mode overwrites the same file, so `plan_create` re-reads it and refuses if the hash
  differs. The hook first checks that the file's text equals `tool_response.plan`.
- Tasks come only from `planModeTasks` in plan-store.mjs, used by both the hook and the server:
  unchecked top-level `- [ ]` items (`-`, `*`, `+` at column 0) become tasks; indented lines under one
  fold into its text; checked and empty items are reported as `notImported`, never imported (only the
  user may mark a task `already_done`); fenced code is skipped. `tasks` with `plan_mode` is refused.
- The plan records `source: {kind: "plan-mode", revisions: [{sha256, text, plan_file, at}]}`.
- Not offered: a subagent's plan (`isAgent` or an `agent_id`) and a teammate's plan still waiting for
  its lead (`awaitingLeaderApproval`); the user is told in a `systemMessage`. Payload fields seen in
  Claude Code 2.1.231 (runtime) and 2.1.332 (its bundled source): `tool_response` holds `plan`,
  `filePath` (absent when the plan wasn't saved to a file), `isAgent`, and optional flags.

### Ghidra: stackmap reads an export, and never runs Ghidra

**stackmap's code, tests, hooks, skills and agents never invoke Ghidra.** The agent that owns the
project runs `ghidra_scripts/StackmapExport.java` itself, read-only, and stackmap only reads the JSON
it writes. plugin-test enforces this: the script must be the only Java file shipped and must call none
of Ghidra's mutators.

- **Format lockstep.** `FORMAT_VERSION` (now 4) in the script must equal the one in
  `src/adapters/ghidra/format.ts`; plugin-test reads both from source. Bump it whenever the export's
  shape changes — an export of another version is refused with both numbers, never read halfway.
- **The export.** One JSON file per program, written beside the `.gpr` through a temporary file and a
  rename. Addresses are hex strings. `strings` holds defined strings **and** NUL-terminated printable
  runs Ghidra never defined (`undefined_string_min_length`, 4): the PS3 `VZ.WAD` case is only findable
  through those. Long sections (`ROW_SECTIONS` in `format.ts`) are top-level arrays so a reader can
  stream them, and every section and value key is required: a missing one is an error, because an
  absent section would otherwise read as an empty one.
- **What the analyst wrote.** `types` holds composites, then enums (values as decimal strings, since a
  JSON number can't hold a 64-bit value exactly) and typedefs. `data` holds every label that isn't on an
  instruction, dynamic ones included, with the item's rendered value and every reference to an address
  it covers and from one; `comments` holds every comment of every kind, in memory and on
  external symbols; commented addresses in neither are counted and reported. What `data` leaves out (labels on
  instructions, external symbols, unlabeled defined data) is counted in `counts` and reported when a
  lookup finds nothing.
- **Comments are shown once.** A repeatable comment appears only at its own address, marked, never at
  each reference to it (user decision: repeating it wastes tokens). `related_comments: true` on
  `stackmap_get_function` and `stackmap_get_data` is how an agent asks for the comments at what an item
  references, and for data what references it.
- **A call graph is walked over `call_edges`**, built with the index from three sources: `function_callees`,
  each thunk and what it stands for, and every instruction's call reference. `function_callees` alone
  loses calls, because Ghidra's `getCalledFunctions` leaves out a call to an address with no function and
  a thunk jumps instead of calling. Callers are the same edges backwards, never `refs_to`, which the
  script reads with `getReferencesTo`; only the `other_references` marker counts from that list.
  - What can't be followed is a marker on the node it stops at, or a caveat. Don't add a way to stop
    without one. The one known gap is in the export: it counts unresolved computed calls, but not
    unresolved computed jumps, which a tail call can be.
  - `max_nodes` counts every node, `seen` ones included. The walk is breadth-first and goes on past the
    cap to count what was left out, so that number is exact.
  - A `callgraph` answer leaves out the function's record unless `details` is true, because a popular
    function's record is far larger than the tree. On a synthetic 29k-function export, the record of a
    function listing 4,096 callers was 530 KB, against 7 KB for a 100-node tree.
- **The value is exported whole** and cut per call by `max_bytes`, with the cut reported. Struct and array
  values are rendered from their components, because Ghidra's own rendering of them is empty.
- **A function's normalized hash** (user decision) is what a note about a function is stamped with: sha256
  over its instructions in address order, mnemonic plus operands, with addresses and relocated or
  referenced operands masked. `src/adapters/ghidra/normalize.ts` holds the rules and computes it while the
  index is built. The export script can't be tested without Ghidra, so it only reports, per instruction,
  each number that may be masked and where it is in the text; a position that isn't a number is refused.
  - Within a masked operand, registers are kept, and only the scalar that is the referenced address is
    masked when there is one. A branch to the function's own instruction keeps that instruction's index.
    Stack and register references don't mask.
  - A function with no instructions has a null hash and can't be stamped.
  - Changing the rules makes every function stamp ever written read as `changed`. Don't do it silently.
- **Exports are re-read when they change.** Every lookup compares the export files with the open indexes
  and reopens them all when any was added, removed, or rewritten, closing the old handles first.
- **Never parse an export whole.** `stream.ts` hands over one array element at a time; `index-build.ts`
  turns it into SQLite beside the export (`<export>.sqlite`). Measured on a 29k-function program: the
  export is 201 MB, `JSON.parse` of it costs 1.2 GB, and the streaming index build costs 6.5 s and
  327 MB (format 2). On a synthetic 1.45M-instruction export, hashing took the build from 4.9 s to 8.2 s
  and the export from 114 MB to 137 MB. Bump `INDEX_VERSION` (now 5) when the tables change; the index records the export's size and
  mtime and is rebuilt when either differs.
- **Staleness is the program's own database file**, the newest `db.<N>.gbf` in the folder that
  `idata/~index.dat` maps its file id to. **Do not compare timestamps across the project:** a read-only
  open (which is how an export is produced) rewrites the project's index files, so that would mark
  every export stale the moment it is written. Both are PROVEN on a scratch project. A project that
  can't be read is `unknown`, never fresh and never stale.
- **A Ghidra project is opened by its owner only.** Headless refuses a project owned by another OS user
  (`NotOwnerException`), which is the agent's setup problem, not something stackmap can work around.

### Note store: provenance and caching invariants

`src/notes/store.ts` writes notes in frontmatter format 3 (a `format: 3` line, every value JSON, a
`files:` and a `functions:` list, always both); change `serialize` and `parseJsonFormat` in lockstep.
Formats 1 (`parseLegacy`) and 2 are read only to migrate them, and their parsers go in a later release
(user decision).
- **Migration** happens in `load()`, the first time an old note is read. The format 3 copy is written to a
  temporary file, read back, and deep-compared with the parsed original, body byte for byte, before the
  rename. It changes no field, timestamps included, and never touches a data file.
  - When the copy differs, can't be written, or the original isn't valid UTF-8, the original stays, is
    served, and is listed by `notMigrated()`, which the note tools return. `getForUpdate()` refuses such a
    note, so an update can't replace it with the copy that failed. A malformed note is never rewritten.
  - The original's bytes are compared again right before the rename; if another session wrote the note
    meanwhile, its version is kept and read instead.
  - `scan()` caches a migrated note under the new file's stat key, taken from the temporary file.
- The body is everything between the blank line after the frontmatter and the final newline, never
  trimmed by the parser, so migration can't lose whitespace.
- Every parser is strict: an unknown key, a key given twice, or a line that isn't a key is an error.
- `parseLegacy` requires exactly what every older writer emitted: all nine keys, a bare-word status,
  quoted strings, `[..]` lists of quoted strings, and path, sha256, and at on every stamp. Never add
  a default for something missing.

`note_write` content-hashes every file the note is about, and `drift()` re-hashes at read time. A Ghidra
export must never be stamped as a file: it holds `exported_at` and `export_seconds`, so it changes on
every export.

A file that can't be read as a note is never skipped: `scan()` lists it in `malformed()`, every note
tool returns it as `malformedFiles`, and `get()` throws for it. That includes an unknown status, a data
file with no note or beside an untyped note, and a typed note whose data file is missing, unparseable,
or doesn't match.

Typed notes are two files: `<id>.md` names `schema`, `schema_version`, and the `data_sha256` of
`<id>.json` (`{schema, version, data}`). `write()` writes the data file first and the note second,
each through a temporary file and a rename. An interrupted pair leaves an orphan data file or a hash
mismatch, and both are reported on read. Note ids that could leave the notes directory are refused
(`checkId`).

`src/notes/schemas.ts` holds the shipped schemas as `name@version`: `struct_field_list@2`,
`offset_table@1`, `algorithm_params@1`, and `problem_report@1`. The `ask` section of
`house-rules/default.md` names `problem_report@1`, so a version bump changes that bullet too.
`notes-test` pins a sha256 of each one's JSON Schema, so changing a shape means a new version, never
an edit under the old one. Records of another version, or that fail validation, are reported in
`note_query`'s `invalid` and `note_get`'s `validation`, never treated as current.
`src/notes/query.ts` checks a filter's parameters against the schema's JSON Schema before running it,
so an unknown field is an error, not an empty result.

`index.ts` keeps one `NoteStore` per process, keyed by the expanded `notesDir`. A changed `notesDir`
gets a new store, and the old one's watcher is closed.

`src/notes/search.ts` is Okapi BM25 (k1 1.2, b 0.75) with a 3x title/tag boost over an inverted
index. A typed note's schema name and every key and value of its data are indexed at body weight with
`dataTokens`, which keeps numbers and short tokens whole. Queries are tokenized both ways. The
tokenizer's rules are user-approved and pinned by `notes-test`; don't change them silently. Cache
invalidation keys:

| Cache | Keyed / invalidated by |
|---|---|
| file hashes (`hashCache`) | `mtimeMs:size` |
| parsed notes (`NoteStore.cache`) | `mtimeMs:size` of the note **and** of its `.json` data file |
| directory listing (`listCache`) | `fs.watch` dirty flag **plus** a 2s wall-clock backstop |
| tokenized docs (`docCache`) | `WeakMap` on `Note` object identity |

The watcher is never the correctness boundary; keep the backstop. `store.write()` sets `dirty`
itself. `scan()` must replace the `Note` object whenever its file changes, or `docCache` goes stale.

Stamps and drift resolve against the roots of the project named in the note's own `repo` (else
`defaultIndex`, else the only enabled project), looked up per note, never per query.
- A `FileStamp` records its alias's configured path in `root`; absent means the main root, which is
  how stamps written before roots existed read.
- A relative path is stamped in the one root that holds it. In two roots it is an error. With no
  resolvable project it is an error (absolute paths need none).
- Drift reports `unresolved`, with a reason, when the project or alias can't be found.

Function stamps (`src/notes/functions.ts`) are taken from and compared with the note's own project, which
must provide the `functions` capability (user decisions):
- A function is identified by its name, unless its symbol source is `DEFAULT`: that name is only its
  address, so its entry identifies it.
- `unchanged`, `changed`, `moved` (by name, same hash, new entry), `renamed` (name gone, same hash at the
  entry), `missing`, `unresolved`. Functions that merely share the hash are listed as `candidates`, never
  chosen: small stubs share hashes. Several functions with the name are told apart by the entry, then the
  hash, and are otherwise `unresolved`.
- `moved` and `renamed` are the same code, so they neither demote a note nor raise its caveat.
- A stale export is still compared, and flagged `stale_export` with `stale_reason`.
- `index.ts` opens the projects a call needs (`functionRepos`, `openFunctions`) through the registry's
  adapter before the synchronous note tool runs. Never open an adapter or an index from `src/notes/`.

### `sm` CLI: verified counts, not silent drops

Every command reports read / matched / skipped / error counts and supports `--json`. Exit 3 means
the result is incomplete (unparseable lines, ragged rows, duplicates found, a `--lines`/`--bytes`
range past EOF); exit 1 means bad input or an unreadable path. Numeric flags go through
`numberFlag`, so a typo is an error rather than a disabled limit. When adding a subcommand, register
it in `COMMANDS` and `USAGE` in `scripts/cli/main.mjs`, share flag parsing via
`scripts/cli/args.mjs`, and cover it in `cli-test.mjs`.
