import { describe, test, expect, vi, beforeEach } from "vitest";
import path from "node:path";
import { fixtures, type HostToWebviewMessage } from "wave-webview-fixtures";

// ── Mocks ──────────────────────────────────────────────────────

vi.mock("vscode", () => ({
  window: {
    showInformationMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    showTextDocument: vi.fn(),
  },
  workspace: {
    openTextDocument: vi.fn(),
  },
  commands: {
    executeCommand: vi.fn(),
  },
  env: {
    openExternal: vi.fn(),
  },
  Uri: {
    parse: vi.fn((value: string) => ({ toString: () => value })),
    file: vi.fn((value: string) => ({ fsPath: value, toString: () => value })),
  },
}));

import * as vscode from "vscode";
import {
  MessageHandler,
  type MessageHandlerContext,
} from "../../src/session/messageHandler";
import type { ChatSession } from "../../src/session/chatSession";
import type { McpServerStatus } from "wave-agent-sdk";
import { PLUGIN_CHANGE_PENDING_MESSAGE } from "wave-agent-sdk/host";
import type { ConfigurationService } from "../../src/services/configurationService";
import type { FileService } from "../../src/services/fileService";
import type { SessionService } from "../../src/services/sessionService";
import type { PluginService } from "../../src/services/pluginService";
import type { StdioClient } from "../../src/stdio/stdioClient";

// ── Helpers ────────────────────────────────────────────────────

function createMockSession(): ChatSession {
  return {
    getMcpServers: vi.fn(),
    connectMcpServer: vi.fn(),
    disconnectMcpServer: vi.fn(),
    compact: vi.fn(),
    clearChat: vi.fn(),
    restoreSession: vi.fn(),
    // 弹窗那批命令由服务端组装（SDK 那半 + 本入口的宿主本地那半），
    // `ChatSession.getSlashCommands` 只负责带上 `surface: "vscode"`；
    // 表本身在 packages/code，由 `hostSlashCommands.test.ts` 钉住。
    getSlashCommands: vi.fn().mockResolvedValue([
      {
        id: "status",
        name: "status",
        description: "查看当前状态",
        runOnSelect: true,
      },
      {
        id: "compact",
        name: "compact",
        description: "手动压缩对话历史",
        runOnSelect: true,
      },
      {
        id: "clear",
        name: "clear",
        description: "清除对话历史并重置会话",
        runOnSelect: true,
      },
      {
        id: "remote-control",
        name: "remote-control",
        description: "远程控制（用手机接管本机会话）",
        runOnSelect: true,
      },
      { id: "btw", name: "btw", description: "旁路提问（不进入聊天记录）" },
    ]),
    getMessages: vi.fn().mockResolvedValue([]),
    // webviewReady 会回放 mod 面板的元信息（spec ecosystem/plugin-mods.md
    // 「生命周期」）：桩里给空的，专门测那段的用例自己覆盖。
    getModPanels: vi.fn().mockResolvedValue([]),
    getInitialPage: vi.fn(async () => ({ messages: [], hasEarlier: false })),
    getEarlierPage: vi.fn(async () => ({
      messages: [],
      hasMore: false,
      anchorLost: false,
    })),
    askBtw: vi.fn(),
    closeBtw: vi.fn(async () => undefined),
    backgroundTasks: [],
  } as unknown as ChatSession;
}

function createHandler(session: ChatSession) {
  const context: MessageHandlerContext = {
    getChatSession: vi.fn().mockReturnValue(session),
    postMessage: vi.fn(),
    initializeAgent: vi.fn(),
    listSessions: vi.fn(),
    updateAllSessionsConfig: vi.fn(),
    getVersion: vi.fn().mockReturnValue("1.2.3"),
    openPlanPreview: vi.fn(),
    openSettings: vi.fn(),
    postSettingsMessage: vi.fn(),
    closeSettings: vi.fn(),
  };
  const handler = new MessageHandler(
    {} as unknown as ConfigurationService,
    {} as unknown as FileService,
    {} as unknown as SessionService,
    {} as unknown as PluginService,
    {} as unknown as StdioClient,
    context,
  );
  return { handler, context };
}

function createReadySession(): ChatSession {
  return {
    agent: {
      getPermissionMode: vi.fn(() => "default"),
      setPermissionMode: vi.fn(async () => undefined),
      getConfiguredModels: vi.fn(),
      sendMessage: vi.fn(async () => undefined),
      getPlanFile: vi.fn(async () => ({
        path: "/tmp/plan.md",
        content: "# 当前方案",
      })),
      currentWorkdir: "/tmp",
      latestTotalTokens: 0,
      // 会话 id 是 AGENTS.md 读写 RPC 的第三参（信封字段）：CLI 凭它把请求落到
      // 这个 live agent 上，保存时才会清掉记忆缓存（spec 场景 3）。
      sessionId: "sess-memory",
    },
    pendingConfirmations: new Map(),
    tasks: [],
    backgroundTasks: [],
    workflowRuns: [],
    messageQueue: [],
    sessionId: undefined,
    inputContent: "",
    isStreaming: false,
    isCommandRunning: false,
    getMessages: vi.fn().mockResolvedValue([]),
    // webviewReady 会回放 mod 面板的元信息（spec ecosystem/plugin-mods.md
    // 「生命周期」）：桩里给空的，专门测那段的用例自己覆盖。
    getModPanels: vi.fn().mockResolvedValue([]),
    getInitialPage: vi.fn(async () => ({ messages: [], hasEarlier: false })),
    getEarlierPage: vi.fn(async () => ({
      messages: [],
      hasMore: false,
      anchorLost: false,
    })),
  } as unknown as ChatSession;
}

// Typed against the shared host→webview contract: an unknown command string
// or a field access outside the command's payload is a compile error, so a
// contract rename breaks this suite the same way it breaks the webview one.
function sentPosts(context: { postMessage: unknown }) {
  const calls = (context.postMessage as ReturnType<typeof vi.fn>).mock.calls;
  return <C extends HostToWebviewMessage["command"]>(command: C) =>
    calls
      .map((call) => call[0] as { command?: string })
      .filter((msg) => msg.command === command) as unknown as Extract<
      HostToWebviewMessage,
      { command: C }
    >[];
}

function createReadyHandler(
  session: ChatSession,
  fileService: Partial<FileService> = {},
) {
  const configService = {
    loadConfiguration: vi.fn().mockResolvedValue({ language: "Chinese" }),
    saveConfiguration: vi.fn(),
  };
  const sessionService = {
    getSessionsList: vi.fn().mockResolvedValue([]),
  };
  const utilityClient = {
    request: vi.fn().mockResolvedValue({
      isAuthenticated: true,
      serverUrl: "https://console.example.com",
    }),
  };
  const context: MessageHandlerContext = {
    getChatSession: vi.fn().mockReturnValue(session),
    postMessage: vi.fn(),
    initializeAgent: vi.fn(),
    listSessions: vi.fn(),
    updateAllSessionsConfig: vi.fn(),
    getVersion: vi.fn().mockReturnValue("1.2.3"),
    openPlanPreview: vi.fn(),
    openSettings: vi.fn(),
    postSettingsMessage: vi.fn(),
    closeSettings: vi.fn(),
  } as unknown as MessageHandlerContext;
  const handler = new MessageHandler(
    configService as unknown as ConfigurationService,
    fileService as unknown as FileService,
    sessionService as unknown as SessionService,
    {} as unknown as PluginService,
    utilityClient as unknown as StdioClient,
    context,
  );
  return { handler, context, configService, sessionService, utilityClient };
}

// ── Tests ──────────────────────────────────────────────────────

describe("MessageHandler MCP handlers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Regression for missing `await` on session.getMcpServers().
  // If await is removed, `servers` sent to postMessage is a Promise,
  // which would fail Array.isArray and .map downstream.
  test("getMcpServers posts resolved array (regression for missing await)", async () => {
    const servers = [
      { name: "s1", status: "connected", toolCount: 3 },
    ] as unknown as McpServerStatus[];
    const session = createMockSession();
    (session.getMcpServers as ReturnType<typeof vi.fn>).mockResolvedValue(
      servers,
    );

    const { handler, context } = createHandler(session);
    await handler.handleMessage({ command: "getMcpServers" }, "tab");

    expect(context.getChatSession).toHaveBeenCalledWith("tab", undefined);
    expect(context.postMessage).toHaveBeenCalledTimes(1);
    const posted = (context.postMessage as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as { command: string; servers: unknown };
    expect(posted.command).toBe("mcpServersResponse");
    expect(Array.isArray(posted.servers)).toBe(true);
    expect(posted.servers).toEqual(servers);
  });

  test("getMcpServers posts empty array when no servers", async () => {
    const session = createMockSession();
    (session.getMcpServers as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    const { handler, context } = createHandler(session);
    await handler.handleMessage({ command: "getMcpServers" }, "tab");

    const posted = (context.postMessage as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as { command: string; servers: unknown };
    expect(posted.command).toBe("mcpServersResponse");
    expect(Array.isArray(posted.servers)).toBe(true);
    expect(posted.servers).toEqual([]);
  });

  test("connectMcpServer shows info message on success", async () => {
    const session = createMockSession();
    (session.connectMcpServer as ReturnType<typeof vi.fn>).mockResolvedValue(
      true,
    );

    const { handler } = createHandler(session);
    await handler.handleMessage(
      { command: "connectMcpServer", serverName: "my-server" },
      "tab",
    );

    expect(session.connectMcpServer).toHaveBeenCalledWith("my-server");
    expect(vscode.window.showInformationMessage).toHaveBeenCalledTimes(1);
    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
  });

  test("connectMcpServer shows error message on failure", async () => {
    const session = createMockSession();
    (session.connectMcpServer as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("boom"),
    );

    const { handler } = createHandler(session);
    await handler.handleMessage(
      { command: "connectMcpServer", serverName: "bad-server" },
      "tab",
    );

    expect(vscode.window.showErrorMessage).toHaveBeenCalledTimes(1);
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
  });

  test("disconnectMcpServer shows info message on success", async () => {
    const session = createMockSession();
    (session.disconnectMcpServer as ReturnType<typeof vi.fn>).mockResolvedValue(
      true,
    );

    const { handler } = createHandler(session);
    await handler.handleMessage(
      { command: "disconnectMcpServer", serverName: "my-server" },
      "tab",
    );

    expect(session.disconnectMcpServer).toHaveBeenCalledWith("my-server");
    expect(vscode.window.showInformationMessage).toHaveBeenCalledTimes(1);
    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
  });

  test("disconnectMcpServer shows error message on failure", async () => {
    const session = createMockSession();
    (session.disconnectMcpServer as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("boom"),
    );

    const { handler } = createHandler(session);
    await handler.handleMessage(
      { command: "disconnectMcpServer", serverName: "bad-server" },
      "tab",
    );

    expect(vscode.window.showErrorMessage).toHaveBeenCalledTimes(1);
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
  });

  // 凭据形态（spec desktop-account「认证方式」）：插件端与桌面端读同一份契约，
  // 漏转发会让「配了 WAVE_API_KEY 但没登录」的人看到登录 CTA 且输入框被锁。
  test("webviewReady forwards the credential from getAuthStatus", async () => {
    const session = createReadySession();
    const { handler, context, utilityClient } = createReadyHandler(session);
    const credential = {
      kind: "gateway",
      gateway: { host: "api.example.com" },
    };
    utilityClient.request.mockResolvedValue({
      isAuthenticated: false,
      credential,
      serverUrl: "https://console.example.com",
    });

    await handler.handleMessage({ command: "webviewReady" }, "tab");

    const authPosts = sentPosts(context)("authStatusResponse");
    expect(authPosts[authPosts.length - 1]).toMatchObject({
      isAuthenticated: false,
      credential,
    });
    const states = sentPosts(context)("setInitialState");
    expect(states[states.length - 1]).toMatchObject({ credential });
  });

  // Regression: serverUrl 必须随 authStatusResponse 下发（配置回包不再承载它）——
  // 空值会让 webview 的「企业控制台 / 帮助文档」按钮静默失效。
  test("webviewReady pushes the fresh serverUrl from getAuthStatus", async () => {
    const session = createReadySession();
    const { handler, context, configService, utilityClient } =
      createReadyHandler(session);

    await handler.handleMessage({ command: "webviewReady" }, "tab");

    expect(utilityClient.request).toHaveBeenCalledWith("getAuthStatus");
    // 服务地址不再落宿主本地配置（只转发给 webview）。
    expect(configService.saveConfiguration).not.toHaveBeenCalled();

    const authPosts = sentPosts(context)("authStatusResponse");
    expect(authPosts.length).toBeGreaterThanOrEqual(1);
    const auth = authPosts[authPosts.length - 1];
    expect(auth.serverUrl).toBe("https://console.example.com");
    expect(auth.isAuthenticated).toBe(true);

    const states = sentPosts(context)("setInitialState");
    expect(states.length).toBeGreaterThanOrEqual(1);
    const posted = states[states.length - 1];

    expect(posted).toBeDefined();
    expect(posted.configurationData).toBeDefined();
    // 配置回包只剩用户偏好：模型 / 服务地址都不再走它。
    expect(posted.configurationData).not.toHaveProperty("serverUrl");
    expect(posted.configurationData).not.toHaveProperty("model");
    expect(posted.configurationData).not.toHaveProperty("fastModel");
    expect(posted.isAuthenticated).toBe(true);

    // Contract gates mirroring the shared fixture defaults: if the host
    // stops sending a field or the fixture default changes, both layers go
    // red together instead of one passing on mock-defined expectations.
    const anchors = fixtures.setInitialState();
    expect(posted.inputContent).toBe(anchors.inputContent);
    expect(posted.messages).toEqual(anchors.messages);
    expect(posted.tasks).toEqual(anchors.tasks);
    expect(posted.backgroundTasks).toEqual(anchors.backgroundTasks);
    expect(posted.workflowRuns).toEqual(anchors.workflowRuns);
    expect(posted.queuedMessages).toEqual(anchors.queuedMessages);
    expect(posted.pendingConfirmations).toEqual(anchors.pendingConfirmations);
    expect(posted.sessions).toEqual(anchors.sessions);
    // plugin hosts never send pane-scoped messages — only desktop does.
    expect(posted.paneId).toBeUndefined();
  });

  // A re-created webview (window reload; the webview view itself has no
  // retainContextWhenHidden) re-runs webviewReady long after the session's
  // last token change, so no contextUsage notification is on its way. The
  // host replays the percentage the session stored on the getMessages pull the
  // ready handler just made, otherwise the ring stays empty until a new turn.
  test("webviewReady replays the session's context-usage percentage", async () => {
    const session = createReadySession();
    (
      session as unknown as { contextUsagePercent?: number }
    ).contextUsagePercent = 25;
    const { handler, context } = createReadyHandler(session);

    await handler.handleMessage({ command: "webviewReady" }, "tab");

    const posts = (context.postMessage as ReturnType<typeof vi.fn>).mock.calls;
    const commands = posts.map(
      (call) => (call[0] as { command: string }).command,
    );
    const usageIndex = commands.indexOf("contextUsage");
    expect(usageIndex).toBeGreaterThan(-1);
    // Must follow setInitialState: the webview drops a stale ring on every
    // session switch, so the replay has to be attributed to the incoming one.
    expect(usageIndex).toBeGreaterThan(commands.indexOf("setInitialState"));
    expect(posts[usageIndex][0]).toMatchObject({
      command: "contextUsage",
      percent: 25,
    });
  });

  test("webviewReady does not replay a context-usage percentage the session has not reported", async () => {
    const session = createReadySession();
    const { handler, context } = createReadyHandler(session);

    await handler.handleMessage({ command: "webviewReady" }, "tab");

    expect(sentPosts(context)("contextUsage")).toHaveLength(0);
  });

  // 首屏 / 切会话 / 窗口重载：宿主 pull 一次，把回包直接放进快照，之后不留引用
  // （spec ui/message-rendering-system.md「宿主不保留消息内容，用的时候现取」
  // 场景 1 / 9）。
  test("webviewReady 的首屏列表就是这一次 getInitialPage 的回包", async () => {
    const pulled = [
      { id: "m1", role: "user", content: "hello" },
      { id: "m2", role: "assistant", content: "hi" },
    ];
    const session = createReadySession();
    (session.getInitialPage as ReturnType<typeof vi.fn>).mockResolvedValue({
      messages: pulled,
      hasEarlier: true,
    });
    const { handler, context } = createReadyHandler(session);

    await handler.handleMessage({ command: "webviewReady" }, "tab");

    // 一次 pull，回包即快照载荷；更早的由用户上翻时再来要。
    expect(session.getInitialPage).toHaveBeenCalledTimes(1);
    expect(session.getMessages).not.toHaveBeenCalled();
    const states = sentPosts(context)("setInitialState");
    expect(states.length).toBeGreaterThanOrEqual(1);
    const posted = states[states.length - 1];
    expect(posted.messages).toEqual(pulled);
    expect(posted.hasEarlier).toBe(true);
    // 不是「这次没有列表可给」：这条路径上界面必须拿回包覆盖自己那份。
    expect(posted.keepMessages).toBeUndefined();
    // 宿主不留字段（会话上的消息数组已删）。
    expect(session).not.toHaveProperty("messages");
  });

  test("loadEarlierMessages 把 SDK 那一页原样转给页面", async () => {
    const older = [{ id: "m0", role: "user", content: "更早" }];
    const session = createReadySession();
    (session.getEarlierPage as ReturnType<typeof vi.fn>).mockResolvedValue({
      messages: older,
      hasMore: true,
      anchorLost: false,
    });
    const { handler, context } = createReadyHandler(session);

    await handler.handleMessage(
      {
        command: "loadEarlierMessages",
        before: "m1",
        requestId: "r1",
        // 填窗一次要几页的量：页面给多少条就转多少条，宿主不自作主张。
        limit: 800,
      },
      "tab",
    );

    expect(session.getEarlierPage).toHaveBeenCalledWith("m1", 800);
    const replies = sentPosts(context)("earlierMessages");
    expect(replies).toHaveLength(1);
    expect(replies[0].requestId).toBe("r1");
    expect(replies[0].messages).toEqual(older);
    expect(replies[0].hasMore).toBe(true);
    expect(replies[0].anchorLost).toBeUndefined();
    expect(replies[0].truncated).toBeUndefined();
  });

  test("loadEarlierMessages 把「转录被截断」这一位也转给页面", async () => {
    const session = createReadySession();
    (session.getEarlierPage as ReturnType<typeof vi.fn>).mockResolvedValue({
      messages: [],
      hasMore: false,
      anchorLost: false,
      truncated: true,
    });
    const { handler, context } = createReadyHandler(session);

    await handler.handleMessage(
      { command: "loadEarlierMessages", before: "m1", requestId: "r1" },
      "tab",
    );

    const replies = sentPosts(context)("earlierMessages");
    // 没有更早 + 截断：界面据此在顶端说明「更早的消息无法显示」，而不是把它当成
    // 会话开头。
    expect(replies[0].hasMore).toBe(false);
    expect(replies[0].truncated).toBe(true);
  });

  test("loadEarlierMessages 的锚点已经不在转录里时回 anchorLost", async () => {
    const session = createReadySession();
    (session.getEarlierPage as ReturnType<typeof vi.fn>).mockResolvedValue({
      messages: [],
      hasMore: false,
      anchorLost: true,
    });
    const { handler, context } = createReadyHandler(session);

    await handler.handleMessage(
      { command: "loadEarlierMessages", before: "gone", requestId: "r2" },
      "tab",
    );

    const replies = sentPosts(context)("earlierMessages");
    expect(replies).toHaveLength(1);
    expect(replies[0].messages).toEqual([]);
    expect(replies[0].anchorLost).toBe(true);
  });

  // `/rewind`：截断由 CLI 完成，回滚后的列表随快照现取首屏那一页 —— 不再拿本地
  // 数组定位锚点截断，也不再整份构造一遍（spec ui/message-rendering-system.md
  // 场景 6）。
  test("rewindToMessage 后随快照推的是现取的首屏那一页", async () => {
    const page = [{ id: "m0", role: "user", content: "kept" }];
    const session = createReadySession();
    const rewind = vi.fn().mockResolvedValue(undefined);
    (session as unknown as { rewindToMessage: unknown }).rewindToMessage =
      rewind;
    (session.getInitialPage as ReturnType<typeof vi.fn>).mockResolvedValue({
      messages: page,
      hasEarlier: true,
    });
    const { handler, context } = createReadyHandler(session);

    await handler.handleMessage(
      { command: "rewindToMessage", messageId: "m2", requestId: "r1" },
      "tab",
    );

    expect(rewind).toHaveBeenCalledWith("m2");
    // 回执先到，列表随后随快照重推。
    const results = sentPosts(context)("rewindResult");
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ messageId: "m2", ok: true });
    const states = sentPosts(context)("setInitialState");
    expect(states.length).toBeGreaterThanOrEqual(1);
    expect(states[states.length - 1].messages).toEqual(page);
    expect(states[states.length - 1].hasEarlier).toBe(true);
    expect(states[states.length - 1].keepMessages).toBeUndefined();
    // 只取一页：整份列表那条路不再走。
    expect(session.getMessages).not.toHaveBeenCalled();
  });

  // Regression: /status showed empty version in VSCE because handleGetStatus
  // looked up the extension by a wrong, hardcoded id ('wave-code.wave-vsce-chat')
  // instead of the real id ('wave-code.wave-vsce'), so getExtension() returned
  // undefined. Version is now sourced from context.getVersion() (backed by the
  // extension's own packageJSON), consistent with chatProvider/updateService.
  test("getStatus posts version from context.getVersion", async () => {
    const session = createReadySession();
    const { handler, context } = createReadyHandler(session);

    await handler.handleMessage({ command: "getStatus" }, "tab");

    expect(context.getVersion).toHaveBeenCalled();
    const posted = (context.postMessage as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as { command: string; version: string };
    expect(posted.command).toBe("statusResponse");
    expect(posted.version).toBe("1.2.3");
  });

  // Regression: agent `cd` broadcasts workdirChange which drifts
  // currentWorkdir; the /status popup must keep showing the session root
  // (initialize-time cwd), matching where @file search is anchored.
  test("getStatus reports the session root workdir, not the agent cd drift", async () => {
    const session = createReadySession();
    const agent = session.agent as {
      sessionCwd?: string;
      currentWorkdir?: string;
    };
    agent.sessionCwd = "/tmp";
    agent.currentWorkdir = "/tmp/src";
    const { handler, context } = createReadyHandler(session);

    await handler.handleMessage({ command: "getStatus" }, "tab");

    const posted = (context.postMessage as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as { command: string; workdir: string };
    expect(posted.command).toBe("statusResponse");
    expect(posted.workdir).toBe("/tmp");
  });

  // /compact command: mirrors /clear — the webview posts { command: 'compact', customInstructions }
  // and the handler delegates to session.compact(customInstructions).
  // Regression (9cea65ea): the onMessagesChange full-snapshot push was removed;
  // restoring a history session must deliver the pulled list to the webview via
  // updateMessages, otherwise state.messages stays empty and the webview keeps
  // showing the welcome page after selecting a session in the sidebar.
  // 推的是恢复之后现取的首屏那一页（不是整份列表），并带上「还有没有更早」——
  // 更早的由用户上翻时再来要；宿主不在中间留任何一份
  // (spec ui/message-rendering-system.md「宿主不保留消息内容」场景 1)。
  test("restoreSession posts updateMessages with the restored first page", async () => {
    const restoredMessages = [{ id: "m1", role: "user", content: "hello" }];
    const session = createMockSession();
    (session.restoreSession as ReturnType<typeof vi.fn>).mockResolvedValue(
      undefined,
    );
    (session.getInitialPage as ReturnType<typeof vi.fn>).mockResolvedValue({
      messages: restoredMessages,
      hasEarlier: true,
    });

    const { handler, context } = createHandler(session);
    await handler.handleMessage(
      { command: "restoreSession", sessionId: "sess-1" },
      "tab",
    );

    expect(session.restoreSession).toHaveBeenCalledWith("sess-1");
    expect(session.getMessages).not.toHaveBeenCalled();
    const posted = (context.postMessage as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as {
      command: string;
      messages: unknown;
      hasEarlier?: boolean;
    };
    expect(posted.command).toBe("updateMessages");
    expect(posted.messages).toEqual(restoredMessages);
    expect(posted.hasEarlier).toBe(true);
  });

  // Same regression class: /clear pulls the (now empty) list but never pushes
  // it, so the webview would keep showing the old messages. The list posted is
  // the pull's reply, handed through without being stored.
  test("clearChat posts updateMessages with the cleared message list", async () => {
    const session = createMockSession();
    (session.clearChat as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    const { handler, context } = createHandler(session);
    await handler.handleMessage({ command: "clearChat" }, "tab");

    expect(session.clearChat).toHaveBeenCalled();
    const posted = (context.postMessage as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as { command: string; messages: unknown };
    expect(posted.command).toBe("updateMessages");
    expect(posted.messages).toEqual([]);
  });

  // spec session-management.md「插件端聊天头部」场景 6/7: host 侧双防线 ——
  // webview 已禁用/忽略，此守卫覆盖「通知在途」竞态窗口与其它调用方。
  test("clearChat is ignored while a background task is running", async () => {
    const session = createMockSession();
    session.backgroundTasks = [
      {
        id: "bg-1",
        type: "shell",
        status: "running",
        startTime: 1000,
        command: "sleep 300",
      },
    ];

    const { handler } = createHandler(session);
    await handler.handleMessage({ command: "clearChat" }, "tab");

    expect(session.clearChat).not.toHaveBeenCalled();
  });

  test("restoreSession is ignored while a background task is running", async () => {
    const session = createMockSession();
    session.backgroundTasks = [
      {
        id: "bg-2",
        type: "subagent",
        status: "running",
        startTime: 1000,
        description: "background subagent",
      },
    ];

    const { handler } = createHandler(session);
    await handler.handleMessage(
      { command: "restoreSession", sessionId: "sess-1" },
      "tab",
    );

    expect(session.restoreSession).not.toHaveBeenCalled();
  });

  test("compact command calls session.compact with customInstructions", async () => {
    const session = createMockSession();
    (session.compact as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

    const { handler } = createHandler(session);
    await handler.handleMessage(
      { command: "compact", customInstructions: "focus on API" },
      "tab",
    );

    expect(session.compact).toHaveBeenCalledWith("focus on API");
  });

  test("compact command calls session.compact with undefined when no instructions", async () => {
    const session = createMockSession();
    (session.compact as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

    const { handler } = createHandler(session);
    await handler.handleMessage({ command: "compact" }, "tab");

    expect(session.compact).toHaveBeenCalledWith(undefined);
  });

  test("slashCommandsRequest forwards what the session returns", async () => {
    const session = createMockSession();

    const { handler, context } = createHandler(session);
    await handler.handleMessage(
      { command: "requestSlashCommands", filterText: "" },
      "tab",
    );

    const posted = (context.postMessage as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as {
      command: string;
      commands: Array<{ id: string; name: string; description: string }>;
    };
    expect(posted.command).toBe("slashCommandsResponse");
    const compact = posted.commands.find((c) => c.id === "compact");
    expect(compact).toBeDefined();
    expect(compact?.name).toBe("compact");
  });

  // /btw command: webview posts { command: 'askBtw', question } and the handler
  // delegates to session.askBtw, echoing the question back so the webview can
  // match the reply against its in-flight panel (dropping stale replies).
  test("askBtw posts btwResponse with answer and echoed question", async () => {
    const session = createMockSession();
    (session.askBtw as ReturnType<typeof vi.fn>).mockResolvedValue(
      "**Sunny** weather",
    );

    const { handler, context } = createHandler(session);
    await handler.handleMessage(
      { command: "askBtw", question: "weather?" },
      "tab",
    );

    expect(session.askBtw).toHaveBeenCalledWith("weather?", {
      requestId: undefined,
      history: undefined,
    });
    const posted = (context.postMessage as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as {
      command: string;
      question: string;
      answer: string;
    };
    expect(posted.command).toBe("btwResponse");
    expect(posted.question).toBe("weather?");
    expect(posted.answer).toBe("**Sunny** weather");
  });

  // 多轮追问（spec commands/btw-command.md「Webview 端继续提问」）：历史原样下传，
  // requestId 逐跳回填，面板才能把答案放回对应那一轮。
  test("askBtw forwards the follow-up history and echoes the requestId back", async () => {
    const session = createMockSession();
    (session.askBtw as ReturnType<typeof vi.fn>).mockResolvedValue(
      "And sunny again",
    );

    const { handler, context } = createHandler(session);
    const history = [{ question: "weather?", answer: "Sunny" }];
    await handler.handleMessage(
      {
        command: "askBtw",
        question: "and tomorrow?",
        requestId: "btw-2",
        history,
      },
      "tab",
    );

    expect(session.askBtw).toHaveBeenCalledWith("and tomorrow?", {
      requestId: "btw-2",
      history,
    });
    const posted = (context.postMessage as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as { command: string; question: string; requestId?: string };
    expect(posted.command).toBe("btwResponse");
    expect(posted.question).toBe("and tomorrow?");
    expect(posted.requestId).toBe("btw-2");
  });

  // 侧聊分段（spec commands/btw-command.md「侧聊分段与上下文冻结」）：段标识
  // 逐跳下传，引擎靠它冻结这一段 fork 时的父对话前缀。
  test("askBtw forwards the side-chat segment id", async () => {
    const session = createMockSession();
    (session.askBtw as ReturnType<typeof vi.fn>).mockResolvedValue("Sunny");

    const { handler } = createHandler(session);
    await handler.handleMessage(
      { command: "askBtw", question: "weather?", segmentId: "btwseg-1" },
      "tab",
    );

    expect(session.askBtw).toHaveBeenCalledWith("weather?", {
      requestId: undefined,
      history: undefined,
      segmentId: "btwseg-1",
    });
  });

  // 关闭面板 = 丢弃这一段（spec 场景 6）：没有回执，界面已丢弃、迟到回包按
  // requestId 归不了属。
  test("closeBtw drops the segment on the session", async () => {
    const session = createMockSession();

    const { handler } = createHandler(session);
    await handler.handleMessage(
      { command: "closeBtw", segmentId: "btwseg-1" },
      "tab",
    );

    expect(session.closeBtw).toHaveBeenCalledWith("btwseg-1");
  });

  test("askBtw posts btwError when session.askBtw rejects", async () => {
    const session = createMockSession();
    (session.askBtw as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("agent not initialized"),
    );

    const { handler, context } = createHandler(session);
    await handler.handleMessage(
      { command: "askBtw", question: "weather?" },
      "tab",
    );

    const posted = (context.postMessage as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as {
      command: string;
      question: string;
      error: string;
    };
    expect(posted.command).toBe("btwError");
    expect(posted.question).toBe("weather?");
    expect(posted.error).toContain("agent not initialized");
  });

  test("slashCommandsRequest includes btw", async () => {
    const session = createMockSession();

    const { handler, context } = createHandler(session);
    await handler.handleMessage(
      { command: "requestSlashCommands", filterText: "" },
      "tab",
    );

    const posted = (context.postMessage as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as {
      command: string;
      commands: Array<{ id: string; name: string; description: string }>;
    };
    expect(posted.command).toBe("slashCommandsResponse");
    const btw = posted.commands.find((c) => c.id === "btw");
    expect(btw).toBeDefined();
    expect(btw?.name).toBe("btw");
    expect(btw?.description).toContain("旁路");
  });

  test("slashCommandsRequest keeps skillSource on skill commands only", async () => {
    const session = createMockSession();
    (session.getSlashCommands as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "code-review",
        name: "code-review",
        description: "Code review skill",
        skillSource: "project",
      },
      {
        id: "status",
        name: "status",
        description: "查看当前状态",
        runOnSelect: true,
      },
    ]);

    const { handler, context } = createHandler(session);
    await handler.handleMessage(
      { command: "requestSlashCommands", filterText: "" },
      "tab",
    );

    const posted = (context.postMessage as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as {
      command: string;
      commands: Array<{
        id: string;
        name: string;
        description: string;
        skillSource?: "builtin" | "user" | "project" | "plugin";
      }>;
    };
    expect(posted.command).toBe("slashCommandsResponse");
    const skill = posted.commands.find((c) => c.id === "code-review");
    expect(skill?.skillSource).toBe("project");
    // Local/system commands never carry a source tag.
    const status = posted.commands.find((c) => c.id === "status");
    expect(status?.skillSource).toBeUndefined();
  });

  test("slashCommandsRequest passes argumentHint through", async () => {
    // 参数提示也照原样转发（webview 拿它画命令后面的灰字，spec
    // commands/slash-commands.md「命令的作者能给出参数提示」）。
    const session = createMockSession();
    (session.getSlashCommands as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "deploy",
        name: "deploy",
        description: "部署到某个环境",
        argumentHint: "[环境] [分支]",
      },
      {
        id: "status",
        name: "status",
        description: "查看当前状态",
        runOnSelect: true,
      },
    ]);

    const { handler, context } = createHandler(session);
    await handler.handleMessage(
      { command: "requestSlashCommands", filterText: "" },
      "tab",
    );

    const posted = (context.postMessage as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as {
      command: string;
      commands: Array<{ name: string; argumentHint?: string }>;
    };
    expect(posted.command).toBe("slashCommandsResponse");
    expect(posted.commands.find((c) => c.name === "deploy")?.argumentHint).toBe(
      "[环境] [分支]",
    );
    // 没有提示的命令不多带一个空键——webview 靠「有没有这个字段」决定画不画。
    expect(
      posted.commands.find((c) => c.name === "status")?.argumentHint,
    ).toBeUndefined();
  });

  test("slashCommandsRequest flags local commands runOnSelect, /btw excepted", async () => {
    // webview 靠这条标记决定「发回宿主执行」还是「插入命令名等参数」——它不再
    // 自带命令名名单，所以每条本地指令的标记必须由宿主给全。
    const session = createMockSession();

    const { handler, context } = createHandler(session);
    await handler.handleMessage(
      { command: "requestSlashCommands", filterText: "" },
      "tab",
    );

    const posted = (context.postMessage as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as {
      command: string;
      commands: Array<{ id: string; runOnSelect?: boolean }>;
    };
    expect(posted.command).toBe("slashCommandsResponse");
    // /btw 要让用户接着补问题，唯一不标的本地指令
    expect(
      posted.commands.find((c) => c.id === "btw")?.runOnSelect,
    ).toBeUndefined();
    for (const id of ["status", "compact", "clear"]) {
      expect(posted.commands.find((c) => c.id === id)?.runOnSelect).toBe(true);
    }
  });

  // Toggling a project-level builtin plugin (e.g. sdd@builtin) persists the
  // toggle and only notifies: the change takes effect on the next
  // /reload-plugins, never by recreating agents (spec plugin「插件变更的就地重载」).
  test("setBuiltinPluginEnabled persists the toggle and only notifies (no recreate)", async () => {
    const configService = {
      loadConfiguration: vi.fn(),
      saveConfiguration: vi.fn(),
    };
    const pluginService = {
      setBuiltinPluginEnabled: vi
        .fn()
        .mockResolvedValue({ enabledPlugins: { "sdd@builtin": true } }),
      getWorkdir: vi.fn().mockReturnValue("/ws/root"),
    };
    const context: MessageHandlerContext = {
      getChatSession: vi.fn().mockReturnValue(createMockSession()),
      postMessage: vi.fn(),
      initializeAgent: vi.fn(),
      listSessions: vi.fn(),
      updateAllSessionsConfig: vi.fn(),
      getVersion: vi.fn().mockReturnValue("1.2.3"),
      openPlanPreview: vi.fn(),
      openSettings: vi.fn(),
      postSettingsMessage: vi.fn(),
      closeSettings: vi.fn(),
    };
    const handler = new MessageHandler(
      configService as unknown as ConfigurationService,
      {} as unknown as FileService,
      {} as unknown as SessionService,
      pluginService as unknown as PluginService,
      {} as unknown as StdioClient,
      context,
    );

    await handler.handleMessage(
      {
        command: "setBuiltinPluginEnabled",
        pluginId: "sdd@builtin",
        enabled: true,
        scope: "project",
      },
      "tab",
    );

    expect(pluginService.setBuiltinPluginEnabled).toHaveBeenCalledWith(
      "sdd@builtin",
      true,
      "project",
    );
    // 插件变更不重建任何会话：只提示一次，由 /reload-plugins 就地生效
    // （spec plugin「插件变更的就地重载」场景 1–2）。
    expect(configService.loadConfiguration).not.toHaveBeenCalled();
    expect(context.updateAllSessionsConfig).not.toHaveBeenCalled();
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      "插件已变更。运行 /reload-plugins 使其生效。",
    );

    const posted = (context.postMessage as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as {
      command: string;
      enabledPlugins: Record<string, boolean>;
      workdir?: string;
    };
    expect(posted.command).toBe("projectSettings");
    expect(posted.enabledPlugins).toEqual({ "sdd@builtin": true });
    // 归属键：请求所用 workdir 恒回带（webview 过期即弃依据）
    expect(posted.workdir).toBe("/ws/root");
  });

  test("reloadPlugins asks the CLI to swap plugins in and reports success", async () => {
    const pluginService = {
      reloadPlugins: vi.fn().mockResolvedValue({
        plugins: ["sdd@builtin"],
        failures: [],
      }),
    };
    const context: MessageHandlerContext = {
      getChatSession: vi.fn().mockReturnValue(createMockSession()),
      postMessage: vi.fn(),
      initializeAgent: vi.fn(),
      listSessions: vi.fn(),
      updateAllSessionsConfig: vi.fn(),
      getVersion: vi.fn().mockReturnValue("1.2.3"),
      openPlanPreview: vi.fn(),
      openSettings: vi.fn(),
      postSettingsMessage: vi.fn(),
      closeSettings: vi.fn(),
    };
    const handler = new MessageHandler(
      {} as unknown as ConfigurationService,
      {} as unknown as FileService,
      {} as unknown as SessionService,
      pluginService as unknown as PluginService,
      {} as unknown as StdioClient,
      context,
    );

    await handler.handleMessage({ command: "reloadPlugins" }, "tab");

    // 命令不进对话、不重建会话：只调一次 RPC 并给一次性提示。
    expect(pluginService.reloadPlugins).toHaveBeenCalledTimes(1);
    expect(context.updateAllSessionsConfig).not.toHaveBeenCalled();
    expect(context.postMessage).not.toHaveBeenCalled();
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      "插件已重载。",
    );
  });

  test("reloadPlugins reports the plugins that could not be loaded", async () => {
    const pluginService = {
      reloadPlugins: vi.fn().mockResolvedValue({
        plugins: [],
        failures: [{ path: "/p/bad", error: "boom" }],
      }),
    };
    const context: MessageHandlerContext = {
      getChatSession: vi.fn().mockReturnValue(createMockSession()),
      postMessage: vi.fn(),
      initializeAgent: vi.fn(),
      listSessions: vi.fn(),
      updateAllSessionsConfig: vi.fn(),
      getVersion: vi.fn().mockReturnValue("1.2.3"),
      openPlanPreview: vi.fn(),
      openSettings: vi.fn(),
      postSettingsMessage: vi.fn(),
      closeSettings: vi.fn(),
    };
    const handler = new MessageHandler(
      {} as unknown as ConfigurationService,
      {} as unknown as FileService,
      {} as unknown as SessionService,
      pluginService as unknown as PluginService,
      {} as unknown as StdioClient,
      context,
    );

    await handler.handleMessage({ command: "reloadPlugins" }, "tab");

    // 失败清单如实回显，不回滚已成功的那部分（spec 场景 11）。
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      "插件已重载。部分插件加载失败：/p/bad: boom",
    );
  });
});

// ── /plan command ───────────────────────────────────────────────

describe("MessageHandler /plan command", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("/plan outside plan mode switches to plan mode without sending a message", async () => {
    const session = createReadySession();
    const agent = session.agent as unknown as {
      getPermissionMode: ReturnType<typeof vi.fn>;
      setPermissionMode: ReturnType<typeof vi.fn>;
      sendMessage: ReturnType<typeof vi.fn>;
      getPlanFile: ReturnType<typeof vi.fn>;
    };
    agent.getPermissionMode.mockReturnValue("default");

    const { handler, context } = createReadyHandler(session);
    await handler.handleMessage({ command: "planCommand" }, "tab");

    expect(agent.setPermissionMode).toHaveBeenCalledWith("plan");
    expect(agent.sendMessage).not.toHaveBeenCalled();
    expect(context.openPlanPreview).not.toHaveBeenCalled();
  });

  test("/plan with a description outside plan mode starts the plan query", async () => {
    const session = createReadySession();
    const agent = session.agent as unknown as {
      getPermissionMode: ReturnType<typeof vi.fn>;
      setPermissionMode: ReturnType<typeof vi.fn>;
      sendMessage: ReturnType<typeof vi.fn>;
      getPlanFile: ReturnType<typeof vi.fn>;
    };
    agent.getPermissionMode.mockReturnValue("default");

    const { handler } = createReadyHandler(session);
    await handler.handleMessage(
      { command: "planCommand", args: "Add user auth" },
      "tab",
    );

    expect(agent.setPermissionMode).toHaveBeenCalledWith("plan");
    expect(agent.sendMessage).toHaveBeenCalledWith("Add user auth");
  });

  test("/plan open is treated as a bare /plan (no external editor)", async () => {
    const session = createReadySession();
    const agent = session.agent as unknown as {
      getPermissionMode: ReturnType<typeof vi.fn>;
      setPermissionMode: ReturnType<typeof vi.fn>;
      sendMessage: ReturnType<typeof vi.fn>;
    };
    agent.getPermissionMode.mockReturnValue("default");

    const { handler, context } = createReadyHandler(session);
    await handler.handleMessage(
      { command: "planCommand", args: "open" },
      "tab",
    );

    expect(agent.setPermissionMode).toHaveBeenCalledWith("plan");
    expect(agent.sendMessage).not.toHaveBeenCalled();
    expect(context.openPlanPreview).not.toHaveBeenCalled();
  });

  test("/plan inside plan mode opens the plan-preview panel with the plan file", async () => {
    const session = createReadySession();
    const agent = session.agent as unknown as {
      getPermissionMode: ReturnType<typeof vi.fn>;
      getPlanFile: ReturnType<typeof vi.fn>;
      setPermissionMode: ReturnType<typeof vi.fn>;
    };
    agent.getPermissionMode.mockReturnValue("plan");
    agent.getPlanFile.mockResolvedValue({
      path: "/tmp/plan.md",
      content: "# 当前方案",
    });

    const { handler, context } = createReadyHandler(session);
    await handler.handleMessage({ command: "planCommand" }, "tab");

    expect(agent.setPermissionMode).not.toHaveBeenCalled();
    expect(agent.getPlanFile).toHaveBeenCalled();
    expect(context.openPlanPreview).toHaveBeenCalledWith(
      "plan_tab_sidebar",
      "# 当前方案",
    );
  });

  test("/plan with no plan file does not open the preview panel", async () => {
    const session = createReadySession();
    const agent = session.agent as unknown as {
      getPermissionMode: ReturnType<typeof vi.fn>;
      getPlanFile: ReturnType<typeof vi.fn>;
    };
    agent.getPermissionMode.mockReturnValue("plan");
    agent.getPlanFile.mockResolvedValue({ path: null, content: null });

    const { handler, context } = createReadyHandler(session);
    await handler.handleMessage({ command: "planCommand" }, "tab");

    expect(agent.getPlanFile).toHaveBeenCalled();
    expect(context.openPlanPreview).not.toHaveBeenCalled();
  });
});

// ── Editor-area settings tab ────────────────────────────────────

describe("MessageHandler settings tab", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("openSettings from the chat webview opens the editor-area settings tab", async () => {
    const session = createReadySession();
    const { handler, context } = createReadyHandler(session);

    await handler.handleMessage({ command: "openSettings" }, "tab");

    expect(context.openSettings).toHaveBeenCalled();
  });

  test("openSettings forwards the nav payload so /mcp etc. preselect their settings tab", async () => {
    const session = createReadySession();
    const { handler, context } = createReadyHandler(session);

    await handler.handleMessage(
      { command: "openSettings", nav: "mcp" },
      "sidebar",
    );

    expect(context.openSettings).toHaveBeenCalledWith("mcp");
  });

  test("getConfiguration posts configurationResponse to the settings panel, not the chat webviews", async () => {
    const session = createReadySession();
    const { handler, context } = createReadyHandler(session);

    await handler.handleSettingsMessage({ command: "getConfiguration" });

    const posted = (context.postSettingsMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][0] as { command: string; configurationData: unknown };
    expect(posted.command).toBe("configurationResponse");
    expect(posted.configurationData).toEqual({ language: "Chinese" });
    expect(context.postMessage).not.toHaveBeenCalled();
  });

  test("getConfiguredModels from the settings tab replies to the settings panel (completion model dropdown)", async () => {
    const session = createReadySession();
    // 候选清单来自 sidebar 会话的 CLI agent（与 `/model` 同源）。
    const agent = session.agent as unknown as {
      getConfiguredModels: ReturnType<typeof vi.fn>;
    };
    agent.getConfiguredModels.mockResolvedValue({
      models: ["qwen2.5-coder", "gemini-3-flash"],
      currentModel: "gemini-3-flash",
    });
    const { handler, context } = createReadyHandler(session);

    await handler.handleSettingsMessage({ command: "getConfiguredModels" });

    // 回包必须发给设置面板本身：设置页在独立 settings tab 里渲染，聊天 webview
    // 收不到也消费不了它（漏接时「补全模型」下拉只剩「未设置」一项）。
    expect(context.postSettingsMessage).toHaveBeenCalledWith({
      command: "configuredModels",
      models: ["qwen2.5-coder", "gemini-3-flash"],
      currentModel: "gemini-3-flash",
    });
    expect(context.postMessage).not.toHaveBeenCalled();
  });

  test("getConfiguredModels failure degrades to an empty list (dropdown still renders the current value)", async () => {
    const session = createReadySession();
    const agent = session.agent as unknown as {
      getConfiguredModels: ReturnType<typeof vi.fn>;
    };
    agent.getConfiguredModels.mockRejectedValue(new Error("cli down"));
    const { handler, context } = createReadyHandler(session);

    await handler.handleSettingsMessage({ command: "getConfiguredModels" });

    expect(context.postSettingsMessage).toHaveBeenCalledWith({
      command: "configuredModels",
      models: [],
      currentModel: undefined,
    });
  });

  // 远程控制（2026-10-17 从独立弹层搬进设置页）：设置 tab 没有会话，但
  // `remoteControl*` 是进程级方法，而设置 tab 的 utilityClient 与聊天会话共用同一个
  // `wave --stdio` 子进程 —— 所以「开启/断开/读状态」在设置 tab 里照样能问到，
  // 回包发给设置面板本身（漏注册就是点了没反应）。
  test("remoteControl from the settings tab asks the same process and replies to the settings panel", async () => {
    const session = createReadySession();
    const { handler, context, utilityClient } = createReadyHandler(session);
    const snapshot = {
      state: "online",
      url: "https://relay.example/remote/?host=h1",
    };
    utilityClient.request.mockResolvedValueOnce(snapshot);

    await handler.handleSettingsMessage({
      command: "remoteControl",
      action: "status",
      requestId: "req-1",
    });

    expect(utilityClient.request).toHaveBeenCalledWith(
      "remoteControlStatus",
      {},
    );
    expect(context.postSettingsMessage).toHaveBeenCalledWith({
      command: "remoteControlResponse",
      requestId: "req-1",
      snapshot,
    });
    expect(context.postMessage).not.toHaveBeenCalled();
  });

  test("the settings tab's connect / disconnect carry the machine label the same way the chat route does", async () => {
    const session = createReadySession();
    const { handler, utilityClient } = createReadyHandler(session);
    utilityClient.request.mockResolvedValue({ state: "connecting" });

    await handler.handleSettingsMessage({
      command: "remoteControl",
      action: "connect",
      name: "我的笔记本",
      requestId: "req-2",
    });
    await handler.handleSettingsMessage({
      command: "remoteControl",
      action: "disconnect",
      requestId: "req-3",
    });

    expect(utilityClient.request).toHaveBeenNthCalledWith(
      1,
      "remoteControlConnect",
      { name: "我的笔记本" },
    );
    expect(utilityClient.request).toHaveBeenNthCalledWith(
      2,
      "remoteControlDisconnect",
      {},
    );
  });

  test("a CLI without the capability reports its own sentence verbatim (no fake state)", async () => {
    const session = createReadySession();
    const { handler, context, utilityClient } = createReadyHandler(session);
    const reason =
      "Remote control is not enabled on this process (set enableRemoteControl: true).";
    utilityClient.request.mockRejectedValueOnce(new Error(reason));

    await handler.handleSettingsMessage({
      command: "remoteControl",
      action: "status",
      requestId: "req-4",
    });

    expect(context.postSettingsMessage).toHaveBeenCalledWith({
      command: "remoteControlResponse",
      requestId: "req-4",
      error: reason,
    });
  });

  test("openExternal from the settings tab opens the page address in the browser", async () => {
    const session = createReadySession();
    const { handler } = createReadyHandler(session);
    const url = "https://relay.example/remote/?host=h1";

    await handler.handleSettingsMessage({ command: "openExternal", url });

    expect(vscode.Uri.parse).toHaveBeenCalledWith(url);
    const opened = vi.mocked(vscode.env.openExternal).mock
      .calls[0][0] as unknown as { toString(): string };
    expect(opened.toString()).toBe(url);
  });

  test("updateConfiguration saves user preferences and replies without recreating agents", async () => {
    const session = createReadySession();
    const { handler, context, configService } = createReadyHandler(session);

    await handler.handleSettingsMessage({
      command: "updateConfiguration",
      configurationData: { language: "en-US" },
    });

    expect(configService.saveConfiguration).toHaveBeenCalledWith({
      language: "en-US",
    });
    // 用户偏好落用户级 ~/.wave/settings.json，由 SDK 实时重载在下一轮对话生效：
    // 保存不重建会话（spec agent-config「配置变更不再需要重建会话」场景 1）。
    expect(context.updateAllSessionsConfig).not.toHaveBeenCalled();
    // 成功静默（spec「设置页反馈语义」）：即时提交下控件的新状态就是回执，
    // 逐次弹「保存成功」会淹掉失败提示。
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    const commands = (
      context.postSettingsMessage as ReturnType<typeof vi.fn>
    ).mock.calls.map((call) => (call[0] as { command: string }).command);
    expect(commands).toEqual(["configurationUpdated", "configurationResponse"]);
  });

  test("updateConfiguration also echoes the new configuration to the chat webviews", async () => {
    const session = createReadySession();
    const { handler, context, configService } = createReadyHandler(session);
    configService.loadConfiguration.mockResolvedValue({ viewMode: "focus" });

    await handler.handleSettingsMessage({
      command: "updateConfiguration",
      configurationData: { viewMode: "focus" },
    });

    // 设置页是独立的 settings tab：只回发它，已打开的聊天 webview 拿不到新的
    // viewMode，聚焦视图要等刷新才换档（spec ui/focus-view.md 场景 1「改完已打开
    // 的聊天视图立刻跟着折叠，不需要刷新」）。发整份配置是因为 webview 的
    // reducer 对 configurationData 是整份替换。
    const echoes = sentPosts(context)("configurationResponse");
    expect(echoes).toHaveLength(1);
    expect(echoes[0].configurationData).toEqual({ viewMode: "focus" });
  });

  test("getAgentsContent forwards scope/workdir and replies to the settings panel", async () => {
    const session = createReadySession();
    const { handler, context, utilityClient } = createReadyHandler(session);
    utilityClient.request.mockResolvedValue({ content: "# rules" });

    await handler.handleSettingsMessage({
      command: "getAgentsContent",
      scope: "project",
      workdir: "/tmp",
    });

    expect(utilityClient.request).toHaveBeenCalledWith(
      "getAgentsContent",
      {
        scope: "project",
        workdir: "/tmp",
      },
      "sess-memory",
    );
    const posted = (context.postSettingsMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][0] as {
      command: string;
      scope: string;
      content: string;
    };
    expect(posted.command).toBe("agentsContentResponse");
    expect(posted.scope).toBe("project");
    expect(posted.content).toBe("# rules");
  });

  test("setAgentsContent replies agentsContentSaved ok:true", async () => {
    const session = createReadySession();
    const { handler, context, utilityClient } = createReadyHandler(session);

    await handler.handleSettingsMessage({
      command: "setAgentsContent",
      scope: "user",
      content: "# new rules",
    });

    expect(utilityClient.request).toHaveBeenCalledWith(
      "setAgentsContent",
      {
        scope: "user",
        content: "# new rules",
        workdir: undefined,
      },
      "sess-memory",
    );
    // 保存结果经宿主原生通知提示（spec「设置页反馈语义」）
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      "保存成功",
    );
    const posted = (context.postSettingsMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][0] as { command: string; ok: boolean };
    expect(posted.command).toBe("agentsContentSaved");
    expect(posted.ok).toBe(true);
  });

  test("setAgentsContent replies agentsContentSaved ok:false on failure", async () => {
    const session = createReadySession();
    const { handler, context, utilityClient } = createReadyHandler(session);
    utilityClient.request.mockRejectedValue(new Error("boom"));

    await handler.handleSettingsMessage({
      command: "setAgentsContent",
      scope: "project",
      content: "# x",
      workdir: "/tmp",
    });

    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      "保存失败：boom",
    );
    const posted = (context.postSettingsMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][0] as { command: string; ok: boolean; error: string };
    expect(posted.command).toBe("agentsContentSaved");
    expect(posted.ok).toBe(false);
    expect(posted.error).toContain("boom");
  });

  // 第三档「个人级」= <workdir>/AGENTS.local.md（spec core/memory-management
  // 「设置页三档记忆编辑器」场景 1）。宿主不做读写实现，只把 scope: "local"
  // 与 workdir 透传给 CLI 的 getAgentsContent/setAgentsContent，并把同一 scope
  // 回发给 webview 以免第三档的编辑器拿不到内容/保存回执。
  test("getAgentsContent forwards the personal (local) scope to the settings panel", async () => {
    const session = createReadySession();
    const { handler, context, utilityClient } = createReadyHandler(session);
    const workdir = path.resolve("/fake/project");
    utilityClient.request.mockResolvedValue({ content: "# personal rules" });

    await handler.handleSettingsMessage({
      command: "getAgentsContent",
      scope: "local",
      workdir,
    });

    expect(utilityClient.request).toHaveBeenCalledWith(
      "getAgentsContent",
      {
        scope: "local",
        workdir,
      },
      "sess-memory",
    );
    const posted = (context.postSettingsMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][0] as {
      command: string;
      scope: string;
      content: string;
    };
    expect(posted.command).toBe("agentsContentResponse");
    expect(posted.scope).toBe("local");
    expect(posted.content).toBe("# personal rules");
  });

  test("setAgentsContent saves the personal (local) scope and echoes it back", async () => {
    const session = createReadySession();
    const { handler, context, utilityClient } = createReadyHandler(session);
    const workdir = path.resolve("/fake/project");

    await handler.handleSettingsMessage({
      command: "setAgentsContent",
      scope: "local",
      content: "# mine",
      workdir,
    });

    expect(utilityClient.request).toHaveBeenCalledWith(
      "setAgentsContent",
      {
        scope: "local",
        content: "# mine",
        workdir,
      },
      "sess-memory",
    );
    const posted = (context.postSettingsMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][0] as { command: string; scope: string; ok: boolean };
    expect(posted.command).toBe("agentsContentSaved");
    expect(posted.scope).toBe("local");
    expect(posted.ok).toBe(true);
  });

  // 聊天 webview 入口是另一套 switch（#2086 的同名漂移曾让两档命令只实现一处），
  // 个人档同样必须双向透传。
  test("chat webview getAgentsContent forwards the personal (local) scope", async () => {
    const session = createReadySession();
    const { handler, context, utilityClient } = createReadyHandler(session);
    const workdir = path.resolve("/fake/project");
    utilityClient.request.mockResolvedValue({ content: "# personal rules" });

    await handler.handleMessage(
      { command: "getAgentsContent", scope: "local", workdir },
      "tab",
    );

    expect(utilityClient.request).toHaveBeenCalledWith(
      "getAgentsContent",
      {
        scope: "local",
        workdir,
      },
      "sess-memory",
    );
    const posted = (context.postMessage as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as { command: string; scope: string; content: string };
    expect(posted.command).toBe("agentsContentResponse");
    expect(posted.scope).toBe("local");
    expect(posted.content).toBe("# personal rules");
  });

  test("chat webview setAgentsContent saves the personal (local) scope", async () => {
    const session = createReadySession();
    const { handler, context, utilityClient } = createReadyHandler(session);
    const workdir = path.resolve("/fake/project");

    await handler.handleMessage(
      {
        command: "setAgentsContent",
        scope: "local",
        content: "# mine",
        workdir,
      },
      "tab",
    );

    expect(utilityClient.request).toHaveBeenCalledWith(
      "setAgentsContent",
      {
        scope: "local",
        content: "# mine",
        workdir,
      },
      "sess-memory",
    );
    const posted = (context.postMessage as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as { command: string; scope: string; ok: boolean };
    expect(posted.command).toBe("agentsContentSaved");
    expect(posted.scope).toBe("local");
    expect(posted.ok).toBe(true);
  });

  // 场景 3「保存后记忆缓存失效，下一次请求能看到新内容」的宿主侧那一环：会话 id
  // 必须随 RPC 信封发出（`request(method, params, sessionId)`），CLI 才走 live
  // agent 的 writeLocalMemoryContent → MemoryService.clearCache。少了它，CLI 走
  // 「不带 session」的直写分支，缓存一个字不动，当前会话下一轮注入的还是旧内容。
  test("both AGENTS.md entries put the session id on the RPC envelope", async () => {
    const session = createReadySession();
    const { handler, utilityClient } = createReadyHandler(session);
    const workdir = path.resolve("/fake/project");

    await handler.handleSettingsMessage({
      command: "setAgentsContent",
      scope: "local",
      content: "# mine",
      workdir,
    });
    await handler.handleMessage(
      { command: "getAgentsContent", scope: "local", workdir },
      "tab",
    );

    // 信封第三参 = 会话 id（不是塞进 params 的同名字段）。
    for (const call of utilityClient.request.mock.calls) {
      expect(call[2]).toBe("sess-memory");
      expect(call[1]).not.toHaveProperty("sessionId");
    }
    expect(utilityClient.request).toHaveBeenCalledTimes(2);
  });

  // 没有活跃会话（会话创建前就打开了设置页）：不发会话 id，CLI 走「无 agent 时
  // 直读直写文件」的兜底 —— 这正是 spec 场景 5 的既有行为，不能因为补会话 id 而
  // 变成报错。
  test("AGENTS.md RPC omits the session id when the chat session has no agent yet", async () => {
    const session = createReadySession();
    Object.assign(session, { agent: undefined });
    const { handler, utilityClient } = createReadyHandler(session);
    const workdir = path.resolve("/fake/project");

    await handler.handleSettingsMessage({
      command: "setAgentsContent",
      scope: "project",
      content: "# rules",
      workdir,
    });

    expect(utilityClient.request).toHaveBeenCalledWith(
      "setAgentsContent",
      { scope: "project", content: "# rules", workdir },
      undefined,
    );
  });

  // ── 并发保护 / 读状态透传（两个入口各一遍）──────────────────────────────
  //
  // spec core/memory-management「设置页三档记忆编辑器」场景 8/10/12/13：hash 是否
  // 一致、要不要拒绝写入全由 CLI 判定；宿主只搬字段，但三态（字符串 / null /
  // 省略）必须原样过去 —— `null` 是「编辑时文件还不存在」，不许被吞成「不校验」。

  test("settings getAgentsContent forwards exists/readable/hash/path verbatim", async () => {
    const session = createReadySession();
    const { handler, context, utilityClient } = createReadyHandler(session);
    utilityClient.request.mockResolvedValue({
      content: "# rules",
      path: "/tmp/AGENTS.md",
      exists: true,
      readable: true,
      hash: "sha256:abc123",
    });

    await handler.handleSettingsMessage({
      command: "getAgentsContent",
      scope: "project",
      workdir: "/tmp",
    });

    const posted = (context.postSettingsMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][0] as Record<string, unknown>;
    expect(posted).toMatchObject({
      command: "agentsContentResponse",
      scope: "project",
      content: "# rules",
      path: "/tmp/AGENTS.md",
      exists: true,
      readable: true,
      hash: "sha256:abc123",
    });
    expect(posted).not.toHaveProperty("error");
  });

  // 「读失败」不能被表达成「文件为空」：回包形状与 CLI 自己读不到时一致
  // （readable:false + 原因），编辑器据此显示失败态并禁止保存。两个布尔值必须都
  // 在 —— 缺了它们 webview 会把回包当成「老宿主」并退回「可编辑、不校验」。
  test("settings getAgentsContent reports an unreadable tier", async () => {
    const session = createReadySession();
    const { handler, context, utilityClient } = createReadyHandler(session);
    utilityClient.request.mockRejectedValue(new Error("EACCES"));
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    await handler.handleSettingsMessage({
      command: "getAgentsContent",
      scope: "project",
      workdir: "/tmp",
    });

    // 读失败照既有一致口径打一条诊断（宿主侧日志，不是给用户的文案）。
    expect(String(consoleError.mock.calls[0][0])).toContain("AGENTS.md");
    consoleError.mockRestore();

    const posted = (context.postSettingsMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][0] as Record<string, unknown>;
    expect(posted).toMatchObject({
      command: "agentsContentResponse",
      scope: "project",
      content: "",
      exists: true,
      readable: false,
      hash: null,
      error: "EACCES",
    });
  });

  test("settings setAgentsContent forwards the expectedHash it read with", async () => {
    const session = createReadySession();
    const { handler, context, utilityClient } = createReadyHandler(session);

    await handler.handleSettingsMessage({
      command: "setAgentsContent",
      scope: "project",
      content: "# new rules",
      workdir: "/tmp",
      expectedHash: "sha256:abc123",
    });

    expect(utilityClient.request).toHaveBeenCalledWith(
      "setAgentsContent",
      {
        scope: "project",
        content: "# new rules",
        workdir: "/tmp",
        expectedHash: "sha256:abc123",
      },
      "sess-memory",
    );
    const posted = (context.postSettingsMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][0] as Record<string, unknown>;
    expect(posted).toMatchObject({
      command: "agentsContentSaved",
      scope: "project",
      ok: true,
    });
  });

  test("settings setAgentsContent keeps an explicit null expectedHash distinct from an omitted one", async () => {
    const session = createReadySession();
    const { handler, utilityClient } = createReadyHandler(session);

    await handler.handleSettingsMessage({
      command: "setAgentsContent",
      scope: "local",
      content: "# mine",
      workdir: "/tmp",
      expectedHash: null,
    });
    await handler.handleSettingsMessage({
      command: "setAgentsContent",
      scope: "local",
      content: "# mine",
      workdir: "/tmp",
    });

    const [withNull, without] = utilityClient.request.mock.calls.map(
      (call) => call[1] as Record<string, unknown>,
    );
    expect(withNull).toHaveProperty("expectedHash", null);
    expect(without).not.toHaveProperty("expectedHash");
  });

  test("settings setAgentsContent relays a conflict instead of reporting success", async () => {
    const session = createReadySession();
    const { handler, context, utilityClient } = createReadyHandler(session);
    utilityClient.request.mockResolvedValue({
      ok: false,
      conflict: true,
      error: "文件已被外部改动，请重新加载后再编辑",
    });

    await handler.handleSettingsMessage({
      command: "setAgentsContent",
      scope: "project",
      content: "# new rules",
      workdir: "/tmp",
      expectedHash: "sha256:stale",
    });

    expect(vscode.window.showInformationMessage).not.toHaveBeenCalledWith(
      "保存成功",
    );
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      "保存失败：文件已被外部改动，请重新加载后再编辑",
    );
    const posted = (context.postSettingsMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][0] as Record<string, unknown>;
    expect(posted).toMatchObject({
      command: "agentsContentSaved",
      scope: "project",
      ok: false,
      conflict: true,
      error: "文件已被外部改动，请重新加载后再编辑",
    });
  });

  test("chat webview getAgentsContent forwards exists/readable/hash/path verbatim", async () => {
    const session = createReadySession();
    const { handler, context, utilityClient } = createReadyHandler(session);
    const workdir = path.resolve("/fake/project");
    utilityClient.request.mockResolvedValue({
      content: "# personal rules",
      path: path.join(workdir, "AGENTS.local.md"),
      exists: false,
      readable: true,
      hash: null,
    });

    await handler.handleMessage(
      { command: "getAgentsContent", scope: "local", workdir },
      "tab",
    );

    const posted = (context.postMessage as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as Record<string, unknown>;
    expect(posted).toMatchObject({
      command: "agentsContentResponse",
      scope: "local",
      content: "# personal rules",
      path: path.join(workdir, "AGENTS.local.md"),
      exists: false,
      readable: true,
      hash: null,
    });
  });

  test("chat webview setAgentsContent forwards expectedHash and relays a conflict", async () => {
    const session = createReadySession();
    const { handler, context, utilityClient } = createReadyHandler(session);
    const workdir = path.resolve("/fake/project");
    utilityClient.request.mockResolvedValue({ ok: false, conflict: true });

    await handler.handleMessage(
      {
        command: "setAgentsContent",
        scope: "local",
        content: "# mine",
        workdir,
        expectedHash: null,
      },
      "tab",
    );

    expect(utilityClient.request).toHaveBeenCalledWith(
      "setAgentsContent",
      { scope: "local", content: "# mine", workdir, expectedHash: null },
      "sess-memory",
    );
    const posted = (context.postMessage as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as Record<string, unknown>;
    expect(posted).toMatchObject({
      command: "agentsContentSaved",
      scope: "local",
      ok: false,
      conflict: true,
    });
  });

  // Regression (VS Code 插件端 SDD 开关永久置灰): 设置页在独立 settings tab
  // (settings-preview-entry) 里渲染，消息走 handleSettingsMessage —— 该路由若
  // 不实现 getProjectSettings，webview 的 projectSettings 恒为 undefined，
  // SettingsPage 的开关被 `disabled={... || !projectSettings}` 禁用且永不加载。
  test("getProjectSettings posts projectSettings to the settings panel", async () => {
    const configService = {
      loadConfiguration: vi.fn(),
      saveConfiguration: vi.fn(),
    };
    const pluginService = {
      getProjectSettings: vi
        .fn()
        .mockResolvedValue({ enabledPlugins: { "sdd@builtin": true } }),
      getWorkdir: vi.fn().mockReturnValue("/ws/root"),
    };
    const context: MessageHandlerContext = {
      getChatSession: vi.fn().mockReturnValue(createMockSession()),
      postMessage: vi.fn(),
      initializeAgent: vi.fn(),
      listSessions: vi.fn(),
      updateAllSessionsConfig: vi.fn(),
      getVersion: vi.fn().mockReturnValue("1.2.3"),
      openPlanPreview: vi.fn(),
      openSettings: vi.fn(),
      postSettingsMessage: vi.fn(),
      closeSettings: vi.fn(),
    };
    const handler = new MessageHandler(
      configService as unknown as ConfigurationService,
      {} as unknown as FileService,
      {} as unknown as SessionService,
      pluginService as unknown as PluginService,
      {} as unknown as StdioClient,
      context,
    );

    await handler.handleSettingsMessage({ command: "getProjectSettings" });

    expect(pluginService.getProjectSettings).toHaveBeenCalled();
    const posted = (context.postSettingsMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][0] as {
      command: string;
      enabledPlugins: Record<string, boolean>;
      workdir?: string;
    };
    expect(posted.command).toBe("projectSettings");
    expect(posted.enabledPlugins).toEqual({ "sdd@builtin": true });
    // 归属键：请求所用 workdir 恒回带（webview 过期即弃依据）
    expect(posted.workdir).toBe("/ws/root");
    // Response goes to the settings panel, never the chat webviews
    expect(context.postMessage).not.toHaveBeenCalled();
  });

  // 设置页插件市场视图（spec 插件市场场景 5/2/9/12）：打开视图触发一次只拉检出的
  // 后台刷新，完成后把两份最新列表带回 refreshed 标记推给设置面板（webview 据此
  // 收起「检查更新中」）；刷新失败静默记日志、不弹错误提示。
  test("refreshMarketplaces refreshes checkouts then re-posts both lists with the refreshed flag", async () => {
    const pluginService = {
      refreshMarketplaces: vi.fn().mockResolvedValue(undefined),
      listPlugins: vi.fn().mockResolvedValue([{ id: "demo@mkt" }]),
      listMarketplaces: vi.fn().mockResolvedValue([{ name: "mkt" }]),
      // 列表回包带锚点工程（spec ecosystem/plugin A-018）
      getWorkdir: vi.fn().mockReturnValue("/ws/root"),
    };
    const context: MessageHandlerContext = {
      getChatSession: vi.fn().mockReturnValue(createMockSession()),
      postMessage: vi.fn(),
      initializeAgent: vi.fn(),
      listSessions: vi.fn(),
      updateAllSessionsConfig: vi.fn(),
      getVersion: vi.fn().mockReturnValue("1.2.3"),
      openPlanPreview: vi.fn(),
      openSettings: vi.fn(),
      postSettingsMessage: vi.fn(),
      closeSettings: vi.fn(),
    };
    const handler = new MessageHandler(
      {} as unknown as ConfigurationService,
      {} as unknown as FileService,
      {} as unknown as SessionService,
      pluginService as unknown as PluginService,
      {} as unknown as StdioClient,
      context,
    );

    await handler.handleSettingsMessage({ command: "refreshMarketplaces" });

    expect(pluginService.refreshMarketplaces).toHaveBeenCalled();
    expect(context.postSettingsMessage).toHaveBeenCalledWith({
      command: "listPluginsResponse",
      plugins: [{ id: "demo@mkt" }],
      refreshed: true,
      anchorWorkdir: "/ws/root",
    });
    expect(context.postSettingsMessage).toHaveBeenCalledWith({
      command: "listMarketplacesResponse",
      marketplaces: [{ name: "mkt" }],
      refreshed: true,
    });
  });

  test("refreshMarketplaces failure stays silent but still re-posts the current lists", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const pluginService = {
      refreshMarketplaces: vi.fn().mockRejectedValue(new Error("network down")),
      listPlugins: vi.fn().mockResolvedValue([]),
      listMarketplaces: vi.fn().mockResolvedValue([]),
      getWorkdir: vi.fn().mockReturnValue("/ws/root"),
    };
    const context: MessageHandlerContext = {
      getChatSession: vi.fn().mockReturnValue(createMockSession()),
      postMessage: vi.fn(),
      initializeAgent: vi.fn(),
      listSessions: vi.fn(),
      updateAllSessionsConfig: vi.fn(),
      getVersion: vi.fn().mockReturnValue("1.2.3"),
      openPlanPreview: vi.fn(),
      openSettings: vi.fn(),
      postSettingsMessage: vi.fn(),
      closeSettings: vi.fn(),
    };
    const handler = new MessageHandler(
      {} as unknown as ConfigurationService,
      {} as unknown as FileService,
      {} as unknown as SessionService,
      pluginService as unknown as PluginService,
      {} as unknown as StdioClient,
      context,
    );

    try {
      await handler.handleSettingsMessage({ command: "refreshMarketplaces" });
    } finally {
      consoleError.mockRestore();
    }

    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    expect(context.postSettingsMessage).toHaveBeenCalledWith({
      command: "listPluginsResponse",
      plugins: [],
      refreshed: true,
      anchorWorkdir: "/ws/root",
    });
    expect(context.postSettingsMessage).toHaveBeenCalledWith({
      command: "listMarketplacesResponse",
      marketplaces: [],
      refreshed: true,
    });
  });

  // 插件市场操作成功提示（spec plugin「插件市场操作提示」2026-09-16 原型 + 需求
  // 文档口径）：三端文案逐字一致，这里锁 VSCE 侧的原生信息通知。
  describe("plugin marketplace success prompts", () => {
    /** 设置页路由 + 一份可控的 PluginService，免去每个用例重写 handler 装配。 */
    function settingsHandler(pluginService: Record<string, unknown>) {
      const context: MessageHandlerContext = {
        getChatSession: vi.fn().mockReturnValue(createMockSession()),
        postMessage: vi.fn(),
        initializeAgent: vi.fn(),
        listSessions: vi.fn(),
        updateAllSessionsConfig: vi.fn(),
        getVersion: vi.fn().mockReturnValue("1.2.3"),
        openPlanPreview: vi.fn(),
        openSettings: vi.fn(),
        postSettingsMessage: vi.fn(),
        closeSettings: vi.fn(),
      };
      const handler = new MessageHandler(
        {} as unknown as ConfigurationService,
        {} as unknown as FileService,
        {} as unknown as SessionService,
        pluginService as unknown as PluginService,
        {} as unknown as StdioClient,
        context,
      );
      return handler;
    }

    test("installPlugin reports the plugin name and the chosen scope", async () => {
      const handler = settingsHandler({
        installPlugin: vi
          .fn()
          .mockResolvedValue({ name: "demo", version: "1.0.0" }),
        listPlugins: vi.fn().mockResolvedValue([]),
      });
      await handler.handleSettingsMessage({
        command: "installPlugin",
        pluginId: "demo@mkt",
        scope: "project",
      });
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        "已安装「demo」（作用域：project）",
      );
    });

    test("enablePlugin/disablePlugin forward the row's scope and only hint the pending reload", async () => {
      // spec plugin A-025：开关只写当前作用域那一层的 enabledPlugins，成功后刷新列表，
      // 且**没有**结果文案（原型未定义启停文案，桌面端同口径）——只给一次待应用提示。
      const enablePlugin = vi.fn().mockResolvedValue(undefined);
      const disablePlugin = vi.fn().mockResolvedValue(undefined);
      const listPlugins = vi.fn().mockResolvedValue([]);
      const handler = settingsHandler({
        enablePlugin,
        disablePlugin,
        listPlugins,
      });

      await handler.handleSettingsMessage({
        command: "disablePlugin",
        pluginId: "demo@mkt",
        scope: "local",
      });
      expect(disablePlugin).toHaveBeenCalledWith("demo@mkt", "local");
      expect(listPlugins).toHaveBeenCalled();
      expect(vscode.window.showInformationMessage).not.toHaveBeenCalledWith(
        "已停用「demo」",
      );

      await handler.handleSettingsMessage({
        command: "enablePlugin",
        pluginId: "demo@mkt",
        scope: "local",
      });
      expect(enablePlugin).toHaveBeenCalledWith("demo@mkt", "local");
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        PLUGIN_CHANGE_PENDING_MESSAGE,
      );
    });

    test("uninstallPlugin reports the plugin name taken from the plugin id", async () => {
      const handler = settingsHandler({
        uninstallPlugin: vi.fn().mockResolvedValue(undefined),
        listPlugins: vi.fn().mockResolvedValue([]),
      });
      await handler.handleSettingsMessage({
        command: "uninstallPlugin",
        pluginId: "demo@mkt",
      });
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        "已卸载「demo」",
      );
    });

    test("uninstallPlugin forwards the scope picked in the dialog", async () => {
      // spec plugin A-015：卸载作用于弹窗里选中的作用域
      const uninstall = vi.fn().mockResolvedValue(undefined);
      const handler = settingsHandler({
        uninstallPlugin: uninstall,
        listPlugins: vi.fn().mockResolvedValue([]),
      });
      await handler.handleSettingsMessage({
        command: "uninstallPlugin",
        pluginId: "demo@mkt",
        scope: "local",
      });
      expect(uninstall).toHaveBeenCalledWith("demo@mkt", "local");
    });

    test("updatePlugin reports the version returned by the SDK", async () => {
      const handler = settingsHandler({
        updatePlugin: vi
          .fn()
          .mockResolvedValue({ name: "demo", version: "1.2.0" }),
        listPlugins: vi.fn().mockResolvedValue([]),
      });
      await handler.handleSettingsMessage({
        command: "updatePlugin",
        pluginId: "demo@mkt",
      });
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        "已更新「demo」至 v1.2.0",
      );
    });

    test("setPluginScope reports the target scope", async () => {
      const handler = settingsHandler({
        setPluginScope: vi.fn().mockResolvedValue("local"),
        listPlugins: vi.fn().mockResolvedValue([]),
      });
      await handler.handleSettingsMessage({
        command: "setPluginScope",
        pluginId: "demo@mkt",
        scope: "local",
      });
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        "已更新「demo」的作用域：local",
      );
    });

    test("plugin enable/disable reports no result toast but still emits the pending hint", async () => {
      const handler = settingsHandler({
        setBuiltinPluginEnabled: vi
          .fn()
          .mockResolvedValue({ enabledPlugins: { "sdd@builtin": true } }),
        getWorkdir: vi.fn().mockReturnValue("/ws/root"),
      });
      await handler.handleSettingsMessage({
        command: "setBuiltinPluginEnabled",
        pluginId: "sdd@builtin",
        enabled: true,
        scope: "project",
      });
      // 原型没给启用/禁用定义结果文案，但它是插件变更 ⇒ 必须给「待应用」提示
      // （spec plugin「插件变更的就地重载」场景 1）。
      expect(vscode.window.showInformationMessage).toHaveBeenCalledTimes(1);
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        "插件已变更。运行 /reload-plugins 使其生效。",
      );
    });

    test("addMarketplace reports the marketplace name returned by the SDK", async () => {
      const handler = settingsHandler({
        addMarketplace: vi.fn().mockResolvedValue({ name: "团队市场" }),
        listMarketplaces: vi.fn().mockResolvedValue([]),
        listPlugins: vi.fn().mockResolvedValue([]),
      });
      await handler.handleSettingsMessage({
        command: "addMarketplace",
        input: "owner/repo",
      });
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        "已添加市场「团队市场」",
      );
    });

    test("removeMarketplace reports the removed marketplace name", async () => {
      const handler = settingsHandler({
        removeMarketplace: vi.fn().mockResolvedValue(undefined),
        listMarketplaces: vi.fn().mockResolvedValue([]),
        listPlugins: vi.fn().mockResolvedValue([]),
      });
      await handler.handleSettingsMessage({
        command: "removeMarketplace",
        name: "团队市场",
      });
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        "已移除市场「团队市场」",
      );
    });

    test("updateMarketplace reports the market name and the upgraded count", async () => {
      const handler = settingsHandler({
        updateMarketplace: vi.fn().mockResolvedValue({ updated: 3 }),
        listMarketplaces: vi.fn().mockResolvedValue([]),
        listPlugins: vi.fn().mockResolvedValue([]),
      });
      await handler.handleSettingsMessage({
        command: "updateMarketplace",
        name: "团队市场",
      });
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        "「团队市场」已更新 3 个插件",
      );
    });

    test("updateMarketplace with nothing to upgrade reports 已是最新", async () => {
      const handler = settingsHandler({
        updateMarketplace: vi.fn().mockResolvedValue({ updated: 0 }),
        listMarketplaces: vi.fn().mockResolvedValue([]),
        listPlugins: vi.fn().mockResolvedValue([]),
      });
      await handler.handleSettingsMessage({
        command: "updateMarketplace",
        name: "团队市场",
      });
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        "「团队市场」已是最新",
      );
    });

    test("failures still report the reason and never a success prompt", async () => {
      const consoleError = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const handler = settingsHandler({
        addMarketplace: vi
          .fn()
          .mockRejectedValue(new Error("marketplace down")),
        listMarketplaces: vi.fn().mockResolvedValue([]),
        listPlugins: vi.fn().mockResolvedValue([]),
      });
      try {
        await handler.handleSettingsMessage({
          command: "addMarketplace",
          input: "owner/repo",
        });
      } finally {
        consoleError.mockRestore();
      }
      expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
      expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining("添加市场失败"),
      );
    });
  });

  test("setBuiltinPluginEnabled from the settings panel reloads config, recreates agents and replies to the settings panel", async () => {
    const configService = {
      loadConfiguration: vi.fn(),
      saveConfiguration: vi.fn(),
    };
    const pluginService = {
      setBuiltinPluginEnabled: vi
        .fn()
        .mockResolvedValue({ enabledPlugins: { "sdd@builtin": true } }),
      getWorkdir: vi.fn().mockReturnValue("/ws/root"),
    };
    const context: MessageHandlerContext = {
      getChatSession: vi.fn().mockReturnValue(createMockSession()),
      postMessage: vi.fn(),
      initializeAgent: vi.fn(),
      listSessions: vi.fn(),
      updateAllSessionsConfig: vi.fn(),
      getVersion: vi.fn().mockReturnValue("1.2.3"),
      openPlanPreview: vi.fn(),
      openSettings: vi.fn(),
      postSettingsMessage: vi.fn(),
      closeSettings: vi.fn(),
    };
    const handler = new MessageHandler(
      configService as unknown as ConfigurationService,
      {} as unknown as FileService,
      {} as unknown as SessionService,
      pluginService as unknown as PluginService,
      {} as unknown as StdioClient,
      context,
    );

    await handler.handleSettingsMessage({
      command: "setBuiltinPluginEnabled",
      pluginId: "sdd@builtin",
      enabled: true,
      scope: "project",
    });

    expect(pluginService.setBuiltinPluginEnabled).toHaveBeenCalledWith(
      "sdd@builtin",
      true,
      "project",
    );
    // 插件变更不重建任何会话：只提示一次，由 /reload-plugins 就地生效
    // （spec plugin「插件变更的就地重载」场景 1–2）。
    expect(configService.loadConfiguration).not.toHaveBeenCalled();
    expect(context.updateAllSessionsConfig).not.toHaveBeenCalled();
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      "插件已变更。运行 /reload-plugins 使其生效。",
    );
    const posted = (context.postSettingsMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][0] as {
      command: string;
      enabledPlugins: Record<string, boolean>;
      workdir?: string;
    };
    expect(posted.command).toBe("projectSettings");
    expect(posted.enabledPlugins).toEqual({ "sdd@builtin": true });
    // 归属键：请求所用 workdir 恒回带（webview 过期即弃依据）
    expect(posted.workdir).toBe("/ws/root");
    expect(context.postMessage).not.toHaveBeenCalled();
  });

  test("closeSettings closes the settings panel", async () => {
    const session = createReadySession();
    const { handler, context } = createReadyHandler(session);

    await handler.handleSettingsMessage({ command: "closeSettings" });

    expect(context.closeSettings).toHaveBeenCalled();
  });

  // 设置页删除操作的成功/失败结果经宿主原生通知提示（spec「设置页反馈语义」）
  test("deleteSkill shows an info toast on success and refreshes the skill list", async () => {
    const session = {
      deleteSkill: vi.fn().mockResolvedValue(true),
      getSkillMetadata: vi.fn().mockResolvedValue([]),
    } as unknown as ChatSession;
    const { handler, context } = createHandler(session);

    await handler.handleSettingsMessage({
      command: "deleteSkill",
      name: "my-skill",
    });

    expect(session.deleteSkill).toHaveBeenCalledWith("my-skill");
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      "已删除技能「my-skill」",
    );
    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    const posted = (context.postSettingsMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][0] as { command: string };
    expect(posted.command).toBe("skillMetadataResponse");
  });

  test("deleteSkill shows an error toast when the agent is missing or the skill is not found", async () => {
    const session = {
      deleteSkill: vi.fn().mockResolvedValue(false),
      getSkillMetadata: vi.fn().mockResolvedValue([]),
    } as unknown as ChatSession;
    const { handler } = createHandler(session);

    await handler.handleSettingsMessage({
      command: "deleteSkill",
      name: "ghost",
    });

    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      "删除技能失败: 未找到技能「ghost」或智能体未初始化",
    );
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
  });

  test("deleteSubagent shows an info toast on success", async () => {
    const session = {
      deleteSubagent: vi.fn().mockResolvedValue(true),
      getSubagentConfigurations: vi.fn().mockResolvedValue([]),
    } as unknown as ChatSession;
    const { handler } = createHandler(session);

    await handler.handleSettingsMessage({
      command: "deleteSubagent",
      name: "expert",
    });

    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      "已删除子代理「expert」",
    );
  });

  test("deleteHook shows an info toast on success and refreshes the hooks list", async () => {
    const session = {
      agent: {},
      deleteHook: vi.fn().mockResolvedValue(undefined),
      getHooksByScope: vi.fn().mockResolvedValue({
        hooks: {},
        configPath: "/home/u/.wave/settings.json",
      }),
    } as unknown as ChatSession;
    const { handler, context } = createHandler(session);

    await handler.handleSettingsMessage({
      command: "deleteHook",
      scope: "user",
      hookName: "PostToolUse",
    });

    expect(session.deleteHook).toHaveBeenCalledWith("user", "PostToolUse");
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      "已删除钩子「PostToolUse」",
    );
    const posted = (context.postSettingsMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][0] as {
      command: string;
      scope: string;
      configPath: string | null;
    };
    expect(posted.command).toBe("hooksResponse");
    expect(posted.scope).toBe("user");
    // 设置页「编辑」用它发 openFile → 必须是 host 解析的绝对路径（插件端无法展开 `~`）
    expect(posted.configPath).toBe("/home/u/.wave/settings.json");
  });

  test("getHooksByScope replies with the session-resolved absolute configPath", async () => {
    const session = {
      agent: {},
      getHooksByScope: vi.fn().mockResolvedValue({
        hooks: { PreToolUse: [] },
        configPath: "/home/u/.wave/settings.json",
      }),
    } as unknown as ChatSession;
    const { handler, context } = createHandler(session);

    await handler.handleSettingsMessage({
      command: "getHooksByScope",
      scope: "user",
    });

    expect(session.getHooksByScope).toHaveBeenCalledWith("user");
    expect(
      (context.postSettingsMessage as ReturnType<typeof vi.fn>).mock
        .calls[0][0],
    ).toMatchObject({
      command: "hooksResponse",
      scope: "user",
      hooks: { PreToolUse: [] },
      configPath: "/home/u/.wave/settings.json",
    });
  });

  test("deleteHook shows an error toast without a live agent", async () => {
    const session = {
      deleteHook: vi.fn(),
      getHooksByScope: vi.fn(),
    } as unknown as ChatSession; // no `agent` — write operations need one
    const { handler } = createHandler(session);

    await handler.handleSettingsMessage({
      command: "deleteHook",
      scope: "user",
      hookName: "PostToolUse",
    });

    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      "删除钩子失败: 智能体未初始化",
    );
    expect(session.deleteHook).not.toHaveBeenCalled();
  });

  test("removeMcpServer shows an info toast on success and refreshes the MCP list", async () => {
    const session = {
      removeMcpServer: vi.fn().mockResolvedValue(true),
      getMcpServers: vi.fn().mockResolvedValue([]),
    } as unknown as ChatSession;
    const { handler, context } = createHandler(session);

    await handler.handleSettingsMessage({
      command: "removeMcpServer",
      scope: "user",
      serverName: "redis",
    });

    expect(session.removeMcpServer).toHaveBeenCalledWith("user", "redis");
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      "已移除 MCP 服务器「redis」",
    );
    const posted = (context.postSettingsMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][0] as { command: string };
    expect(posted.command).toBe("mcpServersResponse");
  });

  test("removeMcpServer shows an error toast when the agent is missing or the server is not found", async () => {
    const session = {
      removeMcpServer: vi.fn().mockResolvedValue(false),
      getMcpServers: vi.fn().mockResolvedValue([]),
    } as unknown as ChatSession;
    const { handler } = createHandler(session);

    await handler.handleSettingsMessage({
      command: "removeMcpServer",
      scope: "project",
      serverName: "ghost",
    });

    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      "移除 MCP 服务器失败: 未找到服务器「ghost」或智能体未初始化",
    );
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
  });

  // 保存「失败」半边此前无覆盖：saveConfiguration 抛错时必须给用户可见反馈，
  // 且要把 configurationError 回发给设置页（而非静默停在内联提示状态）。
  test("updateConfiguration failure names the key and carries no action", async () => {
    const session = createReadySession();
    const { handler, context, configService } = createReadyHandler(session);
    configService.saveConfiguration.mockRejectedValue(new Error("boom"));

    await handler.handleSettingsMessage({
      command: "updateConfiguration",
      configurationData: { language: "en-US" },
    });

    // 具名（哪一项没写进去），但**不带 action**：失败原因是权限/磁盘/远端连接，
    // 打开 settings.json 帮不上忙（2026-11-04 拍板）。
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      "设置未写入「AI 回复语言」：boom",
    );
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    const commands = (
      context.postSettingsMessage as ReturnType<typeof vi.fn>
    ).mock.calls.map((call) => (call[0] as { command: string }).command);
    expect(commands).toEqual(["configurationError"]);
  });

  // 删除「抛错」分支（catch）此前无覆盖：只有返回值 false 的路径被断言过。
  test("deleteSkill failure thrown by the session surfaces an error toast", async () => {
    const session = {
      deleteSkill: vi.fn().mockRejectedValue(new Error("boom")),
    } as unknown as ChatSession;
    const { handler, context } = createHandler(session);

    await handler.handleSettingsMessage({
      command: "deleteSkill",
      name: "my-skill",
    });

    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      "删除技能失败: Error: boom",
    );
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    expect(context.postSettingsMessage).not.toHaveBeenCalled();
  });

  test("deleteSubagent failure thrown by the session surfaces an error toast", async () => {
    const session = {
      deleteSubagent: vi.fn().mockRejectedValue(new Error("boom")),
    } as unknown as ChatSession;
    const { handler } = createHandler(session);

    await handler.handleSettingsMessage({
      command: "deleteSubagent",
      name: "expert",
    });

    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      "删除子代理失败: Error: boom",
    );
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
  });

  test("removeMcpServer failure thrown by the session surfaces an error toast", async () => {
    const session = {
      removeMcpServer: vi.fn().mockRejectedValue(new Error("boom")),
    } as unknown as ChatSession;
    const { handler } = createHandler(session);

    await handler.handleSettingsMessage({
      command: "removeMcpServer",
      scope: "user",
      serverName: "redis",
    });

    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      "移除 MCP 服务器失败: Error: boom",
    );
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
  });
});

// Chat 路由的删除/保存反馈与 settings 路由同语义（#2086 式双 switch 漂移防线）
describe("MessageHandler chat-route deletion toasts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("deleteSkill shows an info toast on success", async () => {
    const session = {
      deleteSkill: vi.fn().mockResolvedValue(true),
    } as unknown as ChatSession;
    const { handler } = createHandler(session);

    await handler.handleMessage(
      { command: "deleteSkill", name: "my-skill" },
      "tab",
    );

    expect(session.deleteSkill).toHaveBeenCalledWith("my-skill");
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      "已删除技能「my-skill」",
    );
    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
  });

  test("deleteSkill shows an error toast when the skill is not found", async () => {
    const session = {
      deleteSkill: vi.fn().mockResolvedValue(false),
    } as unknown as ChatSession;
    const { handler } = createHandler(session);

    await handler.handleMessage(
      { command: "deleteSkill", name: "ghost" },
      "tab",
    );

    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      "删除技能失败: 未找到技能「ghost」或智能体未初始化",
    );
  });

  test("deleteSubagent shows an info toast on success", async () => {
    const session = {
      deleteSubagent: vi.fn().mockResolvedValue(true),
    } as unknown as ChatSession;
    const { handler } = createHandler(session);

    await handler.handleMessage(
      { command: "deleteSubagent", name: "expert" },
      "sidebar",
    );

    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      "已删除子代理「expert」",
    );
  });

  test("removeMcpServer shows an info toast on success", async () => {
    const session = {
      removeMcpServer: vi.fn().mockResolvedValue(true),
    } as unknown as ChatSession;
    const { handler } = createHandler(session);

    await handler.handleMessage(
      { command: "removeMcpServer", scope: "user", serverName: "redis" },
      "tab",
    );

    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      "已移除 MCP 服务器「redis」",
    );
  });

  test("deleteHook shows an info toast on success and posts the refreshed hooks list", async () => {
    const session = {
      agent: {},
      deleteHook: vi.fn().mockResolvedValue(undefined),
      getHooksByScope: vi.fn().mockResolvedValue({
        hooks: {},
        configPath: null,
      }),
    } as unknown as ChatSession;
    const { handler, context } = createHandler(session);

    await handler.handleMessage(
      { command: "deleteHook", scope: "user", hookName: "PostToolUse" },
      "tab",
    );

    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      "已删除钩子「PostToolUse」",
    );
    const posted = (context.postMessage as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as { command: string; scope: string };
    expect(posted.command).toBe("hooksResponse");
    expect(posted.scope).toBe("user");
  });

  test("deleteHook shows an error toast without a live agent", async () => {
    const session = {
      deleteHook: vi.fn(),
    } as unknown as ChatSession; // no `agent` — write operations need one
    const { handler } = createHandler(session);

    await handler.handleMessage(
      { command: "deleteHook", scope: "user", hookName: "PostToolUse" },
      "tab",
    );

    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      "删除钩子失败: 智能体未初始化",
    );
    expect(session.deleteHook).not.toHaveBeenCalled();
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
  });

  test("deleteSubagent shows an error toast when the subagent is not found", async () => {
    const session = {
      deleteSubagent: vi.fn().mockResolvedValue(false),
    } as unknown as ChatSession;
    const { handler } = createHandler(session);

    await handler.handleMessage(
      { command: "deleteSubagent", name: "ghost" },
      "tab",
    );

    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      "删除子代理失败: 未找到子代理「ghost」或智能体未初始化",
    );
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
  });

  test("removeMcpServer shows an error toast when the server is not found", async () => {
    const session = {
      removeMcpServer: vi.fn().mockResolvedValue(false),
    } as unknown as ChatSession;
    const { handler } = createHandler(session);

    await handler.handleMessage(
      { command: "removeMcpServer", scope: "project", serverName: "ghost" },
      "tab",
    );

    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      "移除 MCP 服务器失败: 未找到服务器「ghost」或智能体未初始化",
    );
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
  });

  test("deleteSkill failure thrown by the session surfaces an error toast", async () => {
    const session = {
      deleteSkill: vi.fn().mockRejectedValue(new Error("boom")),
    } as unknown as ChatSession;
    const { handler } = createHandler(session);

    await handler.handleMessage(
      { command: "deleteSkill", name: "my-skill" },
      "tab",
    );

    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      "删除技能失败: Error: boom",
    );
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
  });
});

describe("MessageHandler chat-route configuration toasts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("updateConfiguration stays silent on success and nudges the chat webview", async () => {
    const session = createReadySession();
    const { handler, context, configService } = createReadyHandler(session);

    await handler.handleMessage(
      {
        command: "updateConfiguration",
        configurationData: { language: "en-US" },
      },
      "tab",
    );

    expect(configService.saveConfiguration).toHaveBeenCalledWith({
      language: "en-US",
    });
    // PR-2：用户偏好写用户级 settings.json 由 SDK 实时重载生效，保存**不重建会话**
    // （spec core/agent-config.md「配置变更不再需要重建会话」场景 1–2）——插件变更
    // 同样不再重建（等用户敲 /reload-plugins，见 plugin.md「插件变更的就地重载」）。
    expect(context.updateAllSessionsConfig).not.toHaveBeenCalled();
    // 成功静默（spec「设置页反馈语义」）：控件的新状态本身就是回执。
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    const commands = (
      context.postMessage as ReturnType<typeof vi.fn>
    ).mock.calls.map((call) => (call[0] as { command: string }).command);
    expect(commands).toEqual([
      "configurationUpdated",
      "focusInput",
      "scrollToBottom",
      // chat 路由保存后顺带重读配置（handleGetConfiguration），与 settings 路由
      // 回发 configurationResponse 的语义对齐
      "configurationResponse",
    ]);
  });

  test("updateConfiguration save failure names the key and posts configurationError", async () => {
    const session = createReadySession();
    const { handler, context, configService } = createReadyHandler(session);
    configService.saveConfiguration.mockRejectedValue(new Error("boom"));

    await handler.handleMessage(
      {
        command: "updateConfiguration",
        configurationData: { language: "en-US" },
      },
      "sidebar",
    );

    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      "设置未写入「AI 回复语言」：boom",
    );
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    const errors = sentPosts(context)("configurationError");
    expect(errors).toHaveLength(1);
    expect(errors[0].error).toContain("boom");
  });
});

// ---------------------------------------------------------------------------
// 会话重命名（spec ui/session-management.md「会话自定义标题（重命名）」）
// ---------------------------------------------------------------------------

describe("MessageHandler renameSession", () => {
  /** Ready session bound to `sessionId` with a renameSession-capable agent. */
  function createRenamableSession(sessionId = "sess-1") {
    const session = createReadySession();
    Object.assign(session, { sessionId });
    Object.assign(session.agent as object, {
      sessionId,
      sessionCwd: "/work/a",
      renameSession: vi.fn(async () => undefined),
    });
    return session;
  }

  /** The most recent sessionRenamed reply (no Array#at in this tsconfig lib). */
  const lastRenamed = (context: MessageHandlerContext) => {
    const replies = sentPosts(context)("sessionRenamed");
    return replies[replies.length - 1];
  };

  const renameCalls = (session: ChatSession) =>
    (session.agent as unknown as { renameSession: ReturnType<typeof vi.fn> })
      .renameSession;

  test("writes the title through the agent, pushes the new title and replies ok", async () => {
    const session = createRenamableSession();
    const { handler, context } = createReadyHandler(session);

    await handler.handleMessage(
      {
        command: "renameSession",
        sessionId: "sess-1",
        title: "  我的标题  ",
        requestId: "r1",
      },
      "tab",
    );

    expect(renameCalls(session)).toHaveBeenCalledWith("我的标题");
    const pushed = sentPosts(context)("updateCurrentSession");
    expect(pushed).toHaveLength(1);
    expect(pushed[0].session).toMatchObject({
      id: "sess-1",
      customTitle: "我的标题",
      workdir: "/work/a",
    });
    // 列表刷新（侧边栏「历史对话」列表读的是列表接口）。
    expect(context.listSessions).toHaveBeenCalled();
    expect(lastRenamed(context)).toMatchObject({
      requestId: "r1",
      sessionId: "sess-1",
      title: "我的标题",
      ok: true,
    });
  });

  test("replies ok:false for a blank title without writing", async () => {
    const session = createRenamableSession();
    const { handler, context } = createReadyHandler(session);

    await handler.handleMessage(
      {
        command: "renameSession",
        sessionId: "sess-1",
        title: "  ",
        requestId: "r2",
      },
      "tab",
    );

    expect(renameCalls(session)).not.toHaveBeenCalled();
    expect(sentPosts(context)("updateCurrentSession")).toHaveLength(0);
    expect(lastRenamed(context)).toMatchObject({
      requestId: "r2",
      ok: false,
    });
  });

  test("refuses to rename when the session switched mid-flight", async () => {
    const session = createRenamableSession("other-session");
    const { handler, context } = createReadyHandler(session);

    await handler.handleMessage(
      {
        command: "renameSession",
        sessionId: "sess-1",
        title: "改名",
        requestId: "r3",
      },
      "tab",
    );

    // 宁可失败也不改名到别的会话，且必须回一个与请求配对的失败回复。
    expect(renameCalls(session)).not.toHaveBeenCalled();
    const reply = lastRenamed(context);
    expect(reply).toMatchObject({
      requestId: "r3",
      sessionId: "sess-1",
      ok: false,
    });
    expect(reply?.error).toBeTruthy();
  });

  test("replies ok:false and pushes nothing when the write fails", async () => {
    const session = createRenamableSession();
    renameCalls(session).mockRejectedValue(new Error("EACCES"));
    const { handler, context } = createReadyHandler(session);

    await handler.handleMessage(
      {
        command: "renameSession",
        sessionId: "sess-1",
        title: "写不进去",
        requestId: "r4",
      },
      "tab",
    );

    expect(sentPosts(context)("updateCurrentSession")).toHaveLength(0);
    const reply = lastRenamed(context);
    expect(reply).toMatchObject({ requestId: "r4", ok: false });
    expect(reply?.error).toContain("EACCES");
  });
});

// ── /remote-control（手机接管本机会话）────────────────────────────
//
// 弹窗问的是**本窗口自己的** `wave --stdio` 子进程（会话在哪个进程里，就由
// 哪个进程连 relay），宿主只做转发：命令 → agent 的 remoteControl* 方法 →
// `remoteControlResponse`（带请求方 requestId）。
describe("remoteControl（/remote-control 弹窗）", () => {
  function sessionWithAgent(agent: Record<string, unknown>): ChatSession {
    const session = createMockSession();
    (session as unknown as { agent: unknown }).agent = agent;
    return session;
  }

  function lastRemoteReply(context: { postMessage: unknown }) {
    const replies = sentPosts(context)("remoteControlResponse");
    return replies[replies.length - 1];
  }

  test("status forwards this window's child snapshot under the requestId", async () => {
    const snapshot = {
      state: "online",
      url: "wss://relay/h1",
      pageUrl: "https://relay.example/remote/?host=h1",
    };
    const agent = { remoteControlStatus: vi.fn(async () => snapshot) };
    const { handler, context } = createHandler(sessionWithAgent(agent));

    await handler.handleMessage(
      { command: "remoteControl", action: "status", requestId: "rc1" },
      "tab",
    );

    expect(agent.remoteControlStatus).toHaveBeenCalledTimes(1);
    expect(lastRemoteReply(context)).toEqual({
      command: "remoteControlResponse",
      requestId: "rc1",
      snapshot,
    });
  });

  test("connect and disconnect call the matching RPC and return its snapshot", async () => {
    const agent = {
      remoteControlStatus: vi.fn(async () => ({ state: "off" })),
      remoteControlConnect: vi.fn(async () => ({ state: "connecting" })),
      remoteControlDisconnect: vi.fn(async () => ({ state: "off" })),
    };
    const { handler, context } = createHandler(sessionWithAgent(agent));

    await handler.handleMessage(
      {
        command: "remoteControl",
        action: "connect",
        name: "笔记本",
        requestId: "rc2",
      },
      "tab",
    );
    await handler.handleMessage(
      { command: "remoteControl", action: "disconnect", requestId: "rc3" },
      "tab",
    );

    expect(agent.remoteControlConnect).toHaveBeenCalledWith("笔记本");
    expect(agent.remoteControlDisconnect).toHaveBeenCalledTimes(1);
    expect(lastRemoteReply(context)).toMatchObject({
      requestId: "rc3",
      snapshot: { state: "off" },
    });
  });

  test("an RPC failure is reported as error, never as a fabricated snapshot", async () => {
    // 子进程根本没开远程控制时 bridge 直接抛错（带 enableRemoteControl 提示）：
    // 报成 `error` 字段，弹窗照登原文 —— 不能伪造成 `state: "error"` 快照，
    // 那会把「这台进程没有 relay 链路」混同于「relay 连不上」。
    const agent = {
      remoteControlStatus: vi.fn(async () => {
        throw new Error(
          "Remote control is not enabled on this process (set enableRemoteControl: true).",
        );
      }),
    };
    const { handler, context } = createHandler(sessionWithAgent(agent));

    await handler.handleMessage(
      { command: "remoteControl", action: "status", requestId: "rc4" },
      "tab",
    );

    const reply = lastRemoteReply(context);
    expect(reply).toMatchObject({ requestId: "rc4" });
    expect(reply?.snapshot).toBeUndefined();
    expect(reply?.error).toContain("enableRemoteControl");
  });

  test("a session without an agent yet reports that instead of throwing", async () => {
    const { handler, context } = createHandler(createMockSession());

    await handler.handleMessage(
      { command: "remoteControl", action: "status", requestId: "rc5" },
      "tab",
    );

    const reply = lastRemoteReply(context);
    expect(reply?.snapshot).toBeUndefined();
    expect(reply?.error).toBeTruthy();
  });

  test("requestSlashCommands offers /remote-control in the system command list", async () => {
    const session = createMockSession();

    const { handler, context } = createHandler(session);
    await handler.handleMessage(
      { command: "requestSlashCommands", filterText: "" },
      "tab",
    );

    const posted = sentPosts(context)(
      "slashCommandsResponse",
    )[0] as unknown as {
      commands: Array<{ id: string; name: string }>;
    };
    expect(
      posted.commands.find((c) => c.id === "remote-control"),
    ).toMatchObject({ name: "remote-control" });
  });
});

describe("MessageHandler @ suggestions", () => {
  test("lists this session's subagents ahead of the file suggestions", async () => {
    // `@` 下拉只有一个列表：子代理条目排在文件建议前面（spec
    // multi-agent/subagent.md「显式子代理调用」）。宿主只报「有哪些子代理」，
    // 名字/描述的过滤留给 webview。
    const session = createReadySession() as ChatSession & {
      getSubagentConfigurations: ReturnType<typeof vi.fn>;
    };
    session.getSubagentConfigurations = vi
      .fn()
      .mockResolvedValue([{ name: "Explore", description: "只读探索代码库" }]);
    const { handler, context } = createReadyHandler(session, {
      findWorkspaceFiles: vi.fn().mockResolvedValue([
        {
          path: "/tmp/src/app.ts",
          relativePath: "src/app.ts",
          name: "app.ts",
          extension: "ts",
          icon: "codicon-file",
          isDirectory: false,
        },
      ]),
    });

    await handler.handleMessage(
      { command: "requestFileSuggestions", filterText: "app", requestId: "f1" },
      "tab",
    );

    const response = sentPosts(context)("fileSuggestionsResponse")[0] as {
      suggestions: Array<Record<string, unknown>>;
    };
    expect(response).toMatchObject({ requestId: "f1", filterText: "app" });
    expect(response.suggestions[0]).toMatchObject({
      // `path` 是占位符——webview 靠 `agentName` 认条目，不猜 path 前缀。
      path: "agent:Explore",
      name: "Explore",
      agentName: "Explore",
      agentDescription: "只读探索代码库",
      icon: "codicon-hubot",
      isDirectory: false,
    });
    expect(response.suggestions[1]).toMatchObject({
      relativePath: "src/app.ts",
      name: "app.ts",
    });
    expect(response.suggestions[1].agentName).toBeUndefined();
  });

  test("keeps file suggestions working when the subagent list cannot be read", async () => {
    // 候选增强不该让整条 `@` 回包失败：读不到子代理就只给文件建议。
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const session = createReadySession() as ChatSession & {
      getSubagentConfigurations: ReturnType<typeof vi.fn>;
    };
    session.getSubagentConfigurations = vi
      .fn()
      .mockRejectedValue(new Error("no agent"));
    const { handler, context } = createReadyHandler(session, {
      findWorkspaceFiles: vi
        .fn()
        .mockResolvedValue([{ path: "/tmp/src/app.ts", name: "app.ts" }]),
    });

    await handler.handleMessage(
      { command: "requestFileSuggestions", filterText: "app", requestId: "f1" },
      "tab",
    );

    const response = sentPosts(context)("fileSuggestionsResponse")[0] as {
      suggestions: Array<Record<string, unknown>>;
    };
    expect(response.suggestions).toHaveLength(1);
    expect(sentPosts(context)("fileSuggestionsError")).toHaveLength(0);
    // 只吞掉这一条：失败仍留在日志里，排查时不至于无声无息。
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(String(consoleError.mock.calls[0][0])).toContain("子代理建议");
    consoleError.mockRestore();
  });
  // spec core/send-user-file-tool.md 用户故事「可执行文件不让打开」：消息层不给入口
  // 是一层，这里打开链的闸门是另一层 —— `vscode.open` 会把 `.exe` 交给系统默认程序，
  // 也就是「运行」。
  test("openFile refuses to launch an executable", async () => {
    const { handler } = createHandler({} as unknown as ChatSession);

    await handler.handleMessage(
      { command: "openFile", path: "/work/a/setup.exe" },
      "tab",
    );

    expect(vscode.workspace.openTextDocument).not.toHaveBeenCalled();
    expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining("出于安全，不打开可执行文件"),
    );
  });

  test("openFile still opens an ordinary file through the editor", async () => {
    const { handler } = createHandler({} as unknown as ChatSession);
    vi.mocked(vscode.workspace.openTextDocument).mockResolvedValue({} as never);
    vi.mocked(vscode.window.showTextDocument).mockResolvedValue({} as never);

    await handler.handleMessage(
      { command: "openFile", path: "/work/a/report.pdf" },
      "tab",
    );

    expect(vscode.workspace.openTextDocument).toHaveBeenCalled();
    expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
  });
});
