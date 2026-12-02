import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { autoAcceptanceActor, autoAcceptanceEvent, readAcceptancePolicy } from "./acceptance-policy.mjs";
import { loadTasks, recordTaskEvent, taskReconcilePath, taskSessionAgent, TaskLedgerError } from "./task-ledger.mjs";
import { responsibilityQueue } from "../lib/task-workspace.mjs";
import { inspectSessionStateAsync } from "./harnesses/codex-session.mjs";
import { sameAcceptanceSubject } from "./completion-state.mjs";
import { setImmediate } from "node:timers/promises";

export async function previewBacklog({ inspectSession = inspectSessionStateAsync, now = Date.now(), policy = readAcceptancePolicy() } = {}) {
  const tasks = loadTasks().filter(task => !task.archivedAt && !task.supersededAt);
  const automatic = tasks.filter(task => autoAcceptanceEvent(task, policy));
  const revocable = tasks.filter(task => task.acceptanceStatus === "accepted" && task.acceptanceRecords?.at(-1)?.actor?.id === autoAcceptanceActor.id);
  const ended = [], unknown = [];
  for (const task of tasks.filter(task => ["planned", "in_progress"].includes(task.status)
    && now - Date.parse(task.updatedAt || task.createdAt) >= policy.ended_session_threshold_ms)) {
    if (taskSessionAgent(task) !== "codex" || task.cliRuns?.some(run => run.status === "active")) continue;
    try {
      const session = await inspectSession(task.sessionId);
      const started = task.runs?.at(-1)?.started_at || task.activeStartedAt || task.createdAt;
      if (!session.busy && session.lastTerminal && Date.parse(session.lastTerminal.at) >= Date.parse(started)
        && now - Date.parse(session.lastTerminal.at) >= policy.ended_session_threshold_ms) ended.push(task.id);
    } catch { unknown.push(task.id); }
  }
  const reference = task => ({ task_id: task.id, subject_ref: task.currentSubject, contract_revision: task.contractRevision });
  const identity = task => [task.id, task.contractRevision, task.currentSubject?.type, task.currentSubject?.value, task.currentSubject?.repository, task.currentSubject?.branch];
  const planId = createHash("sha256").update(JSON.stringify([policy, automatic.map(identity), revocable.map(identity)])).digest("hex");
  const count = values => Object.fromEntries([...new Set(values)].map(value => [value, values.filter(item => item === value).length]));
  return { plan_id: planId, total: tasks.length, statuses: count(tasks.map(task => task.status)),
    queues: count(tasks.map(task => responsibilityQueue(task) || "none")),
    independent_profiles: count(tasks.filter(task => responsibilityQueue(task) === "independent_acceptance").map(task => task.workflowProfile)),
    auto_accept_count: automatic.length, auto_accept: automatic.map(reference),
    revoke_count: revocable.length, revoke: revocable.map(reference), ended_session_tasks: ended, session_unknown: unknown };
}

// Runs inside the Control server: writes share the ledger's single event loop.
export async function executeBacklog({ plan_id, mode = "accept_ready" }, options = {}) {
  if (!["accept_ready", "revoke_auto"].includes(mode)) throw new TaskLedgerError(400, "未知存量处理模式。");
  const started = Date.now();
  const preview = await previewBacklog(options);
  if (!plan_id || preview.plan_id !== plan_id) throw new TaskLedgerError(409, "存量计划已变化，请重新 dry-run 后再执行。");
  const policy = options.policy || readAcceptancePolicy();
  const results = [];
  for (const item of mode === "accept_ready" ? preview.auto_accept : preview.revoke) {
    await setImmediate();
    const task = loadTasks().find(task => task.id === item.task_id);
    try {
      if (!task || task.archivedAt || task.contractRevision !== item.contract_revision || !sameAcceptanceSubject(task, item.subject_ref)) throw new TaskLedgerError(409, "任务已变化，请重新核对。");
      if (mode === "revoke_auto" && (task.acceptanceStatus !== "accepted" || task.acceptanceRecords?.at(-1)?.actor?.id !== autoAcceptanceActor.id)) throw new TaskLedgerError(409, "自动验收记录已变化。");
      const at = new Date().toISOString();
      const event = mode === "accept_ready" ? autoAcceptanceEvent(task, policy, at) : {
        type: "acceptance.rejected", task_id: task.id, event_id: `revoke-${task.acceptanceRecords.at(-1).id}`,
        contract_revision: task.contractRevision,
        acceptance_record: { id: `revoke-${task.acceptanceRecords.at(-1).id}`.slice(0, 120), source: "task_platform", actor: autoAcceptanceActor,
          subject_ref: task.currentSubject, contract_revision: task.contractRevision, observed_at: at, reason: "维护者批量撤销就绪自动收口；请人工重新核对交付" },
      };
      if (!event) throw new TaskLedgerError(409, "任务已不符合自动验收条件。");
      const result = recordTaskEvent(event);
      results.push({ task_id: task.id, event_id: result.event.event_id, accepted: true });
    } catch (error) { results.push({ task_id: item.task_id, accepted: false, error: error.message }); }
  }
  const audit = { type: "backlog.maintenance", source: "task_platform", mode, plan_id,
    observedAt: new Date().toISOString(), attempted: results.length, succeeded: results.filter(item => item.accepted).length,
    failed: results.filter(item => !item.accepted).length, duration_ms: Date.now() - started };
  mkdirSync(dirname(taskReconcilePath), { recursive: true });
  appendFileSync(taskReconcilePath, JSON.stringify(audit) + "\n", { mode: 0o600 });
  return { ...audit, results, ended_session_tasks: preview.ended_session_tasks };
}
