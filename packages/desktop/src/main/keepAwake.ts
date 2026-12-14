import type { KeepAwakeSettings } from "./configStore";

/**
 * 桌面端保活（spec docs/specs/desktop/desktop-keep-awake.md）。
 *
 * 只干一件事：当本机有会话在工作时，用 Electron 的
 * `powerSaveBlocker.start("prevent-app-suspension")` 阻止系统**空闲休眠**——
 * 不阻止显示器关闭、也不阻止合盖（场景 1 / 边界「只管空闲休眠」）。
 *
 * 三档开关都在 configStore：总开关 `enabled` 只放行、不自己产生占用（边界
 * 「总开关只放行，不自己占用」）；`whileWorking` 是唯一的占用来源；`onBattery`
 * 决定电池供电时是否照样占用（故事 3）。
 *
 * 占用按来源计数（`sessions` + `background`），最后一个来源消失才真正放开
 * （场景 4）；放开之前还有 30 秒宽限，后台任务仍在跑时每 30 秒顺延、最多续到
 * 16 分钟（场景 2 / 3）。另外三道安全阀防止异常工作永久挡住休眠：单会话 1 小时
 * 无进展判停滞、单会话累计 24 小时硬顶（场景 5 / 6）。
 */

/** 工作结束后不立刻放开休眠的宽限期（场景 2）。 */
const GRACE_MS = 30_000;
/** 宽限顺延的上限：从工作结束算起最多到 16 分钟（场景 3）。 */
const GRACE_MAX_MS = 16 * 60_000;
/** 单会话无新进展多久判停滞（场景 5）。 */
const STALL_MS = 60 * 60_000;
/** 仍有可丢失的后台工作时，停滞判定放宽到的上限（场景 5）。 */
const STALL_WITH_BACKGROUND_MS = 3 * 60 * 60_000;
/** 单会话累计保活硬顶（场景 6）。 */
const MAX_HOLD_MS = 24 * 60 * 60_000;
/** 巡检间隔：停滞 / 硬顶 / 无输入时长采样都在这条 tick 上量。 */
const TICK_MS = 60_000;
/** 结束提示阈值：保活满 10 分钟、且其中连续 10 分钟没有键鼠输入（故事 4 场景 1）。 */
const NOTICE_HELD_MS = 10 * 60_000;
const NOTICE_AWAY_MS = 10 * 60_000;
/** 进展采样节流：流式增量每几百毫秒来一次，没必要每次都写时间戳。 */
const PROGRESS_THROTTLE_MS = 1_000;

/** 释放原因。只有 `idle`（工作自然结束）才可能弹「刚才为你保持了」（场景 2-3）。 */
export type KeepAwakeReleaseReason =
  | "idle"
  | "battery"
  | "setting_off"
  | "stalled"
  | "max"
  | "disposed";

/** 一次长时间保活结束的统计，供宿主弹提示条（故事 4）。 */
export interface KeptAwakeNotice {
  /** 这次阻止休眠持续了多久（毫秒）。 */
  heldMs: number;
  /** 期间最长的一段「没有键盘鼠标输入」时长（毫秒）。 */
  awayMs: number;
  /** 最后一个结束工作的来源 key（宿主据此把提示挂回那个会话）。 */
  sessionKey?: string;
}

/** 日志明细——宿主把它交给 console，测试里换成数组。 */
export type KeepAwakeLogDetail = Record<string, string | number | boolean>;

export interface KeepAwakeDeps {
  /** 现读三个开关——设置改动不需要重启服务，下一次判定就是新值。 */
  getSettings(): KeepAwakeSettings;
  /** `powerSaveBlocker.start("prevent-app-suspension")`，返回 blocker id。 */
  startBlocker(): number;
  /** `powerSaveBlocker.stop(id)`。 */
  stopBlocker(id: number): void;
  /** `powerMonitor.isOnBatteryPower()`。 */
  isOnBatteryPower(): boolean;
  /** `powerMonitor.getSystemIdleTime() * 1000`。 */
  getSystemIdleMs(): number;
  log(event: string, detail: KeepAwakeLogDetail): void;
  /** 满足阈值且没有被睡过打断时回调，宿主据此给会话推提示条。 */
  onStayedAwake(notice: KeptAwakeNotice): void;
}

interface SessionHold {
  /** 这次持有的起点（硬顶从这里算，场景 6）。 */
  since: number;
  /** 最近一次有新进展的时间（停滞判定从这里算，场景 5）。 */
  lastProgressAt: number;
}

export class KeepAwakeService {
  private readonly deps: KeepAwakeDeps;
  private readonly sessions = new Map<string, SessionHold>();
  /**
   * 后台任务来源，按会话记。任务列表是**按会话**下发的，一个会话报「空了」
   * 不该抹掉另一个会话还在跑的后台任务（故事 1 场景 1「任一本地会话」）。
   */
  private readonly backgroundKeys = new Set<string>();
  /** 每个来源这次持有的起点：停滞摘源后同一回合再计回来，24 小时硬顶仍从原点算。 */
  private readonly sinceByKey = new Map<string, number>();
  /**
   * 被安全阀从 sessions 里摘掉、但会话可能还在干活的来源。停滞摘掉的允许同一
   * 回合报进展时重新计回来；24 小时硬顶摘掉的不再重建（否则封顶无效，场景 6）。
   */
  private readonly parkedKeys = new Map<string, "stalled" | "max">();
  private blockerId: number | null = null;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;
  private graceStartedAt: number | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  /** 这次 blocker 的起点；null = 当前没有阻止休眠。 */
  private heldStartedAt: number | null = null;
  private heldMaxAwayMs = 0;
  /** 保活期间系统睡过——没保住的部分不做宣示（故事 4 场景 2）。 */
  private sleptWhileHeld = false;
  /** 最后一个结束工作的来源——提示条要挂回那个会话（故事 4 场景 1）。 */
  private lastFinishedKey: string | undefined;
  /** 最后一个来源是「会话被关闭 / 归档」而不是自然结束了工作（故事 4 场景 3）。 */
  private lastFinishWasClose = false;
  /** 安全阀摘掉了来源：宽限到点时用它当释放原因，因此不会弹「刚才为你保持了」。 */
  private pendingReleaseReason: "stalled" | "max" | null = null;
  /**
   * 宽限已经续到上限并放开过一次。之后同一个后台任务再让 apply 重判（插拔电、
   * 唤醒、别的会话起止）都不重新占用，否则 16 分钟的上限等于没有；只有新的
   * 后台任务出现、或又有会话开始工作才重新计时（场景 3）。
   */
  private backgroundGraceExpired = false;
  private disposed = false;

  /** 是否还有后台任务在跑（任一来源即可）。 */
  private get backgroundActive(): boolean {
    return this.backgroundKeys.size > 0;
  }

  constructor(deps: KeepAwakeDeps) {
    this.deps = deps;
  }

  /** 某个会话的工作开始了 / 结束了（回合起止、后台任务起止都走这里）。 */
  setSessionWorking(key: string, working: boolean): void {
    if (this.disposed) return;
    if (working) {
      const now = Date.now();
      const hold = this.sessions.get(key);
      if (hold) {
        // 同一个会话的后续工作：只刷新进展时间，不动 24 小时硬顶的起点。
        hold.lastProgressAt = now;
      } else {
        // 上一次工作结束（或停滞）之后又开工：硬顶从这一刻重新算。
        this.sinceByKey.set(key, now);
        this.parkedKeys.delete(key);
        this.sessions.set(key, { since: now, lastProgressAt: now });
      }
      // 有工作回来就取消待执行的宽限释放（场景 2「宽限内没有新的工作活动才恢复
      // 允许休眠」的反面）。
      this.lastFinishWasClose = false;
      this.apply();
      return;
    }
    if (this.sessions.delete(key)) {
      this.lastFinishedKey = key;
      // 自然结束：这次保活可以宣示（故事 4 场景 1）。
      this.lastFinishWasClose = false;
      this.parkedKeys.delete(key);
      this.apply();
    }
  }

  /**
   * 会话被关闭 / 归档：摘掉它的来源，且这次保活不做宣示——用户自己关了会话，
   * 「现在可以正常休眠了」对他就没有信息量（故事 4 场景 3）。
   */
  forgetSession(key: string): void {
    if (this.disposed) return;
    const removedSession = this.sessions.delete(key);
    this.backgroundKeys.delete(key);
    this.sinceByKey.delete(key);
    this.parkedKeys.delete(key);
    // 回合已自然结束、正处宽限窗口时 sessions 里已经没有这个 key 了，但只要它
    // 是最后一个结束的来源，这次保活同样不该宣示（故事 4 场景 3）。
    if (removedSession || this.lastFinishedKey === key) {
      this.lastFinishedKey = undefined;
      this.lastFinishWasClose = true;
    }
    this.apply();
  }

  /**
   * 会话里出现了新的进展（新的模型输出、工具执行）——停滞判定从这里算
   * （故事 2 场景 5 的「没有新进展」）。回合的起止由 setSessionWorking 管；唯一
   * 例外是被停滞阀摘掉的来源——它需要在这里重建，见下。
   */
  noteProgress(key: string): void {
    if (this.disposed) return;
    const now = Date.now();
    const hold = this.sessions.get(key);
    if (hold) {
      if (now - hold.lastProgressAt < PROGRESS_THROTTLE_MS) return;
      hold.lastProgressAt = now;
      return;
    }
    // 这个来源刚被停滞阀摘掉，但会话还在同一回合里干活（长工具、长流式输出）：
    // 重新计回来，否则这一回合剩下的时间都不再保活（场景 5 摘的只是「没有新
    // 进展」的来源）。硬顶摘掉的不重建，否则 24 小时封顶永远打不破（场景 6）；
    // 其余情况（回合早已自然结束）也不重建，避免迟到的增量把保活又拉起来。
    if (this.parkedKeys.get(key) !== "stalled") return;
    this.parkedKeys.delete(key);
    this.sessions.set(key, {
      since: this.sinceByKey.get(key) ?? now,
      lastProgressAt: now,
    });
    this.apply();
  }

  /**
   * 某个会话的后台任务（后台子代理、后台命令、循环任务）起止 = 无人操作也能
   * 自行继续。按 key 记，一个会话的列表变空不会摘掉别的会话的来源。
   */
  setBackgroundWork(key: string, active: boolean): void {
    if (this.disposed) return;
    const before = this.backgroundActive;
    if (active) {
      // 新来源 = 新的可丢失工作，宽限上限重新计。
      if (!this.backgroundKeys.has(key)) this.backgroundGraceExpired = false;
      this.backgroundKeys.add(key);
    } else {
      this.backgroundKeys.delete(key);
    }
    if (before === this.backgroundActive) return;
    this.apply();
  }

  /** 设置或电源变化后的重判（故事 3 场景 3/4）。 */
  refresh(): void {
    if (this.disposed) return;
    this.apply();
  }

  /** 系统睡眠发生：这一次保活的「邀功」资格取消（故事 4 场景 2）。 */
  noteSystemSuspended(): void {
    if (this.blockerId !== null) this.sleptWhileHeld = true;
  }

  /**
   * 系统唤醒：按当前电源与设置重判（故事 3 场景 5）。睡眠期间没有任何进展是
   * 正常的，不能算进停滞判定——先把所有来源的进展时间推到此刻，再重判。
   */
  noteSystemResumed(): void {
    if (this.disposed) return;
    const now = Date.now();
    for (const hold of this.sessions.values()) hold.lastProgressAt = now;
    this.apply();
  }

  /** 应用退出 / 宿主销毁：释放占用，不留跨进程残留（场景 8），也不弹提示。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sessions.clear();
    this.backgroundKeys.clear();
    this.sinceByKey.clear();
    this.parkedKeys.clear();
    this.backgroundGraceExpired = false;
    this.cancelScheduledStop();
    this.stopTick();
    this.stopBlocker("disposed");
  }

  /** 当前是否正在阻止空闲休眠（测试与调试用）。 */
  isHolding(): boolean {
    return this.blockerId !== null;
  }

  // ── 内部 ──────────────────────────────────────────────────────────

  private isAllowed(): boolean {
    const settings = this.deps.getSettings();
    if (!settings.enabled || !settings.whileWorking) return false;
    return settings.onBattery || !this.deps.isOnBatteryPower();
  }

  /**
   * 按「开关 × 电源 × 占用来源」重新判定是保持、宽限还是放开。
   * 开关关掉 / 拔电时走的是立即释放，不进宽限（用户刚说了不要，多挡 30 秒就是
   * 违背意愿）。
   */
  private apply(): void {
    if (this.disposed) return;
    if (!this.isAllowed()) {
      const settings = this.deps.getSettings();
      this.stopBlocker(
        settings.enabled && settings.whileWorking ? "battery" : "setting_off",
      );
      return;
    }
    if (this.sessions.size > 0) {
      // 有会话在工作：宽限计时归零，安全阀留下的释放原因也作废（不是它要释放）。
      this.cancelScheduledStop();
      this.clearGraceAnchor();
      this.pendingReleaseReason = null;
      this.backgroundGraceExpired = false;
      this.startBlocker();
      return;
    }
    // 没有会话在工作了。后台任务也算一种来源（场景 1），它能让占用继续存在，
    // 但**不取消**宽限计时——继续由 scheduleStop 每 30 秒顺延、到 16 分钟封顶
    // 就放手（场景 3）。取消计时的话，一个永不结束的后台任务会把休眠永久挡住，
    // 正是那三道安全阀要防的事。
    if (this.backgroundActive && !this.backgroundGraceExpired) {
      this.startBlocker();
    }
    if (this.blockerId !== null) this.scheduleStop();
  }

  private startBlocker(): void {
    if (this.blockerId !== null) return;
    this.blockerId = this.deps.startBlocker();
    this.heldStartedAt = Date.now();
    this.lastFinishWasClose = false;
    // 新一轮保活：上一次结束的来源不再代表这次（否则提示会挂回一个旧会话）。
    this.lastFinishedKey = undefined;
    this.heldMaxAwayMs = this.currentIdleMs();
    this.sleptWhileHeld = false;
    this.startTick();
    this.deps.log("keep-awake.started", {
      id: this.blockerId,
      sessions: this.sessions.size,
      background: this.backgroundKeys.size,
    });
  }

  /** 工作结束后的 30 秒宽限；后台任务还在跑就每 30 秒顺延，最多续到 16 分钟。 */
  private scheduleStop(): void {
    if (this.stopTimer !== null) return;
    if (this.graceStartedAt === null) this.graceStartedAt = Date.now();
    this.stopTimer = setTimeout(() => {
      this.stopTimer = null;
      const waited = Date.now() - (this.graceStartedAt ?? Date.now());
      if (this.backgroundActive && waited < GRACE_MAX_MS) {
        this.scheduleStop();
        return;
      }
      // 由安全阀摘掉来源的那次释放不带邀功（故事 4 场景 1 只覆盖自然结束）。
      this.stopBlocker(this.pendingReleaseReason ?? "idle");
    }, GRACE_MS);
    this.deps.log("keep-awake.grace", {
      elapsedMs: Date.now() - (this.graceStartedAt ?? Date.now()),
      background: this.backgroundKeys.size,
    });
  }

  /**
   * 只取消待执行的释放计时器。**不动** graceStartedAt：宽限的 16 分钟上限是
   * 从「工作结束」算的，后台任务每 30 秒抖一下就把上限重置的话，一个永不结束的
   * 后台任务等于没有上限（场景 3 要的正是这个上限）。
   */
  private cancelScheduledStop(): void {
    if (this.stopTimer !== null) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
  }

  /** 宽限从头算：只在「又有会话开始工作」或「这次保活已经结束」时调用。 */
  private clearGraceAnchor(): void {
    this.graceStartedAt = null;
  }

  private stopBlocker(reason: KeepAwakeReleaseReason): void {
    this.cancelScheduledStop();
    this.clearGraceAnchor();
    this.pendingReleaseReason = null;
    if (this.blockerId === null) {
      this.stopTick();
      return;
    }
    const id = this.blockerId;
    const heldMs =
      this.heldStartedAt === null ? 0 : Date.now() - this.heldStartedAt;
    const awayMs = Math.max(this.heldMaxAwayMs, this.currentIdleMs());
    this.blockerId = null;
    this.heldStartedAt = null;
    this.heldMaxAwayMs = 0;
    this.stopTick();
    this.deps.stopBlocker(id);
    this.deps.log("keep-awake.stopped", {
      id,
      reason,
      heldMs,
      awayMs,
    });
    const slept = this.sleptWhileHeld;
    this.sleptWhileHeld = false;
    // 宽限续到上限放开的这一次：同一个后台任务不再重新占用（见字段注释）。
    if (reason === "idle" && this.backgroundActive) {
      this.backgroundGraceExpired = true;
    }
    // 只有「工作自然结束」才可能宣示；关开关 / 拔电 / 停滞 / 硬顶都不弹
    // （故事 4 场景 1/3），睡过也不弹（场景 2），此刻还有其他来源在占用也不弹
    // （场景 4）。
    if (
      reason === "idle" &&
      !slept &&
      !this.lastFinishWasClose &&
      heldMs >= NOTICE_HELD_MS &&
      awayMs >= NOTICE_AWAY_MS &&
      this.sessions.size === 0 &&
      !this.backgroundActive
    ) {
      this.deps.onStayedAwake({
        heldMs,
        awayMs,
        sessionKey: this.lastFinishedKey,
      });
      this.lastFinishedKey = undefined;
    }
  }

  private startTick(): void {
    if (this.tickTimer !== null) return;
    this.tickTimer = setInterval(() => this.tick(), TICK_MS);
    this.tickTimer.unref?.();
  }

  private stopTick(): void {
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  /**
   * 每分钟巡检：采样无输入时长（提示阈值用）、判停滞与 24 小时硬顶。
   * 停滞与硬顶都只是「这个来源不再计数」，其他来源还在就继续保活。
   */
  private tick(): void {
    if (this.blockerId === null) {
      this.stopTick();
      return;
    }
    this.heldMaxAwayMs = Math.max(this.heldMaxAwayMs, this.currentIdleMs());
    const now = Date.now();
    let changed = false;
    for (const [key, hold] of [...this.sessions]) {
      if (now - hold.since >= MAX_HOLD_MS) {
        this.sessions.delete(key);
        // 硬顶摘掉的来源不再重建，否则 24 小时封顶永远打不破（场景 6）。
        this.parkedKeys.set(key, "max");
        this.pendingReleaseReason = "max";
        this.deps.log("keep-awake.session-capped", { key });
        changed = true;
        continue;
      }
      const idleFor = now - hold.lastProgressAt;
      const stallLimit = this.backgroundActive
        ? STALL_WITH_BACKGROUND_MS
        : STALL_MS;
      if (idleFor >= stallLimit) {
        this.sessions.delete(key);
        this.parkedKeys.set(key, "stalled");
        if (this.pendingReleaseReason === null) {
          this.pendingReleaseReason = "stalled";
        }
        this.deps.log("keep-awake.session-stalled", { key, idleMs: idleFor });
        changed = true;
      }
    }
    if (changed) this.apply();
  }

  private currentIdleMs(): number {
    try {
      const idle = this.deps.getSystemIdleMs();
      return Number.isFinite(idle) && idle > 0 ? idle : 0;
    } catch {
      // 个别平台拿不到空闲时长：当作「一直在用」，只是不弹提示而已。
      return 0;
    }
  }
}
