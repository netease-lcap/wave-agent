import { describe, it, expect } from "vitest";
import {
  appendFileTab,
  fileTabLabels,
  PANEL_MAX_FILE_TABS,
  type FileTabLabel,
} from "../../src/utils/fileTabs";
import type { PanelTab } from "../../src/types";

/**
 * 标签文案（spec desktop-file-panel.md 场景 4）：正文永远是裸文件名，同名文件才
 * 追加「能把彼此区分开的最短目录尾巴」—— 不是整条相对路径。
 *
 * 这里只喂字符串：既有的 posix 路径、win32 带盘符的路径（反斜杠那条是回归用例，
 * 老的 basename 只切 `/`，会把整条路径当名字）、以及工作目录之外回落绝对路径的
 * 情况。纯字符串函数，与跑测试的机器是什么系统无关。
 */

const label = (
  labels: Map<string, FileTabLabel>,
  path: string,
): FileTabLabel => {
  const found = labels.get(path);
  if (!found) throw new Error(`no label for ${path}`);
  return found;
};

describe("fileTabLabels", () => {
  it("唯一文件名只给名字，后缀为空", () => {
    const labels = fileTabLabels(
      ["/repo/src/app.ts", "/repo/lib/util.ts"],
      "/repo",
    );
    expect(label(labels, "/repo/src/app.ts")).toEqual({
      name: "app.ts",
      suffix: undefined,
      dir: "src",
      relativePath: "src/app.ts",
    });
    expect(label(labels, "/repo/lib/util.ts").suffix).toBeUndefined();
  });

  it("同名取最短一条目录尾巴就够了", () => {
    const labels = fileTabLabels(
      ["/repo/src/index.ts", "/repo/test/index.ts"],
      "/repo",
    );
    expect(label(labels, "/repo/src/index.ts").suffix).toBe("src");
    expect(label(labels, "/repo/test/index.ts").suffix).toBe("test");
  });

  it("一级目录撞车时升到两级，仍不铺整条相对路径", () => {
    const labels = fileTabLabels(
      ["/repo/a/x/index.ts", "/repo/b/x/index.ts"],
      "/repo",
    );
    expect(label(labels, "/repo/a/x/index.ts").suffix).toBe("a/x");
    expect(label(labels, "/repo/b/x/index.ts").suffix).toBe("b/x");
  });

  it("工作目录根上的同名文件没有后缀可加，只给能区分的那一方加", () => {
    const labels = fileTabLabels(
      ["/repo/index.ts", "/repo/src/index.ts"],
      "/repo",
    );
    const root = label(labels, "/repo/index.ts");
    expect(root).toEqual({
      name: "index.ts",
      suffix: undefined,
      dir: undefined,
      relativePath: "index.ts",
    });
    expect(label(labels, "/repo/src/index.ts").suffix).toBe("src");
  });

  it("两个同名文件连目录都相同时不加后缀（加什么也区分不了）", () => {
    const labels = fileTabLabels(
      ["/repo/src/index.ts", "/repo/src/index.ts"],
      "/repo",
    );
    expect(label(labels, "/repo/src/index.ts").suffix).toBeUndefined();
  });

  it("工作目录之外的文件回落到绝对路径参与区分，并保留根", () => {
    const labels = fileTabLabels(
      ["/repo/src/index.ts", "/other/src/index.ts"],
      "/repo",
    );
    expect(label(labels, "/repo/src/index.ts").suffix).toBe("src");
    expect(label(labels, "/other/src/index.ts").suffix).toBe("/other/src");
  });

  it("win32 反斜杠路径也能拆出文件名与后缀（回归：只切 / 会把整条路径当名字）", () => {
    const labels = fileTabLabels(
      ["C:\\work\\a\\src\\index.ts", "C:\\work\\a\\test\\index.ts"],
      "C:\\work\\a",
    );
    expect(label(labels, "C:\\work\\a\\src\\index.ts")).toEqual({
      name: "index.ts",
      suffix: "src",
      dir: "src",
      relativePath: "src/index.ts",
    });
    expect(label(labels, "C:\\work\\a\\test\\index.ts").suffix).toBe("test");
  });

  it("没有 workdir 时按绝对路径的相对形态区分", () => {
    const labels = fileTabLabels(["/repo/src/index.ts", "/repo/test/index.ts"]);
    expect(label(labels, "/repo/src/index.ts").suffix).toBe("src");
    expect(label(labels, "/repo/src/index.ts").relativePath).toBe(
      "/repo/src/index.ts",
    );
  });
});

/**
 * 文件 tab 这一档的上限与淘汰（spec desktop-right-panel.md「一级 Tab 栏与实例
 * 语义」场景 15）：满 `PANEL_MAX_FILE_TABS` 个后追加新文件时，淘汰**打开时序最
 * 久**的那个；刚追加的、当前激活的、带未保存草稿的都不淘汰；非文件 tab 不占这
 * 一档的名额。
 */
const fileTab = (name: string, draft?: string): PanelTab => ({
  id: `file-${name}`,
  kind: "file",
  file: {
    path: `/repo/${name}`,
    fileView: {
      path: `/repo/${name}`,
      host: "local",
      content: "a",
      ...(draft === undefined ? {} : { draft }),
    },
  },
});

const fileNames = (tabs: PanelTab[]): string[] =>
  tabs.flatMap((tab) =>
    tab.file ? [tab.file.path.slice("/repo/".length)] : [],
  );

const fullTier = (): PanelTab[] =>
  Array.from({ length: PANEL_MAX_FILE_TABS }, (_, i) => fileTab(`f${i}.ts`));

describe("appendFileTab", () => {
  it("未满额时原样追加到末尾", () => {
    const next = appendFileTab([fileTab("a.ts")], fileTab("b.ts"), "file-a.ts");
    expect(fileNames(next)).toEqual(["a.ts", "b.ts"]);
  });

  it("满额后追加淘汰打开时序最久的那个", () => {
    const tabs = fullTier();
    const next = appendFileTab(tabs, fileTab("new.ts"), "file-f7.ts");
    expect(next).toHaveLength(PANEL_MAX_FILE_TABS);
    expect(fileNames(next)).toEqual([
      "f1.ts",
      "f2.ts",
      "f3.ts",
      "f4.ts",
      "f5.ts",
      "f6.ts",
      "f7.ts",
      "new.ts",
    ]);
  });

  it("当前激活的那个不淘汰（它是用户正在看的）", () => {
    const next = appendFileTab(fullTier(), fileTab("new.ts"), "file-f0.ts");
    expect(fileNames(next)[0]).toBe("f0.ts");
    expect(fileNames(next)).not.toContain("f1.ts");
    expect(fileNames(next)).toContain("new.ts");
  });

  it("带未保存草稿的不淘汰（不静默丢用户输入），留着超额一个", () => {
    const tabs = fullTier();
    tabs[0] = fileTab("f0.ts", "b");
    tabs[1] = fileTab("f1.ts", "b");
    const next = appendFileTab(tabs, fileTab("new.ts"), "file-f7.ts");
    // 前两个都是脏的 → 淘汰 f2，仍然是 8 个（够数就没必要超额）。
    expect(fileNames(next)).not.toContain("f2.ts");
    expect(fileNames(next)).toContain("f0.ts");
    expect(fileNames(next)).toContain("f1.ts");
    expect(next).toHaveLength(PANEL_MAX_FILE_TABS);
  });

  it("全档都带草稿时宁可超额也不丢草稿", () => {
    const tabs = fullTier().map((tab) =>
      fileTab(tab.file!.path.slice("/repo/".length), "b"),
    );
    const next = appendFileTab(tabs, fileTab("new.ts"), "file-f7.ts");
    expect(next).toHaveLength(PANEL_MAX_FILE_TABS + 1);
  });

  it("非文件 tab 不占这一档名额，也不参与淘汰", () => {
    const tabs = [
      ...fullTier(),
      { id: "preview-1", kind: "preview" } as PanelTab,
    ];
    const next = appendFileTab(tabs, fileTab("new.ts"), "preview-1");
    // 8 个文件 tab（淘汰 f0 后仍是 8）+ 1 个 preview。
    expect(next).toHaveLength(PANEL_MAX_FILE_TABS + 1);
    expect(fileNames(next)).toHaveLength(PANEL_MAX_FILE_TABS);
    expect(next.some((tab) => tab.id === "preview-1")).toBe(true);
    expect(fileNames(next)).not.toContain("f0.ts");
  });
});
