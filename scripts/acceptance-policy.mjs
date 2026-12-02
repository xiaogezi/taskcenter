import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { computeCompletionReadiness, sameAcceptanceSubject } from "./completion-state.mjs";

export const autoAcceptanceActor = { type: "task_platform", id: "taskcenter-auto-accept" };

export function readAcceptancePolicy() {
  const policy = { auto_archive_missing_session: false, missing_session_archive_ms: 3600000,
    auto_archive_stale_inactive: false, stale_inactive_archive_ms: 604800000,
    ...JSON.parse(readFileSync(process.env.TASKCENTER_ACCEPTANCE_POLICY_PATH || resolve(import.meta.dirname, "../config/acceptance-policy.json"), "utf8")) };
  if (typeof policy.auto_accept_ready !== "boolean" || !Number.isFinite(policy.ended_session_threshold_ms) || policy.ended_session_threshold_ms < 0) throw new Error("Invalid acceptance policy");
  for (const [enabled, threshold] of [["auto_archive_missing_session", "missing_session_archive_ms"], ["auto_archive_stale_inactive", "stale_inactive_archive_ms"]]) {
    if (typeof policy[enabled] !== "boolean" || !Number.isSafeInteger(policy[threshold]) || policy[threshold] < 0) throw new Error("Invalid archive policy");
  }
  return policy;
}

export function autoAcceptanceEvent(task, policy, at = new Date().toISOString()) {
  if (!policy.auto_accept_ready || task.archivedAt || task.supersededAt || !["fast", "standard"].includes(task.workflowProfile)
    || !computeCompletionReadiness(task).ready) return null;
  const revision = task.contractRevision || 1;
  const records = task.acceptanceRecords || [];
  const matching = records.filter(record => (record.contract_revision || 1) === revision && sameAcceptanceSubject(task, record.subject_ref));
  // A human rejection/revocation must survive reports on the unchanged delivery.
  if (matching.at(-1)?.outcome === "rejected" || matching.some(record => record.outcome === "accepted")) return null;
  const workspacePolicy = task.workspacePolicy || {};
  if (workspacePolicy.allowedAcceptanceSources?.length && !workspacePolicy.allowedAcceptanceSources.includes("task_platform")) return null;
  if (workspacePolicy.allowedAcceptanceActors?.length && !workspacePolicy.allowedAcceptanceActors.includes(autoAcceptanceActor.id)) return null;
  const subject = task.currentSubject || null;
  const key = createHash("sha256").update(JSON.stringify([task.id, revision, subject?.type || null, subject?.value || "", subject?.repository || "", subject?.branch || ""])).digest("hex");
  return {
    type: "acceptance.accepted", event_id: `auto-accept-${key}`, task_id: task.id,
    contract_revision: revision, created_at: at, occurred_at: at,
    actor: autoAcceptanceActor,
    acceptance_record: { id: `auto-accept-${key}`, source: "task_platform", actor: autoAcceptanceActor,
      subject_ref: subject, contract_revision: revision, observed_at: at, reason: "就绪自动收口：当前交付证据满足契约（用户授权策略）" },
  };
}
