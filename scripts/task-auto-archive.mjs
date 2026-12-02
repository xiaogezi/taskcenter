import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isProcessTreeAlive } from "./process-tree.mjs";

export const maintenanceStatePath = () => resolve(process.env.TASKCENTER_RUNTIME_DIR || resolve(import.meta.dirname, "../.local/runtime"), "ai-maintenance-state.json");

export function maintenanceOwnsTask(task, path = maintenanceStatePath()) {
  try {
    const action = JSON.parse(readFileSync(path, "utf8")).actions?.[task.id];
    if (action?.status !== "running" || !Number.isSafeInteger(Number(action.pid)) || Number(action.pid) <= 0) return false;
    if (isProcessTreeAlive(action.pid)) return true;
    try { process.kill(Number(action.pid), 0); return true; }
    catch (error) { return error.code === "EPERM"; }
  } catch (error) { return error.code !== "ENOENT"; }
}

// A missing file is a persistent observation, not proof that execution succeeded.
export function autoArchiveReason(task, { policy, now = Date.now(), sessionMissing = false, sessionBusy = false, sessionReadFailed = false, maintenanceActive = false } = {}) {
  if (task.archivedAt || task.supersededAt || task.workflowProfile === "strict" || task.acceptanceStatus === "accepted"
    || !["planned", "in_progress", "blocked", "execution_unconfirmed", "done_claimed"].includes(task.status) || sessionBusy || maintenanceActive
    || task.cliRuns?.some(run => run.status === "active") || (sessionReadFailed && !sessionMissing)) return null;
  const updated = Date.parse(task.updatedAt || task.createdAt);
  if (!Number.isFinite(updated)) return null;
  if (sessionMissing) {
    const prior = task.executionReconciliation;
    const since = Math.max(updated, Date.parse(prior?.observed_at || task.updatedAt || task.createdAt));
    return policy.auto_archive_missing_session && prior?.basis === "session_missing"
      && now - since >= policy.missing_session_archive_ms ? "session_deleted" : null;
  }
  return policy.auto_archive_stale_inactive && !task.blocker && task.acceptanceStatus !== "accepted"
    && ["planned", "in_progress", "execution_unconfirmed", "done_claimed"].includes(task.status)
    && now - updated >= policy.stale_inactive_archive_ms ? "stale_inactive" : null;
}

export function autoArchiveEvent(task, reason, now = Date.now()) {
  const at = new Date(now).toISOString();
  const id = `auto-archive-${createHash("sha256").update(JSON.stringify([task.id, task.lastEventId, reason])).digest("hex")}`;
  return { type: "task.execution_reconciled", task_id: task.id, session_id: task.sessionId, event_id: id,
    archived_at: at, archive_reason: reason, auto_archive_id: id,
    execution_observation: { state: "recovery_pending", basis: reason === "session_deleted" ? "session_missing" : "stale_inactive",
      next_action: "按授权策略自动归档；原状态、契约、证据与缺项保留。需要继续时取消归档并绑定真实 Session。" } };
}
