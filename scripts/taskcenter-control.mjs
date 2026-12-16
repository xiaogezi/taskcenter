#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appendReleaseEvent, loadReleaseEvents, summarizeReleaseEvents } from "./release-history.mjs";
import { pruneReleases } from "./release-retention.mjs";
import { installReleaseDependencies, runDependencyInstall, verifyReleaseBudget } from "./release-dependencies.mjs";
import { verifyProduction } from "./verify-production.mjs";
import { buildReleaseEnvironment, pendingRelease, publishRelease, resolveManagedProcessState, resolveStartupRelease, resolveStopTarget } from "./release-runtime.mjs";
import { readServicePaths } from "./service-paths.mjs";
import { resolveSpawnCommand } from "./platform-command.mjs";
import { isProcessTreeAlive, terminateProcessTree } from "./process-tree.mjs";
import { assertExpectedServiceIdentity, clearExitedOwnedCandidate, restoreOwnedCandidate, cutoverWithRollback, deploymentFailureDetails, verifyBeforeServiceCutover, verifyOriginalServiceWithRetries } from "./service-deployment-policy.mjs";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const { runtimeDir, logDir, contextRoot } = readServicePaths(projectRoot);
const statePath = resolve(runtimeDir, "web-state.json");
const heartbeatPath = resolve(runtimeDir, "web-heartbeat.json");
const stopPath = resolve(runtimeDir, "web-stop.json");
const lockDir = resolve(runtimeDir, "launcher.lock");
const logPath = resolve(logDir, "web.log");
const releasesDir = resolve(projectRoot, ".local/releases");
const candidatesDir = resolve(projectRoot, ".local/candidates");
const activeReleasePath = resolve(runtimeDir, "active-release.json");
const releaseHistoryPath = resolve(projectRoot, ".local/release-events.jsonl");
const dashboardUrl = process.env.TASKCENTER_DASHBOARD_URL || `http://localhost:${process.env.TASKCENTER_WEB_PORT || 3000}`;
const healthUrl = process.env.TASKCENTER_HEALTH_URL || `http://127.0.0.1:${process.env.TASKCENTER_CONTROL_PORT || 3001}/health`;
const dashboardPort = portOf(dashboardUrl);
const controlPort = portOf(healthUrl);
const action = process.argv[2] || "status";
const disruptionOverride = process.env.TASKCENTER_ALLOW_SERVICE_DISRUPTION === "1";

try {
  if (action === "status" && process.argv[3] === "--json") {
    const [control, web] = await Promise.all([fetchOk(healthUrl), fetchOk(dashboardUrl)]);
    const owner = readManagedProcess();
    console.log(JSON.stringify({ control, web, managed: Boolean(owner), pid: owner?.pid ?? null }));
  } else {
    mkdirSync(runtimeDir, { recursive: true });
    mkdirSync(logDir, { recursive: true });
    await withLock(async () => {
      if (action === "start") await startService();
      else if (action === "stop") await stopService();
      else if (action === "restart") {
        await requireDisruptionAuthorization("restart");
        await stopService({ allowMissing: true });
        await sleep(500);
        await startService();
      } else if (action === "deploy") await deployService();
      else if (action === "prune") await cleanupReleases({ dryRun: process.argv.includes("--dry-run") });
      else if (action === "history") await showReleaseHistory();
      else if (action === "status") await statusService();
      else throw usageError();
    });
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = Number(error.exitCode || 1);
}

async function startService(options = {}) {
  if (options.requireVacant) await requireVacantRuntime();
  if (await healthCheck()) {
    if (options.requireVacant) throw new Error("启动已阻止：出现非本次启动的健康实例，不接管或覆盖。");
    requireHealthyOwner();
    const pending = pendingRelease(activeReleasePath, releasesDir, readManagedProcess() ?? null);
    if (pending) publishRelease(activeReleasePath, pending);
    await openDashboard();
    console.log("TaskCenter 已在运行：http://localhost:3000");
    return;
  }
  const running = readManagedProcess();
  if (running) {
    throw new Error("TaskCenter 管理进程仍在启动或异常，请稍后重试；若持续失败请查看 .local/logs/web.log。");
  }
  const occupied = [];
  for (const port of new Set([dashboardPort, controlPort])) {
    if (await isPortBusy(port)) occupied.push(port);
  }
  if (occupied.length) {
    throw new Error(`启动失败：端口 ${occupied.join("、")} 仍被占用。已保留进程记录，未终止未知进程；请核对监听者身份。`);
  }

  const pending = options.release ? null : pendingRelease(activeReleasePath, releasesDir);
  const startup = options.release || pending
    ? { mode: "release", release: options.release || pending }
    : resolveStartupRelease(readJson(activeReleasePath), {
      allowLegacyDev: process.env.TASKCENTER_ALLOW_LEGACY_DEV_START === "1",
      projectRoot,
    });
  const release = startup.mode === "bootstrap" ? await bootstrapRelease() : startup.release;
  if (!existsSync(resolve(release.sourceRoot, "node_modules"))) {
    throw new Error("启动失败：项目依赖未安装，请先在 TaskCenter 目录运行 npm ci。");
  }

  // Recheck after building a bootstrap release; keep ownership evidence
  // if either service port appeared while we waited.
  if (options.requireVacant) await requireVacantRuntime();
  if (await isPortBusy(dashboardPort) || await isPortBusy(controlPort)) {
    throw new Error(`启动失败：${dashboardPort} 或 ${controlPort} 端口已被占用；保留原进程记录。`);
  }
  cleanupRuntimeFiles();
  rotateLog();

  const launched = spawn(process.execPath, ["scripts/taskcenter-detached-launch.mjs"], {
    cwd: projectRoot,
    env: startup.mode === "legacy_test_only" ? {
      ...process.env,
      TASKCENTER_SOURCE_ROOT: release.sourceRoot,
      TASKCENTER_EVENT_STORAGE: "legacy",
      TASKCENTER_RUNTIME_DIR: runtimeDir,
      TASKCENTER_LOG_DIR: logDir,
    } : buildReleaseEnvironment({
      sourceRoot: release.sourceRoot,
      revision: release.revision,
      releaseId: release.releaseId,
      webMode: release.webMode || "start",
      runtimeRoot: runtimeDir,
      logRoot: logDir,
      contextRoot,
      dataRoot: resolve(projectRoot, "data"),
      webPort: dashboardPort,
      controlPort,
    }, { controllerRoot: projectRoot }),
    stdio: ["inherit", "inherit", "inherit", "ipc"],
  });
  let launchedIdentity;
  launched.on("message", message => {
    const state = message?.state;
    if (message?.type !== "taskcenter-launched" || !resolveStopTarget(state)
      || state.sourceRoot !== release.sourceRoot || state.revision !== (release.revision || "")) return;
    launchedIdentity = state;
    options.onLaunched?.(state);
  });
  await childResult(launched, "TaskCenter 后台启动器");
  if (!launchedIdentity) throw new Error("启动器未返回本次实例身份；不会将未知实例用于回滚。");
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (await healthCheck()) {
      assertExpectedServiceIdentity(launchedIdentity, readManagedProcess(), "startup health");
      if (startup.mode === "bootstrap" || pending) publishRelease(activeReleasePath, release);
      await openDashboard();
      console.log("TaskCenter 启动成功：http://localhost:3000");
      return;
    }
    await sleep(500);
  }
  throw new Error(`TaskCenter 启动失败，请查看日志：${logPath}`);
}

async function requireVacantRuntime(candidate) {
  if (readJson(statePath) || readJson(resolve(runtimeDir, "web-launch-intent.json"))
    || candidate?.pid && isProcessTreeAlive(candidate.pid)
    || managedChildPids(runtimeDir).some(isProcessAlive)
    || await isPortBusy(dashboardPort) || await isPortBusy(controlPort)) {
    throw Object.assign(new Error("回滚/启动已阻止：运行区仍存在实例、启动意图或占用端口，不停止或覆盖未知进程。"), {
      code: "TASKCENTER_RELEASE_IDENTITY_CHANGED", stage: "rollback/startup vacancy",
    });
  }
}

async function stopService(options = {}) {
  if (!options.authorized) await requireDisruptionAuthorization("stop");
  const state = readManagedProcess();
  if (options.expected && !state && await clearExitedOwnedCandidate({
    expected: options.expected,
    readCurrent: () => readJson(statePath),
    hasOccupants: async expected => isProcessTreeAlive(expected.pid) || isProcessAlive(expected.pid)
      || managedChildPids(runtimeDir).some(isProcessAlive)
      || Boolean(readJson(resolve(runtimeDir, "web-launch-intent.json")))
      || await isPortBusy(dashboardPort) || await isPortBusy(controlPort),
    clear: cleanupRuntimeFiles,
  })) {
    console.log("本次候选实例已退出，已清理其已验证的运行残留。");
    return;
  }
  // No await between the identity-bound read and the stop request/signal.
  if (options.expected) assertExpectedServiceIdentity(options.expected, state);
  if (!state) {
    cleanupRuntimeFiles();
    if (await healthCheck()) {
      throw new Error("当前服务不是由 TaskCenter 控制器管理，未停止未知进程。");
    }
    if (!options.allowMissing) console.log("TaskCenter 当前没有运行。");
    return;
  }
  writeJson(stopPath, { token: state.token, requestedAt: new Date().toISOString() });
  await terminateProcessTree(state.pid);
  for (let attempt = 0; attempt < 25; attempt += 1) {
    if (!isProcessTreeAlive(state.pid) && !(await healthCheck())) {
      const remaining = readJson(statePath);
      if (options.expected && remaining) assertExpectedServiceIdentity(options.expected, remaining, "stop cleanup");
      cleanupRuntimeFiles();
      console.log("TaskCenter 已安全停止。");
      return;
    }
    await sleep(200);
  }
  if (options.expected) assertExpectedServiceIdentity(options.expected, readManagedProcess(), "forced stop");
  await terminateProcessTree(state.pid, { force: true });
  for (let attempt = 0; attempt < 25; attempt += 1) {
    if (!isProcessTreeAlive(state.pid) && !(await healthCheck())) {
      const remaining = readJson(statePath);
      if (options.expected && remaining) assertExpectedServiceIdentity(options.expected, remaining, "stop cleanup");
      cleanupRuntimeFiles();
      console.log("TaskCenter 已安全停止。");
      return;
    }
    await sleep(200);
  }
  throw new Error("停止超时：完整进程树或服务端口仍未释放。");
}

async function deployService() {
  if (pendingRelease(activeReleasePath, releasesDir)) throw Error("切换中断，请先运行 service:start 核验恢复。");
  const deploymentId = `release-${randomUUID()}`;
  const startedAtMs = Date.now();
  const original = readManagedProcess();
  if (!original || !(await healthCheck())) {
    throw new Error("部署已阻止：当前 TaskCenter 未处于健康运行状态。请先恢复原服务，不要用部署流程掩盖运行故障。");
  }
  if (original.supervision === "orphaned") {
    console.warn(`TaskCenter 检测到 supervisor 已退出，但 PID group ${original.pid} 的完整 release 进程与健康端口一致；本次受控部署将接管并替换该进程组。`);
  }
  const revision = await gitOutput(["rev-parse", "HEAD"]);
  const previousRevision = original.revision || await inferRunningRevision(original.startedAt, revision);
  const record = (stage, outcome, detail = {}) => appendReleaseEvent(releaseHistoryPath, {
    deploymentId,
    revision,
    previousRevision,
    stage,
    outcome,
    ...detail,
  });

  console.log(`TaskCenter 受控部署：保持现有 PID ${original.pid} 运行并验证 ${revision.slice(0, 12)}。`);
  record("deployment", "started", { originalPid: original.pid });
  try {
  let release;
  await verifyBeforeServiceCutover({
    original,
    revision,
    stages: ["artifact", "lint", "test"],
    runStage: async (stage) => {
      const stageStartedAt = Date.now();
      if (stage === "artifact") release = await prepareRelease(revision);
      else await runNpmScript(stage);
      record(stage, "passed", { durationMs: Date.now() - stageStartedAt });
    },
    assertOriginalService: requireOriginalService,
    readRevision: () => gitOutput(["rev-parse", "HEAD"]),
    readStatus: () => gitOutput(["status", "--porcelain"]),
  });

  const previousRelease = await resolvePreviousRelease(original, previousRevision);
  await requireOriginalService(original, "rollback artifact");

  const candidateStartedAt = Date.now();
  const candidate = await validateCandidateRelease(release);
  record("candidate", "passed", {
    durationMs: Date.now() - candidateStartedAt,
    webPort: candidate.webPort,
    controlPort: candidate.controlPort,
  });
  await requireOriginalService(original, "candidate");

  // Build the complete first index while the verified original still serves requests.
  const migrationScript = resolve(release.sourceRoot, "scripts/task-event-migration.mjs");
  if (existsSync(migrationScript)) {
    const migration = spawn(process.execPath, [migrationScript, resolve(projectRoot, "data/task-events.jsonl"), "--prepare"], { stdio: "inherit" });
    await childResult(migration, "事件存储迁移准备");
    await requireOriginalService(original, "storage preparation");
    record("storage_preparation", "passed");
  }

  console.log("候选实例验证通过，开始受控切换 TaskCenter 运行实例。");
  let launchedCandidate;
  await cutoverWithRollback({
      stopOriginal: async () => {
        await requireOriginalService(original, "cutover");
        await stopService({ authorized: true, expected: original });
      },
      startCandidate: () => {
        publishRelease(activeReleasePath, previousRelease, release);
        return startService({ release, requireVacant: true, onLaunched: state => { launchedCandidate = state; } });
      },
      assertCandidateHealthy: async () => {
        if (!(await healthCheck())) throw new Error("新版本未通过稳定端口健康检查");
        assertExpectedServiceIdentity(launchedCandidate, readManagedProcess(), "candidate health");
        publishRelease(activeReleasePath, release);
      },
      restoreOriginal: () => restoreOwnedCandidate({
        candidate: launchedCandidate,
        readCurrent: () => readJson(statePath),
        stopCandidate: expected => stopService({ authorized: true, expected }),
        assertVacant: requireVacantRuntime,
        restore: async () => {
          const projectionScript = resolve(release.sourceRoot, "scripts/task-projection.mjs");
          if (existsSync(projectionScript) && !existsSync(resolve(previousRelease.sourceRoot, "scripts/task-projection.mjs"))) {
            await childResult(spawn(process.execPath, [projectionScript, "--rollback", resolve(projectRoot, "data")],
              { stdio: "inherit" }), "恢复旧版本 JSON 任务账本");
          }
          if (existsSync(migrationScript)) {
            const recovery = spawn(process.execPath, [migrationScript, resolve(projectRoot, "data/task-events.jsonl"), "--recover-legacy"], { stdio: "inherit" });
            await childResult(recovery, "旧版本事件存储恢复");
          }
          publishRelease(activeReleasePath, previousRelease);
          await startService({ release: previousRelease, requireVacant: true });
        },
      }),
  });
  record("deployment", "succeeded", { durationMs: Date.now() - startedAtMs });
  console.log(`TaskCenter 已部署不可变版本 ${revision.slice(0, 12)}。`);
  } catch (error) {
    const rolledBack = error.code === "TASKCENTER_RELEASE_ROLLED_BACK";
    record("deployment", rolledBack ? "rolled_back" : "failed", {
      durationMs: Date.now() - startedAtMs,
      error: error.message,
      ...deploymentFailureDetails(error),
    });
    console.error(deploymentFailureDetails(error).retryAction);
    throw error;
  }
  // Cleanup failure must not relabel or roll back a successful, healthy cutover.
  await cleanupReleases();
}

async function cleanupReleases({ dryRun = false } = {}) {
  if (pendingRelease(activeReleasePath, releasesDir)) throw Error("切换中断，保留候选版本。");
  const original = readManagedProcess();
  const active = readJson(activeReleasePath);
  if (!original || !active || original.revision !== active.revision || original.sourceRoot !== active.sourceRoot) {
    throw new Error("清理已阻止：运行实例与激活版本不一致");
  }
  await requireOriginalService(original, "release cleanup");
  try {
    const result = await pruneReleases({
      projectRoot, active, events: loadReleaseEvents(releaseHistoryPath), dryRun,
      assertHealthy: () => requireOriginalService(original, "release cleanup"),
    });
    console.log(JSON.stringify(result, null, 2));
    if (!dryRun) appendReleaseEvent(releaseHistoryPath, { stage: "cleanup", outcome: result.skipped.length ? "partial" : "passed", revision: active.revision, ...result });
    if (result.skipped.length) throw new Error("旧构建清理未完成：受保护异常目录已跳过，请查看清理报告");
  } catch (error) {
    if (!dryRun) appendReleaseEvent(releaseHistoryPath, { stage: "cleanup", outcome: "error", revision: active.revision, error: error.message });
    throw error;
  }
}

async function requireDisruptionAuthorization(requestedAction) {
  if (disruptionOverride) return;
  if (!(await healthCheck())) return;
  throw new Error(
    `运行中服务保护门禁：禁止直接 ${requestedAction} 健康的 TaskCenter。`
      + "开发或修复完成并提交后请运行 npm run service:deploy；"
      + "人工明确停机可临时设置 TASKCENTER_ALLOW_SERVICE_DISRUPTION=1。",
  );
}

async function requireOriginalService(original, stage) {
  try {
    await verifyOriginalServiceWithRetries(async () => {
      const state = readJson(statePath);
      const identityChanged = state?.pid !== original.pid || state?.token !== original.token;
      if (identityChanged) return { identityChanged, observedPid: state?.pid ?? null };
      const current = readManagedProcess();
      const identityMatches = current?.pid === original.pid && current?.token === original.token;
      const healthy = identityMatches && await healthCheck();
      return { identityChanged, identityMatches, healthy, observedPid: current?.pid ?? null, supervision: current?.supervision ?? null };
    });
  } catch (error) {
    console.error(JSON.stringify({
      event: "release_original_service_check_failed",
      stage,
      originalPid: original.pid,
      observedPid: error.last?.observedPid ?? null,
      supervision: error.last?.supervision ?? null,
      identityChanged: error.last?.identityChanged ?? false,
      identityMatches: error.last?.identityMatches ?? false,
      healthy: error.last?.healthy ?? false,
      attempts: error.attempt,
    }));
    throw Object.assign(new Error(`部署已中止：${stage} 验证期间原 TaskCenter 服务身份或健康校验失败，未执行切换。`, { cause: error }), { code: error.code, stage });
  }
}

async function runNpmScript(script) {
  const invocation = npmInvocation();
  const child = spawn(invocation.command, [...invocation.argsPrefix, "run", script], {
    cwd: projectRoot,
    env: process.env,
    stdio: "inherit",
  });
  await childResult(child, `npm run ${script}`);
}

async function prepareRelease(revision) {
  const releaseId = revision.slice(0, 12);
  const sourceRoot = resolve(releasesDir, releaseId);
  const markerPath = resolve(sourceRoot, ".taskcenter-release.json");
  const marker = readJson(markerPath);
  if (marker?.revision === revision && existsSync(resolve(sourceRoot, "dist")) && existsSync(resolve(sourceRoot, "node_modules"))) {
    verifyReleaseBudget({ sourceRoot, revision, budgetPath: resolve(projectRoot, "config/artifact-size-budget.json"), reuse: true });
    return { sourceRoot, revision, releaseId, webMode: "start", builtAt: marker.builtAt };
  }

  const active = readJson(activeReleasePath);
  if (active?.sourceRoot === sourceRoot) {
    throw new Error("部署已阻止：当前激活 release 的构建标记损坏，不能原地覆盖。");
  }
  mkdirSync(releasesDir, { recursive: true });
  if (existsSync(sourceRoot)) await runGit(["worktree", "remove", "--force", sourceRoot], projectRoot, "清理不完整 release");
  await runGit(["worktree", "add", "--detach", sourceRoot, revision], projectRoot, "创建不可变 release worktree");
  try {
    const invocation = npmInvocation();
    const installStartedAt = Date.now();
    const installMode = await installReleaseDependencies((args, timeoutMs) =>
      runDependencyInstall(invocation.command, [...invocation.argsPrefix, ...args], sourceRoot, timeoutMs));
    console.log(`release dependencies: ${installMode}, ${Date.now() - installStartedAt} ms`);
    await runNpmAt(["run", "build"], sourceRoot, "release build");
    await runNpmAt(["run", "size:check"], sourceRoot, "release development dependency budget");
    // Prune the installation without rewriting the lockfile fingerprinted by the build.
    await runNpmAt(["prune", "--omit=dev", "--omit=optional", "--offline", "--no-audit", "--no-fund", "--no-save"], sourceRoot, "release production prune");
    verifyReleaseBudget({ sourceRoot, revision, budgetPath: resolve(projectRoot, "config/artifact-size-budget.json"), activeSourceRoot: active?.sourceRoot });
    await verifyProduction(sourceRoot);
    const builtAt = new Date().toISOString();
    writeJson(markerPath, { schemaVersion: "taskcenter-release/v1", revision, releaseId, builtAt });
    return { sourceRoot, revision, releaseId, webMode: "start", builtAt };
  } catch (error) {
    await runGit(["worktree", "remove", "--force", sourceRoot], projectRoot, "清理失败 release").catch(() => {});
    throw error;
  }
}

async function resolvePreviousRelease(original, previousRevision) {
  if (
    original.sourceRoot &&
    original.sourceRoot !== projectRoot &&
    original.revision === previousRevision &&
    existsSync(resolve(original.sourceRoot, ".taskcenter-release.json"))
  ) {
    return {
      sourceRoot: original.sourceRoot,
      revision: original.revision,
      releaseId: original.releaseId || original.revision.slice(0, 12),
      webMode: "start",
    };
  }
  return prepareRelease(previousRevision);
}

async function inferRunningRevision(startedAt, headRevision) {
  const revision = await gitOutput(["rev-list", "-1", `--before=${startedAt}`, headRevision]);
  if (!revision) throw new Error("部署已阻止：无法确定当前运行实例对应的 Git revision，不能保证回滚。");
  return revision;
}

async function validateCandidateRelease(release) {
  const candidateRoot = resolve(candidatesDir, release.releaseId);
  const candidateRuntime = resolve(candidateRoot, "runtime");
  const candidateLogs = resolve(candidateRoot, "logs");
  const candidateData = resolve(candidateRoot, "data");
  const candidateCodex = resolve(candidateRoot, "codex-home");
  rmSync(candidateRoot, { recursive: true, force: true });
  for (const path of [candidateRuntime, candidateLogs, candidateData, resolve(candidateCodex, "sessions")]) {
    mkdirSync(path, { recursive: true });
  }
  writeJson(resolve(candidateData, "session-selection.json"), { mode: "allowlist", threadIds: [] });
  writeJson(resolve(candidateData, "session-merges.json"), []);
  writeJson(resolve(candidateRuntime, "acceptance-policy.json"), JSON.parse(readFileSync(
    process.env.TASKCENTER_ACCEPTANCE_POLICY_PATH || resolve(projectRoot, "config/acceptance-policy.json"), "utf8")));

  const webPort = await allocatePort();
  let controlPort = await allocatePort();
  while (controlPort === webPort) controlPort = await allocatePort();
  const config = {
    sourceRoot: release.sourceRoot,
    revision: release.revision,
    releaseId: release.releaseId,
    webMode: "start",
    runtimeRoot: candidateRuntime,
    logRoot: candidateLogs,
    dataRoot: candidateData,
    webPort,
    controlPort,
    candidateCodex,
  };
  let cleaned = false;
  try {
    await launchDetached(config);
    await waitForHealth(candidateRuntime, webPort, controlPort);
    return { webPort, controlPort };
  } finally {
    await stopManagedAt(candidateRuntime, webPort, controlPort);
    cleaned = true;
    if (cleaned) rmSync(candidateRoot, { recursive: true, force: true });
  }
}

async function launchDetached(config) {
  if (await isPortBusy(config.webPort) || await isPortBusy(config.controlPort)) {
    throw new Error(`候选启动失败：${config.webPort} 或 ${config.controlPort} 端口已被占用。`);
  }
  const child = spawn(process.execPath, ["scripts/taskcenter-detached-launch.mjs"], {
    cwd: projectRoot,
    env: buildReleaseEnvironment(config, { controllerRoot: projectRoot }),
    stdio: "inherit",
  });
  await childResult(child, "TaskCenter 候选后台启动器");
}

async function waitForHealth(targetRuntimeDir, webPort, targetControlPort) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const state = readManagedProcessAt(targetRuntimeDir);
    if (state && await healthCheckAt(webPort, targetControlPort)) return;
    await sleep(500);
  }
  throw new Error("候选实例未在 30 秒内通过 Dashboard 与 Control 健康检查。");
}

async function stopManagedAt(targetRuntimeDir, webPort, targetControlPort) {
  const state = resolveStopTarget(readJson(resolve(targetRuntimeDir, "web-state.json")));
  const launchIntent = readJson(resolve(targetRuntimeDir, "web-launch-intent.json"));
  const childPids = managedChildPids(targetRuntimeDir);
  if (!state) {
    const liveChildren = childPids.filter(isProcessAlive);
    if (launchIntent || liveChildren.length || await healthCheckAt(webPort, targetControlPort)) {
      throw new Error("候选实例缺少可验证 PID/token，但仍存在启动意图、子进程或服务端口；已保留候选目录供排障。");
    }
    return;
  }
  writeJson(resolve(targetRuntimeDir, "web-stop.json"), { token: state.token, requestedAt: new Date().toISOString() });
  await terminateProcessTree(state.pid);
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const processTreeStopped = !isProcessTreeAlive(state.pid) && childPids.every((pid) => !isProcessAlive(pid));
    if (processTreeStopped && !(await healthCheckAt(webPort, targetControlPort))) return;
    await sleep(200);
  }
  await terminateProcessTree(state.pid, { force: true });
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const processTreeStopped = !isProcessTreeAlive(state.pid) && childPids.every((pid) => !isProcessAlive(pid));
    if (processTreeStopped && !(await healthCheckAt(webPort, targetControlPort))) return;
    await sleep(200);
  }
  throw new Error("候选实例进程树或端口停止超时，已保留候选目录供排障。");
}

function managedChildPids(targetRuntimeDir) {
  const snapshot = readJson(resolve(targetRuntimeDir, "web-children.json"));
  return Array.isArray(snapshot?.children)
    ? snapshot.children.map((child) => Number(child?.pid)).filter((pid) => Number.isInteger(pid) && pid > 0)
    : [];
}

function readManagedProcessAt(targetRuntimeDir) {
  const state = readJson(resolve(targetRuntimeDir, "web-state.json"));
  const heartbeat = readJson(resolve(targetRuntimeDir, "web-heartbeat.json"));
  if (!state?.pid || !state?.token || heartbeat?.pid !== state.pid || heartbeat?.token !== state.token) return null;
  const updatedAt = Date.parse(heartbeat.updatedAt || "");
  if (!Number.isFinite(updatedAt) || Date.now() - updatedAt > 5_000) return null;
  return isProcessAlive(state.pid) ? state : null;
}

async function healthCheckAt(webPort, targetControlPort) {
  return await fetchOk(`http://127.0.0.1:${targetControlPort}/health`) && await fetchOk(`http://127.0.0.1:${webPort}`);
}

async function allocatePort() {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolvePromise(port));
    });
  });
}

async function runNpmAt(args, cwd, label) {
  const invocation = npmInvocation();
  const child = spawn(invocation.command, [...invocation.argsPrefix, ...args], { cwd, env: process.env, stdio: "inherit" });
  await childResult(child, label);
}

async function bootstrapRelease() {
  const revision = await gitOutput(["rev-parse", "HEAD"]);
  console.log(`TaskCenter 首次受控启动：验证并构建 ${revision.slice(0, 12)}，不使用开发模式。`);
  await verifyBeforeServiceCutover({
    original: null,
    revision,
    stages: ["lint", "test"],
    runStage: runNpmScript,
    assertOriginalService: async () => {},
    readRevision: () => gitOutput(["rev-parse", "HEAD"]),
    readStatus: () => gitOutput(["status", "--porcelain"]),
  });
  return prepareRelease(revision);
}

function npmInvocation() {
  if (process.env.npm_execpath) return { command: process.execPath, argsPrefix: [process.env.npm_execpath] };
  return resolveSpawnCommand("npm");
}

async function runGit(args, cwd, label) {
  const child = spawn("git", args, { cwd, env: process.env, stdio: "inherit" });
  await childResult(child, label);
}

function showReleaseHistory() {
  console.log(JSON.stringify(summarizeReleaseEvents(loadReleaseEvents(releaseHistoryPath)), null, 2));
}

async function gitOutput(args) {
  const child = spawn("git", args, {
    cwd: projectRoot,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  await childResult(child, `git ${args.join(" ")}`).catch((error) => {
    if (stderr.trim()) error.message += `：${stderr.trim()}`;
    throw error;
  });
  return stdout.trim();
}

async function statusService() {
  if (await healthCheck()) {
    requireHealthyOwner();
    console.log("运行中：http://localhost:3000");
    return;
  }
  const error = new Error("未运行");
  error.exitCode = 1;
  throw error;
}

function requireHealthyOwner() {
  if (readManagedProcess()) return;
  throw new Error(`端口能响应，但无法证明实例属于当前运行目录 ${runtimeDir}。请用原配置核对实例；未接管、未停止进程。`);
}

function readManagedProcess() {
  const state = readJson(statePath);
  const heartbeat = readJson(heartbeatPath);
  const childSnapshot = readJson(resolve(runtimeDir, "web-children.json"));
  return resolveManagedProcessState(state, heartbeat, childSnapshot, {
    platform: process.platform,
    now: Date.now(),
    isPidAlive: isProcessAlive,
    isTreeAlive: isProcessTreeAlive,
    isExpectedChild: matchesManagedChildProcess,
  });
}

function matchesManagedChildProcess(child, parentPid) {
  const expected = {
    "watch-codex": "scripts/watch-codex.mjs",
    "metrics-worker": "scripts/metrics-worker.mjs",
    "control-server": "scripts/control-server.mjs",
    web: "vinext",
  }[child.name];
  if (!expected) return false;
  const result = spawnSync("ps", ["-p", String(child.pid), "-o", "pgid=,command="], {
    encoding: "utf8",
    timeout: 2_000,
    windowsHide: true,
  });
  if (result.status !== 0) return false;
  const match = String(result.stdout || "").trim().match(/^(\d+)\s+(.+)$/s);
  return Boolean(match && Number(match[1]) === parentPid && match[2].includes(expected));
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function healthCheck() {
  return await fetchOk(healthUrl) && await fetchOk(dashboardUrl);
}

async function fetchOk(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
    return response.ok;
  } catch {
    return false;
  }
}

async function isPortBusy(port) {
  if (await canConnect(port)) return true;
  return !(await canBind(port));
}

function canConnect(port) {
  return new Promise((resolvePromise) => {
    const socket = connect({ host: "127.0.0.1", port });
    const finish = (value) => {
      socket.destroy();
      resolvePromise(value);
    };
    socket.setTimeout(500, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function canBind(port) {
  return new Promise((resolvePromise) => {
    const server = createServer();
    server.unref();
    server.once("error", () => resolvePromise(false));
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      server.close(() => resolvePromise(true));
    });
  });
}

async function openDashboard() {
  if (process.env.TASKCENTER_NO_OPEN === "1") return;
  let command;
  let args;
  if (process.platform === "darwin") {
    command = "osascript";
    args = [resolve(projectRoot, "scripts/macos/open-taskcenter.applescript"), dashboardUrl];
  } else if (process.platform === "win32") {
    command = process.env.ComSpec || "cmd.exe";
    args = ["/d", "/s", "/c", "start", "", dashboardUrl];
  } else {
    command = "xdg-open";
    args = [dashboardUrl];
  }
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.once("error", () => {});
    child.unref();
  } catch {
    // Opening the browser is optional; service health remains authoritative.
  }
}

async function withLock(operation) {
  const ownerDir = mkdtempSync(resolve(runtimeDir, ".launcher-owner-"));
  try {
    writeJson(resolve(ownerDir, "owner.json"), { pid: process.pid, createdAt: new Date().toISOString() });
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        // Publish the fully populated owner atomically; a crash cannot leave a new ownerless lock.
        symlinkSync(ownerDir, lockDir, process.platform === "win32" ? "junction" : "dir");
        try {
          return await operation();
        } finally {
          rmSync(lockDir, { recursive: true, force: true });
        }
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        const owner = readJson(resolve(lockDir, "owner.json"));
        if (!owner?.pid && attempt === 49) {
          throw new Error(`启停锁缺少有效 owner：${lockDir}。请确认没有启停进程后人工处理；不会自动删除身份未知的锁。`);
        }
        if (owner?.pid && !isProcessAlive(owner.pid)) {
          rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
        await sleep(100);
      }
    }
    throw new Error("另一个 TaskCenter 启停操作正在执行，请稍后重试。");
  } finally { rmSync(ownerDir, { recursive: true, force: true }); }
}

function rotateLog() {
  if (!existsSync(logPath) || statSync(logPath).size <= 10 * 1024 * 1024) return;
  const rotated = `${logPath}.1`;
  rmSync(rotated, { force: true });
  renameSync(logPath, rotated);
}

function cleanupRuntimeFiles() {
  for (const path of [
    statePath,
    heartbeatPath,
    stopPath,
    resolve(runtimeDir, "web.pid"),
    resolve(runtimeDir, "web-children.json"),
    resolve(runtimeDir, "web-launch-intent.json"),
  ]) {
    rmSync(path, { force: true });
  }
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function childResult(child, label) {
  return new Promise((resolvePromise, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${label} 失败（${signal || code}）`));
    });
  });
}

function usageError() {
  const error = new Error("用法：node scripts/taskcenter-control.mjs {start|stop|restart|deploy|prune [--dry-run]|status [--json]|history}");
  error.exitCode = 2;
  return error;
}

function portOf(value) {
  const url = new URL(value);
  if (url.port) return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}
