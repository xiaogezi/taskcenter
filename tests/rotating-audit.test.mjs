import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { appendRotatingAudit } from "../scripts/rotating-audit.mjs";

test("轮转仅保留两份历史，UTF-8按字节计量并收紧权限", t => {
  const dir = mkdtempSync(join(tmpdir(), "audit-rotation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "audit.jsonl");
  for (let i = 0; i < 5; i++) appendRotatingAudit(path, { i, text: "中文" }, 35);
  assert.deepEqual(readdirSync(dir).sort(), ["audit.jsonl", "audit.jsonl.1", "audit.jsonl.2"]);
  for (const [suffix, expected] of [["", 4], [".1", 3], [".2", 2]]) {
    assert.equal(JSON.parse(readFileSync(path + suffix, "utf8")).i, expected);
    if (process.platform !== "win32") assert.equal(statSync(path + suffix).mode & 0o777, 0o600);
  }
});

test("多个Hook进程共享轮转锁，不丢失或破坏JSON行", async t => {
  const dir = mkdtempSync(join(tmpdir(), "audit-concurrent-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "audit.jsonl");
  const children = Array.from({ length: 4 }, (_, writer) => new Promise((resolve, reject) => {
    const code = `import {appendRotatingAudit} from ${JSON.stringify(new URL("../scripts/rotating-audit.mjs", import.meta.url).href)};
      for(let i=0;i<50;i++)appendRotatingAudit(${JSON.stringify(path)},{writer:${writer},i},2000);`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: "inherit" });
    child.on("error", reject); child.on("exit", code => code === 0 ? resolve() : reject(new Error(`writer:${code}`)));
  }));
  await Promise.all(children);
  const rows = readdirSync(dir).flatMap(name => readFileSync(join(dir, name), "utf8").trim().split("\n").map(JSON.parse));
  assert.equal(rows.length, 200);
  assert.equal(new Set(rows.map(row => `${row.writer}:${row.i}`)).size, 200);
});
