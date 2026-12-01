import path from "node:path";
import { promises as fs } from "node:fs";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DevServerEntry, DevServerLogLine } from "wave-webview-fixtures";

import {
  DevServerManager,
  type DevServerManagerDeps,
} from "../src/main/devServers/manager";
import { longFormTempDir } from "./helpers/tempDir";

// 这一层只测托管逻辑：spawn / 端口探测 / 时钟全部注入，没有一个真进程。
// 唯一的真 IO 是 launch.json —— 配置解析与 id 生成都在被测路径上，mock 掉就等于
// 把「刷新后运行态还在吗」这类断言测成了自说自话。

interface FakeChild extends EventEmitter {
  pid: number;
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: () => void;
}

interface SpawnCall {
  command: string;
  args: string[];
  options: Record<string, unknown>;
  child: FakeChild;
}

const spawnCalls: SpawnCall[] = [];
const tempDirs: string[] = [];
const occupied = new Set<number>();
let nextPid = 60_000;
let clock = 1_000_000;
/** SIGTERM 会不会让假进程真的退出（SIGTERM→SIGKILL 那条用例要它别退）。 */
let exitOnSigterm = true;

function createFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = nextPid;
  nextPid += 1;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => undefined;
  return child;
}

const spawnFn = vi.fn(
  (command: string, args: string[], options: Record<string, unknown>) => {
    const child = createFakeChild();
    spawnCalls.push({ command, args, options, child });
    return child;
  },
);

const isPortOpen = vi.fn(async (port: number) => occupied.has(port));
/** 避让判定（bind）的替身：跟前一个同一份 `occupied`，模拟「有人占着就绑不上」。 */
const isPortAvailable = vi.fn(async (port: number) => !occupied.has(port));
/** 避让窗口用尽时宿主会请系统分配：固定给 4500，测试不依赖真端口。 */
const allocatePort = vi.fn(async () => 4500);

/** 真正启动服务的那次 spawn（Windows 上还会多一条 taskkill）。 */
function primaryCall(): SpawnCall {
  const call = spawnCalls.find((candidate) => candidate.command !== "taskkill");
  if (!call) throw new Error("没有服务进程被 spawn");
  return call;
}

async function makeWorkdir(configurations: unknown[] = []): Promise<string> {
  const dir = await fs.mkdtemp(path.join(longFormTempDir(), "wave-manager-"));
  tempDirs.push(dir);
  await writeLaunchConfig(dir, configurations);
  return dir;
}

async function writeLaunchConfig(
  workdir: string,
  configurations: unknown[],
): Promise<void> {
  const file = path.join(workdir, ".wave", "launch.json");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ configurations }, null, 2), "utf8");
}

const webConfig = {
  name: "web",
  runtimeExecutable: "npm",
  runtimeArgs: ["run", "dev"],
  port: 5173,
};

interface Harness {
  manager: DevServerManager;
  changes: DevServerEntry[][];
  logs: Array<{ serverId: string; lines: DevServerLogLine[] }>;
}

function createManager(overrides: Partial<DevServerManagerDeps> = {}): Harness {
  const changes: DevServerEntry[][] = [];
  const logs: Array<{ serverId: string; lines: DevServerLogLine[] }> = [];
  const manager = new DevServerManager(
    {
      onServersChange: (servers) => {
        changes.push(servers);
      },
      onLogAppend: (serverId, lines) => {
        logs.push({ serverId, lines });
      },
    },
    {
      spawn: spawnFn as unknown as DevServerManagerDeps["spawn"],
      isPortOpen,
      isPortAvailable,
      allocatePort,
      now: () => clock,
      platform: "linux",
      ...overrides,
    },
  );
  return { manager, changes, logs };
}

/** 启动一条配置并让它进入 running。 */
async function startRunning(
  manager: DevServerManager,
  workdir: string,
  name: string,
  port: number,
): Promise<void> {
  expect(await manager.start(workdir, name)).toEqual({ ok: true });
  occupied.add(port);
  await vi.advanceTimersByTimeAsync(250);
  expect(manager.list(workdir)[0].status).toBe("running");
}

beforeEach(() => {
  vi.useFakeTimers();
  spawnCalls.length = 0;
  occupied.clear();
  nextPid = 60_000;
  clock = 1_000_000;
  exitOnSigterm = true;
  spawnFn.mockClear();
  isPortOpen.mockClear();
  isPortAvailable.mockClear();
  allocatePort.mockClear();

  // 谁都不许对真进程下手：把 kill 换成「让对应的假进程退出」。
  vi.spyOn(process, "kill").mockImplementation(
    (pid: number, signal?: string | number) => {
      if (signal === "SIGTERM" && !exitOnSigterm) return true;
      const child = spawnCalls.find(
        (call) => call.child.pid === Math.abs(pid),
      )?.child;
      child?.emit("exit", 0, null);
      return true;
    },
  );
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  const dirs = tempDirs.splice(0);
  await Promise.all(
    dirs.map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("DevServerManager 启动与就绪", () => {
  it("spawn 参数符合约定，探到端口通即转 running（场景 5/6/29）", async () => {
    const workdir = await makeWorkdir([webConfig]);
    const { manager, changes } = createManager();
    await manager.refresh(workdir);

    expect(await manager.start(workdir, "web")).toEqual({ ok: true });

    const call = primaryCall();
    expect(call.command).toBe("npm");
    expect(call.args).toEqual(["run", "dev"]);
    expect(call.options.cwd).toBe(workdir);
    expect(call.options.detached).toBe(true);
    expect(call.options.shell).toBe(false);
    expect(call.options.windowsHide).toBe(true);
    expect(call.options.stdio).toEqual(["ignore", "pipe", "pipe"]);
    expect((call.options.env as NodeJS.ProcessEnv).PORT).toBe("5173");

    const starting = manager.list(workdir)[0];
    expect(starting.status).toBe("starting");
    expect(starting.startedAt).toBe(clock);

    occupied.add(5173);
    await vi.advanceTimersByTimeAsync(250);

    const running = manager.list(workdir)[0];
    expect(running.status).toBe("running");
    expect(running.port).toBe(5173);
    expect(running.configuredPort).toBe(5173);
    expect(changes.at(-1)?.[0].status).toBe("running");
  });

  it("cwd 按配置解析到项目内，env 里配置值覆盖继承值", async () => {
    const workdir = await makeWorkdir([
      {
        name: "web",
        runtimeExecutable: "pnpm",
        runtimeArgs: ["run", "dev"],
        cwd: path.join("apps", "web"),
        port: 5173,
        env: { VITE_ENV: "local" },
      },
    ]);
    const { manager } = createManager();
    await manager.refresh(workdir);
    await manager.start(workdir, "web");

    const options = primaryCall().options;
    expect(options.cwd).toBe(path.join(workdir, "apps", "web"));
    const env = options.env as NodeJS.ProcessEnv;
    expect(env.VITE_ENV).toBe("local");
    expect(env.PORT).toBe("5173");
  });

  it("启动中/运行中再点运行不产生第二个进程（场景 6）", async () => {
    const workdir = await makeWorkdir([webConfig]);
    const { manager } = createManager();
    await manager.refresh(workdir);
    await manager.start(workdir, "web");

    expect(await manager.start(workdir, "web")).toMatchObject({ ok: false });
    occupied.add(5173);
    await vi.advanceTimersByTimeAsync(250);
    expect(await manager.start(workdir, "web")).toMatchObject({ ok: false });
    expect(
      spawnCalls.filter((call) => call.command !== "taskkill"),
    ).toHaveLength(1);
  });

  it("配置里没有的服务名不给启动", async () => {
    const workdir = await makeWorkdir([webConfig]);
    const { manager } = createManager();
    const result = await manager.start(workdir, "nope");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("nope");
    expect(spawnCalls).toHaveLength(0);
  });
});

describe("DevServerManager 端口", () => {
  it("没跑过的条目也带配置端口：空页要显示「名字 · 端口」（场景 19）", async () => {
    const workdir = await makeWorkdir([webConfig]);
    const { manager } = createManager();
    await manager.refresh(workdir);

    const entry = manager.list(workdir)[0];
    expect(entry.status).toBe("stopped");
    expect(entry.configuredPort).toBe(5173);
    // 实际端口只有起来之后才有。
    expect(entry.port).toBeUndefined();
  });

  it("配置端口被占时向后避让，日志首行留提示（场景 12）", async () => {
    const workdir = await makeWorkdir([webConfig]);
    occupied.add(5173);
    occupied.add(5174);
    const { manager, logs } = createManager();
    await manager.refresh(workdir);

    expect(await manager.start(workdir, "web")).toEqual({ ok: true });

    expect((primaryCall().options.env as NodeJS.ProcessEnv).PORT).toBe("5175");
    const entry = manager.list(workdir)[0];
    expect(entry.port).toBe(5175);
    expect(entry.configuredPort).toBe(5173);
    const firstLine = manager.logs(entry.id)[0].line;
    expect(firstLine).toBe("配置端口 5173 被占用，已改用 5175");
    expect(logs[0].lines[0].line).toBe(firstLine);
  });

  it("runtimeArgs 里已有 --port / -p / --port= 时改写它，不再注入 PORT", async () => {
    const cases: Array<{ args: string[]; expected: string[] }> = [
      {
        args: ["run", "dev", "--port", "5173"],
        expected: ["run", "dev", "--port", "5174"],
      },
      {
        args: ["run", "dev", "-p", "5173"],
        expected: ["run", "dev", "-p", "5174"],
      },
      {
        args: ["run", "dev", "--port=5173"],
        expected: ["run", "dev", "--port=5174"],
      },
    ];

    for (const testCase of cases) {
      spawnCalls.length = 0;
      occupied.clear();
      occupied.add(5173);
      const workdir = await makeWorkdir([
        { ...webConfig, runtimeArgs: testCase.args },
      ]);
      const { manager } = createManager();
      await manager.refresh(workdir);
      await manager.start(workdir, "web");

      const call = primaryCall();
      expect(call.args).toEqual(testCase.expected);
      expect((call.options.env as NodeJS.ProcessEnv).PORT).toBeUndefined();
    }
  });

  it("autoPort 为 false 时端口被占即启动失败，不 spawn（场景 12 反面）", async () => {
    const workdir = await makeWorkdir([{ ...webConfig, autoPort: false }]);
    occupied.add(5173);
    const { manager } = createManager();
    await manager.refresh(workdir);

    const result = await manager.start(workdir, "web");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("autoPort: false");
    expect(spawnCalls).toHaveLength(0);

    const entry = manager.list(workdir)[0];
    expect(entry.status).toBe("failed");
    expect(entry.error).toContain("已被占用");
    expect(entry.port).toBeUndefined();
  });

  it("20 个端口全被占时请系统分配一个继续启动（场景 12）", async () => {
    const workdir = await makeWorkdir([{ ...webConfig, port: 4000 }]);
    for (let port = 4000; port < 4020; port += 1) occupied.add(port);
    const { manager } = createManager();
    await manager.refresh(workdir);

    expect(await manager.start(workdir, "web")).toEqual({ ok: true });

    expect((primaryCall().options.env as NodeJS.ProcessEnv).PORT).toBe("4500");
    const entry = manager.list(workdir)[0];
    expect(entry.port).toBe(4500);
    expect(entry.configuredPort).toBe(4000);
    expect(manager.logs(entry.id)[0].line).toBe(
      "配置端口 4000 被占用，已改用 4500",
    );
  });

  it("系统分配也失败时才报错，不 spawn（场景 12）", async () => {
    const workdir = await makeWorkdir([{ ...webConfig, port: 4000 }]);
    for (let port = 4000; port < 4020; port += 1) occupied.add(port);
    allocatePort.mockRejectedValueOnce(new Error("no free port"));
    const { manager } = createManager();
    await manager.refresh(workdir);

    const result = await manager.start(workdir, "web");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("全被占用");
    expect(spawnCalls).toHaveLength(0);
    expect(manager.list(workdir)[0].status).toBe("failed");
  });
});

describe("DevServerManager 失败与退出", () => {
  it("就绪前退出判 failed，错误带退出码，日志保留（场景 8）", async () => {
    const workdir = await makeWorkdir([webConfig]);
    const { manager } = createManager();
    await manager.refresh(workdir);
    await manager.start(workdir, "web");

    const child = primaryCall().child;
    child.stderr.emit("data", "Error: Cannot find module 'vite'\n");
    child.emit("exit", 1, null);

    const entry = manager.list(workdir)[0];
    expect(entry.status).toBe("failed");
    expect(entry.error).toContain("退出码 1");
    const lines = manager.logs(entry.id).map((line) => line.line);
    expect(lines).toContain("Error: Cannot find module 'vite'");
    expect(lines.at(-1)).toContain("退出码 1");
  });

  it("超过就绪上限判 failed，并按进程组收掉进程树（场景 6/7）", async () => {
    const workdir = await makeWorkdir([webConfig]);
    const { manager } = createManager();
    await manager.refresh(workdir);
    await manager.start(workdir, "web");
    const child = primaryCall().child;

    await vi.advanceTimersByTimeAsync(180_000);

    const entry = manager.list(workdir)[0];
    expect(entry.status).toBe("failed");
    expect(entry.error).toContain("启动超时");
    expect(vi.mocked(process.kill)).toHaveBeenCalledWith(-child.pid, "SIGTERM");
  });

  it("运行中自行退出转 exited，日志保留（场景 11/18）", async () => {
    const workdir = await makeWorkdir([webConfig]);
    const { manager } = createManager();
    await manager.refresh(workdir);
    await startRunning(manager, workdir, "web", 5173);

    const child = primaryCall().child;
    child.stdout.emit("data", "compiled successfully\n");
    child.emit("exit", 0, null);

    const entry = manager.list(workdir)[0];
    expect(entry.status).toBe("exited");
    expect(entry.port).toBeUndefined();
    expect(manager.logs(entry.id).map((line) => line.line)).toContain(
      "compiled successfully",
    );
  });
});

describe("DevServerManager 停止", () => {
  it("POSIX 先对进程组发 SIGTERM，宽限期后补 SIGKILL（场景 7）", async () => {
    const workdir = await makeWorkdir([webConfig]);
    const { manager } = createManager();
    await manager.refresh(workdir);
    await startRunning(manager, workdir, "web", 5173);

    const child = primaryCall().child;
    const id = manager.list(workdir)[0].id;
    exitOnSigterm = false;
    vi.mocked(process.kill).mockClear();

    expect(await manager.stop(id)).toEqual({ ok: true });
    expect(manager.list(workdir)[0].status).toBe("stopped");
    expect(manager.list(workdir)[0].port).toBeUndefined();
    expect(vi.mocked(process.kill)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(process.kill)).toHaveBeenCalledWith(-child.pid, "SIGTERM");

    await vi.advanceTimersByTimeAsync(3_000);
    expect(vi.mocked(process.kill)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(process.kill)).toHaveBeenLastCalledWith(
      -child.pid,
      "SIGKILL",
    );
  });

  it("Windows 走 taskkill /T /F，不发进程组信号（场景 7 边界）", async () => {
    const workdir = await makeWorkdir([webConfig]);
    const { manager } = createManager({ platform: "win32" });
    await manager.refresh(workdir);
    await manager.start(workdir, "web");
    const child = primaryCall().child;
    const id = manager.list(workdir)[0].id;

    await manager.stop(id);

    const killer = spawnCalls.find((call) => call.command === "taskkill");
    expect(killer?.args).toEqual(["/pid", String(child.pid), "/T", "/F"]);
    expect(vi.mocked(process.kill)).not.toHaveBeenCalled();
  });

  it("stopAll 逐条停掉，stopForWorkdir 只动目标工作根（场景 9/27）", async () => {
    const workdirA = await makeWorkdir([{ ...webConfig, port: 5173 }]);
    const workdirB = await makeWorkdir([{ ...webConfig, port: 5174 }]);
    const { manager } = createManager();
    await manager.refresh(workdirA);
    await manager.refresh(workdirB);
    await startRunning(manager, workdirA, "web", 5173);
    await startRunning(manager, workdirB, "web", 5174);
    expect(manager.list(workdirB)[0].status).toBe("running");

    await manager.stopForWorkdir(workdirA);

    expect(manager.list(workdirA)[0].status).toBe("stopped");
    expect(manager.list(workdirB)[0].status).toBe("running");

    await manager.stopAll(workdirB);
    expect(manager.list(workdirB)[0].status).toBe("stopped");
  });

  it("dispose 收掉所有工作根的进程（场景 26）", async () => {
    const workdirA = await makeWorkdir([{ ...webConfig, port: 5173 }]);
    const workdirB = await makeWorkdir([{ ...webConfig, port: 5174 }]);
    const { manager } = createManager();
    await manager.refresh(workdirA);
    await manager.refresh(workdirB);
    await startRunning(manager, workdirA, "web", 5173);
    await startRunning(manager, workdirB, "web", 5174);

    await manager.dispose();

    expect(manager.listAll()).toEqual([]);
    expect(vi.mocked(process.kill)).toHaveBeenCalledWith(
      -spawnCalls[0].child.pid,
      "SIGTERM",
    );
    expect(vi.mocked(process.kill)).toHaveBeenCalledWith(
      -spawnCalls[1].child.pid,
      "SIGTERM",
    );
  });
});

describe("DevServerManager 日志", () => {
  it("按行切分、保留 stdout/stderr 到达顺序，CRLF 跨块也能接上（场景 16）", async () => {
    const workdir = await makeWorkdir([webConfig]);
    const { manager } = createManager();
    await manager.refresh(workdir);
    await manager.start(workdir, "web");
    const child = primaryCall().child;
    const id = manager.list(workdir)[0].id;

    child.stderr.emit("data", "err-1\n");
    child.stdout.emit("data", "out-1\r\nout-2\r");
    // \r 与 \n 被切在两个 chunk 里：不能吐出一行空行
    child.stdout.emit("data", "\nout-3");

    expect(manager.logs(id).map((line) => [line.stream, line.line])).toEqual([
      ["stderr", "err-1"],
      ["stdout", "out-1"],
      ["stdout", "out-2"],
    ]);

    child.stdout.emit("data", "\n");
    expect(manager.logs(id).at(-1)).toMatchObject({
      stream: "stdout",
      line: "out-3",
    });
  });

  it("环形缓冲只保留最近 1000 行（场景 16）", async () => {
    const workdir = await makeWorkdir([webConfig]);
    const { manager } = createManager();
    await manager.refresh(workdir);
    await manager.start(workdir, "web");
    const child = primaryCall().child;
    const id = manager.list(workdir)[0].id;

    const many = Array.from(
      { length: 1_200 },
      (_, index) => "line " + index,
    ).join("\n");
    child.stdout.emit("data", many + "\n");

    const lines = manager.logs(id);
    expect(lines).toHaveLength(1_000);
    expect(lines[0].line).toBe("line 200");
    expect(lines[999].line).toBe("line 1199");
  });

  it("超长单行截断并加省略号（边界情况）", async () => {
    const workdir = await makeWorkdir([webConfig]);
    const { manager } = createManager();
    await manager.refresh(workdir);
    await manager.start(workdir, "web");
    const child = primaryCall().child;
    const id = manager.list(workdir)[0].id;

    child.stdout.emit("data", "x".repeat(3_000) + "\n");

    const line = manager.logs(id).at(-1);
    expect(line?.line).toHaveLength(2_001);
    expect(line?.line.endsWith("…")).toBe(true);
  });

  it("重新运行时清空日志，停止后仍保留（场景 18）", async () => {
    const workdir = await makeWorkdir([webConfig]);
    const { manager } = createManager();
    await manager.refresh(workdir);
    await startRunning(manager, workdir, "web", 5173);

    const firstChild = primaryCall().child;
    const id = manager.list(workdir)[0].id;
    firstChild.stdout.emit("data", "first-run\n");

    await manager.stop(id);
    expect(manager.logs(id).map((line) => line.line)).toContain("first-run");

    firstChild.emit("exit", 0, null);
    occupied.clear();
    await manager.start(workdir, "web");
    expect(manager.logs(id).map((line) => line.line)).not.toContain(
      "first-run",
    );
  });
});

describe("DevServerManager 与配置刷新", () => {
  it("刷新按名字沿用运行态，新条目以未启动出现（场景 24）", async () => {
    const workdir = await makeWorkdir([{ ...webConfig, port: 5173 }]);
    const { manager } = createManager();
    await manager.refresh(workdir);
    await startRunning(manager, workdir, "web", 5173);

    await writeLaunchConfig(workdir, [
      { ...webConfig, port: 5173 },
      {
        name: "api",
        runtimeExecutable: "node",
        runtimeArgs: ["server.js"],
        port: 6000,
      },
    ]);
    await manager.refresh(workdir);

    expect(
      manager.list(workdir).map((entry) => [entry.name, entry.status]),
    ).toEqual([
      ["web", "running"],
      ["api", "stopped"],
    ]);
    expect(manager.list(workdir)[0].port).toBe(5173);
  });

  it("条目从配置里删掉时进程照旧活着，只是不再进卡（不打断运行中的服务）", async () => {
    const workdir = await makeWorkdir([{ ...webConfig, port: 5173 }]);
    const { manager } = createManager();
    await manager.refresh(workdir);
    await startRunning(manager, workdir, "web", 5173);

    await writeLaunchConfig(workdir, []);
    await manager.refresh(workdir);

    expect(manager.list(workdir)).toEqual([]);
    expect(manager.listAll().map((entry) => entry.status)).toEqual(["running"]);
  });

  it("list 按启动时间倒序，未启动的排在后面", async () => {
    const workdir = await makeWorkdir([
      {
        name: "a",
        runtimeExecutable: "npm",
        runtimeArgs: ["run", "a"],
        port: 5173,
      },
      {
        name: "b",
        runtimeExecutable: "npm",
        runtimeArgs: ["run", "b"],
        port: 5174,
      },
      {
        name: "c",
        runtimeExecutable: "npm",
        runtimeArgs: ["run", "c"],
        port: 5175,
      },
    ]);
    const { manager } = createManager();
    await manager.refresh(workdir);

    await manager.start(workdir, "a");
    clock += 1_000;
    await manager.start(workdir, "b");

    expect(manager.list(workdir).map((entry) => entry.name)).toEqual([
      "b",
      "a",
      "c",
    ]);
  });

  it("unavailableCount 与 source 原样回给调用方（场景 4）", async () => {
    const workdir = await makeWorkdir([webConfig, { name: "broken" }]);
    const { manager } = createManager();
    const snapshot = await manager.refresh(workdir);
    expect(snapshot.unavailableCount).toBe(1);
    expect(snapshot.source).toBe(".wave/launch.json");
    expect(manager.list(workdir).map((entry) => entry.name)).toEqual(["web"]);
  });
});
