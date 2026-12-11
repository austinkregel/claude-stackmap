import { readFileSync, existsSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { IndexConfig } from "../config.js";
import { readPsr4, symbolToFiles, type Psr4Map } from "../php/psr4.js";
import {
  extractBindings, CONTAINER_ATTRIBUTES_NS,
  type AttributedParam, type Binding, type ContextualBinding, type ExtensionSite, type ExtractResult, type PropertyBindings, type SkippedCall,
} from "../php/bindings.js";
import { extractDeclarations, type Declaration } from "../php/declarations.js";
import { walkFiles } from "./walk.js";
import { literalValue, scanLiterals } from "../php/literals.js";
import type {
  AdapterFactory, AdapterStats, Detection, EdgeKind, FileRef, IndexedAdapter, IndexRoot, ResolutionEdge, RootStats, StackAdapter, SymbolHit, SourceXrefHit, TagMembership } from "./types.js";

const DEFAULT_INCLUDE = ["app", "bootstrap", "config", "routes"];
const DEFAULT_EXCLUDE = ["vendor", "storage", "bootstrap/cache", "node_modules", "public"];
/** Cheap pre-filter so we only parse files that could hold a binding: a container call, an attribute, or a provider property. */
const BINDING_HINT = /\b(bind|bindIf|singleton|singletonIf|scoped|scopedIf|instance|when|extend|tag)\s*\(|#\[|\$(?:bindings|singletons)\b/;
/** Every PHP file can declare a type, so declarations only skip files with no declaration at all. */
const DECL_HINT = /^[ \t]*(?:#\[[^\n]*\][ \t]*)?(?:(?:final|abstract|readonly)[ \t]+)*(?:class|interface|trait|enum)[ \t]/m;
const BINDING_KINDS: EdgeKind[] = ["container", "contextual", "extension"];
const SERVICE_PROVIDER = "Illuminate\\Support\\ServiceProvider";
const CONTEXTUAL_ATTRIBUTE = "Illuminate\\Contracts\\Container\\ContextualAttribute";
/** PHP's own attributes, defined by the language: never contextual, so neither edges nor counted. */
const PHP_ATTRIBUTES = new Set(["sensitiveparameter", "override", "deprecated", "allowdynamicproperties", "returntypewillchange", "attribute", "nodiscard"]);

/** What a walk up a class's parents found: the target, no target, or a parent that isn't scanned. */
type Reach = { state: "yes" } | { state: "no" } | { state: "unknown"; missing: string };

/** A composer.json dependency on the framework or any of its components means Laravel. */
const isLaravelPackage = (name: string) => name === "laravel/framework" || name.startsWith("illuminate/");

/** One root as this adapter scans it. A root whose composer.json can't be read is kept with its error and not scanned. */
interface RootState {
  root: IndexRoot;
  include: string[];
  exclude: string[];
  psr4: Psr4Map;
  warnings: string[];
  error: string | null;
}

interface RootCounts {
  filesScanned: number;
  filesWithBindings: number;
  filesWithDeclarations: number;
}

/** A site the adapter could not turn into an edge, with what is missing. Surfaced in caveats and counted in stats. */
interface Unread {
  site: string;
  what: string;
  /** The named class the site is in, so a resolve of that class can name it; null when the site is in none. */
  scope: string | null;
}

interface Built {
  /** Container, contextual, and extension edges, in file order. */
  edges: ResolutionEdge[];
  declarationEdges: ResolutionEdge[];
  declarations: Declaration[];
  skipped: SkippedCall[];
  /** Edges whose abstract is runtime-computed, and the distinct call sites they came from. */
  computedEdges: ResolutionEdge[];
  computedSites: string[];
  counts: Map<string, RootCounts>;
  /** Per-root walk and read problems, added to that root's warnings. */
  walkWarnings: Map<string, string[]>;
  tags: TagMembership[];
  /** tag() calls naming a class or a tag with a computed expression. */
  computedTagCalls: Unread[];
  /** `$bindings`/`$singletons` on a class or trait that can't be shown to be, or not to be, a service provider. */
  undeterminedProperties: Unread[];
  /** Constructor-parameter attributes whose class can't be shown to be, or not to be, contextual. */
  undeterminedAttributes: Unread[];
  /**
   * Attributes on a method, function, or closure parameter that are contextual, or can't be shown not to
   * be. The container resolves them only when it calls that function, so they are not edges.
   */
  methodParamAttributes: Unread[];
  /** Attributes on a constructor of an anonymous class, a trait, an interface, or outside any type. */
  unownedAttributes: Unread[];
}

const inside = (abs: string, dir: string) => abs === dir || abs.startsWith(dir + sep);
const toPosix = (p: string) => p.split(sep).join("/");

class LaravelAdapter implements StackAdapter {
  readonly id = "laravel" as const;
  private cache: Built | null = null;
  /**
   * Group order: aliases first, then the main root that owns the index. Among aliases a child always
   * comes before the alias it sits in (deepest first), and siblings are in path order.
   */
  private readonly ordered: RootState[];

  constructor(private readonly states: RootState[]) {
    const aliases = states.filter((s) => s.root.kind === "alias").sort((a, b) => (a.root.path < b.root.path ? -1 : a.root.path > b.root.path ? 1 : 0));
    const parentOf = (s: RootState) =>
      aliases.filter((p) => p !== s && inside(s.root.path, p.root.path)).sort((a, b) => b.root.path.length - a.root.path.length)[0] ?? null;
    const ordered: RootState[] = [];
    const place = (node: RootState) => {
      for (const child of aliases.filter((c) => parentOf(c) === node)) place(child);
      ordered.push(node);
    };
    for (const top of aliases.filter((a) => parentOf(a) === null)) place(top);
    this.ordered = [...ordered, ...states.filter((s) => s.root.kind === "root")];
  }

  /** The innermost root containing an absolute path; the file is grouped under it and governed by its rules. */
  private ownerOf(abs: string): RootState | null {
    let best: RootState | null = null;
    for (const s of this.states) {
      if (inside(abs, s.root.path) && (!best || s.root.path.length > best.root.path.length)) best = s;
    }
    return best;
  }

  private fileRefs(fqcn: string): FileRef[] {
    const out: FileRef[] = [];
    const seen = new Set<string>();
    for (const s of this.ordered) {
      if (s.error) continue;
      for (const candidate of symbolToFiles(s.psr4, fqcn)) {
        const abs = join(s.root.path, candidate);
        if (seen.has(abs)) continue;
        seen.add(abs);
        const owner = this.ownerOf(abs) ?? s;
        out.push({ root: owner.root.path, path: toPosix(relative(owner.root.path, abs)), exists: existsSync(abs) });
      }
    }
    return out;
  }

  private build(): Built {
    if (this.cache) return this.cache;
    const edges: ResolutionEdge[] = [];
    const declarationEdges: ResolutionEdge[] = [];
    const declarations: Declaration[] = [];
    const skipped: SkippedCall[] = [];
    const counts = new Map<string, RootCounts>();
    const walkWarnings = new Map<string, string[]>();
    const extracted: Array<{ s: RootState; r: ExtractResult }> = [];

    for (const s of this.ordered) {
      const tally: RootCounts = { filesScanned: 0, filesWithBindings: 0, filesWithDeclarations: 0 };
      counts.set(s.root.path, tally);
      const warnings: string[] = [];
      walkWarnings.set(s.root.path, warnings);
      if (s.error) continue;

      const walk = walkFiles(s.root.path, s.include, s.exclude, ".php");
      if (walk.missingDirs.length) warnings.push(`include director${walk.missingDirs.length === 1 ? "y" : "ies"} not found: ${walk.missingDirs.join(", ")}`);
      // A root's own include/exclude contradiction is a config error; this is what the global or adapter default excludes rule out.
      if (walk.excludedDirs.length) warnings.push(`include director${walk.excludedDirs.length === 1 ? "y" : "ies"} matched by a global or default exclude, so not scanned: ${walk.excludedDirs.join(", ")}`);
      if (walk.unreadableDirs.length) warnings.push(`director${walk.unreadableDirs.length === 1 ? "y" : "ies"} could not be read: ${walk.unreadableDirs.join(", ")}`);
      const unreadable: string[] = [];

      for (const rel of walk.files) {
        const abs = join(s.root.path, rel);
        // A file inside a nested root belongs to that root: only its own walk, under its own rules, indexes it.
        if (this.ownerOf(abs) !== s) continue;
        tally.filesScanned++;
        let src: string;
        try {
          src = readFileSync(abs, "utf8");
        } catch {
          unreadable.push(rel);
          continue;
        }
        if (BINDING_HINT.test(src)) {
          tally.filesWithBindings++;
          const result = extractBindings(src, rel);
          extracted.push({ s, r: result });
          skipped.push(...result.skipped);
        }
        if (DECL_HINT.test(src)) {
          tally.filesWithDeclarations++;
          for (const d of extractDeclarations(src, rel)) {
            declarations.push(d);
            declarationEdges.push(...this.toDeclarationEdges(d, s));
          }
        }
      }
      if (unreadable.length) warnings.push(`${unreadable.length} PHP file(s) could not be read: ${unreadable.slice(0, 5).join(", ")}${unreadable.length > 5 ? ", …" : ""}`);
    }

    // Whether a class is a service provider, or an attribute is contextual, can depend on a class
    // declared in another file or root, so these are resolved once every declaration is known.
    const declIndex = new Map<string, Declaration[]>();
    for (const d of declarations) {
      const key = d.symbol.toLowerCase();
      declIndex.set(key, [...(declIndex.get(key) ?? []), d]);
    }
    const reaches = (name: string, isTarget: (n: string) => boolean, withInterfaces: boolean, seen = new Set<string>()): Reach => {
      if (isTarget(name)) return { state: "yes" };
      const key = name.toLowerCase();
      if (seen.has(key)) return { state: "no" };
      seen.add(key);
      const decls = declIndex.get(key);
      if (!decls) return { state: "unknown", missing: name };
      let unknown: Reach | null = null;
      for (const d of decls) {
        for (const parent of withInterfaces ? [...d.extends, ...d.implements] : d.extends) {
          const r = reaches(parent, isTarget, withInterfaces, seen);
          if (r.state === "yes") return r;
          if (r.state === "unknown") unknown ??= r;
        }
      }
      return unknown ?? { state: "no" };
    };
    const isProvider = (n: string) => n.toLowerCase() === SERVICE_PROVIDER.toLowerCase();
    const isContextual = (n: string) =>
      n.toLowerCase() === CONTEXTUAL_ATTRIBUTE.toLowerCase() || n.toLowerCase().startsWith(CONTAINER_ATTRIBUTES_NS.toLowerCase());

    const tags: TagMembership[] = [];
    const computedTagCalls: Unread[] = [];
    const undeterminedProperties: Unread[] = [];
    const undeterminedAttributes: Unread[] = [];
    const methodParamAttributes: Unread[] = [];
    const unownedAttributes: Unread[] = [];
    const tagged: Array<{ edge: ResolutionEdge; tag: string }> = [];
    const site = (s: RootState, file: string, line: number) => `${join(s.root.path, file)}:${line}`;

    for (const { s, r } of extracted) {
      for (const b of r.bindings) edges.push(this.toEdge(b, s));
      for (const p of r.properties) {
        const why = this.providerCheck(p, reaches, isProvider);
        if (why === null) for (const b of p.entries) edges.push(this.toEdge(b, s));
        else if (why !== "not a provider") undeterminedProperties.push({ site: site(s, p.file, p.line), what: `$${p.property} on ${p.owner}: ${why}`, scope: p.owner });
      }
      for (const c of r.contextual) {
        const edge = this.toContextualEdge(c, s);
        edges.push(edge);
        if (c.tag !== undefined) tagged.push({ edge, tag: c.tag });
      }
      for (const p of r.params) {
        this.paramEdges(p, reaches, isContextual, {
          edge: (c) => {
            const edge = this.toContextualEdge(c, s);
            edges.push(edge);
            if (c.tag !== undefined) tagged.push({ edge, tag: c.tag });
          },
          undetermined: (u, what) => undeterminedAttributes.push({ site: site(s, p.file, u.line), what, scope: p.scope }),
          methodParam: (u, what) => methodParamAttributes.push({ site: site(s, p.file, u.line), what, scope: p.scope }),
          unowned: (u, what) => unownedAttributes.push({ site: site(s, p.file, u.line), what, scope: p.scope }),
        });
      }
      for (const x of r.extensions) edges.push(this.toExtensionEdge(x, s));
      for (const t of r.tags) {
        for (const tag of t.tags) for (const member of t.members) tags.push({ tag, member, root: s.root.path, declaredIn: t.file, declaredLine: t.line });
        if (t.computed !== null) computedTagCalls.push({ site: site(s, t.file, t.line), what: t.computed, scope: null });
      }
    }

    // A consumer of a tag is linked to every scanned tag() call that puts something in it.
    for (const { edge, tag } of tagged) {
      const members = tags.filter((m) => m.tag === tag);
      edge.tagMembers = members;
      const said = members.length
        ? `given every service in the container tag '${tag}': ${members.length} member(s) from scanned tag() calls in tagMembers`
        : `given every service in the container tag '${tag}': no scanned tag() call puts anything in it`;
      edge.note = edge.note ? `${edge.note}; ${said}` : said;
    }

    const computedEdges = edges.filter((e) => e.computedAbstract === true);
    this.cache = {
      edges,
      declarationEdges,
      declarations,
      skipped,
      computedEdges,
      computedSites: [...new Set(computedEdges.map((e) => `${join(e.root, e.declaredIn)}:${e.declaredLine}`))],
      counts,
      walkWarnings,
      tags,
      computedTagCalls,
      undeterminedProperties,
      undeterminedAttributes,
      methodParamAttributes,
      unownedAttributes,
    };
    return this.cache;
  }

  /**
   * Null when the class declaring `$bindings`/`$singletons` extends Illuminate\Support\ServiceProvider,
   * directly or through scanned parents; "not a provider" when its scanned ancestry ends without it;
   * otherwise why it can't be told.
   */
  private providerCheck(p: PropertyBindings, reaches: (n: string, t: (n: string) => boolean, i: boolean) => Reach, isProvider: (n: string) => boolean): string | null {
    if (p.ownerKind !== "class") return `declared in ${p.ownerKind === "trait" ? "a trait" : `an ${p.ownerKind}`}, so which classes it reaches is not known`;
    const r = reaches(p.owner, isProvider, false);
    if (r.state === "yes") return null;
    if (r.state === "no") return "not a provider";
    return r.missing.toLowerCase() === p.owner.toLowerCase()
      ? "its class declaration was not found by the declaration scan"
      : `its parent ${r.missing} is not scanned, so whether it is a service provider is not known`;
  }

  /**
   * The contextual edge for one attributed constructor parameter. The container uses the first
   * contextual attribute on a parameter (Util::getContextualAttributeFromDependency), so later ones are
   * named in the edge's note rather than given edges of their own. A parameter whose declared type is not
   * a single class is recorded by name (`$name`, needsKind "variable"), as `needs('$name')` is. Contextual
   * attributes on any other function's parameters are counted, never edges.
   */
  private paramEdges(
    p: AttributedParam,
    reaches: (n: string, t: (n: string) => boolean, i: boolean) => Reach,
    isContextual: (n: string) => boolean,
    out: {
      edge: (c: ContextualBinding) => void;
      undetermined: (u: AttributedParam["attributes"][number], what: string) => void;
      methodParam: (u: AttributedParam["attributes"][number], what: string) => void;
      unowned: (u: AttributedParam["attributes"][number], what: string) => void;
    },
  ): void {
    const where = p.fn === "constructor" ? "" : ` of a ${p.fn}${p.scope ? ` in ${p.scope}` : ""}`;
    const contextual: AttributedParam["attributes"] = [];
    let undeterminedBefore = 0;
    for (const u of p.attributes) {
      if (u.fqcn !== null && PHP_ATTRIBUTES.has(u.fqcn.toLowerCase())) continue;
      let why: string;
      if (u.fqcn === null) why = "not a class name";
      else if (u.fqcn.toLowerCase().startsWith(CONTAINER_ATTRIBUTES_NS.toLowerCase())) {
        contextual.push(u);
        continue;
      } else {
        const r = reaches(u.fqcn, isContextual, true);
        if (r.state === "yes") {
          contextual.push(u);
          continue;
        }
        if (r.state === "no") continue;
        why = r.missing.toLowerCase() === u.fqcn.toLowerCase() ? `${u.fqcn} is not a scanned class` : `${u.fqcn} extends or implements ${r.missing}, which is not scanned`;
      }
      if (p.fn === "constructor") out.undetermined(u, `#[${u.written}] on ${p.name}: ${why}`);
      else out.methodParam(u, `#[${u.written}] on ${p.name}${where}, which could not be classified as contextual or not: ${why}`);
      if (contextual.length === 0) undeterminedBefore++;
    }
    if (p.fn !== "constructor") {
      for (const u of contextual) out.methodParam(u, `#[${u.written}] on ${p.name}${where}`);
      return;
    }
    const first = contextual[0];
    if (!first) return;
    if (p.owner === null || p.ownerKind !== "class") {
      out.unowned(first, `#[${first.written}] on ${p.name}, in the constructor of ${p.ownerKind === null ? "no type" : p.ownerKind === "anonymous class" ? "an anonymous class" : `${p.ownerKind} ${p.owner}`}`);
      return;
    }
    const needs = p.typeClass ?? p.name;
    const needsKind: ContextualBinding["needsKind"] = p.typeClass ? "class" : "variable";
    const notes: string[] = [];
    if (contextual.length > 1) notes.push(`the container uses only this first contextual attribute; also written: ${contextual.slice(1).map((u) => `#[${u.written}]`).join(", ")}`);
    if (undeterminedBefore > 0) notes.push(`${undeterminedBefore} attribute(s) before it on this parameter could not be classified; if one is contextual, the container uses that one instead`);
    const give = first.fqcn!.toLowerCase() === `${CONTAINER_ATTRIBUTES_NS}Give`.toLowerCase();
    const isTag = first.fqcn!.toLowerCase() === `${CONTAINER_ATTRIBUTES_NS}Tag`.toLowerCase();
    const arg = (name: string) => first.argList.find((a) => a.name === name) ?? first.argList.find((a) => a.name === null) ?? null;
    if (give) {
      const given = arg("class");
      if (given && given.class === null) notes.push(`the class given is not written as X::class: ${given.text}`);
      out.edge({
        context: p.owner, contextKind: "class", needs, needsKind,
        gives: given?.class ?? given?.string ?? null,
        givesKind: given?.class ? "class" : "unknown",
        method: "attribute-give", form: "attribute",
        ...(notes.length ? { note: notes.join("; ") } : {}),
        file: p.file, line: first.line,
      });
      return;
    }
    const tagArg = isTag ? arg("tag") : null;
    const tagName = tagArg?.string ?? undefined;
    if (isTag && tagName === undefined) notes.push(`the tag name is not a string literal: ${tagArg?.text ?? "(none)"}`);
    out.edge({
      context: p.owner, contextKind: "class", needs, needsKind,
      gives: first.written, givesKind: "attribute",
      method: "attribute-contextual", form: "attribute",
      ...(tagName !== undefined ? { tag: tagName } : {}),
      ...(notes.length ? { note: notes.join("; ") } : {}),
      file: p.file, line: first.line,
    });
  }

  private toEdge(b: Binding, s: RootState): ResolutionEdge {
    const notes: string[] = [];
    if (b.abstractKind === "computed") {
      notes.push(
        b.inferredFrom
          ? `abstract is computed at runtime; concrete recovered by expanding ${b.inferredFrom} iterated at this site`
          : "abstract is computed at runtime — this site may bind any number of abstracts; read the provider",
      );
    }
    if (b.concreteKind === "closure") notes.push("bound to a closure — concrete type is decided at runtime; read the provider");
    else if (b.concreteKind === "self") notes.push("self-bound (no separate implementation)");
    else if (b.concreteKind === "unknown" && b.concrete === null) notes.push("concrete side not statically determinable");
    if (b.note) notes.push(b.note);
    return {
      kind: "container",
      abstract: b.abstract,
      concrete: b.concrete,
      via: `container:${b.method}`,
      concreteFiles: b.concrete ? this.fileRefs(b.concrete) : [],
      root: s.root.path,
      declaredIn: b.file,
      declaredLine: b.line,
      lifetime: b.lifetime,
      ...(b.environments ? { environments: b.environments } : {}),
      ...(b.abstractKind === "computed" ? { computedAbstract: true } : {}),
      ...(b.inferredFrom ? { inferredFrom: b.inferredFrom } : {}),
      ...(notes.length ? { note: notes.join("; ") } : {}),
    };
  }

  /** `extend()` wraps what the container resolves for the abstract; the decorator is a closure. */
  private toExtensionEdge(x: ExtensionSite, s: RootState): ResolutionEdge {
    const notes = ["decorated by a closure — what it returns is decided at runtime; read the provider"];
    if (x.abstractKind === "computed") notes.unshift("abstract is computed at runtime — this site may extend any abstract; read the provider");
    return {
      kind: "extension",
      abstract: x.abstract,
      concrete: null,
      via: "container:extend",
      concreteFiles: [],
      root: s.root.path,
      declaredIn: x.file,
      declaredLine: x.line,
      ...(x.abstractKind === "computed" ? { computedAbstract: true } : {}),
      note: notes.join("; "),
    };
  }

  private toContextualEdge(c: ContextualBinding, s: RootState): ResolutionEdge {
    const notes: string[] = [`applies only while resolving ${c.context}`];
    if (c.needsKind === "variable") notes.push(`overrides the constructor parameter ${c.needs}, not a type`);
    if (c.givesKind === "closure") notes.push("given by a closure — value decided at runtime; read the provider");
    else if (c.givesKind === "tagged") { if (c.tag === undefined) notes.push("given every service in a container tag"); }
    else if (c.givesKind === "config") notes.push("given a config value");
    else if (c.givesKind === "attribute") notes.push(`given what the contextual attribute ${c.gives} resolves at runtime`);
    else if (c.gives === null) notes.push("given side not statically determinable");
    if (c.note) notes.push(c.note);
    return {
      kind: "contextual",
      abstract: c.needs,
      concrete: c.givesKind === "class" ? c.gives : null,
      via: c.form === "attribute" ? `container:${c.method}` : `container:when-needs-${c.method}`,
      concreteFiles: c.givesKind === "class" && c.gives ? this.fileRefs(c.gives) : [],
      root: s.root.path,
      declaredIn: c.file,
      declaredLine: c.line,
      context: c.context,
      ...(c.needsKind === "computed" ? { computedAbstract: true } : {}),
      note: notes.join("; "),
    };
  }

  /** One edge per declared parent/interface, so both directions are queryable. */
  private toDeclarationEdges(d: Declaration, s: RootState): ResolutionEdge[] {
    const out: ResolutionEdge[] = [];
    const push = (abstract: string, via: string) => {
      out.push({
        kind: "declaration",
        abstract,
        concrete: d.symbol,
        via,
        concreteFiles: [{ root: s.root.path, path: d.file, exists: true }],
        root: s.root.path,
        declaredIn: d.file,
        declaredLine: d.line,
        ...(d.isAbstract ? { note: `${d.symbol} is abstract — not instantiable itself` } : {}),
      });
    };
    for (const parent of d.extends) push(parent, `php:${d.kind === "interface" ? "interface-extends" : "extends"}`);
    for (const iface of d.implements) push(iface, "php:implements");
    return out;
  }

  resolveSymbol(name: string): SymbolHit {
    const fqcn = name.replace(/^\\+/, "");
    const built = this.build();
    const files = this.fileRefs(fqcn);
    const eq = (a: string | null) => a !== null && a.toLowerCase() === fqcn.toLowerCase();

    const container = built.edges.filter((e) => e.kind === "container");
    const contextual = built.edges.filter((e) => e.kind === "contextual");
    const implementedBy = container.filter((e) => eq(e.abstract));
    const implementsEdges = container.filter((e) => eq(e.concrete));
    const subtypes = built.declarationEdges.filter((e) => eq(e.abstract));
    const supertypes = built.declarationEdges.filter((e) => eq(e.concrete));
    const injections = contextual.filter((e) => eq(e.context ?? null));
    const injectedInto = contextual.filter((e) => eq(e.abstract) || eq(e.concrete));
    const extensions = built.edges.filter((e) => e.kind === "extension" && eq(e.abstract));
    const tags = built.tags.filter((t) => eq(t.member));

    return {
      symbol: fqcn,
      files,
      exists: files.some((f) => f.exists),
      implementedBy,
      implements: implementsEdges,
      subtypes,
      supertypes,
      injections,
      injectedInto,
      extensions,
      tags,
      caveats: this.caveatsFor(built, implementedBy.length === 0, fqcn),
    };
  }

  /**
   * The sites read but not turned into edges, one caveat per category. A resolve names the sites in the
   * class being resolved and gives the project-wide count; the table (symbol null) gets the counts only.
   */
  private unreadCaveats(built: Built, symbol: string | null): string[] {
    const out: string[] = [];
    const list = (items: Unread[]) => items.map((u) => `${u.what} (${u.site})`).join("; ");
    const categories: Array<[Unread[], string, string]> = [
      [built.undeterminedProperties, "undeterminedProviderProperties",
        "$bindings/$singletons propert(ies) were not read as bindings because whether their class is a service provider can't be told from the scanned code"],
      [built.undeterminedAttributes, "undeterminedParameterAttributes",
        `constructor-parameter attribute(s) could not be classified as contextual or not (not in ${CONTAINER_ATTRIBUTES_NS.slice(0, -1)} and not a scanned class implementing ${CONTEXTUAL_ATTRIBUTE}), so any contextual binding they make is missing`],
      [built.methodParamAttributes, "methodParameterAttributes",
        "contextual attribute(s), or ones that could not be classified, are on a method, function, or closure parameter; the container resolves them only when it calls that function, so no edge records them"],
      [built.unownedAttributes, "unownedConstructorAttributes",
        "contextual attribute(s) are on a constructor that does not belong to a named class, so no edge records them"],
    ];
    for (const [items, counter, said] of categories) {
      if (items.length === 0) continue;
      let text = `${items.length} ${said} in this project (counted as ${counter} in stackmap_indexes)`;
      if (symbol !== null) {
        const here = items.filter((u) => u.scope !== null && u.scope.toLowerCase() === symbol.toLowerCase());
        text += here.length ? `; in ${symbol}: ${list(here)}` : `; none of them is in ${symbol}`;
      }
      out.push(`${text}.`);
    }
    if (built.computedTagCalls.length > 0) {
      out.push(symbol === null
        ? `${built.computedTagCalls.length} tag() call(s) name a class or a tag with a computed expression, so tagMembers may be incomplete (counted as computedTagCalls in stackmap_indexes).`
        : `${built.computedTagCalls.length} tag() call(s) name a class or a tag with a computed expression, so tag membership may be incomplete: ${list(built.computedTagCalls)}.`);
    }
    return out;
  }

  /** Caveats that apply to the whole resolution table: project-wide counts of what was read but not turned into edges. */
  tableCaveats(): string[] {
    return this.unreadCaveats(this.build(), null);
  }

  /** Caveats that keep an empty result from being read as a negative answer. */
  private caveatsFor(built: Built, abstractSideEmpty: boolean, symbol: string): string[] {
    const out: string[] = [];
    if (built.computedSites.length > 0) {
      const sample = built.computedSites.slice(0, 3);
      out.push(
        `${built.computedSites.length} binding site(s) in this index compute their abstract at runtime ` +
          `(${built.computedEdges.length} edge(s)), so ` +
          `${abstractSideEmpty ? "an empty `implementedBy` is not proof that nothing binds this symbol" : "the abstract side may be incomplete"}. ` +
          `Sites: ${sample.join(", ")}${built.computedSites.length > sample.length ? ", …" : ""} — call stackmap_bindings and look for computedAbstract to list them all.`,
      );
    }
    if (built.skipped.length > 0) {
      out.push(
        `${built.skipped.length} call(s) named like a binding were skipped because their receiver is not the container ` +
          `(e.g. ${[...new Set(built.skipped.map((s) => s.receiver))].slice(0, 3).join(", ")}).`,
      );
    }
    out.push(...this.unreadCaveats(built, symbol));
    for (const s of this.ordered) {
      const label = s.root.kind === "root" ? `root ${s.root.path}` : `alias ${s.root.configured} (${s.root.path})`;
      if (s.error) {
        out.push(`${label} was not scanned: ${s.error}`);
        continue;
      }
      out.push(`In ${label}, only these directories were scanned: ${s.include.join(", ")}. Anything declared elsewhere is invisible here.`);
      for (const w of [...s.warnings, ...(built.walkWarnings.get(s.root.path) ?? [])]) out.push(`WARNING ${label}: ${w}`);
    }
    return out;
  }

  resolutionTable(kinds: EdgeKind[] = BINDING_KINDS): ResolutionEdge[] {
    const built = this.build();
    const wanted = new Set(kinds);
    const out: ResolutionEdge[] = built.edges.filter((e) => wanted.has(e.kind));
    if (wanted.has("declaration")) out.push(...built.declarationEdges);
    return out;
  }

  /**
   * Where a string or a number is written in this project's PHP, the source counterpart of an
   * instruction operand. Files are read per search rather than cached: the binding table is built from
   * the same files, and a search must see the code as it is now, not as it was when the table was built.
   */
  async findRefs(query: { constant?: string; string?: string; limit: number; context: number }): Promise<{ hits: SourceXrefHit[]; total: number; caveats: string[] }> {
    const hits: SourceXrefHit[] = [];
    const caveats: string[] = [];
    let total = 0;
    let heredocs = 0;
    let shellExec = 0;
    let interpolated = 0;
    let scanned = 0;
    const wanted = query.constant === undefined ? null : literalValue(query.constant.trim().replace(/^[+-]/, ""));
    if (query.constant !== undefined && wanted === null) {
      throw new Error(`stackmap_xref: "${query.constant}" is not a whole number; pass a decimal (416) or hex (0x1a0) constant.`);
    }
    const negative = query.constant?.trim().startsWith("-") ?? false;
    const needle = query.string?.toLowerCase();

    for (const s of this.ordered) {
      if (s.error) continue;
      const walk = walkFiles(s.root.path, s.include, s.exclude, ".php");
      for (const rel of walk.files) {
        const abs = join(s.root.path, rel);
        if (this.ownerOf(abs) !== s) continue;
        let src: string;
        try {
          src = readFileSync(abs, "utf8");
        } catch {
          caveats.push(`${toPosix(rel)} (${s.root.configured}) could not be read, so it was not searched.`);
          continue;
        }
        scanned++;
        const scan = scanLiterals(src);
        heredocs += scan.heredocs;
        shellExec += scan.shellExec;
        let lines: string[] | null = null;
        for (const lit of scan.literals) {
          let via: string | null = null;
          if (needle !== undefined && lit.kind === "string") {
            const value = lit.value.toLowerCase();
            if (value === needle) via = lit.interpolated ? "string literal (exact, interpolated)" : "string literal (exact)";
            else if (value.includes(needle)) via = lit.interpolated ? "string literal (contains, interpolated)" : "string literal (contains)";
            if (via && lit.interpolated) interpolated++;
          }
          if (wanted !== null && lit.kind === "number") {
            const value = literalValue(lit.value);
            if (value !== null && value === wanted) via = negative ? "number literal (the value negated in code)" : "number literal";
          }
          if (!via) continue;
          total++;
          if (hits.length >= query.limit) continue;
          lines ??= src.split("\n");
          const from = Math.max(1, lit.line - query.context);
          const to = Math.min(lines.length, lit.line + query.context);
          hits.push({
            root: s.root.configured,
            kind: lit.kind === "string" ? "string" : "constant",
            matched: lit.raw,
            value: lit.value,
            file: toPosix(rel),
            line: lit.line,
            column: lit.column,
            via,
            context: Array.from({ length: to - from + 1 }, (_, i) => ({ line: from + i, text: lines![from + i - 1] ?? "" })),
          });
        }
      }
    }
    caveats.push(`searched ${scanned} PHP file(s) in the directories this project scans; a value built at run time, or one outside them, is not among them.`);
    if (heredocs > 0) caveats.push(`${heredocs} heredoc/nowdoc block(s) were stepped over rather than searched.`);
    if (shellExec > 0) caveats.push(`${shellExec} backtick shell-exec string(s) were stepped over rather than searched.`);
    if (interpolated > 0) caveats.push(`${interpolated} hit(s) are in an interpolated double-quoted string, so the text at run time is not what is written.`);
    return { hits, total, caveats };
  }

  stats(): AdapterStats {
    const b = this.build();
    const container = b.edges.filter((e) => e.kind === "container");
    const contextual = b.edges.filter((e) => e.kind === "contextual");
    const roots: RootStats[] = this.ordered.map((s) => {
      const c = b.counts.get(s.root.path)!;
      return {
        kind: s.root.kind,
        configured: s.root.configured,
        path: s.root.path,
        include: s.include.join(", "),
        psr4Prefixes: s.psr4.prefixes.length,
        filesScanned: c.filesScanned,
        filesWithBindings: c.filesWithBindings,
        filesWithDeclarations: c.filesWithDeclarations,
        warnings: [...s.warnings, ...(b.walkWarnings.get(s.root.path) ?? [])],
        ...(s.error ? { error: s.error } : {}),
      };
    });
    return {
      adapter: this.id,
      roots,
      phpFilesScanned: roots.reduce((n, r) => n + r.filesScanned, 0),
      containerBindings: container.length,
      contextualBindings: contextual.length,
      extensions: b.edges.filter((e) => e.kind === "extension").length,
      tagMemberships: b.tags.length,
      computedTagCalls: b.computedTagCalls.length,
      distinctAbstracts: new Set(container.filter((e) => !e.computedAbstract).map((e) => e.abstract)).size,
      computedAbstractSites: b.computedSites.length,
      computedAbstractEdges: b.computedEdges.length,
      closureBindings: container.filter((e) => e.concrete === null).length,
      declarations: b.declarations.length,
      interfaces: b.declarations.filter((d) => d.kind === "interface").length,
      declarationEdges: b.declarationEdges.length,
      skippedNonContainerCalls: b.skipped.length,
      undeterminedProviderProperties: b.undeterminedProperties.length,
      undeterminedParameterAttributes: b.undeterminedAttributes.length,
      methodParameterAttributes: b.methodParamAttributes.length,
      unownedConstructorAttributes: b.unownedAttributes.length,
    };
  }
}

export const laravelFactory: AdapterFactory = {
  id: "laravel",

  detect(root: string): Detection {
    const composer = join(root, "composer.json");
    if (!existsSync(composer)) return { matched: false, notes: [] };
    let json: any;
    try {
      json = JSON.parse(readFileSync(composer, "utf8"));
    } catch (err) {
      return { matched: false, notes: [`${composer} can't be read as JSON (${(err as Error).message}), so it was treated as no manifest`] };
    }
    const deps = [...Object.keys(json?.require ?? {}), ...Object.keys(json?.["require-dev"] ?? {})];
    return { matched: deps.some(isLaravelPackage), notes: [] };
  },

  create(cfg: IndexConfig, roots: IndexRoot[], globalExclude: string[]): IndexedAdapter {
    const opts = cfg.options as { bindingPaths?: string[] };
    const projectInclude = cfg.include ?? opts.bindingPaths ?? DEFAULT_INCLUDE;
    const states: RootState[] = roots.map((root) => {
      const include = root.include ?? projectInclude;
      const exclude = [...new Set([...globalExclude, ...DEFAULT_EXCLUDE, ...(root.exclude ?? cfg.exclude ?? [])])];
      let read;
      try {
        read = readPsr4(root.path);
      } catch (err) {
        // A composer.json that exists but can't be read is an error for that root.
        if (root.kind === "root") throw new Error(`stackmap: index "${cfg.name}": ${(err as Error).message}`);
        return { root, include, exclude, psr4: { prefixes: [] }, warnings: [], error: (err as Error).message };
      }
      if (read.found) return { root, include, exclude, psr4: read.map, warnings: [], error: null };
      if (root.kind === "root") {
        throw new Error(`stackmap: index "${cfg.name}" uses the laravel adapter, but its root has no composer.json (${read.path}).`);
      }
      return {
        root, include, exclude, psr4: { prefixes: [] }, error: null,
        warnings: [`no composer.json (${read.path}): its files are indexed, but symbols can't be mapped to files through PSR-4 from this root`],
      };
    });
    const adapter = new LaravelAdapter(states);
    // Laravel answers symbol resolution only; the compiled-program capabilities are the Ghidra
    // adapter's, and a tool that needs one fails naming this adapter rather than returning nothing.
    // Laravel answers symbol resolution and literal search; functions and type layouts belong to a
    // compiled program, and a tool that needs one fails naming this adapter rather than returning nothing.
    // The Laravel adapter reads files per call and holds nothing open, so there is nothing to release.
    return { id: adapter.id, stats: () => adapter.stats(), resolve: adapter, functions: null, types: null, xref: { findRefs: (q) => adapter.findRefs(q) }, data: null, close: () => {} };
  },
};
