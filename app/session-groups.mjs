function cleanTitle(title) {
  return typeof title === "string" ? title.trim().replace(/\s+/g, " ") : "";
}

function workspaceLabel(cwd) {
  const canonical = cleanTitle(cwd).replace(/[\\/]+$/, "");
  if (!canonical) return "Codex 会话";
  return canonical.split(/[\\/]/).filter(Boolean).at(-1) || "Codex 会话";
}

export function sessionDisplayTitle(title, sessionId, cwd = "") {
  const canonical = cleanTitle(title);
  if (canonical) return canonical;
  const suffix = typeof sessionId === "string" && sessionId ? `${sessionId.slice(0, 8)}…` : "未知 ID";
  return `${workspaceLabel(cwd)} · ${suffix}`;
}
