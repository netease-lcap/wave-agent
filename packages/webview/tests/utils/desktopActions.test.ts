import { describe, expect, it } from "vitest";
import { NAV_GROUPS, type NavKey } from "../../src/components/SettingsPage";
import {
  buildDesktopActions,
  matchDesktopActions,
  type DesktopAction,
} from "../../src/utils/desktopActions";

/** 设置页 NavKey 的全部合法取值 —— 直接取自设置页那份导航表，不在这里再抄一份
 *  （手抄的话设置页加了分组、面板漏了，两边都还是绿的）。 */
const NAV_KEYS: NavKey[] = NAV_GROUPS.flatMap((group) =>
  group.items.map((item) => item.key),
);

const isSettings = (
  action: DesktopAction,
): action is DesktopAction & { target: { kind: "settings"; nav: NavKey } } =>
  action.target.kind === "settings";

const labels = (actions: DesktopAction[]) => actions.map((a) => a.label);

describe("buildDesktopActions", () => {
  it("未登录时不含创作集（12 条），可见时 13 条，两条焦点跳转恒定在导航组末尾", () => {
    const withoutArtifacts = buildDesktopActions({ artifactsVisible: false });
    expect(withoutArtifacts).toHaveLength(12);
    expect(withoutArtifacts.map((a) => a.key)).not.toContain("artifacts");

    const withArtifacts = buildDesktopActions({ artifactsVisible: true });
    expect(withArtifacts).toHaveLength(13);
    const navigation = withArtifacts.filter((a) => a.group === "navigation");
    // 焦点跳转与账号无关（左栏与输入框任何账号都有），所以排在创作集之后恒存在。
    expect(navigation.map((a) => a.key)).toEqual([
      "newSession",
      "pluginMarket",
      "artifacts",
      "focusSidebar",
      "focusComposer",
    ]);
  });

  it("导航类全部排在设置类之前", () => {
    const actions = buildDesktopActions({ artifactsVisible: true });
    const firstSettings = actions.findIndex((a) => a.group === "settings");
    const lastNavigation = actions
      .map((a) => a.group)
      .lastIndexOf("navigation");
    expect(firstSettings).toBeGreaterThan(lastNavigation);
    expect(lastNavigation).toBe(4);
  });

  it("焦点跳转类附带落点 kind，别名覆盖 jump / 跳转 / 侧栏 / 输入框", () => {
    const all = buildDesktopActions({ artifactsVisible: true });
    const byKey = (key: string) => all.find((a) => a.key === key);

    expect(byKey("focusSidebar")?.target).toEqual({ kind: "focusSidebar" });
    expect(byKey("focusComposer")?.target).toEqual({ kind: "focusComposer" });

    // 「jump」与「跳转」是界面文案里不出现的说法（spec 故事 4 场景 1/4）。
    expect(labels(matchDesktopActions(all, "jump"))).toEqual([
      "跳到左栏",
      "跳到输入框",
    ]);
    expect(labels(matchDesktopActions(all, "跳转"))).toEqual([
      "跳到左栏",
      "跳到输入框",
    ]);
    expect(labels(matchDesktopActions(all, "侧栏"))).toEqual(["跳到左栏"]);
    expect(labels(matchDesktopActions(all, "composer"))).toEqual([
      "跳到输入框",
    ]);
  });

  it("设置项顺序与 NAV_GROUPS 一致，且分组副标题正确", () => {
    const settings = buildDesktopActions({ artifactsVisible: false }).filter(
      (a) => a.group === "settings",
    );
    // 桌面端设置页不显示「插件市场」，所以没有 settings.plugins
    expect(settings.map((a) => a.key)).toEqual([
      "settings.global",
      "settings.personalization",
      "settings.remoteControl",
      "settings.project",
      "settings.skills",
      "settings.subagents",
      "settings.hooks",
      "settings.mcp",
    ]);
    expect(settings.map((a) => a.groupLabel)).toEqual([
      "设置 → 通用",
      "设置 → 通用",
      "设置 → 通用",
      "设置 → 工作区",
      "设置 → AI 与扩展",
      "设置 → AI 与扩展",
      "设置 → AI 与扩展",
      "设置 → AI 与扩展",
    ]);
    expect(settings.map((a) => a.key)).not.toContain("settings.plugins");
  });

  it("设置项与设置页导航表逐项对应（桌面端只少「插件市场」）", () => {
    const settings = buildDesktopActions({ artifactsVisible: true })
      .filter(isSettings)
      .map((a) => a.target.nav);
    expect(settings).toEqual(NAV_KEYS.filter((key) => key !== "plugins"));
  });
});

describe("matchDesktopActions", () => {
  const all = buildDesktopActions({ artifactsVisible: true });

  it("空查询与纯空格查询返回全部", () => {
    expect(matchDesktopActions(all, "")).toHaveLength(all.length);
    expect(matchDesktopActions(all, "   ")).toHaveLength(all.length);
  });

  it("大小写不敏感：MCP 与 mcp 命中同一条", () => {
    const upper = matchDesktopActions(all, "MCP");
    const lower = matchDesktopActions(all, "mcp");
    expect(labels(upper)).toEqual(["MCP 服务"]);
    expect(labels(lower)).toEqual(labels(upper));
  });

  it("子串命中 label", () => {
    expect(labels(matchDesktopActions(all, "服务"))).toEqual(["MCP 服务"]);
  });

  it("子串命中 groupLabel：ai 命中 4 条「AI 与扩展」下的设置项", () => {
    const hits = matchDesktopActions(all, "ai").filter(
      (a) => a.group === "settings",
    );
    expect(labels(hits)).toEqual(["技能", "子代理", "钩子", "MCP 服务"]);
    expect(hits.every((a) => a.groupLabel === "设置 → AI 与扩展")).toBe(true);
  });

  it("别名命中：连接器、工作目录", () => {
    expect(labels(matchDesktopActions(all, "连接器"))).toEqual(["MCP 服务"]);
    expect(labels(matchDesktopActions(all, "工作目录"))).toEqual(["项目设置"]);
  });

  it("没有命中时返回空数组", () => {
    expect(matchDesktopActions(all, "zzz-not-exist")).toEqual([]);
  });

  it("不修改传入数组", () => {
    const input = buildDesktopActions({ artifactsVisible: true });
    const snapshot = input.map((a) => a.key);
    const filtered = matchDesktopActions(input, "mcp");
    const everything = matchDesktopActions(input, "");
    expect(filtered).not.toBe(input);
    expect(everything).not.toBe(input);
    expect(input.map((a) => a.key)).toEqual(snapshot);
    expect(input).toHaveLength(snapshot.length);
  });
});
