/**
 * 文件改动的 hunk 列表：`Edit` / `Write` 结果里那份「到底改了什么」的结构化证据。
 *
 * 形状照 CC 的 `structuredPatch`（`tools/FileEditTool/types.ts`、`FileWriteTool.ts`）：
 * `diff` 包的 `structuredPatch()` 输出的 hunk 数组，每行带 ` ` / `+` / `-` 前缀。
 * 宿主的改动条、工具块 diff、右侧 diff 面板都从这一份数据渲染，不再各自读盘现算 ——
 * 写完之后再读盘，读到的是新内容，算不出这次改了什么。
 *
 * 只落 hunk、不落全文：CC 的 `originalFile` / `content` 我方不进 `data`（见
 * `edit.ts` / `write.ts` 文件头），hunk 是这两者的最小可渲染子集，一次编辑通常
 * 只有几行到几十行。
 */
import { structuredPatch } from "diff";

/** 一个 hunk。字段逐项对齐 `diff` 包的 `StructuredPatchHunk`。 */
export interface FileHunk {
  /** 旧文件里的起始行（1 起）。 */
  oldStart: number;
  /** 旧侧覆盖的行数。 */
  oldLines: number;
  /** 新文件里的起始行（1 起）。 */
  newStart: number;
  /** 新侧覆盖的行数。 */
  newLines: number;
  /** 每行带前缀：`" "` 上下文、`"+"` 新增、`"-"` 删除、`"\\"` 无换行标记。 */
  lines: string[];
}

/** 上下文行数，与 CC 的 `CONTEXT_LINES` 一致。 */
const CONTEXT_LINES = 3;

/**
 * 一次改动的 diff 长度上限。超过就当算不出来（返回空列表）—— 与 CC 的
 * `maxEditLength` 同一用意：整文件重写时宁可不出 diff，也不要卡住回合。
 */
const MAX_EDIT_LENGTH = 1000;

/** 归一化行尾，让两侧可比（工具内部一律按 `\n` 处理）。 */
const normalize = (text: string): string => text.replace(/\r\n/g, "\n");

/**
 * 旧/新全文 → hunk 列表。没有变化、或 diff 过长时返回空数组。
 *
 * 调用方拿到空数组就当作「这份结果没有可渲染的 diff」，不要自己再算一遍。
 */
export function buildFileHunks(
  filePath: string,
  oldContent: string,
  newContent: string,
): FileHunk[] {
  const before = normalize(oldContent);
  const after = normalize(newContent);
  if (before === after) return [];
  let patch: ReturnType<typeof structuredPatch> | undefined;
  try {
    patch = structuredPatch(filePath, filePath, before, after, "", "", {
      context: CONTEXT_LINES,
      maxEditLength: MAX_EDIT_LENGTH,
    });
  } catch {
    return [];
  }
  if (!patch || !Array.isArray(patch.hunks)) return [];
  return patch.hunks.map((hunk) => ({
    oldStart: hunk.oldStart,
    oldLines: hunk.oldLines,
    newStart: hunk.newStart,
    newLines: hunk.newLines,
    lines: [...hunk.lines],
  }));
}
