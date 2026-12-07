import { appendFileSync, existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";

// Historical one-off repair. Require an explicit, external data copy; never default to repo data.
if (process.env.TASKCENTER_ALLOW_HISTORICAL_RECOVERY !== "1" || process.argv[2] !== "--confirm-historical-recovery") {
  throw new Error("历史恢复脚本默认禁用；必须显式授权并传入 --confirm-historical-recovery。");
}

const repositoryRoot = realpathSync(resolve(import.meta.dirname, ".."));
const recoveryRootInput = process.env.TASKCENTER_HISTORICAL_RECOVERY_ROOT?.trim();
if (!recoveryRootInput || !existsSync(recoveryRootInput)) {
  throw new Error("必须设置 TASKCENTER_HISTORICAL_RECOVERY_ROOT，指向独立的历史数据副本目录。");
}
const root = realpathSync(resolve(recoveryRootInput));
if (root === repositoryRoot || root.startsWith(`${repositoryRoot}${sep}`)) {
  throw new Error("历史恢复目标不能位于当前 TaskCenter 仓库内。");
}
const dataDir = join(root, "data");
if (!existsSync(dataDir)) throw new Error("历史恢复目标缺少 data 目录。");
const realDataDir = realpathSync(dataDir);
if (realDataDir === repositoryRoot || realDataDir.startsWith(`${repositoryRoot}${sep}`)) {
  throw new Error("历史恢复 data 目录不能指向当前 TaskCenter 仓库。");
}
if (!existsSync(join(dataDir, "task-ledger.json")) || !existsSync(join(dataDir, "session-merges.json"))) {
  throw new Error("历史恢复目标必须包含 task-ledger.json 和 session-merges.json。");
}
const ledgerPath = join(dataDir, "task-ledger.json");
const eventsPath = join(dataDir, "task-events.jsonl");
const reconcilePath = join(dataDir, "task-reconcile.jsonl");
const merges = JSON.parse(readFileSync(join(dataDir, "session-merges.json"), "utf8"));
const aliases = new Map((merges.aliases || []).map((id) => [id, merges.canonicalSessionId]));
const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
const events = existsSync(eventsPath)
  ? readFileSync(eventsPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
  : [];

const recovered = [];
const next = ledger.map((task) => {
  const canonical = aliases.get(task.sessionId);
  if (!canonical || task.status !== "removed") return task;
  const prior = events.filter((event) => event.task_id === task.id && !String(event.event_id).startsWith("cleanup-")).at(-1);
  recovered.push({ id: task.id, from: task.sessionId, to: canonical, restoredEventId: prior?.event_id || null });
  return {
    ...task,
    sessionId: canonical,
    status: prior?.status || "done_claimed",
    updatedAt: prior?.created_at || task.updatedAt,
    lastEventId: prior?.event_id || task.lastEventId,
  };
});

if (!recovered.length) {
  console.log(JSON.stringify({ recovered: 0 }));
  process.exit(0);
}

const temporaryPath = `${ledgerPath}.tmp`;
writeFileSync(temporaryPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
renameSync(temporaryPath, ledgerPath);
appendFileSync(reconcilePath, `${JSON.stringify({
  type: "task.reconcile.recovery",
  recoveredAt: new Date().toISOString(),
  reason: "Session 别名归并前的 reconcile 误隐藏，依据原始事件恢复",
  tasks: recovered,
})}\n`, { mode: 0o600 });
console.log(JSON.stringify({ recovered: recovered.length, tasks: recovered }, null, 2));
