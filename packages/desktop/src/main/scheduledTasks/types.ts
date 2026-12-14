/**
 * 定时任务（scheduled tasks）的领域模型 —— 桌面端主进程持有。
 *
 * 一条任务 = 指令 + 时间表 + 工作位置（主机 + 目录）。到点由主进程起一个新会话
 * 执行；每次运行在 `runs` 里留一条记录，指向那个会话。规格见
 * `docs/specs/automation/scheduled-tasks.md`。
 *
 * 这里只放**可持久化**的字段：任务状态（启用 / 已暂停 / 等你处理 / 未运行…）是
 * 由 `enabled`、时间表与最近一次运行**推导**出来的，不落盘 —— 落盘的状态一定会
 * 和真实情况不一致（例如关掉应用期间没人会把状态改成「未运行」）。
 */

/** 工作位置的主机标识：`local` / SSH 连接 id / `wsl:<distro>`。 */
export type ScheduledTaskHost = string;

/** 时间表：循环（`cron`）与一次性（`fireAt`）二选一。 */
export interface ScheduledTaskSchedule {
  /** 5 段 cron（分 时 日 月 周），按本机时区解释。 */
  cron?: string;
  /** 一次性任务的触发时刻（ISO 字符串）。 */
  fireAt?: string;
}

export interface ScheduledTask {
  id: string;
  /** 名称，任务之间不可重名 —— 起会话时它就是会话标题。 */
  name: string;
  /** 交给新会话的指令。 */
  prompt: string;
  host: ScheduledTaskHost;
  workdir: string;
  schedule: ScheduledTaskSchedule;
  enabled: boolean;
  /** 模型；留空表示沿用新会话的默认模型。 */
  model?: string;
  /** 权限模式；留空表示按会话默认（远端主机上可能由远端设置决定）。 */
  permissionMode?: string;
  /** 每次运行是否新建 worktree（默认关，见规格「让每次运行在自己的 worktree 里」）。 */
  useWorktree?: boolean;
  /** worktree 的基线分支；留空按 `worktree.baseRef` 设置。 */
  sourceBranch?: string;
  createdAt: string;
  updatedAt: string;
  /** 最近一次**真正起过会话**的时间（一次性任务据此判定「已跑完」）。 */
  lastRunAt?: string;
  /**
   * 下一次触发时刻 = 时间表说的那个钟点，**不含**派发时的随机延迟（抖动每次
   * 派发现算，见 scheduler.ts 的 stableJitterMs）。调度器每次触发/跳过之后立刻
   * 前移，所以「应用关着时错过的那一次」就是它停在过去 —— 启动时据此补跑或记
   * 「未运行」。不落这个字段就要靠"上次检查时间"反推，多一个时间源就多一种不一致。
   */
  nextRunAt?: string;
}

/**
 * 一次运行被跳过的原因。文案在渲染层，枚举值要稳定（会落盘）。
 * 取值对齐对标产品：单任务并发 / 全局并发 / 需要重新登录 / 主机相关 / 工作目录
 * 相关 / 启动失败 / 以及最朴素的「应用没在运行」。
 */
export type SkipReason =
  | "per_task_limit"
  | "global_limit"
  | "sign_in_required"
  | "host_unavailable"
  | "host_not_allowed"
  | "folder_not_trusted"
  | "folder_missing"
  | "start_failed"
  /**
   * 这次没能建出 worktree（任务开着「每次运行新建 worktree」）。与「指令跑错了」
   * 分开：任务本身没问题，是工作副本建不出来，用户改完基线分支可以直接重试
   * （规格故事「让每次运行在自己的 worktree 里」场景 2）。
   */
  | "worktree_failed"
  | "not_available"
  /** 应用没在运行，错过了那次（补跑窗口内会被改用 catch_up 起一次）。 */
  | "app_closed"
  /** 错过了，而且已经超过补跑窗口。 */
  | "too_late";

export type RunStatus = "running" | "succeeded" | "failed" | "skipped";

export interface ScheduledTaskRun {
  id: string;
  taskId: string;
  /** 这次运行的触发来源：到点、补跑、手动「立即运行」。 */
  trigger: "schedule" | "catch_up" | "manual";
  /** 本该执行的时间点（补跑时就是被错过的那一次）。 */
  dueAt?: string;
  startedAt: string;
  endedAt?: string;
  status: RunStatus;
  /** 起出来的会话 id —— 历史行点进去就打开它。 */
  sessionId?: string;
  skipReason?: SkipReason;
  /**
   * 失败原因：已过 `oneLine` 压成一行，长度按 `RUN_FAILURE_REASON_MAX` 截断
   * （详情页要能看见宿主原文的尾巴，默认的 120 字不够）。
   */
  error?: string;
  /**
   * 这次运行正在等人点头（权限确认 / 提问）。会话没被打开时确认框不弹，任务列表
   * 靠这一位把状态从「运行中」改成「等你处理」（规格故事 P1 场景 11）。
   */
  needsInput?: boolean;
  /** 这次运行用的是哪个 worktree / 分支（开了「每次运行新建 worktree」时）。 */
  worktreePath?: string;
  branch?: string;
}

/** 任务与运行历史的落盘形状。 */
export interface ScheduledTasksFile {
  /** 文件版本，将来迁移用。 */
  version: 1;
  tasks: ScheduledTask[];
  runs: ScheduledTaskRun[];
  /** 已处理过的错过后，最近一次检查的时间点（避免重复补跑同一档）。 */
  lastSweepAt?: string;
}

export const EMPTY_FILE: ScheduledTasksFile = {
  version: 1,
  tasks: [],
  runs: [],
};

/** 同时存在的任务上限（与 `/loop` 的 CronCreate 保持一致）。 */
export const MAX_SCHEDULED_TASKS = 50;
/** 每条任务保留的运行记录条数。 */
export const MAX_RUNS_PER_TASK = 50;
/** 错过多久以内还值得补跑（超过就记「未运行（已过期太久）」）。 */
export const CATCH_UP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 运行失败原因的长度预算（`oneLine` 的第二个参数）。
 *
 * 详情页要把宿主原文照读出来：建 worktree 失败时最有用的尾巴是 git 那句
 * `fatal: invalid reference: <基线分支>`——按 `oneLine` 默认的 120 字正好把它切掉，
 * 用户就看不出该改哪个分支（规格「让每次运行在自己的 worktree 里」场景 2）。
 */
export const RUN_FAILURE_REASON_MAX = 500;
