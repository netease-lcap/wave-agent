import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import React from "react";
import { DesktopPanelTabs } from "../../src/components/DesktopPanelTabs";
import { DiffFileTree } from "../../src/components/DiffFileTree";
import type { WorkspaceDiffFile } from "../../src/components/DiffPane";

/**
 * 文件类型图标的另外两处落点（spec desktop-file-panel.md「文件行按类型显示图标」）：
 * 已打开文件的标签与差异面板的文件树——设计师 2026-11-18 指出同一界面里一套彩色图标
 * 一套通用方框，解析规则本身在 `pierreFileIcons.test.ts`、目录树那处在
 * `fileTreeTypeIcons.test.tsx`，这里只钉「这两处接上了、形状与尺寸没变、插件端没被
 * 牵连」。（原来的第三处「当前对话的文件」清单已按 CC 删掉，见 spec「文件面板的引导
 * 空态」。）rail 产出卡的行首那颗在 `sessionRailCardsOutputs.test.tsx` 里钉。
 *
 * 断言锚 `data-file-type-icon`（语义：解析出来的图标名），不锚图标字体类名 ——
 * 与 tests 里其它图标断言同一口径。
 */

const iconNameOf = (root: Element | null | undefined) =>
  root?.getAttribute("data-file-type-icon") ?? null;

afterEach(() => {
  delete window.waveHostType;
  document.documentElement.removeAttribute("data-theme");
});

// ─── 一级面板 tab 上的文件 tab ────────────────────────────────────────────────
// 已打开的文件现在本身就是一级面板 tab（spec「文件以一级 Tab 排列」），所以这批
// 图标落在桌面端的 tab 栏上。插件端没有这个 tab 栏，也就不存在「另一端的同一处」。

const tabProps = (paths: string[]) => ({
  tabs: paths.map((path) => ({
    id: path,
    kind: "file" as const,
    file: { path },
  })),
  activeTabId: paths[0] ?? null,
  disabled: [],
  onActivate: vi.fn(),
  onClose: vi.fn(),
  onCloseOthers: vi.fn(),
  onCloseRight: vi.fn(),
  onCloseAll: vi.fn(),
  onAdd: vi.fn(() => true),
  workdir: "/work",
  fullscreen: false,
  onToggleFullscreen: vi.fn(),
});

/** 按顺序取 tab 栏上的图标槽位。 */
const tabIcons = () =>
  screen
    .getAllByRole("tab")
    .map((tab) => tab.querySelector(".desktop-panel-tab-icon"));

describe("桌面端：文件 tab 按类型取图标", () => {
  const PATHS = [
    "/work/src/LoginForm.tsx",
    "/work/src/styles/crimson.css",
    "/work/README.md",
  ];

  it("每个 tab 的图标与文件名类型一致", () => {
    window.waveHostType = "desktop";
    render(<DesktopPanelTabs {...tabProps(PATHS)} />);
    expect(tabIcons().map(iconNameOf)).toEqual(["react", "css", "markdown"]);
  });

  it("图标盒仍是 16px（tab 行内不产生位移）", () => {
    window.waveHostType = "desktop";
    render(<DesktopPanelTabs {...tabProps(PATHS)} />);
    const svg = tabIcons()[0]!;
    expect(svg.getAttribute("width")).toBe("16");
    expect(svg.getAttribute("height")).toBe("16");
  });
});

// ─── 差异面板的文件树 ─────────────────────────────────────────────────────────

const diffFile = (path: string): WorkspaceDiffFile => ({
  path,
  status: "modified",
  additions: 2,
  deletions: 1,
  hunks: "",
  truncated: false,
  binary: false,
});

const DIFF_FILES = [
  diffFile("src/components/LoginForm.tsx"),
  diffFile("src/styles/crimson.css"),
  diffFile("package.json"),
];

const fileRowIconOf = (label: string) =>
  screen
    .getByText(label)
    .closest("[data-testid=diff-tree-file]")!
    .querySelector(".diff-tree-icon");

const dirRowIconOf = (label: string) =>
  screen
    .getByText(label)
    .closest("[data-testid=diff-tree-dir]")!
    .querySelector(".diff-tree-icon");

describe("桌面端：差异树文件行按类型取图标", () => {
  it("文件行解析出各自的图标，目录行仍是 FolderIcon", () => {
    window.waveHostType = "desktop";
    render(
      <DiffFileTree
        files={DIFF_FILES}
        selectedPath={null}
        onSelect={vi.fn()}
      />,
    );
    expect(iconNameOf(fileRowIconOf("LoginForm.tsx"))).toBe("react");
    expect(iconNameOf(fileRowIconOf("crimson.css"))).toBe("css");
    expect(iconNameOf(fileRowIconOf("package.json"))).toBe("json");

    // 目录行不套类型图标：FolderIcon 是 stroke=currentColor 的线描。
    const dir = dirRowIconOf("src")!;
    expect(dir).not.toBeNull();
    expect(iconNameOf(dir)).toBeNull();
    expect(dir.getAttribute("stroke")).toBe("currentColor");
  });

  it("图标盒仍是 16px（行高 28px 不变）", () => {
    window.waveHostType = "desktop";
    render(
      <DiffFileTree
        files={DIFF_FILES}
        selectedPath={null}
        onSelect={vi.fn()}
      />,
    );
    const svg = fileRowIconOf("LoginForm.tsx")!;
    expect(svg.getAttribute("width")).toBe("16");
    expect(svg.getAttribute("height")).toBe("16");
  });
});

describe("插件端：差异树文件行不接这套图标", () => {
  it("文件行与目录行都没有类型图标槽位", () => {
    render(
      <DiffFileTree
        files={DIFF_FILES}
        selectedPath={null}
        onSelect={vi.fn()}
      />,
    );
    expect(fileRowIconOf("LoginForm.tsx")).toBeNull();
    expect(dirRowIconOf("src")).toBeNull();
  });
});
