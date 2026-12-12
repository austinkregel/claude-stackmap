#!/usr/bin/env node
/**
 * Plugin wiring and drift suite: hooks.json points at real scripts through the right wrapper, every
 * launcher has a POSIX file and a Windows .cmd twin with the right line endings, every hook script is wired, names agree across the manifest, agents, skills, and hooks, and the closing
 * blocks written in the skill and agent files match the ones the hooks enforce. No build needed.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AUDIT_BLOCK, AUDITOR_AGENT } from "./deliverables.mjs";

const scripts = dirname(fileURLToPath(import.meta.url));
const root = join(scripts, "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

let failed = 0;
const check = (label, cond, detail = "") => {
  if (!cond) failed++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : `  <- ${detail}`}`);
};

/** Scripts that fail closed; everything else fails open. */
const GUARDS = ["guard.mjs", "no-truncate.mjs", "no-suppress.mjs", "plan-identity.mjs"];
const EVENTS = ["PreToolUse", "PostToolUse", "SessionStart", "SubagentStart", "SubagentStop", "UserPromptSubmit", "Stop"];
/** Exec form: the extensionless launcher, which is the sh file on macOS/Linux and resolves to its .cmd twin on Windows. */
const COMMAND = /^\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/(guard|hook-open)$/;
const SCRIPT = /^[a-z0-9-]+\.mjs$/;
/** Every launcher: an extensionless POSIX sh file plus a .cmd twin for Windows. */
const LAUNCHERS = ["scripts/launch", "scripts/guard", "scripts/hook-open", "bin/sm"];

/** Every `{ event, matcher, wrapper, script, timeout, onFailure }` in hooks.json (or in `config`, its parsed form). */
function hookEntries(config = JSON.parse(read("hooks/hooks.json"))) {
  const out = [];
  for (const [event, groups] of Object.entries(config.hooks)) {
    for (const group of groups) {
      for (const hook of group.hooks) {
        const m = COMMAND.exec(hook.command ?? "");
        const script = m && Array.isArray(hook.args) && hook.args.length === 1 && SCRIPT.test(hook.args[0]) ? hook.args[0] : undefined;
        out.push({
          event, matcher: group.matcher, type: hook.type, command: JSON.stringify([hook.command, hook.args]), wrapper: m?.[1], script, timeout: hook.timeout,
          hasOnFailure: Object.hasOwn(hook, "onFailure"), onFailure: hook.onFailure,
        });
      }
    }
  }
  return out;
}

/**
 * What is wrong with an entry's `onFailure`, or null. A guard entry needs `"block"`: without it, a
 * guard that fails to start, times out, exits other than 0/2, or prints unparseable output lets the
 * call through. A hook-open entry fails open by design, so it must not set the key at all.
 */
function onFailureProblem(e) {
  if (e.wrapper === "guard") return e.onFailure === "block" ? null : `onFailure is ${e.hasOnFailure ? JSON.stringify(e.onFailure) : "absent"}, expected "block"`;
  if (e.wrapper === "hook-open") return e.hasOnFailure ? `onFailure is set (${JSON.stringify(e.onFailure)}), but hook-open fails open` : null;
  return null;
}

function frontmatter(markdown) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(markdown);
  const out = {};
  for (const line of (m?.[1] ?? "").split("\n")) {
    const kv = /^([a-z-]+):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]] = kv[2].replace(/^"(.*)"$/, "$1");
  }
  return out;
}

console.log("-- hooks.json --");
const entries = hookEntries();
check("hooks.json has entries", entries.length > 0);
for (const e of entries) {
  const where = `${e.event}${e.matcher ? ` [${e.matcher}]` : ""} ${e.script ?? e.command}`;
  check(`${where}: a known event`, EVENTS.includes(e.event), e.event);
  check(`${where}: an exec-form command through scripts/guard or scripts/hook-open, with the script as its one argument`, e.type === "command" && Boolean(e.script), e.command);
  if (!e.script) continue;
  check(`${where}: the script exists`, existsSync(join(scripts, e.script)));
  const expected = GUARDS.includes(e.script) ? "guard" : "hook-open";
  check(`${where}: runs through ${expected}`, e.wrapper === expected, e.wrapper);
  check(`${where}: sets a timeout of 1–60 seconds`, Number.isFinite(e.timeout) && e.timeout >= 1 && e.timeout <= 60, String(e.timeout));
  check(`${where}: ${e.wrapper === "guard" ? 'sets onFailure "block"' : "sets no onFailure"}`, onFailureProblem(e) === null, onFailureProblem(e));
  if (e.matcher !== undefined) {
    let ok = true;
    try {
      new RegExp(e.matcher);
    } catch {
      ok = false;
    }
    check(`${where}: the matcher is a valid regular expression`, ok, e.matcher);
  }
}
check("guards run only before a tool call", entries.filter((e) => GUARDS.includes(e.script)).every((e) => e.event === "PreToolUse"));
// The onFailure check must catch the lookalikes, built from this hooks.json: every key removed (the
// file before guards set it), a guard set to "continue", and a hook-open entry set to "block".
{
  const variant = (edit) => {
    const config = JSON.parse(read("hooks/hooks.json"));
    for (const groups of Object.values(config.hooks)) for (const group of groups) for (const hook of group.hooks) edit(hook);
    return hookEntries(config).filter((e) => e.script);
  };
  const isGuard = (hook) => hook.command.endsWith("/scripts/guard");
  const flagged = (list, wrapper) => list.filter((e) => e.wrapper === wrapper).map((e) => onFailureProblem(e) !== null);
  const without = variant((hook) => delete hook.onFailure);
  check("the onFailure check flags every guard entry when no entry sets onFailure",
    flagged(without, "guard").length > 0 && flagged(without, "guard").every(Boolean), JSON.stringify(flagged(without, "guard")));
  const cont = variant((hook) => { if (isGuard(hook)) hook.onFailure = "continue"; });
  check('the onFailure check flags a guard entry set to "continue"', flagged(cont, "guard").length > 0 && flagged(cont, "guard").every(Boolean));
  const open = variant((hook) => { if (!isGuard(hook)) hook.onFailure = "block"; });
  check("the onFailure check flags a hook-open entry that sets onFailure", flagged(open, "hook-open").length > 0 && flagged(open, "hook-open").every(Boolean));
}

const wired = new Set(entries.map((e) => e.script));
const IMPORTS_READ_PAYLOAD = /^import \{[^}]*\breadPayload\b[^}]*\} from "\.\/hook-lib\.mjs";$/m;
const hookScripts = readdirSync(scripts).filter((f) => f.endsWith(".mjs") && IMPORTS_READ_PAYLOAD.test(readFileSync(join(scripts, f), "utf8")));
check("hook scripts are found by importing readPayload", hookScripts.length >= 7, hookScripts.join(", "));
for (const f of hookScripts) check(`${f} is wired in hooks.json`, wired.has(f));

const on = (script) => entries.filter((e) => e.script === script).map((e) => e.event).sort().join();
check("house-rules runs on SessionStart and SubagentStart", on("house-rules.mjs") === "SessionStart,SubagentStart", on("house-rules.mjs"));
const audit = entries.find((e) => e.script === "audit-check.mjs");
check("audit-check runs on SubagentStop", audit?.event === "SubagentStop", JSON.stringify(audit));
if (audit?.matcher) {
  const re = new RegExp(audit.matcher);
  check("the audit-check matcher matches the auditor exactly", re.test(AUDITOR_AGENT) && !re.test(`${AUDITOR_AGENT}-2`) && !re.test("Explore") && !re.test(`x${AUDITOR_AGENT}`), audit.matcher);
}

const identity = entries.filter((e) => e.script === "plan-identity.mjs");
check("plan-identity runs once, before a tool call", identity.length === 1 && identity[0].event === "PreToolUse", JSON.stringify(identity));
if (identity[0]?.matcher) {
  const re = new RegExp(identity[0].matcher);
  const pluginName = JSON.parse(read(".claude-plugin/plugin.json")).name;
  const toolName = (tool) => `mcp__plugin_${pluginName}_stackmap__${tool}`;
  check("the plan-identity matcher covers every plan tool of this plugin's server and nothing else",
    re.test(toolName("plan_status")) && re.test(toolName("plan_resolve_task")) && !re.test(toolName("note_get")) && !re.test("mcp__plugin_other_stackmap__plan_status") && !re.test(`x${toolName("plan_status")}`),
    identity[0].matcher);
}
const sanity = entries.filter((e) => e.script === "fetch-sanity.mjs");
check("fetch-sanity runs once, after a tool call", sanity.length === 1 && sanity[0].event === "PostToolUse", JSON.stringify(sanity));
if (sanity[0]?.matcher) {
  const re = new RegExp(sanity[0].matcher);
  const fetchers = ["WebFetch", "mcp__fetch__fetch", "mcp__web__fetch_url"];
  const readers = ["mcp__x64dbg__read_memory", "mcp__claude-artifacts__read_artifact", "Read", "xWebFetch", "WebFetchy"];
  check("the fetch-sanity matcher covers fetch tools and no ordinary read tool",
    fetchers.every((t) => re.test(t)) && !readers.some((t) => re.test(t)),
    `${sanity[0].matcher}: missed ${fetchers.filter((t) => !re.test(t))}, matched ${readers.filter((t) => re.test(t))}`);
}
const planImport = entries.filter((e) => e.script === "plan-mode-import.mjs");
check("plan-mode-import runs once, after a tool call, through hook-open", planImport.length === 1 && planImport[0].event === "PostToolUse" && planImport[0].wrapper === "hook-open", JSON.stringify(planImport));
if (planImport[0]?.matcher) {
  const re = new RegExp(planImport[0].matcher);
  check("the plan-mode-import matcher matches ExitPlanMode exactly",
    re.test("ExitPlanMode") && !["xExitPlanMode", "ExitPlanModeX", "EnterPlanMode", "mcp__x__ExitPlanMode"].some((t) => re.test(t)), planImport[0].matcher);
}
check("plan-store.mjs is a library, not a hook (never reads a payload)",!/readPayload/.test(read("scripts/plan-store.mjs")));
check("user-quote.mjs is a library, not a hook (never reads a payload)", !/readPayload/.test(read("scripts/user-quote.mjs")));

console.log("\n-- launchers --");
// Git records the executable bit, so it's read from the index: that works on a Windows checkout too.
const indexModes = new Map(
  execFileSync("git", ["ls-files", "-s", "--", ...LAUNCHERS], { cwd: root, encoding: "utf8" })
    .split("\n").filter(Boolean).map((line) => [line.split("\t")[1], line.split(" ")[0]]),
);
for (const launcher of LAUNCHERS) {
  const sh = join(root, launcher);
  const cmd = `${sh}.cmd`;
  check(`${launcher}: the POSIX launcher exists`, existsSync(sh));
  check(`${launcher}.cmd: the Windows twin exists`, existsSync(cmd));
  if (!existsSync(sh) || !existsSync(cmd)) continue;
  const shText = readFileSync(sh, "utf8");
  const cmdBytes = readFileSync(cmd, "latin1");
  check(`${launcher}: a #!/bin/sh script`, shText.startsWith("#!/bin/sh\n"), JSON.stringify(shText.slice(0, 20)));
  check(`${launcher}: committed as executable`, indexModes.get(launcher) === "100755", indexModes.get(launcher) ?? "(not in the index)");
  check(`${launcher}: LF line endings (sh fails on CR)`, !shText.includes("\r"));
  check(`${launcher}.cmd: CRLF line endings on every line`, cmdBytes.split("\n").slice(0, -1).every((l) => l.endsWith("\r")) && cmdBytes.endsWith("\r\n"));
  check(`${launcher}.cmd: plain ASCII (cmd.exe reads batch files in the OEM code page)`, /^[\t\r\n\x20-\x7e]*$/.test(cmdBytes));
}
check("find-node.cmd exists beside find-node.sh", existsSync(join(scripts, "find-node.cmd")) && existsSync(join(scripts, "find-node.sh")));
// One Node minimum, stated in three places: a launcher that accepts an older node than the server
// needs would fail inside dist/ instead of in the launcher's own message.
{
  const engines = JSON.parse(read("package.json")).engines.node;
  const declared = /^>=(\d+)\.(\d+)(?:\.\d+)?$/.exec(engines);
  check("engines.node is a >=major.minor minimum", Boolean(declared), engines);
  const sh = read("scripts/find-node.sh");
  const cmd = read("scripts/find-node.cmd");
  const minOf = (text, pattern) => `${pattern("MAJOR").exec(text)?.[1]}.${pattern("MINOR").exec(text)?.[1]}`;
  const shMin = minOf(sh, (part) => new RegExp(`^NODE_MIN_${part}=(\\d+)$`, "m"));
  const cmdMin = minOf(cmd, (part) => new RegExp(`^@set "NODE_MIN_${part}=(\\d+)"$`, "m"));
  const want = declared ? `${declared[1]}.${declared[2]}` : "(unparsed)";
  check("find-node.sh requires the same Node minimum as engines.node", shMin === want, `${shMin} vs ${want}`);
  check("find-node.cmd requires the same Node minimum as engines.node", cmdMin === want, `${cmdMin} vs ${want}`);
}
check("no .sh launcher remains", !["launch.sh", "guard.sh", "hook-open.sh"].some((f) => existsSync(join(scripts, f))));
const gitattributes = read(".gitattributes");
check(".gitattributes checks text out as LF, and .cmd as CRLF", /^\* text=auto eol=lf$/m.test(gitattributes) && /^\*\.cmd text eol=crlf$/m.test(gitattributes), gitattributes);

console.log("\n-- ghidra export format --");
{
  // The script writes the export and src/adapters/ghidra reads it. Read both from source: this suite
  // needs no build, and a version bumped on one side only would ship an export stackmap misreads.
  const java = read("ghidra_scripts/StackmapExport.java");
  const javaVersion = /^ {4}static final int FORMAT_VERSION = (\d+);$/m.exec(java)?.[1];
  const tsVersion = /^export const FORMAT_VERSION = (\d+);$/m.exec(read("src/adapters/ghidra/format.ts"))?.[1];
  check("the export script and the reader agree on FORMAT_VERSION", Boolean(javaVersion) && javaVersion === tsVersion, `script ${javaVersion}, reader ${tsVersion}`);
  // stackmap never changes a Ghidra project: the script is run read-only and only writes its own file.
  const mutators = [
    "setName(", "setNoReturn(", "setComment(", "createFunction(", "createData(", "clearListing(", "addEntryPoint(", "setDataType(",
    "clearComments(", "createLabel(", "setPrimary(", "setSource(", "addMemoryReference(", "removeAllReferencesFrom(", "setDescription(",
    "startTransaction(", "openTransaction(", "withTransaction(",
    "getRelocationTable().add(", "setFallThrough(", "setFlowOverride(", "setLengthOverride(", "addOperandReference(", "addMnemonicReference(",
  ];
  const used = mutators.filter((m) => java.includes(m));
  check("the export script calls nothing that would modify the program", used.length === 0, used.join(", "));
  check("the export script is the only Java stackmap ships", readdirSync(join(root, "ghidra_scripts")).join() === "StackmapExport.java", readdirSync(join(root, "ghidra_scripts")).join());
}

console.log("\n-- manifest, agents, skills --");
const plugin = JSON.parse(read(".claude-plugin/plugin.json"));
check("plugin.json has no agents key (agents/ is auto-discovered)", !("agents" in plugin));
const server = plugin.mcpServers?.stackmap;
check("plugin.json starts the server through the extensionless launcher, with no shell syntax",
  server?.command === "${CLAUDE_PLUGIN_ROOT}/scripts/launch" && server.args === undefined, JSON.stringify(plugin.mcpServers));
// Claude Code also reads a .mcp.json as the config of whatever folder it is in, without the plugin's
// path, so a session opened in this repo would start a second server that can't run.
check("there is no .mcp.json, which a session opened in this repo would load as a second server", !existsSync(join(root, ".mcp.json")));

const agentFiles = readdirSync(join(root, "agents")).filter((f) => f.endsWith(".md"));
const auditorFile = agentFiles.find((f) => `${plugin.name}:${frontmatter(read(`agents/${f}`)).name}` === AUDITOR_AGENT);
check(`an agent file is named ${AUDITOR_AGENT}`, Boolean(auditorFile), agentFiles.join(", "));
if (auditorFile) {
  const md = read(`agents/${auditorFile}`);
  const fm = frontmatter(md);
  check("the auditor runs in its own worktree", fm.isolation === "worktree", JSON.stringify(fm));
  check("the auditor has a description", (fm.description ?? "").length > 20, JSON.stringify(fm));
  // Exact text, not just labels: the Reproducer sub-fields' indentation is part of what the hook parses.
  const fenced = [...md.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm)].map((m) => m[1].replace(/\n$/, ""));
  check("the auditor's report block is exactly AUDIT_BLOCK", fenced.includes(AUDIT_BLOCK.join("\n")), `fenced blocks:\n${fenced.join("\n---\n")}`);
}
check("agent-transcript.mjs is a library, not a hook (never reads a payload)", !IMPORTS_READ_PAYLOAD.test(read("scripts/agent-transcript.mjs")) && !/readPayload/.test(read("scripts/agent-transcript.mjs")));

const skillDirs = readdirSync(join(root, "skills")).filter((d) => existsSync(join(root, "skills", d, "SKILL.md")));
for (const d of skillDirs) {
  // No hook enforces a skill's closing block any more, so a skill must not claim one.
  check(`${d}: does not claim to be enforced`, !/\*\*Enforced\.\*\*/.test(read(`skills/${d}/SKILL.md`)));
}

console.log("\n-- package.json --");
const pkg = JSON.parse(read("package.json"));
const suites = readdirSync(scripts).filter((f) => f.endsWith("-test.mjs"));
const testRuns = pkg.scripts.test.split("&&").map((s) => s.trim().replace(/^npm run /, ""));
for (const f of suites) {
  const name = Object.entries(pkg.scripts).find(([, cmd]) => cmd === `node scripts/${f}`)?.[0];
  check(`${f} has an npm script run by npm test`, Boolean(name) && testRuns.includes(name), name ?? "(no script)");
}
check("npm test also runs the end-to-end suite", testRuns.includes("smoke") && pkg.scripts.smoke === "node scripts/smoke.mjs");
for (const [name, cmd] of Object.entries(pkg.scripts)) {
  const file = /^node (scripts\/\S+\.mjs)$/.exec(cmd)?.[1];
  if (file) check(`npm run ${name} points at an existing file`, existsSync(join(root, file)), file);
}

console.log(failed === 0 ? "\nall plugin checks passed" : `\n${failed} plugin check(s) failed`);
process.exitCode = failed === 0 ? 0 : 1;
