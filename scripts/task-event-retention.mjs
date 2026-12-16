import { resolve } from "node:path";
import { statSync, readFileSync } from "node:fs";
import { openProjection } from "./task-projection.mjs";
import { eventStore, TOOL_ARCHIVE_DAYS } from "./task-event-store.mjs";

const args = process.argv.slice(2);
const allowed = new Set(["--archive-tool-calls", "--dry-run", "--vacuum", "--days"]);
for (let i = 0; i < args.length; i++) {
  if (!allowed.has(args[i])) throw new Error("UNKNOWN_RETENTION_ARGUMENT");
  if (args[i] === "--days") {
    if (!/^\d+$/.test(args[++i] || "")) throw new Error("INVALID_ARCHIVE_DAYS");
  }
}
if (args.includes("--vacuum") && !args.includes("--archive-tool-calls")) throw new Error("VACUUM_REQUIRES_ARCHIVE_MODE");
const started = performance.now();
const source = resolve(process.env.TASKCENTER_TASK_EVENTS_PATH || "data/task-events.jsonl");
const store = eventStore(source);
if (store) {
  try {
    store.sync();
    const before = statSync(`${source}.sqlite`).size;
    const cold = args.includes("--archive-tool-calls");
    const dryRun = args.includes("--dry-run");
    const result = cold ? store.archiveToolCalls({
      tasks: () => openProjection(source)?.rows("archived=1") ?? JSON.parse(readFileSync(resolve(process.env.TASKCENTER_TASK_LEDGER_PATH || "data/task-ledger.json"), "utf8")),
      days: args.includes("--days") ? Number(args[args.indexOf("--days") + 1]) : TOOL_ARCHIVE_DAYS, dryRun,
    }) : dryRun ? { dry_run: true } : store.retain();
    if (!dryRun && args.includes("--vacuum")) store.db.exec("VACUUM; PRAGMA wal_checkpoint(TRUNCATE)");
    console.log(JSON.stringify({ event: cold ? "task_tool_cold_archive" : "task_tool_retention", ...result,
      sqlite_bytes_before: before, sqlite_bytes_after: statSync(`${source}.sqlite`).size,
      elapsed_ms: Math.round(performance.now() - started) }));
  } finally { store.close(); }
}
