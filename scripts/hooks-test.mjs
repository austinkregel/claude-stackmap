#!/usr/bin/env node
/**
 * Suite for the informational hooks and their wrapper: hook-open (hook-open.cmd on Windows), freshness.mjs,
 * fetch-sanity.mjs, and plan-mode-import.mjs. Each check asserts both the exit code and what the user or
 * Claude would see.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import crossSpawn from "cross-spawn";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scripts = dirname(fileURLToPath(import.meta.url));
const runner = join(scripts, "hook-open");
let failed = 0;
const check = (label, cond, detail = "") => {
  if (!cond) failed++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : `  <- ${detail}`}`);
};

const sandbox = mkdtempSync(join(tmpdir(), "stackmap-hooks-"));
const env = { ...process.env, STACKMAP_CONFIG: join(sandbox, "config.json") };
writeFileSync(env.STACKMAP_CONFIG, "{}");
const run = (script, input, extraEnv = {}) =>
  crossSpawn.sync(runner, script === null ? [] : [script], {
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
    env: { ...env, ...extraEnv },
  });
// The fixture's git must not pick up your own settings, such as one to sign every commit with your key: they
// come from your global config and from GIT_* variables, which outrank the repo's own. HOME stays, because the
// launchers look for node there.
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
gitEnv.GIT_CONFIG_GLOBAL = join(sandbox, "gitconfig");
writeFileSync(gitEnv.GIT_CONFIG_GLOBAL, "");
const git = (args, cwd) => execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

try {
  console.log("-- hook-open: fails open, visibly --");
  for (const [label, script, pattern] of [
    ["no script named", null, /no hook script named/],
    ["path-escaping script name", "../bin/sm.mjs", /invalid hook script name/],
    ["missing script", "does-not-exist.mjs", /does-not-exist\.mjs is missing/],
  ]) {
    const r = run(script, "{}");
    let msg = null;
    try {
      msg = JSON.parse(r.stdout).systemMessage;
    } catch {
      // reported below
    }
    check(`${label}: exits 1 (non-blocking), not 0`, r.status === 1, `exit ${r.status}`);
    check(`${label}: tells the user in a systemMessage`, pattern.test(msg ?? ""), r.stdout.slice(0, 160));
  }

  console.log("\n-- config.example.json stays valid --");
  {
    // An example that drifts from hook-config.mjs makes every guard fail closed for anyone who copies it.
    const example = join(scripts, "..", "config.example.json");
    const guarded = crossSpawn.sync(join(scripts, "guard"), ["guard.mjs"], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", cwd: sandbox, tool_input: { command: "ls" } }),
      encoding: "utf8",
      env: { ...env, STACKMAP_CONFIG: example },
    });
    check("the guard accepts config.example.json", guarded.status === 0, `exit ${guarded.status}: ${guarded.stderr.trim().slice(0, 200)}`);
    const rules = run("house-rules.mjs", { hook_event_name: "SessionStart", cwd: sandbox }, { STACKMAP_CONFIG: example });
    check("house-rules accepts config.example.json", rules.status === 0 && rules.stdout.includes("additionalContext"), `exit ${rules.status}: ${rules.stdout.slice(0, 200)}`);
  }

  console.log("\n-- freshness.mjs: states the repo position, and what it could not check --");
  {
    const origin = join(sandbox, "origin.git");
    const repo = join(sandbox, "repo");
    git(["init", "-q", "--bare", "-b", "main", origin], sandbox);
    git(["init", "-q", "-b", "main", repo], sandbox);
    git(["config", "user.email", "t@t"], repo);
    git(["config", "user.name", "t"], repo);
    writeFileSync(join(repo, "a.txt"), "a\n");
    git(["add", "a.txt"], repo);
    git(["commit", "-q", "-m", "first"], repo);
    git(["remote", "add", "origin", origin], repo);
    git(["push", "-q", "-u", "origin", "main"], repo);
    const head = git(["rev-parse", "--short", "HEAD"], repo).trim();

    const session = (cwd) => run("freshness.mjs", { hook_event_name: "SessionStart", source: "startup", cwd });
    const contextOf = (r) => {
      try {
        return JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
      } catch {
        return null;
      }
    };

    let r = session(repo);
    let ctx = contextOf(r);
    check("reports branch, upstream, and HEAD", r.status === 0 && ctx?.includes("Branch: main") && ctx?.includes("origin/main — 0 ahead, 0 behind") && ctx?.includes(`HEAD: ${head}`), ctx ?? r.stdout);
    check("no fetch warning when the fetch worked", !ctx?.includes("git fetch failed"));

    writeFileSync(join(repo, "b.txt"), "b\n");
    ctx = contextOf(session(repo));
    check("counts uncommitted files", ctx?.includes("Uncommitted changes: 1 file(s)"), ctx);

    git(["remote", "set-url", "origin", join(sandbox, "gone.git")], repo);
    ctx = contextOf(session(repo));
    check("a failed fetch is stated, not swallowed", /WARNING: git fetch failed/.test(ctx ?? ""), ctx);
    check("…and the counts are marked as possibly stale", /may be stale/.test(ctx ?? ""), ctx);

    r = session(sandbox);
    check("not a repo: says nothing, exits 0", r.status === 0 && r.stdout.trim() === "", `exit ${r.status}, stdout ${r.stdout.slice(0, 80)}`);

    r = run("freshness.mjs", "{not json");
    check("unreadable payload: fails open with exit 1", r.status === 1, `exit ${r.status}`);
    check("unreadable payload: tells the user instead of guessing a cwd", /"systemMessage":"stackmap freshness:/.test(r.stdout), r.stdout.slice(0, 120));
  }

  console.log("\n-- fetch-sanity.mjs: warns on a success that isn't one --");
  {
    const fetched = (tool_response) => ({ hook_event_name: "PostToolUse", tool_name: "WebFetch", tool_input: { url: "https://example.test/a" }, tool_response });
    const real = "genuine article content about the topic that was asked for. ".repeat(5);

    let r = run("fetch-sanity.mjs", fetched({ content: "Please sign in to continue reading this article." }));
    check("login wall warns Claude (exit 2)", r.status === 2, `exit ${r.status}`);
    check("login wall names the url and says to check before concluding", /example\.test/.test(r.stderr) && /before drawing conclusions/.test(r.stderr), r.stderr);

    r = run("fetch-sanity.mjs", fetched({ content: real }));
    check("genuine content passes quietly", r.status === 0 && r.stderr.trim() === "", `exit ${r.status}`);

    r = run("fetch-sanity.mjs", fetched({ content: "The page lists version 4.2." }));
    check("a short answer with no marker passes quietly", r.status === 0 && r.stderr.trim() === "", `exit ${r.status}: ${r.stderr}`);

    r = run("fetch-sanity.mjs", { hook_event_name: "PostToolUse", tool_name: "mcp__x64dbg__read_memory", tool_input: { address: "0x7FF6A0001000", size: 16 }, tool_response: "48 89 5C 24 08 57 48 83 EC 20 48 8B D9 E8 00 00" });
    check("a short memory read passes quietly", r.status === 0 && r.stderr.trim() === "", `exit ${r.status}: ${r.stderr}`);

    r = run("fetch-sanity.mjs", fetched({ content: `${real} Are you a robot?` }));
    check("a bot check inside a long body still warns", r.status === 2, `exit ${r.status}`);

    r = run("fetch-sanity.mjs", fetched({ content: [{ text: real }] }));
    check("block-array response shape is understood", r.status === 0, `exit ${r.status}`);

    r = run("fetch-sanity.mjs", "{not json");
    check("malformed payload fails OPEN (exit 1, non-blocking)", r.status === 1, `exit ${r.status}`);
    check("malformed payload is reported in a systemMessage", /"systemMessage":"stackmap fetch-sanity:/.test(r.stdout), r.stdout.slice(0, 120));
  }

  console.log("\n-- plan-mode-import.mjs: offers the approved plan for import, never blocks --");
  {
    const S = await import(pathToFileURL(join(scripts, "plan-store.mjs")).href);
    const home = join(sandbox, "pm-home");
    mkdirSync(home);
    const plansDir = join(sandbox, "pm-plans");
    const config = join(sandbox, "pm-config.json");
    writeFileSync(config, JSON.stringify({ plans: { dir: plansDir } }));
    const pmEnv = { STACKMAP_CONFIG: config, HOME: home, USERPROFILE: home };
    const store = S.openStore(plansDir);
    const planFile = join(sandbox, "approved.md");
    const approved = "# Import plans\n\n- [x] research\n- [ ] write the hook\n  - with tests\n- [ ] document it\n";
    writeFileSync(planFile, approved);
    const sha = createHash("sha256").update(approved).digest("hex");
    const payload = (session_id, extra = {}, response = {}) => ({
      hook_event_name: "PostToolUse", tool_name: "ExitPlanMode", session_id, cwd: sandbox, transcript_path: join(sandbox, "t.jsonl"),
      permission_mode: "default", tool_input: {}, tool_response: { plan: approved, filePath: planFile, isAgent: false, hasTaskTool: true, ...response }, ...extra,
    });
    const hook = (input, env = pmEnv) => run("plan-mode-import.mjs", input, env);
    const out = (r) => {
      try {
        return JSON.parse(r.stdout);
      } catch {
        return null;
      }
    };
    const ctxOf = (r) => out(r)?.hookSpecificOutput?.additionalContext ?? null;
    const exact = (label, r, expected, systemMessage) => {
      const o = out(r);
      check(`${label}: exits 0`, r.status === 0, `exit ${r.status}: ${r.stdout}${r.stderr}`);
      check(`${label}: the exact text Claude sees`, o?.hookSpecificOutput?.hookEventName === "PostToolUse" && ctxOf(r) === expected, `got:\n${ctxOf(r) ?? r.stdout}\nexpected:\n${expected}`);
      check(`${label}: ${systemMessage === undefined ? "no" : "the expected"} message to the user`, o?.systemMessage === systemMessage, String(o?.systemMessage));
    };
    const reported = (label, r, expected) => {
      const o = out(r);
      check(`${label}: fails open with exit 1`, r.status === 1, `exit ${r.status}`);
      check(`${label}: tells the user exactly why, and Claude nothing`, o?.systemMessage === `stackmap plan-mode-import: ${expected}` && o?.hookSpecificOutput === undefined, `got ${o?.systemMessage ?? r.stdout}\nexpected stackmap plan-mode-import: ${expected}`);
    };
    const args = (fromTask) => JSON.stringify({ title: "<what the plan delivers>", deliverable: "<from the user's answer>", ...(fromTask ? { from_task: fromTask } : {}), plan_mode: { plan_file: planFile, sha256: sha } });
    const checkedLine = 'Not imported, already checked (only the user may mark a task already_done): line 3 "research".';
    const deliverableQ = "what closing it delivers: in-place (changes in the working copy), branch (repo, base ref, branch name), or document (absolute path)";
    const askLine = (what) => `Ask the user ${what}, then call plan_create with these arguments, filling in the placeholders (don't pass tasks):`;
    const after = "After the import, track the work with the plan_* tools; the plan file is not read again.";
    const NOT_OFFERED = "; the approved plan was not offered for import";

    exact("no active plan: a root plan", hook(payload("pm-root")), [
      "stackmap: import this approved plan as a new root plan; its 2 unchecked top-level checklist item(s) become the tasks.",
      checkedLine, askLine(deliverableQ), args(), after,
    ].join("\n"));

    const parent = S.createPlan(store, { session_id: "pm-child", agent_id: null }, { title: "Parent work", deliverable: { kind: "in-place" }, tasks: ["a", "b", "c"] });
    S.updateTask(store, { session_id: "pm-child", agent_id: null }, { id: parent.id, task: "t2", state: "doing" });
    exact("one doing task: a child of it", hook(payload("pm-child")), [
      `stackmap: import this approved plan as a child of the active plan "${parent.id}" at its doing task t2; its 2 unchecked top-level checklist item(s) become the tasks.`,
      checkedLine, askLine(deliverableQ), args("t2"), after,
    ].join("\n"));

    const idle = S.createPlan(store, { session_id: "pm-idle", agent_id: null }, { title: "Idle work", deliverable: { kind: "in-place" }, tasks: ["a"] });
    exact("no doing task: not imported, pointed at plan_create with from_task", hook(payload("pm-idle")), [
      `stackmap: this approved plan was not imported: the active plan "${idle.id}" has no task in state doing, so it isn't known which task it belongs under.`,
      checkedLine, askLine(`which task of "${idle.id}" it belongs under, and ${deliverableQ}`), args(`<task id of ${idle.id}>`), after,
    ].join("\n"));

    const busy = S.createPlan(store, { session_id: "pm-busy", agent_id: null }, { title: "Busy work", deliverable: { kind: "in-place" }, tasks: ["a", "b", "c"] });
    S.updateTask(store, { session_id: "pm-busy", agent_id: null }, { id: busy.id, task: "t1", state: "doing" });
    S.updateTask(store, { session_id: "pm-busy", agent_id: null }, { id: busy.id, task: "t3", state: "doing" });
    exact("two doing tasks: not imported, naming both", hook(payload("pm-busy")), [
      `stackmap: this approved plan was not imported: the active plan "${busy.id}" has 2 tasks in state doing (t1, t3), so it isn't known which task it belongs under.`,
      checkedLine, askLine(`which task of "${busy.id}" it belongs under, and ${deliverableQ}`), args(`<task id of ${busy.id}>`), after,
    ].join("\n"));

    const bare = "# Plan\n\n1. a numbered step\n- [x] done already\n- [ ]\n";
    writeFileSync(planFile, bare);
    exact("no unchecked checklist item: not imported, told to write one", hook(payload("pm-root", {}, { plan: bare })), [
      "stackmap: this approved plan was not imported: it has no unchecked top-level checklist item (`- [ ] …` at the start of a line) to become a task.",
      'Not imported, already checked (only the user may mark a task already_done): line 4 "done already".',
      "Not imported, no text: line 5.",
      "To import it, write the plan's tasks as a top-level checklist and have the plan approved again.",
    ].join("\n"));
    writeFileSync(planFile, approved);

    reported("the plan file changed after approval", hook(payload("pm-root", {}, { plan: `${approved}- [ ] added later\n` })),
      `the plan file ${planFile} no longer holds the approved plan (its text differs from tool_response.plan)${NOT_OFFERED}`);
    reported("no tool_response.filePath", hook(payload("pm-root", {}, { filePath: undefined })),
      `the ExitPlanMode result has no tool_response.filePath (got undefined), so the approved plan isn't in a file the server can check${NOT_OFFERED}`);
    reported("no tool_response.plan", hook(payload("pm-root", {}, { plan: null })), `the ExitPlanMode result has no tool_response.plan text (got null)${NOT_OFFERED}`);
    reported("no tool_response", hook({ ...payload("pm-root"), tool_response: undefined }), `the ExitPlanMode result has no tool_response object (got undefined)${NOT_OFFERED}`);
    reported("no session_id", hook(payload("")), `the payload has no session_id, so the session's active plan can't be found${NOT_OFFERED}`);
    reported("a payload for another tool", hook({ ...payload("pm-root"), tool_name: "Write" }), `called for "Write", not ExitPlanMode; check the hooks.json matcher${NOT_OFFERED}`);
    reported("a payload for another event", hook({ ...payload("pm-root"), hook_event_name: "PreToolUse" }), `expected a PostToolUse payload, got "PreToolUse"${NOT_OFFERED}`);
    reported("a plan file that can't be read", hook(payload("pm-root", {}, { filePath: join(sandbox, "gone.md") })),
      `plan file ${join(sandbox, "gone.md")} can't be read: ENOENT: no such file or directory, open '${join(sandbox, "gone.md")}'${NOT_OFFERED}`);
    const r = hook("{not json");
    check("unreadable payload: fails open with exit 1, reported to the user", r.status === 1 && /^stackmap plan-mode-import: unreadable hook payload/.test(out(r)?.systemMessage ?? ""), r.stdout);

    const notOffered = (label, r, expected) => {
      const o = out(r);
      check(`${label}: exits 0, tells the user, and Claude nothing`, r.status === 0 && o?.systemMessage === `stackmap plan-mode-import: ${expected}` && o?.hookSpecificOutput === undefined, r.stdout);
    };
    notOffered("a teammate's plan awaiting the lead", hook(payload("pm-root", {}, { awaitingLeaderApproval: true, isAgent: true })), "the plan was sent to the team lead and isn't approved yet; it was not offered for import.");
    notOffered("a subagent's plan", hook(payload("pm-root", { agent_id: "agent-7", agent_type: "Plan" }, { isAgent: true })), "a subagent's plan (agent agent-7) was approved; only the main conversation's plans are offered for import.");

    const badConfig = join(sandbox, "pm-bad-config.json");
    writeFileSync(badConfig, JSON.stringify({ plans: { dir: "relative/plans" } }));
    reported("an invalid plans section", hook(payload("pm-root"), { ...pmEnv, STACKMAP_CONFIG: badConfig }),
      `the plan store can't be read: config at ${badConfig} is invalid:\n  - plans.dir: must be absolute or start with ~/ (hooks run with the project as cwd), got "relative/plans"${NOT_OFFERED}`);
    const fileAsDir = join(sandbox, "pm-plans-is-a-file");
    writeFileSync(fileAsDir, "");
    const fileConfig = join(sandbox, "pm-file-config.json");
    writeFileSync(fileConfig, JSON.stringify({ plans: { dir: fileAsDir } }));
    const rf = hook(payload("pm-root"), { ...pmEnv, STACKMAP_CONFIG: fileConfig });
    check("a plans directory that is a file: fails open with exit 1", rf.status === 1, `exit ${rf.status}`);
    check("…naming the store and the error", /^stackmap plan-mode-import: the plan store can't be read: ENOTDIR/.test(out(rf)?.systemMessage ?? ""), rf.stdout);

    writeFileSync(join(plansDir, "broken.json"), "{nope");
    exact("an unreadable plan file: Claude still gets the instructions, the user is told", hook(payload("pm-root")), [
      "stackmap: import this approved plan as a new root plan; its 2 unchecked top-level checklist item(s) become the tasks.",
      checkedLine, askLine(deliverableQ), args(), after,
    ].join("\n"), `stackmap plan-mode-import: 1 file(s) in the plans directory can't be read as plans, so an active plan among them wasn't seen: ${join(plansDir, "broken.json")}`);
  }
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall informational-hook checks passed" : `\n${failed} check(s) failed`);
process.exitCode = failed === 0 ? 0 : 1;
