import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "taskcenter-backlog-"));
for (const [name, file] of Object.entries({ TASK_EVENTS: "events.jsonl", TASK_LEDGER: "ledger.json", TASK_EVENT_IDS: "ids.json", SESSION_REGISTRY: "sessions.json", SESSION_MERGES: "merges.json", TASK_RECONCILE: "reconcile.jsonl" })) process.env[`TASKCENTER_${name}_PATH`] = join(dir, file);
process.env.TASKCENTER_ACCEPTANCE_POLICY_PATH = join(dir, "policy.json");
const policy = enabled => writeFileSync(process.env.TASKCENTER_ACCEPTANCE_POLICY_PATH, JSON.stringify({ auto_accept_ready: enabled, ended_session_threshold_ms: 300000 }));
policy(true);
const { recordTaskEvent, loadTaskById } = await import("../scripts/task-ledger.mjs");
const { batchHumanAcceptance, recordHumanAcceptance } = await import("../scripts/manual-acceptance.mjs");
const { previewBacklog, executeBacklog } = await import("../scripts/backlog-maintenance.mjs");
const { actionReasons, responsibilityQueue } = await import("../lib/task-workspace.mjs");
const at = "2026-12-01T00:00:00Z";
const subject = value => ({ type: "artifact", value, observed_at: at });
const producer = { type: "agent", id: "executor" };
function create(id, profile = "standard", withSubject = true) {
  return recordTaskEvent({ type: "task.create", session_id: `session-${id}`, task_id: id, goal: "交付", scope: ["本任务"], non_goals: [],
    workflow_profile: profile, review_policy: "recommended", acceptance_criteria: [{ id: "a", description: "有效", required: true }, { id: "b", description: "完整", required: true }],
    verification_plan: [{ id: "verify", kind: "test", title: "测试", required: true }], ...(withSubject ? { subject_ref: subject(id) } : {}) }).task;
}
function close(id, extra = {}) {
  return recordTaskEvent({ type: "task.close", task_id: id, status: "done_claimed",
    close_all_requirements: { status: "passed", evidence_refs: ["test:report"] },
    close_verifications: [{ id: `claim-${id}`, requirement_id: "verify", kind: "test", status: "passed", observed_at: at, producer, evidence_ref: "test:report" }], ...extra }).task;
}
const expected = task => ({ subject_ref: task.currentSubject, contract_revision: task.contractRevision });

test.after(() => rmSync(dir, { recursive: true, force: true }));

test("fast/standard ready 自动验收，strict 仅就绪；自动事件持久且幂等", () => {
  for (const profile of ["fast", "standard", "strict"]) {
    create(profile, profile);
    const task = close(profile);
    assert.equal(task.completionReadiness.ready, true);
    assert.equal(task.acceptanceStatus, profile === "strict" ? "ready" : "accepted");
    if (profile !== "strict") {
      assert.equal(task.acceptanceRecord.actor.id, "taskcenter-auto-accept");
      assert.equal(task.acceptanceRecord.contract_revision, task.contractRevision);
      assert.deepEqual(task.acceptanceRecord.subject_ref, task.currentSubject);
      recordTaskEvent({ type: "task.report", task_id: profile, current_step: "重复报告" });
      assert.equal(loadTaskById(profile).acceptanceRecords.length, 1);
    }
  }
  const events = readFileSync(process.env.TASKCENTER_TASK_EVENTS_PATH, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(events.filter(event => event.type === "acceptance.accepted").length, 2);
});

test("fast 空 Subject 保留真实缺省；standard 不会因缺 Subject 或证据默认通过", () => {
  create("fast-no-subject", "fast", false);
  assert.equal(close("fast-no-subject").acceptanceStatus, "accepted");
  assert.equal(loadTaskById("fast-no-subject").currentSubject, null);
  create("missing-subject", "standard", false);
  assert.throws(() => close("missing-subject"), /SubjectReference/);
  create("missing-evidence");
  assert.throws(() => close("missing-evidence", { close_all_requirements: { status: "passed", evidence_refs: [] } }), /evidence_refs/);
  const task = recordTaskEvent({ type: "task.close", task_id: "missing-evidence", status: "done_claimed" }).task;
  assert.equal(task.acceptanceStatus, "pending");
});

test("策略开关关闭保持原行为，批量验收允许 strict 并逐项拒绝过期绑定", () => {
  policy(false); create("disabled");
  const task = close("disabled");
  assert.equal(task.acceptanceStatus, "ready");
  const results = batchHumanAcceptance([{ task_id: "disabled", ...expected(task) }, { task_id: "strict", ...expected(loadTaskById("strict")) }, { task_id: "standard", ...expected(task) }]);
  assert.deepEqual(results.map(item => item.accepted), [true, true, false]);
  assert.equal(loadTaskById("disabled").acceptanceRecord.source, "human");
  policy(true);
});

test("人工驳回必填原因，同版本报告不覆盖驳回，可重做或人工重新验收", () => {
  const task = loadTaskById("standard");
  assert.throws(() => recordHumanAcceptance(task.id, "rejected", " ", expected(task)), /原因/);
  const rejected = recordHumanAcceptance(task.id, "rejected", "行为未达标", expected(task)).task;
  assert.equal(rejected.acceptanceStatus, "rejected");
  assert.equal(responsibilityQueue(rejected), "execution_recovery");
  assert.equal(actionReasons(rejected).find(item => item.code === "acceptance_rejected").detail, "行为未达标");
  recordTaskEvent({ type: "task.report", task_id: task.id });
  assert.equal(loadTaskById(task.id).acceptanceStatus, "rejected");
  const accepted = recordHumanAcceptance(task.id, "accepted", "已核实", expected(task)).task;
  assert.equal(accepted.acceptanceStatus, "accepted");
});

test("独立 requirement/verification 省略 Subject 时绑定当前值，显式旧版本保留 stale", () => {
  const task = create("implicit");
  recordTaskEvent({ type: "requirement.reported", task_id: task.id, requirement_result: { requirement_id: "a", status: "passed", evidence_refs: ["test:implicit"] } });
  const current = recordTaskEvent({ type: "verification.reported", task_id: task.id, verification_claim: { id: "implicit", kind: "test", status: "passed", observed_at: at, producer, evidence_ref: "test:implicit" } }).task;
  assert.deepEqual(current.requirementResults[0].subject_ref, task.currentSubject);
  assert.deepEqual(current.verificationClaims[0].subject_ref, task.currentSubject);
  const stale = recordTaskEvent({ type: "verification.reported", task_id: task.id, verification_claim: { id: "old", kind: "test", status: "passed", observed_at: at, producer, subject_ref: subject("old"), evidence_ref: "test:old" } }).task;
  assert.equal(stale.verificationStatus, "stale");
});

test("存量 dry-run 不写入、执行校验计划、仅验收就绪、支持可审计撤销且不反弹", async () => {
  policy(false); create("backfill"); close("backfill"); policy(true);
  const before = readFileSync(process.env.TASKCENTER_TASK_EVENTS_PATH, "utf8");
  const preview = await previewBacklog();
  assert.ok(preview.auto_accept.some(item => item.task_id === "backfill"));
  assert.equal(readFileSync(process.env.TASKCENTER_TASK_EVENTS_PATH, "utf8"), before);
  await assert.rejects(executeBacklog({ plan_id: "wrong" }), /计划已变化/);
  const applied = await executeBacklog({ plan_id: preview.plan_id });
  assert.equal(applied.failed, 0);
  assert.equal(loadTaskById("backfill").acceptanceStatus, "accepted");
  assert.equal((await previewBacklog()).auto_accept_count, 0);
  const revokePlan = await previewBacklog();
  const revoked = await executeBacklog({ plan_id: revokePlan.plan_id, mode: "revoke_auto" });
  assert.ok(revoked.succeeded >= 1);
  recordTaskEvent({ type: "task.report", task_id: "backfill" });
  assert.equal(loadTaskById("backfill").acceptanceStatus, "rejected");
  assert.equal(loadTaskById("disabled").acceptanceStatus, "accepted");
  assert.match(readFileSync(process.env.TASKCENTER_TASK_RECONCILE_PATH, "utf8"), /backlog.maintenance/);
});
