#!/usr/bin/env node
/**
 * End-to-end suite: starts the built server over stdio against Laravel fixtures and a temporary
 * config, and calls every tool, checking what comes back, including the failure paths: a project
 * with an alias root, a query scoped to two projects, a duplicate project name, adding a project,
 * typed notes, a notes directory changed mid-session, and a plan-mode import through the real hook chain
 * (the plan-mode-import hook, the plan-identity stamp, the server), and plan_resolve_task through the
 * real plan-identity hook, which looks the user's quote up in a transcript.
 * A second server runs with no config at all. Needs `npm run build`; never reads the real config or
 * notes.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import crossSpawn from "cross-spawn";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const entry = join(scriptsDir, "..", "dist", "index.js");
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "stackmap-smoke-")));
const repo = join(sandbox, "app-repo");
const pkg = join(sandbox, "pkg-repo");
const otherRepo = join(sandbox, "other-repo");
const home = join(sandbox, "home");

let failed = 0;
const check = (label, cond, detail = "") => {
  if (!cond) failed++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : `  <- ${detail}`}`);
};
const write = (base, rel, text) => {
  const p = join(base, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
};

/** Tools whose JSON answer came back indented, which costs context and tells the model nothing. */
const indented = new Set();

async function connect(env) {
  // USERPROFILE too: os.homedir() reads it on Windows, so the no-config server never sees the real home.
  const base = { ...process.env, HOME: home, USERPROFILE: home };
  delete base.STACKMAP_CONFIG;
  delete base.XDG_CONFIG_HOME;
  const client = new Client({ name: "stackmap-smoke", version: "1" }, { capabilities: {} });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry], env: { ...base, ...env } }));
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content?.[0]?.text ?? "";
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      // error results are plain text
    }
    if (body !== null && text !== JSON.stringify(body)) indented.add(name);
    return { isError: Boolean(r.isError), text, body, show: text.slice(0, 300) };
  };
  return { client, call };
}

const LARAVEL = (psr4) => JSON.stringify({ require: { "laravel/framework": "^13.0" }, autoload: { "psr-4": psr4 } });
// No artisan file: detection comes from composer.json's dependencies.
write(repo, "composer.json", LARAVEL({ "App\\": "app/" }));
write(repo, "app/Contracts/PaymentContract.php", "<?php\nnamespace App\\Contracts;\ninterface PaymentContract {}\n");
write(repo, "app/Services/StripePayment.php", "<?php\nnamespace App\\Services;\nuse App\\Contracts\\PaymentContract;\nclass StripePayment implements PaymentContract {}\n");
write(repo, "app/Services/Invoice.php", "<?php\nnamespace App\\Services;\nclass Invoice {}\n");
write(repo, "app/Providers/AppServiceProvider.php", `<?php
namespace App\\Providers;

use App\\Contracts\\PaymentContract;
use App\\Services\\StripePayment;
use App\\Services\\Invoice;

class AppServiceProvider
{
    public function register(): void
    {
        $this->app->bind(PaymentContract::class, StripePayment::class);
        $this->app->when(Invoice::class)->needs('$currency')->give(fn () => 'EUR');
        $this->app->singleton($this->key(), StripePayment::class);
        Route::bind('invoice', fn ($id) => $id);
    }
}
`);
// An alias root of the fixture project: a package with its own PSR-4 map.
write(pkg, "composer.json", JSON.stringify({ autoload: { "psr-4": { "Pkg\\": "src/" } } }));
write(pkg, "src/Ledger.php", "<?php\nnamespace Pkg;\ninterface Ledger {}\n");
write(pkg, "src/Providers/LedgerProvider.php", "<?php\nnamespace Pkg\\Providers;\nclass LedgerProvider { public function register(): void { $this->app->bind(\\Pkg\\Ledger::class, \\App\\Services\\Invoice::class); } }\n");
// A second project.
write(otherRepo, "composer.json", LARAVEL({ "Other\\": "app/" }));
write(otherRepo, "app/Providers/OtherProvider.php", "<?php\nnamespace Other\\Providers;\nclass OtherProvider { public function register(): void { $this->app->bind(\\Other\\A::class, \\Other\\B::class); $this->app->extend(\\Other\\A::class, fn ($a) => $a); } }\n");
write(otherRepo, "app/Http/UserController.php", "<?php\nnamespace Other\\Http;\nclass UserController { public function show(#[\\Illuminate\\Container\\Attributes\\CurrentUser] \\Other\\User $user) {} }\n");

// A Ghidra project as the adapter reads one: a .gpr, the program database its staleness check reads,
// and one export written by hand (stackmap never runs Ghidra, so a fixture is just JSON).
const ghidraRoot = join(sandbox, "bin-project");
{
  const db = join(ghidraRoot, "binaries.rep", "idata", "00", "~00000000.db");
  mkdirSync(db, { recursive: true });
  writeFileSync(join(db, "db.7.gbf"), "program database");
  write(ghidraRoot, "binaries.rep/idata/~index.dat", "VERSION=1\n/\n  00000000:game.exe:fileid7\nNEXT-ID:1\nMD5:d41d8cd98f00b204e9800998ecf8427e\n");
  write(ghidraRoot, "binaries.gpr", "");
  const stat = statSync(join(db, "db.7.gbf"));
  write(ghidraRoot, "binaries.stackmap/game.exe.json", JSON.stringify({
    format_version: 4,
    exporter: { script: "StackmapExport", ghidra_version: "12.1.3", exported_at: "2026-09-17T00:00:00Z", decompile_timeout_seconds: 60 },
    project: { location: `${ghidraRoot}/`, name: "binaries", gpr: join(ghidraRoot, "binaries.gpr") },
    program_database: { file_id: "fileid7", folder: "00/~00000000.db", file: "db.7.gbf", version: 7, size: stat.size, mtime_ms: stat.mtimeMs },
    program: {
      path: "/game.exe", name: "game.exe", executable_path: "C:/game.exe", executable_format: "Portable Executable (PE)",
      language: "x86:LE:32:default", compiler: "windows", image_base: "0x400000", pointer_size: 4, big_endian: false,
      info: { Analyzed: "true", "PDB Loaded": "true" },
    },
    memory_blocks: [{ name: ".text", start: "0x401000", end: "0x401fff", size: 4096, read: true, write: false, execute: true, initialized: true, overlay: false }],
    undefined_string_min_length: 4,
    strings: [{ address: "0x402000", value: "SAVE.WAD", length: 9, type: null, defined: false }],
    pointer_scan: { widths: [4], blocks_scanned: [".data"] },
    pointer_hits: [{ address: "0x403000", target: "0x402000", width: 4 }],
    types: [{
      path: "/game.pdb/SaveHeader", name: "SaveHeader", kind: "struct", size: 12, zero_length: false, alignment: 4,
      packing_enabled: true, explicit_packing: -1, description: null, source_archive: "game.exe",
      fields: [
        { name: "magic", offset: 0, size: 4, type: "uint", type_path: "/uint", comment: null },
        { name: "flags", offset: 4, size: 1, type: "uint", type_path: "/uint", bit_offset: 0, bit_size: 3, comment: null },
        { name: null, offset: 8, size: 4, type: "Slot", type_path: "/game.pdb/SaveHeader/Slot", comment: "anonymous union" },
      ],
    }, {
      path: "/game.pdb/SaveHeader/Slot", name: "Slot", kind: "union", size: 4, zero_length: false, alignment: 4,
      packing_enabled: true, explicit_packing: -1, description: null, source_archive: "game.exe",
      fields: [{ name: "index", offset: 0, size: 4, type: "uint", type_path: "/uint", comment: null }],
    }, {
      path: "/game.pdb/Difficulty", name: "Difficulty", kind: "enum", size: 4, alignment: 4, description: null, source_archive: "game.exe",
      values: [{ name: "EASY", value: "0", comment: null }, { name: "NIGHTMARE", value: "4", comment: "no saves" }],
    }],
    data: [
      { address: "0x402000", name: "s_SAVE.WAD_00402000", primary: true, source: "DEFAULT", type: null, type_path: null, size: null, inside: null, value: null,
        refs_to: [["0x401006", "0x402000", "DATA"], ["0x403000", "0x402000", "DATA"]], refs_from: [] },
      { address: "0x403000", name: "g_save_path", primary: true, source: "USER_DEFINED", type: "char *", type_path: "/char *", size: 4, inside: null, value: "s_SAVE.WAD_00402000",
        refs_to: [], refs_from: [["0x403000", "0x402000", "DATA"]] },
    ],
    comments: [
      { address: "0x401000", kind: "plate", text: "Reads the save slot." },
      { address: "0x401006", kind: "eol", text: "the save archive" },
      { address: "0x402000", kind: "repeatable", text: "opened by every save" },
    ],
    instructions: [
      ["0x401000", "0x401000", "PUSH EBP", [], [], []],
      ["0x401001", "0x401000", "MOV EAX,0x1a0", ["0x1a0"], [], []],
      ["0x401006", "0x401000", "PUSH 0x402000", [], [["0x402000", "DATA", 0]], [[0, 5, 8, "scalar", "0x402000"]]],
    ],
    functions: [{
      name: "load_save", entry: "0x401000", size: 16, body: [["0x401000", "0x40100f"]], signature: "int load_save(char *)",
      calling_convention: "__cdecl", noreturn: false, thunk_of: null, source: "IMPORTED",
      refs_to: [["0x401500", "0x401400", "UNCONDITIONAL_CALL", true]], callees: [], computed_calls_unresolved: 2,
      decompile: "ok", pseudocode: "int load_save(char *path)\n{\n  return 0;\n}\n",
    }, {
      name: "main_menu", entry: "0x401400", size: 512, body: [["0x401400", "0x4015ff"]], signature: "void main_menu(void)",
      calling_convention: "__cdecl", noreturn: false, thunk_of: null, source: "IMPORTED",
      refs_to: [], callees: ["0x401000"], computed_calls_unresolved: 0,
      decompile: "ok", pseudocode: "void main_menu(void)\n{\n  load_save(0);\n}\n",
    }],
    counts: {
      data_labels: 2, labels_on_instructions: 0, labels_not_in_memory: 0, defined_data_without_label: 0, comments: 3, comment_addresses_not_exported: 0,
      functions: 2, function_bytes: 528, decompiled: 2, decompile_failed: 0, decompile_timeout: 0,
    },
    export_seconds: 0.2,
  }));
}

const configPath = join(sandbox, "config.json");
const config = {
  guard: { enabled: true },
  indexes: [
    { name: "fixture", root: repo, aliases: [{ path: pkg, include: ["src"] }] },
    { name: "other", root: otherRepo },
    { name: "fixture", root: otherRepo },
    { name: "binary", root: ghidraRoot },
  ],
  defaultIndex: "fixture",
  notesDir: join(sandbox, "notes"),
  plans: { dir: join(sandbox, "plans") },
};
writeFileSync(configPath, JSON.stringify(config));

try {
  console.log("-- tools --");
  const { client, call } = await connect({ STACKMAP_CONFIG: configPath });
  try {
    const listed = (await client.listTools()).tools;
    const names = listed.map((t) => t.name).sort().join();
    check("lists all twenty-two tools", names === [
      "note_get", "note_query", "note_schemas", "note_search", "note_supersede", "note_write",
      "plan_add_task", "plan_close", "plan_create", "plan_list", "plan_resolve_task", "plan_select", "plan_status", "plan_update_task",
      "stackmap_add_index", "stackmap_bindings", "stackmap_get_data", "stackmap_get_function", "stackmap_get_type", "stackmap_indexes", "stackmap_resolve", "stackmap_xref",
    ].join(), names);
    const interactive = listed.filter((t) => t._meta?.["anthropic/requiresUserInteraction"] === true).map((t) => t.name);
    check("only plan_resolve_task always asks the user", interactive.join() === "plan_resolve_task", interactive.join());
    check("every plan tool declares the _stackmap stamp", listed.filter((t) => t.name.startsWith("plan_")).every((t) => t.inputSchema.properties?._stackmap?.type === "object"));

    console.log("\n-- stackmap_indexes --");
    let r = await call("stackmap_indexes");
    const row = r.body?.indexes?.find((i) => i.name === "fixture");
    check("reports the config path and the fixture project", r.body?.configPath === configPath && row?.enabled === true && row?.adapter === "laravel", r.show);
    check("counts each edge kind separately, across both roots", row?.containerBindings === 3 && row?.contextualBindings === 1 && row?.declarationEdges === 1, JSON.stringify(row));
    check("counts computed sites and skipped calls", row?.computedAbstractSites === 1 && row?.skippedNonContainerCalls === 1, JSON.stringify(row));
    check("lists each root, the alias first, with its own counts", row?.roots?.map((x) => x.kind).join() === "alias,root" && row.roots[0].path === pkg && row.roots[0].filesScanned === 2, JSON.stringify(row?.roots));
    check("reports the duplicate entry that was not loaded", r.body?.notLoaded?.length === 1 && r.body.notLoaded[0].kind === "duplicate" && r.body.notLoaded[0].entry === 2, JSON.stringify(r.body?.notLoaded));

    console.log("\n-- stackmap_resolve --");
    r = await call("stackmap_resolve", { symbol: "App\\Contracts\\PaymentContract" });
    let hit = r.body?.results?.[0];
    check("results come per project, the default one when scope is omitted", r.body?.scope?.join() === "fixture" && hit?.index === "fixture", r.show);
    check("finds the contract's file, with its root", hit?.exists === true && hit.files?.[0]?.path === "app/Contracts/PaymentContract.php" && hit.files[0].root === repo, JSON.stringify(hit?.files));
    check("a container binding goes in implementedBy", hit?.implementedBy?.length === 1 && hit.implementedBy[0].concrete === "App\\Services\\StripePayment", JSON.stringify(hit?.implementedBy));
    check("the implements declaration goes in subtypes, not implementedBy", hit?.subtypes?.length === 1 && hit.subtypes[0].concrete === "App\\Services\\StripePayment", JSON.stringify(hit?.subtypes));
    check("every query carries the duplicate-name caveat", r.body?.caveats?.some((c) => /reuses the name "fixture"/.test(c)), JSON.stringify(r.body?.caveats));
    r = await call("stackmap_resolve", { symbol: "Pkg\\Ledger" });
    hit = r.body?.results?.[0];
    check("a symbol in the alias root resolves there, bound from the alias's own provider",
      hit?.files?.[0]?.root === pkg && hit.files[0].path === "src/Ledger.php" && hit.implementedBy?.[0]?.root === pkg && hit.implementedBy[0].declaredIn === "src/Providers/LedgerProvider.php", r.show);
    r = await call("stackmap_resolve", { symbol: "App\\Services\\Invoice" });
    check("a contextual override goes in injections", r.body?.results?.[0]?.injections?.length === 1 && r.body.results[0].injections[0].abstract === "$currency", r.show);
    r = await call("stackmap_resolve", { symbol: "App\\Nope\\Missing" });
    hit = r.body?.results?.[0];
    check("an unknown symbol says it isn't a negative claim", r.isError === false && hit?.exists === false && /not a claim that nothing implements it/.test(hit?.note ?? ""), r.show);
    check("…and carries caveats, naming each root", Array.isArray(hit?.caveats) && hit.caveats.some((c) => c.includes(`alias ${pkg}`)) && hit.caveats.some((c) => c.includes(`root ${repo}`)), JSON.stringify(hit?.caveats));

    console.log("\n-- stackmap_bindings --");
    r = await call("stackmap_bindings");
    check("defaults to container + contextual edges across the project's roots", r.body?.kind === "bindings" && r.body?.total === 4 && r.body?.matchedByKind?.container === 3 && r.body?.matchedByKind?.contextual === 1, r.show);
    check("reports computed abstracts", r.body?.computedAbstract === 1, r.show);
    check("each edge is tagged with its project and root", r.body?.edges?.every((e) => e.index === "fixture" && (e.root === repo || e.root === pkg)), r.show);
    check("the alias's edges come before the main root's", r.body?.edges?.[0]?.root === pkg, JSON.stringify(r.body?.edges?.map((e) => e.root)));
    r = await call("stackmap_bindings", { kind: "declaration" });
    check("kind=declaration returns declaration edges only", r.body?.total === 1 && r.body?.edges?.[0]?.kind === "declaration", r.show);
    r = await call("stackmap_bindings", { kind: "all", filter: "stripe" });
    check("filter matches case-insensitively across fields", r.body?.matched === 3 && r.body?.total === 5, r.show);
    r = await call("stackmap_bindings", { kind: "all", limit: 2, offset: 4 });
    check("limit and offset page through the table", r.body?.returned === 1 && r.body?.edges?.length === 1 && r.body?.offset === 4, r.show);

    r = await call("stackmap_bindings", { scope: ["fixture", "other"] });
    check("a scope of two projects reports totals per project", r.body?.scope?.join() === "fixture,other" && r.body?.totalByIndex?.fixture === 4 && r.body?.totalByIndex?.other === 2 && r.body?.total === 6, r.show);
    r = await call("stackmap_bindings", { scope: ["fixture", "other"], offset: 4, limit: 1 });
    check("paging crosses from one project into the next", r.body?.edges?.length === 1 && r.body.edges[0].index === "other" && r.body.edges[0].abstract === "Other\\A", r.show);
    r = await call("stackmap_resolve", { symbol: "Other\\A", scope: ["other", "fixture"] });
    check("resolve returns one result per project, in scope order", r.body?.results?.map((x) => x.index).join() === "other,fixture" && r.body.results[0].implementedBy?.length === 1 && r.body.results[1].implementedBy?.length === 0, r.show);
    check("an extend() decorator is in its own field, with a lifetime on the binding beside it",
      r.body?.results?.[0]?.extensions?.length === 1 && r.body.results[0].extensions[0].via === "container:extend" && r.body.results[0].extensions[0].concrete === null &&
        r.body.results[0].implementedBy[0].lifetime === "bind" && Array.isArray(r.body.results[0].tags), r.show);
    r = await call("stackmap_bindings", { scope: ["other"], kind: "extension" });
    check("kind=extension returns extension edges only", r.body?.total === 1 && r.body?.edges?.[0]?.kind === "extension" && r.body.edges[0].abstract === "Other\\A", r.show);
    check("the table's caveats carry each project's count of attributes read but not made edges, without sites",
      r.body?.caveats?.some((c) => c.startsWith("other: 1 contextual attribute(s)") && c.includes("methodParameterAttributes") && !c.includes("UserController.php")), JSON.stringify(r.body?.caveats));

    console.log("\n-- rejected calls --");
    r = await call("stackmap_bindings", { kind: "nonsense" });
    check("unknown kind", r.isError && /unknown kind "nonsense"/.test(r.text), r.show);
    r = await call("stackmap_resolve", { symbol: "" });
    check("empty symbol", r.isError && /non-empty 'symbol'/.test(r.text), r.show);
    r = await call("stackmap_bindings", { index: "fixture" });
    check("the old 'index' argument says it was replaced by 'scope'", r.isError && /"index" was replaced by "scope"/.test(r.text), r.show);
    r = await call("stackmap_bindings", { scope: ["no-such-index"] });
    check("an unknown project in scope", r.isError && /no enabled index named "no-such-index"\. Known: fixture, other/.test(r.text), r.show);
    r = await call("stackmap_bindings", { scope: [] });
    check("an empty scope", r.isError && /non-empty list/.test(r.text), r.show);
    r = await call("stackmap_bindings", { limit: "ten" });
    check("a non-numeric limit is an error, not a silent default", r.isError && /'limit' must be a number of at least 1, got "ten"/.test(r.text), r.show);
    r = await call("stackmap_bindings", { kind: { all: true } });
    check("a kind that isn't a string is an error, not the default", r.isError && /'kind' must be a non-empty string, got \{"all":true\}/.test(r.text), r.show);
    r = await call("stackmap_bindings", { filter: ["stripe"] });
    check("a filter that isn't a string is an error, not ignored", r.isError && /'filter' must be a non-empty string, got \["stripe"\]/.test(r.text), r.show);
    r = await call("note_write", { title: "tagged", body: "x", tags: [{ name: "payments" }] });
    check("a note tag that is an object is an error, not \"[object Object]\"", r.isError && /tags\[0\] = \{"name":"payments"\}/.test(r.text) && !r.text.includes("[object Object]"), r.show);
    r = await call("stackmap_resolve", { symbol: "X", bogus: 1 });
    check("an undeclared argument is an error, not ignored", r.isError && /unknown argument "bogus"/.test(r.text), r.show);

    console.log("\n-- notes --");
    r = await call("note_write", {
      title: "Payments bind to Stripe",
      body: "AppServiceProvider binds PaymentContract to StripePayment.",
      files: ["app/Services/StripePayment.php", "src/Ledger.php"],
      tags: ["payments"],
      repo: "fixture",
    });
    check("note_write stamps files in whichever root holds them", r.body?.written === "payments-bind-to-stripe" && r.body?.stampedFiles === 2, r.show);
    r = await call("note_search", { query: "stripe payments", repo: "fixture" });
    check("note_search finds it with clean drift", r.body?.results?.[0]?.id === "payments-bind-to-stripe" && r.body.results[0].drift?.every((d) => d.state === "unchanged") && r.body.results[0].drift[1].root === pkg, r.show);
    appendFileSync(join(repo, "app/Services/StripePayment.php"), "// changed after the note\n");
    r = await call("note_get", { id: "payments-bind-to-stripe" });
    check("note_get reports the file changed underneath the note", r.body?.found === true && r.body?.drift?.[0]?.state === "changed" && r.body.drift[1].state === "unchanged", r.show);
    r = await call("note_get", { id: "payments-bind-to-stripe", repo: "fixture" });
    check("note_get rejects an argument it doesn't declare", r.isError && /unknown argument "repo"/.test(r.text), r.show);
    r = await call("note_write", { title: "nowhere", body: "x", files: ["app/x.php"], repo: "no-such-project" });
    check("note_write with relative files and no resolvable project is an error", r.isError && /can't stamp "app\/x\.php"/.test(r.text), r.show);
    await call("note_write", { title: "Payments bind to Adyen", body: "Replaced Stripe.", repo: "fixture" });
    r = await call("note_supersede", { old_id: "payments-bind-to-stripe", new_id: "payments-bind-to-adyen" });
    check("note_supersede updates both notes", r.body?.updated?.length === 2, r.show);
    r = await call("note_get", { id: "payments-bind-to-stripe" });
    check("the old note is demoted and back-linked, not deleted", r.body?.status === "superseded" && r.body?.supersededBy?.includes("payments-bind-to-adyen"), r.show);
    r = await call("note_write", { title: "x", body: "y", status: "bogus" });
    check("an invalid status is an error", r.isError, r.show);
    r = await call("note_supersede", { old_id: "nope", new_id: "also-nope" });
    check("superseding unknown ids is an error", r.isError, r.show);

    console.log("\n-- typed notes --");
    r = await call("note_schemas");
    check("note_schemas lists the four shipped schemas with their JSON Schema", r.body?.schemas?.map((s) => s.name).join() === "struct_field_list,offset_table,algorithm_params,problem_report" && r.body.schemas.every((s) => s.jsonSchema?.type === "object"), r.show);
    const layout = { name: "Header", size: 8, align: 4, fields: [{ name: "magic", offset: 0, size: 4, type: "u32" }, { name: "flags", offset: 4, size: 4, type: "uint32_t" }] };
    r = await call("note_write", { title: "Header layout", body: "The save header.", schema: "struct_field_list", data: layout, repo: "fixture", verified_on: "2026-09-14" });
    check("note_write stores a typed record beside the note", r.body?.written === "header-layout" && r.body?.schema === "struct_field_list" && r.body?.schemaVersion === 2 && JSON.parse(readFileSync(r.body.dataPath, "utf8")).data.fields.length === 2, r.show);
    r = await call("note_query", { schema: "struct_field_list", filter: { operator: "and", conditions: [{ parameter: "fields[].type", comparator: "STARTS_WITH", value: "UINT" }] } });
    check("note_query finds it by any element, case-insensitively, with its data as stored", r.body?.matched === 1 && JSON.stringify(r.body.records[0].data) === JSON.stringify(layout) && r.body.invalid?.length === 0 && r.body.malformedFiles?.length === 0, r.show);
    r = await call("note_search", { query: "u32" });
    check("note_search finds a typed note by a short data value and names its schema", r.body?.results?.[0]?.id === "header-layout" && r.body.results[0].schema === "struct_field_list", r.show);
    r = await call("note_write", { title: "Header layout", body: "x", schema: "offset_table", data: { subject: "s", base: "b", entries: [{ name: "n", offset: "0x0" }] } });
    check("rewriting a typed note under another schema is an error", r.isError && /changing it to offset_table is not allowed/.test(r.text), r.show);
    r = await call("note_write", { title: "Bad", body: "x", schema: "offset_table", data: { subject: "s", base: "b", entries: [{ name: "n", offset: "16" }] } });
    check("invalid data is an error naming the issue", r.isError && /entries\.0\.offset: must be a hex string/.test(r.text), r.show);
    r = await call("note_write", { title: "Bad", body: "x", schema: "no_such_schema", data: {} });
    check("the schema argument is checked against the shipped names", r.isError && /no_such_schema/.test(r.text), r.show);
    r = await call("note_query", { schema: "struct_field_list", filter: { operator: "and", conditions: [{ parameter: "fields[].typo", comparator: "EQUAL", value: "x" }] } });
    check("note_query rejects a parameter the schema doesn't have", r.isError && /no field "typo"/.test(r.text), r.show);
    r = await call("note_query", { schema: "struct_field_list", limit: "all" });
    check("note_query rejects a non-numeric limit", r.isError && /'limit' must be a number/.test(r.text), r.show);
    r = await call("note_write", { title: "Deploy key rejected", body: "The staging deploy key was refused with a permission error; the deploy did not run.", schema: "problem_report", data: { kind: "bad-credential", blocking: true } });
    check("note_write stores a problem report under problem_report@1", r.body?.written === "deploy-key-rejected" && r.body?.schema === "problem_report" && r.body?.schemaVersion === 1, r.show);
    await call("note_write", { title: "Formatter exits 0 without output", body: "The formatter printed nothing and changed nothing; formatted by hand.", schema: "problem_report", data: { kind: "tool-failed-silently", blocking: false } });
    r = await call("note_query", { schema: "problem_report", filter: { operator: "and", conditions: [{ parameter: "blocking", comparator: "EQUAL", value: true }] } });
    check("note_query on blocking: true returns only the report that stopped the work", r.body?.matched === 1 && r.body.records[0].id === "deploy-key-rejected" && JSON.stringify(r.body.records[0].data) === JSON.stringify({ kind: "bad-credential", blocking: true }) && r.body.invalid?.length === 0, r.show);
    r = await call("note_write", { title: "Bad report", body: "x", schema: "problem_report", data: { kind: "network", blocking: true } });
    check("a problem report with an unknown kind is an error", r.isError && /does not validate against problem_report@1/.test(r.text) && /- kind: /.test(r.text), r.show);
    r = await call("note_write", { id: "../outside", title: "x", body: "y" });
    check("a note id that leaves the notes directory is an error", r.isError && /is not allowed/.test(r.text), r.show);

    console.log("\n-- compiled programs, from a Ghidra export --");
    {
      let r = await call("stackmap_indexes");
      const row = r.body?.indexes?.find((i) => i.name === "binary");
      check("a directory holding a .gpr is served by the ghidra adapter", row?.adapter === "ghidra" && row?.roots?.[0]?.projects === 1, JSON.stringify(row));

      r = await call("stackmap_get_function", { name: "load_save", scope: ["binary"], disassembly: 3 });
      let fn = r.body?.results?.[0]?.value?.matches?.[0];
      check("stackmap_get_function returns the function with its pseudocode, naming its program",
        fn?.program === "/game.exe" && fn?.signature === "int load_save(char *)" && fn?.pseudocode?.includes("return 0;") && fn?.computed_calls_unresolved === 2, r.show);
      check("…its callers and its disassembly", fn?.callers?.[0]?.from === "0x401500" && fn?.disassembly?.length === 3, JSON.stringify({ callers: fn?.callers, disassembly: fn?.disassembly }));
      check("…its plate comment, and an instruction's comment inline", fn?.plate_comment === "Reads the save slot." && fn?.disassembly?.[2]?.comments?.[0]?.text === "the save archive" && !r.text.includes("opened by every save"), JSON.stringify(fn));
      r = await call("stackmap_get_function", { name: "load_save", scope: ["binary"], related_comments: true });
      check("related_comments adds the comments at what the function references", r.body?.results?.[0]?.value?.matches?.[0]?.related_comments?.some((c) => c.address === "0x402000" && c.kind === "repeatable"), r.show);
      r = await call("stackmap_get_function", { name: "load_save", scope: ["binary"], related_comments: "yes" });
      check("related_comments must be a boolean", r.isError && /'related_comments' must be true or false, got "yes"/.test(r.text), r.show);
      r = await call("stackmap_get_function", { address: "0x401008", scope: ["binary"] });
      check("…and is found by an address inside the body", r.body?.results?.[0]?.value?.matches?.[0]?.entry === "0x401000", r.show);
      r = await call("stackmap_get_function", { name: "load_save", address: "0x401000", scope: ["binary"] });
      check("passing both name and address is an error", r.isError && /pass exactly one of 'name' or 'address'/.test(r.text), r.show);
      r = await call("stackmap_get_function", { scope: ["binary"] });
      check("passing neither is an error too", r.isError && /pass exactly one of 'name' or 'address'/.test(r.text), r.show);

      r = await call("stackmap_get_function", { name: "load_save", scope: ["binary"], callgraph: { direction: "callers", depth: 2 } });
      check("callgraph returns the tree of callers alone, without pseudocode, as compact JSON",
        JSON.stringify(r.body?.results?.[0]?.value?.matches) === JSON.stringify([{ program: "/game.exe", root: ghidraRoot, name: "load_save", entry: "0x401000", callgraph: {
          nodes: 2, tree: { name: "load_save", entry: "0x401000", callers: [{ name: "main_menu", entry: "0x401400" }] } } }]) && !r.text.includes("\n"), r.show);
      r = await call("stackmap_get_function", { name: "a", scope: ["binary"], callgraph: { direction: "callees", depth: 1 } });
      const plain = await call("stackmap_get_function", { name: "a", scope: ["binary"] });
      const [tree, record] = [r, plain].map((x) => x.body?.results?.[0]?.value);
      check("a name matching several functions gives one tree by default, and total counts the rest", tree?.matches?.length === 1 && tree.total === 2 && record?.matches?.length === 2, `${r.show} / ${plain.show}`);
      r = await call("stackmap_get_function", { name: "load_save", scope: ["binary"], callgraph: { direction: "callers", depth: 2 } });
      check("…and its caveats say how many calls could reach it through a pointer", r.body?.results?.[0]?.value?.caveats?.some((c) => /2 call\(s\) in this program go through a pointer/.test(c)), r.show);
      r = await call("stackmap_get_function", { name: "load_save", scope: ["binary"], disassembly: 1, details: true, callgraph: { direction: "callers", depth: 1 } });
      fn = r.body?.results?.[0]?.value?.matches?.[0];
      check("details brings the pseudocode and disassembly back beside the tree", fn?.pseudocode?.includes("return 0;") && fn?.disassembly?.length === 1 && fn?.callgraph?.nodes === 2, r.show);
      r = await call("stackmap_get_function", { name: "load_save", scope: ["binary"], disassembly: 1, callgraph: { direction: "callers", depth: 1 } });
      check("disassembly with callgraph but no details is an error, not left out", r.isError && /'disassembly' can't be returned with 'callgraph' alone.*pass details: true/.test(r.text), r.show);
      r = await call("stackmap_get_function", { name: "load_save", scope: ["binary"], details: false });
      check("details without callgraph is an error", r.isError && /'details' goes with 'callgraph'/.test(r.text), r.show);
      r = await call("stackmap_get_function", { name: "load_save", scope: ["binary"], callgraph: { direction: "callers", depth: 0 } });
      check("a callgraph depth below 1 is an error showing the value", r.isError && /'callgraph\.depth' must be a whole number of at least 1, got 0\./.test(r.text), r.show);

      r = await call("stackmap_get_type", { name: "SaveHeader", scope: ["binary"] });
      const type = r.body?.results?.[0]?.value?.matches?.[0];
      check("stackmap_get_type returns the layout with sizes and alignment", type?.size === 12 && type?.align === 4 && type?.fields?.length === 3, r.show);
      check("…a bitfield's position", type?.fields?.[1]?.bit_offset === 0 && type?.fields?.[1]?.bit_size === 3, JSON.stringify(type?.fields?.[1]));
      check("…and an anonymous member nested with its own layout",
        type?.fields?.[2]?.anonymous === true && type.fields[2].name === null && type.fields[2].layout?.name === "Slot" && type.fields[2].layout.fields[0].name === "index",
        JSON.stringify(type?.fields?.[2]));

      r = await call("stackmap_get_type", { name: "Difficulty", scope: ["binary"] });
      check("stackmap_get_type returns an enum with its values", JSON.stringify(r.body?.results?.[0]?.value?.matches?.[0]?.values) === '[{"name":"EASY","value":"0","comment":null},{"name":"NIGHTMARE","value":"4","comment":"no saves"}]', r.show);

      r = await call("stackmap_get_data", { name: "g_save_path", scope: ["binary"] });
      const global = r.body?.results?.[0]?.value?.matches?.[0];
      check("stackmap_get_data returns a global with its type, size and value", global?.program === "/game.exe" && global?.type === "char *" && global?.size === 4 && global?.value === "s_SAVE.WAD_00402000", r.show);
      check("…and its references, Ghidra's and stackmap's pointer scan's, naming the label they reach",
        JSON.stringify(global?.references?.from?.map((x) => [x.via, x.data?.name])) === '[["reference","s_SAVE.WAD_00402000"],["pointer word (4 bytes)","s_SAVE.WAD_00402000"]]', JSON.stringify(global?.references));
      r = await call("stackmap_get_data", { address: "0x402000", scope: ["binary"] });
      const label = r.body?.results?.[0]?.value?.matches?.[0];
      check("…a label on untyped bytes is found by address, with its repeatable comment marked",
        label?.type === null && label?.value === null && label?.comments?.[0]?.kind === "repeatable" && label?.references?.to?.some((x) => x.function?.name === "load_save"), r.show);
      r = await call("stackmap_get_data", { name: "g_save_path", scope: ["binary"], max_bytes: 4 });
      check("…and max_bytes cuts the value, reporting the full size",
        r.body?.results?.[0]?.value?.matches?.[0]?.value === "s_SA" && JSON.stringify(r.body.results[0].value.matches[0].value_cut) === '{"shown_bytes":4,"full_bytes":19}', r.show);
      r = await call("stackmap_get_data", { name: "g_save_path", scope: ["binary"], max_bytes: "4" });
      check("a max_bytes that isn't a number is an error", r.isError && /'max_bytes' must be a number of at least 1, got "4"/.test(r.text), r.show);
      r = await call("stackmap_get_data", { scope: ["binary"] });
      check("stackmap_get_data needs a name or an address", r.isError && /pass exactly one of 'name' or 'address'/.test(r.text), r.show);
      // A PHP project in scope answers for itself; the Ghidra one still answers.
      r = await call("stackmap_get_data", { name: "g_save_path", scope: ["binary", "other"] });
      check("a Laravel project can't answer stackmap_get_data, and says which capability is missing",
        r.body?.results?.[0]?.value?.matches?.length === 1 && r.body?.results?.[1]?.error?.includes('stackmap_get_data needs the "data" capability, which index "other" (adapter "laravel")'), r.show);

      r = await call("stackmap_xref", { string: "SAVE.WAD", scope: ["binary"], context: 1 });
      let hits = r.body?.results?.[0]?.value?.hits ?? [];
      check("stackmap_xref finds a string through a reference, with context",
        hits.some((h) => h.address === "0x401006" && h.via === "reference (DATA)" && h.context.length === 2), JSON.stringify(hits));
      check("…and through one pointer hop", hits.some((h) => h.via === "pointer word (4 bytes)" && h.address === "0x403000"), JSON.stringify(hits.map((h) => h.via)));
      r = await call("stackmap_xref", { constant: "416", scope: ["binary"] });
      check("…and a constant given in decimal among instruction operands",
        r.body?.results?.[0]?.value?.hits?.[0]?.address === "0x401001", r.show);
      r = await call("stackmap_xref", { string: "SAVE.WAD", constant: "1", scope: ["binary"] });
      check("passing both a constant and a string is an error", r.isError && /pass exactly one of 'constant' or 'string'/.test(r.text), r.show);


      // The same tool, answered by a source project in its own terms: literals, with file and line.
      // 'EUR' is written as a literal in the provider; StripePayment is a class reference, not a literal.
      r = await call("stackmap_xref", { string: "EUR", scope: ["fixture"], context: 1 });
      const src = r.body?.results?.[0]?.value?.hits ?? [];
      check("stackmap_xref finds a PHP string literal with its file, line and column",
        src.some((h) => h.file === "app/Providers/AppServiceProvider.php" && h.line === 13 && h.column > 0 && h.via === "string literal (exact)" && h.matched === "'EUR'"), JSON.stringify(src));
      check("…with the surrounding source lines, not disassembly",
        src[0]?.context?.every((c) => typeof c.line === "number" && typeof c.text === "string"), JSON.stringify(src[0]?.context));
      check("…and says how many PHP files were searched",
        r.body?.results?.[0]?.value?.caveats?.some((c) => /searched \d+ PHP file\(s\)/.test(c)), r.show);

      // Capabilities are declared, so each tool refuses the project that lacks it, naming both.
      r = await call("stackmap_get_function", { name: "anything", scope: ["other"] });
      check("a Laravel project can't answer stackmap_get_function, and says which capability is missing",
        r.body?.results?.[0]?.error?.includes('needs the "functions" capability, which index "other" (adapter "laravel")'), r.show);
      r = await call("stackmap_resolve", { symbol: "App\\X", scope: ["binary"] });
      check("a Ghidra project can't answer stackmap_resolve either",
        r.body?.results?.[0]?.error?.includes('needs the "resolve" capability, which index "binary" (adapter "ghidra")'), r.show);

      // A note stamped on a function goes stale when the function changes, not when the program is
      // exported again. stackmap_indexes isn't called here: it would reopen the export by itself.
      const exportFile = join(ghidraRoot, "binaries.stackmap", "game.exe.json");
      let exports = 0;
      const reexport = (edit) => {
        const value = JSON.parse(readFileSync(exportFile, "utf8"));
        value.exporter.exported_at = new Date().toISOString();
        edit(value);
        writeFileSync(`${exportFile}.tmp`, JSON.stringify(value));
        // A new export is told by its time and size; these could share both within one clock tick.
        const time = new Date(Date.now() + ++exports * 5000);
        utimesSync(`${exportFile}.tmp`, time, time);
        renameSync(`${exportFile}.tmp`, exportFile);
      };
      r = await call("note_write", { title: "load_save reads the slot", body: "It opens SAVE.WAD and reads the slot header.", repo: "binary", functions: [{ program: "/game.exe", function: "load_save" }] });
      check("note_write stamps a compiled function", r.body?.stampedFunctions === 1 && r.body?.written === "load-save-reads-the-slot", r.show);
      const fnHash = (await call("stackmap_get_function", { name: "load_save", scope: ["binary"] })).body?.results?.[0]?.value?.matches?.[0]?.hash;
      r = await call("note_get", { id: "load-save-reads-the-slot" });
      check("…with the hash stackmap_get_function shows", /^[0-9a-f]{64}$/.test(fnHash ?? "") && r.body?.functions?.[0]?.hash === fnHash && r.body?.drift?.[0]?.state === "unchanged", r.show);
      reexport((v) => {
        v.instructions[2][2] = "PUSH 0x402800";
        v.instructions[2][4] = [["0x402800", "DATA", 0]];
        v.instructions[2][5] = [[0, 5, 8, "scalar", "0x402800"]];
      });
      r = await call("note_get", { id: "load-save-reads-the-slot" });
      check("a new export in which only a referenced address moved leaves it unchanged", r.body?.drift?.[0]?.state === "unchanged" && r.body?.caveat === null, r.show);
      reexport((v) => {
        v.instructions[1][2] = "MOV EAX,0x1a4";
        v.instructions[1][3] = ["0x1a4"];
      });
      r = await call("note_search", { query: "slot header" });
      check("a new export in which the function changed is seen by the next note_search", r.body?.results?.[0]?.drift?.[0]?.state === "changed" && /load_save:changed/.test(r.body.results[0].caveat ?? ""), r.show);
      r = await call("note_write", { title: "not compiled", body: "x", repo: "fixture", functions: [{ program: "/game.exe", function: "load_save" }] });
      check("stamping a function in a project that isn't Ghidra's is an error naming the project and what it lacks", r.isError && /note_write needs the "functions" capability, which index "fixture" \(adapter "laravel"\) does not provide/.test(r.text), r.show);
      r = await call("note_write", { title: "x", body: "x", repo: "binary", functions: ["load_save"] });
      check("a function that isn't an object is an error", r.isError && /functions\[0\] = "load_save"/.test(r.text), r.show);

      // Saving the program in Ghidra must show up as a caveat on the next answer.
      writeFileSync(join(ghidraRoot, "binaries.rep", "idata", "00", "~00000000.db", "db.8.gbf"), "saved again");
      r = await call("stackmap_get_function", { name: "load_save", scope: ["binary"] });
      check("an answer from an export whose project was saved since carries a stale caveat",
        r.body?.results?.[0]?.value?.caveats?.some((c) => /saved in Ghidra since this export was written/.test(c)), r.show);
    }

    console.log("\n-- plans --");
    {
      const me = { session_id: "smoke-session", agent_id: null, agent_type: null, cwd: repo, transcript_path: join(sandbox, "t.jsonl"), transcript_uuid: null };
      const as = (who) => ({ _stackmap: who });
      r = await call("plan_status");
      check("a plan tool without the hook's stamp is refused, naming the hook", r.isError && /no _stackmap identity/.test(r.text) && /plan-identity hook/.test(r.text), r.show);
      r = await call("plan_status", { _stackmap: { ...me, extra: 1 } });
      check("a stamp with an unknown key is refused", r.isError && /unknown key\(s\) extra/.test(r.text), r.show);
      r = await call("plan_status", as(me));
      check("plan_status with no plans: nothing active, in the configured directory", r.body?.active === null && r.body?.plansDir === config.plans.dir && r.body?.malformedFiles?.length === 0, r.show);

      r = await call("plan_create", { ...as(me), title: "Ship payments", deliverable: { kind: "in-place" }, tasks: ["wire stripe", "add tests"] });
      const rootId = r.body?.created;
      check("plan_create makes an active root plan and returns its task ids, not the plan", Boolean(rootId) && r.body?.status === "active" && r.body.taskIds === "t1-t2, in the order given" && r.body.plan === undefined, r.show);
      r = await call("plan_create", { ...as(me), title: "Second", deliverable: { kind: "in-place" } });
      check("a second plan without from_task is refused, and the refusal names from_task", r.isError && /already has active plan/.test(r.text) && /from_task/.test(r.text), r.show);
      r = await call("plan_create", { ...as({ ...me, session_id: "s2" }), title: "Bad", deliverable: "in-place" });
      check("a deliverable that isn't an object is an error showing the value", r.isError && /'deliverable' must be an object, got "in-place"/.test(r.text), r.show);
      r = await call("plan_create", { ...as({ ...me, session_id: "s2" }), title: "Investigate webhook retries", from_task: "t1", deliverable: { kind: "in-place" } });
      check("from_task with no active plan is refused, not turned into a root plan", r.isError && /no active plan to open a child from/.test(r.text), r.show);
      r = await call("plan_create", { ...as(me), title: "Investigate webhook retries", from_task: "t1", deliverable: { kind: "in-place" }, tasks: ["read the retry code"] });
      const childId = r.body?.created;
      check("plan_create with from_task opens a child and pauses the parent at that task", r.body?.paused?.id === rootId && r.body?.paused?.resume_at === "t1", r.show);
      r = await call("plan_status", as(me));
      check("plan_status shows the child active, with its parent chain", r.body?.active?.id === childId && r.body.active.ancestors?.[0]?.id === rootId && r.body.active.ancestors[0].resume_at === "t1" && r.body.paused?.[0]?.id === rootId, r.show);

      r = await call("plan_add_task", { ...as(me), id: childId, tasks: ["write up findings"] });
      check("plan_add_task returns the new ids and progress", r.body?.added?.join() === "t2" && r.body?.final === "0/2" && r.body?.next === "t1", r.show);
      r = await call("plan_update_task", { ...as(me), id: childId, task: "t1", state: "done" });
      check("done without evidence is refused", r.isError && /needs evidence/.test(r.text), r.show);
      r = await call("plan_update_task", { ...as(me), id: childId, task: "t1", state: "not_needed" });
      check("plan_update_task refuses the user-only states", r.isError && /must be one of todo, doing, done/.test(r.text), r.show);
      r = await call("plan_update_task", { ...as(me), id: childId, task: "t1", state: "done", evidence: "retry code read: src/Webhooks.php" });
      check("done with evidence is recorded, and the answer is the change plus progress by id", r.body?.task?.state === "done" && r.body?.final === "1/2" && r.body?.next === "t2" && r.body?.doing === null && !r.text.includes("write up findings"), r.show);

      r = await call("plan_resolve_task", { ...as(me), id: childId, tasks: ["t2"], state: "not_needed", reason: "covered", user_quote: "skip the write-up" });
      check("plan_resolve_task without the hook's transcript record is refused", r.isError && /can't be verified/.test(r.text), r.show);
      r = await call("plan_resolve_task", { ...as({ ...me, transcript_uuid: "uuid-7" }), id: childId, tasks: ["t2"], state: "done", reason: "covered", user_quote: "skip the write-up" });
      check("plan_resolve_task refuses done", r.isError && /must be one of not_needed/.test(r.text), r.show);
      r = await call("plan_resolve_task", { ...as({ ...me, transcript_uuid: "uuid-7" }), id: childId, tasks: ["t2"], state: "not_needed", reason: "covered", user_quote: "skip the write-up" });
      check("plan_resolve_task records the state with the stamped transcript uuid", r.body?.resolved?.join() === "t2" && r.body?.final === "2/2" && r.body?.next === null, r.show);
      r = await call("plan_status", { ...as(me), id: childId });
      check("plan_status with an id returns that record with the resolution", r.body?.plan?.tasks?.[1]?.resolution?.transcript_uuid === "uuid-7" && r.body.ancestors?.[0]?.id === rootId, r.show);

      r = await call("plan_close", { ...as(me), id: rootId, summary: "x" });
      check("the parent can't close while its child is open", r.isError && new RegExp(`open child plans: ${childId}`).test(r.text), r.show);
      r = await call("plan_close", { ...as(me), id: childId, summary: "retries are fine" });
      check("closing the child resumes the parent at its task", r.body?.closed === childId && r.body?.resumed?.plan === rootId && r.body.resumed.task === "t1", r.show);

      const other = { ...me, session_id: "other-session" };
      r = await call("plan_select", { ...as(other), id: rootId });
      check("another session can't select an owned plan without take_over", r.isError && /owned by session smoke-session/.test(r.text), r.show);
      r = await call("plan_select", { ...as(other), id: rootId, take_over: "yes" });
      check("take_over must be a boolean", r.isError && /'take_over' must be true or false, got "yes"/.test(r.text), r.show);
      r = await call("plan_select", { ...as(other), id: rootId, take_over: true });
      check("take_over moves the plan to the new session", r.body?.active === rootId && r.body?.takenOverFrom === "smoke-session", r.show);
      r = await call("plan_update_task", { ...as(me), id: rootId, task: "t2", state: "doing" });
      check("the old session's write is refused, naming the new owner", r.isError && /owned by session other-session/.test(r.text), r.show);

      r = await call("plan_list", as(me));
      check("plan_list leaves closed plans out by default", r.body?.matched === 1 && r.body.plans[0].id === rootId, r.show);
      r = await call("plan_list", { ...as(me), status: ["closed"] });
      check("plan_list returns closed plans when asked", r.body?.matched === 1 && r.body.plans[0].id === childId, r.show);
      r = await call("plan_list", { ...as(me), status: ["done"] });
      check("an unknown status is an error", r.isError && /unknown status "done"/.test(r.text), r.show);
      r = await call("plan_list", { ...as(me), under: rootId, status: ["closed", "active"] });
      check("plan_list under a plan finds its descendants only", r.body?.plans?.map((p) => p.id).join() === childId, r.show);
      r = await call("plan_list", { ...as(me), owner: "me" });
      check("owner \"me\" is the calling session", r.body?.matched === 0, r.show);
      r = await call("plan_list", { ...as(me), under: "no-such-plan" });
      check("plan_list under an unknown plan is an error, not an empty list", r.isError && /no plan "no-such-plan"/.test(r.text), r.show);
      r = await call("plan_list", { ...as(me), sort: "id" });
      check("an undeclared plan_list argument is an error", r.isError && /unknown argument "sort"/.test(r.text), r.show);

      console.log("\n-- plan-mode import: hook, stamp, server --");
      {
        // The real chain: the PostToolUse hook's instructions, the plan-identity stamp through the
        // guard launcher, then the server. Arguments are parsed from the hook's own text.
        const hookEnv = { ...process.env, STACKMAP_CONFIG: configPath, HOME: home, USERPROFILE: home };
        const runHook = (launcher, script, input) => {
          const res = crossSpawn.sync(join(scriptsDir, launcher), [script], { input: JSON.stringify(input), encoding: "utf8", env: hookEnv });
          let parsed = null;
          try {
            parsed = JSON.parse(res.stdout);
          } catch {
            // reported by the checks below
          }
          return { status: res.status, out: parsed, raw: `${res.stdout}${res.stderr}`.slice(0, 400) };
        };
        const session = { session_id: "import-session", cwd: repo, transcript_path: join(sandbox, "t.jsonl") };
        /** ExitPlanMode's PostToolUse hook for this plan file, and the plan_create arguments it gives. */
        const approve = (planFile, sessionId = session.session_id) => {
          const text = readFileSync(planFile, "utf8");
          const h = runHook("hook-open", "plan-mode-import.mjs", { ...session, session_id: sessionId, hook_event_name: "PostToolUse", tool_name: "ExitPlanMode", tool_input: {}, tool_response: { plan: text, filePath: planFile, isAgent: false } });
          const context = h.out?.hookSpecificOutput?.additionalContext ?? "";
          const line = context.split("\n").find((l) => l.startsWith("{"));
          return { h, context, args: line ? JSON.parse(line) : null };
        };
        /** plan-identity's stamp on a plan_create call, then the server's answer. */
        const stampedCreate = async (args) => {
          const s = runHook("guard", "plan-identity.mjs", { ...session, hook_event_name: "PreToolUse", tool_name: "mcp__plugin_stackmap_stackmap__plan_create", tool_input: args });
          const input = s.out?.hookSpecificOutput?.updatedInput;
          check("plan-identity stamps the plan_create call", s.status === 0 && input?._stackmap?.session_id === "import-session", s.raw);
          return call("plan_create", input ?? args);
        };

        const rootFile = join(sandbox, "approved-root.md");
        writeFileSync(rootFile, "# Payments v2\n\n- [x] spike done\n- [ ] add the refund endpoint\n  - with idempotency keys\n- [ ] add tests\n");
        let a = approve(rootFile);
        check("the hook offers a root import with the plan file and its sha256", a.h.status === 0 && a.args?.plan_mode?.plan_file === rootFile && /^[0-9a-f]{64}$/.test(a.args?.plan_mode?.sha256 ?? "") && a.args.from_task === undefined, a.h.raw);
        r = await stampedCreate({ ...a.args, title: "Payments v2", deliverable: { kind: "in-place" } });
        const importedId = r.body?.created;
        check("plan_create with plan_mode lists each imported task by id and first line", Boolean(importedId) && JSON.stringify(r.body.tasks) === JSON.stringify([{ id: "t1", text: "add the refund endpoint …" }, { id: "t2", text: "add tests" }]), r.show);
        check("…and lists the checked item as not imported", JSON.stringify(r.body?.notImported) === JSON.stringify([{ line: 3, text: "spike done", reason: "checked" }]), r.show);
        const mine = { _stackmap: { ...me, session_id: "import-session" }, id: importedId };
        let rec = await call("plan_status", mine);
        const rev = rec.body?.plan?.source?.revisions?.[0];
        check("plan_status with the id has each task's whole text", JSON.stringify(rec.body?.plan?.tasks?.map((t) => t.text)) === JSON.stringify(["add the refund endpoint\n- with idempotency keys", "add tests"]), rec.show);
        check("…records the source as plan-mode with one revision, naming the text's length instead of repeating it", rec.body?.plan?.source?.kind === "plan-mode" && rec.body.plan.source.revisions.length === 1 && rev.sha256 === a.args.plan_mode.sha256 && rev.plan_file === rootFile && rev.text === undefined && rev.text_chars === readFileSync(rootFile, "utf8").length, rec.show);
        check("…owned by the stamped session", rec.body?.plan?.owner?.session_id === "import-session", rec.show);
        rec = await call("plan_status", { ...mine, source_text: true });
        check("source_text returns the imported markdown", rec.body?.plan?.source?.revisions?.[0]?.text === readFileSync(rootFile, "utf8"), rec.show);
        rec = await call("plan_status", { ...mine, id: undefined, source_text: true });
        check("source_text without an id is refused", rec.isError && /'source_text' needs 'id'/.test(rec.text), rec.show);

        r = await call("plan_update_task", { _stackmap: { ...me, session_id: "import-session" }, id: importedId, task: "t1", state: "doing" });
        const childFile = join(sandbox, "approved-child.md");
        writeFileSync(childFile, "Refunds need a ledger change first.\n\n- [ ] add the ledger column\n");
        a = approve(childFile);
        check("with one doing task, the hook offers a child import at that task", a.args?.from_task === "t1" && a.context.includes(`child of the active plan "${importedId}" at its doing task t1`), a.context);
        r = await stampedCreate({ ...a.args, title: "Ledger column", deliverable: { kind: "in-place" } });
        check("the import becomes a child of the doing task, and the parent is paused there", r.body?.parent?.plan === importedId && r.body.parent.task === "t1" && r.body?.paused?.id === importedId && r.body.tasks?.[0]?.text === "add the ledger column", r.show);

        console.log("\n-- plan_resolve_task: hook, transcript, server --");
        {
          const transcript = join(sandbox, "resolve-session.jsonl");
          writeFileSync(transcript, [
            { type: "user", uuid: "typed-1", isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: [{ type: "text", text: "yes, mark it as not needed" }] } },
            { type: "user", uuid: "result-1", isSidechain: false, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "skip the changelog" }] } },
            // The call itself is in the transcript, quote included, before the hook runs.
            { type: "assistant", uuid: "said-1", isSidechain: false, message: { role: "assistant", content: [{ type: "text", text: "you said drop the changelog" }, { type: "tool_use", id: "y", name: "mcp__plugin_stackmap_stackmap__plan_resolve_task", input: { user_quote: "drop the changelog" } }] } },
          ].map((x) => JSON.stringify(x) + "\n").join(""));
          const resolver = { session_id: "resolve-session", cwd: repo, transcript_path: transcript };
          const own = { ...me, ...resolver };
          const planId = (await call("plan_create", { ...as(own), title: "Release", deliverable: { kind: "in-place" }, tasks: ["cut the tag", "write the changelog"] })).body?.created;
          const args = (task, user_quote) => ({ id: planId, tasks: [task], state: "not_needed", reason: "the user said so", user_quote });
          const hook = (input) => runHook("guard", "plan-identity.mjs", { ...resolver, hook_event_name: "PreToolUse", tool_name: "mcp__plugin_stackmap_stackmap__plan_resolve_task", tool_input: input });

          let h = hook(args("t1", "yes, mark it as not needed"));
          r = await call("plan_resolve_task", h.out?.hookSpecificOutput?.updatedInput ?? {});
          check("a quote the user typed passes the hook, and the server resolves the task", h.status === 0 && r.body?.resolved?.join() === "t1" && r.body?.final === "1/2", `${h.raw} ${r.show}`);
          for (const [where, quote] of [["a tool result", "skip the changelog"], ["Claude's own text and call", "drop the changelog"]]) {
            h = hook(args("t2", quote));
            check(`a quote only in ${where} is blocked by the hook, with no input to send on`, h.status === 2 && h.out?.hookSpecificOutput?.permissionDecision === "deny" && h.out.hookSpecificOutput.updatedInput === undefined && /isn't in any of the 1 message\(s\) the user typed/.test(h.raw), h.raw);
          }
          const saved = (await call("plan_status", { ...as(own), id: planId })).body?.plan?.tasks;
          check("the plan records the quote and the message it came from, and the blocked task is untouched",
            saved?.[0]?.state === "not_needed" && saved[0].resolution?.transcript_uuid === "typed-1" && saved[0].resolution.user_quote === "yes, mark it as not needed" && saved[1]?.state === "todo" && saved[1].resolution === null, JSON.stringify(saved));
        }

        // What an edit sends back is context the agent pays for on every call, so it must not grow with the plan.
        const big = { ...me, session_id: "big-plan" };
        r = await call("plan_create", { ...as(big), title: "Big", deliverable: { kind: "in-place" }, tasks: Array.from({ length: 60 }, (_, i) => `Step ${i + 1}: ${"detail ".repeat(20)}`) });
        const bigId = r.body?.created;
        const sizes = { create: r.text.length };
        sizes.update = (await call("plan_update_task", { ...as(big), id: bigId, task: "t1", state: "doing" })).text.length;
        sizes.add = (await call("plan_add_task", { ...as(big), id: bigId, tasks: ["one more"] })).text.length;
        sizes.resolve = (await call("plan_resolve_task", { ...as({ ...big, transcript_uuid: "uuid-8" }), id: bigId, tasks: ["t2"], state: "not_needed", reason: "x", user_quote: "skip it" })).text.length;
        check("creating and editing a 60-task plan answers in under 300 characters each", Object.values(sizes).every((n) => n < 300), JSON.stringify(sizes));

        const staleFile = join(sandbox, "approved-stale.md");
        writeFileSync(staleFile, "- [ ] first version\n");
        a = approve(staleFile, "import-stale");
        check("a session with no active plan gets a root import", a.args !== null && a.args.from_task === undefined, a.context);
        writeFileSync(staleFile, "- [ ] overwritten by plan mode again\n");
        r = await call("plan_create", { _stackmap: { ...me, session_id: "import-stale" }, ...a.args, title: "Stale", deliverable: { kind: "in-place" } });
        check("a plan file overwritten since approval is refused, naming both hashes", r.isError && r.text.includes(`approved ${a.args.plan_mode.sha256}`) && /has changed since the plan was approved \(sha256 now [0-9a-f]{64}/.test(r.text), r.show);
        r = await call("plan_create", { _stackmap: { ...me, session_id: "import-stale" }, title: "Both", deliverable: { kind: "in-place" }, tasks: ["x"], plan_mode: { plan_file: rootFile, sha256: "0".repeat(64) } });
        check("tasks with plan_mode is refused", r.isError && /'tasks' can't be given with 'plan_mode'/.test(r.text), r.show);
        for (const [label, value] of [
          ["a string", "plan.md"],
          ["an extra key", { plan_file: rootFile, sha256: "0".repeat(64), text: "x" }],
          ["a relative plan_file", { plan_file: "plan.md", sha256: "0".repeat(64) }],
          ["a short sha256", { plan_file: rootFile, sha256: "abc" }],
        ]) {
          r = await call("plan_create", { _stackmap: { ...me, session_id: "import-stale" }, title: "Bad", deliverable: { kind: "in-place" }, plan_mode: value });
          check(`plan_mode as ${label} is an error showing the value`, r.isError && r.text.includes(`'plan_mode' must be {"plan_file": "<absolute path>", "sha256": "<64 hex digits>"}, got ${JSON.stringify(value)}`), r.show);
        }
      }

      writeFileSync(join(config.plans.dir, "broken.json"), "{nope");
      r = await call("plan_status", as(other));
      check("an unreadable plan file is reported, not skipped", r.body?.malformedFiles?.some((m) => m.file.endsWith("broken.json")), r.show);
      writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")), plans: { dir: "relative/plans" } }));
      r = await call("plan_status", as(other));
      check("an invalid plans section is an error naming it", r.isError && /plans\.dir: must be absolute/.test(r.text), r.show);
      writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")), plans: config.plans }));
    }

    console.log("\n-- notesDir change --");
    const movedNotes = join(sandbox, "notes-moved");
    writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")), notesDir: movedNotes }));
    r = await call("note_search", { query: "header" });
    check("a changed notesDir is served by a new store on the next call", r.body?.notesDir === movedNotes && r.body?.total === 0, r.show);
    writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")), notesDir: config.notesDir }));
    r = await call("note_search", { query: "header" });
    check("…and changing it back serves the original notes", r.body?.notesDir === config.notesDir && r.body?.results?.[0]?.id === "header-layout", r.show);

    console.log("\n-- stackmap_add_index --");
    r = await call("stackmap_add_index", { name: "added", root: otherRepo });
    const onDisk = JSON.parse(readFileSync(configPath, "utf8"));
    check("adds a project to the config file", r.isError === false && r.body?.configPath === configPath && onDisk.indexes.at(-1).name === "added", r.show);
    check("…keeping the sections it doesn't model", JSON.stringify(onDisk.guard) === JSON.stringify(config.guard));
    r = await call("stackmap_indexes");
    check("the added project is served on the next call", r.body?.indexes?.some((i) => i.name === "added" && i.adapter === "laravel"), r.show);
    r = await call("stackmap_add_index", { name: "other", root: otherRepo });
    check("a name already used is refused", r.isError && /already has an index named "other"; not changed/.test(r.text), r.show);
    r = await call("stackmap_add_index", { name: "missing-root", root: join(sandbox, "nope") });
    check("a root that doesn't exist is refused", r.isError && /which does not exist/.test(r.text), r.show);
  } finally {
    await client.close();
  }

  console.log("\n-- no config --");
  const bare = await connect({});
  try {
    let r = await bare.call("stackmap_indexes");
    check("stackmap_indexes says nothing is configured and where it looked", r.body?.configPath === null && r.body?.indexes?.length === 0 && /No indexes configured/.test(r.body?.hint ?? "") && r.body?.searched?.[0]?.startsWith(home), r.show);
    r = await bare.call("stackmap_resolve", { symbol: "App\\X" });
    check("stackmap_resolve is an error naming the missing config", r.isError && /no enabled indexes configured/.test(r.text), r.show);
  } finally {
    await bare.client.close();
  }
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}

console.log("\n-- answer size --");
check("every tool's JSON answer is compact, with no indentation to pay for", indented.size === 0, [...indented].join(", "));

console.log(failed === 0 ? "\nall smoke checks passed" : `\n${failed} smoke check(s) failed`);
process.exitCode = failed === 0 ? 0 : 1;
