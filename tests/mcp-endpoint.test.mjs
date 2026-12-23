import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnMcp, makeFakeClaude, textOf } from "./helpers.mjs";

function sh(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, encoding: "utf8" });
}

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), "cc-mcp-"));
  sh("git", ["init", "-q", "-b", "main"], dir);
  sh("git", ["config", "user.email", "t@t.t"], dir);
  sh("git", ["config", "user.name", "Test"], dir);
  writeFileSync(join(dir, "a.txt"), "hello\n");
  sh("git", ["add", "."], dir);
  sh("git", ["commit", "-q", "-m", "init"], dir);
  return dir;
}

function envWith(fakePath, dataDir) {
  return {
    CLAUDE_BIN: fakePath,
    CC_PLUGIN_DATA_DIR: dataDir,
  };
}

async function rpc(mcp, id, method, params) {
  mcp.send({ jsonrpc: "2.0", id, method, params });
  return mcp.waitForResponse(id, 15000);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function pollUntil(fn, predicate, { timeoutMs = 3000, intervalMs = 50 } = {}) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    last = await fn();
    if (predicate(last)) return last;
    await sleep(intervalMs);
  }
  return last;
}

test("initialize + tools/list returns 8 tools", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cc-data-"));
  const { fakePath, dir: fakeDir } = makeFakeClaude();
  const mcp = spawnMcp(envWith(fakePath, dataDir));
  try {
    const init = await rpc(mcp, 1, "initialize", {});
    assert.equal(init.result.protocolVersion, "2024-11-05");
    assert.equal(init.result.serverInfo.name, "claude-code-companion");
    const list = await rpc(mcp, 2, "tools/list", {});
    const names = list.result.tools.map((t) => t.name);
    assert.deepEqual(names, [
      "cc_setup", "cc_review", "cc_adversarial_review", "cc_rescue",
      "cc_transfer", "cc_status", "cc_result", "cc_cancel",
    ]);
    for (const name of names.filter((toolName) => toolName !== "cc_setup")) {
      const tool = list.result.tools.find((t) => t.name === name);
      assert.ok(tool.inputSchema.properties.repo_path, `${name} should accept explicit repo_path`);
    }
  } finally {
    mcp.kill();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(fakeDir, { recursive: true, force: true });
  }
});

test("cc_setup reports installed + authenticated with fake claude", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cc-data-"));
  const { fakePath, dir: fakeDir } = makeFakeClaude();
  const mcp = spawnMcp(envWith(fakePath, dataDir));
  try {
    const res = await rpc(mcp, 1, "tools/call", { name: "cc_setup", arguments: {} });
    const txt = textOf(res);
    assert.match(txt, /claude installed: yes/);
    assert.match(txt, /authenticated: yes/);
  } finally {
    mcp.kill();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(fakeDir, { recursive: true, force: true });
  }
});

test("cc_rescue foreground runs fake claude and records a completed job", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cc-data-"));
  const repo = makeRepo();
  const { fakePath, dir: fakeDir } = makeFakeClaude({ result: "fixed it", sessionId: "sess-rescue-1" });
  const mcp = spawnMcp(envWith(fakePath, dataDir), repo);
  try {
    const res = await rpc(mcp, 1, "tools/call", {
      name: "cc_rescue",
      arguments: { task: "fix the flaky test" },
    });
    const txt = textOf(res);
    assert.match(txt, /fixed it/);
    assert.match(txt, /session: `sess-rescue-1`/);

    const status = await rpc(mcp, 2, "tools/call", { name: "cc_status", arguments: {} });
    assert.match(textOf(status), /rescue/);

    const result = await rpc(mcp, 3, "tools/call", { name: "cc_result", arguments: {} });
    const rtxt = textOf(result);
    assert.match(rtxt, /sess-rescue-1/);
    assert.match(rtxt, /Resume in Claude Code:  claude --resume sess-rescue-1/);
  } finally {
    mcp.kill();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
    rmSync(fakeDir, { recursive: true, force: true });
  }
});

test("cc_rescue passes resume session id through to claude", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cc-data-"));
  const repo = makeRepo();
  const callsLog = join(dataDir, "fake-claude-calls.log");
  const { fakePath, dir: fakeDir } = makeFakeClaude({ result: "continued", sessionId: "sess-rescue-2" });
  const mcp = spawnMcp({ ...envWith(fakePath, dataDir), FAKE_CLAUDE_LOG: callsLog }, repo);
  try {
    const res = await rpc(mcp, 1, "tools/call", {
      name: "cc_rescue",
      arguments: { task: "continue the fix", resume: "sess-existing-1" },
    });
    assert.match(textOf(res), /continued/);

    const calls = readFileSync(callsLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const rescueCall = calls.find((argv) => argv.some((arg) => String(arg).includes("continue the fix")));
    assert.ok(rescueCall, "fake claude did not record the rescue call");
    assert.deepEqual(rescueCall.slice(rescueCall.indexOf("--resume"), rescueCall.indexOf("--resume") + 2), [
      "--resume",
      "sess-existing-1",
    ]);
  } finally {
    mcp.kill();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
    rmSync(fakeDir, { recursive: true, force: true });
  }
});

test("cc_review with no changes returns a clear message", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cc-data-"));
  const repo = makeRepo();
  const { fakePath, dir: fakeDir } = makeFakeClaude();
  const mcp = spawnMcp(envWith(fakePath, dataDir), repo);
  try {
    const res = await rpc(mcp, 1, "tools/call", { name: "cc_review", arguments: {} });
    assert.equal(res.result?.isError, true);
    assert.match(textOf(res), /No uncommitted changes/);
  } finally {
    mcp.kill();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
    rmSync(fakeDir, { recursive: true, force: true });
  }
});

test("cc_review with changes returns the rendered review", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cc-data-"));
  const repo = makeRepo();
  writeFileSync(join(repo, "a.txt"), "hello world\n");
  sh("git", ["add", "."], repo);
  const { fakePath, dir: fakeDir } = makeFakeClaude({ result: "LGTM", sessionId: "sess-rev-1" });
  const mcp = spawnMcp(envWith(fakePath, dataDir), repo);
  try {
    const res = await rpc(mcp, 1, "tools/call", { name: "cc_review", arguments: {} });
    assert.match(textOf(res), /LGTM/);
  } finally {
    mcp.kill();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
    rmSync(fakeDir, { recursive: true, force: true });
  }
});

test("cc_review uses explicit repo_path when MCP cwd is not the repo", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cc-data-"));
  const pluginCwd = mkdtempSync(join(tmpdir(), "cc-plugin-cwd-"));
  const repo = makeRepo();
  writeFileSync(join(repo, "a.txt"), "hello from explicit repo\n");
  sh("git", ["add", "."], repo);
  const { fakePath, dir: fakeDir } = makeFakeClaude({ result: "reviewed explicit repo", sessionId: "sess-explicit-repo" });
  const mcp = spawnMcp(envWith(fakePath, dataDir), pluginCwd);
  try {
    const res = await rpc(mcp, 1, "tools/call", {
      name: "cc_review",
      arguments: { repo_path: repo },
    });
    assert.match(textOf(res), /reviewed explicit repo/);
  } finally {
    mcp.kill();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(pluginCwd, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
    rmSync(fakeDir, { recursive: true, force: true });
  }
});

test("repo tools use explicit repo_path for rescue/status/result/cancel when MCP cwd is not the repo", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cc-data-"));
  const pluginCwd = mkdtempSync(join(tmpdir(), "cc-plugin-cwd-"));
  const repo = makeRepo();
  const streamEvents = [
    { type: "assistant_message", message: { role: "assistant", content: [{ type: "text", text: "working from explicit repo" }] } },
  ];
  const { fakePath, dir: fakeDir } = makeFakeClaude({ streamEvents, hang: true });
  const mcp = spawnMcp(envWith(fakePath, dataDir), pluginCwd);
  try {
    const start = await rpc(mcp, 1, "tools/call", {
      name: "cc_rescue",
      arguments: { task: "investigate from explicit repo", background: true, repo_path: repo },
    });
    const taskId = textOf(start).match(/task id: (cc-[^\s]+)/)[1];

    const status = await rpc(mcp, 2, "tools/call", {
      name: "cc_status",
      arguments: { repo_path: repo },
    });
    assert.match(textOf(status), new RegExp(taskId));

    let pollId = 3;
    const result = await pollUntil(
      () => rpc(mcp, pollId++, "tools/call", {
        name: "cc_result",
        arguments: { task_id: taskId, repo_path: repo },
      }),
      (res) => /working from explicit repo/.test(textOf(res)),
    );
    assert.match(textOf(result), /working from explicit repo/);

    const cancel = await rpc(mcp, pollId++, "tools/call", {
      name: "cc_cancel",
      arguments: { task_id: taskId, repo_path: repo },
    });
    assert.match(textOf(cancel), /Cancelled/);
  } finally {
    mcp.kill();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(pluginCwd, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
    rmSync(fakeDir, { recursive: true, force: true });
  }
});

test("cc_transfer uses explicit repo_path when MCP cwd is not the repo", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cc-data-"));
  const pluginCwd = mkdtempSync(join(tmpdir(), "cc-plugin-cwd-"));
  const repo = makeRepo();
  const source = join(dataDir, "codex-session.jsonl");
  writeFileSync(source, JSON.stringify({ role: "user", content: `continue work in ${repo}` }) + "\n");
  const { fakePath, dir: fakeDir } = makeFakeClaude({ result: "transferred", sessionId: "sess-transfer-1" });
  const mcp = spawnMcp(envWith(fakePath, dataDir), pluginCwd);
  try {
    const res = await rpc(mcp, 1, "tools/call", {
      name: "cc_transfer",
      arguments: { source, repo_path: repo },
    });
    assert.match(textOf(res), /claude --resume sess-transfer-1/);
  } finally {
    mcp.kill();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(pluginCwd, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
    rmSync(fakeDir, { recursive: true, force: true });
  }
});

test("cc_rescue background spawns a detached job and cc_cancel stops it", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cc-data-"));
  const repo = makeRepo();
  // fake claude that streams slowly so the job is still running when we cancel.
  const streamEvents = [
    { type: "assistant_message", message: { role: "assistant", content: [{ type: "text", text: "working…" }] } },
    // intentionally no `result` event; the process will hang until killed.
  ];
  const { fakePath, dir: fakeDir } = makeFakeClaude({ streamEvents, hang: true });
  const mcp = spawnMcp(envWith(fakePath, dataDir), repo);
  try {
    const start = await rpc(mcp, 1, "tools/call", {
      name: "cc_rescue",
      arguments: { task: "long investigation", background: true },
    });
    const stxt = textOf(start);
    assert.match(stxt, /Started rescue in the background/);
    const taskId = stxt.match(/task id: (cc-[^\s]+)/)[1];
    assert.ok(taskId, "no task id returned");

    const status = await rpc(mcp, 2, "tools/call", { name: "cc_status", arguments: {} });
    assert.match(textOf(status), new RegExp(taskId));
    assert.match(textOf(status), /running/);

    const cancel = await rpc(mcp, 3, "tools/call", { name: "cc_cancel", arguments: { task_id: taskId } });
    assert.match(textOf(cancel), /Cancelled/);

    const status2 = await rpc(mcp, 4, "tools/call", { name: "cc_status", arguments: {} });
    assert.match(textOf(status2), /cancelled/);
  } finally {
    mcp.kill();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
    rmSync(fakeDir, { recursive: true, force: true });
  }
});

test("cc_rescue background marks completed jobs from stream-json result", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cc-data-"));
  const repo = makeRepo();
  const { fakePath, dir: fakeDir } = makeFakeClaude({ result: "background done", sessionId: "sess-bg-1" });
  const mcp = spawnMcp(envWith(fakePath, dataDir), repo);
  try {
    const start = await rpc(mcp, 1, "tools/call", {
      name: "cc_rescue",
      arguments: { task: "quick background task", background: true },
    });
    const taskId = textOf(start).match(/task id: (cc-[^\s]+)/)[1];

    let pollId = 2;
    const status = await pollUntil(
      () => rpc(mcp, pollId++, "tools/call", { name: "cc_status", arguments: { task_id: taskId } }),
      (res) => /\[completed\]/.test(textOf(res)),
    );
    assert.match(textOf(status), /\[completed\]/);
    assert.match(textOf(status), /sid=sess-bg-1/);

    const result = await rpc(mcp, pollId++, "tools/call", { name: "cc_result", arguments: { task_id: taskId } });
    assert.match(textOf(result), /Job .* — rescue — completed/);
    assert.match(textOf(result), /background done/);
    assert.match(textOf(result), /Resume in Claude Code:  claude --resume sess-bg-1/);
  } finally {
    mcp.kill();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
    rmSync(fakeDir, { recursive: true, force: true });
  }
});


// Start a background rescue against a custom fake `claude` body, handing the
// test an MCP client plus a `restart` that replaces the server process.
async function withBackgroundJob(body, fn) {
  const dataDir = mkdtempSync(join(tmpdir(), "cc-data-"));
  const fakeDir = mkdtempSync(join(tmpdir(), "cc-fake-"));
  const repo = makeRepo();
  const fakePath = join(fakeDir, "claude");
  writeFileSync(fakePath, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  let mcp = spawnMcp(envWith(fakePath, dataDir), repo);
  let id = 1;
  const call = async (name, args = {}) => textOf(await rpc(mcp, id++, "tools/call", { name, arguments: args }));
  const restart = async () => {
    const closed = new Promise((resolve) => mcp.child.once("close", resolve));
    mcp.kill();
    await closed;
    mcp = spawnMcp(envWith(fakePath, dataDir), repo);
  };
  try {
    const started = await call("cc_rescue", { task: "background task", background: true });
    const taskId = started.match(/task id: (cc-[^\s]+)/)[1];
    const pid = Number(started.match(/pid: (\d+)/)[1]);
    await fn({ call, restart, taskId, pid, dataDir });
  } finally {
    mcp.kill();
    for (const dir of [dataDir, fakeDir, repo]) rmSync(dir, { recursive: true, force: true });
  }
}

test("background job that dies with an empty log becomes failed with diagnostics", async () => {
  await withBackgroundJob("process.exit(3);", async ({ call, taskId }) => {
    const status = await pollUntil(() => call("cc_status", { task_id: taskId }), (t) => /\[failed\]/.test(t));
    assert.match(status, /\[failed\]/);
    const result = await call("cc_result", { task_id: taskId });
    assert.match(result, /— failed/);
    assert.match(result, /exit code 3/);
    assert.match(result, /\.log \(empty\)/);
    assert.match(result, /[Rr]etry/);
    assert.doesNotMatch(result, /still running|no output yet/);
  });
});

test("failed background job surfaces plain-text stderr from the log", async () => {
  await withBackgroundJob("console.error('Invalid API key'); process.exitCode = 1;", async ({ call, taskId }) => {
    const result = await pollUntil(() => call("cc_result", { task_id: taskId }), (t) => /— failed/.test(t));
    assert.match(result, /— failed/);
    assert.match(result, /Invalid API key/);
  });
});

test("a restarted server reconciles a job whose process is gone", async () => {
  await withBackgroundJob("setInterval(() => {}, 60000);", async ({ call, restart, taskId, pid }) => {
    await restart();
    assert.match(await call("cc_status", { task_id: taskId }), /\[running\]/);
    process.kill(pid, "SIGKILL");
    const result = await pollUntil(() => call("cc_result", { task_id: taskId }), (t) => /— failed/.test(t));
    assert.match(result, /— failed/);
    assert.match(result, /exit status unavailable/);
  });
});

test("background job survives an MCP server restart and keeps its output", async () => {
  const body = `setTimeout(() => {
    console.log(JSON.stringify({ type: "result", result: "survived restart", session_id: "sess-survive" }));
  }, 1000);`;
  await withBackgroundJob(body, async ({ call, restart, taskId }) => {
    await restart();
    const result = await pollUntil(
      () => call("cc_result", { task_id: taskId }),
      (t) => !/— running/.test(t),
      { timeoutMs: 5000 },
    );
    assert.match(result, /— completed/);
    assert.match(result, /survived restart/);
  });
});

test("polling during cc_cancel leaves the job cancelled without a retry hint", async () => {
  await withBackgroundJob("setInterval(() => {}, 60000);", async ({ call, taskId }) => {
    let settled = false;
    const cancel = call("cc_cancel", { task_id: taskId }).finally(() => { settled = true; });
    while (!settled) await call("cc_status", { task_id: taskId });
    assert.match(await cancel, /Cancelled/);
    const result = await call("cc_result", { task_id: taskId });
    assert.match(result, /— cancelled/);
    assert.doesNotMatch(result, /Retry|ended without/);
  });
});

test("cc_cancel does not kill an unrelated process that reused the job's pid", { skip: process.platform === "win32" }, async () => {
  await withBackgroundJob("setInterval(() => {}, 60000);", async ({ call, taskId, pid, dataDir }) => {
    try {
      // Change the recorded start token so the live pid looks like another process.
      const file = join(dataDir, "jobs.json");
      const data = JSON.parse(readFileSync(file, "utf8"));
      assert.ok(data.jobs[0].startToken);
      data.jobs[0].startToken = "another process";
      writeFileSync(file, JSON.stringify(data));

      assert.match(await call("cc_cancel", { task_id: taskId }), /No running job/);
      process.kill(pid, 0); // throws if the process was killed
      assert.match(await call("cc_status", { task_id: taskId }), /\[failed\]/);
    } finally {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
  });
});

test("background spawn failure returns an error and records no job", { skip: process.platform === "win32" }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cc-data-"));
  const repo = makeRepo();
  const fakePath = join(dataDir, "claude");
  writeFileSync(fakePath, "#!/bin/sh\n", { mode: 0o644 }); // not executable
  const mcp = spawnMcp(envWith(fakePath, dataDir), repo);
  try {
    const start = await rpc(mcp, 1, "tools/call", { name: "cc_rescue", arguments: { task: "x", background: true } });
    assert.equal(start.result.isError, true);
    assert.match(textOf(start), /Failed to start rescue.*EACCES/);
    const status = await rpc(mcp, 2, "tools/call", { name: "cc_status", arguments: {} });
    assert.match(textOf(status), /No Claude Code jobs/);
  } finally {
    mcp.kill();
    for (const dir of [dataDir, repo]) rmSync(dir, { recursive: true, force: true });
  }
});
