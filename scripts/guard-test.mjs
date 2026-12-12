#!/usr/bin/env node
/**
 * Suite for the destructive-command guard (guard.mjs) and its guard wrapper (scripts/guard, or guard.cmd on Windows), including every
 * fail-closed path, and for plan-identity.mjs, which stamps the caller into every plan tool call. Uses a temporary $STACKMAP_CONFIG, never the real one.
 */
import { execFileSync } from "node:child_process";
import crossSpawn from "cross-spawn";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const guard = join(dirname(fileURLToPath(import.meta.url)), "guard");
const BLOCK = 2, ALLOW = 0;
let failed = 0;

const sandbox = mkdtempSync(join(tmpdir(), "stackmap-guard-"));
const configPath = join(sandbox, "config.json");
const env = { ...process.env, STACKMAP_CONFIG: configPath };
const setConfig = (obj) => writeFileSync(configPath, JSON.stringify(obj));

function run(payload, { raw = false, script = "guard.mjs", pathFirst } = {}) {
  const args = script === null ? [] : [script];
  const runEnv = { ...env };
  if (pathFirst !== undefined) {
    const key = Object.keys(runEnv).find((k) => k.toUpperCase() === "PATH"); // `Path` on Windows
    runEnv[key] = pathFirst + delimiter + runEnv[key];
  }
  const started = performance.now();
  const r = crossSpawn.sync(guard, args, { input: raw ? payload : JSON.stringify(payload), encoding: "utf8", env: runEnv });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "", ms: Math.round(performance.now() - started) };
}

// Every expected block must be the rule firing, not a crash: fail-closed checks pass their own `reason`.
const RULE_BLOCK = /^Blocked:/m;

function check(label, expected, payload, opts = {}) {
  const r = run(payload, opts);
  const reason = opts.reason ?? (expected === BLOCK ? RULE_BLOCK : null);
  let ok = r.code === expected;
  if (ok && reason) ok = reason.test(r.err);
  if (opts.longerThan !== undefined && r.ms <= opts.longerThan) ok = false;
  if (opts.within !== undefined && r.ms >= opts.within) ok = false;
  if (!ok) failed++;
  const verdict = r.code === BLOCK ? "BLOCK" : r.code === ALLOW ? "allow" : `exit ${r.code}`;
  console.log(`${ok ? "PASS" : "FAIL"}  ${verdict.padEnd(5)} ${label}`);
  if (!ok) console.log(`        expected ${expected}${reason ? ` matching ${reason}` : ""}${opts.longerThan ? ` after ${opts.longerThan} ms` : ""}${opts.within ? ` within ${opts.within} ms` : ""}, took ${r.ms} ms, stderr: ${r.err.trim().slice(0, 240)}`);
}

const bash = (command, cwd = sandbox) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", cwd, tool_input: { command } });

try {
  setConfig({});

  console.log("-- precision: the read-only lookalikes must survive --");
  check("git merge-base (read-only, must never be blocked)", ALLOW, bash("git merge-base origin/main HEAD"));
  check("git merge-base --is-ancestor", ALLOW, bash("git merge-base --is-ancestor HEAD origin/main"));
  check("push to a feature branch", ALLOW, bash("git push origin feature/some-work"));
  check("force-with-lease is allowed", ALLOW, bash("git push --force-with-lease origin feature/x"));
  check("ordinary migrate", ALLOW, bash("php artisan migrate --step"));
  check("merge mentioned inside a string, not invoked", ALLOW, bash('echo "do not git merge here"'));
  check("rm -rf on scratch (deliberately not blocked)", ALLOW, bash("rm -rf storage/tmp-3-output"));
  check("a quoted ; does not split off a second command", ALLOW, bash('echo "wip; git merge later"'));
  check("reset without --hard", ALLOW, bash("git reset HEAD~1"));
  check("--hard mentioned in a commit message is not a reset", ALLOW, bash('git log --grep "--hard"'));

  console.log("\n-- the destructive forms must block --");
  check("unrequested merge", BLOCK, bash("git merge origin/main --no-edit"));
  check("merge inside a compound command", BLOCK, bash("cd /repo && git merge origin/main"));
  check("merge with a global option before the subcommand", BLOCK, bash("git -c core.pager=cat merge origin/main"));
  check("merge inside $( )", BLOCK, bash("echo $(git merge origin/main)"));
  check("merge inside bash -c", BLOCK, bash("bash -c 'git merge origin/main'"));
  check("push to develop via refspec", BLOCK, bash("git push origin HEAD:develop"));
  check("push to main directly", BLOCK, bash("git push origin main"));
  check("force push", BLOCK, bash("git push --force origin feature/x"));
  check("force push short flag", BLOCK, bash("git push -f origin feature/x"));
  check("hard reset", BLOCK, bash("git reset --hard HEAD~1"));
  check("migrate:fresh (drops every table)", BLOCK, bash("php artisan migrate:fresh --seed"));
  check("db:wipe", BLOCK, bash("php artisan db:wipe"));
  check("DROP TABLE in a quoted -e", BLOCK, bash("mysql -e 'DROP TABLE clients'"));
  check("DROP TABLE in a heredoc fed to a client", BLOCK, bash("mysql app <<'SQL'\nDROP TABLE clients;\nSQL"));

  console.log("\n-- branch-aware rules --");
  const repo = join(sandbox, "repo");
  execFileSync("git", ["init", "-q", "-b", "develop", repo]);
  execFileSync("git", ["-C", repo, "config", "user.email", "t@t"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "t"]);
  check("commit while HEAD is on develop", BLOCK, bash("git commit -m wip", repo));
  check("implicit push while on develop", BLOCK, bash("git push", repo));
  check("push -u origin (one positional) while on develop is implicit", BLOCK, bash("git push -u origin", repo));
  // The path is quoted because a Windows sandbox path is `C:\…`, and the shell parser strips
  // unquoted backslashes exactly as a shell does, leaving a path that resolves to no repo.
  check("git -C <repo> commit uses that repo's branch", BLOCK, bash(`git -C '${repo}' commit -m wip`, sandbox));
  check("git -C \"$DIR\" status does not need the directory, so it passes", ALLOW, bash('git -C "$DIR" status'));
  check("git -C \"$DIR\" commit needs the branch, so it fails closed", BLOCK, bash('git -C "$DIR" commit -m wip'), { reason: /branch is unknown/ });
  execFileSync("git", ["-C", repo, "checkout", "-q", "-b", "feature/x"]);
  check("commit on a feature branch", ALLOW, bash("git commit -m wip", repo));
  check("implicit push on a feature branch", ALLOW, bash("git push", repo));

  console.log("\n-- commit messages must not contain commands --");
  check("a command inside -m", BLOCK, bash('git commit -m "wip; git merge later"', repo), { reason: /contains the command 'git merge'/ });
  check("prose instead of the command passes", ALLOW, bash('git commit -m "wip; merge later"', repo));
  check("'git is implied' is prose, not a subcommand", ALLOW, bash('git commit -m "Merge later; git is implied"', repo));
  check("a word that merely starts like a subcommand", ALLOW, bash('git commit -m "Fix git mergeable check"', repo));
  check("legit (a word ending in git) is not the tool", ALLOW, bash('git commit -m "legit merge of the two lists"', repo));
  check("--message= form", BLOCK, bash('git commit --message="run git rebase after"', repo));
  check("clustered -am form", BLOCK, bash('git commit -am "then git push"', repo));
  check("attached -mTEXT form", BLOCK, bash("git commit '-mgit stash first'", repo));
  check(
    "heredoc message via $(cat <<EOF)",
    BLOCK,
    bash('git commit -m "$(cat <<\'EOF\'\nSubject\n\nRemember to git push\nEOF\n)"', repo),
  );
  check(
    "heredoc message without a command passes",
    ALLOW,
    bash('git commit -m "$(cat <<\'EOF\'\nSubject\n\nPlain prose body.\nEOF\n)"', repo),
  );
  writeFileSync(join(repo, "MSG"), "Subject\n\nthen git reset the branch\n");
  check("-F <file> is read and checked", BLOCK, bash("git commit -F MSG", repo));
  check("-F - with a heredoc", BLOCK, bash("git commit -F - <<'EOF'\nsee git log\nEOF", repo));
  check("-F - from a pipe cannot be checked, so it fails closed", BLOCK, bash("printf 'x' | git commit -F -", repo), { reason: /cannot be checked/ });
  check("-F with a missing file fails closed", BLOCK, bash("git commit -F NOPE", repo), { reason: /could not read commit message file/ });
  check("-C reuses an existing message and is not checked", ALLOW, bash("git commit -C HEAD", repo));

  setConfig({ guard: { commitMessage: { commands: [{ name: "npm", subcommands: ["install", "test"] }] } } });
  check("configured tool with an explicit subcommand list", BLOCK, bash('git commit -m "then npm test"', repo));
  check("configured list replaces the default (git no longer checked)", ALLOW, bash('git commit -m "then git push"', repo));
  setConfig({ guard: { commitMessage: { commands: [{ name: "git", listCommand: ["false"] }] } } });
  check("a failing listCommand fails closed", BLOCK, bash('git commit -m "then git push"', repo), { reason: /could not list git subcommands/ });
  setConfig({ guard: { commitMessage: { enabled: false } } });
  check("commitMessage.enabled=false turns the rule off", ALLOW, bash('git commit -m "then git push"', repo));
  setConfig({ guard: { enabled: false } });
  check("guard.enabled=false turns off destructive rules", ALLOW, bash("git merge origin/main"));
  check("…but not the separately-enabled commit-message rule", BLOCK, bash('git commit -m "then git push"', repo));
  setConfig({});

  console.log("\n-- slow lookups: one time limit for all of them, inside the hook's timeout --");
  {
    const root = join(dirname(guard), "..");
    const deadline = Number(/^const LOOKUP_DEADLINE_MS = ([\d_]+);$/m.exec(readFileSync(join(root, "scripts", "guard.mjs"), "utf8"))[1].replaceAll("_", ""));
    const entry = JSON.parse(readFileSync(join(root, "hooks", "hooks.json"), "utf8")).hooks.PreToolUse.flatMap((g) => g.hooks).find((h) => h.args[0] === "guard.mjs");
    const hookTimeout = entry.timeout * 1000;
    const oldLimit = 3000; // a cold Windows machine needed longer than this to list git's commands

    // Ignores SIGTERM, so the check past the limit also proves the guard doesn't wait for the command to agree to stop.
    const stub = join(sandbox, "slow-list.mjs");
    writeFileSync(stub, 'process.on("SIGTERM", () => {});\nsetTimeout(() => console.log("push"), Number(process.argv[2]));\n');
    const slowList = (ms) => setConfig({ guard: { commitMessage: { commands: [{ name: "git", listCommand: [process.execPath, stub, String(ms)] }] } } });

    slowList(oldLimit + 1000);
    check("a subcommand list slower than 3 s but inside the limit is waited for", ALLOW, bash('git commit -m "Merge later; git is implied"', repo), { longerThan: oldLimit });
    slowList(hookTimeout + 5000);
    check("a subcommand list past the limit fails closed before the hook times out", BLOCK, bash('git commit -m "Merge later; git is implied"', repo), { reason: /did not finish in time/, within: hookTimeout });
    setConfig({});

    // A slow `git`: node under that name, which runs the file in its cwd named by its first argument.
    // Each branch lookup fits the limit alone; the two together don't.
    const bin = join(sandbox, "bin"), slowRepo = join(sandbox, "slow-repo");
    mkdirSync(bin);
    mkdirSync(slowRepo);
    if (process.platform === "win32") copyFileSync(process.execPath, join(bin, "git.exe"));
    else symlinkSync(process.execPath, join(bin, "git"));
    const each = deadline * 0.6;
    writeFileSync(join(slowRepo, "symbolic-ref"), `setTimeout(() => process.exit(1), ${each});\n`);
    writeFileSync(join(slowRepo, "rev-parse"), `setTimeout(() => console.log("main"), ${each});\n`);
    check("branch lookups that together pass the limit fail closed, not as 'no branch'", BLOCK, bash("git commit -m wip", slowRepo), { pathFirst: bin, reason: /rev-parse.* did not finish in time/ });
  }

  console.log("\n-- failure paths: the guard must fail CLOSED --");
  check("malformed JSON on stdin", BLOCK, "{not json", { raw: true, reason: /unreadable hook payload/ });
  check("empty stdin", BLOCK, "", { raw: true, reason: /unreadable hook payload/ });
  check("null tool_input", BLOCK, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: null }, { reason: /no readable command/ });
  check("a command the shell would reject", BLOCK, bash('echo "unterminated'), { reason: /cannot evaluate/ });
  check("a git subcommand built at runtime", BLOCK, bash('git "$SUB" origin/main'), { reason: /built at runtime/ });
  writeFileSync(configPath, "{not json");
  check("invalid JSON config blocks instead of silently using defaults", BLOCK, bash("ls"), { reason: /not valid JSON/ });
  setConfig({ guard: { alowMerge: true } });
  check("a misspelled config key blocks instead of doing nothing", BLOCK, bash("ls"), { reason: /unknown key/ });
  setConfig({});

  console.log("\n-- the wrapper must fail CLOSED --");
  check("guard with no script named", BLOCK, bash("ls"), { script: null, reason: /no hook script named/ });
  check("guard with a path-escaping name", BLOCK, bash("ls"), { script: "../bin/sm.mjs", reason: /invalid hook script name/ });
  check("guard with a missing script", BLOCK, bash("ls"), { script: "does-not-exist.mjs", reason: /missing/ });

  console.log("\n-- non-Bash tools are untouched --");
  check("Read tool passes through", ALLOW, { hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "/x" } });

  console.log("\n-- plan-identity: stamps every plan call, fails closed --");
  {
    const planCall = (extra = {}, toolInput = { id: "p-1", tasks: ["x"] }) => ({
      hook_event_name: "PreToolUse",
      tool_name: "mcp__plugin_stackmap_stackmap__plan_add_task",
      tool_input: toolInput,
      session_id: "sess-1",
      cwd: sandbox,
      transcript_path: join(sandbox, "t.jsonl"),
      ...extra,
    });
    const stampOf = (payload) => {
      const r = run(payload, { script: "plan-identity.mjs" });
      let out = null;
      try {
        out = JSON.parse(r.out).hookSpecificOutput;
      } catch {
        // reported by the checks below
      }
      return { ...r, out };
    };
    const verify = (label, ok, detail) => {
      if (!ok) failed++;
      console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `  <- ${detail}`}`);
    };

    let r = stampOf(planCall());
    verify("the call is allowed through with its input replaced", r.code === ALLOW && r.out?.hookEventName === "PreToolUse" && r.out?.updatedInput?.id === "p-1" && r.out.updatedInput.tasks?.join() === "x", r.out ? JSON.stringify(r.out) : r.err);
    verify("the stamp names the session, with no agent", JSON.stringify(r.out?.updatedInput?._stackmap) === JSON.stringify({ session_id: "sess-1", agent_id: null, agent_type: null, cwd: sandbox, transcript_path: join(sandbox, "t.jsonl"), transcript_uuid: null }), JSON.stringify(r.out?.updatedInput?._stackmap));
    verify("no permission decision is made, so the user's prompts still apply", r.out !== null && !("permissionDecision" in r.out), JSON.stringify(r.out));
    r = stampOf(planCall({}, { id: "p-1", _stackmap: { session_id: "forged", agent_id: null } }));
    verify("a _stackmap the model supplied is replaced", r.out?.updatedInput?._stackmap?.session_id === "sess-1", JSON.stringify(r.out?.updatedInput));
    r = stampOf(planCall({ agent_id: "agent-7", agent_type: "general-purpose" }));
    verify("a subagent's call carries its agent id and type under the parent session", r.out?.updatedInput?._stackmap?.agent_id === "agent-7" && r.out.updatedInput._stackmap.agent_type === "general-purpose" && r.out.updatedInput._stackmap.session_id === "sess-1", JSON.stringify(r.out?.updatedInput?._stackmap));

    const planCheck = (label, payload, reason) => check(label, BLOCK, payload, { script: "plan-identity.mjs", reason, raw: typeof payload === "string" });
    planCheck("unreadable payload", "{not json", /unreadable hook payload/);
    planCheck("no session_id", planCall({ session_id: undefined }), /no session_id/);
    planCheck("an empty transcript_path", planCall({ transcript_path: "" }), /no transcript_path/);
    planCheck("an agent_id that isn't a string", planCall({ agent_id: 7 }), /agent_id is 7/);
    planCheck("a tool_input that isn't an object", planCall({}, ["p-1"]), /no readable tool_input/);
    planCheck("a non-plan tool (a matcher mistake)", planCall({ tool_name: "mcp__plugin_stackmap_stackmap__note_get" }), /isn't a stackmap plan tool/);
    planCheck("another plugin's plan tool", planCall({ tool_name: "mcp__plugin_other_stackmap__plan_status" }), /isn't a stackmap plan tool/);
    planCheck("a non-PreToolUse event", planCall({ hook_event_name: "PostToolUse" }), /expected a PreToolUse payload/);

    console.log("\n-- plan-identity: plan_resolve_task's quote must be the user's typed words --");
    // Record shapes captured from Claude Code 2.1.345, cut down to the fields that matter plus the
    // ones that repeat the user's text without being their message.
    const human = (uuid, content, extra = {}) => ({ type: "user", isSidechain: false, origin: { kind: "human" }, message: { role: "user", content }, uuid, ...extra });
    const text = (t) => [{ type: "text", text: t }];
    const midTurn = (uuid, prompt, kind = "human") => ({ type: "attachment", isSidechain: false, attachment: { type: "queued_command", commandMode: "prompt", origin: { kind }, prompt }, uuid });
    const records = [
      human("u-1", text("yes, drop the refund task")),
      { type: "assistant", uuid: "a-1", message: { role: "assistant", content: text("so the exporter task can be dropped") } },
      { type: "user", uuid: "r-1", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "log says: skip the importer" }] }, toolUseResult: { stdout: "log says: skip the importer" } },
      { type: "user", uuid: "r-2", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "y", content: 'Your questions have been answered: "Drop it?"="Drop the cache task"' }] }, toolUseResult: { questions: [], answers: { "Drop it?": "Drop the cache task" } } },
      { type: "user", uuid: "n-1", origin: { kind: "task-notification" }, message: { role: "user", content: "<task-notification>the nightly job is not needed</task-notification>" } },
      { type: "user", uuid: "p-1", isMeta: true, origin: { kind: "peer" }, message: { role: "user", content: "Another Claude session sent a message: the linter task is already done" } },
      midTurn("p-2", "the docs task is already done", "peer"),
      { type: "user", uuid: "s-1", promptSource: "sdk", message: { role: "user", content: text("a suggested prompt: cancel the audit") } },
      { type: "user", uuid: "c-1", isCompactSummary: true, message: { role: "user", content: "Summary. The user said: forget the benchmark" } },
      human("k-1", text("a subagent's side of it: ditch the proxy"), { isSidechain: true }),
      { type: "queue-operation", operation: "enqueue", content: "ship without the banner" },
      { type: "last-prompt", lastPrompt: "ship without the banner" },
      midTurn("u-2", text("the migration is already done")),
      midTurn("u-3", "leave out\nthe dashboard"),
      human("u-4", "plain string: won't do the theme"),
      human("u-5", [
        ...text('see this\n<pasted_content id="a1b2">\nfrom a log: remove the header task\n</pasted_content id="a1b2">\nbut keep the footer'),
        ...text("<ide_selection>The user selected the lines 1 to 2 from /x/todo.md:\ndelete the sidebar</ide_selection>"),
        ...text("<system-reminder>\nthe hook says drop the tooltip\n</system-reminder>"),
      ]),
      human("u-6", text("yes, do that now")),
    ];
    const transcript = join(sandbox, "session.jsonl");
    const jsonl = (list) => list.map((x) => JSON.stringify(x) + "\n").join("");
    writeFileSync(transcript, jsonl(records));
    const RESOLVE = "mcp__plugin_stackmap_stackmap__plan_resolve_task";
    const resolveCall = (user_quote, extra = {}) =>
      planCall({ tool_name: RESOLVE, transcript_path: transcript, ...extra }, { id: "p-1", tasks: ["t1"], state: "not_needed", reason: "x", ...(user_quote === undefined ? {} : { user_quote }) });
    const stampsUuid = (label, quote, uuid, extra) => {
      const s = stampOf(resolveCall(quote, extra));
      verify(label, s.code === ALLOW && s.out?.updatedInput?._stackmap?.transcript_uuid === uuid && s.out.updatedInput.user_quote === quote && !("permissionDecision" in s.out), s.out ? JSON.stringify(s.out) : s.err);
    };
    stampsUuid("a typed message", "drop the refund task", "u-1");
    stampsUuid("a message typed while Claude was working", "the migration is already done", "u-2");
    stampsUuid("a quote running over a line break, in a string prompt", "leave out\nthe dashboard", "u-3");
    stampsUuid("a message whose content is a string", "won't do the theme", "u-4");
    stampsUuid("typed words after a paste", "but keep the footer", "u-5");
    stampsUuid("a quote in several messages names the most recent", "yes", "u-6");

    const refused = (label, quote, extra) => planCheck(label, resolveCall(quote, extra), /isn't in any of the 6 message\(s\) the user typed/);
    refused("words only Claude said", "the exporter task can be dropped");
    refused("words only in a tool result", "skip the importer");
    refused("an answer picked in a question dialog", "Drop the cache task");
    refused("a notification", "the nightly job is not needed");
    refused("another agent's message", "the linter task is already done");
    refused("another agent's message sent mid-turn", "the docs task is already done");
    refused("a prompt with no mark of who wrote it", "cancel the audit");
    refused("a compaction summary of what the user said", "forget the benchmark");
    refused("a subagent's transcript records", "ditch the proxy");
    refused("records that only repeat a prompt", "ship without the banner");
    refused("pasted text", "remove the header task");
    refused("an editor selection", "delete the sidebar");
    refused("a system reminder", "drop the tooltip");
    refused("a quote joining typed words across a paste", "see this\n\nbut keep the footer");
    refused("a quote ending inside a word", "yes, do that no");
    refused("a paraphrase", "please drop the refund task");
    planCheck("no quote at all", resolveCall(undefined), /'user_quote' must be the user's own words/);
    planCheck("a blank quote", resolveCall("  \n"), /'user_quote' must be the user's own words/);
    planCheck("a subagent's call, even with a real quote", resolveCall("drop the refund task", { agent_id: "agent-7", agent_type: "general-purpose" }), /only the main conversation/);
    planCheck("a missing transcript", resolveCall("yes", { transcript_path: join(sandbox, "gone.jsonl") }), /can't be checked: cannot read the transcript/);

    const variant = (name, body) => {
      const path = join(sandbox, name);
      writeFileSync(path, body);
      return { transcript_path: path };
    };
    planCheck("a transcript with an unreadable line", resolveCall("yes", variant("broken.jsonl", jsonl([records[0]]) + "{broken\n")), /can't be checked: line 2 .* is not valid JSON/);
    planCheck("a user message with unreadable content", resolveCall("yes", variant("odd.jsonl", jsonl([human("u-9", { text: "yes" })]))), /can't be checked: line 1 .* unreadable content/);
    planCheck("a transcript with nothing the user typed", resolveCall("cancel the audit", variant("unmarked.jsonl", jsonl([records[7]]))), /no message marked as typed by the user/);
    stampsUuid("a last line still being written is left out", "yes", "u-1", variant("tail.jsonl", jsonl([records[0]]) + '{"type":"user","origin"'));
  }
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall guard checks passed" : `\n${failed} guard check(s) failed`);
process.exitCode = failed === 0 ? 0 : 1;
