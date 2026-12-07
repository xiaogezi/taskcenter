import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// Hook subprocesses share the Context audit: serialize rotation with append so
// another writer cannot append to an inode that is about to be discarded.
export function appendRotatingAudit(path, value, maxBytes, { lockTimeoutMs = 5_000 } = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = `${path}.lock`;
  const deadline = Date.now() + lockTimeoutMs;
  for (;;) {
    try { mkdirSync(lock, { mode: 0o700 }); break; }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        const pid = Number(readFileSync(`${lock}/pid`, "utf8"));
        try { process.kill(pid, 0); }
        catch (error) { if (error.code === "ESRCH") { rmSync(lock, { recursive: true }); continue; } }
      } catch (error) { if (error.code !== "ENOENT") throw error; }
      if (Date.now() >= deadline) throw new Error("AUDIT_LOCK_TIMEOUT");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    writeFileSync(`${lock}/pid`, String(process.pid), { mode: 0o600 });
    const line = `${JSON.stringify(value)}\n`;
    if (existsSync(path) && statSync(path).size + Buffer.byteLength(line) > maxBytes) {
      rmSync(`${path}.2`, { force: true });
      if (existsSync(`${path}.1`)) renameSync(`${path}.1`, `${path}.2`);
      renameSync(path, `${path}.1`);
    }
    appendFileSync(path, line, { mode: 0o600 });
    for (const file of [path, `${path}.1`, `${path}.2`]) if (existsSync(file)) chmodSync(file, 0o600);
  } finally { rmSync(lock, { recursive: true }); }
}
