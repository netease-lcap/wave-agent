import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 单测层用内存 fs（见 .wave/rules/testing.md）：任务表只读写那一个文件，
// `readFileSync` 缺失即 ENOENT —— 真实临时目录在这里买不到任何东西。
const h = vi.hoisted(() => ({ files: new Map<string, string>() }));

vi.mock("fs", () => ({
  readFileSync: vi.fn((p: string) => {
    const data = h.files.get(p);
    if (data === undefined) {
      const error = new Error(
        "ENOENT: no such file or directory, open '" + p + "'",
      ) as NodeJS.ErrnoException;
      error.code = "ENOENT";
      throw error;
    }
    return data;
  }),
  writeFileSync: vi.fn((p: string, data: string) => {
    h.files.set(p, data);
  }),
  renameSync: vi.fn((from: string, to: string) => {
    const data = h.files.get(from);
    if (data === undefined) return;
    h.files.delete(from);
    h.files.set(to, data);
  }),
  mkdirSync: vi.fn(),
  existsSync: vi.fn(() => true),
}));

import * as path from "path";
import {
  describeCron,
  nextRun,
  parseCron,
} from "../src/main/scheduledTasks/cron";
import {
  ScheduledTaskScheduler,
  stableJitterMs,
  type RunRequest,
  type RunResult,
} from "../src/main/scheduledTasks/scheduler";
import { ScheduledTasksStore } from "../src/main/scheduledTasks/store";
import {
  MAX_RUNS_PER_TASK,
  type ScheduledTask,
} from "../src/main/scheduledTasks/types";

/**
 * 定时任务（spec automation/scheduled-tasks.md）的调度层：cron 解析、到点 / 补跑 /
 * 跳过三种走法、运行记录与状态推导。
 *
 * 时间全部走假定时器（不 sleep）：一次性任务用绝对时刻（`fireAt`）驱动，循环任务
 * 只断言「本地 9:07」这类与时区无关的量 —— 断言里不写死 UTC 偏移。
 */

let store: ScheduledTasksStore;
let scheduler: ScheduledTaskScheduler | null = null;
let run: (request: RunRequest) => Promise<RunResult>;
let fired: RunRequest[];

const ticking = async (ms = 21_000): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-03-02T01:00:00.000Z"));
  h.files.clear();
  store = new ScheduledTasksStore(
    path.join("/fake/userData", "scheduled-tasks.json"),
  );
  fired = [];
  run = vi.fn(async (request: RunRequest): Promise<RunResult> => {
    fired.push(request);
    return { sessionId: "session-" + request.runId };
  });
});

afterEach(() => {
  scheduler?.stop();
  scheduler = null;
  vi.useRealTimers();
});

const makeScheduler = (
  runner: (request: RunRequest) => Promise<RunResult> = run,
): ScheduledTaskScheduler => {
  scheduler = new ScheduledTaskScheduler({ store, run: runner });
  return scheduler;
};

const inOneMinute = (): string => new Date(Date.now() + 60_000).toISOString();

/**
 * 直接写一份「已经该跑了」的任务表。
 *
 * 「错过的那一次」的真实成因是上一次开着应用时排好了下一次（时间点在将来），
 * 然后应用关掉、时间走过去了 —— 所以 nextRunAt 落在过去。create() 不接受过去的
 * fireAt（那是「永远不会触发」），这条路径只能按落盘形状种进去。
 */
const seedDueTask = (nextRunAt: string, name = "错过的任务"): ScheduledTask => {
  const task: ScheduledTask = {
    id: "task-missed",
    name,
    prompt: "跑一遍",
    host: "local",
    workdir: "/repo",
    schedule: { fireAt: nextRunAt },
    enabled: true,
    createdAt: nextRunAt,
    updatedAt: nextRunAt,
    nextRunAt,
  };
  store.write({ version: 1, tasks: [task], runs: [] });
  return task;
};

describe("cron 解析与描述", () => {
  it("接受 5 段写法，拒绝段数不对 / 越界的表达式", () => {
    expect(parseCron("7 9 * * *")).not.toBeNull();
    expect(parseCron("*/15 0-6 1,15 * 1-5")).not.toBeNull();
    expect(parseCron("* * * *")).toBeNull();
    expect(parseCron("61 * * * *")).toBeNull();
    expect(parseCron("0 24 * * *")).toBeNull();
    expect(parseCron("0 9 * * 8")).toBeNull();
    expect(parseCron("")).toBeNull();
  });

  it("下一次触发落在表达式说的那个钟点上（按本机时区）", () => {
    const next = nextRun("7 9 * * *", new Date("2026-03-02T01:00:00.000Z"));
    expect(next).not.toBeNull();
    // 断言本地钟点，不写死 UTC 偏移：时间表按本机时区解释（规格「时区」）。
    expect(next!.getHours()).toBe(9);
    expect(next!.getMinutes()).toBe(7);
    expect(next!.getTime()).toBeGreaterThan(
      new Date("2026-03-02T01:00:00.000Z").getTime(),
    );
  });

  it("描述成人话，认不出来的原样带回", () => {
    // 验收场景 1 要的就是这一句：`7 9 * * *` 不能原样显示成表达式。
    expect(describeCron("7 9 * * *")).toBe("每天 09:07");
    expect(describeCron("0 18 * * *")).toBe("每天 18:00");
    expect(describeCron("0 9 1 * *")).toBe("每月 1 日 09:00");
    expect(describeCron("0 9 * 3 *")).toBe("每年 3 月的每天 09:00");
    expect(describeCron("0 9 1,15 * *")).toBe("每月 1、15 日 09:00");
    expect(describeCron("0 9 * * 1")).toBe("每周一 09:00");
    expect(describeCron("0 * * * *")).toContain("每小时");
    expect(describeCron("*/15 * * * *")).toContain("15");
    expect(describeCron("nonsense")).toBe("nonsense");
  });
});

describe("创建任务的校验", () => {
  it("重名 / 空指令 / 时间表二选一", () => {
    const schedulerUnderTest = makeScheduler();
    const base = {
      name: "检查依赖",
      prompt: "跑一遍",
      host: "local",
      workdir: "/repo",
      cron: "0 9 * * *",
    };
    expect(schedulerUnderTest.create(base).ok).toBe(true);
    const duplicate = schedulerUnderTest.create({
      ...base,
      prompt: "另一条",
    });
    expect(duplicate.ok).toBe(false);
    expect(duplicate.ok ? "" : duplicate.error).toContain("检查依赖");

    const emptyPrompt = schedulerUnderTest.create({
      ...base,
      name: "另一条",
      prompt: "  ",
    });
    expect(emptyPrompt.ok).toBe(false);

    const both = schedulerUnderTest.create({
      ...base,
      name: "两条时间表",
      fireAt: inOneMinute(),
    });
    expect(both.ok).toBe(false);

    const neither = schedulerUnderTest.create({
      ...base,
      name: "没有时间表",
      cron: undefined,
    });
    expect(neither.ok).toBe(false);
  });
});

describe("一次性任务", () => {
  it("到点跑一次、记成功，之后不再触发", async () => {
    const s = makeScheduler();
    const created = s.create({
      name: "一分钟后跑",
      prompt: "跑一遍",
      host: "local",
      workdir: "/repo",
      fireAt: inOneMinute(),
    });
    expect(created.ok).toBe(true);
    s.start();
    expect(fired).toHaveLength(0);

    await ticking(90_000);
    expect(fired).toHaveLength(1);
    expect(fired[0].trigger).toBe("schedule");

    const snapshot = s.list();
    const task = snapshot.tasks[0];
    expect(task.status).toBe("completed");
    expect(task.nextRunAt).toBeUndefined();
    expect(snapshot.runs[0].status).toBe("succeeded");
    expect(snapshot.runs[0].sessionId).toBeDefined();

    // 一次性任务不会因为「下一次 tick」再跑一遍。
    await ticking(600_000);
    expect(fired).toHaveLength(1);
  });

  it("运行结束的那一次推送里，任务徽标已经离开「运行中」", async () => {
    // 宿主是拿 onChange 那一刻的 activeTaskId 推快照的：顺序反了就会推出一条
    // 「历史写成功、徽标还停在运行中」的快照，要等下一次 tick（20 秒）才自愈 ——
    // 用户看到的是两行自相矛盾的状态。
    let s: ScheduledTaskScheduler | undefined;
    const pushed: Array<{ run: string; task: string }> = [];
    s = new ScheduledTaskScheduler({
      store,
      run: async () => ({ sessionId: "session-1" }),
      onChange: () => {
        if (!s) return;
        const snapshot = s.list();
        pushed.push({
          run: snapshot.runs[0]?.status ?? "",
          task: snapshot.tasks[0]?.status ?? "",
        });
      },
    });
    scheduler = s;
    s.create({
      name: "一分钟后跑",
      prompt: "跑一遍",
      host: "local",
      workdir: "/repo",
      fireAt: inOneMinute(),
    });
    s.start();
    await ticking(90_000);

    expect(pushed.some((entry) => entry.run === "succeeded")).toBe(true);
    expect(
      pushed.some(
        (entry) => entry.task === "running" && entry.run !== "running",
      ),
    ).toBe(false);
    expect(pushed[pushed.length - 1]).toEqual({
      run: "succeeded",
      task: "completed",
    });
  });
});

describe("错过的那一次", () => {
  it("窗口内补跑一次，触发来源记 catch_up", async () => {
    const s = makeScheduler();
    seedDueTask(new Date(Date.now() - 3_600_000).toISOString());
    // 应用关着的时候没有人 tick：重新 start() 的那一次 sweep 就是补跑入口。
    s.start();
    await ticking(1_000);
    expect(fired).toHaveLength(1);
    expect(fired[0].trigger).toBe("catch_up");
    expect(s.list().runs[0].status).toBe("succeeded");
  });

  it("超过一周就记「未运行（已过期太久）」且不补跑", async () => {
    const s = makeScheduler();
    seedDueTask(
      new Date(Date.now() - 8 * 24 * 3_600_000).toISOString(),
      "太久以前",
    );
    s.start();
    await ticking(1_000);
    expect(fired).toHaveLength(0);
    const snapshot = s.list();
    expect(snapshot.runs[0].status).toBe("skipped");
    expect(snapshot.runs[0].skipReason).toBe("too_late");
    expect(snapshot.tasks[0].status).toBe("didNotRun");
  });
});

describe("同时只跑一个", () => {
  it("上一个还在跑时到点记跳过（别的任务正在跑）", async () => {
    let release: (() => void) | null = null;
    const blocking = vi.fn(async (request: RunRequest): Promise<RunResult> => {
      fired.push(request);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { sessionId: "session-" + request.runId };
    });
    const s = makeScheduler(blocking);
    const due = new Date(Date.now() + 60_000).toISOString();
    s.create({
      name: "第一条",
      prompt: "跑一遍",
      host: "local",
      workdir: "/repo",
      fireAt: due,
    });
    s.create({
      name: "第二条",
      prompt: "也跑一遍",
      host: "local",
      workdir: "/repo",
      fireAt: due,
    });
    s.start();
    await ticking(90_000);

    // 第一条占着锁，第二条到点只留一条跳过记录。
    expect(fired).toHaveLength(1);
    const skipped = s.list().runs.find((item) => item.status === "skipped");
    expect(skipped?.skipReason).toBe("global_limit");

    release!();
    await ticking(1_000);
    expect(
      s.list().runs.find((item) => item.status === "succeeded"),
    ).toBeDefined();
  });

  it("同一个任务还在跑时记「上次运行还没结束」", async () => {
    let release: (() => void) | null = null;
    const blocking = vi.fn(async (): Promise<RunResult> => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { sessionId: "session" };
    });
    const s = makeScheduler(blocking);
    const created = s.create({
      name: "循环任务",
      prompt: "跑一遍",
      host: "local",
      workdir: "/repo",
      cron: "* * * * *",
    });
    expect(created.ok).toBe(true);
    const id = created.ok ? created.task.id : "";
    await s.runNow(id);
    await ticking(1_000);
    // 手动那次还在跑：到点再来一次只能跳过。
    const again = await s.runNow(id);
    expect(again.ok).toBe(false);
    expect(
      s.list().runs.find((item) => item.status === "skipped")?.skipReason,
    ).toBe("global_limit");
    release!();
    await ticking(1_000);
  });
});

describe("管理与状态", () => {
  it("立即运行记一条手动触发，不动时间表", async () => {
    const s = makeScheduler();
    const created = s.create({
      name: "手动跑",
      prompt: "跑一遍",
      host: "local",
      workdir: "/repo",
      cron: "0 9 * * *",
    });
    expect(created.ok).toBe(true);
    const id = created.ok ? created.task.id : "";
    const before = s.list().tasks[0].nextRunAt;
    const result = await s.runNow(id);
    expect(result.ok).toBe(true);
    await ticking(1_000);
    expect(fired[0].trigger).toBe("manual");
    expect(s.list().tasks[0].nextRunAt).toBe(before);
  });

  it("暂停后不再触发，恢复后重新排下一次", async () => {
    const s = makeScheduler();
    const created = s.create({
      name: "暂停我",
      prompt: "跑一遍",
      host: "local",
      workdir: "/repo",
      cron: "7 9 * * *",
    });
    const id = created.ok ? created.task.id : "";
    s.start();
    s.setEnabled(id, false);
    const paused = s.list().tasks[0];
    expect(paused.status).toBe("paused");
    expect(paused.nextRunAt).toBeUndefined();
    await ticking(120_000);
    expect(fired).toHaveLength(0);

    s.setEnabled(id, true);
    expect(s.list().tasks[0].status).toBe("active");
  });

  it("等你处理：运行中等到确认时状态变「等你处理」", async () => {
    let release: (() => void) | null = null;
    const blocking = vi.fn(async (): Promise<RunResult> => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { sessionId: "session" };
    });
    const s = makeScheduler(blocking);
    const created = s.create({
      name: "要权限",
      prompt: "跑一遍",
      host: "local",
      workdir: "/repo",
      cron: "0 9 * * *",
    });
    const id = created.ok ? created.task.id : "";
    const started = await s.runNow(id);
    await ticking(1_000);
    expect(s.list().tasks[0].status).toBe("running");

    s.noteNeedsInput(started.runId!);
    expect(s.list().tasks[0].status).toBe("needsInput");

    release!();
    await ticking(1_000);
    expect(s.list().tasks[0].status).toBe("active");
  });

  it("上一次运行等到过确认，不会把下一次运行也标成「等你处理」", async () => {
    const releases: Array<() => void> = [];
    const blocking = vi.fn(async (): Promise<RunResult> => {
      await new Promise<void>((resolve) => {
        releases.push(resolve);
      });
      return { sessionId: "session" };
    });
    const s = makeScheduler(blocking);
    const created = s.create({
      name: "要权限",
      prompt: "跑一遍",
      host: "local",
      workdir: "/repo",
      cron: "0 9 * * *",
    });
    const id = created.ok ? created.task.id : "";

    const first = await s.runNow(id);
    await ticking(1_000);
    s.noteNeedsInput(first.runId!);
    expect(s.list().tasks[0].status).toBe("needsInput");
    releases.shift()!();
    await ticking(1_000);

    // 第二次运行：还没人点确认 —— 不该继承上一轮那句「等你处理」。
    await s.runNow(id);
    await ticking(1_000);
    expect(s.list().tasks[0].status).toBe("running");
    releases.shift()!();
    await ticking(1_000);
    expect(s.list().tasks[0].status).toBe("active");
  });

  it("每条任务只保留最近 50 条运行记录", async () => {
    const s = makeScheduler();
    const created = s.create({
      name: "跑很多次",
      prompt: "跑一遍",
      host: "local",
      workdir: "/repo",
      cron: "0 9 * * *",
    });
    const id = created.ok ? created.task.id : "";
    for (let index = 0; index < MAX_RUNS_PER_TASK + 3; index += 1) {
      await s.runNow(id);
      await ticking(10);
    }
    expect(s.list().runs.filter((item) => item.taskId === id).length).toBe(
      MAX_RUNS_PER_TASK,
    );
  });

  it("删除任务连带清掉它的运行历史", async () => {
    const s = makeScheduler();
    const created = s.create({
      name: "要删的",
      prompt: "跑一遍",
      host: "local",
      workdir: "/repo",
      cron: "0 9 * * *",
    });
    const id = created.ok ? created.task.id : "";
    await s.runNow(id);
    await ticking(1_000);
    expect(s.remove(id)).toBe(true);
    expect(s.list().tasks).toHaveLength(0);
    expect(s.list().runs).toHaveLength(0);
  });
});

describe("失败与未运行", () => {
  it("一次性任务跑失败：记失败，条目留着，不会自己变成已暂停", async () => {
    const failing = vi.fn(
      async (): Promise<RunResult> => ({
        error: "新建 worktree 失败：基线分支不存在",
      }),
    );
    const s = makeScheduler(failing);
    seedDueTask(new Date(Date.now() + 60_000).toISOString(), "跑一次的");
    s.start();
    await ticking(90_000);
    expect(failing).toHaveBeenCalledTimes(1);

    const snapshot = s.list();
    expect(snapshot.runs[0].status).toBe("failed");
    expect(snapshot.runs[0].error).toContain("基线分支不存在");
    // 它不会再触发，但也**不该被禁用**（二十秒后自己变「已暂停」会让人以为
    // 是自己停掉的）。状态是「未运行」：这条一次性任务没跑成。
    expect(snapshot.tasks[0].enabled).toBe(true);
    expect(snapshot.tasks[0].status).toBe("didNotRun");
    expect(snapshot.tasks[0].nextRunAt).toBeUndefined();

    // 之后一直 tick 也不会再跑一次。
    await ticking(600_000);
    expect(failing).toHaveBeenCalledTimes(1);
    expect(s.list().tasks[0].status).toBe("didNotRun");
  });

  it("主机连不上记「跳过」并留具体原因，任务保持启用", async () => {
    const unreachable = vi.fn(
      async (): Promise<RunResult> => ({
        skipReason: "host_unavailable",
        error: "连不上这台主机：Connection refused",
      }),
    );
    const s = makeScheduler(unreachable);
    const created = s.create({
      name: "跑在远端",
      prompt: "跑一遍",
      host: "ssh-1",
      workdir: "/repo",
      cron: "0 9 * * *",
    });
    expect(created.ok).toBe(true);
    const id = created.ok ? created.task.id : "";
    await s.runNow(id);
    await ticking(1_000);

    const run = s.list().runs[0];
    // 「未运行」而不是「失败」：任务本身没问题，下一次时间点照常尝试
    // （规格故事「任务跑在 WSL / SSH 主机上」场景 2）。
    expect(run.status).toBe("skipped");
    expect(run.skipReason).toBe("host_unavailable");
    expect(run.error).toContain("Connection refused");
    const task = s.list().tasks[0];
    expect(task.enabled).toBe(true);
    expect(task.nextRunAt).toBeDefined();
  });
});

describe("下次运行时间与派发抖动", () => {
  it("nextRunAt 存的就是时间表说的那个钟点，重算不会漂", () => {
    const s = makeScheduler();
    const created = s.create({
      name: "每天九点零七",
      prompt: "跑一遍",
      host: "local",
      workdir: "/repo",
      cron: "7 9 * * *",
    });
    expect(created.ok).toBe(true);
    const first = s.list().tasks[0].nextRunAt;
    const at = new Date(first!);
    // 抖动不落盘：秒位必须是 cron 的 0，否则列表上那个钟点就是假的。
    expect(at.getMinutes()).toBe(7);
    expect(at.getHours()).toBe(9);
    expect(at.getSeconds()).toBe(0);
    expect(at.getMilliseconds()).toBe(0);

    // 暂停再恢复要算出同一个时点（以前 Math.random 写进秒位，每算一次漂一次）。
    const id = created.ok ? created.task.id : "";
    s.setEnabled(id, false);
    s.setEnabled(id, true);
    expect(s.list().tasks[0].nextRunAt).toBe(first);
  });

  it("抖动在派发那一刻施加，且按任务 id 稳定", async () => {
    const s = makeScheduler();
    const created = s.create({
      name: "每分钟都跑",
      prompt: "跑一遍",
      host: "local",
      workdir: "/repo",
      cron: "* * * * *",
    });
    expect(created.ok).toBe(true);
    const id = created.ok ? created.task.id : "";
    const due = s.list().tasks[0].nextRunAt!;
    const offset = stableJitterMs(id);
    // 同一任务每次算出来都一样：这是「可复现」的全部意义。
    expect(stableJitterMs(id)).toBe(offset);
    expect(offset).toBeGreaterThanOrEqual(0);
    expect(offset).toBeLessThan(120_000);

    s.start();
    // cron 那个钟点之后、抖动还没过完：这一刻不该起会话。
    const beforeDispatch = new Date(due).getTime() + offset - Date.now() - 1;
    await ticking(beforeDispatch);
    expect(fired).toHaveLength(0);

    // 抖动过完后的一个轮询周期内一定触发，且记的是 cron 那个钟点。
    await ticking(21_000);
    expect(fired).toHaveLength(1);
    expect(fired[0].dueAt).toBe(due);
    expect(fired[0].trigger).toBe("schedule");
  });
});

describe("任务文件不可用", () => {
  it("读不出来时保留文件、报出路径，修好后重读恢复", () => {
    // store / write 都会往 console.error 报一句：这一组断言的是它们的契约，
    // 别让这几行字混进其它用例的输出里。
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = "{ 这不是任务表";
    h.files.set(store.path, broken);
    const brokenStore = new ScheduledTasksStore(store.path);

    // 列表是空的，但**不是**「没有任务」：页面要能说清是文件读不出来。
    expect(brokenStore.read().tasks).toEqual([]);
    expect(brokenStore.unavailable?.path).toBe(store.path);
    expect(brokenStore.unavailable?.error).toBeTruthy();

    const s = new ScheduledTaskScheduler({ store: brokenStore, run });
    scheduler = s;
    expect(s.list().unavailable?.path).toBe(store.path);

    // 一个字节都不写回：那份文件里可能还有用户手写的内容。
    brokenStore.write({
      version: 1,
      tasks: [],
      runs: [],
      lastSweepAt: new Date().toISOString(),
    });
    expect(h.files.get(store.path)).toBe(broken);

    // 用户修好文件之后点「重新读取」：恢复成任务列表，不再是不可用。
    const task = seedDueTask(new Date(Date.now() + 60_000).toISOString());
    h.files.set(
      store.path,
      JSON.stringify({ version: 1, tasks: [task], runs: [] }),
    );
    s.reload();
    expect(brokenStore.unavailable).toBeNull();
    expect(s.list().unavailable).toBeUndefined();
    expect(s.list().tasks).toHaveLength(1);

    errorSpy.mockRestore();
  });

  it("版本认不出来也算不可用（不能当空表覆盖掉）", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const future = JSON.stringify({ version: 2, tasks: [], runs: [] });
    h.files.set(store.path, future);
    const brokenStore = new ScheduledTasksStore(store.path);
    expect(brokenStore.unavailable).not.toBeNull();
    brokenStore.write({ version: 1, tasks: [], runs: [] });
    expect(h.files.get(store.path)).toBe(future);
    errorSpy.mockRestore();
  });
});

describe("建 worktree 失败", () => {
  it("记「跳过」+ 单独一档原因，任务保持启用、下一次照常", async () => {
    const failing = vi.fn(
      async (): Promise<RunResult> => ({
        skipReason: "worktree_failed",
        error: "新建 worktree 失败：基线分支不存在",
      }),
    );
    const s = makeScheduler(failing);
    const created = s.create({
      name: "每轮新建树",
      prompt: "跑一遍",
      host: "local",
      workdir: "/repo",
      cron: "0 9 * * *",
      useWorktree: true,
    });
    expect(created.ok).toBe(true);
    const id = created.ok ? created.task.id : "";
    await s.runNow(id);
    await ticking(1_000);

    const run = s.list().runs[0];
    // 与「指令跑错了」（failed）分开：这次根本没起会话，原因单独一档。
    expect(run.status).toBe("skipped");
    expect(run.skipReason).toBe("worktree_failed");
    expect(run.error).toContain("基线分支不存在");
    expect(run.sessionId).toBeUndefined();

    const task = s.list().tasks[0];
    // 任务本身没毛病：不暂停、下一次照常尝试。
    expect(task.enabled).toBe(true);
    expect(task.nextRunAt).toBeDefined();
  });
});
