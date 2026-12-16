import { openProjection } from "./task-projection.mjs";
import { taskEventsPath, loadSessionRegistry, loadSessionMerges } from "./task-ledger.mjs";
import { runReconciliation } from "./task-reconciler.mjs";

process.once("disconnect", () => process.exit(1));
function request(message) {
  return new Promise((resolve, reject) => {
    process.once("message", result => result.error ? reject(Error(result.error)) : resolve(result));
    process.send(message);
  });
}

const start = performance.now();
const projection = openProjection(taskEventsPath);
const detached = [];
if (projection) {
  const registry = loadSessionRegistry(), merges = loadSessionMerges();
  const candidates = projection.owners().filter(t => !t.sessionReleased && !t.sessionDetachedAt
    && !registry[merges[t.sessionId] || t.sessionId]);
  for (let i = 0; i < candidates.length; i += 64) {
    const result = await request({ ids: candidates.slice(i, i + 64).map(t => t.id) });
    detached.push(...result.detached);
  }
} else detached.push(...(await request({})).detached);
const result = await runReconciliation({
  detached,
  recordEvent: (event, options, expected) => request({ event, expected }),
});
console.log(JSON.stringify({ event: "reconciliation_complete", actions: result.actions.length,
  notifications: result.notifications.length, elapsed_ms: Math.round(performance.now() - start),
  heap_bytes: process.memoryUsage().heapUsed }));
process.removeAllListeners("disconnect");
process.disconnect();
