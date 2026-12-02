import assert from "node:assert/strict";
import test from "node:test";
import { currentMaintenanceAction, safeActionText } from "../scripts/ai-maintenance.mjs";

test("当前行动来自账本阶段，过期心跳不宣称正在执行", () => {
  const actions = { task: { task_id: "task", status: "running", analysis: { summary: "发现异常" }, latest_operation: { summary: "运行命令：npm test" } } };
  const tasks = [{ id: "task", title: "修复服务", currentStep: "验证修复", nextAction: "提交证据" }];
  assert.equal(currentMaintenanceAction(actions, tasks, {}, false).title, "修复服务");
  assert.equal(currentMaintenanceAction(actions, tasks, {}, false).step, "验证修复");
  assert.equal(currentMaintenanceAction(actions, tasks, {}, true).phase, "stale");
  assert.equal(currentMaintenanceAction({}, tasks, {}, false), null);
});

test("历史行动展示仍隐藏敏感字段和本机路径", () => {
  assert.equal(safeActionText("/Users/example/private.txt"), "[local-path]");
  assert.equal(safeActionText("echo token=abc"), "[敏感参数已隐藏]");
});
