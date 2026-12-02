import "./helpers/isolate-runtime.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { updatePilotIntent } from "../scripts/context-management-pilot.mjs";
import { inspectSessionState } from "../scripts/session-cli.mjs";
import { inspectSessionStateAsync } from "../scripts/harnesses/codex-session.mjs";

const threadId = "00000000-0000-4000-8000-000000000001";

test("会话根目录可读时缺失才明确判为清除，源目录缺失保持未知", async t => {
  const root = await mkdtemp(join(tmpdir(), "missing-session-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.throws(() => inspectSessionState(threadId, root), { code: "CODEX_SESSION_NOT_FOUND" });
  await assert.rejects(inspectSessionStateAsync(threadId, root), { code: "CODEX_SESSION_NOT_FOUND" });
  await assert.rejects(inspectSessionStateAsync(threadId, join(root, "unavailable")), error => error.code === "ENOENT");
  await assert.rejects(inspectSessionStateAsync(threadId, root, { presenceOnly: true }), { code: "CODEX_SESSION_NOT_FOUND" });
  await assert.rejects(inspectSessionStateAsync(threadId, join(root, "unavailable"), { presenceOnly: true }), error => error.code === "ENOENT");
  const path = join(root, `${threadId}.jsonl`);
  await writeFile(path, JSON.stringify({ type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "task_started", turn_id: "active" } }));
  assert.deepEqual(await inspectSessionStateAsync(threadId, root, { presenceOnly: true }), { sessionPath: path });
  assert.equal((await inspectSessionStateAsync(threadId, root)).busy, true);
});

async function createFixture() {
  const directory = await mkdtemp(join(tmpdir(), "taskcenter-dispatch-"));
  const taskCenterDirectory = join(directory, "TaskCenter");
  const projectDirectory = join(directory, "Atlas");
  const legacyDirectory = join(directory, "legacy-workspace");
  await mkdir(join(taskCenterDirectory, "data"), { recursive: true });
  await mkdir(join(projectDirectory, ".git"), { recursive: true });
  await mkdir(legacyDirectory, { recursive: true });
  const dashboardPath = join(taskCenterDirectory, "data", "dashboard.json");
  const dispatchesPath = join(directory, "dispatches.json");
  await writeFile(dashboardPath, JSON.stringify({
    threads: [{
      id: threadId,
      title: "测试任务",
      cwd: legacyDirectory,
    }],
    requirements: [
      {
        id: "partial-feature",
        title: "部分完成能力",
        status: "partial",
        summary: "主流程已经存在。",
        gap: "还缺失败反馈和回归测试。",
        evidence: ["Atlas/app/page.tsx"],
        sources: [{ threadId, threadTitle: "测试任务" }],
      },
      {
        id: "verified-feature",
        title: "已验收能力",
        status: "verified",
        sources: [{ threadId, threadTitle: "测试任务" }],
      },
    ],
  }));
  return { directory, dashboardPath, dispatchesPath, projectDirectory };
}

test("Session 生命周期按未结束 turn 判断忙碌状态", async () => {
  const fixture = await createFixture();
  const sessionsRoot = join(fixture.directory, "sessions");
  const sessionPath = join(sessionsRoot, `rollout-${threadId}.jsonl`);
  await mkdir(sessionsRoot, { recursive: true });
  await writeFile(sessionPath, [
    JSON.stringify({ timestamp: "2026-07-18T00:00:00.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "historic-missing-end" } }),
    JSON.stringify({ timestamp: "2026-07-19T00:00:00.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } }),
    JSON.stringify({ timestamp: "2026-07-19T00:00:01.000Z", type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1" } }),
    JSON.stringify({ timestamp: "2026-07-19T00:00:02.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "turn-2" } }),
    "",
  ].join("\n"));

  assert.equal(inspectSessionState(threadId, sessionsRoot).busy, true);
  assert.deepEqual(await inspectSessionStateAsync(threadId, sessionsRoot), inspectSessionState(threadId, sessionsRoot));
  await writeFile(sessionPath, `${await readFile(sessionPath, "utf8")}${JSON.stringify({
    timestamp: "2026-07-19T00:00:03.000Z",
    type: "event_msg",
    payload: { type: "task_complete", turn_id: "turn-2" },
  })}\n`);
  assert.equal(inspectSessionState(threadId, sessionsRoot).busy, false);
  assert.deepEqual(await inspectSessionStateAsync(threadId, sessionsRoot), inspectSessionState(threadId, sessionsRoot));
});

test("人工完成、移除和恢复会持久化需求覆盖", async (context) => {
  const fixture = await createFixture();
  const overridesPath = join(fixture.directory, "requirement-overrides.json");
  const port = 37_000 + (process.pid % 1_000);
  const child = spawn(process.execPath, ["scripts/control-server.mjs"], {
    cwd: new URL("../", import.meta.url),
    env: {
      ...process.env,
      TASKCENTER_CONTROL_PORT: String(port),
      TASKCENTER_DELEGATIONS_PATH: join(fixture.directory, "delegations.json"),
      TASKCENTER_DASHBOARD_PATH: fixture.dashboardPath,
      TASKCENTER_DISPATCHES_PATH: fixture.dispatchesPath,
      TASKCENTER_OVERRIDES_PATH: overridesPath,
      TASKCENTER_TASK_LEDGER_PATH: join(fixture.directory, "task-ledger.json"),
      TASKCENTER_TASK_EVENTS_PATH: join(fixture.directory, "task-events.jsonl"),
      TASKCENTER_TASK_EVENT_IDS_PATH: join(fixture.directory, "task-event-ids.json"),
      TASKCENTER_TASK_RECONCILE_PATH: join(fixture.directory, "task-reconcile.jsonl"),
      TASKCENTER_SESSION_REGISTRY_PATH: join(fixture.directory, "session-registry.json"),
      TASKCENTER_DISABLE_LIVE_SESSION_RECONCILIATION: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  context.after(() => child.kill("SIGTERM"));
  await waitForReady(child);

  const decide = async (action) => {
    const response = await fetch(`http://127.0.0.1:${port}/requirements/partial-feature/decision`, {
      method: "POST",
      headers: actionHeaders(),
      body: JSON.stringify({ action }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).override;
  };

  assert.equal((await decide("complete")).status, "verified");
  assert.equal((await decide("remove")).hidden, true);
  assert.equal((await decide("restore")).hidden, false);
  const persisted = JSON.parse(await readFile(overridesPath, "utf8"));
  assert.equal(persisted["partial-feature"].status, "verified");
  assert.equal(persisted["partial-feature"].hidden, false);
  assert.equal(persisted["partial-feature"].source, "manual");
});

test("退休执行入口返回 404，服务启动和等待不修改历史队列或回执", async (context) => {
  const fixture = await createFixture();
  const pilotEventsPath = join(fixture.directory, "pilot-events.jsonl");
  const intentId = "019f0000-0000-7000-8000-000000000006";
  await writeFile(pilotEventsPath, JSON.stringify({ type: "context_management.intent", intent_id: intentId, request_id: intentId, project_id: "atlas", workspace: fixture.projectDirectory, action: "enable", status: "pending", occurred_at: "2026-09-08T00:00:00.000Z" }) + "\n");
  updatePilotIntent(pilotEventsPath, intentId, "processing");
  updatePilotIntent(pilotEventsPath, intentId, "succeeded", { observed_state: "enabled" });
  await writeFile(fixture.dispatchesPath, JSON.stringify([{ id: "legacy-pilot-dispatch", pilotIntentId: intentId, status: "queued", error: "", updatedAt: "2026-09-08T00:00:00.000Z" }]));
  const beforeDispatches = await readFile(fixture.dispatchesPath, "utf8");
  const beforePilot = await readFile(pilotEventsPath, "utf8");
  const bugQueuePath = join(fixture.directory, "bug-dispatches.json");
  const legacyBugQueue = '[{"id":"old-bug","status":"queued"}]';
  await writeFile(bugQueuePath, legacyBugQueue);
  const port = 37_000 + (process.pid % 1_000);
  const child = spawn(process.execPath, ["scripts/control-server.mjs"], {
    cwd: new URL("../", import.meta.url),
    env: {
      ...process.env,
      TASKCENTER_CONTROL_PORT: String(port),
      TASKCENTER_DASHBOARD_PATH: fixture.dashboardPath,
      TASKCENTER_DISPATCHES_PATH: fixture.dispatchesPath,
      TASKCENTER_CONTEXT_MANAGEMENT_PILOT_EVENTS_PATH: pilotEventsPath,
      TASKCENTER_BUG_DISPATCHES_PATH: bugQueuePath,
      TASKCENTER_SESSION_REGISTRY_PATH: join(fixture.directory, "session-registry.json"),
      TASKCENTER_TASK_LEDGER_PATH: join(fixture.directory, "task-ledger.json"),
      TASKCENTER_DELEGATIONS_PATH: join(fixture.directory, "delegations.json"),
      TASKCENTER_DISABLE_LIVE_SESSION_RECONCILIATION: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  context.after(() => child.kill("SIGTERM"));
  await waitForReady(child);
  const events = (await readFile(pilotEventsPath, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(events.at(-1).status, "succeeded");
  assert.equal(await readFile(fixture.dispatchesPath, "utf8"), beforeDispatches);
  for (const path of ["/dispatch", "/dispatches/legacy-pilot-dispatch/cancel", "/context-management-pilots/intents", "/reflections/reflection-evidence-gap/execute"]) {
    assert.equal((await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: actionHeaders(), body: "{}" })).status, 404);
  }
  assert.equal((await fetch(`http://127.0.0.1:${port}/routing/model-catalog`)).status, 404);
  await new Promise(resolve => setTimeout(resolve, 5_100));
  assert.equal(await readFile(fixture.dispatchesPath, "utf8"), beforeDispatches);
  assert.equal(await readFile(pilotEventsPath, "utf8"), beforePilot);
  assert.equal(await readFile(bugQueuePath, "utf8"), legacyBugQueue);
  const history = await (await fetch(`http://127.0.0.1:${port}/dispatches`)).json();
  assert.equal(history.dispatches[0].status, "queued");
});

function waitForReady(child) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("控制服务启动超时")), 5_000);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`控制服务提前退出：${code}`));
    });
    child.stdout.on("data", (chunk) => {
      if (!String(chunk).includes("TaskCenter control server is listening")) return;
      clearTimeout(timer);
      resolve();
    });
  });
}

function actionHeaders() {
  return {
    "Content-Type": "application/json",
    "Origin": "http://localhost:3000",
    "X-TaskCenter-Action": "delegate",
  };
}
