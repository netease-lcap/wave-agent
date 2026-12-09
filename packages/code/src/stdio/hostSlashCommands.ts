/**
 * The **one** table of host-local slash commands (spec ui/slash-commands.md
 * 「弹窗里的宿主命令只有一份表——由服务端下发并按入口过滤」).
 *
 * These are the commands a front end handles itself — it opens a dialog, a
 * settings page or a panel, or it intercepts the text before it reaches the
 * agent. They are not registered with the SDK, so they cannot come from
 * `agent.getSlashCommands()`; before this table existed each host carried its
 * own copy (desktop 17, VS Code 18, JetBrains 17 — differing on `/clear` and
 * `/config` only) and the phone page carried none, which is why the same
 * command was visible on the computer and had to be typed by hand on the phone.
 *
 * It lives here, next to `AgentBridge`, because that is the one place every
 * front end already talks to: the daemon and each GUI's `--stdio` child serve
 * the popup from it, the phone's requests land on it, and JetBrains — which
 * cannot import TypeScript at all — reads it as JSON over the same RPC.
 *
 * **What each entry claims**: `surfaces` is the set of front ends that really
 * implement it. It is a capability statement, not a label: an entry listed for
 * a surface that has no handling behind it produces exactly the defect spec
 * remote/remote-web.md 场景 21 forbids — a row in the popup that does nothing
 * when picked. `hostSlashCommands.test.ts` pins each surface's set, and the
 * remote-page set is also cross-checked there against the remote allowlist,
 * which is the other half of the same promise (popup lists it ⇒ picking it
 * works).
 */

import type { HostSurface, SlashCommandInfo } from "wave-agent-sdk/types";

/** Which front ends a command is offered to. */
type Surfaces = readonly HostSurface[];

interface HostSlashCommandSpec {
  id: string;
  description: string;
  /** Absent = insert `/name ` and let the user finish (only `/btw` today). */
  runOnSelect?: boolean;
  /** 插入型命令的参数提示，只在 `runOnSelect` 缺席时有意义（选中即执行的命令
   *  没有「等用户补参数」这一步）。 */
  argumentHint?: string;
  surfaces: Surfaces;
}

/** Everyone's entries — `/clear` being the one that is not quite everyone's. */
const ALL: Surfaces = ["desktop", "vscode", "jetbrains", "remote-page"];

/** The GUIs that own a settings page / marketplace / panel — not the phone. */
const GUIS: Surfaces = ["desktop", "vscode", "jetbrains"];

/**
 * The table, in popup order. Order matters: the popup appends these after the
 * SDK's own commands and renders them as given, so the machine also decides
 * where a command sits. This is the order the two GUI hosts already used.
 */
export const HOST_SLASH_COMMANDS: readonly HostSlashCommandSpec[] = [
  // ── 需要宿主界面的：只有桌面端与 IDE 有承载它们的页面 ──
  {
    id: "config",
    description: "打开配置设置",
    runOnSelect: true,
    // JB 的设置页在自己的菜单里，没有这条入口；远控页没有设置页。
    surfaces: ["desktop", "vscode"],
  },
  {
    id: "plugin",
    description: "打开插件市场",
    runOnSelect: true,
    surfaces: GUIS,
  },
  {
    id: "reload-plugins",
    description: "就地重载插件（不重启对话）",
    runOnSelect: true,
    surfaces: GUIS,
  },
  {
    id: "mcp",
    description: "打开 MCP 服务器管理",
    runOnSelect: true,
    surfaces: GUIS,
  },
  {
    // 记忆的编辑面在设置页（左导航「记忆」）：三档 AGENTS.md 编辑器 + 自动记忆
    // 规则。它与 `/mcp` `/agents` 同族——「打开某个管理界面」，不是会话内动作，
    // 所以远控页不列（那一页没有设置页）。
    id: "memory",
    description: "编辑记忆文件（AGENTS.md）",
    runOnSelect: true,
    surfaces: GUIS,
  },

  // ── 页面也能执行的：背后是会话内的方法，不需要编辑器与文件系统 ──
  {
    id: "status",
    description: "查看当前状态",
    runOnSelect: true,
    surfaces: ALL,
  },
  {
    id: "context",
    description: "查看上下文窗口的构成",
    runOnSelect: true,
    // 四个前端都能执行：面板只是把宿主自己 agent 的 `getContextBreakdown()`
    // 转成一段只读构成表，不需要编辑器、文件系统或面板机制。
    surfaces: ALL,
  },
  {
    id: "remote-control",
    description: "远程控制（用手机接管本机会话）",
    runOnSelect: true,
    // 远控页不列它：那一页就是二维码指向的东西，给自己开一个入口是自我指涉。
    surfaces: GUIS,
  },
  {
    id: "clear",
    description: "清除对话历史并重置会话",
    runOnSelect: true,
    // 桌面端整端移除了 `/clear`（2026-09-05 拍板，见 clear-command.md 与
    // remote/remote-web.md 场景 21）。
    surfaces: ["vscode", "jetbrains", "remote-page"],
  },
  {
    id: "compact",
    description: "手动压缩对话历史",
    runOnSelect: true,
    surfaces: ALL,
  },
  {
    id: "tasks",
    description: "查看后台任务",
    runOnSelect: true,
    surfaces: ALL,
  },
  {
    id: "diff",
    description: "查看工作区改动",
    runOnSelect: true,
    // 只有桌面端：差异面板长在右侧面板槽位里（那槽位只在桌面端渲染），
    // VS Code / JetBrains 用编辑器自己的 diff 视图，远控页没有面板机制。
    surfaces: ["desktop"],
  },
  {
    id: "export",
    description: "导出当前会话的转录",
    runOnSelect: true,
    // 只有桌面端：它落的是一个 `tar.gz` 归档，要靠主进程的原生「保存」对话框与
    // `shell.showItemInFolder`（spec commands/export-command.md）。插件端与远控页
    // 没有这两样东西；CLI 有自己的 `/export`（纯文本 + 剪贴板），不走这张表。
    surfaces: ["desktop"],
  },
  {
    id: "workflows",
    // 与 `/tasks` 都落到后台任务面（spec multi-agent/workflow.md「工作流管理入口」）。
    description: "在后台任务里查看工作流运行",
    runOnSelect: true,
    surfaces: ALL,
  },
  {
    id: "agents",
    description: "查看可用 agents",
    runOnSelect: true,
    surfaces: GUIS,
  },
  {
    id: "skills",
    description: "查看可用技能",
    runOnSelect: true,
    surfaces: GUIS,
  },
  {
    id: "hooks",
    description: "查看已配置钩子",
    runOnSelect: true,
    surfaces: GUIS,
  },
  {
    id: "rewind",
    description: "回退到之前的用户消息",
    runOnSelect: true,
    surfaces: ALL,
  },
  {
    // 与操作条上的「Fork」同一个机制，只是不带切点：整段复制到末尾
    // （spec commands/branch-command.md「在界面里也能整段另开一条」）。
    // 不带参数——标题按「<原标题> (Branch)」自动取，改名走 /rename；所以也没有
    // argumentHint（那是「等用户补参数」的插入型才有的东西）。
    id: "branch",
    description: "复制整段对话到一条新会话并切过去",
    runOnSelect: true,
    surfaces: ALL,
  },
  // `/model` 不在这里：模型入口自 2026-10-21 起是输入卡片底栏的选择器（见 spec
  // ui/model-selection.md），桌面 / IDE / 远控页都不再有这条命令；CLI 的 TUI 没有
  // 底栏，因此 `/model` 只留在它自己的命令表里（packages/code 的 AVAILABLE_COMMANDS）。
  {
    id: "resume",
    description: "恢复历史对话",
    runOnSelect: true,
    // 桌面端 / IDE 与 daemon、GUI 的 `--stdio` 子进程都能执行它；**前台 CLI 那
    // 个承接进程不能**（它只有一条会话槽位，恢复磁盘会话等于把用户正看着的那条
    // 换掉）——所以这一条是表第一次出现「入口一致、宿主再收窄」：这里给的是
    // `remote-page` 的上限，`RemoteControlCliHost` 在回包前删掉它（见
    // `remoteControlCliHost.ts` 的 `getSlashCommands`）。桌面侧栏与远控页的取数
    // 不同：侧栏只报进程内活会话，`/resume` 才是磁盘历史会话的入口。
    surfaces: ALL,
  },
  {
    id: "btw",
    description: "旁路提问（不进入聊天记录）",
    // 不标 `runOnSelect`：选中后只把 `/btw ` 插进输入框，等用户补问题
    // （spec ui/btw-command.md）。
    argumentHint: "[你的问题]",
    surfaces: ALL,
  },
  {
    id: "plan",
    description: "启用规划模式或查看当前方案",
    runOnSelect: true,
    // 页面上没有计划预览面板，计划正文渲染在 ExitPlanMode 的审批卡里。
    surfaces: GUIS,
  },
  {
    id: "focus",
    description: "切换聚焦视图（只对当前对话生效）",
    runOnSelect: true,
    // 四端都实现：折叠是 webview 自己的渲染（spec ui/focus-view.md 场景 1），
    // 不依赖编辑器、文件系统或面板机制，所以远控页也列。持久默认是设置页的
    // 「聚焦视图」那一行（settings.json 顶层 `viewMode`），这条只管当前会话。
    surfaces: ALL,
    argumentHint: "[on|off]",
  },
];

/** The table as one surface sees it, already in wire shape. */
export function hostSlashCommandsFor(surface: HostSurface): SlashCommandInfo[] {
  return HOST_SLASH_COMMANDS.filter((command) =>
    command.surfaces.includes(surface),
  ).map((command) => ({
    id: command.id,
    name: command.id,
    description: command.description,
    ...(command.runOnSelect ? { runOnSelect: true } : {}),
    ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
  }));
}

/**
 * An agent command as the popup's wire shape — `handler` and `immediate` do
 * not cross the wire, and `skillSource` is kept only when it is actually set
 * (the webview reads "has a source tag" off its presence).
 */
export function toSlashCommandInfo(command: {
  id: string;
  name: string;
  description: string;
  skillSource?: SlashCommandInfo["skillSource"];
  argumentHint?: string;
}): SlashCommandInfo {
  return {
    id: command.id,
    name: command.name,
    description: command.description,
    ...(command.skillSource ? { skillSource: command.skillSource } : {}),
    ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
  };
}

/** Narrow the `surface` field a caller sent, or `undefined` when absent/unknown. */
export function parseHostSurface(value: unknown): HostSurface | undefined {
  return value === "desktop" ||
    value === "vscode" ||
    value === "jetbrains" ||
    value === "remote-page"
    ? value
    : undefined;
}
