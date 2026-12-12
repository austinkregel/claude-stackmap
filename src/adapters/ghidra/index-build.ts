import { DatabaseSync, type StatementSync } from "node:sqlite";
import { existsSync, renameSync, rmSync, statSync } from "node:fs";
import { CALL_REF_TYPES, COMMENT_KINDS, COUNT_KEYS, FORMAT_VERSION, ROW_SECTIONS, VALUE_KEYS, sqlNames, type RowSection } from "./format.js";
import { readExport } from "./stream.js";
import { addressKey, keyOf, parseAddress } from "./address.js";
import { hashInstructions, maskNumbers, type OperandNumber } from "./normalize.js";

/**
 * A Ghidra export is JSON (one file per program, written beside its .gpr) and can be hundreds of
 * megabytes; parsing one whole costs over a gigabyte of memory. So stackmap indexes it into SQLite once
 * and queries that (user decision). The index is built by streaming the export, so building it costs
 * one element of memory rather than the whole file.
 *
 * Bump INDEX_VERSION whenever the tables change, so an index built by an older stackmap is rebuilt
 * instead of queried with the wrong shape.
 */
export const INDEX_VERSION = 5;

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE functions (
  entry TEXT PRIMARY KEY, entry_key TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, signature TEXT,
  calling_convention TEXT, noreturn INTEGER NOT NULL, thunk_of TEXT, source TEXT NOT NULL,
  computed_calls_unresolved INTEGER NOT NULL, decompile TEXT NOT NULL, decompile_error TEXT, pseudocode TEXT, hash TEXT
);
CREATE TABLE function_bodies (entry TEXT NOT NULL, lo TEXT NOT NULL, hi TEXT NOT NULL, lo_key TEXT NOT NULL, hi_key TEXT NOT NULL);
CREATE TABLE function_refs (entry TEXT NOT NULL, from_addr TEXT NOT NULL, from_fn TEXT, ref_type TEXT NOT NULL, is_call INTEGER NOT NULL);
CREATE TABLE function_callees (entry TEXT NOT NULL, callee TEXT NOT NULL);
CREATE TABLE call_edges (caller TEXT NOT NULL, callee TEXT NOT NULL, PRIMARY KEY (caller, callee)) WITHOUT ROWID;
CREATE TABLE instructions (addr TEXT PRIMARY KEY, addr_key TEXT NOT NULL, fn TEXT, text TEXT NOT NULL);
CREATE TABLE instruction_scalars (addr TEXT NOT NULL, scalar TEXT NOT NULL);
CREATE TABLE instruction_refs (addr TEXT NOT NULL, to_addr TEXT NOT NULL, ref_type TEXT NOT NULL);
CREATE TABLE strings (address TEXT PRIMARY KEY, address_key TEXT NOT NULL, value TEXT, length INTEGER NOT NULL, type TEXT, defined INTEGER NOT NULL);
CREATE TABLE pointer_hits (address TEXT NOT NULL, address_key TEXT NOT NULL, target TEXT NOT NULL, width INTEGER NOT NULL);
CREATE TABLE types (
  path TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, size INTEGER NOT NULL,
  zero_length INTEGER, alignment INTEGER, packing_enabled INTEGER, explicit_packing INTEGER,
  description TEXT, source_archive TEXT, base_type TEXT, base_type_path TEXT
);
CREATE TABLE type_enum_values (path TEXT NOT NULL, ordinal INTEGER NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, comment TEXT);
CREATE TABLE comments (address TEXT NOT NULL, address_key TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL);
CREATE TABLE data (
  id INTEGER PRIMARY KEY, address TEXT NOT NULL, address_key TEXT NOT NULL, end_key TEXT, name TEXT NOT NULL,
  primary_label INTEGER NOT NULL, source TEXT NOT NULL, type TEXT, type_path TEXT, size INTEGER, inside TEXT, value TEXT
);
CREATE TABLE data_refs (
  data_id INTEGER NOT NULL, direction TEXT NOT NULL, from_addr TEXT NOT NULL, from_key TEXT NOT NULL,
  to_addr TEXT NOT NULL, to_key TEXT NOT NULL, ref_type TEXT NOT NULL
);
CREATE TABLE type_fields (
  path TEXT NOT NULL, ordinal INTEGER NOT NULL, name TEXT, offset INTEGER NOT NULL, size INTEGER NOT NULL,
  type TEXT, type_path TEXT, bit_offset INTEGER, bit_size INTEGER, comment TEXT
);
CREATE TABLE memory_blocks (
  name TEXT NOT NULL, start_addr TEXT NOT NULL, end_addr TEXT NOT NULL, size INTEGER NOT NULL,
  read INTEGER NOT NULL, write INTEGER NOT NULL, execute INTEGER NOT NULL, initialized INTEGER NOT NULL, overlay INTEGER NOT NULL
);
`;

/**
 * Each function's instructions with placement masked, for hashing. A temporary table, so it is not part
 * of the index and goes away with the connection that builds it.
 */
const MASKED = "CREATE TEMP TABLE masked_instructions (fn TEXT NOT NULL, addr_key TEXT NOT NULL, addr TEXT NOT NULL, text TEXT NOT NULL)";

/**
 * Who calls whom, for walking a call graph either way. `function_callees` alone would lose calls: Ghidra
 * leaves out a call to an address where no function starts, and a thunk usually jumps to its target. So
 * an edge is any of: a listed callee, a thunk and what it stands for, and an instruction's call reference.
 */
const CALL_EDGES = `
INSERT INTO call_edges
  SELECT entry, callee FROM function_callees
  UNION SELECT entry, thunk_of FROM functions WHERE thunk_of IS NOT NULL
  UNION SELECT i.fn, r.to_addr FROM instruction_refs r CROSS JOIN instructions i ON i.addr = r.addr
    WHERE i.fn IS NOT NULL AND r.ref_type IN (${sqlNames(CALL_REF_TYPES)});
`;

const INDEXES = `
CREATE INDEX functions_name ON functions (name);
CREATE INDEX functions_key ON functions (entry_key);
CREATE INDEX functions_hash ON functions (hash);
CREATE INDEX function_bodies_entry ON function_bodies (entry);
CREATE INDEX function_bodies_range ON function_bodies (lo_key, hi_key);
CREATE INDEX function_refs_entry ON function_refs (entry);
CREATE INDEX function_refs_from ON function_refs (from_addr);
CREATE INDEX function_callees_entry ON function_callees (entry);
CREATE INDEX call_edges_callee ON call_edges (callee);
CREATE INDEX instructions_fn ON instructions (fn, addr_key);
CREATE INDEX instructions_key ON instructions (addr_key);
CREATE INDEX instruction_scalars_scalar ON instruction_scalars (scalar);
CREATE INDEX instruction_scalars_addr ON instruction_scalars (addr);
CREATE INDEX instruction_refs_to ON instruction_refs (to_addr);
CREATE INDEX instruction_refs_addr ON instruction_refs (addr);
CREATE INDEX strings_value ON strings (value);
CREATE INDEX strings_key ON strings (address_key);
CREATE INDEX pointer_hits_target ON pointer_hits (target);
CREATE INDEX pointer_hits_address ON pointer_hits (address);
CREATE INDEX types_name ON types (name);
CREATE INDEX type_fields_path ON type_fields (path);
CREATE INDEX type_enum_values_path ON type_enum_values (path);
CREATE INDEX comments_key ON comments (address_key);
CREATE INDEX data_name ON data (name);
CREATE INDEX data_key ON data (address_key);
CREATE INDEX data_refs_data ON data_refs (data_id);
`;

/** Every field is checked as it is read: a shape the export shouldn't have is an error naming the row. */
const bool = (v: unknown, where: string): number => {
  if (typeof v !== "boolean") throw new Error(`${where}: expected true or false, got ${JSON.stringify(v)}`);
  return v ? 1 : 0;
};
const int = (v: unknown, where: string): number => {
  if (typeof v !== "number" || !Number.isInteger(v)) throw new Error(`${where}: expected an integer, got ${JSON.stringify(v)}`);
  return v;
};
const str = (v: unknown, where: string): string => {
  if (typeof v !== "string") throw new Error(`${where}: expected a string, got ${JSON.stringify(v)}`);
  return v;
};
const maybeStr = (v: unknown, where: string): string | null => (v === null || v === undefined ? null : str(v, where));
const maybeInt = (v: unknown, where: string): number | null => (v === null || v === undefined ? null : int(v, where));
const obj = (v: unknown, where: string): Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${where}: expected an object, got ${JSON.stringify(v)}`);
  return v as Record<string, unknown>;
};
const arr = (v: unknown, where: string): unknown[] => {
  if (!Array.isArray(v)) throw new Error(`${where}: expected an array, got ${JSON.stringify(v)}`);
  return v;
};

interface Inserts {
  function: StatementSync;
  body: StatementSync;
  ref: StatementSync;
  callee: StatementSync;
  instruction: StatementSync;
  masked: StatementSync;
  scalar: StatementSync;
  insRef: StatementSync;
  string: StatementSync;
  pointer: StatementSync;
  type: StatementSync;
  field: StatementSync;
  enumValue: StatementSync;
  comment: StatementSync;
  data: StatementSync;
  dataRef: StatementSync;
  block: StatementSync;
  meta: StatementSync;
}

/** Build the index for `exportPath` at `indexPath`, replacing whatever is there. */
export async function buildIndex(exportPath: string, indexPath: string): Promise<{ rows: Record<string, number>; seconds: number }> {
  const started = Date.now();
  const stat = statSync(exportPath);
  const tmp = `${indexPath}.tmp-${process.pid}`;
  for (const leftover of [tmp, `${tmp}-journal`]) if (existsSync(leftover)) rmSync(leftover);

  const db = new DatabaseSync(tmp);
  const rows: Record<string, number> = {};
  const values = new Map<string, unknown>();
  const present = new Set<string>();
  try {
    db.exec("PRAGMA journal_mode = OFF");
    db.exec(SCHEMA);
    db.exec(MASKED);
    const insert: Inserts = {
      function: db.prepare("INSERT INTO functions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)"),
      body: db.prepare("INSERT INTO function_bodies VALUES (?,?,?,?,?)"),
      ref: db.prepare("INSERT INTO function_refs VALUES (?,?,?,?,?)"),
      callee: db.prepare("INSERT INTO function_callees VALUES (?,?)"),
      instruction: db.prepare("INSERT INTO instructions VALUES (?,?,?,?)"),
      masked: db.prepare("INSERT INTO masked_instructions VALUES (?,?,?,?)"),
      scalar: db.prepare("INSERT INTO instruction_scalars VALUES (?,?)"),
      insRef: db.prepare("INSERT INTO instruction_refs VALUES (?,?,?)"),
      string: db.prepare("INSERT INTO strings VALUES (?,?,?,?,?,?)"),
      pointer: db.prepare("INSERT INTO pointer_hits VALUES (?,?,?,?)"),
      type: db.prepare("INSERT INTO types VALUES (?,?,?,?,?,?,?,?,?,?,?,?)"),
      field: db.prepare("INSERT INTO type_fields VALUES (?,?,?,?,?,?,?,?,?,?)"),
      enumValue: db.prepare("INSERT INTO type_enum_values VALUES (?,?,?,?,?)"),
      comment: db.prepare("INSERT INTO comments VALUES (?,?,?,?)"),
      data: db.prepare("INSERT INTO data (address, address_key, end_key, name, primary_label, source, type, type_path, size, inside, value) VALUES (?,?,?,?,?,?,?,?,?,?,?)"),
      dataRef: db.prepare("INSERT INTO data_refs VALUES (?,?,?,?,?,?,?)"),
      block: db.prepare("INSERT INTO memory_blocks VALUES (?,?,?,?,?,?,?,?,?)"),
      meta: db.prepare("INSERT OR REPLACE INTO meta VALUES (?,?)"),
    };

    db.exec("BEGIN");
    await readExport(exportPath, {
      value: (key, value) => {
        if (!(VALUE_KEYS as readonly string[]).includes(key)) {
          throw new Error(`${exportPath}: unknown top-level key "${key}"; this stackmap reads format ${FORMAT_VERSION}`);
        }
        if (key === "format_version" && value !== FORMAT_VERSION) {
          throw new Error(
            `${exportPath}: format_version is ${JSON.stringify(value)}, but this stackmap reads ${FORMAT_VERSION}. ` +
              `Re-run ghidra_scripts/StackmapExport.java from this version of stackmap.`,
          );
        }
        values.set(key, value);
        present.add(key);
      },
      section: (key) => {
        present.add(key);
      },
      element: (key, index, value) => {
        if (!(ROW_SECTIONS as readonly string[]).includes(key)) {
          throw new Error(`${exportPath}: unknown array section "${key}"; this stackmap reads format ${FORMAT_VERSION}`);
        }
        rows[key] = (rows[key] ?? 0) + 1;
        addRow(insert, key as RowSection, value, `${exportPath}: ${key}[${index}]`);
      },
    });
    hashFunctions(db, exportPath);
    db.exec(CALL_EDGES);
    db.exec("COMMIT");
    db.exec(INDEXES);

    if (!values.has("format_version")) throw new Error(`${exportPath}: no format_version, so it is not a stackmap Ghidra export`);
    // An empty section and a missing one would otherwise read alike: "no comments" is not "comments unread".
    const missing = [...VALUE_KEYS, ...ROW_SECTIONS].filter((k) => !present.has(k));
    if (missing.length) throw new Error(`${exportPath}: missing ${missing.map((k) => `"${k}"`).join(", ")}; every format ${FORMAT_VERSION} export has them`);
    checkCounts(values.get("counts"), `${exportPath}: counts`);
    for (const [key, value] of values) insert.meta.run(key, JSON.stringify(value));
    insert.meta.run("index_version", String(INDEX_VERSION));
    insert.meta.run("export_path", exportPath);
    insert.meta.run("export_mtime_ms", String(stat.mtimeMs));
    insert.meta.run("export_size", String(stat.size));
    insert.meta.run("rows", JSON.stringify(rows));
  } catch (err) {
    db.close();
    rmSync(tmp, { force: true });
    throw err;
  }
  db.close();
  renameSync(tmp, indexPath);
  return { rows, seconds: (Date.now() - started) / 1000 };
}

/** Give every function the hash of its instructions, in address order. One with none keeps a null hash. */
function hashFunctions(db: DatabaseSync, exportPath: string): void {
  db.exec("CREATE INDEX temp.masked_instructions_fn ON masked_instructions (fn, addr_key)");
  const update = db.prepare("UPDATE functions SET hash = ? WHERE entry = ?");
  let entry: string | null = null;
  let body: Array<{ address: string; masked: string }> = [];
  const finish = () => {
    if (entry === null) return;
    if (Number(update.run(hashInstructions(body), entry).changes) !== 1) {
      throw new Error(`${exportPath}: instructions are in a function at ${entry}, but the functions section has none there`);
    }
  };
  for (const row of db.prepare("SELECT fn, addr, text FROM masked_instructions ORDER BY fn, addr_key").iterate() as Iterable<Record<string, unknown>>) {
    if (row.fn !== entry) {
      finish();
      entry = row.fn as string;
      body = [];
    }
    body.push({ address: row.addr as string, masked: row.text as string });
  }
  finish();
}

function addRow(insert: Inserts, section: RowSection, row: unknown, where: string): void {
  switch (section) {
    case "functions": {
      const r = obj(row, where);
      const entry = str(r.entry, `${where}.entry`);
      insert.function.run(
        entry,
        keyOf(entry, `${where}.entry`),
        str(r.name, `${where}.name`),
        int(r.size, `${where}.size`),
        maybeStr(r.signature, `${where}.signature`),
        maybeStr(r.calling_convention, `${where}.calling_convention`),
        bool(r.noreturn, `${where}.noreturn`),
        maybeStr(r.thunk_of, `${where}.thunk_of`),
        str(r.source, `${where}.source`),
        int(r.computed_calls_unresolved, `${where}.computed_calls_unresolved`),
        str(r.decompile, `${where}.decompile`),
        maybeStr(r.decompile_error, `${where}.decompile_error`),
        maybeStr(r.pseudocode, `${where}.pseudocode`),
      );
      for (const range of arr(r.body, `${where}.body`)) {
        const [lo, hi] = arr(range, `${where}.body[]`);
        const loText = str(lo, `${where}.body[][0]`);
        const hiText = str(hi, `${where}.body[][1]`);
        insert.body.run(entry, loText, hiText, keyOf(loText, `${where}.body[][0]`), keyOf(hiText, `${where}.body[][1]`));
      }
      for (const ref of arr(r.refs_to, `${where}.refs_to`)) {
        const [from, fromFn, type, isCall] = arr(ref, `${where}.refs_to[]`);
        insert.ref.run(
          entry,
          str(from, `${where}.refs_to[][0]`),
          maybeStr(fromFn, `${where}.refs_to[][1]`),
          str(type, `${where}.refs_to[][2]`),
          bool(isCall, `${where}.refs_to[][3]`),
        );
      }
      for (const callee of arr(r.callees, `${where}.callees`)) insert.callee.run(entry, str(callee, `${where}.callees[]`));
      return;
    }
    case "instructions": {
      const [addr, fn, text, scalars, refs, numbers] = arr(row, where);
      const at = str(addr, `${where}[0]`);
      const key = keyOf(at, `${where}[0]`);
      const entry = maybeStr(fn, `${where}[1]`);
      const shown = str(text, `${where}[2]`);
      insert.instruction.run(at, key, entry, shown);
      for (const s of arr(scalars, `${where}[3]`)) insert.scalar.run(at, str(s, `${where}[3][]`));
      const references = arr(refs, `${where}[4]`).map((ref) => {
        const [to, type, operand] = arr(ref, `${where}[4][]`);
        const target = str(to, `${where}[4][][0]`);
        insert.insRef.run(at, target, str(type, `${where}[4][][1]`));
        return { to: target, operand: int(operand, `${where}[4][][2]`) };
      });
      const operandNumbers = arr(numbers, `${where}[5]`).map((n): OperandNumber => {
        const [operand, start, length, kind, value] = arr(n, `${where}[5][]`);
        if (kind !== "address" && kind !== "scalar") throw new Error(`${where}[5][][3]: expected address or scalar, got ${JSON.stringify(kind)}`);
        return {
          operand: int(operand, `${where}[5][][0]`),
          start: int(start, `${where}[5][][1]`),
          length: int(length, `${where}[5][][2]`),
          kind,
          value: str(value, `${where}[5][][4]`),
        };
      });
      const masked = maskNumbers(shown, operandNumbers, references, where);
      if (entry !== null) insert.masked.run(entry, key, at, masked);
      return;
    }
    case "strings": {
      const r = obj(row, where);
      insert.string.run(
        str(r.address, `${where}.address`),
        keyOf(str(r.address, `${where}.address`), `${where}.address`),
        maybeStr(r.value, `${where}.value`),
        int(r.length, `${where}.length`),
        maybeStr(r.type, `${where}.type`),
        bool(r.defined, `${where}.defined`),
      );
      return;
    }
    case "pointer_hits": {
      const r = obj(row, where);
      insert.pointer.run(str(r.address, `${where}.address`), keyOf(str(r.address, `${where}.address`), `${where}.address`), str(r.target, `${where}.target`), int(r.width, `${where}.width`));
      return;
    }
    case "types": {
      const r = obj(row, where);
      const path = str(r.path, `${where}.path`);
      const kind = str(r.kind, `${where}.kind`);
      const common = [
        path,
        str(r.name, `${where}.name`),
        kind,
        int(r.size, `${where}.size`),
      ] as const;
      if (kind === "enum") {
        insert.type.run(...common, null, maybeInt(r.alignment, `${where}.alignment`), null, null,
          maybeStr(r.description, `${where}.description`), maybeStr(r.source_archive, `${where}.source_archive`), null, null);
        let ordinal = 0;
        for (const value of arr(r.values, `${where}.values`)) {
          const v = obj(value, `${where}.values[]`);
          const text = str(v.value, `${where}.values[].value`);
          if (!/^-?\d+$/.test(text)) throw new Error(`${where}.values[].value: expected a decimal integer as a string, got ${JSON.stringify(text)}`);
          insert.enumValue.run(path, ordinal++, str(v.name, `${where}.values[].name`), text, maybeStr(v.comment, `${where}.values[].comment`));
        }
        return;
      }
      if (kind === "typedef") {
        insert.type.run(...common, null, maybeInt(r.alignment, `${where}.alignment`), null, null,
          maybeStr(r.description, `${where}.description`), maybeStr(r.source_archive, `${where}.source_archive`),
          maybeStr(r.base_type, `${where}.base_type`), maybeStr(r.base_type_path, `${where}.base_type_path`));
        return;
      }
      if (kind !== "struct" && kind !== "union" && kind !== "composite") {
        throw new Error(`${where}.kind: expected struct, union, composite, enum or typedef, got ${JSON.stringify(kind)}`);
      }
      insert.type.run(
        ...common,
        bool(r.zero_length, `${where}.zero_length`),
        maybeInt(r.alignment, `${where}.alignment`),
        bool(r.packing_enabled, `${where}.packing_enabled`),
        maybeInt(r.explicit_packing, `${where}.explicit_packing`),
        maybeStr(r.description, `${where}.description`),
        maybeStr(r.source_archive, `${where}.source_archive`),
        null,
        null,
      );
      let ordinal = 0;
      for (const field of arr(r.fields, `${where}.fields`)) {
        const f = obj(field, `${where}.fields[]`);
        insert.field.run(
          path,
          ordinal++,
          maybeStr(f.name, `${where}.fields[].name`),
          int(f.offset, `${where}.fields[].offset`),
          int(f.size, `${where}.fields[].size`),
          maybeStr(f.type, `${where}.fields[].type`),
          maybeStr(f.type_path, `${where}.fields[].type_path`),
          maybeInt(f.bit_offset, `${where}.fields[].bit_offset`),
          maybeInt(f.bit_size, `${where}.fields[].bit_size`),
          maybeStr(f.comment, `${where}.fields[].comment`),
        );
      }
      return;
    }
    case "comments": {
      const r = obj(row, where);
      const address = str(r.address, `${where}.address`);
      const kind = str(r.kind, `${where}.kind`);
      if (!(COMMENT_KINDS as readonly string[]).includes(kind)) {
        throw new Error(`${where}.kind: expected one of ${COMMENT_KINDS.join(", ")}, got ${JSON.stringify(kind)}`);
      }
      insert.comment.run(address, keyOf(address, `${where}.address`), kind, str(r.text, `${where}.text`));
      return;
    }
    case "data": {
      const r = obj(row, where);
      const address = str(r.address, `${where}.address`);
      const at = parseAddress(address, `${where}.address`);
      const type = maybeStr(r.type, `${where}.type`);
      const size = maybeInt(r.size, `${where}.size`);
      const value = maybeStr(r.value, `${where}.value`);
      const typePath = maybeStr(r.type_path, `${where}.type_path`);
      // A label on untyped bytes has no type, so no size or value either; a typed one has a size.
      if (type === null && (size !== null || value !== null || typePath !== null)) {
        throw new Error(`${where}: a label with no type must have no type_path, size or value`);
      }
      if (type !== null && size === null) throw new Error(`${where}.size: a typed data item needs a size`);
      const end = size === null ? null : addressKey(at.space, at.offset + BigInt(Math.max(size, 1) - 1));
      const id = insert.data.run(
        address,
        at.key,
        end,
        str(r.name, `${where}.name`),
        bool(r.primary, `${where}.primary`),
        str(r.source, `${where}.source`),
        type,
        typePath,
        size,
        maybeStr(r.inside, `${where}.inside`),
        value,
      ).lastInsertRowid;
      for (const direction of ["to", "from"] as const) {
        const field = `refs_${direction}`;
        for (const ref of arr(r[field], `${where}.${field}`)) {
          const [from, to, refType] = arr(ref, `${where}.${field}[]`);
          const fromText = str(from, `${where}.${field}[][0]`);
          const toText = str(to, `${where}.${field}[][1]`);
          insert.dataRef.run(id, direction, fromText, keyOf(fromText, `${where}.${field}[][0]`), toText, keyOf(toText, `${where}.${field}[][1]`), str(refType, `${where}.${field}[][2]`));
        }
      }
      return;
    }
    case "memory_blocks": {
      const r = obj(row, where);
      insert.block.run(
        str(r.name, `${where}.name`),
        str(r.start, `${where}.start`),
        str(r.end, `${where}.end`),
        int(r.size, `${where}.size`),
        bool(r.read, `${where}.read`),
        bool(r.write, `${where}.write`),
        bool(r.execute, `${where}.execute`),
        bool(r.initialized, `${where}.initialized`),
        bool(r.overlay, `${where}.overlay`),
      );
      return;
    }
  }
}

/** The counts object: exactly the keys the script writes, each a whole number. */
function checkCounts(value: unknown, where: string): void {
  const counts = obj(value, where);
  for (const key of Object.keys(counts)) {
    if (!(COUNT_KEYS as readonly string[]).includes(key)) throw new Error(`${where}: unknown key "${key}"; this stackmap reads format ${FORMAT_VERSION}`);
  }
  for (const key of COUNT_KEYS) int(counts[key], `${where}.${key}`);
}
