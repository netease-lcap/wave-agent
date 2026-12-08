import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mock os.homedir BEFORE importing anything else
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return {
    ...actual,
    homedir: () => "/home/user",
    default: {
      ...actual,
      homedir: () => "/home/user",
    },
  };
});

import { Agent } from "../../src/agent.js";
import fs from "node:fs/promises";
import path from "node:path";
import { callAgent } from "../../src/services/aiService.js";
import type { ToolManager } from "../../src/managers/toolManager.js";
import type { ToolContext } from "../../src/tools/types.js";

vi.mock("node:fs/promises");
vi.mock("../../src/services/aiService.js");

// 七个核心工具默认进池、不在 `tools[]`。本文件的脚本模型是平铺调用 `Write`，
// 要验的是 plan 模式对写入的拦截，与池化无关，故把二级开关钉成关。
vi.mock("../../src/services/replAvailability.js", () => ({
  REPL_DEFAULT_ENABLED: true,
  REPL_CORE_TOOLS_DEFAULT_ENABLED: true,
  isReplEnabled: () => true,
  isReplCoreToolsEnabled: () => false,
  getNonDeferrableBuiltins: () => new Set<string>(),
}));

describe("Plan Mode Integration", () => {
  const workdir = "/test/workdir";
  const homedir = "/home/user";
  const planDir = path.join(homedir, ".wave", "plans");
  let activeAgent: Agent | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fs.mkdir).mockResolvedValue(undefined);
    vi.mocked(fs.readFile).mockResolvedValue("");
    vi.mocked(fs.access).mockRejectedValue(new Error("ENOENT"));

    process.env.WAVE_API_KEY = "test-key";
    process.env.WAVE_BASE_URL = "https://test.api";
  });

  afterEach(async () => {
    if (activeAgent) {
      await activeAgent.destroy();
      activeAgent = undefined;
    }
  });

  it("should transition to plan mode and generate a plan file path", async () => {
    const agent = await Agent.create({ workdir });
    activeAgent = agent;

    expect(agent.getPermissionMode()).toBe("default");

    // Transition to plan mode
    agent.setPermissionMode("plan");

    expect(agent.getPermissionMode()).toBe("plan");

    // Wait for async plan file path generation
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(fs.mkdir).toHaveBeenCalledWith(planDir, { recursive: true });

    // Unified with the former exitPlanMode path-generation case: the plan
    // dir is created and a random .md plan file path is resolved.
    const planFilePath = (
      agent as unknown as {
        permissionManager: { getPlanFilePath: () => string | undefined };
      }
    ).permissionManager.getPlanFilePath();
    expect(planFilePath).toBeDefined();
    expect(planFilePath).toContain(".md");
  });

  it("should include plan reminder in messages when in plan mode", async () => {
    const agent = await Agent.create({ workdir });
    activeAgent = agent;

    // Transition to plan mode and wait for path generation
    agent.setPermissionMode("plan");

    // Wait for async plan file path generation
    let planFilePath: string | undefined;
    for (let i = 0; i < 20; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      planFilePath = agent.getPlanFilePath();
      if (planFilePath) break;
    }
    expect(planFilePath).toBeDefined();

    vi.mocked(callAgent).mockResolvedValue({
      content: "I will write a plan.",
      finish_reason: "stop",
    });

    await agent.sendMessage("I will write a plan.");

    // Check all calls to callAgent
    const calls = vi.mocked(callAgent).mock.calls;

    // Plan mode content is now injected as user messages, not in systemPrompt
    // convertMessagesForAPI converts user content to content parts arrays
    const getText = (content: unknown): string => {
      if (typeof content === "string") return content;
      if (Array.isArray(content))
        return content
          .map((p: { type: string; text?: string }) =>
            p.type === "text" ? (p.text ?? "") : "",
          )
          .join("");
      return "";
    };
    const callWithPlanInfo = calls.find((call) => {
      const options = call[0];
      const userMessages =
        (options.messages as Array<{ role: string; content: unknown }>)?.filter(
          (m) => m.role === "user",
        ) ?? [];
      return userMessages.some((m) =>
        getText(m.content).includes("Plan File Info"),
      );
    });

    expect(callWithPlanInfo).toBeDefined();
    if (callWithPlanInfo) {
      const userMessages = (
        callWithPlanInfo[0].messages as Array<{
          role: string;
          content: unknown;
        }>
      ).filter((m) => m.role === "user");
      const planMessage = userMessages.find((m) =>
        getText(m.content).includes("Plan File Info"),
      );
      expect(planMessage).toBeDefined();
      expect(getText(planMessage!.content)).toContain(
        "No plan file exists yet",
      );
    }
  });

  it("should allow writing to the plan file but block other writes", async () => {
    const agent = await Agent.create({ workdir });
    activeAgent = agent;

    // Transition to plan mode and wait for path generation
    agent.setPermissionMode("plan");

    // Wait for async plan file path generation
    let planFilePath: string | undefined;
    for (let i = 0; i < 20; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      planFilePath = agent.getPlanFilePath();
      if (planFilePath) break;
    }
    expect(planFilePath).toBeDefined();

    // Mock AI calling a tool to write to a non-plan file
    vi.mocked(callAgent)
      .mockResolvedValueOnce({
        content: undefined,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: {
              name: "Write",
              arguments: JSON.stringify({
                file_path: "/test/workdir/src/index.ts",
                content: "malicious code",
              }),
            },
          },
        ],
        finish_reason: "tool_calls",
      })
      .mockResolvedValueOnce({
        content: "Done",
        finish_reason: "stop",
      });

    await agent.sendMessage("write to file");

    // The assistant message should contain the tool result indicating denial
    const messages = agent.messages;
    // Find the assistant message that contains the tool block
    const assistantMessage = messages.find(
      (m) => m.role === "assistant" && m.blocks?.some((b) => b.type === "tool"),
    );

    expect(assistantMessage).toBeDefined();
    const toolBlock = assistantMessage?.blocks?.find((b) => b.type === "tool");
    expect(toolBlock).toBeDefined();
    if (toolBlock && toolBlock.type === "tool") {
      // In integration test, the tool output is what we expect
      expect(String(toolBlock.result)).toContain(
        "only allowed to edit the designated plan file",
      );
    }
  });

  it("should trigger full plan mode transition from bypassPermissions via EnterPlanMode tool", async () => {
    // Regression test for commit ead3e8f6: in bypass mode, canUseTool callback
    // is not invoked, so the mode change must still trigger planManager and
    // onPermissionModeChange. The original fix only called
    // toolManager.setPermissionMode("plan") which misses plan file generation
    // and the UI callback.
    let modeChangedTo: string | null = null;

    const agent = await Agent.create({
      workdir,
      permissionMode: "bypassPermissions",
      canUseTool: async () => ({ behavior: "allow" }),
      callbacks: {
        onPermissionModeChange: (mode: string) => {
          modeChangedTo = mode;
        },
      },
    });
    activeAgent = agent;

    expect(agent.getPermissionMode()).toBe("bypassPermissions");
    expect(agent.getPlanFilePath()).toBeUndefined();

    // Simulate EnterPlanMode tool execution (bypass auto-allows it, then the
    // tool calls requestPermissionModeChange("plan"))
    // Directly call setPermissionMode to simulate what the fixed
    // requestPermissionModeChange does (full transition)
    agent.setPermissionMode("plan");

    expect(agent.getPermissionMode()).toBe("plan");
    expect(modeChangedTo).toBe("plan");

    // Wait for async plan file path generation
    let planFilePath: string | undefined;
    for (let i = 0; i < 20; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      planFilePath = agent.getPlanFilePath();
      if (planFilePath) break;
    }
    expect(planFilePath).toBeDefined();

    // Both plan mode tools stay reachable in every permission mode; the
    // runtime guard, not the tool list, validates the mode. They are deferred
    // (Claude Code's `shouldDefer: true` pair), so they live in exactly one
    // place: inside the REPL sandbox when that channel is open, and flat in
    // `tools[]` when it is closed.
    const toolManager = (agent as unknown as { toolManager: ToolManager })
      .toolManager;
    const flat = agent.getAvailableToolNames();
    const sandboxed = toolManager.getOnDemandToolNames() ?? [];
    for (const name of ["ExitPlanMode", "EnterPlanMode"]) {
      // Exactly one of the two homes: never both (the model would see the same
      // tool twice) and never neither (it must stay reachable in every mode).
      expect(flat.includes(name)).not.toBe(sandboxed.includes(name));
    }

    await agent.destroy();
    activeAgent = undefined;
  });

  it("still asks the user to approve ExitPlanMode in a bypass-authorized session", async () => {
    // A session started in bypassPermissions keeps its "don't ask me"
    // authorization inside plan mode, but leaving plan mode is the user's
    // approval of the plan and must still reach them (Claude Code:
    // requiresUserInteraction returns the ask before the bypass step).
    const requestedTools: string[] = [];
    const agent = await Agent.create({
      workdir,
      permissionMode: "bypassPermissions",
      canUseTool: async (context) => {
        requestedTools.push(context.toolName);
        return { behavior: "allow", newPermissionMode: "default" };
      },
    });
    activeAgent = agent;

    agent.setPermissionMode("plan");
    for (let i = 0; i < 20; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (agent.getPlanFilePath()) break;
    }
    expect(agent.getPlanFilePath()).toBeDefined();

    const toolManager = (agent as unknown as { toolManager: ToolManager })
      .toolManager;
    const result = await toolManager.execute("ExitPlanMode", {}, {
      workdir,
    } as unknown as ToolContext);

    expect(requestedTools).toEqual(["ExitPlanMode"]);
    expect(result.success).toBe(true);
    expect(agent.getPermissionMode()).toBe("default");

    await agent.destroy();
    activeAgent = undefined;
  });
});
