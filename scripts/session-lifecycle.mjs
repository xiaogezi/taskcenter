const actions = Object.freeze({
  CONTINUE: "continue_current_session",
  NEW_SESSION: "recommend_new_codex_session",
  HANDOFF: "require_handoff_before_continue",
});

export function recommendSessionLifecycle({ usage = {}, tasks = [], currentTask = null } = {}) {
  const alerts = Array.isArray(usage.alerts) ? usage.alerts : [];
  const projectChanged = Boolean(usage.projectChanged);
  const compressedAfterPhase = alerts.some((item) => item.code === "COMPRESSED_AFTER_MAIN_PHASE");
  const pressure = alerts.some((item) => ["SESSION_CREDIT_SHARE_HIGH", "MODEL_CONTINUATIONS_HIGH"].includes(item.code));
  const reasons = [];
  if (projectChanged) reasons.push("project_changed");
  if (compressedAfterPhase) reasons.push("compressed_after_main_phase");
  if (pressure) reasons.push("usage_pressure");
  const action = projectChanged
    ? actions.HANDOFF
    : reasons.length
      ? actions.NEW_SESSION
      : actions.CONTINUE;
  return {
    action,
    reasons,
    handoff: action === actions.CONTINUE ? "" : buildHandoffPackage({ currentTask, tasks, reasons }),
    taskSemantics: "同一 Codex Session 可顺序承载多个 TaskCenter task；同一时间只允许一个活跃任务。",
  };
}

function buildHandoffPackage({ currentTask = null, tasks = [], reasons = [] } = {}) {
  const task = currentTask || tasks.at(-1) || {};
  const subject = task.currentSubject
    ? `${task.currentSubject.type}:${task.currentSubject.value || "none"}`
    : task.currentRevision || "未记录";
  const field = (value, bytes) => truncateUtf8(String(value ?? "未记录"), bytes);
  const lines = [
    "# TaskCenter Session Handoff",
    `任务ID：${field(task.id || "未记录",120)}`,
    `目标：${field(task.goal || task.title || "未记录",200)}`,
    `当前 Subject/Revision：${field(subject,160)}`,
    `下一步：${field(task.nextAction || "继续当前任务的下一未完成步骤",240)}`,
    `验证和审查结果：验证=${field(task.verificationStatus || "unknown",40)}；审查=${field(task.reviewStatus || "unknown",40)}`,
    `未决问题：${boundedList(task.openQuestions,65)}`,
    `约束：${boundedList(task.nonGoals?.length ? task.nonGoals : task.scope,65)}`,
    `已完成变更：${boundedList(task.changedFiles,65)}`,
    `换会话原因：${reasons.join(", ") || "none"}`,
    "语义边界：同一 Session 可顺序承载多个任务；同一时间只允许一个活跃任务。",
    "详情请按任务ID查询原 TaskCenter 任务，交接摘要不是执行授权。",
  ];
  return lines.join("\n");
}

function boundedList(values, bytes) {
  if (!Array.isArray(values) || !values.length) return "无";
  const prefix=values.slice(0,3).map(value=>truncateUtf8(String(value),bytes)).join("；");
  return values.length>3?`${prefix}；另有 ${values.length-3} 项（查原任务）`:prefix;
}

function truncateUtf8(value, maxBytes) {
  const buffer = Buffer.from(value);
  if (buffer.length <= maxBytes) return value;
  return `${buffer.subarray(0, Math.max(0, maxBytes - 3)).toString("utf8").replace(/�+$/u, "")}…`;
}


export function machineHandoff(task = {}) {
  const packet = {
    protocol: "taskcenter-handoff/v1", task_id: task.id || null, session_id: task.sessionId || null,
    goal: task.goal || task.title || "", constraints: task.nonGoals || [], subject: task.currentSubject || null,
    changed_files: task.changedFiles || [], verification: task.verificationStatus || "unknown", review: task.reviewStatus || "unknown",
    unresolved: task.openQuestions || [], next_action: task.nextAction || "",
  };
  // Even a small packet can be incomplete: the per-field caps apply
  // before the overall 2 KB limit. Signal every omission to the consumer.
  const bound = (value, budget) => {
    const text = String(value);
    const bounded = truncateUtf8(text, budget);
    if (text !== bounded) packet.details_in_task = true;
    return bounded;
  };
  for (const key of ["constraints", "changed_files", "unresolved"]) {
    if (packet[key].length > 3) packet.details_in_task = true;
    packet[key] = packet[key].slice(0, 3).map((item) => bound(item, 100));
  }
  packet.goal = bound(packet.goal, 300);
  packet.next_action = bound(packet.next_action, 200);
  if (Buffer.byteLength(JSON.stringify(packet)) > 2048) {
    packet.subject = task.currentSubject ? { type: task.currentSubject.type, value: truncateUtf8(task.currentSubject.value || "", 150) } : null;
    packet.constraints = []; packet.changed_files = []; packet.unresolved = [];
    packet.details_in_task = true;
  }
  if (Buffer.byteLength(JSON.stringify(packet)) > 2048) {
    return { protocol: packet.protocol, task_id: packet.task_id, session_id: packet.session_id, details_in_task: true, next_action: "taskcenter_task_prepare" };
  }
  return packet;
}


export function recommendTaskClose({ new_independent_goal = false, context_large = false, expected_more_rounds = false } = {}) {
  if (context_large && expected_more_rounds) return { action: "recommend_compact", reason: "large_context_with_more_rounds" };
  return { action: "continue", reason: new_independent_goal ? "new_task_same_session" : "small_context_or_finishing" };
}
