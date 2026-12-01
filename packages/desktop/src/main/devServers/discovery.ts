/**
 * 静态发现：从项目根的 package.json 加一堆配置文件猜出 dev server（spec:
 * docs/specs/desktop/desktop-dev-servers.md SD1-SD5 / 场景 19-23）。
 *
 * 为什么只做静态、只看顶层：这条路径要「不调模型、不耗额度、不阻塞面板」（场景 19），
 * 任何要读依赖图或起子进程的做法都违背它；monorepo 里服务在各子包时由用户手写配置或
 * 让对话里的 agent 去读（边界情况），所以这里刻意**不递归子包**。
 *
 * 为什么不缓存（SD5）：配置为空时每次进空页都要反映磁盘现状（用户刚 npm init 完就
 * 该认出来），一次磁盘扫描是毫秒级，缓存只会带来「明明有 package.json 却是空的」。
 *
 * 候选也要过校验（SD4）：不合规的候选仍然返回，但带上 blockedReason，webview 据此
 * 显示不可用并说明原因，而不是给一个点下去必然失败的「用这个」。
 */

import path from "node:path";
import { promises as fs } from "node:fs";

import type {
  DevServerBlockedReason,
  DevServerCandidate,
} from "wave-webview-fixtures";

import {
  DEFAULT_PORT,
  DEV_SERVER_NAME_PATTERN,
  MAX_PORT,
  MIN_PORT,
} from "./types";

/** 脚本名按这个顺序取第一个命中的（SD2）。 */
const SCRIPT_PREFERENCE = ["dev", "start", "serve", "develop"];

/**
 * 锁文件 → 包管理器（SD1）。顺序有意义：一个仓库里同时躺着多份锁文件时，
 * 按「pnpm > yarn > bun > npm」取第一个，与业界习惯一致（package-lock.json
 * 常常是工具顺手生成的残留）。
 */
const LOCKFILE_RUNNERS: ReadonlyArray<readonly [string, string]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lockb", "bun"],
  ["bun.lock", "bun"],
  ["package-lock.json", "npm"],
];

/**
 * 允许执行的包管理器。bun 也放进来（它的 lockfile 一样能推断出来），
 * 其余（cargo / go / 用户手写的任意可执行文件）在静态发现这条路上判为
 * runner-not-allowed——候选要一键落成配置并立即启动，白名单之外的东西我们不替用户赌。
 */
const ALLOWED_RUNNERS = new Set(["npm", "pnpm", "yarn", "bun"]);

/** 框架 → 配置文件 → 默认端口（SD3 的表，顺序即优先级）。 */
const FRAMEWORK_HINTS: ReadonlyArray<{
  framework: string;
  port: number;
  configFiles: readonly string[];
}> = [
  {
    framework: "next",
    port: 3000,
    configFiles: [
      "next.config.js",
      "next.config.mjs",
      "next.config.ts",
      "next.config.cjs",
    ],
  },
  {
    framework: "vite",
    port: 5173,
    configFiles: [
      "vite.config.js",
      "vite.config.mjs",
      "vite.config.ts",
      "vite.config.mts",
      "vite.config.cjs",
      "vite.config.cts",
    ],
  },
  {
    framework: "nuxt",
    port: 3000,
    configFiles: ["nuxt.config.js", "nuxt.config.ts", "nuxt.config.mjs"],
  },
  {
    framework: "astro",
    port: 4321,
    configFiles: ["astro.config.js", "astro.config.mjs", "astro.config.ts"],
  },
  {
    framework: "svelte",
    port: 5173,
    configFiles: ["svelte.config.js", "svelte.config.ts"],
  },
  { framework: "angular", port: 4200, configFiles: ["angular.json"] },
  {
    framework: "remix",
    port: 3000,
    configFiles: ["remix.config.js", "remix.config.ts", "remix.config.mjs"],
  },
  {
    framework: "gatsby",
    port: 8000,
    configFiles: ["gatsby-config.js", "gatsby-config.ts", "gatsby-config.mjs"],
  },
];

/** shell 元字符：这些一旦进到命令里就意味着「想借 shell 干活」（场景 22/29）。 */
const SHELL_METACHAR_PATTERN = /[;&|<>$`(){}\]*?!#~\\'"\s]/;

async function fileExists(file: string): Promise<boolean> {
  try {
    await fs.stat(file);
    return true;
  } catch {
    return false;
  }
}

/** 读顶层 package.json 的 scripts；缺失 / 不是对象 / 坏 JSON 一律当没有。 */
async function readPackageScripts(
  root: string,
): Promise<Record<string, string> | null> {
  let text: string;
  try {
    text = await fs.readFile(path.join(root, "package.json"), "utf8");
  } catch {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    return null;

  const scripts = (parsed as Record<string, unknown>).scripts;
  if (scripts === null || typeof scripts !== "object" || Array.isArray(scripts))
    return null;

  const result: Record<string, string> = {};
  for (const [name, command] of Object.entries(
    scripts as Record<string, unknown>,
  )) {
    if (typeof command === "string" && command.trim().length > 0)
      result[name] = command;
  }
  return result;
}

function pickScriptName(scripts: Record<string, string>): string | null {
  for (const candidate of SCRIPT_PREFERENCE) {
    if (Object.prototype.hasOwnProperty.call(scripts, candidate))
      return candidate;
  }
  return null;
}

async function inferRunner(root: string): Promise<string> {
  for (const [lockfile, runner] of LOCKFILE_RUNNERS) {
    if (await fileExists(path.join(root, lockfile))) return runner;
  }
  return "npm";
}

async function inferFramework(
  root: string,
): Promise<{ framework: string; port: number }> {
  for (const hint of FRAMEWORK_HINTS) {
    for (const configFile of hint.configFiles) {
      if (await fileExists(path.join(root, configFile))) {
        return { framework: hint.framework, port: hint.port };
      }
    }
  }
  return { framework: "unknown", port: DEFAULT_PORT };
}

/**
 * 给候选贴不可用原因（SD4 / 场景 22）。调用方（含宿主接的「用这个」）都应该在
 * 落盘前用它过一遍；不可用的候选绝不能一键启动。
 *
 * 顺序是有意的：先说「这个跑不了」（runner），再说「端口不对」，最后才说名字——
 * 名字类问题里绝大多数是想借 shell 拼接命令，所以统一归到 shell-metachar。
 */
export function validateDevServerCandidate(
  candidate: DevServerCandidate,
): DevServerCandidate {
  const blockedReason = blockedReasonOf(candidate);
  const result: DevServerCandidate = {
    name: candidate.name,
    framework: candidate.framework,
    port: candidate.port,
    runtimeExecutable: candidate.runtimeExecutable,
    runtimeArgs: [...candidate.runtimeArgs],
  };
  if (blockedReason !== undefined) result.blockedReason = blockedReason;
  return result;
}

function blockedReasonOf(
  candidate: DevServerCandidate,
): DevServerBlockedReason | undefined {
  if (!ALLOWED_RUNNERS.has(candidate.runtimeExecutable))
    return "runner-not-allowed";

  if (
    !Number.isInteger(candidate.port) ||
    candidate.port < MIN_PORT ||
    candidate.port > MAX_PORT
  ) {
    return "port-out-of-range";
  }

  const nameIsClean = DEV_SERVER_NAME_PATTERN.test(candidate.name);
  const argsAreClean = candidate.runtimeArgs.every(
    (arg) => !SHELL_METACHAR_PATTERN.test(arg),
  );
  if (!nameIsClean || !argsAreClean) return "shell-metachar";

  return undefined;
}

/**
 * 扫一次工作根，给出 0 或 1 条候选（SD2 只取第一个命中的脚本名）。
 * 纯读文件、不调模型、不起进程。
 */
export async function discoverDevServers(
  workdir: string,
): Promise<DevServerCandidate[]> {
  const root = path.resolve(workdir);

  const scripts = await readPackageScripts(root);
  if (!scripts) return [];
  const scriptName = pickScriptName(scripts);
  if (scriptName === null) return [];

  const runtimeExecutable = await inferRunner(root);
  const { framework, port } = await inferFramework(root);

  const candidate: DevServerCandidate = {
    name: scriptName,
    framework,
    port,
    runtimeExecutable,
    runtimeArgs: ["run", scriptName],
  };
  return [validateDevServerCandidate(candidate)];
}
