import { appendRotatingAudit } from "./rotating-audit.mjs";
// 轻量确定性对账器：读取实际运行事实与任务账本，识别不一致并执行允许的机械修复，
// 或生成明确的缺项。只对账，不重跑代码、不换模型、不因超时关闭任务、不伪造验收。
//
// 触发点：运行结束 / 回执到达时立即处理；服务启动时恢复未处理记录；低频扫描补漏。
// 日常只读查询不经过本模块，不会出现“打开任务页面就改变账本”的副作用。
import { evidenceFollowUp } from "../lib/task-workspace.mjs";
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, openSync, closeSync, fstatSync, readSync } from "node:fs";
import { dirname } from "node:path";
import { setImmediate } from "node:timers/promises";
import { createHash } from "node:crypto";
import { taskReconcilePath } from "./task-ledger.mjs";
import { reconcileTasks, unarchivedTasks, loadTaskById, recordTaskEvent, isContextShadowTask, taskSessionAgent, inactiveOwnerArchiveReady } from "./task-ledger.mjs";
import { inspectSessionStateAsync } from "./harnesses/codex-session.mjs";
import { computeCompletionReadiness, sameSubject } from "./completion-state.mjs";
import { readAcceptancePolicy, autoAcceptanceEvent } from "./acceptance-policy.mjs";
import { autoArchiveReason, autoArchiveEvent, maintenanceOwnsTask, maintenanceStatePath } from "./task-auto-archive.mjs";

const taskReconcileStatePath = process.env.TASKCENTER_TASK_RECONCILE_STATE_PATH || `${taskReconcilePath}.state.json`;
const appendReconciliation = row => appendRotatingAudit(taskReconcilePath, row, 20 * 1024 * 1024);

const ACTIVE_TASK_STATUSES = new Set(["planned", "in_progress", "blocked"]);
const RECONCILABLE_TASK_STATUSES = new Set([...ACTIVE_TASK_STATUSES, "done_claimed", "verified", "cancelled"]);

function activeRuns(task) {
  return (task.runs || []).filter((run) => !run.ended_at);
}

// 计算单条任务的对账发现（只读，不写任务）。
function findingsForTask(task) {
  const followUp = evidenceFollowUp(task);
  const findings = followUp ? [{ ...followUp, task_id: task.id }] : [];
  const running = activeRuns(task);
  const hasRuns = (task.runs || []).length > 0;
  if (hasRuns && !running.length) {
    // 会话已脱离且任务仍处于活跃状态：运行已收口，执行状态待确认（不判定成功/失败/可接管）。
    if (task.sessionDetachedAt && ACTIVE_TASK_STATUSES.has(task.status)) {
      findings.push({
        code: "execution_unconfirmed",
        label: "执行状态待确认",
        detail: `会话于 ${task.sessionDetachedAt} 脱离，运行已收口；请确认是否继续或验收。`,
        task_id: task.id,
      });
    } else if (task.status === "in_progress") {
      // 任务声称执行中，但没有进行中的 Run 且未标记会话脱离：执行事实与账本不一致。
      findings.push({
        code: "execution_ended",
        label: "执行已结束未收尾",
        detail: "没有进行中的运行记录，且未收到结束事件；请核对执行事实。",
        task_id: task.id,
      });
    }
  }
  if (task.status === "done_claimed" && !task.currentSubject && !task.revision && !task.currentRevision) {
    findings.push({
      code: "delivery_missing",
      label: "待补交付记录",
      detail: "任务已声明完成，但没有交付版本（subject/revision）；请补充固定版本与交付声明。",
      task_id: task.id,
    });
  }
  return findings;
}

// 运行一次对账：收口脱离会话的运行（幂等），并生成缺项清单。
// 返回 { reconciled, findings, actions }；逐条让出事件循环，不阻塞控制请求。
function fingerprint(fields) {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

let reconciling = false;
export async function runReconciliation({ availableSessionIds = [], inspectSession = inspectSessionStateAsync, recordEvent = recordTaskEvent, detached, policy = readAcceptancePolicy(), endedSessionThresholdMs = policy.ended_session_threshold_ms, maintenancePath = maintenanceStatePath() } = {}) {
  if (reconciling) return { reconciled: [], findings: [], actions: [], notifications: [], observedAt: new Date().toISOString() };
  reconciling = true;
  try {
    const reconciled = detached ?? reconcileTasks(availableSessionIds);
    const actions = [];
    const previous = lastReconciliation();
    const priorKeys = new Set(previous?.noticeKeys || []);
    const failures = [];
    for (const candidate of unarchivedTasks()) {
      if (isContextShadowTask(candidate) || !RECONCILABLE_TASK_STATUSES.has(candidate.status)) continue;
      const taskId = candidate.id;
      await setImmediate();
      const task = loadTaskById(taskId);
      if (!task || task.archivedAt || !RECONCILABLE_TASK_STATUSES.has(task.status)) continue;
      if (task.sessionReleased && !policy.auto_archive_missing_session && !policy.auto_archive_stale_inactive) continue;
      // A live maintenance host owns execution just like any other client.
      if (maintenanceOwnsTask(task, maintenancePath)) continue;
      // CLI Runs are owned by their host; the session reconciler cannot terminate them.
      if (task.cliRuns?.some(run => run.status === "active")) continue;
      const runs = task.runs || [], running = activeRuns(task);
      const startedAt = runs.at(-1)?.started_at || task.activeStartedAt || task.createdAt;
      let terminal = null, basis = "", sessionMissing = false, sessionReadFailed = false;
      if (running.length || !runs.length || taskSessionAgent(task) === "codex") {
        let session;
        // Only stale archive candidates need a busy check after execution closes.
        try {
          if (taskSessionAgent(task) === "codex" || inspectSession !== inspectSessionStateAsync)
            session = await inspectSession(task.sessionId, undefined, { presenceOnly: !ACTIVE_TASK_STATUSES.has(task.status) && !autoArchiveReason(task, { policy }) });
        }
        catch (error) { sessionReadFailed = true; sessionMissing = taskSessionAgent(task) === "codex" && error.code === "CODEX_SESSION_NOT_FOUND"; session = null; }
        // Session I/O yields; a concurrent task update invalidates the inspected snapshot.
        const current = loadTaskById(task.id);
        if (!current || current.lastEventId !== task.lastEventId) continue;
        if (session?.busy) continue;
        if (sessionMissing) basis = "session_missing";
        else if (session?.lastTerminal && Number.isFinite(Date.parse(startedAt))
          && Date.parse(session.lastTerminal.at) >= Date.parse(startedAt)) {
          terminal = session.lastTerminal;
          basis = `session:${task.sessionId}/turn:${terminal.turn_id}/${terminal.type}@${terminal.at}`;
        } else basis = !runs.length ? "legacy_run_missing" : running.length ? "session_end_unconfirmed" : task.executionReconciliation?.terminal?.at === runs.at(-1).ended_at ? task.executionReconciliation.basis : `run:${runs.at(-1).run_id}/${runs.at(-1).ended_reason}@${runs.at(-1).ended_at}`;
      } else basis = task.executionReconciliation?.terminal?.at === runs.at(-1).ended_at
        ? task.executionReconciliation.basis
        : `run:${runs.at(-1).run_id}/${runs.at(-1).ended_reason}@${runs.at(-1).ended_at}`;
      // Known I/O failures stay protected; clients without file probes use ledger inactivity.
      const reason = autoArchiveReason(task, { policy, sessionMissing, maintenanceActive: maintenanceOwnsTask(task, maintenancePath),
        sessionReadFailed });
      if (reason) {
        // Backfill evidence-ready deliveries through accept_ready before retiring stale work.
        if (autoAcceptanceEvent(task, policy)) continue;
        try {
          const result = await recordEvent(autoArchiveEvent(task, reason), { internalReconciliation: true }, task.lastEventId);
          if (!result.idempotent) {
            const action = { event_id: result.event.event_id, task_id: task.id, action: "auto_archived", archive_reason: reason, status: "succeeded" };
            actions.push(action);
            mkdirSync(dirname(taskReconcilePath), { recursive: true });
            appendReconciliation({ type: "reconciliation.action", observedAt: new Date().toISOString(), actions: [action] });
          }
        } catch (error) { failures.push({ task_id: task.id, code: "reconciliation_failed", label: "归档失败", detail: error.message, key: fingerprint([task.id, reason, error.message]) }); }
        continue;
      }
      if (task.sessionReleased && !sessionMissing) continue;
      if (!ACTIVE_TASK_STATUSES.has(task.status) && !sessionMissing) continue;
      if (["planned", "in_progress"].includes(task.status) && terminal && endedSessionThresholdMs > 0 && Date.now() - Date.parse(terminal.at) < endedSessionThresholdMs) continue;
      const inactiveOwner = !sessionMissing && !sessionReadFailed && inactiveOwnerArchiveReady(task, terminal);
      if (inactiveOwner) basis = "owner_inactive";
      const state = sessionMissing ? "recovery_pending" : terminal || (!running.length && runs.length) ? "execution_unconfirmed" : "recovery_pending";
      const legacyArchive = !policy.auto_archive_missing_session && task.workflowProfile !== "strict"
        && !ACTIVE_TASK_STATUSES.has(task.status) && !evidenceFollowUp(task) && sessionMissing
        && task.executionReconciliation?.basis === "session_missing" && Date.now() - Date.parse(task.updatedAt || task.createdAt) >= 300_000;
      const nextAction = evidenceFollowUp(task) ? "执行已收尾，待补证据仍保留在需处理；请补齐当前契约要求后再进行最终验收。" : ACTIVE_TASK_STATUSES.has(task.status) ? "执行是否结束尚待确认，任务保留在需处理；请核对宿主运行事实，在原契约内收尾或恢复，也可由人工明确处置。" : sessionMissing ? "原会话文件缺失，按配置静默期核对后仅归档；保留契约、证据与未完成状态。" : "在原契约内核对当前交付证据；未完成时由宿主恢复原任务继续执行，权限缺口仅暂停相关动作。";
      const id = `reconcile-${fingerprint([task.id, task.sessionId, startedAt, basis, task.currentSubject, task.contractRevision, task.executionReconciliation?.event_id, terminal, nextAction, legacyArchive ? task.lastEventId : ""])}`;
      const completion = computeCompletionReadiness({ ...task, status: "done_claimed" });
      const fresh = [...(task.requirementResults || []), ...(task.verificationClaims || [])]
        .filter(item => item.status === "passed" || item.status === "not_applicable")
        .every(item => Date.parse(item.checked_at || item.observed_at) >= Date.parse(startedAt)
          && sameSubject(item.subject_ref, task.currentSubject));
      const completedRun = terminal?.type === "task_complete" || (!running.length && runs.at(-1)?.ended_reason === "completed");
      try {
        if (!sessionMissing && completedRun && task.currentSubject?.type !== "none" && task.currentSubject && task.evidence?.length && fresh && completion.completionClaim.allowed) {
          const result = await recordEvent({ type: "task.close", event_id: `${id}-close`, task_id: task.id, session_id: task.sessionId, status: "done_claimed", subject_ref: task.currentSubject, tests: task.tests || [], evidence: task.evidence, current_step: "自动对账：当前版本交付证据满足契约，补齐完成声明", next_action: "由独立授权主体验收；自动对账不代替验收。" }, {}, task.lastEventId);
          if (!result.idempotent) actions.push({ event_id: result.event.event_id, task_id: task.id, action: "delivery_reconciled", status: "succeeded", basis });
        } else if (legacyArchive || task.executionReconciliation?.basis !== basis) {
          const result = await recordEvent({ type: "task.execution_reconciled", event_id: id, task_id: task.id, session_id: task.sessionId,
            ...(legacyArchive ? { archived_at: new Date().toISOString() } : {}), execution_observation: { state, basis, terminal, next_action: nextAction } }, { internalReconciliation: true }, task.lastEventId);
          if (!result.idempotent) actions.push({ event_id: result.event.event_id, task_id: task.id, action: legacyArchive ? "orphan_archived" : state, status: "succeeded", basis });
        }
      } catch (error) {
        const key = fingerprint([task.id, id, error.message]);
        failures.push({ task_id: task.id, code: "reconciliation_failed", label: "对账失败", detail: error.message, key });
        if (!priorKeys.has(key)) actions.push({ task_id: task.id, action: state, status: "failed", basis, error: error.message });
      }
      const action = actions.at(-1);
      if (action?.task_id === task.id) {
        mkdirSync(dirname(taskReconcilePath), { recursive: true });
        appendReconciliation({ type: "reconciliation.action", observedAt: new Date().toISOString(), actions: [action] });
      }
    }
    const findings = [];
    for (const task of unarchivedTasks()) {
      findings.push(...findingsForTask(task).map(finding => ({ ...finding, key: fingerprint([
        task.id, task.sessionId, task.contractRevision, task.currentSubject, finding,
        task.requirementResults, task.verificationClaims,
      ]) })));
    }
    findings.push(...failures);
    const noticeKeys = findings.map(item => item.key);
    const notifications = findings.filter(item => !priorKeys.has(item.key));
    const now = new Date().toISOString();
    const snapshot = { type: "reconciliation.run", observedAt: now,
      reconciled: reconciled.map(task => ({ id: task.id, sessionId: task.sessionId })), noticeKeys, failures, findings: notifications };
    if (reconciled.length || actions.length || notifications.length || noticeKeys.length !== priorKeys.size) {
      mkdirSync(dirname(taskReconcilePath), { recursive: true });
      appendReconciliation({
        type: "reconciliation.run",
        observedAt: now,
        reconciled: reconciled.map((task) => ({ id: task.id, sessionId: task.sessionId })),
        noticeCount: noticeKeys.length, failures, findings: notifications,
      });
    }
    mkdirSync(dirname(taskReconcileStatePath), { recursive: true });
    const temp = `${taskReconcileStatePath}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
    renameSync(temp, taskReconcileStatePath);
    return { reconciled, findings, actions, notifications, observedAt: now };
  } finally { reconciling = false; }
}

// 纯查询：当前账本的对账发现（不写任何文件）。
export function queryFindings() {
  const findings = [];
  for (const task of unarchivedTasks()) findings.push(...findingsForTask(task));
  return findings;
}

export function lastReconciliation() {
  try { return JSON.parse(readFileSync(taskReconcileStatePath, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  // Bootstrap existing installations once, before the first snapshot is saved.
  if (!existsSync(taskReconcilePath)) return null;
  const descriptor = openSync(taskReconcilePath, "r");
  try {
    let position = fstatSync(descriptor).size;
    let suffix = Buffer.alloc(0), oversized = false;
    const chunk = Buffer.allocUnsafe(64 * 1024);
    while (position > 0) {
      const length = Math.min(position, chunk.length);
      position -= length;
      const count = readSync(descriptor, chunk, 0, length, position);
      const block = Buffer.concat([chunk.subarray(0, count), suffix]);
      let end = block.length;
      for (let index = block.length - 1; index >= -1; index--) {
        if (index === -1 && position > 0) break;
        if (index >= 0 && block[index] !== 10) continue;
        if (!oversized) try {
          const record = JSON.parse(block.subarray(index + 1, end).toString("utf8"));
          if (record?.type === "reconciliation.run") return record;
        } catch { /* Ignore corrupt audit rows and continue backwards. */ }
        oversized = false;
        end = index;
      }
      // Match the JSONL reader's 2 MiB row budget; audit history itself is never truncated.
      oversized ||= end > 2 * 1024 * 1024;
      suffix = oversized ? Buffer.alloc(0) : Buffer.from(block.subarray(0, end));
    }
  } finally { closeSync(descriptor); }
  return null;
}
