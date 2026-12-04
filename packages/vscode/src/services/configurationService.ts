import type { StdioClient } from "../stdio/stdioClient";
import type {
  UserPreferenceKey,
  UserPreferenceSettings,
  UserPreferenceSettingsView,
  UserPreferenceSource,
  ViewMode,
} from "wave-agent-sdk/host";

export interface ConfigurationData {
  language?: string;
  /** Per-model input context window in K tokens (e.g. 200 = 200K), 16–1000 */
  contextLength?: number;
  /** Whether auto-memory extraction is enabled */
  autoMemoryEnabled?: boolean;
  /** Auto-memory extraction turn frequency, 1–100 */
  autoMemoryFrequency?: number;
  /**
   * 行内补全使用的模型（settings.json 顶层 `completionModel`，未设置时回退快速
   * 模型）；候选清单与对话模型同源（经 `getConfiguredModels` 拉取）。
   */
  completionModel?: string;
  /** 是否启用行内补全（settings.json 顶层 `completionEnabled`，缺省为开）。 */
  completionEnabled?: boolean;
  /** 是否启用下一步编辑建议（顶层 `nextEditEnabled`，缺省为关）。 */
  nextEditEnabled?: boolean;
  /** 是否启用企业知识库（顶层 `enableKnowledgeBase`，缺省为关）。 */
  enableKnowledgeBase?: boolean;
  /**
   * 是否把七个核心工具收进 REPL（Code Mode）（顶层 `enableReplCoreTools`，缺省为关；
   * spec core/repl-tool.md 边界说明「设置页只露二级开关」）。
   */
  enableReplCoreTools?: boolean;
  /** 默认视图档位（顶层 `viewMode`，缺省为 `default`；spec ui/focus-view.md 场景 1）。 */
  viewMode?: ViewMode;
  /**
   * 紧凑转录的实验开关（spec ui/compact-transcript.md）：**只读**，由 CLI 进程从
   * env（`WAVE_EXPERIMENTAL_COMPACT_TRANSCRIPT`）解析后随 `getUserSettings` 回包
   * 下发 —— 不是用户偏好键、设置页没有写入口，故也不在 `pickUserPreferences` 里。
   */
  compactTranscript?: boolean;
  /**
   * 每个用户偏好键的来源层（`remote` / `user` / `env` / `default`）：回包带上
   * 它，设置页才能把被组织配置（Remote）覆盖的键显示为「生效值 + 置灰」而不是
   * 回退成用户文件里的值（spec core/agent-config.md 边界说明「用户偏好的层与来源」）。
   */
  preferenceSources?: Partial<Record<UserPreferenceKey, UserPreferenceSource>>;
}

/**
 * 设置页配置载荷：**只有用户偏好**（AI 回复语言 / 上下文长度 / 自动记忆开关与
 * 频率 / 补全模型与补全开关），落点唯一为用户级 `~/.wave/settings.json`。
 *
 * **对话模型**选择不属于这里：它经底栏模型选择器走 `getConfiguredModels` /
 * `setModel`（会话级 RPC）。补全模型是**配置文件里的一个用户偏好键**（顶层
 * `completionModel`，见 spec ui/code-completion.md 故事 4），故走本载荷——它的
 * 候选清单才复用 `getConfiguredModels`。
 * 服务端地址同样不属于这里：设置页不提供该入口（唯一入口是 `env.WAVE_SERVER_URL`），
 * 宿主的 `authStatusResponse.serverUrl` 单独下发（由 CLI 的 `getAuthStatus` 解析）。
 *
 * 用户偏好经共享 CLI 进程（即**会话所在进程**，VS Code Remote/SSH 下是远端机器
 * 上的该文件）的 `getUserSettings` / `updateUserSettings` 读写，SDK 侧热重载在
 * **下一轮对话**生效——保存不再重建会话（spec core/agent-config.md「设置实时重载」
 * 与「插件端配置入口」场景 6）。宿主私有存储（globalState）
 * **不得**作为用户偏好的第二真源。
 */
export class ConfigurationService {
  private client?: StdioClient;

  /**
   * 绑定共享 CLI 客户端（init 里客户端 spawn 之后调用）。用户偏好读写都走它，
   * 避免「宿主进程写的文件 ≠ 会话进程读的文件」。
   */
  public attachClient(client: StdioClient): void {
    this.client = client;
  }

  public async loadConfiguration(): Promise<ConfigurationData> {
    return { ...(await this.readUserPreferences()) };
  }

  public async saveConfiguration(
    configData: Partial<ConfigurationData>,
  ): Promise<void> {
    try {
      const patch = pickUserPreferences(configData);
      if (Object.keys(patch).length > 0) {
        await this.userPreferenceClient().request("updateUserSettings", patch);
      }
    } catch (error) {
      console.error("Failed to save configuration:", error);
      throw error;
    }
  }

  /**
   * 用户偏好经 CLI 进程读取（settings.json 是落点，但**生效值**可能来自更高层：
   * Remote 组织下发 / 机器环境变量——回包带 `preferenceSources` 标明来源，
   * 设置页据此置灰被覆盖的键）；失败降级为空。
   */
  private async readUserPreferences(): Promise<UserPreferenceSettingsView> {
    if (!this.client) return {};
    try {
      const result = await this.client.request("getUserSettings");
      return (result as UserPreferenceSettingsView | undefined) ?? {};
    } catch (error) {
      console.error("Failed to load user preferences:", error);
      return {};
    }
  }

  private userPreferenceClient(): StdioClient {
    if (!this.client) {
      throw new Error("CLI 会话未就绪，无法写入用户设置");
    }
    return this.client;
  }
}

/** 只取用户偏好键，避免把扩展私有键写进 settings.json。 */
function pickUserPreferences(
  configData: Partial<ConfigurationData>,
): UserPreferenceSettings {
  const patch: UserPreferenceSettings = {};
  if (configData.language !== undefined) patch.language = configData.language;
  if (typeof configData.contextLength === "number")
    patch.contextLength = configData.contextLength;
  if (configData.autoMemoryEnabled !== undefined)
    patch.autoMemoryEnabled = configData.autoMemoryEnabled;
  if (typeof configData.autoMemoryFrequency === "number")
    patch.autoMemoryFrequency = configData.autoMemoryFrequency;
  // 补全模型 / 开关：空串视作未提供（与回读侧同一判据），否则会把「清空下拉」
  // 翻译成写一个空模型名（见 SDK `nonEmptyString` 的注释）。
  if (typeof configData.completionModel === "string") {
    const model = configData.completionModel.trim();
    if (model !== "") patch.completionModel = model;
  }
  if (configData.completionEnabled !== undefined)
    patch.completionEnabled = configData.completionEnabled;
  // 下一步编辑建议开关：与补全开关同一判据（只有显式布尔值才算改动）。
  if (configData.nextEditEnabled !== undefined)
    patch.nextEditEnabled = configData.nextEditEnabled;
  // 企业知识库开关：三端设置页都渲染该行（知识库不是编辑器专属能力）。
  if (configData.enableKnowledgeBase !== undefined)
    patch.enableKnowledgeBase = configData.enableKnowledgeBase;
  // 核心工具收进 REPL（Code Mode）：总开关 enableRepl 不在设置页，故只透传二级开关。
  if (configData.enableReplCoreTools !== undefined)
    patch.enableReplCoreTools = configData.enableReplCoreTools;
  // 视图档位（顶层 viewMode，spec ui/focus-view.md 场景 1）：设置页那颗开关写
  // focus / default，可写的只有这两档。
  if (configData.viewMode === "focus" || configData.viewMode === "default")
    patch.viewMode = configData.viewMode;
  return patch;
}
