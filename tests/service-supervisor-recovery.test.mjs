import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

const run = promisify(execFile);
const entry = name => fileURLToPath(new URL(`../scripts/${name}.mjs`, import.meta.url));
const readJson = async path => JSON.parse(await readFile(path, "utf8"));

async function waitFor(check) {
  for (let i = 0; i < 120; i++) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail("Timed out waiting for the supervisor");
}

test("runtime write faults do not orphan the service; heartbeat recovers and stop drains owned children", {
  timeout: 20_000,
  skip: process.platform === "win32" && "POSIX signal and child liveness assertions",
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "taskcenter-supervisor-test-"));
  const runtime = join(root, "runtime");
  const scripts = join(root, "scripts");
  const vinext = join(root, "node_modules", "vinext", "dist");
  await Promise.all([runtime, scripts, vinext].map(path => mkdir(path, { recursive: true })));
  const workers = ["watch-codex", "metrics-worker", "task-event-retention", "control-server"];
  const worker = "setInterval(() => {}, 1000);\n";
  await Promise.all([
    ...workers.map(name => writeFile(join(scripts, name + ".mjs"), worker)),
    writeFile(join(vinext, "cli.js"), worker),
  ]);
  const child = spawn(process.execPath, [entry("dev-live")], {
    env: { ...process.env, TASKCENTER_SOURCE_ROOT: root, TASKCENTER_RUNTIME_DIR: runtime,
      TASKCENTER_LOG_DIR: join(root, "logs"), TASKCENTER_EVENT_STORAGE: "legacy",
      TASKCENTER_WEB_MODE: "dev", TASKCENTER_LAUNCH_TOKEN: "isolated-test-token" },
    stdio: ["ignore", "ignore", "pipe"],
    detached: true,
  });
  const closed = once(child, "close");
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { diagnostics += chunk; });
  const heartbeat = join(runtime, "web-heartbeat.json");
  const children = join(runtime, "web-children.json");
  let pids = [];
  t.after(async () => {
    // A disposable group created by this test; never inspect or signal port owners.
    if (child.pid && (child.exitCode !== 0 || pids.length)) {
      try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    await closed;
    await rm(root, { recursive: true, force: true });
  });
  let first;
  await waitFor(async () => {
    try {
      first = await readJson(heartbeat);
      pids = (await readJson(children)).children.map(row => row.pid);
      return pids.length === 5;
    } catch { return false; }
  });

  // Directory in place of a state file fails writes deterministically, even as root.
  await rename(heartbeat, heartbeat + ".previous");
  await mkdir(heartbeat);
  await waitFor(() => diagnostics.includes("Runtime state degraded") && diagnostics.includes(heartbeat));
  assert.equal(child.exitCode, null);
  for (const pid of pids) assert.doesNotThrow(() => process.kill(pid, 0));
  await rm(heartbeat, { recursive: true });
  await waitFor(async () => {
    try {
      return (await readJson(heartbeat)).updatedAt > first.updatedAt
        && (await readJson(children)).children.length === pids.length;
    } catch { return false; }
  });

  // Even when heartbeat cannot be recorded, the valid stop request is consumed.
  await rm(heartbeat);
  await mkdir(heartbeat);
  await writeFile(join(runtime, "web-stop.json"), JSON.stringify({ token: "isolated-test-token" }));
  assert.deepEqual(await closed, [0, null]);
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  pids = [];
});

test("start with only the dashboard port occupied keeps runtime evidence and does not stop the listener", {
  timeout: 12_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "taskcenter-occupied-test-"));
  const listener = createServer(socket => socket.end());
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  t.after(async () => {
    await new Promise(resolve => listener.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const snapshot = '{ "token": "last-launch", "children": [] }';
  const snapshotPath = join(root, "web-children.json");
  await writeFile(snapshotPath, snapshot);
  await assert.rejects(run(process.execPath, [entry("taskcenter-control"), "start"], {
    env: { ...process.env, TASKCENTER_RUNTIME_DIR: root, TASKCENTER_LOG_DIR: join(root, "logs"),
      TASKCENTER_NO_OPEN: "1", TASKCENTER_DASHBOARD_URL: `http://127.0.0.1:${port}`,
      TASKCENTER_ALLOW_LEGACY_DEV_START: "1", TASKCENTER_HEALTH_URL: "http://127.0.0.1:0/health" },
    timeout: 8_000,
  }), error => error.code === 1 && error.stderr.includes(String(port)) && error.stderr.includes("已保留进程记录"));
  assert.equal(await readFile(snapshotPath, "utf8"), snapshot);
  assert.equal(listener.listening, true);
});
