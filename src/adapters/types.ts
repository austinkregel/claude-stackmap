import type { IndexConfig } from "../config.js";

export type AdapterId = "laravel" | "ghidra" | "phoenix" | "node";

/**
 * What a given edge is evidence of. These answer different questions and must not be
 * conflated: a container binding says what the container hands you, a declaration says what
 * the language guarantees, a contextual binding applies only while resolving one class, and an
 * extension wraps whatever the container resolves for an abstract in a decorator.
 */
export type EdgeKind = "container" | "contextual" | "declaration" | "extension";

/** How long the container keeps what it resolves for a container binding. */
export type Lifetime = "bind" | "singleton" | "scoped";

/** One class (or binding name) put in a container tag by a `tag()` call. */
export interface TagMembership {
  tag: string;
  member: string;
  /** The root the declaring file is grouped under; `declaredIn` is relative to it. */
  root: string;
  declaredIn: string;
  declaredLine: number;
}

/**
 * One root of a project: its main root, or an alias. `path` is the real path (symlinks resolved),
 * which is what "the same file" is judged by. Rules are the root's own include/exclude, or null to
 * inherit the project's.
 */
export interface IndexRoot {
  kind: "root" | "alias";
  /** As written in the config. */
  configured: string;
  path: string;
  include: string[] | null;
  exclude: string[] | null;
}

/** A file, relative to the project root it is grouped under (the innermost root containing it). */
export interface FileRef {
  root: string;
  path: string;
  exists: boolean;
}

/** One abstraction -> implementation edge, however the stack declares it. */
export interface ResolutionEdge {
  kind: EdgeKind;
  abstract: string;
  concrete: string | null;
  /** How the edge was declared, e.g. "container:bind", "container:when-needs-give", "php:implements". */
  via: string;
  /** Where the concrete side's source may live; empty when it is a closure/factory rather than a named type. */
  concreteFiles: FileRef[];
  /** The root the declaring file is grouped under; `declaredIn` is relative to it. */
  root: string;
  declaredIn: string;
  declaredLine: number;
  note?: string;
  /**
   * Contextual bindings only: the class being resolved when this override applies.
   * `abstract` is then the dependency being overridden, which may be a `$variable`.
   */
  context?: string;
  /** True when `abstract` is an expression evaluated at runtime rather than a resolvable name. */
  computedAbstract?: boolean;
  /** Set when the edge was derived (e.g. by expanding an iterated const) rather than written. */
  inferredFrom?: string;
  /** Container edges only: bind (a new instance per resolve), singleton, or scoped. */
  lifetime?: Lifetime;
  /** `#[Bind(..., environments: [...])]` only: the environments the binding applies in, as written. */
  environments?: string[];
  /**
   * Contextual edges that give a container tag (`giveTagged('x')`, `#[Tag('x')]`) only: the scanned
   * `tag()` calls that put something in that tag.
   */
  tagMembers?: TagMembership[];
}

export interface SymbolHit {
  symbol: string;
  /** Every place the symbol's source may live, across the project's roots. */
  files: FileRef[];
  /** True when at least one of `files` exists. */
  exists: boolean;
  /** Container edges where this symbol is the abstract. */
  implementedBy: ResolutionEdge[];
  /** Container edges where this symbol is the concrete. */
  implements: ResolutionEdge[];
  /** Declaration edges: types that extend or implement this symbol. */
  subtypes: ResolutionEdge[];
  /** Declaration edges: what this symbol itself extends or implements. */
  supertypes: ResolutionEdge[];
  /** Contextual edges where this symbol is the class being resolved — what gets injected into it. */
  injections: ResolutionEdge[];
  /** Contextual edges where this symbol is the injected dependency or the given concrete. */
  injectedInto: ResolutionEdge[];
  /** Extension edges where this symbol is the abstract: `extend()` decorators applied when it resolves. */
  extensions: ResolutionEdge[];
  /** The container tags this symbol is put in, each with its `tag()` call site. */
  tags: TagMembership[];
  /**
   * Anything that could make an empty result above misleading — runtime-computed binding
   * sites, skipped lookalike calls, uncovered directories. An empty edge list plus an empty
   * caveat list is a real negative; an empty edge list with caveats is not.
   */
  caveats: string[];
}

/** Per-root counts and anything about that root the caller must be told. */
export interface RootStats {
  kind: IndexRoot["kind"];
  configured: string;
  path: string;
  filesScanned: number;
  warnings: string[];
  [k: string]: string | number | string[];
}

export interface AdapterStats {
  adapter: AdapterId;
  roots: RootStats[];
  [k: string]: string | number | RootStats[];
}

export interface StackAdapter {
  readonly id: AdapterId;
  /** Resolve a symbol (class/module name) to its files plus its resolution edges. */
  resolveSymbol(name: string): SymbolHit;
  /**
   * The abstraction -> implementation table for this project. Defaults to the binding table
   * (container + contextual + extension); pass kinds explicitly to include declaration edges.
   */
  resolutionTable(kinds?: EdgeKind[]): ResolutionEdge[];
  /**
   * Caveats about the whole resolution table: project-wide counts of what was read but could not be
   * turned into edges. A table without them would read as complete.
   */
  tableCaveats(): string[];
  /** Cheap counts for `stackmap_indexes`. */
  stats(): AdapterStats;
}

/**
 * Capabilities for compiled programs, served from a Ghidra export. Their result fields are snake_case
 * because that is what the tools return (user decision); the older `resolve` capability keeps its
 * camelCase fields. They are async because an export is indexed on first use.
 */
/** A comment Ghidra holds at an address: plate, pre, eol, post, or repeatable. */
export interface CompiledComment {
  address: string;
  kind: string;
  text: string;
}

/**
 * A comment at an address that a function or data item references, or that references it. Only returned
 * when asked for, so a repeatable comment is not repeated at every place its address is referenced.
 * `function` and `data` name what is at that address, where the export knows.
 */
export interface RelatedComment extends CompiledComment {
  function: { entry: string; name: string } | null;
  data: { address: string; name: string } | null;
}

export interface CompiledFunction {
  program: string;
  root: string;
  name: string;
  entry: string;
  size: number;
  /** The normalized hash of its instructions (adapters/ghidra/normalize.ts), or null when it has none. */
  hash: string | null;
  signature: string | null;
  /** The plate comment at the entry, which Ghidra shows as the function's header. */
  plate_comment: string | null;
  /** The repeatable comment at the entry. */
  repeatable_comment: string | null;
  calling_convention: string | null;
  noreturn: boolean;
  thunk_of: string | null;
  /** Where the name came from: DEFAULT when Ghidra generated it (FUN_00401000). */
  source: string;
  decompile: string;
  decompile_error: string | null;
  pseudocode: string | null;
  computed_calls_unresolved: number;
  callers: Array<{ from: string; function: string | null; name: string | null }>;
  callees: Array<{ entry: string; name: string | null }>;
  data_refs: Array<{ from: string; type: string }>;
  /** Each instruction's comments other than the entry's plate and repeatable ones, which are above. */
  disassembly: Array<{ address: string; text: string; comments?: Array<{ kind: string; text: string }> }>;
  /** Comments at the body's instructions that `disassembly` does not reach, so are not shown. */
  comments_outside_disassembly: number;
  /** Comments in the body at addresses that are no instruction, such as a jump table; absent when none. */
  other_comments?: CompiledComment[];
  related_comments?: RelatedComment[];
  callgraph?: CallGraph;
}

/** Which way to walk the calls from a matched function, how far, and how many nodes to show. */
export interface CallGraphQuery {
  direction: "callees" | "callers";
  /** Calls between the matched function and the farthest one shown. */
  depth: number;
  /** Every node counts, the matched function and repeats included, since each takes room in the answer. */
  maxNodes: number;
}

/**
 * One function in a call graph. It carries only what identifies it, plus the markers that apply, so a
 * node with no marker and no children was followed, and the export has no calls for it.
 */
export interface CallGraphNode {
  /** Null for a function outside the program and for an address where no function starts. */
  name: string | null;
  entry: string;
  /** Already in the tree, at the same depth or nearer the root; its calls and markers are there. */
  seen?: true;
  /** A thunk. What it stands for is followed as its callee. */
  thunk?: true;
  /** An imported function: outside the program, and the export has no name for it. */
  external?: true;
  /** A call to an address inside the program where Ghidra has no function. */
  no_function?: true;
  /** Callees only: calls through a pointer whose target the export doesn't know. */
  computed_calls_unresolved?: number;
  /** Callees only: other functions this one jumps to, which are not followed. A tail call can look like this. */
  jumps_to_functions?: number;
  /** Callers only: calls from code that is in no function. */
  calls_outside_functions?: number;
  /** Callers only: references that aren't calls, from places that aren't its callers: jumps, and pointers to it. */
  other_references?: number;
  /** Direct callees or callers that are not listed here, because of `depth` or `max_nodes`. */
  not_shown?: number;
  callees?: CallGraphNode[];
  callers?: CallGraphNode[];
}

export interface CallGraph {
  nodes: number;
  /** Present when `max_nodes` cut the tree: how many functions within `depth` are nowhere in it. */
  cut?: { max_nodes: number; functions_left_out: number };
  tree: CallGraphNode;
}

/** A match when only its call graph was asked for. */
export interface CallGraphMatch {
  program: string;
  root: string;
  name: string;
  entry: string;
  callgraph: CallGraph;
}

/** One reference to or from a data item. `function` and `data` name what is at its other end. */
export interface DataReference {
  from: string;
  to: string;
  /** Ghidra's reference type; null for a pointer word, which is stackmap's scan, not a Ghidra reference. */
  type: string | null;
  via: string;
  function: { entry: string; name: string } | null;
  data: { address: string; name: string } | null;
}

export interface CompiledData {
  program: string;
  root: string;
  name: string;
  address: string;
  primary: boolean;
  source: string;
  /** Null for a label on bytes Ghidra hasn't typed, which then has no size or value either. */
  type: string | null;
  type_path: string | null;
  size: number | null;
  /** For a label inside a defined data item rather than at its start: the item's address. */
  inside: string | null;
  /** Ghidra's rendering of the value, cut at `max_bytes` bytes of UTF-8. */
  value: string | null;
  /** Null when the whole value is shown; otherwise how much of it is. */
  value_cut: { shown_bytes: number; full_bytes: number } | null;
  /** Every comment at an address the item covers. */
  comments: CompiledComment[];
  references: { to: DataReference[]; from: DataReference[] };
  related_comments?: RelatedComment[];
}

export interface TypeLayoutField {
  name: string | null;
  anonymous: boolean;
  offset: number;
  size: number;
  type: string | null;
  bit_offset?: number;
  bit_size?: number;
  comment: string | null;
  layout?: CompiledTypeLayout;
  caveat?: string;
}

export interface CompiledTypeLayout {
  program: string;
  root: string;
  name: string;
  path: string;
  kind: string;
  size: number;
  align: number | null;
  packing: number | null;
  source_archive: string | null;
  description: string | null;
  fields: TypeLayoutField[];
  /** Enums only: each name and its value, as a decimal string (64-bit values stay exact). */
  values?: Array<{ name: string; value: string; comment: string | null }>;
  /** Typedefs only: the type it names directly, with that type's layout while `depth` allows. */
  base_type?: { name: string | null; path: string | null; layout?: CompiledTypeLayout };
  caveats: string[];
}

export interface XrefHit {
  program: string;
  root: string;
  kind: "constant" | "string";
  /** What matched: the scalar, or the string's address. */
  matched: string;
  value: string | null;
  address: string;
  function: { entry: string; name: string } | null;
  /** How the reference reaches the target: an instruction operand, a reference, or a pointer word. */
  via: string;
  context: Array<{ address: string; text: string }>;
}

/**
 * A literal in source, the counterpart of a compiled program's instruction operand: where it is
 * written rather than where it is loaded. A project answers with one kind or the other, never both.
 */
export interface SourceXrefHit {
  root: string;
  kind: "constant" | "string";
  /** The literal as written, quotes and all. */
  matched: string;
  /** A string's decoded value, or the number's digits. */
  value: string;
  file: string;
  line: number;
  column: number;
  via: string;
  context: Array<{ line: number; text: string }>;
}

/** What tells one function from another, and whether its code is the same. */
export interface FunctionIdentity {
  name: string;
  entry: string;
  /** DEFAULT: Ghidra generated the name from the address. Anything else: the function was named. */
  source: string;
  /** Null for a function with no instructions in the export. */
  hash: string | null;
}

/** Whether an export still matches the Ghidra project it came from. */
export type ExportFreshness = { state: "fresh" } | { state: "stale" | "unknown"; reason: string };

/** The functions of one program. */
export interface ProgramFunctions {
  program: string;
  root: IndexRoot;
  freshness: ExportFreshness;
  /** Every function with exactly this name: Ghidra allows several, such as a thunk and its target. */
  byName(name: string): FunctionIdentity[];
  byEntry(address: string): FunctionIdentity | null;
  /** The function whose body holds the address. */
  containing(address: string): FunctionIdentity | null;
  /** The first `limit` functions with this hash, in address order, and how many there are. */
  byHash(hash: string, limit: number): { functions: FunctionIdentity[]; total: number };
}

/**
 * Every program of an index as its exports are now, with synchronous lookups. Take a new one per call:
 * the adapter closes what this reads from once an export changes.
 */
export interface FunctionSnapshot {
  roots: IndexRoot[];
  programs: ProgramFunctions[];
  /** Roots and projects that have no export, so a program missing above may be one of theirs. */
  warnings: string[];
}

export interface FunctionQuery {
  name?: string;
  address?: string;
  limit: number;
  context: number;
  relatedComments: boolean;
  callgraph?: CallGraphQuery;
  /** With `callgraph`: return each match's whole record beside its tree, instead of the tree alone. */
  details?: boolean;
}

export interface FunctionLookup {
  getFunction(query: FunctionQuery): Promise<{ matches: Array<CompiledFunction | CallGraphMatch>; total: number; caveats: string[] }>;
  /** The index's functions as its exports are now, which is what a note's function stamps compare with. */
  snapshot(): Promise<FunctionSnapshot>;
}

export interface DataLookup {
  getData(query: { name?: string; address?: string; limit: number; maxBytes: number; relatedComments: boolean }): Promise<{ matches: CompiledData[]; total: number; caveats: string[] }>;
}

export interface TypeLookup {
  getType(query: { name?: string; path?: string; limit: number; depth: number }): Promise<{ matches: CompiledTypeLayout[]; total: number; caveats: string[] }>;
}

export interface XrefSearch {
  findRefs(query: { constant?: string; string?: string; limit: number; context: number }): Promise<{ hits: Array<XrefHit | SourceXrefHit>; total: number; caveats: string[] }>;
}

/**
 * What an index provides. Every capability is declared; null means the adapter doesn't have it, and
 * a tool that needs it fails naming the adapter and the capability.
 */
export interface IndexedAdapter {
  readonly id: AdapterId;
  /** Cheap counts for `stackmap_indexes`. */
  stats(): AdapterStats;
  readonly resolve: StackAdapter | null;
  readonly functions: FunctionLookup | null;
  readonly types: TypeLookup | null;
  readonly xref: XrefSearch | null;
  readonly data: DataLookup | null;
  /**
   * Release what the adapter holds open, such as database handles. The registry calls it when the
   * adapter is evicted or rebuilt. A closed adapter refuses further lookups rather than reopening.
   */
  close(): void;
}

export type Capability = Exclude<keyof IndexedAdapter, "id" | "stats">;

/** Whether a root looks like this stack, and anything about the check the caller must be told. */
export interface Detection {
  matched: boolean;
  notes: string[];
}

export interface AdapterFactory {
  id: AdapterId;
  /** Decide from the root's own files (e.g. its package manifest) whether it is this stack. */
  detect(root: string): Detection;
  create(cfg: IndexConfig, roots: IndexRoot[], globalExclude: string[]): IndexedAdapter;
}
