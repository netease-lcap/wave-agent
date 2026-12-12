import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  KeepAwakeService,
  type KeepAwakeDeps,
  type KeptAwakeNotice,
} from "../src/main/keepAwake";
import type { KeepAwakeSettings } from "../src/main/configStore";

/**
 * spec docs/specs/desktop/desktop-keep-awake.md 的验收场景。
 *
 * 时间全部走 fake timers（服务自己用 Date.now + setTimeout/setInterval），所以这
 * 里出现的每个时长都取自规格正文，不是随手写的数字：30 秒宽限、16 分钟续期封顶、
 * 1 小时停滞、3 小时停滞放宽、24 小时硬顶、10 分钟提示阈值。
 */
const GRACE_MS = 30_000;
const GRACE_MAX_MS = 16 * 60_000;
const STALL_MS = 60 * 60_000;
const STALL_WITH_BACKGROUND_MS = 3 * 60 * 60_000;
const MAX_HOLD_MS = 24 * 60 * 60_000;
const NOTICE_MS = 10 * 60_000;

interface Harness {
  service: KeepAwakeService;
  settings: KeepAwakeSettings;
  setBattery(onBattery: boolean): void;
  setIdleMs(ms: number): void;
  started(): number[];
  stopped(): number[];
  reasons(): string[];
  events(): string[];
  notices: KeptAwakeNotice[];
}

function makeHarness(initial: Partial<KeepAwakeSettings> = {}): Harness {
  const settings: KeepAwakeSettings = {
    enabled: true,
    whileWorking: true,
    onBattery: true,
    ...initial,
  };
  let onBattery = false;
  let idleMs = 0;
  let nextId = 1;
  const startedIds: number[] = [];
  const stoppedIds: number[] = [];
  const logEvents: Array<{ event: string; detail: Record<string, unknown> }> =
    [];
  const notices: KeptAwakeNotice[] = [];

  const deps: KeepAwakeDeps = {
    getSettings: () => settings,
    startBlocker: () => {
      const id = nextId++;
      startedIds.push(id);
      return id;
    },
    stopBlocker: (id) => {
      stoppedIds.push(id);
    },
    isOnBatteryPower: () => onBattery,
    getSystemIdleMs: () => idleMs,
    log: (event, detail) => {
      logEvents.push({ event, detail });
    },
    onStayedAwake: (notice) => {
      notices.push(notice);
    },
  };

  return {
    service: new KeepAwakeService(deps),
    settings,
    setBattery: (value) => {
      onBattery = value;
    },
    setIdleMs: (value) => {
      idleMs = value;
    },
    started: () => startedIds,
    stopped: () => stoppedIds,
    reasons: () =>
      logEvents
        .filter((entry) => entry.event === "keep-awake.stopped")
        .map((entry) => String(entry.detail.reason)),
    events: () => logEvents.map((entry) => entry.event),
    notices,
  };
}

beforeEach(() => {
  // Date 必须一起 fake：服务的判定全建立在 Date.now() 的差值上，只 fake
  // setTimeout/setInterval 会让「30 秒宽限」「1 小时停滞」在真实时钟下永不成立。
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "Date",
    ],
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("默认不改变系统行为（故事 1）", () => {
  it("总开关默认关：会话在工作也不占用，也不留任何提示", () => {
    const h = makeHarness({ enabled: false });
    h.service.setSessionWorking("a", true);
    vi.advanceTimersByTime(NOTICE_MS);

    expect(h.service.isHolding()).toBe(false);
    expect(h.started()).toEqual([]);
    expect(h.notices).toEqual([]);
  });

  it("总开关只放行：没有任何工作时应用不自己占用", () => {
    const h = makeHarness();
    h.service.refresh();
    vi.advanceTimersByTime(NOTICE_MS);

    expect(h.service.isHolding()).toBe(false);
    expect(h.started()).toEqual([]);
  });

  it("总开关关着时有会话在工作，打开总开关后立即开始占用", () => {
    const h = makeHarness({ enabled: false });
    h.service.setSessionWorking("a", true);
    expect(h.service.isHolding()).toBe(false);

    h.settings.enabled = true;
    h.service.refresh();

    expect(h.service.isHolding()).toBe(true);
    expect(h.started()).toHaveLength(1);
  });

  it("关掉总开关立即释放（不进宽限），且不算作自然结束", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    expect(h.service.isHolding()).toBe(true);

    h.settings.enabled = false;
    h.service.refresh();

    expect(h.service.isHolding()).toBe(false);
    expect(h.reasons()).toEqual(["setting_off"]);
  });

  it("关掉总开关再打开时按当前电源重判，不沿用旧判断", () => {
    const h = makeHarness({ onBattery: false });
    h.service.setSessionWorking("a", true);
    expect(h.service.isHolding()).toBe(true);

    h.settings.enabled = false;
    h.service.refresh();
    h.setBattery(false);
    h.settings.enabled = true;
    h.service.refresh();

    expect(h.service.isHolding()).toBe(true);
  });
});

describe("工作期间自动保持唤醒（故事 2）", () => {
  it("工作开始即占用，工作结束后 30 秒宽限内不释放", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    h.service.setSessionWorking("a", false);

    vi.advanceTimersByTime(GRACE_MS - 1);
    expect(h.service.isHolding()).toBe(true);

    vi.advanceTimersByTime(1);
    expect(h.service.isHolding()).toBe(false);
    expect(h.reasons()).toEqual(["idle"]);
  });

  it("宽限内有新的工作活动：取消释放并继续占用", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    h.service.setSessionWorking("a", false);

    vi.advanceTimersByTime(GRACE_MS - 1);
    h.service.setSessionWorking("a", true);

    vi.advanceTimersByTime(GRACE_MS * 4);
    expect(h.service.isHolding()).toBe(true);
    expect(h.stopped()).toEqual([]);
  });

  it("后台任务在跑时宽限每 30 秒顺延，最多续到工作结束后 16 分钟", () => {
    const h = makeHarness();
    h.service.setBackgroundWork("a", true);
    h.service.setSessionWorking("a", true);
    h.service.setSessionWorking("a", false);

    vi.advanceTimersByTime(GRACE_MAX_MS - GRACE_MS);
    expect(h.service.isHolding()).toBe(true);

    vi.advanceTimersByTime(GRACE_MS);
    expect(h.service.isHolding()).toBe(false);
    expect(h.reasons()).toEqual(["idle"]);
  });

  it("后台任务在续期期间结束：下一次宽限到点就释放", () => {
    const h = makeHarness();
    h.service.setBackgroundWork("a", true);
    h.service.setSessionWorking("a", true);
    h.service.setSessionWorking("a", false);

    vi.advanceTimersByTime(GRACE_MS + 1);
    h.service.setBackgroundWork("a", false);
    vi.advanceTimersByTime(GRACE_MS);

    expect(h.service.isHolding()).toBe(false);
  });

  it("两个会话同时工作：一个结束不释放，最后一个结束才释放", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    h.service.setSessionWorking("b", true);

    h.service.setSessionWorking("a", false);
    vi.advanceTimersByTime(GRACE_MS * 25);
    expect(h.service.isHolding()).toBe(true);

    h.service.setSessionWorking("b", false);
    vi.advanceTimersByTime(GRACE_MS);
    expect(h.service.isHolding()).toBe(false);
  });

  it("关闭「工作时保持电脑唤醒」：绝不占用，也不弹提示", () => {
    const h = makeHarness({ whileWorking: false });
    h.service.setSessionWorking("a", true);
    vi.advanceTimersByTime(NOTICE_MS * 2);

    expect(h.service.isHolding()).toBe(false);
    expect(h.started()).toEqual([]);
    expect(h.notices).toEqual([]);
  });

  it("单会话 1 小时无进展判停滞；有进展就不判", () => {
    const stalled = makeHarness();
    stalled.service.setSessionWorking("a", true);
    vi.advanceTimersByTime(STALL_MS + 60_000);
    expect(stalled.events()).toContain("keep-awake.session-stalled");
    vi.advanceTimersByTime(GRACE_MS);
    expect(stalled.service.isHolding()).toBe(false);

    const progressing = makeHarness();
    progressing.service.setSessionWorking("a", true);
    for (let i = 0; i < 4; i += 1) {
      vi.advanceTimersByTime(STALL_MS - 10 * 60_000);
      progressing.service.noteProgress("a");
    }
    expect(progressing.events()).not.toContain("keep-awake.session-stalled");
    expect(progressing.service.isHolding()).toBe(true);
  });

  it("有可丢失的后台工作时停滞判定放宽到 3 小时", () => {
    const h = makeHarness();
    h.service.setBackgroundWork("a", true);
    h.service.setSessionWorking("a", true);

    vi.advanceTimersByTime(STALL_MS + 60_000);
    expect(h.events()).not.toContain("keep-awake.session-stalled");

    vi.advanceTimersByTime(STALL_WITH_BACKGROUND_MS);
    expect(h.events()).toContain("keep-awake.session-stalled");
  });

  it("单会话累计满 24 小时无条件释放，之后再有工作重新计时", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);

    // 硬顶是「即使它仍在工作」：期间必须有进展，否则 1 小时就被停滞判定摘掉，
    // 走不到 24 小时（两个安全阀是不同分支，各自单测）。
    for (let elapsed = 0; elapsed < MAX_HOLD_MS; elapsed += STALL_MS / 2) {
      vi.advanceTimersByTime(STALL_MS / 2);
      h.service.noteProgress("a");
    }
    expect(h.events()).toContain("keep-awake.session-capped");
    vi.advanceTimersByTime(GRACE_MS);
    expect(h.service.isHolding()).toBe(false);

    h.service.setSessionWorking("a", true);
    expect(h.service.isHolding()).toBe(true);
  });

  it("dispose 立即释放且不留提示", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    vi.advanceTimersByTime(NOTICE_MS);
    h.setIdleMs(NOTICE_MS);
    h.service.dispose();

    expect(h.service.isHolding()).toBe(false);
    expect(h.reasons()).toEqual(["disposed"]);
    expect(h.notices).toEqual([]);
  });
});

describe("电池供电时的取舍（故事 3）", () => {
  it("电池上保持为开：用电池也照常占用", () => {
    const h = makeHarness();
    h.setBattery(true);
    h.service.setSessionWorking("a", true);

    expect(h.service.isHolding()).toBe(true);
  });

  it("电池上保持为关且正在用电池：立即释放，插电后重新占用", () => {
    const h = makeHarness({ onBattery: false });
    h.service.setSessionWorking("a", true);
    expect(h.service.isHolding()).toBe(true);

    h.setBattery(true);
    h.service.refresh();
    expect(h.service.isHolding()).toBe(false);
    expect(h.reasons()).toEqual(["battery"]);

    h.setBattery(false);
    h.service.refresh();
    expect(h.service.isHolding()).toBe(true);
  });

  it("睡眠唤醒后按当前电源与设置重判", () => {
    const h = makeHarness({ onBattery: false });
    h.service.setSessionWorking("a", true);
    h.setBattery(false);

    h.service.noteSystemSuspended();
    h.setBattery(true);
    h.service.noteSystemResumed();

    expect(h.service.isHolding()).toBe(false);
    expect(h.reasons()).toEqual(["battery"]);
  });
});

describe("保活结束后的反悔入口（故事 4）", () => {
  it("保活满 10 分钟且期间 10 分钟没有输入，自然结束时弹一次", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    vi.advanceTimersByTime(NOTICE_MS);
    h.setIdleMs(NOTICE_MS);
    h.service.setSessionWorking("a", false);
    vi.advanceTimersByTime(GRACE_MS);

    expect(h.notices).toHaveLength(1);
    expect(h.notices[0].heldMs).toBeGreaterThanOrEqual(NOTICE_MS);
    expect(h.notices[0].awayMs).toBeGreaterThanOrEqual(NOTICE_MS);
    expect(h.notices[0].sessionKey).toBe("a");
  });

  it("保活不足 10 分钟不弹", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    vi.advanceTimersByTime(NOTICE_MS - 60_000);
    h.setIdleMs(NOTICE_MS);
    h.service.setSessionWorking("a", false);
    vi.advanceTimersByTime(GRACE_MS);

    expect(h.notices).toEqual([]);
  });

  it("期间用户一直在用键盘鼠标（无输入时长不足）不弹", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    vi.advanceTimersByTime(NOTICE_MS * 2);
    h.setIdleMs(60_000);
    h.service.setSessionWorking("a", false);
    vi.advanceTimersByTime(GRACE_MS);

    expect(h.notices).toEqual([]);
  });

  it("保活期间系统睡过：不弹（没保住的部分不宣示）", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    vi.advanceTimersByTime(NOTICE_MS);
    h.setIdleMs(NOTICE_MS);
    h.service.noteSystemSuspended();
    h.service.noteSystemResumed();
    h.service.setSessionWorking("a", false);
    vi.advanceTimersByTime(GRACE_MS);

    expect(h.notices).toEqual([]);
  });

  it("因关开关 / 拔电释放：不弹", () => {
    const off = makeHarness();
    off.service.setSessionWorking("a", true);
    vi.advanceTimersByTime(NOTICE_MS);
    off.setIdleMs(NOTICE_MS);
    off.settings.enabled = false;
    off.service.refresh();
    expect(off.notices).toEqual([]);

    const battery = makeHarness({ onBattery: false });
    battery.service.setSessionWorking("a", true);
    vi.advanceTimersByTime(NOTICE_MS);
    battery.setIdleMs(NOTICE_MS);
    battery.setBattery(true);
    battery.service.refresh();
    expect(battery.notices).toEqual([]);
  });

  it("会话被关闭而释放：不弹", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    vi.advanceTimersByTime(NOTICE_MS);
    h.setIdleMs(NOTICE_MS);
    h.service.forgetSession("a");
    vi.advanceTimersByTime(GRACE_MS);

    expect(h.notices).toEqual([]);
    expect(h.service.isHolding()).toBe(false);
  });

  it("提示条件成立但还有别的来源在占用：不弹", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    h.service.setSessionWorking("b", true);
    vi.advanceTimersByTime(NOTICE_MS);
    h.setIdleMs(NOTICE_MS);

    h.service.setSessionWorking("a", false);
    vi.advanceTimersByTime(GRACE_MS);
    expect(h.notices).toEqual([]);

    h.service.setSessionWorking("b", false);
    vi.advanceTimersByTime(GRACE_MS);
    expect(h.notices).toHaveLength(1);
  });

  it("宽限窗口里关掉会话：这次保活不宣示", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    vi.advanceTimersByTime(NOTICE_MS);
    h.setIdleMs(NOTICE_MS);
    h.service.setSessionWorking("a", false);
    // 自然结束之后、30 秒宽限还没走完时用户把会话关了：这一次同样不该宣示
    // （故事 4 场景 3），而 sessions 里早就没有这个 key 了。
    h.service.forgetSession("a");
    vi.advanceTimersByTime(GRACE_MS);

    expect(h.notices).toEqual([]);
    expect(h.service.isHolding()).toBe(false);
  });

  it("弹过之后同一个保活不再重复弹", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    vi.advanceTimersByTime(NOTICE_MS);
    h.setIdleMs(NOTICE_MS);
    h.service.setSessionWorking("a", false);
    vi.advanceTimersByTime(GRACE_MS * 10);

    expect(h.notices).toHaveLength(1);
  });
});

describe("来源粒度与安全阀的边界", () => {
  it("一个会话的后台任务列表变空不会摘掉另一个会话的来源", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    h.service.setBackgroundWork("a", true);
    // 另一个会话报「我这个会话没有后台任务了」——列表是按会话下发的快照。
    h.service.setBackgroundWork("b", false);
    h.service.setSessionWorking("a", false);

    vi.advanceTimersByTime(GRACE_MS);
    expect(h.service.isHolding()).toBe(true);
  });

  it("后台任务起停抖动不会把 16 分钟上限重置", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    h.service.setSessionWorking("a", false);
    // 每 30 秒一次「列表变空 → 又起一个新任务」，40 轮共 20 分钟。
    for (let i = 0; i < 40; i += 1) {
      h.service.setBackgroundWork("a", false);
      h.service.setBackgroundWork("a", true);
      vi.advanceTimersByTime(GRACE_MS);
    }

    // 上限是 16 分钟：抖动不能把它推到「永不封顶」，所以中途必然放开过一次。
    expect(h.stopped().length).toBeGreaterThan(0);
  });

  it("宽限续到上限放开后，同一个后台任务不再重新占用", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    h.service.setBackgroundWork("a", true);
    h.service.setSessionWorking("a", false);

    vi.advanceTimersByTime(GRACE_MAX_MS + 60_000);
    expect(h.service.isHolding()).toBe(false);

    // 插拔电 / 唤醒 / 别的会话起止都会触发一次重判，不该白给新的 16 分钟。
    h.service.refresh();
    expect(h.service.isHolding()).toBe(false);
  });

  it("停滞释放不弹「刚才为你保持了」", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    vi.advanceTimersByTime(60_000);
    // 从第一分钟起就没人碰键鼠：宣示阈值是够的，拦截它的是「停顿不是保活功
    // 劳」。
    h.setIdleMs(NOTICE_MS);
    vi.advanceTimersByTime(STALL_MS + 120_000);

    expect(h.service.isHolding()).toBe(false);
    expect(h.reasons()).toEqual(["stalled"]);
    expect(h.notices).toEqual([]);
  });

  it("停滞摘源后同一回合又报进展：重新占用", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    // 长工具 / 长流式输出：1 小时没进展判停滞，30 秒宽限到点已经放开。
    vi.advanceTimersByTime(STALL_MS + 120_000);
    expect(h.service.isHolding()).toBe(false);

    h.service.noteProgress("a");
    expect(h.service.isHolding()).toBe(true);

    // 重建的来源和别的来源一样，不会被宽限带走。
    vi.advanceTimersByTime(GRACE_MS * 2);
    expect(h.service.isHolding()).toBe(true);
  });

  it("硬顶释放不弹，且这一轮不再重建来源", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    h.setIdleMs(NOTICE_MS);
    for (let elapsed = 0; elapsed < MAX_HOLD_MS; elapsed += STALL_MS / 2) {
      vi.advanceTimersByTime(STALL_MS / 2);
      h.service.noteProgress("a");
    }
    expect(h.events()).toContain("keep-awake.session-capped");

    vi.advanceTimersByTime(GRACE_MS * 2);
    expect(h.service.isHolding()).toBe(false);
    expect(h.reasons()).toEqual(["max"]);
    expect(h.notices).toEqual([]);

    // 硬顶之后同一回合再报进展也不重建，否则 24 小时封顶永远打不破。
    h.service.noteProgress("a");
    vi.advanceTimersByTime(GRACE_MS);
    expect(h.service.isHolding()).toBe(false);
  });

  it("睡眠跨越了停滞窗口：唤醒后不因睡眠那段时间被判停滞", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    h.service.noteSystemSuspended();
    // 睡眠期间时钟在走、进程没跑：只推进 Date，不跑任何定时器。
    vi.setSystemTime(Date.now() + STALL_MS * 2);
    h.service.noteSystemResumed();

    vi.advanceTimersByTime(60_000);
    expect(h.events()).not.toContain("keep-awake.session-stalled");
    expect(h.service.isHolding()).toBe(true);
  });

  it("关掉会话同时摘掉它的后台任务来源", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    h.service.setBackgroundWork("a", true);
    h.service.setSessionWorking("a", false);

    h.service.forgetSession("a");
    vi.advanceTimersByTime(GRACE_MS);
    expect(h.service.isHolding()).toBe(false);
  });

  it("回合结束后的迟到增量不会把保活拉起来", () => {
    const h = makeHarness();
    h.service.setSessionWorking("a", true);
    h.service.setSessionWorking("a", false);
    vi.advanceTimersByTime(GRACE_MS);
    expect(h.service.isHolding()).toBe(false);

    h.service.noteProgress("a");
    expect(h.service.isHolding()).toBe(false);
  });
});
