/**
 * SettingsPage - Full-height settings page (left navigation + right content)
 *
 * Editable views (2026-09-01 用户拍板：语言/上下文长度/自动记忆恢复可编辑，
 * 经 updateConfiguration 写回，与旧设置弹窗一致；设置页只针对当前项目，
 * 删除项目切换按钮与 4 个管理视图的项目分组卡片；2026-09-04 拍板：
 * 「记忆」AGENTS.md 一并恢复可编辑 + 独立保存，写回对应文件):
 * - 全局设置 (global): 「基础设置」= AI 回复语言下拉 + 上下文长度输入
 *   + 补全两行 + 企业知识库开关（**改一下就写一次**，没有「保存」按钮——2026-11-04
 *   拍板，见 spec agent-config「设置页控件的保存时机」：开关/下拉选中即写，数字与
 *   文本失焦或回车时写）；「桌面端设置」区块 = 主题 + 接收 Beta 版
 *   更新（仅桌面端渲染，host 直连 configStore 通道即时生效，无保存按钮；
 *   2026-09-08 拍板从「基础设置」拆出）
 * - 项目设置 (project): SDD 内置插件开关（唯一交互控件，即时启停插件）
 * - 记忆 (personalization): AGENTS.md 可编辑（用户级/项目级/个人级三档 tab +
 *   独立保存，经 setAgentsContent RPC 写回对应文件——整文件写入，故保留显式保存按钮）
 *   + 自动记忆开关/轮次输入（同样即时提交）
 * - 钩子 (hooks): 用户级/项目级双 tab，按来源平铺展示已配置命令
 * - MCP 服务 (mcp): 用户级/项目级双 tab，服务器列表 + 连接状态 + 连接/断开
 * - 子代理 (subagents) / 技能 (skills): agent 定义与技能列表，内容自
 *   /agents、/skills 弹窗迁移而来（2026-08-29 用户拍板：斜杠命令唤起设置页
 *   对应选项卡，不再弹窗）
 * - 插件市场 (plugins): 按市场浏览/筛选插件 + 安装/更新/卸载/换作用域 +
 *   新建/更新/移除市场，内容自 /plugin 弹窗迁移而来（同为斜杠命令唤起
 *   设置页对应选项卡的既有语义）
 *
 * Layout/dimensions follow the designer's high-fidelity prototype
 * (codechat-ui settings feature) mapped onto wave's native React + VS Code
 * theme tokens; no Element Plus dependency is used.
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ConfigurationData,
  DesktopKeepAwakeSettings,
  NotificationChannel,
  NotificationLevel,
  NotificationLevels,
  NotificationSound,
  ThemeSource,
  UpdateChannel,
  UserPreferenceKey,
} from "../types";
import SettingsSubagentsView from "./SettingsSubagentsView";
import SettingsSkillsView from "./SettingsSkillsView";
import SettingsHooksView from "./SettingsHooksView";
import SettingsMcpView from "./SettingsMcpView";
import SettingsPluginView from "./SettingsPluginView";
import SettingsRemoteControlView from "./SettingsRemoteControlView";
import {
  SettingsBackIcon,
  SettingsGlobalIcon,
  SettingsHooksIcon,
  SettingsMcpIcon,
  SettingsPersonalizationIcon,
  SettingsPluginsIcon,
  SettingsProjectIcon,
  SettingsRemoteControlIcon,
  SettingsSkillsIcon,
  SettingsSubagentsIcon,
} from "./HeaderIcons";
import { SettingsSelect } from "./SettingsSelect";
import "../styles/SettingsPage.css";
import { useDesktopChrome } from "./DesktopChromeContext";
import {
  isDesktopHost,
  isMacHiddenTitlebar,
  isRemotePageHost,
} from "../utils/platform";
import { useLatestRef } from "../utils/useLatestRef";
import type { AgentsReadState } from "../utils/agentsReadState";

export interface SettingsPageProps {
  /** 当前配置（getConfiguration 已回），null 表示尚未加载 */
  configurationData: ConfigurationData | null;
  /** 服务地址（宿主 `authStatusResponse.serverUrl` 下发，CLI 侧 getAuthStatus
   *  解析后回传）。桌面端「接收 Beta 版更新」开关的可用性靠它判断：无地址 =
   *  未接入企业服务，置灰并提示「登录后可接收测试版更新」。 */
  serverUrl?: string;
  /** 提交用户偏好（**没有「保存」按钮**：每个控件在改动发生时自己提交自己那一键，
   *  见 spec agent-config「设置页控件的保存时机」）。载荷只带**本次改动过的字段**
   *  （通常是单键）——未改动的键、仍处于「未设置」态的键都不出现，宿主与 CLI RPC
   *  把「省略键」当作「不改该键」（spec 边界说明「省略键 = 不改该键」）。 */
  onSave?: (data: ConfigurationData) => void;
  /** 主题偏好（仅桌面端传入；未传入 = 插件端，不渲染「桌面端设置」区块与
   *  主题行）。选择即时生效（onThemeChange 触发 host setThemeSource），
   *  不依赖保存按钮。 */
  themeSource?: ThemeSource;
  /** 用户选择新主题偏好（"system" | "light" | "dark"），host 持久化并应用。 */
  onThemeChange?: (source: ThemeSource) => void;
  /** 桌面端更新通道（仅桌面端传入；未传入 = 插件端，不渲染「桌面端设置」
   *  区块与开关行）。切换即时生效（onUpdateChannelChange 触发 host
   *  setUpdateChannel），不依赖保存按钮。 */
  updateChannel?: UpdateChannel;
  /** 用户切换更新通道（"stable" | "beta"），host 持久化并立即按新 feed 重查。 */
  onUpdateChannelChange?: (channel: UpdateChannel) => void;
  /** 桌面端保活三开关（仅桌面端传入；未传入 = 插件端，不渲染这三行）。值是
   *  host `desktopKeepAwakeSettings` 广播的全量快照 + 本实例的乐观改动；
   *  初值 null = 尚未收到快照，此时不渲染（spec desktop-keep-awake.md）。
   *  总开关关着时两个细化项置灰（取值仍可见），改一下即生效、无保存按钮。 */
  keepAwakeSettings?: DesktopKeepAwakeSettings | null;
  /** 用户改某一个保活开关，载荷只带**本次改动的键**（host 侧合并）。 */
  onKeepAwakeChange?: (patch: Partial<DesktopKeepAwakeSettings>) => void;
  /** 系统通知三类的等级（仅桌面端传入；未传入 = 插件端或尚未收到 host 推送，
   *  不渲染「桌面端设置」区块的「系统通知」分组，spec desktop-notifications.md
   *  故事 3 场景 9）。值是 host `desktopNotificationSettings` 广播的全量快照 +
   *  本实例的乐观改动；选择即时生效（onNotificationLevelsChange 触发 host
   *  setNotificationSettings），不依赖保存按钮。 */
  notificationLevels?: NotificationLevels;
  /** 提示音（仅桌面端传入，与 notificationLevels 同来同去；默认「系统提示音」）。 */
  notificationSound?: NotificationSound;
  /** 「通知时提醒我」（仅桌面端传入，同上）：关着就不闪任务栏 / 弹 Dock。 */
  notificationDrawAttention?: boolean;
  /** 用户改了某一类的等级，载荷只带**本次改动的类别**（host 侧合并）。 */
  onNotificationLevelsChange?: (patch: Partial<NotificationLevels>) => void;
  /** 用户切换提示音，host 持久化并静音/恢复后续系统通知。 */
  onNotificationSoundChange?: (sound: NotificationSound) => void;
  /** 用户切换「通知时提醒我」，host 持久化并即时约束后续闪烁 / 弹跳。 */
  onNotificationDrawAttentionChange?: (on: boolean) => void;
  /** 关闭设置页（desktop 返回会话视图 / 标签页关闭） */
  onClose: () => void;
  /** 写盘失败回执（宿主 `configurationError`）。设置页据此把乐观改动**回滚**到
   *  上一次生效值（spec agent-config「设置页控件的保存时机」场景 5）；用户的成功 /
   *  失败反馈统一由宿主全局 toast 给出，本组件不渲染页面内自建提示（2026-09-09 拍板）。 */
  configurationError?: string;
  /** 用户级 AGENTS.md 内容（null=尚未加载） */
  userAgentsContent: string | null;
  /** 项目级 AGENTS.md 内容（按当前项目） */
  projectAgentsContent: string | null;
  /** 个人级 AGENTS.md 内容（按当前项目；未传入 / null = 尚未加载） */
  localAgentsContent?: string | null;
  /** 加载 AGENTS.md（scope: "user"|"project"|"local"），ChatApp 收到
   *  agentsContentResponse 后回填 */
  onLoadAgentsContent: (scope: AgentsScope) => void;
  /** 各档的**读状态**（是否存在 / 读成功与否 / 内容 hash），由 ChatApp 从
   *  `agentsContentResponse` 回填（见 utils/agentsReadState.ts）。缺项或整项未传 =
   *  宿主不提供这套字段（老宿主），该档按原有行为可编辑、保存不带 `expectedHash`。
   *
   *  三档缺一不可地用在这里：没有 hash 就没有并发校验的基准，也就不能允许保存
   *  （spec memory-management 场景 9）；`readable: false` 时内容不可信，显示失败态
   *  并禁止保存（场景 10）。 */
  agentsReadState?: Partial<Record<AgentsScope, AgentsReadState | null>>;
  /** 保存 AGENTS.md（scope: "user"|"project"|"local"）：经 setAgentsContent RPC 写回
   *  用户级 ~/.wave/AGENTS.md、项目级 <workdir>/AGENTS.md 或个人级
   *  <workdir>/AGENTS.local.md，host 回发 agentsContentSaved 报告结果。
   *  未传入 = 宿主不支持写入（降级只读）。
   *
   *  `expectedHash` = 打开编辑器时读到的那份内容的 hash（`null` = 当时文件不存在），
   *  宿主据此拒绝「编辑期间被外部改过」的写入（spec 场景 12）。`undefined` = 不校验
   *  （宿主没给读状态，老行为，场景 13）。 */
  onSaveAgentsContent?: (
    scope: AgentsScope,
    content: string,
    expectedHash?: string | null,
  ) => void;
  /** 上一次保存因「文件被外部改动」被拒（`agentsContentSaved.conflict`）。`token`
   *  每次冲突递增，重复冲突也能触发同一个 effect。 */
  agentsConflict?: AgentsConflict | null;
  /** AGENTS.md 保存进行中（host 回包前为 true，用于禁用文本区与保存按钮；
   *  保存结果反馈由宿主全局 toast 提示，本组件不渲染页面内自建提示） */
  agentsSaving?: boolean;
  /** 当前工作目录路径（用于记忆项目列表展示项目名），可空。**同时是项目级 /
   *  个人级两档 AGENTS.md 的归属键**：它变了说明手上的内容属于上一个项目。 */
  workdir?: string;
  /** 当前项目变了（`workdir` 变化）：请宿主把**项目级 / 个人级**的 AGENTS.md 缓存
   *  置回 `null`（用户级 `~/.wave/AGENTS.md` 与项目无关，保持原值），本组件随即按
   *  新项目重读。不传 = 宿主没有这两档缓存（或不会切项目），本组件仍会清掉自己
   *  的草稿。
   *
   *  为什么必须由宿主清缓存：插件端设置页是**常驻**的编辑器区 tab，每次
   *  `openSettings` 宿主都重推一份新的 `workdir`（VS Code `chatProvider.openSettings`
   *  → `settingsState`），而缓存内容本身不会跟着变——不清就等于把 A 项目的正文停在
   *  编辑器里，用户点一次保存就把 B 项目的 `AGENTS.md` 覆盖成 A 的内容。 */
  onResetProjectAgentsContent?: () => void;
  /** 初始选中的导航项（/agents → subagents、/skills → skills 斜杠命令唤起时由外层传入） */
  initialNav?: NavKey;
  /**
   * 带到「MCP 服务」视图的服务器上下文 —— 从「某台服务器」的入口进来才有值
   * （会话侧栏连接器卡那一行，spec ecosystem/mcp.md 场景 36）。`scope` 缺失按
   * `project` 判，与列表分组同一条回退。缺省 = 老落点（用户级 Tab 顶部）。
   */
  mcpFocus?: McpSettingsFocus;
  /**
   * 上面那份落点已经用掉了：请宿主清掉它。不清的话，用户从「MCP 服务」切到别的
   * 一节再切回来，视图会按**上一台服务器**重放 Tab 与描边 —— 那已经不是「带着某台
   * 服务器进来」，而是页内导航（spec ecosystem/mcp.md 场景 36 第二句）。
   */
  onMcpFocusConsumed?: () => void;
  /** Host 消息桥，供「子代理」「技能」选项卡请求数据 */
  vscode?: { postMessage: (msg: unknown) => void };
  /** 项目级设置（.wave/settings.json 合并后的 enabledPlugins），「项目设置」视图使用 */
  projectSettings?: { enabledPlugins: Record<string, boolean> };
  /** projectSettings 对应的工作目录（host 回发时由外层按当前活动项目标注）。
   *  缓存仅在与当前工作目录一致时才可信，避免把别的项目的开关状态误显示
   *  在当前项目下（对齐 ChatApp gitBranches 按 workdir 键控的渲染模式）。 */
  projectSettingsWorkdir?: string;
  /** 加载项目设置（触发 host 读取项目 .wave/settings.json） */
  onLoadProjectSettings?: () => void;
  /** 切换内置插件开关（写回项目 .wave/settings.json） */
  onToggleBuiltinPlugin?: (pluginId: string, enabled: boolean) => void;
  /** 关闭设置页并预填 AI 对话框提示词（新建/编辑 技能/子代理/钩子/MCP）。
   *  编辑操作附带 openFile（配置文件路径）：desktop 由 ChatApp 实现（关设置页 +
   *  会话视图右侧文件面板打开该文件）；插件端由 settings-preview-entry 转发
   *  prefillPrompt + openFile RPC 给 host（host 用 IDE 自身编辑器打开）。 */
  onPrefillPrompt?: (prompt: string, openFile?: string) => void;
  /**
   * 「补全模型」下拉的候选清单（与对话模型同源，经宿主 `getConfiguredModels`
   * 拉取）。未传入 / 尚未回包 = 空数组：下拉只显示当前值（含未设置态），不误报
   * 「当前值不在列表里」（spec ui/code-completion.md 故事 4 场景 2/4）。
   */
  configuredModels?: string[];
  /** 进入「全局设置」视图时向宿主拉取补全模型候选（幂等；宿主未注册该命令时
   *  不传本回调，下拉退化为「只有当前值」）。 */
  onLoadConfiguredModels?: () => void;
}

import type { McpSettingsFocus } from "../types";

export type NavKey =
  | "global"
  | "personalization"
  | "remoteControl"
  | "project"
  | "plugins"
  | "skills"
  | "subagents"
  | "hooks"
  | "mcp";

/**
 * 「记忆 → 记忆」AGENTS.md 编辑器的三档作用域（spec memory-management
 * 「设置页三档记忆编辑器」场景 1）：用户级 `~/.wave/AGENTS.md`、项目级
 * `<workdir>/AGENTS.md`、个人级 `<workdir>/AGENTS.local.md`。
 */
export type AgentsScope = "user" | "project" | "local";

/** 三档作用域的中文标签（tab / 保存按钮 / aria-label / 回包分流的唯一来源）。 */
export const AGENTS_SCOPE_LABELS: Record<AgentsScope, string> = {
  user: "用户级",
  project: "项目级",
  local: "个人级",
};

/** tab 顺序（用户级 → 项目级 → 个人级）。 */
const AGENTS_SCOPES: AgentsScope[] = ["user", "project", "local"];

/**
 * 编辑器当前该按哪种形态渲染（spec memory-management 场景 9–12）。判定顺序有意
 * 从「最不确定」往「最确定」排：内容还没回来时，任何一档都不能写。
 */
type AgentsEditorMode =
  /** 内容尚未回来（首帧 / 切项目正在重读）——只读 + 保存禁用（场景 9）。 */
  | "loading"
  /** 读到了但没有 hash（宿主未给 or 内容与 hash 状态不一致）——无校验基准 = 只读。 */
  | "unverified"
  /** 读取失败（权限 / I/O）——只读 + 失败提示，绝不能当成「空文件」（场景 10）。 */
  | "read-error"
  /** 文件不存在——允许编辑与保存，保存时发 `expectedHash: null`（场景 11）。 */
  | "missing"
  /** 读到且有 hash——可编辑，保存带 hash（场景 12）。 */
  | "ready";

/** 保存被宿主按并发校验拒绝（`agentsContentSaved.conflict`）。 */
export interface AgentsConflict {
  scope: AgentsScope;
  /** 递增令牌：同一档连续冲突时 effect 仍能察觉。 */
  token: number;
}

/**
 * 用户偏好「未设置」态的表达（spec agent-config「插件端配置入口」场景 7–8）：
 *
 * settings.json 里没有某个键时，控件显示**系统默认**而不是假装一个真实值——
 * 语言下拉用一个显式项（下拉没有 placeholder 语义）、两个数字输入留空 + 灰字
 * 占位符；开关不做占位态（它的真实默认就是「开」，三态开关更难用）。草稿用
 * `""` 表示未设置，与「设置成某个值」区分开。
 *
 * 写盘时只把**用户真正改动过的那一个键**放进载荷（省略键 = 不改该键）：未改动的、
 * 仍处于未设置态的一律不写，因此系统环境里已有的 `WAVE_CONTEXT_WINDOW` 不会
 * 被「进设置页看一眼」钉成 200000（见同名边界说明）。把已写过的值清空等同
 * 「不改该键」——不提供「清除 / 恢复默认」按钮（载荷没有删键语义）。
 */
export const UNSET_OPTION_LABEL = "未设置（默认：中文）";
/**
 * 补全模型下拉的未设置态（settings.json 顶层没有 `completionModel`）：下拉没有
 * placeholder 语义，故用显式项表达；文案写明「跟随快速模型」= SDK 解析链末尾的
 * 回落目标（`completionModel ?? fastModel`，见 spec ui/code-completion.md 故事 4
 * 场景 1），保证「未设置时显示 ≡ 生效」。
 */
export const COMPLETION_MODEL_UNSET_LABEL = "未设置（跟随快速模型）";
/**
 * 视图档位下拉的未设置态（settings.json 顶层没有 `viewMode`）：与「AI 回复语言」
 * 同一口径 —— 下拉没有 placeholder 语义，未设置就用显式项表达，文案点明缺省档
 * （`DEFAULT_VIEW_MODE` = 聚焦视图），保证「未设置时显示 ≡ 生效」。一旦文件里写过
 * 该键就不再显示此项。
 */
export const VIEW_MODE_UNSET_LABEL = "未设置（默认：聚焦视图）";
/** 补全模型当前值不在已配置模型列表里时的行内提示（spec 故事 4 场景 4）。 */
export const COMPLETION_MODEL_STALE_HINT =
  "当前值不在已配置的模型列表中，补全会按该模型名请求并可能静默失败";
/** 主题下拉的选项（静态，值与 host 侧 configStore 的 themeSource 同串）。 */
const THEME_OPTIONS = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
];
/** 视图档位下拉的选项（spec ui/focus-view.md 场景 1）：值与 settings.json 的
 *  `viewMode` 同串，缺省 `"focus"`（不写这个键就是聚焦视图）。控件用下拉而不是
 *  开关，是为将来加档位（2026-12-10 拍板）。 */
const VIEW_MODE_OPTIONS = [
  { value: "focus", label: "聚焦视图" },
  { value: "verbose", label: "完整转录" },
];
/** 系统通知等级下拉的选项（值与 host 侧 configStore 的 NotificationLevel 同串，
 *  spec desktop-notifications.md 故事 3 场景 1）。「仅标记」只写「不弹窗」——
 *  角标 / 闪烁由 host 侧 `notificationService.ts` 的注意力信号层实现（spec 故事 4），
 *  标签不展开平台细节（没有 Dock / 任务栏的平台上它就只剩「不弹窗」）。 */
const NOTIFICATION_LEVEL_OPTIONS = [
  { value: "banner", label: "弹窗提醒" },
  { value: "mark", label: "仅标记（不弹窗）" },
  { value: "off", label: "关闭" },
];
/** 「回合完成」只有两档（spec 故事 3 场景 1）：它不计入角标、也不触发闪烁 /
 *  弹跳（故事 4 场景 2），「仅标记」在它身上与「关闭」表现完全相同 —— 给了就是
 *  让用户选一个没有效果的档位（CC 桌面端同样是两档）。 */
const NOTIFICATION_LEVEL_OPTIONS_IDLE = NOTIFICATION_LEVEL_OPTIONS.filter(
  (option) => option.value !== "mark",
);
/** 提示音下拉（spec 故事 3 场景 5）：与 CC 桌面端「System sound / None」同两档。 */
const NOTIFICATION_SOUND_OPTIONS = [
  { value: "system", label: "系统提示音" },
  { value: "none", label: "无" },
];
/** 「系统通知」分组的三行（顺序固定：权限请求 / 回答提问 / 回合完成）。 */
const NOTIFICATION_ROWS: Array<{
  channel: NotificationChannel;
  title: string;
  description: string;
}> = [
  {
    channel: "permission",
    title: "权限请求",
    description: "Bash / Edit 等工具需要你批准时",
  },
  { channel: "question", title: "回答提问", description: "模型向你提问时" },
  {
    channel: "idle",
    title: "回合完成",
    description: "一轮对话结束、窗口不在前台时",
  },
];
export const CONTEXT_LENGTH_PLACEHOLDER = "跟随模型配置（默认 200k）";
export const AUTO_MEMORY_FREQUENCY_PLACEHOLDER = "默认 1 轮";
/** 生效值来自机器环境变量时的行内说明（可编辑，保存后写入用户级 settings.json）。 */
export const ENV_SOURCE_HINT = "当前值来自系统环境变量；保存后以本页设置为准";

/** 未设置态（空草稿）一律不写；与初始值相同也不写（非数字视为未改动）。 */
function changedNumber(current: string, initial?: number): number | undefined {
  if (current.trim() === "") return undefined;
  const value = Number(current);
  if (!Number.isFinite(value)) return undefined;
  return value === initial ? undefined : value;
}

export interface NavItem {
  key: NavKey;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}

export interface NavGroup {
  label: string;
  items: NavItem[];
}

/** 导航：8 项分 3 组（对齐原型 settings-navigation.ts；直连设置随私有化部署移除
    2026-09；插件市场 2026-09 由「新对话」下方入口迁入设置页）。
    图标 = Figma 导出 SVG（codechat-ui settings-*.svg 同源），非 codicon 字体。 */
export const NAV_GROUPS: NavGroup[] = [
  {
    label: "通用",
    items: [
      { key: "global", label: "全局设置", icon: SettingsGlobalIcon },
      {
        // 2026-12-09 拍板：这一项的用户可见名字由「记忆」改为「记忆」——该视图
        // 的全部内容都是记忆（三档 AGENTS.md + 自动记忆规则），且与 CC 桌面设置页
        // （Customize → Memory，官方中文译作「记忆」）对齐。导航 key 保持
        // `personalization` 不动（宿主下发 nav 时用的就是它）。
        key: "personalization",
        label: "记忆",
        icon: SettingsPersonalizationIcon,
      },
      // 远程控制（2026-10-17 从独立弹层搬进来）：与 MCP 服务同理，它是这台机器
      // 上的一项**能力**，不该自成一个弹窗；入口仍是 `/remote-control`，只是打开
      // 设置页并选中这一项（spec remote/remote-control.md「`/remote-control` 打开设置
      // 页的远程控制选项卡」）。放在「通用」组第三位：它改的是「这台机器能被谁
      // 接管」，与全局设置同一层级，不隶属于某个项目。
      {
        key: "remoteControl",
        label: "远程控制",
        icon: SettingsRemoteControlIcon,
      },
    ],
  },
  {
    label: "工作区",
    items: [{ key: "project", label: "项目设置", icon: SettingsProjectIcon }],
  },
  {
    label: "AI 与扩展",
    items: [
      { key: "plugins", label: "插件市场", icon: SettingsPluginsIcon },
      { key: "skills", label: "技能", icon: SettingsSkillsIcon },
      { key: "subagents", label: "子代理", icon: SettingsSubagentsIcon },
      { key: "hooks", label: "钩子", icon: SettingsHooksIcon },
      { key: "mcp", label: "MCP 服务", icon: SettingsMcpIcon },
    ],
  },
];

/** 当前宿主能看到的导航分组。桌面端把「插件市场」整项摘掉——它已有独立的整页视图
 *  （侧边栏「新对话」下方的入口，spec ecosystem/plugin.md 场景 1），设置页不再重复
 *  一个入口；插件端（VS Code / JetBrains）没有侧边栏整页，设置页这项是它们唯一的
 *  入口，必须保留。 */
const navGroupsForCurrentHost = (): NavGroup[] =>
  NAV_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter(
      (item) => !(item.key === "plugins" && isDesktopHost()),
    ),
  })).filter((group) => group.items.length > 0);

const SettingsPage: React.FC<SettingsPageProps> = ({
  configurationData,
  serverUrl,
  onSave,
  themeSource,
  onThemeChange,
  updateChannel,
  onUpdateChannelChange,
  keepAwakeSettings,
  onKeepAwakeChange,
  notificationLevels,
  notificationSound,
  notificationDrawAttention,
  onNotificationLevelsChange,
  onNotificationSoundChange,
  onNotificationDrawAttentionChange,
  onClose,
  configurationError,
  userAgentsContent,
  projectAgentsContent,
  // 未传入 = 宿主没有这一档（null 语义与另两份一致：尚未加载）；默认 null 让
  // 「个人级 tab 首次激活时按需拉取」照常工作。
  localAgentsContent = null,
  onLoadAgentsContent,
  onSaveAgentsContent,
  agentsReadState,
  agentsConflict = null,
  agentsSaving = false,
  workdir,
  onResetProjectAgentsContent,
  initialNav,
  mcpFocus,
  onMcpFocusConsumed,
  vscode,
  projectSettings,
  projectSettingsWorkdir,
  onLoadProjectSettings,
  onToggleBuiltinPlugin,
  onPrefillPrompt,
  configuredModels,
  onLoadConfiguredModels,
}) => {
  const [activeNav, setActiveNav] = useState<NavKey>(initialNav ?? "global");

  // macOS 全屏状态（仅 desktop 宿主有 Provider 供值；插件端无 Provider 读默认
  // false）——设置页占满整个 view 时由自身窗口行承接红绿灯让位，系统全屏
  // （红绿灯隐藏）时让位行收起。
  const { fullScreen } = useDesktopChrome();

  // 插件端标签页场景：设置页常驻挂载，/agents、/skills 再次唤起时 host 通过
  // settingsState 下发新的 nav，此处同步选中项（desktop 每次打开会重挂载，
  // 初始值已覆盖，本同步为幂等）。同步在 render 期做：不留「先画上一个 tab、
  // 下一帧才切过去」的中间帧。
  const [syncedNav, setSyncedNav] = useState(initialNav);
  if (initialNav !== syncedNav) {
    setSyncedNav(initialNav);
    if (initialNav) setActiveNav(initialNav);
  }

  // 「带某台服务器进来」的落点是一次性的上下文，但它得**活到那一行到达**：这一节
  // 的列表是挂载后才 getMcpServers 拿回来的，首帧一条行都没有，而场景 36 要求
  // 把那一行滚进视口并描边（spec ecosystem/mcp.md）。所以消费它的时机是「用户
  // 离开这一节」——再挂着它，页内切回来就会按上一台服务器重放 Tab 与描边，那已经
  // 不是「带着某台服务器进来」了。
  const consumedMcpFocus = useRef(false);
  useEffect(() => {
    if (!mcpFocus || consumedMcpFocus.current) return;
    if (activeNav === "mcp") return;
    consumedMcpFocus.current = true;
    onMcpFocusConsumed?.();
  }, [activeNav, mcpFocus, onMcpFocusConsumed]);

  // 用户偏好草稿（configurationData 回填后同步）。`""` = 未设置（settings.json
  // 里没有该键）——此时控件显示系统默认（占位符 /「未设置（默认：中文）」项），
  // 提交时不写该键（见文件顶部 UNSET 说明与 spec agent-config 场景 7–8）。
  const [language, setLanguage] = useState("");
  const [contextLength, setContextLength] = useState("");
  const [autoMemoryFrequency, setAutoMemoryFrequency] = useState("");
  // 自动记忆开关不做占位态：它的真实默认就是「开」，三态开关更难用（spec 场景 7）。
  const [autoMemoryEnabled, setAutoMemoryEnabled] = useState(true);
  // 补全模型草稿（`""` = 未设置，落点 settings.json 顶层 `completionModel`）与
  // 补全开关（同样不做占位态：真实默认就是「开」，spec ui/code-completion.md 故事 5）。
  const [completionModel, setCompletionModel] = useState("");
  const [completionEnabled, setCompletionEnabled] = useState(true);
  // 下一步编辑建议开关：缺省**关**（它会改写用户已写下的代码），与补全同一个宿主
  // 能力位门禁（spec ui/next-edit-suggestion.md 故事 6）。
  const [nextEditEnabled, setNextEditEnabled] = useState(false);
  // 企业知识库开关：缺省**关**（开启后企业文档会进入每次对话的上下文），不做
  // 未设置占位态——真实默认就是关（spec core/agent-config.md「企业知识库开关」）。
  const [enableKnowledgeBase, setEnableKnowledgeBase] = useState(false);
  // 核心工具收进 REPL（Code Mode）（`enableReplCoreTools`）：缺省**开**（与 Claude Code 的
  // code mode 同形态：七个热工具只在脚本里可达，`tools[]` 因此缩到载体本身；读起来更
  // 该平铺的工作形态用 `enableReplCoreTools: false` 退回）。总开关 `enableRepl` 不进设置页，
  // 因此这一行不因它为 false 置灰（spec core/repl-tool.md 边界说明「设置页只露二级开关」）。
  const [enableReplCoreTools, setEnableReplCoreTools] = useState(true);
  // 视图档位（spec ui/focus-view.md 场景 1）：settings.json 顶层键 `viewMode`，
  // 草稿直接存档位字符串（`"focus"` 收起过程块 / `"verbose"` 完整转录），`""` 表示
  // 文件里没有这个键（未设置态，生效值即缺省档聚焦视图）。控件是下拉而非开关：
  // 将来加档位只需要往 VIEW_MODE_OPTIONS 里加一项。
  // 这里改的是**持久默认**；`/focus on|off` 是会话级覆盖、不落盘，两边互不写。
  const [viewMode, setViewMode] = useState<string>("");
  // 补全两行只在**提供补全的宿主**渲染（VS Code / JetBrains）：桌面端与远端网页
  // 没有代码编辑器、补全从不触发，在那里摆一个开关等于承诺一个不会发生的功能
  // （spec ui/code-completion.md 边界情况「补全设置行的宿主范围」）。本组件为四端
  // 共用，门禁必须按宿主**能力位**判定，不得依赖「桌面端不渲染设置页」这类隐含
  // 前提。三处用法都必须过这个判据——渲染、进视图拉候选、提交载荷——否则会出现
  // 「看不见的行也在写键」。
  const completionsSupported = !isDesktopHost() && !isRemotePageHost();
  // 主题偏好（仅桌面端有值）：选择即生效（onThemeChange 已即时上送 host）。
  // 这里只存**用户的改动**，显示值在 render 期取「改动 ?? host 当前值」——host
  // 广播 desktopThemeSource 回同一个值时无需任何同步动作。
  const [draftTheme, setDraftTheme] = useState<ThemeSource | null>(null);
  const theme = draftTheme ?? themeSource ?? "system";
  // 更新通道（仅桌面端有值）：同上，见 desktopUpdateChannel 广播。
  const [draftChannel, setDraftChannel] = useState<UpdateChannel | null>(null);
  const channel = draftChannel ?? updateChannel ?? "stable";

  // 项目设置（SDD 开关）切换中标记：记下点击那一刻的 projectSettings 快照，
  // 「切换中」= 快照仍是当前这一份。host 回发新的 projectSettings（对象身份变化）
  // 就是切换结果到达，禁用随之解除——不需要任何同步用的 effect。快照同时防重复
  // 请求（置灰点不动）。
  const [toggleBase, setToggleBase] = useState<{
    settings: SettingsPageProps["projectSettings"];
  } | null>(null);
  const pluginToggling =
    toggleBase !== null && toggleBase.settings === projectSettings;

  // AGENTS.md 编辑器（三档各一份草稿：切 tab 只换绑定，不触发保存）
  const [activeScope, setActiveScope] = useState<AgentsScope>("user");
  const [userContent, setUserContent] = useState("");
  const [projectContent, setProjectContent] = useState("");
  const [localContent, setLocalContent] = useState("");

  /** 当前作用域的草稿（textarea value / 保存载荷共用）。 */
  const contentForScope = (scope: AgentsScope): string =>
    scope === "user"
      ? userContent
      : scope === "project"
        ? projectContent
        : localContent;

  const setContentForScope = (scope: AgentsScope, value: string) => {
    if (scope === "user") setUserContent(value);
    else if (scope === "project") setProjectContent(value);
    else setLocalContent(value);
  };

  /** 该档的宿主回包内容（`null` = 尚未加载，与草稿区分开）。 */
  const loadedContentForScope = (scope: AgentsScope): string | null =>
    scope === "user"
      ? userAgentsContent
      : scope === "project"
        ? projectAgentsContent
        : localAgentsContent;

  // 草稿的 ref 镜像（每次渲染同步）：冲突回填要在 effect 里读「上一帧的草稿」，而把
  // 草稿 state 列进那个 effect 的依赖会让它每次键入都重跑（等于边打字边被回包覆盖）。
  // 与 ChatApp 的 messagesRef 同一套写法。
  const agentsDraftsRef = useRef<Record<AgentsScope, string>>({
    user: "",
    project: "",
    local: "",
  });
  agentsDraftsRef.current = {
    user: userContent,
    project: projectContent,
    local: localContent,
  };

  /**
   * 该档的编辑器形态（spec memory-management 场景 8–13）。判定只依赖「内容是否
   * 已加载」+「读状态」，不看草稿：草稿是用户的、内容与状态是宿主的。
   */
  const editorModeFor = (scope: AgentsScope): AgentsEditorMode => {
    if (loadedContentForScope(scope) === null) return "loading";
    const read = agentsReadState?.[scope] ?? null;
    // 宿主不提供读状态（老宿主 / 未升级调用方）：保持原有可编辑行为（场景 13）。
    if (!read) return "ready";
    if (!read.readable) return "read-error";
    if (!read.exists) return "missing";
    // 有内容却没有 hash：拿不到并发校验的基准，就不能让用户写（场景 9）。
    if (typeof read.hash !== "string") return "unverified";
    return "ready";
  };

  /** 该档此刻能否编辑（`missing` / `ready` 可写，其余一律只读）。 */
  const isScopeEditable = (scope: AgentsScope): boolean => {
    const mode = editorModeFor(scope);
    return mode === "ready" || mode === "missing";
  };

  /** 保存时该发的 `expectedHash`：`null` = 当时文件不存在；`undefined` = 不校验。 */
  const expectedHashFor = (scope: AgentsScope): string | null | undefined => {
    const read = agentsReadState?.[scope] ?? null;
    if (!read) return undefined;
    if (!read.exists) return null;
    return typeof read.hash === "string" ? read.hash : undefined;
  };

  /**
   * 编辑器上方的状态说明（spec 场景 9–11）。`null` = 无需提示（可正常编辑）。
   *
   * 读失败的文案必须点明「空白 ≠ 文件为空」：这是用户最容易误判的一处，而保存被
   * 禁用全靠这句话解释——不说清楚，用户会以为自己看到一个空文件、想再存一次。
   */
  const agentsEditorStatusText = (scope: AgentsScope): string | null => {
    switch (editorModeFor(scope)) {
      case "loading":
        return "正在读取该文件，读取完成前不可编辑。";
      case "unverified":
        return "尚未拿到该文件的校验值，暂不可编辑（保存时无法确认文件在此期间没有被外部改动）。";
      case "read-error": {
        const reason = agentsReadState?.[scope]?.error?.trim();
        return `读取失败：${reason && reason !== "" ? reason : "原因未知"}。编辑器里的空白并不代表文件是空的——保存已禁用，以免把磁盘上现有的内容覆盖掉。`;
      }
      case "missing":
        return "尚未创建。编辑后保存会新建这个文件。";
      default:
        return null;
    }
  };

  /**
   * 冲突保存被拒后**留住的用户草稿**（按档）。保存被并发校验拒掉时编辑器会按宿主
   * 重读的结果换成磁盘上的最新内容——若不留这一份，用户刚写的东西就静默消失了
   * （spec 场景 12 只要求「拒绝并提示」，但丢掉用户输入不是可接受的处理）。用户可
   * 点「恢复我的编辑」把这份草稿放回编辑器，再基于新内容重改后保存。
   */
  const [conflictDrafts, setConflictDrafts] = useState<
    Partial<Record<AgentsScope, string>>
  >({});
  // 已收到冲突信号、等宿主把新内容送回来的档：草稿被回包覆盖之前先把它存进
  // conflictDrafts（见下方内容回填 effect）。
  const pendingConflictScopesRef = useRef<Set<AgentsScope>>(new Set());
  // 冲突信号的去重令牌（同一档连续冲突时也要再处理一次）。
  const seenConflictTokenRef = useRef(0);

  // 配置数据变化时同步表单草稿（文件里没有的键 → 未设置态，不编造默认值）。
  //
  // 但「改一下就写一次」之后，回包不再只是初始值——每一次写盘都会带回一份配置，
  // 拿它无条件覆盖界面就会把用户刚拨的开关拨回去（客户反馈的「自动关闭」正是这条
  // 路径），也会冲掉正在输入的数字。三个 ref 划清边界（spec「设置页控件的保存
  // 时机」场景 5–7）：
  //  - pendingKeys：正在输入、尚未提交的键（数字/文本还没失焦）——任何回包都不覆盖；
  //  - touchedKeys：本次挂载内已提交过的键——界面以本地乐观值为准，回包不回拨；
  //  - committedValues：每个键最后提交出去的值，作为下一次「真的变了吗」的比较基准
  //    （回执可能还没到，不能拿回包里的旧值当基准，否则「拨回原位」会被判成没改而
  //    漏掉写盘，界面与文件就此分叉）。
  const pendingKeysRef = useRef<Set<UserPreferenceKey>>(new Set());
  const touchedKeysRef = useRef<Set<UserPreferenceKey>>(new Set());
  const committedValuesRef = useRef<
    Map<UserPreferenceKey, string | number | boolean>
  >(new Map());
  // 首次回包整表回填；之后只补用户没碰过的键（别的端或外部编辑改了文件时仍如实显示）。
  const hydratedRef = useRef(false);

  /**
   * 用配置回填草稿；force = 无条件覆盖（首次加载 / 写盘失败回滚）。
   * 依赖只有「稳定的 setState + ref」：用 useCallback 固定下来，两个 effect 才好
   * 把它列进依赖（否则回包一到就会因为函数身份变化而漏跑/多跑）。
   */
  const hydrateDrafts = useCallback(
    (data: ConfigurationData, force: boolean) => {
      const canWrite = (key: UserPreferenceKey) =>
        force ||
        (!pendingKeysRef.current.has(key) && !touchedKeysRef.current.has(key));
      if (canWrite("language")) setLanguage(data.language ?? "");
      if (canWrite("contextLength")) {
        setContextLength(
          data.contextLength === undefined ? "" : String(data.contextLength),
        );
      }
      if (canWrite("autoMemoryEnabled")) {
        setAutoMemoryEnabled(data.autoMemoryEnabled ?? true);
      }
      if (canWrite("autoMemoryFrequency")) {
        setAutoMemoryFrequency(
          data.autoMemoryFrequency === undefined
            ? ""
            : String(data.autoMemoryFrequency),
        );
      }
      if (canWrite("completionModel")) {
        setCompletionModel(data.completionModel ?? "");
      }
      if (canWrite("completionEnabled")) {
        setCompletionEnabled(data.completionEnabled ?? true);
      }
      if (canWrite("nextEditEnabled")) {
        setNextEditEnabled(data.nextEditEnabled ?? false);
      }
      if (canWrite("enableKnowledgeBase")) {
        setEnableKnowledgeBase(data.enableKnowledgeBase ?? false);
      }
      if (canWrite("enableReplCoreTools")) {
        setEnableReplCoreTools(data.enableReplCoreTools ?? true);
      }
      if (canWrite("viewMode")) {
        // 只认这两个档位；别的写法（含退役的 `"default"`）按未设置处理。
        const mode = data.viewMode;
        setViewMode(mode === "focus" || mode === "verbose" ? mode : "");
      }
    },
    [],
  );

  useEffect(() => {
    if (!configurationData) return;
    const first = !hydratedRef.current;
    hydratedRef.current = true;
    hydrateDrafts(configurationData, first);
  }, [configurationData, hydrateDrafts]);

  // 写盘失败：回滚到上一次生效值。宿主失败时不回发 configurationResponse，因此
  // `configurationData` 仍是写盘前的那份——强制整表回填正好等于撤销本次乐观改动，
  // 界面不会停在「界面是开、文件里是关」的分叉态。
  useEffect(() => {
    if (!configurationError || !configurationData) return;
    pendingKeysRef.current.clear();
    touchedKeysRef.current.clear();
    committedValuesRef.current.clear();
    hydrateDrafts(configurationData, true);
  }, [configurationError, configurationData, hydrateDrafts]);

  // AGENTS.md 内容回填后同步 textarea 草稿。
  //
  // 冲突保存（场景 12）会先收到 `agentsConflict` 信号、再收到重读回来的内容：那时
  // textarea 里还是用户刚写的草稿，而这次回填要把它换成磁盘上的最新内容。所以回填
  // 前先把**即将被覆盖的草稿**存进 conflictDrafts（用户在「恢复我的编辑」里还能拿回
  // 来）。草稿经 ref 镜像读取而不是进依赖数组：把它列进依赖会让 effect 每次键入都
  // 重跑，等于边打字边被回包覆盖。
  useEffect(() => {
    if (userAgentsContent === null) return;
    if (pendingConflictScopesRef.current.delete("user")) {
      const draft = agentsDraftsRef.current.user;
      setConflictDrafts((prev) => ({ ...prev, user: draft }));
    }
    setUserContent(userAgentsContent);
  }, [userAgentsContent]);

  useEffect(() => {
    if (projectAgentsContent === null) return;
    if (pendingConflictScopesRef.current.delete("project")) {
      const draft = agentsDraftsRef.current.project;
      setConflictDrafts((prev) => ({ ...prev, project: draft }));
    }
    setProjectContent(projectAgentsContent);
  }, [projectAgentsContent]);

  useEffect(() => {
    if (localAgentsContent === null) return;
    if (pendingConflictScopesRef.current.delete("local")) {
      const draft = agentsDraftsRef.current.local;
      setConflictDrafts((prev) => ({ ...prev, local: draft }));
    }
    setLocalContent(localAgentsContent);
  }, [localAgentsContent]);

  // 保存被并发校验拒绝：标记该档「下一次回填前先存草稿」，并把宿主重读的窗口
  // 显式记下来（重读本身由父组件把该档内容置回 null 触发——本组件只认 null =
  // 尚未加载，不自己发请求，避免与父组件的加载 effect 各发一次）。
  useEffect(() => {
    if (
      !agentsConflict ||
      agentsConflict.token === seenConflictTokenRef.current
    ) {
      return;
    }
    seenConflictTokenRef.current = agentsConflict.token;
    pendingConflictScopesRef.current.add(agentsConflict.scope);
  }, [agentsConflict]);

  // 项目换了（`workdir` 变化）⇒ 手上这两档草稿属于上一个项目，必须当场作废。
  // 插件端设置页常驻、`workdir` 每次打开都可能换（VS Code / JetBrains 的
  // `settingsState`）；桌面端切项目/会话也会换。不清就把 A 项目的正文停在编辑器里，
  // 用户点保存即落到 B 项目（spec memory-management 场景 6「项目级与个人级必须按
  // 新项目重新读取」）。**用户级不重置**：`~/.wave/AGENTS.md` 与项目无关，同一场景
  // 明确「用户级不重读」。
  //
  // 顺序有意放在下面的加载 effect 之前：本次提交先清草稿 + 请宿主把缓存置回 null
  // （父组件随即重渲染、prop 变 null），下一轮的加载 effect 才算「尚未加载」并按
  // 新 workdir 重新拉取——直接在这里发请求会让同一个项目被拉两次。
  const agentsWorkdirRef = useRef(workdir);
  const resetProjectAgentsRef = useLatestRef(onResetProjectAgentsContent);
  useEffect(() => {
    if (agentsWorkdirRef.current === workdir) return;
    agentsWorkdirRef.current = workdir;
    setProjectContent("");
    setLocalContent("");
    // 冲突草稿同样按项目归属：A 项目里「恢复我的编辑」的那份不属于 B 项目。
    setConflictDrafts((prev) => ({
      ...prev,
      project: undefined,
      local: undefined,
    }));
    pendingConflictScopesRef.current.clear();
    resetProjectAgentsRef.current?.();
  }, [workdir, resetProjectAgentsRef]);

  // 下面三个「进视图就拉一次」的 effect 都经 ref 读回调：父组件（ChatApp）传的
  // 是每次渲染新建的内联箭头，把它列进依赖会让「已发出请求、宿主还没回包」的
  // 窗口里每重渲染一次就再发一次请求（#2533 的偶发重复 getAgentsContent）。
  // 依赖里放的是这几个稳定的 ref，而不是它们当前指向的回调。
  const loadAgentsContentRef = useLatestRef(onLoadAgentsContent);
  const loadProjectSettingsRef = useLatestRef(onLoadProjectSettings);
  const loadConfiguredModelsRef = useLatestRef(onLoadConfiguredModels);

  // 初次进入或切换 tab 时，对应内容尚未加载则请求加载（三档各自按需拉取：
  // 个人级不随项目级一起拉，避免打开设置页就多发一次 RPC）。依赖里的 `workdir`
  // 不触发请求本身（上面那个 effect 已把 prop 清成 null），它保证「停在项目级 tab
  // 上换了项目」时这次重读也会被评估——否则 prop 已是 null 而 effect 不重跑，
  // 编辑器会一直停在空草稿上。
  useEffect(() => {
    if (activeScope === "user") {
      if (userAgentsContent === null) loadAgentsContentRef.current("user");
    } else if (activeScope === "project") {
      if (projectAgentsContent === null) {
        loadAgentsContentRef.current("project");
      }
    } else if (localAgentsContent === null) {
      loadAgentsContentRef.current("local");
    }
  }, [
    activeScope,
    workdir,
    userAgentsContent,
    projectAgentsContent,
    localAgentsContent,
    loadAgentsContentRef,
  ]);

  // 进入「项目设置」视图时按当前活动项目的工作目录重新加载项目级
  // enabledPlugins。每次进入该视图（导航 transition）以及停留其中时工作目录
  // 变化，都重新读取——会话/工作目录切换后重入、外部改动 .wave/settings.json
  // （手动编辑或其他端切换）后重入，均以 host 返回的真实配置刷新开关，不复用
  // 上次缓存的 projectSettings（修复「文件已启用 sdd@builtin:true 而开关仍显示
  // 关闭」的状态矛盾）。触发键不包含 projectSettings 本身：切换成功后 host 回发
  // projectSettings 消息刷新状态，若把回包也当作触发源会 fetch→reply→fetch
  // 死循环。
  const projectViewKeyRef = useRef<string>("");
  const projectViewKey =
    activeNav === "project" ? `project:${workdir ?? ""}` : activeNav;
  useEffect(() => {
    if (projectViewKeyRef.current === projectViewKey) return;
    projectViewKeyRef.current = projectViewKey;
    if (activeNav === "project") {
      loadProjectSettingsRef.current?.();
    }
  }, [projectViewKey, activeNav, workdir, loadProjectSettingsRef]);

  // 进入「全局设置」视图时拉一次补全模型候选（与上面「项目设置」进视图重读同一
  // 模式：只有视图切换触发重读，宿主回包不构成触发源——否则 fetch→reply→fetch
  // 死循环）。宿主未接该命令时不传回调，下拉退化为「只有当前值 + 未设置」；
  // 不渲染补全两行的宿主（桌面端/远端网页）不拉——省一次无消费者的 RPC。
  const completionViewKeyRef = useRef<string>("");
  useEffect(() => {
    if (completionViewKeyRef.current === activeNav) return;
    completionViewKeyRef.current = activeNav;
    if (activeNav === "global" && completionsSupported) {
      loadConfiguredModelsRef.current?.();
    }
  }, [activeNav, completionsSupported, loadConfiguredModelsRef]);

  // 缓存的项目设置仅当其标注的工作目录与当前工作目录一致时才可信：不一致说明
  // 缓存属于另一项目（或早于会话切换），在 host 回发当前项目数据前按未加载
  // 处理（开关禁用）——避免「项目目录提示已切到新项目、开关还短暂显示上个
  // 项目状态」的错位帧。
  const projectSettingsForWorkdir =
    workdir === undefined || projectSettingsWorkdir === workdir
      ? projectSettings
      : undefined;

  const sddEnabled =
    projectSettingsForWorkdir?.enabledPlugins?.["sdd@builtin"] === true;

  // 被组织配置（Remote 组织下发）覆盖的用户偏好键：显示**生效值** + 置灰 + 一句
  // 「由组织配置管理」（spec agent-config 边界说明「用户偏好的层与来源」）。
  // 用户级 `~/.wave/settings.json` 是用户偏好的落点，但生效值可能来自更高层
  // （企业下发的 Remote 配置、机器环境变量）——只读用户文件会让设置页显示的值与
  // 实际生效值分叉。来源为 `env`（机器环境变量）与 `user` 的键仍可编辑。
  const orgManaged = (key: UserPreferenceKey) =>
    configurationData?.preferenceSources?.[key] === "remote";

  // 生效值来自机器环境变量的键：同样显示**生效值**（而不是「未设置」占位符），
  // 但**保持可编辑**——用户级 settings.json 的优先级高于 OS 环境变量，用户在此
  // 保存即写入该文件并覆盖环境变量的值。仅标注来源，不置灰。
  // （`language` 解析链上没有 env 键，故其来源只可能是 remote / user / default。）
  const envManaged = (key: UserPreferenceKey) =>
    configurationData?.preferenceSources?.[key] === "env";

  // 补全模型候选与失效值判定（spec ui/code-completion.md 故事 4 场景 2/4）：
  // 候选清单未回包（空数组）时**不判定失效**——否则会把「列表还没回来」误报成
  // 「模型名已失效」；当前值不在候选里时仍把它作为一项放进下拉，避免受控下拉选
  // 不到值时显示成第一项（原生 select 的 selectedIndex = -1 就是这么渲染的）。
  const completionModelCandidates = configuredModels ?? [];
  const completionModelStale =
    completionModel !== "" &&
    completionModelCandidates.length > 0 &&
    !completionModelCandidates.includes(completionModel);
  const completionModelOptions = [
    ...(completionModel === ""
      ? [{ value: "", label: COMPLETION_MODEL_UNSET_LABEL }]
      : []),
    // 当前值不在候选里（候选还没回包，或模型名已失效）时也作为一项放进去：受控
    // 下拉选不到值会退化成显示第一项/空白，等于把用户已配置的值藏起来。
    ...(completionModel !== "" &&
    !completionModelCandidates.includes(completionModel)
      ? [{ value: completionModel, label: completionModel }]
      : []),
    ...completionModelCandidates.map((model) => ({
      value: model,
      label: model,
    })),
  ];

  // 提交类操作的反馈统一由宿主全局 toast 提示（2026-09-09 拍板，见
  // desktop-settings「设置页反馈语义」），本组件不生成/渲染任何页面内提示文字。
  //
  // 设置页**没有「保存」按钮**（spec agent-config「设置页控件的保存时机」）：开关与
  // 下拉在选中那一刻就把**自己那一键**送出去，数字与文本在失焦或回车时送出——载荷
  // 仍是 diff 语义（省略键 = 不改该键），所以这里没有「整页算 diff」这一步。比较基准
  // 取「该键最后一次提交出去的值」而不是回包里的值：回执可能还没到，拿旧值比较会把
  // 「拨回原位」判成没改、漏掉写盘，界面与文件就此分叉。
  const baseString = (key: UserPreferenceKey, fallback: string): string => {
    const committed = committedValuesRef.current.get(key);
    return typeof committed === "string" ? committed : fallback;
  };
  const baseNumber = (
    key: UserPreferenceKey,
    fallback?: number,
  ): number | undefined => {
    const committed = committedValuesRef.current.get(key);
    return typeof committed === "number" ? committed : fallback;
  };
  const baseBoolean = (key: UserPreferenceKey, fallback: boolean): boolean => {
    const committed = committedValuesRef.current.get(key);
    return typeof committed === "boolean" ? committed : fallback;
  };

  /** 写出一个键（乐观显示由各控件的 setState 先完成）。 */
  const commitValue = (
    key: UserPreferenceKey,
    value: string | number | boolean,
  ) => {
    committedValuesRef.current.set(key, value);
    touchedKeysRef.current.add(key);
    pendingKeysRef.current.delete(key);
    onSave?.({ [key]: value } as ConfigurationData);
  };

  /** 开关：拨动即写；拨回最后一次提交的值 = 文件里已经是它，不产生写盘。 */
  const commitToggle = (
    key: UserPreferenceKey,
    next: boolean,
    fallback: boolean,
  ) => {
    if (next === baseBoolean(key, fallback)) return;
    commitValue(key, next);
  };

  /** 下拉：选中即写；「未设置」项（空串）= 保持未设置，不写该键。 */
  const commitSelect = (
    key: UserPreferenceKey,
    next: string,
    fallback: string,
  ) => {
    if (next === "" || next === baseString(key, fallback)) return;
    commitValue(key, next);
  };

  /** 数字输入：失焦或回车时提交一次（边打字边写会把输入途中的 2 当成真实值）。 */
  const commitNumber = (
    key: UserPreferenceKey,
    draft: string,
    fallback?: number,
  ) => {
    const next = changedNumber(draft, baseNumber(key, fallback));
    if (next !== undefined) commitValue(key, next);
  };

  /** 输入框统一的提交时机：失焦或回车（输入法组合中的 Enter 不算提交）。 */
  const submitOnBlurOrEnter = (submit: () => void) => ({
    onBlur: submit,
    onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Enter" && !event.nativeEvent.isComposing) submit();
    },
  });

  const handleSaveAgents = () => {
    if (!onSaveAgentsContent) return;
    const scope = activeScope;
    // 只读态（未加载 / 读失败 / 无 hash）下保存按钮本身是禁用的，这里再拦一道：
    // 键盘触发或状态竞态时也不能把不可信的内容写回文件。
    if (!isScopeEditable(scope)) return;
    // 新一轮保存取代上一轮的冲突提示（草稿已经在编辑器里了）。
    setConflictDrafts((prev) => ({ ...prev, [scope]: undefined }));
    const expectedHash = expectedHashFor(scope);
    // `undefined` 不传第三个参数：宿主没给读状态时保存载荷与改造前逐字一致。
    if (expectedHash === undefined) {
      onSaveAgentsContent(scope, contentForScope(scope));
    } else {
      onSaveAgentsContent(scope, contentForScope(scope), expectedHash);
    }
  };

  /** 「恢复我的编辑」：把冲突时留住的草稿放回编辑器（hash 已是磁盘最新那份）。 */
  const handleRestoreConflictDraft = (scope: AgentsScope) => {
    const draft = conflictDrafts[scope];
    if (draft === undefined) return;
    setContentForScope(scope, draft);
    setConflictDrafts((prev) => ({ ...prev, [scope]: undefined }));
  };

  const handleToggleSdd = () => {
    if (!onToggleBuiltinPlugin || pluginToggling) return;
    setToggleBase({ settings: projectSettings });
    onToggleBuiltinPlugin("sdd@builtin", !sddEnabled);
  };

  // 返回按钮：mac 真机位于窗口让位行下方单独一行；其余宿主保持左导航首行原布局。
  const backButton = (
    <button type="button" className="settings-back" onClick={onClose}>
      <SettingsBackIcon />
      <span>返回</span>
    </button>
  );

  return (
    <div className="settings-page">
      <div className="settings-layout">
        <aside className="settings-sidebar">
          {/* macOS 隐藏标题栏（spec「macOS 隐藏标题栏」设置页场景 8）：设置页占满
              整个 view 时会话侧边栏被覆盖，系统红绿灯改由设置页自身左导航顶部承接。
              真机形态下导航顶部先渲染一条与侧边栏窗口行同规格（44px）的窗口行——
              行内不放任何控件，整行即红绿灯让位区兼窗口拖拽区（-webkit-app-region:
              drag），背景与导航同色一体无条带；「返回」按钮位于窗口行下方单独一行
              （不与红绿灯同排，左缘与导航项对齐）。进入系统全屏（红绿灯隐藏）时
              让位行整行收起（高度归零、内容上移贴顶），退出全屏恢复。仅
              desktop+darwin 真机渲染（插件端 / Windows / Linux 无窗口 chrome，
              不渲染窗口行，返回按钮保持左导航首行原布局）。 */}
          {isMacHiddenTitlebar() && (
            <div
              className={`settings-window-row${
                fullScreen ? " is-fullscreen" : ""
              }`}
              data-testid="settings-window-row"
            />
          )}
          {backButton}
          <nav className="settings-navigation" aria-label="设置">
            {navGroupsForCurrentHost().map((group) => (
              <div className="settings-nav-group" key={group.label}>
                <h2>{group.label}</h2>
                <div className="settings-nav-items">
                  {group.items.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      className={`settings-nav-item${
                        activeNav === item.key ? " is-active" : ""
                      }`}
                      aria-current={activeNav === item.key ? "page" : undefined}
                      onClick={() => setActiveNav(item.key)}
                    >
                      <item.icon />
                      <span>{item.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </nav>
        </aside>

        <main className="settings-content">
          {activeNav === "global" && (
            <div className="settings-view">
              <header className="settings-page-header">
                <h1>全局设置</h1>
                <p>管理 CodeWave IDE 的界面、模型和基础行为。</p>
              </header>
              <section className="settings-section">
                <div className="settings-section-heading">
                  <h2>基础设置</h2>
                </div>
                <div className="settings-card">
                  <div className="settings-row">
                    <div className="settings-row-copy">
                      <h3>AI 回复语言</h3>
                      <p>设置 AI 回复时使用的语言（技术术语与代码保持原文）</p>
                      {orgManaged("language") && (
                        <p className="settings-row-hint">由组织配置管理</p>
                      )}
                    </div>
                    <div className="settings-control">
                      {/* 未设置态：文件里没有 language 键时用显式项表达（下拉
                          没有 placeholder 语义），选中它 = 保持未设置、保存时
                          不写该键；其默认值与 SDK 解析链末尾的 DEFAULT_LANGUAGE
                          （zh-CN）同串，保证「未设置时显示 ≡ 生效」。一旦文件里
                          写过该键就不再显示此项（不提供「恢复默认」入口）。 */}
                      <SettingsSelect
                        testId="settings-select-language"
                        label="AI 回复语言"
                        value={language}
                        disabled={!configurationData || orgManaged("language")}
                        options={[
                          ...(language === ""
                            ? [{ value: "", label: UNSET_OPTION_LABEL }]
                            : []),
                          { value: "zh-CN", label: "中文" },
                          { value: "en-US", label: "English" },
                        ]}
                        onChange={(next) => {
                          setLanguage(next);
                          commitSelect(
                            "language",
                            next,
                            configurationData?.language ?? "",
                          );
                        }}
                      />
                    </div>
                  </div>
                  <div className="settings-row">
                    <div className="settings-row-copy">
                      <h3>上下文长度</h3>
                      <p>设置新对话默认可以使用的最大上下文长度</p>
                      {/* 可见说明：该值落在全局 env.WAVE_CONTEXT_WINDOW，当前
                          模型自带上下文上限时会以模型配置为准（spec agent-config
                          边界说明「上下文长度的落点」）——避免被误解为设置失效。 */}
                      <p className="settings-row-hint">
                        全局默认；当前模型自带上下文上限时以模型配置为准
                      </p>
                      {orgManaged("contextLength") && (
                        <p className="settings-row-hint">由组织配置管理</p>
                      )}
                      {envManaged("contextLength") && (
                        <p className="settings-row-hint">{ENV_SOURCE_HINT}</p>
                      )}
                    </div>
                    <div className="settings-number-control">
                      {/* 未设置态：文件里没有 env.WAVE_CONTEXT_WINDOW 时留空 +
                          placeholder 显示系统默认（跟随模型配置；SDK 兜底
                          200000 = 200k），保存时不写该键——系统环境里已设的
                          WAVE_CONTEXT_WINDOW 因而不被「随手保存」钉住。
                          被组织配置覆盖时显示的是**生效值**并置灰（不可编辑）。 */}
                      <input
                        className="settings-number-input"
                        type="number"
                        aria-label="上下文长度"
                        min={16}
                        max={1000}
                        step={16}
                        placeholder={CONTEXT_LENGTH_PLACEHOLDER}
                        value={contextLength}
                        disabled={
                          !configurationData || orgManaged("contextLength")
                        }
                        onChange={(e) => {
                          // 只改本地草稿：打字途中不写盘，失焦或回车才提交一次
                          pendingKeysRef.current.add("contextLength");
                          setContextLength(e.target.value);
                        }}
                        {...submitOnBlurOrEnter(() =>
                          commitNumber(
                            "contextLength",
                            contextLength,
                            configurationData?.contextLength,
                          ),
                        )}
                      />
                      <span>K</span>
                    </div>
                  </div>
                  {/* 代码补全两行（spec ui/code-completion.md 故事 4–5）：开关是行内
                      补全的总闸（缺省为开、不做占位态），模型是补全专用模型（未设置时
                      跟随快速模型）。二者与上面的语言/上下文长度同属一份用户偏好、
                      同一个落点：各自在改动发生时只提交自己那一键（diff 载荷）。
                      候选清单与对话模型同源，进本视图时拉一次。
                      只在本宿主真的提供补全时才渲染（桌面端/远端网页没有编辑器，
                      见上面的 completionsSupported 与 spec 边界情况「补全设置行的
                      宿主范围」）——非补全宿主下这两行整体缺席，连行位置都不占。 */}
                  {completionsSupported && (
                    <>
                      <div className="settings-row">
                        <div className="settings-row-copy">
                          <h3>代码补全</h3>
                          <p>
                            在编辑器里停顿后自动给出行内续写建议，按 Tab 采纳
                          </p>
                        </div>
                        <div className="settings-control">
                          <label className="settings-switch">
                            <input
                              type="checkbox"
                              aria-label="代码补全"
                              checked={completionEnabled}
                              disabled={!configurationData}
                              onChange={(e) => {
                                const next = e.target.checked;
                                setCompletionEnabled(next);
                                commitToggle(
                                  "completionEnabled",
                                  next,
                                  configurationData?.completionEnabled ?? true,
                                );
                              }}
                            />
                            <span className="settings-switch-slider"></span>
                          </label>
                        </div>
                      </div>
                      <div className="settings-row">
                        <div className="settings-row-copy">
                          <h3>下一步编辑建议</h3>
                          <p>
                            依据你刚才的改动，预测下一处该改的代码，按 Tab 采纳
                          </p>
                        </div>
                        <div className="settings-control">
                          <label className="settings-switch">
                            <input
                              type="checkbox"
                              aria-label="下一步编辑建议"
                              checked={nextEditEnabled}
                              disabled={!configurationData}
                              onChange={(e) => {
                                const next = e.target.checked;
                                setNextEditEnabled(next);
                                commitToggle(
                                  "nextEditEnabled",
                                  next,
                                  configurationData?.nextEditEnabled ?? false,
                                );
                              }}
                            />
                            <span className="settings-switch-slider"></span>
                          </label>
                        </div>
                      </div>
                      <div className="settings-row">
                        <div className="settings-row-copy">
                          <h3>补全模型</h3>
                          <p>行内补全使用的模型，建议选低延迟的补全专用模型</p>
                          {envManaged("completionModel") && (
                            <p className="settings-row-hint">
                              {ENV_SOURCE_HINT}
                            </p>
                          )}
                          {completionModelStale && (
                            <p
                              className="settings-row-hint"
                              data-testid="completion-model-stale-hint"
                            >
                              {COMPLETION_MODEL_STALE_HINT}
                            </p>
                          )}
                        </div>
                        <div className="settings-control">
                          {/* 未设置态：文件里没有 completionModel 键时用显式项表达（下拉
                              没有 placeholder 语义），选中它 = 保持未设置、保存时不写该
                              键；其文案里的「跟随快速模型」= SDK 解析链末尾的回落目标。 */}
                          <SettingsSelect
                            testId="settings-select-completion-model"
                            label="补全模型"
                            value={completionModel}
                            disabled={!configurationData}
                            options={completionModelOptions}
                            onChange={(next) => {
                              setCompletionModel(next);
                              commitSelect(
                                "completionModel",
                                next,
                                configurationData?.completionModel ?? "",
                              );
                            }}
                          />
                        </div>
                      </div>
                    </>
                  )}
                  {/* 企业知识库开关（spec core/agent-config.md「企业知识库开关」故事）：
                      默认关、不做未设置占位态（真实默认就是关，三态开关更难用）；
                      组织托管时显示生效值并置灰。三端都渲染——它不是编辑器专属能力，
                      与上面受 completionsSupported 门禁的补全行不同。 */}
                  <div className="settings-row">
                    <div className="settings-row-copy">
                      <h3>企业知识库</h3>
                      <p>让 AI 检索本企业上传的文档来回答问题</p>
                      {orgManaged("enableKnowledgeBase") && (
                        <p className="settings-row-hint">由组织配置管理</p>
                      )}
                    </div>
                    <div className="settings-control">
                      <label className="settings-switch">
                        <input
                          type="checkbox"
                          aria-label="企业知识库"
                          checked={enableKnowledgeBase}
                          disabled={
                            !configurationData ||
                            orgManaged("enableKnowledgeBase")
                          }
                          onChange={(e) => {
                            const next = e.target.checked;
                            setEnableKnowledgeBase(next);
                            commitToggle(
                              "enableKnowledgeBase",
                              next,
                              configurationData?.enableKnowledgeBase ?? false,
                            );
                          }}
                        />
                        <span className="settings-switch-slider"></span>
                      </label>
                    </div>
                  </div>
                  {/* 核心工具收进 REPL（Code Mode）（spec core/repl-tool.md「设置页里的核心
                      工具收进 REPL（Code Mode）」）：键 enableReplCoreTools，默认开、不做未设置
                      占位态。总开关 enableRepl 不进设置页，因此这一行不因它为 false
                      置灰——那会给出一个本页解除不了的禁用态。 */}
                  <div className="settings-row">
                    <div className="settings-row-copy">
                      <h3>核心工具收进 REPL（Code Mode）</h3>
                      <p>把读写与命令工具收进 REPL，由脚本统一调用</p>
                      {orgManaged("enableReplCoreTools") && (
                        <p className="settings-row-hint">由组织配置管理</p>
                      )}
                    </div>
                    <div className="settings-control">
                      <label className="settings-switch">
                        <input
                          type="checkbox"
                          aria-label="核心工具收进 REPL（Code Mode）"
                          checked={enableReplCoreTools}
                          disabled={
                            !configurationData ||
                            orgManaged("enableReplCoreTools")
                          }
                          onChange={(e) => {
                            const next = e.target.checked;
                            setEnableReplCoreTools(next);
                            commitToggle(
                              "enableReplCoreTools",
                              next,
                              configurationData?.enableReplCoreTools ?? true,
                            );
                          }}
                        />
                        <span className="settings-switch-slider"></span>
                      </label>
                    </div>
                  </div>
                </div>
              </section>
              {/* 「聊天显示」区块（spec ui/focus-view.md 场景 1）：聚焦视图的唯一
                  入口 —— 聊天界面上不挂按钮（输入框工具行与聊天顶栏都试过，均被
                  否：前者的按钮已经排满，后者在桌面端本来就是「展开面板」一颗，
                  2026-11-27 用户拍板）。独立成节、不塞进「基础设置」：它不改模型
                  行为，只改「这段对话怎么显示」。形态与「桌面端设置」同构，用一级
                  h2 分节——卡内的 settings-row-group-title 是桌面端「系统通知」
                  那一档内部的二级小字，不是通用分组形态，别拿它开小组。 */}
              <section className="settings-section">
                <div className="settings-section-heading">
                  <h2>聊天显示</h2>
                </div>
                <div className="settings-card">
                  <div className="settings-row">
                    <div className="settings-row-copy">
                      <h3>视图档位</h3>
                      <p>收起过程块，或看完整转录</p>
                      {orgManaged("viewMode") && (
                        <p className="settings-row-hint">由组织配置管理</p>
                      )}
                    </div>
                    <div className="settings-control">
                      {/* 未设置态与「AI 回复语言」同一口径：文件里没有 viewMode 时
                          用显式项表达，选中它 = 保持未设置、不写该键；一旦写过该键就
                          不再显示此项。 */}
                      <SettingsSelect
                        testId="settings-select-view-mode"
                        label="视图档位"
                        value={viewMode}
                        disabled={!configurationData || orgManaged("viewMode")}
                        options={[
                          ...(viewMode === ""
                            ? [{ value: "", label: VIEW_MODE_UNSET_LABEL }]
                            : []),
                          ...VIEW_MODE_OPTIONS,
                        ]}
                        onChange={(next) => {
                          setViewMode(next);
                          commitSelect(
                            "viewMode",
                            next,
                            configurationData?.viewMode ?? "",
                          );
                        }}
                      />
                    </div>
                  </div>
                </div>
              </section>
              {/* 「桌面端设置」区块（仅桌面端渲染，见 spec desktop-settings
                  场景 3）：主题与「接收 Beta 版更新」为桌面端独有的本地偏好——经
                  host 直连通道（setThemeSource / setUpdateChannel）持久化于桌面
                  configStore，不走 stdio updateConfiguration/共享 settings.json，
                  选择即时生效、无「保存」按钮。2026-09-08 拍板从「基础设置」拆出。
                  「系统通知」分组（spec desktop-notifications.md 故事 3）同属此档：
                  经 setNotificationSettings 持久化于同一 configStore，三类等级
                  （回合完成只有两档）+ 提示音下拉 + 「通知时提醒我」开关；插件端
                  收不到 desktopNotificationSettings 广播，不渲染。 */}
              {(themeSource !== undefined ||
                updateChannel !== undefined ||
                keepAwakeSettings !== undefined ||
                notificationLevels !== undefined) && (
                <section className="settings-section">
                  <div className="settings-section-heading">
                    <h2>桌面端设置</h2>
                  </div>
                  <div className="settings-card">
                    {themeSource !== undefined && (
                      <div className="settings-row">
                        <div className="settings-row-copy">
                          <h3>主题</h3>
                          <p>选择应用的显示外观，跟随系统或固定浅色/深色</p>
                        </div>
                        <div className="settings-control">
                          <SettingsSelect
                            testId="settings-select-theme"
                            label="主题"
                            value={theme}
                            options={THEME_OPTIONS}
                            onChange={(next) => {
                              const source = next as ThemeSource;
                              setDraftTheme(source);
                              onThemeChange?.(source);
                            }}
                          />
                        </div>
                      </div>
                    )}
                    {updateChannel !== undefined && (
                      <div className="settings-row">
                        <div className="settings-row-copy">
                          <h3>接收 Beta 版更新</h3>
                          <p>
                            {serverUrl
                              ? "开启后自动更新将接收测试版通道（Beta）分发的版本"
                              : "登录后可接收测试版更新"}
                          </p>
                        </div>
                        <label className="settings-switch">
                          <input
                            type="checkbox"
                            aria-label="接收 Beta 版更新"
                            checked={channel === "beta"}
                            disabled={!serverUrl}
                            onChange={(e) => {
                              // 置灰（未登录、无 serverUrl）时不可切换——disabled
                              // 已阻止真实点击，此处防御 label 激活路径或自动化
                              // 事件直接派发造成的状态漂移（spec 场景 2）。
                              if (!serverUrl) return;
                              const next: UpdateChannel = e.target.checked
                                ? "beta"
                                : "stable";
                              setDraftChannel(next);
                              onUpdateChannelChange?.(next);
                            }}
                          />
                          <span className="settings-switch-slider"></span>
                        </label>
                      </div>
                    )}
                    {notificationLevels !== undefined && (
                      <>
                        <div className="settings-row-group-title">系统通知</div>
                        {NOTIFICATION_ROWS.map((row) => (
                          <div className="settings-row" key={row.channel}>
                            <div className="settings-row-copy">
                              <h3>{row.title}</h3>
                              <p>{row.description}</p>
                            </div>
                            <div className="settings-control">
                              <SettingsSelect
                                testId={`settings-select-notification-${row.channel}`}
                                label={`${row.title}提醒`}
                                value={notificationLevels[row.channel]}
                                options={
                                  row.channel === "idle"
                                    ? NOTIFICATION_LEVEL_OPTIONS_IDLE
                                    : NOTIFICATION_LEVEL_OPTIONS
                                }
                                onChange={(next) =>
                                  onNotificationLevelsChange?.({
                                    [row.channel]: next as NotificationLevel,
                                  })
                                }
                              />
                            </div>
                          </div>
                        ))}
                        <div className="settings-row">
                          <div className="settings-row-copy">
                            <h3>提示音</h3>
                            <p>系统通知弹出时播放提示音</p>
                          </div>
                          <div className="settings-control">
                            <SettingsSelect
                              testId="settings-select-notification-sound"
                              label="提示音"
                              value={notificationSound ?? "system"}
                              options={NOTIFICATION_SOUND_OPTIONS}
                              onChange={(next) =>
                                onNotificationSoundChange?.(
                                  next as NotificationSound,
                                )
                              }
                            />
                          </div>
                        </div>
                        <div className="settings-row">
                          <div className="settings-row-copy">
                            <h3>通知时提醒我</h3>
                            <p>
                              {notificationLevels.permission === "off" &&
                              notificationLevels.question === "off"
                                ? "权限请求和回答提问都是「关闭」，这条不会触发"
                                : "窗口不在前台时，弹跳 Dock 图标（macOS）/ 闪烁任务栏按钮（Windows）"}
                            </p>
                          </div>
                          <label className="settings-switch">
                            <input
                              type="checkbox"
                              aria-label="通知时提醒我"
                              data-testid="settings-switch-notification-draw-attention"
                              checked={notificationDrawAttention ?? false}
                              disabled={
                                notificationLevels.permission === "off" &&
                                notificationLevels.question === "off"
                              }
                              onChange={(e) => {
                                // 置灰时不可切换（spec 故事 3 场景 7）：disabled 已
                                // 挡住真实点击，这里再挡一次自动化派发。
                                if (
                                  notificationLevels.permission === "off" &&
                                  notificationLevels.question === "off"
                                ) {
                                  return;
                                }
                                onNotificationDrawAttentionChange?.(
                                  e.target.checked,
                                );
                              }}
                            />
                            <span className="settings-switch-slider"></span>
                          </label>
                        </div>
                      </>
                    )}
                    {/* 保活三开关（spec desktop-keep-awake.md 故事 1）：总开关
                        只放行不产生占用。关着时两个细化项**不渲染**（场景 3），
                        「电池供电时也保持」还挂在「工作时保持电脑唤醒」下面
                        （缩进子项，故事 3 场景 6）—— 取值照旧记在本地偏好里，
                        重新打开按原选择生效。初值 null = 快照还没到，整组不渲染。 */}
                    {keepAwakeSettings != null && (
                      <>
                        <div className="settings-row-group-title">保持唤醒</div>
                        <div className="settings-row">
                          <div className="settings-row-copy">
                            <h3>保持电脑唤醒</h3>
                            <p>
                              会话工作时阻止电脑进入空闲休眠；不会阻止屏幕关闭，也不会阻止合盖休眠
                            </p>
                          </div>
                          <label className="settings-switch">
                            <input
                              type="checkbox"
                              aria-label="保持电脑唤醒"
                              data-testid="settings-switch-keep-awake-enabled"
                              checked={keepAwakeSettings.enabled}
                              onChange={(e) =>
                                onKeepAwakeChange?.({
                                  enabled: e.target.checked,
                                })
                              }
                            />
                            <span className="settings-switch-slider"></span>
                          </label>
                        </div>
                        {keepAwakeSettings.enabled && (
                          <>
                            <div className="settings-row settings-row-nested">
                              <div className="settings-row-copy">
                                <h3>工作时保持电脑唤醒</h3>
                                <p>
                                  会话有正在进行的模型调用、工具执行或后台任务时保持唤醒
                                </p>
                              </div>
                              <label className="settings-switch">
                                <input
                                  type="checkbox"
                                  aria-label="工作时保持电脑唤醒"
                                  data-testid="settings-switch-keep-awake-working"
                                  checked={keepAwakeSettings.whileWorking}
                                  onChange={(e) =>
                                    onKeepAwakeChange?.({
                                      whileWorking: e.target.checked,
                                    })
                                  }
                                />
                                <span className="settings-switch-slider"></span>
                              </label>
                            </div>
                            {keepAwakeSettings.whileWorking && (
                              <div className="settings-row settings-row-nested-deep">
                                <div className="settings-row-copy">
                                  <h3>电池供电时也保持</h3>
                                  <p>
                                    用电池供电时也保持唤醒；关掉后拔掉电源立即允许休眠
                                  </p>
                                </div>
                                <label className="settings-switch">
                                  <input
                                    type="checkbox"
                                    aria-label="电池供电时也保持"
                                    data-testid="settings-switch-keep-awake-on-battery"
                                    checked={keepAwakeSettings.onBattery}
                                    onChange={(e) =>
                                      onKeepAwakeChange?.({
                                        onBattery: e.target.checked,
                                      })
                                    }
                                  />
                                  <span className="settings-switch-slider"></span>
                                </label>
                              </div>
                            )}
                          </>
                        )}
                      </>
                    )}
                  </div>
                </section>
              )}
            </div>
          )}

          {activeNav === "project" && (
            <div className="settings-view">
              <header className="settings-page-header">
                <h1>项目设置</h1>
                <p>管理当前项目的专属配置。</p>
              </header>
              <section className="settings-section">
                <div className="settings-section-heading">
                  <h2>内置插件</h2>
                </div>
                <div className="settings-card">
                  <div className="settings-row">
                    <div className="settings-row-copy">
                      <h3>SDD（规格驱动开发）</h3>
                      <p>自动创建或更新功能规格说明，切换后重新加载生效</p>
                    </div>
                    <label className="settings-switch">
                      <input
                        type="checkbox"
                        aria-label="启用 SDD 插件"
                        checked={sddEnabled}
                        disabled={pluginToggling || !projectSettingsForWorkdir}
                        onChange={handleToggleSdd}
                      />
                      <span className="settings-switch-slider"></span>
                    </label>
                  </div>
                </div>
              </section>
            </div>
          )}

          {activeNav === "personalization" && (
            <div className="settings-view">
              <header className="settings-page-header">
                <h1>记忆</h1>
                <p>配置用户级、项目级和个人级 AGENTS.md，以及自动记忆规则。</p>
              </header>
              <section className="settings-section">
                <div className="settings-section-heading">
                  <h2>AGENTS.md</h2>
                  <p>通过文本内容定义 AI 的长期工作规则</p>
                </div>
                <div className="settings-card agents-card">
                  <div
                    className="settings-tabs"
                    role="tablist"
                    aria-label="规则范围"
                  >
                    {AGENTS_SCOPES.map((scope) => (
                      <button
                        key={scope}
                        type="button"
                        role="tab"
                        aria-selected={activeScope === scope}
                        className={`settings-tab${
                          activeScope === scope ? " is-active" : ""
                        }`}
                        onClick={() => setActiveScope(scope)}
                      >
                        {AGENTS_SCOPE_LABELS[scope]}
                      </button>
                    ))}
                  </div>
                  {activeScope === "local" && (
                    <p className="agents-local-hint">
                      个人级记忆只对本项目生效、不进 git；请确认 .gitignore
                      已包含 AGENTS.local.md，避免把它提交进仓库。
                    </p>
                  )}
                  {agentsEditorStatusText(activeScope) !== null && (
                    <p
                      className={`agents-editor-status is-${editorModeFor(activeScope)}`}
                      role="status"
                    >
                      {agentsEditorStatusText(activeScope)}
                    </p>
                  )}
                  {conflictDrafts[activeScope] !== undefined && (
                    <div className="agents-editor-conflict" role="status">
                      <span>
                        该文件在编辑器打开期间被外部修改过，这次保存已被拒绝，已重新加载磁盘上的最新内容。你刚才的编辑仍然保留，可以恢复后再保存。
                      </span>
                      <button
                        type="button"
                        className="agents-editor-restore"
                        onClick={() => handleRestoreConflictDraft(activeScope)}
                      >
                        恢复我的编辑
                      </button>
                    </div>
                  )}
                  <div className="agents-editor">
                    <textarea
                      className="settings-textarea"
                      aria-label={`${AGENTS_SCOPE_LABELS[activeScope]} AGENTS.md 内容`}
                      value={contentForScope(activeScope)}
                      readOnly={!isScopeEditable(activeScope)}
                      disabled={agentsSaving}
                      onChange={(e) =>
                        setContentForScope(activeScope, e.target.value)
                      }
                    />
                    <div className="settings-actions">
                      <button
                        type="button"
                        className="settings-save-btn"
                        disabled={
                          !onSaveAgentsContent ||
                          agentsSaving ||
                          !isScopeEditable(activeScope)
                        }
                        onClick={handleSaveAgents}
                      >
                        保存{AGENTS_SCOPE_LABELS[activeScope]}配置
                      </button>
                    </div>
                  </div>
                </div>
              </section>

              <section className="settings-section">
                <div className="settings-section-heading">
                  <h2>自动记忆规则</h2>
                </div>
                <div className="settings-card memory-card">
                  <div className="settings-row">
                    <div className="settings-row-copy">
                      <h3>开启自动记忆</h3>
                      <p>自动从对话中提取稳定偏好并写入记忆，默认开启</p>
                      {orgManaged("autoMemoryEnabled") && (
                        <p className="settings-row-hint">由组织配置管理</p>
                      )}
                      {envManaged("autoMemoryEnabled") && (
                        <p className="settings-row-hint">{ENV_SOURCE_HINT}</p>
                      )}
                    </div>
                    <label className="settings-switch">
                      <input
                        type="checkbox"
                        aria-label="开启自动记忆"
                        checked={autoMemoryEnabled}
                        disabled={
                          !configurationData || orgManaged("autoMemoryEnabled")
                        }
                        onChange={(e) => {
                          const next = e.target.checked;
                          setAutoMemoryEnabled(next);
                          commitToggle(
                            "autoMemoryEnabled",
                            next,
                            configurationData?.autoMemoryEnabled ?? true,
                          );
                        }}
                      />
                      <span className="settings-switch-slider"></span>
                    </label>
                  </div>
                  <div className="settings-row">
                    <div className="settings-row-copy">
                      <h3>触发记忆提取会话轮次</h3>
                      <p>达到指定对话轮次后执行记忆提取，默认 1 轮</p>
                      {orgManaged("autoMemoryFrequency") && (
                        <p className="settings-row-hint">由组织配置管理</p>
                      )}
                      {envManaged("autoMemoryFrequency") && (
                        <p className="settings-row-hint">{ENV_SOURCE_HINT}</p>
                      )}
                    </div>
                    <div className="memory-turns">
                      {/* 未设置态：文件里没有 autoMemoryFrequency 时留空 +
                          placeholder 显示系统默认（1 轮），保存时不写该键。
                          开关一行刻意不做占位态（真实默认即「开」，三态更难用，
                          spec agent-config 场景 7）。
                          被组织配置覆盖时显示的是**生效值**并置灰（不可编辑）。 */}
                      <input
                        className="settings-number-input memory-turns-input"
                        type="number"
                        aria-label="触发记忆提取会话轮次"
                        min={1}
                        max={100}
                        placeholder={AUTO_MEMORY_FREQUENCY_PLACEHOLDER}
                        value={autoMemoryFrequency}
                        disabled={
                          !configurationData ||
                          orgManaged("autoMemoryFrequency")
                        }
                        onChange={(e) => {
                          pendingKeysRef.current.add("autoMemoryFrequency");
                          setAutoMemoryFrequency(e.target.value);
                        }}
                        {...submitOnBlurOrEnter(() =>
                          commitNumber(
                            "autoMemoryFrequency",
                            autoMemoryFrequency,
                            configurationData?.autoMemoryFrequency,
                          ),
                        )}
                      />
                      <span>轮</span>
                    </div>
                  </div>
                </div>
              </section>
            </div>
          )}

          {activeNav === "plugins" && <SettingsPluginView vscode={vscode} />}

          {/* 远程控制：视图自己拥有与宿主的对话（每秒轮询 + requestId 关联），
              所以「挂载即轮询、切走即卸载」正好等于「只在激活时轮询」——各视图
              都是按导航项条件渲染的，这里不需要额外的 active 判断。 */}
          {activeNav === "remoteControl" && (
            <SettingsRemoteControlView vscode={vscode} />
          )}

          {activeNav === "subagents" && (
            <SettingsSubagentsView
              vscode={vscode}
              workdir={workdir}
              onPrefillPrompt={onPrefillPrompt}
            />
          )}

          {activeNav === "skills" && (
            <SettingsSkillsView
              vscode={vscode}
              workdir={workdir}
              onPrefillPrompt={onPrefillPrompt}
            />
          )}

          {activeNav === "hooks" && (
            <SettingsHooksView
              vscode={vscode}
              workdir={workdir}
              onPrefillPrompt={onPrefillPrompt}
            />
          )}

          {activeNav === "mcp" && (
            <SettingsMcpView
              vscode={vscode}
              workdir={workdir}
              onPrefillPrompt={onPrefillPrompt}
              initialScope={
                mcpFocus ? (mcpFocus.scope ?? "project") : undefined
              }
              focusServer={mcpFocus?.name}
            />
          )}
        </main>
      </div>
    </div>
  );
};

export default SettingsPage;
