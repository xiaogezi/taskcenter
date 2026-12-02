import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "taskcenter-auto-archive-"));
for (const [name, file] of Object.entries({ TASK_EVENTS: "events.jsonl", TASK_LEDGER: "ledger.json", TASK_EVENT_IDS: "ids.json", SESSION_REGISTRY: "sessions.json", SESSION_MERGES: "merges.json", TASK_RECONCILE: "reconcile.jsonl" })) process.env[`TASKCENTER_${name}_PATH`] = join(dir, file);
process.env.TASKCENTER_ACCEPTANCE_POLICY_PATH = join(dir, "policy.json");
const policy = { auto_accept_ready: true, ended_session_threshold_ms: 300000, auto_archive_missing_session: true,
  missing_session_archive_ms: 3600000, auto_archive_stale_inactive: true, stale_inactive_archive_ms: 604800000 };
const setPolicy = value => writeFileSync(process.env.TASKCENTER_ACCEPTANCE_POLICY_PATH, JSON.stringify(value));
setPolicy(policy);
const { recordTaskEvent, loadTaskById, loadTasks } = await import("../scripts/task-ledger.mjs");
const { runReconciliation } = await import("../scripts/task-reconciler.mjs");
const { previewBacklog, executeBacklog } = await import("../scripts/backlog-maintenance.mjs");
const { readAcceptancePolicy } = await import("../scripts/acceptance-policy.mjs");
const { autoArchiveReason, maintenanceOwnsTask } = await import("../scripts/task-auto-archive.mjs");
const { computeCompletionReadiness } = await import("../scripts/completion-state.mjs");
const old = new Date(Date.now() - 9 * 86400000).toISOString();
const missing = async () => { throw Object.assign(new Error("missing"), { code: "CODEX_SESSION_NOT_FOUND" }); };
const idle = async () => ({ busy: false });
function reset() {
  for (const name of ["TASK_EVENTS", "TASK_LEDGER", "TASK_EVENT_IDS", "SESSION_REGISTRY", "SESSION_MERGES", "TASK_RECONCILE"]) rmSync(process.env[`TASKCENTER_${name}_PATH`], { force: true });
  setPolicy(policy);
}
function create(id, profile = "standard", agent = "codex") {
  recordTaskEvent({ type: "session.register", session_id: `session-${id}`, agent });
  return recordTaskEvent({ type: "task.create", task_id: id, session_id: `session-${id}`, agent, goal: "保留契约",
    scope: ["本任务"], non_goals: [], workflow_profile: profile, review_policy: "recommended",
    acceptance_criteria: [{ id: "a", description: "实际交付", required: true }],
    ...(profile === "fast" ? {} : { verification_plan: [{ id: "v", title: "验证", kind: "test", required: true }] }),
    subject_ref: { type: "artifact", value: id, observed_at: old } }).task;
}
function fixture(id, extra = {}) {
  const tasks = loadTasks().map(task => task.id === id ? { ...task, updatedAt: old, createdAt: old, ...extra } : task);
  writeFileSync(process.env.TASKCENTER_TASK_LEDGER_PATH, JSON.stringify(tasks));
  return loadTaskById(id);
}
test.after(() => rmSync(dir, { recursive: true, force: true }));

test("fast evidence/changedFiles 轻量就绪不代填验收项，无证据或失败仍拦截，其他档不变", () => {
  reset();
  for (const field of ["evidence", "changed_files"]) {
    create(field, "fast");
    const task = recordTaskEvent({ type: "task.close", task_id: field, status: "done_claimed", [field]: ["实际交付引用"] }).task;
    assert.equal(task.completionReadiness.ready, true);
    assert.equal(task.acceptanceStatus, "accepted");
    assert.equal(task.requirementResults.length, 0);
  }
  create("none", "fast");
  assert.equal(recordTaskEvent({ type: "task.close", task_id: "none", status: "done_claimed" }).task.completionReadiness.ready, false);
  for (const profile of ["standard", "strict"]) {
    create(profile, profile);
    assert.equal(recordTaskEvent({ type: "task.close", task_id: profile, status: "done_claimed", evidence: ["test:actual"] }).task.completionReadiness.ready, false);
  }
  for (const kind of ["criterion", "verification", "blocker"]) {
    create(kind, "fast");
    if (kind === "criterion") recordTaskEvent({ type: "requirement.reported", task_id: kind, requirement_result: { requirement_id: "a", status: "failed", evidence_refs: ["test:failed"] } });
    if (kind === "verification") recordTaskEvent({ type: "verification.reported", task_id: kind, verification_claim: { id: "failed", kind: "test", status: "failed", producer: { type: "agent", id: "tester" }, observed_at: old, evidence_ref: "test:failed" } });
    const task = recordTaskEvent({ type: "task.close", task_id: kind, status: "done_claimed", evidence: ["test:actual"] }).task;
    const value = kind === "blocker" ? { ...task, blocker: "人工阻塞" } : task;
    assert.equal(computeCompletionReadiness(value).ready, false);
  }
});

test("missing 首次观测等待1小时；fast/standard 的执行中与待补证可归档且不伪造验收，strict 保留", async () => {
  reset();
  for (const profile of ["fast", "standard", "strict"]) for (const status of ["in_progress", "done_claimed"]) {
    const id = `${profile}-${status}`;
    create(id, profile); fixture(id, { status });
  }
  await runReconciliation({ inspectSession: missing });
  assert.equal(loadTasks().filter(task => task.archivedAt).length, 0);
  for (const task of loadTasks()) fixture(task.id, { executionReconciliation: { ...task.executionReconciliation, observed_at: old } });
  const before = loadTasks();
  await runReconciliation({ inspectSession: missing });
  for (const task of before) {
    const saved = loadTaskById(task.id);
    assert.equal(Boolean(saved.archivedAt), task.workflowProfile !== "strict");
    assert.equal(saved.status, task.status); assert.equal(saved.acceptanceStatus, task.acceptanceStatus);
    assert.deepEqual(saved.acceptanceCriteria, task.acceptanceCriteria); assert.deepEqual(saved.evidence, task.evidence);
    if (saved.archivedAt) { assert.equal(saved.archiveReason, "session_deleted"); assert.match(saved.autoArchiveId, /^auto-archive-/); }
  }
  assert.equal((await runReconciliation({ inspectSession: missing })).actions.length, 0);
});

test("7天久置归档保护strict、blocked、busy、CLI与活维护进程；开关关闭不归档", async () => {
  reset();
  for (const profile of ["fast", "standard", "strict"]) for (const status of ["planned", "in_progress", "done_claimed", "blocked"]) {
    const id = `${profile}-${status}`; create(id, profile); fixture(id, { status, blocker: status === "blocked" ? "等待人工" : "" });
  }
  await runReconciliation({ inspectSession: idle });
  for (const task of loadTasks()) assert.equal(Boolean(task.archivedAt), task.workflowProfile !== "strict" && task.status !== "blocked", task.id);
  for (const mode of ["busy", "cli", "maintenance", "unreadable", "off"]) {
    reset(); create(mode); const task = fixture(mode, mode === "cli" ? { cliRuns: [{ status: "active" }] } : {});
    const maintenancePath = join(dir, "maintenance.json");
    writeFileSync(maintenancePath, JSON.stringify({ actions: mode === "maintenance" ? { [mode]: { status: "running", pid: process.pid } } : {} }));
    if (mode === "off") setPolicy({ ...policy, auto_archive_missing_session: false, auto_archive_stale_inactive: false });
    await runReconciliation({ maintenancePath, inspectSession: async () => {
      if (mode === "unreadable") throw Object.assign(new Error("unreadable"), { code: "EACCES" });
      return { busy: mode === "busy" };
    } });
    assert.ok(!loadTaskById(task.id).archivedAt, mode);
  }
  assert.equal(maintenanceOwnsTask({ id: "x" }, join(dir, "missing")), false);
});

test("存量archive_stale先只读预览，计划与活跃事实变化拒绝，unarchive_auto留审计并重置静默期", async () => {
  reset(); create("backlog"); fixture("backlog", { status: "in_progress" });
  const options = { inspectSession: idle };
  const before = readFileSync(process.env.TASKCENTER_TASK_EVENTS_PATH, "utf8");
  const plan = await previewBacklog(options);
  assert.equal(plan.archive_count, 1); assert.equal(plan.archive_reasons.stale_inactive, 1);
  assert.equal(readFileSync(process.env.TASKCENTER_TASK_EVENTS_PATH, "utf8"), before);
  await assert.rejects(executeBacklog({ mode: "archive_stale", plan_id: "old" }, options), /计划已变化/);
  const applied = await executeBacklog({ mode: "archive_stale", plan_id: plan.plan_id }, options);
  assert.equal(applied.succeeded, 1); assert.equal(applied.failed, 0);
  const restore = await previewBacklog(options);
  assert.equal(restore.unarchive_count, 1);
  assert.equal((await executeBacklog({ mode: "unarchive_auto", plan_id: restore.plan_id }, options)).succeeded, 1);
  assert.ok(!loadTaskById("backlog").archivedAt); assert.equal(loadTaskById("backlog").autoArchiveId, "");
  assert.equal((await previewBacklog(options)).archive_count, 0);
  await runReconciliation({ inspectSession: idle });
  assert.ok(!loadTaskById("backlog").archivedAt);
  await runReconciliation({ inspectSession: missing });
  assert.ok(!loadTaskById("backlog").archivedAt);
  const audit = readFileSync(process.env.TASKCENTER_TASK_RECONCILE_PATH, "utf8");
  assert.match(audit, /archive_stale/); assert.match(audit, /unarchive_auto/);
  fixture("backlog", { executionReconciliation: { basis: "session_missing", observed_at: old } });
  const missingPlan = await previewBacklog({ inspectSession: missing });
  assert.equal(missingPlan.archive_reasons.session_deleted, 1);
  let inspections = 0;
  const race = await executeBacklog({ mode: "archive_stale", plan_id: missingPlan.plan_id }, { inspectSession: async () => {
    if (++inspections === 1) return missing();
    return { busy: true };
  } });
  assert.equal(race.failed, 1); assert.ok(!loadTaskById("backlog").archivedAt);
});

test("归档策略字段校验，旧配置默认不启用新归档", () => {
  reset();
  setPolicy({ ...policy, stale_inactive_archive_ms: -1 }); assert.throws(readAcceptancePolicy, /archive policy/);
  setPolicy({ ...policy, auto_archive_missing_session: "true" }); assert.throws(readAcceptancePolicy, /archive policy/);
  setPolicy({ auto_accept_ready: true, ended_session_threshold_ms: 300000 });
  assert.equal(readAcceptancePolicy().auto_archive_missing_session, false);
});

test("缺失阈值精确边界与legacy归档，已有证据的fast优先收口且不混入归档", async () => {
  reset();
  const now = Date.now(), since = new Date(now - 3600000).toISOString();
  const task = { id: "boundary", status: "planned", updatedAt: since, executionReconciliation: { basis: "session_missing", observed_at: since } };
  assert.equal(autoArchiveReason(task, { policy, now: now - 1, sessionMissing: true }), null);
  assert.equal(autoArchiveReason(task, { policy, now, sessionMissing: true }), "session_deleted");
  assert.equal(autoArchiveReason({ ...task, updatedAt: new Date(now).toISOString() }, { policy, now, sessionMissing: true }), null);
  recordTaskEvent({ type: "session.register", session_id: "legacy", agent: "codex" });
  recordTaskEvent({ type: "task.create", task_id: "legacy", session_id: "legacy", agent: "codex", goal: "保留旧契约" });
  fixture("legacy", { executionReconciliation: { basis: "session_missing", observed_at: old } });
  await runReconciliation({ inspectSession: missing });
  assert.ok(loadTaskById("legacy").archivedAt); assert.equal(loadTaskById("legacy").status, "planned");
  create("ready-priority", "fast");
  fixture("ready-priority", { status: "done_claimed", evidence: ["test:actual"] });
  await runReconciliation({ inspectSession: idle });
  assert.ok(!loadTaskById("ready-priority").archivedAt);
  const plan = await previewBacklog({ inspectSession: idle });
  assert.ok(plan.auto_accept.some(item => item.task_id === "ready-priority"));
  assert.ok(!plan.archive.some(item => item.task_id === "ready-priority"));
});

test("所有客户端久置归档一致，未知会话不推断删除且支持恢复", async () => {
  reset();
  for (const agent of ["unknown", "claude", "kimi"]) for (const mode of ["stale", "strict", "cli", "blocked"]) {
    const id = `${agent}-${mode}`;
    create(id, mode === "strict" ? "strict" : "standard", agent);
    fixture(id, { agent, status: mode === "blocked" ? "blocked" : "planned", ...(mode === "cli" ? { cliRuns: [{ status: "active" }] } : {}) });
  }
  const noProbe = async () => { throw new Error("非Codex不能探测"); };
  const plan = await previewBacklog({ inspectSession: noProbe });
  assert.equal(plan.archive_count, 3);
  assert.equal(plan.archive_reasons.stale_inactive, 3);
  assert.equal((await executeBacklog({ mode: "archive_stale", plan_id: plan.plan_id }, { inspectSession: noProbe })).succeeded, 3);
  const restore = await previewBacklog({ inspectSession: noProbe });
  assert.equal((await executeBacklog({ mode: "unarchive_auto", plan_id: restore.plan_id }, { inspectSession: noProbe })).succeeded, 3);
  for (const task of loadTasks()) fixture(task.id);
  await runReconciliation();
  for (const task of loadTasks()) assert.equal(Boolean(task.archivedAt), task.id.endsWith("-stale"), task.id);
});

test("预览会话探测最多8个并发并复用同会话探测", async () => {
  reset();
  for (let i = 0; i < 20; i++) { create(`parallel-${i}`); fixture(`parallel-${i}`); }
  let active = 0, peak = 0, calls = 0;
  await previewBacklog({ inspectSession: async () => {
    calls++; peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 2));
    active--; return { busy: false };
  } });
  assert.equal(calls, 20); assert.equal(peak, 8);
});
