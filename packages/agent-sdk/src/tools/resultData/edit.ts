/**
 * `Edit` 的 `data` 形状与 `data → 文本` 渲染器（issue #3055 阶段 1）。
 *
 * 形状与文本照 CC：`FileEditTool/types.ts:63-80` 的 outputSchema、
 * `FileEditTool.ts:575-594` 的 `mapToolResultToToolResultBlockParam`。
 *
 * CC 的 outputSchema 还有四个大字段，我方落其中一个：`structuredPatch`（见
 * `patch.ts`）。宿主的三处 diff 视图（工具块、本轮改动条、右侧 diff 面板）都从它
 * 渲染 —— 写完之后再读盘只能读到新内容，算不出这次改了什么，所以必须随结果带回来。
 * 另外三个不落盘：`oldString` / `newString`（模型自己传的参数，回传等于落盘翻倍）、
 * `originalFile`（全文，hunk 是它的最小可渲染子集）。
 */
import type { FileHunk } from "./patch.js";

/**
 * Prepended to the result of an edit that applied to a file which changed on
 * disk after this session read it (`staleRecovered`). The edit itself was
 * clean, but everything else in the file may now differ from what the model
 * holds in context — wording follows Claude Code's note.
 */
export const STALE_RECOVERED_NOTE =
  "Note: the file had been modified on disk since you last read it — the edit applied cleanly, but the file contains other changes not in your context. Read it before edits that depend on surrounding content.";

export interface EditResultData {
  /** 解析后的绝对路径，脚本可直接使用。 */
  filePath: string;
  /** 用户在宿主的提案卡上改写后再接受。与 CC 同名字段，我方恒为 false。 */
  userModified: boolean;
  /** 是否走了 replace_all。 */
  replaceAll: boolean;
  /**
   * 我方扩展：文件在会话读过之后被外部改过，但这次编辑仍然干净地套上了。CC 没有
   * 这条恢复路径（它直接抛 `FILE_UNEXPECTEDLY_MODIFIED_ERROR`），而这段提示是给
   * 模型看的正文，必须能从 `data` 重建出来，所以只能留在 `data` 里。
   */
  staleRecovered: boolean;
  /**
   * 这次编辑加/删的行数。正文不读它；宿主渲染 `+N −M` 与 `wave.lines.changed`
   * 计数用它（原来是 `ToolResult.metadata.linesAdded` / `linesRemoved`）。
   */
  linesAdded: number;
  linesRemoved: number;
  /**
   * 这次编辑真正改了哪些行。「应用之后的全文 vs 原文」算出来的 hunk，所以
   * `replace_all` 也是完整的 N 处 —— 不要用 `old_string` / `new_string` 自己算，
   * 那只出一处。没有变化或 diff 过长时是空数组。
   */
  structuredPatch: FileHunk[];
}

export function renderEditResultData(data: EditResultData): string {
  const modifiedNote = data.userModified
    ? ".  The user modified your proposed changes before accepting them. "
    : "";
  const body = data.replaceAll
    ? `The file ${data.filePath} has been updated${modifiedNote}. All occurrences were successfully replaced.`
    : `The file ${data.filePath} has been updated successfully${modifiedNote}.`;

  return data.staleRecovered ? `${STALE_RECOVERED_NOTE}\n\n${body}` : body;
}

/**
 * `Edit` 的 `data` 形状（JSON Schema）。
 *
 * 用途只有一个：REPL 把工具签名渲染成真实返回类型（spec core/repl-tool.md「公告
 * 分档呈现」），模型据此直接写 `const r = await Edit(...); r.linesAdded`，不用先
 * 探一次。与 {@link EditResultData} 逐字段对应，改一处必须改另一处。
 */
export const editOutputSchema: Record<string, unknown> = {
  type: "object",
  properties: {
    filePath: {
      type: "string",
      description: "Resolved absolute path; usable as-is from a script.",
    },
    userModified: {
      type: "boolean",
      description:
        "True when the user rewrote the proposal before accepting it; always false today.",
    },
    replaceAll: {
      type: "boolean",
      description: "True when every occurrence of `old_string` was replaced.",
    },
    staleRecovered: {
      type: "boolean",
      description:
        "True when the file changed on disk since this session read it but the edit still applied cleanly.",
    },
    linesAdded: {
      type: "number",
      description:
        "Line count of `new_string` times the number of replacements made.",
    },
    linesRemoved: {
      type: "number",
      description:
        "Line count of `old_string` times the number of replacements made.",
    },
    structuredPatch: {
      type: "array",
      description:
        "Hunks of what actually changed (old vs new whole file), each line prefixed with ' ', '+' or '-'. Empty when nothing changed or the diff was too large.",
      items: { type: "object" },
    },
  },
  required: [
    "filePath",
    "userModified",
    "replaceAll",
    "staleRecovered",
    "linesAdded",
    "linesRemoved",
    "structuredPatch",
  ],
  additionalProperties: false,
};
