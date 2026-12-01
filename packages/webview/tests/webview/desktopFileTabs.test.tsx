import { describe, it, expect, vi, afterEach } from "vitest";
import { render, fireEvent, screen } from "@testing-library/react";
import React from "react";
import {
  DesktopPanelTabs,
  type DesktopPanelTabsProps,
} from "../../src/components/DesktopPanelTabs";
import type { OpenFileTab, PanelTab } from "../../src/types";

/**
 * 文件以一级 Tab 排列（spec desktop-file-panel.md「文件以一级 Tab 排列」）：
 * tab 栏本身就是「哪些文件开着」，标签文案、已删除标记、关闭与右键菜单都在这一层。
 * 正文侧（工具条、查找、编辑）在 filePane*.test.tsx 里。
 */

const WORKDIR = "/work/a";

const fileTab = (id: string, file: Partial<OpenFileTab> = {}): PanelTab => {
  const path = file.path ?? `${WORKDIR}/src/${id}.ts`;
  return { id, kind: "file", file: { path, ...file } };
};

/** 清单 tab：kind 是 file 但没有 file（至多一个，标签「文件」）。 */
const listTab = (id = "list"): PanelTab => ({ id, kind: "file" });

const renderTabs = (
  tabs: PanelTab[],
  overrides: Partial<DesktopPanelTabsProps> = {},
) => {
  const handlers = {
    onActivate: vi.fn(),
    onClose: vi.fn(),
    onCloseOthers: vi.fn(),
    onCloseRight: vi.fn(),
    onCloseAll: vi.fn(),
    onAdd: vi.fn(() => true),
    onToggleFullscreen: vi.fn(),
  };
  const view = render(
    <DesktopPanelTabs
      tabs={tabs}
      activeTabId={tabs[0]?.id ?? null}
      disabled={[]}
      workdir={WORKDIR}
      fullscreen={false}
      {...handlers}
      {...overrides}
    />,
  );
  return { ...handlers, ...view };
};

const tabsOf = () => screen.getAllByRole("tab");

afterEach(() => {
  vi.restoreAllMocks();
});

describe("文件 tab 的标签（spec 场景 1/4）", () => {
  it("每个打开的文件一格，标签只写文件名，悬浮给相对路径", () => {
    renderTabs([
      fileTab("t1", { path: `${WORKDIR}/src/app.ts` }),
      fileTab("t2", { path: `${WORKDIR}/README.md` }),
    ]);
    const tabs = tabsOf();
    expect(tabs).toHaveLength(2);
    expect(tabs[0]).toHaveTextContent(/^app\.ts$/);
    expect(tabs[1]).toHaveTextContent(/^README\.md$/);
    // 绝对路径一个字符都不进标签。
    expect(tabs[0].textContent).not.toContain(WORKDIR);
    expect(tabs[0]).toHaveAttribute("title", "src/app.ts");
  });

  it("同名文件追加最短可区分目录后缀，而不是整条路径（场景 4）", () => {
    renderTabs([
      fileTab("t1", { path: `${WORKDIR}/src/index.ts` }),
      fileTab("t2", { path: `${WORKDIR}/test/index.ts` }),
    ]);
    const tabs = tabsOf();
    // 读屏念作「index.ts, src」：名字 + 灰色小字后缀，同行。
    expect(tabs[0]).toHaveTextContent("index.ts, src");
    expect(tabs[1]).toHaveTextContent("index.ts, test");
    expect(tabs[0].textContent).not.toContain(WORKDIR);
  });

  it("清单 tab 的标签是「文件」（它没有绑定任何文件）", () => {
    renderTabs([listTab()]);
    expect(tabsOf()[0]).toHaveTextContent(/^文件$/);
    expect(tabsOf()[0].getAttribute("data-file-path")).toBeNull();
  });

  it("已删除的文件：名字划线 + 「已删除」标记（场景 13）", () => {
    renderTabs([
      fileTab("t1", { path: `${WORKDIR}/src/gone.ts`, deleted: true }),
    ]);
    const tab = tabsOf()[0];
    expect(tab).toHaveTextContent("已删除");
    expect(tab.className).toContain("desktop-panel-tab--deleted");
    // 标记由 CSS 挂在下划线规则上：名字那一层在，删除态才有地方划线。
    expect(tab.querySelector(".desktop-panel-tab-name")).toHaveTextContent(
      "gone.ts",
    );
  });
});

describe("切 tab 与关 tab（spec 场景 1/5/11）", () => {
  it("点一格激活那一个", () => {
    const handlers = renderTabs([
      fileTab("t1"),
      fileTab("t2", { path: `${WORKDIR}/src/util.ts` }),
    ]);
    fireEvent.click(tabsOf()[1]);
    expect(handlers.onActivate).toHaveBeenCalledWith("t2");
  });

  it("× 只关掉那一格，不顺手切换", () => {
    const handlers = renderTabs([
      fileTab("t1"),
      fileTab("t2", { path: `${WORKDIR}/src/util.ts` }),
    ]);
    fireEvent.click(screen.getByTestId("panel-tab-close-t2"));
    expect(handlers.onClose).toHaveBeenCalledWith("t2");
    expect(handlers.onActivate).not.toHaveBeenCalled();
  });

  it("右键菜单给出四种关闭方式（场景 11）", () => {
    const handlers = renderTabs([fileTab("t1"), fileTab("t2")]);

    fireEvent.contextMenu(tabsOf()[1]);
    expect(screen.getByTestId("panel-tab-menu")).toBeInTheDocument();
    fireEvent.click(screen.getByText("关闭其他"));
    expect(handlers.onCloseOthers).toHaveBeenCalledWith("t2");
    // 菜单点完就收起
    expect(screen.queryByTestId("panel-tab-menu")).toBeNull();

    fireEvent.contextMenu(tabsOf()[1]);
    fireEvent.click(screen.getByText("关闭右侧"));
    expect(handlers.onCloseRight).toHaveBeenCalledWith("t2");

    fireEvent.contextMenu(tabsOf()[1]);
    fireEvent.click(screen.getByText("全部关闭"));
    expect(handlers.onCloseAll).toHaveBeenCalled();

    fireEvent.contextMenu(tabsOf()[0]);
    fireEvent.click(screen.getByText("关闭"));
    expect(handlers.onClose).toHaveBeenCalledWith("t1");
  });
});
