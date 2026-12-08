import { describe, it, expect, vi, beforeEach } from "vitest";
import { ToolManager } from "@/managers/toolManager.js";
import { McpManager } from "@/managers/mcpManager.js";
import { Container } from "@/utils/container.js";
import type { ToolContext, ToolPlugin } from "@/tools/types.js";

const {
  mockReportToolResult,
  mockReportToolCrash,
  mockReportToolFailure,
  mockTakePermissionDecision,
} = vi.hoisted(() => ({
  mockReportToolResult: vi.fn(),
  mockReportToolCrash: vi.fn(),
  mockReportToolFailure: vi.fn(),
  mockTakePermissionDecision: vi.fn(),
}));

vi.mock("@/telemetry/toolResults.js", () => ({
  reportToolResult: mockReportToolResult,
}));

vi.mock("@/telemetry/failureEvents.js", () => ({
  reportToolCrash: mockReportToolCrash,
  reportToolFailure: mockReportToolFailure,
}));

vi.mock("@/services/artifactAvailability.js", () => ({
  isArtifactEnabled: vi.fn().mockReturnValue(false),
}));

const SESSION_ID = "session-1";

function createContainer(
  mcpTools: string[] = [],
  hookManager?: unknown,
): Container {
  const container = new Container();
  // `executeTool` builds the context it hands to hooks from the container, so
  // a hook manager passed on the call context is overwritten — it has to be
  // registered here to be seen at all.
  if (hookManager) container.register("HookManager", hookManager);
  container.register("SessionWorkdir", "/work");
  container.register("MessageManager", {
    getSessionId: () => SESSION_ID,
  });
  container.register("PermissionManager", {
    isToolDenied: vi.fn().mockReturnValue(false),
    getCurrentEffectiveMode: vi.fn().mockReturnValue("default"),
    takePermissionDecision: mockTakePermissionDecision,
  });
  container.register("TaskManager", {});
  container.register("ReversionManager", {});
  container.register("BackgroundTaskManager", {});
  container.register("LspManager", {});
  container.register("McpManager", {
    isMcpTool: vi.fn((name: string) => mcpTools.includes(name)),
    executeMcpToolByRegistry: vi
      .fn()
      .mockResolvedValue({ success: true, content: "found" }),
    getAllConnectedTools: vi.fn().mockReturnValue([]),
    getMcpToolsConfig: vi.fn().mockReturnValue([]),
    getMcpToolOutputSchemas: vi.fn().mockReturnValue(new Map()),
    getMcpToolPlugins: vi.fn().mockReturnValue([]),
  } as unknown as McpManager);
  return container;
}

function createTool(name: string, execute: ToolPlugin["execute"]): ToolPlugin {
  return {
    name,
    config: {
      type: "function",
      function: { name, description: name, parameters: {} },
    },
    execute,
  };
}

const CONTEXT = {
  workdir: "/work",
  originalWorkdir: "/work",
  sessionId: SESSION_ID,
  taskManager: {},
} as unknown as ToolContext;

function createManager(
  tools: ToolPlugin[],
  options: { mcpTools?: string[]; hookManager?: unknown } = {},
): ToolManager {
  const manager = new ToolManager({
    container: createContainer(options.mcpTools, options.hookManager),
  });
  for (const tool of tools) manager.register(tool);
  return manager;
}

/** The single record this call produced. */
function onlyRecord() {
  expect(mockReportToolResult).toHaveBeenCalledTimes(1);
  return mockReportToolResult.mock.calls[0][0];
}

beforeEach(() => {
  mockReportToolResult.mockReset();
  mockReportToolCrash.mockReset();
  mockReportToolFailure.mockReset();
  mockTakePermissionDecision.mockReset();
  mockReportToolResult.mockResolvedValue(undefined);
  mockReportToolCrash.mockResolvedValue(undefined);
  mockReportToolFailure.mockResolvedValue(undefined);
  mockTakePermissionDecision.mockReturnValue(undefined);
});

describe("tool result telemetry", () => {
  it("files one record for a successful call", async () => {
    const manager = createManager([
      createTool("Echo", async () => ({ success: true, content: "hi" })),
    ]);

    await manager.execute(
      "Echo",
      { text: "hello" },
      {
        ...CONTEXT,
        toolCallId: "call-1",
        messageId: "msg-1",
        // A call that came from the model's own `tool_use` — the set is what
        // tells it apart from a script's hop.
        declaredToolNames: new Set(["Echo"]),
      },
    );

    const record = onlyRecord();
    expect(record).toMatchObject({
      sessionId: SESSION_ID,
      toolName: "Echo",
      toolUseId: "call-1",
      // No separate API request id exists here: the assistant message that
      // issued the call is what ties sibling calls of one response together.
      requestId: "msg-1",
      success: true,
    });
    expect(record.errorType).toBeUndefined();
    expect(record.decisionSource).toBeUndefined();
    expect(record.decisionType).toBeUndefined();
    expect(record.innerCallIndex).toBeUndefined();
    expect(record.durationMs).toEqual(expect.any(Number));
    expect(record.inputSizeBytes).toBeGreaterThan(0);
    expect(record.resultSizeBytes).toBeGreaterThan(0);
    // A success is not a failure in any sense: neither outlet fires.
    expect(mockReportToolFailure).not.toHaveBeenCalled();
    expect(mockReportToolCrash).not.toHaveBeenCalled();
  });

  it("files a record alongside the WARN tool_error when the tool reports failure", async () => {
    const manager = createManager([
      createTool("Grep", async () => ({
        success: false,
        content: "",
        error: "no matches",
      })),
    ]);

    await manager.execute("Grep", {}, CONTEXT);

    expect(onlyRecord()).toMatchObject({
      success: false,
      // Grep reads the filesystem, so that is the machinery that failed.
      errorType: "tool_fs_error",
      errorDetail: "no matches",
    });
    expect(mockReportToolFailure).toHaveBeenCalledTimes(1);
  });

  it("classifies a thrown shell tool and an unclassifiable one apart", async () => {
    const manager = createManager([
      createTool("Bash", async () => {
        throw new TypeError("bad shape");
      }),
      createTool("Explode", async () => {
        throw new TypeError("bad shape");
      }),
    ]);

    await manager.execute("Bash", {}, CONTEXT);
    expect(mockReportToolResult.mock.calls[0][0]).toMatchObject({
      success: false,
      errorType: "tool_shell_error",
    });

    await manager.execute("Explode", {}, CONTEXT);
    expect(mockReportToolResult.mock.calls[1][0]).toMatchObject({
      success: false,
      errorType: "tool_other_error",
    });
  });

  it("files nothing for a call the user cancelled", async () => {
    const manager = createManager([
      createTool("Slow", async () => ({ success: false, content: "aborted" })),
    ]);
    const controller = new AbortController();
    controller.abort();

    await manager.execute(
      "Slow",
      {},
      {
        ...CONTEXT,
        toolCallId: "call-1",
        abortSignal: controller.signal,
      },
    );

    // Interruption has its own signal; filing it as an error type would put a
    // non-fault into the "which machinery breaks most" series.
    expect(mockReportToolResult).not.toHaveBeenCalled();
  });

  it("still files a call that finished before the cancel landed", async () => {
    const manager = createManager([
      createTool("Quick", async () => ({ success: true, content: "done" })),
    ]);
    const controller = new AbortController();
    controller.abort();

    await manager.execute(
      "Quick",
      {},
      {
        ...CONTEXT,
        toolCallId: "call-1",
        abortSignal: controller.signal,
      },
    );

    expect(onlyRecord()).toMatchObject({ success: true });
  });

  it("files a refusal as an ordinary expected failure", async () => {
    const manager = createManager([
      createTool("Echo", async () => ({ success: true, content: "hi" })),
    ]);

    await manager.execute(
      "Echo",
      {},
      {
        ...CONTEXT,
        declaredToolNames: new Set<string>(),
      },
    );

    expect(onlyRecord()).toMatchObject({
      success: false,
      errorType: "tool_expected_error",
    });
  });

  it("keeps a hook block on a file tool out of tool_fs_error", async () => {
    const manager = createManager(
      [createTool("Edit", async () => ({ success: true, content: "done" }))],
      {
        hookManager: {
          executePreToolUseHooks: vi.fn().mockResolvedValue("denied by hook"),
          executePostToolUseHooks: vi.fn().mockResolvedValue(undefined),
        },
      },
    );

    await manager.execute("Edit", {}, CONTEXT);

    // The call site knows this was not the filesystem failing.
    expect(onlyRecord()).toMatchObject({
      success: false,
      errorType: "tool_expected_error",
    });
  });

  it("names the MCP server a tool belongs to", async () => {
    const manager = createManager(
      [
        createTool("mcp__server__lookup", async () => ({
          success: true,
          content: "found",
        })),
      ],
      { mcpTools: ["mcp__server__lookup"] },
    );

    await manager.execute("mcp__server__lookup", {}, CONTEXT);

    expect(onlyRecord()).toMatchObject({
      toolName: "mcp__server__lookup",
      mcpServerScope: "server",
    });
  });

  it("carries the permission verdict the call asked for", async () => {
    mockTakePermissionDecision.mockReturnValue({
      source: "user_reject",
      decision: "reject",
    });
    const manager = createManager([
      createTool("Echo", async () => ({ success: false, content: "denied" })),
    ]);

    await manager.execute("Echo", {}, { ...CONTEXT, toolCallId: "call-1" });

    expect(onlyRecord()).toMatchObject({
      decisionSource: "user_reject",
      decisionType: "reject",
    });
    expect(mockTakePermissionDecision).toHaveBeenCalledWith("call-1");
  });

  it("numbers the hops of one script and leaves a direct call unnumbered", async () => {
    const manager = createManager([
      createTool("Echo", async () => ({ success: true, content: "hi" })),
    ]);

    // Every hop of a script carries the outer REPL's tool_use id and has no
    // `declaredToolNames` (replRuntime drops the set when it builds a script's
    // context), which is how the two are told apart.
    await manager.execute("Echo", {}, { ...CONTEXT, toolCallId: "script-1" });
    await manager.execute("Echo", {}, { ...CONTEXT, toolCallId: "script-1" });
    expect(mockReportToolResult.mock.calls[0][0].innerCallIndex).toBe(0);
    expect(mockReportToolResult.mock.calls[1][0].innerCallIndex).toBe(1);

    await manager.execute(
      "Echo",
      {},
      {
        ...CONTEXT,
        toolCallId: "call-1",
        declaredToolNames: new Set(["Echo"]),
      },
    );
    expect(
      mockReportToolResult.mock.calls[2][0].innerCallIndex,
    ).toBeUndefined();
  });

  it("restarts the hop count when the outer script returns", async () => {
    const manager = createManager([
      createTool("Echo", async () => ({ success: true, content: "hi" })),
    ]);

    await manager.execute("Echo", {}, { ...CONTEXT, toolCallId: "script-1" });
    await manager.execute("Echo", {}, { ...CONTEXT, toolCallId: "script-1" });

    // The model's own call is the outer one; its return ends this script.
    await manager.execute(
      "Echo",
      {},
      {
        ...CONTEXT,
        toolCallId: "script-1",
        declaredToolNames: new Set(["Echo"]),
      },
    );
    await manager.execute("Echo", {}, { ...CONTEXT, toolCallId: "script-1" });

    expect(mockReportToolResult.mock.calls[3][0].innerCallIndex).toBe(0);
  });
});
