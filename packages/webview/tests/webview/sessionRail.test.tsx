import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { render, screen } from "./test-utils";
import {
  SessionRail,
  SessionRailSection,
  isSessionRailVisible,
  sessionRailPlacement,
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
