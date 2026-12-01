import { describe, it, expect, vi } from "vitest";
import { Container } from "../../src/utils/container.js";
import { AIManager } from "../../src/managers/aiManager.js";
import { MessageManager } from "../../src/managers/messageManager.js";
import { ToolManager } from "../../src/managers/toolManager.js";
import { SEND_USER_MESSAGE_TOOL_NAME } from "../../src/constants/tools.js";
import type { GatewayConfig, ModelConfig } from "../../src/types/index.js";
import type { Message, ToolBlock } from "../../src/types/messaging.js";
import * as aiService from "../../src/services/aiService.js";

/**
 * 聚焦视图「这一轮什么都没交」的兜底（spec `ui/focus-view-cli.md` 场景 8）：一轮
 * 结束时没调 `SendUserMessage`，用户屏幕上就是空的（正文不显示，写没写都一样）——
 * 这时注入**一条** meta 提醒并把这一轮续下去；同一轮只提醒一次，交了东西就不提醒。
 *
 * 判定读的是落盘后的块（`nestedToolCalls` 也算），所以这里走真实的
 * `MessageManager` / `ToolManager`，只把模型调用换成脚本化的 `callAgent`。
 */

vi.mock("../../src/utils/globalLogger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("node:fs", () => ({ existsSync: vi.fn() }));

vi.mock("../../src/utils/gitUtils.js", () => ({ isGitRepository: vi.fn() }));

vi.mock("../../src/services/aiService.js", () => ({
  callAgent: vi.fn(),
  compactMessages: vi.fn(),
  transformMessagesForExplicitCache: vi.fn((m) => m),
  extendUsageWithCacheMetrics: vi.fn((u) => u),
}));

vi.mock("../../src/services/memory.js", () => ({
  MemoryService: vi.fn().mockImplementation(() => ({
    getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
    getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
    ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
    getAutoMemoryContent: vi.fn().mockResolvedValue(""),
  })),
  getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
}));

const GATEWAY: GatewayConfig = {
  apiKey: "test-api-key",
  baseURL: "https://test-gateway.com",
};
const MODEL: ModelConfig = {
  model: "test-agent-model",
  fastModel: "test-fast-model",
};
const USAGE = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };

// 兜底提醒自己的措辞，用来把它与每轮其它 meta 注入分开。
const REMINDER_MARKER = "hidden from the user";

function createContainer() {
  const container = new Container();
  container.register("ConfigurationService", {
    setOptions: vi.fn(),
    resolveGatewayConfig: vi.fn().mockReturnValue(GATEWAY),
    resolveModelConfig: vi.fn().mockReturnValue(MODEL),
    resolveContextWindow: vi.fn().mockReturnValue(96000),
    resolveMaxOutputTokens: vi.fn().mockReturnValue(4096),
    resolveAutoMemoryEnabled: vi.fn().mockReturnValue(false),
    resolveLanguage: vi.fn().mockReturnValue(undefined),
    getEnvironmentVars: vi.fn().mockReturnValue({}),
    getMergedEnv: vi.fn().mockReturnValue({}),
  });
  container.register("TaskManager", {
    on: vi.fn(),
    listTasks: vi.fn().mockResolvedValue([]),
  });
  container.register("MemoryService", {
    getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
    getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
    ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
    getAutoMemoryContent: vi.fn().mockResolvedValue(""),
  });
  container.register("PermissionManager", {
    getCurrentEffectiveMode: vi.fn().mockReturnValue("default"),
    clearTemporaryRules: vi.fn(),
    getPlanFilePath: vi.fn().mockReturnValue(undefined),
    setHasExitedPlanMode: vi.fn(),
    hasExitedPlanModeInSession: vi.fn(() => false),
    setNeedsPlanExitedAttachment: vi.fn(),
    getNeedsPlanModeExitAttachment: vi.fn(() => false),
    isToolDenied: vi.fn().mockReturnValue(false),
  });
  container.register("SubagentManager", {
    getConfigurations: vi.fn().mockReturnValue([]),
  });
  container.register("SkillManager", {
    getAvailableSkills: vi.fn().mockReturnValue([]),
  });
  container.register("MessageQueue", {
    hasNotifications: vi.fn().mockReturnValue(false),
    drainNotifications: vi.fn().mockReturnValue([]),
    getQueue: vi.fn().mockReturnValue([]),
  });
  container.register("ForegroundTaskManager", {});
  container.register("LspManager", {});
  container.register("McpManager", {
    getMcpToolsConfig: vi.fn().mockReturnValue([]),
    getMcpToolOutputSchemas: vi.fn().mockReturnValue(new Map()),
    isMcpTool: vi.fn().mockReturnValue(false),
    getMcpToolPlugins: vi.fn().mockReturnValue([]),
  });
  container.register("BackgroundTaskManager", {
    listTasks: vi.fn().mockReturnValue([]),
    getAllTasks: vi.fn().mockReturnValue([]),
  });
  container.register("HookManager", undefined);
  container.register("ReversionManager", undefined);
  container.register("PlanManager", undefined);
  return container;
}

interface HarnessOptions {
  focusView?: boolean;
  subagentType?: string;
  disallowedTools?: string[];
}

function buildHarness(options: HarnessOptions = {}) {
  const container = createContainer();
  // 视图开关的真实来源：`AgentOptions` 在容器里，`resolveSystemPromptOptions`
  // 与兜底判定都读它（都不读配置快照 —— 它不是 settings 键）。
  container.register("AgentOptions", { focusView: options.focusView });

  const messageManager = new MessageManager(container, {
    workdir: "/test/workdir",
    callbacks: {},
  });
  container.register("MessageManager", messageManager);

  const toolManager = new ToolManager({
    container,
    focusView: options.focusView === true,
    disallowedTools: options.disallowedTools,
  });
  toolManager.initializeBuiltInTools();
  const execute = vi.spyOn(toolManager, "execute");
  container.register("ToolManager", toolManager);

  const aiManager = new AIManager(container, {
    workdir: "/test/workdir",
    stream: false,
    subagentType: options.subagentType,
  });
  // 只抓这一条兜底提醒：每轮本来就可能有别的 meta 注入（任务提醒之类），按
  // 它自己的措辞认，才数得清「催了几次」。
  const addUserMessage = vi.spyOn(messageManager, "addUserMessage");
  const reminders = () =>
    addUserMessage.mock.calls
      .map(([params]) => params)
      .filter(
        (params) =>
          params.isMeta === true && params.content.includes(REMINDER_MARKER),
      );

  return { aiManager, messageManager, toolManager, execute, reminders };
}

/** 模型交白卷：既没正文，也没工具调用。 */
const emptyReply = () => ({ content: "", usage: USAGE, tool_calls: [] });

/** 模型这一轮只做一次工具调用。 */
const toolCallReply = (name: string, args: string) => ({
  content: "",
  usage: USAGE,
  tool_calls: [
    {
      id: "call_1",
      type: "function" as const,
      function: { name, arguments: args },
    },
  ],
});

function toolBlocks(messageManager: MessageManager): ToolBlock[] {
  return messageManager
    .getMessages()
    .flatMap((message: Message) => message.blocks)
    .filter((block): block is ToolBlock => block.type === "tool");
}

function lastSystemPrompt(index = 0): string {
  const { systemPrompt } = vi.mocked(aiService.callAgent).mock.calls[index][0];
  if (typeof systemPrompt === "string") return systemPrompt;
  return (systemPrompt ?? []).map((block) => block.text).join("\n\n");
}

describe("focus view: the turn that delivers nothing gets one reminder", () => {
  it("injects exactly one meta reminder and continues the turn", async () => {
    const { aiManager, reminders } = buildHarness({ focusView: true });
    const mockCallAgent = vi.mocked(aiService.callAgent);
    mockCallAgent.mockImplementation(async () => emptyReply());

    await aiManager.sendAIMessage();

    const injected = reminders();
    expect(injected).toHaveLength(1);
    expect(injected[0].content).toContain(SEND_USER_MESSAGE_TOOL_NAME);
    // 续跑了一次：第一次白卷 → 提醒 → 第二次请求（仍然白卷，但不再催）。
    // 上限若被改成 2，这里会变成 3 次以上，用例即红。
    expect(mockCallAgent).toHaveBeenCalledTimes(2);
    expect(aiManager.isLoading).toBe(false);
  });

  it("reminds a turn that only wrote plain text", async () => {
    // 正文在聚焦视图里不显示：只写正文的一轮与沉默的一轮在屏幕上一模一样，所以
    // 一样要催（CC 的 brief 兜底只看交没交，不看写没写）。
    const { aiManager, reminders } = buildHarness({ focusView: true });
    const mockCallAgent = vi.mocked(aiService.callAgent);
    mockCallAgent.mockImplementation(async () => ({
      content: "The answer, written as plain text.",
      usage: USAGE,
      tool_calls: [],
    }));

    await aiManager.sendAIMessage();

    expect(reminders()).toHaveLength(1);
    expect(mockCallAgent).toHaveBeenCalledTimes(2);
  });

  it("counts an answer delivered through SendUserMessage", async () => {
    const { aiManager, messageManager, execute, reminders } = buildHarness({
      focusView: true,
    });
    const message = "答案正文，按 markdown 交付。";
    execute.mockResolvedValue({
      success: true,
      content: "Delivered to the user.",
      shortResult: "答案正文",
      data: { message },
    });
    const mockCallAgent = vi.mocked(aiService.callAgent);
    mockCallAgent
      .mockImplementationOnce(async () =>
        toolCallReply(SEND_USER_MESSAGE_TOOL_NAME, "{}"),
      )
      .mockImplementationOnce(async () => emptyReply());

    await aiManager.sendAIMessage();

    expect(reminders()).toHaveLength(0);
    expect(mockCallAgent).toHaveBeenCalledTimes(2);
    // 交付正文就是块的结果文本：渲染器把 `data.message` 原样写进去，CLI 读它。
    const block = toolBlocks(messageManager).find(
      (candidate) => candidate.name === SEND_USER_MESSAGE_TOOL_NAME,
    );
    expect(block?.result).toBe(message);
    expect(block?.data).toEqual({ message });
  });

  it("counts a call the model made inside a nested tool call", async () => {
    const { aiManager, messageManager, execute, reminders } = buildHarness({
      focusView: true,
    });
    // 真实的载体是 REPL：嵌套调用在它那块上只留下 `nestedToolCalls`，自己没有
    // 块。判定只读这个字段，与谁承载无关，所以这里用一个必然被声明的工具承载。
    execute.mockResolvedValue({
      success: true,
      content: "ok",
      nestedToolCalls: [SEND_USER_MESSAGE_TOOL_NAME],
    });
    const mockCallAgent = vi.mocked(aiService.callAgent);
    mockCallAgent
      .mockImplementationOnce(async () => toolCallReply("Bash", "{}"))
      .mockImplementationOnce(async () => emptyReply());

    await aiManager.sendAIMessage();

    expect(mockCallAgent).toHaveBeenCalledTimes(2);
    // 先确认夹具真的把名字落到了块上，否则这条用例是空转的。
    const block = toolBlocks(messageManager).find(
      (candidate) => candidate.name === "Bash",
    );
    expect(block?.nestedToolCalls).toEqual([SEND_USER_MESSAGE_TOOL_NAME]);
    expect(reminders()).toHaveLength(0);
  });

  it("stays silent when the focus view is off", async () => {
    const { aiManager, reminders } = buildHarness();
    const mockCallAgent = vi.mocked(aiService.callAgent);
    mockCallAgent.mockImplementation(async () => emptyReply());

    await aiManager.sendAIMessage();

    expect(reminders()).toHaveLength(0);
    expect(mockCallAgent).toHaveBeenCalledTimes(1);
  });

  it("reads the view from AgentOptions for the system prompt too", async () => {
    const on = buildHarness({ focusView: true });
    vi.mocked(aiService.callAgent).mockImplementation(async () => ({
      content: "answer",
      usage: USAGE,
      tool_calls: [],
    }));
    await on.aiManager.sendAIMessage();
    expect(lastSystemPrompt()).toContain("# Focus view");

    vi.mocked(aiService.callAgent).mockClear();
    const off = buildHarness();
    await off.aiManager.sendAIMessage();
    expect(lastSystemPrompt()).not.toContain("# Focus view");
  });

  it("says nothing while the tool is filtered out of the pool", async () => {
    // `--tools` / `--disallowedTools` / 一条 deny 规则都能把工具剔掉，而提示词
    // 和提醒读的是工具池：让模型去调一个它看不见的工具，比不折叠更糟。
    const { aiManager, reminders } = buildHarness({
      focusView: true,
      disallowedTools: [SEND_USER_MESSAGE_TOOL_NAME],
    });
    const mockCallAgent = vi.mocked(aiService.callAgent);
    mockCallAgent.mockImplementation(async () => emptyReply());

    await aiManager.sendAIMessage();

    expect(reminders()).toHaveLength(0);
    expect(lastSystemPrompt()).not.toContain("# Focus view");
    expect(mockCallAgent).toHaveBeenCalledTimes(1);
  });

  it("stays out of a subagent, which has neither the tool nor the reader", async () => {
    const { aiManager, reminders } = buildHarness({
      focusView: true,
      subagentType: "general-purpose",
    });
    const mockCallAgent = vi.mocked(aiService.callAgent);
    mockCallAgent.mockImplementation(async () => emptyReply());

    await aiManager.sendAIMessage();

    // 父会话开着聚焦视图，但子代理的答复回到父代理那里，它的工具池里也没有这个
    // 工具：既不该被提醒，也不该拿到那段提示词。
    expect(reminders()).toHaveLength(0);
    expect(lastSystemPrompt()).not.toContain("# Focus view");
    expect(mockCallAgent).toHaveBeenCalledTimes(1);
  });
});
