import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { agyExplorationAllowed, explorationCommand, isReadOnlyJev, isReadOnlyJevRerank, rerankExplorationAllowed, rerankExplorationArgs } from "../scripts/jev-inspection.mjs";
import { inspectionWords } from "../scripts/inspection-command.mjs";
import { inspectTrustedCli } from "../scripts/trusted-cli-inspection.mjs";

test("Jev report validates exact query and complete reviewed local import graph", t => {
  const home = mkdtempSync(join(tmpdir(), "jev-report-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "Documents/project/ProjectContextAgent");
  const artifacts = {};
  for (const path of ["scripts/jev-decision.mjs", "mcp/client/jev-decisions.mjs", "mcp/runtime/file-lease.mjs", "mcp/runtime/path-safety.mjs"]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), path, { mode: 0o755 });
    artifacts[path] = createHash("sha256").update(path).digest("hex");
  }
  const installed = join(root, "scripts/jev-decision.mjs"), alias = join(home, ".local/bin/jev-decision");
  mkdirSync(dirname(alias), { recursive: true }); symlinkSync(installed, alias);
  const options = { home, env: {}, artifacts };
  for (const entry of [installed, alias]) for (const args of [["report"], ["report", "task-a"]]) assert.equal(isReadOnlyJev([entry, ...args], options), true);
  for (const args of [["advise"], ["record"], ["declare"], ["report", "--help"], ["report", "a/b"], ["report", "task-a", "extra"]]) assert.equal(isReadOnlyJev([alias, ...args], options), false);
  assert.equal(isReadOnlyJev(["jev-decision", "report"], options), false);
  assert.equal(isReadOnlyJev([alias, "report"], { ...options, env: { NODE_OPTIONS: "--import=evil" } }), false);
  assert.equal(isReadOnlyJev([alias, "report"], { ...options, env: { NODE_PATH: "/tmp/evil" } }), false);
  assert.equal(isReadOnlyJev([alias, "report"], { ...options, env: { NODE_PATH: join(home, ".gemini/antigravity/lib/node_modules") } }), true);
  const session = "00000000-0000-0000-0000-000000000001";
  const turn = "00000000-0000-0000-0000-000000000002";
  const command = `rtk proxy "${alias}" explore '{"state":{"summary":"literal $(echo example)"},"sanitized":true}'`;
  assert.deepEqual(inspectionWords(explorationCommand(command, session, turn, options)),
    [process.execPath, installed, "explore", session, turn, '{"state":{"summary":"literal $(echo example)"},"sanitized":true}']);
  for (const invalid of [command + " && pwd", command + " > out",
    `"${alias}" explore '{"task_id":null}'`, `/tmp/jev-decision explore '{}'`]) {
    assert.equal(explorationCommand(invalid, session, turn, options), null);
  }
  assert.equal(explorationCommand(command, session, "", options), null);
  const dependency = join(root, "mcp/runtime/file-lease.mjs"), outside = join(home, "outside.mjs");
  writeFileSync(outside, "mcp/runtime/file-lease.mjs", { mode: 0o755 });
  rmSync(dependency); symlinkSync(outside, dependency);
  assert.equal(isReadOnlyJev([alias, "report"], options), false, "same-content symlink must not change relative import resolution");
  rmSync(dependency); writeFileSync(dependency, "mcp/runtime/file-lease.mjs", { mode: 0o755 });
  writeFileSync(dependency, "changed lease");
  assert.equal(isReadOnlyJev([alias, "report"], options), false);
  assert.throws(() => explorationCommand(command, session, turn, options), /JEV_AUDIT_FINGERPRINT_MISMATCH.*mcp\/runtime\/file-lease.mjs/);
  writeFileSync(dependency, "mcp/runtime/file-lease.mjs");
  writeFileSync(join(root, "mcp/runtime/path-safety.mjs"), "replacement");
  assert.equal(isReadOnlyJev([alias, "report"], options), false);
  assert.throws(() => explorationCommand(command, session, turn, options), /JEV_AUDIT_FINGERPRINT_MISMATCH.*mcp\/runtime\/path-safety.mjs/);
  writeFileSync(join(root, "mcp/runtime/path-safety.mjs"), "mcp/runtime/path-safety.mjs");
  writeFileSync(installed, "changed entry");
  assert.equal(isReadOnlyJev([alias, "report"], options), false);
  assert.throws(() => explorationCommand(command, session, turn, options), /JEV_AUDIT_FINGERPRINT_MISMATCH.*scripts\/jev-decision.mjs/);
});

test("installed audited Jev report is routed through trusted CLI with RTK", t => {
  const entry = join(homedir(), ".local/bin/jev-decision");
  if (!existsSync(entry)) { t.skip("Jev is not installed on this host"); return; }
  assert.equal(isReadOnlyJev([entry, "report"]), true, "Installed Jev audit fingerprint drift must fail, not silently skip");
  const context = { cwd: process.cwd(), workspace: process.cwd() };
  assert.equal(inspectTrustedCli(["rtk", "proxy", entry, "report", "task-a"], context), true);
  assert.equal(inspectTrustedCli(["/tmp/rtk", "proxy", entry, "report"], context), false);
  assert.equal(inspectTrustedCli([entry, "record"], context), false);
});

test("Antigravity explore requires a real host brain directory and stripped identity", t => {
  const home = mkdtempSync(join(tmpdir(), "jev-agy-inspection-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "Documents/project/ProjectContextAgent"), artifacts = {};
  for (const path of ["scripts/jev-decision.mjs", "mcp/client/jev-decisions.mjs", "mcp/runtime/file-lease.mjs", "mcp/runtime/path-safety.mjs"]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), path, { mode: 0o755 });
    artifacts[path] = createHash("sha256").update(path).digest("hex");
  }
  const installed = join(root, "scripts/jev-decision.mjs"), alias = join(home, ".local/bin/jev-decision");
  mkdirSync(dirname(alias), { recursive: true }); symlinkSync(installed, alias);
  const session = "123e4567-e89b-42d3-a456-426614174000";
  const brain = join(home, ".gemini/antigravity/brain", session);
  mkdirSync(brain, { recursive: true });
  const command = `rtk proxy "${alias}" explore '{"state":{"summary":"bounded"},"sanitized":true}'`;
  const options = { home, env: {}, artifacts };
  assert.equal(agyExplorationAllowed(command, session, options), true);
  assert.equal(agyExplorationAllowed(command, "invalid", options), false);
  assert.equal(agyExplorationAllowed(`${alias} explore '{"task_id":null}'`, session, options), false);
  assert.equal(agyExplorationAllowed(`${alias} explore 'not-json'`, session, options), false);
  const target = join(home, "brain-target");
  mkdirSync(target); rmSync(brain, { recursive: true }); symlinkSync(target, brain, "dir");
  assert.equal(agyExplorationAllowed(command, session, options), false);
});

test("audited jev-rerank version adapter accepts only exact trusted entries", t => {
  const home = mkdtempSync(join(tmpdir(), "jev-rerank-version-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "Documents/project/jev-rerank");
  mkdirSync(root, { recursive: true });
  const installed = join(root, "jev-rerank"), python = join(root, "jev_rerank.py");
  writeFileSync(installed, "launcher", { mode: 0o755 }); writeFileSync(python, "python");
  const artifacts = Object.fromEntries(["jev-rerank", "jev_rerank.py"].map(path =>
    [path, createHash("sha256").update(path === "jev-rerank" ? "launcher" : "python").digest("hex")]));
  const alias = join(home, ".local/bin/jev-rerank");
  mkdirSync(dirname(alias), { recursive: true }); symlinkSync(installed, alias);
  const options = { home, env: {}, artifacts };
  for (const entry of [installed, alias, python]) assert.equal(isReadOnlyJevRerank([entry, "--version"], options), true);
  for (const tokens of [[alias], [alias, "--help"], [alias, "--version", "extra"], ["jev-rerank", "--version"]]) {
    assert.equal(isReadOnlyJevRerank(tokens, options), false);
  }
  assert.equal(isReadOnlyJevRerank(["jev-rerank", "--version"], { ...options, env: { PATH: dirname(alias) } }), true);
  const shadow = join(home, "shadow");
  mkdirSync(shadow); writeFileSync(join(shadow, "jev-rerank"), "evil", { mode: 0o755 });
  assert.equal(isReadOnlyJevRerank(["jev-rerank", "--version"], { ...options, env: { PATH: `${shadow}:${dirname(alias)}` } }), false);
  assert.equal(isReadOnlyJevRerank([alias, "--version"], { ...options, env: { PYTHONPATH: "untrusted" } }), false);
  assert.equal(inspectTrustedCli(["rtk", "proxy", alias, "--version"], options), true);
});

test("jev-rerank exploration validates modes, arguments, images and fingerprints", t => {
  const home = mkdtempSync(join(tmpdir(), "jev-rerank-explore-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "Documents/project/jev-rerank");
  mkdirSync(root, { recursive: true });
  const installed = join(root, "jev-rerank"), python = join(root, "jev_rerank.py");
  writeFileSync(installed, "launcher", { mode: 0o755 }); writeFileSync(python, "python");
  const artifacts = Object.fromEntries(["jev-rerank", "jev_rerank.py"].map(path =>
    [path, createHash("sha256").update(path === "jev-rerank" ? "launcher" : "python").digest("hex")]));
  const alias = join(home, ".local/bin/jev-rerank");
  mkdirSync(dirname(alias), { recursive: true }); symlinkSync(installed, alias);
  const options = { home, env: {}, artifacts };
  const quote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";
  const command = (mode, data, entry = alias) => `rtk proxy "${entry}" --mode ${mode} --json ${quote(JSON.stringify(data))}`;
  const text = { query: "find evidence", candidates: [{ id: "a", text: "first" }, { id: "b", text: "second" }] };
  for (const mode of ["code", "text"]) {
    const value = command(mode, text);
    assert.ok(rerankExplorationArgs(value));
    assert.equal(rerankExplorationAllowed(value, options), true);
  }
  const image = { query: "find the error state", candidates: [{ id: "a", image: join(home, "screen.png") }] };
  assert.equal(rerankExplorationAllowed(command("image", image), options), true);
  assert.equal(rerankExplorationAllowed(`${alias} --mode=text --model jev-latest --timeout 2 --no-log --json=${quote(JSON.stringify(text))}`, options), true);
  assert.equal(rerankExplorationAllowed(`rtk proxy jev-rerank --mode text --json ${quote(JSON.stringify(text))}`, { ...options, env: { PATH: dirname(alias) } }), true);
  assert.equal(rerankExplorationAllowed(command("code", text, python), options), true);
  assert.equal(rerankExplorationAllowed(command("code", text), { ...options, env: { PYTHONPATH: "untrusted" } }), false);
  assert.equal(rerankExplorationAllowed(command("code", text) + ` --log-dir ${quote(home)}`, options), false);
  assert.equal(rerankExplorationAllowed(command("code", text) + " input.json", options), false);
  assert.equal(rerankExplorationAllowed(command("code", text) + " | cat", options), false);
  assert.equal(rerankExplorationAllowed(command("code", { ...text, candidates: [{ id: "a", text: "x", image: "/x.png" }] }), options), false);
  for (const name of [".env", "id_rsa"]) {
    assert.equal(rerankExplorationAllowed(command("image", { query: "q", candidates: [{ id: "a", image: join(home, name) }] }), options), false);
  }
  assert.equal(rerankExplorationAllowed(command("image", { query: "q", candidates: [{ id: "a", image: "relative.png" }] }), options), false);
  writeFileSync(installed, "changed");
  assert.throws(() => rerankExplorationAllowed(command("code", text), options), /JEV_RERANK_AUDIT_FINGERPRINT_MISMATCH.*jev-rerank/);
});
