import "./helpers/isolate-runtime.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const policy = { auto_accept_ready: true, ended_session_threshold_ms: 300000,
  auto_archive_missing_session: true, missing_session_archive_ms: 3600000,
  auto_archive_stale_inactive: true, stale_inactive_archive_ms: 604800000 };
const headers = { "content-type": "application/json", origin: "http://localhost:3000", "x-taskcenter-action": "delegate" };

test("策略 API 持久读写、拒绝非法值且只允许本地人工操作", async t => {
  const dir = await mkdtemp(join(tmpdir(), "taskcenter-policy-api-"));
  const policyPath = join(dir, "policy.json");
  await writeFile(policyPath, JSON.stringify(policy));
  await mkdir(join(dir, "sessions"));
  const env = { ...process.env, TASKCENTER_CONTROL_PORT: "0", TASKCENTER_ACCEPTANCE_POLICY_PATH: policyPath,
    TASKCENTER_SESSIONS_ROOT: join(dir, "sessions"), CODEX_HOME: dir };
  for (const name of ["TASK_EVENTS", "TASK_LEDGER", "TASK_EVENT_IDS", "SESSION_REGISTRY", "SESSION_MERGES", "TASK_RECONCILE", "DASHBOARD", "DISPATCHES", "OVERRIDES", "INBOX_DECISIONS", "SESSION_SELECTION", "GATE_SESSION_ALLOWLIST", "CONTEXT_TASK_MAP", "CONTEXT_AUDIT", "AI_ACTIVITY"])
    env[`TASKCENTER_${name}_PATH`] = join(dir, name.toLowerCase() + ".json");
  const child = spawn(process.execPath, ["scripts/control-server.mjs"], { cwd: new URL("../", import.meta.url), env, stdio: ["ignore", "pipe", "pipe"] });
  t.after(async () => { if (child.exitCode === null) { const stopped = once(child, "exit"); child.kill("SIGTERM"); await stopped; } await rm(dir, { recursive: true, force: true }); });
  let output = "";
  child.stderr.on("data", chunk => { output += chunk; });
  const base = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("策略 API 服务启动超时")), 10000);
    child.once("exit", code => { clearTimeout(timer); reject(new Error(`服务退出 ${code}: ${output}`)); });
    child.stdout.on("data", chunk => { const match = String(chunk).match(/listening on (http:\/\/[^ ]+)\./); if (match) { clearTimeout(timer); resolve(match[1]); } });
  });
  assert.deepEqual(await (await fetch(`${base}/acceptance-policy`)).json(), policy);
  const post = (body, requestHeaders = headers) => fetch(`${base}/acceptance-policy`, { method: "POST", headers: requestHeaders, body: JSON.stringify(body) });
  for (const requestHeaders of [{ "content-type": "application/json" }, { ...headers, origin: "https://external.example" }, { ...headers, "x-taskcenter-action": "" }]) assert.equal((await post(policy, requestHeaders)).status, 403);
  assert.equal((await post(policy, { ...headers, "content-type": "text/plain" })).status, 415);
  const before = await readFile(policyPath, "utf8");
  for (const invalid of [null, [], {}, { ...policy, extra: true }, ...Object.keys(policy).flatMap(key =>
    typeof policy[key] === "boolean" ? [{ ...policy, [key]: "true" }, { ...policy, [key]: 1 }] :
      [-1, 0.5, null, "300000", Number.MAX_SAFE_INTEGER + 1].map(value => ({ ...policy, [key]: value })))]) {
    assert.equal((await post(invalid)).status, 400, JSON.stringify(invalid));
    assert.equal(await readFile(policyPath, "utf8"), before, "拒绝参数后不得修改配置");
  }
  const changed = { auto_accept_ready: false, ended_session_threshold_ms: 0,
    auto_archive_missing_session: false, missing_session_archive_ms: 900000,
    auto_archive_stale_inactive: false, stale_inactive_archive_ms: 172800000 };
  const response = await post(changed);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), changed);
  assert.deepEqual(JSON.parse(await readFile(policyPath, "utf8")), changed);
  assert.deepEqual(await (await fetch(`${base}/acceptance-policy`)).json(), changed);
  assert.ok(!(await readdir(dir)).includes("policy.json.tmp"), "原子替换完成后不遗留临时文件");
});
