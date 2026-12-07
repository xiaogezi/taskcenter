import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repositoryRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));
const script = join(repositoryRoot, "archive", "recover-session-merge-tasks.mjs");

function run({ allow = "1", root = "", confirm = true } = {}) {
  return spawnSync(process.execPath, [
    script,
    ...(confirm ? ["--confirm-historical-recovery"] : []),
  ], {
    encoding: "utf8",
    env: {
      ...process.env,
      TASKCENTER_ALLOW_HISTORICAL_RECOVERY: allow,
      TASKCENTER_HISTORICAL_RECOVERY_ROOT: root,
    },
  });
}

test("historical recovery is disabled without explicit opt-in", () => {
  const result = run({ allow: "", confirm: false });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /默认禁用/);
});

test("historical recovery refuses to target the active repository", () => {
  const result = run({ root: repositoryRoot });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /不能位于当前 TaskCenter 仓库内/);
});

test("historical recovery rejects a data symlink back into the active repository", (t) => {
  const root = mkdtempSync(join(tmpdir(), "taskcenter-historical-link-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  symlinkSync(repositoryRoot, join(root, "data"), process.platform === "win32" ? "junction" : "dir");

  const result = run({ root });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /不能指向当前 TaskCenter 仓库/);
});

test("historical recovery requires an explicit external data copy", (t) => {
  const result = run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /必须设置 TASKCENTER_HISTORICAL_RECOVERY_ROOT/);

  const root = mkdtempSync(join(tmpdir(), "taskcenter-historical-copy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, "data");
  mkdirSync(data);
  writeFileSync(join(data, "task-ledger.json"), "[]\n");
  writeFileSync(join(data, "session-merges.json"), JSON.stringify({ aliases: [], canonicalSessionId: "canonical" }));

  const safe = run({ root });
  assert.equal(safe.status, 0, safe.stderr);
  assert.deepEqual(JSON.parse(safe.stdout), { recovered: 0 });
  assert.equal(readFileSync(join(data, "task-ledger.json"), "utf8"), "[]\n");
});

for (const target of ["task-ledger.json", "session-merges.json", "task-events.jsonl", "task-reconcile.jsonl", "task-ledger.json.tmp"]) {
  test(`historical recovery rejects a symlinked ${target}`, (t) => {
    const root = mkdtempSync(join(tmpdir(), "taskcenter-historical-file-link-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const data = join(root, "data");
    mkdirSync(data);
    const sentinel = join(root, "sentinel.txt");
    writeFileSync(sentinel, "sentinel\\n");
    const ledger = join(data, "task-ledger.json");
    const merges = join(data, "session-merges.json");
    writeFileSync(ledger, JSON.stringify([{ id: "task-1", sessionId: "old", status: "removed" }]));
    writeFileSync(merges, JSON.stringify({ aliases: ["old"], canonicalSessionId: "canonical" }));
    writeFileSync(join(data, "task-events.jsonl"), "");
    writeFileSync(join(data, "task-reconcile.jsonl"), "");
    const targetPath = target === "task-ledger.json.tmp" ? `${ledger}.tmp` : join(data, target);
    if (target !== "task-ledger.json.tmp") unlinkSync(targetPath);
    symlinkSync(sentinel, targetPath);

    const result = run({ root });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /符号链接|硬链接|临时文件已存在/);
    assert.equal(readFileSync(sentinel, "utf8"), "sentinel\\n");
  });
}

test("historical recovery updates only the external copy and appends its audit record", (t) => {
  const root = mkdtempSync(join(tmpdir(), "taskcenter-historical-success-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, "data");
  mkdirSync(data);
  const ledgerPath = join(data, "task-ledger.json");
  writeFileSync(ledgerPath, JSON.stringify([{ id: "task-1", sessionId: "old", status: "removed", updatedAt: "2026-01-01T00:00:00.000Z" }]));
  writeFileSync(join(data, "session-merges.json"), JSON.stringify({ aliases: ["old"], canonicalSessionId: "canonical" }));
  writeFileSync(join(data, "task-events.jsonl"), JSON.stringify({ task_id: "task-1", event_id: "event-1", status: "in_progress", created_at: "2026-01-02T00:00:00.000Z" }) + String.fromCharCode(10));

  const result = run({ root });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).recovered, 1);
  const [task] = JSON.parse(readFileSync(ledgerPath, "utf8"));
  assert.equal(task.sessionId, "canonical");
  assert.equal(task.status, "in_progress");
  assert.equal(task.lastEventId, "event-1");
  const [audit] = readFileSync(join(data, "task-reconcile.jsonl"), "utf8").trim().split(String.fromCharCode(10)).map(JSON.parse);
  assert.equal(audit.type, "task.reconcile.recovery");
  assert.equal(audit.tasks[0].id, "task-1");
});

test("historical recovery rejects a hard-linked reconcile log", (t) => {
  const root = mkdtempSync(join(tmpdir(), "taskcenter-historical-hardlink-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, "data");
  mkdirSync(data);
  writeFileSync(join(data, "task-ledger.json"), JSON.stringify([{ id: "task-1", sessionId: "old", status: "removed" }]));
  writeFileSync(join(data, "session-merges.json"), JSON.stringify({ aliases: ["old"], canonicalSessionId: "canonical" }));
  const sentinel = join(root, "sentinel.txt");
  writeFileSync(sentinel, "sentinel\\n");
  linkSync(sentinel, join(data, "task-reconcile.jsonl"));

  const result = run({ root });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /硬链接/);
  assert.equal(readFileSync(sentinel, "utf8"), "sentinel\\n");
});
