import type { FunctionIdentity, FunctionSnapshot, ProgramFunctions } from "../adapters/types.js";
import type { FunctionStamp, Note } from "./store.js";

/**
 * Stamps on compiled functions, and how they compare with the Ghidra export now. An export can't be
 * stamped as a file: it records when it was written, so exporting an unchanged program changes the file.
 * A function's normalized hash changes only when the function does.
 */

/** The compiled functions of a note's project, or why they can't be read. */
export type FunctionsLookup = { index: FunctionSnapshot; reason?: undefined } | { index: null; reason: string };
/** A note's compiled functions, looked up from the note's own `repo`. */
export type FunctionsFor = (repo: string | null) => FunctionsLookup;

export interface FunctionArg {
  program: string;
  function: string;
  root?: string;
}

/**
 * What became of a stamped function:
 *   - `unchanged`: found, with the same hash;
 *   - `changed`: found, with another hash;
 *   - `moved`: found by name with the same hash at another entry;
 *   - `renamed`: its name is gone, and the function at its entry has the same hash under another name;
 *   - `missing`: none of these. Functions elsewhere with the same hash are listed, not chosen from, since
 *     small stubs share hashes;
 *   - `unresolved`: it couldn't be looked up, and `reason` says why.
 */
export type FunctionState = "unchanged" | "changed" | "moved" | "renamed" | "missing" | "unresolved";

export interface FunctionDrift {
  program: string;
  root?: string;
  function: string;
  entry: string;
  state: FunctionState;
  reason?: string;
  /** Set whenever the function found now has another name or entry than the stamp. */
  new_name?: string;
  new_entry?: string;
  /** `missing` only: the first functions with the stamped hash, and how many there are. */
  candidates?: Array<{ function: string; entry: string }>;
  candidate_count?: number;
  /** Set when the export is older than the Ghidra program (true), or when that can't be checked ("unknown"). */
  stale_export?: true | "unknown";
  stale_reason?: string;
}

const MAX_CANDIDATES = 10;
const ADDRESS = /^(?:.+::)?0x[0-9a-f]+$/i;

const listed = (functions: FunctionIdentity[]) => functions.map((f) => `${f.name} at ${f.entry}`).join(", ");

/** The program an argument names, by its path in the project (`/game.exe`) or that path without its slash. */
function programFor(arg: FunctionArg, where: string, index: FunctionSnapshot): ProgramFunctions {
  const { program, root } = arg;
  if (root !== undefined && !index.roots.some((r) => r.configured === root)) {
    throw new Error(`${where}: no root "${root}" in this project. Known: ${index.roots.map((r) => r.configured).join(", ")}.`);
  }
  const hits = index.programs.filter((p) => (p.program === program || p.program === `/${program}`) && (root === undefined || p.root.configured === root));
  if (hits.length === 1) return hits[0]!;
  if (hits.length === 0) {
    const known = index.programs.map((p) => `${p.program} (${p.root.configured})`).join(", ") || "(none)";
    throw new Error([`${where}: no export of a program "${program}"${root === undefined ? "" : ` in ${root}`}. Known: ${known}.`, ...index.warnings].join(" "));
  }
  throw new Error(
    `${where}: more than one export is of "${program}" (in ${hits.map((p) => p.root.configured).join(", ")})` +
      (root === undefined ? '; pass "root" with the root as the config writes it.' : ", so it can't be told which is meant."),
  );
}

function functionFor(arg: FunctionArg, where: string, program: ProgramFunctions): FunctionIdentity {
  const wanted = arg.function;
  if (ADDRESS.test(wanted)) {
    const at = program.byEntry(wanted);
    if (at) return at;
    const inside = program.containing(wanted);
    throw new Error(
      `${where}: no function starts at ${wanted} in ${program.program}` +
        (inside ? `; it is inside ${inside.name}, whose entry is ${inside.entry}.` : "."),
    );
  }
  const named = program.byName(wanted);
  if (named.length === 1) return named[0]!;
  if (named.length === 0) throw new Error(`${where}: no function named "${wanted}" in ${program.program}. Pass its exact name, with its namespace, or its entry address.`);
  throw new Error(`${where}: ${named.length} functions are named "${wanted}" in ${program.program} (${listed(named)}); pass the entry address of the one you mean.`);
}

/** Why an answer from this export may be out of date, in the fields drift reports it with. */
function staleness(program: ProgramFunctions): Pick<FunctionDrift, "stale_export" | "stale_reason"> {
  const fresh = program.freshness;
  if (fresh.state === "fresh") return {};
  return { stale_export: fresh.state === "stale" ? true : "unknown", stale_reason: fresh.reason };
}

/** Stamp each function with its identity and hash as the export has them now. `stale` describes exports that may be out of date. */
export function stampFunctions(functions: FunctionArg[], lookup: FunctionsLookup): { stamps: FunctionStamp[]; stale: string[] } {
  if (!lookup.index) throw new Error(`note_write: can't stamp functions — ${lookup.reason}`);
  const at = new Date().toISOString();
  const stale = new Set<string>();
  const stamps: FunctionStamp[] = [];
  for (const [i, arg] of functions.entries()) {
    const where = `note_write: functions[${i}]`;
    const program = programFor(arg, where, lookup.index);
    const found = functionFor(arg, where, program);
    if (found.hash === null) throw new Error(`${where}: ${found.name} at ${found.entry} in ${program.program} has no instructions in the export, so a change to it could not be detected.`);
    const reason = staleness(program).stale_reason;
    if (reason !== undefined) stale.add(`${program.program} (${program.root.configured}): ${reason}`);
    stamps.push({
      program: program.program,
      ...(program.root.kind === "alias" ? { root: program.root.configured } : {}),
      function: found.name,
      entry: found.entry,
      source: found.source,
      hash: found.hash,
      at,
    });
  }
  return { stamps, stale: [...stale] };
}

/** Compare a note's function stamps with the current exports of its own project. */
export function functionDrift(note: Note, functionsFor: FunctionsFor): FunctionDrift[] {
  if (note.functions.length === 0) return [];
  const lookup = functionsFor(note.repo);
  return note.functions.map((stamp) => {
    const label = { program: stamp.program, ...(stamp.root === undefined ? {} : { root: stamp.root }), function: stamp.function, entry: stamp.entry };
    try {
      return { ...label, ...compare(stamp, lookup) };
    } catch (err) {
      return { ...label, state: "unresolved", reason: `the export can't be read: ${(err as Error).message}` };
    }
  });
}

type Outcome = Omit<FunctionDrift, "program" | "root" | "function" | "entry">;

function compare(stamp: FunctionStamp, lookup: FunctionsLookup): Outcome {
  const unresolved = (reason: string): Outcome => ({ state: "unresolved", reason });
  if (!lookup.index) return unresolved(lookup.reason);
  const { roots, programs, warnings } = lookup.index;
  const root = roots.find((r) => (stamp.root === undefined ? r.kind === "root" : r.kind === "alias" && r.configured === stamp.root));
  if (!root) return unresolved(`alias "${stamp.root}" is no longer configured for the note's project`);
  const held = programs.filter((p) => p.root === root && p.program === stamp.program);
  if (held.length === 0) return unresolved([`no export of ${stamp.program} in ${root.configured}`, ...warnings].join("; "));
  if (held.length > 1) return unresolved(`${held.length} exports in ${root.configured} are of ${stamp.program}`);
  const program = held[0]!;
  return { ...locate(stamp, program), ...staleness(program) };
}

/** Find the stamped function by what identifies it, and say how it compares. */
function locate(stamp: FunctionStamp, program: ProgramFunctions): Outcome {
  const atEntry = program.byEntry(stamp.entry);
  const now = (f: FunctionIdentity) => ({
    ...(f.name === stamp.function ? {} : { new_name: f.name }),
    ...(f.entry === stamp.entry ? {} : { new_entry: f.entry }),
  });
  const found = (f: FunctionIdentity): Outcome => {
    const state = f.hash !== stamp.hash ? "changed" : f.entry !== stamp.entry ? "moved" : "unchanged";
    return { state, ...now(f) };
  };

  if (stamp.source === "DEFAULT") {
    // A generated name says only where the function is, so the entry is its identity.
    if (atEntry) return found(atEntry);
  } else {
    const named = program.byName(stamp.function);
    // Several functions can share a name. The one still at the entry is the stamped one; otherwise the
    // hash has to single one out.
    const same = named.find((f) => f.entry === atEntry?.entry) ?? (named.length === 1 ? named[0] : undefined);
    if (same) return found(same);
    const alike = named.filter((f) => f.hash === stamp.hash);
    if (alike.length === 1) return found(alike[0]!);
    if (named.length > 1) {
      return { state: "unresolved", reason: `${named.length} functions are now named "${stamp.function}" and none is at ${stamp.entry} (${listed(named.slice(0, MAX_CANDIDATES))}${named.length > MAX_CANDIDATES ? ", …" : ""})` };
    }
    if (atEntry && atEntry.hash === stamp.hash) return { state: "renamed", ...now(atEntry) };
  }

  const { functions, total } = program.byHash(stamp.hash, MAX_CANDIDATES);
  if (total === 0) return { state: "missing" };
  return { state: "missing", candidates: functions.map((f) => ({ function: f.name, entry: f.entry })), candidate_count: total };
}

/**
 * Open the compiled functions of each project once, for the synchronous lookups above. A project that
 * can't be opened keeps the reason, which drift reports and a stamp refuses with.
 */
export async function openFunctions(repos: Iterable<string | null>, open: (repo: string | null) => Promise<FunctionSnapshot>): Promise<FunctionsFor> {
  const opened = new Map<string | null, FunctionsLookup>();
  for (const repo of new Set(repos)) {
    try {
      opened.set(repo, { index: await open(repo) });
    } catch (err) {
      opened.set(repo, { index: null, reason: (err as Error).message });
    }
  }
  return (repo) => opened.get(repo) ?? { index: null, reason: "the note was written while this call was running; call again" };
}
