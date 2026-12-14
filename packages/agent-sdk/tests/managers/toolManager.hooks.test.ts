import { describe, it, expect, beforeEach, vi } from "vitest";
import { ToolManager } from "../../src/managers/toolManager.js";
import { McpManager } from "../../src/managers/mcpManager.js";
import { HookManager } from "../../src/managers/hookManager.js";
import { HookMatcher } from "../../src/utils/hookMatcher.js";
import { Container } from "../../src/utils/container.js";
import { HookBlockedToolError } from "../../src/types/hooks.js";
import { MOD_LIMITS } from "../../src/types/mods.js";
import type { ModManager } from "../../src/managers/modManager.js";
import type { ToolContext, ToolPlugin } from "../../src/tools/types.js";
import * as hookService from "../../src/services/hook.js";

vi.mock("../../src/utils/globalLogger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("../../src/services/hook.js", async () => {
  const actual = (await vi.importActual(
    "../../src/services/hook.js",
  )) as Record<string, unknown>;
  return {
    ...actual,
    executeCommand: vi.fn(),
    isCommandSafe: vi.fn().mockReturnValue(true),
  };
});
const mockExecuteCommand = vi.mocked(hookService.executeCommand);

const PRE_BLOCKED = {
  success: false,
  exitCode: 2,
  stdout: "",
  stderr: "Blocked by policy",
  duration: 5,
  timedOut: false,
};

const POST_BLOCKED = {
  success: false,
  exitCode: 2,
  stdout: "",
  stderr: "Needs formatting",
  duration: 5,
  timedOut: false,
};

function build(
  options: {
    execute?: ToolPlugin["execute"];
    /** Register the fake the way `initializeBuiltInTools` does (validation on). */
    builtIn?: boolean;
    /** The JSON Schema the fake declares for the model. */
    parameters?: Record<string, unknown>;
    /** 容器里接一个 ModManager 替身（`tool.call` 的派发点）。 */
    dispatchToolCall?: (
      event: unknown,
      options?: { run?: () => Promise<unknown> },
    ) => Promise<{
      deny?: string;
      result?: unknown;
    }>;
    /** 这个工具是不是插件自己注册的（`{ result }` 与「没人接」都靠它）。 */
    ownsTool?: (name: string) => boolean;
    /** 影子事件的观察点（`classic.PostToolUse` 族）。 */
    notifyMods?: (event: string, payload: unknown) => void;
  } = {},
) {
  const container = new Container();
  const execute =
    options.execute ??
    vi.fn().mockResolvedValue({ success: true, content: "done" });

  const mockMessageManager = {
    addUserMessage: vi.fn(),
    addNoticeBlock: vi.fn(),
    getSessionId: vi.fn().mockReturnValue("session-1"),
    getTranscriptPath: vi.fn().mockReturnValue("/tmp/transcript.jsonl"),
  };

  const hookManager = new HookManager(
    container,
    "/test/workdir",
    new HookMatcher(),
  );

  const mockMcpManager = {
    isMcpTool: vi.fn().mockReturnValue(false),
    executeMcpToolByRegistry: vi.fn(),
    getMcpToolPlugins: vi.fn().mockReturnValue([]),
    getMcpToolsConfig: vi.fn().mockReturnValue([]),
    getMcpToolOutputSchemas: vi.fn().mockReturnValue(new Map()),
  };

  const permissionManager = {
    isToolDenied: vi.fn().mockReturnValue(false),
    getCurrentEffectiveMode: vi.fn().mockReturnValue("default"),
    getPlanFilePath: vi.fn().mockReturnValue(undefined),
    // 记录侧按 tool_use id 把权限结论取走；这些用例没有结论可给。
    takePermissionDecision: vi.fn().mockReturnValue(undefined),
    // 插件注册的工具要在 `ToolManager` 里自己问一次权限（内置工具各自在
    // `execute` 里问）。默认放行，要拦的用例自己改 `checkPermission`。
    createContext: vi.fn((toolName: string) => ({ toolName })),
    checkPermission: vi.fn(
      async (): Promise<{ behavior: string; message?: string }> => ({
        behavior: "allow",
      }),
    ),
  };
  container.register("PermissionManager", permissionManager);
  container.register("TaskManager", {});
  container.register("ReversionManager", {});
  container.register("BackgroundTaskManager", {});
  container.register("ForegroundTaskManager", {});
  container.register("LspManager", {});
  container.register("McpManager", mockMcpManager as unknown as McpManager);
  container.register("MessageManager", mockMessageManager);
  container.register("HookManager", hookManager);
  if (options.dispatchToolCall || options.notifyMods) {
    container.register("ModManager", {
      dispatchToolCall: options.dispatchToolCall ?? (async () => ({})),
      notifyMods: options.notifyMods ?? vi.fn(),
      ownsTool: options.ownsTool ?? (() => false),
      currentPermissionMode: () => "default",
    } as unknown as ModManager);
  }

  const toolManager = new ToolManager({ container });
  toolManager.register(
    {
      name: "FakeTool",
      config: {
        type: "function",
        function: {
          name: "FakeTool",
          description: "",
          parameters: options.parameters ?? {},
        },
      } as ToolPlugin["config"],
      execute: execute as ToolPlugin["execute"],
    },
    { builtIn: options.builtIn === true },
  );

  hookManager.loadConfiguration({
    PreToolUse: [
      {
        matcher: "FakeTool",
        hooks: [{ type: "command", command: "guard.sh" }],
      },
    ],
    PostToolUse: [
      {
        matcher: "FakeTool",
        hooks: [{ type: "command", command: "lint.sh" }],
      },
    ],
  });

  const context = {
    workdir: "/test/workdir",
    // 模型消息里那次调用的 id：影子事件按 CC 的形状转成 `tool_use_id`。
    toolCallId: "call_1",
  } as unknown as ToolContext;

  return {
    toolManager,
    hookManager,
    execute,
    mockMessageManager,
    context,
    mockMcpManager,
    permissionManager,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockExecuteCommand.mockResolvedValue({
    success: true,
    exitCode: 0,
    stdout: "",
    stderr: "",
    duration: 5,
    timedOut: false,
  });
});

describe("ToolManager built-in funnel runs tool-event hooks", () => {
  it("blocks a built-in in PreToolUse without executing it", async () => {
    const { toolManager, execute, context } = build();
    mockExecuteCommand.mockResolvedValue(PRE_BLOCKED);

    const result = await toolManager.execute("FakeTool", { a: 1 }, context);

    expect(result).toEqual({
      success: false,
      content: "PreToolUse:FakeTool hook error: Blocked by policy",
      error: "PreToolUse:FakeTool hook error: Blocked by policy",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("runs the tool and keeps its result when PreToolUse allows the call", async () => {
    const { toolManager, execute, context } = build();

    const result = await toolManager.execute("FakeTool", { a: 1 }, context);

    expect(result).toEqual({ success: true, content: "done" });
    expect(execute).toHaveBeenCalledOnce();
    expect(mockExecuteCommand).toHaveBeenCalledWith(
      "guard.sh",
      expect.objectContaining({ event: "PreToolUse", toolName: "FakeTool" }),
      undefined,
    );
  });

  it("injects a PostToolUse block without rewriting the tool result", async () => {
    const { toolManager, mockMessageManager, context } = build();
    mockExecuteCommand.mockImplementation(
      async (_command: unknown, ctx: unknown) =>
        (ctx as { event: string }).event === "PostToolUse"
          ? POST_BLOCKED
          : { ...PRE_BLOCKED, exitCode: 0, success: true, stderr: "" },
    );

    const result = await toolManager.execute("FakeTool", { a: 1 }, context);

    expect(result).toEqual({ success: true, content: "done" });
    expect(mockMessageManager.addUserMessage).toHaveBeenCalledWith({
      content:
        'PostToolUse:FakeTool hook blocking error from command: "lint.sh": Needs formatting',
      isMeta: true,
    });
  });

  it("runs PostToolUse hooks even when the tool itself failed", async () => {
    const { toolManager, mockMessageManager, context } = build({
      execute: vi.fn().mockRejectedValue(new Error("disk full")),
    });
    mockExecuteCommand.mockImplementation(
      async (_command: unknown, ctx: unknown) =>
        (ctx as { event: string }).event === "PostToolUse"
          ? POST_BLOCKED
          : { ...PRE_BLOCKED, exitCode: 0, success: true, stderr: "" },
    );

    const result = await toolManager.execute("FakeTool", {}, context);

    expect(result).toEqual({ success: false, content: "", error: "disk full" });
    expect(mockMessageManager.addUserMessage).toHaveBeenCalledOnce();
  });

  // spec「拦下一次工具调用」：`tool.call` 在执行之前就问，`next(e)` 才是执行
  // 本身。
  it("tool.call 拿到工具名、调用 id、顶层铺开的参数与执行体", async () => {
    const dispatchToolCall = vi.fn(async () => ({}));
    const { toolManager, execute, context } = build({
      dispatchToolCall,
    });

    await toolManager.execute("FakeTool", { a: 1 }, context);

    expect(dispatchToolCall).toHaveBeenCalledWith(
      {
        a: 1,
        tool: "FakeTool",
        tool_use_id: expect.any(String),
        input: { a: 1 },
      },
      // `next(e)` 走到链尾就是真执行：执行体随事件一起交下去。
      expect.objectContaining({ run: expect.any(Function) }),
    );
    // 插件没调 `next(e)`：工具照样由宿主跑掉。
    expect(execute).toHaveBeenCalledOnce();
  });

  it("插件在 tool.call 里拦下时不执行工具，模型收到那段文本", async () => {
    const { toolManager, execute, context } = build({
      dispatchToolCall: vi.fn(async () => ({
        deny: "rm -rf 太危险，改用删除单文件",
      })),
    });

    const result = await toolManager.execute("FakeTool", { a: 1 }, context);

    expect(result).toEqual({
      success: false,
      content: "rm -rf 太危险，改用删除单文件",
      error: "rm -rf 太危险，改用删除单文件",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("tool.call 的 next(e) 走到链尾时真执行：工具只跑一次，mod 能改写结果", async () => {
    const dispatchToolCall = vi.fn(
      async (_event: unknown, options?: { run?: () => Promise<unknown> }) => {
        const below = (await options!.run!()) as {
          success: boolean;
          content: string;
        };
        return { result: { ...below, content: `${below.content} (checked)` } };
      },
    );
    const { toolManager, execute, context } = build({
      dispatchToolCall,
    });

    const result = await toolManager.execute("FakeTool", { a: 1 }, context);

    // 执行发生了，而且只有一次：mod 拿到的是真结果。
    expect(execute).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ success: true, content: "done (checked)" });
  });

  it("mod 的 next(e) 不能绕过 settings 的 PreToolUse：被拦时工具不执行", async () => {
    const dispatchToolCall = vi.fn(
      async (_event: unknown, options?: { run?: () => Promise<unknown> }) => ({
        result: await options!.run!(),
      }),
    );
    const { toolManager, execute, context } = build({ dispatchToolCall });
    mockExecuteCommand.mockResolvedValue(PRE_BLOCKED);

    const result = await toolManager.execute("FakeTool", { a: 1 }, context);

    expect(execute).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: false,
      content: "PreToolUse:FakeTool hook error: Blocked by policy",
      error: "PreToolUse:FakeTool hook error: Blocked by policy",
    });
  });

  it("插件替自己注册的工具答了结果：交回模型，但 settings 的 Pre/PostToolUse 照跑", async () => {
    // spec「把我们自己的工具交给模型」：`mcp__<plugin>__*` 没有宿主侧执行体，
    // 结果只能由那条 `tool.call` 给；但 `settings.json` 里的 PreToolUse /
    // PostToolUse 与真 MCP 工具同一条承诺 —— 用户按 `mcp__.*` 写的拒绝与审计
    // 对它们必须有效。
    const { toolManager, execute, context } = build({
      dispatchToolCall: vi.fn(async () => ({
        result: { id: 7, title: "登录坏了" },
      })),
      ownsTool: () => true,
    });

    const result = await toolManager.execute("FakeTool", { a: 1 }, context);

    expect(result).toEqual({
      success: true,
      content: JSON.stringify({ id: 7, title: "登录坏了" }, null, 2),
    });
    expect(execute).not.toHaveBeenCalled();
    expect(mockExecuteCommand).toHaveBeenCalledWith(
      "guard.sh",
      expect.objectContaining({ event: "PreToolUse", toolName: "FakeTool" }),
      undefined,
    );
    expect(mockExecuteCommand).toHaveBeenCalledWith(
      "lint.sh",
      expect.objectContaining({ event: "PostToolUse", toolName: "FakeTool" }),
      undefined,
    );
  });

  it("插件注册的工具被 PreToolUse 拦下时，结果不交给模型", async () => {
    const { toolManager, context } = build({
      dispatchToolCall: vi.fn(async () => ({ result: { id: 7 } })),
      ownsTool: () => true,
    });
    mockExecuteCommand.mockResolvedValue(PRE_BLOCKED);

    const result = await toolManager.execute("FakeTool", { a: 1 }, context);

    expect(result).toEqual({
      success: false,
      content: "PreToolUse:FakeTool hook error: Blocked by policy",
      error: "PreToolUse:FakeTool hook error: Blocked by policy",
    });
  });

  it("插件注册的工具没人认领：按 { result: null } 答，并记一条 warn", async () => {
    const { toolManager, execute, context } = build({
      dispatchToolCall: vi.fn(async () => ({})),
      ownsTool: () => true,
    });

    const result = await toolManager.execute("FakeTool", { a: 1 }, context);

    expect(result).toEqual({ success: true, content: "null" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("插件注册的工具要过一次审批：拒绝了就不把结果交给模型", async () => {
    // spec「把我们自己的工具交给模型」：名字带 `mcp__` 前缀就是为了走 MCP 那条
    // 审批路 —— 用户看得见、能拒。
    const { toolManager, permissionManager, context } = build({
      dispatchToolCall: vi.fn(async () => ({ result: { id: 7 } })),
      ownsTool: () => true,
    });
    permissionManager.checkPermission.mockResolvedValueOnce({
      behavior: "deny",
      message: "用户拒了",
    });

    const result = await toolManager.execute("FakeTool", { a: 1 }, context);

    expect(result).toEqual({
      success: false,
      content: "FakeTool 的调用被拒绝：用户拒了",
      error: "FakeTool 的调用被拒绝：用户拒了",
    });
  });

  it("插件在 tool.call 里不放行时不执行工具", async () => {
    const { toolManager, execute, context } = build({
      dispatchToolCall: vi.fn(async () => ({ deny: "先 pull 一下" })),
    });

    const result = await toolManager.execute("FakeTool", {}, context);

    expect(result).toEqual({
      success: false,
      content: "先 pull 一下",
      error: "先 pull 一下",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("mod 没调 next 时工具照常执行，抛错也被兜住", async () => {
    const { toolManager, execute, context } = build({
      dispatchToolCall: vi.fn(async () => ({})),
      execute: vi.fn().mockRejectedValue(new Error("disk full")),
    });

    const result = await toolManager.execute("FakeTool", {}, context);

    expect(result).toEqual({ success: false, content: "", error: "disk full" });
    expect(execute).toHaveBeenCalledOnce();
  });

  it("没人调 next 时 PreToolUse 照样拦下（工具根本没跑）", async () => {
    const { toolManager, execute, context } = build({
      dispatchToolCall: vi.fn(async () => ({})),
    });
    mockExecuteCommand.mockResolvedValue(PRE_BLOCKED);

    const result = await toolManager.execute("FakeTool", {}, context);

    expect(result).toEqual({
      success: false,
      content: "PreToolUse:FakeTool hook error: Blocked by policy",
      error: "PreToolUse:FakeTool hook error: Blocked by policy",
    });
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("ToolManager MCP funnel keeps a hook block's wording", () => {
  it("returns the hook's message verbatim when the MCP call was blocked", async () => {
    const { toolManager, context, mockMcpManager } = build();
    mockMcpManager.isMcpTool.mockReturnValue(true);
    mockMcpManager.executeMcpToolByRegistry.mockRejectedValue(
      new HookBlockedToolError("PreToolUse:mcp__srv__t hook error: nope"),
    );

    const result = await toolManager.execute("mcp__srv__t", {}, context);

    expect(result).toEqual({
      success: false,
      content: "PreToolUse:mcp__srv__t hook error: nope",
      error: "PreToolUse:mcp__srv__t hook error: nope",
    });
  });

  it("真 MCP 工具也进 tool.call：插件拦下时不执行工具", async () => {
    // 名字带 `mcp__` 前缀的既有 mod 工具也有真 MCP 工具，两者必须是同一套语义
    // （spec「拦下一次工具调用」说的是「一次工具调用执行之前」，没挑工具从哪来）。
    const dispatchToolCall = vi.fn(async () => ({
      deny: "这个服务器今天不许调",
    }));
    const { toolManager, context, mockMcpManager } = build({
      dispatchToolCall,
    });
    mockMcpManager.isMcpTool.mockReturnValue(true);

    const result = await toolManager.execute("mcp__srv__t", {}, context);

    expect(result).toEqual({
      success: false,
      content: "这个服务器今天不许调",
      error: "这个服务器今天不许调",
    });
    expect(mockMcpManager.executeMcpToolByRegistry).not.toHaveBeenCalled();
    expect(dispatchToolCall).toHaveBeenCalledWith(
      {
        tool: "mcp__srv__t",
        tool_use_id: "call_1",
        input: {},
      },
      expect.objectContaining({ run: expect.any(Function) }),
    );
  });

  it("keeps the content empty for an ordinary MCP failure", async () => {
    const { toolManager, context, mockMcpManager } = build();
    mockMcpManager.isMcpTool.mockReturnValue(true);
    mockMcpManager.executeMcpToolByRegistry.mockRejectedValue(
      new Error("server gone"),
    );

    const result = await toolManager.execute("mcp__srv__t", {}, context);

    expect(result).toEqual({
      success: false,
      content: "",
      error: "server gone",
    });
  });
});

describe("ToolManager 派发影子事件 classic.PostToolUse 族", () => {
  it("成功的调用发 PostToolUse，带上工具名、参数、调用 id 与结果", async () => {
    const notifyMods = vi.fn();
    const { toolManager, context } = build({ notifyMods });

    await toolManager.execute("FakeTool", { a: 1 }, context);

    expect(notifyMods).toHaveBeenCalledWith("classic.PostToolUse", {
      tool_name: "FakeTool",
      tool_input: { a: 1 },
      tool_use_id: "call_1",
      duration_ms: expect.any(Number),
      tool_response: "done",
    });
    expect(notifyMods).not.toHaveBeenCalledWith(
      "classic.PostToolUseFailure",
      expect.anything(),
    );
  });

  it("工具自己报失败时发 PostToolUseFailure，带上错误正文", async () => {
    const notifyMods = vi.fn();
    const { toolManager, context } = build({
      notifyMods,
      execute: vi.fn().mockResolvedValue({
        success: false,
        content: "boom",
        error: "boom",
      }) as unknown as ToolPlugin["execute"],
    });

    await toolManager.execute("FakeTool", { a: 1 }, context);

    expect(notifyMods).toHaveBeenCalledWith("classic.PostToolUseFailure", {
      tool_name: "FakeTool",
      tool_input: { a: 1 },
      tool_use_id: "call_1",
      duration_ms: expect.any(Number),
      error: "boom",
    });
    expect(notifyMods).not.toHaveBeenCalledWith(
      "classic.PostToolUse",
      expect.anything(),
    );
  });

  it("结果按 $.ui.log 的字符限额截断，不把整份输出塞进钩子", async () => {
    const notifyMods = vi.fn();
    const long = "x".repeat(MOD_LIMITS.statusChars + 10);
    const { toolManager, context } = build({
      notifyMods,
      execute: vi.fn().mockResolvedValue({
        success: true,
        content: long,
      }) as unknown as ToolPlugin["execute"],
    });

    await toolManager.execute("FakeTool", {}, context);

    const payload = notifyMods.mock.calls.find(
      (call) => call[0] === "classic.PostToolUse",
    )?.[1] as { tool_response: string };
    expect(payload.tool_response).toBe(
      `${"x".repeat(MOD_LIMITS.statusChars)}…`,
    );
  });
});

describe("ToolManager checks built-in arguments before running the tool", () => {
  const SCHEMA = {
    type: "object",
    properties: { taskId: { type: "string" } },
    required: ["taskId"],
  };

  it("refuses a call whose arguments do not match the declared schema", async () => {
    const { toolManager, execute, context } = build({
      builtIn: true,
      parameters: SCHEMA,
    });

    const result = await toolManager.execute("FakeTool", { id: "2" }, context);

    expect(result).toEqual({
      success: false,
      content: [
        "FakeTool failed due to the following issues:",
        "The required parameter `taskId` is missing",
        "An unexpected parameter `id` was provided",
      ].join("\n"),
      error: [
        "FakeTool failed due to the following issues:",
        "The required parameter `taskId` is missing",
        "An unexpected parameter `id` was provided",
      ].join("\n"),
    });
    // The tool never ran, and no hook saw the call: a malformed argument list is
    // neither an execution nor a permission question.
    expect(execute).not.toHaveBeenCalled();
    expect(mockExecuteCommand).not.toHaveBeenCalled();
  });

  it("runs a built-in whose arguments match the declaration", async () => {
    const { toolManager, execute, context } = build({
      builtIn: true,
      parameters: SCHEMA,
    });

    const result = await toolManager.execute(
      "FakeTool",
      { taskId: "2" },
      context,
    );

    expect(result).toEqual({ success: true, content: "done" });
    expect(execute).toHaveBeenCalledOnce();
  });

  it("does not validate a custom tool, whose schema is not wave's contract", async () => {
    const { toolManager, execute, context } = build({ parameters: SCHEMA });

    const result = await toolManager.execute("FakeTool", { id: "2" }, context);

    expect(result).toEqual({ success: true, content: "done" });
    expect(execute).toHaveBeenCalledOnce();
  });
});
