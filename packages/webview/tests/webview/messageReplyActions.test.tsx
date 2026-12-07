import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { userEvent } from "vitest/browser";
import { screen, fireEvent, renderChatApp, sendCommand } from "./test-utils";
import type { Message, MessageBlock } from "../../src/types";
import { formatReplyTime, replyTextOf } from "../../src/utils/messageActions";

/**
 * 助手回复正文下方那条操作条（复制 / Fork / 相对时间，spec
 * `ui/message-actions.md`）。
 *
 * 两段：先是两个纯函数（「这条消息配不配拥有操作条」与时间档位），再是真浏览器里
 * 的三件事——哪条消息下面出这条、流式中不出、点 Fork 只发一次而回执后能再点。
 * 显隐是 `.message:hover`，所以可见性那条要真 :hover（`userEvent.hover` 走 CDP
 * 真鼠标事件）。
 */

const ago = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString();

const msg = (
  id: string,
  role: "user" | "assistant",
  blocks: MessageBlock[],
  timestamp: string = ago(5),
): Message => ({ id, role, timestamp, blocks }) as unknown as Message;

const text = (content: string, stage?: "streaming" | "end"): MessageBlock =>
  ({ type: "text", content, stage }) as MessageBlock;

const tool = (): MessageBlock =>
  ({ type: "tool", name: "Bash", stage: "end", result: "ok" }) as MessageBlock;

describe("replyTextOf", () => {
  it("拼接这条回复里所有正文块（去首尾空白、块间空一行）", () => {
    expect(
      replyTextOf(msg("a", "assistant", [text("  第一段  "), text("第二段")])),
    ).toBe("第一段\n\n第二段");
  });

  it("最后一块不是正文就没有操作条（正文后面还跟着工具调用 = 这一轮没收尾）", () => {
    expect(
      replyTextOf(msg("a", "assistant", [text("先看一下"), tool()])),
    ).toBeNull();
  });

  it("正文还在流式里就不给：复制出去的是半句话", () => {
    expect(
      replyTextOf(msg("a", "assistant", [text("正在写", "streaming")])),
    ).toBeNull();
  });

  it("用户消息与空正文都没有", () => {
    expect(replyTextOf(msg("u", "user", [text("你好")]))).toBeNull();
    expect(replyTextOf(msg("a", "assistant", [text("   ")]))).toBeNull();
    expect(replyTextOf(msg("a", "assistant", []))).toBeNull();
  });
});

describe("formatReplyTime", () => {
  // 用本地时间构造，免得断言随机器时区漂。
  const at = new Date(2026, 11, 4, 15, 32);
  const stamp = at.toISOString();
  const after = (ms: number) => formatReplyTime(stamp, at.getTime() + ms);

  it("按档位给相对时间，完整时间带上日期与时分", () => {
    expect(after(30_000)?.label).toBe("刚刚");
    expect(after(5 * 60_000)?.label).toBe("5 分钟前");
    expect(after(3 * 3600_000)?.label).toBe("3 小时前");
    expect(after(3 * 24 * 3600_000)?.label).toBe("3 天前");
    expect(after(30_000)?.full).toBe("2026/12/04 15:32");
  });

  it("超过 7 天换成日期，完整时间仍可读", () => {
    const out = after(8 * 24 * 3600_000);
    expect(out?.label).toBe("2026/12/04");
    expect(out?.full).toBe("2026/12/04 15:32");
  });

  it("时钟差出来的负数当成刚刚，不写「-1 分钟前」", () => {
    expect(after(-5 * 60_000)?.label).toBe("刚刚");
  });

  it("没有时间戳或时间戳读不出来就没有这一枚", () => {
    expect(formatReplyTime(undefined)).toBeNull();
    expect(formatReplyTime("not a date")).toBeNull();
  });
});

/** 当前屏幕上有操作条的那些消息 id。 */
function toolbarMessageIds(): string[] {
  return Array.from(
    document.querySelectorAll('[data-testid="message-reply-actions"]'),
  ).map(
    (bar) => bar.closest(".message")?.getAttribute("data-message-id") ?? "?",
  );
}

/**
 * 剪贴板：真浏览器里 `navigator.clipboard` 是原生的，签名与真写入都要用户手势 +
 * 权限，测试里把它换成能观测的假实现（与 `codeBlockCopy` 同一手法；那边是整块
 * `Object.defineProperty` 换掉对象，这里直接盯方法，免得跟原生描述符较劲）。
 */
let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  writeText = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockResolvedValue(undefined) as unknown as ReturnType<typeof vi.fn>;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("reply action bar", () => {
  it("每一轮只在收尾的那条助手回复下面出现", () => {
    renderChatApp();
    sendCommand("updateMessages", {
      messages: [
        msg("u1", "user", [text("跑一下测试")]),
        // 正文后面还跟着工具调用：这条不是这一轮的收尾，没有操作条。
        msg("a1", "assistant", [text("先看一下项目结构"), tool()]),
        msg("a2", "assistant", [text("测试都通过了。")]),
        msg("u2", "user", [text("再跑一遍")]),
        msg("a3", "assistant", [text("还是通过的。")]),
      ],
    });

    expect(toolbarMessageIds()).toEqual(["a2", "a3"]);
  });

  it("聚焦视图里贴在渲染出的片段行上：收尾那段正文才有，折叠卡落在末尾就没有", () => {
    renderChatApp();
    sendCommand("configurationResponse", {
      configurationData: { viewMode: "focus" },
    });
    sendCommand("updateMessages", {
      messages: [
        msg("u1", "user", [text("跑一下测试")]),
        // 正文 + 工具调用：这一轮以过程收尾，卡头是最后一行，正文那段没有操作条。
        msg("a1", "assistant", [text("先看一下项目结构"), tool()]),
        msg("u2", "user", [text("再看一眼")]),
        msg("a2", "assistant", [text("都通过了。")]),
      ],
    });

    // 真折了才说明走的是聚焦视图（否则这条用例退化成上面那条）。
    expect(screen.getAllByTestId("focus-fold")).toHaveLength(1);
    // 操作条贴在渲染出来的片段行上（id 带 `:b<首块下标>` 后缀），
    // 而「这一轮以过程收尾」那段正文（`a1:b0`）不贴。
    expect(toolbarMessageIds()).toEqual(["a2:b0"]);
    expect(document.querySelector('[data-message-id="a2"]')).toBeNull();
  });

  it("本轮还在流式输出时不给，结束后才出现", () => {
    renderChatApp();
    sendCommand("startStreaming");
    sendCommand("updateMessages", {
      messages: [
        msg("u1", "user", [text("讲个笑话")]),
        msg("a1", "assistant", [text("正在讲", "streaming")]),
      ],
    });
    expect(toolbarMessageIds()).toEqual([]);

    sendCommand("endStreaming");
    sendCommand("updateMessages", {
      messages: [
        msg("u1", "user", [text("讲个笑话")]),
        msg("a1", "assistant", [text("讲完了。", "end")]),
      ],
    });
    expect(toolbarMessageIds()).toEqual(["a1"]);
  });

  it("回复下面有一条操作条：复制、Fork、时间，平时不显示、悬停才出来", async () => {
    renderChatApp();
    sendCommand("updateMessages", {
      messages: [
        msg("u1", "user", [text("总结一下")]),
        msg("a1", "assistant", [text("## 结论\n\n都通过了。")]),
      ],
    });

    const bar = screen.getByTestId("message-reply-actions");
    const reply = bar.closest(".message") as HTMLElement;
    expect(getComputedStyle(bar).display).toBe("none");
    expect(screen.getByTestId("copy-reply").getAttribute("aria-label")).toBe(
      "复制回复",
    );
    expect(
      screen.getByTestId("fork-from-message").getAttribute("aria-label"),
    ).toBe("从这里 Fork 新会话");
    expect(screen.getByTestId("message-reply-time")).toHaveTextContent(
      "5 分钟前",
    );

    // :hover 要真鼠标事件（testing-library 那套只派发 DOM 事件、不移动指针），
    // 走 vitest/browser 的 CDP 鼠标，让浏览器自己算这条状态。
    await userEvent.hover(reply);
    expect(getComputedStyle(bar).display).toBe("flex");
  });

  it("点复制把正文原文写进剪贴板（markdown 原样，不含工具块）", async () => {
    renderChatApp();
    sendCommand("updateMessages", {
      messages: [
        msg("u1", "user", [text("给段代码")]),
        msg("a1", "assistant", [
          text("这样："),
          text("```ts\nconst a = 1;\n```"),
        ]),
      ],
    });

    fireEvent.click(screen.getByTestId("copy-reply"));
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0][0]).toBe(
      "这样：\n\n```ts\nconst a = 1;\n```",
    );
    await screen.findByLabelText("已复制");
  });

  it("点 Fork 发出 forkSession 并在回执前锁住这颗按钮", async () => {
    const { vscode } = renderChatApp();
    sendCommand("updateMessages", {
      messages: [
        msg("u1", "user", [text("换个思路")]),
        msg("a1", "assistant", [text("先说结论。")]),
      ],
    });

    const forkCalls = () =>
      vscode.postMessage.mock.calls
        .map((call) => call[0] as Record<string, unknown>)
        .filter((payload) => payload.command === "forkSession");

    fireEvent.click(screen.getByTestId("fork-from-message"));
    expect(forkCalls()).toHaveLength(1);
    expect(forkCalls()[0]).toMatchObject({ messageId: "a1" });
    const { requestId } = forkCalls()[0] as { requestId: string };
    expect(typeof requestId).toBe("string");

    // 在飞：按钮置灰，再点不发第二条（否则会生出两条会话）。
    const button = screen.getByTestId("fork-from-message") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(forkCalls()).toHaveLength(1);

    // 回执到了就解锁。
    sendCommand("forkResult", { requestId, messageId: "a1", ok: true });
    await vi.waitFor(() =>
      expect(
        (screen.getByTestId("fork-from-message") as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByTestId("fork-from-message"));
    expect(forkCalls()).toHaveLength(2);
  });
});
