#!/usr/bin/env node
import { evidenceFollowUp } from "../lib/task-workspace.mjs";
import { schemaToolRegistry } from "./mcp-schema.mjs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { resolveTrustedMcpSession } from "./mcp-session-context.mjs";
import { AGENT_IDS, agentCapabilities } from "./agent-clients.mjs";
import { TASKCENTER_VERSION } from "./version.mjs";
import { recommendTaskClose } from "./session-lifecycle.mjs";
import { boundedResponse } from "./bounded-response.mjs";
import { classifyGateDenial, evaluateGateDenials } from "./governance-metrics.mjs";
import { sessionIdPattern } from "./session-allowlist.mjs";
import { TASK_ENUMS } from "./task-contract-enums.mjs";

const controlServerUrl = process.env.TASKCENTER_CONTROL_URL || "http://127.0.0.1:3001";
const acceptanceToken = process.env.TASKCENTER_ACCEPTANCE_TOKEN || "";
const localMcpTokenPath = resolve(process.env.TASKCENTER_MCP_TOKEN_PATH || join(import.meta.dirname, "..", ".local", "runtime", "mcp-token"));
const server = new McpServer({ name: "taskcenter-task-server", version: TASKCENTER_VERSION });
const toolRegistry = schemaToolRegistry(server, process.env.TASKCENTER_MCP_SCHEMA_MODE || "compact");
const noticePilot = String(process.env.TASKCENTER_SESSION_NOTICE_PILOT || "").trim().toLowerCase();
const verificationKind = z.enum(TASK_ENUMS.verificationKinds);
const taskReuseDecision = z.enum(["reuse", "create_new", "uncertain"]);
const operationalResponseMode = z.enum(TASK_ENUMS.responseModes).default("full");
const responseMode = z.enum(TASK_ENUMS.responseModes).default("summary");
const actorIdentity = z.object({ type: z.enum(TASK_ENUMS.actorTypes), id: z.string().min(1).max(200), display_name: z.string().max(200).optional(), provider: z.string().max(200).optional(), session_id: z.string().max(200).optional() }).strict();
const subjectReference = z.object({ type: z.enum(TASK_ENUMS.subjectTypes), value: z.string().max(500).optional(), repository: z.string().max(300).optional(), branch: z.string().max(300).optional(), observed_at: z.string().datetime({ offset: true }) }).strict();
const taskQueryFields = [
  "id", "sessionId", "sessionHistory", "workspace", "scope", "workspacePolicy", "status", "contractVersion", "contractRevision", "contractFingerprint",
  "title", "goal", "priority", "workflowProfile", "reviewPolicy", "executionEnvironment", "currentStep", "nextAction", "blocker",
  "createdAt", "updatedAt", "firstStartedAt", "actualAt", "dueAt", "archivedAt", "sessionReleased", "sessionReleaseReason",
  "currentSubject", "currentRevision", "completionReadiness", "completionReasons", "verificationStatus", "reviewStatus", "acceptanceStatus",
  "acceptanceCriteria", "verificationPlan", "changedFiles", "tests", "evidence", "assumptions", "risks", "tradeoffs", "openQuestions",
  "requirementResults", "verificationClaims", "reviewAttestations", "diagnosticObservations", "acceptanceRecords", "subjectHistory", "phaseEvents",
  "responsibilityQueue", "actionReasons", "viewBuckets", "projectId", "project", "agent", "provider", "model", "tokenUsage",
  "estimateHistory", "agent_guidance", "handoff", "handoffRequired", "handoffRecommended", "newSessionRequired", "newSessionRecommended",
  "recommendationReasons", "taskClass", "source", "sessionDetachedAt", "previousTaskId",
];
const taskQueryRequiredFields = [
  "id", "sessionId", "workspace", "scope", "workspacePolicy", "status", "contractVersion", "contractRevision", "contractFingerprint",
  "currentStep", "nextAction", "blocker", "currentSubject", "completionReadiness", "completionReasons", "archivedAt", "sessionReleased",
  "sessionReleaseReason", "handoff", "handoffRequired", "handoffRecommended", "newSessionRequired", "newSessionRecommended", "recommendationReasons",
];
const taskQueryFieldSet = new Set(taskQueryFields);
const governanceMetricFields = [
  "schemaVersion", "completedTasks", "creditsPerCompletedTask", "creditsEstimation", "modelContinuationsPerTask", "inputTokens",
  "ledgerEvents", "touchedTasks", "ledgerEventsPerTask", "recordedToolCalls", "taskCenterCallsPerTask", "reworkSignalTasks", "reworkRate",
  "durationMs", "elapsedMs", "attributionCoverage", "diagnostics", "reviews", "groups", "comparisons", "snapshotStatus",
];
const governanceMetricFieldSet = new Set(governanceMetricFields);
const governanceGroupDimensions = ["workflow_profile", "task_class", "model"];
const acceptanceCriterion = z.union([z.string().min(1).max(500), z.object({ id: z.string().min(1).max(120), description: z.string().min(1).max(500), required: z.boolean() }).strict()]);
const verificationRequirement = z.object({
  id: z.string().min(1).max(120),
  title: z.string().min(1).max(300),
  kind: verificationKind,
  required: z.boolean(),
  suggested_command: z.string().max(500).optional(),
}).strict();
const unverifiedRequirement = z.object({
  requirement_id: z.string().min(1).max(120),
  reason: z.string().min(1).max(1_000),
  required_evidence: z.string().max(500).optional(),
}).strict();
const reviewFinding = z.object({
  finding_id: z.string().min(1).max(160), fingerprint: z.string().min(1).max(200), category: z.string().max(120).default("unknown"),
  severity: z.enum(TASK_ENUMS.findingSeverities).default("unknown"),
  validity: z.enum(TASK_ENUMS.findingValidities).default("unknown"),
  status: z.enum(TASK_ENUMS.findingStatuses).default("unresolved"),
}).strict();
const reviewCycleFields = {
  cycle_id: z.string().min(1).max(120), cycle_number: z.number().int().positive().optional(), subject_ref: subjectReference,
  reviewer: actorIdentity, model: z.string().min(1).max(120), review_scope: z.enum(TASK_ENUMS.reviewScopes),
  base_attestation_id: z.string().max(120).optional(), phase: z.enum(TASK_ENUMS.reviewCyclePhases).optional(),
  implementation_ready_at: z.string().datetime({ offset: true }).optional(), review_requested_at: z.string().datetime({ offset: true }).optional(),
  review_started_at: z.string().datetime({ offset: true }).optional(), review_finished_at: z.string().datetime({ offset: true }).optional(),
  fix_started_at: z.string().datetime({ offset: true }).optional(), fix_finished_at: z.string().datetime({ offset: true }).optional(),
  verification_finished_at: z.string().datetime({ offset: true }).optional(), review_active_ms: z.number().int().nonnegative().optional(),
  fix_active_ms: z.number().int().nonnegative().optional(), verification_active_ms: z.number().int().nonnegative().optional(),
  wait_reason: z.string().max(500).optional(), outcome: z.enum(TASK_ENUMS.reviewCycleOutcomes).optional(),
  occurred_at: z.string().datetime({ offset: true }).optional(),
};
const taskFields = {
  response_mode: responseMode,
  session_id: z.string().min(1).max(200).optional(),
  agent: z.enum(AGENT_IDS).optional(),
  provider: z.string().max(80).optional(),
  model: z.string().max(120).optional(),
  workspace: z.string().max(4_096).optional(),
  task_id: z.string().max(200).optional(),
  session_switch_id: z.string().uuid().optional(),
  context_task_id: z.string().max(200).optional(),
  requirement_id: z.string().max(200).optional(),
  event_id: z.string().max(200).optional(),
  title: z.string().max(200).optional(),
  goal: z.string().max(1_000).optional(),
  // 会话侧不能把任务直接标为已验收：verified 不在此枚举内，验收由 TaskCenter 基于证据判定。
  status: z.enum(["planned", "in_progress", "blocked", "done_claimed", "cancelled"]).optional(),
  priority: z.string().max(20).optional(),
  plan: z.array(z.string().max(500)).max(20).optional(),
  current_step: z.string().max(500).optional(),
  next_action: z.string().max(500).optional(),
  blocker: z.string().max(1_000).optional(),
  acceptance_criteria: z.array(acceptanceCriterion).max(50).optional(),
  changed_files: z.array(z.string().max(500)).max(50).optional(),
  tests: z.array(z.string().max(500)).max(30).optional(),
  evidence: z.array(z.string().max(1_000)).max(30).optional(),
  assumptions: z.array(z.string().max(500)).max(20).optional(),
  risks: z.array(z.string().max(500)).max(20).optional(),
  tradeoffs: z.array(z.string().max(500)).max(20).optional(),
  open_questions: z.array(z.string().max(500)).max(20).optional(),
  retrospective: z.string().max(2_000).optional(),
  expected_at: z.string().datetime({ offset: true }).optional().describe("旧预计时间：仅历史估时校准，不判交付逾期"),
  due_at: z.string().datetime({ offset: true }).optional().describe("交付截止时间，用于计算 schedule overdue"),
  estimated_effort_ms: z.number().int().positive().optional().describe("预计有效工时（毫秒），用于历史校准"),
  estimate_reason: z.string().max(1_000).optional().describe("新增或调整截止时间/预计工时的原因"),
  contract_version: z.enum(["legacy", "v2"]).optional(),
  contract_revision: z.number().int().positive().optional().describe("证据产生时的 contractRevision；缺省仅兼容1，变更后重新验证"),
  scope: z.array(z.string().min(1).max(500)).max(50).optional(),
  non_goals: z.array(z.string().max(500)).max(50).optional(),
  workflow_profile: z.enum(TASK_ENUMS.workflowProfiles).optional(),
  review_policy: z.enum(TASK_ENUMS.reviewPolicies).optional(),
  execution_environment: z.enum(TASK_ENUMS.executionEnvironments).optional(),
  verification_plan: z.array(verificationRequirement).max(30).optional(),
  revision: z.string().max(200).optional().describe("Git revision 或明确的工作区快照标识"),
  subject_ref: subjectReference.optional(),
  actor: actorIdentity.optional(),
  occurred_at: z.string().datetime({ offset: true }).optional(),
  workspace_policy: z.object({ version: z.string().max(80).optional(), require_independent_review: z.boolean().optional(), allowed_acceptance_sources: z.array(z.enum(TASK_ENUMS.acceptanceSources)).optional(), allowed_acceptance_actors: z.array(z.string().max(200)).optional() }).strict().optional(),
};

toolRegistry.register("taskcenter_agent_capabilities", {
  description: "查询 TaskCenter 已实现的客户端适配能力；不代表客户端已连接，也不授予权限。",
  inputSchema: z.object({ agent: z.enum(AGENT_IDS).optional() }).strict(),
}, async ({ agent }) => result({ clients: (agent ? [agent] : AGENT_IDS).map(agentCapabilities) }));

toolRegistry.register("taskcenter_client_context", {
  description: "读取宿主注入的可信 Session 身份；缺失或冲突时返回错误，不生成或猜测 ID。",
  inputSchema: z.object({}).strict(),
}, async (_input, extra) => result(resolveTrustedMcpSession(extra)));

toolRegistry.register("taskcenter_session_register", {
  title: "注册 TaskCenter Session",
  description: "开始任务前登记当前 Session、工作目录和任务协议。",
  inputSchema: z.object({ session_id: z.string().min(1).max(200), agent: z.enum(AGENT_IDS).optional(), provider: z.string().max(80).optional(), model: z.string().max(120).optional(), workspace: z.string().min(1).max(4_096), project_id: z.string().max(200).optional(), event_id: z.string().max(200).optional(), rationale: z.string().max(1_000).optional(), response_mode: responseMode }).strict(),
}, async (input) => report("session.register", input));

toolRegistry.register("taskcenter_task_begin", {
  title: "开始 TaskCenter 任务",
  description: "登记真实 Session 并创建 v2 任务；上个任务结束后可继续新建。默认返回摘要。",
  inputSchema: z.object({
    session_id: z.string().min(1).max(200),
    workspace: z.string().min(1).max(4_096),
    event_id: z.string().min(1).max(180),
    task_id: z.string().max(200).optional(),
    title: z.string().min(1).max(200),
    goal: z.string().min(1).max(1_000),
    scope: z.array(z.string().min(1).max(500)).min(1).max(50),
    non_goals: z.array(z.string().max(500)).max(50).default([]),
    acceptance_criteria: z.array(acceptanceCriterion).min(1).max(50),
    plan: z.array(z.string().min(1).max(500)).min(1).max(20),
    workflow_profile: z.enum(TASK_ENUMS.workflowProfiles).default("fast"),
    review_policy: z.enum(TASK_ENUMS.reviewPolicies).default("recommended"),
    execution_environment: z.enum(TASK_ENUMS.executionEnvironments).optional(),
    verification_plan: z.array(verificationRequirement).max(30).default([]),
    agent: z.enum(AGENT_IDS).default("unknown"),
    provider: z.string().max(80).optional(),
    model: z.string().max(120).optional(),
    project_id: z.string().max(200).optional(),
  }).strict(),
}, async (input) => {
  const common = {
    session_id: input.session_id, workspace: input.workspace, agent: input.agent,
    provider: input.provider, model: input.model, project_id: input.project_id,
  };
  try {
    const registration = await requestTaskEvent("session.register", { ...common, event_id: `${input.event_id}:session` });
    if (!registration.accepted) return result(registration);
    const task = await requestTaskEvent("task.create", {
      ...common, event_id: `${input.event_id}:task`, task_id: input.task_id,
      title: input.title, goal: input.goal, scope: input.scope, non_goals: input.non_goals,
      acceptance_criteria: input.acceptance_criteria, plan: input.plan,
      contract_version: "v2", workflow_profile: input.workflow_profile,
      review_policy: input.review_policy, execution_environment: input.execution_environment,
      verification_plan: input.verification_plan,
    });
    if (!task.accepted) return result(task);
    const compact = compactResult(task);
    return result({ ...compact, next: "implement", context_ref: `task:${compact.task_id}` });
  } catch (error) {
    return result({ error: error.code || "TASKCENTER_REQUEST_FAILED", message: error.message });
  }
});

toolRegistry.register("taskcenter_task_create", {
  title: "创建 TaskCenter 任务",
  description: "在修改代码前创建正式任务。新客户端应使用 contract_version=v2 并填写 scope、non_goals、workflow_profile；standard/strict 还必须提供 verification_plan。旧调用保持 legacy 兼容。",
  inputSchema: z.object({ ...taskFields, title: z.string().min(1).max(200), goal: z.string().min(1).max(1_000), acceptance_criteria: z.array(acceptanceCriterion).min(1).max(50), plan: z.array(z.string().min(1).max(500)).min(1).max(20) }).strict(),
}, async (input) => report("task.create", input));

toolRegistry.register("taskcenter_task_update", {
  title: "更新 TaskCenter 任务",
  description: "更新进展。等待外部时填 blocked、原因与下一步，可释放会话。",
  inputSchema: z.object(taskFields).extend({ task_id: z.string().min(1).max(200), release_session: z.boolean().optional() }).strict(),
}, async (input) => report("task.update", input));

toolRegistry.register("taskcenter_task_report", {
  title: "上报 TaskCenter 任务结果",
  description: "上报任务过程结果、变更文件、测试、证据和复盘；v2 正式完成必须使用 taskcenter_task_close。",
  inputSchema: z.object(taskFields).extend({ task_id: z.string().min(1).max(200), status: z.enum(["in_progress", "blocked", "done_claimed"]).optional() }).strict(),
}, async (input) => reportTaskProgress(input));

toolRegistry.register("taskcenter_task_close", {
  title: "原子关闭 TaskCenter 任务",
  description: "收尾执行并复用已登记证据；其余结果可选。以同一 event_id 幂等重试。done_claimed 不等于验收；核对 completion_claim_allowed 和 follow_up。",
  inputSchema: z.object(taskFields).extend({
    task_id: z.string().min(1).max(200),
    tests: z.array(z.string().min(1).max(500)).max(30).default([]),
    evidence: z.array(z.string().min(1).max(1_000)).max(30).default([]),
    continuation: z.object({ new_independent_goal: z.boolean().optional(), context_large: z.boolean().optional(), expected_more_rounds: z.boolean().optional() }).strict().optional(),
    close_all_requirements: z.object({ status: z.enum(["passed", "failed"]), evidence_refs: z.array(z.string().min(1).max(500)).min(1).max(30), note: z.string().max(1_000).optional() }).strict().optional(),
    close_requirements: z.array(z.object({
      contract_revision: z.number().int().positive().optional(),
      requirement_id: z.string().min(1).max(120), status: z.enum(TASK_ENUMS.requirementStatuses),
      evidence_refs: z.array(z.string().min(1).max(500)).max(30).default([]), checked_at: z.string().datetime({ offset: true }).optional(),
      checked_by: z.union([actorIdentity, z.string().max(200)]).optional(), subject_ref: subjectReference.optional(), revision: z.string().max(200).optional(), note: z.string().max(1_000).optional(),
    }).strict()).max(50).default([]),
    close_verifications: z.array(z.object({
      contract_revision: z.number().int().positive().optional(), id: z.string().min(1).max(120), requirement_id: z.string().max(120).optional(), kind: verificationKind,
      command_or_probe: z.string().max(1_000).optional(), status: z.enum(TASK_ENUMS.claimStatuses), exit_code: z.number().int().optional(),
      revision: z.string().max(200).optional(), subject_ref: subjectReference.optional(), observed_at: z.string().datetime({ offset: true }),
      producer: z.union([actorIdentity, z.string().min(1).max(200)]), producer_session_id: z.string().max(200).optional(),
      evidence_ref: z.string().max(500).optional(), artifact_refs: z.array(z.string().max(500)).max(30).optional(), summary: z.string().max(1_000).optional(),
    }).strict()).max(30).default([]),
  }).strict(),
}, async ({ continuation, ...input }) => report("task.close", { ...input, status: "done_claimed" }, recommendTaskClose(continuation)));

toolRegistry.register("taskcenter_task_requirement_report", {
  title: "上报 TaskCenter 验收条件结果",
  description: "追加一条验收条件结果；passed/failed 必须引用证据，not_applicable 必须说明原因。",
  inputSchema: z.object({
    session_id: z.string().min(1).max(200).optional(), task_id: z.string().min(1).max(200), event_id: z.string().max(200).optional(),
    contract_revision: z.number().int().positive().optional(),
    requirement_id: z.string().min(1).max(120), status: z.enum(TASK_ENUMS.requirementStatuses),
    evidence_refs: z.array(z.string().min(1).max(500)).max(30).default([]), checked_at: z.string().datetime({ offset: true }).optional(), response_mode: responseMode,
    checked_by: z.union([actorIdentity, z.string().max(200)]).optional(), subject_ref: subjectReference.optional(), revision: z.string().max(200).optional(), note: z.string().max(1_000).optional(), occurred_at: z.string().datetime({ offset: true }).optional(),
  }).strict(),
}, async ({ session_id, task_id, event_id, response_mode, ...requirement_result }) => report("requirement.reported", { session_id, task_id, event_id, response_mode, requirement_result }));

toolRegistry.register("taskcenter_task_verification_report", {
  title: "上报 TaskCenter 验证证据",
  description: "追加 Verification Claim；TaskCenter 保存证据并计算新鲜度，但不会执行命令。",
  inputSchema: z.object({
    session_id: z.string().min(1).max(200).optional(), task_id: z.string().min(1).max(200), event_id: z.string().max(200).optional(),
    contract_revision: z.number().int().positive().optional(), id: z.string().min(1).max(120), requirement_id: z.string().max(120).optional(), kind: verificationKind,
    command_or_probe: z.string().max(1_000).optional(), status: z.enum(TASK_ENUMS.claimStatuses), exit_code: z.number().int().optional(),
    revision: z.string().max(200).optional(), subject_ref: subjectReference.optional(), observed_at: z.string().datetime({ offset: true }), producer: z.union([actorIdentity, z.string().min(1).max(200)]),
    producer_session_id: z.string().max(200).optional(), evidence_ref: z.string().max(500).optional(),
    artifact_refs: z.array(z.string().max(500)).max(30).optional(), summary: z.string().max(1_000).optional(), response_mode: responseMode,
  }).strict(),
}, async ({ session_id, task_id, event_id, response_mode, ...verification_claim }) => report("verification.reported", { session_id, task_id, event_id, response_mode, revision: verification_claim.revision, verification_claim }));

toolRegistry.register("taskcenter_task_review_report", {
  title: "上报 TaskCenter 独立审查",
  description: "追加 Review Attestation；同一 reviewer 先给出规格符合性、再给出代码质量结论，总体 verdict 必须与两个分项及未决项一致。是否要求 reviewer 与实现者独立由版本化 Workspace Policy 决定。",
  inputSchema: z.object({
    session_id: z.string().min(1).max(200).optional(), task_id: z.string().min(1).max(200), event_id: z.string().max(200).optional(),
    contract_revision: z.number().int().positive().optional(), id: z.string().min(1).max(120), reviewer: z.union([actorIdentity, z.string().min(1).max(200)]), reviewer_session_id: z.string().max(200).optional(),
    revision: z.string().max(200).optional(), subject_ref: subjectReference.optional(), scope: z.string().min(1).max(1_000), review_contract_version: z.enum(["v2", "v3"]).default("v2"),
    spec_verdict: z.enum(TASK_ENUMS.specVerdicts), quality_verdict: z.enum(TASK_ENUMS.qualityVerdicts), verdict: z.enum(TASK_ENUMS.reviewVerdicts),
    unverified_requirements: z.array(unverifiedRequirement).max(50).default([]),
    unresolved_findings: z.number().int().min(0), observed_at: z.string().datetime({ offset: true }), authorization_id: z.string().max(200).optional(),
    finding_refs: z.array(z.string().max(500)).max(50).optional(), summary: z.string().max(1_000).optional(), response_mode: responseMode,
    cycle_id: z.string().max(120).optional(), cycle_number: z.number().int().positive().optional(), review_scope: z.enum(TASK_ENUMS.reviewScopes).optional(),
    base_attestation_id: z.string().max(120).optional(), reviewed_files: z.array(z.string().max(500)).max(500).optional(),
    changed_files_since_previous_review: z.array(z.string().max(500)).max(500).optional(), findings: z.array(reviewFinding).max(500).optional(),
  }).strict(),
}, async ({ session_id, task_id, event_id, response_mode, ...review_attestation }) => {
  return report("review.reported", { session_id, task_id, event_id, response_mode, revision: review_attestation.revision, review_attestation });
});

toolRegistry.register("taskcenter_review_cycle_report", {
  title: "上报 TaskCenter Review Cycle",
  description: "按 cycle_id 增量记录 Review 阶段、墙钟时间与调用方提供的 active time；仅用于流程诊断，不替 reviewer 作技术判断。",
  inputSchema: z.object({ session_id: z.string().min(1).max(200).optional(), task_id: z.string().min(1).max(200), event_id: z.string().max(200).optional(), response_mode: responseMode, ...reviewCycleFields }).strict(),
}, async ({ session_id, task_id, event_id, response_mode, occurred_at, ...review_cycle }) => report("review_cycle.reported", { session_id, task_id, event_id, response_mode, occurred_at, review_cycle }));

toolRegistry.register("taskcenter_task_phase_report", {
  title: "上报 TaskCenter 任务阶段事件",
  description: "追加可审计的阶段边界事件并返回更新后的任务；仅用于流程归因，不参与绩效、任务门禁或验收。跨 Session 续接需提供稳定 activity_id，Review Cycle 必须引用已有记录。",
  inputSchema: z.object({
    task_id: z.string().min(1).max(200),
    session_id: z.string().min(1).max(200),
    event_id: z.string().min(1).max(200),
    phase: z.enum(TASK_ENUMS.taskPhases),
    transition: z.enum(TASK_ENUMS.phaseTransitions),
    occurred_at: z.string().datetime({ offset: true }),
    subject_ref: subjectReference,
    reason: z.string().min(1).max(1_000),
    activity_source: z.enum(TASK_ENUMS.activitySources),
    activity_id: z.string().min(1).max(200).optional(),
    review_cycle_id: z.string().min(1).max(120).optional(),
    response_mode: responseMode,
  }).strict(),
}, async (input) => report("phase.reported", input));

toolRegistry.register("taskcenter_task_diagnostic_report", {
  title: "上报 TaskCenter 调试案例观察",
  description: "追加观察性 Diagnostic Observation，用于复盘根因定位过程；不参与绩效、门禁或任务验收。",
  inputSchema: z.object({
    session_id: z.string().min(1).max(200).optional(), task_id: z.string().min(1).max(200), event_id: z.string().max(200).optional(),
    case_id: z.string().min(1).max(120), observed_at: z.string().datetime({ offset: true }), started_at: z.string().datetime({ offset: true }), root_cause_at: z.string().datetime({ offset: true }).optional(),
    outcome: z.enum(TASK_ENUMS.findingStatuses), hypothesis_count: z.number().int().min(0), failed_fix_count: z.number().int().min(0), rollback_count: z.number().int().min(0),
    fresh_verification: z.enum(TASK_ENUMS.freshVerificationStatuses), evidence_refs: z.array(z.string().max(500)).max(30).default([]), note: z.string().max(1_000).optional(), response_mode: responseMode,
  }).strict(),
}, async ({ session_id, task_id, event_id, response_mode, ...diagnostic_observation }) => report("diagnostic.reported", { session_id, task_id, event_id, response_mode, diagnostic_observation }));

toolRegistry.register("taskcenter_task_completion_readiness", {
  title: "查询 TaskCenter 完成就绪度",
  description: "返回任务是否 ready、completionClaim.allowed，以及缺失、失败或过期的证据；allowed=false 时不得宣称任务真正完成。",
  inputSchema: z.object({ task_id: z.string().min(1).max(200), revision: z.string().max(200).optional() }).strict(),
}, async ({ task_id, revision }) => queryEndpoint(`/tasks/${encodeURIComponent(task_id)}/completion-readiness${revision ? `?revision=${encodeURIComponent(revision)}` : ""}`));

toolRegistry.register("taskcenter_task_completion_packet", {
  title: "获取 TaskCenter Completion Packet",
  description: "汇总任务契约、验收结果、验证证据、独立审查与完成就绪度，供可信 Context 完成流程使用。",
  inputSchema: z.object({ task_id: z.string().min(1).max(200) }).strict(),
}, async ({ task_id }) => queryEndpoint(`/tasks/${encodeURIComponent(task_id)}/completion-packet`));

toolRegistry.register("taskcenter_task_subject_update", {
  title: "更新 TaskCenter 工作对象",
  description: "把任务当前工作对象更新为通用 SubjectReference；新对象会使旧验证、审查和验收自动过期。",
  inputSchema: z.object({ task_id: z.string().min(1).max(200), session_id: z.string().min(1).max(200).optional(), event_id: z.string().max(200).optional(), subject_ref: subjectReference, actor: actorIdentity.optional(), occurred_at: z.string().datetime({ offset: true }).optional(), response_mode: responseMode }).strict(),
}, async (input) => report("subject.updated", input));

toolRegistry.register("taskcenter_task_export", {
  title: "导出 TaskCenter 完成包",
  description: "以 JSON 或可读 Markdown 导出任务契约、证据、审查、验收和就绪度。",
  inputSchema: z.object({ task_id: z.string().min(1).max(200), format: z.enum(["json", "markdown"]).default("json") }).strict(),
}, async ({ task_id, format }) => format === "markdown" ? queryText(`/tasks/${encodeURIComponent(task_id)}/export?format=markdown`) : queryEndpoint(`/tasks/${encodeURIComponent(task_id)}/export?format=json`));

toolRegistry.register("taskcenter_task_import_evidence", {
  title: "导入 TaskCenter 外部证据",
  description: "导入 PR、CI、人工或其他平台产生的 Subject、Requirement、Verification、Review 事件；保留 occurred_at 与 recorded_at。",
  inputSchema: z.object({ task_id: z.string().min(1).max(200), events: z.array(z.record(z.string(), z.unknown())).min(1).max(100), response_mode: responseMode }).strict(),
}, async (input) => postCore("/tasks/import-evidence", input));

toolRegistry.register("taskcenter_task_acceptance_report", {
  title: "独立上报 TaskCenter 验收",
  description: "供已配置独立验收凭据的人工、CI、PR 或任务平台适配器上报 AcceptanceRecord；普通执行 Agent 不应配置该凭据。",
  inputSchema: z.object({ task_id: z.string().min(1).max(200), event_id: z.string().max(200).optional(), outcome: z.enum(["accepted", "rejected"]), occurred_at: z.string().datetime({ offset: true }).optional(), acceptance_record: z.object({ contract_revision: z.number().int().positive().optional(), id: z.string().min(1).max(120), source: z.enum(TASK_ENUMS.acceptanceSources), actor: actorIdentity, subject_ref: subjectReference.optional(), observed_at: z.string().datetime({ offset: true }), authorization_id: z.string().max(200).optional(), evidence_refs: z.array(z.string().max(500)).max(30).optional(), reason: z.string().max(1_000).optional() }).strict(), response_mode: responseMode }).strict(),
}, async (input) => postAcceptance(input));

toolRegistry.register("taskcenter_task_query", {
  title: "查询 TaskCenter 任务",
  description: "分页查询任务；fields 按任务字段白名单投影，并保留身份、工作区授权、状态和恢复线索。省略 fields 保持原 full/summary 行为。",
  inputSchema: z.object({
    session_id: z.string().min(1).max(200).optional(),
    task_id: z.string().max(200).optional(),
    view: z.enum(TASK_ENUMS.responseModes).optional(),
    fields: z.array(z.string().min(1).max(80)).min(1).max(taskQueryFields.length).optional(),
    status: z.string().min(1).max(100).optional(),
    include_archived: z.boolean().optional(),
    limit: z.number().int().min(1).max(200).optional(),
    offset: z.number().int().min(0).optional(),
  }).strict(),
}, async (input) => {
  try {
    const { fields, ...filters } = input;
    if (fields?.some(field => !taskQueryFieldSet.has(field))) return result({ error: "INVALID_FIELDS", allowed_fields: taskQueryFields });
    const params = new URLSearchParams(Object.entries({ ...filters, limit: input.limit ?? 50, offset: input.offset ?? 0,
      include_archived: input.include_archived ?? false }).map(([key, value]) => [key, String(value)]));
    const response = await fetch(`${controlServerUrl}/tasks?${params}`).catch(cause => {
      throw Object.assign(new Error("TaskCenter 控制服务不可用。", { cause }), { code: "TASKCENTER_UNAVAILABLE" });
    });
    const payload = await readJson(response);
    if (!Array.isArray(payload?.tasks)) throw new Error("TaskCenter 任务响应缺少 tasks 数组。");
    const tasks = payload.tasks;
    if (input.view === "summary") payload.tasks = summarizeTasks(tasks);
    if (fields) payload.tasks = projectTaskQueryFields(payload.tasks, fields, tasks);
    return result(payload, input.view === "summary" && !fields ? { maxBytes: 128 * 1024 } : undefined);
  } catch (error) {
    return result({ error: error.code || "TASKCENTER_REQUEST_FAILED", message: error.message });
  }
});

toolRegistry.register("taskcenter_task_reuse_check", {
  title: "检查 TaskCenter 活跃任务复用候选",
  description: "在创建正式任务前只读查询同一业务目标的活跃候选，返回可解释的 reuse/create_new/uncertain 建议；不会创建、合并、阻断或修改任务。",
  inputSchema: z.object({
    workspace: z.string().min(1).max(4_096),
    project_id: z.string().min(1).max(200),
    session_id: z.string().min(1).max(200),
    context_task_id: z.string().max(200).optional(),
    title: z.string().min(1).max(200),
    goal: z.string().min(1).max(1_000),
    scope: z.array(z.string().min(1).max(500)).max(50),
    response_mode: operationalResponseMode,
  }).strict(),
}, async (input) => postCore("/task-reuse/check", input));

toolRegistry.register("taskcenter_task_reuse_decision_report", {
  title: "记录 TaskCenter 任务复用最终选择",
  description: "把 Advisor 建议、最终选择和 force_new_reason 写入独立 append-only 审计账本；不会修改任何任务状态或合同。",
  inputSchema: z.object({
    event_id: z.string().min(1).max(200),
    check_id: z.string().min(1).max(200),
    session_id: z.string().min(1).max(200),
    workspace: z.string().min(1).max(4_096),
    project_id: z.string().min(1).max(200),
    context_task_id: z.string().max(200).optional(),
    title: z.string().max(200).optional(),
    advisor_version: z.string().max(80).optional(),
    recommendation: taskReuseDecision,
    confidence: z.number().min(0).max(1),
    candidate_task_ids: z.array(z.string().min(1).max(200)).max(50),
    match_reasons: z.array(z.string().min(1).max(120)).max(50),
    final_decision: taskReuseDecision,
    selected_task_id: z.string().min(1).max(200).optional(),
    force_new_reason: z.string().min(1).max(1_000).optional(),
    occurred_at: z.string().datetime({ offset: true }),
    response_mode: operationalResponseMode,
  }).strict(),
}, async (input) => postCore("/task-reuse/decisions", input));

toolRegistry.register("taskcenter_task_reuse_decision_query", {
  title: "查询 TaskCenter 任务复用决策审计",
  description: "只读查询独立的任务复用决策记录，用于 advisory 试点评估。",
  inputSchema: z.object({
    workspace: z.string().max(4_096).optional(),
    project_id: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(500).optional(),
  }).strict(),
}, async ({ workspace, project_id, limit }) => {
  const params = new URLSearchParams();
  if (workspace) params.set("workspace", workspace);
  if (project_id) params.set("project_id", project_id);
  if (limit) params.set("limit", String(limit));
  return queryLocalEndpoint(`/task-reuse/decisions${params.size ? `?${params}` : ""}`);
});

toolRegistry.register("taskcenter_usage_report", {
  title: "查询 TaskCenter 用量报告",
  description: "读取有界用量摘要；支持 project(路径或项目 ID)、session、task、window 组合过滤。默认 summary_only=true、top_n=10、4KB 上限；fields 选择顶层字段，超限按 cursor 显式续读。",
  inputSchema: z.object({
    project: z.string().max(4096).optional(), session: z.string().max(200).optional(), task: z.string().max(200).optional(),
    window: z.enum(["5h", "24h", "7d", "lifetime"]).optional(), fields: z.array(z.string().max(100)).max(20).optional(),
    top_n: z.number().int().min(1).max(100).optional(), summary_only: z.boolean().optional(), cursor: z.string().max(200).optional(),
  }).strict(),
}, async (input) => queryEndpoint(`/usage-report?${new URLSearchParams(Object.entries(input).map(([key, value]) => [key, Array.isArray(value) ? value.join(",") : String(value)]))}`));

toolRegistry.register("taskcenter_response_continue", {
  title: "显式续读有界响应",
  description: "读取 MCP 响应 continuation_cursor 的下一片 JSON 文本；usage_report 的 cursor 应通过 usage_report 续读。游标五分钟过期。",
  inputSchema: z.object({ cursor: z.string().min(1).max(200) }).strict(),
}, async ({ cursor }) => {
  const page = boundedResponse(null, { cursor });
  return page.error === "CURSOR_EXPIRED" ? queryEndpoint(`/response-continue?cursor=${encodeURIComponent(cursor)}`) : result(page);
});

toolRegistry.register("taskcenter_task_prepare", {
  title: "准备或恢复当前目标",
  description: "按需读取绑定、契约、交接、预算及指导；截断用 taskcenter_response_continue。",
  inputSchema: z.object({ session_id: z.string().min(1).max(200) }).strict(),
}, async ({ session_id }) => queryEndpoint(`/task-prepare?session_id=${encodeURIComponent(session_id)}`));

if (sessionIdPattern.test(noticePilot)) {
  toolRegistry.register("taskcenter_session_notice_claim", {
    description: "领取本轮普通聊天提醒。仅 claimed=true 时在正常回复建议一次。",
    inputSchema: z.object({ key: z.string().uuid() }).strict(),
  }, async ({ key }, extra) => {
    const { sessionId } = resolveTrustedMcpSession(extra);
    if (sessionId !== noticePilot) return result({ claimed: false });
    return postLocal("/session-notice/claim", { session_id: sessionId, key, response_mode: "full" }, AbortSignal.timeout(500));
  });
}

for (const operation of ["prepare", "confirm"]) {
  toolRegistry.register(`taskcenter_session_switch_${operation}`, {
    description: operation === "prepare"
      ? "关闭且证据闭环、Git 干净后持久化完整恢复检查点并读回校验；准备不执行压缩或授权重绑。"
      : "由已配置的本机 App Server 适配器异步执行恢复预检、真实压缩和压缩后恢复。pending 不授权重绑；结束当前 Turn 后宿主才执行，后续调用可查询结果。无宿主或恢复失败则拒绝。",
    inputSchema: operation === "prepare"
      ? z.object({ task_id: z.string().min(1).max(200), next_task_id: z.string().min(1).max(200), next_goal: z.string().trim().min(1).max(1000), event_id: z.string().min(1).max(200) }).strict()
      : z.object({ switch_id: z.string().uuid() }).strict(),
  }, async (input, extra) => {
    const context = resolveTrustedMcpSession(extra);
    if (context.error) return result(context);
    return postLocal(`/session-switch/${operation}`, { ...input, session_id: context.sessionId, response_mode: "full" });
  });
}

toolRegistry.register("taskcenter_task_resume", {
  title: "接手或接续共享任务",
  description: "同工作区接续。填原归属；已释放任务须用新会话并填 expected_event_id。只转移执行权，不停止进程。",
  inputSchema: z.object({ session_id: z.string().min(1).max(200), task_id: z.string().min(1).max(200), expected_session_id: z.string().min(1).max(200), expected_event_id: z.string().min(1).max(200).optional(), event_id: z.string().max(200).optional() }).strict(),
}, async (input) => postCore("/task-resume", { ...input, response_mode: "full" }));

toolRegistry.register("taskcenter_session_lifecycle", {
  title: "查询 Codex Session 生命周期建议",
  description: "返回继续、建议换 Session 或要求先交接；建议不会强行中断，且新建 Codex Session 不等于新建 TaskCenter task。",
  inputSchema: z.object({ session_id: z.string().min(1).max(200).optional() }).strict(),
}, async ({ session_id }) => queryEndpoint(`/session-lifecycle${session_id ? `?session_id=${encodeURIComponent(session_id)}` : ""}`));

toolRegistry.register("taskcenter_governance_metrics", {
  title: "查询 TaskCenter 治理试点指标",
  description: "读取治理试点指标；支持汇总视图、字段选择及 workflow_profile/task_class/model 分组过滤。不用于绩效或门禁。",
  inputSchema: z.object({
    view: z.enum(TASK_ENUMS.responseModes).optional(),
    fields: z.array(z.string().min(1).max(80)).min(1).max(governanceMetricFields.length).optional(),
    group_by: z.enum(governanceGroupDimensions).optional(),
    group_key: z.string().min(1).max(120).optional(),
  }).strict(),
}, async (input) => input.fields?.some(field => !governanceMetricFieldSet.has(field))
  ? result({ error: "INVALID_FIELDS", allowed_fields: governanceMetricFields })
  : queryEndpoint("/governance-metrics", payload => projectGovernanceMetrics(payload, input)));

toolRegistry.register("taskcenter_session_status", {
  title: "查询 TaskCenter Session 状态",
  description: "查询当前 Session 是否已登记、执行器身份和任务数量。",
  inputSchema: z.object({ session_id: z.string().min(1).max(200) }).strict(),
}, async ({ session_id }) => {
  try {
    const response = await fetch(`${controlServerUrl}/session-status`);
    const payload = await readJson(response);
    return result({ sessions: (payload.sessions || []).filter((session) => session.sessionId === session_id) });
  } catch (e) {
    return result({ error: "TASKCENTER_UNAVAILABLE", message: `TaskCenter 控制服务不可用（${controlServerUrl}）。请先运行 npm run dev:live 启动 TaskCenter。`, detail: e.message });
  }
});

toolRegistry.register("taskcenter_session_gate_exemption_status", {
  title: "查询当前 Session 门禁豁免",
  description: "查询运行时绑定的当前 Codex Session 是否免除 active task 前置条件；不接受目标 Session 参数，也不修改白名单。",
  inputSchema: z.object({}).strict(),
}, async (_input, extra) => {
  const context = resolveTrustedMcpSession(extra);
  return context.sessionId
    ? postLocal("/gate-session-exemption/status", { session_id: context.sessionId, response_mode: "full" })
    : result(context);
});

toolRegistry.register("taskcenter_session_gate_exemption_set", {
  title: "切换当前 Session 门禁豁免",
  description: "仅为运行时绑定的当前已登记 Codex Session 加入或退出 active task 门禁豁免；不接受目标 Session 参数，不创建任务、不批量修改，命令安全检查仍然有效。",
  inputSchema: z.object({ enabled: z.boolean() }).strict(),
}, async ({ enabled }, extra) => {
  const context = resolveTrustedMcpSession(extra);
  return context.sessionId
    ? postLocal("/gate-session-exemption/set", { session_id: context.sessionId, enabled, response_mode: "full" })
    : result(context);
});

toolRegistry.register("taskcenter_scheduled_readonly_scan_exemption_status", {
  title: "查询 scheduled_readonly 扫描豁免",
  description: "查询当前 scheduled_readonly Session 是否已扩大到确定性项目只读扫描。session_id 必须是当前 Hook payload 中的真实 Session，Hook 会拒绝跨 Session 调用。",
  inputSchema: z.object({ session_id: z.string().uuid() }).strict(),
}, async ({ session_id: sessionId }) => postLocal("/scheduled-readonly-scan-exemption/status", { session_id: sessionId, response_mode: "full" }));

toolRegistry.register("taskcenter_scheduled_readonly_scan_exemption_set", {
  title: "切换 scheduled_readonly 扫描豁免",
  description: "仅为当前 Hook payload 绑定的 scheduled_readonly Session 开启或关闭确定性项目只读扫描；Hook 会拒绝跨 Session 调用，且不授予写入、网络、脚本、管道、复合命令或跨项目能力。",
  inputSchema: z.object({ session_id: z.string().uuid(), enabled: z.boolean() }).strict(),
}, async ({ session_id: sessionId, enabled }) => postLocal("/scheduled-readonly-scan-exemption/set", { session_id: sessionId, enabled, response_mode: "full" }));

async function report(type, input, lifecycle) {
  const { response_mode: responseModeValue = "summary", ...event } = input;
  try {
    const payload = await requestTaskEvent(type, event);
    if (payload.accepted && lifecycle) payload.session_lifecycle = lifecycle;
    return writeResult(payload, responseModeValue);
  } catch (e) {
    return result({ error: e.code || "TASKCENTER_REQUEST_FAILED", message: e.message });
  }
}

async function requestTaskEvent(type, event) {
  let response;
  try {
    response = await fetch(`${controlServerUrl}${event.session_id ? "/task-events" : "/core/task-events"}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-TaskCenter-Task": "mcp" },
      body: JSON.stringify({ type, ...event }),
    });
  } catch (error) {
    const unavailable = new Error(`TaskCenter 控制服务不可用（${controlServerUrl}）。请先运行 npm run dev:live 启动 TaskCenter。${error.message ? ` ${error.message}` : ""}`);
    unavailable.code = "TASKCENTER_UNAVAILABLE";
    throw unavailable;
  }
  return readJson(response);
}

// Preserve unpaged legacy full results; only explicit summary lists use existing server pages.
async function queryTasks({ task_id, session_id, view } = {}) {
  const params = new URLSearchParams();
  if (task_id) params.set("task_id", task_id);
  if (session_id) params.set("session_id", session_id);
  if (view === "summary") params.set("view", "summary");
  const paged = view === "summary" && !task_id && !session_id;
  if (paged) params.set("page_size", "500");
  const tasks = [];
  for (let page = 1; ; page++) {
    if (paged) params.set("page", String(page));
    let response;
    try {
      response = await fetch(`${controlServerUrl}/tasks${params.size ? `?${params}` : ""}`);
    } catch (cause) {
      const error = new Error(`TaskCenter 控制服务不可用（${controlServerUrl}）。`, { cause });
      error.code = "TASKCENTER_UNAVAILABLE";
      throw error;
    }
    const payload = await readJson(response);
    if (!Array.isArray(payload?.tasks)) throw new Error("TaskCenter 任务响应缺少 tasks 数组。");
    tasks.push(...payload.tasks);
    if (!paged || page >= payload.totalPages) break;
    if (!Number.isSafeInteger(payload.totalPages) || !payload.tasks.length) throw new Error("TaskCenter 任务分页响应无效。");
  }
  if (view !== "summary") return tasks;
  return summarizeTasks(tasks);
}

function summarizeTasks(tasks) {
  const fields = ["id", "sessionId", "title", "goal", "status", "currentStep", "nextAction", "blocker", "verificationStatus", "reviewStatus", "acceptanceStatus", "currentSubject", "contractRevision", "contractFingerprint", "updatedAt", "agent_guidance"];
  return tasks.map(task => ({
    ...Object.fromEntries(fields.filter(key => Object.hasOwn(task, key)).map(key => [key, task[key]])),
    completionReasons: task.completionReadiness?.reasons || [],
  }));
}

async function reportTaskProgress(input) {
  if (input.status !== "done_claimed") return report("task.report", input);
  try {
    const [task] = await queryTasks({ task_id: input.task_id });
    if (task?.contractVersion === "v2") {
      return result({
        error: "TASKCENTER_ATOMIC_CLOSE_REQUIRED",
        message: "v2 任务不能通过 taskcenter_task_report 声明完成；请调用 taskcenter_task_close 一次提交验收条件、验证证据并读取 completionReadiness。",
        task_id: task.id,
        completionReadiness: task.completionReadiness,
      });
    }
  } catch (error) {
    return result({ error: "TASKCENTER_REQUEST_FAILED", message: error.message });
  }
  return report("task.report", input);
}

async function postCore(path, input) {
  const { response_mode: responseModeValue = "summary", ...body } = input;
  try {
    const response = await fetch(`${controlServerUrl}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-TaskCenter-Task": "mcp" }, body: JSON.stringify(body) });
    return writeResult(await readJson(response), responseModeValue);
  } catch (e) {
    return result({ error: "TASKCENTER_REQUEST_FAILED", message: e.message, ...(e.code ? { code: e.code } : {}), ...(e.statusCode ? { http_status: e.statusCode } : {}), ...(e.requestId ? { request_id: e.requestId } : {}) });
  }
}

async function postLocal(path, input, signal) {
  const { response_mode: responseModeValue = "summary", ...body } = input;
  try {
    const response = await fetch(`${controlServerUrl}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-TaskCenter-Task": "mcp", "X-TaskCenter-MCP-Token": readLocalMcpToken() }, body: JSON.stringify(body), signal });
    return writeResult(await readJson(response), responseModeValue);
  } catch (e) {
    return result({ error: "TASKCENTER_REQUEST_FAILED", message: e.message, ...(e.code ? { code: e.code } : {}), ...(e.statusCode ? { http_status: e.statusCode } : {}), ...(e.requestId ? { request_id: e.requestId } : {}) });
  }
}

function readLocalMcpToken() {
  try {
    return readFileSync(localMcpTokenPath, "utf8").trim();
  } catch {
    return "";
  }
}

async function postAcceptance(input) {
  const { response_mode: responseModeValue = "summary", ...body } = input;
  if (!acceptanceToken) return result({ error: "TASKCENTER_ACCEPTANCE_UNAVAILABLE", message: "当前 MCP 进程未配置独立验收凭据。" });
  try {
    const response = await fetch(`${controlServerUrl}/task-acceptance-report`, { method: "POST", headers: { "Content-Type": "application/json", "X-TaskCenter-Acceptance-Token": acceptanceToken }, body: JSON.stringify(body) });
    return writeResult(await readJson(response), responseModeValue);
  } catch (e) {
    return result({ error: "TASKCENTER_REQUEST_FAILED", message: e.message, ...(e.code ? { code: e.code } : {}), ...(e.statusCode ? { http_status: e.statusCode } : {}), ...(e.requestId ? { request_id: e.requestId } : {}) });
  }
}

function writeResult(payload, responseModeValue) {
  const followUp = evidenceFollowUp(payload?.task);
  if (followUp) payload = { ...payload, follow_up: followUp };
  if (responseModeValue === "full" || payload?.error) return result(payload);
  return result(compactResult(payload));
}

function compactResult(payload) {
  const task = payload?.task || {};
  const readiness = task.completionReadiness || payload?.completionReadiness || {};
  const missing = [
    ...(readiness.missingRequirements || []),
    ...(readiness.failedRequirements || []),
    ...(readiness.staleEvidence || []),
    ...(readiness.unresolvedFindings || []),
  ];
  const compact = {
    accepted: Boolean(payload?.accepted),
    task_id: task.id || payload?.task_id || payload?.taskId || "",
    status: task.status || payload?.status || "",
    contract_revision: task.contractRevision || payload?.contractRevision || null,
    verification_status: task.verificationStatus || readiness.verificationStatus || "not_required",
    review_status: task.reviewStatus || readiness.reviewStatus || "not_required",
    missing_count: missing.length || [...new Set(readiness.reasons || [])].length,
    completion_claim_allowed: readiness.completionClaim?.allowed === true,
  };
  const followUp = evidenceFollowUp(task);
  if (followUp) compact.follow_up = followUp;
  if (payload?.session_lifecycle) compact.session_lifecycle = payload.session_lifecycle;
  if (payload?.agent_guidance) compact.agent_guidance = payload.agent_guidance;
  if (task.sessionReleased) compact.session_released = true;
  if (payload?.route) compact.route = payload.route;
  // 通知属于账本写入后的可补偿副作用；摘要回包也必须让调用方看见失败警告。
  if (Array.isArray(payload?.warnings) && payload.warnings.length) compact.warnings = payload.warnings;
  return compact;
}

function projectTaskQueryFields(view, fields, records) {
  return view.map((task, index) => {
    const record = records[index];
    const result = { scope: null, workspacePolicy: null };
    for (const key of fields) {
      if (Object.hasOwn(task, key)) result[key] = task[key];
    }
    // A compact view must not erase identity, permissions or recovery state.
    for (const key of taskQueryRequiredFields) {
      if (Object.hasOwn(record, key)) result[key] = record[key];
      else if (Object.hasOwn(task, key)) result[key] = task[key];
    }
    return result;
  });
}

function projectGovernanceMetrics(payload, { view, fields, group_by, group_key }) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || payload.error) return payload;
  let projected = payload;
  if (view === "summary") {
    const reviews = Object.fromEntries(Object.entries(payload.reviews || {}).filter(([key]) => !["taskSummaries", "longTailTasks"].includes(key)));
    const comparisons = Object.fromEntries(Object.entries(payload.comparisons || {}).filter(([key]) => key !== "cohorts"));
    projected = {
      ...projected,
      ...(payload.reviews ? { reviews } : {}),
      ...(payload.comparisons ? { comparisons } : {}),
    };
  }
  if (group_by || group_key) {
    const dimensions = group_by ? [group_by] : Object.keys(projected.groups || {});
    const groups = Object.fromEntries(dimensions.map(dimension => [dimension,
      (projected.groups?.[dimension] || []).filter(entry => !group_key || entry?.key === group_key)]));
    projected = { ...projected, groups };
  }
  if (fields) {
    const selected = new Set(["schemaVersion", "snapshotStatus", ...fields]);
    projected = Object.fromEntries([...selected].filter(key => Object.hasOwn(projected, key)).map(key => [key, projected[key]]));
  }
  return projected;
}

async function queryEndpoint(path, transform = payload => payload) {
  try {
    const response = await fetch(`${controlServerUrl}${path}`);
    return result(transform(await readJson(response)));
  } catch (e) {
    return result({ error: "TASKCENTER_REQUEST_FAILED", message: e.message, ...(e.code ? { code: e.code } : {}), ...(e.statusCode ? { http_status: e.statusCode } : {}), ...(e.requestId ? { request_id: e.requestId } : {}) });
  }
}

async function queryLocalEndpoint(path) {
  try {
    const response = await fetch(`${controlServerUrl}${path}`, {
      headers: {
        "Content-Type": "application/json",
        "X-TaskCenter-Task": "mcp",
        "X-TaskCenter-MCP-Token": readLocalMcpToken(),
      },
    });
    return result(await readJson(response));
  } catch (e) {
    return result({ error: "TASKCENTER_REQUEST_FAILED", message: e.message, ...(e.code ? { code: e.code } : {}), ...(e.statusCode ? { http_status: e.statusCode } : {}), ...(e.requestId ? { request_id: e.requestId } : {}) });
  }
}

async function queryText(path) {
  try {
    const response = await fetch(`${controlServerUrl}${path}`);
    if (!response.ok) throw new Error(`TaskCenter 请求失败（${response.status}）。`);
    const text = await response.text();
    return Buffer.byteLength(text) <= 4096 ? { content: [{ type: "text", text }] } : result({ format: "text", text });
  } catch (e) {
    return result({ error: "TASKCENTER_REQUEST_FAILED", message: e.message, ...(e.code ? { code: e.code } : {}), ...(e.statusCode ? { http_status: e.statusCode } : {}), ...(e.requestId ? { request_id: e.requestId } : {}) });
  }
}

async function readJson(response) {
  const payload = await response.json().catch(() => ({ error: "TaskCenter 返回了无效 JSON。" }));
  if (!response.ok) throw Object.assign(new Error(payload.error || `TaskCenter 请求失败（${response.status}）。`), { statusCode: response.status, code: payload.code, requestId: payload.request_id });
  return payload;
}

function result(payload, options) {
  if (payload?.error && !payload.assessment) payload = { ...payload, accepted: false,
    assessment: evaluateGateDenials([], { category: classifyGateDenial({ message: `${payload.error} ${payload.message || ""} ${payload.code || ""}` }) }),
  };
  return { content: [{ type: "text", text: JSON.stringify(boundedResponse(payload, options)) }] };
}

toolRegistry.install();
await server.connect(new StdioServerTransport());
