/**
 * 工具自带的 diff：`Edit` / `Write` 结果里那份 `structuredPatch`（SDK 侧
 * `tools/resultData/patch.ts`，形状照 CC）。
 *
 * 为什么界面要读它、而不是照旧从工具参数现算：
 * - `Write` 的参数只有新全文，旧内容根本不在入参里 —— 现算只能得出「整文件全新增」，
 *   覆盖一个已有文件时那条 diff 是假的；
 * - `Edit` 的 `replace_all` 用 `old_string` / `new_string` 只能算出一处，
 *   实际可能改了 N 处。
 *
 * 这里只做两件事：把结果里的 patch 校验出来、拼成 `parseHunks` 吃得下的文本。渲染
 * 交给工具块现有的 hunk 渲染器。
 */
import type { FileHunk, ToolBlock } from "wave-agent-sdk/types";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** 一条 hunk 是否是我们认识的形状（老宿主/别的工具可能没有这个字段）。 */
const isFileHunk = (value: unknown): value is FileHunk => {
  if (!isRecord(value)) return false;
  if (
    typeof value.oldStart !== "number" ||
    typeof value.oldLines !== "number" ||
    typeof value.newStart !== "number" ||
    typeof value.newLines !== "number" ||
    !Array.isArray(value.lines)
  ) {
    return false;
  }
  return value.lines.every((line) => typeof line === "string");
};

/**
 * 任意值 → hunk 列表。没有（新文件、老宿主、diff 过长）时返回 undefined。
 *
 * 单独开一个入口是因为这份数据有两个来处：顶层块的结果（{@link hunksOf}）与
 * `REPL` 块 `data.fileOps` 里每条写操作自带的那一份（脚本里 `tools.Write(...)`
 * 的结果被运行时抄进来）。
 */
export const hunksFrom = (value: unknown): FileHunk[] | undefined => {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  return value.every(isFileHunk) ? value : undefined;
};

/**
 * 工具块结果里的 hunk 列表。没有时返回 undefined —— 调用方据此回落到「从参数
 * 现算」的老路径。
 */
export const hunksOf = (block: ToolBlock): FileHunk[] | undefined => {
  if (!isRecord(block.data)) return undefined;
  return hunksFrom(block.data.structuredPatch);
};

/**
 * hunk 列表 → `parseHunks` 的输入文本。
 *
 * 只拼 `@@` 头与行体，**不带** `--- a/x` / `+++ b/x`：`parseHunks` 按行首
 * 前缀分类，那两行会各自被当成一条删除行和一条新增行（CC 的桌面端也只拼 hunk 头）。
 */
export const hunksToUnified = (patch: FileHunk[]): string =>
  patch
    .map((hunk) => {
      const header = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`;
      return [header, ...hunk.lines].join("\n");
    })
    .join("\n");
