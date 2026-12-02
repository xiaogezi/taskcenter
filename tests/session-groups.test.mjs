import assert from "node:assert/strict";
import test from "node:test";
import { sessionDisplayTitle } from "../app/session-groups.mjs";

test("同步标题保留真实名称并为缺失标题使用工作区和原生会话 ID", () => {
  assert.equal(sessionDisplayTitle(" TaskCenter   任务 ", "session-1"), "TaskCenter 任务");
  assert.equal(sessionDisplayTitle("", "019ffae8-80bf-7aa2-88ab-8746b37d7b6f"), "Codex 会话 · 019ffae8…");
  assert.equal(sessionDisplayTitle("", "019ffae8-80bf-7aa2-88ab-8746b37d7b6f", "/work/ReqRadar"), "ReqRadar · 019ffae8…");
});
