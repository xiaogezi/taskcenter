#!/usr/bin/env node

import { spawn } from "node:child_process";
import { readdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const integration = process.argv.includes("--integration");
const files = integration
  ? ["tests/dashboard.test.mjs"]
  : readdirSync(resolve(projectRoot, "tests"))
      .filter((name) => name.endsWith(".test.mjs"))
      .sort()
      .map((name) => `tests/${name}`);
const auditDirectory = mkdtempSync(join(tmpdir(), "taskcenter-test-audit-"));
const env = {
  ...process.env,
  TASKCENTER_CONTEXT_AUDIT_PATH: join(auditDirectory, "context-sync-events.jsonl"),
  TASKCENTER_JEV_ROUTING: "0",
  TASKCENTER_AI_OBSERVER_DISABLED: "1",
  TASKCENTER_DASHBOARD_PATH: integration ? "data/dashboard.json" : ".local/test-dashboard.json",
  ...(integration ? { TASKCENTER_TEST_MODE: "integration" } : {}),
};
// Test subprocesses must never inherit the live Jev credential.
delete env.TYPESAFE_API_KEY;
// Trusted CLI gates reject loader overrides; tests must exercise the ordinary
// environment rather than inherit an editor-injected module search path.
delete env.NODE_PATH;
delete env.NODE_OPTIONS;
const child = spawn(process.execPath, ["--test", "--test-concurrency=4", ...files], {
  cwd: projectRoot,
  env,
  stdio: "inherit",
});
child.once("error", (error) => {
  rmSync(auditDirectory, { recursive: true, force: true });
  console.error(error.message);
  process.exitCode = 1;
});
child.once("exit", (code, signal) => {
  rmSync(auditDirectory, { recursive: true, force: true });
  process.exitCode = code ?? (signal ? 1 : 0);
});
