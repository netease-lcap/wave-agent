/**
 * 桌面端 dev server 的进程托管（spec: docs/specs/desktop/desktop-dev-servers.md）。
 *
 * 卡片只是这张表的投影，预览面板只认 localhost:<port>。宿主在别处（desktopHost）只做
 * 三件事：转发 webview 的请求、把这里的两条回调推下去、退出/删会话时调 dispose 或
 * stopForWorkdir。
 *
 * 几处反直觉的取舍写在这里：
 * - **进程组终止**：spawn 时 detached: true 让子进程成为新进程组的组长，停止时对 -pid
 *   发信号，npm run dev 底下的 node/vite 才会一起收到。只对父 pid 发 SIGTERM 会把
 *   孙进程留在那里继续占端口（spec 边界情况第一条）。脱离进程组的孙进程无法保证回收，
 *   所以终止的判据永远是「等 exit 事件 + 宽限期 + 补 SIGKILL」，之后放手，绝不阻塞、
 *   绝不因为「进程已经没了」而抛错。
 * - **就绪＝端口能连上**：框架五花八门，没有通用的「已就绪」输出，唯一稳定的信号是
 *   端口开始 accept。所以每 250ms 探一次，探通且本进程还活着才算 running。
 * - **端口避让改参数而不是只给环境变量**：vite 读 --port、next 读 PORT，两个都写而值
 *   不同时端口会漂到日志和卡片对不上的地方，所以参数里已有 --port/-p 就改写它、并且
 *   不再注入 PORT。
 * - **永不自动启动**：模块加载不 spawn、不读文件、不注册任何东西（场景 29）。
 *
 * workdir 一律是**会话工作根**（不是进程 cwd，也不跟 Bash 里的 cd 漂移）——DevServerEntry
 * 的契约就是这么定义的，webview 靠它只显示本会话的服务。
 */

import path from "node:path";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawnHidden } from "wave-agent-sdk/host";

import type {
  DevServerEntry,
  DevServerLogLine,
  DevServerStatus,
} from "wave-webview-fixtures";

import { devServerId, readDevServersConfig } from "./launchConfig";
import * as ports from "./ports";
import {
  DEFAULT_PORT,
  KILL_GRACE_MS,
  MAX_LOG_LINES,
  MAX_LOG_LINE_LENGTH,
  MAX_PORT,
  MAX_PORT_ATTEMPTS,
  READY_PROBE_INTERVAL_MS,
  READY_TIMEOUT_MS,
  type DevServerConfig,
  type DevServersConfigSnapshot,
} from "./types";

export interface DevServerManagerOptions {
  /** 状态有任何变化（启动中/运行中/失败/已退出/停止、端口变化）时整表推送。 */
  onServersChange: (servers: DevServerEntry[]) => void;
  /** 新日志行（已按行切分、已截断超长行）。 */
  onLogAppend: (serverId: string, lines: DevServerLogLine[]) => void;
}

export interface DevServerManagerDeps {
  spawn: typeof import("node:child_process").spawn;
  /** 端口是否有人监听：就绪判定用（场景 6），实现必须是 connect。 */
  isPortOpen: (port: number) => Promise<boolean>;
  /** 这个端口能不能用来启动：避让判定用（场景 12），实现必须是 bind。 */
  isPortAvailable: (port: number) => Promise<boolean>;
  /** 请系统分配一个空闲端口（绑端口 0）：避让窗口用尽时的兜底（场景 12）。 */
  allocatePort: () => Promise<number>;
  now: () => number;
  /** 就绪等待上限（场景 6）。 */
  readyTimeoutMs: number;
  /** SIGTERM 之后等多久补 SIGKILL（场景 7）。 */
  killGraceMs: number;
  platform: NodeJS.Platform;
  /** 每个服务保留的日志行数（场景 16）。 */
  maxLogLines: number;
  /** 单行日志上限，超出截断（边界情况：无换行的构建进度条）。 */
  maxLineLength: number;
}

// 端口探测全在 ./ports 里（bind / connect 两套判据为什么必须分开，文件头写了）。
const DEFAULT_DEPS: DevServerManagerDeps = {
  // spawnHidden 就是 child_process.spawn 的同一份签名，只是强制 windowsHide:
  // Electron 主进程没有控制台，裸 spawn 会在 Windows 上给每一次启动弹一个黑窗。
  spawn: spawnHidden,
  isPortOpen: ports.isPortOpen,
  isPortAvailable: ports.isPortAvailable,
  allocatePort: ports.allocatePort,
  now: () => Date.now(),
  readyTimeoutMs: READY_TIMEOUT_MS,
  killGraceMs: KILL_GRACE_MS,
  platform: process.platform,
  maxLogLines: MAX_LOG_LINES,
  maxLineLength: MAX_LOG_LINE_LENGTH,
};

/** 单流（stdout / stderr）的行缓冲状态。 */
interface StreamState {
  buffer: string;
  /** 上一块以裸 \r 结尾：它是 CRLF 的前半截，下一块若以 \n 开头要吞掉。 */
  pendingCrLf: boolean;
}

interface ServerRecord {
  id: string;
  /** 会话工作根。 */
  workdir: string;
  name: string;
  config: DevServerConfig;
  status: DevServerStatus;
  port?: number;
  configuredPort?: number;
  startedAt?: number;
  error?: string;
  logs: DevServerLogLine[];
  proc: ChildProcess | null;
  /** 本次启动的代号：探针/定时器回调靠它丢弃上一次运行的迟到结果。 */
  runId: number;
  /** 我方主动停止中：exit 事件不得把状态改回 exited。 */
  stopping: boolean;
  /** 子进程已退出——判断还要不要补 SIGKILL 用（比再发一次 kill(pid,0) 可靠）。 */
  exited: boolean;
  /** 配置里已经删掉但进程可能还在跑：不出现在 list 里，但仍可被 stop / 退出清理。 */
  removed: boolean;
  /** 上一次端口探测还没回来，避免每 250ms 叠一次连接。 */
  probing: boolean;
  streams: { stdout: StreamState; stderr: StreamState };
  probeTimer: NodeJS.Timeout | null;
  readyTimer: NodeJS.Timeout | null;
}

function emptyStream(): StreamState {
  return { buffer: "", pendingCrLf: false };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function describeExit(
  code: number | null,
  signal: NodeJS.Signals | null,
): string {
  if (signal !== null) return "进程被信号 " + signal + " 终止";
  if (code === null) return "进程已退出（退出码未知）";
  return "进程已退出（退出码 " + code + "）";
}

/**
 * 把 runtimeArgs 里的端口参数改写成实际端口。认四种写法：--port N / --port=N /
 * -p N / -p=N。找不到就原样返回 portInArgs: false，交给 PORT 环境变量。
 */
function replacePortArgument(
  args: string[],
  port: number,
): { args: string[]; portInArgs: boolean } {
  const next = args.slice();
  for (let index = 0; index < next.length; index += 1) {
    const arg = next[index];
    if (arg === "--port" || arg === "-p") {
      if (index + 1 < next.length) {
        next[index + 1] = String(port);
        return { args: next, portInArgs: true };
      }
    } else if (arg.startsWith("--port=") || arg.startsWith("-p=")) {
      const separator = arg.indexOf("=");
      next[index] = arg.slice(0, separator + 1) + port;
      return { args: next, portInArgs: true };
    }
  }
  return { args: next, portInArgs: false };
}

function compareByStartTime(a: ServerRecord, b: ServerRecord): number {
  const aStart = a.startedAt ?? Number.NEGATIVE_INFINITY;
  const bStart = b.startedAt ?? Number.NEGATIVE_INFINITY;
  if (aStart === bStart) return 0; // 排序是稳定的：未启动的保持配置顺序
  return bStart - aStart;
}

export class DevServerManager {
  private readonly options: DevServerManagerOptions;
  private readonly deps: DevServerManagerDeps;
  private readonly records = new Map<string, ServerRecord>();
  private disposed = false;

  constructor(
    options: DevServerManagerOptions,
    deps?: Partial<DevServerManagerDeps>,
  ) {
    this.options = options;
    this.deps = {
      spawn: deps?.spawn ?? DEFAULT_DEPS.spawn,
      isPortOpen: deps?.isPortOpen ?? DEFAULT_DEPS.isPortOpen,
      isPortAvailable: deps?.isPortAvailable ?? DEFAULT_DEPS.isPortAvailable,
      allocatePort: deps?.allocatePort ?? DEFAULT_DEPS.allocatePort,
      now: deps?.now ?? DEFAULT_DEPS.now,
      readyTimeoutMs: deps?.readyTimeoutMs ?? DEFAULT_DEPS.readyTimeoutMs,
      killGraceMs: deps?.killGraceMs ?? DEFAULT_DEPS.killGraceMs,
      platform: deps?.platform ?? DEFAULT_DEPS.platform,
      maxLogLines: deps?.maxLogLines ?? DEFAULT_DEPS.maxLogLines,
      maxLineLength: deps?.maxLineLength ?? DEFAULT_DEPS.maxLineLength,
    };
  }

  /**
   * 读配置，保留同名条目已有的运行态，然后推送整表。
   *
   * 「按 name 匹配」是场景 24 的硬要求：用户在会话运行中改 launch.json，正在跑的服务
   * 不能被这次刷新打断（id 里带 workdir 与 name，所以同名同根就是同一条）。
   * 条目被删掉时进程**不**自动杀——用户可能只是先编辑文件；记录保留但不再出现在
   * list 里，靠 stopAll / stopForWorkdir / dispose 收掉。
   */
  async refresh(workdir: string): Promise<DevServersConfigSnapshot> {
    const root = path.resolve(workdir);
    const snapshot = await readDevServersConfig(root);

    const liveIds = new Set<string>();
    for (const config of snapshot.configurations) {
      const id = devServerId(root, config.name);
      liveIds.add(id);
      const existing = this.records.get(id);
      if (existing) {
        existing.config = config;
        existing.removed = false;
        continue;
      }
      this.records.set(id, this.createRecord(root, config));
    }

    for (const [id, record] of this.records) {
      if (record.workdir !== root) continue;
      if (!liveIds.has(id)) record.removed = true;
    }

    this.emitChange(root);
    return snapshot;
  }

  /** 当前工作根的服务视图：按启动时间倒序，未启动的排在后面（= 配置顺序）。 */
  list(workdir: string): DevServerEntry[] {
    const root = path.resolve(workdir);
    return [...this.records.values()]
      .filter((record) => record.workdir === root && !record.removed)
      .sort(compareByStartTime)
      .map((record) => this.entryOf(record));
  }

  /** 全部工作根的服务（含配置里已删掉但进程还在的），退出清理用。 */
  listAll(): DevServerEntry[] {
    return [...this.records.values()]
      .sort(compareByStartTime)
      .map((record) => this.entryOf(record));
  }

  /**
   * 启动一条配置。端口分配与 spawn 是同步出错点，任何一步失败都直接落到 failed
   * 状态并回错（卡片靠 DevServerEntry.error 显示原因，日志区此时可能有内容）。
   */
  async start(
    workdir: string,
    name: string,
  ): Promise<{ ok: boolean; error?: string }> {
    const root = path.resolve(workdir);
    let record = this.records.get(devServerId(root, name));
    if (!record || record.removed) {
      await this.refresh(root);
      record = this.records.get(devServerId(root, name));
    }
    if (!record || record.removed) {
      return { ok: false, error: "配置里没有名为 " + name + " 的服务" };
    }
    // 场景 6：重复点击不得产生第二个进程。这里连「启动中」也拒掉。
    if (
      record.status === "starting" ||
      record.status === "running" ||
      record.proc !== null
    ) {
      return { ok: false, error: "服务 " + name + " 已在运行" };
    }

    const runId = record.runId + 1;
    const configuredPort = record.config.port ?? DEFAULT_PORT;
    record.runId = runId;
    record.status = "starting";
    record.error = undefined;
    record.port = undefined;
    record.configuredPort = configuredPort;
    record.startedAt = this.deps.now();
    record.stopping = false;
    record.exited = false;
    record.probing = false;
    record.logs = [];
    record.streams.stdout = emptyStream();
    record.streams.stderr = emptyStream();
    this.clearTimers(record);

    const resolved = await this.resolvePort(
      configuredPort,
      record.config.autoPort !== false,
    );
    if (record.runId !== runId) return { ok: false, error: "启动已取消" };
    if (!resolved.ok) {
      this.failRecord(record, resolved.error);
      return { ok: false, error: resolved.error };
    }

    const port = resolved.port;
    record.port = port;
    if (resolved.avoided) {
      // 场景 12：避让必须在日志最前面留一句，否则用户只会看到一个不同的端口。
      this.pushLogLines(record, [
        {
          line: "配置端口 " + configuredPort + " 被占用，已改用 " + port,
          stream: "stdout",
          timestamp: this.deps.now(),
        },
      ]);
    }
    this.emitChange(root);

    const launch = this.buildLaunch(record.config, root, port);
    let child: ChildProcess;
    try {
      child = this.deps.spawn(launch.command, launch.args, launch.options);
    } catch (error) {
      const message = "启动失败：" + errorMessage(error);
      this.failRecord(record, message);
      return { ok: false, error: message };
    }

    record.proc = child;
    this.attachStreams(record, child, runId);
    child.once("error", (error) => {
      if (record.proc !== child) return;
      this.failRecord(record, "启动失败：" + errorMessage(error));
    });
    child.once("exit", (code, signal) => {
      this.handleExit(record, child, code, signal);
    });
    this.scheduleReadyChecks(record, runId, port);

    return { ok: true };
  }

  /**
   * 停止一个服务。状态立刻收敛到 stopped（用户点完就该看到结果），SIGTERM → 宽限期
   * → SIGKILL 的收尾在后台继续跑；要等进程真没了的路径是 stopAll / stopForWorkdir /
   * dispose。
   */
  async stop(id: string): Promise<{ ok: boolean; error?: string }> {
    const record = this.records.get(id);
    if (!record) return { ok: false, error: "服务不存在" };
    this.markStopped(record);
    void this.terminate(record);
    return { ok: true };
  }

  /** 场景 9：全部停止。逐个按场景 7 的方式终止，并等进程树收干净（端口要能立刻复用）。 */
  async stopAll(workdir: string): Promise<{ ok: boolean; error?: string }> {
    const root = path.resolve(workdir);
    const targets = [...this.records.values()].filter(
      (record) => record.workdir === root && this.isLive(record),
    );
    for (const record of targets) this.markStopped(record);
    await Promise.all(targets.map((record) => this.terminate(record)));
    return { ok: true };
  }

  /** 场景 27：删除会话 / 清理 worktree 时只停**这个工作根**的服务。 */
  async stopForWorkdir(workdir: string): Promise<void> {
    await this.stopAll(workdir);
  }

  logs(id: string): DevServerLogLine[] {
    const record = this.records.get(id);
    return record ? record.logs.slice() : [];
  }

  /** 场景 26：退出前必须收掉所有进程；这里等每一棵进程树真的退出（或宽限期用尽）。 */
  async dispose(): Promise<void> {
    this.disposed = true;
    const records = [...this.records.values()];
    for (const record of records) {
      this.clearTimers(record);
      record.stopping = true;
    }
    await Promise.all(records.map((record) => this.terminate(record)));
    this.records.clear();
  }

  // ---------------------------------------------------------------- 内部实现

  private createRecord(workdir: string, config: DevServerConfig): ServerRecord {
    return {
      id: devServerId(workdir, config.name),
      workdir,
      name: config.name,
      config,
      status: "stopped",
      logs: [],
      proc: null,
      runId: 0,
      stopping: false,
      exited: false,
      removed: false,
      probing: false,
      streams: { stdout: emptyStream(), stderr: emptyStream() },
      probeTimer: null,
      readyTimer: null,
    };
  }

  private entryOf(record: ServerRecord): DevServerEntry {
    const entry: DevServerEntry = {
      id: record.id,
      name: record.name,
      workdir: record.workdir,
      status: record.status,
    };
    if (record.port !== undefined) entry.port = record.port;
    // 配置端口取 launch.json 声明的那个：**没跑过的条目也要给**——空页的已配置
    // 列表要显示「名字 · 端口」（场景 19），只靠启动时那一次赋值会让它在首次
    // 运行前整段消失。
    const configuredPort = record.configuredPort ?? record.config.port;
    if (configuredPort !== undefined) entry.configuredPort = configuredPort;
    if (record.startedAt !== undefined) entry.startedAt = record.startedAt;
    if (record.error !== undefined) entry.error = record.error;
    return entry;
  }

  private emitChange(workdir: string): void {
    if (this.disposed) return;
    this.options.onServersChange(this.list(workdir));
  }

  private isLive(record: ServerRecord): boolean {
    return record.proc !== null && !record.exited;
  }

  private clearTimers(record: ServerRecord): void {
    if (record.probeTimer !== null) {
      clearInterval(record.probeTimer);
      record.probeTimer = null;
    }
    if (record.readyTimer !== null) {
      clearTimeout(record.readyTimer);
      record.readyTimer = null;
    }
  }

  private markStopped(record: ServerRecord): void {
    this.clearTimers(record);
    record.stopping = true;
    record.status = "stopped";
    record.port = undefined;
    record.error = undefined;
    // 日志保留到下次运行或应用退出（场景 18）：停完还要能回看最后那几行。
    this.emitChange(record.workdir);
  }

  private failRecord(record: ServerRecord, error: string): void {
    if (record.status === "failed" && record.error === error) return;
    this.clearTimers(record);
    record.status = "failed";
    record.error = error;
    record.port = undefined;
    if (record.startedAt === undefined) record.startedAt = this.deps.now();
    this.emitChange(record.workdir);
    // 就绪超时这类失败必须按场景 7 的方式把进程树收掉，否则端口一直占着。
    void this.terminate(record);
  }

  /**
   * 从期望端口开始找可用端口。autoPort !== false 时向后最多探 MAX_PORT_ATTEMPTS 个
   * （场景 12）；这 20 个都用不了就请系统分配一个，而不是拿一句「全被占了」把用户
   * 堵死。autoPort === false 时第一次被占就失败。
   */
  private async resolvePort(
    startPort: number,
    autoPort: boolean,
  ): Promise<
    { ok: true; port: number; avoided: boolean } | { ok: false; error: string }
  > {
    const lastPort = Math.min(startPort + MAX_PORT_ATTEMPTS - 1, MAX_PORT);
    for (let port = startPort; port <= lastPort; port += 1) {
      const available = await this.probePortAvailable(port);
      if (available) return { ok: true, port, avoided: port !== startPort };
      if (!autoPort) {
        return {
          ok: false,
          error:
            "端口 " +
            startPort +
            " 已被占用（可能是别的程序，或上次退出残留的进程），而该服务关闭了自动避让（autoPort: false）",
        };
      }
    }
    try {
      const port = await this.deps.allocatePort();
      return { ok: true, port, avoided: port !== startPort };
    } catch (error) {
      return {
        ok: false,
        error:
          "端口 " +
          startPort +
          " 到 " +
          lastPort +
          " 全被占用，且系统分配空闲端口失败（" +
          errorMessage(error) +
          "），请先释放端口或修改配置",
      };
    }
  }

  /** 端口是否有人监听（就绪判定，场景 6）。 */
  private async probePort(port: number): Promise<boolean> {
    try {
      return await this.deps.isPortOpen(port);
    } catch {
      // 探测本身失败（权限 / 瞬断）就当没人监听：真正的结论交给子进程去撞。
      return false;
    }
  }

  /** 这个端口能不能用来启动（避让判定，场景 12）。 */
  private async probePortAvailable(port: number): Promise<boolean> {
    try {
      return await this.deps.isPortAvailable(port);
    } catch {
      // 判定本身出错（权限 / 瞬断）就当不能用：宁可换一个端口，也不要把
      // 「不知道」当成「空着」。
      return false;
    }
  }

  private buildLaunch(
    config: DevServerConfig,
    workdir: string,
    port: number,
  ): { command: string; args: string[]; options: SpawnOptions } {
    const rewritten = replacePortArgument(config.runtimeArgs, port);
    const env: NodeJS.ProcessEnv = { ...process.env, ...config.env };
    if (rewritten.portInArgs) {
      // 参数里已经有端口了就别再给 PORT：两个都发而值不同时，框架读哪个不确定。
      delete env.PORT;
    } else {
      env.PORT = String(port);
    }

    const options: SpawnOptions = {
      cwd:
        config.cwd !== undefined ? path.resolve(workdir, config.cwd) : workdir,
      env,
      // detached: 让 child 成为进程组组长，停止时才能对 -pid 发信号带走整棵树。
      detached: true,
      // 场景 29：不经过用户 shell，; | && $( ) 一律无效。windowsHide 避免黑窗闪烁。
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    };
    return { command: config.runtimeExecutable, args: rewritten.args, options };
  }

  private attachStreams(
    record: ServerRecord,
    child: ChildProcess,
    runId: number,
  ): void {
    const forward =
      (stream: "stdout" | "stderr") =>
      (chunk: Buffer | string): void => {
        // 换了进程就丢弃旧进程的输出，免得新一轮日志混进上一轮。
        if (record.proc !== child) return;
        this.appendOutput(
          record,
          stream,
          typeof chunk === "string" ? chunk : chunk.toString(),
        );
      };
    child.stdout?.on("data", forward("stdout"));
    child.stderr?.on("data", forward("stderr"));
    // 最后一截没有换行的输出也算一行（场景 8：失败时那几行往往最有用）。用 runId
    // 而不是 proc 判定：exit 已经把 proc 清掉了，close 通常更晚。
    child.once("close", () => {
      if (record.runId !== runId) return;
      this.flushStreams(record);
    });
  }

  /**
   * 行缓冲：stdout 与 stderr 各自按 \r\n / \n / \r 切行，但都从同一个入口 append，
   * 所以出口顺序与事件到达顺序一致（场景 16）。
   */
  private appendOutput(
    record: ServerRecord,
    stream: "stdout" | "stderr",
    chunk: string,
  ): void {
    if (chunk.length === 0) return;
    const state = record.streams[stream];
    let text = chunk;
    if (state.pendingCrLf && text.startsWith("\n")) text = text.slice(1);
    state.pendingCrLf = false;

    text = state.buffer + text;
    const parts = text.split(/\r\n|\n|\r/);
    state.buffer = parts.pop() ?? "";
    // 缓冲区以裸 \r 结尾：它可能是 CRLF 的前半截，下一块若以 \n 开头要吞掉。
    state.pendingCrLf = text.endsWith("\r");

    if (parts.length === 0) return;
    const timestamp = this.deps.now();
    this.pushLogLines(
      record,
      parts.map((line) => ({ line, stream, timestamp })),
    );
  }

  private flushStreams(record: ServerRecord): void {
    const timestamp = this.deps.now();
    for (const stream of ["stdout", "stderr"] as const) {
      const state = record.streams[stream];
      if (state.buffer.length === 0) continue;
      const line = state.buffer;
      state.buffer = "";
      state.pendingCrLf = false;
      this.pushLogLines(record, [{ line, stream, timestamp }]);
    }
  }

  private pushLogLines(record: ServerRecord, lines: DevServerLogLine[]): void {
    if (lines.length === 0) return;
    const appended = lines.map((line) =>
      line.line.length > this.deps.maxLineLength
        ? { ...line, line: line.line.slice(0, this.deps.maxLineLength) + "…" }
        : line,
    );
    for (const line of appended) record.logs.push(line);
    if (record.logs.length > this.deps.maxLogLines) {
      // 超出就丢最旧的（场景 16），webview 那边只负责渲染。
      record.logs.splice(0, record.logs.length - this.deps.maxLogLines);
    }
    this.options.onLogAppend(record.id, appended);
  }

  private scheduleReadyChecks(
    record: ServerRecord,
    runId: number,
    port: number,
  ): void {
    this.clearTimers(record);
    record.probeTimer = setInterval(() => {
      void this.probeReady(record, runId, port);
    }, READY_PROBE_INTERVAL_MS);
    record.readyTimer = setTimeout(() => {
      this.handleReadyTimeout(record, runId, port);
    }, this.deps.readyTimeoutMs);
  }

  private async probeReady(
    record: ServerRecord,
    runId: number,
    port: number,
  ): Promise<void> {
    if (record.runId !== runId || record.status !== "starting") return;
    if (record.probing) return; // 上一次还没回来，别叠连接
    record.probing = true;
    const open = await this.probePort(port);
    record.probing = false;
    if (!open) return;
    // 端口通了，但必须是「我们自己的进程还活着」才算就绪：探通前 child 已经走了，
    // 说明这个端口是别人占的（边界情况：就绪等待期间被抢占）。
    if (record.runId !== runId || record.status !== "starting" || record.exited)
      return;
    record.status = "running";
    record.error = undefined;
    this.clearTimers(record);
    this.emitChange(record.workdir);
  }

  private handleReadyTimeout(
    record: ServerRecord,
    runId: number,
    port: number,
  ): void {
    if (record.runId !== runId || record.status !== "starting") return;
    const seconds = Math.round(this.deps.readyTimeoutMs / 1000);
    this.failRecord(record, "启动超时：" + seconds + " 秒内未监听端口 " + port);
  }

  private handleExit(
    record: ServerRecord,
    child: ChildProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (record.proc !== child) return; // 上一次运行的迟到事件
    record.exited = true;
    record.proc = null;
    this.clearTimers(record);
    this.flushStreams(record);

    if (record.stopping || record.status === "stopped") {
      record.port = undefined;
      this.emitChange(record.workdir);
      return;
    }

    const exitText = describeExit(code, signal);
    // 就绪前退出 = 启动失败（场景 8）；运行中退出（含崩溃）= 已退出（场景 11），
    // 两者的日志都留着，并补一行退出原因，否则「已退出」等于什么都不说。
    if (record.status === "starting") {
      record.status = "failed";
      record.error = "启动失败：" + exitText;
    } else {
      record.status = "exited";
      record.error = undefined;
    }
    record.port = undefined;
    this.pushLogLines(record, [
      { line: exitText, stream: "stderr", timestamp: this.deps.now() },
    ]);
    this.emitChange(record.workdir);
  }

  /**
   * 终止一棵进程树：POSIX 对进程组发 SIGTERM，宽限期后仍在则 SIGKILL；Windows 走
   * taskkill /T /F（没有进程组信号）。进程已经没了、或 kill 本身失败都不算错误。
   */
  private async terminate(record: ServerRecord): Promise<void> {
    const child = record.proc;
    if (!child) {
      this.clearTimers(record);
      return;
    }
    record.stopping = true;
    this.clearTimers(record);
    this.signalTree(child, "SIGTERM");

    const exitedAfterTerm = await this.waitForExit(
      record,
      child,
      this.deps.killGraceMs,
    );
    if (exitedAfterTerm) return;
    if (this.deps.platform !== "win32") {
      // Windows 上 SIGTERM 那一步已经是 taskkill /F，再补一次没有意义。
      this.signalTree(child, "SIGKILL");
      await this.waitForExit(record, child, this.deps.killGraceMs);
    }
    // 还是没等到 exit：进程可能已脱离进程组（边界情况里的已知限制），放手，
    // 绝不在这里挂住调用方。
    if (record.proc === child) {
      record.exited = true;
      record.proc = null;
    }
  }

  private signalTree(child: ChildProcess, signal: NodeJS.Signals): void {
    const pid = child.pid;
    if (pid === undefined) return;
    if (this.deps.platform === "win32") {
      try {
        const killer = this.deps.spawn(
          "taskkill",
          ["/pid", String(pid), "/T", "/F"],
          { stdio: "ignore", windowsHide: true },
        );
        killer.on("error", () => undefined);
      } catch {
        // 杀不掉就当它自己会退，别把停止操作变成异常。
      }
      return;
    }
    try {
      // 负 pid = 整个进程组：npm run dev 底下的 node/vite 一起收（场景 7）。
      process.kill(-pid, signal);
    } catch {
      // ESRCH：进程已经没了，这正是我们想要的结果。
    }
  }

  private waitForExit(
    record: ServerRecord,
    child: ChildProcess,
    timeoutMs: number,
  ): Promise<boolean> {
    if (record.exited || record.proc !== child) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (exited: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off("exit", onExit);
        resolve(exited);
      };
      const onExit = () => finish(true);
      const timer = setTimeout(() => finish(false), timeoutMs);
      child.once("exit", onExit);
    });
  }
}
