import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, delimiter, isAbsolute, join, resolve } from "node:path";
import { readFileSync, realpathSync, statSync } from "node:fs";

// A same-name PATH executable or replacement symlink is not an installation identity.
export function isTrustedCliEntry(entry, { installed, aliases, sha256 }) {
  if (![installed, ...aliases].includes(entry)) return false;
  try {
    const target = realpathSync(installed);
    const stat = statSync(target);
    return realpathSync(entry) === target && stat.isFile() && Boolean(stat.mode & 0o111)
      && (!sha256 || createHash("sha256").update(readFileSync(target)).digest("hex") === sha256);
  } catch { return false; }
}

// Fixed installation locations, not an arbitrary executable's basename. Homebrew
// symlinks may resolve into Cellar; the selected entry must still be the installed alias.
export function isTrustedInspectionEntry(entry, { cwd = process.cwd(), path = process.env.PATH || "", allowBuiltins = true } = {}) {
  // No trusted Windows installation inventory is defined yet. Use the normal
  // task gate there rather than guessing executable identities from names.
  if (process.platform === "win32") return false;
  if (typeof entry !== "string" || !entry) return false;
  if (allowBuiltins && ["command", "type", "pwd"].includes(entry)) return true; // shell builtins, never a path
  const name = basename(entry);
  const locations = ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"].map(dir => join(dir, name));
  const candidates = entry.includes("/") ? [isAbsolute(entry) ? entry : resolve(cwd, entry)]
    : path.split(delimiter).map(dir => resolve(cwd, dir || ".", entry));
  // Shell PATH lookup skips non-executable files, but stops at the first executable.
  const selected = candidates.find(candidate => {
    try { const stat = statSync(candidate); return stat.isFile() && Boolean(stat.mode & 0o111); }
    catch { return false; }
  });
  if (codexRgPaths.includes(selected)) return isTrustedCodexRg(selected);
  return Boolean(selected && locations.some(installed => isTrustedCliEntry(selected, { installed, aliases: [] })));
}

const codexRgPaths = [
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/codex-path/rg",
  "/opt/homebrew/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/codex-path/rg",
];
const chatgptRgRequirement = '=identifier "com.openai.codex.rg" and anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2"';

function isTrustedCodexRg(entry) {
  if (process.platform !== "darwin" || !codexRgPaths.includes(entry)) return false;
  try {
    // Only this installed executable is supported, not its containing directory,
    // a project alias, or a replacement symlink. Verify trust, not display output.
    if (realpathSync(entry) !== entry) return false;
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", "-R", chatgptRgRequirement, entry], {
      stdio: "ignore", timeout: 3000,
    });
    return true;
  } catch { return false; }
}
