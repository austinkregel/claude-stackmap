#!/usr/bin/env node
/**
 * PreToolUse(stackmap plan_* tools): stamp the caller's identity into the call as `_stackmap`.
 *
 * The MCP server can't tell which session is calling: its environment keeps the startup session id
 * after /clear, and one server process serves every subagent. The hook payload always names the
 * current session (and the subagent, if any), so this hook is the only source of that identity.
 * Whatever the model put in `_stackmap` is replaced. No permissionDecision is set, so the user's
 * normal permission prompts still apply.
 *
 * plan_resolve_task sets states only the user may authorize, so its `user_quote` is looked up in what
 * the user typed in this session, and the stamp names the message it was found in. A quote that isn't
 * there blocks the call.
 *
 * Fails closed: a plan call that can't be stamped is blocked, since the server refuses unstamped
 * calls anyway and a block names the reason.
 */
import { TranscriptError } from "./agent-transcript.mjs";
import { deny, failClosed, readPayload, replaceToolInput } from "./hook-lib.mjs";
import { findUserQuote } from "./user-quote.mjs";

const HOOK = "plan-identity";
const PLAN_TOOL =/^mcp__plugin_stackmap_stackmap__plan_[a-z_]+$/;
const RESOLVE_TOOL = "mcp__plugin_stackmap_stackmap__plan_resolve_task";

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const nonEmpty = (v) => typeof v === "string" && v.length > 0;

/** The uuid of the user's message that `user_quote` comes from, or `{ problem }` saying why there is none. */
function quotedMessage(input) {
  const quote = input.tool_input.user_quote;
  if (input.agent_id !== undefined) return { problem: "only the main conversation can resolve tasks this way; a subagent can't" };
  if (!nonEmpty(quote) || quote.trim() === "") return { problem: "'user_quote' must be the user's own words, copied from a message they typed in this session" };
  const { uuid, messages } = findUserQuote(input.transcript_path, quote);
  if (uuid !== null) return { uuid };
  if (messages === 0) return { problem: "this session's transcript has no message marked as typed by the user, so there is nothing to check 'user_quote' against. Ask them to say it in chat" };
  return {
    problem:
      `${JSON.stringify(quote)} isn't in any of the ${messages} message(s) the user typed in this session. ` +
      "Only typed text counts, not pasted text or an answer picked in a question dialog. " +
      "Copy their words exactly, or ask them to say it in chat.",
  };
}

async function main() {
  let input;
  try {
    input = await readPayload();
  } catch (err) {
    return failClosed(HOOK, `unreadable hook payload (${err.message})`);
  }
  if (input.hook_event_name !== "PreToolUse") {
    return failClosed(HOOK, `expected a PreToolUse payload, got ${JSON.stringify(input.hook_event_name)}`);
  }
  if (typeof input.tool_name !== "string" || !PLAN_TOOL.test(input.tool_name)) {
    return failClosed(HOOK, `called for ${JSON.stringify(input.tool_name)}, which isn't a stackmap plan tool; check the hooks.json matcher`);
  }
  if (!isPlainObject(input.tool_input)) return failClosed(HOOK, `${input.tool_name} call with no readable tool_input`);
  for (const key of ["session_id", "cwd", "transcript_path"]) {
    if (!nonEmpty(input[key])) return failClosed(HOOK, `the payload has no ${key}, so the caller can't be identified`);
  }
  for (const key of ["agent_id", "agent_type"]) {
    if (input[key] !== undefined && !nonEmpty(input[key])) return failClosed(HOOK, `the payload's ${key} is ${JSON.stringify(input[key])}`);
  }

  let transcript_uuid = null;
  if (input.tool_name === RESOLVE_TOOL) {
    let found;
    try {
      found = quotedMessage(input);
    } catch (err) {
      if (!(err instanceof TranscriptError)) throw err;
      return failClosed(HOOK, `the user's words can't be checked: ${err.message}`);
    }
    if (found.problem !== undefined) return deny(`Blocked: plan_resolve_task: ${found.problem}`);
    transcript_uuid = found.uuid;
  }

  replaceToolInput({
    ...input.tool_input,
    _stackmap: {
      session_id: input.session_id,
      agent_id: input.agent_id ?? null,
      agent_type: input.agent_type ?? null,
      cwd: input.cwd,
      transcript_path: input.transcript_path,
      transcript_uuid,
    },
  });
}

main().catch((err) => failClosed(HOOK, `internal error (${err?.message ?? err})`));
