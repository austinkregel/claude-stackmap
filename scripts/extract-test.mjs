#!/usr/bin/env node
/**
 * Suite for the PHP extractors and the Laravel adapter wiring, using inline fixtures.
 */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { extractBindings } = await import(pathToFileURL(join(root, "dist/php/bindings.js")).href);
const { extractDeclarations } = await import(pathToFileURL(join(root, "dist/php/declarations.js")).href);
const { laravelFactory } = await import(pathToFileURL(join(root, "dist/adapters/laravel.js")).href);
const { scanLiterals, literalValue } = await import(pathToFileURL(join(root, "dist/php/literals.js")).href);

let failed = 0;
const check = (label, cond, detail = "") => {
  if (!cond) failed++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : `  <- ${detail}`}`);
};
const php = (body) => `<?php\nnamespace App\\Providers;\n\n${body}\n`;

console.log("-- receiver must be the container --");
{
  const src = php(`
use Illuminate\\Support\\Facades\\Route;
use App\\Contracts\\FooContract;
use App\\Services\\FooService;

class RouteServiceProvider
{
    public function boot(): void
    {
        Route::bind('report', [$svc, 'reportConfigurationModel']);
        Route::bind('insight', [$svc, 'make']);
        Route::bind('deletedClient', function ($id) { return 1; });
        $this->app->bind(FooContract::class, FooService::class);
    }
}`);
  const r = extractBindings(src, "app/Providers/RouteServiceProvider.php");
  check("Route::bind is not a container binding", r.bindings.length === 1, `got ${r.bindings.length}`);
  check("the real container bind survives", r.bindings[0]?.abstract === "App\\Contracts\\FooContract", r.bindings[0]?.abstract);
  check("no route placeholder leaked in as an abstract",
    !r.bindings.some((b) => ["report", "insight", "deletedClient"].includes(b.abstract)));
  check("skipped calls are reported, not dropped silently", r.skipped.length === 3, `got ${r.skipped.length}`);
  check("skipped call names its receiver", r.skipped[0]?.receiver.includes("Route::"), r.skipped[0]?.receiver);
}
{
  // A method *declaration* reaches the same names and must not become a binding or a skip.
  const src = php(`
class Container
{
    public function bind($abstract, $concrete = null) {}
    public function singleton($abstract, $concrete = null) {}
}`);
  const r = extractBindings(src, "app/Container.php");
  check("a bind() declaration is not a binding", r.bindings.length === 0, JSON.stringify(r.bindings));
  check("a bind() declaration is not reported as skipped", r.skipped.length === 0, JSON.stringify(r.skipped));
}
{
  const src = php(`class P { public function r() { $router->bind('x', Y::class); } }`);
  const r = extractBindings(src, "app/P.php");
  check("$router->bind is skipped with its receiver", r.bindings.length === 0 && r.skipped[0]?.receiver.includes("router"),
    JSON.stringify(r));
}
{
  const src = php(`use App\\C; use App\\S;\nclass P { public function r() { app()->singleton(C::class, S::class); App::bind(C::class, S::class); } }`);
  const r = extractBindings(src, "app/P.php");
  check("app() and the App facade are container receivers", r.bindings.length === 2, JSON.stringify(r.bindings));
}

console.log("\n-- a computed abstract must never be dropped silently --");
{
  const src = php(`
use App\\Contracts\\Models\\HasComparatorsContract;
use App\\Filters\\InventoryFilter;

class InventoryServiceProvider
{
    public const FILTERS = [
        HasComparatorsContract::COMPARATOR_EQUAL => InventoryFilter\\EqualFilter::class,
        HasComparatorsContract::COMPARATOR_LIKE => InventoryFilter\\LikeFilter::class,
        HasComparatorsContract::COMPARATOR_IN => InventoryFilter\\InFilter::class,
    ];

    public function register(): void
    {
        foreach (static::FILTERS as $key => $class) {
            $this->app->singleton(self::getAppKey($key), $class);
        }
    }
}`);
  const r = extractBindings(src, "app/Providers/InventoryServiceProvider.php");
  const singletonLine = src.split("\n").findIndex((l) => l.includes("->singleton(")) + 1;
  check("the iterated const is expanded to one edge per entry", r.bindings.length === 3, `got ${r.bindings.length}`);
  check("concretes are recovered and fully qualified",
    r.bindings[0]?.concrete === "App\\Filters\\InventoryFilter\\EqualFilter", r.bindings[0]?.concrete);
  check("the loop key is substituted into the abstract expression",
    r.bindings[0]?.abstract === "self::getAppKey(HasComparatorsContract::COMPARATOR_EQUAL)", r.bindings[0]?.abstract);
  check("expanded edges are marked computed, not resolvable names",
    r.bindings.every((b) => b.abstractKind === "computed"));
  check("expanded edges say what they were derived from",
    r.bindings.every((b) => b.inferredFrom === "static::FILTERS"), r.bindings[0]?.inferredFrom);
  check("every expanded edge points at the one real call site",
    r.bindings.every((b) => b.line === singletonLine), `${r.bindings[0]?.line} != ${singletonLine}`);
}
{
  // No expandable loop: the site must still be visible as a computed-abstract binding.
  const src = php(`class P { public function r() { $this->app->singleton($this->keyFor('a'), Svc::class); } }`);
  const r = extractBindings(src, "app/P.php");
  check("an unexpandable computed abstract is still emitted", r.bindings.length === 1, JSON.stringify(r.bindings));
  check("it carries the expression as written", r.bindings[0]?.abstract === "$this->keyFor('a')", r.bindings[0]?.abstract);
  check("it is flagged computed", r.bindings[0]?.abstractKind === "computed", r.bindings[0]?.abstractKind);
}
{
  const src = php(`class P { public function r() { foreach (static::MISSING as $k => $c) { $this->app->bind(f($k), $c); } } }`);
  const r = extractBindings(src, "app/P.php");
  check("an unresolvable const is not invented", r.bindings.length === 1 && r.bindings[0].inferredFrom === undefined,
    JSON.stringify(r.bindings));
}

console.log("\n-- contextual when()->needs()->give() --");
{
  const src = php(`
use App\\Services\\KeywordGeneratorService;
use App\\Validators\\DiFillableOnly;
use App\\Sync\\NkwSynchronizer;
use App\\Sync\\PeSynchronizer;
use Illuminate\\Contracts\\Filesystem\\Filesystem;
use App\\Repositories\\CampaignRepository;
use App\\Contracts\\Repositories\\CampaignRepositoryContract;

class P
{
    public function register(): void
    {
        $this->app->when(KeywordGeneratorService::class)->needs('$app')->give(function () { return 1; });

        $this->app->when(DiFillableOnly::class)->needs('$diAgencyId')
            ->give(function (): int { return 2; });

        $this->app
            ->when(NkwSynchronizer::class)
            ->needs(Filesystem::class)
            ->give(fn () => Storage::disk('negative-keywords'));

        $this->app->when([NkwSynchronizer::class, PeSynchronizer::class])
            ->needs(CampaignRepositoryContract::class)
            ->give(CampaignRepository::class);

        $this->app->when(P::class)->needs('$tagged')->giveTagged('reports');
        $this->app->when(P::class)->needs('$cfg')->giveConfig('agency.id');
    }
}`);
  const r = extractBindings(src, "app/Providers/P.php");
  check("every chain form is captured, array form fanned out", r.contextual.length === 7, `got ${r.contextual.length}`);
  const first = r.contextual[0];
  check("context is the class being resolved", first?.context === "App\\Services\\KeywordGeneratorService", first?.context);
  check("a primitive parameter is kept as a variable", first?.needs === "$app" && first?.needsKind === "variable",
    `${first?.needs}/${first?.needsKind}`);
  check("a closure give is not guessed at", first?.gives === null && first?.givesKind === "closure", first?.givesKind);
  check("a chain split across lines is captured",
    r.contextual.some((c) => c.context === "App\\Validators\\DiFillableOnly" && c.needs === "$diAgencyId"));
  check("a multi-line $this->app chain is captured",
    r.contextual.some((c) => c.context === "App\\Sync\\NkwSynchronizer" && c.needs === "Illuminate\\Contracts\\Filesystem\\Filesystem"));
  check("when([A, B]) yields one edge per context",
    r.contextual.filter((c) => c.needs === "App\\Contracts\\Repositories\\CampaignRepositoryContract").length === 2);
  check("a class-typed give is resolved",
    r.contextual.find((c) => c.gives === "App\\Repositories\\CampaignRepository")?.givesKind === "class");
  check("giveTagged and giveConfig are distinguished",
    r.contextual.some((c) => c.givesKind === "tagged") && r.contextual.some((c) => c.givesKind === "config"));
}
{
  // Collection/query-builder ->when() is the common lookalike: not the container, no needs().
  const src = php(`class C { public function h() { return $query->when($flag, fn ($q) => $q->where('a', 1)); } }`);
  const r = extractBindings(src, "app/C.php");
  check("$query->when() is not a contextual binding", r.contextual.length === 0, JSON.stringify(r.contextual));
}

console.log("\n-- PHP declarations --");
{
  const src = `<?php
namespace App\\Filters\\InventoryFilter;

use App\\Contracts\\Models\\HasComparatorsContract;
use App\\Contracts\\Models\\Inventory\\FilterableContract as Filterable;

/**
 * A docblock mentioning class FakeClass extends FakeParent must not be parsed.
 */
abstract class FilterAbstract implements HasComparatorsContract, Filterable
{
    public const NAME = self::class;
}

final class EqualFilter extends FilterAbstract
{
}

interface ChainedContract extends HasComparatorsContract, Filterable {}

enum Comparator: string implements HasComparatorsContract
{
    case Equal = 'eq';
}

trait Shared {}
`;
  const d = extractDeclarations(src, "app/Filters/InventoryFilter/FilterAbstract.php");
  const by = (n) => d.find((x) => x.symbol === `App\\Filters\\InventoryFilter\\${n}`);
  check("all five declarations found, docblock prose ignored", d.length === 5, `got ${d.length}: ${d.map((x) => x.symbol).join(",")}`);
  check("implements list is expanded through use aliases",
    JSON.stringify(by("FilterAbstract")?.implements) ===
      JSON.stringify(["App\\Contracts\\Models\\HasComparatorsContract", "App\\Contracts\\Models\\Inventory\\FilterableContract"]),
    JSON.stringify(by("FilterAbstract")?.implements));
  check("abstract is recorded", by("FilterAbstract")?.isAbstract === true);
  check("extends is captured on a final class",
    JSON.stringify(by("EqualFilter")?.extends) === JSON.stringify(["App\\Filters\\InventoryFilter\\FilterAbstract"]),
    JSON.stringify(by("EqualFilter")?.extends));
  check("EqualFilter is not marked abstract", by("EqualFilter")?.isAbstract === false);
  check("an interface can extend several", by("ChainedContract")?.extends.length === 2, JSON.stringify(by("ChainedContract")?.extends));
  check("an enum backing type is not a parent",
    by("Comparator")?.extends.length === 0 && by("Comparator")?.implements.length === 1,
    JSON.stringify(by("Comparator")));
  check("kinds are distinguished",
    by("Comparator")?.kind === "enum" && by("Shared")?.kind === "trait" && by("ChainedContract")?.kind === "interface");
  check("self::class in a const body is not a declaration", !d.some((x) => x.symbol.endsWith("\\class")));
}
{
  const d = extractDeclarations("<?php\nnamespace App;\n#[Bind(Impl::class, environments: ['local'])] #[Scoped] abstract class X {}\n$f = Foo::class;\n", "app/X.php");
  check("attribute groups on a declaration's own line are stepped over, a ::class inside them is not a declaration",
    d.length === 1 && d[0].symbol === "App\\X" && d[0].isAbstract === true && d[0].line === 3, JSON.stringify(d));
}

console.log("\n-- adapter: buckets stay separate and empties carry caveats --");
{
  const repo = mkdtempSync(join(tmpdir(), "stackmap-laravel-"));
  try {
    writeFileSync(join(repo, "artisan"), "#!/usr/bin/env php\n");
    writeFileSync(join(repo, "composer.json"), JSON.stringify({ autoload: { "psr-4": { "App\\": "app/" } } }));
    mkdirSync(join(repo, "app", "Providers"), { recursive: true });
    mkdirSync(join(repo, "app", "Filters"), { recursive: true });
    writeFileSync(join(repo, "app", "Filters", "FilterAbstract.php"),
      `<?php\nnamespace App\\Filters;\nuse App\\Contracts\\HasComparators;\nabstract class FilterAbstract implements HasComparators {}\n`);
    writeFileSync(join(repo, "app", "Filters", "EqualFilter.php"),
      `<?php\nnamespace App\\Filters;\nclass EqualFilter extends FilterAbstract {}\n`);
    writeFileSync(join(repo, "app", "Providers", "AppServiceProvider.php"), `<?php
namespace App\\Providers;

use App\\Filters;
use App\\Contracts\\HasComparators;
use App\\Services\\Thing;

class AppServiceProvider
{
    public const FILTERS = [HasComparators::EQ => Filters\\EqualFilter::class];

    public function register(): void
    {
        foreach (static::FILTERS as $key => $class) {
            $this->app->singleton(self::getAppKey($key), $class);
        }
        $this->app->when(Thing::class)->needs('$size')->give(fn () => 10);
        Route::bind('report', [$s, 'm']);
    }
}
`);
    const indexed = laravelFactory.create(
      { name: "t", root: repo, adapter: "laravel", options: {}, enabled: true, aliases: [] },
      [{ kind: "root", configured: repo, path: realpathSync(repo), include: null, exclude: null }],
      [],
    );
    const adapter = indexed.resolve;
    const stats = indexed.stats();
    check("declaration edges are counted separately from bindings",
      stats.containerBindings === 1 && stats.contextualBindings === 1 && stats.declarationEdges === 2,
      JSON.stringify(stats));
    check("skipped non-container calls are surfaced in stats", stats.skippedNonContainerCalls === 1, `${stats.skippedNonContainerCalls}`);
    check("computed sites are counted as sites, not edges",
      stats.computedAbstractSites === 1 && stats.computedAbstractEdges === 1,
      `${stats.computedAbstractSites}/${stats.computedAbstractEdges}`);

    const eq = adapter.resolveSymbol("App\\Filters\\EqualFilter");
    check("a singleton bound through a computed key is reported on the concrete side",
      eq.implements.length === 1 && eq.implements[0].inferredFrom === "static::FILTERS", JSON.stringify(eq.implements));
    check("extends shows up as a supertype",
      eq.supertypes.length === 1 && eq.supertypes[0].abstract === "App\\Filters\\FilterAbstract", JSON.stringify(eq.supertypes));
    check("declaration edges never leak into implementedBy", eq.implementedBy.length === 0, JSON.stringify(eq.implementedBy));

    const hc = adapter.resolveSymbol("App\\Contracts\\HasComparators");
    check("an interface with no binding still reports its implementors",
      hc.subtypes.length === 1 && hc.subtypes[0].concrete === "App\\Filters\\FilterAbstract", JSON.stringify(hc.subtypes));
    check("an empty implementedBy comes with a caveat, so it cannot read as a negative",
      hc.implementedBy.length === 0 && hc.caveats.some((c) => c.includes("not proof")), JSON.stringify(hc.caveats));
    check("a symbol that resolves to no file is still honest about it",
      hc.exists === false && hc.files.length === 1 && hc.files[0].path === "app/Contracts/HasComparators.php" && hc.files[0].exists === false && hc.files[0].root === realpathSync(repo),
      JSON.stringify(hc.files));

    const thing = adapter.resolveSymbol("App\\Services\\Thing");
    check("injections answer 'what gets injected into X'",
      thing.injections.length === 1 && thing.injections[0].abstract === "$size", JSON.stringify(thing.injections));
    check("the same edge is reachable from the dependency side",
      adapter.resolveSymbol("$size").injectedInto.length === 0 ||
      adapter.resolutionTable(["contextual"]).length === 1);
    check("resolutionTable defaults to the binding table only",
      adapter.resolutionTable().every((e) => e.kind !== "declaration"));
    check("declaration edges are reachable on request",
      adapter.resolutionTable(["declaration"]).length === 2);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

console.log("\n-- adapter: a project with several roots --");
{
  const base = realpathSync(mkdtempSync(join(tmpdir(), "stackmap-roots-")));
  const put = (rel, text) => {
    mkdirSync(dirname(join(base, rel)), { recursive: true });
    writeFileSync(join(base, rel), text);
  };
  const LARAVEL = JSON.stringify({ require: { "laravel/framework": "^13.0" }, autoload: { "psr-4": { "App\\": "app/" } } });
  const root = (kind, rel, include = null, exclude = null) => ({ kind, configured: rel, path: join(base, rel), include, exclude });
  const make = (roots, cfgExtra = {}) =>
    laravelFactory.create({ name: "multi", root: roots[0].path, adapter: "laravel", options: {}, enabled: true, aliases: [], ...cfgExtra }, roots, []);
  try {
    // main: an App providing a binding to a contract that lives in a package root.
    put("main/composer.json", LARAVEL);
    put("main/app/Providers/AppServiceProvider.php", `<?php
namespace App\\Providers;
use Pkg\\Contract;
use Pkg\\Impl;
class AppServiceProvider { public function register(): void { $this->app->bind(Contract::class, Impl::class); $this->app->singleton($this->key(), Impl::class); } }
`);
    put("main/app/Shared.php", "<?php\nnamespace App;\nclass Shared extends Base {}\n");
    put("main/bootstrap/app.php", "<?php\nnamespace App;\nclass BootstrapApp extends Base {}\n");
    put("main/bootstrap/cache/services.php", "<?php\nnamespace App;\nclass CachedServices extends Base {}\n");
    put("main/config/app.php", "<?php\nnamespace App;\nclass ConfigThing extends Base {}\n");
    put("main/routes/web.php", "<?php\nnamespace App;\nclass RoutesThing extends Base {}\n");
    // pkg: a sibling root with its own composer.json and PSR-4 map.
    put("pkg/composer.json", JSON.stringify({ autoload: { "psr-4": { "Pkg\\": "src/", "App\\": "src/app/" } } }));
    put("pkg/src/Contract.php", "<?php\nnamespace Pkg;\ninterface Contract {}\n");
    put("pkg/src/Impl.php", "<?php\nnamespace Pkg;\nclass Impl implements Contract {}\n");
    put("pkg/src/app/Shared.php", "<?php\nnamespace App;\nclass Shared {}\n");
    put("pkg/src/Providers/PkgProvider.php", "<?php\nnamespace Pkg\\Providers;\nclass PkgProvider { public function register(): void { $this->app->singleton($this->key(), Impl::class); } }\n");
    // bare: a root with PHP files but no composer.json.
    put("bare/src/Loose.php", "<?php\nnamespace Loose;\nclass Loose {}\n");

    const two = make([root("root", "main"), root("alias", "pkg", ["src"])]);
    const contract = two.resolve.resolveSymbol("Pkg\\Contract");
    check("a symbol mapped by an alias's PSR-4 resolves to a file in that alias",
      contract.exists && contract.files.length === 1 && contract.files[0].root === join(base, "pkg") && contract.files[0].path === "src/Contract.php",
      JSON.stringify(contract.files));
    check("a binding declared in the main root to a contract in the alias is found",
      contract.implementedBy.length === 1 && contract.implementedBy[0].root === join(base, "main") && contract.implementedBy[0].declaredIn === "app/Providers/AppServiceProvider.php",
      JSON.stringify(contract.implementedBy));
    check("…with the concrete's file in the alias",
      contract.implementedBy[0]?.concreteFiles?.[0]?.root === join(base, "pkg") && contract.implementedBy[0].concreteFiles[0].exists === true,
      JSON.stringify(contract.implementedBy[0]?.concreteFiles));
    const shared = two.resolve.resolveSymbol("App\\Shared");
    check("a class present in two roots reports both files", shared.files.length === 2 && shared.files.every((f) => f.exists) && new Set(shared.files.map((f) => f.root)).size === 2, JSON.stringify(shared.files));
    const s2 = two.stats();
    check("the same relative computed site in two roots counts as two sites", s2.computedAbstractSites === 2, `${s2.computedAbstractSites}`);
    check("stats report each root, aliases first then the main root", s2.roots.map((r) => r.configured).join() === "pkg,main" && s2.roots[0].psr4Prefixes === 2, JSON.stringify(s2.roots));

    const main = s2.roots.find((r) => r.configured === "main");
    const mainDecls = two.resolve.resolutionTable(["declaration"]).filter((e) => e.root === join(base, "main")).map((e) => e.declaredIn).sort();
    check("the default include scans app/, bootstrap/, config/ and routes/",
      mainDecls.join() === "app/Shared.php,bootstrap/app.php,config/app.php,routes/web.php", JSON.stringify(mainDecls));
    check("…but not bootstrap/cache", main.filesScanned === 5 && !mainDecls.some((f) => f.startsWith("bootstrap/cache")), JSON.stringify(main));

    const withBare = make([root("root", "main"), root("alias", "bare", ["src"])]);
    const bare = withBare.stats().roots.find((r) => r.configured === "bare");
    check("an alias with no composer.json is still indexed", bare.filesScanned === 1, JSON.stringify(bare));
    check("…with a loud warning in stats", bare.warnings.some((w) => /no composer\.json/.test(w)), JSON.stringify(bare.warnings));
    check("…and in every result's caveats", withBare.resolve.resolveSymbol("Loose\\Loose").caveats.some((c) => /^WARNING alias bare .*no composer\.json/.test(c)), JSON.stringify(withBare.resolve.resolveSymbol("Loose\\Loose").caveats));

    put("broken/composer.json", "{not json");
    put("broken/src/X.php", "<?php\nclass X {}\n");
    const withBroken = make([root("root", "main"), root("alias", "broken", ["src"])]);
    const broken = withBroken.stats().roots.find((r) => r.configured === "broken");
    check("an alias whose composer.json can't be read is an error for that root and not scanned", /can't be read as JSON/.test(broken.error ?? "") && broken.filesScanned === 0, JSON.stringify(broken));
    check("…reported in caveats while the other roots still answer",
      withBroken.resolve.resolveSymbol("Pkg\\Contract").caveats.some((c) => /alias broken .* was not scanned: .*can't be read as JSON/.test(c)) && withBroken.stats().roots.find((r) => r.configured === "main").filesScanned === 5,
      JSON.stringify(withBroken.resolve.resolveSymbol("Pkg\\Contract").caveats));

    // A child root nested inside the main root, with rules that disagree with the parent's.
    // The user's example: the parent includes packages/, the child excludes tests/.
    put("nest/composer.json", LARAVEL);
    put("nest/packages/foo/src/Bar.php", "<?php\nnamespace Foo;\nclass Bar extends Base {}\n");
    put("nest/packages/foo/src/tests/Inner.php", "<?php\nnamespace Foo;\nclass Inner extends Base {}\n");
    put("nest/packages/foo/tests/FooTest.php", "<?php\nnamespace Foo;\nclass FooTest extends Base {}\n");
    put("nest/packages/foo/lib/Other.php", "<?php\nnamespace Foo;\nclass Other extends Base {}\n");
    put("nest/packages/zed/Zed.php", "<?php\nnamespace Zed;\nclass Zed extends Base {}\n");
    const nested = make(
      [root("root", "nest"), root("alias", "nest/packages/foo", ["src", "lib"], ["tests"])],
      { include: ["packages"] },
    );
    const nstats = nested.stats();
    const child = nstats.roots.find((r) => r.configured === "nest/packages/foo");
    const parent = nstats.roots.find((r) => r.configured === "nest");
    const edges = nested.resolve.resolutionTable(["declaration"]).map((e) => `${e.root === join(base, "nest") ? "parent" : e.root === join(base, "nest/packages/foo") ? "child" : e.root}:${e.declaredIn}`).sort();
    check("a file under a child root is grouped under the child, with a path relative to it",
      edges.includes("child:src/Bar.php") && !edges.some((e) => e.startsWith("parent:packages/foo/")), JSON.stringify(edges));
    check("a parent file outside the child stays with the parent", edges.includes("parent:packages/zed/Zed.php"), JSON.stringify(edges));
    check("the child's exclude wins: files the parent reaches under excluded names aren't indexed",
      !edges.some((e) => /FooTest|Inner/.test(e)), JSON.stringify(edges));
    check("…while the child's own include still indexes its other files", edges.includes("child:lib/Other.php") && edges.length === 3, JSON.stringify(edges));
    check("each file is scanned once", child.filesScanned === 2 && parent.filesScanned === 1 && nstats.phpFilesScanned === 3, JSON.stringify(nstats.roots));
    put("vend/composer.json", LARAVEL);
    put("vend/vendor/lib/Lib.php", "<?php\nclass Lib extends Base {}\n");
    const vend = laravelFactory.create(
      { name: "vend", root: join(base, "vend"), adapter: "laravel", options: {}, enabled: true, aliases: [], include: ["vendor"] },
      [root("root", "vend")],
      ["vendor"],
    );
    const vstats = vend.stats().roots[0];
    check("an include directory a global exclude rules out is reported, not scanned",
      vstats.filesScanned === 0 && vstats.warnings.some((w) => /matched by a global or default exclude, so not scanned: vendor/.test(w)), JSON.stringify(vstats));

    put("order/composer.json", LARAVEL);
    for (const dir of ["order/pkg", "order/pkg/sub", "order/pkg/sub/deep", "order/zzz", "order/aaa"]) mkdirSync(join(base, dir), { recursive: true });
    const ordered = make([root("root", "order"), root("alias", "order/zzz"), root("alias", "order/pkg"), root("alias", "order/pkg/sub/deep"), root("alias", "order/aaa"), root("alias", "order/pkg/sub")]);
    check("groups: a nested alias comes before the alias it sits in, siblings in path order, the main root last",
      ordered.stats().roots.map((r) => r.configured).join() === "order/aaa,order/pkg/sub/deep,order/pkg/sub,order/pkg,order/zzz,order",
      ordered.stats().roots.map((r) => r.configured).join());
    const onlySrc = make([root("root", "nest"), root("alias", "nest/packages/foo", ["src"])], { include: ["packages"] });
    const onlySrcEdges = onlySrc.resolve.resolutionTable(["declaration"]).map((e) => e.declaredIn).sort();
    check("the child's include wins: a child file outside it isn't indexed even though the parent reached it",
      !onlySrcEdges.includes("lib/Other.php") && !onlySrcEdges.includes("packages/foo/lib/Other.php") && onlySrcEdges.includes("src/Bar.php"), JSON.stringify(onlySrcEdges));

    put("walkmiss/composer.json", LARAVEL);
    const missing = make([root("root", "walkmiss", ["app", "nope"])]);
    const mstats = missing.stats().roots[0];
    check("include directories that don't exist are reported, not ignored", mstats.warnings.some((w) => /include directories not found: app, nope/.test(w)), JSON.stringify(mstats.warnings));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

console.log("\n-- binding forms beyond container calls: extractor --");
{
  // Lookalikes: none of these is a container call, a provider property, or a class attribute.
  const src = php(`
use Illuminate\\Support\\Str;
use App\\Contracts\\A;
use App\\Services\\B;

class Lookalikes
{
    public function boot($validator, $event): void
    {
        $validator->extend('foo', fn () => true);
        Str::extend('bar');
        $event->tag('urgent');
        $bindings = [A::class => B::class];
        /* #[Bind(B::class)] */
    }

    public function extend($abstract, $closure) {}
    public function tag($abstracts, $tags) {}
}`);
  const r = extractBindings(src, "app/Lookalikes.php");
  check("->extend( and ::extend( on other receivers are not extensions", r.extensions.length === 0, JSON.stringify(r.extensions));
  check("…they are skipped with their receiver, as other non-container calls are",
    r.skipped.filter((x) => x.method === "extend").map((x) => x.receiver).join() === "$validator->,Str::", JSON.stringify(r.skipped));
  check("tag as a method on another receiver is skipped, not a tag membership",
    r.tags.length === 0 && r.skipped.some((x) => x.method === "tag" && x.receiver.includes("$event")), JSON.stringify(r));
  check("an extend() or tag() method declaration is neither an edge nor a skip", r.skipped.length === 3, JSON.stringify(r.skipped));
  check("a local $bindings variable is not a provider property", r.properties.length === 0, JSON.stringify(r.properties));
  check("an attribute inside a comment is not read", r.bindings.length === 0, JSON.stringify(r.bindings));
}
{
  const src = php(`
use App\\Contracts\\Service;

class P
{
    public function register(): void
    {
        $this->app->extend(Service::class, function (Service $service, $app) { return new Decorated($service); });
        app()->extend('cache.store', fn ($s) => $s);
        $this->app->extend($this->target(), fn ($s) => $s);
        $this->app->tag([CpuReport::class, MemoryReport::class], 'reports');
        $this->app->tag(DiskReport::class, 'reports', 'disks');
        $this->app->tag([NetReport::class, $this->extra()], ['reports']);
        $this->app->tag(CpuReport::class, $this->tagName());
    }
}`);
  const r = extractBindings(src, "app/P.php");
  const at = (needle) => src.split("\n").findIndex((l) => l.includes(needle)) + 1;
  check("extend() on a container receiver is an extension of the class",
    r.extensions[0]?.abstract === "App\\Contracts\\Service" && r.extensions[0].abstractKind === "class" && r.extensions[0].line === at("extend(Service::class"), JSON.stringify(r.extensions[0]));
  check("…of a binding name", r.extensions[1]?.abstract === "cache.store" && r.extensions[1].abstractKind === "string", JSON.stringify(r.extensions[1]));
  check("…and a computed abstract keeps its source text", r.extensions[2]?.abstract === "$this->target()" && r.extensions[2].abstractKind === "computed", JSON.stringify(r.extensions[2]));
  check("tag() with an array of classes records each member",
    r.tags[0]?.members.join() === "App\\Providers\\CpuReport,App\\Providers\\MemoryReport" && r.tags[0].tags.join() === "reports" && r.tags[0].computed === null, JSON.stringify(r.tags[0]));
  check("tag() with several tag arguments records each tag", r.tags[1]?.tags.join() === "reports,disks", JSON.stringify(r.tags[1]));
  check("a computed member is reported with the call's text, the literal member kept",
    r.tags[2]?.members.join() === "App\\Providers\\NetReport" && r.tags[2].computed === "tag([NetReport::class, $this->extra()], ['reports'])", JSON.stringify(r.tags[2]));
  check("a computed tag name is reported", r.tags[3]?.tags.length === 0 && r.tags[3].computed === "tag(CpuReport::class, $this->tagName())", JSON.stringify(r.tags[3]));
}
{
  // Lifetime from the method.
  const src = php(`class P { public function r() {
    $this->app->bind(A::class, B::class); $this->app->bindIf(A::class, B::class);
    $this->app->singleton(A::class, B::class); $this->app->singletonIf(A::class, B::class);
    $this->app->scoped(A::class, B::class); $this->app->scopedIf(A::class, B::class);
    $this->app->instance(A::class, $obj);
  } }`);
  const r = extractBindings(src, "app/P.php");
  check("lifetime follows the method; instance() is a singleton",
    r.bindings.map((b) => `${b.method}:${b.lifetime}`).join() ===
      "bind:bind,bindIf:bind,singleton:singleton,singletonIf:singleton,scoped:scoped,scopedIf:scoped,instance:singleton",
    r.bindings.map((b) => `${b.method}:${b.lifetime}`).join());
}

console.log("\n-- binding forms beyond container calls: adapter --");
{
  const base = realpathSync(mkdtempSync(join(tmpdir(), "stackmap-forms-")));
  const files = {};
  const put = (rel, lines) => {
    files[rel] = lines;
    mkdirSync(dirname(join(base, rel)), { recursive: true });
    writeFileSync(join(base, rel), lines.join("\n") + "\n");
  };
  const lineOf = (rel, needle) => {
    const i = files[rel].findIndex((l) => l.includes(needle));
    if (i < 0) throw new Error(`fixture ${rel} has no line containing ${needle}`);
    return i + 1;
  };
  try {
    put("composer.json", [JSON.stringify({ require: { "laravel/framework": "^13.0" }, autoload: { "psr-4": { "App\\": "app/" } } })]);
    const PROVIDER = "app/Providers/AppServiceProvider.php";
    put(PROVIDER, [
      "<?php",
      "namespace App\\Providers;",
      "use Illuminate\\Support\\ServiceProvider;",
      "use App\\Contracts\\ServerProvider;",
      "use App\\Contracts\\DowntimeNotifier;",
      "use App\\Services\\DigitalOceanServerProvider;",
      "use App\\Services\\PingdomDowntimeNotifier;",
      "use App\\Services\\ServerToolsProvider;",
      "use App\\Services\\Service;",
      "use App\\Services\\DecoratedService;",
      "use App\\Reports\\CpuReport;",
      "use App\\Reports\\MemoryReport;",
      "use App\\Reports\\ReportAggregator;",
      "class AppServiceProvider extends ServiceProvider",
      "{",
      "    public $bindings = [",
      "        ServerProvider::class => DigitalOceanServerProvider::class,",
      "        'cache.store' => DigitalOceanServerProvider::class,",
      "        DigitalOceanServerProvider::class,",
      "    ];",
      "    public $singletons = [",
      "        DowntimeNotifier::class => PingdomDowntimeNotifier::class,",
      "        ServerToolsProvider::class,",
      "    ];",
      "    public function register(): void",
      "    {",
      "        $this->app->extend(Service::class, function (Service $service, $app) { return new DecoratedService($service); });",
      "        $this->app->tag([CpuReport::class, MemoryReport::class], 'reports');",
      "        $this->app->tag($this->moreReports(), 'reports');",
      "        $this->app->when(ReportAggregator::class)->needs('$reports')->giveTagged('reports');",
      "        $this->app->when(ReportAggregator::class)->needs('$audits')->giveTagged('audits');",
      "    }",
      "}",
    ]);
    put("app/Providers/BaseProvider.php", ["<?php", "namespace App\\Providers;", "use Illuminate\\Support\\ServiceProvider;", "abstract class BaseProvider extends ServiceProvider {}"]);
    const CHILD = "app/Providers/ChildProvider.php";
    put(CHILD, ["<?php", "namespace App\\Providers;", "class ChildProvider extends BaseProvider", "{", "    public $bindings = [\\App\\Contracts\\Mailer::class => \\App\\Services\\SesMailer::class];", "}"]);
    const VENDOR_CHILD = "app/Providers/VendorChildProvider.php";
    put(VENDOR_CHILD, ["<?php", "namespace App\\Providers;", "class VendorChildProvider extends \\Vendor\\Pkg\\PackageProvider", "{", "    public $bindings = [\\App\\Contracts\\Queue::class => \\App\\Services\\SqsQueue::class];", "}"]);
    put("app/Support/NotAProvider.php", ["<?php", "namespace App\\Support;", "class NotAProvider", "{", "    public $bindings = [\\App\\Contracts\\Ghost::class => \\App\\Services\\Ghost::class];", "    public $singletons = [\\App\\Contracts\\Ghost::class => \\App\\Services\\Ghost::class];", "}"]);

    const PUSHER = "app/Contracts/EventPusher.php";
    put(PUSHER, [
      "<?php",
      "namespace App\\Contracts;",
      "use App\\Services\\RedisEventPusher;",
      "use App\\Services\\FakeEventPusher;",
      "use App\\Services\\BetaEventPusher;",
      "use Illuminate\\Container\\Attributes\\Bind;",
      "use Illuminate\\Container\\Attributes\\BindWhen;",
      "use Illuminate\\Container\\Attributes\\Singleton;",
      "#[Bind(RedisEventPusher::class)]",
      "#[Bind(FakeEventPusher::class, environments: ['local', 'testing'])]",
      "#[BindWhen(BetaEventPusher::class, static fn () => Feature::active('beta-events'))]",
      "#[Singleton]",
      "interface EventPusher {}",
    ]);
    const CLOCK = "app/Contracts/Clock.php";
    put(CLOCK, ["<?php", "namespace App\\Contracts;", "use Illuminate\\Container\\Attributes\\{Bind, Scoped};", "/** The clock. */", "#[Bind(\\App\\Services\\SystemClock::class), Scoped]", "interface Clock {}"]);
    const TRANSISTOR = "app/Services/Transistor.php";
    put(TRANSISTOR, ["<?php", "namespace App\\Services;", "use Illuminate\\Container\\Attributes\\Singleton;", "#[Singleton] final class Transistor {}"]);
    const PODCAST = "app/Services/Podcast.php";
    put(PODCAST, ["<?php", "namespace App\\Services;", "use Illuminate\\Container\\Attributes\\Scoped;", "#[Scoped]", "class Podcast {}"]);
    put("app/Contracts/Custom.php", ["<?php", "namespace App\\Contracts;", "use App\\Attributes\\Bind;", "#[Bind(\\App\\Services\\Nope::class)]", "interface Custom {}"]);

    put("app/Attributes/MyContextual.php", ["<?php", "namespace App\\Attributes;", "use Attribute;", "use Illuminate\\Contracts\\Container\\ContextualAttribute;", "#[Attribute(Attribute::TARGET_PARAMETER)]", "class MyContextual implements ContextualAttribute {}"]);
    put("app/Attributes/InheritedContextual.php", ["<?php", "namespace App\\Attributes;", "class InheritedContextual extends MyContextual {}"]);
    put("app/Attributes/Marker.php", ["<?php", "namespace App\\Attributes;", "use Attribute;", "#[Attribute]", "class Marker {}"]);
    const PHOTO = "app/Http/PhotoController.php";
    put(PHOTO, [
      "<?php",
      "namespace App\\Http;",
      "use App\\Contracts\\UserRepository;",
      "use App\\Repositories\\DatabaseRepository;",
      "use App\\Reports\\ReportList;",
      "use App\\Attributes\\MyContextual;",
      "use App\\Attributes\\InheritedContextual;",
      "use App\\Attributes\\Marker;",
      "use Illuminate\\Container\\Attributes\\Give;",
      "use Illuminate\\Container\\Attributes\\Storage;",
      "use Illuminate\\Container\\Attributes\\Config;",
      "use Illuminate\\Container\\Attributes\\Tag;",
      "use Illuminate\\Container\\Attributes\\CurrentUser;",
      "use Illuminate\\Contracts\\Filesystem\\Filesystem;",
      "class PhotoController",
      "{",
      "    public function __construct(",
      "        #[Give(DatabaseRepository::class)] protected UserRepository $users,",
      "        #[Storage('local')] protected Filesystem $filesystem,",
      "        #[Config('app.timezone')] protected string $timezone,",
      "        #[Tag('reports')] protected ReportList $reports,",
      "        #[Tag('reports')] iterable $reportIter,",
      "        #[\\SensitiveParameter] ?Filesystem $secret,",
      "        #[Unknown\\Thing] Filesystem $mystery,",
      "        #[MyContextual('a')] Filesystem $custom,",
      "        #[InheritedContextual] Filesystem $inherited,",
      "        #[Marker] Filesystem $marked,",
      "        #[Storage('first')] #[Config('second')] Filesystem $two,",
      "    ) {}",
      "",
      "    public function show(#[CurrentUser] UserRepository $user, #[Unknown\\Other] UserRepository $other, #[Marker] UserRepository $plain) {",
      "        return fn (#[Config('app.name')] string $name) => $name;",
      "    }",
      "",
      "    #[Give(DatabaseRepository::class)]",
      "    public function other(UserRepository $users) {}",
      "",
      "    public function anon() {",
      "        return new class {",
      "            public function __construct(#[Storage('s3')] Filesystem $fs) {}",
      "        };",
      "    }",
      "}",
    ]);

    const indexed = laravelFactory.create(
      { name: "forms", root: base, adapter: "laravel", options: {}, enabled: true, aliases: [] },
      [{ kind: "root", configured: base, path: base, include: null, exclude: null }],
      [],
    );
    const adapter = indexed.resolve;
    const table = adapter.resolutionTable();
    const edge = (via, abstract, extra = () => true) => table.filter((e) => e.via === via && e.abstract === abstract && extra(e));
    const one = (label, list, want) => {
      const e = list[0];
      const ok = list.length === 1 && Object.entries(want).every(([k, v]) => JSON.stringify(e[k]) === JSON.stringify(v));
      check(label, ok, JSON.stringify(list));
    };

    // 1. Provider properties.
    one("$bindings on a provider is a container edge with lifetime bind", edge("container:bindings-property", "App\\Contracts\\ServerProvider"),
      { kind: "container", concrete: "App\\Services\\DigitalOceanServerProvider", lifetime: "bind", root: base, declaredIn: PROVIDER, declaredLine: lineOf(PROVIDER, "ServerProvider::class => ") });
    one("$singletons on a provider is a container edge with lifetime singleton", edge("container:singletons-property", "App\\Contracts\\DowntimeNotifier"),
      { kind: "container", concrete: "App\\Services\\PingdomDowntimeNotifier", lifetime: "singleton", root: base, declaredIn: PROVIDER, declaredLine: lineOf(PROVIDER, "DowntimeNotifier::class =>") });
    one("an entry with a string key is reported as a computed abstract with its source text", edge("container:bindings-property", "'cache.store'"),
      { computedAbstract: true, concrete: "App\\Services\\DigitalOceanServerProvider", lifetime: "bind", declaredLine: lineOf(PROVIDER, "'cache.store'") });
    one("a list entry in $singletons binds the class to itself as a singleton", edge("container:singletons-property", "App\\Services\\ServerToolsProvider"),
      { concrete: "App\\Services\\ServerToolsProvider", lifetime: "singleton", declaredLine: lineOf(PROVIDER, "        ServerToolsProvider::class,") });
    check("…and is not a computed abstract", !("computedAbstract" in (edge("container:singletons-property", "App\\Services\\ServerToolsProvider")[0] ?? {})));
    const listed = edge("container:bindings-property", "DigitalOceanServerProvider::class");
    one("a list entry in $bindings stays a computed abstract: Laravel binds it under its integer key", listed,
      { computedAbstract: true, concrete: null, lifetime: "bind", declaredLine: lineOf(PROVIDER, "        DigitalOceanServerProvider::class,") });
    check("…and its note says so", /bound under its integer key/.test(listed[0]?.note ?? ""), JSON.stringify(listed));
    one("a provider that extends ServiceProvider through a scanned parent counts", edge("container:bindings-property", "App\\Contracts\\Mailer"),
      { concrete: "App\\Services\\SesMailer", declaredIn: CHILD, declaredLine: 5 });
    check("$bindings on a class that is not a service provider is no edge",
      adapter.resolveSymbol("App\\Contracts\\Ghost").implementedBy.length === 0, JSON.stringify(adapter.resolveSymbol("App\\Contracts\\Ghost").implementedBy));
    const vendorChild = adapter.resolveSymbol("App\\Providers\\VendorChildProvider").caveats;
    check("a provider whose parent isn't scanned is not read; a resolve of that provider names the site",
      edge("container:bindings-property", "App\\Contracts\\Queue").length === 0 &&
        vendorChild.some((c) => c.startsWith("1 $bindings/$singletons") && c.includes("undeterminedProviderProperties") && c.includes("Vendor\\Pkg\\PackageProvider is not scanned") && c.includes(`${join(base, VENDOR_CHILD)}:5`)),
      JSON.stringify(vendorChild));
    const queue = adapter.resolveSymbol("App\\Contracts\\Queue").caveats;
    check("…a resolve of another class gives the project-wide count and no sites",
      queue.some((c) => c.startsWith("1 $bindings/$singletons") && /none of them is in App\\Contracts\\Queue/.test(c) && !c.includes(VENDOR_CHILD)), JSON.stringify(queue));

    // 2 + 3. #[Bind] / #[BindWhen], lifetime from #[Singleton] / #[Scoped].
    const pusher = edge("container:attribute-bind", "App\\Contracts\\EventPusher");
    check("#[Bind] is repeatable: one edge per attribute", pusher.length === 2, JSON.stringify(pusher));
    one("#[Bind] with #[Singleton] on the same declaration is a singleton", pusher.slice(0, 1),
      { kind: "container", concrete: "App\\Services\\RedisEventPusher", lifetime: "singleton", root: base, declaredIn: PUSHER, declaredLine: lineOf(PUSHER, "#[Bind(RedisEventPusher") });
    check("#[Bind] without environments has no environments field", !("environments" in (pusher[0] ?? {})), JSON.stringify(pusher[0]));
    one("#[Bind(..., environments: [...])] keeps its environments", pusher.slice(1),
      { concrete: "App\\Services\\FakeEventPusher", lifetime: "singleton", environments: ["local", "testing"], declaredLine: lineOf(PUSHER, "FakeEventPusher::class, environments") });
    one("#[BindWhen] is a container edge whose note says its condition is a closure", edge("container:attribute-bind-when", "App\\Contracts\\EventPusher"),
      { concrete: "App\\Services\\BetaEventPusher", lifetime: "singleton", declaredLine: lineOf(PUSHER, "#[BindWhen") });
    check("…note", /condition closure/.test(edge("container:attribute-bind-when", "App\\Contracts\\EventPusher")[0]?.note ?? ""));
    one("#[Bind] and #[Scoped] in one group: scoped", edge("container:attribute-bind", "App\\Contracts\\Clock"),
      { concrete: "App\\Services\\SystemClock", lifetime: "scoped", declaredIn: CLOCK, declaredLine: 5 });
    one("a class with only #[Singleton] is a self-edge with lifetime singleton", edge("container:attribute-singleton", "App\\Services\\Transistor"),
      { kind: "container", concrete: "App\\Services\\Transistor", lifetime: "singleton", declaredIn: TRANSISTOR, declaredLine: 4 });
    one("a class with only #[Scoped] is a self-edge with lifetime scoped", edge("container:attribute-scoped", "App\\Services\\Podcast"),
      { concrete: "App\\Services\\Podcast", lifetime: "scoped", declaredIn: PODCAST, declaredLine: 4 });
    check("#[Singleton] written on the class's own line still leaves its declaration indexed",
      adapter.resolveSymbol("App\\Services\\Transistor").files[0]?.exists === true && indexed.stats().declarations >= 1 &&
        extractDeclarations(files[TRANSISTOR].join("\n"), TRANSISTOR).map((d) => `${d.symbol}:${d.line}`).join() === "App\\Services\\Transistor:4");
    check("a #[Bind] that isn't Laravel's is no edge", adapter.resolveSymbol("App\\Contracts\\Custom").implementedBy.length === 0);
    check("container edges from method calls carry their lifetime too",
      table.filter((e) => e.kind === "container").every((e) => ["bind", "singleton", "scoped"].includes(e.lifetime)), JSON.stringify(table.filter((e) => !e.lifetime && e.kind === "container")));

    // 4 + 5. Constructor-parameter attributes.
    const ctx = (abstract, via) => table.filter((e) => e.kind === "contextual" && e.context === "App\\Http\\PhotoController" && e.abstract === abstract && e.via === via);
    one("#[Give(X)] on a constructor parameter is a contextual edge: needs the declared type, gives X", ctx("App\\Contracts\\UserRepository", "container:attribute-give"),
      { concrete: "App\\Repositories\\DatabaseRepository", root: base, declaredIn: PHOTO, declaredLine: lineOf(PHOTO, "#[Give(DatabaseRepository::class)] protected") });
    one("#[Storage('local')] is a contextual edge naming the attribute and its argument", ctx("Illuminate\\Contracts\\Filesystem\\Filesystem", "container:attribute-contextual").filter((e) => e.declaredLine === lineOf(PHOTO, "#[Storage('local')]")),
      { concrete: null, declaredIn: PHOTO });
    check("…the note carries Storage('local')", /Storage\('local'\)/.test(ctx("Illuminate\\Contracts\\Filesystem\\Filesystem", "container:attribute-contextual")[0]?.note ?? ""),
      JSON.stringify(ctx("Illuminate\\Contracts\\Filesystem\\Filesystem", "container:attribute-contextual")));
    one("a custom attribute implementing ContextualAttribute is contextual", ctx("Illuminate\\Contracts\\Filesystem\\Filesystem", "container:attribute-contextual").filter((e) => e.declaredLine === lineOf(PHOTO, "#[MyContextual('a')]")),
      { concrete: null });
    one("…and one that inherits it from a scanned parent", ctx("Illuminate\\Contracts\\Filesystem\\Filesystem", "container:attribute-contextual").filter((e) => e.declaredLine === lineOf(PHOTO, "#[InheritedContextual]")),
      { concrete: null });
    const photoLines = table.filter((e) => e.declaredIn === PHOTO).map((e) => e.declaredLine);
    check("the constructor's attributes make exactly the expected edges",
      photoLines.join() === [lineOf(PHOTO, "#[Give(DatabaseRepository::class)] protected"), lineOf(PHOTO, "#[Storage('local')]"), lineOf(PHOTO, "#[Config('app.timezone')]"), lineOf(PHOTO, "#[Tag('reports')] protected"), lineOf(PHOTO, "iterable $reportIter"), lineOf(PHOTO, "#[MyContextual"), lineOf(PHOTO, "#[InheritedContextual]"), lineOf(PHOTO, "#[Storage('first')]")].join(),
      JSON.stringify(photoLines));
    const two = table.find((e) => e.declaredIn === PHOTO && e.declaredLine === lineOf(PHOTO, "#[Storage('first')]"));
    check("only the first contextual attribute on a parameter is an edge; the note names the rest",
      /Storage\('first'\)/.test(two?.note ?? "") && /uses only this first contextual attribute; also written: #\[Config\('second'\)\]/.test(two?.note ?? ""), JSON.stringify(two));
    check("a scanned attribute class that isn't contextual is no edge and isn't counted",
      !photoLines.includes(lineOf(PHOTO, "#[Marker]")) && !adapter.resolveSymbol("X").caveats.some((c) => c.includes("Marker")));
    check("#[\\SensitiveParameter] is neither an edge nor counted",
      !photoLines.includes(lineOf(PHOTO, "SensitiveParameter")) && !adapter.resolveSymbol("X").caveats.some((c) => c.includes("SensitiveParameter")));
    check("attributes on a method's parameter or on a method are no edges",
      !photoLines.includes(lineOf(PHOTO, "#[CurrentUser]")) && !photoLines.includes(files[PHOTO].indexOf("    #[Give(DatabaseRepository::class)]") + 1), JSON.stringify(photoLines));
    const s = indexed.stats();
    const caveats = adapter.resolveSymbol("App\\Http\\PhotoController").caveats;
    check("an attribute whose class can't be classified is counted and named with file:line",
      s.undeterminedParameterAttributes === 1 && caveats.some((c) => c.includes("Unknown\\Thing") && c.includes(`${join(base, PHOTO)}:${lineOf(PHOTO, "#[Unknown")}`)), JSON.stringify({ s, caveats }));
    one("a contextual attribute on a parameter whose type isn't a class needs the parameter by name, as needs('$x') does",
      ctx("$timezone", "container:attribute-contextual"), { concrete: null, declaredIn: PHOTO, declaredLine: lineOf(PHOTO, "#[Config('app.timezone')]") });
    check("…and there is no counter for it any more", !("contextualAttributesWithoutClassType" in s), JSON.stringify(s));
    const methodSites = [lineOf(PHOTO, "public function show("), lineOf(PHOTO, "#[Config('app.name')]")];
    check("contextual attributes on method and closure parameters are counted, the unclassifiable one too, the non-contextual one not",
      s.methodParameterAttributes === 3 && !table.some((e) => e.declaredIn === PHOTO && methodSites.includes(e.declaredLine)), JSON.stringify(s));
    check("…and a resolve of the class names each site",
      caveats.some((c) => c.startsWith("3 contextual attribute(s), or ones that could not be classified, are on a method") && c.includes("methodParameterAttributes") &&
        c.includes(`#[CurrentUser] on $user of a method in App\\Http\\PhotoController (${join(base, PHOTO)}:${methodSites[0]})`) &&
        c.includes("#[Unknown\\Other] on $other of a method in App\\Http\\PhotoController, which could not be classified") &&
        c.includes(`#[Config('app.name')] on $name of a closure in App\\Http\\PhotoController (${join(base, PHOTO)}:${methodSites[1]})`) && !c.includes("Marker")),
      JSON.stringify(caveats));
    const elsewhere = adapter.resolveSymbol("App\\Services\\Service").caveats;
    check("a resolve of another class gives each attribute count with a pointer to stats, and none of the sites",
      ["undeterminedParameterAttributes", "methodParameterAttributes", "unownedConstructorAttributes"].every((k) => elsewhere.some((c) => c.includes(`counted as ${k} in stackmap_indexes`) && c.includes("none of them is in App\\Services\\Service"))) &&
        !elsewhere.some((c) => c.includes(PHOTO)), JSON.stringify(elsewhere));
    const tableCaveats = adapter.tableCaveats();
    check("the table's caveats give the project-wide counts only",
      tableCaveats.length === 5 && tableCaveats.every((c) => !c.includes(base)) && tableCaveats.some((c) => c.startsWith("3 ") && c.includes("methodParameterAttributes")), JSON.stringify(tableCaveats));
    check("a contextual attribute on an anonymous class's constructor is counted and named",
      s.unownedConstructorAttributes === 1 && caveats.some((c) => c.includes("anonymous class") && c.includes(`:${lineOf(PHOTO, "#[Storage('s3')]")}`)), JSON.stringify(caveats));

    // 6. extend() is a fourth kind of edge.
    one("extend() is an extension edge with no concrete", table.filter((e) => e.kind === "extension"),
      { abstract: "App\\Services\\Service", concrete: null, via: "container:extend", root: base, declaredIn: PROVIDER, declaredLine: lineOf(PROVIDER, "->extend(") });
    const service = adapter.resolveSymbol("App\\Services\\Service");
    check("resolveSymbol keeps extensions in their own field", service.extensions.length === 1 && service.implementedBy.length === 0 && service.injectedInto.length === 0, JSON.stringify(service));
    check("resolutionTable includes extension edges by default, and on request",
      adapter.resolutionTable().some((e) => e.kind === "extension") && adapter.resolutionTable(["extension"]).length === 1 && adapter.resolutionTable(["container"]).every((e) => e.kind === "container"));
    check("stats count extensions", s.extensions === 1, JSON.stringify(s));

    // 7. Tags.
    const cpu = adapter.resolveSymbol("App\\Reports\\CpuReport");
    check("resolveSymbol shows the tags a class is in, with the tag() call site",
      cpu.tags.length === 1 && cpu.tags[0].tag === "reports" && cpu.tags[0].root === base && cpu.tags[0].declaredIn === PROVIDER && cpu.tags[0].declaredLine === lineOf(PROVIDER, "tag([CpuReport"), JSON.stringify(cpu.tags));
    const reports = table.filter((e) => e.via === "container:when-needs-giveTagged" && e.abstract === "$reports");
    check("giveTagged('reports') is linked to the tag's members",
      reports.length === 1 && reports[0].tagMembers.map((m) => m.member).join() === "App\\Reports\\CpuReport,App\\Reports\\MemoryReport", JSON.stringify(reports));
    const tagAttr = ctx("App\\Reports\\ReportList", "container:attribute-contextual");
    const tagIter = ctx("$reportIter", "container:attribute-contextual");
    check("#[Tag('reports')] on an iterable parameter is an edge for $reportIter, linked to the tag's members",
      tagIter.length === 1 && tagIter[0].tagMembers?.map((m) => m.member).join() === "App\\Reports\\CpuReport,App\\Reports\\MemoryReport" &&
        tagIter[0].declaredLine === lineOf(PHOTO, "iterable $reportIter") && /overrides the constructor parameter \$reportIter/.test(tagIter[0].note), JSON.stringify(tagIter));
    check("#[Tag('reports')] is linked to the tag's members", tagAttr.length === 1 && tagAttr[0].tagMembers?.length === 2, JSON.stringify(tagAttr));
    const audits = table.filter((e) => e.abstract === "$audits");
    check("a tag nothing scanned puts anything in says so", audits[0]?.tagMembers?.length === 0 && /no scanned tag\(\) call/.test(audits[0].note), JSON.stringify(audits));
    check("a tag() call with a computed class is counted and named with its source text",
      s.computedTagCalls === 1 && s.tagMemberships === 2 && caveats.some((c) => c.includes("tag($this->moreReports(), 'reports')") && c.includes(`:${lineOf(PROVIDER, "moreReports")}`)), JSON.stringify(caveats));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

console.log("\n-- PHP literals: what a source xref searches --");
{
  const php = [
    "<?php",
    "// 'commented.wad' and 1234 in a line comment",
    "# 'hash-commented.wad'",
    "/* 'block.wad' 99 */",
    "class Loader {",
    "    const PATH = 'data/VZ.WAD';",
    "    public function load($name) {",
    '        $msg = "loading $name from VZ.WAD";',
    "        $size = 0x1a0;",
    "        $also = 416;",
    "        $bin = 0b1101_0000;",
    "        $oct = 0o777;",
    "        $legacy = 0755;",
    "        $float = 1.5e3;",
    "        $esc = 'it\\'s here';",
    '        $dq = "tab\\there";',
    "        $sql = <<<SQL",
    "        SELECT 'not-a-literal' FROM t WHERE id = 42",
    "        SQL;",
    "        $out = `ls 'quoted'`;",
    "        return $size;",
    "    }",
    "}",
  ].join("\n");
  const scan = scanLiterals(php);
  const strings = scan.literals.filter((l) => l.kind === "string").map((l) => l.value);
  const numbers = scan.literals.filter((l) => l.kind === "number").map((l) => l.value);
  check("a literal inside a line, hash, or block comment is not reported as a use",
    !strings.some((v) => /commented|hash-commented|block/.test(v)) && !numbers.includes("1234") && !numbers.includes("99"), JSON.stringify({ strings, numbers }));
  check("single- and double-quoted strings are read, with escapes decoded",
    strings.includes("data/VZ.WAD") && strings.includes("it's here") && strings.includes("tab\there"), JSON.stringify(strings));
  check("an interpolated double-quoted string is marked as such",
    scan.literals.find((l) => l.value.startsWith("loading "))?.interpolated === true, JSON.stringify(scan.literals.find((l) => l.value.startsWith("loading "))));
  check("numbers are read in every base PHP writes", ["0x1a0", "416", "0b11010000", "0o777", "0755", "1.5e3"].every((n) => numbers.includes(n)), JSON.stringify(numbers));
  check("a heredoc body is stepped over and counted, not searched",
    scan.heredocs === 1 && !strings.includes("not-a-literal") && !numbers.includes("42"), JSON.stringify({ heredocs: scan.heredocs, strings }));
  check("a backtick shell-exec string is counted too", scan.shellExec === 1 && !strings.includes("quoted"), JSON.stringify({ shellExec: scan.shellExec, strings }));
  const konst = scan.literals.find((l) => l.value === "data/VZ.WAD");
  check("a literal carries the line and column it is written at", konst.line === 6 && konst.column === 18 && konst.raw === "'data/VZ.WAD'", JSON.stringify(konst));
  check("#[Attribute] is code, not a comment", scanLiterals("<?php\n#[Route('/home')]\nclass C {}\n").literals.map((l) => l.value).join() === "/home");
  check("an unterminated string ends the file instead of hanging", scanLiterals("<?php $a = 'open;").literals.length === 1);

  check("every base reads back as the same number",
    [["0x1a0", 416n], ["416", 416n], ["0b11010000", 208n], ["0o777", 511n], ["0755", 493n], ["1_000", 1000n]].every(([text, want]) => literalValue(text) === want));
  check("a float is not a whole number", literalValue("1.5e3") === null && literalValue("nope") === null);
}

console.log("\n-- adapter: stackmap_xref over PHP source --");
{
  const base = mkdtempSync(join(tmpdir(), "stackmap-literals-"));
  try {
    const put = (rel, text) => {
      const p = join(base, rel);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, text);
    };
    put("app/composer.json", JSON.stringify({ require: { "laravel/framework": "^13.0" }, autoload: { "psr-4": { "App\\": "app/" } } }));
    put("app/app/Wad.php", ["<?php", "namespace App;", "class Wad {", "    const NAME = 'VZ.WAD';", "    const SIZE = 0x1a0;", "    public function open() {", "        return self::NAME . '/vz.wad.bak';", "    }", "}"].join("\n"));
    put("pkg/composer.json", JSON.stringify({ autoload: { "psr-4": { "Pkg\\": "src/" } } }));
    put("pkg/src/Other.php", ["<?php", "namespace Pkg;", "class Other {", "    public $n = 416;", "}"].join("\n"));
    const cfg = { name: "src", root: join(base, "app"), adapter: "laravel", options: {}, enabled: true, aliases: [{ path: join(base, "pkg"), include: ["src"] }] };
    const roots = [
      { kind: "root", configured: join(base, "app"), path: join(base, "app"), include: null, exclude: null },
      { kind: "alias", configured: "~/pkg", path: join(base, "pkg"), include: ["src"], exclude: null },
    ];
    const adapter = laravelFactory.create(cfg, roots, []);
    check("a Laravel project provides xref but not the compiled-program capabilities",
      Boolean(adapter.xref) && adapter.functions === null && adapter.types === null && Boolean(adapter.resolve));

    const exact = await adapter.xref.findRefs({ string: "VZ.WAD", limit: 10, context: 1 });
    check("an exact string literal is found, with its file, line and column",
      exact.hits.some((h) => h.file === "app/Wad.php" && h.line === 4 && h.via === "string literal (exact)" && h.matched === "'VZ.WAD'"), JSON.stringify(exact.hits));
    check("…and a longer literal containing it, case-insensitively",
      exact.hits.some((h) => h.value === "/vz.wad.bak" && h.via === "string literal (contains)"), JSON.stringify(exact.hits.map((h) => [h.value, h.via])));
    check("…each with the surrounding source lines",
      exact.hits[0].context.map((c) => c.line).join() === "3,4,5" && exact.hits[0].context[1].text.includes("VZ.WAD"), JSON.stringify(exact.hits[0].context));
    check("the caveats say how many files were searched and what was stepped over",
      exact.caveats.some((c) => /searched 2 PHP file\(s\)/.test(c)), JSON.stringify(exact.caveats));

    const constant = await adapter.xref.findRefs({ constant: "416", limit: 10, context: 0 });
    check("a constant is found in hex in one root and in decimal in another",
      constant.hits.map((h) => (h.root === "~/pkg" ? "alias" : "root") + ":" + h.matched).sort().join() === "alias:416,root:0x1a0", JSON.stringify(constant.hits.map((h) => [h.root, h.matched])));
    const hex = await adapter.xref.findRefs({ constant: "0x1a0", limit: 10, context: 0 });
    check("the same constant written in hex finds the same literals", hex.total === constant.total, JSON.stringify({ hex: hex.total, decimal: constant.total }));
    const none = await adapter.xref.findRefs({ string: "nothing-here", limit: 10, context: 0 });
    check("a value no file holds returns no hits, with the search's reach stated", none.hits.length === 0 && none.total === 0 && none.caveats.length > 0);
    let bad = null;
    try {
      await adapter.xref.findRefs({ constant: "1.5", limit: 5, context: 0 });
    } catch (err) {
      bad = err.message;
    }
    check("a constant that isn't a whole number is an error saying what to pass", /is not a whole number; pass a decimal/.test(bad ?? ""), String(bad));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

console.log(`\n${failed === 0 ? "all extractor checks passed" : `${failed} check(s) failed`}`);
process.exit(failed === 0 ? 0 : 1);
