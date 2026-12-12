import "./helpers/isolate-runtime.mjs";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { resolveSpawnCommand } from "../scripts/platform-command.mjs";
import { vinextInvocation } from "../scripts/vinext-cli.mjs";

test("Windows npm cmd shim resolves to its Node entry without shell interpolation", async () => {
  const root = await mkdtemp(join(tmpdir(), "taskcenter-win-shim-"));
  try {
    const entry = join(root, "node_modules", "@openai", "codex", "bin", "codex.js");
    await mkdir(resolve(entry, ".."), { recursive: true });
    await writeFile(entry, "console.log('fixture')\n");
    const shim = join(root, "codex.cmd");
    await writeFile(shim, '@echo off\r\n"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');

    const resolved = resolveSpawnCommand(shim, { platform: "win32" });
    assert.equal(resolved.command, process.execPath);
    assert.deepEqual(resolved.argsPrefix, [entry]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("vinext commands execute through Node instead of platform shell wrappers", () => {
  const invocation = vinextInvocation("build");
  assert.equal(invocation.command, process.execPath);
  assert.match(invocation.args[0], /node_modules[\\/]vinext[\\/]dist[\\/]cli\.js$/);
  assert.equal(invocation.args[1], "build");
});

test("production start uses the exported server without loading optional build tooling", () => {
  const invocation = vinextInvocation("start", ["--port", "3002"]);
  assert.equal(invocation.command, process.execPath);
  assert.ok(invocation.args[0].endsWith("prod-server.mjs"));
  assert.deepEqual(invocation.args.slice(1), ["--port", "3002"]);
});

test("cross-platform controller reports a stopped isolated runtime", async () => {
  const root = await mkdtemp(join(tmpdir(), "taskcenter-control-"));
  try {
    const env = {
      TASKCENTER_RUNTIME_DIR: join(root, "runtime"),
      TASKCENTER_LOG_DIR: join(root, "logs"),
      TASKCENTER_DASHBOARD_URL: "http://127.0.0.1:9",
      TASKCENTER_HEALTH_URL: "http://127.0.0.1:9/health",
      TASKCENTER_NO_OPEN: "1",
    };
    const machineStatus = await runNode(["scripts/taskcenter-control.mjs", "status", "--json"], env);
    assert.equal(machineStatus.code, 0, machineStatus.stderr);
    assert.deepEqual(JSON.parse(machineStatus.stdout), { control: false, web: false, managed: false, pid: null });
    assert.deepEqual(await readdir(root), [], "structured probes do not create runtime state");

    const result = await runNode(["scripts/taskcenter-control.mjs", "status"], env);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /未运行/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// This sequence starts two isolated stacks and runs multiple CLI probes. Each
// controller operation retains its own production timeout.
test("cross-platform controller starts, observes, and gracefully stops an isolated stack", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "taskcenter-lifecycle-"));
  const [webPort, controlPort] = await Promise.all([freePort(), freePort()]);
  const env = {
    CODEX_HOME: resolve("tests/fixtures"),
    TASKCENTER_RUNTIME_DIR: join(root, "runtime"),
    TASKCENTER_LOG_DIR: join(root, "logs"),
    TASKCENTER_WEB_PORT: String(webPort),
    TASKCENTER_CONTROL_PORT: String(controlPort),
    TASKCENTER_DASHBOARD_URL: `http://localhost:${webPort}`,
    TASKCENTER_HEALTH_URL: `http://127.0.0.1:${controlPort}/health`,
    TASKCENTER_DASHBOARD_PATH: join(root, "dashboard.json"),
    TASKCENTER_SEED_PATH: resolve("tests/fixtures/requirements.seed.json"),
    TASKCENTER_SELECTION_PATH: resolve("tests/fixtures/session-selection-all.json"),
    TASKCENTER_TASK_EVENTS_PATH: join(root, "task-events.jsonl"),
    TASKCENTER_TASK_LEDGER_PATH: join(root, "task-ledger.json"),
    TASKCENTER_TASK_REUSE_DECISIONS_PATH: join(root, "task-reuse-decisions.jsonl"),
    TASKCENTER_TASK_EVENT_IDS_PATH: join(root, "task-event-ids.json"),
    TASKCENTER_TASK_RECONCILE_PATH: join(root, "task-reconcile.jsonl"),
    TASKCENTER_SESSION_REGISTRY_PATH: join(root, "session-registry.json"),
    TASKCENTER_DELEGATIONS_PATH: join(root, "delegations.json"),
    TASKCENTER_WATCHER_HEARTBEAT_PATH: join(root, "watcher-heartbeat.json"),
    TASKCENTER_DISABLE_LIVE_SESSION_RECONCILIATION: "1",
    TASKCENTER_NO_OPEN: "1",
    TASKCENTER_ALLOW_LEGACY_DEV_START: "1",
  };
  try {
    const started = await runNode(["scripts/taskcenter-control.mjs", "start"], env);
    assert.equal(started.code, 0, started.stderr);
    assert.match(started.stdout, /启动成功/);

    const status = await runNode(["scripts/taskcenter-control.mjs", "status"], env);
    assert.equal(status.code, 0, status.stderr);
    assert.match(status.stdout, /运行中/);

    const inspect = async (overrides = {}) => {
      const result = await runNode(["scripts/taskcenter-control.mjs", "status", "--json"], { ...env, ...overrides });
      assert.equal(result.code, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const before = await inspect();
    assert.ok(before.control && before.web && before.managed && before.pid > 0);
    const partial = await inspect({ TASKCENTER_HEALTH_URL: "http://127.0.0.1:9/health" });
    assert.deepEqual(partial, { ...before, control: false });
    const unknown = await inspect({ TASKCENTER_RUNTIME_DIR: join(root, "other-runtime") });
    assert.deepEqual(unknown, { ...before, managed: false, pid: null });

    for (const command of ["status", "start"]) {
      const wrongRuntime = await runNode(["scripts/taskcenter-control.mjs", command], {
        ...env,
        TASKCENTER_RUNTIME_DIR: join(root, "other-runtime"),
      });
      assert.equal(wrongRuntime.code, 1);
      assert.match(wrongRuntime.stderr, /无法证明实例属于当前运行目录/);
    }

    const protectedStop = await runNode(["scripts/taskcenter-control.mjs", "stop"], env);
    assert.equal(protectedStop.code, 1);
    assert.match(protectedStop.stderr, /运行中服务保护门禁/);

    const protectedRestart = await runNode(["scripts/taskcenter-control.mjs", "restart"], env);
    assert.equal(protectedRestart.code, 1);
    assert.match(protectedRestart.stderr, /运行中服务保护门禁/);

    const stillRunning = await runNode(["scripts/taskcenter-control.mjs", "status"], env);
    assert.equal(stillRunning.code, 0, stillRunning.stderr);

    const restarted = await runNode(["scripts/taskcenter-control.mjs", "restart"], {
      ...env,
      TASKCENTER_ALLOW_SERVICE_DISRUPTION: "1",
    });
    assert.equal(restarted.code, 0, restarted.stderr);
    const after = await inspect();
    assert.ok(after.control && after.web && after.managed && after.pid !== before.pid);

    const stopped = await runNode(["scripts/taskcenter-control.mjs", "stop"], {
      ...env,
      TASKCENTER_ALLOW_SERVICE_DISRUPTION: "1",
    });
    assert.equal(stopped.code, 0, stopped.stderr);
    assert.match(stopped.stdout, /安全停止/);

    const finalStatus = await runNode(["scripts/taskcenter-control.mjs", "status"], env);
    assert.equal(finalStatus.code, 1);
  } finally {
    await runNode(["scripts/taskcenter-control.mjs", "stop"], {
      ...env,
      TASKCENTER_ALLOW_SERVICE_DISRUPTION: "1",
    }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

function runNode(args, env) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, args, {
      cwd: new URL("../", import.meta.url),
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("close", (code) => resolvePromise({ code, stdout, stderr }));
  });
}

function freePort() {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      const address = server.address();
      server.close(() => resolvePromise(address.port));
    });
  });
}
