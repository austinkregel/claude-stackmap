import { functionDrift, type FunctionDrift, type FunctionState, type FunctionsFor } from "./functions.js";
import type { Drift, Note, NoteStore, RootsLookup } from "./store.js";

/** A note's project roots, looked up from the note's own `repo`. */
export type RootsFor = (repo: string | null) => RootsLookup;

/** How everything a note was stamped with compares with what is there now. */
export interface NoteDrift {
  /** One entry per stamp: files (with `path`), then compiled functions (with `program` and `function`). */
  drift: Array<Drift | FunctionDrift>;
  /** The share of stamps that no longer back the conclusion, 0 to 1. */
  staleShare: number;
  /** What changed or can't be checked, or null when nothing did. */
  changed: string | null;
  /** That a comparison used an export that may be out of date, or null. */
  staleExport: string | null;
}

/** A moved or renamed function has the code it had, so the conclusion still stands on it. */
const INTACT: ReadonlySet<FunctionState> = new Set<FunctionState>(["unchanged", "moved", "renamed"]);

export function noteDrift(store: NoteStore, note: Note, rootsFor: RootsFor, functionsFor: FunctionsFor): NoteDrift {
  const functions = functionDrift(note, functionsFor);
  const drift = [...store.drift(note, rootsFor(note.repo)), ...functions];
  const stale = drift.filter((d) => !INTACT.has(d.state));
  const named = stale.map((d) => `${"path" in d ? d.path : `${d.program} ${d.function}`}:${d.state}`).join(", ");
  const behind = functions.filter((d) => d.stale_export !== undefined).length;
  return {
    drift,
    staleShare: drift.length === 0 ? 0 : stale.length / drift.length,
    changed: stale.length
      ? `This conclusion predates ${stale.length} change(s) to the file(s) or function(s) it describes, or they can't be checked (${named}). Re-verify before relying on it.`
      : null,
    staleExport: behind
      ? `${behind} function(s) were compared with a Ghidra export that is older than the project, or can't be checked against it; see stale_reason.`
      : null,
  };
}
