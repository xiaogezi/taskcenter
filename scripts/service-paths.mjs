import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const pathKeys = {
  runtimeDir: "TASKCENTER_RUNTIME_DIR",
  logDir: "TASKCENTER_LOG_DIR",
  contextRoot: "TASKCENTER_CONTEXT_ROOT",
};

export function readServicePaths(projectRoot, environment = process.env) {
  const profilePath = join(projectRoot, ".local", "service-paths.json");
  let profile = {};
  let stat;
  try {
    stat = lstatSync(profilePath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (stat) {
    if (!stat.isFile() || stat.size > 16 * 1024) {
      throw new Error("service-paths.json 必须是非符号链接、大小不超过 16 KiB 的普通文件。");
    }
    profile = JSON.parse(readFileSync(profilePath, "utf8"));
    if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
      throw new Error("service-paths.json 必须是对象。");
    }
    for (const [key, value] of Object.entries(profile)) {
      if (!Object.hasOwn(pathKeys, key) || typeof value !== "string" || !isAbsolute(value) || /[\u0000-\u001f]/u.test(value)) {
        throw new Error("service-paths.json 仅接受 runtimeDir、logDir、contextRoot 的绝对路径。");
      }
      const inherited = environment[pathKeys[key]];
      if (inherited && resolve(inherited) !== resolve(value)) {
        throw new Error(`${pathKeys[key]} 与 service-paths.json 冲突；不启动不同路径的实例。`);
      }
    }
  }

  return {
    runtimeDir: resolve(profile.runtimeDir || environment.TASKCENTER_RUNTIME_DIR || join(projectRoot, ".local/runtime")),
    logDir: resolve(profile.logDir || environment.TASKCENTER_LOG_DIR || join(projectRoot, ".local/logs")),
    contextRoot: profile.contextRoot || environment.TASKCENTER_CONTEXT_ROOT || undefined,
  };
}
