import { closeSync, existsSync, fsyncSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { eventStore, journalEvent, storePaths } from "./task-event-store.mjs";

function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try { fn(); db.exec("COMMIT"); }
  catch (error) { db.exec("ROLLBACK"); throw error; }
}

function publish(path, write) {
  const tmp = path + ".projection.tmp";
  const fd = openSync(tmp, "w", 0o600);
  try { write(fd); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
  if (process.platform === "win32") return;
  const dir = openSync(dirname(path), "r");
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

function put(db, tasks, initial = false) {
  const insert = db.prepare(`INSERT INTO task_current(id,session,status,archived,context,previous,payload)
    VALUES(?,?,?,?,?,?,?) ${initial ? "" : `ON CONFLICT(id) DO UPDATE SET session=excluded.session,status=excluded.status,
      archived=excluded.archived,context=excluded.context,previous=excluded.previous,payload=excluded.payload`}`);
  for (const task of tasks) {
    if (!task.id || typeof task.id !== "string") throw Error("INVALID_PROJECTION_ID");
    insert.run(task.id, task.sessionId || "", task.status || "", Number(Boolean(task.archivedAt)),
      task.contextTaskId || "", task.previousTaskId || "", JSON.stringify(task));
  }
}

// Only the offline supervisor may finish an interrupted append. An incomplete or
// unrelated suffix must never be interpreted as a committed state transition.
function recover(store) {
  const pending = store.meta("projection_pending");
  if (!pending) return;
  const { offset, suffix, tasks } = JSON.parse(pending);
  const size = statSync(store.source).size;
  if (size !== offset) {
    const bytes = Buffer.from(suffix);
    const actual = Buffer.alloc(bytes.length);
    const fd = openSync(store.source, "r");
    try {
      if (size !== offset + bytes.length || readSync(fd, actual, 0, actual.length, offset) !== actual.length
        || !actual.equals(bytes)) throw Error("TASK_PROJECTION_JOURNAL_MISMATCH");
    } finally { closeSync(fd); }
    store.sync();
  }
  transaction(store.db, () => {
    if (size !== offset) put(store.db, tasks);
    store.setMeta("projection_pending", "");
  });
}

// Check before event migration can replace an existing database.
export function guardProjectionMarker(source) {
  const { marker, database } = storePaths(source);
  if (existsSync(marker) || !existsSync(database)) return;
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='task_current'").get())
      throw Error("TASK_PROJECTION_MARKER_MISSING");
  } finally { db.close(); }
}

// Called with the old writer stopped, before any children are launched.
export function migrateProjection(source, ledger, rollback = false) {
  const marker = storePaths(source).marker;
  guardProjectionMarker(source);
  if (!existsSync(marker) && rollback) return;
  const config = JSON.parse(readFileSync(marker, "utf8"));
  const store = eventStore(source);
  const { db } = store;
  const version = store.meta("projection_version");
  if (config.projection === 1) {
    if (version !== "1" && version !== "importing") throw Error("TASK_PROJECTION_MISSING");
    db.prepare("SELECT id FROM task_current LIMIT 1").get();
    if (version === "importing") store.setMeta("projection_version", 1);
    recover(store);
    if (!rollback) return;
    publish(ledger, fd => {
      writeFileSync(fd, "[\n");
      let first = true;
      const rows = db.prepare("SELECT payload FROM task_current ORDER BY rowid");
      for (const { payload } of rows.iterate()) {
        writeFileSync(fd, (first ? "" : ",\n") + payload);
        first = false;
      }
      writeFileSync(fd, "\n]\n");
    });
    delete config.projection;
  } else {
    if (config.projection !== undefined) throw Error("TASK_PROJECTION_VERSION");
    const existing = db.prepare("SELECT 1 FROM sqlite_master WHERE name='task_current'").get();
    if (((existing || version !== undefined) && !["rolled_back", "importing"].includes(version))
      || store.meta("projection_pending")) throw Error("TASK_PROJECTION_MARKER_MISMATCH");
    if (rollback) return;
    if (!existsSync(ledger) && db.prepare("SELECT 1 FROM events WHERE type='task.create' LIMIT 1").get())
      throw Error("TASK_LEDGER_RECOVERY_REQUIRED");
    const tasks = existsSync(ledger) ? JSON.parse(readFileSync(ledger, "utf8")) : [];
    if (!Array.isArray(tasks)) throw Error("INVALID_TASK_LEDGER");
    transaction(db, () => {
      db.exec(`CREATE TABLE IF NOT EXISTS task_current(id TEXT PRIMARY KEY,session TEXT,status TEXT,
        archived INTEGER,context TEXT,previous TEXT,payload TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS current_owner ON task_current(session,archived);
        CREATE INDEX IF NOT EXISTS current_visible ON task_current(archived,status);
        CREATE INDEX IF NOT EXISTS current_order ON task_current(archived);
        CREATE INDEX IF NOT EXISTS current_context ON task_current(context);
        CREATE INDEX IF NOT EXISTS current_previous ON task_current(previous);
        DELETE FROM task_current;`);
      put(db, tasks, true);
      const rows = db.prepare("SELECT payload FROM task_current ORDER BY rowid");
      let i = 0;
      for (const { payload } of rows.iterate()) {
        if (JSON.stringify(tasks[i++]) !== payload) throw Error("TASK_PROJECTION_MISMATCH");
      }
      if (i !== tasks.length) throw Error("TASK_PROJECTION_COUNT");
      store.setMeta("projection_version", "importing");
      store.setMeta("projection_pending", "");
    });
    config.projection = 1;
  }
  publish(marker, fd => writeFileSync(fd, JSON.stringify(config) + "\n"));
  store.setMeta("projection_version", rollback ? "rolled_back" : 1);
}

export function openProjection(source) {
  const marker = storePaths(source).marker;
  const version = existsSync(marker) ? JSON.parse(readFileSync(marker, "utf8")).projection : undefined;
  if (version === undefined && process.env.TASKCENTER_PROJECTION_REQUIRED === "1")
    throw Error("TASK_PROJECTION_MARKER_MISSING");
  if (version === undefined) return null;
  if (version !== 1) throw Error("TASK_PROJECTION_VERSION");
  // Hook processes import registry helpers too. They must not open a writer
  // connection merely to inspect Session metadata.
  let cached;
  function connection() {
    if (cached) return cached;
    const store = eventStore(source);
    if (store?.meta("projection_version") !== "1") throw Error("TASK_PROJECTION_MISSING");
    cached = store;
    return store;
  }
  return {
    rows(where = "1", args = [], order = "ORDER BY rowid") {
      const stmt = connection().db.prepare(`SELECT payload FROM task_current WHERE ${where} ${order}`);
      return Array.from(stmt.iterate(...args), row => JSON.parse(row.payload));
    },
    *snapshot() {
      // A dedicated read snapshot tolerates control writes between HTTP drains.
      this.assertReady();
      const reader = new DatabaseSync(storePaths(source).database, { readOnly: true });
      try {
        const stmt = reader.prepare("SELECT payload FROM task_current WHERE archived=0 ORDER BY rowid DESC");
        for (const row of stmt.iterate()) yield JSON.parse(row.payload);
      } finally { reader.close(); }
    },
    owners(ids) {
      const filter = ids ? " AND id IN (SELECT value FROM json_each(?))" : "";
      return connection().db.prepare(`SELECT id, session AS sessionId, json_extract(payload,'$.sessionReleased') AS sessionReleased,
        json_extract(payload,'$.sessionDetachedAt') AS sessionDetachedAt FROM task_current WHERE archived=0 AND status<>'removed'${filter}`).all(...(ids ? [JSON.stringify(ids)] : []));
    },
    recover() { recover(connection()); },
    batch(cursor) {
      return connection().db.prepare("SELECT rowid,payload FROM task_current WHERE archived=0 AND rowid>? ORDER BY rowid LIMIT 64").all(cursor);
    },
    count(where, args) {
      return connection().db.prepare(`SELECT count(*) AS n FROM task_current WHERE ${where}`).get(...args).n;
    },
    update(tasks) { this.assertReady(); const { db } = connection(); transaction(db, () => put(db, tasks)); },
    append(events, tasks) {
      // Persist only the affected rows before fsync. The event index and new
      // projection become visible together in the existing append transaction.
      this.assertReady();
      const store = connection(), { db } = store;
      const suffix = events.map(event => JSON.stringify(journalEvent(event)) + "\n").join("");
      store.setMeta("projection_pending", JSON.stringify({ offset: statSync(source).size, suffix, tasks }));
      try {
        store.append(events, () => {
          put(db, tasks);
          store.setMeta("projection_pending", "");
        });
      } catch (error) {
        // A failed append may already have durable bytes. Resolve that ambiguity
        // before serving another gate request, never re-issue the command here.
        recover(store);
        throw error;
      }
    },
    assertReady() {
      if (connection().meta("projection_pending")) throw Error("TASK_PROJECTION_RECOVERY_REQUIRED");
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv[2] !== "--rollback" || !process.argv[3]) throw Error("Expected --rollback <data-root>");
  const root = resolve(process.argv[3]);
  migrateProjection(join(root, "task-events.jsonl"), join(root, "task-ledger.json"), true);
}
