import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync, statSync, realpathSync, renameSync, rmSync, watch, type FSWatcher } from "node:fs";
import { join, isAbsolute, relative, sep } from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { IndexRoot } from "../adapters/types.js";

export type NoteStatus = "current" | "superseded" | "retracted";
const STATUSES: NoteStatus[] = ["current", "superseded", "retracted"];

export interface FileStamp {
  /** Relative to the root named by `root` (the project's main root when absent), or absolute. */
  path: string;
  /** The alias, as written in the config, whose root `path` is relative to. Absent: the main root. */
  root?: string;
  sha256: string;
  /** ISO timestamp when the stamp was taken. */
  at: string;
}

/** A compiled function a conclusion is about, as its Ghidra export had it when the note was written. */
export interface FunctionStamp {
  /** The program's path in its Ghidra project, such as `/game.exe`. */
  program: string;
  /** The alias, as written in the config, whose project holds the program. Absent: the main root. */
  root?: string;
  function: string;
  entry: string;
  /** Ghidra's source for the name. DEFAULT means a generated name, so the entry identifies the function. */
  source: string;
  /** The normalized hash of its instructions (adapters/ghidra/normalize.ts). */
  hash: string;
  /** ISO timestamp when the stamp was taken. */
  at: string;
}

/** A project's roots for resolving stamps, or why there are none. */
export type RootsLookup = { roots: IndexRoot[]; reason?: undefined } | { roots: null; reason: string };

/** A typed note's structured data, stored beside the note in `<id>.json`. */
export interface TypedRecord {
  schema: string;
  version: number;
  data: unknown;
}

export interface Note {
  id: string;
  title: string;
  status: NoteStatus;
  created: string;
  verifiedOn: string | null;
  tags: string[];
  repo: string | null;
  supersedes: string[];
  supersededBy: string[];
  /** Content hashes of the files this conclusion was about, taken when it was written. */
  files: FileStamp[];
  /** The compiled functions this conclusion was about, hashed when it was written. */
  functions: FunctionStamp[];
  body: string;
  /** Present on typed notes. */
  record: TypedRecord | null;
}

/** Drift between a file a note was written about and what it contains now. */
export interface Drift {
  path: string;
  root?: string;
  /** `unresolved`: the stamp's project or alias can't be located now, so the file couldn't be checked. */
  state: "unchanged" | "changed" | "missing" | "unresolved";
  reason?: string;
}

/** A file in the notes directory that couldn't be read as a note, and why. Reported, never skipped. */
export interface MalformedFile {
  file: string;
  error: string;
}

/** A note in an older format that could not be rewritten as format 3, and why. It is still served, from the original file. */
export interface NotMigrated {
  file: string;
  error: string;
}

/** Note files are named by id; an id that could leave the notes directory is refused. */
export function checkId(id: string): string {
  if (!id || id.includes("/") || id.includes("\\") || id.includes("..") || id.includes("\0")) {
    throw new Error(`note id "${id}" is not allowed: an id can't contain "/", "\\", "..", or be empty.`);
  }
  return id;
}

const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const q = (v: unknown) => JSON.stringify(v);

/** A typed note's reference to its data file. */
interface TypedRef {
  schema: string;
  version: number;
  dataSha256: string;
}

interface Parsed {
  note: Omit<Note, "record">;
  typed: TypedRef | null;
}

/**
 * Format 3 frontmatter: every value is JSON, so quotes, backslashes, commas, and newlines in a title or
 * tag round-trip exactly. Typed notes also name their schema and the sha256 of their data file. The body
 * is written as it is, between one blank line and one final newline.
 */
function serialize({ note: n, typed }: Parsed): string {
  const lines = [
    "---",
    "format: 3",
    `id: ${q(n.id)}`,
    `title: ${q(n.title)}`,
    `status: ${q(n.status)}`,
    `created: ${q(n.created)}`,
    `verified_on: ${q(n.verifiedOn)}`,
    `repo: ${q(n.repo)}`,
    `tags: ${q(n.tags)}`,
    `supersedes: ${q(n.supersedes)}`,
    `superseded_by: ${q(n.supersededBy)}`,
  ];
  if (typed) lines.push(`schema: ${q(typed.schema)}`, `schema_version: ${q(typed.version)}`, `data_sha256: ${q(typed.dataSha256)}`);
  lines.push("files:");
  for (const f of n.files) {
    lines.push(`  - path: ${q(f.path)}`);
    if (f.root !== undefined) lines.push(`    root: ${q(f.root)}`);
    lines.push(`    sha256: ${q(f.sha256)}`, `    at: ${q(f.at)}`);
  }
  lines.push("functions:");
  for (const f of n.functions) {
    lines.push(`  - program: ${q(f.program)}`);
    if (f.root !== undefined) lines.push(`    root: ${q(f.root)}`);
    lines.push(`    function: ${q(f.function)}`, `    entry: ${q(f.entry)}`, `    source: ${q(f.source)}`, `    hash: ${q(f.hash)}`, `    at: ${q(f.at)}`);
  }
  lines.push("---");
  return `${lines.join("\n")}\n\n${n.body}\n`;
}

/** The lists of stamps a format's frontmatter has: the key that starts an entry, then its other keys. */
const FILE_STAMPS = { files: ["path", "root", "sha256", "at"] } as const;
const ALL_STAMPS = { ...FILE_STAMPS, functions: ["program", "root", "function", "entry", "source", "hash", "at"] } as const;

interface Frontmatter {
  scalars: Map<string, string>;
  /** One map of key to raw text per entry, for every list the format has. */
  lists: Map<string, Array<Map<string, string>>>;
  body: string;
}

/**
 * Split frontmatter into scalar lines and stamp entries, without interpreting values. Blank lines carry
 * nothing and are passed over; any other line that isn't a known key, any key given twice, and a missing
 * list is an error. The body is everything after the blank line that follows the frontmatter, without the
 * final newline, and is not trimmed.
 */
function frontmatter(raw: string, file: string, keys: readonly string[], lists: Record<string, readonly string[]>): Frontmatter {
  const m = /^---\n([\s\S]*?)\n---[ \t]*(?:\n\n?|$)([\s\S]*)$/.exec(raw);
  if (!m) throw new Error(`${file}: no frontmatter block (a note starts with --- and a closing ---)`);
  const scalars = new Map<string, string>();
  const found = new Map<string, Array<Map<string, string>>>();
  let list: string | null = null;
  for (const line of m[1]!.split("\n")) {
    if (line.trim() === "") continue;
    const opens = /^([a-z]+):\s*$/.exec(line)?.[1];
    if (opens !== undefined && Object.hasOwn(lists, opens)) {
      if (found.has(opens)) throw new Error(`${file}: frontmatter has "${opens}" twice`);
      found.set(opens, []);
      list = opens;
      continue;
    }
    if (list !== null && /^[\s-]/.test(line)) {
      const [first, ...rest] = lists[list]!;
      const entries = found.get(list)!;
      const kv = /^\s*(- *)?([a-z0-9]+):\s*(.+)$/.exec(line);
      if (kv?.[1] !== undefined && kv[2] === first) {
        entries.push(new Map([[first!, kv[3]!]]));
        continue;
      }
      if (!kv || kv[1] !== undefined || !rest.includes(kv[2]!)) throw new Error(`${file}: unrecognized line under ${list}: ${line.trim()}`);
      const entry = entries[entries.length - 1];
      if (!entry) throw new Error(`${file}: a "${kv[2]}" line comes before any "- ${first}:" under ${list}`);
      if (entry.has(kv[2]!)) throw new Error(`${file}: ${list}[${entries.length - 1}] has "${kv[2]}" twice`);
      entry.set(kv[2]!, kv[3]!);
      continue;
    }
    list = null;
    const kv = /^([a-z_0-9]+):\s*(.*)$/.exec(line);
    if (!kv) throw new Error(`${file}: unrecognized frontmatter line: ${line}`);
    if (!keys.includes(kv[1]!)) throw new Error(`${file}: unknown frontmatter key "${kv[1]}" (expected ${[...keys, ...Object.keys(lists)].join(", ")})`);
    if (scalars.has(kv[1]!)) throw new Error(`${file}: frontmatter has "${kv[1]}" twice`);
    scalars.set(kv[1]!, kv[2]!);
  }
  for (const name of Object.keys(lists)) if (!found.has(name)) throw new Error(`${file}: frontmatter has no "${name}"`);
  return { scalars, lists: found, body: m[2]!.replace(/\n$/, "") };
}

const JSON_KEYS = ["format", "id", "title", "status", "created", "verified_on", "repo", "tags", "supersedes", "superseded_by", "schema", "schema_version", "data_sha256"] as const;

/** Formats 2 and 3, whose values are all JSON. Format 3 added `functions`; a format 2 note has none. */
function parseJsonFormat(raw: string, file: string, format: 2 | 3): Parsed {
  const { scalars, lists, body } = frontmatter(raw, file, JSON_KEYS, format === 3 ? ALL_STAMPS : FILE_STAMPS);
  const value = (key: string): unknown => {
    const text = scalars.get(key);
    if (text === undefined) throw new Error(`${file}: frontmatter has no "${key}"`);
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new Error(`${file}: frontmatter "${key}" is not valid JSON (${(err as Error).message})`);
    }
  };
  const str = (key: string) => {
    const v = value(key);
    if (typeof v !== "string") throw new Error(`${file}: frontmatter "${key}" must be a string`);
    return v;
  };
  const strOrNull = (key: string) => {
    const v = value(key);
    if (v !== null && typeof v !== "string") throw new Error(`${file}: frontmatter "${key}" must be a string or null`);
    return v as string | null;
  };
  const list = (key: string) => {
    const v = value(key);
    if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new Error(`${file}: frontmatter "${key}" must be a list of strings`);
    return v as string[];
  };
  const status = str("status");
  if (!STATUSES.includes(status as NoteStatus)) throw new Error(`${file}: unknown status "${status}" (expected ${STATUSES.join(", ")})`);
  /** Every entry of a stamp list, each key a JSON string and every key but `root` required. */
  const stamps = (name: keyof typeof ALL_STAMPS): Array<Record<string, string>> =>
    (lists.get(name) ?? []).map((entry, i) => {
      const out: Record<string, string> = {};
      for (const key of ALL_STAMPS[name]) {
        const text = entry.get(key);
        if (text === undefined) {
          if (key === "root") continue;
          throw new Error(`${file}: ${name}[${i}] has no "${key}"`);
        }
        let v: unknown;
        try {
          v = JSON.parse(text);
        } catch (err) {
          throw new Error(`${file}: ${name}[${i}].${key} is not valid JSON (${(err as Error).message})`);
        }
        if (typeof v !== "string") throw new Error(`${file}: ${name}[${i}].${key} must be a string`);
        out[key] = v;
      }
      return out;
    });
  let typed: TypedRef | null = null;
  const typedKeys = ["schema", "schema_version", "data_sha256"].filter((k) => scalars.has(k));
  if (typedKeys.length && typedKeys.length < 3) {
    throw new Error(`${file}: a typed note needs schema, schema_version, and data_sha256 together; it has only ${typedKeys.join(", ")}`);
  }
  if (scalars.has("schema")) {
    const version = value("schema_version");
    if (typeof version !== "number" || !Number.isInteger(version)) throw new Error(`${file}: frontmatter "schema_version" must be an integer`);
    typed = { schema: str("schema"), version, dataSha256: str("data_sha256") };
  }
  return {
    note: {
      id: str("id"),
      title: str("title"),
      status: status as NoteStatus,
      created: str("created"),
      verifiedOn: strOrNull("verified_on"),
      tags: list("tags"),
      repo: strOrNull("repo"),
      supersedes: list("supersedes"),
      supersededBy: list("superseded_by"),
      files: stamps("files") as unknown as FileStamp[],
      functions: stamps("functions") as unknown as FunctionStamp[],
      body,
    },
    typed,
  };
}

const LEGACY_KEYS = ["id", "title", "status", "created", "verified_on", "repo", "tags", "supersedes", "superseded_by"] as const;

/**
 * Read one double-quoted value as the format before format 2 wrote it: `"` escaped as `\"`, nothing
 * else escaped. Returns the value and where it ended.
 */
function legacyString(text: string, start: number, where: string): { value: string; end: number } {
  if (text[start] !== '"') throw new Error(`${where}: expected a double-quoted string at ${JSON.stringify(text.slice(start))}`);
  let value = "";
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\" && text[i + 1] === '"') {
      value += '"';
      i++;
    } else if (text[i] === '"') {
      return { value, end: i + 1 };
    } else {
      value += text[i];
    }
  }
  throw new Error(`${where}: unterminated string ${text.slice(start)}`);
}

/**
 * The format written before format 2, read only to migrate it. Every writer of it emitted all of LEGACY_KEYS, `status` as a bare word, and a path,
 * sha256, and at on every file entry, so anything missing or shaped otherwise is an error, never a
 * default.
 */
function parseLegacy(raw: string, file: string): Parsed {
  const { scalars, lists, body } = frontmatter(raw, file, LEGACY_KEYS, FILE_STAMPS);
  const text = (key: string) => {
    const v = scalars.get(key);
    if (v === undefined) throw new Error(`${file}: frontmatter has no "${key}"`);
    return v.trim();
  };
  const str = (key: string, v = text(key)) => {
    const { value, end } = legacyString(v, 0, `${file}: "${key}"`);
    if (end !== v.length) throw new Error(`${file}: "${key}" has text after its closing quote: ${v}`);
    return value;
  };
  const strOrNull = (key: string) => (text(key) === "null" ? null : str(key));
  const list = (key: string) => {
    const v = text(key);
    if (!v.startsWith("[") || !v.endsWith("]")) throw new Error(`${file}: "${key}" must be a [..] list, got ${v}`);
    const inner = v.slice(1, -1).trim();
    const out: string[] = [];
    let i = 0;
    while (i < inner.length) {
      const { value, end } = legacyString(inner, i, `${file}: "${key}"`);
      out.push(value);
      const rest = /^\s*(,\s*)?/.exec(inner.slice(end))!;
      if (!rest[1] && end + rest[0].length < inner.length) throw new Error(`${file}: "${key}" needs a comma between items: ${v}`);
      if (rest[1] && end + rest[0].length === inner.length) throw new Error(`${file}: "${key}" ends with a comma: ${v}`);
      i = end + rest[0].length;
    }
    return out;
  };
  const status = text("status");
  if (!STATUSES.includes(status as NoteStatus)) throw new Error(`${file}: unknown status "${status}" (expected ${STATUSES.join(", ")})`);
  const stamps: FileStamp[] = lists.get("files")!.map((f, i) => {
    const field = (k: string) => {
      const v = f.get(k);
      if (v === undefined) throw new Error(`${file}: files[${i}] has no "${k}"`);
      return str(`files[${i}].${k}`, v.trim());
    };
    return { path: field("path"), ...(f.has("root") ? { root: field("root") } : {}), sha256: field("sha256"), at: field("at") };
  });
  return {
    note: {
      id: str("id"),
      title: str("title"),
      status: status as NoteStatus,
      created: str("created"),
      verifiedOn: strOrNull("verified_on"),
      tags: list("tags"),
      repo: strOrNull("repo"),
      supersedes: list("supersedes"),
      supersededBy: list("superseded_by"),
      files: stamps,
      functions: [],
      body,
    },
    typed: null,
  };
}

/** Parse a note in any format, and say whether it is one the store still has to migrate. */
function parseNote(raw: string, file: string): Parsed & { old: boolean } {
  const format = /^---\nformat: (.*)\n/.exec(raw)?.[1];
  if (format === undefined) return { ...parseLegacy(raw, file), old: true };
  if (format === "2") return { ...parseJsonFormat(raw, file, 2), old: true };
  if (format === "3") return { ...parseJsonFormat(raw, file, 3), old: false };
  throw new Error(`${file}: note format ${format} is not one this stackmap reads (it writes format 3)`);
}

const hashCache = new Map<string, { key: string; hash: string }>();

export function hashFile(abs: string): string | null {
  let key: string;
  try {
    const st = statSync(abs);
    key = `${st.mtimeMs}:${st.size}`;
  } catch { return null; }
  const hit = hashCache.get(abs);
  if (hit && hit.key === key) return hit.hash;
  try {
    const hash = createHash("sha256").update(readFileSync(abs)).digest("hex").slice(0, 16);
    hashCache.set(abs, { key, hash });
    return hash;
  } catch { return null; }
}

const statKey = (path: string): string => {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "none";
  }
};

const tmpFor = (path: string) => `${path}.tmp-${process.pid}`;

/** Write through a temporary file and a rename, so a reader never sees a half-written file. */
function writeAtomic(path: string, text: string) {
  const tmp = tmpFor(path);
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, path);
}

export class NoteStore {
  constructor(private readonly dir: string) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }

  /** Where note `id` is stored, built with the platform's separator. */
  pathFor(id: string) { return join(this.dir, `${checkId(id)}.md`); }
  /** Where a typed note's data file is stored, beside the note. */
  dataPathFor(id: string) { return join(this.dir, `${checkId(id)}.json`); }

  /**
   * Read one note (and its data file, when typed) from disk, rewriting it as format 3 when it is in an
   * older format. Throws, naming the file, when it can't be read as a note; such a file is never rewritten.
   * `key` is the note file's stat key after a rewrite, and `notMigrated` why an old note wasn't rewritten.
   */
  private load(name: string): { note: Note; key?: string; notMigrated?: string } {
    const original = readFileSync(join(this.dir, name));
    const { old, ...parsed } = parseNote(original.toString("utf8"), name);
    const note: Note = { ...parsed.note, record: this.loadRecord(name, parsed.typed) };
    if (!old) return { note };
    const migrated = this.migrate(name, original, parsed);
    if (migrated === "changed") return this.load(name);
    return "error" in migrated ? { note, notMigrated: migrated.error } : { note, key: migrated.key };
  }

  /**
   * Replace an old-format note with the same note in format 3. The new file is written beside the original,
   * read back, and compared with what the original held; only then does it take the original's place. Any
   * failure leaves the original as it is and says why. "changed": another process wrote the note
   * meanwhile, so its version stays and must be read instead.
   */
  private migrate(name: string, original: Buffer, parsed: Parsed): { key: string } | { error: string } | "changed" {
    const path = join(this.dir, name);
    const tmp = tmpFor(path);
    try {
      writeFileSync(tmp, serialize(parsed), "utf8");
      const problem = this.migrationProblem(name, original, parsed, readFileSync(tmp));
      if (problem !== null) return { error: problem };
      // Taken before the rename, which keeps both values, so the key never describes a later write.
      const key = statKey(tmp);
      if (!readFileSync(path).equals(original)) return "changed";
      renameSync(tmp, path);
      this.dirty = true;
      return { key };
    } catch (err) {
      return { error: `it can't be rewritten as format 3: ${(err as Error).message}` };
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  /** Why the migrated bytes don't hold exactly what the original does, or null when they do. */
  private migrationProblem(name: string, original: Buffer, parsed: Parsed, written: Buffer): string | null {
    if (!Buffer.from(original.toString("utf8"), "utf8").equals(original)) return "the file is not valid UTF-8, so rewriting it would change its text";
    const { old, ...back } = parseNote(written.toString("utf8"), name);
    if (old || !isDeepStrictEqual(back, parsed)) return "the note read back from format 3 differs from the original";
    return null;
  }

  /** A typed note's record from its data file, checked against what the note says about it. Null for an untyped note. */
  private loadRecord(name: string, typed: TypedRef | null): TypedRecord | null {
    if (!typed) return null;
    const id = name.replace(/\.md$/, "");
    const dataName = `${id}.json`;
    const dataPath = join(this.dir, dataName);
    if (!existsSync(dataPath)) throw new Error(`${name}: a typed note (${typed.schema}) whose data file ${dataName} is missing`);
    const bytes = readFileSync(dataPath);
    if (sha256(bytes) !== typed.dataSha256) {
      throw new Error(`${name}: its data file ${dataName} doesn't match the hash the note recorded (edited separately, or a write was interrupted)`);
    }
    let stored: unknown;
    try {
      stored = JSON.parse(bytes.toString("utf8"));
    } catch (err) {
      throw new Error(`${dataName}: not valid JSON (${(err as Error).message})`);
    }
    const s = stored as Partial<TypedRecord> | null;
    if (!s || typeof s !== "object" || typeof s.schema !== "string" || typeof s.version !== "number" || !("data" in s)) {
      throw new Error(`${dataName}: expected {"schema", "version", "data"}`);
    }
    if (s.schema !== typed.schema || s.version !== typed.version) {
      throw new Error(`${dataName}: holds ${s.schema}@${s.version}, but ${name} says ${typed.schema}@${typed.version}`);
    }
    return { schema: s.schema, version: s.version, data: s.data };
  }

  /** Parsed-note cache keyed by filename, invalidated per-file by the note's and its data file's mtime:size. */
  private cache = new Map<string, { key: string; note: Note; notMigrated?: string }>();

  /**
   * Directory listing cache, marked dirty by a watcher. `fs.watch` can miss events, so a
   * wall-clock backstop forces a rescan regardless: the watcher is never the correctness boundary.
   */
  private listCache: Note[] | null = null;
  private malformedCache: MalformedFile[] = [];
  private notMigratedCache: NotMigrated[] = [];
  private dirty = true;
  private lastScan = 0;
  private watcher: FSWatcher | null = null;
  private static readonly BACKSTOP_MS = 2000;

  private ensureWatcher() {
    if (this.watcher) return;
    try {
      // persistent:false so a watcher never keeps the process alive.
      this.watcher = watch(this.dir, { persistent: false }, () => { this.dirty = true; });
    } catch { this.watcher = null; } // an unwatchable dir only means every list() rescans, because dirty stays true
  }

  /** Stop watching the directory; a store that is replaced must close its watcher. */
  close() {
    this.watcher?.close();
    this.watcher = null;
  }

  list(): Note[] {
    this.ensureWatcher();
    const fresh = !this.dirty && this.listCache !== null && this.watcher !== null && Date.now() - this.lastScan < NoteStore.BACKSTOP_MS;
    if (fresh) return this.listCache!;
    const scanned = this.scan();
    this.listCache = scanned.notes;
    this.malformedCache = scanned.malformed;
    this.notMigratedCache = scanned.notMigrated;
    this.dirty = false;
    this.lastScan = Date.now();
    return scanned.notes;
  }

  /** Files in the notes directory that could not be read as notes, as of the last list(). */
  malformed(): MalformedFile[] {
    this.list();
    return this.malformedCache;
  }

  /** Notes still in an older format because rewriting them failed, as of the last list(). */
  notMigrated(): NotMigrated[] {
    this.list();
    return this.notMigratedCache;
  }

  private scan(): { notes: Note[]; malformed: MalformedFile[]; notMigrated: NotMigrated[] } {
    const notes: Note[] = [];
    const malformed: MalformedFile[] = [];
    const notMigrated: NotMigrated[] = [];
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch (err) {
      return { notes, notMigrated, malformed: [{ file: this.dir, error: `the notes directory can't be read: ${(err as Error).message}` }] };
    }
    const md = names.filter((f) => f.endsWith(".md"));
    const live = new Set(md);
    for (const stale of [...this.cache.keys()]) if (!live.has(stale)) this.cache.delete(stale);

    for (const name of md) {
      const dataKey = statKey(join(this.dir, name.replace(/\.md$/, ".json")));
      const key = `${statKey(join(this.dir, name))}|${dataKey}`;
      const hit = this.cache.get(name);
      if (hit && hit.key === key) {
        notes.push(hit.note);
        if (hit.notMigrated !== undefined) notMigrated.push({ file: name, error: hit.notMigrated });
        continue;
      }
      try {
        const loaded = this.load(name);
        // A note just migrated is cached under its new file's key, or the next scan would parse it again.
        this.cache.set(name, { key: loaded.key === undefined ? key : `${loaded.key}|${dataKey}`, note: loaded.note, notMigrated: loaded.notMigrated });
        notes.push(loaded.note);
        if (loaded.notMigrated !== undefined) notMigrated.push({ file: name, error: loaded.notMigrated });
      } catch (err) {
        this.cache.delete(name);
        malformed.push({ file: name, error: (err as Error).message });
      }
    }
    for (const name of names.filter((f) => f.endsWith(".json"))) {
      const noteName = name.replace(/\.json$/, ".md");
      if (!live.has(noteName)) malformed.push({ file: name, error: `a data file with no note ${noteName}` });
      else if (!malformed.some((m) => m.file === noteName) && notes.find((n) => `${n.id}.md` === noteName)?.record === null) {
        malformed.push({ file: name, error: `a data file beside an untyped note ${noteName}` });
      }
    }
    return { notes, malformed, notMigrated };
  }

  /** One note by id, or null when there is none. A note that exists but can't be read is an error, not null. */
  get(id: string): Note | null {
    if (!existsSync(this.pathFor(id))) return null;
    return this.load(`${id}.md`).note;
  }

  /**
   * One note by id, to be changed and written back. A note that couldn't be migrated is refused: writing
   * it would replace the original with the copy that failed verification.
   */
  getForUpdate(id: string): Note | null {
    if (!existsSync(this.pathFor(id))) return null;
    const { note, notMigrated } = this.load(`${id}.md`);
    if (notMigrated !== undefined) throw new Error(`note "${id}" can't be updated: it is in an older format and could not be migrated (${notMigrated}). The file is unchanged.`);
    return note;
  }

  /**
   * Stamp each referenced file with its current content hash, against the project's roots.
   *   - A relative path is stamped in the one root that has it; in several roots it is ambiguous (an
   *     error); in none it is stamped against the main root as missing.
   *   - An absolute path inside a root is stored relative to the innermost such root; outside every
   *     root it stays absolute.
   * A relative path with no project to resolve it against is an error.
   */
  stamp(paths: string[], lookup: RootsLookup): FileStamp[] {
    const at = new Date().toISOString();
    const out: FileStamp[] = [];
    const rootField = (r: IndexRoot) => (r.kind === "alias" ? { root: r.configured } : {});
    for (const p of paths) {
      if (isAbsolute(p)) {
        const real = existsSync(p) ? realpathSync(p) : p;
        const owner = (lookup.roots ?? [])
          .filter((r) => real === r.path || real.startsWith(r.path + sep))
          .sort((a, b) => b.path.length - a.path.length)[0];
        const sha = hashFile(p) ?? "missing";
        out.push(owner ? { path: relative(owner.path, real).split(sep).join("/"), ...rootField(owner), sha256: sha, at } : { path: p, sha256: sha, at });
        continue;
      }
      if (!lookup.roots) throw new Error(`note_write: can't stamp "${p}" — ${lookup.reason}. Pass an absolute path, or a "repo" naming a configured project.`);
      const holders = lookup.roots.filter((r) => existsSync(join(r.path, p)));
      if (holders.length > 1) {
        throw new Error(`note_write: "${p}" exists in more than one root of this project (${holders.map((r) => r.path).join(", ")}); pass an absolute path to say which.`);
      }
      const holder = holders[0];
      if (holder) out.push({ path: p, ...rootField(holder), sha256: hashFile(join(holder.path, p)) ?? "missing", at });
      else out.push({ path: p, sha256: "missing", at });
    }
    return out;
  }

  /** Compare a note's file stamps against the files as they are now, resolved against its own project's roots. */
  drift(note: Note, lookup: RootsLookup): Drift[] {
    return note.files.map((f) => {
      const label = { path: f.path, ...(f.root ? { root: f.root } : {}) };
      let abs: string;
      if (isAbsolute(f.path)) {
        abs = f.path;
      } else if (!lookup.roots) {
        return { ...label, state: "unresolved" as const, reason: lookup.reason };
      } else {
        const root = f.root === undefined ? lookup.roots.find((r) => r.kind === "root") : lookup.roots.find((r) => r.kind === "alias" && r.configured === f.root);
        if (!root) return { ...label, state: "unresolved" as const, reason: `alias "${f.root}" is no longer configured for project "${note.repo ?? "(default)"}"` };
        abs = join(root.path, f.path);
      }
      if (!existsSync(abs)) return { ...label, state: "missing" as const };
      const now = hashFile(abs);
      return { ...label, state: now === f.sha256 ? ("unchanged" as const) : ("changed" as const) };
    });
  }

  /**
   * Write a note, in format 3. A typed note's data file is written first and the note second, each through a rename;
   * the note records the data file's sha256, so an interrupted pair is detected on read.
   */
  write(note: Note): Note {
    const { record, ...rest } = note;
    let typed: TypedRef | null = null;
    if (record) {
      const text = `${JSON.stringify({ schema: record.schema, version: record.version, data: record.data }, null, 2)}\n`;
      typed = { schema: record.schema, version: record.version, dataSha256: sha256(text) };
      writeAtomic(this.dataPathFor(note.id), text);
    }
    writeAtomic(this.pathFor(note.id), serialize({ note: rest, typed }));
    this.dirty = true; // do not wait for the watcher to catch up with our own write
    return note;
  }

  /** Mark `oldId` superseded by `newId`, updating both sides of the link. Nothing is written unless both notes exist. */
  supersede(oldId: string, newId: string): { updated: string[]; missing: string[] } {
    const older = this.getForUpdate(oldId);
    const newer = this.getForUpdate(newId);
    const missing = [...(older ? [] : [oldId]), ...(newer ? [] : [newId])];
    if (missing.length) return { updated: [], missing };
    older!.status = "superseded";
    if (!older!.supersededBy.includes(newId)) older!.supersededBy.push(newId);
    if (!newer!.supersedes.includes(oldId)) newer!.supersedes.push(oldId);
    this.write(older!);
    this.write(newer!);
    return { updated: [oldId, newId], missing: [] };
  }

  get directory() { return this.dir; }
  exists(id: string) { return existsSync(this.pathFor(id)); }
}
