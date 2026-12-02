import { randomUUID } from "node:crypto";
import { sameAcceptanceSubject } from "./completion-state.mjs";
import { recordTaskEvent, loadTaskById, TaskLedgerError } from "./task-ledger.mjs";

// Only call behind the Control API's local human-action origin/header checks.
export function recordHumanAcceptance(taskId, outcome, reason, expected) {
  const task = loadTaskById(taskId);
  if (!task) throw new TaskLedgerError(404, "任务不存在。");
  if (!["done_claimed", "verified"].includes(task.status)) throw new TaskLedgerError(409, "只有已声明完成的任务可验收或驳回。");
  if (!expected || expected.contract_revision !== task.contractRevision || !sameAcceptanceSubject(task, expected.subject_ref)) throw new TaskLedgerError(409, "交付或契约已变化，请刷新后重新验收。");
  if (outcome === "rejected" && !String(reason || "").trim()) throw new TaskLedgerError(400, "驳回必须填写原因。");
  const now = new Date().toISOString();
  return recordTaskEvent({ type: `acceptance.${outcome}`, event_id: `manual-${randomUUID()}`, task_id: task.id,
    contract_revision: task.contractRevision,
    acceptance_record: { id: `human-${randomUUID()}`, source: "human", actor: { type: "human", id: "taskcenter-local-human" },
      subject_ref: task.currentSubject, contract_revision: task.contractRevision, observed_at: now,
      reason: String(reason || "人工验收通过").trim().slice(0, 1000) } });
}

export function batchHumanAcceptance(items) {
  if (!Array.isArray(items) || !items.length || items.length > 100) throw new TaskLedgerError(400, "批量验收每次需提交 1–100 条任务。");
  return items.map(item => {
    try {
      const result = recordHumanAcceptance(item.task_id, "accepted", "人工批量验收通过", item);
      return { task_id: item.task_id, accepted: true, event_id: result.event.event_id };
    } catch (error) { return { task_id: item.task_id, accepted: false, error: error.message }; }
  });
}
