import test from "node:test";
import assert from "node:assert/strict";
import { inspectionWords, inspectionBatch } from "../scripts/inspection-command.mjs";

test("只读命令解析保留引号内正则并识别拼接参数", () => {
  assert.deepEqual(inspectionWords("rtk rg -n 'foo|bar;baz' README.md"), ["rtk", "rg", "-n", "foo|bar;baz", "README.md"]);
  assert.deepEqual(inspectionWords('rg --pre="touch sentinel" x'), ["rg", "--pre=touch sentinel", "x"]);
  assert.deepEqual(inspectionWords("rg '$(literal)' x"), ["rg", "$(literal)", "x"]);
});

test("批处理只拆分未引用运算符，heredoc 必须完整且字面量", () => {
  assert.equal(inspectionBatch("rg 'a|b' x | head -10 && git status").length, 3);
  assert.deepEqual(inspectionBatch("cat <<'EOF'\n$(literal)\nEOF"), [{ words: ["cat"], heredoc: true }]);
  for (const command of ["cat <<'EOF'\nx", "cat <<EOF\n$(touch x)\nEOF", "cat <<'EOF'\nx\nEOF\ntouch x", "pwd & ls", "pwd || ls", "pwd |", "pwd >x", "pwd && $(touch x)"]) assert.equal(inspectionBatch(command), null, command);
});

test("普通本地批处理可在分隔符后换行，保留全部命令及原有上限", () => {
  const local = { allowLineBreaks: true };
  const command = "pwd &&\n  ls;\n\nsed -n '1p;3p' README.md |\n head -1";
  assert.equal(inspectionBatch(command), null);
  assert.deepEqual(inspectionBatch(command, local).map(({ words }) => words), [
    ["pwd"], ["ls"], ["sed", "-n", "1p;3p", "README.md"], ["head", "-1"],
  ]);
  assert.equal(inspectionBatch(Array(32).fill("pwd").join("\n\n"), local).length, 32);
  for (const cmd of [
    Array(33).fill("pwd").join("\n\n"), "pwd &&\n", "pwd |\n", "pwd;\n; ls", "pwd &\nls",
    "pwd ||\nls", "pwd |&\nls", "pwd &&\n$(whoami)", "pwd &&\nls > out", "pwd &&\nls 'a\nb'",
  ]) assert.equal(inspectionBatch(cmd, local), null, cmd);
});

test("执行语法及不完整引号不能进入 L0", () => {
  for (const cmd of ['rg x | head', 'rg "$(touch x)" .', 'rg `pwd` .', 'rg x > out', 'rg x; pwd', 'rg "$PATTERN" .', "rg 'unterminated", 'rg x\npwd', 'cat <(pwd)', 'cat *.json']) assert.equal(inspectionWords(cmd), null, cmd);
});
