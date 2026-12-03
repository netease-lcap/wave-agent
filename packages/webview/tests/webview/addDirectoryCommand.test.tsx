import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  render,
  renderChatApp,
  screen,
  waitFor,
  fireEvent,
  act,
  fireInput,
  sendHostMessage,
  createMockVscode,
  fixtures,
} from "./test-utils";
import { ChatApp } from "../../src/components/ChatApp";

// spec desktop/desktop-session-rail.md「/add-dir —— 同一个能力的第二个入口」场景
// 90/91/94：桌面端自己拦下这条文本，空参数让宿主弹系统目录选择器、带路径原样递
// 过去；插件端（没有这一条命令）手打就按普通消息处理。判据只认宿主类型，webview
// 不解析路径、也不攒列表（列表由宿主回推）。

async function typeAndSend(text: string) {
  const input = screen.getByTestId("message-input");
  input.textContent = text;
  await fireInput(input);
  fireEvent.keyDown(input, { key: "Enter" });
}

/** 桌面模式的 ChatApp（与 clearChat.test.tsx 里那份同样的最小 host 形状）。 */
function renderDesktopChatApp() {
  const vscode = createMockVscode();
  const result = render(
    <ChatApp
      vscode={vscode as never}
      host={
        {
          type: "desktop",
          host: "local",
          hosts: ["local"],
          recentWorkdirs: [],
          workdir: "/work/a",
          sessionTree: [],
          panes: [{ paneId: "pane-1" }],
          focusedPaneId: "pane-1",
          onSelectWorkdir: () => {},
          onSelectRecentWorkdir: () => {},
          onRemoveRecentWorkdir: () => {},
          onSelectHost: () => {},
          onSaveSshConnection: () => {},
          onDeleteSshConnection: () => {},
          onSelectRemotePath: () => {},
          onListRemoteDir: () => {},
          onSelectSession: () => {},
          onDeleteSession: () => {},
          onOpenPane: () => {},
        } as never
      }
    />,
  );
  sendHostMessage(fixtures.authStatusResponse());
  sendHostMessage(fixtures.setInitialState());
  return { ...result, vscode };
}

describe("/add-dir command", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("裸 /add-dir：交给宿主弹系统目录选择器（不发消息）", async () => {
    const { vscode } = renderDesktopChatApp();

    await act(async () => {
      await typeAndSend("/add-dir");
    });

    await waitFor(() => {
      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopAddAdditionalDirectory",
          directory: undefined,
        }),
      );
    });
    expect(vscode.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ command: "sendMessage" }),
    );
  });

  it("带路径：路径原样递过去，由会话那一侧判定（不弹框）", async () => {
    const { vscode } = renderDesktopChatApp();

    await act(async () => {
      await typeAndSend("/add-dir   /work/shared  ");
    });

    await waitFor(() => {
      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "desktopAddAdditionalDirectory",
          directory: "/work/shared",
        }),
      );
    });
    expect(vscode.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ command: "sendMessage" }),
    );
  });

  it("插件端没有这条命令：手打按普通消息处理", async () => {
    const { vscode } = renderChatApp();

    await act(async () => {
      await typeAndSend("/add-dir /work/shared");
    });

    await waitFor(() => {
      expect(vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "sendMessage",
          text: "/add-dir /work/shared",
        }),
      );
    });
    expect(vscode.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ command: "desktopAddAdditionalDirectory" }),
    );
  });
});
