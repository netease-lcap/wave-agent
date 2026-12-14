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

  // 这一轮被打断 / 报错时最后落下的是一句 notice：正文已经写出来了，不该因为
  // 它没了整条操作条（用户连那半段都复制不走）。判「收尾」时跳过末尾的 notice，
  // 但正文后面还跟着工具调用仍不算收尾。
  it("末尾是中断 / 报错的 notice 时，前面的正文照样能复制", () => {
    const notice = { type: "notice", content: "已中断" } as MessageBlock;
    expect(replyTextOf(msg("a", "assistant", [text("写了一半"), notice]))).toBe(
      "写了一半",
    );
    expect(
      replyTextOf(msg("a", "assistant", [text("先看一下"), tool(), notice])),
    ).toBeNull();
    expect(replyTextOf(msg("a", "assistant", [notice]))).toBeNull();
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

  // 7 天整还在「N 天前」这档里（spec 写的是「超过 7 天」才换日期）。
  it("7 天整仍写「7 天前」，满 8 天才换日期", () => {
    expect(after(7 * 24 * 3600_000)?.label).toBe("7 天前");
    expect(after(7 * 24 * 3600_000 + 60_000)?.label).toBe("7 天前");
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

  it("聚焦视图里点 Fork 送的是原消息 id，不是渲染出来的片段 id", () => {
    // 真机报障：送 `a2:b0` 过去，宿主回「Message not found in session …」——
    // 片段 id 只有渲染层认，切点得按转录里的原消息 id 找。
    const { vscode } = renderChatApp();
    sendCommand("configurationResponse", {
      configurationData: { viewMode: "focus" },
    });
    sendCommand("updateMessages", {
      messages: [
        msg("u1", "user", [text("跑一下测试")]),
        msg("a1", "assistant", [text("先看一下项目结构"), tool()]),
        msg("u2", "user", [text("再看一眼")]),
        msg("a2", "assistant", [text("都通过了。")]),
      ],
    });
    // 界面这一侧仍然按渲染出来的片段行认（操作条贴在 `a2:b0` 上）。
    expect(toolbarMessageIds()).toEqual(["a2:b0"]);

    fireEvent.click(screen.getByTestId("fork-from-message"));
    const forkCalls = vscode.postMessage.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((payload) => payload.command === "forkSession");
    expect(forkCalls).toHaveLength(1);
    expect(forkCalls[0]).toMatchObject({ messageId: "a2" });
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
    expect(getComputedStyle(bar).visibility).toBe("hidden");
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
    expect(getComputedStyle(bar).visibility).toBe("visible");
  });

  it("操作条是盒子里的一整行：悬停这一行任意位置都算，且轮间留白不因它变窄", async () => {
    renderChatApp();
    sendCommand("updateMessages", {
      messages: [
        msg("u1", "user", [text("第一问")]),
        msg("a1", "assistant", [text("第一答。")]),
        msg("u2", "user", [text("第二问")]),
        msg("a2", "assistant", [text("第二答。")]),
      ],
    });

    const bars = screen.getAllByTestId("message-reply-actions");
    // 每一轮收尾的那条助手消息各一条，别处没有。
    expect(bars).toHaveLength(2);

    // 它是消息盒子里的**流内**一行（不是定位到盒子外面的浮层）：底边就是
    // 消息盒子的底边，高度恒占 28（4 内衬 + 24 按钮）。
    const firstRow = bars[0].closest(".message") as HTMLElement;
    const rowRect = firstRow.getBoundingClientRect();
    const barRect = bars[0].getBoundingClientRect();
    expect(barRect.height).toBe(28);
    expect(barRect.bottom).toBeCloseTo(rowRect.bottom, 0);

    // 它占了高度，但**不吃掉**轮间留白：这 28 归消息盒子的内容高度，盒子到下一轮
    // 第一条消息之间另有 16 的呼吸（AFTER_REPLY_ACTIONS_GAP，不是普通的 29）。
    // 扣掉那 28 就只剩 1px，按钮贴住下一条消息（见 spec `ui/message-actions.md` 边界）。
    const nextRow =
      firstRow.parentElement?.nextElementSibling?.querySelector(".message");
    expect(nextRow).not.toBeNull();
    expect(
      (nextRow as HTMLElement).getBoundingClientRect().top - rowRect.bottom,
    ).toBeCloseTo(16, 0);

    // 这一行在盒子里 → 鼠标压在这一行上（此刻按钮还不可见）命中的就是这条消息
    // 的盒子，`:hover` 成立、操作条显形。这就是「按钮所在的一整行都是热区」。
    expect(getComputedStyle(bars[0]).visibility).toBe("hidden");
    const cx = barRect.left + barRect.width / 2;
    const cy = barRect.top + barRect.height / 2;
    expect(document.elementFromPoint(cx, cy)?.closest(".message")).toBe(
      firstRow,
    );
    await userEvent.hover(bars[0]);
    expect(getComputedStyle(bars[0]).visibility).toBe("visible");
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

  // 生成回复期间历史轮上的 Fork 照常可点（spec ui/message-actions.md 故事 3
  // 场景 8）：派生之后原对话那一轮停不停由宿主按自己的会话承载能力决定——桌面端
  // 与 daemon 型远控页让原对话继续跑完，单槽位的三家先中断那一轮。页面这边只在
  // 历史轮上出操作条，历史轮在流式期间照样看得见，所以这一帧就是入口。
  it("生成回复期间历史轮上的 Fork 照常可点，点下去就发 forkSession", () => {
    const { vscode } = renderChatApp();
    sendCommand("startStreaming");
    sendCommand("updateMessages", {
      messages: [
        msg("u1", "user", [text("第一问")]),
        msg("a1", "assistant", [text("第一答")]),
        msg("u2", "user", [text("第二问")]),
        msg("a2", "assistant", [text("正在答", "streaming")]),
      ],
    });

    // 上一轮的 a1 仍有操作条（它会随流式一直挂着），Fork 在此刻照样可点、照样
    // 发得出去。
    const fork = screen.getByTestId("fork-from-message") as HTMLButtonElement;
    expect(fork.disabled).toBe(false);
    fireEvent.click(fork);
    const forkCalls = vscode.postMessage.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((payload) => payload.command === "forkSession");
    expect(forkCalls).toHaveLength(1);
    expect(forkCalls[0]).toMatchObject({ messageId: "a1" });
  });

  it("点 Fork 发出 forkSession、回执前锁住按钮，成功后不弹提示", async () => {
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
    sendCommand("forkResult", {
      requestId,
      messageId: "a1",
      ok: true,
      title: "换个思路 (Branch)",
    });
    await vi.waitFor(() =>
      expect(
        (screen.getByTestId("fork-from-message") as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    // 这颗不弹「已复制为…」：切完会话列表里多一条就是反馈，
    // spec commands/branch-command.md 场景 7 只对 `/branch` 要求那句话。
    expect(screen.queryByText(/已复制为/)).toBeNull();
    fireEvent.click(screen.getByTestId("fork-from-message"));
    expect(forkCalls()).toHaveLength(2);
  });

  // Fork 那颗图标左右两边的空白要等宽。左边是另一颗图标按钮（中间只有 gap），
  // 右边是裸文本的时间 —— 时间没有按钮盒，行尾那侧补回这一份「按钮内衬」
  //（`margin-left: var(--message-action-btn-inset)`，见 Message.css `.message-reply-time`）。
  // 2026-12-09 两颗图标都从 codicon 字体字形换成官方矢量后，右空不再多出 2px，原先公式
  // 里的 `+ 2px` 一并去掉；这条跟着量到的盒间距（= inset）走，不再额外加 2。
  it("Fork 那颗图标左右两边的空白等宽（时间那侧补回按钮内衬）", () => {
    renderChatApp();
    sendCommand("updateMessages", {
      messages: [msg("a1", "assistant", [text("统计完了。")])],
    });

    const bar = screen.getByTestId("message-reply-actions");
    const copyBtn = screen.getByTestId("copy-reply");
    const forkBtn = screen.getByTestId("fork-from-message");
    const time = screen.getByTestId("message-reply-time");
    const betweenButtons =
      forkBtn.getBoundingClientRect().left -
      copyBtn.getBoundingClientRect().right;
    const toTime =
      time.getBoundingClientRect().left - forkBtn.getBoundingClientRect().right;
    // 数值随盒档走（桌面 24×24 → 4，插件端 26×22 → 5），所以从变量取、不写死。
    const inset = parseFloat(
      getComputedStyle(bar).getPropertyValue("--message-action-btn-inset"),
    );

    expect(inset).toBeGreaterThan(0);
    expect(toTime - betweenButtons).toBeCloseTo(inset, 1);
  });
});
