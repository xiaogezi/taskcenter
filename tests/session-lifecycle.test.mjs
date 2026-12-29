import test from "node:test";
import assert from "node:assert/strict";
import { recommendSessionLifecycle, machineHandoff, recommendTaskClose } from "../scripts/session-lifecycle.mjs";

test("机器交接包保留 task 身份，转义密集长字段仍不超过 2KB", () => {
  const packet = machineHandoff({ id: "task-1", sessionId: "s1", goal: "\u0000".repeat(1000), nextAction: "\u0000".repeat(1000), currentSubject: { type: "artifact", value: "\u0000".repeat(500) } });
  assert.equal(packet.task_id, "task-1");
  assert.ok(Buffer.byteLength(JSON.stringify(packet)) <= 2048);
});

const task = {
  title: "实现用量治理",
  goal: "生成可靠的用量报告",
  scope: ["Session JSONL", "Task ledger"],
  currentSubject: { type: "git_worktree_snapshot", value: "snapshot-1" },
  changedFiles: ["scripts/usage-report.mjs"],
  verificationStatus: "passed",
  reviewStatus: "pending",
  openQuestions: ["官方费率缺失"],
  nextAction: "补充独立审查",
  status: "in_progress",
};

test("无生命周期信号时继续当前 Session", () => {
  const result = recommendSessionLifecycle({ usage: { alerts: [] }, tasks: [task], currentTask: task });
  assert.equal(result.action, "continue_current_session");
  assert.equal(result.handoff, "");
});

test("压缩或用量压力建议新建 Codex Session 并生成有界交接包", () => {
  const result = recommendSessionLifecycle({
    usage: { alerts: [{ code: "COMPRESSED_AFTER_MAIN_PHASE" }, { code: "MODEL_CONTINUATIONS_HIGH" }] },
    tasks: [task], currentTask: task,
  });
  assert.equal(result.action, "recommend_new_codex_session");
  assert.match(result.handoff, /目标：生成可靠的用量报告/);
  assert.match(result.handoff, /顺序承载多个任务/);
  assert.ok(Buffer.byteLength(result.handoff) <= 2_048);
});

test("项目变化要求先交接", () => {
  const result = recommendSessionLifecycle({ usage: { projectChanged: true, alerts: [] }, tasks: [task], currentTask: task });
  assert.equal(result.action, "require_handoff_before_continue");
  assert.deepEqual(result.reasons, ["project_changed"]);
});

test("相邻正式任务目标变化可继续同一 Session", () => {
  const result = recommendSessionLifecycle({
    usage: { alerts: [] },
    tasks: [
      { ...task, goal: "完成用量报告", createdAt: "2026-08-20T00:00:00Z", status: "done_claimed" },
      { ...task, goal: "实现登录页面", createdAt: "2026-08-20T01:00:00Z", status: "in_progress" },
    ],
  });
  assert.equal(result.action, "continue_current_session");
  assert.deepEqual(result.reasons, []);
});

test("同一 Session 完成多个独立任务时仍可继续创建新任务", () => {
  const result = recommendSessionLifecycle({
    usage: { alerts: [] },
    tasks: [{ ...task, status: "done_claimed" }, { ...task, title: "另一交付", status: "verified" }],
  });
  assert.equal(result.action, "continue_current_session");
  assert.match(result.taskSemantics, /顺序承载多个/);
});


test("task_close 按新目标、上下文和预计续轮给出建议", () => {
  for (const context_large of [false, true]) {
    for (const expected_more_rounds of [false, true]) {
      assert.equal(recommendTaskClose({ new_independent_goal: true, context_large, expected_more_rounds }).action, context_large && expected_more_rounds ? "recommend_compact" : "continue");
      assert.equal(recommendTaskClose({ context_large, expected_more_rounds }).action, context_large && expected_more_rounds ? "recommend_compact" : "continue");
    }
  }
  assert.equal(recommendTaskClose().action, "continue");
});

test("长变更清单不能挤掉任务身份、验证、未决问题和下一步",()=>{
  const long={...task,id:"task-20261228-1",changedFiles:Array.from({length:70},(_,i)=>"src/很长的文件夹路径/".repeat(5)+i+".mjs")};
  const handoff=recommendSessionLifecycle({usage:{projectChanged:true},currentTask:long}).handoff;
  for(const text of ["任务ID：task-20261228-1","目标：生成可靠的用量报告","下一步：补充独立审查","验证=passed","审查=pending","官方费率缺失","顺序承载多个任务","另有 67 项"])assert.ok(handoff.includes(text),text);
  assert.ok(Buffer.byteLength(handoff)<=2048);
});

test("极端长 Unicode 字段仍保留关键交接标签，且不切坏字符",()=>{
  const long={...task,id:"task-abc",goal:"😀".repeat(1000),nextAction:"下一步".repeat(1000),currentSubject:{type:"snapshot",value:"🧩".repeat(500)},
    scope:Array(30).fill("约束".repeat(100)),openQuestions:Array(10).fill("未决".repeat(100)),changedFiles:Array(70).fill("变化".repeat(100))};
  const h=recommendSessionLifecycle({usage:{projectChanged:true},currentTask:long}).handoff;
  for(const key of ["任务ID：task-abc","目标：","当前 Subject/Revision：","下一步：","验证和审查结果：","未决问题：","语义边界："])assert.ok(h.includes(key),key);
  assert.ok(Buffer.byteLength(h)<=2048);assert.ok(!h.includes("�"));
});

test("机器接力省略第4项时显式要求查原任务",()=>{
  const short=["1","2","3","4"];
  const input={id:"task-id",sessionId:"session-id",nonGoals:short,changedFiles:short,openQuestions:short,nextAction:"continue"};
  const packet=machineHandoff(input);
  assert.equal(packet.task_id,input.id);
  assert.equal(packet.details_in_task,true);
  for(const field of ["constraints","changed_files","unresolved"])assert.deepEqual(packet[field],short.slice(0,3));
  assert.ok(Buffer.byteLength(JSON.stringify(packet))<=2048);
});
test("机器接力字段截断也显式要求查原任务",()=>{
  for(const input of [{goal:"目标".repeat(100)},{nextAction:"下一步".repeat(100)},{openQuestions:["问题".repeat(100)]},{nonGoals:["约束".repeat(100)]},{changedFiles:["文件".repeat(100)]}]){
    const packet=machineHandoff({id:"stable-task",...input});
    assert.equal(packet.task_id,"stable-task");assert.equal(packet.details_in_task,true);
    assert.ok(Buffer.byteLength(JSON.stringify(packet))<=2048);
    assert.ok(!JSON.stringify(packet).includes("�"));
  }
});
test("无省略的短机器接力仍保留原完整合同",()=>{
  const input={id:"task-id",sessionId:"session-id",goal:"goal",nonGoals:["one"],changedFiles:["file"],openQuestions:["question"],nextAction:"continue"};
  const packet=machineHandoff(input);
  assert.equal(packet.details_in_task,undefined);
  assert.equal(packet.next_action,input.nextAction);
  assert.deepEqual(packet.unresolved,input.openQuestions);
  assert.deepEqual(packet.constraints,input.nonGoals);
});
