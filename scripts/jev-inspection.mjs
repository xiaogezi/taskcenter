import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { inspectionWords } from "./inspection-command.mjs";
import { isTrustedCliEntry } from "./trusted-cli-identity.mjs";

// Reviewed report and explore branches and their local imports; upgrades require re-audit.
const jevReportArtifacts = {
  "scripts/jev-decision.mjs": "0453e40089f60d34aa26e32e945a0f23056de635aa66d83e6565aec729ad0c06",
  "mcp/client/jev-decisions.mjs": "20bffe2c3172ddde667222641900e069a36cdf4b67aa8d609e529b35075f347c",
  "mcp/runtime/file-lease.mjs": "6ecf9cde384d6d47cbe5098db0ec3a6e65896ae3d160a9d9cc53ae32179519f0",
  "mcp/runtime/path-safety.mjs": "f2c42a58f1b2148a77e56ce1d1526c2ff0b10d6e89ba42931a8afa3b4efdd7d2",
};

function trustedJevEntry(entry, { home = homedir(), env = process.env, artifacts = jevReportArtifacts, onMismatch } = {}) {
  const agyNodePath = join(home, ".gemini/antigravity/lib/node_modules");
  if (env.NODE_OPTIONS || (env.NODE_PATH && env.NODE_PATH !== agyNodePath)) return null;
  const root = join(home, "Documents/project/ProjectContextAgent");
  const installed = join(root, "scripts/jev-decision.mjs");
  if (!isTrustedCliEntry(entry, { installed, aliases: [join(home, ".local/bin/jev-decision")] })) return null;
  let mismatch;
  try {
    const canonicalRoot = realpathSync(root);
    for (const [path, hash] of Object.entries(artifacts)) {
      if (realpathSync(join(root, path)) !== join(canonicalRoot, path)) return null;
      if (createHash("sha256").update(readFileSync(join(root, path))).digest("hex") !== hash) {
        mismatch = path;
        break;
      }
    }
  } catch { return null; }
  if (mismatch) { onMismatch?.(mismatch); return null; }
  return installed;
}

export function isReadOnlyJev(tokens, options) {
  if (tokens[1] !== "report" || tokens.length < 2 || tokens.length > 3
    || tokens.length === 3 && !/^[A-Za-z0-9_:.-]{1,160}$/.test(tokens[2])
    || tokens[2]?.startsWith("-")) return false;
  return Boolean(trustedJevEntry(tokens[0], options));
}

export function explorationArgs(command) {
  if (typeof command !== "string" || Buffer.byteLength(command) > 24000) return null;
  const tokens = inspectionWords(command);
  if (!tokens) return null;
  const args = ["rtk", "/opt/homebrew/bin/rtk"].includes(tokens[0]) && tokens[1] === "proxy" ? tokens.slice(2) : tokens;
  return ["jev-decision", "jev-decision.mjs"].includes(args[0]?.split("/").at(-1)) && args[1] === "explore" ? args : null;
}

export function explorationCommand(command, sessionId, turnId, options) {
  const args = explorationArgs(command);
  if (!args) return null;
  const [entry, subcommand, payload] = args;
  if (subcommand !== "explore" || args.length !== 3) return null;
  const id = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  if (!id.test(sessionId) || !id.test(turnId)) return null;
  const installed = trustedJevEntry(entry, { ...options, onMismatch(path) {
    throw new Error(`JEV_AUDIT_FINGERPRINT_MISMATCH：${path} 与已审核 SHA-256 不一致，Jev explore 未执行。请复核依赖变更后更新 scripts/jev-inspection.mjs 的审计指纹并运行测试；创建任务或重试不会修复指纹，勿跳过校验。`);
  } });
  if (!installed) return null;
  let input;
  try { input = JSON.parse(payload); } catch { return null; }
  if (!input || typeof input !== "object" || Array.isArray(input)
    || ["session_id", "turn_id", "task_id"].some(key => Object.hasOwn(input, key))) return null;
  // The host replaces the complete command. No caller-supplied path, redirection or shell expansion survives.
  return [process.execPath, installed, "explore", sessionId, turnId, JSON.stringify(input)]
    .map(value => "'" + value.replaceAll("'", "'\"'\"'") + "'").join(" ");
}

export function agyExplorationAllowed(command, sessionId, options = {}) {
  const args = explorationArgs(command);
  if (!args || args.length !== 3) return false;
  const [entry, , payload] = args;
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionId)) return false;
  const brainDir = join(options.home || homedir(), ".gemini/antigravity/brain", sessionId.toLowerCase());
  try {
    const stat = lstatSync(brainDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  } catch { return false; }
  if (!trustedJevEntry(entry, { ...options, onMismatch(path) {
    throw new Error(`JEV_AUDIT_FINGERPRINT_MISMATCH：${path} 与已审核 SHA-256 不一致，Jev explore 未执行。请复核依赖变更后更新 scripts/jev-inspection.mjs 的审计指纹并运行测试；创建任务或重试不会修复指纹，勿跳过校验。`);
  } })) return false;
  let input;
  try { input = JSON.parse(payload); } catch { return false; }
  return Boolean(input && typeof input === "object" && !Array.isArray(input)
    && !["session_id", "turn_id", "task_id"].some(key => Object.hasOwn(input, key)));
}

export const jevRerankArtifacts = {
  "jev-rerank": "4f478a3fa6e050bd358587923dfe94f4ea2f4c355b0db683bca58a0a4a165142",
  "jev_rerank.py": "1982c4214321df3260bad1922befef23e38fd64f12c333ebf4aec59d8c5bbf13",
};

export function trustedRerankEntry(entry, { home = homedir(), env = process.env, artifacts = jevRerankArtifacts, onMismatch } = {}) {
  if (env.PYTHONSTARTUP || env.PYTHONPATH || env.PYTHONHOME) return null;
  const root = join(home, "Documents/project/jev-rerank");
  const installed = join(root, "jev-rerank");
  const python = join(root, "jev_rerank.py");
  const aliases = [join(home, ".local/bin/jev-rerank")];
  let resolvedEntry = entry;
  if (entry === "jev-rerank") {
    const dirs = String(env.PATH || "").split(delimiter).filter(Boolean);
    resolvedEntry = dirs.map(dir => resolve(dir, "jev-rerank")).find(candidate => {
      try { const stat = statSync(candidate); return stat.isFile() && Boolean(stat.mode & 0o111); }
      catch { return false; }
    }) || "";
  }
  let canonicalRoot, mismatch;
  try {
    canonicalRoot = realpathSync(root);
    if (resolvedEntry === python) {
      if (realpathSync(resolvedEntry) !== join(canonicalRoot, "jev_rerank.py")) return null;
    } else if (!isTrustedCliEntry(resolvedEntry, { installed, aliases })) return null;
    for (const [path, hash] of Object.entries(artifacts)) {
      if (realpathSync(join(root, path)) !== join(canonicalRoot, path)) return null;
      if (createHash("sha256").update(readFileSync(join(root, path))).digest("hex") !== hash) {
        mismatch = path;
        break;
      }
    }
  } catch { return null; }
  if (mismatch) { onMismatch?.(mismatch); return null; }
  return installed;
}

export function isReadOnlyJevRerank(tokens, options) {
  return tokens.length === 2 && tokens[1] === "--version" && Boolean(trustedRerankEntry(tokens[0], options));
}

export function rerankExplorationArgs(command) {
  if (typeof command !== "string" || Buffer.byteLength(command) > 200000) return null;
  const tokens = inspectionWords(command);
  if (!tokens) return null;
  const args = ["rtk", "/opt/homebrew/bin/rtk"].includes(tokens[0]) && tokens[1] === "proxy" ? tokens.slice(2) : tokens;
  return ["jev-rerank", "jev_rerank.py"].includes(args[0]?.split("/").at(-1))
    && args.slice(1).some(arg => arg === "--json" || arg.startsWith("--json=")) ? args : null;
}

export function rerankExplorationAllowed(command, options = {}) {
  const args = rerankExplorationArgs(command);
  if (!args) return false;
  if (!trustedRerankEntry(args[0], { ...options, onMismatch(path) {
    throw new Error(`JEV_RERANK_AUDIT_FINGERPRINT_MISMATCH：${path} 与已审核 SHA-256 不一致，jev-rerank 未执行。请复核变更后更新 scripts/jev-inspection.mjs 的审计指纹并运行测试；创建任务或重试不会修复指纹，勿跳过校验。`);
  } })) return false;
  let mode = "code", payload, jsonCount = 0;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--mode" || arg.startsWith("--mode=")) {
      mode = arg === "--mode" ? args[++i] : arg.slice("--mode=".length);
      if (!["code", "text", "image"].includes(mode)) return false;
    } else if (arg === "--no-log") {
      continue;
    } else if (arg === "--model") {
      if (!/^[A-Za-z0-9_.-]{1,100}$/.test(args[++i] || "")) return false;
    } else if (arg === "--timeout") {
      const timeout = Number(args[++i]);
      if (!Number.isFinite(timeout) || timeout <= 0) return false;
    } else if (arg === "--json" || arg.startsWith("--json=")) {
      jsonCount++;
      payload = arg === "--json" ? args[++i] : arg.slice("--json=".length);
      if (typeof payload !== "string" || !payload.length) return false;
    } else return false;
  }
  if (jsonCount !== 1) return false;
  let data;
  try { data = JSON.parse(payload); } catch { return false; }
  if (!data || typeof data !== "object" || Array.isArray(data)
    || typeof data.query !== "string" || !data.query.trim()
    || !Array.isArray(data.candidates) || data.candidates.length < 1 || data.candidates.length > 100) return false;
  const sensitive = /(?:^|[/\\])(?:auth\.json|\.env(?:\.[^/\\]+)?|id_rsa|id_ed25519)(?:$|[/\\])/;
  return data.candidates.every(candidate => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
    if (mode !== "image") return !Object.hasOwn(candidate, "image");
    return typeof candidate.image === "string" && isAbsolute(candidate.image) && !sensitive.test(candidate.image);
  });
}
