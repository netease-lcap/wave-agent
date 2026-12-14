import { describe, it, expect, vi, beforeEach } from "vitest";
import { agentTool } from "../../src/tools/agentTool.js";
import { TaskManager } from "../../src/services/taskManager.js";
import {
  SubagentManager,
  type SubagentInstance,
} from "../../src/managers/subagentManager.js";
import type { SubagentConfiguration } from "../../src/utils/subagentParser.js";
import type { ToolContext } from "../../src/tools/types.js";
import { Container } from "../../src/utils/container.js";

// Mock the subagent manager
vi.mock("../../src/managers/subagentManager.js");

describe("Agent Tool Background Execution", () => {
  let mockSubagentManager: SubagentManager;
  const mockToolContext: ToolContext = {
    abortSignal: new AbortController().signal,
    workdir: "/test/workdir",
    taskManager: new TaskManager(new Container(), "test-session"),
  };

  const gpConfig: SubagentConfiguration = {
    name: "general-purpose",
    description: "General-purpose agent",
    systemPrompt: "You are an agent...",
    model: "fastModel",
    filePath: "<builtin:general-purpose>",
    scope: "builtin",
    priority: 3,
  };

  beforeEach(() => {
    vi.clearAllMocks();

    // Create mock subagent manager
    mockSubagentManager = {
      getConfigurations: vi.fn(() => [gpConfig]),
      findSubagent: vi.fn(),
      createInstance: vi.fn(),
      executeAgent: vi.fn(),
      backgroundInstance: vi.fn(),
      cleanupInstance: vi.fn(),
    } as unknown as SubagentManager;

    // Set the mock manager in the context
    mockToolContext.subagentManager = mockSubagentManager;
  });

  it("should support run_in_background parameter", async () => {
    expect(
      agentTool.prompt?.({ availableSubagents: [gpConfig] }),
    ).toBeDefined();
    expect(typeof agentTool.prompt?.({ availableSubagents: [gpConfig] })).toBe(
      "string",
    );
    const mockInstance = {
      subagentId: "gp-test-id",
      usedTools: [],
      messageManager: {
        getMessages: vi.fn(() => []),
        getLatestTotalTokens: vi.fn(() => 0),
      },
    };

    vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(gpConfig);
    vi.mocked(mockSubagentManager.createInstance).mockResolvedValue(
      mockInstance as unknown as SubagentInstance,
    );
    vi.mocked(mockSubagentManager.executeAgent).mockResolvedValue(
      "task_12345", // Returns task ID when background is true
    );

    const result = await agentTool.execute(
      {
        description: "Background task",
        prompt: "Do something in background",
        subagent_type: "general-purpose",
        run_in_background: true,
      },
      mockToolContext,
    );

    expect(mockSubagentManager.executeAgent).toHaveBeenCalledWith(
      mockInstance,
      "Do something in background",
      mockToolContext.abortSignal,
      true, // background parameter
    );

    expect(result.success).toBe(true);
    // 后台档的措辞与形状对齐 CC（`AgentTool.tsx:1327-1338`）。
    expect(result.content).toContain("Async agent launched successfully.");
    expect(result.content).toContain("agentId: task_12345");
    expect(result.shortResult).toBe("Agent started in background: task_12345");
    // 工具行尾的「查看实时输出」入口靠这颗 id 显隐（与后台 shell / Workflow 同形）。
    expect(result.backgroundTaskId).toBe("task_12345");
  });

  // spec multi-agent/subagent「子代理前后台默认值」：缺省即后台。
  it("should run in the background when run_in_background is omitted", async () => {
    const mockInstance = {
      subagentId: "gp-test-id",
      usedTools: [],
      messageManager: {
        getMessages: vi.fn(() => []),
        getLatestTotalTokens: vi.fn(() => 0),
      },
    };

    vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(gpConfig);
    vi.mocked(mockSubagentManager.createInstance).mockResolvedValue(
      mockInstance as unknown as SubagentInstance,
    );
    vi.mocked(mockSubagentManager.executeAgent).mockResolvedValue("task_999");

    const result = await agentTool.execute(
      {
        description: "Default background",
        prompt: "Do something",
        subagent_type: "general-purpose",
      },
      mockToolContext,
    );

    expect(mockSubagentManager.executeAgent).toHaveBeenCalledWith(
      mockInstance,
      "Do something",
      mockToolContext.abortSignal,
      true,
    );
    expect(result.success).toBe(true);
    expect(result.content).toContain("agentId: task_999");
    expect(result.backgroundTaskId).toBe("task_999");
  });

  it("should stay in the foreground when run_in_background is false", async () => {
    const mockInstance = {
      subagentId: "gp-test-id",
      usedTools: [],
      messageManager: {
        getMessages: vi.fn(() => []),
        getLatestTotalTokens: vi.fn(() => 0),
      },
    };

    vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(gpConfig);
    vi.mocked(mockSubagentManager.createInstance).mockResolvedValue(
      mockInstance as unknown as SubagentInstance,
    );
    vi.mocked(mockSubagentManager.executeAgent).mockResolvedValue("Report");

    const result = await agentTool.execute(
      {
        description: "Foreground",
        prompt: "Do something",
        subagent_type: "general-purpose",
        run_in_background: false,
      },
      mockToolContext,
    );

    expect(mockSubagentManager.executeAgent).toHaveBeenCalledWith(
      mockInstance,
      "Do something",
      mockToolContext.abortSignal,
      false,
    );
    expect(result.success).toBe(true);
    expect(result.content).toContain("Report");
    expect(result.content).not.toContain("Async agent launched");
    expect(result.backgroundTaskId).toBeUndefined();
  });

  // 子代理派下层时一律同步：后台完成通知没有活着的父会话可回。
  it("should ignore run_in_background when the caller is itself a subagent", async () => {
    const mockInstance = {
      subagentId: "gp-test-id",
      usedTools: [],
      messageManager: {
        getMessages: vi.fn(() => []),
        getLatestTotalTokens: vi.fn(() => 0),
      },
    };
    const subagentContext: ToolContext = {
      ...mockToolContext,
      agentId: "parent-agent-id",
      agentSpawnDepth: 1,
    };

    vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(gpConfig);
    vi.mocked(mockSubagentManager.createInstance).mockResolvedValue(
      mockInstance as unknown as SubagentInstance,
    );
    vi.mocked(mockSubagentManager.executeAgent).mockResolvedValue("Report");

    const result = await agentTool.execute(
      {
        description: "Nested",
        prompt: "Do something",
        subagent_type: "general-purpose",
        run_in_background: true,
      },
      subagentContext,
    );

    expect(mockSubagentManager.executeAgent).toHaveBeenCalledWith(
      mockInstance,
      "Do something",
      subagentContext.abortSignal,
      false,
    );
    expect(result.success).toBe(true);
    expect(result.backgroundTaskId).toBeUndefined();
  });

  it("should add '...' to shortResult when toolCount > 2", async () => {
    const mockInstance = {
      subagentId: "gp-test-id",
      usedTools: [
        {
          name: "Read",
          parameters: '{"file_path":"file1.txt"}',
          compactParams: "file1.txt",
          stage: "running",
        },
        {
          name: "Write",
          parameters: '{"file_path":"file2.txt"}',
          compactParams: "file2.txt",
          stage: "running",
        },
      ],
      messageManager: {
        getMessages: vi.fn(() => [
          { blocks: [{ type: "tool" }, { type: "tool" }] },
          { blocks: [{ type: "tool" }] },
        ]),
        getLatestTotalTokens: vi.fn(() => 1000),
      },
    };

    let capturedShortResult = "";
    const contextWithCallback: ToolContext = {
      ...mockToolContext,
      onShortResultUpdate: (sr) => {
        capturedShortResult = sr;
      },
    };

    vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(gpConfig);
    vi.mocked(mockSubagentManager.createInstance).mockImplementation(
      async (config, args, background, updateShortResult) => {
        // Simulate the callback being called
        setTimeout(() => updateShortResult?.(), 0);
        return mockInstance as unknown as SubagentInstance;
      },
    );
    vi.mocked(mockSubagentManager.executeAgent).mockResolvedValue("done");

    await agentTool.execute(
      {
        description: "Test",
        prompt: "Test",
        subagent_type: "general-purpose",
        run_in_background: false,
      },
      contextWithCallback,
    );

    await vi.waitFor(() => {
      expect(capturedShortResult).toBe(
        "... (3 tools | 1,000 tokens)\nRead file1.txt\nWrite file2.txt",
      );
    });
  });

  it("should NOT add '...' to shortResult when toolCount <= 2", async () => {
    const mockInstance = {
      subagentId: "gp-test-id",
      usedTools: [
        {
          name: "Read",
          parameters: '{"file_path":"file1.txt"}',
          compactParams: "file1.txt",
          stage: "running",
        },
        {
          name: "Write",
          parameters: '{"file_path":"file2.txt"}',
          compactParams: "file2.txt",
          stage: "running",
        },
      ],
      messageManager: {
        getMessages: vi.fn(() => [
          { blocks: [{ type: "tool" }, { type: "tool" }] },
        ]),
        getLatestTotalTokens: vi.fn(() => 1000),
      },
    };

    let capturedShortResult = "";
    const contextWithCallback: ToolContext = {
      ...mockToolContext,
      onShortResultUpdate: (sr) => {
        capturedShortResult = sr;
      },
    };

    vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(gpConfig);
    vi.mocked(mockSubagentManager.createInstance).mockImplementation(
      async (config, args, background, updateShortResult) => {
        setTimeout(() => updateShortResult?.(), 0);
        return mockInstance as unknown as SubagentInstance;
      },
    );
    vi.mocked(mockSubagentManager.executeAgent).mockResolvedValue("done");

    await agentTool.execute(
      {
        description: "Test",
        prompt: "Test",
        subagent_type: "general-purpose",
        run_in_background: false,
      },
      contextWithCallback,
    );

    await vi.waitFor(() => {
      expect(capturedShortResult).toBe(
        "(2 tools | 1,000 tokens)\nRead file1.txt\nWrite file2.txt",
      );
    });
  });

  it("should show last ONE tool plus the streaming text tail while text is streaming", async () => {
    const mockInstance = {
      subagentId: "gp-test-id",
      usedTools: [
        {
          name: "Read",
          parameters: '{"file_path":"file1.txt"}',
          compactParams: "file1.txt",
          stage: "running",
        },
        {
          name: "Write",
          parameters: '{"file_path":"file2.txt"}',
          compactParams: "file2.txt",
          stage: "running",
        },
      ],
      messageManager: {
        getMessages: vi.fn(() => [
          { blocks: [{ type: "tool" }, { type: "tool" }] },
          {
            blocks: [
              {
                type: "text",
                content: "Let me verify the fix now",
                stage: "streaming",
              },
            ],
          },
        ]),
        getLatestTotalTokens: vi.fn(() => 1000),
      },
    };

    let capturedShortResult = "";
    const contextWithCallback: ToolContext = {
      ...mockToolContext,
      onShortResultUpdate: (sr) => {
        capturedShortResult = sr;
      },
    };

    vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(gpConfig);
    vi.mocked(mockSubagentManager.createInstance).mockImplementation(
      async (config, args, background, updateShortResult) => {
        setTimeout(() => updateShortResult?.(), 0);
        return mockInstance as unknown as SubagentInstance;
      },
    );
    vi.mocked(mockSubagentManager.executeAgent).mockResolvedValue("done");

    await agentTool.execute(
      {
        description: "Test",
        prompt: "Test",
        subagent_type: "general-purpose",
        run_in_background: false,
      },
      contextWithCallback,
    );

    await vi.waitFor(() => {
      // Last ONE tool only (Write), tail on its own line after "\n"
      expect(capturedShortResult).toBe(
        "(2 tools | 1,000 tokens)\nWrite file2.txt\nLet me verify the fix now",
      );
    });
  });

  it("should show last ONE tool plus the streaming reasoning tail while reasoning is streaming", async () => {
    const mockInstance = {
      subagentId: "gp-test-id",
      usedTools: [
        {
          name: "Read",
          parameters: '{"file_path":"file1.txt"}',
          compactParams: "file1.txt",
          stage: "running",
        },
        {
          name: "Write",
          parameters: '{"file_path":"file2.txt"}',
          compactParams: "file2.txt",
          stage: "running",
        },
      ],
      messageManager: {
        getMessages: vi.fn(() => [
          { blocks: [{ type: "tool" }, { type: "tool" }] },
          {
            blocks: [
              {
                type: "reasoning",
                content: "Checking block streaming flow",
                stage: "streaming",
              },
            ],
          },
        ]),
        getLatestTotalTokens: vi.fn(() => 1000),
      },
    };

    let capturedShortResult = "";
    const contextWithCallback: ToolContext = {
      ...mockToolContext,
      onShortResultUpdate: (sr) => {
        capturedShortResult = sr;
      },
    };

    vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(gpConfig);
    vi.mocked(mockSubagentManager.createInstance).mockImplementation(
      async (config, args, background, updateShortResult) => {
        setTimeout(() => updateShortResult?.(), 0);
        return mockInstance as unknown as SubagentInstance;
      },
    );
    vi.mocked(mockSubagentManager.executeAgent).mockResolvedValue("done");

    await agentTool.execute(
      {
        description: "Test",
        prompt: "Test",
        subagent_type: "general-purpose",
        run_in_background: false,
      },
      contextWithCallback,
    );

    await vi.waitFor(() => {
      // Reasoning tail on its own line, last ONE tool only
      expect(capturedShortResult).toBe(
        "(2 tools | 1,000 tokens)\nWrite file2.txt\nChecking block streaming flow",
      );
    });
  });

  it("should truncate the streaming tail to the last 30 chars with a '...' prefix", async () => {
    const longContent =
      "This is a very long streaming reply text that definitely exceeds thirty characters";
    const shortContent = "Short reply";

    let mockInstance: unknown;
    let capturedShortResult = "";
    const contextWithCallback: ToolContext = {
      ...mockToolContext,
      onShortResultUpdate: (sr) => {
        capturedShortResult = sr;
      },
    };

    vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(gpConfig);
    vi.mocked(mockSubagentManager.createInstance).mockImplementation(
      async (config, args, background, updateShortResult) => {
        setTimeout(() => updateShortResult?.(), 0);
        return mockInstance as unknown as SubagentInstance;
      },
    );
    vi.mocked(mockSubagentManager.executeAgent).mockResolvedValue("done");

    const baseInstance = {
      subagentId: "gp-test-id",
      usedTools: [
        {
          name: "Read",
          parameters: '{"file_path":"file1.txt"}',
          compactParams: "file1.txt",
          stage: "running",
        },
        {
          name: "Write",
          parameters: '{"file_path":"file2.txt"}',
          compactParams: "file2.txt",
          stage: "running",
        },
      ],
    };

    // Long streaming content (> 30 chars) -> truncated tail
    mockInstance = {
      ...baseInstance,
      messageManager: {
        getMessages: vi.fn(() => [
          { blocks: [{ type: "tool" }, { type: "tool" }] },
          {
            blocks: [
              { type: "text", content: longContent, stage: "streaming" },
            ],
          },
        ]),
        getLatestTotalTokens: vi.fn(() => 1000),
      },
    };

    await agentTool.execute(
      {
        description: "Test",
        prompt: "Test",
        subagent_type: "general-purpose",
        run_in_background: false,
      },
      contextWithCallback,
    );

    await vi.waitFor(() => {
      expect(capturedShortResult).toBe(
        `(2 tools | 1,000 tokens)\nWrite file2.txt\n…${longContent.slice(-30)}`,
      );
    });

    // Short streaming content (<= 30 chars) -> full tail
    capturedShortResult = "";
    mockInstance = {
      ...baseInstance,
      messageManager: {
        getMessages: vi.fn(() => [
          { blocks: [{ type: "tool" }, { type: "tool" }] },
          {
            blocks: [
              { type: "text", content: shortContent, stage: "streaming" },
            ],
          },
        ]),
        getLatestTotalTokens: vi.fn(() => 1000),
      },
    };

    await agentTool.execute(
      {
        description: "Test",
        prompt: "Test",
        subagent_type: "general-purpose",
        run_in_background: false,
      },
      contextWithCallback,
    );

    await vi.waitFor(() => {
      expect(capturedShortResult).toBe(
        "(2 tools | 1,000 tokens)\nWrite file2.txt\nShort reply",
      );
    });
  });

  it("should keep the last TWO tools when the text block is finalized (stage end)", async () => {
    const mockInstance = {
      subagentId: "gp-test-id",
      usedTools: [
        {
          name: "Read",
          parameters: '{"file_path":"file1.txt"}',
          compactParams: "file1.txt",
          stage: "running",
        },
        {
          name: "Write",
          parameters: '{"file_path":"file2.txt"}',
          compactParams: "file2.txt",
          stage: "running",
        },
      ],
      messageManager: {
        getMessages: vi.fn(() => [
          { blocks: [{ type: "tool" }, { type: "tool" }] },
          {
            blocks: [{ type: "text", content: "Done", stage: "end" }],
          },
        ]),
        getLatestTotalTokens: vi.fn(() => 1000),
      },
    };

    let capturedShortResult = "";
    const contextWithCallback: ToolContext = {
      ...mockToolContext,
      onShortResultUpdate: (sr) => {
        capturedShortResult = sr;
      },
    };

    vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(gpConfig);
    vi.mocked(mockSubagentManager.createInstance).mockImplementation(
      async (config, args, background, updateShortResult) => {
        setTimeout(() => updateShortResult?.(), 0);
        return mockInstance as unknown as SubagentInstance;
      },
    );
    vi.mocked(mockSubagentManager.executeAgent).mockResolvedValue("done");

    await agentTool.execute(
      {
        description: "Test",
        prompt: "Test",
        subagent_type: "general-purpose",
        run_in_background: false,
      },
      contextWithCallback,
    );

    await vi.waitFor(() => {
      expect(capturedShortResult).toBe(
        "(2 tools | 1,000 tokens)\nRead file1.txt\nWrite file2.txt",
      );
    });
  });

  it("should handle missing parameters", async () => {
    const result = await agentTool.execute({}, mockToolContext);
    expect(result.success).toBe(false);
    expect(result.error).toContain("description parameter is required");
  });

  it("should handle missing prompt", async () => {
    const result = await agentTool.execute(
      { description: "Test" },
      mockToolContext,
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain("prompt parameter is required");
  });

  it("should handle missing subagent_type", async () => {
    const result = await agentTool.execute(
      { description: "Test", prompt: "Test" },
      mockToolContext,
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain("subagent_type parameter is required");
  });

  it("should handle execution error", async () => {
    vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue({
      name: "Test",
    } as unknown as never);
    vi.mocked(mockSubagentManager.createInstance).mockRejectedValue(
      new Error("Execution failed"),
    );
    const result = await agentTool.execute(
      {
        description: "Test",
        prompt: "Test",
        subagent_type: "Test",
      },
      mockToolContext,
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain("Agent delegation failed: Execution failed");
  });

  it("should handle invalid subagent type", async () => {
    vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(null);
    const result = await agentTool.execute(
      {
        description: "Test",
        prompt: "Test",
        subagent_type: "Invalid",
      },
      mockToolContext,
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('No agent found matching "Invalid"');
  });

  it("should fail the tool call when the subagent produced no assistant message", async () => {
    const mockInstance = {
      subagentId: "gp-test-id",
      usedTools: [],
      messageManager: {
        getMessages: vi.fn(() => []),
        getLatestTotalTokens: vi.fn(() => 0),
      },
    };

    vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(gpConfig);
    vi.mocked(mockSubagentManager.createInstance).mockResolvedValue(
      mockInstance as unknown as SubagentInstance,
    );
    vi.mocked(mockSubagentManager.executeAgent).mockRejectedValue(
      new Error("429 Too Many Requests"),
    );

    const result = await agentTool.execute(
      {
        description: "Test",
        prompt: "Test",
        subagent_type: "general-purpose",
      },
      mockToolContext,
    );

    expect(result.success).toBe(false);
    // Nothing came back at all, so this is the one path where the tool call
    // itself fails and the parent reads the error.
    expect(result.content).toContain("Agent delegation failed");
    expect(result.content).toContain("429 Too Many Requests");
    expect(result.error).toContain("429 Too Many Requests");
  });

  it("should report a failed run as completed when it produced a message", async () => {
    // Simulates what aiManager.sendAIMessage() does on error: it calls
    // addNoticeBlock() which appends an error-level notice to the last
    // assistant message. That notice is narration for the human — it must not
    // reach the parent model, and its presence is not "output" either.
    const mockInstance = {
      subagentId: "gp-test-id",
      usedTools: [],
      messageManager: {
        getMessages: vi.fn(() => [
          { role: "user", blocks: [{ type: "text", content: "do work" }] },
          {
            role: "assistant",
            blocks: [
              {
                type: "notice",
                level: "error",
                content: "429 Too Many Requests",
              },
            ],
          },
        ]),
        getLatestTotalTokens: vi.fn(() => 0),
      },
    };

    vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(gpConfig);
    vi.mocked(mockSubagentManager.createInstance).mockResolvedValue(
      mockInstance as unknown as SubagentInstance,
    );
    vi.mocked(mockSubagentManager.executeAgent).mockRejectedValue(
      new Error("429 Too Many Requests"),
    );

    const result = await agentTool.execute(
      {
        description: "Test",
        prompt: "Test",
        subagent_type: "general-purpose",
      },
      mockToolContext,
    );

    // An assistant message exists → normal completion, and the error notice
    // stays out of the result the parent reads. Nothing came back as text, so
    // the body is CC's no-output marker followed by the usage trailer.
    expect(result.success).toBe(true);
    expect(result.content).toMatch(
      /^\(Subagent completed but returned no output\.\)\nagentId: gp-test-id\n<usage>total_tokens: 0\ntool_uses: 0\nduration_ms: \d+<\/usage>$/,
    );
  });

  it("should pass only the text of a failed run back to the parent", async () => {
    const mockInstance = {
      subagentId: "gp-test-id",
      usedTools: [],
      messageManager: {
        getMessages: vi.fn(() => [
          { role: "user", blocks: [{ type: "text", content: "do work" }] },
          {
            role: "assistant",
            blocks: [
              { type: "text", content: "I found 3 files." },
              {
                type: "notice",
                level: "error",
                content: "429 Too Many Requests",
              },
            ],
          },
        ]),
        getLatestTotalTokens: vi.fn(() => 0),
      },
    };

    vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(gpConfig);
    vi.mocked(mockSubagentManager.createInstance).mockResolvedValue(
      mockInstance as unknown as SubagentInstance,
    );
    vi.mocked(mockSubagentManager.executeAgent).mockRejectedValue(
      new Error("429 Too Many Requests"),
    );

    const result = await agentTool.execute(
      {
        description: "Test",
        prompt: "Test",
        subagent_type: "general-purpose",
      },
      mockToolContext,
    );

    expect(result.success).toBe(true);
    // The report is the body; the agentId/usage trailer follows it.
    expect(result.content).toMatch(
      /^I found 3 files\.\nagentId: gp-test-id\n<usage>total_tokens: 0\ntool_uses: 0\nduration_ms: \d+<\/usage>$/,
    );
  });

  it("should report an interrupted run as failed even when it produced text", async () => {
    const controller = new AbortController();
    controller.abort();
    const mockInstance = {
      subagentId: "gp-test-id",
      usedTools: [],
      messageManager: {
        getMessages: vi.fn(() => [
          {
            role: "assistant",
            blocks: [{ type: "text", content: "partial work" }],
          },
        ]),
        getLatestTotalTokens: vi.fn(() => 0),
      },
    };

    vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(gpConfig);
    vi.mocked(mockSubagentManager.createInstance).mockResolvedValue(
      mockInstance as unknown as SubagentInstance,
    );
    vi.mocked(mockSubagentManager.executeAgent).mockRejectedValue(
      new Error("Agent was aborted"),
    );

    const result = await agentTool.execute(
      {
        description: "Test",
        prompt: "Test",
        subagent_type: "general-purpose",
      },
      { ...mockToolContext, abortSignal: controller.signal },
    );

    // A cancel is not a completion: the partial text is not handed back.
    expect(result.success).toBe(false);
    expect(result.content).toBe("");
    expect(result.error).toBe("Agent was aborted");
  });

  it("should format compact params", () => {
    const params = {
      subagent_type: "Explore",
      description: "Find files",
    };
    const formatted = agentTool.formatCompactParams?.(params, mockToolContext);
    expect(formatted).toBe("Explore: Find files");
  });
});

describe("Agent Tool worktree isolation", () => {
  const isolationConfig: SubagentConfiguration = {
    name: "general-purpose",
    description: "General-purpose agent",
    systemPrompt: "You are an agent...",
    filePath: "<builtin:general-purpose>",
    scope: "builtin",
    priority: 3,
  };

  let isolationManager: SubagentManager;
  const isolationContext: ToolContext = {
    abortSignal: new AbortController().signal,
    workdir: "/test/workdir",
    taskManager: new TaskManager(new Container(), "test-session"),
  };

  const mockInstance = {
    subagentId: "gp-isolation-id",
    usedTools: [],
    messageManager: {
      getMessages: vi.fn(() => []),
      getLatestTotalTokens: vi.fn(() => 0),
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    isolationManager = {
      getConfigurations: vi.fn(() => [isolationConfig]),
      findSubagent: vi.fn(),
      createInstance: vi.fn(),
      executeAgent: vi.fn(),
      cleanupInstance: vi.fn(),
    } as unknown as SubagentManager;
    isolationContext.subagentManager = isolationManager;
  });

  it("requests worktree isolation when the call asks for it", async () => {
    vi.mocked(isolationManager.findSubagent).mockResolvedValue(isolationConfig);
    vi.mocked(isolationManager.createInstance).mockResolvedValue(
      mockInstance as unknown as SubagentInstance,
    );
    vi.mocked(isolationManager.executeAgent).mockResolvedValue("done");

    await agentTool.execute(
      {
        description: "Test",
        prompt: "Test",
        subagent_type: "general-purpose",
        isolation: "worktree",
      },
      isolationContext,
    );

    expect(isolationManager.createInstance).toHaveBeenCalledWith(
      isolationConfig,
      expect.objectContaining({ worktreeIsolation: true }),
      true,
      expect.any(Function),
    );
  });

  it("isolates when the definition requires it, without a call parameter", async () => {
    const isolatedConfig: SubagentConfiguration = {
      ...isolationConfig,
      isolation: "worktree",
    };
    vi.mocked(isolationManager.findSubagent).mockResolvedValue(isolatedConfig);
    vi.mocked(isolationManager.createInstance).mockResolvedValue(
      mockInstance as unknown as SubagentInstance,
    );
    vi.mocked(isolationManager.executeAgent).mockResolvedValue("done");

    await agentTool.execute(
      {
        description: "Test",
        prompt: "Test",
        subagent_type: "general-purpose",
      },
      isolationContext,
    );

    expect(isolationManager.createInstance).toHaveBeenCalledWith(
      isolatedConfig,
      expect.objectContaining({ worktreeIsolation: true }),
      true,
      expect.any(Function),
    );
  });

  it("rejects an unknown isolation value before creating an instance", async () => {
    const result = await agentTool.execute(
      {
        description: "Test",
        prompt: "Test",
        subagent_type: "general-purpose",
        isolation: "sandbox",
      },
      isolationContext,
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('isolation parameter must be "worktree"');
    expect(isolationManager.createInstance).not.toHaveBeenCalled();
  });

  it("appends the worktree report to a failed delegation", async () => {
    const worktreeSummary =
      "[worktree] ran in /test/wt on branch worktree-x: 1 changed file(s), 0 commit(s).";
    vi.mocked(isolationManager.findSubagent).mockResolvedValue(isolationConfig);
    vi.mocked(isolationManager.createInstance).mockResolvedValue({
      ...mockInstance,
      worktreeSummary,
    } as unknown as SubagentInstance);
    vi.mocked(isolationManager.executeAgent).mockRejectedValue(
      new Error("boom"),
    );

    const result = await agentTool.execute(
      {
        description: "Test",
        prompt: "Test",
        subagent_type: "general-purpose",
        isolation: "worktree",
      },
      isolationContext,
    );

    expect(result.success).toBe(false);
    expect(result.content).toContain(worktreeSummary);
  });

  it("keeps the definition list out of the description", () => {
    // The list moved to a per-session `system-reminder` announcement
    // (`utils/agentListing.ts`): the description is part of the cached `tools[]`
    // prefix, so naming subagents here re-billed the prefix whenever the set
    // changed (spec core/prompt-cache-control.md 场景 1-3).
    const prompt = agentTool.prompt?.({
      availableSubagents: [{ ...isolationConfig, isolation: "worktree" }],
    });

    expect(prompt).toContain(
      "Available agent types are listed in system-reminder messages in the conversation.",
    );
    expect(prompt).not.toContain("isolation: worktree");
  });
});

describe("Agent Tool tool-access summary", () => {
  const base = {
    name: "scout",
    description: "Scout",
    systemPrompt: "You are a scout.",
    filePath: "<builtin:scout>",
    scope: "builtin",
    priority: 3,
  } satisfies SubagentConfiguration;

  /** The tool-access wording moved to `formatAgentLine` (tests/utils/agentListing.test.ts). */
  it("不再随子代理声明变化：传什么 availableSubagents 都是同一段文本", () => {
    const empty = agentTool.prompt?.({ availableSubagents: [] });
    const cases: SubagentConfiguration[][] = [
      [{ ...base, tools: ["Read", "Grep"] }],
      [{ ...base, disallowedTools: ["Edit", "Write"] }],
      [{ ...base, tools: ["Read"], disallowedTools: ["Write"] }],
      [base],
    ];

    for (const availableSubagents of cases) {
      const prompt = agentTool.prompt?.({ availableSubagents });
      expect(prompt).toBe(empty);
      expect(prompt).not.toContain("- scout:");
      expect(prompt).not.toContain("All except");
    }
  });
});
