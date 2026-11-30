import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { render, screen } from "./test-utils";
import {
  SESSION_RAIL_COMPACT_WIDTH,
  SESSION_RAIL_FULL_MIN_WIDTH,
  SessionRail,
  SessionRailSection,
  isSessionRailVisible,
  sessionRailPlacement,
  sessionRailWidthMode,
} from "../../src/components/SessionRail";
import {
  readSessionRailPreference,
  subscribeSessionRailPreference,
  writeSessionRailPreference,
} from "../../src/utils/displayPreferences";

const RAIL_KEY = "wave.chat.sessionRailShown";

/**
 * 对话信息栏（spec desktop-session-rail.md）。
 *
 * 这里只钉三件事：形态判据的三个档（行宽 × 面板开合）、偏好默认值与两条同步
 * 通道、以及「列里没有任何一块内容时整列不出现」。真实布局下的宽度换算
 * （行宽怎么随分屏/窗口变）属于 e2e，不在这一层。
 */
describe("对话信息栏", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });
  afterEach(() => {
    window.localStorage.clear();
  });

  /** 面板关着时没有面板宽度可言，panelWidth 传 0。 */
  const place = (rowWidth: number | null, panelOpen: boolean, panelWidth = 0) =>
    sessionRailPlacement({ rowWidth, panelOpen, panelWidth });

  describe("形态判据", () => {
    it("面板关着时行宽 640 就放得下", () => {
      expect(place(640, false)).toBe("alone");
      expect(place(639, false)).toBe("none");
    });

    it("面板开着：扣掉面板之后仍剩 640 才并存（面板最小 202 时即行宽 842）", () => {
      expect(place(842, true, 202)).toBe("beside-panel");
      expect(place(841, true, 202)).toBe("none");
      // 同一个 841：面板关掉就是够的（列不因宽度不足改偏好，见下面「自动收起」）
      expect(place(841, false)).toBe("alone");
    });

    it("面板是用户拖出来的宽度，列不把它压窄（宁可列自己收起）", () => {
      // 行宽 1020、面板 660：剩下的 360 只够正文，放不下列 —— 列收起，面板不动。
      expect(place(1020, true, 660)).toBe("none");
      // 同一块面板，窗口拉宽到 1300 就并存。
      expect(place(1300, true, 660)).toBe("beside-panel");
    });

    it("行宽还没量到时先按放得下处理，避免开屏闪一下", () => {
      expect(place(null, false)).toBe("alone");
      expect(place(null, true, 660)).toBe("alone");
    });

    it("偏好关掉时再宽也不显示；放不下时不显示", () => {
      const visible = (
        enabled: boolean,
        rowWidth: number,
        panelOpen: boolean,
        panelWidth = 0,
      ) => isSessionRailVisible({ enabled, rowWidth, panelOpen, panelWidth });
      expect(visible(false, 1280, false)).toBe(false);
      expect(visible(true, 1280, false)).toBe(true);
      expect(visible(true, 700, true, 202)).toBe(false);
    });
  });

  /**
   * 宽度档（spec desktop-session-rail.md「窄态三档降级」场景 44–47）。
   *
   * 与上面那组「站哪儿」正交：placement 决定 beside-panel / alone / none，
   * 这一组决定同一块位置里画成完整卡（280）、图标条（61）还是干脆不画。
   */
  describe("宽度档", () => {
    /** 面板关着时没有面板宽度可言，panelWidth 传 0。 */
    const mode = (rowWidth: number | null, panelOpen = false, panelWidth = 0) =>
      sessionRailWidthMode({ rowWidth, panelOpen, panelWidth });

    it("两档的分界线就是 900：完整卡要的是「正文 620 + 列 280」", () => {
      expect(SESSION_RAIL_FULL_MIN_WIDTH).toBe(900);
      expect(SESSION_RAIL_COMPACT_WIDTH).toBe(61);
      expect(mode(900)).toBe("full");
      expect(mode(899)).toBe("compact");
    });

    it("640 是图标条与「整列让位」的分界：差 1px 就整个不画", () => {
      expect(mode(640)).toBe("compact");
      expect(mode(639)).toBe("hidden");
      // 同一个数与 placement 的「放得下」门槛同源：640 起两列都有位置。
      expect(place(640, false)).toBe("alone");
      expect(place(639, false)).toBe("none");
    });

    it("扣掉面板之后只剩 640–900 时也是图标条，不是完整卡", () => {
      // 行宽 1000、面板 202：剩下 798 —— 放得下，但离完整卡还差一截。
      expect(mode(1000, true, 202)).toBe("compact");
      // 剩下 900 才回到完整卡（行宽 1102 - 202）。
      expect(mode(1102, true, 202)).toBe("full");
      expect(mode(1101, true, 202)).toBe("compact");
      // 剩下不够 640：整列让位（面板不因为列在屏上就被压窄）。
      expect(mode(841, true, 202)).toBe("hidden");
    });

    it("行宽还没量到时按完整档画，避免开屏闪一下", () => {
      expect(mode(null)).toBe("full");
      expect(mode(null, true, 660)).toBe("full");
    });

    it("图标条档仍然算「显示」：只有 hidden 才让位", () => {
      const visible = (rowWidth: number) =>
        isSessionRailVisible({
          enabled: true,
          rowWidth,
          panelOpen: false,
          panelWidth: 0,
        });
      expect(visible(1280)).toBe(true);
      expect(visible(700)).toBe(true);
      expect(visible(640)).toBe(true);
      expect(visible(639)).toBe(false);
      // 偏好关掉时无论多宽都不显示（手动收起优先于任何档位）。
      expect(
        isSessionRailVisible({
          enabled: false,
          rowWidth: 1280,
          panelOpen: false,
          panelWidth: 0,
        }),
      ).toBe(false);
    });
  });

  describe("偏好", () => {
    it("默认收起：本地没有这颗键时列不显示", () => {
      expect(readSessionRailPreference()).toBe(false);
      expect(window.localStorage.getItem(RAIL_KEY)).toBeNull();
    });

    it("打开后落 1；写回默认值（收起）就清键", () => {
      writeSessionRailPreference(true);
      expect(window.localStorage.getItem(RAIL_KEY)).toBe("1");
      expect(readSessionRailPreference()).toBe(true);
      writeSessionRailPreference(false);
      expect(window.localStorage.getItem(RAIL_KEY)).toBeNull();
      expect(readSessionRailPreference()).toBe(false);
    });

    it("同页写入与跨窗口 storage 事件都能通知到订阅方", () => {
      const seen: boolean[] = [];
      const unsubscribe = subscribeSessionRailPreference((value) =>
        seen.push(value),
      );
      writeSessionRailPreference(false);
      window.localStorage.setItem(RAIL_KEY, "1");
      window.dispatchEvent(
        new StorageEvent("storage", { key: RAIL_KEY, newValue: "1" }),
      );
      unsubscribe();
      expect(seen).toEqual([false, true]);
    });
  });

  describe("列渲染", () => {
    it("一块内容都没有时整列不渲染", () => {
      const { container } = render(<SessionRail>{false}</SessionRail>);
      expect(
        container.querySelector('[data-testid="session-rail"]'),
      ).toBeNull();
    });

    it("有条件挡掉的那块不占位，其余块照常渲染", () => {
      render(
        <SessionRail>
          {false}
          <SessionRailSection id="context">
            <span>上下文</span>
          </SessionRailSection>
        </SessionRail>,
      );
      expect(screen.getByTestId("session-rail")).toBeTruthy();
      expect(screen.getByText("上下文")).toBeTruthy();
      expect(document.querySelectorAll("[data-rail-section]")).toHaveLength(1);
    });
  });
});
