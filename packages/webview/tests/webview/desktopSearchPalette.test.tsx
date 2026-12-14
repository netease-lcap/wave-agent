import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import {
  DesktopSearchPalette,
  type DesktopSearchPaletteProps,
} from "../../src/components/DesktopSearchPalette";
import type { DesktopAction } from "../../src/utils/desktopActions";
import type { DesktopSessionGroup } from "../../src/types";

/**
 * 桌面端搜索面板（spec desktop/desktop-search-palette.md）：
 * 一个输入框同时搜「操作」与「对话」，结果分两组、键盘在两组之间连续移动。
 * 执行什么由宿主决定，这里只钉传出去的参数与面板自己的键盘/高亮行为。
 */

const HOUR = 60 * 60 * 1000;
/** 固定基准时间：排序断言不能跟着 Date.now() 漂。 */
const BASE = Date.UTC(2026, 0, 1, 12, 0, 0);

/** 操作注册表（形状照 utils/desktopActions.ts 的 DesktopAction）。 */
const ACTIONS: DesktopAction[] = [
  {
    key: "newSession",
    label: "新建对话",
    group: "navigation",
    groupLabel: "",
    hints: ["新建", "new"],
    target: { kind: "newSession" },
  },
  {
    key: "pluginMarket",
    label: "插件市场",
    group: "navigation",
    groupLabel: "",
    hints: ["插件", "plugin"],
    target: { kind: "pluginMarket" },
  },
  {
    key: "artifacts",
    label: "创作集",
    group: "navigation",
    groupLabel: "",
    hints: ["作品", "artifacts"],
    target: { kind: "artifacts" },
  },
  {
    key: "settings.mcp",
    label: "MCP 服务",
    group: "settings",
    groupLabel: "设置 → AI 与扩展",
    hints: ["mcp", "连接器"],
    target: { kind: "settings", nav: "mcp" },
  },
  {
    key: "settings.hooks",
    label: "钩子",
    group: "settings",
    groupLabel: "设置 → AI 与扩展",
    hints: ["hook", "hooks"],
    target: { kind: "settings", nav: "hooks" },
  },
];

const entry = (sessionId: string, title: string, hoursAgo: number) => ({
  sessionId,
  title,
  lastActiveAt: BASE - hoursAgo * HOUR,
  hasWorktree: false,
});

/** 两个工作目录：一条 Windows 路径（反斜杠）、一条 POSIX 路径（斜杠）。 */
const TREE: DesktopSessionGroup[] = [
  {
    host: "local",
    workdir: "C:\\work\\payments-api",
    sessions: [
      entry("pay-1", "重写支付模块", 1),
      entry("pay-2", "支付回调核对", 4),
      entry("pay-3", "排查连接池耗尽", 9),
    ],
  },
  {
    host: "local",
    workdir: "/home/me/login-page",
    sessions: [
      entry("login-1", "登录页单测", 2),
      entry("login-2", "登录表单校验", 3),
      entry("login-3", "会话过期刷新", 5),
      entry("misc-1", "整理 hooks 文档", 6),
      entry("misc-2", "重构设置页", 7),
      entry("misc-3", "清理旧日志", 8),
    ],
  },
];

function renderPalette(overrides: Partial<DesktopSearchPaletteProps> = {}) {
  const onClose = vi.fn();
  const onRunAction = vi.fn();
  const onSelectSession = vi.fn();
  const props: DesktopSearchPaletteProps = {
    open: true,
    sessionTree: TREE,
    actions: ACTIONS,
    onClose,
    onRunAction,
    onSelectSession,
    ...overrides,
  };
  const view = render(<DesktopSearchPalette {...props} />);
  return { ...view, props, onClose, onRunAction, onSelectSession };
}

const input = () =>
  screen.getByTestId("desktop-search-palette-input") as HTMLInputElement;

const rows = () => screen.queryAllByTestId("desktop-search-palette-row");

const idOf = (row: HTMLElement) =>
  row.getAttribute("data-action-key") ?? row.getAttribute("data-session-id");

const rowIds = () => rows().map(idOf);

const selectedId = () => {
  const row = rows().find(
    (candidate) => candidate.getAttribute("aria-selected") === "true",
  );
  return row ? idOf(row) : null;
};

const rowById = (id: string) => {
  const row = rows().find((candidate) => idOf(candidate) === id);
  if (!row) throw new Error(`结果里没有这一行：${id}`);
  return row;
};

const type = (value: string) =>
  fireEvent.change(input(), { target: { value } });
const press = (key: string) => fireEvent.keyDown(input(), { key });

describe("桌面端搜索面板", () => {
  it("open 为 false 时什么都不渲染", () => {
    const { container } = renderPalette({ open: false });
    expect(container.innerHTML).toBe("");
    expect(screen.queryByTestId("desktop-search-palette")).toBeNull();
  });

  it("打开时输入框已获得焦点、内容为空；关掉再开不带上一次的搜索词", () => {
    const { props, rerender } = renderPalette();
    expect(document.activeElement).toBe(input());
    expect(input().value).toBe("");

    type("登录");
    rerender(<DesktopSearchPalette {...props} open={false} />);
    rerender(<DesktopSearchPalette {...props} open />);
    expect(input().value).toBe("");
    expect(document.activeElement).toBe(input());
    // 空查询下结果也回到全量
    expect(rowIds()).toContain("newSession");
    expect(rowIds()).toContain("pay-1");
  });

  it("关闭后焦点回到打开面板前的控件（故事 3 场景 2）", () => {
    // 模拟用户正在对话输入框里打字：这个控件先拿着焦点，面板关掉后它必须拿回来，
    // 否则用户接着敲的字会落到 body 上。
    const anchor = document.createElement("input");
    document.body.appendChild(anchor);
    anchor.focus();
    expect(document.activeElement).toBe(anchor);

    const { props, rerender } = renderPalette();
    expect(document.activeElement).toBe(input());

    rerender(<DesktopSearchPalette {...props} open={false} />);
    expect(document.activeElement).toBe(anchor);

    anchor.remove();
  });

  it("空查询：两组都在，操作全列，对话只列最近活动的 8 条且按最近活动倒序", () => {
    renderPalette();

    expect(
      screen.getByTestId("desktop-search-palette-group-action").textContent,
    ).toBe("操作");
    expect(
      screen.getByTestId("desktop-search-palette-group-session").textContent,
    ).toBe("对话");

    // 5 条操作在上；9 个会话里只留最近活动的 8 个（pay-3 最久没动，被挡在外面），
    // 两个目录的会话按时间穿插，不按目录分组。
    expect(rowIds()).toEqual([
      "newSession",
      "pluginMarket",
      "artifacts",
      "settings.mcp",
      "settings.hooks",
      "pay-1",
      "login-1",
      "login-2",
      "pay-2",
      "login-3",
      "misc-1",
      "misc-2",
      "misc-3",
    ]);
  });

  it("对话按标题命中，大小写不敏感", () => {
    renderPalette();

    type("登录");
    expect(rowIds()).toEqual(["login-1", "login-2"]);

    type("HOOKS");
    // misc-1「整理 hooks 文档」按标题命中；settings.hooks 的别名里也有 hooks。
    expect(rowIds()).toEqual(["settings.hooks", "misc-1"]);
  });

  it("标题不匹配、目录名匹配的对话仍然出现（反斜杠与斜杠都能切出目录名）", () => {
    renderPalette();

    type("payments");
    expect(rowIds()).toEqual(["pay-1", "pay-2", "pay-3"]);
    expect(
      screen
        .getAllByTestId("desktop-search-palette-subtitle")
        .map((el) => el.textContent),
    ).toEqual(["payments-api", "payments-api", "payments-api"]);

    // 目录名命中是「整组都出现」：同一个工作目录下的会话共用一个目录名。
    type("LOGIN-PAGE");
    expect(rowIds()).toEqual([
      "login-1",
      "login-2",
      "login-3",
      "misc-1",
      "misc-2",
      "misc-3",
    ]);
  });

  it("命中片段用 <mark> 包起来：操作名、对话标题、目录名都有", () => {
    renderPalette();

    type("MCP");
    expect(
      Array.from(rowById("settings.mcp").querySelectorAll("mark")).map(
        (el) => el.textContent,
      ),
    ).toEqual(["MCP"]);

    type("支付");
    expect(
      Array.from(rowById("pay-1").querySelectorAll("mark")).map(
        (el) => el.textContent,
      ),
    ).toEqual(["支付"]);

    type("payments");
    expect(
      Array.from(rowById("pay-2").querySelectorAll("mark")).map(
        (el) => el.textContent,
      ),
    ).toEqual(["payments"]);
  });

  it("关键词同时命中两类时，操作在上、对话在下", () => {
    renderPalette();

    // 「设置」命中设置类操作的副标题（设置 → AI 与扩展）与 misc-2 的标题。
    type("设置");
    expect(rowIds()).toEqual(["settings.mcp", "settings.hooks", "misc-2"]);
    expect(
      screen.getByTestId("desktop-search-palette-group-action"),
    ).toBeTruthy();
    expect(
      screen.getByTestId("desktop-search-palette-group-session"),
    ).toBeTruthy();
  });

  it("某组没有命中就不渲染那组的标题", () => {
    renderPalette();

    type("MCP");
    expect(rowIds()).toEqual(["settings.mcp"]);
    expect(
      screen.queryByTestId("desktop-search-palette-group-session"),
    ).toBeNull();

    type("登录");
    expect(
      screen.queryByTestId("desktop-search-palette-group-action"),
    ).toBeNull();
  });

  it("↑ / ↓ 在两组之间连续移动，到边界不循环；Home / End 跳到首尾", () => {
    renderPalette();

    expect(selectedId()).toBe("newSession");
    // 首项再按 ↑ 停住
    press("ArrowUp");
    expect(selectedId()).toBe("newSession");

    for (let i = 0; i < ACTIONS.length; i += 1) press("ArrowDown");
    // 第 6 次 ↓ 越过操作组最后一条，落到对话组第一条
    expect(selectedId()).toBe("pay-1");
    expect(input().getAttribute("aria-activedescendant")).toBe(
      "desktop-search-palette-option-5",
    );

    press("ArrowUp");
    expect(selectedId()).toBe("settings.hooks");

    press("End");
    expect(selectedId()).toBe("misc-3");
    // 尾项再按 ↓ 停住
    press("ArrowDown");
    expect(selectedId()).toBe("misc-3");

    press("Home");
    expect(selectedId()).toBe("newSession");
  });

  it("回车执行选中的操作，并把面板关掉", () => {
    const { onRunAction, onSelectSession, onClose } = renderPalette();

    press("ArrowDown");
    press("ArrowDown");
    expect(selectedId()).toBe("artifacts");

    press("Enter");
    expect(onRunAction).toHaveBeenCalledTimes(1);
    expect(onRunAction).toHaveBeenCalledWith(ACTIONS[2]);
    expect(onSelectSession).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("回车切到选中的对话，workdir 一并传出去", () => {
    const { onSelectSession, onRunAction, onClose } = renderPalette();

    press("End");
    press("Home");
    for (let i = 0; i < ACTIONS.length; i += 1) press("ArrowDown");
    expect(selectedId()).toBe("pay-1");

    press("Enter");
    expect(onSelectSession).toHaveBeenCalledTimes(1);
    expect(onSelectSession).toHaveBeenCalledWith(
      "C:\\work\\payments-api",
      "pay-1",
    );
    expect(onRunAction).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("点击某行直接打开该行（POSIX 目录的 workdir 同样正确）", () => {
    const { onSelectSession, onClose } = renderPalette();

    fireEvent.click(rowById("misc-3"));
    expect(onSelectSession).toHaveBeenCalledWith(
      "/home/me/login-page",
      "misc-3",
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("鼠标移入某行即成为选中项，回车执行的是它", () => {
    const { onSelectSession } = renderPalette();

    fireEvent.mouseEnter(rowById("login-2"));
    expect(selectedId()).toBe("login-2");

    press("Enter");
    expect(onSelectSession).toHaveBeenCalledWith(
      "/home/me/login-page",
      "login-2",
    );
  });

  it("Esc 关闭面板且不执行任何操作", () => {
    const { onClose, onRunAction, onSelectSession } = renderPalette();

    press("Escape");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onRunAction).not.toHaveBeenCalled();
    expect(onSelectSession).not.toHaveBeenCalled();
  });

  it("点遮罩关闭面板；点面板内部不关", () => {
    const { onClose } = renderPalette();

    fireEvent.click(screen.getByRole("dialog"));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("desktop-search-palette"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("无命中时给提示、面板不关、回车不产生任何动作", () => {
    const { onClose, onRunAction, onSelectSession } = renderPalette();

    type("zzz 不存在的东西");
    expect(screen.getByTestId("desktop-search-palette-empty").textContent).toBe(
      "没有匹配的对话或操作",
    );
    expect(rows()).toEqual([]);
    expect(selectedId()).toBeNull();

    press("ArrowDown");
    press("Enter");
    expect(onRunAction).not.toHaveBeenCalled();
    expect(onSelectSession).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // 面板还开着：输入框仍在、关键词还在，用户可以接着改。
    expect(input().value).toBe("zzz 不存在的东西");
  });

  it("没有标题的对话与左栏一样显示「新对话」，用「新对话」也能搜到（故事 2 场景 9）", () => {
    renderPalette({
      sessionTree: [
        {
          host: "local",
          workdir: "/home/me/new-thing",
          sessions: [entry("blank-1", "", 0)],
        },
      ],
    });

    expect(
      rowById("blank-1").querySelector(".desktop-search-palette-label")
        ?.textContent,
    ).toBe("新对话");

    // 显示名与可搜性同源：显示什么就按什么搜得到。
    type("新对话");
    expect(rowIds()).toEqual(["blank-1"]);
  });

  it("远端 / WSL 分组的副标题带上宿主名，并能按宿主名搜到（故事 2 场景 8）", () => {
    renderPalette({
      sessionTree: [
        {
          host: "local",
          workdir: "/srv/app",
          sessions: [entry("box-local", "部署脚本", 1)],
        },
        {
          host: "prod-box",
          workdir: "/srv/app",
          sessions: [entry("box-remote", "部署脚本核对", 2)],
        },
        {
          host: "wsl",
          hostLabel: "Ubuntu (WSL)",
          workdir: "/srv/app",
          sessions: [entry("box-wsl", "部署脚本预演", 3)],
        },
      ],
    });

    // 同一个目录路径在三台机器上：本地只写目录名，其余带宿主名，否则前两行长得一样。
    type("部署");
    expect(
      screen
        .getAllByTestId("desktop-search-palette-subtitle")
        .map((el) => el.textContent),
    ).toEqual(["app", "prod-box · app", "Ubuntu (WSL) · app"]);

    type("prod-box");
    expect(rowIds()).toEqual(["box-remote"]);
  });

  it("输入法组合期的回车不执行选中项（那是上屏，不是执行）", () => {
    const { onRunAction, onClose } = renderPalette();

    press("ArrowDown");
    expect(selectedId()).toBe("pluginMarket");

    fireEvent.keyDown(input(), { key: "Enter", isComposing: true });
    expect(onRunAction).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // 组合结束后同一个键照常执行当前选中项。
    press("Enter");
    expect(onRunAction).toHaveBeenCalledWith(ACTIONS[1]);
  });

  it("面板处理掉的键不再冒泡给 window 上的其它监听器（模态之下的确认弹窗）", () => {
    const { onClose } = renderPalette();

    // 模拟底下还挂着的窗口级监听：ConfirmationDialog 把 Esc 读成「拒绝这个工具
    // 调用」，ConfirmDialog 把 Enter 读成「确认删除」。面板自己吃掉这几个键。
    const underneath = vi.fn();
    window.addEventListener("keydown", underneath);
    try {
      press("ArrowDown");
      press("Enter");
      press("Escape");

      expect(underneath).not.toHaveBeenCalled();
      // Enter 执行后关一次，Esc 关一次。
      expect(onClose).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener("keydown", underneath);
    }
  });

  it("焦点跑出面板后 Esc 仍能关面板、Tab 把焦点收回输入框（故事 3 场景 7）", () => {
    const { onClose } = renderPalette();

    // 焦点被别处抢走（会话内查找条、点分组标题后落到 body、Tab 出界）：面板是
    // 模态浮层，键盘不能因此漏给底下的界面。
    const escaped = document.createElement("input");
    document.body.appendChild(escaped);
    escaped.focus();
    expect(document.activeElement).toBe(escaped);

    fireEvent.keyDown(escaped, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(escaped, { key: "Tab" });
    expect(document.activeElement).toBe(input());

    escaped.remove();
  });

  it("关键词一变，结果区滚回顶部（高亮不会停在视口之外）", () => {
    // 撑高结果区：40 条会话，空查询下也够把这块唯一的滚动区顶出滚动条。
    const many = Array.from({ length: 40 }, (_, i) =>
      entry(`many-${i}`, `会话 ${i}`, i),
    );
    renderPalette({
      sessionTree: [
        { host: "local", workdir: "/home/me/many", sessions: many },
      ],
    });

    const list = document.querySelector(
      ".desktop-search-palette-results",
    ) as HTMLElement;

    // 先在「会话」下滚到中间（结果多到撑出滚动条）。
    type("会话");
    expect(rows().length).toBeGreaterThan(20);
    list.scrollTop = 200;
    // 先自证这块区域真的能滚，否则浏览器会把 scrollTop 夹成 0，下面那条断言白写。
    expect(list.scrollTop).toBeGreaterThan(0);

    // 只多敲一个空格：命中集合一模一样（行数不变、内容照样比视口高），所以
    // 「回到 0」只能是代码做的，不是浏览器把过高的 scrollTop 夹下来的。
    type("会话 ");
    expect(rows().length).toBeGreaterThan(20);
    expect(list.scrollTop).toBe(0);
  });
});
