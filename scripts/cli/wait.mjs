import { execSync } from "node:child_process";
import { parseArgs, numberFlag } from "./args.mjs";

/** Poll a command until it succeeds or matches a pattern, in one agent turn. */
export async function wait(argv) {
  const { flags } = parseArgs(argv);
  const cmd = flags.cmd;
  if (!cmd || cmd === true) throw new Error("usage: sm wait --cmd '<shell>' [--until <regex>] [--fail <regex>] [--every S] [--timeout S] [--json]");
  const asJson = Boolean(flags.json);
  const every = (numberFlag(flags, "every", { min: 0.01 }) ?? 15) * 1000;
  const timeout = (numberFlag(flags, "timeout", { min: 0.01 }) ?? 600) * 1000;
  const until = flags.until && flags.until !== true ? new RegExp(String(flags.until), "i") : null;
  const failRe = flags.fail && flags.fail !== true ? new RegExp(String(flags.fail), "i") : null;
  const started = Date.now();
  // `last` is the output of the last attempt that finished. An attempt killed at the deadline did
  // not finish, so it never replaces `last`; its partial output is reported on its own instead.
  let attempts = 0, last = "", cutOff = null;

  const finish = (status, code, text) => {
    const elapsedSeconds = Math.round((Date.now() - started) / 1000);
    if (asJson) {
      const stats = { status, attempts, elapsedSeconds, ...(cutOff === null ? {} : { cutOff: true }) };
      console.log(JSON.stringify({ output: last, ...(cutOff === null ? {} : { cutOffOutput: cutOff }), _stats: stats }));
    } else {
      process.stdout.write(last);
      if (cutOff !== null) {
        console.error(`-- attempt ${attempts} was cut off at the deadline; its partial output (${cutOff.length} chars):`);
        process.stderr.write(cutOff);
      }
      console.error(`-- ${text} after ${attempts} attempt(s), ${elapsedSeconds}s`);
    }
    return code;
  };

  while (Date.now() - started < timeout) {
    attempts++;
    let out = "", ok = true, timedOut = false;
    try {
      // One attempt may run for the whole remaining budget. `every` is the gap BETWEEN attempts,
      // never a cap on one attempt: capping at `every` killed any command slower than the poll
      // interval, so it could never succeed however long --timeout was.
      const left = Math.max(1, timeout - (Date.now() - started));
      out = execSync(String(cmd), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: left });
    } catch (err) {
      ok = false;
      out = `${err.stdout ?? ""}${err.stderr ?? ""}`;
      timedOut = err.code === "ETIMEDOUT";
    }
    // A pattern found in a cut-off attempt's partial output still counts: a command that never
    // exits on its own (a log follower, a server) is matched on what it printed before the deadline.
    if (failRe && failRe.test(out)) { last = out; return finish("failed", 1, "FAILED: matched --fail pattern"); }
    if (until ? until.test(out) : ok) { last = out; return finish("satisfied", 0, "satisfied"); }
    if (timedOut) {
      cutOff = out;
      break;
    }
    last = out;
    if (Date.now() - started + every >= timeout) break;
    await new Promise((r) => setTimeout(r, every));
  }
  return finish("timeout", 2, "TIMEOUT without matching");
}
