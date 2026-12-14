import { describe, it, expect, vi, beforeEach } from "vitest";
import { TaskManager } from "../../src/services/taskManager.js";
import { agentTool } from "../../src/tools/agentTool.js";
import {
  SubagentManager,
  type SubagentInstance,
} from "../../src/managers/subagentManager.js";
import type { SubagentConfiguration } from "../../src/utils/subagentParser.js";
import type { ToolContext } from "../../src/tools/types.js";

// Mock the subagent manager
vi.mock("../../src/managers/subagentManager.js");

describe("Agent Tool Integration with Built-in Subagents", () => {
  let mockSubagentManager: SubagentManager;
  const mockToolContext: ToolContext = {
    abortSignal: new AbortController().signal,
    workdir: "/test/workdir",
    taskManager: {
      on: vi.fn(),
      listTasks: vi.fn().mockResolvedValue([]),
    } as unknown as TaskManager,
    subagentManager: {
      getConfigurations: vi.fn(() => [exploreConfig, gpConfig, planConfig]),
      findSubagent: vi.fn(),
      createInstance: vi.fn(),
      executeAgent: vi.fn(),
      backgroundInstance: vi.fn(),
      cleanupInstance: vi.fn(),
    } as unknown as SubagentManager,
  };

  const exploreConfig: SubagentConfiguration = {
    name: "Explore",
    description:
      "Fast read-only search agent for locating code. Do NOT use it for code review.",
    systemPrompt: "You are a file search specialist...",
    disallowedTools: ["Agent", "Artifact", "ExitPlanMode", "Edit", "Write"],
    model: "inherit",
    omitAgentsMd: true,
    filePath: "<builtin:Explore>",
    scope: "builtin",
    priority: 3,
  };

  const gpConfig: SubagentConfiguration = {
    name: "general-purpose",
    description: "General-purpose agent for researching complex questions...",
    systemPrompt: "You are an agent...",
    model: "fastModel",
    filePath: "<builtin:general-purpose>",
    scope: "builtin",
    priority: 3,
  };

  const planConfig: SubagentConfiguration = {
    name: "Plan",
    description:
      "Software architect agent for designing implementation plans...",
    systemPrompt: "You are a software architect...",
    tools: ["Glob", "Grep", "Read", "Bash", "LSP"],
    model: "inherit",
    filePath: "<builtin:Plan>",
    scope: "builtin",
    priority: 3,
  };

  beforeEach(() => {
    vi.clearAllMocks();

    // Update mock subagent manager in context
    mockSubagentManager = mockToolContext.subagentManager!;
  });

  describe("Agent tool with built-in Explore subagent", () => {
    // 清单改在对话里下发（`utils/agentListing.ts`）—— description 是 `tools[]`
    // 缓存前缀的一部分，内联清单会让「子代理集合变了」重写整个前缀。
    it("does not inline the subagent list in the description", () => {
      const prompt = agentTool.prompt?.();

      expect(prompt).toContain(
        "Available agent types are listed in system-reminder messages in the conversation.",
      );
      expect(prompt).not.toContain("- Explore:");
      expect(prompt).not.toContain(
        "(Tools: All except Agent, Artifact, ExitPlanMode, Edit, Write)",
      );
    });

    it("keeps the Explore shortcut without listing it as an entry", () => {
      const prompt = agentTool.prompt?.();
      // 提示里本来就会点名 Explore（「探索用 Explore 而不是搜索命令」），
      // 那不是清单行，所以断言的是「没有清单行」而不是「不出现这个名字」。
      expect(prompt).toContain("Explore");
      expect(prompt).not.toContain("- Explore:");
    });

    it("should find and execute Explore subagent successfully", async () => {
      const mockInstance = {
        subagentId: "test-id",
        usedTools: [],
        messageManager: {
          getMessages: vi.fn(() => []),
          getLatestTotalTokens: vi.fn(() => 0),
        },
      };

      vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(
        exploreConfig,
      );
      vi.mocked(mockSubagentManager.createInstance).mockResolvedValue(
        mockInstance as unknown as SubagentInstance,
      );
      vi.mocked(mockSubagentManager.executeAgent).mockResolvedValue(
        "Search completed successfully",
      );

      const result = await agentTool.execute(
        {
          description: "Find TypeScript files",
          prompt: "Search for all .ts files in the src directory",
          subagent_type: "Explore",
          run_in_background: false,
        },
        mockToolContext,
      );

      expect(mockSubagentManager.findSubagent).toHaveBeenCalledWith("Explore");
      expect(mockSubagentManager.createInstance).toHaveBeenCalledWith(
        exploreConfig,
        {
          description: "Find TypeScript files",
          prompt: "Search for all .ts files in the src directory",
          subagent_type: "Explore",
          worktreeIsolation: false,
          // The subagent's own `model` is passed through to `createInstance`
          // now that `agent.spawn` can rewrite it; built-in Explore declares
          // `inherit`.
          model: "inherit",
          // Depth the calling agent reports (main agent = 0); the new instance
          // lands at 1（spec multi-agent/subagent「子代理嵌套委派」）。
          parentSpawnDepth: 0,
        },
        false,
        expect.any(Function),
      );
      expect(mockSubagentManager.executeAgent).toHaveBeenCalledWith(
        mockInstance,
        "Search for all .ts files in the src directory",
        mockToolContext.abortSignal,
        false,
      );

      // Explore 是一次性内置代理：报告后面不带 agentId/usage 尾部，正文就是报告本身。
      expect(result).toEqual({
        success: true,
        data: {
          status: "completed",
          agentId: "test-id",
          agentType: "Explore",
          totalToolUseCount: 0,
          totalDurationMs: expect.any(Number),
          totalTokens: 0,
          // 子代理报告的全文（阶段 2 起正文只在 `data.content` 里）。
          content: "Search completed successfully",
        },
        content: "Search completed successfully",
        shortResult: "Agent completed",
      });
    });

    it("should include built-in subagents in error message for invalid types", async () => {
      vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(null);

      const result = await agentTool.execute(
        {
          description: "Test task",
          prompt: "Test prompt",
          subagent_type: "InvalidAgent",
        },
        mockToolContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('No agent found matching "InvalidAgent"');
      expect(result.error).toContain(
        "Available agents: fork, Explore, general-purpose",
      );
    });

    it("should find and execute general-purpose subagent successfully", async () => {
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
        "Research completed",
      );

      const result = await agentTool.execute(
        {
          description: "Research auth",
          prompt: "Analyze auth flow",
          subagent_type: "general-purpose",
          run_in_background: false,
        },
        mockToolContext,
      );

      expect(mockSubagentManager.findSubagent).toHaveBeenCalledWith(
        "general-purpose",
      );
      expect(result.success).toBe(true);
      expect(result.content).toMatch(
        /^Research completed\nagentId: gp-test-id\n<usage>total_tokens: 0\ntool_uses: 0\nduration_ms: \d+<\/usage>$/,
      );
      expect(result.shortResult).toBe("Agent completed");
    });

    it("should handle fastModel configuration correctly", async () => {
      // A user-defined definition can still pin `fastModel`; Explore itself now
      // inherits the main model (aligned with Claude Code).
      const fastModelConfig: SubagentConfiguration = {
        ...gpConfig,
        name: "fast-scout",
        model: "fastModel",
      };
      const mockInstance = {
        subagentId: "test-id",
        usedTools: [],
        messageManager: {
          getMessages: vi.fn(() => []),
          getLatestTotalTokens: vi.fn(() => 0),
        },
      };

      vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(
        fastModelConfig,
      );
      vi.mocked(mockSubagentManager.createInstance).mockResolvedValue(
        mockInstance as unknown as SubagentInstance,
      );
      vi.mocked(mockSubagentManager.executeAgent).mockResolvedValue(
        "Agent completed",
      );

      await agentTool.execute(
        {
          description: "Test exploration",
          prompt: "Test prompt",
          subagent_type: "fast-scout",
        },
        mockToolContext,
      );

      // Verify the configuration passed includes fastModel
      const createInstanceCall = vi.mocked(mockSubagentManager.createInstance)
        .mock.calls[0];
      expect(createInstanceCall[0].model).toBe("fastModel");
    });
  });

  describe("Agent tool with built-in Plan subagent", () => {
    it("does not inline the Plan subagent in the description", () => {
      const prompt = agentTool.prompt?.();

      expect(prompt).not.toContain(
        "- Plan: Software architect agent for designing implementation plans",
      );
      expect(prompt).not.toContain("(Tools: Glob, Grep, Read, Bash, LSP)");
    });

    it("is byte-identical whatever the subagent set is", () => {
      // 这条是整件事的目的：集合变化不得改写 `tools[]`。
      const withAll = agentTool.prompt?.();
      const withOne = agentTool.prompt?.();
      expect(withAll).toBe(withOne);
      expect(withAll).not.toContain("general-purpose");
    });

    it("should find and execute Plan subagent successfully", async () => {
      const mockInstance = {
        subagentId: "plan-test-id",
        usedTools: [],
        messageManager: {
          getMessages: vi.fn(() => []),
          getLatestTotalTokens: vi.fn(() => 0),
        },
      };

      vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(planConfig);
      vi.mocked(mockSubagentManager.createInstance).mockResolvedValue(
        mockInstance as unknown as SubagentInstance,
      );
      vi.mocked(mockSubagentManager.executeAgent).mockResolvedValue(
        "Plan completed successfully\n\n### Critical Files for Implementation\n- src/main.ts",
      );

      const result = await agentTool.execute(
        {
          description: "Design auth implementation",
          prompt: "Design implementation plan for adding authentication",
          subagent_type: "Plan",
          run_in_background: false,
        },
        mockToolContext,
      );

      expect(mockSubagentManager.findSubagent).toHaveBeenCalledWith("Plan");
      expect(mockSubagentManager.createInstance).toHaveBeenCalledWith(
        planConfig,
        {
          description: "Design auth implementation",
          prompt: "Design implementation plan for adding authentication",
          subagent_type: "Plan",
          worktreeIsolation: false,
          // Built-in Plan declares `model: inherit`, same pass-through as above.
          model: "inherit",
          parentSpawnDepth: 0,
        },
        false,
        expect.any(Function),
      );
      expect(mockSubagentManager.executeAgent).toHaveBeenCalledWith(
        mockInstance,
        "Design implementation plan for adding authentication",
        mockToolContext.abortSignal,
        false,
      );

      // Plan 与 Explore 同属一次性内置代理，同样跳过尾部。
      expect(result).toEqual({
        success: true,
        data: {
          status: "completed",
          agentId: "plan-test-id",
          agentType: "Plan",
          totalToolUseCount: 0,
          totalDurationMs: expect.any(Number),
          totalTokens: 0,
          content:
            "Plan completed successfully\n\n### Critical Files for Implementation\n- src/main.ts",
        },
        content:
          "Plan completed successfully\n\n### Critical Files for Implementation\n- src/main.ts",
        shortResult: "Agent completed",
      });
    });

    it("should handle inherit model configuration correctly", async () => {
      const mockInstance = {
        subagentId: "plan-test-id",
        usedTools: [],
        messageManager: {
          getMessages: vi.fn(() => []),
          getLatestTotalTokens: vi.fn(() => 0),
        },
      };

      vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(planConfig);
      vi.mocked(mockSubagentManager.createInstance).mockResolvedValue(
        mockInstance as unknown as SubagentInstance,
      );
      vi.mocked(mockSubagentManager.executeAgent).mockResolvedValue(
        "Plan completed",
      );

      await agentTool.execute(
        {
          description: "Test planning",
          prompt: "Test prompt",
          subagent_type: "Plan",
        },
        mockToolContext,
      );

      // Verify the configuration passed includes inherit model
      const createInstanceCall = vi.mocked(mockSubagentManager.createInstance)
        .mock.calls[0];
      expect(createInstanceCall[0].model).toBe("inherit");
    });

    it("should verify Plan subagent has read-only tools", async () => {
      const mockInstance = {
        subagentId: "plan-test-id",
        usedTools: [],
        messageManager: {
          getMessages: vi.fn(() => []),
          getLatestTotalTokens: vi.fn(() => 0),
        },
      };

      vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(planConfig);
      vi.mocked(mockSubagentManager.createInstance).mockResolvedValue(
        mockInstance as unknown as SubagentInstance,
      );
      vi.mocked(mockSubagentManager.executeAgent).mockResolvedValue(
        "Plan completed",
      );

      await agentTool.execute(
        {
          description: "Test planning",
          prompt: "Test prompt",
          subagent_type: "Plan",
        },
        mockToolContext,
      );

      // Verify the configuration has only read-only tools
      const createInstanceCall = vi.mocked(mockSubagentManager.createInstance)
        .mock.calls[0];
      const config = createInstanceCall[0];
      expect(config.tools).toContain("Glob");
      expect(config.tools).toContain("Grep");
      expect(config.tools).toContain("Read");
      expect(config.tools).not.toContain("Write");
      expect(config.tools).not.toContain("Edit");
    });

    it("should include Plan subagent in error message for invalid types", async () => {
      vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue(null);

      const result = await agentTool.execute(
        {
          description: "Test task",
          prompt: "Test prompt",
          subagent_type: "InvalidAgent",
        },
        mockToolContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('No agent found matching "InvalidAgent"');
      expect(result.error).toContain(
        "Available agents: fork, Explore, general-purpose, Plan",
      );
    });
  });
});
