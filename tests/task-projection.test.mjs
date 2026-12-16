import assert from "node:assert/strict";
import test from "node:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { migrateTaskEvents } from "../scripts/task-event-migration.mjs";
import { eventStore } from "../scripts/task-event-store.mjs";
import { migrateProjection, openProjection } from "../scripts/task-projection.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "task-projection-"));
  const source = join(dir, "task-events.jsonl"), ledger = join(dir, "task-ledger.json");
  migrateTaskEvents(source);
  const store = eventStore(source);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, ledger, source, store };
}

test("projection preserves history, aliases, ownership, idempotency and rollback", async t => {
  const { dir, source, ledger, store } = fixture(t);
  const tasks = Array.from({ length: 150 }, (_, i) => ({ id: "t" + i, sessionId: "old", status: "cancelled",
    archivedAt: i % 2 ? "2026-01-01" : "", evidence: ["证据" + i] }));
  const original = JSON.stringify(tasks);
  writeFileSync(ledger, original);
  migrateProjection(source, ledger);
  Object.assign(process.env, { TASKCENTER_TASK_LEDGER_PATH: ledger, TASKCENTER_TASK_EVENTS_PATH: source,
    TASKCENTER_SESSION_REGISTRY_PATH: join(dir, "registry"), TASKCENTER_SESSION_MERGES_PATH: join(dir, "merges"),
    TASKCENTER_TASK_EVENT_IDS_PATH: join(dir, "ids"), TASKCENTER_TASK_RECONCILE_PATH: join(dir, "scan") });
  writeFileSync(join(dir, "merges"), JSON.stringify({ canonicalSessionId: "active", aliases: ["old"] }));
  const { recordTaskEvent, loadVisibleSessionTasks, loadTaskById, taskPage, unarchivedTasks } = await import("../scripts/task-ledger.mjs");
  assert.equal(loadVisibleSessionTasks("active").length, 75);
  assert.equal(Array.from(unarchivedTasks()).length, 75);
  const { page, total } = taskPage({ sessionId: "active", limit: 2, offset: 1 });
  assert.equal(total, 75);
  assert.deepEqual(page.map(t => t.id), ["t146", "t144"]);
  const create = { type: "task.create", task_id: "fresh", session_id: "active", event_id: "once", status: "in_progress", title: "fresh" };
  recordTaskEvent(create);
  assert.equal(recordTaskEvent(create).idempotent, true);
  assert.throws(() => recordTaskEvent({ ...create, session_id: "old", task_id: "other", event_id: "two" }), /ACTIVE_TASK_CONFLICT/);
  recordTaskEvent({ type: "task.update", task_id: "fresh", session_id: "active", evidence: ["local"] });
  assert.deepEqual(loadTaskById("fresh").evidence, ["local"]);
  assert.equal(readFileSync(ledger, "utf8"), original);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_current").get().n, 151);
  // An unrelated archived payload must never be decoded during auto-ID creation.
  store.db.exec("INSERT INTO task_current(id,previous,archived,payload) VALUES('sentinel','',1,'invalid')");
  const auto = { ...create, task_id: undefined, session_id: "other", event_id: "auto" };
  const created = recordTaskEvent(auto);
  assert.ok(created.task.id);
  const replay = recordTaskEvent(auto);
  assert.equal(replay.idempotent, true);
  assert.equal(replay.task.id, created.task.id);
  store.db.exec("DELETE FROM task_current WHERE id='sentinel'");
  migrateProjection(source, ledger, true);
  assert.equal(openProjection(source), null);
  const restored = JSON.parse(readFileSync(ledger));
  assert.deepEqual(restored.slice(0, 150), tasks);
  assert.deepEqual(restored[150].evidence, ["local"]);
  migrateProjection(source, ledger);
  assert.equal(openProjection(source).rows().length, 152);
});

test("old storage marker cannot overwrite newer task state or authorize rollback", t => {
  const { source, ledger, store } = fixture(t);
  const marker = source + ".storage.json";
  const old = readFileSync(marker);
  writeFileSync(ledger, '[{"id":"old"}]');
  migrateProjection(source, ledger);
  openProjection(source).update([{ id: "new" }]);
  writeFileSync(marker, old);
  for (const rollback of [false, true]) {
    assert.throws(() => migrateProjection(source, ledger, rollback), /PROJECTION_MARKER/);
  }
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_current").get().n, 2);
  rmSync(marker);
  assert.throws(() => migrateProjection(source, ledger, true), /PROJECTION_MARKER_MISSING/);
  const before = process.env.TASKCENTER_PROJECTION_REQUIRED;
  try {
    process.env.TASKCENTER_PROJECTION_REQUIRED = "1";
    assert.throws(() => openProjection(source), /PROJECTION_MARKER_MISSING/);
  } finally {
    if (before === undefined) delete process.env.TASKCENTER_PROJECTION_REQUIRED;
    else process.env.TASKCENTER_PROJECTION_REQUIRED = before;
  }
});

test("journal fsync before SQLite failure recovers once, incomplete suffix refuses recovery", t => {
  const { source, ledger, store } = fixture(t);
  migrateProjection(source, ledger);
  const index = openProjection(source);
  const event = { type: "task.create", task_id: "a", event_id: "durable" };
  const task = { id: "a", lastEventId: "durable" };
  const prune = store.prune;
  store.prune = () => { throw Error("fault"); };
  assert.throws(() => index.append([event], [task]), /fault/);
  index.assertReady();
  store.prune = prune;
  migrateProjection(source, ledger);
  migrateProjection(source, ledger);
  assert.deepEqual(index.rows(), [task]);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM events").get().n, 1);
  store.append = () => { throw Error("before append"); };
  assert.throws(() => index.append([event], [{ id: "b" }]), /before append/);
  migrateProjection(source, ledger);
  assert.deepEqual(index.rows(), [task]);
  assert.throws(() => index.append([event], [{ id: "b" }]), /before append/);
  store.append = () => { appendFileSync(source, "{"); throw Error("partial"); };
  assert.throws(() => index.append([event], [{ id: "b" }]), /MISMATCH/);
  assert.throws(() => index.assertReady(), /RECOVERY_REQUIRED/);
  assert.throws(() => migrateProjection(source, ledger), /MISMATCH/);
});

test("duplicate task IDs block activation", t => {
  const { source, ledger } = fixture(t);
  writeFileSync(ledger, '[{"id":"x"},{"id":"x"}]');
  assert.throws(() => migrateProjection(source, ledger), /UNIQUE/);
  assert.equal(openProjection(source), null);
});

test("control restart after process death recovers the durable projection without duplicate events", async t => {
  const { source, ledger, store } = fixture(t);
  migrateProjection(source, ledger);
  const { spawnSync } = await import("node:child_process");
  const exit = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { openProjection } from "./scripts/task-projection.mjs";
    import { eventStore } from "./scripts/task-event-store.mjs";
    const source = process.argv[1];
    eventStore(source).prune = () => process.exit(77);
    openProjection(source).append([{ event_id: "crash", type: "task.create", task_id: "t" }],
      [{ id: "t", lastEventId: "crash" }]);
  `, source]);
  assert.equal(exit.status, 77, exit.stderr.toString());
  const index = openProjection(source);
  assert.throws(() => index.assertReady(), /RECOVERY_REQUIRED/);
  index.recover();
  index.recover();
  assert.equal(index.rows()[0].lastEventId, "crash");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM events").get().n, 1);
});

test("SQLite HTTP gate, streaming list and worker use the isolated ledger", async t => {
  const { dir, ledger, source } = fixture(t);
  const { buildReleaseEnvironment } = await import("../scripts/release-runtime.mjs");
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  const { setTimeout: delay } = await import("node:timers/promises");
  const { mkdirSync, existsSync, copyFileSync } = await import("node:fs");
  const env = buildReleaseEnvironment({ sourceRoot: process.cwd(), runtimeRoot: dir, dataRoot: dir,
    logRoot: dir, candidateCodex: join(dir, "codex"), controlPort: 0, webPort: 0 });
  env.TASKCENTER_DISABLE_LIVE_SESSION_RECONCILIATION = "0";
  mkdirSync(env.TASKCENTER_SESSIONS_ROOT, { recursive: true });
  copyFileSync("config/acceptance-policy.json", env.TASKCENTER_ACCEPTANCE_POLICY_PATH);
  writeFileSync(env.TASKCENTER_SESSION_REGISTRY_PATH, JSON.stringify({ fixture: { sessionId: "fixture", agent: "codex" } }));
  const tasks = Array.from({ length: 75 }, (_, i) => ({ id: "t" + i, sessionId: "fixture",
    agent: "codex", status: i ? "cancelled" : "in_progress", workflowProfile: "strict", lastEventId: "e" + i }));
  writeFileSync(ledger, JSON.stringify(tasks));
  migrateProjection(source, ledger);
  const child = spawn(process.execPath, ["scripts/control-server.mjs"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(child, "close");
  t.after(async () => { child.kill(); await closed; });
  let url, errors = "";
  child.stdout.on("data", chunk => { url ||= chunk.toString().match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]; });
  child.stderr.on("data", chunk => { errors += chunk; });
  for (let i = 0; i < 200 && !url; i++) await delay(25);
  assert.ok(url, errors);
  const get = async path => {
    const r = await fetch(url + path, { signal: AbortSignal.timeout(5000) });
    assert.equal(r.status, 200);
    return r.json();
  };
  const [gate, ...lists] = await Promise.all([get("/task-prepare?session_id=fixture&view=gate"),
    ...Array.from({ length: 4 }, () => get("/tasks"))]);
  assert.equal(gate.task_id, "t0");
  for (const list of lists) assert.deepEqual(list.tasks.map(t => t.id), tasks.map(t => t.id).reverse());
  assert.equal((await get("/tasks?limit=3&offset=1")).tasks[0].id, "t73");
  const state = env.TASKCENTER_TASK_RECONCILE_PATH + ".state.json";
  for (let i = 0; i < 200 && !existsSync(state); i++) await delay(25);
  assert.ok(existsSync(state), errors);
  assert.equal((await get("/tasks?task_id=t0")).tasks[0].executionReconciliation.basis, "session_missing");
});
