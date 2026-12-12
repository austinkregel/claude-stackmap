#!/usr/bin/env node
/**
 * Ghidra adapter suite: the export reader, the SQLite index built from it, each function's normalized
 * hash, call graphs, note stamps on functions and their drift, and the staleness check against a Ghidra project. Every fixture is written here as JSON and a directory layout — no Ghidra,
 * and no real project. Needs `npm run build`.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { FORMAT_VERSION, ROW_SECTIONS, VALUE_KEYS } = await import(pathToFileURL(join(root, "dist/adapters/ghidra/format.js")).href);
const { buildIndex, INDEX_VERSION } = await import(pathToFileURL(join(root, "dist/adapters/ghidra/index-build.js")).href);
const { openIndex, indexPathFor, exportFreshness, exportedDatabase } = await import(pathToFileURL(join(root, "dist/adapters/ghidra/index-open.js")).href);
const { readProgramDatabase, freshness } = await import(pathToFileURL(join(root, "dist/adapters/ghidra/project.js")).href);
const { readExport } = await import(pathToFileURL(join(root, "dist/adapters/ghidra/stream.js")).href);

let failed = 0;
const check = (label, cond, detail = "") => {
  if (!cond) failed++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : `  <- ${detail}`}`);
};
const rejects = async (fn, pattern) => {
  try {
    await fn();
    return { ok: false, detail: "did not throw" };
  } catch (err) {
    return { ok: pattern.test(err.message), detail: err.message.slice(0, 300) };
  }
};

const sandbox = mkdtempSync(join(tmpdir(), "stackmap-ghidra-"));

/** A Ghidra project on disk, as far as staleness cares: an index file and a program database folder. */
function project(name, { fileId = "abc123", id = "00000000", versions = [4] } = {}) {
  const location = join(sandbox, `${name}-project`);
  const rep = join(location, `${name}.rep`);
  const idata = join(rep, "idata");
  mkdirSync(idata, { recursive: true });
  writeFileSync(join(idata, "~index.dat"), `VERSION=1\n/\n  ${id}:${name}.exe:${fileId}\nNEXT-ID:1\nMD5:d41d8cd98f00b204e9800998ecf8427e\n`);
  const db = join(idata, id.slice(0, 2), `~${id}.db`);
  mkdirSync(db, { recursive: true });
  for (const v of versions) writeFileSync(join(db, `db.${v}.gbf`), `database version ${v}`);
  return { location: `${location}/`, name, dbDir: db, fileId };
}

/** The smallest complete export: one program, one function, one instruction, one string, one type. */
function exportObject(overrides = {}) {
  const proj = overrides.project ?? { location: "/tmp/p/", name: "p", gpr: "/tmp/p/p.gpr" };
  return {
    format_version: FORMAT_VERSION,
    exporter: { script: "StackmapExport", ghidra_version: "12.1.3", exported_at: "2026-09-17T00:00:00Z", decompile_timeout_seconds: 60 },
    project: proj,
    program_database: { file_id: "abc123", folder: "00/~00000000.db", file: "db.4.gbf", version: 4, size: 18, mtime_ms: 1700000000000 },
    program: {
      path: "/p.exe", name: "p.exe", executable_path: "C:/p.exe", executable_format: "Portable Executable (PE)",
      language: "x86:LE:32:default", compiler: "windows", image_base: "0x400000", pointer_size: 4, big_endian: false,
      info: { Analyzed: "true", "PDB Loaded": "true" },
    },
    memory_blocks: [{ name: ".text", start: "0x401000", end: "0x401fff", size: 4096, read: true, write: false, execute: true, initialized: true, overlay: false }],
    undefined_string_min_length: 4,
    strings: [
      { address: "0x402000", value: "VZ.WAD", length: 7, type: null, defined: false },
      { address: "0x402100", value: "hello", length: 6, type: "string", defined: true },
    ],
    pointer_scan: { widths: [4], blocks_scanned: [".data"] },
    pointer_hits: [{ address: "0x403000", target: "0x402000", width: 4 }],
    types: [{
      path: "/p.pdb/Header", name: "Header", kind: "struct", size: 8, zero_length: false, alignment: 4,
      packing_enabled: true, explicit_packing: -1, description: null, source_archive: "p.exe",
      fields: [
        { name: "magic", offset: 0, size: 4, type: "uint", type_path: "/uint", comment: null },
        { name: null, offset: 4, size: 4, type: "Inner", type_path: "/p.pdb/Header/Inner", comment: "anonymous union" },
      ],
    }, {
      // Values are decimal strings, so the largest 64-bit one survives exactly.
      path: "/p.pdb/Palette", name: "Palette", kind: "enum", size: 8, alignment: 8, description: "palette index", source_archive: "p.exe",
      values: [{ name: "RED", value: "0", comment: null }, { name: "GREEN", value: "1", comment: "the default" }, { name: "PAL_MAX", value: "9223372036854775807", comment: null }],
    }, {
      path: "/p.pdb/HeaderAlias", name: "HeaderAlias", kind: "typedef", size: 8, alignment: 4, description: null, source_archive: "p.exe",
      base_type: "Header", base_type_path: "/p.pdb/Header",
    }],
    data: [
      // A label on bytes Ghidra hasn't typed, which the string scan and the pointer scan both reach.
      { address: "0x402000", name: "s_VZ.WAD_00402000", primary: true, source: "DEFAULT", type: null, type_path: null, size: null, inside: null, value: null,
        refs_to: [["0x401001", "0x402000", "READ"]], refs_from: [] },
      { address: "0x404000", name: "g_callback", primary: true, source: "USER_DEFINED", type: "pointer", type_path: "/pointer", size: 4, inside: null, value: "FUN_00401000",
        refs_to: [["0x404010", "0x404000", "DATA"]], refs_from: [["0x404000", "0x401000", "DATA"]] },
      { address: "0x404010", name: "g_table", primary: true, source: "USER_DEFINED", type: "pointer[2]", type_path: "/pointer[2]", size: 8, inside: null, value: "{g_callback, g_note}",
        refs_to: [], refs_from: [["0x404010", "0x404000", "DATA"], ["0x404014", "0x404020", "DATA"]] },
      { address: "0x404014", name: "g_table_second", primary: true, source: "USER_DEFINED", type: null, type_path: null, size: null, inside: "0x404010", value: null, refs_to: [], refs_from: [] },
      { address: "0x404020", name: "g_note", primary: true, source: "USER_DEFINED", type: null, type_path: null, size: null, inside: null, value: null,
        refs_to: [["0x404014", "0x404020", "DATA"]], refs_from: [] },
      // 401 bytes of UTF-8: the default 256-byte cut lands in the middle of a two-byte character.
      { address: "0x404100", name: "g_credits", primary: true, source: "USER_DEFINED", type: "char[401]", type_path: "/char[401]", size: 401, inside: null, value: `x${"\u00e9".repeat(200)}`,
        refs_to: [], refs_from: [] },
    ],
    comments: [
      { address: "0x401000", kind: "plate", text: "Loads the archive." },
      { address: "0x401000", kind: "post", text: "prologue done" },
      { address: "0x401001", kind: "pre", text: "check the magic" },
      { address: "0x401001", kind: "eol", text: "416 is the header size" },
      // No instruction of the fixture is here, as with a jump table inside a body.
      { address: "0x40100e", kind: "post", text: "jump table for the loader" },
      { address: "0x401200", kind: "plate", text: "Frees the buffer." },
      { address: "0x402000", kind: "repeatable", text: "the archive every level loads" },
      { address: "0x404010", kind: "eol", text: "two handlers" },
      { address: "0x404014", kind: "pre", text: "second handler" },
      // An external function's entry is outside memory, in its own address space.
      { address: "EXTERNAL::0x1", kind: "plate", text: "imported from the loader" },
    ],
    instructions: [
      ["0x401000", "0x401000", "PUSH EBP", [], [], []],
      ["0x401001", "0x401000", "MOV EAX,0x1a0", ["0x1a0"], [["0x402000", "READ", -1]], []],
    ],
    functions: [{
      name: "FUN_00401000", entry: "0x401000", size: 16, body: [["0x401000", "0x40100f"]],
      signature: "undefined FUN_00401000()", calling_convention: "unknown", noreturn: false, thunk_of: null,
      source: "DEFAULT", refs_to: [["0x401500", "0x401400", "UNCONDITIONAL_CALL", true], ["0x404000", null, "DATA", false]],
      callees: ["0x401200", "EXTERNAL::0x1"], computed_calls_unresolved: 1, decompile: "ok", pseudocode: "void FUN_00401000(void)\n{\n  return;\n}\n",
    }],
    counts: {
      data_labels: 6, labels_on_instructions: 3, labels_not_in_memory: 1, defined_data_without_label: 2, comments: 10, comment_addresses_not_exported: 2,
      functions: 1, function_bytes: 16, decompiled: 1, decompile_failed: 0, decompile_timeout: 0,
    },
    export_seconds: 1.5,
    ...overrides,
  };
}

/**
 * An instruction row as the export script writes one. `numbers` are the numbers that may depend on
 * placement, as [operand, the text as written, kind, value]; each is found in the text after the last.
 */
function insn(address, fn, text, { scalars = [], refs = [], numbers = [] } = {}) {
  let from = 0;
  const located = numbers.map(([operand, written, kind, value]) => {
    const start = text.indexOf(written, from);
    if (start < 0) throw new Error(`fixture: ${written} is not in ${text}`);
    from = start + written.length;
    return [operand, start, written.length, kind, value];
  });
  return [address, fn, text, scalars, refs, located];
}

const hex = (n) => `0x${n.toString(16)}`;

/**
 * One function's code at `base`, with everything relinking moves given separately from what it does: a
 * table read by a referenced operand, a branch to its own last instruction, a call, and a push of an
 * address that only a relocation marks.
 */
function codeAt(base, { table = 0x402000, callee = 0x401800, pushed = 0x402100, limit = "0x1a0", scale = "0x4", reg = "ECX", compare = "CMP", local = "-0x8", branch = 6, extra = [] } = {}) {
  const at = (i) => hex(base + i * 4);
  const fn = at(0);
  return [
    insn(at(0), fn, "PUSH EBP"),
    insn(at(1), fn, `MOV EAX,dword ptr [${reg}*${scale} + ${hex(table)}]`, {
      refs: [[hex(table), "READ", 1]], numbers: [[1, scale, "scalar", scale], [1, hex(table), "scalar", hex(table)]],
    }),
    insn(at(2), fn, `${compare} EAX,${limit}`, { scalars: [limit] }),
    insn(at(3), fn, `JZ 0x00${(base + branch * 4).toString(16)}`, { refs: [[at(branch), "CONDITIONAL_JUMP", 0]], numbers: [[0, `0x00${(base + branch * 4).toString(16)}`, "address", at(branch)]] }),
    insn(at(4), fn, `CALL 0x00${callee.toString(16)}`, { refs: [[hex(callee), "UNCONDITIONAL_CALL", 0]], numbers: [[0, `0x00${callee.toString(16)}`, "address", hex(callee)]] }),
    insn(at(5), fn, `PUSH ${hex(pushed)}`, { scalars: [hex(pushed)], numbers: [[0, hex(pushed), "scalar", hex(pushed)]] }),
    insn(at(6), fn, `MOV EAX,dword ptr [EBP + ${local}]`, { refs: [["Stack::0xfffffff8", "READ", 1]] }),
    ...extra.map((text, i) => insn(at(7 + i), fn, text)),
  ];
}

const fnRow = (name, base, source, instructions = 7) => ({
  name, entry: hex(base), size: instructions * 4, body: [[hex(base), hex(base + instructions * 4 - 1)]], signature: `void ${name}(void)`,
  calling_convention: "default", noreturn: false, thunk_of: null, source, refs_to: [], callees: [],
  computed_calls_unresolved: 0, decompile: "ok", pseudocode: `void ${name}(void) { }\n`,
});

const writeExport = (name, value) => {
  const path = join(sandbox, `${name}.json`);
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 1));
  return path;
};

try {
  console.log("-- the export reader --");
  {
    const path = writeExport("stream", exportObject());
    const values = [];
    const elements = [];
    await readExport(path, { value: (k, v) => values.push([k, v]), element: (k, i, v) => elements.push([k, i, v]) });
    check("every top-level value is handed over once, in file order",
      values.map(([k]) => k).join() === "format_version,exporter,project,program_database,program,undefined_string_min_length,pointer_scan,counts,export_seconds",
      values.map(([k]) => k).join());
    check("every array section is handed over element by element",
      JSON.stringify(elements.reduce((acc, [k]) => ({ ...acc, [k]: (acc[k] ?? 0) + 1 }), {})) === '{"memory_blocks":1,"strings":2,"pointer_hits":1,"types":3,"data":6,"comments":10,"instructions":2,"functions":1}',
      JSON.stringify(elements.map(([k, i]) => `${k}[${i}]`)));
    check("each key of the export is either a value key or a row section",
      [...new Set([...values.map(([k]) => k), ...elements.map(([k]) => k)])].every((k) => VALUE_KEYS.includes(k) || ROW_SECTIONS.includes(k)));

    // A function's pseudocode can be far larger than the read buffer, so an element must be able to
    // span chunks; this one is 4 MB with braces and quotes inside it.
    const big = exportObject();
    big.functions[0].pseudocode = `/* ${"x".repeat(2_000_000)} */\n{ "not': [a string] }\n${"y".repeat(2_000_000)}`;
    const bigPath = writeExport("big", big);
    let seen = null;
    await readExport(bigPath, { value: () => {}, element: (k, i, v) => { if (k === "functions") seen = v; } });
    check("an element much larger than the read buffer parses whole", seen?.pseudocode === big.functions[0].pseudocode, `${seen?.pseudocode?.length} chars`);

    // Where the cut lands decides which error names it: inside a string, or between values.
    let r = await rejects(() => readExport(writeExport("truncated", JSON.stringify(exportObject()).slice(0, 400)), { value: () => {}, element: () => {} }), /an unterminated string \(at key "program"\)/);
    check("an export cut off inside a string is an error naming the key", r.ok, r.detail);
    r = await rejects(() => readExport(writeExport("truncated2", `{"format_version": ${FORMAT_VERSION},`), { value: () => {}, element: () => {} }), /ends in state "key"/);
    check("an export cut off between values is an error", r.ok, r.detail);
    r = await rejects(() => readExport(writeExport("truncated3", '{"exporter": {"script": "StackmapExport"'), { value: () => {}, element: () => {} }), /a value that is never closed \(at key "exporter"\)/);
    check("an export cut off inside an object is an error naming the key", r.ok, r.detail);
    r = await rejects(() => readExport(writeExport("notobject", "[1,2,3]"), { value: () => {}, element: () => {} }), /expected "\{" at the start/);
    check("an export that is not an object is an error", r.ok, r.detail);
    r = await rejects(() => readExport(writeExport("badjson", '{"counts": {oops}}'), { value: () => {}, element: () => {} }), /counts.*not JSON|not JSON.*counts/s);
    check("a value that is not JSON is an error naming its key", r.ok, r.detail);

    // Windows won't let Ghidra's next export replace a file that is still open, so a read refused
    // part-way must have closed it by the time it returns. Elsewhere, count this process's open files.
    // The file is several of the reader's 1 MB chunks long, so a read is under way when the error comes.
    const refusedPath = join(sandbox, "refused.json");
    writeFileSync(refusedPath, JSON.stringify({ format_version: FORMAT_VERSION, strings: Array.from({ length: 80000 }, (_, i) => ({ address: `0x${i.toString(16)}`, value: "x".repeat(40) })) }));
    const openFiles = () => (process.platform === "win32" ? 0 : readdirSync("/dev/fd").length);
    await new Promise((done) => setTimeout(done, 100)); // a file an earlier read left closing would hide this one
    const openBefore = openFiles();
    r = await rejects(() => readExport(refusedPath, { value: () => { throw new Error("refused part-way"); }, element: () => {} }), /refused part-way/);
    const leftOpen = openFiles() - openBefore;
    let replace = null;
    try {
      writeFileSync(`${refusedPath}.tmp`, "{}");
      renameSync(`${refusedPath}.tmp`, refusedPath);
    } catch (err) {
      replace = err.message;
    }
    check("a refused export is closed when the read returns, so a new one can replace it", r.ok && leftOpen === 0 && replace === null, `${r.detail}; files left open: ${leftOpen}; replacing it: ${replace ?? "worked"}`);
  }

  console.log("\n-- building the index --");
  {
    const path = writeExport("index", exportObject());
    const built = await buildIndex(path, join(sandbox, "index.sqlite"));
    check("every row is counted per section", JSON.stringify(built.rows) === '{"memory_blocks":1,"strings":2,"pointer_hits":1,"types":3,"data":6,"comments":10,"instructions":2,"functions":1}', JSON.stringify(built.rows));
    const db = new DatabaseSync(join(sandbox, "index.sqlite"), { readOnly: true });
    const one = (sql, ...args) => db.prepare(sql).get(...args);
    const all = (sql, ...args) => db.prepare(sql).all(...args);
    check("a function's row keeps its signature, decompile status, and pseudocode",
      one("SELECT * FROM functions WHERE entry = ?", "0x401000").signature === "undefined FUN_00401000()" &&
      one("SELECT * FROM functions WHERE entry = ?", "0x401000").decompile === "ok" &&
      one("SELECT * FROM functions WHERE entry = ?", "0x401000").pseudocode.includes("return;"));
    check("noreturn and unresolved computed calls are kept as numbers",
      one("SELECT noreturn, computed_calls_unresolved FROM functions").noreturn === 0 && one("SELECT computed_calls_unresolved FROM functions").computed_calls_unresolved === 1);
    check("a call reference and a data reference are both stored, told apart by is_call",
      JSON.stringify(all("SELECT from_addr, from_fn, ref_type, is_call FROM function_refs ORDER BY from_addr")) ===
        '[{"from_addr":"0x401500","from_fn":"0x401400","ref_type":"UNCONDITIONAL_CALL","is_call":1},{"from_addr":"0x404000","from_fn":null,"ref_type":"DATA","is_call":0}]',
      JSON.stringify(all("SELECT from_addr, is_call FROM function_refs")));
    check("body ranges and callees are stored", one("SELECT lo, hi FROM function_bodies").hi === "0x40100f" && one("SELECT callee FROM function_callees").callee === "0x401200");
    check("an instruction's scalars and references are queryable",
      one("SELECT scalar FROM instruction_scalars WHERE addr = ?", "0x401001").scalar === "0x1a0" &&
      one("SELECT to_addr, ref_type FROM instruction_refs WHERE addr = ?", "0x401001").to_addr === "0x402000");
    check("an undefined string is marked as such and still queryable by value",
      one("SELECT address, defined FROM strings WHERE value = ?", "VZ.WAD").address === "0x402000" &&
      one("SELECT defined FROM strings WHERE value = ?", "VZ.WAD").defined === 0);
    check("a pointer word to a string is queryable by its target", one("SELECT address FROM pointer_hits WHERE target = ?", "0x402000").address === "0x403000");
    check("a type's fields keep their order, and an anonymous member keeps a null name",
      JSON.stringify(all("SELECT ordinal, name, offset, type_path FROM type_fields WHERE path = ? ORDER BY ordinal", "/p.pdb/Header")) ===
        '[{"ordinal":0,"name":"magic","offset":0,"type_path":"/uint"},{"ordinal":1,"name":null,"offset":4,"type_path":"/p.pdb/Header/Inner"}]',
      JSON.stringify(all("SELECT ordinal, name FROM type_fields")));
    check("an enum's values keep their names, order, exact value and comment",
      JSON.stringify(all("SELECT name, value, comment FROM type_enum_values WHERE path = ? ORDER BY ordinal", "/p.pdb/Palette")) ===
        '[{"name":"RED","value":"0","comment":null},{"name":"GREEN","value":"1","comment":"the default"},{"name":"PAL_MAX","value":"9223372036854775807","comment":null}]',
      JSON.stringify(all("SELECT * FROM type_enum_values")));
    check("a typedef keeps the type it names", one("SELECT base_type_path FROM types WHERE path = ?", "/p.pdb/HeaderAlias").base_type_path === "/p.pdb/Header");
    check("every comment kind is stored at its own address",
      JSON.stringify(all("SELECT address, kind FROM comments ORDER BY rowid").map((c) => `${c.address} ${c.kind}`)) ===
        '["0x401000 plate","0x401000 post","0x401001 pre","0x401001 eol","0x40100e post","0x401200 plate","0x402000 repeatable","0x404010 eol","0x404014 pre","EXTERNAL::0x1 plate"]',
      JSON.stringify(all("SELECT address, kind FROM comments")));
    check("a typed data item's end is the last byte it covers", one("SELECT end_key FROM data WHERE name = ?", "g_table").end_key === ":0000000000404017", JSON.stringify(one("SELECT end_key FROM data WHERE name = ?", "g_table")));
    check("a label on untyped bytes has no type, size, value or end",
      JSON.stringify(one("SELECT type, size, value, end_key FROM data WHERE name = ?", "g_note")) === '{"type":null,"size":null,"value":null,"end_key":null}', JSON.stringify(one("SELECT * FROM data WHERE name = ?", "g_note")));
    check("references to and from a data item are stored apart",
      JSON.stringify(all("SELECT r.direction, r.from_addr, r.to_addr FROM data_refs r JOIN data d ON d.id = r.data_id WHERE d.name = ? ORDER BY r.from_addr", "g_callback")) ===
        '[{"direction":"from","from_addr":"0x404000","to_addr":"0x401000"},{"direction":"to","from_addr":"0x404010","to_addr":"0x404000"}]',
      JSON.stringify(all("SELECT * FROM data_refs")));
    check("a memory block keeps its permissions", one("SELECT execute, write FROM memory_blocks").execute === 1 && one("SELECT write FROM memory_blocks").write === 0);
    const meta = new Map(all("SELECT key, value FROM meta").map((r) => [r.key, r.value]));
    check("the export's own sections are kept in meta", JSON.parse(meta.get("program")).language === "x86:LE:32:default" && JSON.parse(meta.get("counts")).functions === 1);
    check("the index records what it was built from", meta.get("export_path") === path && Number(meta.get("export_size")) === statSync(path).size && meta.get("index_version") === String(INDEX_VERSION));
    db.close();
  }

  console.log("\n-- each function's normalized hash --");
  {
    /** The hash the index gives one function with these instructions. */
    let n = 0;
    const hashOf = async (instructions, entry = instructions[0][0]) => {
      const path = writeExport(`hash${n}`, exportObject({ instructions, functions: [fnRow("f", Number(entry), "USER_DEFINED")] }));
      const indexPath = join(sandbox, `hash${n++}.sqlite`);
      await buildIndex(path, indexPath);
      const db = new DatabaseSync(indexPath, { readOnly: true });
      const { hash } = db.prepare("SELECT hash FROM functions").get();
      const tables = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'masked%'").get().n;
      db.close();
      return { hash, tables };
    };
    const { hash: base, tables } = await hashOf(codeAt(0x401000));
    check("a function gets a sha256 of its instructions", /^[0-9a-f]{64}$/.test(base ?? ""), String(base));
    check("…and the masked instructions it is computed from are not kept in the index", tables === 0, String(tables));
    const hash = async (...args) => (await hashOf(codeAt(...args))).hash;
    check("the same code at another address has the same hash", await hash(0x509000) === base);
    check("…and so does code whose table, callee and relocated address moved", await hash(0x401000, { table: 0x777000, callee: 0x655000, pushed: 0x999990 }) === base);
    check("a changed constant changes the hash", await hash(0x401000, { limit: "0x1a1" }) !== base);
    check("a changed mnemonic changes it", await hash(0x401000, { compare: "SUB" }) !== base);
    check("a changed register changes it, in a referenced operand too", await hash(0x401000, { reg: "EDX" }) !== base);
    check("a changed scale beside a referenced address changes it: only the address itself is masked", await hash(0x401000, { scale: "0x8" }) !== base);
    check("a changed stack offset changes it: a stack reference doesn't mask", await hash(0x401000, { local: "-0xc" }) !== base);
    check("a branch to another of the function's own instructions changes it", await hash(0x401000, { branch: 5 }) !== base);
    check("an added instruction changes it", await hash(0x401000, { extra: ["RET"] }) !== base);
    check("instructions are hashed in address order, however the export lists them", (await hashOf(codeAt(0x401000).reverse(), "0x401000")).hash === base);
    // This body runs from 0xfffff8 to 0x1000010, and as text "0x1000000" comes before "0xfffff8".
    check("…by address, not by text", await hash(0xfffff8) === base);
    // A displacement whose reference is computed from a register: no scalar is the target itself.
    const toc = (disp, target) => [insn("0x401000", "0x401000", `LD r3,${disp}(r2)`, { refs: [[target, "READ", 1]], numbers: [[1, disp, "scalar", disp]] })];
    check("a displacement that isn't the referenced address is masked too", (await hashOf(toc("0x1234", "0x500000"))).hash === (await hashOf(toc("0x1250", "0x50001c"))).hash);
    check("a function with no instructions has no hash, not the hash of nothing", (await hashOf(codeAt(0x401000).map((r) => [r[0], null, ...r.slice(2)]), "0x401000")).hash === null);

    const broken = (mutate) => {
      const value = exportObject({ instructions: codeAt(0x401000), functions: [fnRow("f", 0x401000, "USER_DEFINED")] });
      mutate(value);
      return buildIndex(writeExport("badnumbers", value), join(sandbox, "badnumbers.sqlite"));
    };
    let r = await rejects(() => broken((v) => { v.instructions[3][5][0][1] += 1; }), /instructions\[3\]: .* does not mark a number in "JZ 0x00401018"/);
    check("a number whose place in the text is wrong is refused, not hashed", r.ok, r.detail);
    r = await rejects(() => broken((v) => { v.instructions[3][5][0][3] = "register"; }), /instructions\[3\]\[5\]\[\]\[3\]: expected address or scalar, got "register"/);
    check("a number of an unknown kind is refused", r.ok, r.detail);
    r = await rejects(() => broken((v) => { v.instructions[3].pop(); }), /instructions\[3\]\[5\]: expected an array/);
    check("an instruction without its numbers is refused", r.ok, r.detail);
    r = await rejects(() => broken((v) => { v.functions[0].entry = "0x401004"; }), /instructions are in a function at 0x401000, but the functions section has none there/);
    check("instructions of a function the export doesn't list are refused", r.ok, r.detail);
  }

  console.log("\n-- exports the index refuses --");
  {
    let r = await rejects(() => buildIndex(writeExport("oldformat", exportObject({ format_version: FORMAT_VERSION - 1 })), join(sandbox, "old.sqlite")), new RegExp(`format_version is ${FORMAT_VERSION - 1}, but this stackmap reads ${FORMAT_VERSION}`));
    check("an export of the previous format version is refused, naming both", r.ok, r.detail);
    r = await rejects(() => buildIndex(writeExport("noformat", { program: {} }), join(sandbox, "noformat.sqlite")), /no format_version/);
    check("a file with no format_version is refused", r.ok, r.detail);
    r = await rejects(() => buildIndex(writeExport("unknownkey", { ...exportObject(), surprise: 1 }), join(sandbox, "unknownkey.sqlite")), /unknown top-level key "surprise"/);
    check("an unknown top-level key is refused rather than ignored", r.ok, r.detail);
    r = await rejects(() => buildIndex(writeExport("unknownsection", { ...exportObject(), extras: [1] }), join(sandbox, "unknownsection.sqlite")), /unknown array section "extras"/);
    check("an unknown array section is refused rather than ignored", r.ok, r.detail);
    const wrongType = exportObject();
    wrongType.functions[0].noreturn = "no";
    r = await rejects(() => buildIndex(writeExport("wrongtype", wrongType), join(sandbox, "wrongtype.sqlite")), /functions\[0\]\.noreturn: expected true or false, got "no"/);
    check("a field of the wrong type is refused, naming the row and field", r.ok, r.detail);
    const missing = exportObject();
    delete missing.functions[0].refs_to;
    r = await rejects(() => buildIndex(writeExport("missingfield", missing), join(sandbox, "missingfield.sqlite")), /functions\[0\]\.refs_to: expected an array/);
    check("a missing field is refused, naming it", r.ok, r.detail);
    // An empty section and a missing one must not read alike: "no comments" is not "comments unread".
    const { comments: _comments, ...withoutComments } = exportObject();
    r = await rejects(() => buildIndex(writeExport("missingsection", withoutComments), join(sandbox, "missingsection.sqlite")), new RegExp(`missing "comments"; every format ${FORMAT_VERSION} export has them`));
    check("a missing section is refused, naming it", r.ok, r.detail);
    r = await rejects(() => buildIndex(writeExport("badkind", exportObject({ comments: [{ address: "0x401000", kind: "offcut", text: "x" }] })), join(sandbox, "badkind.sqlite")), /comments\[0\]\.kind: expected one of plate, pre, eol, post, repeatable, got "offcut"/);
    check("a comment of an unknown kind is refused, naming the row", r.ok, r.detail);
    const halfTyped = exportObject();
    halfTyped.data = [{ ...halfTyped.data[0], size: 4 }];
    r = await rejects(() => buildIndex(writeExport("halftyped", halfTyped), join(sandbox, "halftyped.sqlite")), /data\[0\]: a label with no type must have no type_path, size or value/);
    check("an untyped label with a size is refused", r.ok, r.detail);
    const badEnum = exportObject();
    badEnum.types = [{ ...badEnum.types[1], values: [{ name: "X", value: 1, comment: null }] }];
    r = await rejects(() => buildIndex(writeExport("badenum", badEnum), join(sandbox, "badenum.sqlite")), /types\[0\]\.values\[\]\.value: expected a string, got 1/);
    check("an enum value that isn't a decimal string is refused", r.ok, r.detail);
    r = await rejects(() => buildIndex(writeExport("badcounts", exportObject({ counts: { functions: 1 } })), join(sandbox, "badcounts.sqlite")), /counts\.data_labels: expected an integer/);
    check("counts that leave a counter out are refused, naming it", r.ok, r.detail);
    check("a refused build leaves no index behind", !["old.sqlite", "noformat.sqlite", "unknownkey.sqlite", "unknownsection.sqlite", "wrongtype.sqlite", "missingfield.sqlite", "missingsection.sqlite", "badkind.sqlite", "halftyped.sqlite", "badenum.sqlite", "badcounts.sqlite"].some((f) => {
      try {
        statSync(join(sandbox, f));
        return true;
      } catch {
        return false;
      }
    }));
  }

  console.log("\n-- opening and rebuilding --");
  {
    const path = writeExport("open", exportObject());
    let open = await openIndex(path);
    check("the first open builds the index", open.built === "no index yet" && typeof open.buildSeconds === "number", JSON.stringify(open.built));
    check("the index sits beside the export", open.indexPath === indexPathFor(path) && open.indexPath === `${path}.sqlite`);
    open.db.close();
    open = await openIndex(path);
    check("the second open reuses it", open.built === null && open.buildSeconds === null, JSON.stringify(open.built));
    open.db.close();
    const later = new Date(Date.now() + 5000);
    utimesSync(path, later, later);
    open = await openIndex(path);
    check("an export that changed on disk is reindexed", open.built === "the export changed on disk", JSON.stringify(open.built));
    open.db.close();
    const write = new DatabaseSync(indexPathFor(path));
    write.prepare("UPDATE meta SET value = ? WHERE key = ?").run(String(INDEX_VERSION + 1), "index_version");
    write.close();
    open = await openIndex(path);
    check("an index built by another stackmap version is rebuilt", /index version/.test(open.built ?? ""), JSON.stringify(open.built));
    open.db.close();
    const r = await rejects(() => openIndex(join(sandbox, "does-not-exist.json")), /the Ghidra export .*does-not-exist\.json is missing/);
    check("a missing export is an error", r.ok, r.detail);
  }

  console.log("\n-- staleness against the Ghidra project --");
  {
    const p = project("fresh", { versions: [4] });
    const db = statSync(join(p.dbDir, "db.4.gbf"));
    const exported = { file_id: p.fileId, folder: "00/~00000000.db", file: "db.4.gbf", version: 4, size: db.size, mtime_ms: db.mtimeMs };
    check("a project saved no further is fresh", freshness(exported, p.location, p.name).state === "fresh", JSON.stringify(freshness(exported, p.location, p.name)));
    writeFileSync(join(p.dbDir, "db.5.gbf"), "a newer save");
    const stale = freshness(exported, p.location, p.name);
    check("a newer database version is stale, naming both versions", stale.state === "stale" && /db\.4\.gbf -> db\.5\.gbf/.test(stale.reason) && /Re-run ghidra_scripts\/StackmapExport\.java/.test(stale.reason), JSON.stringify(stale));
    check("…and reports what it compared", stale.exported.file === "db.4.gbf" && stale.now.file === "db.5.gbf");
    rmSync(join(p.dbDir, "db.5.gbf"));
    check("removing it makes the export fresh again", freshness(exported, p.location, p.name).state === "fresh");
    // A read-only open (which is how an export is produced) rewrites the project's index files but
    // never the .gbf files, so touching the index must not make an export look stale.
    const index = join(p.location, `${p.name}.rep`, "idata", "~index.dat");
    const later = new Date(Date.now() + 60_000);
    utimesSync(index, later, later);
    check("rewriting the project index (what a read-only open does) leaves it fresh", freshness(exported, p.location, p.name).state === "fresh");

    check("an unreadable project is 'unknown', not fresh and not stale",
      freshness(exported, join(sandbox, "nope/"), "nope").state === "unknown" && /~index\.dat is missing/.test(freshness(exported, join(sandbox, "nope/"), "nope").reason));
    const gone = project("gone", { fileId: "other" });
    const lost = freshness(exported, gone.location, gone.name);
    check("a program that is no longer in the project is 'unknown', naming its file id", lost.state === "unknown" && /no program with file id abc123/.test(lost.reason), JSON.stringify(lost));
    const empty = project("empty", { versions: [] });
    check("a database folder with no db.<N>.gbf is 'unknown'", /no db\.<N>\.gbf/.test(freshness(exported, empty.location, empty.name).reason ?? ""));
    const many = project("many", { versions: [2, 10, 9] });
    const newest = readProgramDatabase(many.location, many.name, many.fileId);
    check("the newest database version is chosen numerically, not by name", newest.found && newest.database.file === "db.10.gbf", JSON.stringify(newest));

    // Through an export: its recorded project path and file id drive the check.
    const real = project("real", { versions: [4] });
    const stat4 = statSync(join(real.dbDir, "db.4.gbf"));
    const path = writeExport("stale", exportObject({
      project: { location: real.location, name: real.name, gpr: `${real.location}${real.name}.gpr` },
      program_database: { file_id: real.fileId, folder: "00/~00000000.db", file: "db.4.gbf", version: 4, size: stat4.size, mtime_ms: stat4.mtimeMs },
    }));
    const open = await openIndex(path);
    check("an export reports itself fresh against its own project", exportFreshness(open.meta, path).state === "fresh", JSON.stringify(exportFreshness(open.meta, path)));
    check("the recorded database is read back from the index", exportedDatabase(open.meta, path).file === "db.4.gbf");
    writeFileSync(join(real.dbDir, "db.5.gbf"), "saved again");
    check("…and stale once the program is saved again", exportFreshness(open.meta, path).state === "stale");
    open.db.close();
    const noProject = await openIndex(writeExport("noproject", exportObject({ project: { location: join(sandbox, "missing/"), name: "missing", gpr: "x" } })));
    check("an export whose project is gone is 'unknown'", exportFreshness(noProject.meta, "noproject").state === "unknown");
    noProject.db.close();
  }
  console.log("\n-- the adapter over a project's roots --");
  {
    const { ghidraFactory } = await import(pathToFileURL(join(root, "dist/adapters/ghidra/adapter.js")).href);
    const { detectAdapter, getAdapter, clearAdapterCache } = await import(pathToFileURL(join(root, "dist/adapters/registry.js")).href);

    /** A Ghidra project directory: a .gpr, its .rep (for staleness), and an export dir beside it. */
    const ghidraRoot = (name, programs) => {
      const p = project(name, { versions: [4] });
      const dir = join(p.location, `${name}.stackmap`);
      mkdirSync(dir, { recursive: true });
      const stat = statSync(join(p.dbDir, "db.4.gbf"));
      for (const [program, overrides] of Object.entries(programs)) {
        const value = exportObject({
          project: { location: p.location, name, gpr: `${p.location}${name}.gpr` },
          program_database: { file_id: p.fileId, folder: "00/~00000000.db", file: "db.4.gbf", version: 4, size: stat.size, mtime_ms: stat.mtimeMs },
          ...overrides,
        });
        value.program = { ...value.program, ...(overrides.program ?? {}), path: `/${program}`, name: program };
        writeFileSync(join(dir, `${program}.json`), JSON.stringify(value, null, 1));
      }
      writeFileSync(join(p.location, `${name}.gpr`), "");
      return p;
    };

    const main = ghidraRoot("main", { "one.exe": {} });
    const alias = ghidraRoot("extra", {
      "two.elf": {
        // No types and no debug-info loader: the case a type lookup must report rather than answer empty.
        types: [],
        data: [],
        comments: [],
        program: { info: { Analyzed: "true" } },
        strings: [{ address: "0x500000", value: "SHARED.WAD", length: 11, type: null, defined: false }],
        pointer_hits: [{ address: "0x600000", target: "0x500000", width: 4 }],
        instructions: [["0x401000", "0x401000", "LWZ r3,0x0(r4)", [], [["0x600000", "READ", -1]], []]],
        functions: [{
          name: "loader", entry: "0x401000", size: 8, body: [["0x401000", "0x401007"]], signature: "void loader(void)",
          calling_convention: "default", noreturn: false, thunk_of: null, source: "USER_DEFINED", refs_to: [], callees: [],
          computed_calls_unresolved: 0, decompile: "ok", pseudocode: "void loader(void) { }\n",
        }],
      },
    });

    check("a directory holding a .gpr is detected as a Ghidra project", detectAdapter(main.location).adapter === "ghidra", JSON.stringify(detectAdapter(main.location)));
    check("…and detection says which project file it found", /found main\.gpr/.test(detectAdapter(main.location).notes.join()), JSON.stringify(detectAdapter(main.location).notes));
    check("a directory with no .gpr is not a Ghidra project", ghidraFactory.detect(sandbox).matched === false);

    const cfg = { name: "bin", root: main.location, adapter: "ghidra", options: {}, enabled: true, aliases: [] };
    const roots = [
      { kind: "root", configured: main.location, path: main.location, include: null, exclude: null },
      { kind: "alias", configured: "~/extra", path: alias.location, include: null, exclude: null },
    ];
    const adapter = ghidraFactory.create(cfg, roots);
    check("a Ghidra index provides functions, types, xref and data, but not symbol resolution",
      adapter.resolve === null && Boolean(adapter.functions) && Boolean(adapter.types) && Boolean(adapter.xref) && Boolean(adapter.data));

    const fn = await adapter.functions.getFunction({ name: "FUN_00401000", limit: 5, context: 2, relatedComments: false });
    check("a function is found by name, naming its program and root", fn.matches.length === 1 && fn.matches[0].program === "/one.exe" && fn.matches[0].root === main.location, JSON.stringify(fn.matches.map((m) => [m.program, m.name])));
    check("…with its callers and callees resolved to names where the export knows them",
      JSON.stringify(fn.matches[0].callers) === '[{"from":"0x401500","function":"0x401400","name":null}]' && JSON.stringify(fn.matches[0].callees) === '[{"entry":"0x401200","name":null},{"entry":"EXTERNAL::0x1","name":null}]',
      JSON.stringify([fn.matches[0].callers, fn.matches[0].callees]));
    check("…its data references apart from its calls", JSON.stringify(fn.matches[0].data_refs) === '[{"from":"0x404000","type":"DATA"}]', JSON.stringify(fn.matches[0].data_refs));
    check("…and its disassembly in address order", JSON.stringify(fn.matches[0].disassembly.map((d) => d.address)) === '["0x401000","0x401001"]', JSON.stringify(fn.matches[0].disassembly));
    check("…and its normalized hash", /^[0-9a-f]{64}$/.test(fn.matches[0].hash ?? ""), String(fn.matches[0].hash));
    const inside = await adapter.functions.getFunction({ address: "0x401008", limit: 5, context: 0, relatedComments: false });
    check("an address inside a body finds the function containing it", inside.matches.map((m) => m.entry).join() === "0x401000", JSON.stringify(inside.matches.map((m) => m.entry)));
    const across = await adapter.functions.getFunction({ name: "loader", limit: 5, context: 0, relatedComments: false });
    check("a function in an alias root is found and attributed to that alias", across.matches.length === 1 && across.matches[0].root === "~/extra" && across.matches[0].program === "/two.elf", JSON.stringify(across.matches.map((m) => [m.root, m.program])));
    const none = await adapter.functions.getFunction({ name: "nothing_here", limit: 5, context: 0, relatedComments: false });
    check("a name that matches nothing returns no matches and says nothing was wrong", none.matches.length === 0 && none.total === 0);

    const [f] = fn.matches;
    check("the plate comment at the entry is the function's header", f.plate_comment === "Loads the archive." && f.repeatable_comment === null, JSON.stringify([f.plate_comment, f.repeatable_comment]));
    check("pre, eol and post comments sit inline at their instructions, marked by kind",
      JSON.stringify(f.disassembly) === JSON.stringify([
        { address: "0x401000", text: "PUSH EBP", comments: [{ kind: "post", text: "prologue done" }] },
        { address: "0x401001", text: "MOV EAX,0x1a0", comments: [{ kind: "pre", text: "check the magic" }, { kind: "eol", text: "416 is the header size" }] },
      ]), JSON.stringify(f.disassembly));
    check("with every instruction returned, no comment is outside the disassembly", f.comments_outside_disassembly === 0, String(f.comments_outside_disassembly));
    check("a body comment at no instruction is listed on its own, not dropped",
      JSON.stringify(f.other_comments) === '[{"address":"0x40100e","kind":"post","text":"jump table for the loader"}]', JSON.stringify(f.other_comments));
    const header = await adapter.functions.getFunction({ name: "FUN_00401000", limit: 5, context: 1, relatedComments: false });
    check("a comment at an instruction the disassembly doesn't reach is counted, not dropped",
      header.matches[0].comments_outside_disassembly === 2 && header.matches[0].disassembly.length === 1 && header.matches[0].plate_comment === "Loads the archive.", JSON.stringify(header.matches[0].comments_outside_disassembly));
    // The function references 0x402000, which carries a repeatable comment. Ghidra would show it here at
    // every reference; stackmap shows it only at its own address unless asked.
    check("a repeatable comment at a referenced address is not repeated in the function by default",
      !JSON.stringify(fn).includes("every level loads") && !("related_comments" in f), JSON.stringify(f));
    const related = (await adapter.functions.getFunction({ name: "FUN_00401000", limit: 5, context: 2, relatedComments: true })).matches[0].related_comments;
    check("related_comments brings in the comments at what the function references, with address and kind",
      JSON.stringify(related) === JSON.stringify([
        { address: "0x401200", kind: "plate", text: "Frees the buffer.", function: null, data: null },
        { address: "0x402000", kind: "repeatable", text: "the archive every level loads", function: null, data: { address: "0x402000", name: "s_VZ.WAD_00402000" } },
        { address: "EXTERNAL::0x1", kind: "plate", text: "imported from the loader", function: null, data: null },
      ]), JSON.stringify(related));
    check("commented addresses the export didn't reach are reported", fn.caveats.some((c) => /\/one\.exe: 2 commented address\(es\) are outside memory and not external symbols/.test(c)), JSON.stringify(fn.caveats));

    const type = await adapter.types.getType({ name: "Header", limit: 5, depth: 1 });
    check("a type is found by name, with its size and alignment", type.matches[0]?.size === 8 && type.matches[0]?.align === 4, JSON.stringify(type.matches[0]));
    const [named, anon] = type.matches[0].fields;
    check("a named member keeps its name and offset", named.name === "magic" && named.offset === 0 && named.anonymous === false, JSON.stringify(named));
    check("an anonymous member is marked anonymous with no name", anon.name === null && anon.anonymous === true && anon.offset === 4, JSON.stringify(anon));
    check("…and the type's caveats explain what an anonymous member is", type.matches[0].caveats.some((c) => /anonymous member has no name/.test(c)), JSON.stringify(type.matches[0].caveats));
    check("a program with no debug types says so rather than answering empty",
      type.caveats.some((c) => /\/two\.elf: this program has no imported debug types/.test(c)), JSON.stringify(type.caveats));

    const enumeration = (await adapter.types.getType({ name: "Palette", limit: 5, depth: 1 })).matches[0];
    check("an enum is found by name, with its values, comments and size",
      enumeration?.kind === "enum" && enumeration.size === 8 && enumeration.description === "palette index" &&
        JSON.stringify(enumeration.values) === '[{"name":"RED","value":"0","comment":null},{"name":"GREEN","value":"1","comment":"the default"},{"name":"PAL_MAX","value":"9223372036854775807","comment":null}]',
      JSON.stringify(enumeration));
    const typedefs = (await adapter.types.getType({ path: "/p.pdb/HeaderAlias", limit: 5, depth: 1 })).matches[0];
    check("a typedef is found by path, with the type it names and that type's layout",
      typedefs?.kind === "typedef" && typedefs.base_type?.path === "/p.pdb/Header" && typedefs.base_type.layout?.fields?.length === 2, JSON.stringify(typedefs));
    const shallow = (await adapter.types.getType({ path: "/p.pdb/HeaderAlias", limit: 5, depth: 0 })).matches[0];
    check("…and at depth 0 says where its base type's layout is", shallow.base_type.layout === undefined && shallow.caveats.some((c) => /ask for \/p\.pdb\/Header /.test(c)), JSON.stringify(shallow));

    const data = async (query) => adapter.data.getData({ limit: 5, maxBytes: 256, relatedComments: false, ...query });
    const callback = (await data({ name: "g_callback" })).matches[0];
    check("a global is found by name, with its type, size, source and value",
      callback?.program === "/one.exe" && callback.type === "pointer" && callback.size === 4 && callback.source === "USER_DEFINED" && callback.value === "FUN_00401000" && callback.value_cut === null,
      JSON.stringify(callback));
    check("…its references from it, naming the function it points at",
      JSON.stringify(callback.references.from) === JSON.stringify([{ from: "0x404000", to: "0x401000", type: "DATA", via: "reference", function: { entry: "0x401000", name: "FUN_00401000" }, data: null }]),
      JSON.stringify(callback.references.from));
    check("…and references to it from other data, naming that data",
      JSON.stringify(callback.references.to) === JSON.stringify([{ from: "0x404010", to: "0x404000", type: "DATA", via: "reference", function: null, data: { address: "0x404010", name: "g_table" } }]),
      JSON.stringify(callback.references.to));
    const exactFirst = await data({ name: "g_table" });
    check("an exact name ranks before a name containing it", exactFirst.matches.map((m) => m.name).join() === "g_table,g_table_second" && exactFirst.total === 2, JSON.stringify(exactFirst.matches.map((m) => m.name)));
    const byAddress = await data({ address: "0x404013" });
    check("an address inside a typed item finds that item", byAddress.matches.map((m) => m.name).join() === "g_table", JSON.stringify(byAddress.matches.map((m) => m.name)));
    const offcut = (await data({ address: "0x404014" })).matches[0];
    check("an address with its own label finds that label, which names the item it is inside", offcut?.name === "g_table_second" && offcut.type === null && offcut.inside === "0x404010", JSON.stringify(offcut));
    const table = exactFirst.matches[0];
    check("an item carries every comment at an address it covers", JSON.stringify(table.comments) === '[{"address":"0x404010","kind":"eol","text":"two handlers"},{"address":"0x404014","kind":"pre","text":"second handler"}]', JSON.stringify(table.comments));
    const untyped = (await data({ address: "0x402000" })).matches[0];
    check("a label on untyped bytes is found, with no type, size or value",
      untyped?.name === "s_VZ.WAD_00402000" && untyped.type === null && untyped.size === null && untyped.value === null && untyped.value_cut === null, JSON.stringify(untyped));
    check("…with the repeatable comment at its own address, marked as one",
      JSON.stringify(untyped.comments) === '[{"address":"0x402000","kind":"repeatable","text":"the archive every level loads"}]', JSON.stringify(untyped.comments));
    check("…and every reference to it: an instruction's, and a pointer word from stackmap's own scan",
      JSON.stringify(untyped.references.to.map((r) => [r.from, r.type, r.via, r.function?.name ?? null])) === '[["0x401001","READ","reference","FUN_00401000"],["0x403000",null,"pointer word (4 bytes)",null]]',
      JSON.stringify(untyped.references.to));
    const cut = (await data({ name: "g_credits" })).matches[0];
    check("a long value is cut at 256 bytes by default without splitting a character, and the cut gives the full size",
      cut.value === `x${"\u00e9".repeat(127)}` && JSON.stringify(cut.value_cut) === '{"shown_bytes":255,"full_bytes":401}' && cut.size === 401, JSON.stringify([cut.value.length, cut.value_cut]));
    const short = (await data({ name: "g_credits", maxBytes: 5 })).matches[0];
    check("max_bytes sets the cut", short.value === "x\u00e9\u00e9" && JSON.stringify(short.value_cut) === '{"shown_bytes":5,"full_bytes":401}', JSON.stringify([short.value, short.value_cut]));
    const whole = (await data({ name: "g_credits", maxBytes: 401 })).matches[0];
    check("…and a cap the value fits in reports no cut", whole.value.length === 201 && whole.value_cut === null, JSON.stringify(whole.value_cut));
    check("get_data brings no related comments unless asked", !("related_comments" in callback) && !JSON.stringify(callback).includes("Loads the archive"), JSON.stringify(callback));
    const relatedData = (await data({ name: "g_callback", relatedComments: true })).matches[0].related_comments;
    check("related_comments on data covers both what it references and what references it",
      JSON.stringify(relatedData.map((c) => [c.address, c.kind, c.function?.name ?? null, c.data?.name ?? null])) ===
        '[["0x401000","plate","FUN_00401000",null],["0x401000","post","FUN_00401000",null],["0x404010","eol",null,"g_table"]]',
      JSON.stringify(relatedData));
    const noData = await data({ name: "nothing_here" });
    check("a label that matches nothing says what the data section leaves out, per program",
      noData.total === 0 && noData.caveats.filter((c) => /3 label\(s\) on instructions are code .*1 are outside memory.*2 defined data item\(s\) have no label/.test(c)).length === 2, JSON.stringify(noData.caveats));

    const str = await adapter.xref.findRefs({ string: "VZ.WAD", limit: 10, context: 1 });
    check("a string reference is found through an instruction reference",
      str.hits.some((h) => h.program === "/one.exe" && h.via === "reference (READ)" && h.address === "0x401001"), JSON.stringify(str.hits));
    check("…and through one pointer hop, naming the width",
      str.hits.some((h) => h.via === "pointer word (4 bytes)" && h.address === "0x403000"), JSON.stringify(str.hits.map((h) => h.via)));
    check("…with the instruction and its neighbours as context",
      str.hits.find((h) => h.address === "0x401001")?.context.map((c) => c.address).join() === "0x401000,0x401001", JSON.stringify(str.hits.find((h) => h.address === "0x401001")?.context));
    check("the pointer scan's blind spot is stated", str.caveats.some((c) => /pointer words were scanned in \d+ initialized, non-executable block/.test(c)), JSON.stringify(str.caveats));
    const hop = await adapter.xref.findRefs({ string: "SHARED.WAD", limit: 10, context: 0 });
    check("an instruction that reads a pointer word is reported as reaching the string",
      hop.hits.some((h) => h.via.includes("to the pointer word 0x600000") && h.address === "0x401000" && h.function?.name === "loader"), JSON.stringify(hop.hits.map((h) => h.via)));
    const missing = await adapter.xref.findRefs({ string: "not-in-any-program", limit: 5, context: 0, relatedComments: false });
    check("a string no program holds is reported as absent per program", missing.hits.length === 0 && missing.caveats.filter((c) => /no string matching/.test(c)).length === 2, JSON.stringify(missing.caveats));

    const constant = await adapter.xref.findRefs({ constant: "0x1a0", limit: 5, context: 0, relatedComments: false });
    check("a constant is found among instruction operands", constant.hits.length === 1 && constant.hits[0].address === "0x401001" && constant.hits[0].kind === "constant", JSON.stringify(constant.hits));
    const decimal = await adapter.xref.findRefs({ constant: "416", limit: 5, context: 0, relatedComments: false });
    check("the same constant in decimal finds the same instruction", decimal.hits.map((h) => h.address).join() === "0x401001", JSON.stringify(decimal.hits.map((h) => h.address)));
    const negative = await adapter.xref.findRefs({ constant: "-1", limit: 5, context: 0, relatedComments: false });
    check("a negative constant is also looked up as its two's complement", negative.total === 0 && negative.hits.length === 0);
    let bad = null;
    try {
      await adapter.xref.findRefs({ constant: "not a number", limit: 5, context: 0, relatedComments: false });
    } catch (err) {
      bad = err.message;
    }
    check("a constant that isn't a number is an error saying what to pass", /is not a number; pass a decimal/.test(bad ?? ""), String(bad));

    const stats = adapter.stats();
    check("stats count each root's programs and rows", stats.roots.length === 2 && stats.roots[0].functions === 1 && stats.roots[0].programs === "/one.exe" && stats.roots[1].programs === "/two.elf", JSON.stringify(stats.roots));
    check("stats name the adapter and how many exports were opened", stats.adapter === "ghidra" && stats.exportsLoaded === 2);
    check("stats count data labels and comments per root", stats.roots[0].data === 6 && stats.roots[0].comments === 10 && stats.roots[1].data === 0, JSON.stringify(stats.roots.map((r) => [r.data, r.comments])));

    // A root that is a Ghidra project with no export yet, and one that is not a project at all.
    const bare = project("bare", { versions: [4] });
    writeFileSync(join(bare.location, "bare.gpr"), "");
    const noExport = ghidraFactory.create(cfg, [
      { kind: "root", configured: bare.location, path: bare.location, include: null, exclude: null },
      { kind: "alias", configured: "~/not-ghidra", path: sandbox, include: null, exclude: null },
    ]);
    const empty = await noExport.functions.getFunction({ name: "anything", limit: 5, context: 0, relatedComments: false });
    check("a project with no export says which script to run rather than answering empty",
      empty.caveats.some((c) => /bare\.gpr has no export in bare\.stackmap\/. Run ghidra_scripts\/StackmapExport\.java/.test(c)), JSON.stringify(empty.caveats));
    check("a root that is not a Ghidra project directory is reported too",
      empty.caveats.some((c) => /~\/not-ghidra: no \.gpr file/.test(c)), JSON.stringify(empty.caveats));

    let refused = null;
    try {
      ghidraFactory.create({ ...cfg, include: ["app"] }, roots);
    } catch (err) {
      refused = err.message;
    }
    check("include on a Ghidra index is refused, since there is no source to scan", /is a Ghidra project, so "include" does not apply/.test(refused ?? ""), String(refused));
    refused = null;
    try {
      ghidraFactory.create({ ...cfg, aliases: [{ path: "~/extra", exclude: ["x"] }] }, roots);
    } catch (err) {
      refused = err.message;
    }
    check("exclude on a Ghidra alias is refused as well", /alias ~\/extra is a Ghidra project/.test(refused ?? ""), String(refused));

    // Staleness reaches the answers, and is re-read per call: this adapter already answered above,
    // and the program is saved in Ghidra only now.
    writeFileSync(join(main.dbDir, "db.5.gbf"), "saved in Ghidra");
    const sameAdapter = await adapter.functions.getFunction({ name: "FUN_00401000", limit: 5, context: 0, relatedComments: false });
    check("an adapter that already answered notices the program being saved afterwards",
      sameAdapter.caveats.some((c) => /was saved in Ghidra since this export was written/.test(c)), JSON.stringify(sameAdapter.caveats));
    const stale = ghidraFactory.create(cfg, roots);
    const staleAnswer = await stale.functions.getFunction({ name: "FUN_00401000", limit: 5, context: 0, relatedComments: false });
    check("an answer from a stale export carries the reason in its caveats",
      staleAnswer.matches.length === 1 && staleAnswer.caveats.some((c) => /was saved in Ghidra since this export was written/.test(c)), JSON.stringify(staleAnswer.caveats));

    // An adapter holds its indexes open until closed. Windows refuses to delete or replace an open
    // file, so a handle nobody closes breaks the sandbox cleanup below and a reindex after an export
    // changes. A closed adapter refuses lookups rather than quietly reopening its indexes.
    const lookup = { name: "FUN_00401000", limit: 5, context: 0, relatedComments: false };
    for (const a of [adapter, noExport, stale]) a.close();
    let closed = await rejects(() => adapter.functions.getFunction(lookup), /index "bin" was closed/);
    check("a closed adapter refuses lookups instead of reopening its indexes", closed.ok, closed.detail);

    const conf = { globalExclude: [] };
    const single = { ...cfg, name: "bin-registry", aliases: [] };
    const first = getAdapter(conf, single);
    await first.functions.getFunction(lookup);
    clearAdapterCache();
    closed = await rejects(() => first.functions.getFunction(lookup), /index "bin-registry" was closed/);
    check("clearAdapterCache closes the adapters it drops", closed.ok, closed.detail);
    const second = getAdapter(conf, single);
    await second.functions.getFunction(lookup);
    const third = getAdapter(conf, { ...single, options: { changed: true } });
    closed = await rejects(() => second.functions.getFunction(lookup), /index "bin-registry" was closed/);
    check("a config change closes the adapter it replaces", third !== second && closed.ok, closed.detail);
    clearAdapterCache();

    console.log("\n-- call graphs --");
    {
      const { callGraphArg } = await import(pathToFileURL(join(root, "dist/args.js")).href);
      const called = (name, base, overrides = {}) => ({ ...fnRow(name, base, "USER_DEFINED", 2), ...overrides });
      // main calls a and b, and 0x40f000, where no function starts: Ghidra leaves that one out of callees.
      // a and b both reach leaf; b also calls itself and main. stub is a thunk for an import. leaf jumps
      // to tail, which nothing calls but code outside every function and a pointer in data.
      const graph = ghidraRoot("calls", { "calls.exe": {
        functions: [
          // main's refs_to leaves out b, as a reference list cut short would.
          called("main", 0x401000, { callees: ["0x403000", "0x402000"], computed_calls_unresolved: 2 }),
          called("a", 0x402000, { callees: ["0x405000", "0x404000"], refs_to: [["0x401000", "0x401000", "UNCONDITIONAL_CALL", true]] }),
          called("b", 0x403000, { callees: ["0x404000", "0x401000", "0x403000"], refs_to: [["0x401001", "0x401000", "UNCONDITIONAL_CALL", true]] }),
          called("leaf", 0x404000, { refs_to: [["0x402000", "0x402000", "UNCONDITIONAL_CALL", true], ["0x403000", "0x403000", "UNCONDITIONAL_CALL", true], ["0x402001", "0x402000", "DATA", false]] }),
          called("stub", 0x405000, { thunk_of: "EXTERNAL::0x7", decompile: "not_applicable", pseudocode: null, refs_to: [["0x402001", "0x402000", "UNCONDITIONAL_CALL", true]] }),
          called("tail", 0x406000, { refs_to: [["0x404001", "0x404000", "UNCONDITIONAL_JUMP", false], ["0x409000", null, "UNCONDITIONAL_CALL", true], ["0x500000", null, "DATA", false]] }),
        ],
        instructions: [
          insn("0x401000", "0x401000", "CALL a", { refs: [["0x402000", "UNCONDITIONAL_CALL", 0]] }),
          insn("0x401001", "0x401000", "CALL nowhere", { refs: [["0x40f000", "UNCONDITIONAL_CALL", 0]] }),
          insn("0x404000", "0x404000", "JNZ leaf", { refs: [["0x404000", "CONDITIONAL_JUMP", 0]] }),
          insn("0x404001", "0x404000", "JMP tail", { refs: [["0x406000", "UNCONDITIONAL_JUMP", 0]] }),
          insn("0x405000", "0x405000", "JMP import", { refs: [["EXTERNAL::0x7", "COMPUTED_JUMP", 0]] }),
          insn("0x409000", null, "CALL tail", { refs: [["0x406000", "UNCONDITIONAL_CALL", 0]] }),
        ],
      } });
      const adapter = ghidraFactory.create({ ...cfg, name: "calls", root: graph.location }, [{ kind: "root", configured: graph.location, path: graph.location, include: null, exclude: null }]);
      try {
        const ask = (query) => adapter.functions.getFunction({ limit: 5, context: 0, relatedComments: false, ...query });
        const walk = async (name, direction, depth, maxNodes = 100) => (await ask({ name, callgraph: { direction, depth, maxNodes } })).matches[0].callgraph;
        /** A tree on one line: each node's name (or address) and markers, then what is under it. */
        const line = ({ name, entry, callees, callers, ...markers }) => {
          const marked = Object.entries(markers).map(([k, v]) => (v === true ? k : `${k}=${v}`)).join(" ");
          return `${name ?? entry}${marked && `[${marked}]`}${callees ?? callers ? `(${(callees ?? callers).map(line).join(", ")})` : ""}`;
        };

        const one = await ask({ name: "main", callgraph: { direction: "callees", depth: 1, maxNodes: 100 } });
        check("a call graph answer is the function's identity and its tree, with no pseudocode or caller lists",
          JSON.stringify(one.matches) === JSON.stringify([{
            program: "/calls.exe", root: graph.location, name: "main", entry: "0x401000",
            callgraph: { nodes: 4, tree: { name: "main", entry: "0x401000", computed_calls_unresolved: 2, callees: [
              { name: "a", entry: "0x402000", not_shown: 2 }, { name: "b", entry: "0x403000", not_shown: 3 }, { name: null, entry: "0x40f000", no_function: true },
            ] } },
          }]), JSON.stringify(one.matches));

        const callees = await walk("main", "callees", 5);
        const expected = "main[computed_calls_unresolved=2](a(leaf[jumps_to_functions=1], stub[thunk](EXTERNAL::0x7[external])), b(main[seen], b[seen], leaf[seen]), 0x40f000[no_function])";
        check("callees are followed to the depth asked for; recursion and a function reached twice are marked seen and not expanded", line(callees.tree) === expected && callees.nodes === 10 && !("cut" in callees), `${line(callees.tree)} ${JSON.stringify({ ...callees, tree: undefined })}`);
        const two = await walk("main", "callees", 2);
        check("a function at the depth limit says how many callees are not shown, so it doesn't read as having none",
          line(two.tree) === "main[computed_calls_unresolved=2](a(leaf[jumps_to_functions=1], stub[thunk not_shown=1]), b(main[seen], b[seen], leaf[seen]), 0x40f000[no_function])" && !("cut" in two), line(two.tree));

        const callers = await walk("leaf", "callers", 5);
        check("callers come from the callees read backwards, so one the reference list lacks (b calling main) is there",
          line(callers.tree) === "leaf(a(main(b[seen])), b(main[seen], b[seen]))" && callers.nodes === 7, line(callers.tree));
        const imported = await walk("stub", "callers", 1);
        check("a thunk is marked as one at the root too", line(imported.tree) === "stub[thunk](a[not_shown=1])", line(imported.tree));
        const tail = await ask({ name: "tail", callgraph: { direction: "callers", depth: 3, maxNodes: 100 } });
        check("a function with no callers to list still says what else refers to it: a call outside every function, a jump, and a pointer",
          line(tail.matches[0].callgraph.tree) === "tail[calls_outside_functions=1 other_references=2]", line(tail.matches[0].callgraph.tree));
        check("a callers answer says how many calls in the program go through an unknown pointer",
          tail.caveats.some((c) => /^\/calls\.exe: 2 call\(s\) in this program go through a pointer/.test(c)) && !one.caveats.some((c) => /through a pointer/.test(c)), JSON.stringify(tail.caveats));

        // Beyond the first four nodes are leaf, stub and the import, and b's three repeats, which aren't left out.
        const capped = await walk("main", "callees", 5, 4);
        check("max_nodes drops the deepest functions first and says how many were left out",
          line(capped.tree) === "main[computed_calls_unresolved=2](a[not_shown=2], b[not_shown=3], 0x40f000[no_function])" && JSON.stringify(capped.cut) === '{"max_nodes":4,"functions_left_out":3}' && capped.nodes === 4,
          `${line(capped.tree)} ${JSON.stringify(capped.cut)}`);
        const within = await walk("main", "callees", 2, 2);
        check("…counting only functions within the depth, and those of a level cut part-way",
          line(within.tree) === "main[computed_calls_unresolved=2 not_shown=2](a[not_shown=2])" && JSON.stringify(within.cut) === '{"max_nodes":2,"functions_left_out":4}', `${line(within.tree)} ${JSON.stringify(within.cut)}`);
        const repeats = await walk("main", "callees", 2, 6);
        check("a cut that drops only repeats is still reported, with no function left out",
          line(repeats.tree).endsWith("b[not_shown=3], 0x40f000[no_function])") && JSON.stringify(repeats.cut) === '{"max_nodes":6,"functions_left_out":0}', `${line(repeats.tree)} ${JSON.stringify(repeats.cut)}`);
        const exact = await walk("main", "callees", 5, 10);
        check("a tree that just fits is not called cut", exact.nodes === 10 && !("cut" in exact), JSON.stringify(exact.cut));
        check("every match gets its own tree", (await ask({ name: "a", callgraph: { direction: "callees", depth: 1, maxNodes: 2 } })).matches.map((m) => `${m.name}:${m.callgraph.nodes}`).join() === "a:2,main:2,leaf:1,tail:1");

        const plain = (await ask({ name: "main" })).matches[0];
        const detailed = (await ask({ name: "main", details: true, callgraph: { direction: "callees", depth: 1, maxNodes: 100 } })).matches[0];
        check("with details, the whole record comes back beside the tree", JSON.stringify(detailed) === JSON.stringify({ ...plain, callgraph: one.matches[0].callgraph }) && plain.pseudocode.includes("void main"), JSON.stringify(detailed));
        check("without callgraph, the record has the fields it always had",
          Object.keys(plain).join() === "program,root,name,entry,size,hash,signature,plate_comment,repeatable_comment,calling_convention,noreturn,thunk_of,source,decompile,decompile_error,pseudocode,computed_calls_unresolved,callers,callees,data_refs,disassembly,comments_outside_disassembly", Object.keys(plain).join());
      } finally {
        adapter.close();
      }

      const parsed = callGraphArg("t", { direction: "callers", depth: 3 });
      check("max_nodes is 100 when absent, and an absent callgraph is absent", JSON.stringify(parsed) === '{"direction":"callers","depth":3,"maxNodes":100}' && callGraphArg("t", undefined) === undefined, JSON.stringify(parsed));
      for (const [what, value, pattern] of [
        ["a callgraph that isn't an object", "callees", /'callgraph' must be \{.*\}, got "callees"\./],
        ["null", null, /'callgraph' must be \{.*\}, got null\./],
        ["an unknown key", { direction: "callees", depth: 1, maxNodes: 5 }, /unknown key\(s\) "maxNodes", got \{.*"maxNodes":5\}/],
        ["an unknown direction", { direction: "both", depth: 1 }, /'callgraph\.direction' must be "callees" or "callers", got "both"/],
        ["a missing depth", { direction: "callees" }, /requires 'depth'.*got \{"direction":"callees"\}/],
        ["a depth of 0", { direction: "callees", depth: 0 }, /'callgraph\.depth' must be a whole number of at least 1, got 0\./],
        ["a depth that is text", { direction: "callees", depth: "2" }, /'callgraph\.depth' must be a whole number of at least 1, got "2"/],
        ["a depth that isn't whole", { direction: "callees", depth: 1.5 }, /'callgraph\.depth' must be a whole number of at least 1, got 1\.5/],
        ["a max_nodes of 0", { direction: "callees", depth: 1, max_nodes: 0 }, /'callgraph\.max_nodes' must be a whole number of at least 1, got 0\./],
        ["a null max_nodes", { direction: "callees", depth: 1, max_nodes: null }, /'callgraph\.max_nodes' must be a whole number of at least 1, got null/],
      ]) {
        const r = await rejects(() => callGraphArg("t", value), pattern);
        check(`callgraph: ${what} is an error showing the value`, r.ok, r.detail);
      }
    }

    console.log("\n-- notes stamped on compiled functions --");
    const { NoteStore } = await import(pathToFileURL(join(root, "dist/notes/store.js")).href);
    const { openFunctions } = await import(pathToFileURL(join(root, "dist/notes/functions.js")).href);
    const { functionRepos, noteWrite, noteGet, noteSearch } = await import(pathToFileURL(join(root, "dist/notes/tools.js")).href);
    const U = "USER_DEFINED";
    /** A program of [name, base, source, code options] functions. */
    const program = (...functions) => ({
      functions: functions.map(([name, base, source, options]) => fnRow(name, base, source, codeAt(base, options).length)),
      instructions: functions.flatMap(([, base, , options]) => codeAt(base, options)),
    });
    const original = program(["load_save", 0x401000, U], ["FUN_00402000", 0x402000, "DEFAULT", { limit: "0x20" }], ["stub", 0x403000, U, { limit: "0x30" }], ["dup", 0x404000, U, { limit: "0x40" }], ["dup", 0x405000, U, { limit: "0x41" }]);
    const game = ghidraRoot("game", { "game.exe": original });
    const extra = ghidraRoot("addon", { "game.exe": original, "addon.dll": original });
    const gameFile = join(game.location, "game.stackmap", "game.exe.json");
    /**
     * Put a new version of the game's export in place. Its time always moves on: a new export is told by its
     * time and size, and two written within one clock tick could share both, which real ones can't.
     */
    let exports = 0;
    const replaceExport = (text) => {
      writeFileSync(`${gameFile}.tmp`, text);
      const time = new Date(Date.now() + ++exports * 5000);
      utimesSync(`${gameFile}.tmp`, time, time);
      renameSync(`${gameFile}.tmp`, gameFile);
    };
    /** Export the game again, as Ghidra would: a new file renamed over the old one. */
    const reexport = (overrides) => {
      replaceExport(JSON.stringify({ ...JSON.parse(readFileSync(gameFile, "utf8")), ...overrides, export_seconds: 2.5 }));
    };
    const gameRoots = [
      { kind: "root", configured: game.location, path: game.location, include: null, exclude: null },
      { kind: "alias", configured: "~/addon", path: extra.location, include: null, exclude: null },
    ];
    const gameAdapter = ghidraFactory.create({ ...cfg, name: "game" }, gameRoots);
    const notes = new NoteStore(join(sandbox, "notes"));
    try {
      const roots = (repo) => (repo === "game" ? { roots: gameRoots } : { roots: null, reason: `no enabled index named "${repo}"` });
      /** A note tool call as the server makes one: open the projects it needs, then run it. */
      const call = async (tool, name, args) => {
        const functionsFor = await openFunctions(functionRepos(notes, name, args), async (repo) => {
          if (repo !== "game") throw new Error(`no enabled index named "${repo}"`);
          return gameAdapter.functions.snapshot();
        });
        return tool(notes, args, roots, functionsFor);
      };
      const G = "~/addon";
      const write = (id, functions, more = {}) => call(noteWrite, "note_write", { id, title: id, body: `About ${id}.`, repo: "game", functions, ...more });
      const drift = async (id) => (await call(noteGet, "note_get", { id })).drift;

      await Promise.all([gameAdapter.functions.snapshot(), gameAdapter.functions.snapshot()]);
      const first = await write("named", [{ program: "/addon.dll", function: "load_save" }]);
      check("note_write stamps a function and counts it", first.stampedFunctions === 1 && first.stampedFiles === 0 && first.staleExports === undefined, JSON.stringify(first));
      const stamp = notes.get("named").functions[0];
      check("a stamp records the program, alias, name, entry, source, hash and time",
        stamp.program === "/addon.dll" && stamp.root === G && stamp.function === "load_save" && stamp.entry === "0x401000" && stamp.source === U && /^[0-9a-f]{64}$/.test(stamp.hash) && !Number.isNaN(Date.parse(stamp.at)), JSON.stringify(stamp));
      const main = game.location;
      const ofGame = (fn) => ({ program: "/game.exe", function: fn, root: main });
      await write("user", [ofGame("load_save")]);
      check("a function in the main root records no root", !("root" in notes.get("user").functions[0]), JSON.stringify(notes.get("user").functions));
      await write("generated", [ofGame("0x00402000")]);
      check("an entry address stamps the function there, whatever its padding", notes.get("generated").functions[0].function === "FUN_00402000" && notes.get("generated").functions[0].source === "DEFAULT", JSON.stringify(notes.get("generated").functions));
      await write("second-dup", [ofGame("0x405000")]);
      await write("stubby", [ofGame("stub")]);
      await write("by-file-name", [{ program: "addon.dll", function: "stub" }]);
      check("a program is also named without its leading slash, and stored with it", notes.get("by-file-name").functions[0].program === "/addon.dll");

      const refusals = [
        ["a program in two roots", [{ program: "/game.exe", function: "load_save" }], /functions\[0\]: more than one export is of "\/game\.exe" \(in .*, ~\/addon\); pass "root"/],
        ["an unknown program", [{ program: "/nope.exe", function: "load_save" }], /no export of a program "\/nope\.exe"\. Known: \/game\.exe/],
        ["an unknown root", [{ program: "/game.exe", function: "stub", root: "~/nope" }], /no root "~\/nope" in this project\. Known: /],
        ["an unknown function", [ofGame("load")], /no function named "load" in \/game\.exe/],
        ["a name several functions have", [ofGame("dup")], /2 functions are named "dup" in \/game\.exe \(dup at 0x404000, dup at 0x405000\); pass the entry address/],
        ["an address inside a body", [ofGame("0x401004")], /no function starts at 0x401004 in \/game\.exe; it is inside load_save, whose entry is 0x401000/],
        ["an address in no function", [ofGame("0x900000")], /no function starts at 0x900000 in \/game\.exe\.$/],
        ["a string instead of a list", "load_save", /'functions' must be a list of \{"program"/],
        ["an entry without a program", [{ function: "stub" }], /functions\[0\] = \{"function":"stub"\}/],
        ["an entry with an unknown key", [{ ...ofGame("stub"), address: "0x1" }], /every entry in 'functions' must be/],
        ["an entry whose function isn't a string", [{ program: "/game.exe", function: 4198400 }], /functions\[0\] = \{"program":"\/game\.exe","function":4198400\}/],
      ];
      for (const [label, functions, pattern] of refusals) {
        const r = await rejects(() => write("refused", functions), pattern);
        check(`note_write refuses ${label}`, r.ok, r.detail);
      }
      let r = await rejects(() => write("refused", [ofGame("stub")], { repo: "nowhere" }), /can't stamp functions — no enabled index named "nowhere"/);
      check("note_write refuses functions when the note's project can't be found", r.ok, r.detail);
      check("…and a refused write leaves no note", !notes.exists("refused"));

      check("an untouched function is unchanged", JSON.stringify(await drift("user")) === JSON.stringify([{ program: "/game.exe", function: "load_save", entry: "0x401000", state: "unchanged" }]), JSON.stringify(await drift("user")));
      reexport({});
      check("…and still is after the same program is exported again", (await drift("user"))[0].state === "unchanged" && (await drift("generated"))[0].state === "unchanged", JSON.stringify(await drift("user")));

      reexport(program(["load_save", 0x401000, U, { limit: "0x1a4" }], ["FUN_00402000", 0x402000, "DEFAULT", { limit: "0x21" }], ["stub", 0x413000, U, { limit: "0x30", table: 0x512000 }], ["dup", 0x404000, U, { limit: "0x40" }], ["dup", 0x405000, U, { limit: "0x41" }]));
      check("a changed function is 'changed', read from the new export by the same adapter", (await drift("user"))[0].state === "changed" && (await drift("generated"))[0].state === "changed", JSON.stringify([await drift("user"), await drift("generated")]));
      let d = (await drift("stubby"))[0];
      check("a named function with the same hash elsewhere is 'moved', with its new entry", d.state === "moved" && d.new_entry === "0x413000" && d.new_name === undefined, JSON.stringify(d));
      check("a function whose name another one shares is told apart by its entry", (await drift("second-dup"))[0].state === "unchanged", JSON.stringify(await drift("second-dup")));
      let got = await call(noteGet, "note_get", { id: "stubby" });
      check("a moved function has the same code, so it raises no caveat", got.caveat === null, String(got.caveat));
      got = await call(noteGet, "note_get", { id: "user" });
      check("a changed one does, naming it", /predates 1 change.*\/game\.exe load_save:changed/.test(got.caveat ?? ""), String(got.caveat));
      const found = async (query) => (await call(noteSearch, "note_search", { query })).results;
      const [hit] = await found("user");
      check("note_search reports function drift and the caveat", hit.id === "user" && hit.drift[0].state === "changed" && /load_save:changed/.test(hit.caveat), JSON.stringify(hit));

      reexport(program(["load_save", 0x431000, U, { limit: "0x1a4" }], ["parse_header", 0x402000, U, { limit: "0x20" }], ["save_slot", 0x403000, U, { limit: "0x30" }], ["dup", 0x444000, U, { limit: "0x50" }], ["dup", 0x455000, U, { limit: "0x41" }]));
      d = (await drift("stubby"))[0];
      check("a name that is gone, with the same hash at the entry, is 'renamed' with the new name", d.state === "renamed" && d.new_name === "save_slot" && d.new_entry === undefined, JSON.stringify(d));
      d = (await drift("generated"))[0];
      check("a generated name is only an address, so naming the function leaves it 'unchanged' and the name is reported", d.state === "unchanged" && d.new_name === "parse_header", JSON.stringify(d));
      d = (await drift("user"))[0];
      check("a function that both moved and changed is 'changed', with its new entry", d.state === "changed" && d.new_entry === "0x431000", JSON.stringify(d));
      d = (await drift("second-dup"))[0];
      check("among functions sharing a name, none at the entry, the one with the hash is it", d.state === "moved" && d.new_entry === "0x455000", JSON.stringify(d));

      reexport(program(["a", 0x461000, U, { limit: "0x30" }], ["b", 0x462000, U, { limit: "0x30" }], ["dup", 0x463000, U, { limit: "0x50" }], ["dup", 0x464000, U, { limit: "0x51" }], ["other", 0x402000, U, { limit: "0x99" }]));
      d = (await drift("stubby"))[0];
      check("a function found by neither name nor entry is 'missing', listing the ones with its hash without choosing",
        JSON.stringify({ ...d, program: undefined }) === JSON.stringify({ function: "stub", entry: "0x403000", state: "missing", candidates: [{ function: "a", entry: "0x461000" }, { function: "b", entry: "0x462000" }], candidate_count: 2 }), JSON.stringify(d));
      d = (await drift("user"))[0];
      check("…and with no function sharing its hash it lists none", d.state === "missing" && d.candidates === undefined, JSON.stringify(d));
      d = (await drift("second-dup"))[0];
      check("several functions with the name, none at the entry or with the hash, is 'unresolved', not a guess", d.state === "unresolved" && /2 functions are now named "dup" and none is at 0x405000 \(dup at 0x463000, dup at 0x464000\)/.test(d.reason), JSON.stringify(d));
      const many = program(...Array.from({ length: 15 }, (_, i) => [`thunk${i}`, 0x470000 + i * 0x100, U, { limit: "0x30" }]));
      reexport(many);
      d = (await drift("stubby"))[0];
      check("a hash many functions share lists the first ten and counts them all", d.candidates.length === 10 && d.candidate_count === 15, JSON.stringify([d.candidates?.length, d.candidate_count]));

      reexport(original);
      writeFileSync(join(game.dbDir, "db.5.gbf"), "saved in Ghidra");
      got = await call(noteGet, "note_get", { id: "user" });
      check("a stale export is still compared, and flagged with the reason",
        got.drift[0].state === "unchanged" && got.drift[0].stale_export === true && /was saved in Ghidra since this export was written/.test(got.drift[0].stale_reason), JSON.stringify(got.drift));
      check("…and the caveat says so", /1 function\(s\) were compared with a Ghidra export that is older/.test(got.caveat ?? ""), String(got.caveat));
      const late = await write("late", [ofGame("stub")]);
      check("a stamp taken from a stale export says so", late.staleExports?.length === 1 && /was saved in Ghidra since/.test(late.staleExports[0]), JSON.stringify(late));
      renameSync(join(game.location, "game.rep"), join(game.location, "game.gone"));
      d = (await drift("user"))[0];
      check("an export whose freshness can't be checked is flagged \"unknown\", not fresh", d.state === "unchanged" && d.stale_export === "unknown" && /~index\.dat is missing/.test(d.stale_reason), JSON.stringify(d));
      renameSync(join(game.location, "game.gone"), join(game.location, "game.rep"));

      await write("user", undefined, { body: "Only the prose changed." });
      check("updating a note without functions keeps its stamps", notes.get("user").functions[0]?.function === "load_save");

      writeFileSync(join(sandbox, "notes", "elsewhere.md"), readFileSync(notes.pathFor("user"), "utf8").replace('id: "user"', 'id: "elsewhere"').replace('repo: "game"', 'repo: "nowhere"'));
      d = (await drift("elsewhere"))[0];
      check("a project that can't be found is 'unresolved', with the reason", d.state === "unresolved" && /no enabled index named "nowhere"/.test(d.reason), JSON.stringify(d));
      writeFileSync(join(sandbox, "notes", "unaliased.md"), readFileSync(notes.pathFor("named"), "utf8").replace('id: "named"', 'id: "unaliased"').replace('root: "~/addon"', 'root: "~/old"'));
      d = (await drift("unaliased"))[0];
      check("an alias no longer configured is 'unresolved', with the reason", d.state === "unresolved" && /alias "~\/old" is no longer configured/.test(d.reason), JSON.stringify(d));
      const text = readFileSync(gameFile, "utf8");
      rmSync(gameFile);
      d = (await drift("user"))[0];
      check("a program whose export is gone is 'unresolved', saying which export is missing", d.state === "unresolved" && /no export of \/game\.exe in .*game\.gpr has no export in game\.stackmap/.test(d.reason), JSON.stringify(d));
      replaceExport(text.replace(`"format_version":${FORMAT_VERSION}`, `"format_version":${FORMAT_VERSION - 1}`));
      d = (await drift("user"))[0];
      check("an export that can't be read is 'unresolved', with the reason", d.state === "unresolved" && new RegExp(`format_version is ${FORMAT_VERSION - 1}`).test(d.reason), JSON.stringify(d));
      replaceExport(text);
      check("…and it is compared again once it can be", (await drift("user"))[0].state === "unchanged", JSON.stringify(await drift("user")));
    } finally {
      notes.close();
      gameAdapter.close();
    }
  }
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall ghidra checks passed" : `\n${failed} ghidra check(s) failed`);
process.exitCode = failed === 0 ? 0 : 1;
