import { hasSuspectedSecret } from "./ai-governance.mjs";

export function safeActionText(value) {
  const text = typeof value === "string" ? value : "";
  if (hasSuspectedSecret(text) || /\b(?:sk-|Bearer\s+)[A-Za-z0-9_-]{12,}|-----BEGIN.*PRIVATE KEY|https?:\/\/[^\s/]+:[^\s/]+@|(?:password|token|secret|api[_-]?key|authorization)["']?\s*[:= ]/i.test(text)) return "[敏感参数已隐藏]";
  return text.replace(/(?:\/Users\/|\/home\/)[^\s"']+/g, "[local-path]").replace(/\s+/g, " ").slice(0, 500);
}

export function currentMaintenanceAction(actions, tasks, observer, stale) {
  const action = Object.values(actions).find(item => item.status === "running") || (!observer.current_task_id ? Object.values(actions).filter(item => item.latest_operation).sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0] : null);
  const task = tasks.find(item => item.id === (action?.task_id || observer.current_task_id));
  if (!task) return null;
  return { task_id: task.id, title: safeActionText(task.title), phase: stale ? "stale" : action?.status === "running" ? "executing" : action ? action.status : observer.status,
    reason: safeActionText(action?.analysis?.summary || task.goal), step: safeActionText(task.currentStep), next_action: safeActionText(task.nextAction),
    intent: action?.intent || "", understanding: safeActionText(action?.analysis?.intent_understanding), operation: action?.latest_operation || null };
}
