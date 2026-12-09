import { describe, it, expect, vi, beforeEach } from "vitest";
import { Container } from "../../src/utils/container.js";
import { TaskManager } from "../../src/services/taskManager.js";
import { AIManager } from "../../src/managers/aiManager.js";
import { ConfigurationService } from "../../src/services/configurationService.js";
import type { MessageManager } from "../../src/managers/messageManager.js";
import type { ToolManager } from "../../src/managers/toolManager.js";
import type { PermissionManager } from "../../src/managers/permissionManager.js";
import type {
  GatewayConfig,
  Message,
  ModelConfig,
} from "../../src/types/index.js";
import * as aiService from "../../src/services/aiService.js";
import { DEFAULT_LANGUAGE } from "../../src/utils/constants.js";
import { logger } from "../../src/utils/globalLogger.js";

vi.mock("../../src/utils/globalLogger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

const { recordTokenUsageMock } = vi.hoisted(() => ({
  recordTokenUsageMock:
    vi.fn<
      (record: {
        model: string;
        inputTokens?: number;
        outputTokens?: number;
        cacheReadTokens?: number;
        cacheCreationTokens?: number;
      }) => void
    >(),
}));

vi.mock("../../src/telemetry/metrics.js", () => ({
  recordTokenUsage: recordTokenUsageMock,
  recordActiveTime: vi.fn(),
}));

const { logOTelEventMock } = vi.hoisted(() => ({
  logOTelEventMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../src/telemetry/events.js", () => ({
  logOTelEvent: logOTelEventMock,
  logRequestContentEvents: vi.fn().mockResolvedValue(undefined),
  resetContentEventState: vi.fn(),
}));

// Mock node:fs
vi.mock("node:fs", () => ({
  existsSync: vi.fn(),
}));

// Mock gitUtils
vi.mock("../../src/utils/gitUtils.js", () => ({
  isGitRepository: vi.fn(),
}));

// Mock the aiService module
vi.mock("../../src/services/aiService.js", () => ({
  callAgent: vi.fn().mockImplementation(async (options) => {
    if (options.onContentDelta) options.onContentDelta("Test response");
    return {
      content: "Test response",
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
      tool_calls: [],
    };
  }),
  compactMessages: vi.fn().mockResolvedValue({
    content: "Compacted content",
    usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
  }),
  transformMessagesForExplicitCache: vi.fn((m) => m),
  extendUsageWithCacheMetrics: vi.fn((u) => u),
}));

// Mock the memory service
vi.mock("../../src/services/memory.js", () => ({
  MemoryService: vi.fn().mockImplementation(() => ({
    getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
    getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
    ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
    getAutoMemoryContent: vi.fn().mockResolvedValue(""),
  })),
  getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
}));

vi.mock("../../src/utils/messageOperations.js", () => ({}));

// The prompt text asserted below lives in the full tier, so pin the lean switch
// off for this file (the code default is on).
vi.mock("../../src/services/leanPrompt.js", () => ({
  isLeanPromptEnabled: vi.fn().mockReturnValue(false),
}));

vi.mock("../../src/utils/convertMessagesForAPI.js", () => ({
  convertMessagesForAPI: vi.fn().mockReturnValue([]),
}));

/** Flatten systemPrompt (string or SystemPromptBlock[]) into a single string. */
function flattenSystemPrompt(sp: unknown): string {
  if (typeof sp === "string") return sp;
  if (Array.isArray(sp))
    return sp.map((b: { text: string }) => b.text).join("\n\n");
  return "";
}

describe("AIManager", () => {
  let aiManager: AIManager;
  let container: Container;
  let mockMessageManager: MessageManager;
  let mockToolManager: ToolManager;

  const mockGatewayConfig: GatewayConfig = {
    apiKey: "test-api-key",
    baseURL: "https://test-gateway.com",
  };

  const mockModelConfig: ModelConfig = {
    model: "test-agent-model",
    fastModel: "test-fast-model",
  };

  beforeEach(async () => {
    // Create mock MessageManager
    mockMessageManager = {
      getSessionId: vi.fn().mockReturnValue("test-session-id"),
      getMessages: vi.fn().mockReturnValue([]),
      addAssistantMessage: vi.fn(),
      discardAssistantMessage: vi.fn(),
      addUserMessage: vi.fn(),
      appendCurrentMessageContent: vi.fn(),
      appendCurrentMessageReasoning: vi.fn(),
      updateToolBlock: vi.fn(),
      mergeAssistantAdditionalFields: vi.fn(),
      setMessages: vi.fn(),
      getLatestTotalTokens: vi.fn().mockReturnValue(0),
      getCombinedMemory: vi.fn().mockResolvedValue(""),
      getMemoryForInjection: vi.fn().mockResolvedValue({ prependContent: "" }),
      processTriggeredRules: vi.fn().mockReturnValue([]),
      addNoticeBlock: vi.fn(),
      setlatestTotalTokens: vi.fn(),
      saveSession: vi.fn().mockResolvedValue(undefined),
      compactMessagesAndUpdateSession: vi.fn(),
      getTranscriptPath: vi.fn().mockReturnValue("/test/transcript.md"),
      triggerFileRead: vi.fn(),
      finalizeStreamingBlocks: vi.fn(),
      finalizeAbortedToolBlocks: vi.fn(),
    } as unknown as MessageManager;

    // Create mock ToolManager
    mockToolManager = {
      getToolsConfig: vi.fn().mockReturnValue([]),
      getTools: vi.fn().mockReturnValue([]),
      getOnDemandToolNames: vi.fn().mockReturnValue(undefined),
      list: vi.fn().mockReturnValue([]),
      execute: vi
        .fn()
        .mockResolvedValue({ success: true, content: "test result" }),
      isConcurrencySafe: vi.fn().mockReturnValue(true),
    } as unknown as ToolManager;

    // Create mock Logger

    const taskManager = {
      on: vi.fn(),
      listTasks: vi.fn().mockResolvedValue([]),
    } as unknown as TaskManager;

    // Mock ConfigurationService
    const mockConfigurationService = {
      setOptions: vi.fn(),
      resolveGatewayConfig: vi.fn().mockReturnValue(mockGatewayConfig),
      resolveModelConfig: vi.fn().mockReturnValue(mockModelConfig),
      resolveContextWindow: vi.fn().mockReturnValue(96000),
      resolveMaxOutputTokens: vi.fn().mockReturnValue(4096),
      resolveAutoMemoryEnabled: vi.fn().mockReturnValue(true),
      resolveLanguage: vi.fn().mockReturnValue(undefined),
      getEnvironmentVars: vi.fn().mockReturnValue({}),
    };

    container = new Container();
    container.register("ConfigurationService", mockConfigurationService);
    container.register("MessageManager", mockMessageManager);
    container.register("ToolManager", mockToolManager);
    container.register("TaskManager", taskManager);
    container.register("MemoryService", {
      getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
      getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
      ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
      getAutoMemoryContent: vi.fn().mockResolvedValue(""),
    });
    container.register("PermissionManager", {
      getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
      clearTemporaryRules: vi.fn(),
      getPlanFilePath: vi.fn().mockReturnValue(undefined),
      setHasExitedPlanMode: vi.fn(),
      hasExitedPlanModeInSession: vi.fn(() => false),
      setNeedsPlanModeExitAttachment: vi.fn(),
      getNeedsPlanModeExitAttachment: vi.fn(() => false),
    } as unknown as Record<string, unknown>);

    // Mock SubagentManager and register it
    container.register("SubagentManager", {
      getConfigurations: vi.fn().mockReturnValue([]),
    });

    // Mock SkillManager and register it
    container.register("SkillManager", {
      getAvailableSkills: vi.fn().mockReturnValue([]),
    });

    // Mock MessageQueue with no pending notifications
    container.register("MessageQueue", {
      hasNotifications: vi.fn().mockReturnValue(false),
      drainNotifications: vi.fn().mockReturnValue([]),
    });

    // Create AIManager instance
    aiManager = new AIManager(container, {
      workdir: "/test/workdir",
      stream: false,
    });

    // Mock addUserMessage to save session (simulating real behavior)
    vi.mocked(mockMessageManager.addUserMessage).mockImplementation(() => {
      mockMessageManager.saveSession();
      return "msg-id";
    });

    // Reset mocks
    vi.mocked(aiService.callAgent).mockClear();
  });

  it("should call callAgent", async () => {
    await aiManager.sendAIMessage();
    expect(aiService.callAgent).toHaveBeenCalled();
  });

  it("forwards the x-codechat-quota-* headers of a successful call to the host", async () => {
    vi.mocked(aiService.callAgent).mockImplementationOnce(async () => ({
      content: "Test response",
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
      tool_calls: [],
      response_headers: {
        "x-codechat-quota-status": "allowed_warning",
        "x-codechat-quota-weekly-utilization": "82",
        "x-unrelated-header": "ignored",
      },
    }));
    const onQuotaHeaders = vi.fn();
    const manager = new AIManager(container, {
      workdir: "/test/workdir",
      stream: false,
      callbacks: { onQuotaHeaders },
    });

    await manager.sendAIMessage();

    expect(onQuotaHeaders).toHaveBeenCalledWith({
      "x-codechat-quota-status": "allowed_warning",
      "x-codechat-quota-weekly-utilization": "82",
    });
  });

  it("forwards quota headers carried by an error response (402 / 429)", async () => {
    // 402 阻断和上游 429/5xx 的错误响应同样带额度头——「被拦下」这一刻正是
    // 用户最需要看到读数的时刻（spec: desktop/desktop-account.md 场景 10）。
    vi.mocked(aiService.callAgent).mockImplementationOnce(async () => {
      throw Object.assign(new Error("weekly quota exceeded"), {
        headers: new Headers({
          "x-codechat-quota-status": "rejected",
          "x-codechat-quota-code": "weekly_limit",
        }),
      });
    });
    const onQuotaHeaders = vi.fn();
    const manager = new AIManager(container, {
      workdir: "/test/workdir",
      stream: false,
      callbacks: { onQuotaHeaders },
    });

    await manager.sendAIMessage();

    expect(onQuotaHeaders).toHaveBeenCalledWith({
      "x-codechat-quota-status": "rejected",
      "x-codechat-quota-code": "weekly_limit",
    });
  });

  it("keeps the last quota headers for $.session.usage(), merging field-wise", async () => {
    // `$.session.usage().rateLimits` 读的是「现在多少」，所以最后一次读数必须留在
    // manager 上，而不是随着宿主回调一闪而过。
    vi.mocked(aiService.callAgent).mockImplementationOnce(async () => ({
      content: "Test response",
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
      tool_calls: [],
      response_headers: {
        "x-codechat-quota-status": "allowed",
        "x-codechat-quota-weekly-utilization": "0.25",
        "x-codechat-quota-weekly-reset": "1767225600",
      },
    }));
    const manager = new AIManager(container, {
      workdir: "/test/workdir",
      stream: false,
    });

    expect(manager.getLastQuotaHeaders()).toBeUndefined();
    await manager.sendAIMessage();
    expect(manager.getLastQuotaHeaders()).toEqual({
      "x-codechat-quota-status": "allowed",
      "x-codechat-quota-weekly-utilization": "0.25",
      "x-codechat-quota-weekly-reset": "1767225600",
    });

    // 头按维度按需发：这次判定降到 API 维度，只带 `api-*`。整批覆盖会让上一条
    // 已知的周窗口消失（rateLimits 突然变空），所以必须是按字段合并。
    vi.mocked(aiService.callAgent).mockImplementationOnce(async () => ({
      content: "Test response",
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
      tool_calls: [],
      response_headers: {
        "x-codechat-quota-status": "allowed_warning",
        "x-codechat-quota-api-limit": "unlimited",
        "x-codechat-quota-api-used": "12",
      },
    }));
    await manager.sendAIMessage();
    expect(manager.getLastQuotaHeaders()).toEqual({
      "x-codechat-quota-status": "allowed_warning",
      "x-codechat-quota-weekly-utilization": "0.25",
      "x-codechat-quota-weekly-reset": "1767225600",
      "x-codechat-quota-api-limit": "unlimited",
      "x-codechat-quota-api-used": "12",
    });
  });

  it("keeps quota headers carried by an error response as well", async () => {
    // 402 / 429 那一次的头同样是有效读数（「被拦下」正是最该报窗口的时刻）。
    vi.mocked(aiService.callAgent).mockImplementationOnce(async () => {
      throw Object.assign(new Error("weekly quota exceeded"), {
        headers: new Headers({
          "x-codechat-quota-status": "rejected",
          "x-codechat-quota-weekly-utilization": "1",
        }),
      });
    });
    const manager = new AIManager(container, {
      workdir: "/test/workdir",
      stream: false,
    });

    await manager.sendAIMessage();

    expect(manager.getLastQuotaHeaders()).toEqual({
      "x-codechat-quota-status": "rejected",
      "x-codechat-quota-weekly-utilization": "1",
    });
  });

  it("does not send disableThinkingOptions in the agent loop", async () => {
    await aiManager.sendAIMessage();
    const options = vi.mocked(aiService.callAgent).mock.calls[0][0];
    expect(options.disableThinkingOptions).toBeUndefined();
  });

  it("does not send disableThinkingOptions for fast-model subagents when none configured", async () => {
    const subagent = new AIManager(container, {
      workdir: "/test/workdir",
      stream: false,
      modelOverride: "fastModel",
    });
    await subagent.sendAIMessage();
    const options = vi.mocked(aiService.callAgent).mock.calls[0][0];
    expect(options.disableThinkingOptions).toBeUndefined();
  });

  it("passes through explicitly configured disableThinkingOptions for fast-model subagents", async () => {
    const taskManager = {
      on: vi.fn(),
      listTasks: vi.fn().mockResolvedValue([]),
    } as unknown as TaskManager;

    const fastContainer = new Container();
    fastContainer.register("ConfigurationService", {
      setOptions: vi.fn(),
      resolveGatewayConfig: vi.fn().mockReturnValue(mockGatewayConfig),
      resolveModelConfig: vi.fn().mockReturnValue({
        ...mockModelConfig,
        disableThinkingOptions: { thinking: { type: "disabled" } },
      }),
      resolveContextWindow: vi.fn().mockReturnValue(96000),
      resolveMaxOutputTokens: vi.fn().mockReturnValue(4096),
      resolveAutoMemoryEnabled: vi.fn().mockReturnValue(true),
      resolveLanguage: vi.fn().mockReturnValue(undefined),
      getEnvironmentVars: vi.fn().mockReturnValue({}),
    });
    fastContainer.register("MessageManager", mockMessageManager);
    fastContainer.register("ToolManager", mockToolManager);
    fastContainer.register("TaskManager", taskManager);
    fastContainer.register("MemoryService", {
      getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
      getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
      ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
      getAutoMemoryContent: vi.fn().mockResolvedValue(""),
    });
    fastContainer.register("PermissionManager", {
      getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
      clearTemporaryRules: vi.fn(),
      getPlanFilePath: vi.fn().mockReturnValue(undefined),
      setHasExitedPlanMode: vi.fn(),
      hasExitedPlanModeInSession: vi.fn(() => false),
      setNeedsPlanModeExitAttachment: vi.fn(),
      getNeedsPlanModeExitAttachment: vi.fn(() => false),
    } as unknown as Record<string, unknown>);
    fastContainer.register("SubagentManager", {
      getConfigurations: vi.fn().mockReturnValue([]),
    });
    fastContainer.register("SkillManager", {
      getAvailableSkills: vi.fn().mockReturnValue([]),
    });
    fastContainer.register("MessageQueue", {
      hasNotifications: vi.fn().mockReturnValue(false),
      drainNotifications: vi.fn().mockReturnValue([]),
    });

    const fastSubagent = new AIManager(fastContainer, {
      workdir: "/test/workdir",
      stream: false,
      modelOverride: "fastModel",
    });
    await fastSubagent.sendAIMessage();
    const options = vi.mocked(aiService.callAgent).mock.calls[0][0];
    expect(options.disableThinkingOptions).toEqual({
      thinking: { type: "disabled" },
    });
  });

  describe("Language Prompt Injection", () => {
    it("should inject language prompt when language is set", async () => {
      const taskManager = {
        on: vi.fn(),
        listTasks: vi.fn().mockResolvedValue([]),
      } as unknown as TaskManager;

      const container = new Container();
      container.register("ConfigurationService", {
        resolveGatewayConfig: vi.fn().mockReturnValue(mockGatewayConfig),
        resolveModelConfig: vi.fn().mockReturnValue(mockModelConfig),
        resolveContextWindow: vi.fn().mockReturnValue(96000),
        resolveMaxOutputTokens: vi.fn().mockReturnValue(4096),
        resolveAutoMemoryEnabled: vi.fn().mockReturnValue(true),
        resolveLanguage: vi.fn().mockReturnValue("Chinese"),
      });
      container.register("MessageManager", mockMessageManager);
      container.register("ToolManager", mockToolManager);
      container.register("TaskManager", taskManager);
      container.register("MemoryService", {
        getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
        getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
        ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
        getAutoMemoryContent: vi.fn().mockResolvedValue(""),
      });
      container.register("PermissionManager", {
        getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
        clearTemporaryRules: vi.fn(),
        getPlanFilePath: vi.fn().mockReturnValue(undefined),
        setHasExitedPlanMode: vi.fn(),
        hasExitedPlanModeInSession: vi.fn(() => false),
        setNeedsPlanModeExitAttachment: vi.fn(),
        getNeedsPlanModeExitAttachment: vi.fn(() => false),
      } as unknown as Record<string, unknown>);
      container.register("MessageQueue", {
        hasNotifications: vi.fn().mockReturnValue(false),
        drainNotifications: vi.fn().mockReturnValue([]),
      });

      const aiManagerWithLanguage = new AIManager(container, {
        workdir: "/test/workdir",
        stream: false,
      });

      await aiManagerWithLanguage.sendAIMessage();

      const langCallArgs = vi.mocked(aiService.callAgent).mock.calls[0][0];
      const langSpText = flattenSystemPrompt(langCallArgs.systemPrompt);
      expect(langSpText).toContain("# Language");
      expect(langSpText).toContain("Always respond in Chinese");
    });

    // prompt 层守卫：`options.language` 为空则不注入。注意解析链
    // （`ConfigurationService.resolveLanguage`）现在总有兜底默认（zh-CN），
    // 所以「undefined」不再是从 SDK 自身解析链可达的状态——本用例锁的是
    // `buildSystemPrompt` 这一层的行为。
    it("should NOT inject language prompt when language is undefined", async () => {
      await aiManager.sendAIMessage();

      const noLangCallArgs = vi.mocked(aiService.callAgent).mock.calls[0][0];
      const noLangSpText = flattenSystemPrompt(noLangCallArgs.systemPrompt);
      expect(noLangSpText).not.toContain("# Language");
    });

    it("should inject the resolution default (zh-CN) into the prompt on a fresh install", async () => {
      const taskManager = {
        on: vi.fn(),
        listTasks: vi.fn().mockResolvedValue([]),
      } as unknown as TaskManager;

      // 语言这一格走**真**解析链（其余字段照旧 mock）：未被任何一层设置时
      // `resolveLanguage()` 必须给出兜底默认，这样本用例才真的锁住「全新安装
      // 也注入语言指令」——mock 成 DEFAULT_LANGUAGE 的同义反复不构成回归网。
      const realConfigService = new ConfigurationService();

      const container = new Container();
      container.register("ConfigurationService", {
        resolveGatewayConfig: vi.fn().mockReturnValue(mockGatewayConfig),
        resolveModelConfig: vi.fn().mockReturnValue(mockModelConfig),
        resolveContextWindow: vi.fn().mockReturnValue(96000),
        resolveMaxOutputTokens: vi.fn().mockReturnValue(4096),
        resolveAutoMemoryEnabled: vi.fn().mockReturnValue(true),
        resolveLanguage: () => realConfigService.resolveLanguage(),
      });
      container.register("MessageManager", mockMessageManager);
      container.register("ToolManager", mockToolManager);
      container.register("TaskManager", taskManager);
      container.register("MemoryService", {
        getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
        getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
        ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
        getAutoMemoryContent: vi.fn().mockResolvedValue(""),
      });
      container.register("PermissionManager", {
        getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
        clearTemporaryRules: vi.fn(),
        getPlanFilePath: vi.fn().mockReturnValue(undefined),
        setHasExitedPlanMode: vi.fn(),
        hasExitedPlanModeInSession: vi.fn(() => false),
        setNeedsPlanModeExitAttachment: vi.fn(),
        getNeedsPlanModeExitAttachment: vi.fn(() => false),
      } as unknown as Record<string, unknown>);
      container.register("MessageQueue", {
        hasNotifications: vi.fn().mockReturnValue(false),
        drainNotifications: vi.fn().mockReturnValue([]),
      });

      const freshInstallManager = new AIManager(container, {
        workdir: "/test/workdir",
        stream: false,
      });

      await freshInstallManager.sendAIMessage();

      const callArgs = vi.mocked(aiService.callAgent).mock.calls[0][0];
      const spText = flattenSystemPrompt(callArgs.systemPrompt);
      expect(spText).toContain("# Language");
      expect(spText).toContain(`Always respond in ${DEFAULT_LANGUAGE}`);
    });

    it("should NOT inject dontAsk permission mode into system prompt", async () => {
      const taskManager = {
        on: vi.fn(),
        listTasks: vi.fn().mockResolvedValue([]),
      } as unknown as TaskManager;

      const container = new Container();
      container.register("ConfigurationService", {
        resolveGatewayConfig: vi.fn().mockReturnValue(mockGatewayConfig),
        resolveModelConfig: vi.fn().mockReturnValue(mockModelConfig),
        resolveContextWindow: vi.fn().mockReturnValue(96000),
        resolveMaxOutputTokens: vi.fn().mockReturnValue(4096),
        resolveAutoMemoryEnabled: vi.fn().mockReturnValue(true),
        resolveLanguage: vi.fn().mockReturnValue(undefined),
      });
      container.register("MessageManager", mockMessageManager);
      container.register("ToolManager", mockToolManager);
      container.register("TaskManager", taskManager);
      container.register("MemoryService", {
        getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
        getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
        ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
        getAutoMemoryContent: vi.fn().mockResolvedValue(""),
      });
      container.register("PermissionManager", {
        getCurrentEffectiveMode: vi.fn().mockReturnValue("dontAsk"),
        clearTemporaryRules: vi.fn(),
        getPlanFilePath: vi.fn().mockReturnValue(undefined),
        setHasExitedPlanMode: vi.fn(),
        hasExitedPlanModeInSession: vi.fn(() => false),
        setNeedsPlanModeExitAttachment: vi.fn(),
        getNeedsPlanModeExitAttachment: vi.fn(() => false),
      } as unknown as Record<string, unknown>);

      const aiManagerWithDontAsk = new AIManager(container, {
        workdir: "/test/workdir",
        stream: false,
      });

      await aiManagerWithDontAsk.sendAIMessage();

      const dontAskCallArgs = vi.mocked(aiService.callAgent).mock.calls[0][0];
      const dontAskSpText = flattenSystemPrompt(dontAskCallArgs.systemPrompt);
      expect(dontAskSpText).not.toContain("# Permission Mode");
      expect(dontAskSpText).not.toContain("dontAsk");
    });

    it("should preserve technical terms instruction in language prompt", async () => {
      const taskManager = {
        on: vi.fn(),
        listTasks: vi.fn().mockResolvedValue([]),
      } as unknown as TaskManager;

      const container = new Container();
      container.register("ConfigurationService", {
        resolveGatewayConfig: vi.fn().mockReturnValue(mockGatewayConfig),
        resolveModelConfig: vi.fn().mockReturnValue(mockModelConfig),
        resolveContextWindow: vi.fn().mockReturnValue(96000),
        resolveMaxOutputTokens: vi.fn().mockReturnValue(4096),
        resolveAutoMemoryEnabled: vi.fn().mockReturnValue(true),
        resolveLanguage: vi.fn().mockReturnValue("Spanish"),
      });
      container.register("MessageManager", mockMessageManager);
      container.register("ToolManager", mockToolManager);
      container.register("TaskManager", taskManager);
      container.register("MemoryService", {
        getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
        getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
        ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
        getAutoMemoryContent: vi.fn().mockResolvedValue(""),
      });
      container.register("PermissionManager", {
        getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
        clearTemporaryRules: vi.fn(),
        getPlanFilePath: vi.fn().mockReturnValue(undefined),
        setHasExitedPlanMode: vi.fn(),
        hasExitedPlanModeInSession: vi.fn(() => false),
        setNeedsPlanModeExitAttachment: vi.fn(),
        getNeedsPlanModeExitAttachment: vi.fn(() => false),
      } as unknown as Record<string, unknown>);
      container.register("MessageQueue", {
        hasNotifications: vi.fn().mockReturnValue(false),
        drainNotifications: vi.fn().mockReturnValue([]),
      });

      const aiManagerWithLanguage = new AIManager(container, {
        workdir: "/test/workdir",
        stream: false,
      });

      await aiManagerWithLanguage.sendAIMessage();

      const techCallArgs = vi.mocked(aiService.callAgent).mock.calls[0][0];
      const techSpText = flattenSystemPrompt(techCallArgs.systemPrompt);
      expect(techSpText).toContain(
        "Use Spanish for all explanations, comments, and communications with the user. Technical terms and code identifiers should remain in their original form.",
      );
    });
  });

  describe("Message Persistence During AI Recursion (FR-012)", () => {
    it("should save session after each recursion level in nested calls", async () => {
      // Mock callAgent to return tool calls for the first call, no tool calls for subsequent calls
      const aiService = await import("../../src/services/aiService.js");
      let callCount = 0;
      vi.spyOn(aiService, "callAgent").mockImplementation(async () => {
        callCount++;
        if (callCount === 1) {
          // First call returns tool calls (triggers recursion)
          return {
            content: "Test response with tools",
            usage: {
              prompt_tokens: 10,
              completion_tokens: 20,
              total_tokens: 30,
            },
            tool_calls: [
              {
                type: "function" as const,
                id: "test-tool-call",
                function: { name: "test-tool", arguments: "{}" },
              },
            ],
          };
        } else {
          // Subsequent calls return no tool calls (stops recursion)
          return {
            content: "Test response without tools",
            usage: {
              prompt_tokens: 5,
              completion_tokens: 10,
              total_tokens: 15,
            },
            tool_calls: [],
          };
        }
      });

      // Call sendAIMessage (initial call with recursionDepth = 0)
      await aiManager.sendAIMessage({ recursionDepth: 0 });

      // Verify that saveSession was called:
      // - Once for user
      // - Once for the initial call (recursionDepth = 0)
      // - Once for the recursive call (recursionDepth = 1)
      // - Once per turn for the subagent listing announcement, which this
      //   fixture's `addUserMessage` saves like any other message (the marker
      //   never lands in the static `getMessages` result, so it re-announces)
      expect(mockMessageManager.saveSession).toHaveBeenCalledTimes(5);
    });

    it("should save session even when AI call fails during recursion", async () => {
      // Mock callAgent to throw an error
      const aiService = await import("../../src/services/aiService.js");
      vi.spyOn(aiService, "callAgent").mockRejectedValue(
        new Error("AI service error"),
      );

      // First, call with recursionDepth = 0 to set up abort controllers
      // Then the recursive call will have proper controllers
      let callCount = 0;
      vi.spyOn(aiService, "callAgent").mockImplementation(async () => {
        callCount++;
        if (callCount === 1) {
          // First call succeeds and returns tool calls (triggers recursion)
          return {
            content: "Test response",
            usage: {
              prompt_tokens: 10,
              completion_tokens: 20,
              total_tokens: 30,
            },
            tool_calls: [
              {
                type: "function" as const,
                id: "test-tool-call",
                function: { name: "test-tool", arguments: "{}" },
              },
            ],
          };
        } else {
          // Second call (recursion) fails
          throw new Error("AI service error");
        }
      });

      // Call sendAIMessage with recursion depth = 0 (will trigger recursion that fails)
      await aiManager.sendAIMessage({ recursionDepth: 0 });

      // Verify that saveSession was called for user and both initial and
      // recursive calls, plus the per-turn subagent listing announcement that
      // this fixture's `addUserMessage` saves.
      expect(mockMessageManager.saveSession).toHaveBeenCalledTimes(5);

      // Verify that error was handled in the recursive call — and that it is
      // scoped to the turn (it is what ended the turn).
      expect(mockMessageManager.addNoticeBlock).toHaveBeenCalledWith(
        "AI service error",
        "error",
        "turn",
      );
    });

    it("finalizes streaming blocks when AI call fails (abort stops reasoning timer)", async () => {
      const aiService = await import("../../src/services/aiService.js");
      vi.spyOn(aiService, "callAgent").mockRejectedValue(
        new Error("Request was aborted"),
      );

      await aiManager.sendAIMessage({ recursionDepth: 0 });

      // Streaming blocks must be finalized so the UI stops its in-progress timer.
      expect(mockMessageManager.finalizeStreamingBlocks).toHaveBeenCalled();
      expect(mockMessageManager.addNoticeBlock).toHaveBeenCalledWith(
        "Request was aborted",
        "error",
        "turn",
      );
    });

    it("finalizes aborted tool blocks when AI call fails (abort stops tool spinner)", async () => {
      const aiService = await import("../../src/services/aiService.js");
      vi.spyOn(aiService, "callAgent").mockRejectedValue(
        new Error("Request was aborted"),
      );

      await aiManager.sendAIMessage({ recursionDepth: 0 });

      // Tool blocks stuck in start/streaming/running must be finalized so the
      // UI stops showing the yellow "running" spinner.
      expect(mockMessageManager.finalizeAbortedToolBlocks).toHaveBeenCalled();
    });

    /**
     * Spec `enterprise/opentelemetry.md`「事件级别与上游 API 失败的可监控性」: an
     * `api_error` is what a monitoring backend turns into an alert, so it must
     * mean "the upstream request failed" — a user cancelling is intent, not
     * breakage. The event carries the status code the upstream gave, never a
     * category invented on this side.
     */
    describe("api error telemetry", () => {
      /** The `api_error` events that went out, as `[name, metadata]` pairs. */
      function apiErrorEvents(): Array<[unknown, Record<string, string>]> {
        return logOTelEventMock.mock.calls.filter(
          (call) => call[0] === "api_error",
        ) as Array<[unknown, Record<string, string>]>;
      }

      /** Abort the turn the way the UI does, then fail the in-flight call. */
      function abortDuringCall(message: string): void {
        vi.spyOn(aiService, "callAgent").mockImplementation(async () => {
          // By the time the model call runs, the turn's controller is
          // registered on the manager — this is the same signal a stop button
          // or Escape aborts.
          (
            aiManager as unknown as { abortController: AbortController }
          ).abortController.abort();
          throw new Error(message);
        });
      }

      it("should not log an api_error when the user aborts the turn", async () => {
        abortDuringCall("Request was aborted");

        await aiManager.sendAIMessage({ recursionDepth: 0 });

        expect(apiErrorEvents()).toHaveLength(0);
        // Suppressing telemetry must not skip the teardown: the UI still stops
        // its timers and the tool spinners.
        expect(mockMessageManager.finalizeStreamingBlocks).toHaveBeenCalled();
        expect(mockMessageManager.finalizeAbortedToolBlocks).toHaveBeenCalled();
        // 中断不是故障：notice 不带 scope，宿主就不会把它记成「任务出错」。
        expect(mockMessageManager.addNoticeBlock).toHaveBeenCalledWith(
          "Request was aborted",
          "error",
        );
      });

      it("should key the abort on the signal, not on the message text", async () => {
        // The abort product's wording is an implementation detail — a rewrite
        // must not turn every cancelled turn into an ERROR event again.
        abortDuringCall("cancelled by operator");

        await aiManager.sendAIMessage({ recursionDepth: 0 });

        expect(apiErrorEvents()).toHaveLength(0);
      });

      it("should still log a failure whose message merely mentions an abort", async () => {
        // Companion to the two above: the guard reads the signal, so a real
        // failure carrying abort-ish wording is not swallowed. (Otherwise
        // "no error event" could be satisfied by matching on text.)
        vi.spyOn(aiService, "callAgent").mockRejectedValue(
          new Error("Request was aborted"),
        );

        await aiManager.sendAIMessage({ recursionDepth: 0 });

        expect(apiErrorEvents()).toHaveLength(1);
      });

      it("should not log an api_error when the request never left the client", async () => {
        // A missing model or credential fails before the request reaches the
        // provider — Claude Code has no `api_error` for it either, so the
        // monitoring side must not see one (spec 同上「配置类失败不上报」).
        vi.spyOn(aiService, "callAgent").mockRejectedValue(
          new Error("No available model: configure one before sending"),
        );

        await aiManager.sendAIMessage({ recursionDepth: 0 });

        expect(apiErrorEvents()).toHaveLength(0);
        // The user still sees the failure: only telemetry is suppressed.
        expect(mockMessageManager.addNoticeBlock).toHaveBeenCalled();
      });

      it("should carry the status code the upstream gave, not an invented category", async () => {
        // Shaped like a provider SDK error: a real class (so `error` opens with
        // something readable) carrying an HTTP status (so the dashboard can
        // group by it).
        class RateLimitError extends Error {
          name = "RateLimitError";
          status = 429;
        }
        vi.spyOn(aiService, "callAgent").mockRejectedValue(
          new RateLimitError("Rate limit reached for gpt-4"),
        );

        await aiManager.sendAIMessage({ recursionDepth: 0 });

        const events = apiErrorEvents();
        expect(events).toHaveLength(1);
        const metadata = events[0]![1];
        expect(metadata.status_code).toBe("429");
        expect(metadata.error).toBe(
          "RateLimitError: Rate limit reached for gpt-4",
        );
        expect(metadata.model).toBeTruthy();
        // Nothing this side invented: Claude Code's `api_error` has no such
        // field, so neither do we.
        expect(metadata["error.category"]).toBeUndefined();
        expect(metadata.error_type).toBeUndefined();
      });
    });

    it("should log warning and recurse when finish reason is length", async () => {
      const aiService = await import("../../src/services/aiService.js");
      const mockHeaders = { "x-test-header": "test-value" };
      vi.spyOn(aiService, "callAgent")
        .mockResolvedValueOnce({
          content: "Truncated response",
          finish_reason: "length",
          response_headers: mockHeaders,
          usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
          tool_calls: [],
        })
        .mockResolvedValueOnce({
          content: "Final response",
          finish_reason: "stop",
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
          tool_calls: [],
        });

      await aiManager.sendAIMessage();

      expect(logger.warn).toHaveBeenCalledWith(
        "AI response truncated due to length limit. Response headers:",
        mockHeaders,
      );
      expect(mockMessageManager.addUserMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("Output token limit hit"),
          isMeta: true,
        }),
      );
      expect(aiService.callAgent).toHaveBeenCalledTimes(2);
    });

    it("should save session during each recursion regardless of tool execution results", async () => {
      // Mock callAgent to return tool calls
      const aiService = await import("../../src/services/aiService.js");
      vi.spyOn(aiService, "callAgent")
        .mockResolvedValueOnce({
          content: "Test response",
          usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
          tool_calls: [
            {
              type: "function" as const,
              id: "test-tool-call",
              function: { name: "test-tool", arguments: "{}" },
            },
          ],
        })
        .mockResolvedValueOnce({
          content: "Final response",
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
          tool_calls: [],
        });

      // Mock tool execution to fail
      vi.mocked(mockToolManager.execute).mockRejectedValue(
        new Error("Tool execution failed"),
      );

      // Call sendAIMessage with recursion depth > 0
      await aiManager.sendAIMessage({ recursionDepth: 1 });

      // Verify that saveSession was still called despite tool failure (twice:
      // the turn's own save plus the listing announcement's meta message).
      expect(mockMessageManager.saveSession).toHaveBeenCalledTimes(2);
    });
  });

  describe("Temporary Permissions", () => {
    it("should add temporary rules when allowedRules is provided", async () => {
      const mockPermissionManager = {
        addTemporaryRules: vi.fn(),
        clearTemporaryRules: vi.fn(),
        getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
        setHasExitedPlanMode: vi.fn(),
        hasExitedPlanModeInSession: vi.fn(() => false),
        setNeedsPlanModeExitAttachment: vi.fn(),
        getNeedsPlanModeExitAttachment: vi.fn(() => false),
      };

      const taskManager = {
        on: vi.fn(),
        listTasks: vi.fn().mockResolvedValue([]),
      } as unknown as TaskManager;

      const container = new Container();
      container.register("ConfigurationService", {
        resolveGatewayConfig: vi.fn().mockReturnValue(mockGatewayConfig),
        resolveModelConfig: vi.fn().mockReturnValue(mockModelConfig),
        resolveContextWindow: vi.fn().mockReturnValue(96000),
        resolveMaxOutputTokens: vi.fn().mockReturnValue(4096),
        resolveAutoMemoryEnabled: vi.fn().mockReturnValue(true),
        resolveLanguage: vi.fn().mockReturnValue(undefined),
      });
      container.register("MessageManager", mockMessageManager);
      container.register("ToolManager", mockToolManager);
      container.register("TaskManager", taskManager);
      container.register("MemoryService", {
        getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
        getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
        ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
        getAutoMemoryContent: vi.fn().mockResolvedValue(""),
      });
      container.register("PermissionManager", {
        getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
        clearTemporaryRules: vi.fn(),
        getPlanFilePath: vi.fn().mockReturnValue(undefined),
        setHasExitedPlanMode: vi.fn(),
        hasExitedPlanModeInSession: vi.fn(() => false),
        setNeedsPlanModeExitAttachment: vi.fn(),
        getNeedsPlanModeExitAttachment: vi.fn(() => false),
      } as unknown as Record<string, unknown>);
      container.register(
        "PermissionManager",
        mockPermissionManager as unknown as PermissionManager,
      );
      container.register("MessageQueue", {
        hasNotifications: vi.fn().mockReturnValue(false),
        drainNotifications: vi.fn().mockReturnValue([]),
      });

      const aiManagerWithPermissions = new AIManager(container, {
        workdir: "/test/workdir",
        stream: false,
      });

      await aiManagerWithPermissions.sendAIMessage({
        allowedRules: ["Edit", "Bash"],
      });

      expect(mockPermissionManager.addTemporaryRules).toHaveBeenCalledWith([
        "Edit",
        "Bash",
      ]);
      expect(mockPermissionManager.clearTemporaryRules).toHaveBeenCalled();
    });

    it("should only add temporary rules at recursionDepth 0", async () => {
      const mockPermissionManager = {
        addTemporaryRules: vi.fn(),
        clearTemporaryRules: vi.fn(),
        getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
        setHasExitedPlanMode: vi.fn(),
        hasExitedPlanModeInSession: vi.fn(() => false),
        setNeedsPlanModeExitAttachment: vi.fn(),
        getNeedsPlanModeExitAttachment: vi.fn(() => false),
      };

      const taskManager = {
        on: vi.fn(),
        listTasks: vi.fn().mockResolvedValue([]),
      } as unknown as TaskManager;

      const container = new Container();
      container.register("ConfigurationService", {
        resolveGatewayConfig: vi.fn().mockReturnValue(mockGatewayConfig),
        resolveModelConfig: vi.fn().mockReturnValue(mockModelConfig),
        resolveContextWindow: vi.fn().mockReturnValue(96000),
        resolveMaxOutputTokens: vi.fn().mockReturnValue(4096),
        resolveAutoMemoryEnabled: vi.fn().mockReturnValue(true),
        resolveLanguage: vi.fn().mockReturnValue(undefined),
      });
      container.register("MessageManager", mockMessageManager);
      container.register("ToolManager", mockToolManager);
      container.register("TaskManager", taskManager);
      container.register("MemoryService", {
        getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
        getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
        ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
        getAutoMemoryContent: vi.fn().mockResolvedValue(""),
      });
      container.register("PermissionManager", {
        getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
        clearTemporaryRules: vi.fn(),
        getPlanFilePath: vi.fn().mockReturnValue(undefined),
        setHasExitedPlanMode: vi.fn(),
        hasExitedPlanModeInSession: vi.fn(() => false),
        setNeedsPlanModeExitAttachment: vi.fn(),
        getNeedsPlanModeExitAttachment: vi.fn(() => false),
      } as unknown as Record<string, unknown>);
      container.register(
        "PermissionManager",
        mockPermissionManager as unknown as PermissionManager,
      );
      container.register("MessageQueue", {
        hasNotifications: vi.fn().mockReturnValue(false),
        drainNotifications: vi.fn().mockReturnValue([]),
      });

      const aiManagerWithPermissions = new AIManager(container, {
        workdir: "/test/workdir",
        stream: false,
      });

      await aiManagerWithPermissions.sendAIMessage({
        allowedRules: ["Edit"],
        recursionDepth: 1,
      });

      expect(mockPermissionManager.addTemporaryRules).not.toHaveBeenCalled();
      expect(mockPermissionManager.clearTemporaryRules).not.toHaveBeenCalled();
    });

    it("should clear temporary rules even if AI call fails", async () => {
      const mockPermissionManager = {
        addTemporaryRules: vi.fn(),
        clearTemporaryRules: vi.fn(),
        getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
        setHasExitedPlanMode: vi.fn(),
        hasExitedPlanModeInSession: vi.fn(() => false),
        setNeedsPlanModeExitAttachment: vi.fn(),
        getNeedsPlanModeExitAttachment: vi.fn(() => false),
      };

      const taskManager = {
        on: vi.fn(),
        listTasks: vi.fn().mockResolvedValue([]),
      } as unknown as TaskManager;

      const container = new Container();
      container.register("ConfigurationService", {
        resolveGatewayConfig: vi.fn().mockReturnValue(mockGatewayConfig),
        resolveModelConfig: vi.fn().mockReturnValue(mockModelConfig),
        resolveContextWindow: vi.fn().mockReturnValue(96000),
        resolveMaxOutputTokens: vi.fn().mockReturnValue(4096),
        resolveAutoMemoryEnabled: vi.fn().mockReturnValue(true),
        resolveLanguage: vi.fn().mockReturnValue(undefined),
      });
      container.register("MessageManager", mockMessageManager);
      container.register("ToolManager", mockToolManager);
      container.register("TaskManager", taskManager);
      container.register("MemoryService", {
        getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
        getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
        ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
        getAutoMemoryContent: vi.fn().mockResolvedValue(""),
      });
      container.register("PermissionManager", {
        getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
        clearTemporaryRules: vi.fn(),
        getPlanFilePath: vi.fn().mockReturnValue(undefined),
        setHasExitedPlanMode: vi.fn(),
        hasExitedPlanModeInSession: vi.fn(() => false),
        setNeedsPlanModeExitAttachment: vi.fn(),
        getNeedsPlanModeExitAttachment: vi.fn(() => false),
      } as unknown as Record<string, unknown>);
      container.register(
        "PermissionManager",
        mockPermissionManager as unknown as PermissionManager,
      );
      container.register("MessageQueue", {
        hasNotifications: vi.fn().mockReturnValue(false),
        drainNotifications: vi.fn().mockReturnValue([]),
      });

      const aiManagerWithPermissions = new AIManager(container, {
        workdir: "/test/workdir",
        stream: false,
      });

      vi.mocked(aiService.callAgent).mockRejectedValueOnce(
        new Error("AI service error"),
      );

      await aiManagerWithPermissions.sendAIMessage({
        allowedRules: ["Edit"],
      });

      expect(mockPermissionManager.addTemporaryRules).toHaveBeenCalled();
      expect(mockPermissionManager.clearTemporaryRules).toHaveBeenCalled();
    });
  });

  describe("Auto-Memory Injection", () => {
    it("should inject auto-memory content when enabled", async () => {
      const memoryService = {
        getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
        getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
        ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
        getAutoMemoryContent: vi.fn().mockResolvedValue("Auto-memory content"),
      };

      const container = new Container();
      container.register("ConfigurationService", {
        resolveGatewayConfig: vi.fn().mockReturnValue(mockGatewayConfig),
        resolveModelConfig: vi.fn().mockReturnValue(mockModelConfig),
        resolveContextWindow: vi.fn().mockReturnValue(96000),
        resolveMaxOutputTokens: vi.fn().mockReturnValue(4096),
        resolveAutoMemoryEnabled: vi.fn().mockReturnValue(true),
        resolveLanguage: vi.fn().mockReturnValue(undefined),
      });
      container.register("MessageManager", mockMessageManager);
      container.register("ToolManager", mockToolManager);
      container.register("TaskManager", {
        on: vi.fn(),
        listTasks: vi.fn().mockResolvedValue([]),
      });
      container.register("MemoryService", memoryService);
      container.register("PermissionManager", {
        getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
        clearTemporaryRules: vi.fn(),
        getPlanFilePath: vi.fn().mockReturnValue(undefined),
        setHasExitedPlanMode: vi.fn(),
        hasExitedPlanModeInSession: vi.fn(() => false),
        setNeedsPlanModeExitAttachment: vi.fn(),
        getNeedsPlanModeExitAttachment: vi.fn(() => false),
      });
      container.register("MessageQueue", {
        hasNotifications: vi.fn().mockReturnValue(false),
        drainNotifications: vi.fn().mockReturnValue([]),
      });

      const aiManagerWithAutoMemory = new AIManager(container, {
        workdir: "/test/workdir",
        stream: false,
      });

      await aiManagerWithAutoMemory.sendAIMessage();

      const memCallArgs = vi.mocked(aiService.callAgent).mock.calls[0][0];
      const memSpText = flattenSystemPrompt(memCallArgs.systemPrompt);
      expect(memSpText).toContain("Auto-memory content");
    });

    it("should NOT inject auto-memory content when disabled", async () => {
      const memoryService = {
        getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
        getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
        ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
        getAutoMemoryContent: vi.fn().mockResolvedValue("Auto-memory content"),
      };

      const container = new Container();
      container.register("ConfigurationService", {
        resolveGatewayConfig: vi.fn().mockReturnValue(mockGatewayConfig),
        resolveModelConfig: vi.fn().mockReturnValue(mockModelConfig),
        resolveContextWindow: vi.fn().mockReturnValue(96000),
        resolveMaxOutputTokens: vi.fn().mockReturnValue(4096),
        resolveAutoMemoryEnabled: vi.fn().mockReturnValue(false),
        resolveLanguage: vi.fn().mockReturnValue(undefined),
      });
      container.register("MessageManager", mockMessageManager);
      container.register("ToolManager", mockToolManager);
      container.register("TaskManager", {
        on: vi.fn(),
        listTasks: vi.fn().mockResolvedValue([]),
      });
      container.register("MemoryService", memoryService);
      container.register("PermissionManager", {
        getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
        clearTemporaryRules: vi.fn(),
        getPlanFilePath: vi.fn().mockReturnValue(undefined),
        setHasExitedPlanMode: vi.fn(),
        hasExitedPlanModeInSession: vi.fn(() => false),
        setNeedsPlanModeExitAttachment: vi.fn(),
        getNeedsPlanModeExitAttachment: vi.fn(() => false),
      });
      container.register("MessageQueue", {
        hasNotifications: vi.fn().mockReturnValue(false),
        drainNotifications: vi.fn().mockReturnValue([]),
      });

      const aiManagerDisabledAutoMemory = new AIManager(container, {
        workdir: "/test/workdir",
        stream: false,
      });

      await aiManagerDisabledAutoMemory.sendAIMessage();

      const disabledMemCallArgs = vi.mocked(aiService.callAgent).mock
        .calls[0][0];
      const disabledMemSpText = flattenSystemPrompt(
        disabledMemCallArgs.systemPrompt,
      );
      expect(disabledMemSpText).not.toContain("Auto-memory content");
    });
  });

  describe("isGitRepository", () => {
    it("should include 'Is a git repository: Yes' in system prompt if .git exists", async () => {
      const { isGitRepository } = await import("../../src/utils/gitUtils.js");
      vi.mocked(isGitRepository).mockReturnValue("Yes");
      await aiManager.sendAIMessage();

      const gitYesCallArgs = vi.mocked(aiService.callAgent).mock.calls[0][0];
      const gitYesSpText = flattenSystemPrompt(gitYesCallArgs.systemPrompt);
      expect(gitYesSpText).toContain("Is a git repository: Yes");
    });

    it("should include 'Is a git repository: No' in system prompt if .git does not exist", async () => {
      const { isGitRepository } = await import("../../src/utils/gitUtils.js");
      vi.mocked(isGitRepository).mockReturnValue("No");
      await aiManager.sendAIMessage();

      const gitNoCallArgs = vi.mocked(aiService.callAgent).mock.calls[0][0];
      const gitNoSpText = flattenSystemPrompt(gitNoCallArgs.systemPrompt);
      expect(gitNoSpText).toContain("Is a git repository: No");
    });
  });

  describe("File Mention Scanning", () => {
    it("should scan for file mentions in the last user message and call triggerFileRead", async () => {
      const messages = [
        {
          id: "msg-1",
          role: "user",
          blocks: [
            {
              type: "text",
              content: "Please check @src/main.ts and @package.json",
            },
          ],
        },
      ];
      vi.mocked(mockMessageManager.getMessages).mockReturnValue(
        messages as unknown as ReturnType<
          typeof mockMessageManager.getMessages
        >,
      );

      await aiManager.sendAIMessage();

      expect(mockMessageManager.triggerFileRead).toHaveBeenCalledWith(
        "src/main.ts",
      );
      expect(mockMessageManager.triggerFileRead).toHaveBeenCalledWith(
        "package.json",
      );
    });

    it("should only scan for file mentions at recursionDepth 0", async () => {
      const messages = [
        {
          id: "msg-1",
          role: "user",
          blocks: [
            {
              type: "text",
              content: "Please check @src/main.ts",
            },
          ],
        },
      ];
      vi.mocked(mockMessageManager.getMessages).mockReturnValue(
        messages as unknown as ReturnType<
          typeof mockMessageManager.getMessages
        >,
      );

      await aiManager.sendAIMessage({ recursionDepth: 1 });

      expect(mockMessageManager.triggerFileRead).not.toHaveBeenCalled();
    });

    it("does not treat a subagent mention as a file path", async () => {
      const messages = [
        {
          id: "msg-1",
          role: "user",
          blocks: [{ type: "text", content: "看下 [@agent:Explore]" }],
        },
      ];
      vi.mocked(mockMessageManager.getMessages).mockReturnValue(
        messages as unknown as ReturnType<
          typeof mockMessageManager.getMessages
        >,
      );

      await aiManager.sendAIMessage();

      expect(mockMessageManager.triggerFileRead).not.toHaveBeenCalled();
    });
  });

  describe("Agent Mention Reminder", () => {
    const lastUserMessage = (content: string) => [
      { id: "msg-1", role: "user", blocks: [{ type: "text", content }] },
    ];

    const reminderCalls = () =>
      vi
        .mocked(mockMessageManager.addUserMessage)
        .mock.calls.map(
          (call) => call[0] as { content: string; isMeta?: boolean },
        )
        .filter(
          (params) =>
            params.isMeta === true &&
            typeof params.content === "string" &&
            params.content.includes("<system-reminder>") &&
            params.content.includes("subagent"),
        );

    it("asks the main agent to delegate to the named subagent", async () => {
      const subagentManager = container.get<{
        getConfigurations: ReturnType<typeof vi.fn>;
      }>("SubagentManager");
      if (!subagentManager) throw new Error("SubagentManager not registered");
      subagentManager.getConfigurations.mockReturnValue([
        { name: "Explore" },
        { name: "Plan" },
      ]);
      vi.mocked(mockMessageManager.getMessages).mockReturnValue(
        lastUserMessage("看下 [@agent:Explore]") as unknown as ReturnType<
          typeof mockMessageManager.getMessages
        >,
      );

      await aiManager.sendAIMessage();

      const calls = reminderCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0].content).toContain('"Explore"');
      expect(calls[0].content).toContain("subagent_type=");
    });

    it("lists the available names when the mentioned one is not loaded", async () => {
      vi.mocked(mockMessageManager.getMessages).mockReturnValue(
        lastUserMessage("@agent:ghost 看一下") as unknown as ReturnType<
          typeof mockMessageManager.getMessages
        >,
      );

      await aiManager.sendAIMessage();

      const calls = reminderCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0].content).toContain('"ghost"');
      expect(calls[0].content).toContain("Available subagents");
    });

    it("does not stack the reminder when the transcript already has it", async () => {
      const reminders: Array<{ content: string }> = [];
      vi.mocked(mockMessageManager.addUserMessage).mockImplementation(
        (params: { content: string; isMeta?: boolean }) => {
          if (params.isMeta && params.content.includes("subagent")) {
            reminders.push({ content: params.content });
          }
          return "msg-id";
        },
      );
      vi.mocked(mockMessageManager.getMessages).mockImplementation(
        () =>
          [
            {
              id: "msg-1",
              role: "user",
              blocks: [{ type: "text", content: "@agent:ghost 看一下" }],
            },
            ...reminders.map((reminder, index) => ({
              id: `meta-${index}`,
              role: "user",
              isMeta: true,
              blocks: [{ type: "text", content: reminder.content }],
            })),
          ] as unknown as ReturnType<typeof mockMessageManager.getMessages>,
      );

      await aiManager.sendAIMessage();
      await aiManager.sendAIMessage();

      expect(reminders).toHaveLength(1);
    });
  });

  describe("setIsLoading", () => {
    it("should call onLoadingChange callback when loading state changes", async () => {
      const taskManager = {
        on: vi.fn(),
        listTasks: vi.fn().mockResolvedValue([]),
      } as unknown as TaskManager;

      const onLoadingChange = vi.fn();

      const container = new Container();
      container.register("ConfigurationService", {
        resolveGatewayConfig: vi.fn().mockReturnValue(mockGatewayConfig),
        resolveModelConfig: vi.fn().mockReturnValue(mockModelConfig),
        resolveContextWindow: vi.fn().mockReturnValue(96000),
        resolveMaxOutputTokens: vi.fn().mockReturnValue(4096),
        resolveAutoMemoryEnabled: vi.fn().mockReturnValue(true),
        resolveLanguage: vi.fn().mockReturnValue(undefined),
      });
      container.register("MessageManager", mockMessageManager);
      container.register("ToolManager", mockToolManager);
      container.register("TaskManager", taskManager);
      container.register("MemoryService", {
        getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
        getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
        ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
        getAutoMemoryContent: vi.fn().mockResolvedValue(""),
      });
      container.register("PermissionManager", {
        getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
        clearTemporaryRules: vi.fn(),
        getPlanFilePath: vi.fn().mockReturnValue(undefined),
        setHasExitedPlanMode: vi.fn(),
        hasExitedPlanModeInSession: vi.fn(() => false),
        setNeedsPlanModeExitAttachment: vi.fn(),
        getNeedsPlanModeExitAttachment: vi.fn(() => false),
      } as unknown as Record<string, unknown>);
      container.register("SubagentManager", {
        getConfigurations: vi.fn().mockReturnValue([]),
      });
      container.register("SkillManager", {
        getAvailableSkills: vi.fn().mockReturnValue([]),
      });
      container.register("AgentOptions", {
        callbacks: { onLoadingChange },
      });

      const testAIManager = new AIManager(container, {
        workdir: "/test/workdir",
        stream: false,
      });

      testAIManager.setIsLoading(true);
      expect(onLoadingChange).toHaveBeenCalledWith(true);

      testAIManager.setIsLoading(false);
      expect(onLoadingChange).toHaveBeenCalledWith(false);
    });

    it("should handle missing onLoadingChange callback gracefully", () => {
      const taskManager = {
        on: vi.fn(),
        listTasks: vi.fn().mockResolvedValue([]),
      } as unknown as TaskManager;

      const container = new Container();
      container.register("ConfigurationService", {
        resolveGatewayConfig: vi.fn().mockReturnValue(mockGatewayConfig),
        resolveModelConfig: vi.fn().mockReturnValue(mockModelConfig),
        resolveContextWindow: vi.fn().mockReturnValue(96000),
        resolveMaxOutputTokens: vi.fn().mockReturnValue(4096),
        resolveAutoMemoryEnabled: vi.fn().mockReturnValue(true),
        resolveLanguage: vi.fn().mockReturnValue(undefined),
      });
      container.register("MessageManager", mockMessageManager);
      container.register("ToolManager", mockToolManager);
      container.register("TaskManager", taskManager);
      container.register("MemoryService", {
        getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
        getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
        ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
        getAutoMemoryContent: vi.fn().mockResolvedValue(""),
      });
      container.register("PermissionManager", {
        getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
        clearTemporaryRules: vi.fn(),
        getPlanFilePath: vi.fn().mockReturnValue(undefined),
        setHasExitedPlanMode: vi.fn(),
        hasExitedPlanModeInSession: vi.fn(() => false),
        setNeedsPlanModeExitAttachment: vi.fn(),
        getNeedsPlanModeExitAttachment: vi.fn(() => false),
      } as unknown as Record<string, unknown>);
      container.register("SubagentManager", {
        getConfigurations: vi.fn().mockReturnValue([]),
      });
      container.register("SkillManager", {
        getAvailableSkills: vi.fn().mockReturnValue([]),
      });
      container.register("AgentOptions", {
        callbacks: {},
      });

      const testAIManager = new AIManager(container, {
        workdir: "/test/workdir",
        stream: false,
      });

      // Should not throw
      testAIManager.setIsLoading(true);
      expect(testAIManager.isLoading).toBe(true);
    });
  });

  describe("Notification injection in finally block", () => {
    it("should inject notifications as user messages when pending", async () => {
      const taskManager = {
        on: vi.fn(),
        listTasks: vi.fn().mockResolvedValue([]),
      } as unknown as TaskManager;

      const mockMessageQueue = {
        hasNotifications: vi
          .fn()
          .mockReturnValueOnce(false)
          .mockReturnValueOnce(false),
        drainNotifications: vi
          .fn()
          .mockReturnValue([
            "<task-notification><task-id>test</task-id></task-notification>",
          ]),
      };

      const container = new Container();
      container.register("ConfigurationService", {
        resolveGatewayConfig: vi.fn().mockReturnValue(mockGatewayConfig),
        resolveModelConfig: vi.fn().mockReturnValue(mockModelConfig),
        resolveContextWindow: vi.fn().mockReturnValue(96000),
        resolveMaxOutputTokens: vi.fn().mockReturnValue(4096),
        resolveAutoMemoryEnabled: vi.fn().mockReturnValue(true),
        resolveLanguage: vi.fn().mockReturnValue(undefined),
      });
      container.register("MessageManager", mockMessageManager);
      container.register("ToolManager", mockToolManager);
      container.register("TaskManager", taskManager);
      container.register("MemoryService", {
        getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
        getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
        ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
        getAutoMemoryContent: vi.fn().mockResolvedValue(""),
      });
      container.register("PermissionManager", {
        getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
        clearTemporaryRules: vi.fn(),
        getPlanFilePath: vi.fn().mockReturnValue(undefined),
        setHasExitedPlanMode: vi.fn(),
        hasExitedPlanModeInSession: vi.fn(() => false),
        setNeedsPlanModeExitAttachment: vi.fn(),
        getNeedsPlanModeExitAttachment: vi.fn(() => false),
      } as unknown as Record<string, unknown>);
      container.register("SubagentManager", {
        getConfigurations: vi.fn().mockReturnValue([]),
      });
      container.register("SkillManager", {
        getAvailableSkills: vi.fn().mockReturnValue([]),
      });
      container.register("MessageQueue", mockMessageQueue);
      container.register("AgentOptions", {
        callbacks: {},
      });

      const testAIManager = new AIManager(container, {
        workdir: "/test/workdir",
        stream: false,
      });

      await testAIManager.sendAIMessage();
      expect(mockMessageQueue.hasNotifications).toHaveBeenCalled();
    });

    it("should inject and process pending notifications in finally block", async () => {
      const taskManager = {
        on: vi.fn(),
        listTasks: vi.fn().mockResolvedValue([]),
      } as unknown as TaskManager;

      // First call returns true (pending), second call returns false (after dequeue)
      const mockMessageQueue = {
        hasNotifications: vi
          .fn()
          .mockReturnValueOnce(true)
          .mockReturnValueOnce(false)
          .mockReturnValueOnce(false),
        drainNotifications: vi
          .fn()
          .mockReturnValue([
            "<task-notification><task-id>test</task-id></task-notification>",
          ]),
      };

      const container = new Container();
      container.register("ConfigurationService", {
        resolveGatewayConfig: vi.fn().mockReturnValue(mockGatewayConfig),
        resolveModelConfig: vi.fn().mockReturnValue(mockModelConfig),
        resolveContextWindow: vi.fn().mockReturnValue(96000),
        resolveMaxOutputTokens: vi.fn().mockReturnValue(4096),
        resolveAutoMemoryEnabled: vi.fn().mockReturnValue(true),
        resolveLanguage: vi.fn().mockReturnValue(undefined),
      });
      container.register("MessageManager", mockMessageManager);
      container.register("ToolManager", mockToolManager);
      container.register("TaskManager", taskManager);
      container.register("MemoryService", {
        getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
        getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
        ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
        getAutoMemoryContent: vi.fn().mockResolvedValue(""),
      });
      container.register("PermissionManager", {
        getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
        clearTemporaryRules: vi.fn(),
        getPlanFilePath: vi.fn().mockReturnValue(undefined),
        setHasExitedPlanMode: vi.fn(),
        hasExitedPlanModeInSession: vi.fn(() => false),
        setNeedsPlanModeExitAttachment: vi.fn(),
        getNeedsPlanModeExitAttachment: vi.fn(() => false),
      } as unknown as Record<string, unknown>);
      container.register("SubagentManager", {
        getConfigurations: vi.fn().mockReturnValue([]),
      });
      container.register("SkillManager", {
        getAvailableSkills: vi.fn().mockReturnValue([]),
      });
      container.register("MessageQueue", mockMessageQueue);
      container.register("AgentOptions", {
        callbacks: {},
      });

      const testAIManager = new AIManager(container, {
        workdir: "/test/workdir",
        stream: false,
      });

      await testAIManager.sendAIMessage();
      expect(mockMessageQueue.drainNotifications).toHaveBeenCalled();
    });

    it("should execute Stop hooks even when notifications are pending", async () => {
      const taskManager = {
        on: vi.fn(),
        listTasks: vi.fn().mockResolvedValue([]),
      } as unknown as TaskManager;

      // First call returns true (pending), second call returns false (after dequeue)
      const mockMessageQueue = {
        hasNotifications: vi
          .fn()
          .mockReturnValueOnce(true)
          .mockReturnValueOnce(false)
          .mockReturnValueOnce(false),
        drainNotifications: vi
          .fn()
          .mockReturnValue([
            "<task-notification><task-id>test</task-id></task-notification>",
          ]),
      };

      const container = new Container();
      container.register("ConfigurationService", {
        resolveGatewayConfig: vi.fn().mockReturnValue(mockGatewayConfig),
        resolveModelConfig: vi.fn().mockReturnValue(mockModelConfig),
        resolveContextWindow: vi.fn().mockReturnValue(96000),
        resolveMaxOutputTokens: vi.fn().mockReturnValue(4096),
        resolveAutoMemoryEnabled: vi.fn().mockReturnValue(true),
        resolveLanguage: vi.fn().mockReturnValue(undefined),
      });
      container.register("MessageManager", mockMessageManager);
      container.register("ToolManager", mockToolManager);
      container.register("TaskManager", taskManager);
      container.register("MemoryService", {
        getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
        getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
        ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
        getAutoMemoryContent: vi.fn().mockResolvedValue(""),
      });
      container.register("PermissionManager", {
        getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
        clearTemporaryRules: vi.fn(),
        getPlanFilePath: vi.fn().mockReturnValue(undefined),
        setHasExitedPlanMode: vi.fn(),
        hasExitedPlanModeInSession: vi.fn(() => false),
        setNeedsPlanModeExitAttachment: vi.fn(),
        getNeedsPlanModeExitAttachment: vi.fn(() => false),
      } as unknown as Record<string, unknown>);
      container.register("SubagentManager", {
        getConfigurations: vi.fn().mockReturnValue([]),
      });
      container.register("SkillManager", {
        getAvailableSkills: vi.fn().mockReturnValue([]),
      });
      container.register("MessageQueue", mockMessageQueue);
      container.register("AgentOptions", {
        callbacks: {},
      });

      const testAIManager = new AIManager(container, {
        workdir: "/test/workdir",
        stream: false,
      });

      // Spy on executeStopHooks to verify it is called
      const stopHookSpy = vi
        .spyOn(
          testAIManager as unknown as {
            executeStopHooks: () => Promise<boolean>;
          },
          "executeStopHooks",
        )
        .mockResolvedValue(false);

      await testAIManager.sendAIMessage();

      // Stop hooks should have been called despite pending notifications
      expect(stopHookSpy).toHaveBeenCalled();
      // Notifications should also have been dequeued
      expect(mockMessageQueue.drainNotifications).toHaveBeenCalled();
    });
  });

  describe("Stop hook background_tasks and session_crons (User Story 17)", () => {
    it("should inject background_tasks from BackgroundTaskManager and session_crons from CronManager into Stop hook context", async () => {
      const taskManager = {
        on: vi.fn(),
        listTasks: vi.fn().mockResolvedValue([]),
      } as unknown as TaskManager;

      const mockMessageQueue = {
        hasNotifications: vi.fn().mockReturnValue(false),
        drainNotifications: vi.fn().mockReturnValue([]),
      };

      const mockHookManager = {
        executeHooks: vi.fn().mockResolvedValue([]),
        processHookResults: vi.fn().mockReturnValue({
          shouldBlock: false,
          errorMessage: "",
        }),
        hasHooks: vi.fn().mockReturnValue(true),
      };

      const container = new Container();
      container.register("ConfigurationService", {
        resolveGatewayConfig: vi.fn().mockReturnValue(mockGatewayConfig),
        resolveModelConfig: vi.fn().mockReturnValue(mockModelConfig),
        resolveContextWindow: vi.fn().mockReturnValue(96000),
        resolveMaxOutputTokens: vi.fn().mockReturnValue(4096),
        resolveAutoMemoryEnabled: vi.fn().mockReturnValue(false),
        resolveLanguage: vi.fn().mockReturnValue(undefined),
      });
      container.register("MessageManager", mockMessageManager);
      container.register("ToolManager", mockToolManager);
      container.register("TaskManager", taskManager);
      container.register("MemoryService", {
        getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
        getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
        ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
        getAutoMemoryContent: vi.fn().mockResolvedValue(""),
      });
      container.register("PermissionManager", {
        getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
        clearTemporaryRules: vi.fn(),
        getPlanFilePath: vi.fn().mockReturnValue(undefined),
        setHasExitedPlanMode: vi.fn(),
        hasExitedPlanModeInSession: vi.fn(() => false),
        setNeedsPlanModeExitAttachment: vi.fn(),
        getNeedsPlanModeExitAttachment: vi.fn(() => false),
      } as unknown as Record<string, unknown>);
      // BackgroundTaskManager: 3 running tasks (shell+subagent+workflow) + 1 completed (filtered out)
      container.register("BackgroundTaskManager", {
        getAllTasks: vi.fn().mockReturnValue([
          {
            id: "task-shell-1",
            type: "shell",
            status: "running",
            command: "tail -f /var/log/syslog",
            description: undefined,
          },
          {
            id: "task-sub-1",
            type: "subagent",
            status: "running",
            subagentId: "sub-1",
            description: "refactor module",
          },
          {
            id: "task-wf-1",
            type: "workflow",
            status: "running",
            description: "Workflow: audit",
            runId: "run-1",
          },
          {
            id: "task-done-1",
            type: "shell",
            status: "completed",
            command: "echo done",
          },
        ]),
      });
      // SubagentManager: one active instance matching task-sub-1's subagentId
      container.register("SubagentManager", {
        getConfigurations: vi.fn().mockReturnValue([]),
        getActiveInstances: vi
          .fn()
          .mockReturnValue([
            { subagentId: "sub-1", subagentType: "general-purpose" },
          ]),
      });
      // CronManager: one job
      container.register("CronManager", {
        listJobs: vi.fn().mockReturnValue([
          {
            id: "cron-001",
            cron: "0 9 * * 1-5",
            recurring: true,
            prompt: "check the build",
          },
        ]),
      });
      container.register("SkillManager", {
        getAvailableSkills: vi.fn().mockReturnValue([]),
      });
      container.register("MessageQueue", mockMessageQueue);
      container.register("HookManager", mockHookManager);
      container.register("AgentOptions", { callbacks: {} });

      const testAIManager = new AIManager(container, {
        workdir: "/test/workdir",
        stream: false,
      });

      await testAIManager.sendAIMessage();

      // Stop hook should receive background_tasks with 3 running tasks
      // (completed task filtered out), with per-type conditional fields,
      // and session_crons with 1 cron job.
      expect(mockHookManager.executeHooks).toHaveBeenCalledWith(
        "Stop",
        expect.objectContaining({
          event: "Stop",
          backgroundTasks: [
            {
              id: "task-shell-1",
              type: "shell",
              status: "running",
              description: "",
              command: "tail -f /var/log/syslog",
            },
            {
              id: "task-sub-1",
              type: "subagent",
              status: "running",
              description: "refactor module",
              agent_type: "general-purpose",
            },
            {
              id: "task-wf-1",
              type: "workflow",
              status: "running",
              description: "Workflow: audit",
              name: "audit",
            },
          ],
          sessionCrons: [
            {
              id: "cron-001",
              schedule: "0 9 * * 1-5",
              recurring: true,
              prompt: "check the build",
            },
          ],
        }),
      );
    });

    it("should inject empty background_tasks and session_crons when nothing in flight", async () => {
      const taskManager = {
        on: vi.fn(),
        listTasks: vi.fn().mockResolvedValue([]),
      } as unknown as TaskManager;

      const mockMessageQueue = {
        hasNotifications: vi.fn().mockReturnValue(false),
        drainNotifications: vi.fn().mockReturnValue([]),
      };

      const mockHookManager = {
        executeHooks: vi.fn().mockResolvedValue([]),
        processHookResults: vi.fn().mockReturnValue({
          shouldBlock: false,
          errorMessage: "",
        }),
        hasHooks: vi.fn().mockReturnValue(true),
      };

      const container = new Container();
      container.register("ConfigurationService", {
        resolveGatewayConfig: vi.fn().mockReturnValue(mockGatewayConfig),
        resolveModelConfig: vi.fn().mockReturnValue(mockModelConfig),
        resolveContextWindow: vi.fn().mockReturnValue(96000),
        resolveMaxOutputTokens: vi.fn().mockReturnValue(4096),
        resolveAutoMemoryEnabled: vi.fn().mockReturnValue(false),
        resolveLanguage: vi.fn().mockReturnValue(undefined),
      });
      container.register("MessageManager", mockMessageManager);
      container.register("ToolManager", mockToolManager);
      container.register("TaskManager", taskManager);
      container.register("MemoryService", {
        getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
        getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
        ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
        getAutoMemoryContent: vi.fn().mockResolvedValue(""),
      });
      container.register("PermissionManager", {
        getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
        clearTemporaryRules: vi.fn(),
        getPlanFilePath: vi.fn().mockReturnValue(undefined),
        setHasExitedPlanMode: vi.fn(),
        hasExitedPlanModeInSession: vi.fn(() => false),
        setNeedsPlanModeExitAttachment: vi.fn(),
        getNeedsPlanModeExitAttachment: vi.fn(() => false),
      } as unknown as Record<string, unknown>);
      // No background tasks
      container.register("BackgroundTaskManager", {
        getAllTasks: vi.fn().mockReturnValue([]),
      });
      container.register("SubagentManager", {
        getConfigurations: vi.fn().mockReturnValue([]),
        getActiveInstances: vi.fn().mockReturnValue([]),
      });
      // No CronManager registered → cronManager getter returns undefined
      container.register("SkillManager", {
        getAvailableSkills: vi.fn().mockReturnValue([]),
      });
      container.register("MessageQueue", mockMessageQueue);
      container.register("HookManager", mockHookManager);
      container.register("AgentOptions", { callbacks: {} });

      const testAIManager = new AIManager(container, {
        workdir: "/test/workdir",
        stream: false,
      });

      await testAIManager.sendAIMessage();

      expect(mockHookManager.executeHooks).toHaveBeenCalledWith(
        "Stop",
        expect.objectContaining({
          event: "Stop",
          backgroundTasks: [],
          sessionCrons: [],
        }),
      );
    });

    it("should truncate shell command exceeding 1000 chars with marker", async () => {
      const taskManager = {
        on: vi.fn(),
        listTasks: vi.fn().mockResolvedValue([]),
      } as unknown as TaskManager;

      const mockMessageQueue = {
        hasNotifications: vi.fn().mockReturnValue(false),
        drainNotifications: vi.fn().mockReturnValue([]),
      };

      const mockHookManager = {
        executeHooks: vi.fn().mockResolvedValue([]),
        processHookResults: vi.fn().mockReturnValue({
          shouldBlock: false,
          errorMessage: "",
        }),
        hasHooks: vi.fn().mockReturnValue(true),
      };

      const longCommand = "a".repeat(1500);

      const container = new Container();
      container.register("ConfigurationService", {
        resolveGatewayConfig: vi.fn().mockReturnValue(mockGatewayConfig),
        resolveModelConfig: vi.fn().mockReturnValue(mockModelConfig),
        resolveContextWindow: vi.fn().mockReturnValue(96000),
        resolveMaxOutputTokens: vi.fn().mockReturnValue(4096),
        resolveAutoMemoryEnabled: vi.fn().mockReturnValue(false),
        resolveLanguage: vi.fn().mockReturnValue(undefined),
      });
      container.register("MessageManager", mockMessageManager);
      container.register("ToolManager", mockToolManager);
      container.register("TaskManager", taskManager);
      container.register("MemoryService", {
        getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
        getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
        ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
        getAutoMemoryContent: vi.fn().mockResolvedValue(""),
      });
      container.register("PermissionManager", {
        getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
        clearTemporaryRules: vi.fn(),
        getPlanFilePath: vi.fn().mockReturnValue(undefined),
        setHasExitedPlanMode: vi.fn(),
        hasExitedPlanModeInSession: vi.fn(() => false),
        setNeedsPlanModeExitAttachment: vi.fn(),
        getNeedsPlanModeExitAttachment: vi.fn(() => false),
      } as unknown as Record<string, unknown>);
      container.register("BackgroundTaskManager", {
        getAllTasks: vi.fn().mockReturnValue([
          {
            id: "task-long",
            type: "shell",
            status: "running",
            command: longCommand,
            description: undefined,
          },
        ]),
      });
      container.register("SubagentManager", {
        getConfigurations: vi.fn().mockReturnValue([]),
        getActiveInstances: vi.fn().mockReturnValue([]),
      });
      container.register("SkillManager", {
        getAvailableSkills: vi.fn().mockReturnValue([]),
      });
      container.register("MessageQueue", mockMessageQueue);
      container.register("HookManager", mockHookManager);
      container.register("AgentOptions", { callbacks: {} });

      const testAIManager = new AIManager(container, {
        workdir: "/test/workdir",
        stream: false,
      });

      await testAIManager.sendAIMessage();

      const callArgs = vi.mocked(mockHookManager.executeHooks).mock.calls[0][1];
      const task = callArgs.backgroundTasks?.[0];
      expect(task?.command).toBe("a".repeat(1000) + "… [+500 chars]");
      expect(task?.command?.length).toBe(1000 + "… [+500 chars]".length);
    });
  });

  describe("Tool Call Partitioning and Serialization", () => {
    it("should run concurrency-safe tools in parallel and non-safe tools serially", async () => {
      const aiServiceMod = await import("../../src/services/aiService.js");

      let callCount = 0;
      vi.spyOn(aiServiceMod, "callAgent").mockImplementation(async () => {
        callCount++;
        if (callCount === 1) {
          // Return 4 tool calls: 2 safe (Read, Grep) then 2 non-safe (Edit, Edit)
          return {
            content: "Running tools",
            usage: {
              prompt_tokens: 10,
              completion_tokens: 20,
              total_tokens: 30,
            },
            tool_calls: [
              {
                type: "function" as const,
                id: "call-read",
                function: { name: "Read", arguments: "{}" },
              },
              {
                type: "function" as const,
                id: "call-grep",
                function: { name: "Grep", arguments: "{}" },
              },
              {
                type: "function" as const,
                id: "call-edit-1",
                function: { name: "Edit", arguments: "{}" },
              },
              {
                type: "function" as const,
                id: "call-edit-2",
                function: { name: "Edit", arguments: "{}" },
              },
            ],
          };
        }
        return {
          content: "Done",
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
          tool_calls: [],
        };
      });

      // isConcurrencySafe: Read/Grep = true, Edit = false
      vi.mocked(mockToolManager.isConcurrencySafe).mockImplementation(
        (name: string) => name !== "Edit",
      );

      // Track execution intervals
      const intervals: { name: string; start: number; end: number }[] = [];
      vi.mocked(mockToolManager.execute).mockImplementation(
        async (name: string) => {
          const start = Date.now();
          await new Promise((r) => setTimeout(r, 50));
          const end = Date.now();
          intervals.push({ name, start, end });
          return { success: true, content: `${name} done` };
        },
      );

      await aiManager.sendAIMessage({ recursionDepth: 0 });

      // 4 tool executions should have occurred
      expect(intervals).toHaveLength(4);

      // Safe tools (Read, Grep) should overlap (parallel)
      const readInterval = intervals.find((i) => i.name === "Read")!;
      const grepInterval = intervals.find((i) => i.name === "Grep")!;
      expect(readInterval).toBeDefined();
      expect(grepInterval).toBeDefined();
      // They overlap if grep starts before read ends
      expect(grepInterval.start).toBeLessThan(readInterval.end);

      // Non-safe tools (Edit, Edit) should NOT overlap (serial)
      const editIntervals = intervals.filter((i) => i.name === "Edit");
      expect(editIntervals).toHaveLength(2);
      // Second edit starts after first edit ends
      expect(editIntervals[1].start).toBeGreaterThanOrEqual(
        editIntervals[0].end,
      );
    });
  });

  describe("Streaming mid-body fallback", () => {
    it("drops the streamed partial message and applies the non-streamed result", async () => {
      vi.mocked(mockMessageManager.addAssistantMessage)
        .mockReturnValueOnce("msg-partial")
        .mockReturnValueOnce("msg-final");
      vi.mocked(aiService.callAgent).mockImplementationOnce(async (options) => {
        // The streamed attempt reaches the UI before its connection dies…
        options.onContentDelta?.("half an ans");
        // …and the re-issued non-streaming request returns the whole answer.
        return { content: "the full answer", stream_fallback: true };
      });

      const streamingManager = new AIManager(container, {
        workdir: "/test/workdir",
        stream: true,
      });
      await streamingManager.sendAIMessage();

      // The void half message is dropped rather than finalized with an error.
      expect(mockMessageManager.discardAssistantMessage).toHaveBeenCalledWith(
        "msg-partial",
      );
      expect(
        mockMessageManager.finalizeAbortedToolBlocks,
      ).not.toHaveBeenCalled();
      expect(mockMessageManager.addNoticeBlock).not.toHaveBeenCalled();

      // The fallback result lands in a fresh message as a non-streamed response.
      expect(mockMessageManager.addAssistantMessage).toHaveBeenCalledTimes(2);
      expect(
        mockMessageManager.appendCurrentMessageContent,
      ).toHaveBeenCalledWith("the full answer");

      // Nothing re-issues on top of the fallback: one callAgent, two messages.
      expect(aiService.callAgent).toHaveBeenCalledTimes(1);
    });

    it("leaves a streamed message alone when no fallback happened", async () => {
      vi.mocked(mockMessageManager.addAssistantMessage).mockReturnValueOnce(
        "msg-streamed",
      );
      vi.mocked(aiService.callAgent).mockImplementationOnce(async (options) => {
        options.onContentDelta?.("streamed answer");
        return { content: "streamed answer" };
      });

      const streamingManager = new AIManager(container, {
        workdir: "/test/workdir",
        stream: true,
      });
      await streamingManager.sendAIMessage();

      expect(mockMessageManager.discardAssistantMessage).not.toHaveBeenCalled();
    });
  });

  describe("Main loop streaming", () => {
    it("appends every content and reasoning delta to the message in order", async () => {
      vi.mocked(aiService.callAgent).mockImplementationOnce(async (options) => {
        // Each callback carries one fragment, never a running total.
        options.onReasoningDelta?.("思考一");
        options.onReasoningDelta?.("思考二");
        options.onContentDelta?.("正文一");
        options.onContentDelta?.("正文二");
        return { content: "正文一正文二", reasoning_content: "思考一思考二" };
      });

      const streamingManager = new AIManager(container, {
        workdir: "/test/workdir",
        stream: true,
      });
      await streamingManager.sendAIMessage();

      expect(
        vi.mocked(mockMessageManager.appendCurrentMessageReasoning).mock.calls,
      ).toEqual([["思考一"], ["思考二"]]);
      expect(
        vi.mocked(mockMessageManager.appendCurrentMessageContent).mock.calls,
      ).toEqual([["正文一"], ["正文二"]]);
    });
  });

  describe("Task reminder reachability", () => {
    /** Enough idle assistant turns to clear both reminder thresholds. */
    function idleTurns(count: number): Message[] {
      return Array.from({ length: count }, (_, i) => ({
        id: `m${i}`,
        role: "assistant",
        blocks: [{ type: "text", content: "did something" }],
        timestamp: new Date().toISOString(),
      })) as unknown as Message[];
    }

    function reminderTexts(): string[] {
      return vi
        .mocked(mockMessageManager.addUserMessage)
        .mock.calls.map((call) => call[0]?.content ?? "")
        .filter((content) => content.includes("haven't been used recently"));
    }

    it("fires when TaskUpdate is reachable only from the sandbox", async () => {
      // Deferred: absent from `tools[]`, callable from `REPL`. Reading the
      // declarations as "unavailable" is what silenced this reminder.
      vi.mocked(mockMessageManager.getMessages).mockReturnValue(idleTurns(12));
      vi.mocked(mockToolManager.getOnDemandToolNames).mockReturnValue([
        "TaskUpdate",
      ]);

      await aiManager.sendAIMessage();

      expect(reminderTexts()).toHaveLength(1);
    });

    it("stays silent when neither the declarations nor the sandbox reach it", async () => {
      vi.mocked(mockMessageManager.getMessages).mockReturnValue(idleTurns(12));
      vi.mocked(mockToolManager.getOnDemandToolNames).mockReturnValue([
        "WebFetch",
      ]);

      await aiManager.sendAIMessage();

      expect(reminderTexts()).toHaveLength(0);
    });
  });

  describe("System prompt tool guidance reachability", () => {
    /** `buildUsingToolsPrompt` reads the plugin list by name only. */
    function plugin(name: string) {
      return { name } as unknown as ReturnType<ToolManager["getTools"]>[number];
    }

    function declaredTool(name: string) {
      return {
        type: "function",
        function: { name, description: "", parameters: {} },
      } as unknown as ReturnType<ToolManager["getToolsConfig"]>[number];
    }

    function systemPromptText(): string {
      return flattenSystemPrompt(
        vi.mocked(aiService.callAgent).mock.calls[0][0].systemPrompt,
      );
    }

    it("keeps the TaskCreate guidance line when the tool is reachable only from the sandbox", async () => {
      // Deferred: absent from `tools[]`, callable from `REPL`. Reading the
      // declarations as "unavailable" is what silenced this line too.
      vi.mocked(mockToolManager.getToolsConfig).mockReturnValue([
        declaredTool("Bash"),
      ]);
      vi.mocked(mockToolManager.getTools).mockReturnValue([
        plugin("Bash"),
        plugin("TaskCreate"),
      ]);
      vi.mocked(mockToolManager.getOnDemandToolNames).mockReturnValue([
        "TaskCreate",
      ]);

      await aiManager.sendAIMessage();

      expect(systemPromptText()).toContain(
        "Use TaskCreate to plan and track work",
      );
    });

    it("drops it when neither the declarations nor the sandbox reach the tool", async () => {
      vi.mocked(mockToolManager.getToolsConfig).mockReturnValue([
        declaredTool("Bash"),
      ]);
      vi.mocked(mockToolManager.getTools).mockReturnValue([
        plugin("Bash"),
        plugin("TaskCreate"),
      ]);
      vi.mocked(mockToolManager.getOnDemandToolNames).mockReturnValue([
        "WebFetch",
      ]);

      await aiManager.sendAIMessage();

      expect(systemPromptText()).not.toContain(
        "Use TaskCreate to plan and track work",
      );
    });
  });

  describe("AIManager token usage metrics", () => {
    beforeEach(() => {
      recordTokenUsageMock.mockClear();
    });

    it("records the token usage the response reported", async () => {
      vi.mocked(aiService.callAgent).mockResolvedValueOnce({
        content: "ok",
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          total_tokens: 120,
          cache_read_input_tokens: 7,
          cache_creation_input_tokens: 3,
        },
        tool_calls: [],
      } as unknown as Awaited<ReturnType<typeof aiService.callAgent>>);

      await aiManager.sendAIMessage();

      expect(recordTokenUsageMock).toHaveBeenCalledTimes(1);
      const record = recordTokenUsageMock.mock.calls[0]![0];
      expect(record.model).toBe("test-agent-model");
      expect(record.inputTokens).toBe(100);
      expect(record.outputTokens).toBe(20);
      expect(record.cacheReadTokens).toBe(7);
      expect(record.cacheCreationTokens).toBe(3);
    });

    it("attributes the token usage to the session it belongs to", async () => {
      vi.mocked(aiService.callAgent).mockResolvedValueOnce({
        content: "ok",
        usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
        tool_calls: [],
      } as unknown as Awaited<ReturnType<typeof aiService.callAgent>>);

      await aiManager.sendAIMessage();

      expect(recordTokenUsageMock).toHaveBeenCalledWith(
        expect.objectContaining({ model: "test-agent-model" }),
        // A multi-session process can tell one turn from another.
        expect.objectContaining({ sessionId: expect.any(String) }),
      );
    });

    it("records nothing when the request failed", async () => {
      vi.mocked(aiService.callAgent).mockRejectedValueOnce(
        new Error("gateway down"),
      );

      await aiManager.sendAIMessage();

      // A failed request brought back no usage to attribute.
      expect(recordTokenUsageMock).not.toHaveBeenCalled();
    });
  });
});
