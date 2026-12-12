import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { IndexConfig } from "../../config.js";
import type {
  AdapterFactory,
  AdapterStats,
  CallGraphMatch,
  CompiledComment,
  CompiledData,
  CompiledFunction,
  CompiledTypeLayout,
  DataLookup,
  DataReference,
  Detection,
  FunctionIdentity,
  FunctionLookup,
  FunctionQuery,
  FunctionSnapshot,
  IndexedAdapter,
  IndexRoot,
  ProgramFunctions,
  RelatedComment,
  RootStats,
  TypeLayoutField,
  TypeLookup,
  XrefHit,
  XrefSearch,
} from "../types.js";
import { keyOf } from "./address.js";
import { callGraph, unresolvedCallsCaveat } from "./callgraph.js";
import { exportFreshness, indexMatches, openIndex, type OpenIndex } from "./index-open.js";
import type { Freshness } from "./project.js";

/**
 * Serves a Ghidra project from the JSON export written beside its `.gpr`. stackmap never runs Ghidra:
 * the agent that owns the project runs `ghidra_scripts/StackmapExport.java` and stackmap reads the
 * result (see CLAUDE.md).
 *
 * Each root of the index — the main root and every alias — is a Ghidra project directory, and each may
 * hold several programs, so every answer names the program and the root it came from. An export whose
 * project has been saved since is still answered, with a `stale` caveat, because the old answer is
 * evidence of what the project said, not a guess.
 */
const EXPORT_DIR_SUFFIX = ".stackmap";

interface LoadedExport {
  root: IndexRoot;
  /** The export file, relative to its root, so no absolute path ends up in an answer. */
  file: string;
  path: string;
  program: string;
  index: OpenIndex;
}

/** Comment kinds in the order Ghidra's listing shows them around a code unit. */
const KIND_ORDER = "CASE kind WHEN 'plate' THEN 0 WHEN 'pre' THEN 1 WHEN 'eol' THEN 2 WHEN 'post' THEN 3 ELSE 4 END";

/** Cut text at `max` bytes of UTF-8 without splitting a character. */
export function cutUtf8(text: string, max: number): { value: string; cut: { shown_bytes: number; full_bytes: number } | null } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return { value: text, cut: null };
  let end = max;
  // A continuation byte (10xxxxxx) at the cut means the character before it would be split.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return { value: bytes.subarray(0, end).toString("utf8"), cut: { shown_bytes: end, full_bytes: bytes.length } };
}

/** Lookups by address over one export's index that several tools share. */
class Places {
  constructor(private readonly db: DatabaseSync) {}

  /**
   * The function whose body holds the address. Ghidra refuses overlapping bodies, so only the nearest
   * range starting before can hold it; a BETWEEN here would scan half the ranges for every reference.
   */
  functionAt(key: string): { entry: string; name: string } | null {
    const row = this.db.prepare("SELECT f.entry, f.name, b.hi_key FROM function_bodies b JOIN functions f ON f.entry = b.entry WHERE b.lo_key <= ? ORDER BY b.lo_key DESC LIMIT 1").get(key) as { entry: string; name: string; hi_key: string } | undefined;
    return row && row.hi_key >= key ? { entry: row.entry, name: row.name } : null;
  }

  /** The data label at the address (the primary one first), or else the typed item that contains it. */
  dataAt(key: string): { address: string; name: string; key: string; end: string | null } | null {
    const exact = this.db.prepare("SELECT address, name, address_key, end_key FROM data WHERE address_key = ? ORDER BY primary_label DESC, name LIMIT 1").get(key) as Record<string, string | null> | undefined;
    if (exact) return { address: exact.address!, name: exact.name!, key: exact.address_key!, end: exact.end_key ?? null };
    // Typed items don't overlap (each is a code unit), so only the nearest one before can contain it.
    const before = this.db.prepare("SELECT address, name, address_key, end_key FROM data WHERE end_key IS NOT NULL AND address_key <= ? ORDER BY address_key DESC, primary_label DESC, name LIMIT 1").get(key) as Record<string, string> | undefined;
    return before && before.end_key! >= key ? { address: before.address!, name: before.name!, key: before.address_key!, end: before.end_key! } : null;
  }

  /** Every comment from `lo` to `hi` (address keys, inclusive), in address order. */
  comments(lo: string, hi = lo): Array<CompiledComment & { key: string }> {
    return (this.db.prepare(`SELECT address, address_key, kind, text FROM comments WHERE address_key BETWEEN ? AND ? ORDER BY address_key, ${KIND_ORDER}`).all(lo, hi) as Record<string, string>[])
      .map((r) => ({ address: r.address!, kind: r.kind!, text: r.text!, key: r.address_key! }));
  }

  /**
   * The comments at each address, and at the start of the function or data item holding it, for the
   * addresses something references or is referenced from. `inside(key)` leaves out the item's own span.
   */
  related(addresses: Iterable<string>, inside: (key: string) => boolean): RelatedComment[] {
    const keys = new Set<string>();
    for (const address of addresses) {
      const key = keyOf(address, "a referenced address in the export");
      if (inside(key)) continue;
      keys.add(key);
      const fn = this.functionAt(key);
      if (fn) keys.add(keyOf(fn.entry, "a function entry in the export"));
      const data = this.dataAt(key);
      if (data) keys.add(data.key);
    }
    const out: RelatedComment[] = [];
    for (const key of [...keys].filter((k) => !inside(k)).sort()) {
      for (const c of this.comments(key)) {
        const data = this.dataAt(key);
        out.push({
          address: c.address,
          kind: c.kind,
          text: c.text,
          function: this.functionAt(key),
          data: data ? { address: data.address, name: data.name } : null,
        });
      }
    }
    return out;
  }
}

const gprFiles = (dir: string): string[] => {
  try {
    return readdirSync(dir).filter((f) => f.endsWith(".gpr")).sort();
  } catch {
    return [];
  }
};

/** Every `*.json` under an export directory, in path order. */
function exportFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (at: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".json")) out.push(path);
    }
  };
  if (existsSync(dir) && statSync(dir).isDirectory()) walk(dir);
  return out;
}

const IDENTITY = "SELECT name, entry, source, hash FROM functions";

/** One program's functions, read from its open index. */
class OpenProgram implements ProgramFunctions {
  constructor(private readonly e: LoadedExport) {}

  get program() {
    return this.e.program;
  }
  get root() {
    return this.e.root;
  }
  get freshness() {
    const fresh = exportFreshness(this.e.index.meta, this.e.path);
    return fresh.state === "fresh" ? { state: fresh.state } : { state: fresh.state, reason: fresh.reason };
  }
  byName(name: string): FunctionIdentity[] {
    return this.e.index.db.prepare(`${IDENTITY} WHERE name = ? ORDER BY entry_key`).all(name) as unknown as FunctionIdentity[];
  }
  byEntry(address: string): FunctionIdentity | null {
    return (this.e.index.db.prepare(`${IDENTITY} WHERE entry_key = ?`).get(keyOf(address)) as unknown as FunctionIdentity | undefined) ?? null;
  }
  containing(address: string): FunctionIdentity | null {
    const at = new Places(this.e.index.db).functionAt(keyOf(address));
    return at ? this.byEntry(at.entry) : null;
  }
  byHash(hash: string, limit: number): { functions: FunctionIdentity[]; total: number } {
    const db = this.e.index.db;
    return {
      functions: db.prepare(`${IDENTITY} WHERE hash = ? ORDER BY entry_key LIMIT ?`).all(hash, limit) as unknown as FunctionIdentity[],
      total: (db.prepare("SELECT count(*) AS n FROM functions WHERE hash = ?").get(hash) as { n: number }).n,
    };
  }
}

class GhidraAdapter implements IndexedAdapter {
  readonly id = "ghidra" as const;
  readonly resolve = null;
  private loaded: LoadedExport[] | null = null;
  private loadWarnings: string[] = [];
  private loading: Promise<LoadedExport[]> | null = null;
  private closed = false;

  constructor(private readonly cfg: IndexConfig, private readonly roots: IndexRoot[]) {}

  get functions(): FunctionLookup {
    return { getFunction: (q) => this.getFunction(q), snapshot: () => this.snapshot() };
  }
  get types(): TypeLookup {
    return { getType: (q) => this.getType(q) };
  }
  get xref(): XrefSearch {
    return { findRefs: (q) => this.findRefs(q) };
  }
  get data(): DataLookup {
    return { getData: (q) => this.getData(q) };
  }

  /** Close every index this adapter opened. Lookups after this are refused. */
  close(): void {
    this.closed = true;
    for (const e of this.loaded ?? []) e.index.db.close();
    this.loaded = null;
  }

  private refuseIfClosed() {
    if (this.closed) throw new Error(`stackmap: the Ghidra adapter for index "${this.cfg.name}" was closed, so it no longer answers lookups`);
  }

  /** Every export file of every root as the disk has them now, and the projects that have none. */
  private findExports(): { files: Array<{ root: IndexRoot; path: string }>; warnings: string[] } {
    const files: Array<{ root: IndexRoot; path: string }> = [];
    const warnings: string[] = [];
    for (const root of this.roots) {
      const projects = gprFiles(root.path);
      if (projects.length === 0) warnings.push(`${root.kind} ${root.configured}: no .gpr file, so it is not a Ghidra project directory`);
      for (const gpr of projects) {
        const dir = join(root.path, `${basename(gpr, ".gpr")}${EXPORT_DIR_SUFFIX}`);
        const found = exportFiles(dir);
        if (found.length === 0) {
          warnings.push(
            `${root.kind} ${root.configured}: ${gpr} has no export in ${basename(dir)}/. ` +
              `Run ghidra_scripts/StackmapExport.java on that project (read-only) to create one.`,
          );
        }
        files.push(...found.map((path) => ({ root, path })));
      }
    }
    return { files, warnings };
  }

  /**
   * Every export, open. Indexes are built on first use, and everything is reopened when an export was
   * added, removed, or rewritten since, so an answer never comes from an export that has been replaced.
   * The old handles are closed first: Windows refuses to replace an index that is still open. Concurrent
   * calls share one load, so neither leaks what the other opened.
   */
  private async exports(): Promise<LoadedExport[]> {
    this.refuseIfClosed();
    if (this.loading) return this.loading;
    const { files, warnings } = this.findExports();
    if (this.loaded) {
      const same = files.length === this.loaded.length && this.loaded.every((e, i) => e.path === files[i]!.path && indexMatches(e.index.meta, e.path));
      if (same) {
        this.loadWarnings = warnings;
        return this.loaded;
      }
      for (const e of this.loaded) e.index.db.close();
      this.loaded = null;
    }
    this.loading = this.load(files, warnings);
    try {
      return await this.loading;
    } finally {
      this.loading = null;
    }
  }

  private async load(files: Array<{ root: IndexRoot; path: string }>, warnings: string[]): Promise<LoadedExport[]> {
    const loaded: LoadedExport[] = [];
    try {
      for (const { root, path } of files) {
        const index = await openIndex(path);
        const program = (index.meta.get("program") as { path?: string } | undefined)?.path;
        if (typeof program !== "string") {
          index.db.close();
          throw new Error(`${path}: no program.path, so this export can't be attributed to a program`);
        }
        loaded.push({ root, file: relative(root.path, path), path, program, index });
      }
    } catch (err) {
      // A load that fails part-way must not leave the indexes it already opened held open.
      for (const e of loaded) e.index.db.close();
      throw err;
    }
    // close() may have run while the indexes were being opened or built.
    if (this.closed) {
      for (const e of loaded) e.index.db.close();
      this.refuseIfClosed();
    }
    this.loadWarnings = warnings;
    this.loaded = loaded;
    return loaded;
  }

  /**
   * What a caller must be told about an export before trusting an answer from it. Freshness is read
   * from the Ghidra project on every call, never cached from when the export was opened: the program
   * may be saved in Ghidra while this server is running.
   */
  private caveatsFor(e: LoadedExport): string[] {
    const out: string[] = [];
    const fresh: Freshness = exportFreshness(e.index.meta, e.path);
    if (fresh.state === "stale") out.push(`${e.program} (${e.root.configured}): ${fresh.reason}`);
    if (fresh.state === "unknown") out.push(`${e.program} (${e.root.configured}): the export's freshness can't be checked — ${fresh.reason}`);
    const counts = e.index.meta.get("counts") as { decompile_failed?: number; decompile_timeout?: number } | undefined;
    const failed = (counts?.decompile_failed ?? 0) + (counts?.decompile_timeout ?? 0);
    if (failed > 0) out.push(`${e.program}: ${failed} function(s) did not decompile in this export; their pseudocode is absent and each says why.`);
    return out;
  }

  /** Commented addresses the export couldn't reach, so an absent comment isn't read as none. */
  private commentCaveats(e: LoadedExport): string[] {
    const missed = (e.index.meta.get("counts") as Record<string, number>).comment_addresses_not_exported!;
    return missed > 0 ? [`${e.program}: ${missed} commented address(es) are outside memory and not external symbols, so their comments are not in this export.`] : [];
  }

  stats(): AdapterStats {
    const roots: RootStats[] = this.roots.map((root) => {
      const mine = (this.loaded ?? []).filter((e) => e.root === root);
      const sum = (key: string) => mine.reduce((n, e) => n + Number(((e.index.meta.get("rows") as Record<string, number>) ?? {})[key] ?? 0), 0);
      return {
        kind: root.kind,
        configured: root.configured,
        path: root.path,
        filesScanned: mine.length,
        warnings: [...this.loadWarnings.filter((w) => w.startsWith(`${root.kind} ${root.configured}:`)), ...mine.flatMap((e) => this.caveatsFor(e))],
        projects: gprFiles(root.path).length,
        programs: mine.map((e) => e.program).join(", "),
        functions: sum("functions"),
        instructions: sum("instructions"),
        strings: sum("strings"),
        types: sum("types"),
        data: sum("data"),
        comments: sum("comments"),
      };
    });
    return {
      adapter: this.id,
      roots,
      exportsLoaded: (this.loaded ?? []).length,
      note: this.loaded === null ? "Counts appear once a lookup has opened the exports." : "",
    };
  }

  private async snapshot(): Promise<FunctionSnapshot> {
    const exports = await this.exports();
    return { roots: this.roots, programs: exports.map((e) => new OpenProgram(e)), warnings: this.loadWarnings };
  }

  private async getFunction(query: FunctionQuery): Promise<{ matches: Array<CompiledFunction | CallGraphMatch>; total: number; caveats: string[] }> {
    const exports = await this.exports();
    const caveats = [...this.loadWarnings];
    const matches: Array<CompiledFunction | CallGraphMatch> = [];
    let total = 0;
    for (const e of exports) {
      caveats.push(...this.caveatsFor(e), ...this.commentCaveats(e));
      const db = e.index.db;
      // By address: the function starting there, or the one whose body contains it. By name: an exact
      // match first, then names containing it, since Ghidra names carry namespaces and templates.
      let rows: unknown[];
      if (query.address !== undefined) {
        rows = db.prepare("SELECT * FROM functions WHERE entry = ? OR entry IN (SELECT entry FROM function_bodies WHERE ? BETWEEN lo_key AND hi_key) ORDER BY entry_key")
          .all(query.address, keyOf(query.address, "stackmap_get_function: 'address'"));
      } else if (query.name !== undefined) {
        rows = db.prepare("SELECT * FROM functions WHERE name = ? OR name LIKE ? ORDER BY CASE WHEN name = ? THEN 0 ELSE 1 END, entry_key").all(query.name, `%${query.name}%`, query.name);
      } else throw new Error("stackmap_get_function needs 'name' or 'address'.");
      total += rows.length;
      const places = new Places(db);
      if (query.callgraph?.direction === "callers" && rows.length) caveats.push(...unresolvedCallsCaveat(db, e.program));
      for (const row of rows.slice(0, Math.max(0, query.limit - matches.length)) as Record<string, unknown>[]) {
        const entry = row.entry as string;
        const callgraph = query.callgraph && callGraph(db, { entry, name: row.name as string }, query.callgraph);
        // The caller lists and pseudocode in a whole record can be far larger than the tree.
        if (callgraph && !query.details) {
          matches.push({ program: e.program, root: e.root.configured, name: row.name as string, entry, callgraph });
          continue;
        }
        const entryKey = row.entry_key as string;
        const name = (e: string) => (db.prepare("SELECT name FROM functions WHERE entry = ?").get(e) as { name?: string } | undefined)?.name ?? null;
        const ranges = db.prepare("SELECT lo_key, hi_key FROM function_bodies WHERE entry = ?").all(entry) as Array<{ lo_key: string; hi_key: string }>;
        const inBody = (key: string) => key === entryKey || ranges.some((r) => key >= r.lo_key && key <= r.hi_key);
        // The entry's plate and repeatable comments head the answer. Every other comment in the body is
        // shown at its instruction, counted when that instruction isn't returned, or listed on its own
        // when its address is no instruction (data inside the body, such as a jump table).
        const atEntry = places.comments(entryKey);
        const header = (kind: string) => atEntry.find((c) => c.kind === kind)?.text ?? null;
        const bodyComments = [...new Map(
          [...ranges.flatMap((r) => places.comments(r.lo_key, r.hi_key)), ...atEntry].map((c) => [`${c.key} ${c.kind}`, c]),
        ).values()].filter((c) => !(c.key === entryKey && (c.kind === "plate" || c.kind === "repeatable")));
        const instructions = query.context === 0
          ? []
          : (db.prepare("SELECT addr, addr_key, text FROM instructions WHERE fn = ? ORDER BY addr_key LIMIT ?").all(entry, query.context) as Record<string, string>[]);
        const onInstructions = bodyComments.length
          ? new Set((db.prepare("SELECT addr_key FROM instructions WHERE fn = ?").all(entry) as { addr_key: string }[]).map((r) => r.addr_key))
          : new Set<string>();
        const other = bodyComments.filter((c) => !onInstructions.has(c.key));
        const byKey = new Map<string, typeof bodyComments>();
        for (const c of bodyComments) if (onInstructions.has(c.key)) byKey.set(c.key, [...(byKey.get(c.key) ?? []), c]);
        let shown = 0;
        const disassembly = instructions.map((r) => {
          const here = byKey.get(r.addr_key!) ?? [];
          shown += here.length;
          return here.length ? { address: r.addr!, text: r.text!, comments: here.map((c) => ({ kind: c.kind, text: c.text })) } : { address: r.addr!, text: r.text! };
        });
        const match: CompiledFunction = {
          program: e.program,
          root: e.root.configured,
          name: row.name as string,
          entry,
          size: row.size as number,
          hash: row.hash as string | null,
          signature: (row.signature as string) ?? null,
          plate_comment: header("plate"),
          repeatable_comment: header("repeatable"),
          calling_convention: (row.calling_convention as string) ?? null,
          noreturn: row.noreturn === 1,
          thunk_of: (row.thunk_of as string) ?? null,
          source: row.source as string,
          decompile: row.decompile as string,
          decompile_error: (row.decompile_error as string) ?? null,
          pseudocode: (row.pseudocode as string) ?? null,
          computed_calls_unresolved: row.computed_calls_unresolved as number,
          callers: (db.prepare("SELECT from_addr, from_fn FROM function_refs WHERE entry = ? AND is_call = 1 ORDER BY from_addr").all(entry) as Record<string, unknown>[])
            .map((r) => ({ from: r.from_addr as string, function: (r.from_fn as string) ?? null, name: r.from_fn ? name(r.from_fn as string) : null })),
          callees: (db.prepare("SELECT callee FROM function_callees WHERE entry = ? ORDER BY callee").all(entry) as { callee: string }[])
            .map((r) => ({ entry: r.callee, name: name(r.callee) })),
          data_refs: (db.prepare("SELECT from_addr, ref_type FROM function_refs WHERE entry = ? AND is_call = 0 ORDER BY from_addr").all(entry) as Record<string, unknown>[])
            .map((r) => ({ from: r.from_addr as string, type: r.ref_type as string })),
          disassembly,
          comments_outside_disassembly: bodyComments.length - other.length - shown,
        };
        if (other.length) match.other_comments = other.map(({ address, kind, text }) => ({ address, kind, text }));
        if (callgraph) match.callgraph = callgraph;
        if (query.relatedComments) {
          // What the function references: its instructions' reference targets and its callees.
          const targets = db.prepare(
            "SELECT DISTINCT r.to_addr AS address FROM instruction_refs r JOIN instructions i ON i.addr = r.addr WHERE i.fn = ? UNION SELECT callee FROM function_callees WHERE entry = ?",
          ).all(entry, entry) as { address: string }[];
          match.related_comments = places.related(targets.map((t) => t.address), inBody);
        }
        matches.push(match);
      }
    }
    return { matches, total, caveats: [...new Set(caveats)] };
  }

  private async getType(query: { name?: string; path?: string; limit: number; depth: number }): Promise<{ matches: CompiledTypeLayout[]; total: number; caveats: string[] }> {
    const exports = await this.exports();
    const caveats = [...this.loadWarnings];
    const matches: CompiledTypeLayout[] = [];
    let total = 0;
    for (const e of exports) {
      caveats.push(...this.caveatsFor(e));
      const info = (e.index.meta.get("program") as { info?: Record<string, string> } | undefined)?.info ?? {};
      const debug = Object.entries(info).filter(([k, v]) => /^(PDB|DWARF)/i.test(k) && v !== "false");
      let rows: unknown[];
      if (query.path !== undefined) rows = e.index.db.prepare("SELECT * FROM types WHERE path = ?").all(query.path);
      else if (query.name !== undefined) rows = e.index.db.prepare("SELECT * FROM types WHERE name = ? OR name LIKE ? ORDER BY CASE WHEN name = ? THEN 0 ELSE 1 END, path").all(query.name, `%${query.name}%`, query.name);
      else throw new Error("stackmap_get_type needs 'name' or 'path'.");
      total += rows.length;
      if (rows.length === 0 && debug.length === 0) {
        caveats.push(
          `${e.program}: this program has no imported debug types (no PDB or DWARF in the export), ` +
            `so a type that only debug info would name cannot be found here.`,
        );
      }
      for (const row of rows.slice(0, Math.max(0, query.limit - matches.length)) as Record<string, unknown>[]) {
        matches.push(this.layoutOf(e, row, query.depth, new Set()));
      }
    }
    return { matches, total, caveats: [...new Set(caveats)] };
  }

  /** One type's layout, following by-value members while `depth` allows and guarding against cycles. */
  private layoutOf(e: LoadedExport, row: Record<string, unknown>, depth: number, seen: Set<string>): CompiledTypeLayout {
    const path = row.path as string;
    const caveats: string[] = [];
    const fields: TypeLayoutField[] = (e.index.db.prepare("SELECT * FROM type_fields WHERE path = ? ORDER BY ordinal").all(path) as Record<string, unknown>[]).map((f) => {
      const field: TypeLayoutField = {
        name: (f.name as string) ?? null,
        anonymous: f.name === null,
        offset: f.offset as number,
        size: f.size as number,
        type: (f.type as string) ?? null,
        comment: (f.comment as string) ?? null,
      };
      if (f.bit_offset !== null) field.bit_offset = f.bit_offset as number;
      if (f.bit_size !== null) field.bit_size = f.bit_size as number;
      if (field.size === 0) field.caveat = "Ghidra reports this member as zero length (a flexible array), and the containing type's size may be short by its element size.";
      const typePath = (f.type_path as string) ?? null;
      if (typePath && depth > 0 && !seen.has(typePath)) {
        const nested = e.index.db.prepare("SELECT * FROM types WHERE path = ?").get(typePath) as Record<string, unknown> | undefined;
        if (nested) field.layout = this.layoutOf(e, nested, depth - 1, new Set([...seen, path]));
      } else if (typePath && depth === 0 && (e.index.db.prepare("SELECT 1 FROM types WHERE path = ?").get(typePath) !== undefined)) {
        field.caveat = `${field.caveat ? `${field.caveat} ` : ""}Its own layout is not expanded here; ask for ${typePath} to see it.`;
      }
      return field;
    });
    if (fields.some((f) => f.anonymous)) {
      caveats.push("An anonymous member has no name; its own members are in its `layout`, at offsets relative to this type.");
    }
    if (row.zero_length === 1) caveats.push("Ghidra reports this type as zero length.");
    const layout: CompiledTypeLayout = {
      program: e.program,
      root: e.root.configured,
      name: row.name as string,
      path,
      kind: row.kind as string,
      size: row.size as number,
      align: (row.alignment as number) ?? null,
      packing: row.explicit_packing === -1 ? null : ((row.explicit_packing as number) ?? null),
      source_archive: (row.source_archive as string) ?? null,
      description: (row.description as string) ?? null,
      fields,
      caveats,
    };
    if (row.kind === "enum") {
      layout.values = (e.index.db.prepare("SELECT name, value, comment FROM type_enum_values WHERE path = ? ORDER BY ordinal").all(path) as Record<string, string | null>[])
        .map((v) => ({ name: v.name!, value: v.value!, comment: v.comment ?? null }));
    }
    if (row.kind === "typedef") {
      const basePath = (row.base_type_path as string) ?? null;
      layout.base_type = { name: (row.base_type as string) ?? null, path: basePath };
      const base = basePath ? (e.index.db.prepare("SELECT * FROM types WHERE path = ?").get(basePath) as Record<string, unknown> | undefined) : undefined;
      if (base && depth > 0 && !seen.has(basePath!)) layout.base_type.layout = this.layoutOf(e, base, depth - 1, new Set([...seen, path]));
      else if (base && depth === 0) caveats.push(`The base type's own layout is not expanded here; ask for ${basePath} to see it.`);
    }
    return layout;
  }

  private async getData(query: { name?: string; address?: string; limit: number; maxBytes: number; relatedComments: boolean }): Promise<{ matches: CompiledData[]; total: number; caveats: string[] }> {
    const exports = await this.exports();
    const caveats = [...this.loadWarnings];
    const matches: CompiledData[] = [];
    let total = 0;
    for (const e of exports) {
      caveats.push(...this.caveatsFor(e), ...this.commentCaveats(e));
      const db = e.index.db;
      const places = new Places(db);
      // By address: the labels there, or else the labels of the typed item containing it. By name: an
      // exact match first, then names containing it, as function lookups do.
      let rows: Record<string, unknown>[];
      if (query.address !== undefined) {
        const key = keyOf(query.address, "stackmap_get_data: 'address'");
        const item = places.dataAt(key);
        rows = item ? (db.prepare("SELECT * FROM data WHERE address_key = ? ORDER BY primary_label DESC, name").all(item.key) as Record<string, unknown>[]) : [];
      } else if (query.name !== undefined) {
        rows = db.prepare("SELECT * FROM data WHERE name = ? OR name LIKE ? ORDER BY CASE WHEN name = ? THEN 0 ELSE 1 END, address_key, name").all(query.name, `%${query.name}%`, query.name) as Record<string, unknown>[];
      } else throw new Error("stackmap_get_data needs 'name' or 'address'.");
      total += rows.length;
      if (rows.length === 0) {
        const counts = e.index.meta.get("counts") as Record<string, number>;
        caveats.push(
          `${e.program}: no data label matches here. The data section holds every label not on an instruction; ` +
            `${counts.labels_on_instructions} label(s) on instructions are code (stackmap_get_function), ` +
            `${counts.labels_not_in_memory} are outside memory (external symbols), and ` +
            `${counts.defined_data_without_label} defined data item(s) have no label, so none of those is listed.`,
        );
      }
      for (const row of rows.slice(0, Math.max(0, query.limit - matches.length))) {
        const lo = row.address_key as string;
        const hi = (row.end_key as string | null) ?? lo;
        const covers = (key: string) => key >= lo && key <= hi;
        const other = (address: string) => {
          const key = keyOf(address, "a referenced address in the export");
          const data = places.dataAt(key);
          return { function: places.functionAt(key), data: data ? { address: data.address, name: data.name } : null };
        };
        const refs = db.prepare("SELECT direction, from_addr, to_addr, ref_type FROM data_refs WHERE data_id = ? ORDER BY direction, from_key, to_key").all(row.id as number) as Record<string, string>[];
        const to: DataReference[] = refs.filter((r) => r.direction === "to")
          .map((r) => ({ from: r.from_addr!, to: r.to_addr!, type: r.ref_type!, via: "reference", ...other(r.from_addr!) }));
        const from: DataReference[] = refs.filter((r) => r.direction === "from")
          .map((r) => ({ from: r.from_addr!, to: r.to_addr!, type: r.ref_type!, via: "reference", ...other(r.to_addr!) }));
        // Pointer words are stackmap's own scan for words holding a string's address, so they are
        // labelled as such rather than as Ghidra references.
        for (const hit of db.prepare("SELECT address, target, width FROM pointer_hits WHERE target = ? ORDER BY address_key").all(row.address as string) as Record<string, string | number>[]) {
          to.push({ from: hit.address as string, to: hit.target as string, type: null, via: `pointer word (${hit.width} bytes)`, ...other(hit.address as string) });
        }
        for (const hit of db.prepare("SELECT address, target, width FROM pointer_hits WHERE address_key BETWEEN ? AND ? ORDER BY address_key").all(lo, hi) as Record<string, string | number>[]) {
          from.push({ from: hit.address as string, to: hit.target as string, type: null, via: `pointer word (${hit.width} bytes)`, ...other(hit.target as string) });
        }
        const value = row.value === null ? null : cutUtf8(row.value as string, query.maxBytes);
        const match: CompiledData = {
          program: e.program,
          root: e.root.configured,
          name: row.name as string,
          address: row.address as string,
          primary: row.primary_label === 1,
          source: row.source as string,
          type: (row.type as string) ?? null,
          type_path: (row.type_path as string) ?? null,
          size: (row.size as number) ?? null,
          inside: (row.inside as string) ?? null,
          value: value?.value ?? null,
          value_cut: value?.cut ?? null,
          comments: places.comments(lo, hi).map(({ address, kind, text }) => ({ address, kind, text })),
          references: { to, from },
        };
        if (query.relatedComments) {
          match.related_comments = places.related([...to.map((r) => r.from), ...from.map((r) => r.to)], covers);
        }
        matches.push(match);
      }
    }
    return { matches, total, caveats: [...new Set(caveats)] };
  }

  private async findRefs(query: { constant?: string; string?: string; limit: number; context: number }): Promise<{ hits: XrefHit[]; total: number; caveats: string[] }> {
    const exports = await this.exports();
    const caveats = [...this.loadWarnings];
    const hits: XrefHit[] = [];
    let total = 0;
    for (const e of exports) {
      caveats.push(...this.caveatsFor(e));
      const db = e.index.db;
      // The matched instruction plus `context` instructions on each side of it, in address order.
      const context = (addr: string) => {
        if (query.context === 0) return [];
        const key = keyOf(addr, "an instruction address in the export");
        const before = db.prepare("SELECT addr, text, addr_key FROM instructions WHERE addr_key <= ? ORDER BY addr_key DESC LIMIT ?").all(key, query.context + 1) as Record<string, unknown>[];
        const after = db.prepare("SELECT addr, text, addr_key FROM instructions WHERE addr_key > ? ORDER BY addr_key LIMIT ?").all(key, query.context) as Record<string, unknown>[];
        return [...before.reverse(), ...after].map((r) => ({ address: r.addr as string, text: r.text as string }));
      };
      const fnOf = (addr: string) => {
        const row = db.prepare("SELECT f.entry, f.name FROM instructions i JOIN functions f ON f.entry = i.fn WHERE i.addr = ?").get(addr) as { entry?: string; name?: string } | undefined;
        return row?.entry ? { entry: row.entry, name: row.name as string } : null;
      };
      const push = (hit: XrefHit) => {
        total++;
        if (hits.length < query.limit) hits.push(hit);
      };

      if (query.constant !== undefined) {
        const forms = constantForms(query.constant);
        for (const row of db.prepare(`SELECT addr, scalar FROM instruction_scalars WHERE scalar IN (${forms.map(() => "?").join(",")}) ORDER BY addr`).all(...forms) as Record<string, unknown>[]) {
          push({ program: e.program, root: e.root.configured, kind: "constant", matched: row.scalar as string, value: row.scalar as string, address: row.addr as string, function: fnOf(row.addr as string), via: "instruction operand", context: context(row.addr as string) });
        }
      }

      if (query.string !== undefined) {
        const strings = db.prepare("SELECT address, value, defined FROM strings WHERE value = ? OR value LIKE ? ORDER BY CASE WHEN value = ? THEN 0 ELSE 1 END, address_key")
          .all(query.string, `%${query.string}%`, query.string) as Record<string, unknown>[];
        if (strings.length === 0) caveats.push(`${e.program}: no string matching ${JSON.stringify(query.string)} in this export.`);
        for (const s of strings) {
          const at = s.address as string;
          for (const row of db.prepare("SELECT r.addr, r.ref_type FROM instruction_refs r JOIN instructions i ON i.addr = r.addr WHERE r.to_addr = ? ORDER BY i.addr_key").all(at) as Record<string, unknown>[]) {
            push({ program: e.program, root: e.root.configured, kind: "string", matched: at, value: s.value as string, address: row.addr as string, function: fnOf(row.addr as string), via: `reference (${row.ref_type})`, context: context(row.addr as string) });
          }
          // One pointer hop: a data word holding the string's address, and any instruction that reads
          // that word. On PPC64 this is how a string is reached, with no direct reference at all.
          for (const hop of db.prepare("SELECT address, width FROM pointer_hits WHERE target = ? ORDER BY address_key").all(at) as Record<string, unknown>[]) {
            const word = hop.address as string;
            push({ program: e.program, root: e.root.configured, kind: "string", matched: at, value: s.value as string, address: word, function: null, via: `pointer word (${hop.width} bytes)`, context: [] });
            for (const row of db.prepare("SELECT r.addr, r.ref_type FROM instruction_refs r JOIN instructions i ON i.addr = r.addr WHERE r.to_addr = ? ORDER BY i.addr_key").all(word) as Record<string, unknown>[]) {
              push({ program: e.program, root: e.root.configured, kind: "string", matched: at, value: s.value as string, address: row.addr as string, function: fnOf(row.addr as string), via: `reference (${row.ref_type}) to the pointer word ${word}`, context: context(row.addr as string) });
            }
          }
        }
        const scanned = (e.index.meta.get("pointer_scan") as { blocks_scanned?: string[] } | undefined)?.blocks_scanned ?? [];
        caveats.push(`${e.program}: pointer words were scanned in ${scanned.length} initialized, non-executable block(s); a pointer built at runtime or held in code is not among them.`);
      }
    }
    return { hits, total, caveats: [...new Set(caveats)] };
  }
}

/** The forms a constant may appear as in an export's scalars, which are lower-case hex with no padding. */
export function constantForms(text: string): string[] {
  const trimmed = text.trim();
  const negative = trimmed.startsWith("-");
  const body = negative ? trimmed.slice(1) : trimmed;
  let value: bigint;
  try {
    value = /^0[xX]/.test(body) ? BigInt(body) : BigInt(body);
  } catch {
    throw new Error(`stackmap_xref: "${text}" is not a number; pass a decimal (4160) or hex (0x1040) constant.`);
  }
  if (negative) value = -value;
  const forms = new Set<string>();
  const add = (v: bigint) => {
    if (v >= 0n) forms.add(`0x${v.toString(16)}`);
  };
  add(value);
  // Ghidra records a scalar as an unsigned value of its operand's width, so a negative constant also
  // appears as its two's complement at 1, 2, 4 and 8 bytes.
  if (value < 0n) for (const bits of [8n, 16n, 32n, 64n]) add((1n << bits) + value);
  return [...forms];
}

export const ghidraFactory: AdapterFactory = {
  id: "ghidra",
  detect(root: string): Detection {
    const projects = gprFiles(root);
    if (projects.length === 0) return { matched: false, notes: [] };
    return { matched: true, notes: [`found ${projects.join(", ")}`] };
  },
  create(cfg: IndexConfig, roots: IndexRoot[]): IndexedAdapter {
    // A Ghidra root holds project files, not source, so include/exclude has nothing to act on.
    for (const key of ["include", "exclude"] as const) {
      if (cfg[key] !== undefined) throw new Error(`stackmap: index "${cfg.name}" is a Ghidra project, so "${key}" does not apply; remove it.`);
    }
    for (const alias of cfg.aliases) {
      if (alias.include !== undefined || alias.exclude !== undefined) {
        throw new Error(`stackmap: index "${cfg.name}" alias ${alias.path} is a Ghidra project, so "include"/"exclude" do not apply; remove them.`);
      }
    }
    return new GhidraAdapter(cfg, roots);
  },
};
