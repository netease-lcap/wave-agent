import { describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "./test-utils";
import { ContextUsage } from "../../src/components/ContextUsage";
import ContextDialog from "../../src/components/ContextDialog";
import { ContextCard } from "../../src/components/sessionRailCards/ContextCard";
import {
  contextUsageLevel,
  describeContextUsage,
  formatAutoCompactRemaining,
  toContextPercent,
} from "../../src/utils/contextUsage";

/**
 * 「上下文用量」共用组件的口径（spec ui/context-usage-indicator.md 场景 8、
 * desktop/desktop-session-rail.md 场景 90–92）。
 *
 * 这一层钉两件事：
 * 1. 取数只有一处 —— 百分比取整、tokens 写法、75/90 分档全在 `utils/contextUsage`，
 *    环（`presentation="ring"`）、rail 卡（`presentation="inline"` 的壳）、
 *    `/context` 浮层三处说的是同一个数；
 * 2. 环上写不写数字只看 `showPercent`：桌面端恒不写（对齐 CC 桌面端，数字在气泡、
 *    rail 卡头与 /context 浮层里），插件端与远控页照旧写，气泡与无障碍名始终带着这个数。
 */

const WINDOW = 200_000;

describe("上下文用量的取数与取词（唯一一处）", () => {
  it("百分比取整：四舍五入、越界夹到 0–100、非数读作「这一份没说」", () => {
    // 曾经的 bug：环 ceil、卡 round ⇒ 42.4% 在一屏上同时写成 43% 与 42%。
    expect(toContextPercent(42.4)).toBe(42);
    expect(toContextPercent(42.6)).toBe(43);
    expect(toContextPercent(150)).toBe(100);
    expect(toContextPercent(-3)).toBe(0);
    expect(toContextPercent(Number.NaN)).toBeUndefined();
    expect(toContextPercent(undefined)).toBeUndefined();
  });

  it("75 / 90 两条阈值（与 CC 桌面端同一档），判的是用户看到的那个整数", () => {
    expect(contextUsageLevel(74)).toBe("normal");
    expect(contextUsageLevel(74.6)).toBe("warning"); // 74.6 → 75%
    expect(contextUsageLevel(75)).toBe("warning");
    expect(contextUsageLevel(89)).toBe("warning");
    expect(contextUsageLevel(90)).toBe("danger");
    expect(contextUsageLevel(100)).toBe("danger");
  });

  it("一份视图同时给环与卡提供文案；0 与未知都没有视图", () => {
    const view = describeContextUsage({
      percent: 42.4,
      tokens: 84_800,
      window: WINDOW,
    });
    expect(view?.percentLabel).toBe("42%");
    expect(view?.summaryLabel).toBe("42% 已用");
    expect(view?.tooltipLabel).toBe("上下文已使用 42%");
    expect(view?.tokensLabel).toBe("84.8K / 200K");
    expect(describeContextUsage({ percent: 0 })).toBeUndefined();
    expect(describeContextUsage({})).toBeUndefined();
  });

  it("「离自动压缩还有 N」按绝对 token 数说，缺阈值时整行不给", () => {
    expect(formatAutoCompactRemaining(28_000, 167_000)).toBe(
      "离自动压缩还有 139K",
    );
    // 剩余不足 30k（CC 同一档）：不再报数，改说过几天就要发生的那件事。
    expect(formatAutoCompactRemaining(150_000, 167_000)).toBe("即将自动压缩");
    expect(formatAutoCompactRemaining(28_000, 0)).toBeNull();
    expect(formatAutoCompactRemaining(undefined, 167_000)).toBeNull();
  });
});

describe("同一个百分比：环、rail 卡、浮层写法一致", () => {
  it("三处渲染出的百分比字符串完全相同", async () => {
    const rawPercent = 42.4;

    // ① 环（presentation="ring"）
    const ring = render(
      <ContextUsage
        presentation="ring"
        percent={rawPercent}
        onOpen={() => {}}
      />,
    );
    const ringText = screen.getByTestId("context-usage-pct").textContent;
    ring.unmount();

    // ② rail 卡（presentation="inline" 的壳）：卡头摘要
    const card = render(
      <ContextCard
        usedPercent={rawPercent}
        usedTokens={84_800}
        windowTokens={WINDOW}
      />,
    );
    const summaryText =
      document.querySelector(".session-rail-context-summary")?.textContent ??
      "";
    card.unmount();

    // ③ /context 浮层：它自己那份报告（同一个窗口、同一个已用数）
    const postMessage = vi.fn();
    render(
      <ContextDialog
        onClose={() => {}}
        busy={false}
        vscode={{ postMessage }}
      />,
    );
    const asked = postMessage.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .find((message) => message.command === "getContextBreakdown");
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            command: "contextBreakdownResponse",
            requestId: String(asked?.requestId ?? ""),
            breakdown: {
              model: "wave-pro",
              contextWindow: WINDOW,
              autoCompactThreshold: 167_000,
              maxOutputTokens: 8_000,
              usedTokens: 84_800,
              measured: true,
              usedPercent: rawPercent,
              categories: [
                {
                  id: "messages",
                  kind: "used",
                  name: "Messages",
                  tokens: 84_800,
                },
                {
                  id: "free",
                  kind: "free",
                  name: "Free space",
                  tokens: 82_200,
                },
                {
                  id: "buffer",
                  kind: "buffer",
                  name: "Autocompact buffer",
                  tokens: 33_000,
                },
              ],
              mcpTools: [],
              systemTools: [],
              memoryFiles: [],
              skills: [],
              agents: [],
              errors: [],
            },
          },
        }),
      );
    });
    await waitFor(() => {
      expect(document.querySelector(".context-totals")).not.toBeNull();
    });
    const totalsText =
      document.querySelector(".context-totals")?.textContent ?? "";

    // 环上就是那个数；卡头是同一句话加个后缀；浮层把它写在括号里。
    const summaryPercent = summaryText.replace(" 已用", "");
    const dialogPercent = /(\((\d+%)\))/.exec(totalsText)?.[2] ?? "";
    expect(ringText).toBe("42%");
    expect(summaryPercent).toBe(ringText);
    expect(dialogPercent).toBe(ringText);
  });
});

describe("环上写不写数字（桌面端恒不写，插件端 / 远控页写）", () => {
  it("showPercent=false：只有环，数字位不渲染，但气泡与无障碍名仍带着它", () => {
    render(
      <ContextUsage
        presentation="ring"
        percent={43}
        showPercent={false}
        onOpen={() => {}}
      />,
    );
    const button = document.querySelector(".compress-context-button");
    expect(button).not.toBeNull();
    // 环照画（填充按百分比）。
    expect(
      document.querySelector(".compress-context-ring-fill"),
    ).not.toBeNull();
    expect(document.querySelector(".compress-context-pct")).toBeNull();
    // 数字没画，但读得到：屏幕阅读器与悬停气泡都靠这句。
    expect(button?.getAttribute("aria-label")).toBe("上下文已使用 43%");
  });

  it("默认（插件端 / 远控页）：环旁写百分比", () => {
    render(<ContextUsage presentation="ring" percent={43} onOpen={() => {}} />);
    expect(screen.getByTestId("context-usage-pct")).toHaveTextContent("43%");
  });
});

describe("75 / 90 分档在环与卡上同时生效", () => {
  it("环：76% 是 warning、92% 是 danger", () => {
    const { unmount } = render(
      <ContextUsage presentation="ring" percent={76} onOpen={() => {}} />,
    );
    expect(document.querySelector(".compress-context-button")).toHaveClass(
      "is-warning",
    );
    unmount();

    render(<ContextUsage presentation="ring" percent={92} onOpen={() => {}} />);
    expect(document.querySelector(".compress-context-button")).toHaveClass(
      "is-danger",
    );
  });

  it("卡：卡头摘要与单色条按同一套阈值取色", () => {
    const { unmount } = render(
      <ContextCard
        usedPercent={76}
        usedTokens={152_000}
        windowTokens={WINDOW}
      />,
    );
    expect(document.querySelector(".session-rail-context-summary")).toHaveClass(
      "is-warning",
    );
    expect(
      document.querySelector(".session-rail-context-meter-fill"),
    ).toHaveClass("is-warning");
    unmount();

    render(
      <ContextCard
        usedPercent={92}
        usedTokens={184_000}
        windowTokens={WINDOW}
      />,
    );
    expect(document.querySelector(".session-rail-context-summary")).toHaveClass(
      "is-danger",
    );
    unmount();
  });
});
