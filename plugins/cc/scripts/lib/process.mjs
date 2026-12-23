// Process spawning helpers for the cc companion.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, openSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { ensureDir } from "./fs.mjs";

// Run a command in the foreground and collect stdout/stderr. Returns
// { code, stdout, stderr, timedOut }.
export function runForeground({ cmd, args, cwd, env, timeoutMs, input }) {
  const res = spawnSync(cmd, args || [], {
    cwd,
    env: { ...process.env, ...(env || {}) },
    encoding: "utf8",
    timeout: timeoutMs || 0,
    input: input || undefined,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    code: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    timedOut: res.signal === "SIGTERM" || res.signal === "SIGKILL",
    signal: res.signal,
  };
}

// Spawn a detached child whose combined stdout/stderr is appended to logPath.
// The child writes to the log file directly rather than through a pipe, so it
// keeps running and logging after this process exits. Returns { pid, child }.
export function spawnDetached({ cmd, args, cwd, env, logPath }) {
  ensureDir(dirname(logPath));
  const logFd = openSync(logPath, "a");
  try {
    const child = spawn(cmd, args || [], {
      cwd,
      env: { ...process.env, ...(env || {}) },
      stdio: ["ignore", logFd, logFd],
      detached: true,
    });
    // Without a listener, a failed spawn would crash the MCP server.
    child.on("error", (err) => {
      try { appendFileSync(logPath, `${err.message}\n`); } catch { /* ignore */ }
    });
    child.unref();
    return { pid: child.pid, child };
  } finally {
    closeSync(logFd);
  }
}

export function killPid(pid, signal = "SIGTERM") {
  try {
    process.kill(pid, signal);
    return true;
  } catch (err) {
    return false;
  }
}

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return false;
  }
}

// An opaque value identifying when pid started, or null if unavailable (e.g. on
// Windows). Compare for equality only. Linux uses the raw start tick because
// `ps` derives lstart from the current clock there, so it shifts when the clock
// is adjusted; on macOS lstart is fixed when the process starts.
export function processStartToken(pid) {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // Field 22 (starttime), counted from after the "(comm)" field, which may contain spaces.
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] || null;
    } catch {
      return null;
    }
  }
  const res = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    timeout: 2000,
  });
  return (res.status === 0 && res.stdout.trim()) || null;
}

// Whether pid is alive and is still the process startToken was taken from, not
// an unrelated one that reused the pid. Trusts the pid if either token is missing.
export function isSameProcessAlive(pid, startToken) {
  if (!pid || !isAlive(pid)) return false;
  const current = startToken && processStartToken(pid);
  return !current || current === startToken;
}

// Wait briefly for a pid to exit. Returns true if it exited.
//
// This is async on purpose: we must let the event loop run between polls so
// the parent process can reap the (detached) child. A blocking sleep would
// keep the zombie un-reaped, so `kill(pid, 0)` would keep reporting "alive"
// even after the child is dead.
export async function waitForExit(pid, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!isAlive(pid)) return true;
    await sleep(100);
  }
  return false;
}

// Robustly terminate a detached child. Sends SIGTERM, re-sending once after a
// short grace window (the first signal can be lost if sent before the child
// has finished exec'ing), then escalates to SIGKILL. Returns true if the pid
// exited. `graceMs` is how long to wait after SIGTERM before escalating.
//
// Async for the same reason as waitForExit: the event loop must run so the
// parent can reap the child.
export async function terminatePid(pid, { graceMs = 800, killTimeoutMs = 3000 } = {}) {
  if (!isAlive(pid)) return true;
  killPid(pid, "SIGTERM");
  const reTermAt = Date.now() + Math.max(50, Math.floor(graceMs / 2));
  const killAt = Date.now() + graceMs;
  const deadline = Date.now() + graceMs + killTimeoutMs;
  let reSent = false;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    if (!reSent && Date.now() >= reTermAt) { killPid(pid, "SIGTERM"); reSent = true; }
    if (Date.now() >= killAt) { killPid(pid, "SIGKILL"); break; }
    await sleep(50);
  }
  // Final wait after SIGKILL so the parent can reap.
  return waitForExit(pid, 1500);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}