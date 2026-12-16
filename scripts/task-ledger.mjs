import { appendRotatingAudit } from "./rotating-audit.mjs";
import { eventFingerprint, idempotentEventFields } from "./task-event-identity.mjs";
import { openProjection } from "./task-projection.mjs";
import { eventStore } from "./task-event-store.mjs";
import { autoAcceptanceEvent, readAcceptancePolicy } from "./acceptance-policy.mjs";
import { autoArchiveReason } from "./task-auto-archive.mjs";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { occupiesSession } from "../lib/task-workspace.mjs";
import { taskTimeState, STALE_TASK_MS } from "../app/task-time-state.mjs";
import {
  applyCompletionEvent,
  buildCompletionPacket,
  completionPacketMarkdown,
  computeCompletionReadiness,
  normalizeCompletionEvent,
  restorePersistedReview,
  withCompletionState,
} from "./completion-state.mjs";
import {
  applyTaskPhaseEvent,
  buildTaskPhaseTiming,
  validatePhaseEvent,
  withTaskPhaseTiming,
} from "./task-phase-timing.mjs";

import { switchCheckpoint, validateSessionSwitch } from "./session-switch.mjs";

const projectRoot = resolve(import.meta.dirname, "..");
export const taskEventsPath = resolve(process.env.TASKCENTER_TASK_EVENTS_PATH || join(projectRoot, "data", "task-events.jsonl"));
export const taskLedgerPath = resolve(process.env.TASKCENTER_TASK_LEDGER_PATH || join(projectRoot, "data", "task-ledger.json"));
export const processedEventIdsPath = resolve(process.env.TASKCENTER_TASK_EVENT_IDS_PATH || join(projectRoot, "data", "task-event-ids.json"));
export const taskReconcilePath = resolve(process.env.TASKCENTER_TASK_RECONCILE_PATH || join(projectRoot, "data", "task-reconcile.jsonl"));
export const sessionRegistryPath = resolve(process.env.TASKCENTER_SESSION_REGISTRY_PATH || join(projectRoot, "data", "session-registry.json"));
export const sessionMergesPath = resolve(process.env.TASKCENTER_SESSION_MERGES_PATH || join(projectRoot, "data", "session-merges.json"));

const statuses = new Set(["planned", "in_progress", "blocked", "done_claimed", "verified", "cancelled", "removed"]);
const demoPattern = /^ui-demo-/;
const contextShadowPattern = /^context-[0-9a-f]{24}$/;
const projection = openProjection(taskEventsPath);

function owners(id, merges = loadSessionMerges()) {
  const ids = [id, ...Object.keys(merges).filter(key => merges[key] === id)];
  return { sql: `session IN (${ids.map(() => "?").join(",")})`, ids };
}

function hydrated(rows) {
  const merges = loadSessionMerges();
  return rows.filter(t => t.status !== "removed").map(t => hydrateTask(t, resolveSessionAlias(t.sessionId, merges)));
}

export function ledgerReadable() {
  if (!projection) return existsSync(taskLedgerPath);
  projection.assertReady();
  return true;
}

export function taskPage({ sessionId, status, archived, limit, offset }) {
  if (!projection) return null;
  const filters = ["status <> 'removed'"], args = [];
  if (!archived) filters.push("archived=0");
  if (status) { filters.push("status=?"); args.push(status); }
  if (sessionId) {
    if (canonicalSessionId(sessionId) !== sessionId) return { page: [], total: 0 };
    const owner = owners(sessionId);
    filters.push(owner.sql);
    args.push(...owner.ids);
  }
  const where = filters.join(" AND ");
  return { total: projection.count(where, args),
    page: hydrated(projection.rows(where, [...args, limit, offset], "ORDER BY rowid DESC LIMIT ? OFFSET ?")) };
}

export function* unarchivedTasks() {
  if (!projection) { yield* loadTasks().filter(t => !t.archivedAt); return; }
  let cursor = 0;
  while (true) {
    const batch = projection.batch(cursor);
    if (!batch.length) return;
    cursor = batch.at(-1).rowid;
    yield* hydrated(batch.map(row => JSON.parse(row.payload)));
  }
}

function byContext(id) {
  return projection ? hydrated(projection.rows("context=?", [id])) : loadTasks().filter(task => task.contextTaskId === id);
}

let ledgerCache = null;
let normalizedTasksCache = null;
let sessionRegistryCache = null;
let switchEventsCache = null;
export { taskTimeState, STALE_TASK_MS };

export function loadTasks() {
  if (projection) return hydrated(projection.rows());
  const source = readLedger();
  if (normalizedTasksCache?.source === source) return normalizedTasksCache.tasks.map((task) => withTaskPhaseTiming(withCompletionState(task)));
  const merges = loadSessionMerges();
  const tasks = source
    .filter((task) => task.status !== "removed")
    .map((task) => normalizeDueAtSemantics(task))
    .map((task) => withCompletionState({ ...task, sessionId: resolveSessionAlias(task.sessionId, merges) }));
  normalizedTasksCache = { source, tasks };
  return tasks.map((task) => withTaskPhaseTiming(withCompletionState(task)));
}

function normalizeDueAtSemantics(task) {
  if (task.dueAtExplicit === true) return task;
  return { ...task, dueAt: "", dueAtExplicit: false };
}

export function taskCompletionReadiness(taskId, revision = "") {
  const task = loadTaskById(taskId);
  if (!task) throw new TaskLedgerError(404, "任务不存在。");
  return computeCompletionReadiness(task, revision || task.currentSubject || task.currentRevision || null);
}

export function taskCompletionPacket(taskId) {
  const task = loadTaskById(taskId);
  if (!task) throw new TaskLedgerError(404, "任务不存在。");
  return buildCompletionPacket(task);
}

export function taskPhaseReport(taskId, asOf = "") {
  const task = loadTaskById(taskId);
  if (!task) throw new TaskLedgerError(404, "任务不存在。");
  if (asOf !== "" && asOf !== undefined && asOf !== null) {
    const parsed = asOf instanceof Date ? asOf.getTime() : Date.parse(asOf);
    if (!Number.isFinite(parsed)) throw new TaskLedgerError(400, "as_of 必须是有效 ISO 时间。");
  }
  return buildTaskPhaseTiming(task, asOf || undefined);
}

function contextCompletionTask(contextTaskId, taskCenterTaskId = "") {
  const candidates = byContext(contextTaskId);
  if (taskCenterTaskId) {
    const exact = candidates.find((task) => task.id === taskCenterTaskId);
    if (!exact) throw new TaskLedgerError(404, "TaskCenter task 与 context_task_id 不匹配。");
    return exact;
  }
  const formal = candidates.filter((task) => !isContextShadowTask(task));
  const ready = formal.filter((task) => task.completionReadiness?.completionClaim?.allowed === true);
  if (ready.length === 1) return ready[0];
  if (ready.length > 1) throw new TaskLedgerError(409, "同一 Context task 对应多个可完成 TaskCenter task，请显式指定 taskcenter_task_id。");
  if (formal.length === 1) return formal[0];
  if (formal.length > 1) throw new TaskLedgerError(409, "同一 Context task 对应多个 TaskCenter task，请显式指定 taskcenter_task_id。");
  const shadows = candidates.filter((task) => isContextShadowTask(task));
  if (shadows.length === 1) return shadows[0];
  if (!shadows.length) throw new TaskLedgerError(404, "未找到关联的 TaskCenter task。");
  throw new TaskLedgerError(409, "同一 Context task 对应多个影子任务，无法确定完成对象。");
}

export function taskExport(taskId, format = "json") {
  const task = loadTaskById(taskId);
  if (!task) throw new TaskLedgerError(404, "任务不存在。");
  const auditSummary = taskAuditSummary(taskId);
  const estimateCalibration = taskEstimateCalibration(task);
  return format === "markdown"
    ? `${completionPacketMarkdown(task)}\n## Estimate calibration\n\n- Delivery due: ${estimateCalibration.dueAt || "none"}\n- Estimated active effort: ${formatExportDuration(estimateCalibration.estimatedEffortMs)}\n- Wall elapsed: ${formatExportDuration(estimateCalibration.wallElapsedMs)}\n- Active elapsed: ${estimateCalibration.activeElapsedKnown ? formatExportDuration(estimateCalibration.activeElapsedMs) : "unknown"}\n- Blocked elapsed: ${estimateCalibration.blockedElapsedMs === null ? "unknown" : formatExportDuration(estimateCalibration.blockedElapsedMs)}\n- Schedule overdue: ${formatExportDuration(estimateCalibration.scheduleOverdueMs)}\n- Effort variance: ${estimateCalibration.effortVarianceMs === null ? "unknown" : formatExportDuration(estimateCalibration.effortVarianceMs)}\n- Estimate revisions: ${estimateCalibration.estimateHistory.length}\n\n## Audit summary\n\n- Events: ${auditSummary.eventCount}\n- First occurred: ${auditSummary.firstOccurredAt || "none"}\n- Last recorded: ${auditSummary.lastRecordedAt || "none"}\n`
    : { ...buildCompletionPacket(task), estimateCalibration, auditSummary };
}

function taskEstimateCalibration(task) {
  const timing = taskTimeState(task);
  return {
    dueAt: task.dueAt || "",
    estimatedEffortMs: timing.estimatedEffortMs,
    wallElapsedMs: timing.wallElapsedMs,
    activeElapsedMs: timing.activeElapsedMs,
    activeElapsedKnown: timing.activeElapsedKnown,
    blockedElapsedMs: timing.blockedElapsedMs,
    blockedRatio: timing.blockedRatio,
    scheduleOverdueMs: timing.scheduleOverdueMs,
    effortVarianceMs: timing.effortVarianceMs,
    estimateHistory: timing.estimateHistory,
  };
}

function formatExportDuration(value) {
  if (value === null || !Number.isFinite(Number(value))) return "unknown";
  return `${Math.round(Number(value) / 60000)} minutes`;
}

function taskAuditSummary(taskId) {
  if (!existsSync(taskEventsPath)) return { eventCount: 0, eventTypes: {}, firstOccurredAt: "", lastRecordedAt: "" };
  const summary = { eventCount: 0, eventTypes: {}, firstOccurredAt: "", lastRecordedAt: "" };
  const indexed = eventStore(taskEventsPath);
  for (const line of indexed ? indexed.events({ taskId }) : taskEventLinesForward()) {
    if (typeof line === "string" && !line.trim()) continue;
    let event;
    try { event = typeof line === "string" ? JSON.parse(line) : line; } catch { continue; }
    if (event.task_id !== taskId) continue;
    summary.eventCount += 1;
    summary.eventTypes[event.type] = (summary.eventTypes[event.type] || 0) + 1;
    const occurred = event.occurred_at || event.created_at;
    const recorded = event.recorded_at || event.created_at;
    if (occurred && (!summary.firstOccurredAt || occurred < summary.firstOccurredAt)) summary.firstOccurredAt = occurred;
    if (recorded && (!summary.lastRecordedAt || recorded > summary.lastRecordedAt)) summary.lastRecordedAt = recorded;
  }
  return summary;
}

export function isContextShadowTask(taskOrId) {
  const taskId = typeof taskOrId === "string" ? taskOrId : taskOrId?.id;
  return contextShadowPattern.test(String(taskId || ""));
}

export function taskSessionAgent(task) {
  return task.agent && task.agent !== "unknown" ? task.agent
    : registeredSession(canonicalSessionId(task.sessionId))?.agent || "unknown";
}

export function inactiveOwnerArchiveReady(task, terminal, now = Date.now()) {
  if (!["planned", "in_progress"].includes(task.status) || task.cliRuns?.some(run => run.status === "active")
    || task.runs?.some(run => !run.ended_at)) return false;
  const source = registeredSession(canonicalSessionId(task.sessionId));
  const quietSince = Math.max(Date.parse(task.updatedAt || task.createdAt), Date.parse(source?.lastSeenAt || task.createdAt));
  if (!Number.isFinite(quietSince) || now - quietSince < 300_000) return false;
  const prior = task.executionReconciliation;
  if (terminal) return Boolean(prior?.terminal && ["at", "type", "turn_id"].every(key => prior.terminal[key] === terminal[key]));
  return Boolean(source && taskSessionAgent(task) !== "codex" && !task.runs?.length
    && ["legacy_run_missing", "owner_inactive"].includes(prior?.basis));
}

export function* visibleTaskSnapshot() {
  if (!projection) { yield* loadVisibleTasks().reverse(); return; }
  const merges = loadSessionMerges();
  for (const task of projection.snapshot()) {
    if (task.status !== "removed" && !isContextShadowTask(task)) yield hydrateTask(task, resolveSessionAlias(task.sessionId, merges));
  }
}

export function loadVisibleTasks() {
  return Array.from(unarchivedTasks()).filter(task => !isContextShadowTask(task));
}

// Gate requests need one Session; hydrate completion/timing only after selecting it.
export function loadVisibleSessionTasks(sessionId, { exact = false } = {}) {
  const merges = exact ? {} : loadSessionMerges();
  const canonical = exact ? sessionId : resolveSessionAlias(sessionId, merges);
  projection?.assertReady();
  const owner = owners(canonical, merges);
  return (projection ? projection.rows(owner.sql + " AND archived=0", owner.ids) : readLedger())
    .filter(task => task.status !== "removed" && !task.archivedAt && !isContextShadowTask(task)
      && (exact ? task.sessionId : resolveSessionAlias(task.sessionId, merges)) === canonical)
    .map(task => hydrateTask(task, canonical));
}

export function loadTaskById(taskId) {
  if (typeof taskId !== "string" || !taskId) return null;
  const task = projection ? projection.rows("id=? AND status<>'removed'", [taskId])[0]
    : readLedger().find(task => task.id === taskId && task.status !== "removed");
  return task ? hydrateTask(task, canonicalSessionId(task.sessionId)) : null;
}

function hydrateTask(task, sessionId) {
  return withTaskPhaseTiming(withCompletionState({ ...normalizeDueAtSemantics(task), sessionId }));
}

export function isLocalTaskId(taskId) {
  return Boolean(taskId && (projection ? projection.count("id=?", [taskId]) : readLedger().some(task => task.id === taskId)));
}

export function loadSessionMerges() {
  if (!existsSync(sessionMergesPath)) return {};
  try {
    const value = JSON.parse(readFileSync(sessionMergesPath, "utf8"));
    const canonical = typeof value?.canonicalSessionId === "string" ? value.canonicalSessionId : "";
    const aliases = Array.isArray(value?.aliases) ? value.aliases : [];
    if (!canonical) return {};
    return Object.fromEntries(aliases.filter((id) => typeof id === "string" && id).map((id) => [id, canonical]));
  } catch {
    return {};
  }
}

export function canonicalSessionId(sessionId) {
  return resolveSessionAlias(sessionId, loadSessionMerges());
}

function resolveSessionAlias(sessionId, merges) {
  const value = String(sessionId || "");
  return merges[value] || value;
}

export function isProjectContextClientSessionId(sessionId) {
  return /^codex:[0-9a-f]{32}$/i.test(String(sessionId || ""));
}

export function loadSessionRegistry() {
  return { ...registrySnapshot() };
}

export function registeredSession(id) {
  return registrySnapshot()[id];
}

function registrySnapshot() {
  const registryIdentity = fileIdentity(sessionRegistryPath);
  const mergesIdentity = fileIdentity(sessionMergesPath);
  const baseIdentity = `${registryIdentity}:${mergesIdentity}`;
  if (sessionRegistryCache?.baseIdentity === baseIdentity
    && (!sessionRegistryCache.useLegacyEvents || sessionRegistryCache.eventsIdentity === fileIdentity(taskEventsPath))) {
    return sessionRegistryCache.value;
  }
  let registry = {};
  if (existsSync(sessionRegistryPath)) {
    try {
      const value = JSON.parse(readFileSync(sessionRegistryPath, "utf8"));
      registry = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
      registry = {};
    }
  }
  const useLegacyEvents = Object.keys(registry).length === 0;
  const eventsIdentity = useLegacyEvents ? fileIdentity(taskEventsPath) : null;
  // 兼容注册表上线前的历史事件：已有 session.register 也应显示为已登记。
  try {
    if (useLegacyEvents && existsSync(taskEventsPath)) {
      const indexed = eventStore(taskEventsPath);
      for (const line of indexed ? indexed.events({ type: "session.register" }) : taskEventLinesForward()) {
        if (typeof line === "string" && !line.trim()) continue;
        const event = typeof line === "string" ? JSON.parse(line) : line;
        if (event.type !== "session.register" || !event.session_id) continue;
        const current = registry[event.session_id];
        registry[event.session_id] = {
          ...(current || {}),
          sessionId: event.session_id,
          agent: current?.agent || event.agent || "unknown",
          provider: current?.provider || event.provider || "unknown",
          model: current?.model || event.model || "unknown",
          workspace: current?.workspace || event.workspace || "",
          registeredAt: current?.registeredAt || event.created_at || "",
          lastSeenAt: event.created_at || current?.lastSeenAt || "",
        };
      }
    }
  } catch {
    registry = {};
  }
  const merges = loadSessionMerges();
  const normalized = {};
  for (const [sessionId, entry] of Object.entries(registry)) {
    if (merges[sessionId]) continue;
    const canonical = resolveSessionAlias(entry?.sessionId || sessionId, merges);
    if (!canonical || normalized[canonical]) continue;
    normalized[canonical] = { ...entry, sessionId: canonical };
  }
  sessionRegistryCache = { baseIdentity, useLegacyEvents, eventsIdentity, value: normalized };
  return normalized;
}

function fileIdentity(path) {
  try { return snapshotIdentity(statSync(path)); } catch { return "missing"; }
}

function snapshotIdentity(info) {
  return `${info.dev || 0}:${info.ino || 0}:${info.size}:${info.mtimeMs}`;
}

export function getSessionStatuses(availableSessionIds = [], tasks = loadTasks()) {
  const registry = loadSessionRegistry();
  const ids = new Set([
    ...Object.keys(registry),
    ...availableSessionIds.filter((id) => typeof id === "string" && id),
    ...tasks.map((task) => task.sessionId).filter(Boolean),
  ]);
  return [...ids].map((sessionId) => {
    const entry = registry[sessionId];
    const sessionTasks = tasks.filter((task) => task.sessionId === sessionId);
    return {
      sessionId,
      agent: entry?.agent || "unknown",
      provider: entry?.provider || "unknown",
      model: entry?.model || "unknown",
      workspace: entry?.workspace || "",
      registeredAt: entry?.registeredAt || "",
      lastSeenAt: entry?.lastSeenAt || "",
      l0Audit: entry?.l0Audit || { count: 0, lastAt: "" },
      scheduledReadonly: entry?.scheduledReadonly || null,
      status: entry ? "registered" : "unregistered",
      reason: entry ? "已登记 Session，等待任务或持续上报" : "未发现 session.register",
      taskCount: sessionTasks.length,
      lastTaskAt: sessionTasks.reduce((latest, task) => task.updatedAt > latest ? task.updatedAt : latest, ""),
    };
  });
}

export function setSessionScheduledReadonlyProfile(sessionId, profile) {
  const registry = loadSessionRegistry();
  const current = registry[sessionId];
  if (!current) throw new TaskLedgerError(409, "当前 Session 尚未登记，请先完成 SessionStart 登记。");
  const next = {
    profile: String(profile?.profile || ""),
    automationId: String(profile?.automation_id || profile?.automationId || ""),
    projectId: String(profile?.project_id || profile?.projectId || ""),
    workspaceRoot: String(profile?.workspace_root || profile?.workspaceRoot || ""),
    reportPath: String(profile?.report_path || profile?.reportPath || ""),
    taskMutation: false,
    pcaMutation: false,
    reportMutation: profile?.report_mutation === true || profile?.reportMutation === true,
    network: false,
    activatedAt: new Date().toISOString(),
    scanExempt: current.scheduledReadonly?.scanExempt === true,
    scanExemptUpdatedAt: current.scheduledReadonly?.scanExemptUpdatedAt || "",
  };
  if (next.profile !== "scheduled_readonly" || next.automationId !== "instory" || next.projectId !== "instory") {
    throw new TaskLedgerError(400, "scheduled_readonly Session Profile 身份无效。");
  }
  if (!next.workspaceRoot || !next.reportPath || !next.reportMutation) {
    throw new TaskLedgerError(400, "scheduled_readonly Session Profile 缺少资源绑定或唯一报告写能力。");
  }
  registry[sessionId] = { ...current, scheduledReadonly: next, lastSeenAt: next.activatedAt };
  persistSessionRegistry(registry);
  return next;
}

export function setSessionScheduledReadonlyScanExemption(sessionId, enabled) {
  const registry = loadSessionRegistry();
  const current = registry[sessionId];
  if (!current) throw new TaskLedgerError(409, "当前 Session 尚未登记，请先完成 SessionStart 登记。");
  if (current.scheduledReadonly?.profile !== "scheduled_readonly") {
    throw new TaskLedgerError(409, "当前 Session 未绑定 scheduled_readonly Profile。");
  }
  const updatedAt = new Date().toISOString();
  registry[sessionId] = {
    ...current,
    lastSeenAt: updatedAt,
    scheduledReadonly: {
      ...current.scheduledReadonly,
      scanExempt: enabled === true,
      scanExemptUpdatedAt: updatedAt,
    },
  };
  persistSessionRegistry(registry);
  return registry[sessionId].scheduledReadonly;
}

// L0 only retains a per-session aggregate.  It deliberately creates neither a
// task nor an append-only command log, which keeps inspection history private.
export function recordSessionL0Audit(sessionId) {
  const registry = loadSessionRegistry();
  const current = registry[sessionId];
  if (!current) throw new TaskLedgerError(409, "当前 Session 尚未登记，请先完成 SessionStart 登记。");
  const now = new Date().toISOString();
  registry[sessionId] = {
    ...current,
    lastSeenAt: now,
    l0Audit: { count: Number(current.l0Audit?.count || 0) + 1, lastAt: now },
  };
  persistSessionRegistry(registry);
  return registry[sessionId].l0Audit;
}

function persistSessionRegistry(registry) {
  mkdirSync(dirname(sessionRegistryPath), { recursive: true });
  const temporaryPath = `${sessionRegistryPath}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(registry, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporaryPath, sessionRegistryPath);
  sessionRegistryCache = null;
}

export function reconcileTasks(availableSessionIds, ids) {
  const merges = loadSessionMerges();
  const available = new Set([...availableSessionIds]
    .filter((id) => typeof id === "string" && id)
    .map(id => resolveSessionAlias(id, merges)));
  const registered = new Set(Object.keys(registrySnapshot()));
  projection?.assertReady();
  const tasks = projection ? projection.owners(ids) : readLedger();
  const staleOwners = tasks.filter((task) => {
    if (task.status === "removed" || task.archivedAt || task.sessionReleased) return false;
    const sessionId = resolveSessionAlias(task.sessionId, merges);
    if (!sessionId) return false;
    return !task.sessionDetachedAt && !available.has(sessionId) && !registered.has(sessionId);
  });
  if (!staleOwners.length) return [];
  const stale = projection ? staleOwners.map(t => projection.rows("id=?", [t.id])[0]) : staleOwners;
  const now = new Date().toISOString();
  const staleIds = new Set(stale.map((task) => task.id));
  // 任务不随会话消失而失去归属：收口 Run（session_detached）并标记会话脱离，保留任务与未决事项；
  // 不自动判定完成/失败，也不允许安全接管；removed 仅保留给显式移除操作。
  const nextTasks = (projection ? stale : tasks).map((task) => staleIds.has(task.id)
    ? withDetachedRun(task, now)
    : task);
  if (projection) projection.update(nextTasks);
  else persistTasks(nextTasks);
  mkdirSync(dirname(taskReconcilePath), { recursive: true });
  appendRotatingAudit(taskReconcilePath, {
    type: "task.reconcile",
    detachedAt: now,
    reason: "任务 session_id 不在当前可用 Codex 会话源中：收口运行并保留任务（不自动移除）",
    availableSessionCount: available.size,
    tasks: stale.map((task) => ({ id: task.id, sessionId: task.sessionId, title: task.title })),
  }, 20 * 1024 * 1024);
  return stale;
}

function withDetachedRun(task, now) {
  let next = { ...task, sessionDetachedAt: task.sessionDetachedAt || now, updatedAt: now, lastEventId: `detach-${randomUUID()}` };
  const runs = [...(next.runs || [])];
  const last = runs[runs.length - 1];
  if (last && !last.ended_at) runs[runs.length - 1] = { ...last, ended_at: now, ended_reason: "session_detached" };
  return { ...next, runs };
}

function readLedger() {
  if (!existsSync(taskLedgerPath)) {
    ledgerCache = null;
    return [];
  }
  try {
    const info = statSync(taskLedgerPath);
    const identity = snapshotIdentity(info);
    if (ledgerCache?.identity === identity) return ledgerCache.tasks;
    const value = JSON.parse(readFileSync(taskLedgerPath, "utf8"));
    const tasks = Array.isArray(value) ? value : [];
    ledgerCache = { identity, tasks };
    return tasks;
  } catch {
    return [];
  }
}

export function switchTasks(sessionId, taskId, switchId) {
  if (!projection) return loadTasks();
  const owner = owners(canonicalSessionId(sessionId));
  return hydrated(projection.rows(`${owner.sql} OR id=? OR previous=? OR json_extract(payload,'$.sessionSwitchId')=?
    OR EXISTS(SELECT 1 FROM json_each(payload,'$.sessionHistory') WHERE value=?)`,
    [...owner.ids, taskId || null, taskId || null, switchId || null, sessionId || ""]));
}

function relatedTasks(input, raw) {
  if (!projection) return raw ? readLedger().filter(task => task.status !== "removed") : loadTasks();
  if (input.session_switch_id) return switchTasks(input.session_id, input.task_id, input.session_switch_id);
  // Empty previous means no predecessor. It must never match an auto-ID request.
  const id = input.task_id ? String(input.task_id) : null;
  const ownerId = input.session_id || projection.rows("id=?", [id])[0]?.sessionId;
  const owner = owners(canonicalSessionId(ownerId));
  const rows = projection.rows(`id=? OR previous=? OR (${owner.sql} AND ((archived=0 AND status IN ('planned','in_progress','blocked')) OR (context=? AND context<>'')))`,
    [id, id, ...owner.ids, input.context_task_id || ""]).filter(t => t.status !== "removed");
  return raw ? rows : hydrated(rows);
}

export function recordTaskEvent(input, options = {}) {
  projection?.assertReady();
  if (input?.type === "task.execution_reconciled" && options.internalReconciliation !== true) throw new TaskLedgerError(403, "执行对账事件仅允许内部确定性对账器写入。");
  if (["bug", "bug_merge", "bug_acceptance"].some(field => Object.hasOwn(input || {}, field))) throw new TaskLedgerError(400, "RETIRED_BUG_WORKFLOW：Bug 闭环字段已退休，不接受新写入。");
  // Tool telemetry needs the target's full projection, but must not hydrate or
  // rewrite unrelated tasks' derived state on every gated command.
  const toolEvent = input?.type === "tool.call";
  const registrationOnly = input?.type === "session.register" && !input.task_id;
  const tasks = registrationOnly ? [] : relatedTasks(input, toolEvent);
  const selected = input?.task_id ? tasks.find((task) => task.id === String(input.task_id)) : null;
  const current = toolEvent && selected ? hydrateTask(selected, canonicalSessionId(selected.sessionId)) : selected;
  let event;
  try { event = normalizeEvent(input, current); }
  catch (error) { if (Number.isInteger(error.statusCode)) throw new TaskLedgerError(error.statusCode, error.message); throw error; }
  if (event.type === "task.resume" && !options.authorizedResume) throw new TaskLedgerError(403, "task.resume 只能通过已校验的 Session 恢复入口。");
  const sessionRegistry = registrySnapshot();
  const eventSessionId = canonicalSessionId(event.session_id);
  const isRegistered = Boolean(eventSessionId && sessionRegistry[eventSessionId]);

  if (options.requireRegistered
    && ["session.register", "task.create"].includes(event.type)
    && isProjectContextClientSessionId(event.session_id)) {
    throw new TaskLedgerError(409, "检测到 ProjectContext client_session_id；正式 TaskCenter 任务必须使用真实 Codex Session UUID。");
  }

  // 已注册的 session 始终有效，无需在 Codex dashboard 中检查
  if (event.type === "task.create" && options.availableSessionIds && !isRegistered) {
    const available = new Set(options.availableSessionIds);
    if (!available.has(event.session_id)) {
      throw new TaskLedgerError(409, "任务 session_id 不在当前可用会话中，已拒绝写入。");
    }
  }
  if (event.type === "task.create" && options.requireRegistered && !isRegistered) {
    throw new TaskLedgerError(409, "当前 Session 尚未登记，请先调用 taskcenter_session_register。");
  }
  const processed = loadProcessedEventIds();
  if (event.type === "task.create" && !current && isLocalTaskId(event.task_id)) {
    throw new TaskLedgerError(409, "TASK_LEDGER_RECOVERY_REQUIRED：任务已移除，请先核对恢复预览，不能重新创建。");
  }
  const projectedPhaseEvent = event.type === "phase.reported"
    ? (current?.phaseEvents || []).find((item) => item.event_id === event.event_id)
    : null;
  // Creation retries must also consult durable history after the bounded ID cache expires.
  const storedEvent = eventStore(taskEventsPath) || processed.has(event.event_id) || event.type === "task.create" || event.type === "task.close" || event.type === "review.reported" || event.session_switch_id || projectedPhaseEvent
    ? findStoredTaskEvent(event.event_id, event.type === "task.create" && !current ? event.task_id : "")
    : null;
  if (event.type === "task.create" && storedEvent && storedEvent.event_id !== event.event_id) {
    if (event.session_switch_id && storedEvent.session_switch_id === event.session_switch_id) {
      throw new TaskLedgerError(409, "SWITCH_ALREADY_CONSUMED");
    }
    throw new TaskLedgerError(409, "TASK_LEDGER_RECOVERY_REQUIRED：历史任务缺失或已移除，请先核对恢复预览，不能重新创建。");
  }
  if (processed.has(event.event_id) || storedEvent || projectedPhaseEvent) {
    const original = storedEvent;
    if (!original) {
      throw new TaskLedgerError(409, "event_id 已处理，但找不到原始事件，拒绝不安全重放。");
    }
    if (event.type === "review.reported" && event.review_attestation?.route_id && event.review_attestation.route_id === original.review_attestation?.route_id) {
      event.review_attestation.observed_at = original.review_attestation.observed_at;
    }
    // task.create 未显式传 task_id 时由首次请求生成；重试仍应命中首次生成的任务。
    if (event.type === "task.create" && !String(input.task_id || "")) {
      event.task_id = original.task_id;
    }
    const replayEvent = original.text_format === "multiline-v1" ? event : {
      ...normalizeEvent(input, current, true), event_id: event.event_id, task_id: event.task_id,
    };
    if (!sameIdempotentEvent(original, replayEvent)) {
      throw new TaskLedgerError(409, "event_id 已被不同事件使用，拒绝重放。");
    }
    let originalTask = original.task_id
      ? (projection ? loadTaskById(original.task_id) : tasks.find((task) => task.id === original.task_id)) ?? null
      : null;
    if (!projection && toolEvent && originalTask) originalTask = hydrateTask(originalTask, canonicalSessionId(originalTask.sessionId));
    if (originalTask && event.type !== "review.reported" && eventStore(taskEventsPath)?.projectionBehind(original.event_id, originalTask.lastEventId)) {
      throw new TaskLedgerError(409, "TASK_LEDGER_RECOVERY_REQUIRED：事件已持久化但任务投影落后，请核对恢复预览；不会重放写请求。");
    }
    if (event.type === "review.reported" && original.review_attestation?.id && originalTask && !originalTask.reviewAttestations?.some((review) => review.id === original.review_attestation.id)) {
      // The event can survive a crash before the task projection and processed-ID cache do.
      // Only the stored event after the idempotency check can take this path.
      // Do not reapply old lifecycle transitions or bind it to the current contract.
      originalTask = restorePersistedReview(originalTask, original, persistedReviewSuccessors(original));
      if (projection) projection.update([originalTask]);
      else persistTasks(readLedger().map((task) => task.id === originalTask.id ? originalTask : task));
      processed.add(original.event_id);
      persistProcessedEventIds(processed);
    }
    if (original.session_switch_id && !originalTask) throw new TaskLedgerError(409, "SWITCH_LEDGER_RECOVERY_REQUIRED");
    if (event.type === "task.create" && !originalTask) {
      throw new TaskLedgerError(409, "TASK_LEDGER_RECOVERY_REQUIRED：历史任务缺失或已移除，请先核对恢复预览，不能重新创建。");
    }
    // 返回首次持久化的事件，确保外部补偿同步不能被重投 payload 篡改。
    return { event: original, task: originalTask, idempotent: true };
  }
  const switchEvents = event.session_switch_id || (current && ["done_claimed", "verified", "cancelled"].includes(current.status)) ? storedSwitchEvents() : [];
  if (current && (tasks.some((task) => task.previousTaskId === current.id) || switchEvents.some((item) => item.previous_task_id === current.id))) {
    throw new TaskLedgerError(409, "SWITCH_PREDECESSOR_SEALED：顺序切换后的旧任务不可变。");
  }
  if (event.release_session) {
    if (!options.requireRegistered || !isRegistered || !current || current.archivedAt || isContextShadowTask(current)
      || canonicalSessionId(current.sessionId) !== eventSessionId
      || sessionRegistry[eventSessionId].workspace !== current.workspace || event.workspace !== current.workspace) {
      throw new TaskLedgerError(403, "只有当前工作区的登记执行会话可释放正式任务。");
    }
    const run = current.runs?.at(-1);
    if (!occupiesSession(current) || !run || canonicalSessionId(run.session_id) !== eventSessionId || (run.ended_at && run.ended_reason !== "blocked")
      || current.executionReconciliation || current.cliRuns?.some(run => run.status === "active")) {
      throw new TaskLedgerError(409, "TASK_SESSION_RELEASE_UNAVAILABLE：存在未核实的执行，或没有可释放的 Run。");
    }
  }
  if (current) {
    const releasedSessions = current.releasedSessionIds || [];
    const releasedCaller = Boolean(eventSessionId && releasedSessions.some(id => canonicalSessionId(id) === eventSessionId));
    const independentEvent = !event.status && ["review.reported", "review_cycle.reported", "acceptance.accepted", "acceptance.rejected", "task.reminder"].includes(event.type);
    const offlineEvidence = !eventSessionId && !event.status
      && ["subject.updated", "requirement.reported", "verification.reported"].includes(event.type);
    const manualMetadata = options.manualTaskAction && (!current.sessionReleased
      || (event.type === "task.update" && (!event.status || event.status === "cancelled"))
      || (event.type === "task.review" && !event.status));
    if (event.type === "task.resume" && releasedCaller) {
      throw new TaskLedgerError(409, "TASK_FRESH_SESSION_REQUIRED：已释放该任务的 Session 不能重新获得执行权，请换一个未释放过该任务的 Session。");
    }
    if ((current.sessionReleased || releasedCaller || (releasedSessions.length && !eventSessionId))
      && !options.authorizedResume && !independentEvent && !manualMetadata && !offlineEvidence) {
      throw new TaskLedgerError(409, "TASK_SESSION_RELEASED：请先通过恢复入口获取该任务的执行权。");
    }
  }
  let previousTaskId = "";
  if (event.type === "task.create" && !current && event.session_switch_id) {
    if (switchEvents.some((item) => item.session_switch_id === event.session_switch_id)) throw new TaskLedgerError(409, "SWITCH_ALREADY_CONSUMED");
    previousTaskId = validateSessionSwitch(event, tasks, (id) => {
      const predecessor = tasks.find((task) => task.id === id && task.sessionId === eventSessionId);
      return switchCheckpoint(predecessor, tasks, sessionRegistry[eventSessionId], []);
    });
  }
  if (options.requireRegistered && current && ["done_claimed", "verified", "cancelled"].includes(current.status) && event.goal && event.goal !== current.goal) {
    throw new TaskLedgerError(409, "new_session_required：不能将已关闭任务改造成新的交付目标。");
  }
  // 对已存在的任务，先校验 session 归属，再决定幂等或拒绝。
  if (current) {
    // 人工操作事件（event_id 以 "manual-" 开头）绕过归属校验，但必须本机 UI 来源
    const reviewEvidence = ["review.reported", "review_cycle.reported"].includes(event.type);
    const phaseEvidence = event.type === "phase.reported";
    const ownerSession = canonicalSessionId(current.sessionId);
    const sameOwnerSession = Boolean(ownerSession && eventSessionId && ownerSession === eventSessionId);
    const authorizedPhaseSession = phaseEvidence && authorizePhaseSession(current, event, sameOwnerSession);
    if (!options.authorizedResume && (options.requireRegistered || !event.event_id.startsWith("manual-")) && !reviewEvidence && !authorizedPhaseSession && current.sessionId && event.session_id && !sameOwnerSession) {
      throw new TaskLedgerError(403, "当前 Session 不是该任务的登记 Session。");
    }
    if (options.requireRegistered && (reviewEvidence || (phaseEvidence && !sameOwnerSession)) && !isRegistered) {
      throw new TaskLedgerError(409, phaseEvidence ? "阶段事件 Session 尚未登记。" : "Reviewer Session 尚未登记。");
    }
    // 任务幂等：同一 session 的 task.create 对已存在的任务视为幂等更新，不新建。
    if (event.type === "task.create") {
      return { event, task: current, idempotent: true };
    }
  } else {
    // 任务不存在时，只有 task.create 可以创建，其他操作返回 404。
    if (event.type !== "task.create" && event.type !== "session.register") {
      throw new TaskLedgerError(404, "任务不存在，请先创建任务。");
    }
  }
  // close 仅声明执行完成；缺证据由就绪度如实反映，不在此强迫补报或伪造通过。
  if (event.type !== "task.close" && event.status === "done_claimed" && !event.event_id.startsWith("manual-") && !event.tests.length && !event.evidence.length) {
    throw new TaskLedgerError(400, "done_claimed 需附带 tests 或 evidence，避免将未验证完成误判为已完成。");
  }
  if (event.context_task_id && event.context_task_id !== current?.contextTaskId
    && (event.context_task_id === event.task_id || isLocalTaskId(event.context_task_id))) {
    throw new TaskLedgerError(409, "CONTEXT_TASK_ID_IS_LOCAL：context_task_id 必须是 ProjectContext 语义任务 ID，不能填 TaskCenter 执行任务 ID。");
  }
  let next = event.type === "session.register"
    ? null
    : event.type === "task.reminder"
      ? current
      : applyEvent(current, event);
  const activeConflict = next && !next.archivedAt && !isContextShadowTask(next) && occupiesSession(next)
    ? findActiveTaskConflict(tasks, next, toolEvent)
    : null;
  if (activeConflict) throw new TaskLedgerError(409, `ACTIVE_TASK_CONFLICT：当前 Session 已有活跃任务 ${activeConflict.id}。`);
  if (previousTaskId) {
    next = { ...next, previousTaskId, sessionSwitchId: event.session_switch_id };
    event.previous_task_id = previousTaskId;
  }
  if (next) {
    // Persist the validated producer binding for evidence replay. Evidence without
    // a producer revision is accepted only on the initial contract (revision 1).
    event.contract_revision = next.contractRevision || 1;
    event.previous_state = current ? auditState(current) : null;
    event.new_state = auditState(next);
    event.timestamp = event.created_at;
  }
  let nextTasks = next
    ? current ? tasks.map((task) => task.id === next.id ? next : task) : [...tasks, next]
    : tasks;
  const supersededTaskIds = next && event.type === "task.create"
    ? contextShadowsAdoptedBy(next, tasks)
    : [];
  if (supersededTaskIds.length) {
    event.superseded_task_ids = supersededTaskIds;
    next = {
      ...next,
      adoptedTaskIds: [...new Set([...(next.adoptedTaskIds || []), ...supersededTaskIds])],
    };
    nextTasks = tasks
      .map((task) => supersededTaskIds.includes(task.id) ? supersedeShadow(task, next.id, event) : task)
      .concat(next);
  }
  mkdirSync(dirname(taskEventsPath), { recursive: true });
  const derivedEvents = derivedCompletionEvents(current, next, event);
  if (next && ["task.close", "task.report", "requirement.reported", "verification.reported"].includes(event.type)) {
    const candidate = autoAcceptanceEvent(next, readAcceptancePolicy(), event.created_at);
    if (candidate) {
      const automatic = normalizeEvent(candidate, next);
      automatic.contract_revision = next.contractRevision || 1;
      const accepted = applyEvent(next, automatic);
      automatic.previous_state = auditState(next);
      automatic.new_state = auditState(accepted);
      nextTasks = nextTasks.map(task => task.id === next.id ? accepted : task);
      next = accepted;
      derivedEvents.push(automatic);
    }
  }
  if (projection && next) {
    projection.append([event, ...derivedEvents], nextTasks.filter(t => t.id === next.id || supersededTaskIds.includes(t.id)));
  } else appendTaskEvents([event, ...derivedEvents]);
  if (next && !projection) {
    // Keep removed records available for historical recovery; loadTasks hides them from views.
    const nextIds = new Set(nextTasks.map((task) => task.id));
    persistTasks([...readLedger().filter((task) => task.status === "removed" && !nextIds.has(task.id)), ...nextTasks]);
  }
  touchSession(event);
  processed.add(event.event_id);
  for (const derived of derivedEvents) processed.add(derived.event_id);
  persistProcessedEventIds(processed);
  return { event, task: next, supersededTaskIds };
}

function findActiveTaskConflict(tasks, next, rawTasks) {
  const merges = loadSessionMerges();
  const owner = resolveSessionAlias(next.sessionId, merges);
  return tasks.find((task) => task.id !== next.id && !task.archivedAt && !isContextShadowTask(task)
    && occupiesSession(task)
    && (rawTasks ? resolveSessionAlias(task.sessionId, merges) : task.sessionId) === owner);
}

function authorizePhaseSession(task, event, sameOwnerSession) {
  let reviewActor = false;
  if (event.review_cycle_id) {
    const cycle = (task.reviewCycles || []).find((item) => item.cycle_id === event.review_cycle_id);
    if (!cycle) throw new TaskLedgerError(404, "阶段事件引用的 Review Cycle 不存在。");
    const reviewerSession = cycle.reviewer?.session_id || cycle.reviewer?.id || "";
    reviewActor = Boolean(reviewerSession && canonicalSessionId(reviewerSession) === canonicalSessionId(event.session_id));
  }
  return sameOwnerSession || reviewActor;
}

function derivedCompletionEvents(previous, next, source) {
  if (!previous || !next) return [];
  const transitions = [];
  const add = (type, reason) => transitions.push({
    event_id: `${source.event_id}:${type}`,
    type,
    task_id: next.id,
    context_task_id: next.contextTaskId || "",
    session_id: source.session_id,
    timestamp: source.created_at,
    created_at: source.created_at,
    occurred_at: source.occurred_at || source.created_at,
    recorded_at: source.created_at,
    actor: source.actor || source.agent,
    subject_ref: next.currentSubject || null,
    reason,
    previous_state: auditState(previous),
    new_state: auditState(next),
  });
  if (previous.verificationStatus !== "stale" && next.verificationStatus === "stale") add("verification.staled", "current subject changed after verification");
  if (previous.reviewStatus !== "stale" && next.reviewStatus === "stale") add("review.staled", "current subject changed after review");
  if (!previous.completionReadiness?.ready && next.completionReadiness?.ready) add("acceptance.ready", "all completion requirements satisfied");
  return transitions;
}

const activeTaskStatuses = new Set(["planned", "in_progress", "blocked"]);



function findStoredTaskEvent(eventId, missingTaskId = "") {
  const indexed = eventStore(taskEventsPath);
  if (indexed) return indexed.find(eventId, missingTaskId);
  if (!existsSync(taskEventsPath)) return null;
  const eventNeedle = JSON.stringify(eventId);
  const taskNeedle = missingTaskId ? JSON.stringify(missingTaskId) : "";
  const needles = [eventNeedle, ...(taskNeedle ? [taskNeedle] : [])].map(value => Buffer.from(value));
  const scan = { bytes: 0, decoded_lines: 0 };
  const started = performance.now();
  let found = false;
  try {
    for (const line of taskEventLinesBackwards(needles, scan)) {
      try {
        const candidate = JSON.parse(line);
        if (candidate.event_id === eventId || (missingTaskId && candidate.type === "task.create" && candidate.task_id === missingTaskId)) {
          found = true;
          return candidate;
        }
      } catch {
        // 忽略其他损坏行，继续寻找精确 event_id。
      }
    }
    return null;
  } finally {
    if (scan.bytes >= 1024 * 1024) console.error(JSON.stringify({ event: "task_history_scan", at: new Date().toISOString(), kind: "event_lookup",
      ...scan, elapsed_ms: Math.round(performance.now() - started), found }));
  }
}

// Search blocks in native code; reconstruct only candidate lines, including split UTF-8/needles.
function* taskEventLinesBackwards(needles, scan = null) {
  const descriptor = openSync(taskEventsPath, "r");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const overlapSize = Math.max(...needles.map(needle => needle.length)) - 1;
  let overlap = Buffer.alloc(0);
  try {
    const total = fstatSync(descriptor).size;
    let position = total;
    while (position > 0) {
      const length = Math.min(buffer.length, position);
      position -= length;
      const bytesRead = readSync(descriptor, buffer, 0, length, position);
      if (scan) scan.bytes += bytesRead;
      if (!bytesRead) { overlap = Buffer.alloc(0); continue; }
      const bytes = overlap.length ? Buffer.concat([buffer.subarray(0, bytesRead), overlap]) : buffer.subarray(0, bytesRead);
      let match = -1;
      for (const needle of needles) match = Math.max(match, bytes.lastIndexOf(needle, bytesRead - 1));
      if (match >= 0) {
        const line = historyLineAt(descriptor, position + match, total, scan);
        position = line.start;
        overlap = Buffer.alloc(0);
        if (scan) scan.decoded_lines++;
        yield line.bytes.toString("utf8");
      } else {
        overlap = Buffer.from(bytes.subarray(0, overlapSize));
      }
    }
  } finally {
    closeSync(descriptor);
  }
}

function historyLineAt(descriptor, offset, total, scan) {
  const buffer = Buffer.allocUnsafe(64 * 1024), before = [], after = [];
  let start = offset, end = offset;
  while (start > 0) {
    const length = Math.min(buffer.length, start);
    start -= length;
    const count = readSync(descriptor, buffer, 0, length, start);
    if (scan) scan.bytes += count;
    const separator = buffer.subarray(0, count).lastIndexOf(10);
    before.push(Buffer.from(buffer.subarray(separator + 1, count)));
    if (separator >= 0) { start += separator + 1; break; }
  }
  while (end < total) {
    const count = readSync(descriptor, buffer, 0, Math.min(buffer.length, total - end), end);
    if (scan) scan.bytes += count;
    if (!count) break;
    const separator = buffer.subarray(0, count).indexOf(10);
    after.push(Buffer.from(buffer.subarray(0, separator < 0 ? count : separator)));
    end += count;
    if (separator >= 0) break;
  }
  return { start, bytes: Buffer.concat([...before.reverse(), ...after]) };
}

function* taskEventLinesForward() {
  const descriptor = openSync(taskEventsPath, "r");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let carry = "";
  try {
    let position = 0;
    const total = fstatSync(descriptor).size;
    while (position < total) {
      const bytesRead = readSync(descriptor, buffer, 0, buffer.length, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
      const lines = (carry + buffer.subarray(0, bytesRead).toString("latin1")).split("\n");
      carry = lines.pop() || "";
      for (const line of lines) yield Buffer.from(line, "latin1").toString("utf8");
    }
    if (carry.trim()) yield Buffer.from(carry, "latin1").toString("utf8");
  } finally {
    closeSync(descriptor);
  }
}

function persistedReviewSuccessors(original) {
  const indexed = eventStore(taskEventsPath);
  const events = indexed ? indexed.events({ taskId: original.task_id, type: "review.reported" })
    : (function* () {
      for (const line of taskEventLinesForward()) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.task_id === original.task_id && event.type === "review.reported") yield event;
      }
    })();
  let found = false;
  const successors = [];
  for (const event of events) {
    if (event.event_id === original.event_id) found = true;
    else if (found && event.review_attestation?.id) successors.push(event.review_attestation.id);
  }
  if (!found) throw new TaskLedgerError(409, "TASK_LEDGER_RECOVERY_REQUIRED：无法核对已存 Review 顺序，拒绝猜测投影。");
  return successors;
}

function storedSwitchEvents() {
  const indexed = eventStore(taskEventsPath);
  if (indexed) return [...indexed.events({ switches: true })];
  if (!existsSync(taskEventsPath)) { switchEventsCache = null; return []; }
  const before = statSync(taskEventsPath);
  const identity = switchHistoryIdentity(before);
  if (switchEventsCache?.identity === identity) return switchEventsCache.events;
  const started = performance.now();
  const events = [];
  for (const line of taskEventLinesBackwards([Buffer.from('"previous_task_id"')])) {
    if (line.includes('"session_switch_id"')) events.push(JSON.parse(line));
  }
  events.reverse();
  switchEventsCache = identity === switchHistoryIdentity(statSync(taskEventsPath)) ? { identity, events } : null;
  if (before.size >= 1024 * 1024) console.error(JSON.stringify({ event: "task_history_scan", at: new Date().toISOString(), kind: "session_switch", bytes: before.size,
    elapsed_ms: Math.round(performance.now() - started), switch_count: events.length }));
  return events;
}

function switchHistoryIdentity(info) {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
}

function appendTaskEvents(events) {
  const indexed = eventStore(taskEventsPath);
  if (indexed) { indexed.append(events); return; }
  // Only this process's verified append can advance the memo; any other file change forces a full scan.
  const before = switchEventsCache && existsSync(taskEventsPath) ? statSync(taskEventsPath) : null;
  let appendedBytes = 0;
  for (const event of events) {
    const line = `${JSON.stringify(event)}\n`;
    appendFileSync(taskEventsPath, line, { mode: 0o600 });
    appendedBytes += Buffer.byteLength(line);
  }
  if (!switchEventsCache) return;
  const after = statSync(taskEventsPath);
  if (!before || switchEventsCache.identity !== switchHistoryIdentity(before)
    || after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size + appendedBytes) {
    switchEventsCache = null;
    return;
  }
  const added = events.filter(event => {
    const line = JSON.stringify(event);
    return line.includes('"previous_task_id"') && line.includes('"session_switch_id"');
  });
  switchEventsCache = { identity: switchHistoryIdentity(after), events: [...switchEventsCache.events, ...added] };
}

function sameIdempotentEvent(left, right) {
  if (left?.storage_fingerprint) return left.storage_fingerprint === eventFingerprint(right);
  const fields = left?.type === "phase.reported" || right?.type === "phase.reported"
    ? [...idempotentEventFields, "occurred_at"]
    : idempotentEventFields;
  const pick = (event) => Object.fromEntries(fields.map((field) => [field, event[field]]));
  return JSON.stringify(pick(left)) === JSON.stringify(pick(right));
}

function contextIdentity(value) {
  return createHash("sha256").update(String(value)).digest("hex").slice(0, 24);
}

function contextShadowsAdoptedBy(task, tasks) {
  if (isContextShadowTask(task) || !task.contextTaskId) return [];
  const sessionId = canonicalSessionId(task.sessionId);
  return tasks
    .filter((candidate) => (
      isContextShadowTask(candidate)
      && canonicalSessionId(candidate.sessionId) === sessionId
      && candidate.contextTaskId === task.contextTaskId
      && !candidate.supersededBy
    ))
    .map((candidate) => candidate.id);
}

function supersedeShadow(task, replacementTaskId, event) {
  const active = activeTaskStatuses.has(task.status);
  return {
    ...task,
    status: active ? "cancelled" : task.status,
    currentStep: active ? "内部 Context 影子任务已由正式 TaskCenter 任务接管。" : task.currentStep,
    nextAction: active ? "" : task.nextAction,
    blocker: active ? "" : task.blocker,
    archivedAt: task.archivedAt || event.created_at,
    actualAt: active ? event.created_at : task.actualAt,
    supersededBy: replacementTaskId,
    supersededAt: event.created_at,
    updatedAt: event.created_at,
    lastEventId: event.event_id,
  };
}

export function supersedeContextShadowTask(shadowTaskId, replacementTaskId, reason = "") {
  const shadow = loadTaskById(shadowTaskId);
  const replacement = loadTaskById(replacementTaskId);
  if (!shadow || !isContextShadowTask(shadow)) {
    throw new TaskLedgerError(404, "未找到可接管的 Context 影子任务。");
  }
  if (!replacement || isContextShadowTask(replacement)) {
    throw new TaskLedgerError(404, "未找到用于接管的正式 TaskCenter 任务。");
  }
  if (canonicalSessionId(shadow.sessionId) !== canonicalSessionId(replacement.sessionId)) {
    throw new TaskLedgerError(409, "影子任务与正式任务不属于同一个 Session。");
  }
  if (shadow.contextTaskId && replacement.contextTaskId && shadow.contextTaskId !== replacement.contextTaskId) {
    throw new TaskLedgerError(409, "影子任务与正式任务不属于同一个 Context semantic task。");
  }
  if (shadow.supersededBy === replacement.id) {
    return { task: shadow, replacement, idempotent: true };
  }
  const eventId = `manual-reconcile-shadow-${contextIdentity(`${shadow.id}:${replacement.id}`)}`;
  const result = recordTaskEvent({
    type: "task.review",
    event_id: eventId,
    task_id: shadow.id,
    context_task_id: shadow.contextTaskId,
    session_id: shadow.sessionId,
    status: activeTaskStatuses.has(shadow.status) ? "cancelled" : shadow.status,
    archived_at: shadow.archivedAt || new Date().toISOString(),
    superseded_by: replacement.id,
    current_step: "内部 Context 影子任务已由正式 TaskCenter 任务接管。",
    retrospective: cleanText(reason, 2_000) || `由正式任务 ${replacement.id} 接管。`,
  });
  return { ...result, replacement };
}

export function reconcileContextShadowTasks() {
  const tasks = projection ? hydrated(projection.rows("id GLOB 'context-*'")) : loadTasks();
  const reconciled = [];
  for (const shadow of tasks.filter((task) => isContextShadowTask(task) && !task.supersededBy)) {
    if (!shadow.contextTaskId) continue;
    const shadowCreatedAt = Date.parse(shadow.createdAt || "");
    if (!Number.isFinite(shadowCreatedAt)) continue;
    const replacement = (projection ? byContext(shadow.contextTaskId) : tasks)
      .filter((task) => (
        !isContextShadowTask(task)
        && canonicalSessionId(task.sessionId) === canonicalSessionId(shadow.sessionId)
        && task.contextTaskId === shadow.contextTaskId
        && Number.isFinite(Date.parse(task.createdAt || ""))
        && Date.parse(task.createdAt) >= shadowCreatedAt
      ))
      .sort((left, right) => Date.parse(right.createdAt || "") - Date.parse(left.createdAt || ""))[0];
    if (!replacement) continue;
    reconciled.push(supersedeContextShadowTask(
      shadow.id,
      replacement.id,
      "同 Session、同 Context semantic task 已存在正式 TaskCenter 任务，自动收敛内部影子记录。",
    ).task);
  }
  return { reconciled };
}

export function completeTasksByReconciliation(taskIds, evidence = "") {
  const completed = [];
  for (const taskId of [...new Set(taskIds || [])]) {
    const task = loadTaskById(taskId);
    if (!task || isContextShadowTask(task)) {
      throw new TaskLedgerError(404, `未找到可完成的正式任务: ${taskId}`);
    }
    if (!activeTaskStatuses.has(task.status)) {
      completed.push(task);
      continue;
    }
    const result = recordTaskEvent({
      type: "task.report",
      event_id: `manual-reconcile-complete-${contextIdentity(`${task.id}:${task.lastEventId || task.updatedAt}`)}`,
      task_id: task.id,
      context_task_id: task.contextTaskId,
      session_id: task.sessionId,
      agent: "system",
      provider: "local",
      model: "reconciliation",
      status: "done_claimed",
      current_step: "根据本机会话终止证据补齐完成上报。",
      evidence: [cleanText(evidence, 1_000)].filter(Boolean),
    });
    completed.push(result.task);
  }
  return { completed };
}

/**
 * 确保一个 Context semantic task 在当前客户端 Session 中有且只有一个活跃执行任务。
 * 正式任务不会被 Context ensure 重新激活；仅内部影子任务允许按 semantic task 新建执行代次。
 * 这样 follow-up 可先获得影子记录，再由本轮显式创建的正式 TaskCenter 任务接管。
 */
export function ensureContextTask(input) {
  const contextTaskId = cleanText(input?.context_task_id, 200);
  const sessionId = canonicalSessionId(String(input?.session_id || ""));
  const workspace = String(input?.workspace || "");
  if (!contextTaskId) throw new TaskLedgerError(400, "缺少 context_task_id。");
  if (!sessionId) throw new TaskLedgerError(400, "缺少 session_id。");

  const registered = loadSessionRegistry()[sessionId];
  const contextTasks = byContext(contextTaskId);
  const sessionWorkspace = registered ? registered.workspace : workspace;
  const released = contextTasks.find(task => !task.archivedAt && !isContextShadowTask(task)
    && activeTaskStatuses.has(task.status)
    && ((task.sessionReleased && (task.sessionId === sessionId || (sessionWorkspace && task.workspace === sessionWorkspace)))
      || task.releasedSessionIds?.some(id => canonicalSessionId(id) === sessionId)));
  if (released) {
    throw new TaskLedgerError(409, "TASK_SESSION_RELEASED：上下文关联不授予执行权；请在同工作区从原 task_id 显式接续。");
  }

  if (!registered) {
    recordTaskEvent({
      type: "session.register",
      event_id: `context-session-${contextIdentity(sessionId)}`,
      session_id: sessionId,
      workspace,
      agent: input.agent || "unknown",
      provider: input.provider || "unknown",
      model: input.model || "unknown",
    });
  }

  const mapped = contextTasks
    .filter((task) => task.sessionId === sessionId)
    .sort((left, right) => Date.parse(right.updatedAt || "") - Date.parse(left.updatedAt || ""));
  const formal = mapped.filter(task => !task.archivedAt && !isContextShadowTask(task));
  const activeFormal = formal.find(occupiesSession);
  if (activeFormal) {
    return { task: activeFormal, created: false, resumed: true, reactivated: false };
  }
  const shadows = mapped.filter((task) => !task.archivedAt && isContextShadowTask(task) && !task.supersededBy);
  const activeShadow = shadows.find((task) => activeTaskStatuses.has(task.status));
  if (activeShadow) {
    return { task: activeShadow, created: false, resumed: true, reactivated: false };
  }
  const completedShadow = shadows.find((task) => task.status === "done_claimed");
  if (completedShadow) {
    const result = recordTaskEvent({
      type: "task.update",
      event_id: `context-reactivate-${contextIdentity(`${completedShadow.id}:${completedShadow.lastEventId || completedShadow.updatedAt}`)}`,
      task_id: completedShadow.id,
      context_task_id: contextTaskId,
      session_id: sessionId,
      status: "in_progress",
      current_step: "Context semantic task 仍在进行，继续复用执行任务。",
    });
    return { task: result.task, created: false, resumed: true, reactivated: true };
  }

  const generation = mapped.filter((task) => isContextShadowTask(task)).length + 1;
  const taskId = `context-${contextIdentity(`${sessionId}:${contextTaskId}:${generation}`)}`;
  const result = recordTaskEvent({
    type: "task.create",
    event_id: `context-create-${taskId}`,
    task_id: taskId,
    context_task_id: contextTaskId,
    session_id: sessionId,
    workspace,
    agent: input.agent || "unknown",
    provider: input.provider || "unknown",
    model: input.model || "unknown",
    title: cleanText(input.semantic_label, 200) || `Context 任务 ${contextTaskId}`,
    goal: cleanText(input.semantic_label, 1_000) || `跟踪 ProjectContext semantic task ${contextTaskId}`,
    status: "in_progress",
    priority: "P1",
    contract_version: "v2",
    scope: ["ProjectContext semantic task lifecycle"],
    non_goals: [],
    workflow_profile: "fast",
    review_policy: "not_required",
    acceptance_criteria: [{ id: "context_goal", description: "ProjectContext 已声明语义目标完成", required: true }],
  });
  return { task: result.task, created: true, resumed: false, reactivated: false };
}

/** 仅由 context.complete_task 调用；commit_turn / SessionEnd 不应进入此路径。 */
export function completeContextTasks(input) {
  const contextTaskId = cleanText(input?.context_task_id, 200);
  if (!contextTaskId) throw new TaskLedgerError(400, "缺少 context_task_id。");
  const completed = [];
  let task = contextCompletionTask(contextTaskId, cleanText(input?.taskcenter_task_id, 200));
  if (isContextShadowTask(task) && activeTaskStatuses.has(task.status)) {
    if (task.contractVersion !== "v2") {
      throw new TaskLedgerError(409, "CONTEXT_CONTRACT_UPGRADE_REQUIRED：请先显式升级影子任务为 v2 合同，读取新的 contractRevision，并按新合同重新确认完成；不能在关闭时升级合同并复用旧证据。");
    }
    const result = recordTaskEvent({
      type: "task.close",
      contract_revision: input.contract_revision,
      event_id: `context-complete-${contextIdentity(`${contextTaskId}:${task.id}:${task.lastEventId || task.updatedAt}`)}`,
      task_id: task.id,
      context_task_id: contextTaskId,
      session_id: task.sessionId,
      status: "done_claimed",
      current_step: "ProjectContext semantic task 已完成。",
      evidence: [cleanText(input.summary, 1_000)].filter(Boolean),
      close_requirements: [{
        requirement_id: "context_goal",
        status: "passed",
        evidence_refs: [cleanText(input.summary, 1_000) || `context-task:${contextTaskId}`],
        checked_at: new Date().toISOString(),
        checked_by: { type: "task_platform", id: "project-context" },
      }],
    });
    completed.push(result.task);
    task = result.task;
  }
  const completionPacket = buildCompletionPacket(task);
  const accepted = completionPacket.completionReadiness?.completionClaim?.allowed === true;
  return {
    accepted,
    contextTaskId,
    taskId: task.id,
    completed,
    completionPacket,
    ...(accepted ? {} : {
      error: "completion_claim_blocked",
      reasons: completionPacket.completionReadiness?.completionClaim?.blockingReasons || [],
    }),
  };
}

function loadProcessedEventIds() {
  if (!existsSync(processedEventIdsPath)) return new Set();
  try {
    const value = JSON.parse(readFileSync(processedEventIdsPath, "utf8"));
    return new Set(Array.isArray(value) ? value : []);
  } catch {
    return new Set();
  }
}

function persistProcessedEventIds(set) {
  mkdirSync(dirname(processedEventIdsPath), { recursive: true });
  const arr = [...set].slice(-5_000);
  const temporaryPath = `${processedEventIdsPath}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(arr)}\n`, { mode: 0o600 });
  renameSync(temporaryPath, processedEventIdsPath);
}

function normalizeEvent(input, current = null, legacyText = false) {
  if (!input || typeof input !== "object") throw new TaskLedgerError(400, "任务事件必须是 JSON 对象。");
  const type = String(input.type || "");
  const sessionId = String(input.session_id || "");
  const content = legacyText ? cleanText : cleanContent;
  const allowedTypes = new Set([
    "session.register", "task.create", "task.resume", "task.update", "task.blocked", "task.done_claimed", "task.report", "task.close", "task.review",
    "task.reminder", "tool.call", "requirement.reported", "verification.reported", "review.reported", "review_cycle.reported",
    "acceptance.accepted", "acceptance.rejected", "subject.updated", "diagnostic.reported", "phase.reported",
    "task.execution_reconciled",
  ]);
  if (!allowedTypes.has(type)) throw new TaskLedgerError(400, "任务事件类型无效。");
  if (input.release_session !== undefined && (typeof input.release_session !== "boolean"
    || (input.release_session && (type !== "task.update" || input.status !== "blocked" || !String(input.event_id || "").trim()
      || !String(input.blocker || "").trim() || !String(input.next_action || "").trim())))) {
    throw new TaskLedgerError(400, "释放会话需要 task.update、blocked、event_id、blocker 和 next_action。");
  }
  if (input.status !== undefined && !statuses.has(input.status)) throw new TaskLedgerError(400, "任务状态无效。");
  if (input.contract_version !== undefined && !["legacy", "v2"].includes(input.contract_version)) throw new TaskLedgerError(400, "contract_version 无效。");
  if (type === "session.register" && !sessionId) throw new TaskLedgerError(400, "Session 登记事件缺少 session_id。");
  if (type !== "session.register" && type !== "task.create" && !String(input.task_id || "")) {
    throw new TaskLedgerError(400, "任务事件缺少 task_id。");
  }
  const event = {
    text_format: "multiline-v1",
    event_id: String(input.event_id || randomUUID()),
    type,
    ...(input.release_session === true ? { release_session: true } : {}),
    task_id: String(input.task_id || (type === "task.create" ? `task-${randomUUID()}` : "")),
    session_switch_id: cleanText(input.session_switch_id, 200),
    context_task_id: cleanText(input.context_task_id, 200),
    requirement_id: cleanText(input.requirement_id, 200),
    session_id: sessionId,
    agent: cleanText(input.agent, 40) || "unknown",
    provider: cleanText(input.provider, 80) || "unknown",
    model: cleanText(input.model, 120) || "unknown",
    workspace: String(input.workspace || ""),
    project_id: cleanText(input.project_id, 200),
    repository_root: String(input.repository_root || ""),
    workspace_branch: cleanText(input.workspace_branch, 500),
    title: cleanText(input.title, 200),
    goal: cleanText(input.goal, 1_000),
    status: statuses.has(input.status) ? input.status : undefined,
    priority: cleanText(input.priority, 20),
    plan: cleanList(input.plan, 20, 500, content),
    current_step: cleanText(input.current_step, 500),
    next_action: cleanText(input.next_action, 500),
    blocker: cleanText(input.blocker, 1_000),
    acceptance_criteria: cleanAcceptanceCriteria(input.acceptance_criteria),
    changed_files: cleanList(input.changed_files, 50, 500),
    tests: cleanList(input.tests, 30, 500, content),
    evidence: cleanList(input.evidence, 30, 1_000, content),
    assumptions: cleanList(input.assumptions, 20, 500),
    risks: cleanList(input.risks, 20, 500),
    tradeoffs: cleanList(input.tradeoffs, 20, 500),
    open_questions: cleanList(input.open_questions, 20, 500),
    retrospective: content(input.retrospective, 2_000),
    expected_at: cleanText(input.expected_at, 80),
    due_at: cleanText(input.due_at, 80),
    estimated_effort_ms: normalizePositiveInteger(input.estimated_effort_ms),
    estimate_reason: cleanText(input.estimate_reason, 1_000),
    archived_at: cleanText(input.archived_at, 80),
    ...(input.archive_reason ? { archive_reason: cleanText(input.archive_reason, 80) } : {}),
    ...(input.auto_archive_id ? { auto_archive_id: cleanText(input.auto_archive_id, 120) } : {}),
    superseded_by: cleanText(input.superseded_by, 200),
    review_reason: content(input.review_reason, 1_000),
    reviewed_at: cleanText(input.reviewed_at, 80),
    tool_name: cleanText(input.tool_name, 120),
    tool_use_id: cleanText(input.tool_use_id, 200),
    ...(type === "task.execution_reconciled" ? { execution_observation: input.execution_observation } : {}),
    ...normalizeCompletionEvent(input, current?.currentSubject || null),
    phase: cleanText(input.phase, 40),
    transition: cleanText(input.transition, 40),
    activity_source: cleanText(input.activity_source, 40),
    activity_id: cleanText(input.activity_id, 200),
    review_cycle_id: cleanText(input.review_cycle_id, 120),
    created_at: new Date().toISOString(),
  };
  event.recorded_at = event.created_at;
  event.occurred_at ||= event.created_at;
  if (event.expected_at && !Number.isFinite(Date.parse(event.expected_at))) {
    throw new TaskLedgerError(400, "expected_at 必须是可解析的 ISO 时间。");
  }
  if (event.due_at && !Number.isFinite(Date.parse(event.due_at))) {
    throw new TaskLedgerError(400, "due_at 必须是可解析的 ISO 时间。");
  }
  if (input.estimated_effort_ms !== undefined && event.estimated_effort_ms === undefined) {
    throw new TaskLedgerError(400, "estimated_effort_ms 必须是正整数毫秒。");
  }
  if (type === "diagnostic.reported" && !event.diagnostic_observation?.case_id) {
    throw new TaskLedgerError(400, "diagnostic.reported 缺少有效 diagnostic_observation。");
  }
  if (type === "phase.reported") {
    if (!String(input.event_id || "").trim()) throw new TaskLedgerError(400, "阶段事件必须显式提供 event_id。");
    if (!String(input.session_id || "").trim()) throw new TaskLedgerError(400, "阶段事件必须显式提供 session_id。");
    if (!String(input.occurred_at || "").trim()) throw new TaskLedgerError(400, "阶段事件必须显式提供 occurred_at。");
    if (!input.subject_ref || typeof input.subject_ref !== "object") throw new TaskLedgerError(400, "阶段事件必须显式提供 subject_ref。");
    if (!String(input.reason || "").trim()) throw new TaskLedgerError(400, "阶段事件必须显式提供 reason。");
    try {
      validatePhaseEvent(event, {
        taskId: event.task_id,
        previousEvents: current?.phaseEvents || [],
        reviewCycles: current?.reviewCycles,
      });
    } catch (error) {
      if (Number.isInteger(error?.statusCode)) throw new TaskLedgerError(error.statusCode, error.message);
      throw error;
    }
  }
  return event;
}

function applyEvent(current, event) {
  if (event.type === "task.execution_reconciled") {
    const observation = event.execution_observation;
    if (!current || (!activeTaskStatuses.has(current.status) && !event.auto_archive_id && !(taskSessionAgent(current) === "codex" && observation?.basis === "session_missing" && ["done_claimed", "verified", "cancelled"].includes(current.status)))
      || !["execution_unconfirmed", "recovery_pending"].includes(observation?.state)
      || !observation.basis || !observation.next_action) throw new TaskLedgerError(400, "执行对账事实无效。");
    const runs = (current.runs || []).map(run => observation.terminal && !run.ended_at
      ? { ...run, ended_at: observation.terminal.at, ended_reason: observation.terminal.type } : run);
    if (observation.terminal && (!Number.isFinite(Date.parse(observation.terminal.at))
      || !["task_complete", "task_failed", "turn_aborted", "turn_failed"].includes(observation.terminal.type)
      || runs.some(run => Date.parse(run.started_at) > Date.parse(observation.terminal.at)))) throw new TaskLedgerError(400, "运行结束事实无效。");
    const missingOwner = taskSessionAgent(current) === "codex" && observation.basis === "session_missing"
      && current.executionReconciliation?.basis === "session_missing";
    const inactiveOwner = observation.basis === "owner_inactive" && inactiveOwnerArchiveReady(current, observation.terminal, Date.parse(event.created_at));
    const manualArchive = observation.basis === "manual_archive" && event.event_id.startsWith("manual-") && current.status === "in_progress" && Boolean(observation.terminal)
      && Date.parse(observation.terminal.at) >= Date.parse(current.runs?.at(-1)?.started_at || current.activeStartedAt || current.createdAt);
    const automatic = event.auto_archive_id && event.auto_archive_id === event.event_id && event.event_id.startsWith("auto-archive-")
      && autoArchiveReason(current, { policy: readAcceptancePolicy(), now: Date.parse(event.created_at), sessionMissing: observation.basis === "session_missing" }) === event.archive_reason;
    if (event.auto_archive_id && !automatic) throw new TaskLedgerError(409, "自动归档资格已变化。");
    if (event.archived_at && !automatic && ((!missingOwner && !inactiveOwner && !manualArchive) || event.archived_at === "__UNARCHIVE__"
      || (!manualArchive && !(Date.parse(event.created_at) - Date.parse(current.updatedAt || current.createdAt) >= 300_000))
      || current.cliRuns?.some(run => run.status === "active"))) throw new TaskLedgerError(409, "孤儿归档需要持久承载失效事实、静默期及无活跃CLI。");
    const next = { ...current, runs, executionReconciliation: { ...observation, event_id: event.event_id, observed_at: event.created_at }, updatedAt: event.created_at, lastEventId: event.event_id };
    if (event.archived_at) {
      next.archivedAt = event.archived_at;
      next.archiveReason = event.archive_reason || observation.basis;
      next.autoArchiveId = event.auto_archive_id || "";
      const detached = withRunClosed({ ...next, sessionDetachedAt: current.sessionDetachedAt || event.created_at }, event, event.created_at, "session_detached");
      return withCompletionState(applyTimingTransition(current, current, detached, event, event.created_at));
    }
    return withCompletionState(next);
  }
  const alreadyTerminal = ["done_claimed", "verified", "cancelled"].includes(current?.status);
  const supersedingActiveShadow = event.status === "cancelled" && Boolean(event.superseded_by);
  if (event.archived_at && event.archived_at !== "__UNARCHIVE__" && current && !alreadyTerminal && !supersedingActiveShadow) {
    throw new TaskLedgerError(409, "只有已完成、已验收或已取消任务可以归档。");
  }
  // 会话不能自行把任务标成"已验收"。验收必须由 TaskCenter 基于代码/测试证据单独判定，
  // done_claimed 只能停留在"声明完成"，不会自动升级为 verified。
  if (event.status === "verified" && (event.type !== "task.review" || !event.event_id.startsWith("manual-"))) {
    throw new TaskLedgerError(400, "会话不能直接把任务标记为已验收；验收需由 TaskCenter 基于证据判定。");
  }
  // 人工移除操作：允许移除演示任务，真实任务需确认
  if (event.status === "removed") {
    if (!current?.id) {
      throw new TaskLedgerError(404, "任务不存在，无法移除。");
    }
    // 人工操作事件允许移除演示任务；真实任务通过人工操作端点移除时需额外确认
    if (!event.event_id.startsWith("manual-") && !demoPattern.test(current.id)) {
      throw new TaskLedgerError(403, "只有演示任务可以移除；真实任务应取消而非删除。");
    }
    // 非演示任务的人工移除需在 control-server 层额外校验
    if (event.event_id.startsWith("manual-") && !demoPattern.test(current.id)) {
      // 允许人工移除真实任务，但标记为已取消更合理
      return withManagementCancelled({ ...current, status: "cancelled", updatedAt: event.created_at, lastEventId: event.event_id }, event.created_at);
    }
    return { ...current, status: "removed", updatedAt: event.created_at, lastEventId: event.event_id };
  }
  const now = event.created_at;
  const base = current || {
    id: event.task_id,
    sessionId: event.session_id,
    ownerActor: event.actor,
    agent: event.agent,
    provider: event.provider,
    model: event.model,
    workspace: event.workspace,
    projectId: event.project_id || undefined,
    repositoryRoot: event.repository_root || undefined,
    workspaceBranch: event.workspace_branch || undefined,
    title: event.title || "未命名任务",
    goal: event.goal || "未记录目标",
    requirementId: event.requirement_id || undefined,
    contextTaskId: event.context_task_id || undefined,
    status: "planned",
    priority: event.priority || "P1",
    plan: [],
    acceptanceCriteria: [],
    changedFiles: [],
    tests: [],
    evidence: [],
    assumptions: [],
    risks: [],
    tradeoffs: [],
    openQuestions: [],
    phaseEvents: [],
    createdAt: now,
    timingModelVersion: "estimate-calibration-v1",
    firstStartedAt: "",
    activeStartedAt: "",
    blockedStartedAt: "",
    activeDurationMs: 0,
    blockedDurationMs: 0,
    estimateHistory: [],
    expectedAtHistory: [],
    dueAtExplicit: false,
    runs: [],
    sessionDetachedAt: "",
  };
  const preservesTaskOwner = ["review.reported", "review_cycle.reported", "phase.reported"].includes(event.type);
  let next = {
    ...base,
    sessionId: preservesTaskOwner ? base.sessionId : (event.session_id || base.sessionId),
    sessionHistory: event.type === "task.resume" ? [...new Set([...(base.sessionHistory || []), base.sessionId])] : (base.sessionHistory || []),
    ownerActor: event.type === "task.create" ? (event.actor || base.ownerActor) : base.ownerActor,
    creatorActor: base.creatorActor || base.ownerActor || null,
    executorActor: ["task.create", "task.resume"].includes(event.type) ? event.actor : (base.executorActor || null),
    handoffs: event.type === "task.resume" && base.sessionId !== event.session_id
      ? [...(base.handoffs || []), { eventId: event.event_id, fromSessionId: base.sessionId, toSessionId: event.session_id, fromAgent: base.agent || "unknown", toAgent: event.agent, recordedAt: now }]
      : (base.handoffs || []),
    agent: preservesTaskOwner ? base.agent : event.agent !== "unknown" ? event.agent : (base.agent || "unknown"),
    provider: preservesTaskOwner ? base.provider : event.provider !== "unknown" ? event.provider : (base.provider || "unknown"),
    model: preservesTaskOwner ? base.model : event.model !== "unknown" ? event.model : (base.model || "unknown"),
    workspace: preservesTaskOwner ? base.workspace : (event.workspace || base.workspace),
    projectId: event.project_id || base.projectId,
    repositoryRoot: event.repository_root || base.repositoryRoot,
    workspaceBranch: event.workspace_branch || base.workspaceBranch,
    title: event.title || base.title,
    goal: event.goal || base.goal,
    closedGoal: base.closedGoal || (["done_claimed", "verified", "cancelled"].includes(base.status) ? base.goal : ""),
    requirementId: event.requirement_id || base.requirementId,
    contextTaskId: event.context_task_id || base.contextTaskId,
    priority: event.priority || base.priority,
    status: event.status || (event.type === "task.blocked" ? "blocked" : event.type === "task.done_claimed" ? "done_claimed" : event.type === "task.create" ? "planned" : base.status),
    plan: event.plan.length ? event.plan : base.plan,
    currentStep: event.current_step || base.currentStep || "",
    nextAction: event.next_action || base.nextAction || "",
    blocker: (event.status || (event.type === "task.blocked" ? "blocked" : base.status)) === "blocked"
      ? (event.blocker || base.blocker || "已报告阻塞，等待处理。")
      : "",
    acceptanceCriteria: event.acceptance_criteria.length ? event.acceptance_criteria : base.acceptanceCriteria,
    changedFiles: event.changed_files.length ? event.changed_files : base.changedFiles,
    tests: event.tests.length ? event.tests : base.tests,
    evidence: event.evidence.length ? event.evidence : base.evidence,
    assumptions: event.assumptions.length ? event.assumptions : base.assumptions,
    risks: event.risks.length ? event.risks : base.risks,
    tradeoffs: event.tradeoffs.length ? event.tradeoffs : base.tradeoffs,
    openQuestions: event.open_questions.length ? event.open_questions : base.openQuestions,
    retrospective: event.retrospective || base.retrospective || "",
    updatedAt: now,
    lastEventId: event.event_id,
    startedAt: base.startedAt || (event.type === "task.create" ? now : ""),
    dueAt: event.due_at || base.dueAt || "",
    dueAtExplicit: event.due_at ? true : base.dueAtExplicit === true,
    expectedAt: event.expected_at || base.expectedAt || "",
    estimatedEffortMs: event.estimated_effort_ms ?? base.estimatedEffortMs,
    estimateReason: event.estimate_reason || base.estimateReason || "",
    archivedAt: event.archived_at === "__UNARCHIVE__" ? "" : (event.archived_at || base.archivedAt || ""),
    archiveReason: event.archived_at === "__UNARCHIVE__" ? "" : (base.archiveReason || ""),
    autoArchiveId: event.archived_at === "__UNARCHIVE__" ? "" : (base.autoArchiveId || ""),
    supersededBy: event.superseded_by || base.supersededBy,
    supersededAt: event.superseded_by ? now : (base.supersededAt || ""),
    actualAt: event.status === "in_progress"
      ? ""
      : event.type === "task.done_claimed" || event.status === "done_claimed" ? (base.actualAt || now) : (base.actualAt || ""),
    reviewReason: event.review_reason || base.reviewReason || "",
    reviewedAt: event.reviewed_at || base.reviewedAt || "",
    toolCalls: { ...(base.toolCalls || {}) },
    diagnosticObservations: [...(base.diagnosticObservations || [])],
    bug: event.bug || base.bug,
    bugMerge: event.bug_merge || base.bugMerge,
  };
  next = applyTimingTransition(current, base, next, event, now);
  if (event.type === "tool.call" && event.tool_name) next.toolCalls[event.tool_name] = (next.toolCalls[event.tool_name] || 0) + 1;
  if (event.type === "task.review") next.status = event.status || base.status;
  // 运行收口：执行生命周期（Run/Attempt）与任务完成判定解耦。
  // 状态转换与专用事件使用相同收口规则，包含 UI 的 task.update 路径。
  if (["task.create", "task.resume"].includes(event.type)
    || (["task.update", "task.report", "task.review"].includes(event.type) && next.status === "in_progress" && base.status !== "in_progress")) {
    next = withRunOpened(next, event, now);
  }
  if (next.status !== "cancelled" && (["task.close", "task.done_claimed", "task.blocked"].includes(event.type)
    || ["done_claimed", "blocked", "verified"].includes(next.status))) {
    next = withRunClosed(next, event, now, next.status === "blocked" ? "blocked" : "completed");
  }
  if (event.release_session) next = { ...next, sessionReleased: true, releasedSessionIds: [...(base.releasedSessionIds || []), event.session_id] };
  if (next.status === "cancelled") next = withManagementCancelled(next, now);
  try {
    next = applyCompletionEvent(next, event, current || next);
    if (event.type === "phase.reported") next = applyTaskPhaseEvent(next, event);
    else if (event.type === "review_cycle.reported") next = withTaskPhaseTiming(next);
  } catch (error) {
    // completion-state 使用 statusCode 表达协议校验失败。这里必须把它转换成
    // TaskLedgerError，否则控制服务会把合法的 4xx 误报成“Session 投递失败”。
    if (Number.isInteger(error?.statusCode)) {
      throw new TaskLedgerError(error.statusCode, error.message);
    }
    throw error;
  }
  return next;
}

// Management cancellation is not a process-control signal or stop confirmation.
// Derive this projection internally; external event fields cannot assert stopped.
function withManagementCancelled(task, at) {
  return {
    ...task,
    executionControl: {
      managementStatus: "cancelled",
      managementCancelledAt: task.executionControl?.managementCancelledAt || at,
      stopRequestStatus: "not_requested",
      executionStatus: "unknown",
      message: "仅取消任务管理，未请求或确认宿主停止。请在实际执行宿主中检查或停止任务。",
    },
  };
}

const RUNS_LIMIT = 50;

function runSummary(task) {
  const runs = task.runs || [];
  const last = runs[runs.length - 1] || null;
  return { count: runs.length, running: Boolean(last && !last.ended_at), last: last || null };
}

// 打开一个 Run：同 session 延续当前 Run；切换到新 session 时结束旧 Run（handoff）并新开。
function withRunOpened(task, event, now) {
  task = { ...task, executionReconciliation: null, executionControl: null, sessionDetachedAt: "" };
  delete task.sessionReleased;
  const runs = [...(task.runs || [])];
  const last = runs[runs.length - 1];
  if (last && !last.ended_at && last.session_id === event.session_id) return task;
  if (last && !last.ended_at) runs[runs.length - 1] = { ...last, ended_at: now, ended_reason: "handoff" };
  runs.push({ run_id: `run-${randomUUID()}`, session_id: event.session_id, actor: event.actor || "unknown", agent: event.agent || "unknown", started_at: now, ended_at: "", ended_reason: "" });
  return { ...task, runs: runs.slice(-RUNS_LIMIT) };
}

// 收口当前 Run：记录结束时间与原因，不改变任务完成判定。
function withRunClosed(task, event, now, reason) {
  const runs = [...(task.runs || [])];
  const last = runs[runs.length - 1];
  if (!last) return task;
  if (!last.ended_at) runs[runs.length - 1] = { ...last, ended_at: now, ended_reason: reason };
  return { ...task, runs };
}

function auditState(task) {
  const summary = runSummary(task);
  return {
    execution_status: task.status,
    ...(task.sessionReleased ? { session_released: true } : {}),
    execution_control: task.executionControl || null,
    run_status: summary.running && task.executionControl?.managementStatus === "cancelled" ? "unknown" : summary.running ? "running" : (task.sessionDetachedAt ? "detached" : summary.count ? "ended" : "none"),
    verification_status: task.verificationStatus || "not_required",
    review_status: task.reviewStatus || "not_required",
    acceptance_status: task.acceptanceStatus || "pending",
    current_subject: task.currentSubject || null,
  };
}

function touchSession(event) {
  // 机械观测不代表原宿主仍活跃，不能刷新其来源活跃时间。
  if (!event.session_id || event.type === "task.execution_reconciled") return;
  const registry = loadSessionRegistry();
  const current = registry[event.session_id];
  if (event.type === "session.register" || current) {
    const now = event.created_at;
    registry[event.session_id] = {
      ...(current || {}),
      sessionId: event.session_id,
      agent: event.agent !== "unknown" ? event.agent : (current?.agent || "unknown"),
      provider: event.provider !== "unknown" ? event.provider : (current?.provider || "unknown"),
      model: event.model !== "unknown" ? event.model : (current?.model || "unknown"),
      workspace: event.workspace || current?.workspace || "",
      projectId: event.project_id || current?.projectId || "",
      repositoryRoot: event.repository_root || current?.repositoryRoot || "",
      workspaceBranch: event.workspace_branch || current?.workspaceBranch || "",
      registeredAt: current?.registeredAt || now,
      lastSeenAt: now,
    };
    mkdirSync(dirname(sessionRegistryPath), { recursive: true });
    const temporaryPath = `${sessionRegistryPath}.tmp`;
    writeFileSync(temporaryPath, `${JSON.stringify(registry, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporaryPath, sessionRegistryPath);
    sessionRegistryCache = null;
  }
}

function persistTasks(tasks) {
  mkdirSync(dirname(taskLedgerPath), { recursive: true });
  const temporaryPath = `${taskLedgerPath}.tmp`;
  // Serialize one task at a time so UTF-8 encoding never flattens a full ledger copy.
  const descriptor = openSync(temporaryPath, "w", 0o600);
  let identity;
  try {
    writeFileSync(descriptor, "[\n");
    for (let index = 0; index < tasks.length; index++) {
      const buffer = Buffer.from(`${index ? ",\n" : ""}${JSON.stringify(tasks[index])}`);
      let offset = 0;
      while (offset < buffer.length) offset += writeSync(descriptor, buffer, offset, buffer.length - offset);
    }
    writeFileSync(descriptor, "\n]\n");
    // Read the identity from our descriptor, not the target path that another
    // writer could replace between publication and stat.
    identity = snapshotIdentity(fstatSync(descriptor));
  } finally { closeSync(descriptor); }
  renameSync(temporaryPath, taskLedgerPath);
  ledgerCache = { identity, tasks };
  normalizedTasksCache = null;
}

function cleanText(value, limit) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, limit);
}

function cleanContent(value, limit) {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

function cleanList(value, maxItems, maxLength, normalize = cleanText) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => typeof item === "string").map((item) => normalize(item, maxLength)).filter(Boolean).slice(0, maxItems);
}

function normalizePositiveInteger(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function applyTimingTransition(current, base, next, event, now) {
  const migrating = base.timingModelVersion !== "estimate-calibration-v1";
  const previousStatus = current?.status || "planned";
  const statusChanged = previousStatus !== next.status;
  const archiving = !base.archivedAt && Boolean(next.archivedAt), restoring = Boolean(base.archivedAt) && !next.archivedAt;
  let activeDurationMs = safeDuration(base.activeDurationMs);
  let blockedDurationMs = safeDuration(base.blockedDurationMs);
  let activeStartedAt = base.activeStartedAt || "";
  let blockedStartedAt = base.blockedStartedAt || "";
  if ((statusChanged || archiving) && previousStatus === "in_progress" && activeStartedAt) {
    activeDurationMs += durationBetween(activeStartedAt, now);
    activeStartedAt = "";
  }
  if ((statusChanged || archiving) && previousStatus === "blocked" && blockedStartedAt) {
    blockedDurationMs += durationBetween(blockedStartedAt, now);
    blockedStartedAt = "";
  }
  let firstStartedAt = base.firstStartedAt || (migrating ? base.startedAt || "" : "");
  if ((statusChanged || restoring) && next.status === "in_progress" && !next.archivedAt) {
    activeStartedAt = now;
    firstStartedAt ||= now;
  } else if ((statusChanged || restoring) && next.status === "blocked" && !next.archivedAt) {
    blockedStartedAt = now;
  }
  if (migrating && !next.archivedAt && next.status === "in_progress" && !activeStartedAt) activeStartedAt = now;
  if (migrating && !next.archivedAt && next.status === "blocked" && !blockedStartedAt) blockedStartedAt = now;
  const incomingDue = event.due_at || "";
  const dueChanged = Boolean(incomingDue) && incomingDue !== (base.dueAt || "");
  const incomingExpectedAt = event.expected_at || "";
  const expectedAtChanged = Boolean(incomingExpectedAt) && incomingExpectedAt !== (base.expectedAt || "");
  const effortChanged = event.estimated_effort_ms !== undefined && event.estimated_effort_ms !== base.estimatedEffortMs;
  const estimateHistory = [...(base.estimateHistory || [])];
  if (dueChanged || effortChanged) {
    estimateHistory.push({
      eventId: event.event_id,
      actor: event.actor || null,
      previousDueAt: base.dueAt || "",
      dueAt: incomingDue || base.dueAt || "",
      previousEstimatedEffortMs: base.estimatedEffortMs ?? null,
      estimatedEffortMs: event.estimated_effort_ms ?? base.estimatedEffortMs ?? null,
      reason: event.estimate_reason || (current ? "未提供（兼容旧客户端）" : "初始预估"),
      occurredAt: event.occurred_at || now,
      recordedAt: now,
    });
  }
  const expectedAtHistory = [...(base.expectedAtHistory || [])];
  if (expectedAtChanged) {
    expectedAtHistory.push({
      eventId: event.event_id,
      previousExpectedAt: base.expectedAt || "",
      expectedAt: incomingExpectedAt,
      reason: event.estimate_reason || "旧预计完成时间调整",
      occurredAt: event.occurred_at || now,
      recordedAt: now,
    });
  }
  return {
    ...next,
    timingModelVersion: base.timingModelVersion || "estimate-calibration-v1",
    timingTrackedSinceAt: base.timingTrackedSinceAt || now,
    firstStartedAt,
    activeStartedAt,
    blockedStartedAt,
    activeDurationMs,
    blockedDurationMs,
    estimateHistory: estimateHistory.slice(-50),
    expectedAtHistory: expectedAtHistory.slice(-50),
  };
}

function safeDuration(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function durationBetween(start, end) {
  const startAt = Date.parse(start);
  const endAt = Date.parse(end);
  return Number.isFinite(startAt) && Number.isFinite(endAt) ? Math.max(0, endAt - startAt) : 0;
}

function cleanAcceptanceCriteria(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 50).flatMap((item) => {
    if (typeof item === "string") return [cleanText(item, 500)].filter(Boolean);
    if (!item || typeof item !== "object") return [];
    const id = cleanText(item.id, 120);
    const description = cleanText(item.description ?? item.title, 500);
    if (!id || !description) return [];
    return [{ id, description, required: item.required !== false }];
  });
}

export class TaskLedgerError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}
