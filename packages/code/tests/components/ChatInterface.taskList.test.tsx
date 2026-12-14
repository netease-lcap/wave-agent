import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render } from "../helpers/inkHarness.js";
import { ChatInterface } from "../../src/components/ChatInterface.js";
import { ChatProvider } from "../../src/contexts/useChat.js";
import { AppProvider } from "../../src/contexts/useAppConfig.js";
import { Agent, stripAnsiColors, type Task } from "wave-agent-sdk";

// Mock Agent.create to control the agent instance
vi.mock("wave-agent-sdk", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    Agent: {
      ...(actual.Agent as Record<string, unknown>),
      create: vi.fn(),
    },
  };
});

describe("ChatInterface task list", () => {
  const mockTasks: Task[] = [
    {
      id: "task-1",
      subject: "First Task",
      status: "pending",
      description: "First Task Description",
      blocks: [],
      blockedBy: [],
      metadata: {},
    },
    {
      id: "task-2",
      subject: "Second Task",
      status: "in_progress",
      description: "Second Task Description",
      blocks: [],
      blockedBy: [],
      metadata: {},
    },
    {
      id: "task-3",
      subject: "Third Task",
      status: "completed",
      description: "Third Task Description",
      blocks: [],
      blockedBy: [],
      metadata: {},
    },
  ];

  let mockAgent: Awaited<ReturnType<typeof Agent.create>>;

  beforeEach(() => {
    vi.clearAllMocks();

    mockAgent = {
      sessionId: "test-session",
      messages: [],
      isLoading: false,
      latestTotalTokens: 0,
      isCommandRunning: false,
      isCompacting: false,
      userInputHistory: [],
      getPermissionMode: vi.fn().mockReturnValue("default"),
      getMcpServers: vi.fn().mockReturnValue([]),
      getSlashCommands: vi.fn().mockReturnValue([]),
      getHooksByScope: vi.fn().mockReturnValue(Promise.resolve({})),
      getGatewayConfig: vi.fn().mockReturnValue({ baseURL: "" }),
      getContextWindow: vi.fn(() => 128000),
      getModelConfig: vi.fn().mockReturnValue({
        model: "test-model",
        fastModel: "test-fast-model",
      }),
      getConfiguredModels: vi.fn().mockReturnValue([]),
      // Mod 面（`ChatInterface` 会挂 `ModSurface`）：一条 band 都没有时不该
      // 被问到，但补上这份 mock 免得将来有 band 的用例被一个 TypeError 打断。
      renderModPanel: vi.fn().mockResolvedValue({ tree: null }),
      renderModBand: vi.fn().mockResolvedValue([]),
      // InputBox 每 300ms 节流问一次输入框那行提示；mock 里缺它会在定时器
      // 触发时抛 renderModPromptHint is not a function。
      renderModPromptHint: vi.fn().mockResolvedValue(""),
      handleModPanelEvent: vi.fn().mockResolvedValue(undefined),
      setModPaneView: vi.fn(),
      destroy: vi.fn(),
    } as unknown as Agent;

    vi.mocked(Agent.create).mockResolvedValue(mockAgent);
  });

  it("renders tasks from the agent in ChatInterface", async () => {
    let onTasksChangeCallback: (tasks: Task[]) => void = () => {};

    vi.mocked(Agent.create).mockImplementation(async (options) => {
      onTasksChangeCallback = options.callbacks!.onTasksChange!;
      return mockAgent;
    });

    const { lastFrame } = render(
      <AppProvider>
        <ChatProvider>
          <ChatInterface />
        </ChatProvider>
      </AppProvider>,
    );

    // Wait for Agent to initialize
    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    // Initially no tasks should be visible
    expect(stripAnsiColors(lastFrame() || "")).not.toContain("TASKS");

    // Simulate tasks being added/changed in the agent
    onTasksChangeCallback(mockTasks);

    // Verify tasks are rendered
    await vi.waitFor(() => {
      const output = stripAnsiColors(lastFrame() || "");
      expect(output).toContain("□ First Task");
      expect(output).toContain("■ Second Task");
      expect(output).toContain("✓ Third Task");
    });
  });

  it("updates task list when tasks change", async () => {
    let onTasksChangeCallback: (tasks: Task[]) => void = () => {};

    vi.mocked(Agent.create).mockImplementation(async (options) => {
      onTasksChangeCallback = options.callbacks!.onTasksChange!;
      return mockAgent;
    });

    const { lastFrame } = render(
      <AppProvider>
        <ChatProvider>
          <ChatInterface />
        </ChatProvider>
      </AppProvider>,
    );

    await vi.waitFor(() => {
      expect(Agent.create).toHaveBeenCalled();
    });

    // Add initial task
    onTasksChangeCallback([mockTasks[0]]);
    await vi.waitFor(() => {
      expect(stripAnsiColors(lastFrame() || "")).toContain("First Task");
    });

    // Update task status
    onTasksChangeCallback([{ ...mockTasks[0], status: "completed" }]);
    await vi.waitFor(() => {
      expect(stripAnsiColors(lastFrame() || "")).toContain("✓ First Task");
    });

    // Remove all tasks
    onTasksChangeCallback([]);
    await vi.waitFor(() => {
      expect(stripAnsiColors(lastFrame() || "")).not.toContain("First Task");
    });
  });
});
