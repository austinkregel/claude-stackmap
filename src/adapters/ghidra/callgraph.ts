import type { DatabaseSync } from "node:sqlite";
import type { CallGraph, CallGraphNode, CallGraphQuery } from "../types.js";
import { parseAddress } from "./address.js";
import { CALL_REF_TYPES, EXTERNAL_SPACE, JUMP_REF_TYPES, sqlNames } from "./format.js";

/**
 * The calls reachable from a function, or the ones that reach it, read from the index's `call_edges`.
 *
 * The walk is breadth-first. So a function is shown where it is nearest the root, which is where its own
 * calls fit most levels under `depth`, and `max_nodes` drops the deepest functions first. Once the cap is
 * reached the walk goes on without adding nodes, which makes the count of what was left out exact; it
 * visits each function once, so it is bounded by the program and not by the number of paths.
 *
 * What the walk can't follow is on the node it stops at: see CallGraphNode.
 */
export function callGraph(db: DatabaseSync, root: { entry: string; name: string }, query: CallGraphQuery): CallGraph {
  const { direction, depth, maxNodes } = query;
  const [from, to] = direction === "callees" ? ["caller", "callee"] : ["callee", "caller"];
  const edges = db.prepare(
    `SELECT e.${to} AS entry, f.name, f.thunk_of IS NOT NULL AS thunk FROM call_edges e LEFT JOIN functions f ON f.entry = e.${to} WHERE e.${from} = ?`,
  );
  const ends = db.prepare(`SELECT ${to} AS entry FROM call_edges WHERE ${from} = ?`);
  const mark = marker(db, direction);

  const thunk = (db.prepare("SELECT thunk_of IS NOT NULL AS thunk FROM functions WHERE entry = ?").get(root.entry) as { thunk: number }).thunk;
  const tree = nodeFor({ ...root, thunk });
  const seen = new Set([root.entry]);
  let nodes = 1;
  let cut = false;
  let leftOut = 0;
  // One level of the walk. A function the cap left out has no node, and is walked only to count.
  let level: Array<{ entry: string; node: CallGraphNode | null }> = [{ entry: root.entry, node: tree }];
  for (let d = 0; level.length > 0; d++) {
    const next: typeof level = [];
    for (const { entry, node } of level) {
      if (node) mark(node);
      if (d === depth) {
        const beyond = node ? ends.all(entry).length : 0;
        if (node && beyond) node.not_shown = beyond;
        continue;
      }
      // With no room left, only the count matters, so names and order are not read.
      const rows = (nodes < maxNodes ? inAddressOrder(edges.all(entry) as unknown as EdgeRow[]) : ends.all(entry)) as EdgeRow[];
      const children: CallGraphNode[] = [];
      let hidden = 0;
      for (const row of rows) {
        const first = !seen.has(row.entry);
        seen.add(row.entry);
        if (nodes >= maxNodes) {
          hidden++;
          if (first) {
            leftOut++;
            next.push({ entry: row.entry, node: null });
          }
          continue;
        }
        nodes++;
        const child = nodeFor(row);
        if (first) next.push({ entry: row.entry, node: child });
        else child.seen = true;
        children.push(child);
      }
      if (hidden) cut = true;
      if (node && hidden) node.not_shown = hidden;
      if (node && children.length) node[direction] = children;
    }
    if (d === depth) break;
    level = next;
  }
  return { nodes, ...(cut ? { cut: { max_nodes: maxNodes, functions_left_out: leftOut } } : {}), tree };
}

interface EdgeRow {
  entry: string;
  name: string | null;
  thunk: number;
}

function inAddressOrder(rows: EdgeRow[]): EdgeRow[] {
  return rows
    .map((row) => ({ row, key: parseAddress(row.entry, "a called address in the export").key }))
    .sort((a, b) => (a.key < b.key ? -1 : 1))
    .map(({ row }) => row);
}

function nodeFor(row: EdgeRow): CallGraphNode {
  const node: CallGraphNode = { name: row.name, entry: row.entry };
  if (row.thunk) node.thunk = true;
  if (row.name === null) {
    if (parseAddress(row.entry, "a called address in the export").space === EXTERNAL_SPACE) node.external = true;
    else node.no_function = true;
  }
  return node;
}

/** Counts on a node what the walk in this direction can't follow from it. */
function marker(db: DatabaseSync, direction: CallGraphQuery["direction"]): (node: CallGraphNode) => void {
  if (direction === "callees") {
    const unresolved = db.prepare("SELECT computed_calls_unresolved AS n FROM functions WHERE entry = ?");
    const jumps = db.prepare(
      `SELECT count(DISTINCT r.to_addr) AS n FROM instructions i CROSS JOIN instruction_refs r ON r.addr = i.addr
       WHERE i.fn = ?1 AND r.to_addr <> ?1 AND r.ref_type IN (${sqlNames(JUMP_REF_TYPES)})
         AND (r.to_addr LIKE '${EXTERNAL_SPACE}::%' OR EXISTS (SELECT 1 FROM functions WHERE entry = r.to_addr))
         AND NOT EXISTS (SELECT 1 FROM call_edges WHERE caller = ?1 AND callee = r.to_addr)`,
    );
    return (node) => {
      if (node.name === null) return;
      const computed = (unresolved.get(node.entry) as { n: number }).n;
      if (computed) node.computed_calls_unresolved = computed;
      const jumped = (jumps.get(node.entry) as { n: number }).n;
      if (jumped) node.jumps_to_functions = jumped;
    };
  }
  const outside = db.prepare(
    `SELECT count(*) AS n FROM instruction_refs r CROSS JOIN instructions i ON i.addr = r.addr
     WHERE r.to_addr = ? AND i.fn IS NULL AND r.ref_type IN (${sqlNames(CALL_REF_TYPES)})`,
  );
  const other = db.prepare(
    `SELECT count(*) AS n FROM function_refs r WHERE r.entry = ?1 AND r.is_call = 0
       AND (r.from_fn IS NULL OR (r.from_fn <> ?1 AND NOT EXISTS (SELECT 1 FROM call_edges WHERE caller = r.from_fn AND callee = ?1)))`,
  );
  return (node) => {
    const calls = (outside.get(node.entry) as { n: number }).n;
    if (calls) node.calls_outside_functions = calls;
    const references = (other.get(node.entry) as { n: number }).n;
    if (references) node.other_references = references;
  };
}

/** A caller that goes through a pointer is in no callers tree, so say how many calls could be one. */
export function unresolvedCallsCaveat(db: DatabaseSync, program: string): string[] {
  const { n } = db.prepare("SELECT coalesce(sum(computed_calls_unresolved), 0) AS n FROM functions").get() as { n: number };
  return n === 0 ? [] : [`${program}: ${n} call(s) in this program go through a pointer whose target the export doesn't know; a callers tree can't show a caller that is one of them.`];
}
