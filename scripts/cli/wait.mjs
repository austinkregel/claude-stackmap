import { spawn, spawnSync } from "node:child_process";
import { parseArgs, numberFlag } from "./args.mjs";

const WINDOWS = process.platform === "win32";
/** After SIGTERM at the deadline, how long the command gets before SIGKILL. */
const TERM_GRACE_MS = 2000;
/** After SIGKILL, how long to wait for the output pipes to close before giving up on them. */
const PIPE_GRACE_MS = 1000;

/**
 * Kill the command and everything it started. A shell's own timeout kill reaches only the shell,
 * which leaves the command running after `sm` has reported the timeout. On macOS and Linux the
 * command runs in its own process group, so the group is signalled; on Windows taskkill /T walks the
 * tree. A process that put itself in a new session (a daemon) is outside both, and is reported if it
 * keeps the output open.
 */
function killTree(child, signal) {
  if (WINDOWS) {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (err) {
    if (err.code !== "ESRCH") throw err; // ESRCH: the group has already exited
  }
}

/**
 * One attempt: the command's output, whether it succeeded, whether the deadline cut it off, and
 * whether something it started still held the output open after the kill. A successful attempt's
 * output is its stdout; a failed or cut-off one's is its stdout followed by its stderr.
 */
function attempt(cmd, budgetMs) {
  return new Promise((resolve) => {
    const child = spawn(cmd, { shell: true, stdio: ["ignore", "pipe", "pipe"], detached: !WINDOWS, windowsHide: true });
    let stdout = "", stderr = "", timedOut = false, escaped = false, done = false;
    const timers = [];
    child.stdout.setEncoding("utf8").on("data", (d) => { stdout += d; });
    child.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });

    // Ctrl+C reaches only sm's own process group, not the command's, so pass it on.
    const onSignal = (sig) => {
      killTree(child, "SIGKILL");
      process.exit(sig === "SIGINT" ? 130 : 143);
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    const settle = (code, spawnError) => {
      if (done) return;
      done = true;
      timers.forEach(clearTimeout);
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      const ok = !timedOut && !spawnError && code === 0;
      const out = ok ? stdout : `${stdout}${stderr}${spawnError ? `sm: could not run the command: ${spawnError.message}\n` : ""}`;
      resolve({ out, ok, timedOut, escaped });
    };
    child.on("error", (err) => settle(null, err));
    child.on("close", (code) => settle(code, null));

    timers.push(setTimeout(() => {
      timedOut = true;
      killTree(child, "SIGTERM");
      timers.push(setTimeout(() => {
        killTree(child, "SIGKILL");
        timers.push(setTimeout(() => {
          escaped = true;
          child.stdout.destroy();
          child.stderr.destroy();
          settle(null, null);
        }, PIPE_GRACE_MS));
      }, TERM_GRACE_MS));
    }, budgetMs));
  });
}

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
  let attempts = 0, last = "", cutOff = null, escaped = false;

  const finish = (status, code, text) => {
    const elapsedSeconds = Math.round((Date.now() - started) / 1000);
    if (asJson) {
      const stats = { status, attempts, elapsedSeconds, ...(cutOff === null ? {} : { cutOff: true }), ...(escaped ? { escaped: true } : {}) };
      console.log(JSON.stringify({ output: last, ...(cutOff === null ? {} : { cutOffOutput: cutOff }), _stats: stats }));
    } else {
      process.stdout.write(last);
      if (cutOff !== null) {
        console.error(`-- attempt ${attempts} was cut off at the deadline; its partial output (${cutOff.length} chars):`);
        process.stderr.write(cutOff);
      }
      if (escaped) console.error("-- a process the command started kept its output open after it was killed, so it may still be running");
      console.error(`-- ${text} after ${attempts} attempt(s), ${elapsedSeconds}s`);
    }
    return code;
  };

  while (Date.now() - started < timeout) {
    attempts++;
    // One attempt may run for the whole remaining budget. `every` is the gap BETWEEN attempts,
    // never a cap on one attempt: capping at `every` killed any command slower than the poll
    // interval, so it could never succeed however long --timeout was.
    const left = Math.max(1, timeout - (Date.now() - started));
    const r = await attempt(String(cmd), left);
    if (r.escaped) escaped = true;
    // A pattern found in a cut-off attempt's partial output still counts: a command that never
    // exits on its own (a log follower, a server) is matched on what it printed before the deadline.
    if (failRe && failRe.test(r.out)) { last = r.out; return finish("failed", 1, "FAILED: matched --fail pattern"); }
    if (until ? until.test(r.out) : r.ok) { last = r.out; return finish("satisfied", 0, "satisfied"); }
    if (r.timedOut) {
      cutOff = r.out;
      break;
    }
    last = r.out;
    if (Date.now() - started + every >= timeout) break;
    await new Promise((r) => setTimeout(r, every));
  }
  return finish("timeout", 2, "TIMEOUT without matching");
}
