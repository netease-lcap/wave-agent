import { describe, it, expect, beforeEach, vi } from "vitest";
import { SlashCommandManager } from "../../src/managers/slashCommandManager.js";
import { MessageManager } from "../../src/managers/messageManager.js";
import { TaskManager } from "../../src/services/taskManager.js";
import { AIManager } from "../../src/managers/aiManager.js";
import {
  CustomSlashCommand,
  SkillMetadata,
  Skill,
} from "../../src/types/index.js";
import { Container } from "../../src/utils/container.js";
import * as markdownParser from "../../src/utils/markdownParser.js";
import type { SubagentManager } from "../../src/managers/subagentManager.js";
import type { SkillManager } from "../../src/managers/skillManager.js";
import type { NoticeBlock, TextBlock } from "../../src/types/index.js";
import type { MemoryService } from "../../src/services/memory.js";
import { BASH_TOOL_NAME } from "../../src/constants/tools.js";
import type { PermissionManager } from "../../src/managers/permissionManager.js";
// 子进程都经 utils/execFileHidden 的 wrapper 出去，所以要挂在这一层。
//
// 唯一真正会跑到的子进程是会话落盘时探测 git 分支（MessageManager 保存首条
// 消息 → src/services/session.ts 的 getGitBranch → execFileAsyncHidden）。
// 返回空 stdout = 「不在 git 仓库里」，与测试 workdir（/test/workdir）的真实
// 结果一致。wrapper 是手写的 `new Promise`，只有回调被调用才会 settle，所以
// 这个 mock 必须 resolve —— 返回 undefined 会让 await 永久挂住。
const mockExecFileAsyncHidden = vi.hoisted(() => vi.fn());
vi.mock("../../src/utils/execFileHidden.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/utils/execFileHidden.js")>();
  return {
    ...actual,
    execFileAsyncHidden: mockExecFileAsyncHidden,
  };
});

vi.mock("../../src/utils/markdownParser.js", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    executeBashCommands: vi.fn().mockResolvedValue([
      {
        command: "echo hello",
        output: "bash output",
        exitCode: 0,
      },
    ]),
  };
});

describe("SlashCommandManager", () => {
  let slashCommandManager: SlashCommandManager;
  let messageManager: MessageManager;
  let aiManager: AIManager;
  let mockSubagentManager: SubagentManager;
  let mockSkillManager: SkillManager;
  let container: Container;

  beforeEach(() => {
    // Reset mocks
    vi.clearAllMocks();
    // 「不在 git 仓库里」：清空调用记录后要把默认实现装回去。
    mockExecFileAsyncHidden.mockResolvedValue({ stdout: "", stderr: "" });
    container = new Container();
    // Create MessageManager with necessary callbacks
    messageManager = new MessageManager(container, {
      callbacks: {},
      workdir: "/test/workdir",
    });

    // Create mock AIManager
    aiManager = {
      sendAIMessage: vi.fn(),
      abortAIMessage: vi.fn(),
      setIsLoading: vi.fn(),
      isLoading: false,
    } as unknown as AIManager;

    // Create mock BackgroundTaskManager
    const backgroundTaskManager = {
      getAllTasks: vi.fn(() => []),
      getTask: vi.fn(),
      addTask: vi.fn(),
      generateId: vi.fn(),
    };

    mockSubagentManager = {
      loadConfigurations: vi
        .fn()
        .mockResolvedValue([{ name: "Agent" }, { name: "general-purpose" }]),
      createInstance: vi
        .fn()
        .mockResolvedValue({ subagentId: "test-subagent-id" }),
      executeAgent: vi.fn().mockResolvedValue("Subagent result"),
      cleanupInstance: vi.fn(),
      getInstance: vi.fn().mockReturnValue({
        messages: [],
        aiManager: { getLatestTotalTokens: () => 100 },
        messageManager: { getLatestTotalTokens: () => 100 },
      }),
    } as unknown as SubagentManager;

    mockSkillManager = {
      prepareSkill: vi.fn().mockResolvedValue({
        content: "Prepared content",
        skill: { name: "test-skill", allowedTools: ["tool1", "tool2"] },
      }),
      executeSkill: vi.fn().mockResolvedValue({
        content: "Skill content",
        allowedTools: ["tool1", "tool2"],
      }),
      // `skill.prompt` 钩子的落点：没有 ModManager 时原样返回正文
      applySkillPrompt: vi
        .fn()
        .mockImplementation(async (_skill, text) => text),
      on: vi.fn(),
    } as unknown as SkillManager;

    container.register("MessageManager", messageManager);
    container.register("AIManager", aiManager);
    container.register("BackgroundTaskManager", backgroundTaskManager);
    container.register("SubagentManager", mockSubagentManager);
    container.register("SkillManager", mockSkillManager);
    container.register(
      "TaskManager",
      new TaskManager(container, "test-task-list"),
    );

    // Mock MemoryService for clear command
    const mockMemoryService = {
      clearCache: vi.fn(),
    } as unknown as MemoryService;
    container.register("MemoryService", mockMemoryService);

    slashCommandManager = new SlashCommandManager(container, {
      workdir: "/test/workdir",
    });
    slashCommandManager.initialize();
  });

  describe("Basic Command Management", () => {
    it("should return false when executing non-existent command", async () => {
      const result = await slashCommandManager.executeCommand("nonexistent");
      expect(result).toBe(false);
    });

    it("should be able to check if command exists", () => {
      expect(slashCommandManager.hasCommand("nonexistent")).toBe(false);
    });
  });

  describe("parseAndValidateSlashCommand", () => {
    it("should handle non-existent slash commands", () => {
      const result = slashCommandManager.parseAndValidateSlashCommand(
        "/nonexistent some args",
      );

      expect(result.isValid).toBe(false);
      expect(result.commandId).toBeUndefined();
      expect(result.args).toBeUndefined();
    });

    it("should parse command arguments correctly for valid commands", () => {
      // First register a test command that accepts arguments
      const testCommand = {
        id: "test",
        name: "test",
        description: "Test command",
        handler: vi.fn(),
      };

      // Access the private commands Map to add our test command
      const commandsMap = (
        slashCommandManager as unknown as { commands: Map<string, unknown> }
      ).commands;
      commandsMap.set("test", testCommand);

      const result =
        slashCommandManager.parseAndValidateSlashCommand("/test arg1 arg2");

      expect(result.isValid).toBe(true);
      expect(result.commandId).toBe("test");
      expect(result.args).toBe("arg1 arg2");
    });

    it("should handle malformed slash command input gracefully", () => {
      // Test with empty command after slash
      const result1 = slashCommandManager.parseAndValidateSlashCommand("/");
      expect(result1.isValid).toBe(false);

      // Test with just slash and spaces
      const result2 = slashCommandManager.parseAndValidateSlashCommand("/   ");
      expect(result2.isValid).toBe(false);
    });

    it("should handle parsing errors gracefully", () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      // Test with input that doesn't start with /
      const result = slashCommandManager.parseAndValidateSlashCommand("clear");

      expect(result.isValid).toBe(false);
      expect(result.commandId).toBeUndefined();
      expect(result.args).toBeUndefined();
    });
  });

  describe("registerPluginCommands", () => {
    it("should register plugin commands with colon separator", () => {
      const pluginName = "test-plugin";
      const commands = [
        {
          id: "cmd1",
          name: "cmd1",
          description: "desc1",
          content: "content1",
        },
      ];

      slashCommandManager.registerPluginCommands(
        pluginName,
        commands as unknown as CustomSlashCommand[],
      );

      expect(slashCommandManager.hasCommand("test-plugin:cmd1")).toBe(true);
      const cmd = slashCommandManager.getCommand("test-plugin:cmd1");
      expect(cmd?.name).toBe("test-plugin:cmd1");
    });

    it("should append arguments to content if no placeholders are present", async () => {
      const pluginName = "test-plugin";
      const commands = [
        {
          id: "append-test",
          name: "append-test",
          content: "Base content",
        },
      ];

      slashCommandManager.registerPluginCommands(
        pluginName,
        commands as unknown as CustomSlashCommand[],
      );

      const cmd = slashCommandManager.getCommand("test-plugin:append-test");
      await cmd?.handler("extra arguments");

      const messages = messageManager.getMessages();
      const lastMessage = messages[messages.length - 1];
      const textBlock = lastMessage.blocks[0] as TextBlock;
      expect(textBlock.customCommandContent).toBe(
        "Base content extra arguments",
      );
    });

    // 插件变更的就地重载（docs/specs/ecosystem/plugin.md「插件变更的就地重载」
    // 场景 3 / 12）：命令按插件名逐条反注册。
    it("should drop every command of one plugin on unregisterPluginCommands", () => {
      slashCommandManager.registerPluginCommands("test-plugin", [
        { id: "a", name: "a", content: "A" },
        { id: "b", name: "b", content: "B" },
      ] as unknown as CustomSlashCommand[]);
      slashCommandManager.registerPluginCommands("other-plugin", [
        { id: "a", name: "a", content: "A" },
      ] as unknown as CustomSlashCommand[]);

      const removed =
        slashCommandManager.unregisterPluginCommands("test-plugin");

      expect(removed).toBe(2);
      expect(slashCommandManager.hasCommand("test-plugin:a")).toBe(false);
      expect(slashCommandManager.hasCommand("test-plugin:b")).toBe(false);
      expect(slashCommandManager.hasCommand("other-plugin:a")).toBe(true);
    });

    it("should report 0 when unregistering a plugin with no commands", () => {
      expect(slashCommandManager.unregisterPluginCommands("nope")).toBe(0);
    });

    it("should keep plugin commands when reloading custom commands from disk", () => {
      // 磁盘上的自定义命令与插件命令同在 customCommands 里，但只有前者归磁盘所有。
      slashCommandManager.registerPluginCommands("test-plugin", [
        { id: "a", name: "a", content: "A" },
      ] as unknown as CustomSlashCommand[]);

      slashCommandManager.reloadCustomCommands();

      expect(slashCommandManager.hasCommand("test-plugin:a")).toBe(true);
    });
  });

  describe("registerSkillCommands", () => {
    it("should register skill commands and pass allowedTools to aiManager", async () => {
      const skills = [
        {
          name: "test-skill",
          description: "Test skill description",
          type: "personal",
          skillPath: "/path/to/skill",
          allowedTools: ["tool1", "tool2"],
        },
      ];

      slashCommandManager.registerSkillCommands(
        skills as unknown as SkillMetadata[],
      );

      expect(slashCommandManager.hasCommand("test-skill")).toBe(true);

      const cmd = slashCommandManager.getCommand("test-skill");
      await cmd?.handler("test args");

      expect(mockSkillManager.executeSkill).toHaveBeenCalledWith({
        skill_name: "test-skill",
        args: "test args",
      });

      expect(aiManager.sendAIMessage).toHaveBeenCalledWith({
        allowedRules: ["tool1", "tool2"],
      });
    });

    it("reports a skill that fails to execute as a turn-scoped error, before releasing loading", async () => {
      slashCommandManager.registerSkillCommands([
        {
          name: "plain-skill",
          description: "d",
          type: "project",
          skillPath: "/p",
        },
      ] as unknown as SkillMetadata[]);
      vi.mocked(mockSkillManager.executeSkill).mockRejectedValueOnce(
        new Error("skill exploded"),
      );
      const addNoticeSpy = vi.spyOn(messageManager, "addNoticeBlock");

      await slashCommandManager.getCommand("plain-skill")?.handler();

      // The model was never called, but loading went true → false: from the
      // host's side a whole turn ended in this error — hence `"turn"`.
      expect(addNoticeSpy).toHaveBeenCalledWith(
        "Failed to execute skill command 'plain-skill': skill exploded",
        "error",
        "turn",
      );
      expect(aiManager.sendAIMessage).not.toHaveBeenCalled();
      // Hosts read their turn-error marker on loading:false, so the notice
      // has to reach them first.
      const loading = vi.mocked(aiManager.setIsLoading).mock;
      const releaseOrder =
        loading.invocationCallOrder[
          loading.calls.findIndex(([isLoading]) => !isLoading)
        ];
      expect(releaseOrder).toBeDefined();
      expect(addNoticeSpy.mock.invocationCallOrder[0]).toBeLessThan(
        releaseOrder!,
      );
    });

    it("falls back to description for the menu row", () => {
      slashCommandManager.registerSkillCommands([
        {
          name: "plain-skill",
          description: "Only a description",
          type: "project",
          skillPath: "/p",
        },
      ] as unknown as SkillMetadata[]);

      expect(slashCommandManager.getCommand("plain-skill")?.description).toBe(
        "Skill: Only a description",
      );
    });

    it("should tag skill commands with their UI source (personal→user)", () => {
      const skills = [
        {
          name: "personal-skill",
          description: "",
          type: "personal",
          skillPath: "/p",
        },
        {
          name: "project-skill",
          description: "",
          type: "project",
          skillPath: "/w",
        },
        {
          name: "builtin-skill",
          description: "",
          type: "builtin",
          skillPath: "/b",
        },
        {
          name: "plugin:skill",
          description: "",
          type: "personal",
          skillPath: "/pp",
          pluginName: "plugin",
        },
      ];

      slashCommandManager.registerSkillCommands(
        skills as unknown as SkillMetadata[],
      );

      expect(
        slashCommandManager.getCommand("personal-skill")?.skillSource,
      ).toBe("user");
      expect(slashCommandManager.getCommand("project-skill")?.skillSource).toBe(
        "project",
      );
      expect(slashCommandManager.getCommand("builtin-skill")?.skillSource).toBe(
        "builtin",
      );
      // Plugin skills are sourced from the plugin regardless of their type.
      expect(slashCommandManager.getCommand("plugin:skill")?.skillSource).toBe(
        "plugin",
      );
    });

    it("should register namespaced skill commands", async () => {
      vi.mocked(mockSkillManager.prepareSkill).mockResolvedValue({
        content: "Prepared content",
        skill: {
          name: "my-plugin:my-skill",
          description: "",
          type: "personal",
          skillPath: "",
          content: "",
          frontmatter: { name: "my-plugin:my-skill", description: "" },
          isValid: true,
          errors: [],
        } as Skill,
      });

      const skills = [
        {
          name: "my-plugin:my-skill",
          description: "Test skill description",
          type: "personal",
          skillPath: "/path/to/skill",
          pluginName: "my-plugin",
        },
      ];

      slashCommandManager.registerSkillCommands(
        skills as unknown as SkillMetadata[],
      );

      expect(slashCommandManager.hasCommand("my-plugin:my-skill")).toBe(true);

      const cmd = slashCommandManager.getCommand("my-plugin:my-skill");
      await cmd?.handler("test args");

      expect(mockSkillManager.executeSkill).toHaveBeenCalledWith({
        skill_name: "my-plugin:my-skill",
        args: "test args",
      });
    });

    it("should NOT substitute ${WAVE_SKILL_DIR} in commands, and say so", async () => {
      const pluginName = "test-plugin";
      const commands = [
        {
          id: "path-test",
          name: "path-test",
          content: "Path is ${WAVE_SKILL_DIR}",
        },
      ];

      slashCommandManager.registerPluginCommands(
        pluginName,
        commands as unknown as CustomSlashCommand[],
      );

      const cmd = slashCommandManager.getCommand("test-plugin:path-test");
      await cmd?.handler();

      const messages = messageManager.getMessages();
      const lastMessage = messages[messages.length - 1];
      const textBlock = lastMessage.blocks[0] as TextBlock;
      // A command has no skill directory, so the token stays — but not
      // silently: spec `commands/slash-commands`「插件命令正文可用插件根占位符」.
      expect(textBlock.customCommandContent).toContain(
        "Path is ${WAVE_SKILL_DIR}",
      );
      expect(textBlock.customCommandContent).toContain(
        "> **Command warning**:",
      );
    });

    // spec ecosystem/agent-skills「给技能起几个短名字」
    it("registers an alias as a command that runs the same skill", async () => {
      slashCommandManager.registerSkillCommands([
        {
          name: "test-skill",
          description: "The long form",
          aliases: ["ts"],
          type: "project",
          skillPath: "/p",
          allowedTools: ["tool1", "tool2"],
        },
      ] as unknown as SkillMetadata[]);

      expect(slashCommandManager.hasCommand("ts")).toBe(true);
      // Same row as the primary name: no second description to maintain.
      expect(slashCommandManager.getCommand("ts")?.description).toBe(
        "Skill: The long form",
      );
      expect(slashCommandManager.getCommand("ts")?.skillSource).toBe("project");
      // `/ts args` parses like `/test-skill args`.
      expect(
        slashCommandManager.parseAndValidateSlashCommand("/ts an argument"),
      ).toEqual({ isValid: true, commandId: "ts", args: "an argument" });

      await slashCommandManager.getCommand("ts")?.handler("an argument");

      // Bound to the skill, not to the name that was typed.
      expect(mockSkillManager.executeSkill).toHaveBeenCalledWith({
        skill_name: "test-skill",
        args: "an argument",
      });
      expect(aiManager.sendAIMessage).toHaveBeenCalledWith({
        allowedRules: ["tool1", "tool2"],
      });
    });

    it("keeps aliases out of the menu, which has one row per command", async () => {
      slashCommandManager.registerSkillCommands([
        {
          name: "test-skill",
          description: "The long form",
          aliases: ["ts"],
          type: "project",
          skillPath: "/p",
        },
      ] as unknown as SkillMetadata[]);

      const menuIds = (await slashCommandManager.getCommands()).map(
        (command) => command.id,
      );
      expect(menuIds).toContain("test-skill");
      expect(menuIds).not.toContain("ts");

      const modRowNames = slashCommandManager
        .listCommandsForMods()
        .map((row) => row.name);
      expect(modRowNames).toContain("test-skill");
      expect(modRowNames).not.toContain("ts");
    });

    it("leaves an alias alone when another command already took the name", async () => {
      slashCommandManager.registerSkillCommands([
        {
          name: "other-skill",
          description: "The other one",
          type: "project",
          skillPath: "/p",
        },
        {
          name: "test-skill",
          description: "The long form",
          aliases: ["other-skill"],
          type: "project",
          skillPath: "/p",
        },
      ] as unknown as SkillMetadata[]);

      // A name the user already has wins: the alias is dropped, not stolen.
      await slashCommandManager.getCommand("other-skill")?.handler();

      expect(mockSkillManager.executeSkill).toHaveBeenCalledTimes(1);
      expect(mockSkillManager.executeSkill).toHaveBeenCalledWith({
        skill_name: "other-skill",
        args: undefined,
      });
    });

    it("drops an alias when the skill is registered again without it", () => {
      slashCommandManager.registerSkillCommands([
        {
          name: "test-skill",
          description: "The long form",
          aliases: ["ts"],
          type: "project",
          skillPath: "/p",
        },
      ] as unknown as SkillMetadata[]);
      expect(slashCommandManager.hasCommand("ts")).toBe(true);

      slashCommandManager.registerSkillCommands([
        {
          name: "test-skill",
          description: "The long form",
          type: "project",
          skillPath: "/p",
        },
      ] as unknown as SkillMetadata[]);

      expect(slashCommandManager.hasCommand("ts")).toBe(false);
      expect(slashCommandManager.hasCommand("test-skill")).toBe(true);
    });

    it("does not register the alias of a skill that is not user-invocable", () => {
      slashCommandManager.registerSkillCommands([
        {
          name: "hidden-skill",
          description: "Not for the user",
          userInvocable: false,
          aliases: ["hs"],
          type: "project",
          skillPath: "/p",
        },
      ] as unknown as SkillMetadata[]);

      // An alias must never make a hidden skill reachable.
      expect(slashCommandManager.hasCommand("hs")).toBe(false);
      expect(slashCommandManager.hasCommand("hidden-skill")).toBe(false);
    });
  });

  describe("Async Update Flow", () => {
    it("should update user message after bash execution in custom command", async () => {
      // Register a custom command with bash
      const customCommand = {
        id: "test-bash",
        name: "test-bash",
        content: "Content with !`echo hello`!",
      };

      slashCommandManager.registerPluginCommands("test", [
        customCommand,
      ] as CustomSlashCommand[]);

      const cmd = slashCommandManager.getCommand("test:test-bash");

      // Spy on messageManager methods before execution
      const addUserMessageSpy = vi.spyOn(messageManager, "addUserMessage");
      const updateUserMessageSpy = vi.spyOn(
        messageManager,
        "updateUserMessage",
      );

      await cmd?.handler();

      expect(addUserMessageSpy).toHaveBeenCalled();
      expect(updateUserMessageSpy).toHaveBeenCalled();

      // Verify addUserMessage was called BEFORE executeBashCommands
      const addUserMessageOrder = addUserMessageSpy.mock.invocationCallOrder[0];
      const executeBashOrder = vi.mocked(markdownParser.executeBashCommands)
        .mock.invocationCallOrder[0];
      expect(addUserMessageOrder).toBeLessThan(executeBashOrder);

      // Verify the user message contains the processed content with bash output
      const messages = messageManager.getMessages();
      const lastMessage = messages[messages.length - 1];
      const textBlock = lastMessage.blocks[0] as TextBlock;
      expect(textBlock.customCommandContent).toContain("bash output");

      expect(aiManager.sendAIMessage).toHaveBeenCalled();

      // Verify the order: addUserMessage -> executeBashCommands -> updateUserMessage -> sendAIMessage
      const updateUserMessageOrder =
        updateUserMessageSpy.mock.invocationCallOrder[0];
      const sendAIMessageOrder = vi.mocked(aiManager.sendAIMessage).mock
        .invocationCallOrder[0];

      expect(executeBashOrder).toBeLessThan(updateUserMessageOrder);
      expect(updateUserMessageOrder).toBeLessThan(sendAIMessageOrder);
    });

    it("reports a custom command whose bash fails as a turn-scoped error, before releasing loading", async () => {
      // `executeBashCommands` throws on a denied permission / a broken
      // session shell — the catch under test.
      slashCommandManager.registerPluginCommands("test", [
        {
          id: "test-bash-fail",
          name: "test-bash-fail",
          content: "Content with !`echo hello`!",
        },
      ] as CustomSlashCommand[]);
      vi.mocked(markdownParser.executeBashCommands).mockRejectedValueOnce(
        new Error("bash exploded"),
      );
      const addNoticeSpy = vi.spyOn(messageManager, "addNoticeBlock");

      await slashCommandManager.getCommand("test:test-bash-fail")?.handler();

      // Loading went true → false without the model being called: the host
      // saw a whole turn end in this error — hence `"turn"`, and the notice
      // lands ahead of loading:false so the host's turn-end read sees it.
      expect(addNoticeSpy).toHaveBeenCalledWith(
        "Failed to execute custom command 'test:test-bash-fail': bash exploded",
        "error",
        "turn",
      );
      expect(aiManager.sendAIMessage).not.toHaveBeenCalled();
      const loading = vi.mocked(aiManager.setIsLoading).mock;
      const releaseOrder =
        loading.invocationCallOrder[
          loading.calls.findIndex(([isLoading]) => !isLoading)
        ];
      expect(releaseOrder).toBeDefined();
      expect(addNoticeSpy.mock.invocationCallOrder[0]).toBeLessThan(
        releaseOrder!,
      );
    });

    // spec `ecosystem/agent-skills` / 注入命令执行前的权限校验
    it("registers allowed-tools before bash and gates injected commands", async () => {
      const checkPermission = vi.fn().mockResolvedValue({
        behavior: "deny",
        message: "blocked by test rule",
      });
      const addTemporaryRules = vi.fn();
      const createContext = vi.fn().mockReturnValue({});
      container.register("PermissionManager", {
        getCurrentEffectiveMode: vi.fn().mockReturnValue("default"),
        createContext,
        checkPermission,
        addTemporaryRules,
      } as unknown as PermissionManager);

      const customCommand = {
        id: "test-gated",
        name: "test-gated",
        content: "PR is !`gh pr view`",
        config: { allowedTools: ["Bash(gh pr view*)"] },
      };

      slashCommandManager.registerPluginCommands("test", [
        customCommand,
      ] as unknown as CustomSlashCommand[]);

      await slashCommandManager.getCommand("test:test-gated")?.handler();

      expect(addTemporaryRules).toHaveBeenCalledWith(["Bash(gh pr view*)"]);
      expect(addTemporaryRules.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(markdownParser.executeBashCommands).mock
          .invocationCallOrder[0],
      );

      const gate = vi.mocked(markdownParser.executeBashCommands).mock
        .calls[0][3];
      await expect(gate?.check("gh pr view", "/proj")).resolves.toEqual({
        behavior: "deny",
        message: "blocked by test rule",
      });
      expect(createContext).toHaveBeenCalledWith(
        BASH_TOOL_NAME,
        "default",
        undefined,
        { command: "gh pr view", workdir: "/proj" },
      );
    });

    // spec `commands/slash-commands`「插件命令正文可用插件根占位符」
    it("resolves the plugin root in a plugin command's body", async () => {
      slashCommandManager.registerPluginCommands("acme", [
        {
          id: "root",
          name: "root",
          content: "Run node ${WAVE_PLUGIN_ROOT}/scripts/x.mjs",
          pluginRoot: "/plugins/acme",
        },
      ] as unknown as CustomSlashCommand[]);

      await slashCommandManager.getCommand("acme:root")?.handler();

      const messages = messageManager.getMessages();
      const block = messages[messages.length - 1].blocks[0] as TextBlock;
      expect(block.customCommandContent).toBe(
        "Run node /plugins/acme/scripts/x.mjs",
      );
    });

    it("resolves the plugin root in the command's own allowed-tools rules", async () => {
      const addTemporaryRules = vi.fn();
      container.register("PermissionManager", {
        getCurrentEffectiveMode: vi.fn().mockReturnValue("default"),
        createContext: vi.fn().mockReturnValue({}),
        checkPermission: vi.fn().mockResolvedValue({ behavior: "allow" }),
        addTemporaryRules,
      } as unknown as PermissionManager);

      slashCommandManager.registerPluginCommands("acme", [
        {
          id: "rules",
          name: "rules",
          content: "PR is !`gh pr view`",
          config: {
            allowedTools: ["Bash(node ${WAVE_PLUGIN_ROOT}/scripts/x.mjs*)"],
          },
          pluginRoot: "/plugins/acme",
        },
      ] as unknown as CustomSlashCommand[]);

      await slashCommandManager.getCommand("acme:rules")?.handler();

      expect(addTemporaryRules).toHaveBeenCalledWith([
        "Bash(node /plugins/acme/scripts/x.mjs*)",
      ]);
    });

    it("reports a plugin root token on a command that has no plugin", () => {
      const prepared = prepareCommandForTest(slashCommandManager, {
        id: "loose",
        name: "loose",
        filePath: "/home/user/.wave/commands/loose.md",
        content: "Run ${WAVE_PLUGIN_ROOT}/x.mjs",
        config: { allowedTools: ["Bash(${WAVE_PLUGIN_ROOT}/x.mjs*)"] },
      });

      expect(prepared.content).toContain("${WAVE_PLUGIN_ROOT}");
      expect(prepared.content).toContain("> **Command warning**:");
      expect(prepared.content).toContain("does not come from a plugin");
      // A rule left holding a literal token never matches — registration would
      // only buy its author an unexplainable confirmation prompt.
      expect(prepared.config?.allowedTools).toBeUndefined();
    });

    it("reports a skill directory token, which no command can resolve", () => {
      const prepared = prepareCommandForTest(slashCommandManager, {
        id: "skilly",
        name: "skilly",
        filePath: "/plugins/acme/commands/skilly.md",
        content: "Run node ${WAVE_SKILL_DIR}/x.mjs",
        pluginRoot: "/plugins/acme",
      });

      expect(prepared.content).toContain("${WAVE_SKILL_DIR}");
      expect(prepared.content).toContain("no skill directory");
    });

    it("fills frontmatter-declared names in the body", () => {
      // spec commands/slash-commands.md「命令可以给位置参数起名字」：`arguments`
      // 决定 `$名字` 取第几个参数，与 `$ARGUMENTS`／`$1` 在同一次替换里。
      const prepared = prepareCommandForTest(
        slashCommandManager,
        {
          id: "modernize",
          name: "modernize",
          filePath: "/home/user/.wave/commands/modernize.md",
          content: "system=$system stack=$target_stack all=$ARGUMENTS first=$1",
          config: { arguments: ["system", "target_stack"] },
        },
        "billing legacy-net",
      );

      expect(prepared.content).toBe(
        "system=billing stack=legacy-net all=billing legacy-net first=billing",
      );
    });

    it("should update user message after bash execution in skill command", async () => {
      const skillMetadata = {
        name: "test-skill",
        description: "Test skill",
        userInvocable: true,
        model: "gpt-4",
        allowedTools: ["tool1"],
      };

      vi.mocked(mockSkillManager.prepareSkill).mockResolvedValue({
        content: "Prepared skill content with !`echo hello`!",
        skill: {
          name: "test-skill",
          description: "",
          type: "personal",
          skillPath: "",
          model: "gpt-4",
          allowedTools: ["tool1"],
          content: "",
          frontmatter: { name: "test-skill", description: "" },
          isValid: true,
          errors: [],
        } as Skill,
      });
      vi.mocked(mockSkillManager.executeSkill).mockResolvedValue({
        content: "Final skill content with bash output",
        allowedTools: ["tool1"],
      });

      slashCommandManager.registerSkillCommands([
        skillMetadata,
      ] as SkillMetadata[]);

      const cmd = slashCommandManager.getCommand("test-skill");

      const addUserMessageSpy = vi.spyOn(messageManager, "addUserMessage");

      await cmd?.handler("args");

      expect(mockSkillManager.prepareSkill).toHaveBeenCalled();
      expect(mockSkillManager.executeSkill).toHaveBeenCalled();

      // Verify addUserMessage was called with processed content
      expect(addUserMessageSpy).toHaveBeenCalledWith({
        content: "/test-skill args",
        customCommandContent: "Final skill content with bash output",
      });

      expect(aiManager.sendAIMessage).toHaveBeenCalledWith({
        model: "gpt-4",
        allowedRules: ["tool1"],
      });

      // Verify order
      const prepareSkillOrder = vi.mocked(mockSkillManager.prepareSkill).mock
        .invocationCallOrder[0];
      const executeSkillOrder = vi.mocked(mockSkillManager.executeSkill).mock
        .invocationCallOrder[0];
      const addUserMessageOrder = addUserMessageSpy.mock.invocationCallOrder[0];
      const sendAIMessageOrder = vi.mocked(aiManager.sendAIMessage).mock
        .invocationCallOrder[0];

      expect(prepareSkillOrder).toBeLessThan(executeSkillOrder);
      expect(executeSkillOrder).toBeLessThan(addUserMessageOrder);
      expect(addUserMessageOrder).toBeLessThan(sendAIMessageOrder);
    });
  });

  describe("Forked Skill Execution", () => {
    it("should execute forked skill using SubagentManager", async () => {
      const skillMetadata = {
        name: "fork-skill",
        description: "Forked skill",
        userInvocable: true,
        context: "fork",
        model: "gpt-4",
      };

      vi.mocked(mockSkillManager.prepareSkill).mockResolvedValue({
        content: "Forked skill content",
        skill: {
          name: "fork-skill",
          description: "Forked skill",
          type: "personal",
          skillPath: "",
          context: "fork",
          model: "gpt-4",
          content: "",
          frontmatter: { name: "fork-skill", description: "Forked skill" },
          isValid: true,
          errors: [],
        } as Skill,
      });

      slashCommandManager.registerSkillCommands([
        skillMetadata,
      ] as unknown as SkillMetadata[]);

      const cmd = slashCommandManager.getCommand("fork-skill");

      const addUserMessageSpy = vi.spyOn(messageManager, "addUserMessage");
      const addToolBlockToMessageSpy = vi.spyOn(
        messageManager,
        "addToolBlockToMessage",
      );
      const updateToolBlockSpy = vi.spyOn(messageManager, "updateToolBlock");

      await cmd?.handler("args");

      expect(mockSubagentManager.createInstance).toHaveBeenCalled();
      expect(mockSubagentManager.executeAgent).toHaveBeenCalled();

      // Verify addUserMessage was called with the skill command
      expect(addUserMessageSpy).toHaveBeenCalledWith({
        content: "/fork-skill args",
        customCommandContent: "Forked skill content",
      });
      const messageId = addUserMessageSpy.mock.results[0].value;

      // Verify addToolBlockToMessage was called
      expect(addToolBlockToMessageSpy).toHaveBeenCalledWith(messageId, {
        name: "fork-skill",
        parameters: "Forked skill content",
        stage: "running",
      });

      // Verify updateToolBlock was called with the final result
      expect(updateToolBlockSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          id: expect.any(String),
          messageId,
          result: "Subagent result",
          stage: "end",
          success: true,
        }),
      );

      // Verify that main agent is triggered to process the tool result
      expect(aiManager.sendAIMessage).toHaveBeenCalled();
    });

    it("should set success:true on tool block when forked skill completes", async () => {
      const skillMetadata = {
        name: "fork-skill",
        description: "Forked skill",
        userInvocable: true,
        context: "fork",
      };

      vi.mocked(mockSkillManager.prepareSkill).mockResolvedValue({
        content: "Forked skill content",
        skill: {
          name: "fork-skill",
          description: "Forked skill",
          type: "personal",
          skillPath: "",
          context: "fork",
          content: "",
          frontmatter: { name: "fork-skill", description: "Forked skill" },
          isValid: true,
          errors: [],
        } as Skill,
      });

      slashCommandManager.registerSkillCommands([
        skillMetadata,
      ] as unknown as SkillMetadata[]);

      const cmd = slashCommandManager.getCommand("fork-skill");
      const updateToolBlockSpy = vi.spyOn(messageManager, "updateToolBlock");

      await cmd?.handler();

      expect(updateToolBlockSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          id: expect.any(String),
          result: "Subagent result",
          stage: "end",
          success: true,
        }),
      );
    });

    it("should set success:false on tool block when forked skill errors", async () => {
      const skillMetadata = {
        name: "fork-skill",
        context: "fork",
      };
      slashCommandManager.registerSkillCommands([
        skillMetadata,
      ] as unknown as SkillMetadata[]);

      const cmd = slashCommandManager.getCommand("fork-skill");
      const updateToolBlockSpy = vi.spyOn(messageManager, "updateToolBlock");

      vi.spyOn(mockSubagentManager, "executeAgent").mockRejectedValue(
        new Error("Execution failed"),
      );

      await cmd?.handler();

      expect(updateToolBlockSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          id: expect.any(String),
          stage: "end",
          error: "Execution failed",
        }),
      );
    });

    it("should handle error when no Agent configuration is found", async () => {
      const skillMetadata = {
        name: "fork-skill",
        context: "fork",
      };
      slashCommandManager.registerSkillCommands([
        skillMetadata,
      ] as unknown as SkillMetadata[]);

      const cmd = slashCommandManager.getCommand("fork-skill");
      const addErrorSpy = vi.spyOn(messageManager, "addNoticeBlock");

      // Mock SubagentManager to return empty configurations
      vi.spyOn(mockSubagentManager, "loadConfigurations").mockResolvedValue([]);

      await cmd?.handler();

      // `"turn"`: loading went true → false without the model ever being
      // called, so the host saw a whole turn end in this error.
      expect(addErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Subagent configuration for general-purpose not found",
        ),
        "error",
        "turn",
      );
    });

    it("should handle error during subagent instance creation", async () => {
      const skillMetadata = {
        name: "fork-skill",
        context: "fork",
      };
      slashCommandManager.registerSkillCommands([
        skillMetadata,
      ] as unknown as SkillMetadata[]);

      const cmd = slashCommandManager.getCommand("fork-skill");
      const updateToolBlockSpy = vi.spyOn(messageManager, "updateToolBlock");

      // Mock SubagentManager to fail creation
      vi.spyOn(mockSubagentManager, "createInstance").mockRejectedValue(
        new Error("Creation failed"),
      );

      await cmd?.handler();

      expect(updateToolBlockSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          id: expect.any(String),
          stage: "end",
          success: false,
          error: "Creation failed",
        }),
      );
    });

    it("should handle error during subagent execution", async () => {
      const skillMetadata = {
        name: "fork-skill",
        context: "fork",
      };
      slashCommandManager.registerSkillCommands([
        skillMetadata,
      ] as unknown as SkillMetadata[]);

      const cmd = slashCommandManager.getCommand("fork-skill");
      const updateToolBlockSpy = vi.spyOn(messageManager, "updateToolBlock");

      // Mock SubagentManager to fail execution
      vi.spyOn(mockSubagentManager, "executeAgent").mockRejectedValue(
        new Error("Execution failed"),
      );

      await cmd?.handler();

      expect(updateToolBlockSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          id: expect.any(String),
          stage: "end",
          success: false,
          error: "Execution failed",
        }),
      );
    });

    it("should handle aborting forked skill execution", async () => {
      const skillMetadata = {
        name: "fork-skill",
        context: "fork",
      };
      slashCommandManager.registerSkillCommands([
        skillMetadata,
      ] as unknown as SkillMetadata[]);

      const cmd = slashCommandManager.getCommand("fork-skill");

      // Mock SubagentManager to wait
      let resolveExecute!: (value: string) => void;
      const executePromise = new Promise<string>((resolve) => {
        resolveExecute = resolve;
      });
      vi.mocked(mockSubagentManager.executeAgent).mockReturnValue(
        executePromise,
      );

      const handlerPromise = cmd?.handler();

      // Abort the command
      slashCommandManager.abortCurrentCommand();

      resolveExecute("Finished anyway");
      await handlerPromise;

      expect(mockSubagentManager.cleanupInstance).toHaveBeenCalled();
    });

    it("should include args in content field for custom command execution", async () => {
      // Register a custom command
      const customCommand = {
        id: "test-args",
        name: "test-args",
        content: "Test content",
      };

      slashCommandManager.registerPluginCommands("test", [
        customCommand,
      ] as CustomSlashCommand[]);

      const cmd = slashCommandManager.getCommand("test:test-args");
      await cmd?.handler("arg1 arg2");

      const messages = messageManager.getMessages();
      const lastMessage = messages[messages.length - 1];
      const textBlock = lastMessage.blocks[0] as TextBlock;
      expect(textBlock.content).toBe("/test:test-args arg1 arg2");
    });

    it("should set isLoading to false after forked skill completes before calling sendAIMessage", async () => {
      // Forked slash commands need to reset isLoading before calling sendAIMessage
      // because sendAIMessage() has an early return guard when isLoading is true
      const skillMetadata = {
        name: "fork-skill",
        description: "Forked skill",
        userInvocable: true,
        context: "fork",
      };

      vi.mocked(mockSkillManager.prepareSkill).mockResolvedValue({
        content: "Forked skill content",
        skill: {
          name: "fork-skill",
          description: "Forked skill",
          type: "personal",
          skillPath: "",
          context: "fork",
          content: "",
          frontmatter: { name: "fork-skill", description: "Forked skill" },
          isValid: true,
          errors: [],
        } as Skill,
      });

      slashCommandManager.registerSkillCommands([
        skillMetadata,
      ] as unknown as SkillMetadata[]);

      const cmd = slashCommandManager.getCommand("fork-skill");
      await cmd?.handler();

      // Verify setIsLoading was called with true
      const setIsLoadingCalls = vi.mocked(aiManager.setIsLoading).mock.calls;
      expect(setIsLoadingCalls).toContainEqual([true]);

      // Verify sendAIMessage was called (no early return due to isLoading guard)
      expect(aiManager.sendAIMessage).toHaveBeenCalled();
    });
  });

  describe("Subtask Command", () => {
    /**
     * 派发卡与 `!cmd` / 手动 fork 技能同一种形态（spec
     * `multi-agent/subtask-command.md` 场景 9）：user 消息挂一个到手就收尾的
     * 工具块，不再是 notice + isMeta 双载体。
     */
    it("leaves a finished Agent tool block on a user message", async () => {
      messageManager.addUserMessage({ content: "先聊两句，再派活" });
      vi.mocked(mockSubagentManager.executeAgent).mockResolvedValueOnce(
        "task-1234",
      );

      const addUserMessageSpy = vi.spyOn(messageManager, "addUserMessage");
      const addToolBlockSpy = vi.spyOn(messageManager, "addToolBlockToMessage");
      const updateToolBlockSpy = vi.spyOn(messageManager, "updateToolBlock");
      const addNoticeSpy = vi.spyOn(messageManager, "addNoticeBlock");

      await slashCommandManager.getCommand("subtask")?.handler("改掉那个接口");

      expect(addUserMessageSpy).toHaveBeenCalledWith({
        content: "/subtask 改掉那个接口",
      });
      const messageId = addUserMessageSpy.mock.results[0].value;

      expect(addToolBlockSpy).toHaveBeenCalledWith(messageId, {
        name: "Agent",
        parameters: "改掉那个接口",
        stage: "running",
      });

      // 到手即收尾：没有 running 期可看，卡片不会被当成进行中的工具调用；
      // 后台任务 id 挂在块上，卡与后台任务面板里的同一条任务对得上。
      expect(updateToolBlockSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          messageId,
          stage: "end",
          success: true,
          backgroundTaskId: "task-1234",
          result: expect.stringContaining("子任务已派到后台：改掉那个接口"),
        }),
      );

      // 单一载体：既不再另开 notice，也不再写 isMeta 用户消息。
      expect(addNoticeSpy).not.toHaveBeenCalled();
      expect(
        messageManager.getMessages().some((message) => message.isMeta === true),
      ).toBe(false);

      // 派发不是本轮的 tool result —— 不能把主对话拉进一轮模型回复。
      expect(aiManager.sendAIMessage).not.toHaveBeenCalled();
    });

    it("carries the receipt into the model's context as stdout text", async () => {
      messageManager.addUserMessage({ content: "先聊两句" });

      await slashCommandManager.getCommand("subtask")?.handler("跑个长任务");

      const toolBlock = messageManager
        .getMessages()
        .flatMap((message) => message.blocks)
        .find((block) => block.type === "tool");
      if (toolBlock?.type !== "tool") {
        throw new Error("subtask left no tool block");
      }
      // 末句是给模型的许可证：不问它就重做一遍是这条命令最常见的误用。
      expect(toolBlock.result).toContain("不要重复做这件事");
    });

    it("keeps an empty session unforkable and shows no card when dispatch fails", async () => {
      messageManager.addUserMessage({ content: "先聊两句" });
      vi.mocked(mockSubagentManager.createInstance).mockRejectedValueOnce(
        new Error("no such subagent"),
      );

      const addToolBlockSpy = vi.spyOn(messageManager, "addToolBlockToMessage");
      const addNoticeSpy = vi.spyOn(messageManager, "addNoticeBlock");

      await slashCommandManager.getCommand("subtask")?.handler("派不出去");

      expect(addToolBlockSpy).not.toHaveBeenCalled();
      expect(addNoticeSpy).toHaveBeenCalledWith(
        expect.stringContaining("Failed to start the subtask"),
        "error",
      );
    });

    it("allows a second dispatch after the first one succeeded", async () => {
      messageManager.addUserMessage({ content: "先聊两句" });
      const command = slashCommandManager.getCommand("subtask");

      await command?.handler("第一件事");
      const addNoticeSpy = vi.spyOn(messageManager, "addNoticeBlock");
      await command?.handler("第二件事");

      expect(addNoticeSpy).not.toHaveBeenCalled();
      expect(mockSubagentManager.executeAgent).toHaveBeenCalledTimes(2);
    });
  });

  describe("registerModCommand（mod 注册的命令）", () => {
    /** spec「注册命令」：注册只给菜单元数据，逻辑在 `command.run` 钩子里。 */
    const modCommand = (
      overrides: Partial<
        Parameters<SlashCommandManager["registerModCommand"]>[0]
      > = {},
    ) => ({
      name: "standup",
      description: "站会摘要",
      plugin: "todo",
      run: vi.fn(async () => ({ text: "总结今天的提交" })),
      ...overrides,
    });

    it("注册成裸名字的命令，来源标成插件", () => {
      expect(slashCommandManager.registerModCommand(modCommand())).toEqual({
        ok: true,
      });
      expect(slashCommandManager.hasCommand("standup")).toBe(true);
      expect(slashCommandManager.isModCommand("standup")).toBe(true);
      expect(slashCommandManager.listCommandsForMods()).toContainEqual({
        name: "standup",
        description: "站会摘要",
        source: "plugin",
        plugin: "todo",
      });
    });

    it("重名即拒，三种原因分别说清楚", () => {
      slashCommandManager.registerModCommand(modCommand());

      // 同一个插件的另一个 mod。
      expect(
        slashCommandManager.registerModCommand(modCommand({ plugin: "todo" })),
      ).toMatchObject({
        ok: false,
        reason: expect.stringContaining("本插件的另一个 mod"),
      });

      // 别的插件先占了。
      expect(
        slashCommandManager.registerModCommand(modCommand({ plugin: "other" })),
      ).toMatchObject({
        ok: false,
        reason: expect.stringContaining("插件 todo 已经注册了 /standup"),
      });

      // 撞内置 / 技能 / 自定义 / 插件 markdown 命令。
      slashCommandManager.registerCommand({
        id: "taken",
        name: "taken",
        description: "别人先占了",
        handler: vi.fn(),
      });
      expect(
        slashCommandManager.registerModCommand(
          modCommand({ name: "taken", plugin: "other" }),
        ),
      ).toMatchObject({
        ok: false,
        reason: expect.stringContaining("已经被占用"),
      });
    });

    it("执行时把钩子答的文字当用户消息送进主对话", async () => {
      const run = vi.fn(async (args: string) => ({
        text: `总结 ${args} 的提交`,
      }));
      slashCommandManager.registerModCommand(modCommand({ run }));

      await slashCommandManager.executeCommand("standup", "周一");

      expect(run).toHaveBeenCalledWith("周一");
      const messages = messageManager.getMessages();
      const textBlock = messages[messages.length - 1].blocks[0] as TextBlock;
      expect(textBlock.customCommandContent).toBe("总结 周一 的提交");
      expect(aiManager.sendAIMessage).toHaveBeenCalledTimes(1);
    });

    it("没人回答时给一条错误提示，不把空消息发出去", async () => {
      slashCommandManager.registerModCommand(
        modCommand({ run: vi.fn(async () => undefined) }),
      );

      await slashCommandManager.executeCommand("standup", "");

      const messages = messageManager.getMessages();
      const notice = messages[messages.length - 1].blocks[0] as NoticeBlock;
      expect(notice.level).toBe("error");
      expect(notice.content).toContain("没有任何 command.run 钩子回答它");
      expect(notice.content).toContain(`{ command: "/standup" }`);
      expect(aiManager.sendAIMessage).not.toHaveBeenCalled();
    });

    it("返回 `{}` 是本地动作：什么都不发，也不报「没人回答」", async () => {
      // spec「注册命令」：`/diff` 那种「只开面板、不进对话」的命令就是这一档，
      // 与 Claude Code 同形 —— 它不是「钩子没答」，不该长出错误提示。
      const before = messageManager.getMessages().length;
      slashCommandManager.registerModCommand(
        modCommand({ run: vi.fn(async () => ({})) }),
      );

      await slashCommandManager.executeCommand("standup", "");

      expect(messageManager.getMessages()).toHaveLength(before);
      expect(aiManager.sendAIMessage).not.toHaveBeenCalled();
    });

    it("撤销之后命令消失，非 mod 命令不会被误删", () => {
      slashCommandManager.registerCommand({
        id: "mine",
        name: "mine",
        description: "宿主自己的命令",
        handler: vi.fn(),
      });
      slashCommandManager.registerModCommand(modCommand());

      slashCommandManager.unregisterModCommand("standup");
      expect(slashCommandManager.hasCommand("standup")).toBe(false);
      expect(slashCommandManager.isModCommand("standup")).toBe(false);
      expect(
        slashCommandManager
          .listCommandsForMods()
          .some((r) => r.name === "standup"),
      ).toBe(false);

      // 不是 mod 注册的名字：撤销是空操作，命令还在。
      slashCommandManager.unregisterModCommand("mine");
      expect(slashCommandManager.hasCommand("mine")).toBe(true);
    });
  });
});

/**
 * `prepareCommand` is private: what these cases are about is how one command
 * invocation resolves its placeholders, not the manager's public surface.
 */
function prepareCommandForTest(
  manager: SlashCommandManager,
  command: CustomSlashCommand,
  args?: string,
): { content: string; config?: { allowedTools?: string[] } } {
  return (
    manager as unknown as {
      prepareCommand: (
        command: CustomSlashCommand,
        args?: string,
      ) => {
        content: string;
        config?: { allowedTools?: string[] };
      };
    }
  ).prepareCommand(command, args);
}
