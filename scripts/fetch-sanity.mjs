#!/usr/bin/env node
/**
 * PostToolUse hook: catch fetches that returned a success status with the wrong content (a login
 * wall or a bot check), by inspecting the body. Exit 2 warns Claude after the tool already ran.
 *
 * Only markers trigger it. A short body is not one: a WebFetch result is a model's answer to a
 * prompt, and a short answer is normal. hooks.json limits it to WebFetch and MCP fetch tools, since
 * other tools that read (memory, files, documents) don't return web pages.
 *
 * Fails open, visibly: a parse failure never breaks a tool result, but it is reported.
 */
import { readPayload, reportError, warnAfterTool } from "./hook-lib.mjs";

const MARKERS = [
  /sign\s?in to (your|continue)/i, /you (?:need|must) (?:to )?(?:be )?(?:sign|log)(?:ed)?\s?in/i,
  /please (?:sign|log)\s?in/i, /create an account/i, /enable javascript/i,
  /access denied/i, /403 forbidden/i, /are you a robot/i, /verify you are human/i,
  /subscribe to (?:read|continue)/i, /this content is not available/i,
];

function textOf(resp) {
  if (typeof resp === "string") return resp;
  if (!resp || typeof resp !== "object") return "";
  for (const k of ["content", "text", "result", "output", "body"]) {
    const v = resp[k];
    if (typeof v === "string") return v;
    if (Array.isArray(v)) return v.map((b) => (typeof b === "string" ? b : b?.text ?? "")).join("\n");
  }
  return JSON.stringify(resp);
}

async function main() {
  const input = await readPayload();
  const body = textOf(input.tool_response ?? input.tool_result ?? "");
  const url = input?.tool_input?.url ?? input?.tool_input?.prompt ?? "(unknown)";

  const hits = MARKERS.filter((re) => re.test(body)).map((re) => re.source);
  if (hits.length === 0) return;

  warnAfterTool(
    `The fetch of ${url} succeeded, but its content matches login-wall or bot-check markers (${hits.slice(0, 2).join(", ")}), ` +
      `so it may not be the page asked for. Check that before drawing conclusions from it: re-fetch with authentication, ` +
      `use an MCP connector for the service, or ask the user for the content.`,
  );
}

main().catch((err) => reportError("fetch-sanity", `fetch sanity check did not run — ${err?.message ?? err}`));
