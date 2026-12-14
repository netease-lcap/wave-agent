import { createHash, randomUUID } from "crypto";
import { describeCron, nextRun, parseCron } from "./cron.js";
import type { ScheduledTasksStore } from "./store.js";
import {
  CATCH_UP_WINDOW_MS,
  MAX_RUNS_PER_TASK,
  MAX_SCHEDULED_TASKS,
  type ScheduledTask,
  type ScheduledTaskRun,
  type ScheduledTasksFile,
  type SkipReason,
} from "./types.js";

/** 触发一次运行时交给 runner 的东西。 */
export interface RunRequest {
  /** 这次运行的记录 id —— 宿主把会话与它挂起来（「等你处理」要回写到这一条）。 */
  runId: string;
  task: ScheduledTask;
  trigger: ScheduledTaskRun["trigger"];
  /** 本该执行的时间点（补跑时就是被错过的那一次）。 */
  dueAt?: string;
}

export interface RunResult {
  sessionId?: string;
  /** 起会话失败时的一句话原因（已过 `oneLine`，可直接显示）。 */
  error?: string;
  /** 起会话之前就判定跑不了时，直接说明原因，不再编一句 error。 */
  skipReason?: SkipReason;
  worktreePath?: string;
  branch?: string;
}

export interface SchedulerDeps {
  store: ScheduledTasksStore;
  run: (request: RunRequest) => Promise<RunResult>;
  now?: () => Date;
  /** 每次任务/运行记录变化后调用，宿主据此推给界面。 */
  onChange?: (file: ScheduledTasksFile) => void;
}

/** 建任务/改任务时收的字段（id、时间由调度器补）。 */
export interface ScheduledTaskInput {
  name: string;
  prompt: string;
  host: string;
  workdir: string;
  cron?: string;
  fireAt?: string;
  enabled?: boolean;
  model?: string;
  permissionMode?: string;
  useWorktree?: boolean;
  sourceBranch?: string;
}

/** 界面上的任务状态 —— 由 `enabled`、时间表与最近一次运行**推导**，不落盘。 */
export type TaskStatus =
  | "active"
  | "paused"
  | "completed"
  | "didNotRun"
  /** 这次运行卡在权限确认 / 提问上，等人去看（规格故事「到点执行」场景 11）。 */
  | "needsInput"
  | "running";

export interface ScheduledTaskView extends ScheduledTask {
  status: TaskStatus;
  /** 人话时间表（一次性任务是「只跑一次」）。 */
  scheduleText: string;
}

export interface ScheduledTasksSnapshot {
  tasks: ScheduledTaskView[];
  runs: ScheduledTaskRun[];
  /**
   * 任务文件读不出来时的现场（路径 + 原因）。界面据此把空列表说成「任务文件
   * 不可用」而不是「没有任务」—— 后者会让人以为任务被删了（规格边界情况
   * 「任务由文件承载」）。
   */
  unavailable?: { path: string; error: string };
}

/** 轮询间隔：cron 的最小粒度是分钟，20 秒足够准又不会太吵。 */
const TICK_MS = 20_000;
/**
 * 允许的迟到量。小于它的就当「准时」（前后两次 tick 之间触发的那一次）；
 * 大于它说明应用当时没在跑，走补跑流程。
 */
const ON_TIME_GRACE_MS = 90_000;
/** 循环任务的随机延迟上限（秒）—— 别让一堆任务挤在同一秒起会话。 */
const MAX_JITTER_SECONDS = 120;

/**
 * 派发那一刻施加的延迟：按任务 id 的 sha256 算，同一个任务每次算出来都一样。
 *
 * 不落进 `nextRunAt`：那样「下次运行」在每次重算（改名字、暂停再恢复、重启）
 * 之后都会往后漂，用户看到的钟点和真正触发的钟点也对不上。只在派发时加，列表
 * 上显示的就是时间表说的那个钟点（对齐 Claude Code 的 `sha256(taskId) % N`）。
 */
export function stableJitterMs(taskId: string): number {
  const digest = createHash("sha256").update(taskId).digest();
  // 取前 4 字节当无符号整数再取模：等价于 sha256 % N，但不受 JS 数字精度
  // 影响（整段 hash 当大整数读会丢低位）。
  return digest.readUInt32BE(0) % (MAX_JITTER_SECONDS * 1000);
}

export class ScheduledTaskScheduler {
  private timer: NodeJS.Timeout | null = null;
  /** 当前在跑的任务 id —— 全局同时只允许一个运行（规格「同一时刻只跑一个」）。 */
  private activeTaskId: string | null = null;
  private readonly now: () => Date;

  constructor(private readonly deps: SchedulerDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  start(): void {
    if (this.timer) return;
    this.sweep();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  list(): ScheduledTasksSnapshot {
    const file = this.deps.store.read();
    const tasks = file.tasks.map((task) => this.toView(task, file));
    const order = new Map(tasks.map((t, i) => [t.id, i]));
    const runs = [...file.runs].sort((a, b) => {
      // 新的在前；同一任务内按开始时间倒序。
      const byTask = (order.get(a.taskId) ?? 0) - (order.get(b.taskId) ?? 0);
      return byTask !== 0 ? byTask : b.startedAt.localeCompare(a.startedAt);
    });
    const unavailable = this.deps.store.unavailable;
    return unavailable ? { tasks, runs, unavailable } : { tasks, runs };
  }

  /** 「重新读取」：文件被修好 / 移走之后再试一次，读到什么就推什么。 */
  reload(): void {
    this.deps.store.reload();
    this.deps.onChange?.(this.deps.store.read());
  }

  create(
    input: ScheduledTaskInput,
  ): { ok: true; task: ScheduledTask } | { ok: false; error: string } {
    const file = this.deps.store.read();
    if (file.tasks.length >= MAX_SCHEDULED_TASKS) {
      return {
        ok: false,
        error: `最多只能有 ${MAX_SCHEDULED_TASKS} 条定时任务，先删掉一些再加。`,
      };
    }
    const validation = this.validate(input, file.tasks);
    if (!validation.ok) return validation;

    const nowIso = this.now().toISOString();
    const task: ScheduledTask = {
      id: randomUUID(),
      name: input.name.trim(),
      prompt: input.prompt,
      host: input.host,
      workdir: input.workdir,
      schedule: { cron: input.cron, fireAt: input.fireAt },
      enabled: input.enabled ?? true,
      model: input.model,
      permissionMode: input.permissionMode,
      useWorktree: input.useWorktree ?? false,
      sourceBranch: input.sourceBranch,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    task.nextRunAt = this.computeNextRun(task)?.toISOString();
    this.commit({ ...file, tasks: [...file.tasks, task] });
    return { ok: true, task };
  }

  update(
    id: string,
    patch: Partial<ScheduledTaskInput>,
  ): { ok: true; task: ScheduledTask } | { ok: false; error: string } {
    const file = this.deps.store.read();
    const index = file.tasks.findIndex((t) => t.id === id);
    if (index < 0) return { ok: false, error: "这条定时任务已经不存在了。" };

    const current = file.tasks[index];
    const merged: ScheduledTaskInput = {
      name: patch.name ?? current.name,
      prompt: patch.prompt ?? current.prompt,
      host: patch.host ?? current.host,
      workdir: patch.workdir ?? current.workdir,
      cron: patch.cron ?? current.schedule.cron,
      fireAt: patch.fireAt ?? current.schedule.fireAt,
      enabled: patch.enabled ?? current.enabled,
      model: patch.model ?? current.model,
      permissionMode: patch.permissionMode ?? current.permissionMode,
      useWorktree: patch.useWorktree ?? current.useWorktree,
      sourceBranch: patch.sourceBranch ?? current.sourceBranch,
    };
    const validation = this.validate(merged, file.tasks, id);
    if (!validation.ok) return validation;

    const scheduleChanged =
      merged.cron !== current.schedule.cron ||
      merged.fireAt !== current.schedule.fireAt;
    const task: ScheduledTask = {
      ...current,
      name: merged.name.trim(),
      prompt: merged.prompt,
      host: merged.host,
      workdir: merged.workdir,
      schedule: { cron: merged.cron, fireAt: merged.fireAt },
      enabled: merged.enabled ?? true,
      model: merged.model,
      permissionMode: merged.permissionMode,
      useWorktree: merged.useWorktree ?? false,
      sourceBranch: merged.sourceBranch,
      updatedAt: this.now().toISOString(),
    };
    // 时间表没动就别重算 nextRunAt：否则每改一次名字，下一次触发时间都会往后漂。
    if (scheduleChanged || !task.enabled) {
      task.nextRunAt = task.enabled
        ? this.computeNextRun(task)?.toISOString()
        : undefined;
    }
    if (!task.enabled) task.nextRunAt = undefined;

    const tasks = [...file.tasks];
    tasks[index] = task;
    this.commit({ ...file, tasks });
    return { ok: true, task };
  }

  remove(id: string): boolean {
    const file = this.deps.store.read();
    const tasks = file.tasks.filter((t) => t.id !== id);
    if (tasks.length === file.tasks.length) return false;
    this.commit({
      ...file,
      tasks,
      runs: file.runs.filter((r) => r.taskId !== id),
    });
    return true;
  }

  /** 暂停 / 恢复。恢复时按「下一次将来的时候」重算，不补跑暂停期间错过的。 */
  setEnabled(id: string, enabled: boolean): boolean {
    const file = this.deps.store.read();
    const index = file.tasks.findIndex((t) => t.id === id);
    if (index < 0) return false;
    const task = {
      ...file.tasks[index],
      enabled,
      updatedAt: this.now().toISOString(),
    };
    task.nextRunAt = enabled
      ? this.computeNextRun(task)?.toISOString()
      : undefined;
    const tasks = [...file.tasks];
    tasks[index] = task;
    this.commit({ ...file, tasks });
    return true;
  }

  /**
   * 「立即运行」：与到点触发走同一条路，只是不看时间表、不动 nextRunAt。
   * 返回这次的运行记录 id（界面据此高亮）。
   */
  async runNow(
    id: string,
  ): Promise<{ ok: boolean; runId?: string; error?: string }> {
    const file = this.deps.store.read();
    const task = file.tasks.find((t) => t.id === id);
    if (!task) return { ok: false, error: "这条定时任务已经不存在了。" };
    if (this.activeTaskId !== null) {
      this.recordSkip(task, "global_limit", undefined, "manual");
      return { ok: false, error: "已经有一个定时任务在跑了，等它结束再试。" };
    }
    const run = this.startRun(task, "manual", undefined);
    return { ok: true, runId: run.id };
  }

  // ── 调度 ────────────────────────────────────────────────────────────────

  /** 启动时先补一次：应用关着时错过的时间点在这里处理。 */
  private sweep(): void {
    const file = this.deps.store.read();
    this.commit({ ...file, lastSweepAt: this.now().toISOString() });
    this.tick();
  }

  private tick(): void {
    const now = this.now();
    const file = this.deps.store.read();

    for (const task of file.tasks) {
      if (!task.enabled) continue;
      if (task.schedule.fireAt && task.lastRunAt) continue; // 一次性任务已跑完

      let due = task.nextRunAt ? new Date(task.nextRunAt) : null;
      if (!due) {
        // 一次性任务的时间点已经过去（跑成没跑成都一样）：它再也不会触发，
        // 但也**不该被禁用** —— 失败的那条要留着让用户看见原因，而不是二十秒
        // 后自己变成「已暂停」。状态由 `toView` 按 lastRunAt 推导。
        if (task.schedule.fireAt) continue;
        // 老数据 / 恢复后没有 nextRunAt：按现在往后算一次，不补历史。
        due = this.computeNextRun(task, now);
        if (!due) {
          this.markInvalidSchedule(task);
          continue;
        }
        this.patchTask(task.id, { nextRunAt: due.toISOString() });
        continue;
      }
      // 迟到的判据也按「抖动之后的那一刻」算：抖动最多 120 秒，比准时宽限
      // （90 秒）还长，拿原始时点算会把抖动大的任务全都误判成补跑。
      const dispatchAt = due.getTime() + this.dispatchJitterMs(task);
      if (dispatchAt > now.getTime()) continue;

      const lateBy = now.getTime() - dispatchAt;
      if (lateBy <= ON_TIME_GRACE_MS) {
        this.fire(task, "schedule", due.toISOString());
        continue;
      }

      // 迟到了：应用当时没在运行（或电脑在睡）。
      if (lateBy > CATCH_UP_WINDOW_MS) {
        this.recordSkip(task, "too_late", due.toISOString());
        this.advance(task, now);
        continue;
      }
      this.fire(task, "catch_up", due.toISOString());
    }
  }

  private fire(
    task: ScheduledTask,
    trigger: ScheduledTaskRun["trigger"],
    dueAt: string,
  ): void {
    if (this.activeTaskId !== null) {
      this.recordSkip(
        task,
        this.activeTaskId === task.id ? "per_task_limit" : "global_limit",
        dueAt,
      );
      this.advance(task, this.now());
      return;
    }
    this.startRun(task, trigger, dueAt);
    this.advance(task, this.now());
  }

  /** 先落一条 running 记录（界面立刻能看见「运行中」），再异步起会话。 */
  private startRun(
    task: ScheduledTask,
    trigger: ScheduledTaskRun["trigger"],
    dueAt: string | undefined,
  ): ScheduledTaskRun {
    const nowIso = this.now().toISOString();
    const run: ScheduledTaskRun = {
      id: randomUUID(),
      taskId: task.id,
      trigger,
      dueAt,
      startedAt: nowIso,
      status: "running",
    };
    this.activeTaskId = task.id;
    this.commit({ ...this.deps.store.read(), runs: this.appendRun(run) });

    void this.deps
      .run({ runId: run.id, task, trigger, dueAt })
      .then((result) => {
        // 先结掉「在跑」再落运行结果：宿主是拿这一刻的 activeTaskId 推快照的，
        // 反过序就会推出一条「历史写成功、徽标还停在运行中」的快照，要等下一次
        // tick 才自愈（真机截图里能看到）。
        this.release(task.id);
        this.finishRun(run.id, {
          status: result.skipReason
            ? "skipped"
            : result.error
              ? "failed"
              : "succeeded",
          sessionId: result.sessionId,
          error: result.error,
          skipReason: result.skipReason,
          worktreePath: result.worktreePath,
          branch: result.branch,
        });
        if (!result.skipReason && !result.error) {
          this.patchTask(task.id, { lastRunAt: nowIso });
        }
      })
      .catch((error: unknown) => {
        this.release(task.id);
        this.finishRun(run.id, {
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        this.release(task.id);
      });

    return run;
  }

  /** 放掉「在跑」（幂等）：运行一结束就该放，徽标不该跟着 promise 的尾巴走。 */
  private release(taskId: string): void {
    if (this.activeTaskId === taskId) this.activeTaskId = null;
  }

  /**
   * 这次运行开始等人点头了。会话不在眼前时确认框不弹（宿主只在 pane 里弹），
   * 所以「卡在权限上」这件事只有任务列表能说清楚（规格故事 P1 场景 11）。
   */
  noteNeedsInput(runId: string): void {
    const file = this.deps.store.read();
    const runs = file.runs.map((run) =>
      run.id === runId && !run.needsInput ? { ...run, needsInput: true } : run,
    );
    this.commit({ ...file, runs });
  }

  private finishRun(runId: string, patch: Partial<ScheduledTaskRun>): void {
    const file = this.deps.store.read();
    const runs = file.runs.map((run) =>
      run.id === runId
        ? { ...run, ...patch, endedAt: this.now().toISOString() }
        : run,
    );
    this.commit({ ...file, runs });
  }

  private recordSkip(
    task: ScheduledTask,
    skipReason: SkipReason,
    dueAt: string | undefined,
    trigger: ScheduledTaskRun["trigger"] = "schedule",
  ): void {
    const nowIso = this.now().toISOString();
    const run: ScheduledTaskRun = {
      id: randomUUID(),
      taskId: task.id,
      trigger,
      dueAt,
      startedAt: nowIso,
      endedAt: nowIso,
      status: "skipped",
      skipReason,
    };
    this.commit({ ...this.deps.store.read(), runs: this.appendRun(run) });
  }

  /** 把 nextRunAt 前移到现在之后的下一次（一次性任务则清空）。 */
  private advance(task: ScheduledTask, from: Date): void {
    const next = this.computeNextRun(task, from);
    this.patchTask(task.id, {
      nextRunAt: next ? next.toISOString() : undefined,
    });
  }

  /**
   * 这一次派发该往后错开多少：循环任务按任务 id 的稳定 hash 摊开，一次性任务
   * 说了几点就几点（规格边界情况「随机延迟」）。
   */
  private dispatchJitterMs(task: ScheduledTask): number {
    return task.schedule.cron ? stableJitterMs(task.id) : 0;
  }

  private computeNextRun(task: ScheduledTask, from?: Date): Date | null {
    const now = from ?? this.now();
    if (task.schedule.fireAt) {
      const at = new Date(task.schedule.fireAt);
      if (Number.isNaN(at.getTime())) return null;
      return at.getTime() > now.getTime() ? at : null;
    }
    if (!task.schedule.cron) return null;
    // 原样存时间表说的那个钟点：随机延迟在派发时现算（`dispatchJitterMs`），
    // 落在这儿会让「下次运行」每重算一次就漂一次。
    return nextRun(task.schedule.cron, now);
  }

  private markInvalidSchedule(task: ScheduledTask): void {
    const file = this.deps.store.read();
    const tasks = file.tasks.map((t) =>
      t.id === task.id ? { ...t, enabled: false, nextRunAt: undefined } : t,
    );
    this.commit({ ...file, tasks });
  }

  private patchTask(id: string, patch: Partial<ScheduledTask>): void {
    const file = this.deps.store.read();
    const tasks = file.tasks.map((t) => (t.id === id ? { ...t, ...patch } : t));
    this.commit({ ...file, tasks });
  }

  /** 追加运行记录并裁到上限（每条任务自己保留最近 MAX_RUNS_PER_TASK 条）。 */
  private appendRun(run: ScheduledTaskRun): ScheduledTaskRun[] {
    const file = this.deps.store.read();
    const all = [run, ...file.runs];
    const kept: ScheduledTaskRun[] = [];
    const perTask = new Map<string, number>();
    for (const item of all) {
      const count = perTask.get(item.taskId) ?? 0;
      if (count >= MAX_RUNS_PER_TASK) continue;
      perTask.set(item.taskId, count + 1);
      kept.push(item);
    }
    return kept;
  }

  private commit(file: ScheduledTasksFile): void {
    this.deps.store.write(file);
    this.deps.onChange?.(file);
  }

  // ── 校验与视图 ────────────────────────────────────────────────────────────

  private validate(
    input: ScheduledTaskInput,
    tasks: ScheduledTask[],
    selfId?: string,
  ): { ok: true } | { ok: false; error: string } {
    const name = input.name.trim();
    if (!name) return { ok: false, error: "任务名不能为空。" };
    if (tasks.some((t) => t.id !== selfId && t.name.trim() === name)) {
      return { ok: false, error: `已经有一条叫「${name}」的定时任务了。` };
    }
    if (!input.prompt.trim()) return { ok: false, error: "指令不能为空。" };
    if (!input.workdir.trim()) return { ok: false, error: "请选择工作目录。" };
    const hasCron = Boolean(input.cron);
    const hasFireAt = Boolean(input.fireAt);
    if (hasCron === hasFireAt) {
      return { ok: false, error: "时间表要么是循环的，要么是一次性的。" };
    }
    if (hasCron && !parseCron(input.cron!)) {
      return { ok: false, error: "时间表格式不对。" };
    }
    if (hasCron && !nextRun(input.cron!, this.now())) {
      return { ok: false, error: "这个时间表永远不会触发，换一个。" };
    }
    return { ok: true };
  }

  private toView(
    task: ScheduledTask,
    file: ScheduledTasksFile,
  ): ScheduledTaskView {
    const runs = file.runs.filter((r) => r.taskId === task.id);
    const latest = runs.sort((a, b) =>
      b.startedAt.localeCompare(a.startedAt),
    )[0];
    let status: TaskStatus;
    // 只看**这一次**运行：needsInput 标在那条 run 上之后就再没清过（那次运行
    // 结束时它也不会自己变回 false），用「历史里任意一条弹过确认」判会把之后
    // 每一轮都标成「等你处理」——侧栏徽标跟着常驻误报。
    if (this.activeTaskId === task.id && latest?.needsInput) {
      status = "needsInput";
    } else if (this.activeTaskId === task.id) {
      status = "running";
    } else if (!task.enabled) {
      status = "paused";
    } else if (task.schedule.fireAt) {
      // 一次性任务：真跑成了才是「已跑完」，失败 / 跳过的是「未运行」——
      // 它已经不会再触发，标成「已启用」等于骗用户它还在等。
      status = task.lastRunAt ? "completed" : "didNotRun";
    } else if (
      latest &&
      latest.status === "skipped" &&
      (latest.skipReason === "app_closed" || latest.skipReason === "too_late")
    ) {
      status = "didNotRun";
    } else {
      status = "active";
    }
    const scheduleText = task.schedule.fireAt
      ? `只跑一次 · ${formatLocal(new Date(task.schedule.fireAt))}`
      : describeCron(task.schedule.cron ?? "");
    return { ...task, status, scheduleText };
  }
}

function formatLocal(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
