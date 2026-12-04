/**
 * 用户偏好读写（三端设置页保存路径的唯一实现）：
 * - 落点 = 用户级 `~/.wave/settings.json`，K↔`env.WAVE_CONTEXT_WINDOW` 换算只在此处
 * - 写入是读-改-写：只覆盖偏好键，其余顶层键与 `env` 其它键原样保留
 * - 文件缺失/损坏只影响回读（返回空对象），但**绝不覆盖**用户文件（写入报错）
 *
 * 见 docs/specs/core/agent-config.md「设置实时重载」场景 4/7 与「IDE 插件配置
 * 入口」场景 3/6。
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("fs", () => ({
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
  mkdirSync: vi.fn(),
}));

vi.mock("../../src/utils/atomicWrite.js", () => ({
  atomicWriteFile: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../src/utils/configPaths.js", () => ({
  getUserConfigPaths: vi.fn(() => ["/mock/home/.wave/settings.json"]),
}));

import { existsSync, mkdirSync, readFileSync } from "fs";
import { atomicWriteFile } from "../../src/utils/atomicWrite.js";
import {
  COMPACT_TRANSCRIPT_ENV_VAR,
  CONTEXT_WINDOW_ENV_KEY,
  contextLengthToContextWindow,
  contextWindowToContextLength,
  readUserPreferenceSettings,
  isCompactTranscriptEnabled,
  readUserPreferenceView,
  updateUserPreferenceSettings,
  userSettingsFilePath,
} from "../../src/utils/userSettings.js";

const FILE = "/mock/home/.wave/settings.json";
const mockExists = vi.mocked(existsSync);
const mockRead = vi.mocked(readFileSync);
const mockMkdir = vi.mocked(mkdirSync);
const mockWrite = vi.mocked(atomicWriteFile);

/** 让回读看到的是一份既有的 settings.json 内容。 */
function seedFile(content: unknown): void {
  mockExists.mockReturnValue(true);
  mockRead.mockReturnValue(
    typeof content === "string" ? content : JSON.stringify(content),
  );
}

/** 取写入落盘的内容（`atomicWriteFile(filePath, content)`）。 */
function writtenJson(): Record<string, unknown> {
  expect(mockWrite).toHaveBeenCalledTimes(1);
  const [filePath, content] = mockWrite.mock.calls[0];
  expect(filePath).toBe(FILE);
  return JSON.parse(content as string) as Record<string, unknown>;
}

describe("userSettings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("路径与换算", () => {
    it("用户偏好文件的落点是用户级 settings.json", () => {
      expect(userSettingsFilePath()).toBe(FILE);
    });

    it("K 值 ↔ env.WAVE_CONTEXT_WINDOW 是同一套换算（K×1000）", () => {
      expect(contextLengthToContextWindow(200)).toBe(200000);
      expect(contextLengthToContextWindow(16.4)).toBe(16400);
      expect(contextWindowToContextLength("200000")).toBe(200);
      expect(contextWindowToContextLength("128000")).toBe(128);
    });

    it("无意义/缺失的 token 值回读为 undefined（不编造上下文长度）", () => {
      expect(contextWindowToContextLength(undefined)).toBeUndefined();
      expect(contextWindowToContextLength("")).toBeUndefined();
      expect(contextWindowToContextLength("abc")).toBeUndefined();
      expect(contextWindowToContextLength("0")).toBeUndefined();
      expect(contextWindowToContextLength("-1000")).toBeUndefined();
    });
  });

  describe("读取", () => {
    it("文件不存在 → 空对象（首次保存前的初始值）", () => {
      mockExists.mockReturnValue(false);
      expect(readUserPreferenceSettings(FILE)).toEqual({});
      expect(mockRead).not.toHaveBeenCalled();
    });

    it("读回偏好键，上下文长度按 K 展示", () => {
      seedFile({
        model: "m1",
        language: "English",
        autoMemoryEnabled: false,
        autoMemoryFrequency: 7,
        env: {
          WAVE_CONTEXT_WINDOW: "128000",
          OTHER: "keep",
        },
      });

      expect(readUserPreferenceSettings(FILE)).toEqual({
        language: "English",
        contextLength: 128,
        autoMemoryEnabled: false,
        autoMemoryFrequency: 7,
      });
    });

    it("env.WAVE_SERVER_URL 不进入用户偏好（设置页不提供该入口）", () => {
      seedFile({
        env: {
          WAVE_CONTEXT_WINDOW: "128000",
          WAVE_SERVER_URL: "https://example.test",
        },
      });
      expect(readUserPreferenceSettings(FILE)).toEqual({ contextLength: 128 });
    });

    it("损坏的 JSON → 空对象（读失败不阻塞设置页渲染）", () => {
      seedFile("{ this is not json");
      expect(readUserPreferenceSettings(FILE)).toEqual({});
    });

    it("顶层不是对象 → 空对象", () => {
      seedFile([1, 2, 3]);
      expect(readUserPreferenceSettings(FILE)).toEqual({});
    });

    it("env 被手写成非对象时不炸（按无值处理）", () => {
      seedFile({ env: "oops", language: "Chinese" });
      expect(readUserPreferenceSettings(FILE)).toEqual({ language: "Chinese" });
    });
  });

  /**
   * `readUserPreferenceView` = 设置页 `getUserSettings` 回包的形状来源：用户级文件
   * 只是**落点**，生效值可能来自更高层（Remote 组织下发 > 用户文件 > 机器环境变量）。
   * 见 spec core/agent-config.md 场景 8 与边界说明「用户偏好的层与来源」。
   */
  describe("生效值与来源层", () => {
    it("Remote 顶层键盖过用户文件（mergeRemoteSettings：标量远程赢）", () => {
      seedFile({ language: "Chinese" });
      expect(readUserPreferenceView({ language: "English" }, FILE, {})).toEqual(
        {
          values: { language: "English" },
          sources: {
            completionModel: "default",
            completionEnabled: "default",
            nextEditEnabled: "default",
            enableKnowledgeBase: "default",
            enableReplCoreTools: "default",
            viewMode: "default",
            prefersReducedMotion: "default",
            language: "remote",
            contextLength: "default",
            autoMemoryEnabled: "default",
            autoMemoryFrequency: "default",
          },
        },
      );
    });

    it("没有任何层提供时：偏好键都缺失 + source 全为 default（设置页显示「未设置」）", () => {
      mockExists.mockReturnValue(false);
      expect(readUserPreferenceView(null, FILE, {})).toEqual({
        // 值语义与「只读用户文件」完全一致：没有提供者就不编造值（开关的默认
        // 「开」由设置页按 SDK 默认展示，不靠回包补一个 true）。
        values: {},
        sources: {
          completionModel: "default",
          completionEnabled: "default",
          nextEditEnabled: "default",
          enableKnowledgeBase: "default",
          enableReplCoreTools: "default",
          viewMode: "default",
          prefersReducedMotion: "default",
          language: "default",
          contextLength: "default",
          autoMemoryEnabled: "default",
          autoMemoryFrequency: "default",
        },
      });
    });

    it("用户文件键的归因是 user", () => {
      seedFile({
        language: "Chinese",
        autoMemoryEnabled: false,
        autoMemoryFrequency: 3,
        env: { WAVE_CONTEXT_WINDOW: "128000" },
      });
      expect(readUserPreferenceView(null, FILE, {})).toEqual({
        values: {
          language: "Chinese",
          contextLength: 128,
          autoMemoryEnabled: false,
          autoMemoryFrequency: 3,
        },
        sources: {
          completionModel: "default",
          completionEnabled: "default",
          nextEditEnabled: "default",
          enableKnowledgeBase: "default",
          enableReplCoreTools: "default",
          viewMode: "default",
          prefersReducedMotion: "default",
          language: "user",
          contextLength: "user",
          autoMemoryEnabled: "user",
          autoMemoryFrequency: "user",
        },
      });
    });

    it("上下文长度的归因层 = env.WAVE_CONTEXT_WINDOW 所在的层（remote > user > 机器 env）", () => {
      seedFile({ env: { WAVE_CONTEXT_WINDOW: "128000" } });
      const remoteEnv = { env: { WAVE_CONTEXT_WINDOW: "256000" } };
      expect(readUserPreferenceView(remoteEnv, FILE, {})).toEqual({
        values: { contextLength: 256 },
        sources: {
          completionModel: "default",
          completionEnabled: "default",
          nextEditEnabled: "default",
          enableKnowledgeBase: "default",
          enableReplCoreTools: "default",
          viewMode: "default",
          prefersReducedMotion: "default",
          language: "default",
          contextLength: "remote",
          autoMemoryEnabled: "default",
          autoMemoryFrequency: "default",
        },
      });
      expect(
        readUserPreferenceView(null, FILE, { WAVE_CONTEXT_WINDOW: "64000" }),
      ).toEqual({
        values: { contextLength: 128 },
        sources: {
          completionModel: "default",
          completionEnabled: "default",
          nextEditEnabled: "default",
          enableKnowledgeBase: "default",
          enableReplCoreTools: "default",
          viewMode: "default",
          prefersReducedMotion: "default",
          language: "default",
          contextLength: "user",
          autoMemoryEnabled: "default",
          autoMemoryFrequency: "default",
        },
      });
      mockExists.mockReturnValue(false);
      expect(
        readUserPreferenceView(null, FILE, { WAVE_CONTEXT_WINDOW: "64000" }),
      ).toEqual({
        values: { contextLength: 64 },
        sources: {
          completionModel: "default",
          completionEnabled: "default",
          nextEditEnabled: "default",
          enableKnowledgeBase: "default",
          enableReplCoreTools: "default",
          viewMode: "default",
          prefersReducedMotion: "default",
          language: "default",
          contextLength: "env",
          autoMemoryEnabled: "default",
          autoMemoryFrequency: "default",
        },
      });
    });

    it("自动记忆开关的两条 Remote 路径都归因 remote（顶层标量 + env.WAVE_DISABLE_AUTO_MEMORY）", () => {
      seedFile({ autoMemoryEnabled: true });
      expect(
        readUserPreferenceView({ autoMemoryEnabled: false }, FILE, {}),
      ).toEqual({
        values: { autoMemoryEnabled: false },
        sources: {
          completionModel: "default",
          completionEnabled: "default",
          nextEditEnabled: "default",
          enableKnowledgeBase: "default",
          enableReplCoreTools: "default",
          viewMode: "default",
          prefersReducedMotion: "default",
          language: "default",
          contextLength: "default",
          autoMemoryEnabled: "remote",
          autoMemoryFrequency: "default",
        },
      });

      // 用户文件没有该顶层键时，Remote 的 env 路径才轮到
      seedFile({});
      expect(
        readUserPreferenceView(
          { env: { WAVE_DISABLE_AUTO_MEMORY: "1" } },
          FILE,
          {},
        ),
      ).toEqual({
        values: { autoMemoryEnabled: false },
        sources: {
          completionModel: "default",
          completionEnabled: "default",
          nextEditEnabled: "default",
          enableKnowledgeBase: "default",
          enableReplCoreTools: "default",
          viewMode: "default",
          prefersReducedMotion: "default",
          language: "default",
          contextLength: "default",
          autoMemoryEnabled: "remote",
          autoMemoryFrequency: "default",
        },
      });
    });

    it("顶层标量整层优先于 env（用户文件顶层键 > Remote 的 env 键）", () => {
      seedFile({ autoMemoryEnabled: true, autoMemoryFrequency: 3 });
      expect(
        readUserPreferenceView(
          {
            env: {
              WAVE_DISABLE_AUTO_MEMORY: "1",
              WAVE_AUTO_MEMORY_FREQUENCY: "9",
            },
          },
          FILE,
          {},
        ),
      ).toEqual({
        values: { autoMemoryEnabled: true, autoMemoryFrequency: 3 },
        sources: {
          completionModel: "default",
          completionEnabled: "default",
          nextEditEnabled: "default",
          enableKnowledgeBase: "default",
          enableReplCoreTools: "default",
          viewMode: "default",
          prefersReducedMotion: "default",
          language: "default",
          contextLength: "default",
          autoMemoryEnabled: "user",
          autoMemoryFrequency: "user",
        },
      });
    });

    it("开关的机器 env 层与用户文件 env 层各自归因（user > env）", () => {
      seedFile({ env: { WAVE_DISABLE_AUTO_MEMORY: "true" } });
      expect(
        readUserPreferenceView(null, FILE, {
          WAVE_DISABLE_AUTO_MEMORY: "true",
        }),
      ).toEqual({
        values: { autoMemoryEnabled: false },
        sources: {
          completionModel: "default",
          completionEnabled: "default",
          nextEditEnabled: "default",
          enableKnowledgeBase: "default",
          enableReplCoreTools: "default",
          viewMode: "default",
          prefersReducedMotion: "default",
          language: "default",
          contextLength: "default",
          autoMemoryEnabled: "user",
          autoMemoryFrequency: "default",
        },
      });
      mockExists.mockReturnValue(false);
      expect(
        readUserPreferenceView(null, FILE, {
          WAVE_DISABLE_AUTO_MEMORY: "true",
        }),
      ).toEqual({
        values: { autoMemoryEnabled: false },
        sources: {
          completionModel: "default",
          completionEnabled: "default",
          nextEditEnabled: "default",
          enableKnowledgeBase: "default",
          enableReplCoreTools: "default",
          viewMode: "default",
          prefersReducedMotion: "default",
          language: "default",
          contextLength: "default",
          autoMemoryEnabled: "env",
          autoMemoryFrequency: "default",
        },
      });
      expect(
        readUserPreferenceView(null, FILE, { WAVE_DISABLE_AUTO_MEMORY: "no" }),
      ).toEqual({
        values: {},
        sources: {
          completionModel: "default",
          completionEnabled: "default",
          nextEditEnabled: "default",
          enableKnowledgeBase: "default",
          enableReplCoreTools: "default",
          viewMode: "default",
          prefersReducedMotion: "default",
          language: "default",
          contextLength: "default",
          autoMemoryEnabled: "default",
          autoMemoryFrequency: "default",
        },
      });
    });

    it("轮次频率的四层归因与开关同构（含 remote env 路径）", () => {
      seedFile({ autoMemoryFrequency: 5 });
      expect(
        readUserPreferenceView({ autoMemoryFrequency: 9 }, FILE, {}),
      ).toEqual({
        values: { autoMemoryFrequency: 9 },
        sources: {
          completionModel: "default",
          completionEnabled: "default",
          nextEditEnabled: "default",
          enableKnowledgeBase: "default",
          enableReplCoreTools: "default",
          viewMode: "default",
          prefersReducedMotion: "default",
          language: "default",
          contextLength: "default",
          autoMemoryEnabled: "default",
          autoMemoryFrequency: "remote",
        },
      });
      // 用户文件没有该顶层键时才轮到 Remote 的 env 路径（非正数的机器 env 被忽略）
      seedFile({});
      expect(
        readUserPreferenceView(
          { env: { WAVE_AUTO_MEMORY_FREQUENCY: "12" } },
          FILE,
          { WAVE_AUTO_MEMORY_FREQUENCY: "0" },
        ),
      ).toEqual({
        values: { autoMemoryFrequency: 12 },
        sources: {
          completionModel: "default",
          completionEnabled: "default",
          nextEditEnabled: "default",
          enableKnowledgeBase: "default",
          enableReplCoreTools: "default",
          viewMode: "default",
          prefersReducedMotion: "default",
          language: "default",
          contextLength: "default",
          autoMemoryEnabled: "default",
          autoMemoryFrequency: "remote",
        },
      });
      expect(
        readUserPreferenceView(null, FILE, { WAVE_AUTO_MEMORY_FREQUENCY: "4" }),
      ).toEqual({
        values: { autoMemoryFrequency: 4 },
        sources: {
          completionModel: "default",
          completionEnabled: "default",
          nextEditEnabled: "default",
          enableKnowledgeBase: "default",
          enableReplCoreTools: "default",
          viewMode: "default",
          prefersReducedMotion: "default",
          language: "default",
          contextLength: "default",
          autoMemoryEnabled: "default",
          autoMemoryFrequency: "env",
        },
      });
    });

    it("文件损坏时只丢用户层，更高/更低层照常生效", () => {
      seedFile("{ broken");
      expect(
        readUserPreferenceView({ language: "English" }, FILE, {
          WAVE_CONTEXT_WINDOW: "64000",
        }),
      ).toEqual({
        values: {
          language: "English",
          contextLength: 64,
        },
        sources: {
          completionModel: "default",
          completionEnabled: "default",
          nextEditEnabled: "default",
          enableKnowledgeBase: "default",
          enableReplCoreTools: "default",
          viewMode: "default",
          prefersReducedMotion: "default",
          language: "remote",
          contextLength: "env",
          autoMemoryEnabled: "default",
          autoMemoryFrequency: "default",
        },
      });
    });
  });

  describe("写入（读-改-写）", () => {
    it("只落用户偏好键，其余顶层键与 env 其它键原样保留", async () => {
      seedFile({
        permissions: { allow: ["Bash(ls:*)"], defaultMode: "acceptEdits" },
        env: { EXISTING: "1" },
        language: "Chinese",
      });

      const result = await updateUserPreferenceSettings(
        { language: "English", contextLength: 200 },
        FILE,
      );

      expect(writtenJson()).toEqual({
        permissions: { allow: ["Bash(ls:*)"], defaultMode: "acceptEdits" },
        env: { EXISTING: "1", [CONTEXT_WINDOW_ENV_KEY]: "200000" },
        language: "English",
      });
      // 回读值即写入后的完整偏好（保存回执直接用这份刷新展示）
      expect(result).toEqual({ language: "English", contextLength: 200 });
    });

    it("自动记忆开关与轮次落顶层键", async () => {
      seedFile({});
      const result = await updateUserPreferenceSettings(
        { autoMemoryEnabled: false, autoMemoryFrequency: 12 },
        FILE,
      );

      expect(writtenJson()).toEqual({
        autoMemoryEnabled: false,
        autoMemoryFrequency: 12,
      });
      expect(result).toEqual({
        autoMemoryEnabled: false,
        autoMemoryFrequency: 12,
      });
    });

    it("未提供的键保持文件现值（部分更新不丢另一端设置）", async () => {
      seedFile({
        language: "English",
        autoMemoryEnabled: false,
        autoMemoryFrequency: 5,
      });

      const result = await updateUserPreferenceSettings(
        { contextLength: 64 },
        FILE,
      );

      expect(writtenJson()).toMatchObject({
        language: "English",
        autoMemoryEnabled: false,
        autoMemoryFrequency: 5,
      });
      expect(result).toEqual({
        language: "English",
        autoMemoryEnabled: false,
        autoMemoryFrequency: 5,
        contextLength: 64,
      });
    });

    it("空 patch 只回读、不落盘（无差异保存不写文件）", async () => {
      seedFile({ language: "English" });

      const result = await updateUserPreferenceSettings({}, FILE);

      expect(result).toEqual({ language: "English" });
      expect(mockWrite).not.toHaveBeenCalled();
    });

    it("非有限数（NaN/Infinity）不作为上下文长度/轮次落盘", async () => {
      seedFile({ language: "Chinese", env: { KEEP: "1" } });

      await updateUserPreferenceSettings(
        { contextLength: Number.NaN, autoMemoryFrequency: Infinity },
        FILE,
      );

      expect(writtenJson()).toEqual({
        language: "Chinese",
        env: { KEEP: "1" },
      });
    });

    it("文件损坏时写入报错且不覆盖用户文件", async () => {
      seedFile("{ broken");

      await expect(
        updateUserPreferenceSettings({ language: "English" }, FILE),
      ).rejects.toThrow(/JSON/);
      expect(mockWrite).not.toHaveBeenCalled();
    });

    it("首次保存会建父目录（~/.wave 可能尚不存在）", async () => {
      mockExists.mockReturnValue(false);

      await updateUserPreferenceSettings({ language: "English" }, FILE);

      expect(mockMkdir).toHaveBeenCalledWith("/mock/home/.wave", {
        recursive: true,
      });
      expect(writtenJson()).toEqual({ language: "English" });
    });
  });

  /**
   * 补全模型 / 开关（spec ui/code-completion 故事 4/5）：落 settings.json 顶层键，
   * 与其余用户偏好共用同一份真源与同一套「省略键 = 不改该键」语义。
   */
  describe("补全偏好", () => {
    it("读回补全模型与开关（顶层键）", () => {
      seedFile({ completionModel: "completion-x", completionEnabled: false });

      expect(readUserPreferenceSettings(FILE)).toEqual({
        completionModel: "completion-x",
        completionEnabled: false,
      });
    });

    it("空串/纯空白的补全模型视作未设置（不编造模型名）", () => {
      seedFile({ completionModel: "   " });

      expect(readUserPreferenceSettings(FILE)).toEqual({});
    });

    it("生效视图：用户文件提供时来源是 user", () => {
      seedFile({ completionModel: "completion-x", completionEnabled: false });
      const view = readUserPreferenceView(null, FILE, {});

      expect(view.values).toEqual({
        completionModel: "completion-x",
        completionEnabled: false,
      });
      expect(view.sources.completionModel).toBe("user");
      expect(view.sources.completionEnabled).toBe("user");
    });

    it("生效视图：completionModel 的 env 落点是 WAVE_COMPLETION_MODEL，用户文件优先", () => {
      const env = { WAVE_COMPLETION_MODEL: "env-x" };

      mockExists.mockReturnValue(false);
      const fromEnv = readUserPreferenceView(null, FILE, env);
      expect(fromEnv.values.completionModel).toBe("env-x");
      expect(fromEnv.sources.completionModel).toBe("env");

      seedFile({ completionModel: "completion-x" });
      const fromFile = readUserPreferenceView(null, FILE, env);
      expect(fromFile.values.completionModel).toBe("completion-x");
      expect(fromFile.sources.completionModel).toBe("user");
    });

    it("远端下发的补全键不进生效视图（mergeRemoteSettings 尚未接管该键）", () => {
      mockExists.mockReturnValue(false);
      const view = readUserPreferenceView(
        { completionModel: "remote-x", completionEnabled: false },
        FILE,
        {},
      );

      // 归因必须与解析链一致：远端下发的这两个键到不了 resolveModelConfig，
      // 若在这里标成 remote，设置页会把一个并未生效的值当成生效值展示。
      expect(view.values).toEqual({});
      expect(view.sources.completionModel).toBe("default");
      expect(view.sources.completionEnabled).toBe("default");
    });

    it("写入落顶层键，且与其余偏好、env 块共存", async () => {
      seedFile({ language: "Chinese", env: { KEEP: "1" } });

      const result = await updateUserPreferenceSettings(
        { completionModel: "completion-x", completionEnabled: false },
        FILE,
      );

      expect(writtenJson()).toEqual({
        language: "Chinese",
        env: { KEEP: "1" },
        completionModel: "completion-x",
        completionEnabled: false,
      });
      expect(result).toEqual({
        language: "Chinese",
        completionModel: "completion-x",
        completionEnabled: false,
      });
    });

    it("显式打开补全开关也是一次真实改动（默认开不等于不写）", async () => {
      seedFile({});

      await updateUserPreferenceSettings({ completionEnabled: true }, FILE);

      expect(writtenJson()).toEqual({ completionEnabled: true });
    });

    it("空串补全模型不落盘（省略键 = 不改该键）", async () => {
      seedFile({ language: "Chinese" });

      await updateUserPreferenceSettings({ completionModel: "  " }, FILE);

      // 空载荷 = 无差异保存：只回读、不落盘（否则会把「清空下拉」翻译成
      // 写一个空模型名）。
      expect(mockWrite).not.toHaveBeenCalled();
    });
  });

  describe("企业知识库开关（顶层 enableKnowledgeBase）", () => {
    it("回读顶层键；非布尔值按未设置处理（不把写坏的配置读成「开」）", () => {
      seedFile({ enableKnowledgeBase: true });
      expect(readUserPreferenceSettings(FILE).enableKnowledgeBase).toBe(true);

      seedFile({ enableKnowledgeBase: "true" });
      expect(readUserPreferenceSettings(FILE).enableKnowledgeBase).toBe(
        undefined,
      );
    });

    it("归因与 isKnowledgeBaseEnabled 一致：Remote 顶层键赢用户文件", () => {
      seedFile({ enableKnowledgeBase: false });

      const view = readUserPreferenceView(
        { enableKnowledgeBase: true },
        FILE,
        {},
      );

      expect(view.values.enableKnowledgeBase).toBe(true);
      expect(view.sources.enableKnowledgeBase).toBe("remote");
    });

    it("用户文件提供时来源是 user", () => {
      seedFile({ enableKnowledgeBase: true });

      const view = readUserPreferenceView(null, FILE, {});

      expect(view.values.enableKnowledgeBase).toBe(true);
      expect(view.sources.enableKnowledgeBase).toBe("user");
    });

    it("写在顶层，与其余偏好键和 env 块共存", async () => {
      seedFile({ language: "Chinese", env: { KEEP: "1" } });

      const result = await updateUserPreferenceSettings(
        { enableKnowledgeBase: true },
        FILE,
      );

      expect(writtenJson()).toEqual({
        language: "Chinese",
        env: { KEEP: "1" },
        enableKnowledgeBase: true,
      });
      expect(result.enableKnowledgeBase).toBe(true);
    });

    it("显式关闭写入 false（不删键：载荷没有删键语义）", async () => {
      seedFile({ enableKnowledgeBase: true });

      await updateUserPreferenceSettings({ enableKnowledgeBase: false }, FILE);

      expect(writtenJson()).toEqual({ enableKnowledgeBase: false });
    });
  });

  describe("核心工具收进 REPL（Code Mode）（顶层 enableReplCoreTools）", () => {
    it("回读顶层键；非布尔值按未设置处理（不把写坏的配置读成「开」）", () => {
      seedFile({ enableReplCoreTools: true });
      expect(readUserPreferenceSettings(FILE).enableReplCoreTools).toBe(true);

      seedFile({ enableReplCoreTools: "true" });
      expect(readUserPreferenceSettings(FILE).enableReplCoreTools).toBe(
        undefined,
      );
    });

    it("归因与 isReplCoreToolsEnabled 一致：Remote 顶层键赢用户文件", () => {
      seedFile({ enableReplCoreTools: false });

      const view = readUserPreferenceView(
        { enableReplCoreTools: true },
        FILE,
        {},
      );

      expect(view.values.enableReplCoreTools).toBe(true);
      expect(view.sources.enableReplCoreTools).toBe("remote");
    });

    it("用户文件提供时来源是 user", () => {
      seedFile({ enableReplCoreTools: true });

      const view = readUserPreferenceView(null, FILE, {});

      expect(view.values.enableReplCoreTools).toBe(true);
      expect(view.sources.enableReplCoreTools).toBe("user");
    });

    it("写在顶层，与其余偏好键和 env 块共存", async () => {
      seedFile({ language: "Chinese", env: { KEEP: "1" } });

      const result = await updateUserPreferenceSettings(
        { enableReplCoreTools: true },
        FILE,
      );

      expect(writtenJson()).toEqual({
        language: "Chinese",
        env: { KEEP: "1" },
        enableReplCoreTools: true,
      });
      expect(result.enableReplCoreTools).toBe(true);
    });

    it("显式关闭写入 false（不删键：载荷没有删键语义）", async () => {
      seedFile({ enableReplCoreTools: true });

      await updateUserPreferenceSettings({ enableReplCoreTools: false }, FILE);

      expect(writtenJson()).toEqual({ enableReplCoreTools: false });
    });
  });

  describe("减少动效（顶层 prefersReducedMotion）", () => {
    it("只认布尔值，其余按未设置处理", () => {
      seedFile({ prefersReducedMotion: true });
      expect(readUserPreferenceSettings(FILE).prefersReducedMotion).toBe(true);

      for (const raw of ["true", 1, null]) {
        seedFile({ prefersReducedMotion: raw });
        expect(readUserPreferenceSettings(FILE).prefersReducedMotion).toBe(
          undefined,
        );
      }
    });

    it("归因：没有远程键与 env 落点，只有用户文件能提供它", () => {
      seedFile({ prefersReducedMotion: false });
      const view = readUserPreferenceView({}, FILE, {});
      expect(view.values.prefersReducedMotion).toBe(false);
      expect(view.sources.prefersReducedMotion).toBe("user");

      seedFile({});
      const unset = readUserPreferenceView({}, FILE, {});
      expect(unset.values.prefersReducedMotion).toBe(undefined);
      expect(unset.sources.prefersReducedMotion).toBe("default");
    });
  });

  describe("聚焦视图（顶层 viewMode）", () => {
    it("回读顶层键；只认这两个档位，其余按未设置处理", () => {
      seedFile({ viewMode: "focus" });
      expect(readUserPreferenceSettings(FILE).viewMode).toBe("focus");

      for (const raw of ["brief", "FOCUS", true, 1, null]) {
        seedFile({ viewMode: raw });
        expect(readUserPreferenceSettings(FILE).viewMode).toBe(undefined);
      }
    });

    it("CC 写下的 verbose 不再是一档：按未设置处理（兼容档已移除）", () => {
      seedFile({ viewMode: "verbose" });
      expect(readUserPreferenceSettings(FILE).viewMode).toBe(undefined);
    });

    it("归因：Remote 顶层键赢用户文件，用户文件提供时来源是 user", () => {
      seedFile({ viewMode: "default" });
      const remoteView = readUserPreferenceView(
        { viewMode: "focus" },
        FILE,
        {},
      );
      expect(remoteView.values.viewMode).toBe("focus");
      expect(remoteView.sources.viewMode).toBe("remote");

      seedFile({ viewMode: "focus" });
      const userView = readUserPreferenceView(null, FILE, {});
      expect(userView.values.viewMode).toBe("focus");
      expect(userView.sources.viewMode).toBe("user");
    });

    it("写在顶层，与其余偏好键和 env 块共存", async () => {
      seedFile({ language: "Chinese", env: { KEEP: "1" } });

      const result = await updateUserPreferenceSettings(
        { viewMode: "focus" },
        FILE,
      );

      expect(writtenJson()).toEqual({
        language: "Chinese",
        env: { KEEP: "1" },
        viewMode: "focus",
      });
      expect(result.viewMode).toBe("focus");
    });

    it("写回 default 是显式值（不删键：载荷没有删键语义）", async () => {
      seedFile({ viewMode: "focus" });

      await updateUserPreferenceSettings({ viewMode: "default" }, FILE);

      expect(writtenJson()).toEqual({ viewMode: "default" });
    });

    it("非法档位算空载荷：不写盘，也不把文件改坏", async () => {
      seedFile({ viewMode: "focus" });

      await updateUserPreferenceSettings({ viewMode: "brief" as never }, FILE);

      expect(mockWrite).not.toHaveBeenCalled();
    });
  });
});

/**
 * 紧凑转录的实验开关（spec ui/compact-transcript.md）：默认关，只能由 env 打开。
 * 层级与其它 env 解析口径一致 —— Remote 下发的 `env` > 用户级 settings.json 的
 * `env` 块 > 进程环境变量；项目级 `.wave/settings.json` **不参与**（
 * `getUserSettings` 是无 workdir 的全局请求，见 spec 边界说明）。
 */
describe("isCompactTranscriptEnabled", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExists.mockReturnValue(false);
  });

  it("谁都没提供时默认关", () => {
    expect(isCompactTranscriptEnabled(null, FILE, {})).toBe(false);
  });

  it("进程环境变量能打开（1/true/yes/on，大小写不敏感）", () => {
    for (const raw of ["1", "true", "TRUE", "Yes", "on", " on "]) {
      expect(
        isCompactTranscriptEnabled(null, FILE, {
          [COMPACT_TRANSCRIPT_ENV_VAR]: raw,
        }),
      ).toBe(true);
    }
  });

  it("认不出的值一律当关（开关是显式的，不靠「非零即真」猜）", () => {
    for (const raw of ["", "0", "false", "off", "no", "maybe"]) {
      expect(
        isCompactTranscriptEnabled(null, FILE, {
          [COMPACT_TRANSCRIPT_ENV_VAR]: raw,
        }),
      ).toBe(false);
    }
  });

  it("用户级 settings.json 的 env 块盖过进程环境变量", () => {
    seedFile({ env: { [COMPACT_TRANSCRIPT_ENV_VAR]: "1" } });
    // 进程里没设（宿主可能是另一台机器上的进程），文件里设了 → 开。
    expect(isCompactTranscriptEnabled(null, FILE, {})).toBe(true);
    // 反过来：文件里显式关，进程里是开的 → 文件的赢（同一套层级口径）。
    seedFile({ env: { [COMPACT_TRANSCRIPT_ENV_VAR]: "0" } });
    expect(
      isCompactTranscriptEnabled(null, FILE, {
        [COMPACT_TRANSCRIPT_ENV_VAR]: "1",
      }),
    ).toBe(false);
  });

  it("Remote 组织下发的 env 盖过用户文件", () => {
    seedFile({ env: { [COMPACT_TRANSCRIPT_ENV_VAR]: "1" } });
    expect(
      isCompactTranscriptEnabled(
        { env: { [COMPACT_TRANSCRIPT_ENV_VAR]: "0" } },
        FILE,
        { [COMPACT_TRANSCRIPT_ENV_VAR]: "1" },
      ),
    ).toBe(false);
  });

  it("文件缺失/损坏不影响判据（只当作这一层没提供）", () => {
    mockExists.mockReturnValue(true);
    mockRead.mockReturnValue("{ 坏掉的 json");
    expect(
      isCompactTranscriptEnabled(null, FILE, {
        [COMPACT_TRANSCRIPT_ENV_VAR]: "1",
      }),
    ).toBe(true);
  });
});
