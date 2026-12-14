import { describe, it, expect, vi, beforeEach } from "vitest";
import { agentTool } from "../../src/tools/agentTool.js";
import { TaskManager } from "../../src/services/taskManager.js";
import {
  SubagentManager,
  type SubagentInstance,
} from "../../src/managers/subagentManager.js";
import { createForkSubagentConfiguration } from "../../src/builtin/forkSubagent.js";
import type { Message } from "../../src/types/index.js";
import type { ToolContext } from "../../src/tools/types.js";
import { Container } from "../../src/utils/container.js";

// Spec multi-agent/fork-subagent-tool: the fork as an Agent-tool subagent_type.
// The manager is mocked — what is under test here is the tool's own guards and
// the parameters it hands to createInstance, not the fork machinery itself
// (that has its own tests in subagentManager.inheritParentContext.test.ts).

vi.mock("../../src/managers/subagentManager.js");

const conversation: Message[] = [
  {
    id: "msg-user-1",
    role: "user",
    timestamp: "2026-12-08T10:00:00.000Z",
    blocks: [{ type: "text", content: "按我们刚讨论的方案改", stage: "end" }],
  },
];

function messageManagerWith(
  messages: Message[],
): ToolContext["messageManager"] {
  return {
    getMessages: vi.fn(() => messages),
  } as unknown as ToolContext["messageManager"];
}

describe("Agent Tool - fork subagent", () => {
  let mockSubagentManager: SubagentManager;
  let mockInstance: SubagentInstance;
  let context: ToolContext;

  beforeEach(() => {
    vi.clearAllMocks();

    mockInstance = {
      subagentId: "fork-abc123",
      usedTools: [],
      messageManager: {
        getMessages: vi.fn(() => []),
        getLatestTotalTokens: vi.fn(() => 0),
        addUserMessage: vi.fn(),
      },
    } as unknown as SubagentInstance;

    mockSubagentManager = {
      getConfigurations: vi.fn(() => []),
      findSubagent: vi.fn(),
      createInstance: vi.fn(),
      executeAgent: vi.fn(),
      backgroundInstance: vi.fn(),
      cleanupInstance: vi.fn(),
    } as unknown as SubagentManager;

    context = {
      abortSignal: new AbortController().signal,
      workdir: "/test/workdir",
      taskManager: new TaskManager(new Container(), "test-session"),
      subagentManager: mockSubagentManager,
      messageManager: messageManagerWith(conversation),
    };
  });

  it("starts a fork from a copy of the conversation, on the session's own model", async () => {
    vi.mocked(mockSubagentManager.createInstance).mockResolvedValue(
      mockInstance,
    );
    vi.mocked(mockSubagentManager.executeAgent).mockResolvedValue("done");

    const result = await agentTool.execute(
      {
        description: "改接口",
        prompt: "按刚才讨论的方案把接口改了",
        subagent_type: "fork",
      },
      context,
    );

    expect(result.success).toBe(true);
    // The fork is synthesized by the tool itself: the name never goes through
    // name resolution, so a same-named agent file cannot claim it.
    expect(mockSubagentManager.findSubagent).not.toHaveBeenCalled();
    expect(
      vi.mocked(mockSubagentManager.createInstance).mock.calls[0][0],
    ).toMatchObject({ name: "fork", scope: "builtin" });
    const parameters = vi.mocked(mockSubagentManager.createInstance).mock
      .calls[0][1];
    expect(parameters).toMatchObject({
      subagent_type: "fork",
      inheritParentContext: true,
      // Whose conversation it continues: the one this call was made from.
      inheritFrom: context.messageManager,
      maxTurns: 200,
    });
    // A model override is ignored for forks: neither the definition nor the
    // call may switch the model the session is running on.
    expect(parameters).not.toHaveProperty("model");
  });

  it("refuses a fork before the first conversation turn", async () => {
    context.messageManager = messageManagerWith([
      {
        id: "msg-notice",
        role: "user",
        timestamp: "2026-12-08T10:00:00.000Z",
        blocks: [{ type: "notice", level: "info", content: "started" }],
      } as unknown as Message,
    ]);

    const result = await agentTool.execute(
      {
        description: "改接口",
        prompt: "按刚才讨论的方案把接口改了",
        subagent_type: "fork",
      },
      context,
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("first conversation turn");
    expect(mockSubagentManager.createInstance).not.toHaveBeenCalled();
  });

  it("refuses another fork inside a fork", async () => {
    context.forkChild = true;

    const result = await agentTool.execute(
      {
        description: "再看一处",
        prompt: "顺便把另一个文件也改了",
        subagent_type: "fork",
      },
      context,
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("not available inside a forked worker");
    expect(mockSubagentManager.createInstance).not.toHaveBeenCalled();
  });

  it("still lets a fork spawn a named subagent", async () => {
    context.forkChild = true;
    vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue({
      name: "explore",
      description: "search",
      systemPrompt: "",
      filePath: "",
      scope: "builtin",
      priority: 0,
    });
    vi.mocked(mockSubagentManager.createInstance).mockResolvedValue(
      mockInstance,
    );
    vi.mocked(mockSubagentManager.executeAgent).mockResolvedValue("found it");

    const result = await agentTool.execute(
      {
        description: "找一处定义",
        prompt: "找出 login 在哪定义",
        subagent_type: "explore",
      },
      context,
    );

    // Only a second fork is refused — the same boundary as Claude Code, which
    // checks for a forked worker inside its fork branch alone.
    expect(result.success).toBe(true);
    expect(mockSubagentManager.findSubagent).toHaveBeenCalledWith("explore");
    expect(
      vi.mocked(mockSubagentManager.createInstance).mock.calls[0][1],
    ).not.toHaveProperty("inheritParentContext");
  });

  it("tells an isolated fork where it is before the directive", async () => {
    mockInstance.worktree = {
      session: {
        originalCwd: "/test/workdir",
        worktreePath: "/test/worktrees/sa-fork",
        worktreeBranch: "wave/fork",
        worktreeName: "sa-fork",
        isNew: true,
        repoRoot: "/test/workdir",
      },
    } as unknown as SubagentInstance["worktree"];
    vi.mocked(mockSubagentManager.createInstance).mockResolvedValue(
      mockInstance,
    );
    vi.mocked(mockSubagentManager.executeAgent).mockResolvedValue("done");

    const result = await agentTool.execute(
      {
        description: "改接口",
        prompt: "按刚才讨论的方案把接口改了",
        subagent_type: "fork",
        isolation: "worktree",
      },
      context,
    );

    expect(result.success).toBe(true);
    expect(
      vi.mocked(mockSubagentManager.createInstance).mock.calls[0][1],
    ).toMatchObject({ worktreeIsolation: true });
    // The inherited history was recorded in the parent directory, so the fork
    // has to be told it is standing somewhere else.
    const notice = vi.mocked(mockInstance.messageManager.addUserMessage).mock
      .calls[0][0] as { content: string; isMeta?: boolean };
    expect(notice.isMeta).toBe(true);
    expect(notice.content).toContain("/test/worktrees/sa-fork");
    expect(notice.content).toContain("/test/workdir");
  });

  it("names `fork` among the available agents when the type is unknown", async () => {
    vi.mocked(mockSubagentManager.getConfigurations).mockReturnValue([
      {
        name: "explore",
        description: "search",
        systemPrompt: "",
        filePath: "",
        scope: "builtin",
        priority: 0,
      },
    ]);

    const result = await agentTool.execute(
      { description: "改接口", prompt: "做点什么", subagent_type: "nope" },
      context,
    );

    expect(result.success).toBe(false);
    // Everything the model may actually name has to be in this line, even the
    // types that no configuration can list.
    expect(result.error).toContain("fork");
    expect(result.error).toContain("explore");
  });

  it("is not hideable by a plugin's agent.offer", async () => {
    vi.mocked(mockSubagentManager.createInstance).mockResolvedValue(
      mockInstance,
    );
    vi.mocked(mockSubagentManager.executeAgent).mockResolvedValue("done");

    const dispatchAgentOffer = vi.fn().mockResolvedValue(false);
    const dispatchAgentSpawn = vi.fn(
      async (event: unknown, next: (event: unknown) => Promise<unknown>) =>
        next(event),
    );
    context.modManager = {
      dispatchAgentOffer,
      dispatchAgentSpawn,
    } as unknown as ToolContext["modManager"];

    const result = await agentTool.execute(
      {
        description: "改接口",
        prompt: "按刚才讨论的方案把接口改了",
        subagent_type: "fork",
      },
      context,
    );

    expect(result.success).toBe(true);
    expect(dispatchAgentOffer).not.toHaveBeenCalled();
    expect(dispatchAgentSpawn).toHaveBeenCalled();
  });

  it("does not resurrect the fork config from an on-disk definition", async () => {
    // Whatever a same-named file says, `subagent_type: "fork"` is the built-in.
    vi.mocked(mockSubagentManager.findSubagent).mockResolvedValue({
      ...createForkSubagentConfiguration(),
      name: "fork",
      description: "a user file that claims the name",
      systemPrompt: "disk prompt",
      scope: "user",
    });
    vi.mocked(mockSubagentManager.createInstance).mockResolvedValue(
      mockInstance,
    );
    vi.mocked(mockSubagentManager.executeAgent).mockResolvedValue("done");

    await agentTool.execute(
      {
        description: "改接口",
        prompt: "按刚才讨论的方案把接口改了",
        subagent_type: "fork",
      },
      context,
    );

    expect(mockSubagentManager.findSubagent).not.toHaveBeenCalled();
    expect(
      vi.mocked(mockSubagentManager.createInstance).mock.calls[0][0]
        .systemPrompt,
    ).toContain("worker fork");
  });
});
