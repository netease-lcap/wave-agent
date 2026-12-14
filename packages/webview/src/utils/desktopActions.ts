import { NAV_GROUPS, type NavKey } from "../components/SettingsPage";

/** 一条操作的落点：新建、整页视图、焦点落点、或设置页的某个导航分组。 */
export type DesktopActionTarget =
  | { kind: "newSession" }
  | { kind: "pluginMarket" }
  | { kind: "artifacts" }
  /** 焦点跳转：把焦点搬到左栏的对话行（不换对话、不换页） */
  | { kind: "focusSidebar" }
  /** 焦点跳转：把焦点搬到当前对话的输入框 */
  | { kind: "focusComposer" }
  | { kind: "settings"; nav: NavKey };

export interface DesktopAction {
  /** 稳定标识，同时用于 React key 与 data 属性 */
  key: string;
  /** 主文案，用户在面板里看到的名称 */
  label: string;
  /** 分组：导航类动作 vs 设置页入口 */
  group: "navigation" | "settings";
  /** 副标题。设置类写 "设置 → 通用" / "设置 → 工作区" / "设置 → AI 与扩展"；导航类写空字符串 */
  groupLabel: string;
  /** 别名，参与匹配但不出现在界面文案里 */
  hints: string[];
  target: DesktopActionTarget;
}

/** 导航类动作：落到左栏那几个整页视图。创作集按账号可见性决定是否出现。 */
const navigationActions: DesktopAction[] = [
  {
    key: "newSession",
    label: "新建对话",
    group: "navigation",
    groupLabel: "",
    hints: ["新建", "新对话", "new", "create"],
    target: { kind: "newSession" },
  },
  {
    key: "pluginMarket",
    label: "插件市场",
    group: "navigation",
    groupLabel: "",
    hints: ["插件", "plugin", "market", "扩展"],
    target: { kind: "pluginMarket" },
  },
  {
    key: "artifacts",
    label: "创作集",
    group: "navigation",
    groupLabel: "",
    hints: ["创作集", "artifacts", "作品", "画廊"],
    target: { kind: "artifacts" },
  },
  // 两条焦点跳转（spec desktop-search-palette.md 故事 4）。它们不改当前对话、
  // 不换页，只把焦点搬到页面上的某一块 —— 用户最常见的用法是「跳到左栏，接着
  // 用 ↑/↓ 选会话删掉」与「跳回输入框接着打字」。别名里必须有 jump / 跳转 /
  // 侧栏这类界面文案里不出现的说法，否则中文界面里按英文词搜不到。
  {
    key: "focusSidebar",
    label: "跳到左栏",
    group: "navigation",
    groupLabel: "",
    hints: [
      "跳转",
      "左栏",
      "侧栏",
      "侧边栏",
      "导航",
      "jump",
      "sidebar",
      "focus",
    ],
    target: { kind: "focusSidebar" },
  },
  {
    key: "focusComposer",
    label: "跳到输入框",
    group: "navigation",
    groupLabel: "",
    hints: [
      "跳转",
      "输入框",
      "输入区",
      "打字",
      "jump",
      "input",
      "composer",
      "focus",
    ],
    target: { kind: "focusComposer" },
  },
];

/** 设置类入口：标题与分组直接取自设置页的 NAV_GROUPS（唯一一份清单），
 *  这里只补搜索别名。桌面端不列「插件市场」—— 它已有左栏独立入口，设置页也不
 *  重复（见 SettingsPage.tsx 的 navGroupsForCurrentHost）。
 *
 *  别名表按 NavKey 穷举成 Record：设置页新增一个导航分组时，这里少了对应条目
 *  会**编译报错**，不会像手抄两份那样静默漏进面板。 */
const settingsHints: Record<NavKey, string[]> = {
  global: ["设置", "全局", "settings", "general"],
  // 视图名 2026-12-09 由「个性化」改为「记忆」（见 SettingsPage 的 NAV_GROUPS），
  // 旧名留作搜索别名：改名前用过的人继续打「个性化」也能搜到同一项。
  personalization: ["记忆", "个性化", "memory", "customize"],
  remoteControl: ["远程", "控制", "remote"],
  project: ["项目", "工作目录", "project", "workspace"],
  plugins: ["插件", "plugin", "market", "扩展"],
  skills: ["技能", "skill", "skills"],
  subagents: ["子代理", "subagent", "agent"],
  hooks: ["钩子", "hook", "hooks"],
  mcp: ["mcp", "服务", "连接器", "connector", "server"],
};

const settingsActions: DesktopAction[] = NAV_GROUPS.flatMap((group) =>
  group.items
    .filter((item) => item.key !== "plugins")
    .map((item) => ({
      key: `settings.${item.key}`,
      label: item.label,
      group: "settings" as const,
      groupLabel: `设置 → ${group.label}`,
      hints: settingsHints[item.key],
      target: { kind: "settings" as const, nav: item.key },
    })),
);

/** artifactsVisible = 当前账号能看到「创作集」入口（未登录 SSO 时 false） */
export function buildDesktopActions(options: {
  artifactsVisible: boolean;
}): DesktopAction[] {
  const navigation = options.artifactsVisible
    ? navigationActions
    : navigationActions.filter((action) => action.key !== "artifacts");
  return [...navigation, ...settingsActions];
}

/** 大小写不敏感的子串匹配：命中 label / groupLabel / hints 任一即算命中；空查询返回全部 */
export function matchDesktopActions(
  actions: DesktopAction[],
  query: string,
): DesktopAction[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...actions];
  return actions.filter((action) =>
    [action.label, action.groupLabel, ...action.hints].some((text) =>
      text.toLowerCase().includes(needle),
    ),
  );
}
