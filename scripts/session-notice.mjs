import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { occupiesSession } from "../lib/task-workspace.mjs";
import { readSessionMetadata } from "./harnesses/codex-session.mjs";
import { readCurrentSessionBudget, readPreparationBudget } from "./request-budget.mjs";
import { sessionIdPattern } from "./session-allowlist.mjs";
import { loadSessionRegistry, loadVisibleSessionTasks } from "./task-ledger.mjs";

const policyVersion = 1;
const offerTtlMs = 120_000;
export const sessionNoticeDeadlineMs = 500;

export function noticeTaskBinding(tasks) {
  const eligible = tasks.filter(task => task.status !== "cancelled" && !task.supersededBy);
  const active = eligible.find(occupiesSession);
  const task = active || eligible.toSorted((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
  return { task, active: Boolean(active), multiple: new Set(eligible.map(item => item.id)).size >= 2 };
}

function checkedRollout(sessionId, workspace, transcript, sessionsRoot) {
  if (!isAbsolute(transcript) || !basename(transcript).endsWith(`-${sessionId}.jsonl`)) return null;
  const path = realpathSync(transcript);
  const fromRoot = relative(realpathSync(sessionsRoot), path);
  if (!fromRoot || fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) return null;
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1) return null;
  const meta = readSessionMetadata(sessionId, path);
  if (meta?.thread_source !== "user" || meta.source !== "vscode" || meta.originator !== "Codex Desktop" || meta.cwd !== workspace) return null;
  return path;
}

function noticeLabel(value) {
  return [...String(value || "").replace(/[\p{C}\s]+/gu, " ").trim()].slice(0, 28).join("");
}

function recentSessionTitle(sessionId, sessionsRoot) {
  const indexPath = join(dirname(sessionsRoot), "session_index.jsonl");
  let descriptor;
  try {
    if (!lstatSync(indexPath).isFile()) return "";
    descriptor = openSync(indexPath, "r");
    const { size } = fstatSync(descriptor);
    const end = Buffer.alloc(Math.min(size, 64 * 1024));
    const offset = size - end.length;
    const length = readSync(descriptor, end, 0, end.length, offset);
    const lines = end.subarray(0, length).toString("utf8").split("\n").slice(offset ? 1 : 0);
    for (const line of lines.reverse()) {
      if (!line.includes(sessionId)) continue;
      try {
        const row = JSON.parse(line);
        if (row.id === sessionId && typeof row.thread_name === "string") return noticeLabel(row.thread_name);
      } catch { /* An index append may still be in progress. */ }
    }
  } catch { /* Title metadata is optional. */ }
  finally { if (descriptor !== undefined) closeSync(descriptor); }
  return "";
}

function pendingAction(task) {
  if (task.reviewStatus === "changes_requested" || task.reviewStatus === "in_progress") return "review_pending";
  if (task.status === "blocked") return "resolve_blocker";
  if (occupiesSession(task)) return "resume_execution";
  return task.acceptanceStatus === "accepted" ? null : "verify_acceptance";
}

export function createSessionNotice({ pilotSession, sessionsRoot, databasePath, observe = () => {} }) {
  // Only the one explicitly selected Desktop session can have an offer per kind.
  const offers = new Map();
  let db;

  function database() {
    if (db) return db;
    mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
    closeSync(openSync(databasePath, "a", 0o600));
    const connection = new DatabaseSync(databasePath);
    connection.exec(`CREATE TABLE IF NOT EXISTS session_notice_claims (
      session_id TEXT NOT NULL, task_id TEXT NOT NULL, kind TEXT NOT NULL,
      policy_version INTEGER NOT NULL, claimed_at TEXT NOT NULL,
      PRIMARY KEY (session_id, task_id, kind, policy_version)
    ) STRICT`);
    db = connection;
    return db;
  }

  function rollout(sessionId, workspace, transcript) {
    if (!sessionIdPattern.test(sessionId) || sessionId !== pilotSession) return null;
    const entry = loadSessionRegistry()[sessionId];
    if (entry?.agent !== "codex" || entry.scheduledReadonly || entry.workspace !== workspace) return null;
    return checkedRollout(sessionId, workspace, transcript, sessionsRoot);
  }

  const binding = sessionId => noticeTaskBinding(loadVisibleSessionTasks(sessionId, { exact: true }));

  function offer(sessionId, taskId, kind, reason, active, workspace, path) {
    const priorClaim = (db || existsSync(databasePath)) && database().prepare(
      "SELECT 1 FROM session_notice_claims WHERE session_id=? AND task_id=? AND kind=? AND policy_version=?"
    ).get(sessionId, taskId, kind, policyVersion);
    if (priorClaim) {
      observe("duplicate", kind);
      return null;
    }
    const prior = offers.get(kind);
    const now = Date.now();
    const key = prior?.taskId === taskId && prior.active === active && prior.expiresAt > now ? prior.key : randomUUID();
    offers.set(kind, { key, sessionId, taskId, active, workspace, path, expiresAt: now + offerTtlMs });
    observe("candidate", kind);
    return { kind, reason, key };
  }

  return {
    async prepare(sessionId, workspace, transcript, responseOpen) {
      const empty = { session_id: sessionId, candidate: null };
      try {
        const path = rollout(sessionId, workspace, transcript);
        if (!path) return empty;
        const before = binding(sessionId);
        if (!before.task) return empty;
        let handoffReason;
        if (before.active) {
          const { budget, timedOut } = await readPreparationBudget(before.task,
            () => readCurrentSessionBudget(sessionId, sessionsRoot, path, before.task), 300);
          if (timedOut) {
            observe("query_timeout");
            return empty;
          }
          handoffReason = budget.recommendation_reasons[0];
        }
        if (!responseOpen()) return empty;
        const { task, active, multiple } = binding(sessionId);
        if (task?.id !== before.task.id || active !== before.active) return empty;
        const candidates = [
          handoffReason && offer(sessionId, task.id, "handoff", handoffReason, active, workspace, path),
          multiple && offer(sessionId, task.id, "next_goal", "multiple_task_ids", active, workspace, path),
        ].filter(Boolean);
        if (!candidates.length) return empty;
        const title = recentSessionTitle(sessionId, sessionsRoot);
        return {
          session_id: sessionId, notice_version: policyVersion, task_id: task.id,
          task_title: noticeLabel(task.title || task.goal) || noticeLabel(task.id),
          ...(title ? { session_title: title } : {}), task_status: task.status, pending_action: pendingAction(task),
          candidate: candidates[0], ...(candidates[1] ? { fallback: candidates[1] } : {}),
        };
      } catch {
        observe("query_failed");
        return empty;
      }
    },

    async claim(sessionId, key, responseOpen) {
      try {
        for (const [kind, issued] of offers) {
          if (issued.key !== key || issued.sessionId !== sessionId || issued.expiresAt <= Date.now()) continue;
          const path = rollout(sessionId, issued.workspace, issued.path);
          if (!path) break;
          if (kind === "handoff") {
            const before = binding(sessionId);
            if (!before.active || before.task?.id !== issued.taskId) break;
            const { budget } = await readPreparationBudget(before.task,
              () => readCurrentSessionBudget(sessionId, sessionsRoot, path, before.task), 300);
            if (!budget.handoff_recommended) break;
          }
          if (issued.expiresAt <= Date.now() || !responseOpen()) break;
          const { task, active, multiple } = binding(sessionId);
          if (task?.id !== issued.taskId || active !== issued.active || (kind === "next_goal" ? !multiple : !active)) break;
          const { changes } = database().prepare(
            "INSERT INTO session_notice_claims VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING"
          ).run(sessionId, task.id, kind, policyVersion, new Date().toISOString());
          observe(changes === 1 ? "claimed" : "duplicate", kind);
          return { claimed: changes === 1 };
        }
      } catch {
        observe("claim_failed");
      }
      return { claimed: false };
    },
  };
}
