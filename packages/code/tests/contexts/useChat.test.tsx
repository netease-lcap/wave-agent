import { render } from "../helpers/inkHarness.js";
import React, { useEffect } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  ChatProvider,
  useChat,
  ChatContextType,
} from "../../src/contexts/useChat.js";
import { Agent, BackgroundShell, Message, Task } from "wave-agent-sdk";
import type { PermissionMode } from "wave-agent-sdk";
import { AppProvider } from "../../src/contexts/useAppConfig.js";
import { useInput } from "ink";

// Mock ink
vi.mock("ink", async () => {
  const actual = await vi.importActual("ink");
  return {
    ...actual,
    useInput: vi.fn(),
    useStdout: vi.fn(() => ({
      stdout: {
        write: (_data: string, callback?: () => void) => {
          callback?.();
        },
      },
    })),
  };
});

// 进程级一次性提示的订阅者：真实实现在 SDK 里由托管配置的 403 / 登录过期 /
// 配置解析失败触发（那些链路在 SDK 的用例里覆盖），这里只验证 useChat 把它变成
// 同一个一次性提示槽。
const hostNotice = vi.hoisted(() => ({
  subscribers: [] as Array<(notice: { kind: string; message: string }) => void>,
}));

// `settings.json` 的持久默认：只在这里变。`/focus` 是会话级覆盖，换会话后要回到
// 它（bug：复位挂在 `/resume` 上，`/clear` 就把开关带进了新会话）。
const preferences = vi.hoisted(() => ({
  viewMode: "default" as "focus" | "default",
}));

// Mock wave-agent-sdk
vi.mock("wave-agent-sdk", async () => {
  const actual = await vi.importActual("wave-agent-sdk");
  return {
    ...actual,
    Agent: {
      create: vi.fn(),
    },
    readUserPreferenceView: vi.fn(() => ({
      values: { viewMode: preferences.viewMode },
      sources: {},
    })),
    onHostNotice: vi.fn(
      (callback: (notice: { kind: string; message: string }) => void) => {
        hostNotice.subscribers.push(callback);
        return () => {
          const index = hostNotice.subscribers.indexOf(callback);
          if (index >= 0) hostNotice.subscribers.splice(index, 1);
        };
      },
    ),
  };
});

// Mock useAppConfig
vi.mock("../../src/contexts/useAppConfig.js", async () => {
  const actual = await vi.importActual("../../src/contexts/useAppConfig.js");
  return {
    ...actual,
    useAppConfig: vi.fn(() => ({
      restoreSessionId: undefined,
      continueLastSession: false,
    })),
  };
});

// Mock logger
vi.mock("../../src/utils/logger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

/**
 * The remote-control sink is faked here (rather than left to the real factory,
 * which reads the user's settings) so the outbound shape can be asserted: the
 * streaming callbacks must reach the relay, because that is what puts this host
 * on the same wire contract — and under the same merge window — as a daemon.
 */
const remote = vi.hoisted(() => ({
  notifications: [] as Array<{ method: string; params: unknown }>,
}));

vi.mock("../../src/remote/remoteControlSink.js", () => ({
  createRemoteControlSinkFactory: () => () => ({
    sendNotification: (method: string, params: unknown) => {
      remote.notifications.push({ method, params });
    },
    getSnapshot: () => ({ state: "off" }),
    connect: () => {},
    disconnect: () => {},
    stop: () => {},
  }),
}));

// Mock usageSummary
vi.mock("../../src/utils/usageSummary.js", () => ({
  displayUsageSummary: vi.fn(),
}));

describe("ChatProvider", () => {
  const mockAgent = {
    sessionId: "test-session",
    messages: [] as Message[],
    /**
     * 压缩之后列表只剩「摘要 + 保留轮次」——就是 `messages` 本身。这个字段留着
     * 只在用例里表达「压缩前的那条旧消息」不再出现。
     */
    displayStream: undefined as Message[] | undefined,
    isLoading: false,
    latestTotalTokens: 0,
    isCommandRunning: false,
    isCompacting: false,
    userInputHistory: [],
    getPermissionMode: vi.fn(() => "default"),
    getMcpServers: vi.fn(() => []),
    getSlashCommands: vi.fn(() => []),
    getHooksByScope: vi.fn(async () => ({})),
    sendMessage: vi.fn(),
    bang: vi.fn(),
    abortMessage: vi.fn(),
    connectMcpServer: vi.fn(),
    disconnectMcpServer: vi.fn(),
    getBackgroundTaskOutput: vi.fn(),
    stopBackgroundTask: vi.fn(),
    hasSlashCommand: vi.fn(),
    truncateHistory: vi.fn(),
    restoreSession: vi.fn(),
    backgroundCurrentTask: vi.fn(),
    destroy: vi.fn(),
    setPermissionMode: vi.fn(),
    askBtw: vi.fn(),
    usages: [],
    sessionFilePath: "test-path",
    getModelConfig: vi.fn(() => ({
      model: "test-model",
      fastModel: "test-fast-model",
    })),
    getConfiguredModels: vi.fn(() => []),
    getGatewayConfig: vi.fn(() => ({ serverUrl: "http://localhost:8080" })),
    getContextWindow: vi.fn(() => 128000),
    getWorkflowRuns: vi.fn(() => []),
    getAdditionalDirectories: vi.fn(() => [] as string[]),
    addAdditionalDirectory: vi.fn(),
    renameSession: vi.fn(),
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    hostNotice.subscribers.length = 0;
    preferences.viewMode = "default";
    // 权限档位是会被改的状态：`setPermissionMode` 之后 `getPermissionMode` 就该
    // 读到新值（与真 agent 一致）。`clearAllMocks` 只清调用记录、不清实现，所以
    // 每个用例都换一对新 mock，别把上一轮的状态带进来。
    const permission = { mode: "default" };
    mockAgent.getPermissionMode = vi.fn(() => permission.mode);
    mockAgent.setPermissionMode = vi.fn(async (mode: PermissionMode) => {
      permission.mode = mode;
    });
    // Reset the shared mock agent's message list and session id — tests mutate
    // them (Object.assign, session switches) and the initial pull at mount
    // reads the current values.
    mockAgent.messages = [];
    mockAgent.displayStream = undefined;
    mockAgent.sessionId = "test-session";
    vi.mocked(Agent.create).mockResolvedValue(mockAgent as unknown as Agent);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Helper component to test the hook
  function TestComponent({
    onHookValue,
  }: {
    onHookValue: (value: ChatContextType) => void;
  }) {
    const hookValue = useChat();
    useEffect(() => {
      onHookValue(hookValue);
    }, [hookValue, onHookValue]);
    return null;
  }

  const renderWithProvider = (
    onHookValue: (value: ChatContextType) => void,
    props = {},
  ) => {
    return render(
      <AppProvider>
        <ChatProvider {...props}>
          <TestComponent onHookValue={onHookValue} />
        </ChatProvider>
      </AppProvider>,
    );
  };

  it("initializes correctly", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
      expect(lastValue?.sessionId).toBe("test-session");
    });
  });

  it("shows the private-deployment license block as a one-off hint", async () => {
    let lastValue: ChatContextType | undefined;
    renderWithProvider((val) => {
      lastValue = val;
    });
    await vi.waitFor(() => {
      expect(hostNotice.subscribers).toHaveLength(1);
    });

    // SDK 给的原文原样显示（spec「私有化未授权时给出一次性提示」场景 1）。
    const message = "产品尚未授权，请联系企业管理员上传 license";
    hostNotice.subscribers.forEach((notify) =>
      notify({ kind: "licenseBlocked", message }),
    );
    await vi.waitFor(() => {
      expect(lastValue?.hint).toBe(message);
    });

    // 一次性：数秒后自行消失，不留常驻标识。
    await vi.advanceTimersByTimeAsync(8000);
    await vi.waitFor(() => {
      expect(lastValue?.hint).toBeNull();
    });
  });

  it("shows other notice kinds in the same one-off hint slot", async () => {
    let lastValue: ChatContextType | undefined;
    renderWithProvider((val) => {
      lastValue = val;
    });
    await vi.waitFor(() => {
      expect(hostNotice.subscribers).toHaveLength(1);
    });

    // 登录过期与私有化未授权共用同一个槽位：不挑 kind，文案照抄。
    const message = "登录已过期，请重新登录";
    hostNotice.subscribers.forEach((notify) =>
      notify({ kind: "authExpired", message }),
    );
    await vi.waitFor(() => {
      expect(lastValue?.hint).toBe(message);
    });

    await vi.advanceTimersByTimeAsync(8000);
    await vi.waitFor(() => {
      expect(lastValue?.hint).toBeNull();
    });
  });

  it("handles agent callbacks", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const callbacks = agentCreateArgs.callbacks!;

    // Test onUserMessageAdded (incremental — reads agent.messages tail)
    const newMessages = [
      {
        id: "msg-1",
        role: "user" as const,
        blocks: [{ type: "text" as const, content: "test" }],
        usage: {
          prompt_tokens: 50,
          completion_tokens: 50,
          total_tokens: 100,
        },
        timestamp: new Date().toISOString(),
      },
    ];
    Object.assign(mockAgent, { messages: newMessages });
    callbacks.onUserMessageAdded!({ content: "test" });

    // Test onLatestTotalTokensChange
    callbacks.onLatestTotalTokensChange!(100);

    // Test onMcpServersChange
    const newServers = [
      {
        name: "test-server",
        status: "connected" as const,
        config: { command: "test" },
      },
    ];
    callbacks.onMcpServersChange!(newServers);

    // Test onSessionIdChange
    callbacks.onSessionIdChange!("new-session");

    // Test onCompactionStateChange
    callbacks.onCompactionStateChange!(true);

    // Test onBackgroundTasksChange
    const newTasks = [
      {
        id: "task1",
        type: "shell" as const,
        status: "running" as const,
        stdout: "",
        stderr: "",
        startTime: 0,
        process: {} as unknown as BackgroundShell["process"],
      },
    ];
    callbacks.onBackgroundTasksChange!(newTasks);

    // Test onPermissionModeChange
    callbacks.onPermissionModeChange!("bypassPermissions");

    await vi.waitFor(() => {
      expect(lastValue?.messages).toEqual(newMessages);
      expect(lastValue?.mcpServers).toEqual(newServers);
      expect(lastValue?.sessionId).toBe("new-session");
      expect(lastValue?.latestTotalTokens).toBe(100);
      expect(lastValue?.isCompacting).toBe(true);
      expect(lastValue?.backgroundTasks).toEqual(newTasks);
      expect(lastValue?.permissionMode).toBe("bypassPermissions");
    });
  });

  it("drops the /focus override when the session changes", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });
    const callbacks = vi.mocked(Agent.create).mock.calls[0][0].callbacks!;

    // `/focus on` 只覆盖**这条会话**：持久默认仍是普通视图。
    lastValue?.toggleFocusView("on");
    await vi.waitFor(() => {
      expect(lastValue?.focusView).toBe(true);
    });

    // `/clear` 换新 id、`/resume` 载入另一条，在这一层都只是 sessionId 变化 ——
    // 覆盖不能跟着进下一条会话。
    callbacks.onSessionIdChange!("another-session");
    await vi.waitFor(() => {
      expect(lastValue?.focusView).toBe(false);
    });
  });

  it("returns to a focus persistent default when the session changes", async () => {
    // 反向用例：复位是「回到持久默认」，不是「一律关掉」。持久默认本身是聚焦档
    // 时，切会话之后仍应该是聚焦。
    preferences.viewMode = "focus";

    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });
    const callbacks = vi.mocked(Agent.create).mock.calls[0][0].callbacks!;

    await vi.waitFor(() => {
      expect(lastValue?.focusView).toBe(true);
    });
    lastValue?.toggleFocusView("off");
    await vi.waitFor(() => {
      expect(lastValue?.focusView).toBe(false);
    });

    callbacks.onSessionIdChange!("another-session");
    await vi.waitFor(() => {
      expect(lastValue?.focusView).toBe(true);
    });
  });

  it("handles sendMessage for normal AI messages", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    await lastValue?.sendMessage("Hello AI");

    expect(mockAgent.sendMessage).toHaveBeenCalledWith("Hello AI", undefined);
  });

  it("handles sendMessage with long text placeholders", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    const content = "Check this: [LongText#1]";
    const longTextMap = { "[LongText#1]": "Expanded content" };
    await lastValue?.sendMessage(content, undefined, longTextMap);

    expect(mockAgent.sendMessage).toHaveBeenCalledWith(
      "Check this: Expanded content",
      undefined,
    );
  });

  it("mirrors the streaming callbacks onto the remote path", async () => {
    renderWithProvider(() => {});

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    // Mount already signalled `messagesChange` / `loadingChange` /
    // `permissionModeChange`; this test only owns the content-carrying family.
    remote.notifications.length = 0;

    const callbacks = vi.mocked(Agent.create).mock.calls[0][0].callbacks!;
    callbacks.onAssistantContentUpdated!({
      messageId: "m1",
      chunk: "he",
      stage: "streaming",
    });
    callbacks.onAssistantReasoningUpdated!({
      messageId: "m1",
      chunk: "th",
      stage: "streaming",
    });
    callbacks.onToolBlockUpdated!({
      messageId: "m1",
      id: "t1",
      stage: "streaming",
      parametersChunk: '{"a"',
      parameters: '{"a":1}',
    });
    callbacks.onNoticeAdded!({
      level: "error",
      content: "API Error: 500",
      scope: "turn",
    });

    // The daemon puts these on the wire from its bridge; this host has to emit the
    // same ones or the phone differs depending on which process serves it — the
    // three deltas ride the 150ms window, and the error block is the one family a
    // signal cannot recover, because it lands inside the last message and `since`
    // is anchored on exactly that message (spec remote-control「前台 CLI 会话也能
    // 被手机接管」场景 10 / 11).
    expect(remote.notifications).toEqual([
      {
        method: "assistantContentUpdated",
        params: { messageId: "m1", chunk: "he", stage: "streaming" },
      },
      {
        method: "assistantReasoningUpdated",
        params: { messageId: "m1", chunk: "th", stage: "streaming" },
      },
      {
        method: "toolBlockUpdated",
        params: {
          messageId: "m1",
          id: "t1",
          stage: "streaming",
          parametersChunk: '{"a"',
        },
      },
      {
        method: "noticeAdded",
        // `scope` rides along: the relay-facing copy must keep the
        // turn/event distinction, not just level + content.
        params: { level: "error", content: "API Error: 500", scope: "turn" },
      },
    ]);
  });

  it("handles sendMessage for bash commands", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    await lastValue?.sendMessage("!ls -la");

    expect(mockAgent.bang).toHaveBeenCalledWith("ls -la");
    expect(mockAgent.sendMessage).not.toHaveBeenCalled();
  });

  it("handles sendMessage for memory messages", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    await lastValue?.sendMessage("#Remember this");

    // Memory messages starting with # are now treated as normal messages
    expect(mockAgent.sendMessage).toHaveBeenCalledWith(
      "#Remember this",
      undefined,
    );
    expect(mockAgent.bang).not.toHaveBeenCalled();
  });

  it("handles MCP management", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    mockAgent.connectMcpServer.mockResolvedValue(true);
    const connected = await lastValue?.connectMcpServer("test-server");
    expect(mockAgent.connectMcpServer).toHaveBeenCalledWith("test-server");
    expect(connected).toBe(true);

    mockAgent.disconnectMcpServer.mockResolvedValue(true);
    const disconnected = await lastValue?.disconnectMcpServer("test-server");
    expect(mockAgent.disconnectMcpServer).toHaveBeenCalledWith("test-server");
    expect(disconnected).toBe(true);
  });

  it("handles background task management", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    const mockOutput = { stdout: "out", stderr: "", status: "running" };
    mockAgent.getBackgroundTaskOutput.mockReturnValue(mockOutput);
    const output = lastValue?.getBackgroundTaskOutput("task-1");
    expect(mockAgent.getBackgroundTaskOutput).toHaveBeenCalledWith("task-1");
    expect(output).toEqual(mockOutput);

    mockAgent.stopBackgroundTask.mockReturnValue(true);
    const stopped = lastValue?.stopBackgroundTask("task-1");
    expect(mockAgent.stopBackgroundTask).toHaveBeenCalledWith("task-1");
    expect(stopped).toBe(true);
  });

  it("handles rewind functionality", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    await lastValue?.handleRewindSelect(5);
    expect(mockAgent.truncateHistory).toHaveBeenCalledWith(5);
  });

  it("resumes another session in place and adopts its id", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
      expect(lastValue?.sessionId).toBe("test-session");
    });

    vi.mocked(mockAgent.restoreSession).mockImplementation(async () => {
      mockAgent.sessionId = "target-session";
    });

    await lastValue?.resumeSession("target-session");

    expect(mockAgent.restoreSession).toHaveBeenCalledWith(
      "target-session",
      undefined,
    );
    await vi.waitFor(() => expect(lastValue?.sessionId).toBe("target-session"));
  });

  it("moves the session into a worktree target's directory", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    await lastValue?.resumeSession("target-session", "/other/worktree");

    expect(mockAgent.restoreSession).toHaveBeenCalledWith("target-session", {
      workdir: "/other/worktree",
    });
  });

  it("keeps the current session when resuming fails", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
      expect(lastValue?.sessionId).toBe("test-session");
    });

    vi.mocked(mockAgent.restoreSession).mockRejectedValue(
      new Error("Session not found: target-session"),
    );

    await lastValue?.resumeSession("target-session");

    expect(lastValue?.sessionId).toBe("test-session");
    await vi.waitFor(() =>
      expect(lastValue?.messages[lastValue.messages.length - 1]).toMatchObject({
        role: "assistant",
        blocks: [
          {
            type: "notice",
            level: "error",
            content:
              "Failed to resume conversation: Session not found: target-session",
          },
        ],
      }),
    );
  });

  it("handles abortMessage", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    lastValue?.abortMessage();
    expect(mockAgent.abortMessage).toHaveBeenCalled();
  });

  it("handles setPermissionMode", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    // First set it to something different from initial "default"
    lastValue?.setPermissionMode("bypassPermissions");
    await vi.waitFor(() => {
      expect(mockAgent.setPermissionMode).toHaveBeenCalledWith(
        "bypassPermissions",
      );
    });
  });

  it("handles hasSlashCommand", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    mockAgent.hasSlashCommand.mockReturnValue(true);
    const has = lastValue?.hasSlashCommand("test");
    expect(mockAgent.hasSlashCommand).toHaveBeenCalledWith("test");
    expect(has).toBe(true);
  });

  it("handles hideConfirmation", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    lastValue?.showConfirmation("test-tool");
    await vi.waitFor(() => {
      expect(lastValue?.isConfirmationVisible).toBe(true);
    });

    lastValue?.hideConfirmation();
    await vi.waitFor(() => {
      expect(lastValue?.isConfirmationVisible).toBe(false);
    });
  });

  it("carries a mode chosen before the session exists into the new agent", async () => {
    let lastValue: ChatContextType | undefined;
    // 建会话是异步的（配置 / 插件 / MCP 都在里面），这段窗口里输入框已经能用：
    // 用户把档位切成「跳过权限确认」，然后发第一条消息。那一刻没有 agent 可写，
    // 所以会话建好之后必须把这个选择补上去，否则新会话按配置默认档跑
    // （用户上报的「新对话里切换没带过去」）。
    let resolveCreate!: (agent: Agent) => void;
    vi.mocked(Agent.create).mockImplementation(
      () =>
        new Promise<Agent>((resolve) => {
          resolveCreate = resolve;
        }),
    );

    renderWithProvider((val) => {
      lastValue = val;
    });
    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    lastValue?.setPermissionMode("bypassPermissions");
    resolveCreate(mockAgent as unknown as Agent);

    await vi.waitFor(() => {
      expect(mockAgent.setPermissionMode).toHaveBeenCalledWith(
        "bypassPermissions",
      );
    });
    await vi.waitFor(() => {
      expect(lastValue?.permissionMode).toBe("bypassPermissions");
    });
  });

  it("leaves the mode unset when the user never picked one", async () => {
    // 没手动选过 → 不写死 default，交给配置里的 `permissions.defaultMode`
    // 决定（传 undefined 才是「没选过」的语义）。
    let lastValue: ChatContextType | undefined;
    renderWithProvider((val) => {
      lastValue = val;
    });

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });
    // 界面上仍然摆一个具体的档位（至少 default），只是不往会话里塞、也不去改它。
    expect(lastValue?.permissionMode).toBe("default");
    expect(
      vi.mocked(Agent.create).mock.calls[0][0].permissionMode,
    ).toBeUndefined();
    expect(mockAgent.setPermissionMode).not.toHaveBeenCalled();
  });

  it("handles bypassPermissions prop", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue, { bypassPermissions: true });

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalledWith(
        expect.objectContaining({
          permissionMode: "bypassPermissions",
        }),
      );
    });

    // canUseTool callback should still be provided so it can be used
    // when the user switches to another permission mode
    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    expect(agentCreateArgs.canUseTool).toBeDefined();
    expect(lastValue?.permissionMode).toBe("bypassPermissions");
  });

  it("provides canUseTool callback when started with bypassPermissions so mode switching works", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue, { bypassPermissions: true });

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    // Verify callback is defined even when bypassPermissions is true
    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const canUseTool = agentCreateArgs.canUseTool;
    expect(canUseTool).toBeDefined();

    // Simulate calling the callback as would happen when permissionMode is
    // changed from bypassPermissions to acceptEdits and a restricted tool
    // (Bash) needs confirmation
    const decisionPromise = canUseTool!({
      toolName: "Bash",
      toolInput: { command: "ls -la" },
      permissionMode: "acceptEdits",
    });

    await vi.waitFor(() => {
      expect(lastValue?.isConfirmationVisible).toBe(true);
    });

    // Accept the confirmation to resolve the promise
    lastValue?.handleConfirmationDecision({ behavior: "allow" });
    const decision = await decisionPromise;
    expect(decision).toEqual({ behavior: "allow" });
  });

  it("handles pluginDirs prop", async () => {
    const onHookValue = () => {};

    renderWithProvider(onHookValue, { pluginDirs: ["/path/to/plugin"] });

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalledWith(
        expect.objectContaining({
          plugins: [{ type: "local", path: "/path/to/plugin" }],
        }),
      );
    });
  });

  it("handles agent.create error", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(function () {});
    vi.mocked(Agent.create).mockRejectedValue(
      new Error("Failed to create agent"),
    );

    const onHookValue = () => {};

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        "Failed to initialize AI manager:",
        expect.any(Error),
      );
    });
  });

  it("handles sendMessage error", async () => {
    const consoleSpy = vi
      .spyOn(console, "error")
      .mockImplementation(function () {});
    mockAgent.sendMessage.mockRejectedValue(new Error("Send failed"));

    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    await lastValue?.sendMessage("test");
    expect(consoleSpy).toHaveBeenCalledWith(
      "Failed to send message:",
      expect.any(Error),
    );
    consoleSpy.mockRestore();
  });

  it("handles bang error", async () => {
    const consoleSpy = vi
      .spyOn(console, "error")
      .mockImplementation(function () {});
    mockAgent.bang.mockRejectedValue(new Error("Bash failed"));

    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    await lastValue?.sendMessage("!ls");
    // It should catch and log error, but we already tested sendMessage error handling
    // The important thing is it doesn't crash and resets isCommandRunning
    expect(consoleSpy).toHaveBeenCalledWith(
      "Failed to send message:",
      expect.any(Error),
    );
    consoleSpy.mockRestore();
  });

  it("handles truncateHistory error", async () => {
    vi.spyOn(console, "error").mockImplementation(function () {});
    mockAgent.truncateHistory.mockRejectedValue(new Error("Rewind failed"));

    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    await lastValue?.handleRewindSelect(1);
    // Should not crash
    const { logger } = await import("../../src/utils/logger.js");
    expect(logger.error).toHaveBeenCalledWith(
      "Failed to rewind:",
      expect.any(Error),
    );
  });

  it("handles empty sendMessage", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    await lastValue?.sendMessage("  ");
    expect(mockAgent.sendMessage).not.toHaveBeenCalled();
  });

  it("handles memory message with empty text", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    await lastValue?.sendMessage("# ");
    // Memory messages starting with # are now treated as normal messages
    expect(mockAgent.sendMessage).toHaveBeenCalledWith("# ", undefined);
  });

  it("handles bash message with empty command", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    await lastValue?.sendMessage("! ");
    expect(mockAgent.bang).not.toHaveBeenCalled();
  });

  it("handles canUseTool callback from agent", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const canUseTool = agentCreateArgs.canUseTool;
    expect(canUseTool).toBeDefined();

    // Trigger the callback
    const decisionPromise = canUseTool!({
      toolName: "test-tool",
      toolInput: {},
      permissionMode: "default",
    });

    await vi.waitFor(() => {
      expect(lastValue?.isConfirmationVisible).toBe(true);
    });

    lastValue?.handleConfirmationDecision({ behavior: "allow" });
    const decision = await decisionPromise;
    expect(decision).toEqual({ behavior: "allow" });
  });

  it("forwards the out-of-Safe-Zone directory to the confirmation UI", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const canUseTool = agentCreateArgs.canUseTool;

    const decisionPromise = canUseTool!({
      toolName: "Write",
      toolInput: { file_path: "/other/project/a.md" },
      permissionMode: "default",
      hidePersistentOption: true,
      outsideSafeZoneDirectory: "/other/project",
    });

    await vi.waitFor(() => {
      expect(lastValue?.confirmingTool?.outsideSafeZoneDirectory).toBe(
        "/other/project",
      );
      expect(lastValue?.confirmingTool?.hidePersistentOption).toBe(true);
    });

    lastValue?.handleConfirmationDecision({
      behavior: "allow",
      newAdditionalDirectory: "/other/project",
    });
    const decision = await decisionPromise;
    expect(decision).toEqual({
      behavior: "allow",
      newAdditionalDirectory: "/other/project",
    });
  });

  it("handles canUseTool callback rejection", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const canUseTool = agentCreateArgs.canUseTool;

    // Trigger the callback
    const decisionPromise = canUseTool!({
      toolName: "test-tool",
      toolInput: {},
      permissionMode: "default",
    });

    await vi.waitFor(() => {
      expect(lastValue?.isConfirmationVisible).toBe(true);
    });

    lastValue?.handleConfirmationCancel();
    const decision = await decisionPromise;
    expect(decision.behavior).toBe("deny");
  });

  it("handles usage summary error during cleanup", async () => {
    const displayUsageSummary = (
      await import("../../src/utils/usageSummary.js")
    ).displayUsageSummary;
    vi.mocked(displayUsageSummary).mockImplementation(function () {
      throw new Error("Summary failed");
    });

    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    const { unmount } = renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    unmount();
    expect(mockAgent.destroy).toHaveBeenCalled();
  });

  it("handles permission confirmation flow", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    const decisionPromise = lastValue?.showConfirmation("test-tool", {
      arg: 1,
    });

    await vi.waitFor(() => {
      expect(lastValue?.isConfirmationVisible).toBe(true);
      expect(lastValue?.confirmingTool?.name).toBe("test-tool");
    });

    // Resolve confirmation
    lastValue?.handleConfirmationDecision({ behavior: "allow" });

    const decision = await decisionPromise;
    expect(decision).toEqual({ behavior: "allow" });
    await vi.waitFor(() => {
      expect(lastValue?.isConfirmationVisible).toBe(false);
    });
  });

  it("handles confirmation cancellation", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    const decisionPromise = lastValue?.showConfirmation("test-tool");

    await vi.waitFor(() => {
      expect(lastValue?.isConfirmationVisible).toBe(true);
    });

    lastValue?.handleConfirmationCancel();

    await expect(decisionPromise).rejects.toBeUndefined();
    await vi.waitFor(() => {
      expect(lastValue?.isConfirmationVisible).toBe(false);
    });
    expect(mockAgent.abortMessage).toHaveBeenCalled();
  });

  it("toggles isExpanded with Ctrl+O", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    // Get the useInput callback
    const useInputMock = vi.mocked(useInput);
    const inputCallback = useInputMock.mock.calls.find((call) =>
      call[0].toString().includes("ctrl"),
    )?.[0];
    expect(inputCallback).toBeDefined();
    const handler = inputCallback!;

    // Initially not expanded
    expect(lastValue?.isExpanded).toBe(false);
    const initialRemountKey = lastValue?.remountKey;

    // Simulate Ctrl+O to expand
    handler("o", { ctrl: true } as Parameters<typeof handler>[1]);

    await vi.waitFor(() => {
      expect(lastValue?.isExpanded).toBe(true);
    });

    // Remount should be requested (remountKey should increment)
    expect(lastValue?.remountKey).toBe(initialRemountKey! + 1);

    // Simulate Ctrl+O again to collapse
    handler("o", { ctrl: true } as Parameters<typeof handler>[1]);

    await vi.waitFor(() => {
      expect(lastValue?.isExpanded).toBe(false);
    });

    // Remount should be requested again
    expect(lastValue?.remountKey).toBe(initialRemountKey! + 2);
  });

  it("freezes message updates while expanded", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const callbacks = agentCreateArgs.callbacks!;

    // Deliver an assistant message incrementally (lands in state)
    const msg1 = [
      {
        id: "msg-1",
        role: "assistant" as const,
        blocks: [],
        timestamp: new Date().toISOString(),
      },
    ];
    Object.assign(mockAgent, { messages: msg1 });
    callbacks.onAssistantMessageAdded!("msg-1");
    await vi.waitFor(() => {
      expect(lastValue?.messages).toEqual(msg1);
    });

    // Get the useInput callback
    const useInputMock = vi.mocked(useInput);
    const inputCallback =
      useInputMock.mock.calls[useInputMock.mock.calls.length - 1][0];

    // Simulate Ctrl+O to expand — the view freezes
    inputCallback("o", { ctrl: true } as Parameters<typeof inputCallback>[1]);
    await vi.waitFor(() => {
      expect(lastValue?.isExpanded).toBe(true);
    });

    // Incremental updates while expanded should be dropped (frozen snapshot)
    const msg2 = [
      {
        id: "msg-2",
        role: "assistant" as const,
        blocks: [],
        timestamp: new Date().toISOString(),
      },
    ];
    Object.assign(mockAgent, { messages: msg2 });
    callbacks.onAssistantMessageAdded!("msg-2");
    callbacks.onAssistantContentUpdated!({
      messageId: "msg-1",
      chunk: "hi",
      stage: "streaming",
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(lastValue?.messages).toEqual(msg1);

    // Collapse restores the agent's actual state (full pull)
    inputCallback("o", { ctrl: true } as Parameters<typeof inputCallback>[1]);
    await vi.waitFor(() => {
      expect(lastValue?.isExpanded).toBe(false);
      expect(lastValue?.messages).toEqual(msg2);
    });
  });

  it("cancels confirmation with ESC key", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    const decisionPromise = lastValue?.showConfirmation("test-tool");

    await vi.waitFor(() => {
      expect(lastValue?.isConfirmationVisible).toBe(true);
    });

    // Get the useInput callback
    const useInputMock = vi.mocked(useInput);
    const inputCallback =
      useInputMock.mock.calls[useInputMock.mock.calls.length - 1][0];

    // Simulate ESC
    inputCallback("", { escape: true } as Parameters<typeof inputCallback>[1]);

    await expect(decisionPromise).rejects.toBeUndefined();
    await vi.waitFor(() => {
      expect(lastValue?.isConfirmationVisible).toBe(false);
    });
  });

  it("handles backgroundCurrentTask", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    lastValue?.backgroundCurrentTask();
    expect(mockAgent.backgroundCurrentTask).toHaveBeenCalled();
  });

  // it("throws error when useChat is used outside of ChatProvider", () => {
  //   const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  //   const TestComponent = () => {
  //     useChat();
  //     return null;
  //   };

  //   expect(() => {
  //     try {
  //       render(<TestComponent />);
  //     } catch (e) {
  //       throw new Error("Caught: " + (e as Error).message);
  //     }
  //   }).toThrow();
  //   consoleSpy.mockRestore();
  // });

  it("handles multiple confirmations in queue", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    const decisionPromise1 = lastValue?.showConfirmation("tool1");
    const decisionPromise2 = lastValue?.showConfirmation("tool2");

    await vi.waitFor(() => {
      expect(lastValue?.isConfirmationVisible).toBe(true);
      expect(lastValue?.confirmingTool?.name).toBe("tool1");
    });

    // Resolve first confirmation
    lastValue?.handleConfirmationDecision({ behavior: "allow" });
    await expect(decisionPromise1).resolves.toEqual({ behavior: "allow" });

    // Second confirmation should now be visible
    await vi.waitFor(() => {
      expect(lastValue?.isConfirmationVisible).toBe(true);
      expect(lastValue?.confirmingTool?.name).toBe("tool2");
    });

    lastValue?.handleConfirmationDecision({ behavior: "deny" });
    await expect(decisionPromise2).resolves.toEqual({ behavior: "deny" });

    await vi.waitFor(() => {
      expect(lastValue?.isConfirmationVisible).toBe(false);
    });
  });

  it("handles setPermissionMode when mode is same as current", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    // Initial mode is "default"
    lastValue?.setPermissionMode("default");
    expect(mockAgent.setPermissionMode).not.toHaveBeenCalled();
  });

  it("handles sendMessage with images", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    const images = [{ path: "test.png", mimeType: "image/png" }];
    await lastValue?.sendMessage("", images);

    expect(mockAgent.sendMessage).toHaveBeenCalledWith("", images);
  });

  it("handles sendMessage with multiline memory message", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    const multilineMemory = "#line1\nline2";
    await lastValue?.sendMessage(multilineMemory);

    expect(mockAgent.sendMessage).toHaveBeenCalledWith(
      multilineMemory,
      undefined,
    );
  });

  it("handles sendMessage with multiline bash message", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    const multilineBash = "!line1\nline2";
    await lastValue?.sendMessage(multilineBash);

    expect(mockAgent.sendMessage).toHaveBeenCalledWith(
      multilineBash,
      undefined,
    );
  });

  it("handles agent.getMcpServers and agent.getSlashCommands returning undefined", async () => {
    const minimalAgent = {
      ...mockAgent,
      getMcpServers: undefined,
      getSlashCommands: undefined,
    };
    vi.mocked(Agent.create).mockResolvedValue(minimalAgent as unknown as Agent);

    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue?.mcpServers).toEqual([]);
      expect(lastValue?.slashCommands).toEqual([]);
    });
  });

  it("mirrors the SDK's queued-message snapshots after abortMessage", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const callbacks = agentCreateArgs.callbacks!;

    // Simulate the SDK enqueueing a message (agent.sendMessage called while busy)
    callbacks.onQueuedMessagesChange!([{ content: "Second message" }]);

    await vi.waitFor(() => {
      expect(lastValue?.queuedMessages).toHaveLength(1);
      expect(lastValue?.queuedMessages[0].content).toBe("Second message");
    });

    // Call abortMessage. The SDK keeps queued user input across an interrupt
    // (core/agent-lifecycle.md 中断只中止当前轮), so what the host shows is
    // whatever snapshot the SDK sends next — never a client-side guess.
    lastValue?.abortMessage();

    // Simulate the SDK firing the callback after it drains the queue
    callbacks.onQueuedMessagesChange!([]);

    await vi.waitFor(() => {
      expect(lastValue?.queuedMessages).toHaveLength(0);
      expect(mockAgent.abortMessage).toHaveBeenCalled();
    });
  });

  it("mounts with the post-compaction list, not the pre-compaction history", async () => {
    // spec ui/message-rendering-system.md「CLI 消息列表只加载压缩之后」：屏幕只渲染
    // 最近几十条、清屏重放也只放这些条数，所以压缩前的历史在 CLI 没有读者——它只
    // 是把图片 base64 挂在堆上。API 上下文（压缩摘要 + 压缩保留的轮次）就是这份
    // 列表；展示流里那份全历史不该被读进来。
    const history = Array.from({ length: 40 }, (_, i) => ({
      id: `old-${i}`,
      role: "user" as const,
      blocks: [
        { type: "text" as const, content: `old ${i}`, stage: "end" as const },
      ],
      timestamp: new Date().toISOString(),
    }));
    const compactSummary = {
      id: "compact-1",
      role: "assistant" as const,
      blocks: [{ type: "compact" as const, content: "summary of 40 rounds" }],
      timestamp: new Date().toISOString(),
    };
    const keptRound = {
      id: "kept-1",
      role: "user" as const,
      blocks: [
        { type: "text" as const, content: "kept", stage: "end" as const },
      ],
      timestamp: new Date().toISOString(),
    };
    mockAgent.messages = [compactSummary, keptRound];
    mockAgent.displayStream = [...history, compactSummary, keptRound];

    let lastValue: ChatContextType | undefined;
    renderWithProvider((val) => {
      lastValue = val;
    });

    await vi.waitFor(() => {
      expect(lastValue?.messages.map((m) => m.id)).toEqual([
        "compact-1",
        "kept-1",
      ]);
    });
  });

  it("refreshes to the post-compaction list and never reads history back", async () => {
    const compactSummary = {
      id: "compact-1",
      role: "assistant" as const,
      blocks: [{ type: "compact" as const, content: "summary" }],
      timestamp: new Date().toISOString(),
    };
    const keptRound = {
      id: "kept-1",
      role: "user" as const,
      blocks: [
        { type: "text" as const, content: "kept", stage: "end" as const },
      ],
      timestamp: new Date().toISOString(),
    };
    Object.assign(mockAgent, {
      compact: vi.fn().mockResolvedValue(undefined),
    });

    let lastValue: ChatContextType | undefined;
    renderWithProvider((val) => {
      lastValue = val;
    });
    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    // 压缩发生：上下文折叠成摘要 + 保留轮次，展示流仍留着压缩前的历史。
    mockAgent.messages = [compactSummary, keptRound];
    mockAgent.displayStream = [
      {
        id: "old-1",
        role: "user" as const,
        blocks: [
          { type: "text" as const, content: "old", stage: "end" as const },
        ],
        timestamp: new Date().toISOString(),
      },
      compactSummary,
      keptRound,
    ];
    await lastValue?.compact();

    await vi.waitFor(() => {
      expect(lastValue?.messages.map((m) => m.id)).toEqual([
        "compact-1",
        "kept-1",
      ]);
    });
  });

  it("collapses the list when an automatic compaction finishes", async () => {
    // 自动压缩不走 `/compact` 那条刷新路径，靠压缩状态回落时收一次；否则这一轮
    // 之后列表仍挂着压缩前的全量（spec 同上）。
    const old = {
      id: "old-1",
      role: "user" as const,
      blocks: [
        { type: "text" as const, content: "old", stage: "end" as const },
      ],
      timestamp: new Date().toISOString(),
    };
    const compactSummary = {
      id: "compact-1",
      role: "assistant" as const,
      blocks: [{ type: "compact" as const, content: "summary" }],
      timestamp: new Date().toISOString(),
    };
    mockAgent.messages = [old];

    let lastValue: ChatContextType | undefined;
    renderWithProvider((val) => {
      lastValue = val;
    });
    await vi.waitFor(() => {
      expect(lastValue?.messages.map((m) => m.id)).toEqual(["old-1"]);
    });

    const callbacks = vi.mocked(Agent.create).mock.calls[0][0].callbacks!;
    callbacks.onCompactionStateChange!(true);
    mockAgent.messages = [compactSummary];
    mockAgent.displayStream = [old, compactSummary];
    callbacks.onCompactionStateChange!(false);

    await vi.waitFor(() => {
      expect(lastValue?.messages.map((m) => m.id)).toEqual(["compact-1"]);
    });
  });

  it("keeps the whole thread for a session that was never compacted", async () => {
    const msgs = [
      {
        id: "m-1",
        role: "user" as const,
        blocks: [
          { type: "text" as const, content: "hi", stage: "end" as const },
        ],
        timestamp: new Date().toISOString(),
      },
      {
        id: "m-2",
        role: "assistant" as const,
        blocks: [
          { type: "text" as const, content: "hello", stage: "end" as const },
        ],
        timestamp: new Date().toISOString(),
      },
    ];
    mockAgent.messages = msgs;

    let lastValue: ChatContextType | undefined;
    renderWithProvider((val) => {
      lastValue = val;
    });

    await vi.waitFor(() => {
      expect(lastValue?.messages.map((m) => m.id)).toEqual(["m-1", "m-2"]);
    });
  });

  it("updates messages incrementally on streaming callbacks", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const callbacks = agentCreateArgs.callbacks!;

    // Initial state: 0 messages
    expect(lastValue?.messages).toEqual([]);

    // Assistant message added via incremental callback
    const assistantMsg = {
      id: "msg-1",
      role: "assistant" as const,
      blocks: [],
      timestamp: new Date().toISOString(),
    };
    Object.assign(mockAgent, { messages: [assistantMsg] });
    callbacks.onAssistantMessageAdded!("msg-1");
    await vi.waitFor(() => {
      expect(lastValue?.messages).toHaveLength(1);
    });

    // Streaming content chunks update the text block in place
    callbacks.onAssistantContentUpdated!({
      messageId: "msg-1",
      chunk: "Hel",
      stage: "streaming",
    });
    await vi.waitFor(() => {
      expect(lastValue!.messages[0].blocks[0]).toEqual({
        type: "text",
        content: "Hel",
        stage: "streaming",
      });
    });

    // The next chunk is a pure delta — appended immediately
    callbacks.onAssistantContentUpdated!({
      messageId: "msg-1",
      chunk: "lo",
      stage: "streaming",
    });
    await vi.waitFor(() => {
      expect(lastValue?.messages[0].blocks).toHaveLength(1);
      expect(
        (lastValue!.messages[0].blocks[0] as { content: string }).content,
      ).toBe("Hello");
    });

    // Tool block updates land in place
    callbacks.onToolBlockUpdated!({
      messageId: "msg-1",
      id: "tool-1",
      name: "bash",
      stage: "streaming",
      parametersChunk: "{",
    });
    await vi.waitFor(() => {
      expect(
        lastValue?.messages[0].blocks.some(
          (b) => b.type === "tool" && b.id === "tool-1",
        ),
      ).toBe(true);
    });

    // Error block is appended to the assistant message
    callbacks.onNoticeAdded!({ level: "error", content: "boom" });
    await vi.waitFor(() => {
      expect(
        lastValue?.messages[0].blocks.some(
          (b) => b.type === "notice" && b.content === "boom",
        ),
      ).toBe(true);
    });
  });

  it("onNoticeAdded (error) creates a NEW assistant message when the last message is a user message (regression: stale assistant from a previous turn)", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const callbacks = agentCreateArgs.callbacks!;

    // Build [user, assistant, user] in the UI via incremental callbacks — the
    // latest user message has no assistant reply yet when the error fires.
    const userMsg = {
      id: "u1",
      role: "user" as const,
      blocks: [{ type: "text" as const, content: "你好" }],
      timestamp: new Date().toISOString(),
    };
    Object.assign(mockAgent, { messages: [userMsg] });
    callbacks.onUserMessageAdded!({ content: "你好" });
    await vi.waitFor(() => expect(lastValue?.messages).toHaveLength(1));

    const assistantMsg = {
      id: "a1",
      role: "assistant" as const,
      blocks: [{ type: "text" as const, content: "好的" }],
      timestamp: new Date().toISOString(),
    };
    Object.assign(mockAgent, { messages: [userMsg, assistantMsg] });
    callbacks.onAssistantMessageAdded!("a1");
    await vi.waitFor(() => expect(lastValue?.messages).toHaveLength(2));

    const latestUserMsg = {
      id: "u2",
      role: "user" as const,
      blocks: [{ type: "text" as const, content: "帮我执行 X" }],
      timestamp: new Date().toISOString(),
    };
    Object.assign(mockAgent, {
      messages: [userMsg, assistantMsg, latestUserMsg],
    });
    callbacks.onUserMessageAdded!({ content: "帮我执行 X" });
    await vi.waitFor(() => expect(lastValue?.messages).toHaveLength(3));

    // The error belongs BELOW the latest user message: appending to the
    // previous turn's assistant would surface it above the newest message
    // and accumulate there across repeated errors.
    callbacks.onNoticeAdded!({ level: "error", content: "boom" });
    await vi.waitFor(() => {
      expect(lastValue?.messages).toHaveLength(4);
    });
    const errorMessage = lastValue!.messages[3];
    expect(errorMessage.role).toBe("assistant");
    expect(errorMessage.blocks).toEqual([
      { type: "notice", level: "error", content: "boom" },
    ]);
    // Previous turn's assistant message is left untouched.
    expect(lastValue!.messages[1].blocks).toEqual([
      { type: "text", content: "好的" },
    ]);
  });

  it("onNoticeAdded (info) appends the hook's user-facing line to the current assistant message", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const callbacks = agentCreateArgs.callbacks!;

    const userMsg = {
      id: "u1",
      role: "user" as const,
      blocks: [{ type: "text" as const, content: "开始循环" }],
      timestamp: new Date().toISOString(),
    };
    const assistantMsg = {
      id: "a1",
      role: "assistant" as const,
      blocks: [{ type: "text" as const, content: "第 1 轮完成" }],
      timestamp: new Date().toISOString(),
    };
    Object.assign(mockAgent, { messages: [userMsg] });
    callbacks.onUserMessageAdded!({ content: "开始循环" });
    await vi.waitFor(() => expect(lastValue?.messages).toHaveLength(1));
    Object.assign(mockAgent, { messages: [userMsg, assistantMsg] });
    callbacks.onAssistantMessageAdded!("a1");
    await vi.waitFor(() => expect(lastValue?.messages).toHaveLength(2));

    // The SDK appends the block to the last message and then tells the host
    // through a block-level callback. Nothing in the streaming path refreshes
    // the list, so a host that ignores this callback simply never shows the
    // line — which is exactly how the loop round markers stayed invisible.
    callbacks.onNoticeAdded!({
      level: "info",
      content: "🔄 第 2 轮 | 想停：/cancel",
    });
    await vi.waitFor(() => {
      expect(
        lastValue?.messages[1].blocks.some(
          (b) =>
            b.type === "notice" && b.content === "🔄 第 2 轮 | 想停：/cancel",
        ),
      ).toBe(true);
    });
  });

  it("renders text deltas and tool running updates immediately without a throttle window", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const callbacks = agentCreateArgs.callbacks!;

    const assistantMsg = {
      id: "msg-throttle",
      role: "assistant" as const,
      blocks: [],
      timestamp: new Date().toISOString(),
    };
    Object.assign(mockAgent, { messages: [assistantMsg] });
    callbacks.onAssistantMessageAdded!("msg-throttle");
    await vi.waitFor(() => {
      expect(lastValue?.messages).toHaveLength(1);
    });

    // Text deltas apply per-chunk — no data-layer throttling (2026-10-15
    // removal).
    callbacks.onAssistantContentUpdated!({
      messageId: "msg-throttle",
      chunk: "Hel",
      stage: "streaming",
    });
    callbacks.onAssistantContentUpdated!({
      messageId: "msg-throttle",
      chunk: "lo",
      stage: "streaming",
    });
    callbacks.onAssistantContentUpdated!({
      messageId: "msg-throttle",
      chunk: " Wor",
      stage: "streaming",
    });
    await vi.waitFor(() => {
      expect(
        (lastValue!.messages[0].blocks[0] as { content: string }).content,
      ).toBe("Hello Wor");
    });

    callbacks.onAssistantContentUpdated!({
      messageId: "msg-throttle",
      chunk: "ld",
      stage: "end",
    });
    await vi.waitFor(() => {
      expect(
        (lastValue!.messages[0].blocks[0] as { content: string }).content,
      ).toBe("Hello World");
    });

    // Tool start/streaming apply immediately too (compact params are single
    // truncated lines — no height oscillation)
    callbacks.onToolBlockUpdated!({
      messageId: "msg-throttle",
      id: "tool-thr",
      name: "bash",
      stage: "start",
      parameters: "",
    });
    await vi.waitFor(() => {
      expect(
        lastValue?.messages[0].blocks.some(
          (b) => b.type === "tool" && b.id === "tool-thr",
        ),
      ).toBe(true);
    });

    callbacks.onToolBlockUpdated!({
      messageId: "msg-throttle",
      id: "tool-thr",
      stage: "streaming",
      parametersChunk: "{",
    });
    callbacks.onToolBlockUpdated!({
      messageId: "msg-throttle",
      id: "tool-thr",
      stage: "streaming",
      parametersChunk: '"cmd"',
    });
    await vi.waitFor(() => {
      const toolBlock = lastValue?.messages[0].blocks.find(
        (b) => b.type === "tool" && b.id === "tool-thr",
      );
      expect(
        (toolBlock as { parameters?: string } | undefined)?.parameters,
      ).toBe('{"cmd"');
    });

    // Tool running shortResult/result apply immediately too (data-layer
    // throttling removed 2026-10-15: Ink's log-update only rewrites the
    // dynamic-zone tail and maxFps:30 coalesces line-count oscillation).
    callbacks.onToolBlockUpdated!({
      messageId: "msg-throttle",
      id: "tool-thr",
      stage: "running",
      name: "bash",
      shortResult: "line1",
    });
    await vi.waitFor(() => {
      const toolBlock = lastValue?.messages[0].blocks.find(
        (b) => b.type === "tool" && b.id === "tool-thr",
      );
      expect((toolBlock as { shortResult?: string }).shortResult).toBe("line1");
    });

    callbacks.onToolBlockUpdated!({
      messageId: "msg-throttle",
      id: "tool-thr",
      stage: "running",
      name: "bash",
      shortResult: "line1\nline2",
    });
    await vi.waitFor(() => {
      const toolBlock = lastValue?.messages[0].blocks.find(
        (b) => b.type === "tool" && b.id === "tool-thr",
      );
      expect((toolBlock as { shortResult?: string }).shortResult).toBe(
        "line1\nline2",
      );
    });
  });

  it("accumulates parametersChunk per tool during multi-tool streaming", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const callbacks = agentCreateArgs.callbacks!;

    const assistantMsg = {
      id: "msg-multi",
      role: "assistant" as const,
      blocks: [],
      timestamp: new Date().toISOString(),
    };
    Object.assign(mockAgent, { messages: [assistantMsg] });
    callbacks.onAssistantMessageAdded!("msg-multi");
    await vi.waitFor(() => {
      expect(lastValue?.messages).toHaveLength(1);
    });

    // Both tool blocks are created immediately via start
    callbacks.onToolBlockUpdated!({
      messageId: "msg-multi",
      id: "tool-a",
      name: "bash",
      stage: "start",
      parameters: "",
    });
    callbacks.onToolBlockUpdated!({
      messageId: "msg-multi",
      id: "tool-b",
      name: "read",
      stage: "start",
      parameters: "",
    });
    await vi.waitFor(() => {
      expect(
        lastValue?.messages[0].blocks
          .filter((b) => b.type === "tool")
          .map((b) => b.id),
      ).toEqual(["tool-a", "tool-b"]);
    });

    // Interleaved streaming deltas (pure parametersChunk, no accumulated
    // parameters) — each tool's deltas land on its own tool block immediately
    callbacks.onToolBlockUpdated!({
      messageId: "msg-multi",
      id: "tool-a",
      stage: "streaming",
      parametersChunk: '{"fi',
    });
    callbacks.onToolBlockUpdated!({
      messageId: "msg-multi",
      id: "tool-b",
      stage: "streaming",
      parametersChunk: '{"file',
    });
    callbacks.onToolBlockUpdated!({
      messageId: "msg-multi",
      id: "tool-a",
      stage: "streaming",
      parametersChunk: 'le": "a.txt"}',
    });
    callbacks.onToolBlockUpdated!({
      messageId: "msg-multi",
      id: "tool-b",
      stage: "streaming",
      parametersChunk: '_path": "b.txt"}',
    });

    await vi.waitFor(() => {
      const blocks = lastValue?.messages[0].blocks.filter(
        (b) => b.type === "tool",
      );
      const params = Object.fromEntries(
        (blocks ?? []).map((b) => [
          b.id,
          (b as { parameters?: string }).parameters,
        ]),
      );
      // Regression: an older single-slot throttle dropped tool-a's deltas, so
      // the FIRST tool never showed streaming parameters
      expect(params["tool-a"]).toBe('{"file": "a.txt"}');
      expect(params["tool-b"]).toBe('{"file_path": "b.txt"}');
    });
  });

  it("keeps a tool block running when streaming chunks and the authoritative running update interleave", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const callbacks = agentCreateArgs.callbacks!;

    const assistantMsg = {
      id: "msg-dot",
      role: "assistant" as const,
      blocks: [],
      timestamp: new Date().toISOString(),
    };
    Object.assign(mockAgent, { messages: [assistantMsg] });
    callbacks.onAssistantMessageAdded!("msg-dot");
    await vi.waitFor(() => {
      expect(lastValue?.messages).toHaveLength(1);
    });

    // Tool args start streaming; every stage applies immediately (no
    // data-layer throttling, 2026-10-15 removal)
    callbacks.onToolBlockUpdated!({
      messageId: "msg-dot",
      id: "tool-dot",
      name: "bash",
      stage: "start",
      parameters: "",
    });
    await vi.waitFor(() => {
      expect(
        lastValue?.messages[0].blocks.some(
          (b) => b.type === "tool" && b.id === "tool-dot",
        ),
      ).toBe(true);
    });

    callbacks.onToolBlockUpdated!({
      messageId: "msg-dot",
      id: "tool-dot",
      stage: "streaming",
      parametersChunk: "{",
    });

    // running applies immediately with the authoritative parameters
    callbacks.onToolBlockUpdated!({
      messageId: "msg-dot",
      id: "tool-dot",
      name: "bash",
      stage: "running",
      parameters: '{"cmd":"ls"}',
    });
    await vi.waitFor(() => {
      const toolBlock = lastValue?.messages[0].blocks.find(
        (b) => b.type === "tool" && b.id === "tool-dot",
      );
      expect(toolBlock).toMatchObject({ stage: "running" });
    });

    // Regression guard: nothing may regress the block back to "streaming"
    // (yellow dot → gray mid-execution) or append a stale chunk to the
    // authoritative parameters. With no throttle window nothing is ever
    // buffered, so nothing can fire late; the negative assertion pins that
    // invariant against future regressions.
    await vi.advanceTimersByTimeAsync(600);
    await expect(
      vi.waitFor(
        () => {
          const tb = lastValue?.messages[0].blocks.find(
            (b) => b.type === "tool" && b.id === "tool-dot",
          );
          expect((tb as { stage?: string } | undefined)?.stage).toBe(
            "streaming",
          );
        },
        { timeout: 300, interval: 50 },
      ),
    ).rejects.toThrow();
    // The block is still running with the authoritative parameters, and the
    // stale chunk was never appended
    const toolBlock = lastValue?.messages[0].blocks.find(
      (b) => b.type === "tool" && b.id === "tool-dot",
    );
    expect(toolBlock).toMatchObject({
      stage: "running",
      parameters: '{"cmd":"ls"}',
    });
  });

  it("applies running updates and tool end immediately in arrival order", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const callbacks = agentCreateArgs.callbacks!;

    const assistantMsg = {
      id: "msg-end",
      role: "assistant" as const,
      blocks: [],
      timestamp: new Date().toISOString(),
    };
    Object.assign(mockAgent, { messages: [assistantMsg] });
    callbacks.onAssistantMessageAdded!("msg-end");
    await vi.waitFor(() => {
      expect(lastValue?.messages).toHaveLength(1);
    });

    callbacks.onToolBlockUpdated!({
      messageId: "msg-end",
      id: "tool-end",
      name: "bash",
      stage: "start",
      parameters: "",
    });
    await vi.waitFor(() => {
      expect(
        lastValue?.messages[0].blocks.some(
          (b) => b.type === "tool" && b.id === "tool-end",
        ),
      ).toBe(true);
    });

    callbacks.onToolBlockUpdated!({
      messageId: "msg-end",
      id: "tool-end",
      stage: "running",
      name: "bash",
      shortResult: "a",
    });
    await vi.waitFor(() => {
      const toolBlock = lastValue?.messages[0].blocks.find(
        (b) => b.type === "tool" && b.id === "tool-end",
      );
      expect((toolBlock as { shortResult?: string }).shortResult).toBe("a");
    });

    // Every running update applies immediately — no queueing.
    callbacks.onToolBlockUpdated!({
      messageId: "msg-end",
      id: "tool-end",
      stage: "running",
      name: "bash",
      shortResult: "a\nb",
    });
    await vi.waitFor(() => {
      const toolBlock = lastValue?.messages[0].blocks.find(
        (b) => b.type === "tool" && b.id === "tool-end",
      );
      expect((toolBlock as { shortResult?: string }).shortResult).toBe("a\nb");
    });

    // `end` carries the authoritative final value and applies immediately
    // after the running updates (arrival order = application order).
    callbacks.onToolBlockUpdated!({
      messageId: "msg-end",
      id: "tool-end",
      stage: "end",
      result: "done",
      success: true,
      shortResult: "final",
    });
    await vi.waitFor(() => {
      const toolBlock = lastValue?.messages[0].blocks.find(
        (b) => b.type === "tool" && b.id === "tool-end",
      );
      expect(toolBlock).toMatchObject({
        stage: "end",
        result: "done",
        success: true,
        shortResult: "final",
      });
    });

    // Let any leftover timer fire — with no throttle window nothing can land
    // after `end`; the final state must not regress.
    await vi.advanceTimersByTimeAsync(600);
    const settled = lastValue?.messages[0].blocks.find(
      (b) => b.type === "tool" && b.id === "tool-end",
    );
    expect(settled).toMatchObject({
      stage: "end",
      result: "done",
      shortResult: "final",
    });
  });

  it("appends post-refresh running updates on top of the authoritative snapshot", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const callbacks = agentCreateArgs.callbacks!;

    // SDK already holds the NEWER value ("final"): pre-refresh CLI values are
    // stale relative to the authoritative snapshot.
    const assistantMsg = {
      id: "msg-refresh-run",
      role: "assistant" as const,
      blocks: [
        {
          type: "tool" as const,
          id: "tool-refresh",
          name: "bash",
          stage: "running" as const,
          parameters: "",
          shortResult: "final",
        },
      ],
      timestamp: new Date().toISOString(),
    };
    Object.assign(mockAgent, { messages: [assistantMsg] });
    callbacks.onAssistantMessageAdded!("msg-refresh-run");
    await vi.waitFor(() => {
      expect(lastValue?.messages).toHaveLength(1);
    });

    // Pre-refresh running update applies immediately.
    callbacks.onToolBlockUpdated!({
      messageId: "msg-refresh-run",
      id: "tool-refresh",
      stage: "running",
      name: "bash",
      shortResult: "partial",
    });
    await vi.waitFor(() => {
      const toolBlock = lastValue?.messages[0].blocks.find(
        (b) => b.type === "tool" && b.id === "tool-refresh",
      );
      expect((toolBlock as { shortResult?: string }).shortResult).toBe(
        "partial",
      );
    });

    // A structural action (e.g. /clear) replaces CLI state with the SDK's
    // authoritative snapshot. With no throttle window there is nothing
    // pending to cancel or flush — pre-refresh values are simply gone.
    Object.assign(mockAgent, {
      clearMessages: vi.fn().mockResolvedValue(undefined),
    });
    await lastValue?.clearMessages();
    await vi.waitFor(() => {
      const toolBlock = lastValue?.messages[0].blocks.find(
        (b) => b.type === "tool" && b.id === "tool-refresh",
      );
      expect((toolBlock as { shortResult?: string }).shortResult).toBe("final");
    });

    // A running update arriving after the refresh appends on top of the
    // snapshot — no lost content, no duplication.
    callbacks.onToolBlockUpdated!({
      messageId: "msg-refresh-run",
      id: "tool-refresh",
      stage: "running",
      name: "bash",
      shortResult: "final\nappended",
    });
    await vi.waitFor(() => {
      const current = lastValue?.messages[0].blocks.find(
        (b) => b.type === "tool" && b.id === "tool-refresh",
      );
      expect((current as { shortResult?: string }).shortResult).toBe(
        "final\nappended",
      );
    });

    // Regression guard: the pre-refresh "partial" must NEVER resurface after
    // the snapshot replaced it (a sync check would early-resolve on
    // uncommitted React work).
    await vi.advanceTimersByTimeAsync(1000);
    await expect(
      vi.waitFor(
        () => {
          const toolBlock = lastValue?.messages[0].blocks.find(
            (b) => b.type === "tool" && b.id === "tool-refresh",
          );
          expect((toolBlock as { shortResult?: string }).shortResult).toBe(
            "partial",
          );
        },
        { timeout: 200, interval: 50 },
      ),
    ).rejects.toThrow();
  });

  it("renders reasoning deltas immediately without a throttle window", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const callbacks = agentCreateArgs.callbacks!;

    // Start with a text block so the reasoning append + in-place update paths
    // both map over a multi-block message
    const assistantMsg = {
      id: "msg-reason",
      role: "assistant" as const,
      blocks: [{ type: "text" as const, content: "pre" }],
      timestamp: new Date().toISOString(),
    };
    Object.assign(mockAgent, { messages: [assistantMsg] });
    callbacks.onAssistantMessageAdded!("msg-reason");
    await vi.waitFor(() => {
      expect(lastValue?.messages).toHaveLength(1);
    });

    // First chunk appends a new reasoning block immediately
    callbacks.onAssistantReasoningUpdated!({
      messageId: "msg-reason",
      chunk: "Th",
      stage: "streaming",
    });
    await vi.waitFor(() => {
      const reasoning = lastValue?.messages[0].blocks.find(
        (b) => b.type === "reasoning",
      ) as { content: string } | undefined;
      expect(reasoning?.content).toBe("Th");
    });

    // Per-delta application (spec 2026-10-15 分流): subsequent chunks land
    // without any timer advance
    callbacks.onAssistantReasoningUpdated!({
      messageId: "msg-reason",
      chunk: "ink",
      stage: "streaming",
    });
    callbacks.onAssistantReasoningUpdated!({
      messageId: "msg-reason",
      chunk: "ing",
      stage: "streaming",
    });
    await vi.waitFor(() => {
      const reasoning = lastValue?.messages[0].blocks.find(
        (b) => b.type === "reasoning",
      ) as { content: string } | undefined;
      expect(reasoning?.content).toBe("Thinking");
    });

    // stage === "end" applies the final signal
    callbacks.onAssistantReasoningUpdated!({
      messageId: "msg-reason",
      chunk: "…",
      stage: "end",
    });
    await vi.waitFor(() => {
      const reasoning = lastValue?.messages[0].blocks.find(
        (b) => b.type === "reasoning",
      ) as { content: string } | undefined;
      expect(reasoning?.content).toBe("Thinking…");
    });

    // Unknown messageId leaves messages untouched
    callbacks.onAssistantReasoningUpdated!({
      messageId: "nonexistent",
      chunk: "x",
      stage: "end",
    });
    expect(lastValue?.messages[0].blocks).toHaveLength(2);
  });

  it("does not double-count the first content chunk when the SDK mutates the shared message in place", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const callbacks = agentCreateArgs.callbacks!;

    const assistantMsg = {
      id: "msg-dup-text",
      role: "assistant" as const,
      blocks: [],
      timestamp: new Date().toISOString(),
    };
    Object.assign(mockAgent, { messages: [assistantMsg] });
    callbacks.onAssistantMessageAdded!("msg-dup-text");
    await vi.waitFor(() => {
      expect(lastValue?.messages).toHaveLength(1);
    });

    // Regression (docs/specs/core/stream-content-updates.md, 2026-08-12): the
    // SDK writes the full accumulated value onto the SAME message block
    // (in-place) BEFORE firing the chunk-delta callback. A consumer that
    // pushed the SDK message object by live reference would read the already
    // updated block and append the delta again — the first chunk ("Hello")
    // appears twice. The consumer must snapshot the message at push time.
    //
    // Note: we must wait for the message object to be REPLACED (the delta
    // reducer commits) before asserting content — a pre-commit render of a
    // live-ref message already shows "Hello" via the in-place mutation, which
    // would satisfy the content assertion without exercising the reducer.
    const sdkMsg = mockAgent.messages[0] as unknown as {
      blocks: Array<{ type: string; content: string; stage: string }>;
    };
    sdkMsg.blocks.push({ type: "text", content: "Hello", stage: "streaming" });
    callbacks.onAssistantContentUpdated!({
      messageId: "msg-dup-text",
      chunk: "Hello",
      stage: "streaming",
    });
    await vi.waitFor(() => {
      // Reducer commit replaces the pushed message with a fresh object
      expect(lastValue?.messages[0]).not.toBe(sdkMsg);
      // Single "Hello", never "HelloHello" (first delta double-counted)
      expect(lastValue!.messages[0].blocks[0]).toEqual({
        type: "text",
        content: "Hello",
        stage: "streaming",
      });
    });

    // State must not share the SDK's message object (live reference)
    expect(lastValue?.messages[0]).not.toBe(mockAgent.messages[0]);
  });

  it("does not double-count the first reasoning chunk when the SDK mutates the shared message in place", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const callbacks = agentCreateArgs.callbacks!;

    const assistantMsg = {
      id: "msg-dup-reason",
      role: "assistant" as const,
      blocks: [],
      timestamp: new Date().toISOString(),
    };
    Object.assign(mockAgent, { messages: [assistantMsg] });
    callbacks.onAssistantMessageAdded!("msg-dup-reason");
    await vi.waitFor(() => {
      expect(lastValue?.messages).toHaveLength(1);
    });

    // Same SDK in-place mutation as the content case — reasoning blocks are
    // updated on the shared message before the delta callback fires
    // ("Let" + accumulated slice → `LetLet me think...` on the CLI pre-fix).
    // The identity wait guards against the pre-commit render already showing
    // "Let" via the in-place mutation (see content test above).
    const sdkMsg = mockAgent.messages[0] as unknown as {
      blocks: Array<{ type: string; content: string; stage: string }>;
    };
    sdkMsg.blocks.push({
      type: "reasoning",
      content: "Let",
      stage: "streaming",
    });
    callbacks.onAssistantReasoningUpdated!({
      messageId: "msg-dup-reason",
      chunk: "Let",
      stage: "streaming",
    });
    await vi.waitFor(() => {
      expect(lastValue?.messages[0]).not.toBe(sdkMsg);
      const reasoning = lastValue?.messages[0].blocks.find(
        (b) => b.type === "reasoning",
      ) as { content: string } | undefined;
      expect(reasoning?.content).toBe("Let");
    });

    // State must not share the SDK's message object (live reference)
    expect(lastValue?.messages[0]).not.toBe(mockAgent.messages[0]);
  });

  it("does not double-count the first content chunk when messageAdded and the first delta land in the same React batch", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const callbacks = agentCreateArgs.callbacks!;

    const assistantMsg = {
      id: "msg-same-batch-text",
      role: "assistant" as const,
      blocks: [] as Array<{
        type: string;
        content: string;
        stage: string;
      }>,
      timestamp: new Date().toISOString(),
    };
    Object.assign(mockAgent, { messages: [assistantMsg] });

    // Regression (2026-08-17): the real SDK fires addAssistantMessage() →
    // appendCurrentMessageContent() back-to-back in the SAME synchronous tick
    // (aiManager.ts onContentDelta). React batches the two setMessages calls
    // and runs the updater functions only at flush time — AFTER the SDK has
    // written the first chunk into the shared message. A snapshot evaluated
    // lazily inside the updater then copies the post-mutation blocks, and the
    // first delta append double-counts the first word ("HelloHello"). The
    // snapshot must be captured eagerly at callback time, pre-mutation. The
    // older double-count tests above await between messageAdded and the delta,
    // which commits the batch before the mutation and misses this hole.
    const sdkMsg = mockAgent.messages[0] as unknown as {
      blocks: Array<{ type: string; content: string; stage: string }>;
    };
    // ── no await between these three calls (real SDK order) ──
    callbacks.onAssistantMessageAdded!("msg-same-batch-text");
    sdkMsg.blocks.push({
      type: "text",
      content: "Hello",
      stage: "streaming",
    });
    callbacks.onAssistantContentUpdated!({
      messageId: "msg-same-batch-text",
      chunk: "Hello",
      stage: "streaming",
    });
    // ───────────────────────────────────────────────────────────

    await vi.waitFor(() => {
      expect(lastValue?.messages).toHaveLength(1);
      const text = lastValue!.messages[0].blocks[0] as
        | { content: string }
        | undefined;
      // Single "Hello", never "HelloHello"
      expect(text?.content).toBe("Hello");
    });
  });

  it("does not double-count the first reasoning chunk when messageAdded and the first delta land in the same React batch", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const callbacks = agentCreateArgs.callbacks!;

    const assistantMsg = {
      id: "msg-same-batch-reason",
      role: "assistant" as const,
      blocks: [] as Array<{
        type: string;
        content: string;
        stage: string;
      }>,
      timestamp: new Date().toISOString(),
    };
    Object.assign(mockAgent, { messages: [assistantMsg] });

    // Same same-tick scenario as the content case, for the reasoning channel.
    // The user-visible symptom: the reasoning stream ends and the CONTENT's
    // first word shows duplicated when the first content delta joins the same
    // batch as messageAdded (short reasoning + immediate content, or coalesced
    // stream reads) — the reasoning first word double-counts under the same
    // mechanism whenever the reasoning delta opens the batch.
    const sdkMsg = mockAgent.messages[0] as unknown as {
      blocks: Array<{ type: string; content: string; stage: string }>;
    };
    callbacks.onAssistantMessageAdded!("msg-same-batch-reason");
    sdkMsg.blocks.push({
      type: "reasoning",
      content: "Let",
      stage: "streaming",
    });
    callbacks.onAssistantReasoningUpdated!({
      messageId: "msg-same-batch-reason",
      chunk: "Let",
      stage: "streaming",
    });

    await vi.waitFor(() => {
      expect(lastValue?.messages).toHaveLength(1);
      const reasoning = lastValue?.messages[0].blocks.find(
        (b) => b.type === "reasoning",
      ) as { content: string } | undefined;
      // Single "Let", never "LetLet"
      expect(reasoning?.content).toBe("Let");
    });
  });

  it("does not double-count when reasoning ends and the first content chunk joins the same batch", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const callbacks = agentCreateArgs.callbacks!;

    const assistantMsg = {
      id: "msg-reason-to-content",
      role: "assistant" as const,
      blocks: [] as Array<{
        type: string;
        content: string;
        stage: string;
      }>,
      timestamp: new Date().toISOString(),
    };
    Object.assign(mockAgent, { messages: [assistantMsg] });

    // User's reported scenario: reasoning stream ends, the content that follows
    // shows its first word duplicated. All SDK calls below are synchronous in
    // one tick — messageAdded, reasoning mutation + delta, then the reasoning
    // finalize + content mutation + first content delta (appendCurrentMessage
    // Content finalizes the reasoning block first). Neither channel may
    // double-count.
    const sdkMsg = mockAgent.messages[0] as unknown as {
      blocks: Array<{ type: string; content: string; stage: string }>;
    };
    callbacks.onAssistantMessageAdded!("msg-reason-to-content");
    sdkMsg.blocks.push({
      type: "reasoning",
      content: "Let me think",
      stage: "streaming",
    });
    callbacks.onAssistantReasoningUpdated!({
      messageId: "msg-reason-to-content",
      chunk: "Let me think",
      stage: "streaming",
    });
    // Reasoning finalized, content begins (appendCurrentMessageContent)
    sdkMsg.blocks[0].stage = "end";
    callbacks.onAssistantReasoningUpdated!({
      messageId: "msg-reason-to-content",
      chunk: "",
      stage: "end",
    });
    sdkMsg.blocks.push({
      type: "text",
      content: "Hello world",
      stage: "streaming",
    });
    callbacks.onAssistantContentUpdated!({
      messageId: "msg-reason-to-content",
      chunk: "Hello world",
      stage: "streaming",
    });

    await vi.waitFor(() => {
      expect(lastValue?.messages).toHaveLength(1);
      const reasoning = lastValue?.messages[0].blocks.find(
        (b) => b.type === "reasoning",
      ) as { content: string; stage: string } | undefined;
      expect(reasoning?.content).toBe("Let me think");
      expect(reasoning?.stage).toBe("end");
      const text = lastValue?.messages[0].blocks.find(
        (b) => b.type === "text",
      ) as { content: string } | undefined;
      // "Hello world", never "HelloHello world"
      expect(text?.content).toBe("Hello world");
    });
  });

  it("does not duplicate content when a full-list refresh interleaves mid-stream", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const callbacks = agentCreateArgs.callbacks!;

    const assistantMsg = {
      id: "msg-refresh",
      role: "assistant" as const,
      blocks: [],
      timestamp: new Date().toISOString(),
    };
    Object.assign(mockAgent, { messages: [assistantMsg] });
    callbacks.onAssistantMessageAdded!("msg-refresh");
    await vi.waitFor(() => {
      expect(lastValue?.messages).toHaveLength(1);
    });

    // Regression (docs/specs/core/stream-content-updates.md, 2026-08-17
    // 竞态): streaming deltas must never re-append a pre-refresh chunk on top
    // of the authoritative snapshot ("Let me" + " me" = "Let me me"). Every
    // delta applies immediately (no throttle window since 2026-10-15), so the
    // snapshot replacement simply supersedes what was applied — nothing is
    // pending to be flushed after the pull.
    const sdkMsg = mockAgent.messages[0] as unknown as {
      blocks: Array<{ type: string; content: string; stage: string }>;
    };
    sdkMsg.blocks.push({
      type: "reasoning",
      content: "Let",
      stage: "streaming",
    });
    callbacks.onAssistantReasoningUpdated!({
      messageId: "msg-refresh",
      chunk: "Let",
      stage: "streaming",
    });
    await vi.waitFor(() => {
      const reasoning = lastValue?.messages[0].blocks.find(
        (b) => b.type === "reasoning",
      ) as { content: string } | undefined;
      expect(reasoning?.content).toBe("Let");
    });

    // SDK accumulates to "Let me" and fires the delta — applied immediately
    sdkMsg.blocks[0].content = "Let me";
    callbacks.onAssistantReasoningUpdated!({
      messageId: "msg-refresh",
      chunk: " me",
      stage: "streaming",
    });
    await vi.waitFor(() => {
      const reasoning = lastValue?.messages[0].blocks.find(
        (b) => b.type === "reasoning",
      ) as { content: string } | undefined;
      expect(reasoning?.content).toBe("Let me");
    });

    // A structural action (e.g. /clear) replaces CLI state with a full
    // snapshot of the SDK's authoritative messages mid-stream. With no
    // throttle window nothing is pending: the pre-pull delta (" me") was
    // already applied and is contained in the snapshot, and post-pull deltas
    // append on top of it.
    Object.assign(mockAgent, {
      clearMessages: vi.fn().mockResolvedValue(undefined),
    });
    await lastValue?.clearMessages();
    await vi.waitFor(() => {
      const reasoning = lastValue?.messages[0].blocks.find(
        (b) => b.type === "reasoning",
      ) as { content: string } | undefined;
      expect(reasoning?.content).toBe("Let me");
    });

    // Let any leftover cooldown timer (without the snapshot-safe cancel) fire —
    // the content must stay byte-identical to the SDK's authoritative content,
    // never "Let me me"
    vi.advanceTimersByTime(1000);
    await vi.waitFor(() => {
      const reasoning = lastValue?.messages[0].blocks.find(
        (b) => b.type === "reasoning",
      ) as { content: string } | undefined;
      expect(reasoning?.content).toBe("Let me");
    });
  });

  it("updates tasks only when the task list actually changes", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const callbacks = agentCreateArgs.callbacks!;

    const tasks = [
      { id: "t1", subject: "Task 1", status: "pending" },
    ] as unknown as Task[];
    callbacks.onTasksChange!(tasks);
    await vi.waitFor(() => {
      expect(lastValue?.tasks).toEqual(tasks);
    });

    // Identical task list → reducer keeps the previous reference
    const before = lastValue?.tasks;
    callbacks.onTasksChange!([
      { id: "t1", subject: "Task 1", status: "pending" },
    ] as unknown as Task[]);
    await vi.waitFor(() => {
      expect(lastValue?.tasks).toBe(before);
    });

    // A task status change replaces the list
    callbacks.onTasksChange!([
      { id: "t1", subject: "Task 1", status: "running" },
    ] as unknown as Task[]);
    await vi.waitFor(() => {
      expect(lastValue?.tasks[0].status).toBe("running");
    });

    // A length change replaces the list
    callbacks.onTasksChange!([
      ...tasks,
      { id: "t2", subject: "Task 2", status: "pending" },
    ] as unknown as Task[]);
    await vi.waitFor(() => {
      expect(lastValue?.tasks).toHaveLength(2);
    });
  });

  it("forceRemount writes a full screen clear and increments remountKey on every call", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    const { useStdout } = await import("ink");
    const writeSpy = vi.fn((_data: string, callback?: () => void) => {
      callback?.();
    });
    vi.mocked(useStdout).mockReturnValue({
      stdout: {
        write: writeSpy,
      } as unknown as { write: (data: string, callback?: () => void) => void },
    } as unknown as ReturnType<typeof useStdout>);

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    const initialRemountKey = lastValue?.remountKey;

    // No throttling: every call writes the screen-clear escape sequence
    // and bumps the remount key (Static items re-render).
    lastValue?.forceRemount();
    lastValue?.forceRemount();

    await vi.waitFor(() => {
      expect(writeSpy).toHaveBeenCalledTimes(2);
      expect(writeSpy).toHaveBeenCalledWith(
        "\u001b[2J\u001b[3J\u001b[0;0H",
        expect.any(Function),
      );
      expect(lastValue?.remountKey).toBe(initialRemountKey! + 2);
    });
  });

  it("displays queued messages from SDK via onQueuedMessagesChange callback", async () => {
    let lastValue: ChatContextType | undefined;
    const onHookValue = (val: ChatContextType) => {
      lastValue = val;
    };

    renderWithProvider(onHookValue);

    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    const agentCreateArgs = vi.mocked(Agent.create).mock.calls[0][0];
    const callbacks = agentCreateArgs.callbacks!;

    // Simulate the SDK queueing a message (via onQueuedMessagesChange)
    callbacks.onQueuedMessagesChange!([{ content: "msg2" }]);

    await vi.waitFor(() => {
      expect(lastValue?.queuedMessages).toHaveLength(1);
      expect(lastValue?.queuedMessages[0].content).toBe("msg2");
    });

    // Simulate the SDK dequeuing (message sent, queue emptied)
    callbacks.onQueuedMessagesChange!([]);

    await vi.waitFor(() => {
      expect(lastValue?.queuedMessages).toHaveLength(0);
    });
  });

  describe("/add-dir", () => {
    const lastAssistantText = (val?: ChatContextType): string => {
      const msgs = val?.messages ?? [];
      const last = msgs[msgs.length - 1];
      const block = last?.blocks.find((b) => b.type === "text");
      return (block as { content?: string } | undefined)?.content ?? "";
    };

    it("bare command shows usage and current additional directories", async () => {
      vi.mocked(mockAgent.getAdditionalDirectories).mockReturnValue([
        "/opt/shared",
      ]);
      let lastValue: ChatContextType | undefined;
      const onHookValue = (val: ChatContextType) => {
        lastValue = val;
      };

      renderWithProvider(onHookValue);

      await vi.waitFor(() => {
        expect(lastValue).toBeDefined();
      });

      await lastValue!.addDir();

      await vi.waitFor(() => {
        const content = lastAssistantText(lastValue);
        expect(content).toContain("Usage: /add-dir <path> [--remember]");
        expect(content).toContain("Additional working directories:");
        expect(content).toContain("  - /opt/shared");
      });
      expect(mockAgent.getAdditionalDirectories).toHaveBeenCalled();
      expect(mockAgent.addAdditionalDirectory).not.toHaveBeenCalled();
    });

    it("adds a directory session-level without persistence by default", async () => {
      mockAgent.addAdditionalDirectory.mockResolvedValue({
        resultType: "success",
        absolutePath: "/opt/config",
      });
      let lastValue: ChatContextType | undefined;
      const onHookValue = (val: ChatContextType) => {
        lastValue = val;
      };

      renderWithProvider(onHookValue);

      await vi.waitFor(() => {
        expect(lastValue).toBeDefined();
      });

      await lastValue!.addDir("./config");

      expect(mockAgent.addAdditionalDirectory).toHaveBeenCalledWith(
        "./config",
        {
          remember: false,
        },
      );
      await vi.waitFor(() => {
        const content = lastAssistantText(lastValue);
        expect(content).toContain("Added /opt/config to the session Safe Zone");
        expect(content).not.toContain("remembered");
      });
    });

    it("persists the directory when --remember is passed", async () => {
      mockAgent.addAdditionalDirectory.mockResolvedValue({
        resultType: "success",
        absolutePath: "/opt/config",
      });
      let lastValue: ChatContextType | undefined;
      const onHookValue = (val: ChatContextType) => {
        lastValue = val;
      };

      renderWithProvider(onHookValue);

      await vi.waitFor(() => {
        expect(lastValue).toBeDefined();
      });

      await lastValue!.addDir("./config --remember");

      expect(mockAgent.addAdditionalDirectory).toHaveBeenCalledWith(
        "./config",
        {
          remember: true,
        },
      );
      await vi.waitFor(() => {
        expect(lastAssistantText(lastValue)).toContain(" (remembered)");
      });
    });

    it("tells the user when the path does not exist", async () => {
      mockAgent.addAdditionalDirectory.mockResolvedValue({
        resultType: "pathNotFound",
        directoryPath: "/opt/missing",
        absolutePath: "/opt/missing",
      });
      let lastValue: ChatContextType | undefined;
      const onHookValue = (val: ChatContextType) => {
        lastValue = val;
      };

      renderWithProvider(onHookValue);

      await vi.waitFor(() => {
        expect(lastValue).toBeDefined();
      });

      await lastValue!.addDir("/opt/missing --remember");

      await vi.waitFor(() => {
        expect(lastAssistantText(lastValue)).toContain(
          "Path /opt/missing was not found.",
        );
      });
    });

    it("points at the parent directory when the path is a file", async () => {
      mockAgent.addAdditionalDirectory.mockResolvedValue({
        resultType: "notADirectory",
        directoryPath: "/opt/config.json",
        absolutePath: "/opt/config.json",
      });
      let lastValue: ChatContextType | undefined;
      const onHookValue = (val: ChatContextType) => {
        lastValue = val;
      };

      renderWithProvider(onHookValue);

      await vi.waitFor(() => {
        expect(lastValue).toBeDefined();
      });

      await lastValue!.addDir("/opt/config.json");

      await vi.waitFor(() => {
        expect(lastAssistantText(lastValue)).toContain(
          "Did you mean to add the parent directory /opt?",
        );
      });
    });

    it("reports a directory that is already reachable", async () => {
      mockAgent.addAdditionalDirectory.mockResolvedValue({
        resultType: "alreadyInWorkingDirectory",
        directoryPath: "/repo/src",
        workingDir: "/repo",
      });
      let lastValue: ChatContextType | undefined;
      const onHookValue = (val: ChatContextType) => {
        lastValue = val;
      };

      renderWithProvider(onHookValue);

      await vi.waitFor(() => {
        expect(lastValue).toBeDefined();
      });

      await lastValue!.addDir("/repo/src");

      await vi.waitFor(() => {
        expect(lastAssistantText(lastValue)).toContain(
          "is already accessible within the working directory /repo.",
        );
      });
    });
  });

  describe("/rename", () => {
    const lastAssistantText = (val?: ChatContextType): string => {
      const msgs = val?.messages ?? [];
      const last = msgs[msgs.length - 1];
      const block = last?.blocks.find((b) => b.type === "text");
      return (block as { content?: string } | undefined)?.content ?? "";
    };

    it("sets the session title, trimming surrounding whitespace", async () => {
      let lastValue: ChatContextType | undefined;
      renderWithProvider((val) => {
        lastValue = val;
      });

      await vi.waitFor(() => {
        expect(lastValue).toBeDefined();
      });

      await lastValue!.renameSession("  My title  ");

      expect(mockAgent.renameSession).toHaveBeenCalledWith("My title");
      await vi.waitFor(() => {
        expect(lastAssistantText(lastValue)).toContain(
          'Conversation renamed to "My title"',
        );
      });
    });

    it("only shows the usage hint for a bare /rename", async () => {
      let lastValue: ChatContextType | undefined;
      renderWithProvider((val) => {
        lastValue = val;
      });

      await vi.waitFor(() => {
        expect(lastValue).toBeDefined();
      });

      await lastValue!.renameSession();
      await lastValue!.renameSession("   ");

      expect(mockAgent.renameSession).not.toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(lastAssistantText(lastValue)).toContain(
          "Usage: /rename <title>",
        );
      });
    });

    it("reports a failed rename instead of pretending it worked", async () => {
      vi.mocked(mockAgent.renameSession).mockRejectedValueOnce(
        new Error("disk full"),
      );
      let lastValue: ChatContextType | undefined;
      renderWithProvider((val) => {
        lastValue = val;
      });

      await vi.waitFor(() => {
        expect(lastValue).toBeDefined();
      });

      await lastValue!.renameSession("My title");

      await vi.waitFor(() => {
        expect(lastAssistantText(lastValue)).toContain(
          "Failed to rename conversation: disk full",
        );
      });
    });
  });

  /**
   * `/focus [on|off]`：本会话的临时覆盖，不落盘（spec ui/focus-view.md 场景 1
   * 的两层模型）。持久默认值是 settings.json 的 `viewMode`，所以这里只验「改的是
   * 这一层」，以及参数不认识时不猜用户意思。
   */
  describe("/focus", () => {
    const withProvider = async () => {
      let lastValue: ChatContextType | undefined;
      renderWithProvider((val) => {
        lastValue = val;
      });
      await vi.waitFor(() => {
        expect(lastValue).toBeDefined();
      });
      return {
        get: () => lastValue as ChatContextType,
      };
    };

    it("on/off 显式设定，裸命令取反", async () => {
      const ctx = await withProvider();

      ctx.get().toggleFocusView("on");
      await vi.waitFor(() => {
        expect(ctx.get().focusView).toBe(true);
        expect(ctx.get().hint).toBe("聚焦视图：开");
      });

      ctx.get().toggleFocusView(); // 裸命令
      await vi.waitFor(() => {
        expect(ctx.get().focusView).toBe(false);
        expect(ctx.get().hint).toBe("聚焦视图：关");
      });

      ctx.get().toggleFocusView("off");
      await vi.waitFor(() => {
        expect(ctx.get().focusView).toBe(false);
      });
    });

    it("切换档位时整屏重印，重复设成同一档则不清屏", async () => {
      const ctx = await withProvider();
      const before = ctx.get().remountKey;

      // 全量与折叠两份列表长度不同，Ink 的 <Static> 游标套过去只会重印/漏印，
      // 所以切档要整屏重来（与 Ctrl+O 同一条路）。
      ctx.get().toggleFocusView("on");
      await vi.waitFor(() => {
        expect(ctx.get().focusView).toBe(true);
      });
      expect(ctx.get().remountKey).toBe(before + 1);

      // 已经是这一档：状态没变，屏幕也不该被清掉。
      ctx.get().toggleFocusView("on");
      await vi.waitFor(() => {
        expect(ctx.get().hint).toBe("聚焦视图：开");
      });
      expect(ctx.get().remountKey).toBe(before + 1);
    });

    it("换到另一条会话（/resume）后回到持久默认", async () => {
      const ctx = await withProvider();
      ctx.get().toggleFocusView("on");
      await vi.waitFor(() => {
        expect(ctx.get().focusView).toBe(true);
      });

      // 真 agent 载入另一条会话时会经 `messageManager.setSessionId` 回调这一条
      // （`/focus` 的复位就挂在那个唯一信号上），mock 也得照做。
      const callbacks = vi.mocked(Agent.create).mock.calls[0][0].callbacks!;
      vi.mocked(mockAgent.restoreSession).mockImplementation(async () => {
        mockAgent.sessionId = "target-session";
        callbacks.onSessionIdChange!("target-session");
      });
      await ctx.get().resumeSession("target-session");

      await vi.waitFor(() => {
        expect(ctx.get().sessionId).toBe("target-session");
        // 覆盖只对当时那条会话有效（spec focus-view 边界「恢复与跨端」）。
        expect(ctx.get().focusView).toBe(false);
      });
    });

    it("参数不认识时只提示用法，不动当前状态", async () => {
      const ctx = await withProvider();

      ctx.get().toggleFocusView("maybe");

      await vi.waitFor(() => {
        expect(ctx.get().hint).toBe("用法：/focus [on|off]");
        expect(ctx.get().focusView).toBe(false);
      });
    });
  });
});
