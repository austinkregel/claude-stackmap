import { parseUses, expandClass, type UseTable } from "./uses.js";
import type { Lifetime } from "../adapters/types.js";

export type ConcreteKind = "class" | "closure" | "self" | "unknown";
export type AbstractKind = "class" | "string" | "computed";

export interface Binding {
  /**
   * How the binding is written: a container method (bind, singleton, scoped, ...), a provider property
   * (bindings-property, singletons-property), or a class attribute (attribute-bind, attribute-bind-when,
   * attribute-singleton, attribute-scoped).
   */
  method: string;
  /**
   * Fully-qualified abstract, the literal string key when bound by name, or — when
   * `abstractKind` is "computed" — the expression as written in source.
   */
  abstract: string;
  abstractKind: AbstractKind;
  /** Fully-qualified concrete when statically determinable. */
  concrete: string | null;
  concreteKind: ConcreteKind;
  /**
   * Set when the concrete was recovered by expanding a class-const array iterated at this
   * site, e.g. "static::FILTERS". The edge is derived, not written literally at the call.
   */
  inferredFrom?: string;
  lifetime: Lifetime;
  /** `#[Bind(..., environments: ...)]`: each environment as written (a string's value, or the expression). */
  environments?: string[];
  /** Facts about the binding a reader needs that the fields don't carry. */
  note?: string;
  /** Repo-relative file the binding was declared in. */
  file: string;
  line: number;
}

export interface ContextualBinding {
  /** The class being resolved when this override applies (`when(...)`). */
  context: string;
  contextKind: "class" | "computed";
  /** The dependency being overridden: an FQCN, or a `$variable` for a primitive. */
  needs: string;
  needsKind: "class" | "variable" | "string" | "computed";
  /**
   * The concrete given, when statically determinable. For a contextual attribute other than
   * `#[Give]`, the attribute as written with its arguments, e.g. `Config('app.timezone')`.
   */
  gives: string | null;
  givesKind: ConcreteKind | "tagged" | "config" | "attribute";
  /** give, giveTagged, giveConfig (a when()->needs() chain), or attribute-give, attribute-contextual. */
  method: string;
  /** A `when()->needs()->give()` chain, or an attribute on a constructor parameter. */
  form: "chain" | "attribute";
  /** The container tag given, for giveTagged('x') and #[Tag('x')], when written as a literal. */
  tag?: string;
  note?: string;
  file: string;
  line: number;
}

/** `$this->app->extend(X, closure)`: decorates whatever the container resolves for X. */
export interface ExtensionSite {
  abstract: string;
  abstractKind: AbstractKind;
  file: string;
  line: number;
}

/** `$this->app->tag([A::class, B::class], 'reports')`. */
export interface TagCall {
  /** Literal members (a class or a binding name) and literal tag names. */
  members: string[];
  tags: string[];
  /** The call as written, when any member or tag name is computed; those parts are not in the lists above. */
  computed: string | null;
  file: string;
  line: number;
}

/**
 * `public $bindings = [...]` / `public $singletons = [...]` on a class. Whether the class is a service
 * provider needs the declarations of every root, so the adapter decides whether these are bindings.
 */
export interface PropertyBindings {
  /** The declaring class or trait, fully qualified. */
  owner: string;
  ownerKind: TypeKind;
  property: "bindings" | "singletons";
  entries: Binding[];
  file: string;
  line: number;
}

/** One attribute as written: `#[Name(args)]`. */
export interface AttributeUse {
  /** Fully qualified through the file's `use` statements and namespace; null when the text isn't a name. */
  fqcn: string | null;
  /** The attribute as written, arguments included. */
  written: string;
  /** The argument text between the parentheses, or null when there are none. */
  args: string | null;
  /** Each argument: its name when passed by name, the text, and what it is when a literal. */
  argList: AttributeArg[];
  line: number;
}

export interface AttributeArg {
  name: string | null;
  text: string;
  /** Fully qualified, when the argument is `X::class`. */
  class: string | null;
  /** The value, when the argument is a quoted string. */
  string: string | null;
}

export type TypeKind = "class" | "interface" | "trait" | "enum" | "anonymous class";

/**
 * A function parameter that carries at least one attribute: a constructor's, a method's, a function's,
 * or a closure's. Whether an attribute is contextual can need a class declared in another file or root,
 * so the adapter classifies them.
 */
export interface AttributedParam {
  /** What the parameter belongs to. Only a constructor's attributes become edges. */
  fn: "constructor" | "method" | "function" | "closure";
  /** The type whose body holds the function; null for an anonymous class or outside any type. */
  owner: string | null;
  ownerKind: TypeKind | null;
  /** The innermost named type containing the parameter, for scoping caveats to a class; null outside any. */
  scope: string | null;
  name: string;
  /** The declared type as written, "" when untyped. */
  typeText: string;
  /**
   * The class the container would resolve for this parameter (a single named, non-builtin type,
   * nullable allowed, `self`/`parent` resolved), or null when the declared type is not one.
   */
  typeClass: string | null;
  attributes: AttributeUse[];
  file: string;
  line: number;
}

/** A call whose method name looks like a binding but whose receiver is not the container. Reported, never dropped. */
export interface SkippedCall {
  receiver: string;
  method: string;
  file: string;
  line: number;
}

export interface ExtractResult {
  bindings: Binding[];
  contextual: ContextualBinding[];
  skipped: SkippedCall[];
  extensions: ExtensionSite[];
  tags: TagCall[];
  properties: PropertyBindings[];
  params: AttributedParam[];
}

const BIND_RE = /(?<![A-Za-z0-9_$])(bind|bindIf|singleton|singletonIf|scoped|scopedIf|instance)\s*\(/g;
const WHEN_RE = /(?<![A-Za-z0-9_$])when\s*\(/g;
const EXTEND_RE = /(?<![A-Za-z0-9_$])extend\s*\(/g;
const TAG_RE = /(?<![A-Za-z0-9_$])tag\s*\(/g;

/** `instance()` shares the one object it is given, so it is a singleton. */
const METHOD_LIFETIME: Record<string, Lifetime> = {
  bind: "bind", bindIf: "bind",
  singleton: "singleton", singletonIf: "singleton",
  scoped: "scoped", scopedIf: "scoped",
  instance: "singleton",
};

/** Laravel's container attributes live here; only these names are the framework's. */
export const CONTAINER_ATTRIBUTES_NS = "Illuminate\\Container\\Attributes\\";

/** Receiver forms that are the service container. A whitelist: the receiver, not the method name, decides a container call. */
const CONTAINER_RECEIVER_RE =
  /(?:^|[^A-Za-z0-9_$\\])((?:\$this->app|\$this->container|\$app|\$container|app\(\)|App|Container::getInstance\(\))\s*(?:->|::)\s*)$/;
/** Any receiver at all, used to tell "not the container" from "not a method call". */
const ANY_RECEIVER_RE = /([A-Za-z0-9_$\\]+(?:\s*\([^()]*\))?|\)|\])\s*(?:->|::)\s*$/;

/** Capture the argument text of a call whose `(` sits at `openIdx`. Returns null if unbalanced. */
function captureArgs(src: string, openIdx: number): { args: string; end: number } | null {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) return { args: src.slice(openIdx + 1, i), end: i };
    }
  }
  return null;
}

/** The [start, end) ranges of the comma-separated parts at nesting depth 0 and outside quotes, trimmed, empty parts left out. */
function topLevelRanges(args: string): Array<[number, number]> {
  const raw: Array<[number, number]> = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < args.length; i++) {
    const ch = args[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === "," && depth === 0) { raw.push([start, i]); start = i + 1; }
  }
  raw.push([start, args.length]);
  const out: Array<[number, number]> = [];
  for (let [a, b] of raw) {
    while (a < b && /\s/.test(args[a]!)) a++;
    while (b > a && /\s/.test(args[b - 1]!)) b--;
    if (b > a) out.push([a, b]);
  }
  return out;
}

/** Split on commas that sit at nesting depth 0 and outside quotes. */
function splitTopLevel(args: string): string[] {
  return topLevelRanges(args).map(([a, b]) => args.slice(a, b));
}

const CLASS_CONST_RE = /^([A-Za-z0-9_\\]+)::class$/;
const STRING_RE = /^(['"])(.*)\1$/s;
const VARIABLE_RE = /^\$[A-Za-z_][A-Za-z0-9_]*$/;

/** Collapse an expression to one readable line for reporting. */
function expr(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function classify(arg: string, table: UseTable): { value: string | null; kind: ConcreteKind | "string" } {
  const cls = CLASS_CONST_RE.exec(arg);
  if (cls) return { value: expandClass(table, cls[1]!), kind: "class" };
  const str = STRING_RE.exec(arg);
  if (str) {
    const inner = str[2]!;
    // A quoted FQCN is still a class reference in practice.
    if (/^\\?[A-Za-z_][A-Za-z0-9_]*(\\[A-Za-z_][A-Za-z0-9_]*)+$/.test(inner)) {
      return { value: inner.replace(/^\\/, ""), kind: "class" };
    }
    return { value: inner, kind: "string" };
  }
  if (/^(static\s+)?function\s*\(|^fn\s*\(|^\[/.test(arg)) return { value: null, kind: "closure" };
  return { value: null, kind: "unknown" };
}

/** Line-number lookup over precomputed line starts. */
function lineIndex(source: string) {
  const starts: number[] = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === "\n") starts.push(i + 1);
  return (off: number) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= off) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  };
}

/** Classify the receiver sitting immediately before `idx`. */
function receiverAt(source: string, idx: number): { container: boolean; text: string } {
  const before = source.slice(Math.max(0, idx - 96), idx);
  const container = CONTAINER_RECEIVER_RE.exec(before);
  if (container) return { container: true, text: expr(container[1]!, 40) };
  const any = ANY_RECEIVER_RE.exec(before);
  return { container: false, text: any ? expr(any[0]!, 40) : "" };
}

/** Skip whitespace and a `->name(` link in a fluent chain. Returns the captured args. */
function chainCall(source: string, from: number, names: string[]): { name: string; args: string; end: number } | null {
  const re = new RegExp(`^\\s*->\\s*(${names.join("|")})\\s*\\(`);
  const m = re.exec(source.slice(from, from + 200));
  if (!m) return null;
  const openIdx = from + m[0]!.length - 1;
  const captured = captureArgs(source, openIdx);
  if (!captured) return null;
  return { name: m[1]!, args: captured.args, end: captured.end };
}

const CONST_ARRAY_RE = (name: string) =>
  new RegExp(`(?:^|[^A-Za-z0-9_])const\\s+${name}\\s*=\\s*\\[`, "m");

/**
 * Resolve a class-const array declared in the same file to its `key => value` element pairs.
 * Static evaluation of a literal const only — no interpretation of anything runtime-decided.
 */
function constArrayPairs(source: string, ref: string): Array<{ key: string | null; value: string }> | null {
  const name = /^(?:static|self|static::|self::)?::?([A-Z][A-Za-z0-9_]*)$/.exec(ref.trim())?.[1]
    ?? /^([A-Z][A-Za-z0-9_]*)$/.exec(ref.trim())?.[1];
  if (!name) return null;
  const decl = CONST_ARRAY_RE(name).exec(source);
  if (!decl) return null;
  const openIdx = decl.index + decl[0]!.length - 1;
  const captured = captureArgs(source, openIdx);
  if (!captured) return null;
  return splitTopLevel(captured.args).map((element) => {
    const arrow = splitArrow(element);
    return arrow ? { key: arrow[0], value: arrow[1] } : { key: null, value: element };
  });
}

/** Split `key => value` at the top-level `=>`, if there is one. */
function splitArrow(element: string): [string, string] | null {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < element.length - 1; i++) {
    const ch = element[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (depth === 0 && ch === "=" && element[i + 1] === ">") {
      return [element.slice(0, i).trim(), element.slice(i + 2).trim()];
    }
  }
  return null;
}

interface Loop {
  /** The iterated expression as written, e.g. "static::FILTERS". */
  subject: string;
  keyVar: string | null;
  valueVar: string;
}

const FOREACH_RE = /foreach\s*\(\s*([^)]*?)\s+as\s+(\$[A-Za-z_][A-Za-z0-9_]*)\s*(?:=>\s*(\$[A-Za-z_][A-Za-z0-9_]*)\s*)?\)/g;

/** The innermost `foreach` header preceding `idx`, if any. */
function enclosingLoop(source: string, idx: number): Loop | null {
  let best: Loop | null = null;
  FOREACH_RE.lastIndex = 0;
  for (const m of source.matchAll(FOREACH_RE)) {
    if (m.index! >= idx) break;
    best = m[3]
      ? { subject: m[1]!.trim(), keyVar: m[2]!, valueVar: m[3]! }
      : { subject: m[1]!.trim(), keyVar: null, valueVar: m[2]! };
  }
  return best;
}

/** Extract container bindings, contextual bindings, and skipped lookalikes from one PHP file. */
export function extractBindings(source: string, relFile: string): ExtractResult {
  const table = parseUses(source);
  const lineAt = lineIndex(source);
  const bindings: Binding[] = [];
  const contextual: ContextualBinding[] = [];
  const skipped: SkippedCall[] = [];

  BIND_RE.lastIndex = 0;
  for (const m of source.matchAll(BIND_RE)) {
    const method = m[1]!;
    const line = lineAt(m.index!);
    const receiver = receiverAt(source, m.index!);
    if (!receiver.container) {
      // Another receiver is reported as skipped; no receiver means a declaration or bare call.
      if (receiver.text) skipped.push({ receiver: receiver.text, method, file: relFile, line });
      continue;
    }
    const openIdx = m.index! + m[0]!.length - 1;
    const captured = captureArgs(source, openIdx);
    if (!captured) continue;
    const parts = splitTopLevel(captured.args);
    if (parts.length === 0) continue;

    const abs = classify(parts[0]!, table);
    const con = parts.length > 1 ? classify(parts[1]!, table) : null;

    if (abs.value !== null) {
      if (!con) {
        bindings.push({
          method, abstract: abs.value, abstractKind: abs.kind === "string" ? "string" : "class",
          concrete: abs.kind === "class" ? abs.value : null,
          concreteKind: abs.kind === "class" ? "self" : "unknown",
          lifetime: METHOD_LIFETIME[method]!,
          file: relFile, line,
        });
      } else {
        bindings.push({
          method, abstract: abs.value, abstractKind: abs.kind === "string" ? "string" : "class",
          concrete: con.kind === "class" ? con.value : null,
          concreteKind: con.kind === "string" ? "unknown" : (con.kind as ConcreteKind),
          lifetime: METHOD_LIFETIME[method]!,
          file: relFile, line,
        });
      }
      continue;
    }

    // The abstract is computed: report the site, never drop it.
    const expanded = expandLoopSite(source, table, parts, m.index!, method, relFile, line);
    if (expanded.length > 0) { bindings.push(...expanded); continue; }
    bindings.push({
      method, abstract: expr(parts[0]!), abstractKind: "computed",
      concrete: con && con.kind === "class" ? con.value : null,
      concreteKind: con ? (con.kind === "string" ? "unknown" : (con.kind as ConcreteKind)) : "unknown",
      lifetime: METHOD_LIFETIME[method]!,
      file: relFile, line,
    });
  }

  WHEN_RE.lastIndex = 0;
  for (const m of source.matchAll(WHEN_RE)) {
    const line = lineAt(m.index!);
    if (!receiverAt(source, m.index!).container) continue;
    const openIdx = m.index! + m[0]!.length - 1;
    const whenArgs = captureArgs(source, openIdx);
    if (!whenArgs) continue;
    const needs = chainCall(source, whenArgs.end + 1, ["needs"]);
    if (!needs) continue;
    const give = chainCall(source, needs.end + 1, ["give", "giveTagged", "giveConfig"]);

    // `when([A::class, B::class])` applies the same override to several classes.
    const raw = whenArgs.args.trim();
    const contexts = raw.startsWith("[")
      ? splitTopLevel(raw.slice(1, -1))
      : splitTopLevel(raw);
    const needsArg = needs.args.trim();
    const needsClass = classify(needsArg, table);
    const needsInner = STRING_RE.exec(needsArg)?.[2] ?? needsArg;
    const needsKind: ContextualBinding["needsKind"] =
      VARIABLE_RE.test(needsInner) ? "variable"
        : needsClass.kind === "class" ? "class"
          : needsClass.kind === "string" ? "string" : "computed";

    for (const ctx of contexts) {
      const ctxClass = classify(ctx, table);
      const gives = give ? classify(give.args.trim(), table) : null;
      const givesKind: ContextualBinding["givesKind"] = !give
        ? "unknown"
        : give.name === "giveTagged" ? "tagged"
          : give.name === "giveConfig" ? "config"
            : gives!.kind === "string" ? "unknown" : (gives!.kind as ConcreteKind);
      const givenText = give && gives!.kind === "class" ? gives!.value : give ? STRING_RE.exec(give.args.trim())?.[2] ?? null : null;
      contextual.push({
        context: ctxClass.kind === "class" && ctxClass.value ? ctxClass.value : expr(ctx),
        contextKind: ctxClass.kind === "class" ? "class" : "computed",
        needs: needsKind === "variable" ? needsInner : (needsClass.value ?? expr(needsArg)),
        needsKind,
        gives: givenText,
        givesKind,
        method: give?.name ?? "give",
        form: "chain",
        ...(give?.name === "giveTagged" && givenText !== null ? { tag: givenText } : {}),
        ...(give?.name === "giveTagged" && givenText === null ? { note: `the tag name is computed: ${expr(give.args)}` } : {}),
        file: relFile, line,
      });
    }
  }

  const extensions: ExtensionSite[] = [];
  EXTEND_RE.lastIndex = 0;
  for (const m of source.matchAll(EXTEND_RE)) {
    const line = lineAt(m.index!);
    const receiver = receiverAt(source, m.index!);
    if (!receiver.container) {
      if (receiver.text) skipped.push({ receiver: receiver.text, method: "extend", file: relFile, line });
      continue;
    }
    const captured = captureArgs(source, m.index! + m[0]!.length - 1);
    if (!captured) continue;
    const parts = splitTopLevel(captured.args);
    if (parts.length === 0) continue;
    const abs = classify(parts[0]!, table);
    if (abs.value !== null) {
      extensions.push({ abstract: abs.value, abstractKind: abs.kind === "string" ? "string" : "class", file: relFile, line });
    } else {
      extensions.push({ abstract: expr(parts[0]!), abstractKind: "computed", file: relFile, line });
    }
  }

  const tags: TagCall[] = [];
  TAG_RE.lastIndex = 0;
  for (const m of source.matchAll(TAG_RE)) {
    const line = lineAt(m.index!);
    const receiver = receiverAt(source, m.index!);
    if (!receiver.container) {
      if (receiver.text) skipped.push({ receiver: receiver.text, method: "tag", file: relFile, line });
      continue;
    }
    const captured = captureArgs(source, m.index! + m[0]!.length - 1);
    if (!captured) continue;
    tags.push(tagCall(splitTopLevel(captured.args), table, `tag(${captured.args})`, relFile, line));
  }

  const mask = codeMask(source);
  const bodies = typeBodies(mask, table);
  bindings.push(...attributeBindings(source, mask, table, lineAt, relFile));
  const properties = providerProperties(source, mask, table, bodies, lineAt, relFile);
  const params = attributedParams(source, mask, table, bodies, lineAt, relFile);

  return { bindings, contextual, skipped, extensions, tags, properties, params };
}

/** The elements of an array literal written `[...]` or `array(...)`, or null when the text is not one. */
function arrayElements(text: string): string[] | null {
  const t = text.trim();
  const open = t.startsWith("[") ? 0 : /^array\s*\(/i.test(t) ? t.indexOf("(") : -1;
  if (open < 0) return null;
  const captured = captureArgs(t, open);
  if (!captured || captured.end !== t.length - 1) return null;
  return splitTopLevel(captured.args);
}

/** `tag($abstracts, $tags)`: one abstract or an array of them, then one array of tags or any number of tag arguments. */
function tagCall(parts: string[], table: UseTable, written: string, relFile: string, line: number): TagCall {
  const members: string[] = [];
  const tagNames: string[] = [];
  let computed = parts.length < 2;
  if (parts.length >= 1) {
    for (const el of arrayElements(parts[0]!) ?? [parts[0]!]) {
      const c = classify(el, table);
      if ((c.kind === "class" || c.kind === "string") && c.value !== null) members.push(c.value);
      else computed = true;
    }
  }
  const tagArgs = parts.length === 2 ? (arrayElements(parts[1]!) ?? [parts[1]!]) : parts.slice(1);
  for (const el of tagArgs) {
    const str = STRING_RE.exec(el.trim());
    if (str) tagNames.push(str[2]!);
    else computed = true;
  }
  return { members, tags: tagNames, computed: computed ? expr(written) : null, file: relFile, line };
}

/**
 * The source with every comment, string body, and heredoc/nowdoc body replaced by spaces (newlines and
 * quote characters kept), so offsets match the source and structure can be found without being fooled
 * by a brace or a keyword in a comment or a string. `#[` starts an attribute, not a comment.
 */
export function codeMask(source: string): string {
  const out = source.split("");
  const blank = (from: number, to: number) => {
    for (let j = from; j < to && j < out.length; j++) if (out[j] !== "\n" && out[j] !== "\r") out[j] = " ";
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if ((c === "/" && source[i + 1] === "/") || (c === "#" && source[i + 1] !== "[")) {
      let j = i;
      while (j < source.length && source[j] !== "\n") j++;
      blank(i, j);
      i = j - 1;
      continue;
    }
    if (c === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      blank(i, stop);
      i = stop - 1;
      continue;
    }
    if (c === "<" && source.startsWith("<<<", i)) {
      const header = /^<<<[ \t]*(['"]?)([A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)\1\r?\n/.exec(source.slice(i));
      if (header) {
        const bodyStart = i + header[0].length;
        const end = new RegExp(`^[ \\t]*${header[2]!}\\b`, "m").exec(source.slice(bodyStart));
        const stop = end ? bodyStart + end.index + end[0].length : source.length;
        blank(bodyStart, stop);
        i = stop - 1;
        continue;
      }
    }
    if (c === "'" || c === '"' || c === "`") {
      let j = i + 1;
      for (; j < source.length; j++) {
        if (source[j] === "\\" && c !== "`") { j++; continue; }
        if (source[j] === c) break;
      }
      blank(i + 1, j);
      i = j;
      continue;
    }
  }
  return out.join("");
}

/** A type's body: the declaration and the range between its braces. */
interface TypeBody {
  /** Fully-qualified name; null for an anonymous class. */
  name: string | null;
  kind: TypeKind;
  /** The parent named by `extends`, fully qualified (classes only). */
  parent: string | null;
  open: number;
  close: number;
}

const TYPE_DECL_RE = /(?<![A-Za-z0-9_$\\>:])(?:(?:final|abstract|readonly)\s+)*(class|interface|trait|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/g;
const ANON_CLASS_RE = /(?<![A-Za-z0-9_$\\>:])new\s+(?:readonly\s+)?class\b/g;

/** The index of the `}` closing the `{` at `open`, counted in the mask; -1 when it never closes. */
function closingBrace(mask: string, open: number): number {
  let depth = 0;
  for (let i = open; i < mask.length; i++) {
    if (mask[i] === "{") depth++;
    else if (mask[i] === "}" && --depth === 0) return i;
  }
  return -1;
}

/** Every named and anonymous type body in a file, found in the mask. */
function typeBodies(mask: string, table: UseTable): TypeBody[] {
  const out: TypeBody[] = [];
  const add = (name: string | null, kind: TypeKind, from: number) => {
    const open = mask.indexOf("{", from);
    if (open < 0) return;
    const header = mask.slice(from, open);
    const parent = kind === "class" ? /\bextends\s+([A-Za-z0-9_\\]+)/.exec(header)?.[1] ?? null : null;
    const close = closingBrace(mask, open);
    out.push({ name, kind, parent: parent ? expandClass(table, parent) : null, open, close: close < 0 ? mask.length : close });
  };
  TYPE_DECL_RE.lastIndex = 0;
  for (const m of mask.matchAll(TYPE_DECL_RE)) {
    if (/\bnew\s+(?:readonly\s+)?$/.test(mask.slice(Math.max(0, m.index! - 20), m.index!))) continue;
    if (m[2] === "extends" || m[2] === "implements") continue;
    const short = m[2]!;
    add(table.namespace ? `${table.namespace}\\${short}` : short, m[1]! as TypeKind, m.index! + m[0]!.length);
  }
  ANON_CLASS_RE.lastIndex = 0;
  for (const m of mask.matchAll(ANON_CLASS_RE)) add(null, "anonymous class", m.index! + m[0]!.length);
  return out;
}

/** The innermost type body containing `offset`. */
function enclosingBody(bodies: TypeBody[], offset: number): TypeBody | null {
  let best: TypeBody | null = null;
  for (const b of bodies) if (b.open < offset && offset < b.close && (!best || b.open > best.open)) best = b;
  return best;
}

const ATTR_NAME_RE = /^(\\?[A-Za-z_][A-Za-z0-9_]*(?:\\[A-Za-z_][A-Za-z0-9_]*)*)\s*/;

/**
 * The run of attribute groups starting at `from` (whitespace before each allowed), in the order
 * written. `end` is the first offset after the run.
 */
function attributeRun(
  source: string, mask: string, table: UseTable, lineAt: (off: number) => number, from: number,
): { uses: AttributeUse[]; end: number } {
  const uses: AttributeUse[] = [];
  let pos = from;
  for (;;) {
    const lead = /^\s*#\[/.exec(mask.slice(pos, pos + 400));
    if (!lead) break;
    const bracket = pos + lead[0].length - 1;
    const group = captureArgs(mask, bracket);
    if (!group) break;
    const base = bracket + 1;
    for (const [a, b] of topLevelRanges(group.args)) {
      const maskText = group.args.slice(a, b);
      const written = source.slice(base + a, base + b);
      const name = ATTR_NAME_RE.exec(maskText);
      let args: string | null = null;
      if (name && maskText[name[0].length] === "(") {
        const call = captureArgs(maskText, name[0].length);
        if (call) args = written.slice(name[0].length + 1, call.end);
      }
      const { positional, named } = callArgs(args);
      const argList: AttributeArg[] = [
        ...positional.map((text) => ({ name: null, text })),
        ...[...named].map(([n, text]) => ({ name: n, text })),
      ].map((arg) => {
        const cls = CLASS_CONST_RE.exec(arg.text);
        return { ...arg, class: cls ? expandClass(table, cls[1]!) : null, string: STRING_RE.exec(arg.text)?.[2] ?? null };
      });
      uses.push({ fqcn: name ? expandClass(table, name[1]!) : null, written: expr(written), args, argList, line: lineAt(base + a) });
    }
    pos = group.end + 1;
  }
  return { uses, end: pos };
}

/** Arguments split into positional ones and `name: value` ones. */
function callArgs(args: string | null): { positional: string[]; named: Map<string, string> } {
  const positional: string[] = [];
  const named = new Map<string, string>();
  for (const part of args === null ? [] : splitTopLevel(args)) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*:(?!:)\s*([\s\S]*)$/.exec(part);
    if (m) named.set(m[1]!, m[2]!.trim());
    else positional.push(part);
  }
  return { positional, named };
}

const DECL_AFTER_ATTRS_RE = /^\s*(?:(?:final|abstract|readonly)\s+)*(class|interface|trait|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/;

/**
 * Container edges written as class attributes: `#[Bind]` and `#[BindWhen]` on an abstract, with
 * `#[Singleton]` or `#[Scoped]` on the same declaration deciding the lifetime, and a class carrying
 * only `#[Singleton]` or `#[Scoped]` as a self-binding with that lifetime.
 */
function attributeBindings(
  source: string, mask: string, table: UseTable, lineAt: (off: number) => number, relFile: string,
): Binding[] {
  const out: Binding[] = [];
  const is = (u: AttributeUse, short: string) => u.fqcn?.toLowerCase() === `${CONTAINER_ATTRIBUTES_NS}${short}`.toLowerCase();
  let from = 0;
  for (;;) {
    const at = mask.indexOf("#[", from);
    if (at < 0) break;
    const run = attributeRun(source, mask, table, lineAt, at);
    from = Math.max(run.end, at + 2);
    const decl = DECL_AFTER_ATTRS_RE.exec(mask.slice(run.end, run.end + 400));
    if (!decl || run.uses.length === 0) continue;
    const symbol = table.namespace ? `${table.namespace}\\${decl[2]!}` : decl[2]!;
    const singleton = run.uses.find((u) => is(u, "Singleton"));
    const scoped = run.uses.find((u) => is(u, "Scoped"));
    // Container::getScopedTyped checks #[Singleton] first, so it wins when both are written.
    const lifetime: Lifetime = singleton ? "singleton" : scoped ? "scoped" : "bind";
    const both = singleton && scoped ? "also carries #[Scoped], which the container ignores when #[Singleton] is present" : null;
    const binds = run.uses.filter((u) => is(u, "Bind") || is(u, "BindWhen"));
    for (const u of binds) {
      const when = is(u, "BindWhen");
      const { positional, named } = callArgs(u.args);
      const concreteArg = named.get("concrete") ?? positional[0];
      const con = concreteArg !== undefined ? classify(concreteArg, table) : null;
      const notes: string[] = [];
      if (when) notes.push("applies only while its condition closure returns true; the condition is decided at runtime");
      let environments: string[] | undefined;
      const envArg = when ? undefined : (named.get("environments") ?? positional[1]);
      if (envArg !== undefined) {
        const elements = arrayElements(envArg) ?? [envArg];
        environments = elements.map((el) => STRING_RE.exec(el.trim())?.[2] ?? expr(el));
        const computedEnv = elements.filter((el) => !STRING_RE.test(el.trim()));
        if (computedEnv.length) notes.push(`environments not written as strings, kept as written: ${computedEnv.map((e) => expr(e)).join(", ")}`);
      }
      if (both) notes.push(both);
      out.push({
        method: when ? "attribute-bind-when" : "attribute-bind",
        abstract: symbol,
        abstractKind: "class",
        concrete: con && con.kind === "class" ? con.value : null,
        concreteKind: con ? (con.kind === "string" ? "unknown" : (con.kind as ConcreteKind)) : "unknown",
        lifetime,
        ...(environments ? { environments } : {}),
        ...(notes.length ? { note: notes.join("; ") } : {}),
        file: relFile,
        line: u.line,
      });
    }
    if (binds.length === 0 && (singleton || scoped)) {
      const notes: string[] = [];
      if (both) notes.push(both);
      if (decl[1] !== "class") notes.push(`on its own, the container applies #[Singleton]/#[Scoped] only to a class it builds, not to ${decl[1] === "interface" ? "an" : "a"} ${decl[1]}`);
      out.push({
        method: singleton ? "attribute-singleton" : "attribute-scoped",
        abstract: symbol,
        abstractKind: "class",
        concrete: symbol,
        concreteKind: "self",
        lifetime,
        ...(notes.length ? { note: notes.join("; ") } : {}),
        file: relFile,
        line: (singleton ?? scoped)!.line,
      });
    }
  }
  return out;
}

const PROPERTY_RE =
  /(?<![A-Za-z0-9_$])((?:(?:public|protected|private|var|readonly)\s+)+)(?:(?!static\b)\??[A-Za-z_\\][A-Za-z0-9_\\]*\s+)?\$(bindings|singletons)\s*=\s*(\[|array\s*\()/g;

/**
 * `public $bindings = [...]` and `public $singletons = [...]` declared in a class or trait body.
 * Application::register reads them from outside the provider, so only a public property is one.
 */
function providerProperties(
  source: string, mask: string, table: UseTable, bodies: TypeBody[], lineAt: (off: number) => number, relFile: string,
): PropertyBindings[] {
  const out: PropertyBindings[] = [];
  PROPERTY_RE.lastIndex = 0;
  for (const m of mask.matchAll(PROPERTY_RE)) {
    if (!/\b(?:public|var)\b/.test(m[1]!)) continue;
    const body = enclosingBody(bodies, m.index!);
    if (!body || body.name === null) continue;
    const property = m[2]! as "bindings" | "singletons";
    const open = m.index! + m[0]!.length - 1;
    const captured = captureArgs(mask, open);
    if (!captured) continue;
    const base = open + 1;
    const method = `${property}-property`;
    const lifetime: Lifetime = property === "singletons" ? "singleton" : "bind";
    const entries: Binding[] = [];
    for (const [a, b] of topLevelRanges(captured.args)) {
      const text = source.slice(base + a, base + b);
      const line = lineAt(base + a);
      const arrow = splitArrow(text);
      const key = arrow ? classify(arrow[0], table) : null;
      const value = classify(arrow ? arrow[1] : text, table);
      if (arrow && CLASS_CONST_RE.test(arrow[0]) && CLASS_CONST_RE.test(arrow[1])) {
        entries.push({ method, abstract: key!.value!, abstractKind: "class", concrete: value.value, concreteKind: "class", lifetime, file: relFile, line });
        continue;
      }
      // Application::register gives a $singletons list entry its value as the key, so it binds to itself.
      if (!arrow && property === "singletons" && CLASS_CONST_RE.test(text)) {
        entries.push({ method, abstract: value.value!, abstractKind: "class", concrete: value.value, concreteKind: "self", lifetime, file: relFile, line });
        continue;
      }
      // Not a literal `Abstract::class => Concrete::class` pair: reported with its source text.
      entries.push({
        method,
        abstract: expr(arrow ? arrow[0] : text),
        abstractKind: "computed",
        concrete: arrow && value.kind === "class" ? value.value : null,
        concreteKind: !arrow ? "unknown" : value.kind === "string" ? "unknown" : (value.kind as ConcreteKind),
        lifetime,
        note: !arrow && property === "bindings" && CLASS_CONST_RE.test(text)
          ? `a $bindings list entry is bound under its integer key, not as itself (Application::register calls bind($key, $value) as written): ${expr(text)}`
          : `the ${property} entry is not a literal Abstract::class => Concrete::class pair: ${expr(text)}`,
        file: relFile,
        line,
      });
    }
    out.push({ owner: body.name, ownerKind: body.kind, property, entries, file: relFile, line: lineAt(m.index!) });
  }
  return out;
}

const BUILTIN_TYPES = new Set(["int", "float", "string", "bool", "array", "iterable", "callable", "object", "mixed", "void", "null", "false", "true", "never", "static"]);
const PARAM_RE = /^\s*(?:(?:public|protected|private)(?:\(set\))?\s+|readonly\s+|final\s+)*([\s\S]*?)\s*&?\s*(?:\.\.\.\s*)?(\$[A-Za-z_][A-Za-z0-9_]*)/;
/** `function name(`, `function (`, and `fn (`; a method call named `function` or `fn` is not one. */
const FUNCTION_RE = /(?<![A-Za-z0-9_$>:\\])(function|fn)\s*(?:&\s*)?([A-Za-z_][A-Za-z0-9_]*)?\s*\(/g;

/** The class Container::resolveDependencies would build for a declared type, as Util::getParameterClassName decides it. */
function parameterClass(typeText: string, body: TypeBody | null, table: UseTable): string | null {
  let t = typeText.replace(/\s+/g, "");
  if (t.startsWith("?")) t = t.slice(1);
  if (!t || /[|&()]/.test(t) || BUILTIN_TYPES.has(t.toLowerCase())) return null;
  if (t.toLowerCase() === "self") return body?.name ?? null;
  if (t.toLowerCase() === "parent") return body?.parent ?? null;
  return expandClass(table, t);
}

/** Every function parameter that carries an attribute, with what the function is and the type it sits in. */
function attributedParams(
  source: string, mask: string, table: UseTable, bodies: TypeBody[], lineAt: (off: number) => number, relFile: string,
): AttributedParam[] {
  const out: AttributedParam[] = [];
  FUNCTION_RE.lastIndex = 0;
  for (const m of mask.matchAll(FUNCTION_RE)) {
    const name = m[2] ?? null;
    if (m[1] === "fn" && name !== null) continue;
    const open = m.index! + m[0]!.length - 1;
    const captured = captureArgs(mask, open);
    if (!captured) continue;
    const body = enclosingBody(bodies, m.index!);
    const named = enclosingBody(bodies.filter((x) => x.name !== null), m.index!);
    const fn: AttributedParam["fn"] = name === null ? "closure"
      : name.toLowerCase() === "__construct" ? "constructor"
        : body ? "method" : "function";
    const base = open + 1;
    for (const [a, b] of topLevelRanges(captured.args)) {
      const run = attributeRun(source, mask, table, lineAt, base + a);
      if (run.uses.length === 0) continue;
      const rest = PARAM_RE.exec(mask.slice(run.end, base + b));
      const typeText = rest ? rest[1]!.trim() : "";
      out.push({
        fn,
        owner: body?.name ?? null,
        ownerKind: body?.kind ?? null,
        scope: named?.name ?? null,
        name: rest?.[2] ?? expr(source.slice(run.end, base + b)),
        typeText,
        typeClass: parameterClass(typeText, body, table),
        attributes: run.uses,
        file: relFile,
        line: run.uses[0]!.line,
      });
    }
  }
  return out;
}

/**
 * Recover the concretes bound by a `foreach` over a class-const array, e.g.
 * `foreach (static::FILTERS as $key => $class) { $this->app->singleton(f($key), $class); }`.
 * Only a literal const declared in the same file is expanded; each derived edge carries `inferredFrom`.
 */
function expandLoopSite(
  source: string,
  table: UseTable,
  parts: string[],
  idx: number,
  method: string,
  relFile: string,
  line: number,
): Binding[] {
  const concreteArg = parts[1]?.trim();
  if (!concreteArg || !VARIABLE_RE.test(concreteArg)) return [];
  const loop = enclosingLoop(source, idx);
  if (!loop || loop.valueVar !== concreteArg) return [];
  const pairs = constArrayPairs(source, loop.subject);
  if (!pairs || pairs.length === 0) return [];

  const out: Binding[] = [];
  for (const pair of pairs) {
    const concrete = classify(pair.value, table);
    if (concrete.kind !== "class" || !concrete.value) continue;
    const abstractExpr = loop.keyVar && pair.key
      ? parts[0]!.split(loop.keyVar).join(pair.key)
      : parts[0]!;
    out.push({
      method,
      abstract: expr(abstractExpr),
      abstractKind: "computed",
      concrete: concrete.value,
      concreteKind: "class",
      inferredFrom: loop.subject,
      lifetime: METHOD_LIFETIME[method]!,
      file: relFile, line,
    });
  }
  return out;
}
