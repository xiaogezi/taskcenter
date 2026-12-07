const freeze = values => Object.freeze(values);

// Canonical values shared by task persistence, MCP input validation and phase timing.
// Keep API validation (Zod) separate from historical-data normalization (Sets).
export const TASK_ENUMS = Object.freeze({
  workflowProfiles: freeze(["fast", "standard", "strict"]),
  reviewPolicies: freeze(["not_required", "recommended", "required"]),
  executionEnvironments: freeze(["local", "worktree", "ci", "remote", "other"]),
  verificationKinds: freeze(["test", "build", "lint", "static_check", "device", "manual", "security", "performance", "other"]),
  requirementStatuses: freeze(["pending", "passed", "failed", "not_applicable"]),
  claimStatuses: freeze(["passed", "failed", "skipped"]),
  reviewVerdicts: freeze(["approved", "changes_requested", "rejected"]),
  reviewContractVersions: freeze(["legacy", "v2", "v3"]),
  specVerdicts: freeze(["compliant", "issues_found", "not_evaluated"]),
  qualityVerdicts: freeze(["approved", "needs_fixes", "not_evaluated"]),
  reviewScopes: freeze(["full", "incremental"]),
  reviewCyclePhases: freeze(["pending_review", "reviewing", "fixing", "verifying", "completed"]),
  reviewCycleOutcomes: freeze(["pending", "changes_requested", "approved", "rejected", "cancelled"]),
  findingSeverities: freeze(["p0", "p1", "p2", "p3", "unknown"]),
  findingValidities: freeze(["valid", "duplicate", "false_positive", "unknown"]),
  findingStatuses: freeze(["resolved", "unresolved"]),
  freshVerificationStatuses: freeze(["passed", "failed", "not_run"]),
  subjectTypes: freeze(["git_commit", "git_worktree_snapshot", "pull_request_head", "artifact", "document_version", "external", "none"]),
  actorTypes: freeze(["human", "agent", "ci", "review_platform", "task_platform", "other"]),
  acceptanceSources: freeze(["human", "pull_request", "ci", "task_platform", "context_agent", "manual", "other"]),
  taskPhases: freeze(["planning", "implementing", "verifying", "reviewing", "reworking", "waiting_external"]),
  phaseTransitions: freeze(["started", "paused", "resumed", "finished"]),
  activitySources: freeze(["agent", "review_cycle", "build_wait", "external_wait", "other"]),
  responseModes: freeze(["summary", "full"]),
});
