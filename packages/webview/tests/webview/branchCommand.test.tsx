import { describe, it, expect } from "vitest";
import {
  renderChatApp,
  screen,
  fireEvent,
  act,
  fireInput,
  sendCommand,
  waitFor,
} from "./test-utils";
import type { Message, MessageBlock } from "../../src/types";

/**
 * 输入框里的 `/branch`（spec commands/branch-command.md「在界面里也能整段另开
 * 一条」）：它与操作条上的 Fork 是**同一条链路**，只是不带切点 —— 整段复制到
 * 末尾。所以这里的断言集中在三件事：发出去的请求长什么样、两种「这次不做」都
 * 说了话、成功之后那句话里有新对话的标题与「源对话还在」。
 */

const msg = (
  id: string,
  role: "user" | "assistant",
  blocks: MessageBlock[],
): Message =>
  ({
    id,
    role,
    timestamp: new Date().toISOString(),
    blocks,
  }) as unknown as Message;

const text = (content: string): MessageBlock =>
  ({ type: "text", content }) as MessageBlock;

/** 在输入框里敲一段文字，点发送按钮（与用户动作同一条路）。 */
async function typeAndSend(value: string) {
  const input = screen.getByTestId("message-input");
  input.textContent = value;
  await fireInput(input, { data: value, inputType: "insertText" });
  await act(async () => {
    fireEvent.click(screen.getByTestId("send-btn"));
  });
}

/**
 * 同上，但按回车提交。生成回复期间那颗发送按钮换成「停止」（`abort-btn`），
 * 用户此刻能按的只有回车 —— 那也正是「在生成中途敲 /branch」的真实路径。
 */
async function typeAndEnter(value: string) {
  const input = screen.getByTestId("message-input");
  input.textContent = value;
  await fireInput(input, { data: value, inputType: "insertText" });
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
}

const posted = (
  vscode: { postMessage: { mock: { calls: unknown[][] } } },
  command: string,
) =>
  vscode.postMessage.mock.calls
    .map((call) => call[0] as Record<string, unknown>)
    .filter((payload) => payload.command === command);

describe("/branch", () => {
  it("整段复制：发出的 forkSession 不带 messageId", async () => {
    const { vscode } = renderChatApp();
    sendCommand("updateMessages", {
      messages: [
        msg("u1", "user", [text("先聊聊")]),
        msg("a1", "assistant", [text("聊完了。")]),
      ],
    });
    vscode.postMessage.mockClear();

    await typeAndSend("/branch");

    const forks = posted(vscode, "forkSession");
    expect(forks).toHaveLength(1);
    // 切点缺席就是「从末尾整段复制」——宿主按这个键的有无分辨两种派生。
    expect(forks[0]).not.toHaveProperty("messageId");
    expect(typeof forks[0].requestId).toBe("string");
    // 它是宿主命令，不是发给模型的一句话。
    expect(posted(vscode, "sendMessage")).toHaveLength(0);
  });

  it("成功后说一句：新对话的标题 + 源对话还在", async () => {
    const { vscode } = renderChatApp();
    sendCommand("updateMessages", {
      messages: [msg("u1", "user", [text("先聊聊")])],
    });
    vscode.postMessage.mockClear();

    await typeAndSend("/branch");
    const { requestId } = posted(vscode, "forkSession")[0] as {
      requestId: string;
    };

    await act(async () => {
      sendCommand("forkResult", {
        requestId,
        ok: true,
        title: "先聊聊 (Branch)",
      });
    });

    // 插件端的入口叫「历史对话」（桌面端是侧边栏的对话列表，文案按端切）。
    expect(await screen.findByText(/先聊聊 \(Branch\)/)).toBeInTheDocument();
    expect(screen.getByText(/源对话还在/)).toBeInTheDocument();
  });

  it("正在生成回复时不发请求，只说明「回复完成后才能 branch」", async () => {
    const { vscode } = renderChatApp();
    sendCommand("updateMessages", {
      messages: [msg("u1", "user", [text("跑一下")])],
    });
    sendCommand("startStreaming");
    vscode.postMessage.mockClear();

    await typeAndEnter("/branch");

    expect(posted(vscode, "forkSession")).toHaveLength(0);
    expect(
      await screen.findByText(/回复完成后才能 branch/),
    ).toBeInTheDocument();
  });

  it("空对话不创建会话，只说明「还没有可复制的对话」", async () => {
    const { vscode } = renderChatApp();
    sendCommand("updateMessages", { messages: [] });
    vscode.postMessage.mockClear();

    await typeAndSend("/branch");

    expect(posted(vscode, "forkSession")).toHaveLength(0);
    expect(await screen.findByText(/还没有可复制的对话/)).toBeInTheDocument();
  });

  it("带参数的 /branch 按普通消息放行（不猜用户意思）", async () => {
    const { vscode } = renderChatApp();
    sendCommand("updateMessages", {
      messages: [msg("u1", "user", [text("先聊聊")])],
    });
    vscode.postMessage.mockClear();

    await typeAndSend("/branch 实验");

    expect(posted(vscode, "forkSession")).toHaveLength(0);
    const sent = posted(vscode, "sendMessage");
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toBe("/branch 实验");
  });

  it("从弹出列表里选中就执行（runOnSelect），不必再按回车", async () => {
    const { vscode } = renderChatApp();
    sendCommand("updateMessages", {
      messages: [msg("u1", "user", [text("先聊聊")])],
    });
    vscode.postMessage.mockClear();

    const input = screen.getByTestId("message-input");
    input.focus();
    input.textContent = "/bra";
    const range = document.createRange();
    range.selectNodeContents(input);
    range.collapse(false);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    await fireInput(input, { data: "/bra", inputType: "insertText" });

    await waitFor(
      () => {
        expect(vscode.postMessage).toHaveBeenCalledWith(
          expect.objectContaining({ command: "requestSlashCommands" }),
        );
      },
      { timeout: 3000 },
    );

    act(() => {
      sendCommand("slashCommandsResponse", {
        commands: [
          {
            id: "branch",
            name: "branch",
            description: "复制整段对话到一条新会话并切过去",
            runOnSelect: true,
          },
        ],
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("slash-commands-popup")).toBeInTheDocument();
    });

    await act(async () => {
      fireEvent.mouseDown(screen.getByTestId("slash-command-branch"));
    });

    const forks = posted(vscode, "forkSession");
    expect(forks).toHaveLength(1);
    expect(forks[0]).not.toHaveProperty("messageId");
    expect(posted(vscode, "sendMessage")).toHaveLength(0);
  });
});
