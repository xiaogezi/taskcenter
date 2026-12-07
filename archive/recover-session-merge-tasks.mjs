import { constants, closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { join, resolve, sep } from "node:path";

// Historical one-off repair. Require an explicit, external data copy; never default to repo data.
if (process.env.TASKCENTER_ALLOW_HISTORICAL_RECOVERY !== "1" || process.argv[2] !== "--confirm-historical-recovery") {
  throw new Error("历史恢复脚本默认禁用；必须显式授权并传入 --confirm-historical-recovery。");
}

function assertRegularFile(path, { required = false, rejectHardLinks = false } = {}) {
  let info;
  try { info = lstatSync(path); }
  catch (error) {
    if (error.code === "ENOENT" && !required) return false;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`历史恢复文件不能是符号链接或非普通文件：${path}`);
  }
  if (rejectHardLinks && info.nlink > 1) {
    throw new Error(`历史恢复日志不能是硬链接：${path}`);
  }
  return true;
}

function assertPathMissing(path) {
  try {
    lstatSync(path);
    throw new Error(`历史恢复临时文件已存在，拒绝覆盖：${path}`);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
}

function appendRegularFile(path, content) {
  assertRegularFile(path, { rejectHardLinks: true });
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW || 0);
  const descriptor = openSync(path, flags, 0o600);
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.nlink > 1) {
      throw new Error(`历史恢复日志不是独立普通文件：${path}`);
    }
    writeSync(descriptor, content, null, "utf8");
  } finally {
    closeSync(descriptor);
  }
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
const ledgerPath = join(dataDir, "task-ledger.json");
const mergesPath = join(dataDir, "session-merges.json");
const eventsPath = join(dataDir, "task-events.jsonl");
const reconcilePath = join(dataDir, "task-reconcile.jsonl");
const temporaryPath = `${ledgerPath}.tmp`;
assertRegularFile(ledgerPath, { required: true });
assertRegularFile(mergesPath, { required: true });
assertRegularFile(eventsPath);
assertRegularFile(reconcilePath, { rejectHardLinks: true });
assertPathMissing(temporaryPath);
const merges = JSON.parse(readFileSync(mergesPath, "utf8"));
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
writeFileSync(temporaryPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
renameSync(temporaryPath, ledgerPath);
appendRegularFile(reconcilePath, `${JSON.stringify({
  type: "task.reconcile.recovery",
  recoveredAt: new Date().toISOString(),
  reason: "Session 别名归并前的 reconcile 误隐藏，依据原始事件恢复",
  tasks: recovered,
})}\n`);
console.log(JSON.stringify({ recovered: recovered.length, tasks: recovered }, null, 2));
