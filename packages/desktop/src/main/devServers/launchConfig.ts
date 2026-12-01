/**
 * .wave/launch.json 的读、写与校验（spec: docs/specs/desktop/desktop-dev-servers.md
 * 「配置格式」「场景 2/4/24/25」）。
 *
 * 三条口径值得写下来：
 * - **.wave 优先且不合并**：两份文件同时存在时只读 .wave（场景 2）。合并会让同一条
 *   配置以两行出现、状态还互相矛盾。注意这条也覆盖「.wave 坏了」的情形——文件存在但
 *   JSON 解析失败时**不**回落到 .claude，否则用户以为自己改的是生效那份。
 * - **.claude 只读**：那是 Claude Code 的配置，我方写进去等于替别的工具做决定；
 *   所以 append 永远写 .wave/launch.json。
 * - **坏条目跳过而不是整份作废**：一条写错不该让整张卡消失（场景 4），跳过的条数
 *   记进 unavailableCount 交给卡片显示灰字。
 *
 * 写入用「临时文件 + rename」：宿主自己有个文件 watcher 在监听这份文件（场景 24），
 * 直接往原文件写会让它读到半截 JSON。
 */

import path from "node:path";
import { promises as fs } from "node:fs";

import {
  DEV_SERVER_NAME_PATTERN,
  MAX_PORT,
  MIN_PORT,
  type DevServerConfig,
  type DevServersConfigSnapshot,
} from "./types";

const WAVE_LAUNCH_FILE = path.join(".wave", "launch.json");
const CLAUDE_LAUNCH_FILE = path.join(".claude", "launch.json");

/**
 * 服务 id：工作根 + 名字。webview 跨会话、跨重启都靠它区分服务，
 * 所以只要 (workdir, name) 不变就必须稳定。
 */
export function devServerId(workdir: string, name: string): string {
  return path.resolve(workdir) + "::" + name;
}

/**
 * cwd 是否落在项目内（场景 25：不许在项目外目录起进程）。
 *
 * 先 path.resolve 把 .. 折叠掉再比前缀，所以 /proj/../etc 这类穿越在这一步就被
 * 拉回 /etc 而判死；project 本身算合法（cwd 缺省就是根）。前缀必须带分隔符，
 * 否则 /proj-other 会被 /proj 误判为内部。
 */
function isPathInsideWorkdir(workdir: string, target: string): boolean {
  if (target === workdir) return true;
  return target.startsWith(workdir + path.sep);
}

/** 读不到（不存在 / 无权限 / 是目录）一律当「没有这个文件」，交给调用方决定回退。 */
async function readTextFile(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
}

/** 只有顶层是 JSON 对象才算解析成功：数组 / 标量都没有 configurations。 */
function parseJsonObject(text: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  return parsed as Record<string, unknown>;
}

/**
 * 校验一条原始条目。返回 null = 该条不可用（跳过 + 计数）。
 *
 * 必需字段：name / runtimeExecutable / runtimeArgs。可选字段只要出现在文件里，
 * 类型就必须对——把 autoPort: "false"（字符串）当 true 处理比直接判死更危险，
 * 用户会以为关掉了避让其实没关。唯一宽松的是 env 的值：非字符串项被丢弃，
 * 因为一个写坏的 env 不该让整条服务下线（场景 4 列的坏字段里没有它）。
 */
function normalizeConfigEntry(
  raw: unknown,
  workdir: string,
): DevServerConfig | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    return null;
  const entry = raw as Record<string, unknown>;

  const name = typeof entry.name === "string" ? entry.name.trim() : "";
  if (!DEV_SERVER_NAME_PATTERN.test(name)) return null;

  const runtimeExecutable =
    typeof entry.runtimeExecutable === "string"
      ? entry.runtimeExecutable.trim()
      : "";
  if (runtimeExecutable.length === 0) return null;

  if (!Array.isArray(entry.runtimeArgs)) return null;
  const runtimeArgs: string[] = [];
  for (const arg of entry.runtimeArgs) {
    if (typeof arg !== "string") return null;
    runtimeArgs.push(arg);
  }

  let cwd: string | undefined;
  if (entry.cwd !== undefined && entry.cwd !== null) {
    if (typeof entry.cwd !== "string") return null;
    if (!isPathInsideWorkdir(workdir, path.resolve(workdir, entry.cwd)))
      return null;
    cwd = entry.cwd;
  }

  let port: number | undefined;
  if (entry.port !== undefined && entry.port !== null) {
    const value = entry.port;
    if (typeof value !== "number" || !Number.isInteger(value)) return null;
    if (value < MIN_PORT || value > MAX_PORT) return null;
    port = value;
  }

  let autoPort: boolean | undefined;
  if (entry.autoPort !== undefined && entry.autoPort !== null) {
    if (typeof entry.autoPort !== "boolean") return null;
    autoPort = entry.autoPort;
  }

  let env: Record<string, string> | undefined;
  if (entry.env !== undefined && entry.env !== null) {
    if (typeof entry.env !== "object" || Array.isArray(entry.env)) return null;
    env = {};
    for (const [key, value] of Object.entries(
      entry.env as Record<string, unknown>,
    )) {
      if (typeof value === "string") env[key] = value;
    }
  }

  const config: DevServerConfig = { name, runtimeExecutable, runtimeArgs };
  if (cwd !== undefined) config.cwd = cwd;
  if (port !== undefined) config.port = port;
  if (autoPort !== undefined) config.autoPort = autoPort;
  if (env !== undefined) config.env = env;
  return config;
}

/**
 * 读配置：.wave/launch.json 优先，不存在才读 .claude/launch.json（场景 2）。
 * 文件不存在 / 内容为空 / JSON 坏掉 / 一条都不合格 → 空 configurations
 * （卡片据此不渲染，场景 3），但 source 仍如实告诉调用方读的是哪份。
 */
export async function readDevServersConfig(
  workdir: string,
): Promise<DevServersConfigSnapshot> {
  const root = path.resolve(workdir);

  let source: DevServersConfigSnapshot["source"] = null;
  let text = await readTextFile(path.join(root, WAVE_LAUNCH_FILE));
  if (text !== null) {
    source = ".wave/launch.json";
  } else {
    text = await readTextFile(path.join(root, CLAUDE_LAUNCH_FILE));
    if (text !== null) source = ".claude/launch.json";
  }
  if (text === null)
    return { configurations: [], unavailableCount: 0, source: null };

  const doc = parseJsonObject(text);
  const rawEntries =
    doc && Array.isArray(doc.configurations) ? doc.configurations : [];

  const configurations: DevServerConfig[] = [];
  const seenNames = new Set<string>();
  let unavailableCount = 0;
  for (const raw of rawEntries) {
    const config = normalizeConfigEntry(raw, root);
    if (!config) {
      unavailableCount += 1;
      continue;
    }
    // 重名（忽略大小写）判为不可用（场景 25）：卡片按名字显示，web 与 Web 并排
    // 只会让人分不清哪行是哪行。先出现的保留。
    const key = config.name.toLowerCase();
    if (seenNames.has(key)) {
      unavailableCount += 1;
      continue;
    }
    seenNames.add(key);
    configurations.push(config);
  }

  return { configurations, unavailableCount, source };
}

function toJsonEntry(config: DevServerConfig): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    name: config.name,
    runtimeExecutable: config.runtimeExecutable,
    runtimeArgs: config.runtimeArgs,
  };
  if (config.cwd !== undefined) entry.cwd = config.cwd;
  if (config.port !== undefined) entry.port = config.port;
  if (config.autoPort !== undefined) entry.autoPort = config.autoPort;
  if (config.env !== undefined) entry.env = config.env;
  return entry;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 追加一条配置到 .wave/launch.json（场景 20/21）。永远不写 .claude/launch.json。
 *
 * 失败会如实回错而不是静默改文件：同名（忽略大小写）时给「已存在同名服务」，
 * 原文件 JSON 坏掉时拒绝写入——覆盖一份用户手写的、解析不了的配置等于把里面
 * 其余条目一起丢掉。
 */
export async function appendDevServerConfig(
  workdir: string,
  config: DevServerConfig,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const root = path.resolve(workdir);
  const file = path.join(root, WAVE_LAUNCH_FILE);

  const normalized = normalizeConfigEntry(config, root);
  if (!normalized) {
    return {
      ok: false,
      error:
        "配置不合法：服务名、runtimeExecutable、runtimeArgs、端口或 cwd 不符合规范",
    };
  }

  const text = await readTextFile(file);
  let doc: Record<string, unknown> = { configurations: [] };
  if (text !== null) {
    const parsed = parseJsonObject(text);
    if (!parsed) {
      return { ok: false, error: file + " 不是合法的 JSON 对象，未写入" };
    }
    doc = parsed;
  }

  const existing = Array.isArray(doc.configurations) ? doc.configurations : [];
  for (const raw of existing) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const name = (raw as Record<string, unknown>).name;
    if (
      typeof name === "string" &&
      name.toLowerCase() === normalized.name.toLowerCase()
    ) {
      return { ok: false, error: "已存在同名服务：" + normalized.name };
    }
  }

  doc.configurations = [...existing, toJsonEntry(normalized)];
  const temp = file + "." + process.pid + ".tmp";
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(temp, JSON.stringify(doc, null, 2) + "\n", "utf8");
    await fs.rename(temp, file);
    return { ok: true };
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    return {
      ok: false,
      error: "写入 " + file + " 失败：" + errorMessage(error),
    };
  }
}
