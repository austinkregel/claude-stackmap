#!/usr/bin/env node
/**
 * Suite for scripts/plan-store.mjs: the `plans` config section, record validation, storage, and the
 * lifecycle rules (nesting, ownership, final states, closing), and the plan-mode import (task
 * extraction, the sha256 check, the recorded source). No build needed. Every check runs
 * against a temporary config, HOME, and plans directory.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scripts = dirname(fileURLToPath(import.meta.url));
let failed = 0;
const check = (label, cond, detail = "") => {
  if (!cond) failed++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : `  <- ${detail}`}`);
};
/** The error a call throws, or null. */
const thrown = (fn) => {
  try {
    fn();
    return null;
  } catch (err) {
    return err;
  }
};

const sandbox = mkdtempSync(join(tmpdir(), "stackmap-plans-"));
const home = join(sandbox, "home");
mkdirSync(home);
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.STACKMAP_CONFIG = join(sandbox, "config.json");
delete process.env.XDG_CONFIG_HOME;
// Git settings can also arrive as GIT_* variables, such as one to sign every commit, and they outrank the
// fixture repo's own config. The temporary HOME has no key to sign with.
for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key];

const S = await import(pathToFileURL(join(scripts, "plan-store.mjs")).href);
const { PlanError } = S;
const { ConfigError } = await import(pathToFileURL(join(scripts, "hook-config.mjs")).href);
const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const main = { session_id: "session-a", agent_id: null };
const other = { session_id: "session-b", agent_id: null };
const sub = { session_id: "session-a", agent_id: "agent-1" };
const inPlace = { kind: "in-place" };

try {
  console.log("-- plans config section --");
  {
    const cfg = (obj) => writeFileSync(process.env.STACKMAP_CONFIG, typeof obj === "string" ? obj : JSON.stringify(obj));
    check("no config file: the default under the home directory", S.plansDir() === join(home, ".config", "stackmap", "plans"), S.plansDir());
    cfg({});
    check("config without a plans section: the default", S.plansDir() === join(home, ".config", "stackmap", "plans"));
    cfg({ plans: { dir: join(sandbox, "p") } });
    check("an absolute plans.dir is used", S.plansDir() === join(sandbox, "p"));
    cfg({ plans: { dir: "~/plans-here" } });
    check("~/ is expanded", S.plansDir() === join(home, "plans-here"));
    cfg({ plans: {} });
    check("an empty plans section: the default", S.plansDir() === join(home, ".config", "stackmap", "plans"));
    for (const [label, body, pattern] of [
      ["a relative plans.dir", { plans: { dir: "plans" } }, /must be absolute or start with ~\//],
      ["an unknown key", { plans: { dir: "~/p", folder: "x" } }, /plans\.folder: unknown key/],
      ["plans not an object", { plans: "~/p" }, /plans: expected an object/],
      ["an empty plans.dir", { plans: { dir: "" } }, /expected a non-empty path/],
      ["invalid JSON", "{nope", /not valid JSON/],
    ]) {
      cfg(body);
      const err = thrown(() => S.plansDir());
      check(`${label}: a ConfigError naming it, never the default`, err instanceof ConfigError && pattern.test(err.message), err?.message ?? "(no error)");
    }
    process.env.STACKMAP_CONFIG = join(scripts, "..", "config.example.json");
    const fromExample = thrown(() => S.plansDir()) ?? S.plansDir();
    check("config.example.json's plans section is valid", fromExample === join(home, ".config", "stackmap", "plans"), String(fromExample));
    process.env.STACKMAP_CONFIG = join(sandbox, "config.json");
    cfg({});
  }

  console.log("\n-- storage --");
  const dir = join(sandbox, "plans");
  const store = S.openStore(dir);
  check("a missing plans directory is an empty store", store.list().plans.length === 0 && store.list().malformed.length === 0);
  check("a relative store directory is refused", thrown(() => new S.PlanStore("plans")) instanceof PlanError);
  check("an id that could leave the directory is refused", /invalid plan id/.test(thrown(() => store.get("../x"))?.message ?? ""));
  check("an unknown id is an error", /no plan "nope"/.test(thrown(() => store.get("nope"))?.message ?? ""));
  check("a call without identity names the hook", /plan-identity hook/.test(thrown(() => S.createPlan(store, { session_id: "" }, { title: "x", deliverable: inPlace }))?.message ?? ""));

  console.log("\n-- create and nest --");
  const root = S.createPlan(store, main, { title: "Ship the feature", deliverable: inPlace, tasks: ["design", "build", "test"] });
  check("a root plan is written and reads back identical", JSON.stringify(store.get(root.id)) === JSON.stringify(root));
  check("the root plan is active and owned by its session", root.status === "active" && root.owner.session_id === "session-a" && root.parent === null);
  check("tasks are numbered t1… and start as todo", root.tasks.map((t) => `${t.id}:${t.state}`).join() === "t1:todo,t2:todo,t3:todo");
  check("the file on disk is valid", S.validatePlan(JSON.parse(readFileSync(join(dir, `${root.id}.json`), "utf8"))).length === 0);
  check("a second root plan in the same session is refused", /already has active plan/.test(thrown(() => S.createPlan(store, main, { title: "Another", deliverable: inPlace }))?.message ?? ""));
  check("a plan needs a deliverable", /deliverable: required/.test(thrown(() => S.createPlan(store, other, { title: "No deliverable" }))?.message ?? ""));
  check("a deliverable of an unknown kind is refused", /deliverable\.kind/.test(thrown(() => S.createPlan(store, other, { title: "x", deliverable: { kind: "pr" } }))?.message ?? ""));
  check("a document deliverable needs an absolute path", /absolute file path/.test(thrown(() => S.createPlan(store, other, { title: "x", deliverable: { kind: "document", path: "notes.md" } }))?.message ?? ""));

  check("a child without from_task is refused (no default resume point)", /from_task: required/.test(thrown(() => S.createChild(store, main, { title: "Side quest", deliverable: inPlace }))?.message ?? ""));
  check("a child from an unknown task is refused", /has no task "t9"/.test(thrown(() => S.createChild(store, main, { title: "Side quest", deliverable: inPlace, from_task: "t9" }))?.message ?? ""));
  const { plan: child, parent } = S.createChild(store, main, { title: "Side quest", deliverable: inPlace, from_task: "t2", tasks: ["dig in"] });
  check("the child links to its parent task", child.parent?.plan === root.id && child.parent?.task === "t2");
  check("the parent is paused at that task and lists the child", parent.status === "paused" && parent.resume_at === "t2" && parent.tasks[1].children.includes(child.id));
  check("the child is now the session's active plan", S.activePlan(store, "session-a")?.id === child.id);

  console.log("\n-- tasks --");
  let r = S.addTasks(store, main, { id: child.id, tasks: ["write it up"] });
  check("tasks are appended with the next number", r.added.join() === "t2" && r.plan.tasks.map((t) => t.id).join() === "t1,t2");
  r = S.addTasks(store, main, { id: child.id, tasks: ["check first"], after: "t1" });
  check("tasks can be inserted after a task", r.plan.tasks.map((t) => t.id).join() === "t1,t3,t2");
  check("another session can't add tasks", /owned by session session-a/.test(thrown(() => S.addTasks(store, other, { id: child.id, tasks: ["x"] }))?.message ?? ""));
  check("done without evidence is refused", /needs evidence/.test(thrown(() => S.updateTask(store, main, { id: child.id, task: "t1", state: "done" }))?.message ?? ""));
  check("a user-only state is refused here", /use plan_resolve_task/.test(thrown(() => S.updateTask(store, main, { id: child.id, task: "t1", state: "not_needed" }))?.message ?? ""));
  check("evidence without done is refused", /only given when marking a task done/.test(thrown(() => S.updateTask(store, main, { id: child.id, task: "t1", state: "doing", evidence: "x" }))?.message ?? ""));
  S.updateTask(store, main, { id: child.id, task: "t1", state: "doing" });
  r = S.updateTask(store, main, { id: child.id, task: "t1", state: "done", evidence: "test run 12 passed" });
  check("done with evidence is recorded", r.task.state === "done" && r.task.evidence === "test run 12 passed");
  check("a final task doesn't change", /already done/.test(thrown(() => S.updateTask(store, main, { id: child.id, task: "t1", text: "renamed" }))?.message ?? ""));

  const resolveArgs = { id: child.id, tasks: ["t3"], state: "not_needed", reason: "covered by t1", user_quote: "skip the check", transcript_uuid: "uuid-1" };
  check("a subagent can't resolve tasks", /subagent can't/.test(thrown(() => S.resolveTasks(store, sub, resolveArgs))?.message ?? ""));
  check("resolving needs the user's quote", /user_quote: required/.test(thrown(() => S.resolveTasks(store, main, { ...resolveArgs, user_quote: "" }))?.message ?? ""));
  check("resolving to done is refused", /state: expected one of/.test(thrown(() => S.resolveTasks(store, main, { ...resolveArgs, state: "done" }))?.message ?? ""));
  const before = readFileSync(join(dir, `${child.id}.json`), "utf8");
  check("a batch containing a final task changes nothing", /already final: t1/.test(thrown(() => S.resolveTasks(store, main, { ...resolveArgs, tasks: ["t3", "t1"] }))?.message ?? "") && readFileSync(join(dir, `${child.id}.json`), "utf8") === before);
  r = S.resolveTasks(store, main, resolveArgs);
  check("a resolved task records the reason, quote and transcript uuid", r.plan.tasks.find((t) => t.id === "t3")?.resolution?.user_quote === "skip the check" && r.plan.tasks.find((t) => t.id === "t3").state === "not_needed");

  console.log("\n-- closing --");
  let err = thrown(() => S.closePlan(store, main, { id: root.id, summary: "done" }));
  check("a parent with an open child can't close, and the error names the child", err?.message.includes(`open child plans: ${child.id} (active)`), err?.message);
  check("…and names its open tasks", err?.message.includes("open tasks: t1 (todo), t2 (todo), t3 (todo)"), err?.message);
  check("closing needs a summary", /summary: required/.test(thrown(() => S.closePlan(store, main, { id: child.id, summary: "" }))?.message ?? ""));
  err = thrown(() => S.closePlan(store, main, { id: child.id, summary: "done" }));
  check("a plan with an open task can't close", err?.message.includes("open tasks: t2 (todo)"), err?.message);
  S.updateTask(store, main, { id: child.id, task: "t2", state: "done", evidence: "notes.md written" });
  const closed = S.closePlan(store, main, { id: child.id, summary: "side quest finished" });
  check("the child closes", closed.plan.status === "closed" && closed.plan.closed?.summary === "side quest finished");
  check("the parent resumes at its task", closed.resumed?.plan === root.id && closed.resumed?.task === "t2");
  const resumed = store.get(root.id);
  check("the parent is active again and its resume point is cleared", resumed.status === "active" && resumed.resume_at === null);
  check("a closed plan can't change", /is closed/.test(thrown(() => S.addTasks(store, main, { id: child.id, tasks: ["x"] }))?.message ?? ""));
  check("a closed plan can't be selected", /is closed/.test(thrown(() => S.selectPlan(store, main, { id: child.id }))?.message ?? ""));

  console.log("\n-- selecting and taking over --");
  const other1 = S.createPlan(store, other, { title: "Other work", deliverable: inPlace, tasks: ["a"] });
  const nested = S.createChild(store, other, { title: "Other child", deliverable: inPlace, from_task: "t1" }).plan;
  err = thrown(() => S.selectPlan(store, main, { id: nested.id }));
  check("another session's plan isn't taken without take_over, and the owner is named", /owned by session session-b/.test(err?.message ?? "") && /take_over/.test(err?.message ?? ""), err?.message);
  check("take_over must be a boolean", /take_over: expected true or false/.test(thrown(() => S.selectPlan(store, main, { id: nested.id, take_over: "yes" }))?.message ?? ""));
  check("a subagent can't take a plan over", /subagent can't take/.test(thrown(() => S.selectPlan(store, sub, { id: nested.id, take_over: true }))?.message ?? ""));
  const taken = S.selectPlan(store, main, { id: nested.id, take_over: true });
  check("take_over moves the whole open tree", taken.moved.sort().join() === [other1.id, nested.id].sort().join() && taken.movedFrom === "session-b", JSON.stringify(taken));
  check("the taken plan is active; this session's previous plan is paused", taken.plan.status === "active" && taken.paused === root.id && store.get(root.id).status === "paused");
  check("both plans now belong to this session", store.get(other1.id).owner.session_id === "session-a" && store.get(nested.id).owner.session_id === "session-a");
  check("the previous owner's next write is refused, naming the new owner", /owned by session session-a/.test(thrown(() => S.addTasks(store, other, { id: other1.id, tasks: ["x"] }))?.message ?? ""));
  check("the session has exactly one active plan", S.activePlan(store, "session-a")?.id === nested.id);
  const back = S.selectPlan(store, main, { id: root.id });
  check("selecting back pauses the other plan", back.plan.status === "active" && back.paused === nested.id && store.get(nested.id).status === "paused");

  console.log("\n-- deliverables --");
  {
    const docPath = join(sandbox, "findings.md");
    const docPlan = S.createPlan(store, { session_id: "session-doc", agent_id: null }, { title: "Research", deliverable: { kind: "document", path: docPath }, tasks: ["read"] });
    const docActor = { session_id: "session-doc", agent_id: null };
    S.updateTask(store, docActor, { id: docPlan.id, task: "t1", state: "done", evidence: "read the sources" });
    err = thrown(() => S.closePlan(store, docActor, { id: docPlan.id, summary: "findings" }));
    check("a missing document blocks closing", /findings\.md can't be read/.test(err?.message ?? ""), err?.message);
    writeFileSync(docPath, "# Findings\n");
    check("an existing document lets it close", S.closePlan(store, docActor, { id: docPlan.id, summary: "findings" }).plan.status === "closed");

    const repo = join(sandbox, "repo");
    mkdirSync(repo);
    git(["init", "-q", "-b", "trunk"], repo);
    git(["config", "user.email", "t@t"], repo);
    git(["config", "user.name", "t"], repo);
    writeFileSync(join(repo, "a.txt"), "a\n");
    git(["add", "a.txt"], repo);
    git(["commit", "-q", "-m", "first"], repo);
    const d = (branch, base = "trunk") => ({ kind: "branch", repo, base, branch });
    check("an unknown branch is reported", S.deliverableProblem(d(null)) === "the deliverable branch isn't known yet");
    check("a branch that doesn't exist is reported", /doesn't exist/.test(S.deliverableProblem(d("feature")) ?? ""));
    git(["branch", "feature"], repo);
    check("a branch with no commits beyond its base is reported", /no commits beyond trunk/.test(S.deliverableProblem(d("feature")) ?? ""));
    git(["checkout", "-q", "feature"], repo);
    writeFileSync(join(repo, "b.txt"), "b\n");
    git(["add", "b.txt"], repo);
    git(["commit", "-q", "-m", "second"], repo);
    check("a branch with commits beyond its base is delivered", S.deliverableProblem(d("feature")) === null);
    check("an unknown base is reported, not treated as delivered", /can't compare feature with its base nope/.test(S.deliverableProblem(d("feature", "nope")) ?? ""));
  }

  console.log("\n-- handed-off plans --");
  {
    const actor = { session_id: "session-h", agent_id: null };
    const h = S.createPlan(store, actor, { title: "Handed off", deliverable: inPlace, tasks: ["x"] });
    h.executor = { kind: "subagent", agent_id: "agent-9", worktree: null, branch: null };
    h.tasks[0] = { ...h.tasks[0], state: "done", evidence: "commit abc" };
    store.save(h);
    check("the main conversation can't close a handed-off plan before delivery", /hasn't been delivered/.test(thrown(() => S.closePlan(store, actor, { id: h.id, summary: "x" }))?.message ?? ""));
    check("another agent can't change a handed-off plan", /handed to agent agent-9/.test(thrown(() => S.addTasks(store, { session_id: "session-h", agent_id: "agent-2" }, { id: h.id, tasks: ["y"] }))?.message ?? ""));
  }

  console.log("\n-- unreadable plan files are reported, never skipped --");
  {
    const bad = S.openStore(join(sandbox, "bad"));
    const good = S.createPlan(bad, main, { title: "Fine", deliverable: inPlace });
    const write = (name, body) => writeFileSync(join(bad.dir, name), typeof body === "string" ? body : JSON.stringify(body));
    write("broken.json", "{not json");
    write("extra-key.json", { ...good, id: "extra-key", color: "red" });
    write("wrong-id.json", good);
    write("notes.txt", "hello");
    write(".tmp-fine-1-abcd", "{}");
    write("done-no-evidence.json", { ...good, id: "done-no-evidence", tasks: [{ id: "t1", text: "x", state: "done", evidence: null, resolution: null, children: [] }] });
    const { plans, malformed } = bad.list();
    const why = (name) => malformed.find((m) => m.file.endsWith(name))?.error ?? "";
    check("the valid plan is listed", plans.length === 1 && plans[0].id === good.id, plans.map((p) => p.id).join());
    check("invalid JSON is reported", /can't be read/.test(why("broken.json")), why("broken.json"));
    check("an unknown key is reported", /plan\.color: unknown key/.test(why("extra-key.json")), why("extra-key.json"));
    check("an id that doesn't match the file name is reported", /does not match its file name/.test(why("wrong-id.json")), why("wrong-id.json"));
    check("a stray file is reported", /not a plan file name/.test(why("notes.txt")), why("notes.txt"));
    check("a leftover temporary file is reported", /temporary file/.test(why(".tmp-fine-1-abcd")), why(".tmp-fine-1-abcd"));
    check("a done task without evidence is reported", /needs evidence/.test(why("done-no-evidence.json")), why("done-no-evidence.json"));
    check("get() throws for an unreadable plan", /is invalid/.test(thrown(() => bad.get("extra-key"))?.message ?? ""));
    check("save() refuses an invalid plan", /refusing to save/.test(thrown(() => bad.save({ ...good, status: "open" }))?.message ?? ""));
    check("a user-only state without a resolution is invalid", S.validatePlan({ ...good, tasks: [{ id: "t1", text: "x", state: "wont_deliver", evidence: null, resolution: null, children: [] }] }).some((i) => /needs a resolution/.test(i)));
    check("status closed and the closed record agree", S.validatePlan({ ...good, status: "closed" }).some((i) => /set exactly when status is closed/.test(i)));
  }

  console.log("\n-- plan-mode import: extracting tasks --");
  {
    const t = (lines) => S.planModeTasks(lines.join("\n"));
    let x = t(["# Plan", "", "- [ ] first", "* [ ] second", "+ [ ] third", "- plain bullet", "1. [ ] numbered", "  - [ ] indented"]);
    check("unchecked top-level items with -, * and + become tasks; plain, numbered and indented items don't", JSON.stringify(x.tasks) === JSON.stringify(["first", "second", "third"]), JSON.stringify(x));
    x = t(["- [ ] Build the importer", "  - [ ] parse checklists", "    - detail", "  more text", "", "  - [x] already nested", "- [ ] Test it"]);
    check("nested items and continuation lines are folded into their parent task's text",
      x.tasks[0] === "Build the importer\n- [ ] parse checklists\n  - detail\nmore text\n\n- [x] already nested" && x.tasks[1] === "Test it" && x.notImported.length === 0, JSON.stringify(x));
    x = t(["- [x] set up the repo", "  - with a nested line", "- [X] write the readme", "- [ ] ship"]);
    check("checked items, x or X, are not imported and are reported with their line", x.tasks.join() === "ship" &&
      JSON.stringify(x.notImported) === JSON.stringify([{ line: 1, text: "set up the repo", reason: "checked" }, { line: 3, text: "write the readme", reason: "checked" }]), JSON.stringify(x));
    x = t(["```markdown", "- [ ] inside a backtick fence", "```", "~~~", "- [ ] inside a tilde fence", "```", "- [ ] still inside: a ``` line doesn't close a ~~~ fence", "~~~", "- [ ] after the fences"]);
    check("checklist-looking lines inside fenced code blocks are ignored", x.tasks.join() === "after the fences" && x.notImported.length === 0, JSON.stringify(x));
    x = t(["- [ ] with code", "  ```", "  - [ ] a line inside the item's fence", "", "  ```", "- [ ] next"]);
    check("a fence opened inside an item stays part of that item", x.tasks.length === 2 && x.tasks[0] === "with code\n```\n- [ ] a line inside the item's fence\n\n```" && x.tasks[1] === "next", JSON.stringify(x));
    x = t(["- [ ] with code", "  ```", "- [ ] at column 0 inside the item's fence", "  ```", "- [ ] next"]);
    check("…even a column-0 checklist line inside that fence", x.tasks.length === 2 && x.tasks[0].includes("- [ ] at column 0 inside the item's fence") && x.tasks[1] === "next", JSON.stringify(x));
    x = t(["- [ ] open fence below", "```", "- [ ] never closed"]);
    check("a fence left open runs to the end", x.tasks.join() === "open fence below", JSON.stringify(x));
    x = S.planModeTasks("- [ ] windows\r\n  - nested\r\n- [ ] line endings\r\n");
    check("CRLF line endings", JSON.stringify(x.tasks) === JSON.stringify(["windows\n- nested", "line endings"]), JSON.stringify(x));
    x = t(["- [ ]", "- [ ]   ", "- [ ]text-without-space", "- [ ] real"]);
    check("an item with no text is reported as empty, not imported; a box without a space after it isn't an item",
      x.tasks.join() === "real" && JSON.stringify(x.notImported) === JSON.stringify([{ line: 1, text: "", reason: "empty" }, { line: 2, text: "", reason: "empty" }]), JSON.stringify(x));
    x = t(["# Plan", "1. Do this", "2. Then that"]);
    check("a plan with no checklist yields no tasks", x.tasks.length === 0 && x.notImported.length === 0, JSON.stringify(x));
    check("a non-string plan is refused", thrown(() => S.planModeTasks(null)) instanceof PlanError);
  }

  console.log("\n-- plan-mode import: plan_create with plan_mode --");
  {
    const pm = S.openStore(join(sandbox, "pm-plans"));
    const actor = { session_id: "session-pm", agent_id: null };
    const planFile = join(sandbox, "approved-plan.md");
    const approved = "# Import plans\n\n- [x] research\n- [ ] write the hook\n  - with tests\n- [ ] document it\n";
    writeFileSync(planFile, approved);
    const { sha256, text } = S.readPlanFile(planFile);
    check("readPlanFile hashes the bytes on disk", text === approved && sha256 === createHash("sha256").update(approved).digest("hex"));
    check("readPlanFile refuses a relative path", /expected an absolute path/.test(thrown(() => S.readPlanFile("plan.md"))?.message ?? ""));
    check("readPlanFile names a file that can't be read", /can't be read/.test(thrown(() => S.readPlanFile(join(sandbox, "nope.md")))?.message ?? ""));

    const args = { title: "Import plans", deliverable: inPlace, plan_mode: { plan_file: planFile, sha256 } };
    check("tasks alongside plan_mode is refused", /tasks: not accepted with plan_mode/.test(thrown(() => S.createPlan(pm, actor, { ...args, tasks: ["x"] }))?.message ?? ""));
    check("an empty tasks list alongside plan_mode is refused too", /tasks: not accepted with plan_mode/.test(thrown(() => S.createPlan(pm, actor, { ...args, tasks: [] }))?.message ?? ""));
    check("plan_mode with an unknown key is refused", /plan_mode\.extra: unknown key/.test(thrown(() => S.createPlan(pm, actor, { ...args, plan_mode: { ...args.plan_mode, extra: 1 } }))?.message ?? ""));
    check("plan_mode without sha256 is refused", /plan_mode\.sha256: missing/.test(thrown(() => S.createPlan(pm, actor, { ...args, plan_mode: { plan_file: planFile } }))?.message ?? ""));
    check("plan_mode with a malformed sha256 is refused", /expected a sha256 hex digest/.test(thrown(() => S.createPlan(pm, actor, { ...args, plan_mode: { plan_file: planFile, sha256: "abc" } }))?.message ?? ""));
    const stale = "0".repeat(64);
    err = thrown(() => S.createPlan(pm, actor, { ...args, plan_mode: { plan_file: planFile, sha256: stale } }));
    check("a sha256 that differs from the file's is refused, naming both hashes", err instanceof PlanError && err.message.includes(`sha256 now ${sha256}, approved ${stale}`) && err.message.includes("nothing was created"), err?.message);
    check("…and nothing was written", pm.list().plans.length === 0);

    const root = S.createPlan(pm, actor, args, new Date("2026-12-11T10:00:00.000Z"));
    check("the import's tasks are the unchecked top-level items, nested lines folded in", JSON.stringify(root.tasks.map((t) => [t.id, t.text, t.state])) === JSON.stringify([["t1", "write the hook\n- with tests", "todo"], ["t2", "document it", "todo"]]), JSON.stringify(root.tasks));
    check("the source is recorded as plan-mode with one revision", JSON.stringify(root.source) === JSON.stringify({ kind: "plan-mode", revisions: [{ sha256, text: approved, plan_file: planFile, at: "2026-12-11T10:00:00.000Z" }] }), JSON.stringify(root.source));
    check("the imported plan is a valid record on disk", S.validatePlan(JSON.parse(readFileSync(join(pm.dir, `${root.id}.json`), "utf8"))).length === 0 && root.parent === null && root.status === "active");

    S.updateTask(pm, actor, { id: root.id, task: "t1", state: "doing" });
    const second = join(sandbox, "approved-child.md");
    writeFileSync(second, "Found a side issue.\n\n- [ ] dig into it\n");
    const { plan: child, parent } = S.createChild(pm, actor, { title: "Side issue", deliverable: inPlace, from_task: "t1", plan_mode: { plan_file: second, sha256: S.readPlanFile(second).sha256 } });
    check("an import under the doing task becomes its child", child.parent?.plan === root.id && child.parent?.task === "t1" && parent.status === "paused" && parent.tasks[0].children.includes(child.id), JSON.stringify(child.parent));
    check("the child's tasks and source come from its plan file", child.tasks.map((t) => t.text).join() === "dig into it" && child.source.kind === "plan-mode" && child.source.revisions[0].plan_file === second);

    const empty = join(sandbox, "no-checklist.md");
    writeFileSync(empty, "# Plan\n\n- [x] done already\n1. a numbered step\n");
    err = thrown(() => S.createPlan(pm, { session_id: "session-pm2", agent_id: null }, { title: "x", deliverable: inPlace, plan_mode: { plan_file: empty, sha256: S.readPlanFile(empty).sha256 } }));
    check("a plan file with no unchecked top-level item is refused with the reason", /no unchecked top-level checklist item/.test(err?.message ?? "") && /1 checked item\(s\) are never imported/.test(err?.message ?? ""), err?.message);
  }

  console.log("\n-- plan-store.d.mts declares every export --");
  {
    const names = (text, re) => [...text.matchAll(re)].map((m) => m[1]).sort().join();
    const js = names(readFileSync(join(scripts, "plan-store.mjs"), "utf8"), /^export (?:class|function|const) (\w+)/gm);
    const dts = names(readFileSync(join(scripts, "plan-store.d.mts"), "utf8"), /^export (?:class|function|const) (\w+)/gm);
    check("the export lists agree", js === dts, `js: ${js}\nd.mts: ${dts}`);
    check("the runtime exports match the source", Object.keys(S).sort().join() === js, Object.keys(S).sort().join());
  }
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}

check("the sandbox is removed", !existsSync(sandbox));
console.log(failed === 0 ? "\nall plan-store checks passed" : `\n${failed} check(s) failed`);
process.exitCode = failed === 0 ? 0 : 1;
