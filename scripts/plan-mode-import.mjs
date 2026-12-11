#!/usr/bin/env node
/**
 * PostToolUse(ExitPlanMode): offer to import the approved plan-mode plan, once, as a stackmap plan.
 *
 * The hook never imports anything itself and never blocks. It tells Claude what the import would be
 * (a root plan, or a child of the active plan's one `doing` task), to ask the user for the
 * deliverable, and the exact plan_create arguments. The approved text reaches the server through the
 * plan file and its sha256, not through hook state: the server re-reads the file and refuses if it
 * has changed since approval (re-entering plan mode overwrites the same file).
 *
 * Informational, so it fails open, visibly: a payload without the fields it needs, a plan file that
 * no longer matches the approved plan, or an unreadable plan store is reported to the user in a
 * systemMessage, never guessed around.
 */
import { addContext, notifyUser, readPayload, reportError } from "./hook-lib.mjs";
import { activePlan, openStore, planModeTasks, readPlanFile } from "./plan-store.mjs";

const HOOK = "plan-mode-import";

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const nonEmpty = (v) => typeof v === "string" && v.length > 0;

const DELIVERABLE_QUESTION =
  "what closing it delivers: in-place (changes in the working copy), branch (repo, base ref, branch name), or document (absolute path)";

/** The plan_create arguments, as JSON, with placeholders for what only the user can say. */
function createArgs(planFile, sha256, fromTask) {
  const args = { title: "<what the plan delivers>", deliverable: "<from the user's answer>" };
  if (fromTask !== undefined) args.from_task = fromTask;
  args.plan_mode = { plan_file: planFile, sha256 };
  return JSON.stringify(args);
}

/** One line per kind of checklist item that won't become a task, or none. */
function notImportedLines(notImported) {
  const lines = [];
  const checked = notImported.filter((n) => n.reason === "checked");
  if (checked.length) {
    lines.push(`Not imported, already checked (only the user may mark a task already_done): ${checked.map((n) => `line ${n.line} ${JSON.stringify(n.text)}`).join("; ")}.`);
  }
  const empty = notImported.filter((n) => n.reason === "empty");
  if (empty.length) lines.push(`Not imported, no text: ${empty.map((n) => `line ${n.line}`).join(", ")}.`);
  return lines;
}

async function main() {
  let input;
  try {
    input = await readPayload();
  } catch (err) {
    return reportError(HOOK, `unreadable hook payload (${err.message}); the approved plan was not offered for import`);
  }
  const missing = (what) => reportError(HOOK, `${what}; the approved plan was not offered for import`);
  if (input.hook_event_name !== "PostToolUse") return missing(`expected a PostToolUse payload, got ${JSON.stringify(input.hook_event_name)}`);
  if (input.tool_name !== "ExitPlanMode") return missing(`called for ${JSON.stringify(input.tool_name)}, not ExitPlanMode; check the hooks.json matcher`);
  if (!nonEmpty(input.session_id)) return missing("the payload has no session_id, so the session's active plan can't be found");
  const response = input.tool_response;
  if (!isPlainObject(response)) return missing(`the ExitPlanMode result has no tool_response object (got ${JSON.stringify(response)})`);
  if (response.awaitingLeaderApproval === true) {
    return notifyUser(HOOK, "the plan was sent to the team lead and isn't approved yet; it was not offered for import.");
  }
  if (response.isAgent === true || input.agent_id !== undefined) {
    return notifyUser(HOOK, `a subagent's plan (agent ${input.agent_id ?? "unknown"}) was approved; only the main conversation's plans are offered for import.`);
  }
  if (!nonEmpty(response.plan)) return missing(`the ExitPlanMode result has no tool_response.plan text (got ${JSON.stringify(response.plan)})`);
  if (!nonEmpty(response.filePath)) {
    return missing(`the ExitPlanMode result has no tool_response.filePath (got ${JSON.stringify(response.filePath)}), so the approved plan isn't in a file the server can check`);
  }

  let file;
  try {
    file = readPlanFile(response.filePath);
  } catch (err) {
    return missing(err.message);
  }
  if (file.text !== response.plan) {
    return missing(`the plan file ${response.filePath} no longer holds the approved plan (its text differs from tool_response.plan)`);
  }

  const { tasks, notImported } = planModeTasks(file.text);
  if (tasks.length === 0) {
    return addContext("PostToolUse", [
      "stackmap: this approved plan was not imported: it has no unchecked top-level checklist item (`- [ ] …` at the start of a line) to become a task.",
      ...notImportedLines(notImported),
      "To import it, write the plan's tasks as a top-level checklist and have the plan approved again.",
    ].join("\n"));
  }

  let current;
  let malformed;
  try {
    const store = openStore();
    malformed = store.list().malformed;
    current = activePlan(store, input.session_id);
  } catch (err) {
    return missing(`the plan store can't be read: ${err.message}`);
  }
  const userMessage = malformed.length
    ? `stackmap ${HOOK}: ${malformed.length} file(s) in the plans directory can't be read as plans, so an active plan among them wasn't seen: ${malformed.map((m) => m.file).join(", ")}`
    : undefined;

  const count = `its ${tasks.length} unchecked top-level checklist item(s) become the tasks`;
  const after = "After the import, track the work with the plan_* tools; the plan file is not read again.";
  const ask = (what) => `Ask the user ${what}, then call plan_create with these arguments, filling in the placeholders (don't pass tasks):`;
  let lines;
  if (current === null) {
    lines = [
      `stackmap: import this approved plan as a new root plan; ${count}.`,
      ...notImportedLines(notImported),
      ask(DELIVERABLE_QUESTION),
      createArgs(response.filePath, file.sha256),
      after,
    ];
  } else {
    const doing = current.tasks.filter((t) => t.state === "doing");
    if (doing.length === 1) {
      lines = [
        `stackmap: import this approved plan as a child of the active plan "${current.id}" at its doing task ${doing[0].id}; ${count}.`,
        ...notImportedLines(notImported),
        ask(DELIVERABLE_QUESTION),
        createArgs(response.filePath, file.sha256, doing[0].id),
        after,
      ];
    } else {
      const why = doing.length === 0
        ? `has no task in state doing`
        : `has ${doing.length} tasks in state doing (${doing.map((t) => t.id).join(", ")})`;
      lines = [
        `stackmap: this approved plan was not imported: the active plan "${current.id}" ${why}, so it isn't known which task it belongs under.`,
        ...notImportedLines(notImported),
        ask(`which task of "${current.id}" it belongs under, and ${DELIVERABLE_QUESTION}`),
        createArgs(response.filePath, file.sha256, `<task id of ${current.id}>`),
        after,
      ];
    }
  }
  return addContext("PostToolUse", lines.join("\n"), userMessage);
}

main().catch((err) => reportError(HOOK, `internal error (${err?.message ?? err}); the approved plan was not offered for import`));
