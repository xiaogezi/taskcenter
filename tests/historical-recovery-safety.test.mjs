import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
