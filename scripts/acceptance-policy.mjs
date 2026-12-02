import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { computeCompletionReadiness, sameAcceptanceSubject } from "./completion-state.mjs";

export const autoAcceptanceActor = { type: "task_platform", id: "taskcenter-auto-accept" };

export function acceptancePolicyPath() {
  return process.env.TASKCENTER_ACCEPTANCE_POLICY_PATH || resolve(import.meta.dirname, "../config/acceptance-policy.json");
}

export function validateAcceptancePolicy(policy) {
  const flags = ["auto_accept_ready", "auto_archive_missing_session", "auto_archive_stale_inactive"];
  const durations = ["ended_session_threshold_ms", "missing_session_archive_ms", "stale_inactive_archive_ms"];
  if (!policy || typeof policy !== "object" || Array.isArray(policy)
    || Object.keys(policy).some(key => ![...flags, ...durations].includes(key))
    || flags.some(key => typeof policy[key] !== "boolean")
    || durations.some(key => !Number.isSafeInteger(policy[key]) || policy[key] < 0)) {
    throw new Error("策略开关须为布尔值，时长须为非负安全整数（毫秒），且不接受未知字段。");
  }
  return policy;
}

export function readAcceptancePolicy() {
  return validateAcceptancePolicy({ auto_archive_missing_session: false, missing_session_archive_ms: 3600000,
    auto_archive_stale_inactive: false, stale_inactive_archive_ms: 604800000,
    ...JSON.parse(readFileSync(acceptancePolicyPath(), "utf8")) });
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
