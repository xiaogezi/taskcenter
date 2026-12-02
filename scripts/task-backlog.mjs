import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const args = process.argv.slice(2);
const value = flag => args[args.indexOf(flag) + 1];
const file = args.includes("--plan") ? resolve(value("--plan")) : null;
const server = `http://127.0.0.1:${Number(process.env.TASKCENTER_CONTROL_PORT || 3001)}`;
if (args.includes("--offline") && args.includes("--execute")) throw new Error("Offline mode is read-only");
let result;
if (args.includes("--offline")) {
  const { previewBacklog } = await import("./backlog-maintenance.mjs");
  result = await previewBacklog();
} else {
  const execute = args.includes("--execute");
  if (execute && !file) throw new Error("Execute requires --plan from a prior dry-run");
  const response = await fetch(`${server}/task-backlog`, execute ? { method: "POST", headers: {
    "Content-Type": "application/json", "X-TaskCenter-Action": "delegate", Origin: `http://localhost:${Number(process.env.TASKCENTER_WEB_PORT || 3000)}`,
  }, body: JSON.stringify({ plan_id: JSON.parse(readFileSync(file, "utf8")).plan_id,
    mode: args.includes("--archive-stale") ? "archive_stale" : args.includes("--unarchive-auto") ? "unarchive_auto" : args.includes("--revoke-auto") ? "revoke_auto" : "accept_ready" }) } : {});
  result = await response.json();
  if (!response.ok || result.failed) process.exitCode = 1;
}
if (!args.includes("--execute") && file) writeFileSync(file, JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
console.log(JSON.stringify(args.includes("--full") ? result : { ...result, auto_accept: undefined, revoke: undefined, archive: undefined, unarchive: undefined, strict_tasks: undefined,
  results: result.results?.filter(item => !item.accepted) }, null, 2));
