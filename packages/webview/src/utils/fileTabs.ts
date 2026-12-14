import type { OpenFileTab, PanelTab } from "../types";
import { isFileViewDirty } from "./fileDraftGuard";
import { baseNameOf } from "./fileTreePaths";
import { toRelativePath } from "./messageUtils";

/**
 * File tabs (spec desktop-file-panel.md「文件以一级 Tab 排列」). A file tab is an
 * ordinary first-level panel tab (`kind: "file"`) carrying exactly one `file`;
 * the file tab with no `file` is the conversation file **list** (at most one).
 * There is deliberately no inner tab strip and no inner file id — the tab id is
 * the identity, so "which files are open" and "what the tab bar shows" are the
 * same list and cannot drift apart.
 */

/** The file a tab shows (undefined for non-file tabs and the list tab). */
export const fileOf = (tab: PanelTab | undefined): OpenFileTab | undefined =>
  tab && tab.kind === "file" ? tab.file : undefined;

/** Every open file across the conversation's file tabs. */
export const allOpenFiles = (tabs: PanelTab[]): OpenFileTab[] =>
  tabs.flatMap((t) => {
    const file = fileOf(t);
    return file ? [file] : [];
  });

/**
 * 绑定文件的 tab 这一档的上限（spec desktop-right-panel.md「一级 Tab 栏与实例
 * 语义」场景 15）：对齐 Claude 桌面端 Files pane 的 8 个，满了淘汰最久打开的
 * 那个而不是拒绝新建。预览/终端等跑在另一档（`PANEL_MAX_TABS` = 9，满额拒绝）。
 */
export const PANEL_MAX_FILE_TABS = 8;

/**
 * 追加一个绑定文件的 tab，并把文件 tab 这一档压回上限之内。
 *
 * 超出时淘汰**打开时序最久**的文件 tab：tabs 数组本身就是打开/新增时序
 * （spec「非目标」：不支持手动排序），所以第一个可淘汰项就是它。三类不淘汰 ——
 * 刚追加的这个、当前激活的那个、带未保存草稿的那个（静默丢用户输入不在这个
 * 机制范围内，宁可暂时多一个）。
 */
export const appendFileTab = (
  tabs: PanelTab[],
  tab: PanelTab,
  activeTabId: string | null,
): PanelTab[] => {
  const next = [...tabs, tab];
  if (
    next.filter((candidate) => fileOf(candidate)).length <= PANEL_MAX_FILE_TABS
  ) {
    return next;
  }
  const victim = next.find((candidate) => {
    const file = fileOf(candidate);
    return (
      file !== undefined &&
      candidate.id !== tab.id &&
      candidate.id !== activeTabId &&
      !isFileViewDirty(file.fileView)
    );
  });
  return victim ? next.filter((candidate) => candidate !== victim) : next;
};

/** Patch one open file by path (the identity every host reply carries). */
export const patchFileByPath = (
  tabs: PanelTab[],
  path: string,
  patch: (file: OpenFileTab) => OpenFileTab,
): PanelTab[] =>
  tabs.map((tab) => {
    const file = fileOf(tab);
    if (!file || file.path !== path) return tab;
    const next = patch(file);
    return next === file ? tab : { ...tab, file: next };
  });

/**
 * What one file tab shows (spec desktop-file-panel.md 场景 4).
 *
 * 口径对齐 Claude 桌面端 Code 的文件标签条：正文永远是裸文件名，重名时才在名字
 * 后面追加一段灰色小字 —— 该名字下「能把彼此区分开的最短目录尾巴」，而不是整条
 * 相对路径。所以 `/repo/src/index.ts` + `/repo/test/index.ts` 是
 * `index.ts src` / `index.ts test`（区分点紧贴名字，宽度只要几个字符），只有
 * `a/x/index.ts` + `b/x/index.ts` 这种才升到 `a/x` / `b/x`。
 */
export interface FileTabLabel {
  /** 裸文件名。 */
  name: string;
  /** 重名时才有的区分后缀（最短唯一目录尾巴）；区分不出来时为 undefined。 */
  suffix?: string;
  /** 悬浮提示用的目录，相对 workdir；文件在工作目录根时 undefined。 */
  dir?: string;
  /** 整条相对路径，标签悬浮提示用（工作目录之外回落绝对路径）。 */
  relativePath: string;
}

/** 目录的段数组，保留根标记以便还原整条路径（`/a/b` → `["", "a", "b"]`）。 */
const dirSegments = (dir: string): string[] => {
  const segments = dir.split("/").filter((segment) => segment !== "");
  return dir.startsWith("/") ? ["", ...segments] : segments;
};

const sameSegments = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((segment, index) => segment === b[index]);

/** 段数组的首段是不是根标记（`""` = posix 根、`"C:"` = win32 盘根）。 */
const isRoot = (segment: string | undefined): boolean =>
  segment !== undefined &&
  (segment === "" || segment === "/" || /^[A-Za-z]:$/.test(segment));

/**
 * 最短的、与其他同名文件都不重复的尾部目录段。`own` 为空（文件就在工作目录根）
 * 或所有同名文件都在同一目录时返回 undefined —— 那种情况加什么后缀都区分不了。
 */
const shortestDistinctSuffix = (
  own: string[],
  others: string[][],
): string | undefined => {
  if (own.length === 0) return undefined;
  if (others.every((other) => sameSegments(other, own))) return undefined;
  for (let take = 1; take < own.length; take++) {
    const tail = own.slice(-take).join("/");
    if (others.every((other) => other.slice(-take).join("/") !== tail)) {
      // 尾巴已经等于整条目录、且首段是根标记时保留根，别把 `/src` 退成 `src`。
      return take === own.length - 1 && isRoot(own[0]) ? own.join("/") : tail;
    }
  }
  return own.join("/") || "/";
};

/**
 * 一组打开文件的标签文案，按绝对路径（标签的身份）索引。
 *
 * 只有同名 ≥2 的才计算后缀，唯一文件名原样只给名字。
 */
export const fileTabLabels = (
  paths: string[],
  workdir?: string,
): Map<string, FileTabLabel> => {
  interface Entry {
    path: string;
    name: string;
    relativePath: string;
    dir?: string;
    segments: string[];
  }

  const entries: Entry[] = paths.map((path) => {
    const relativePath = toRelativePath(path, workdir);
    const cut = relativePath.lastIndexOf("/");
    const dir = cut < 0 ? undefined : relativePath.slice(0, cut) || "/";
    return {
      path,
      name: baseNameOf(path),
      relativePath,
      dir,
      segments: dir === undefined ? [] : dirSegments(dir),
    };
  });

  const byName = new Map<string, Entry[]>();
  for (const entry of entries) {
    const group = byName.get(entry.name);
    if (group) group.push(entry);
    else byName.set(entry.name, [entry]);
  }

  const labels = new Map<string, FileTabLabel>();
  for (const entry of entries) {
    const group = byName.get(entry.name) ?? [];
    const suffix =
      group.length > 1
        ? shortestDistinctSuffix(
            entry.segments,
            group
              .filter((other) => other !== entry)
              .map((other) => other.segments),
          )
        : undefined;
    labels.set(entry.path, {
      name: entry.name,
      suffix,
      dir: entry.dir,
      relativePath: entry.relativePath,
    });
  }
  return labels;
};
