/**
 * `Write` 的 `data` 形状与 `data → 文本` 渲染器（issue #3055 阶段 1）。
 *
 * 形状与文本照 CC：`FileWriteTool.ts:68-88` 的 outputSchema、`:418-433` 的
 * `mapToolResultToToolResultBlockParam`。
 *
 * CC 的 outputSchema 还有三个大字段，我方落其中的 `structuredPatch`（见
 * `patch.ts`），仅在覆盖已有文件时带 —— 宿主的 diff 视图要的是「改了什么」，写完
 * 再读盘只剩新内容，算不出来。`content`（模型自己传进来的正文）与 `originalFile`
 * （覆盖前的全文）不落盘：前者等于把正文再写一遍，后者是靠 hunk 表达的那份原文。
 */
import type { FileHunk } from "./patch.js";

export interface WriteResultData {
  /** "create" = 新文件，"update" = 覆盖了已有文件。 */
  type: "create" | "update";
  /** 解析后的绝对路径，脚本可直接使用。 */
  filePath: string;
  /**
   * 这次写入加/删的行数（新文件是「删 0 行」）。正文不读它；宿主渲染 `+N −M` 与
   * `wave.lines.changed` 计数用它（原来是 `ToolResult.metadata.linesAdded` /
   * `linesRemoved`）。
   */
  linesAdded: number;
  linesRemoved: number;
  /**
   * 覆盖已有文件时「原文 vs 新文」的 hunk。新建文件没有这一项 —— 整份内容就是
   * 参数里的 `content`，再算一遍 diff 等于把正文写第二份。
   */
  structuredPatch?: FileHunk[];
}

export function renderWriteResultData(data: WriteResultData): string {
  return data.type === "create"
    ? `File created successfully at: ${data.filePath}`
    : `The file ${data.filePath} has been updated successfully.`;
}

/**
 * `Write` 的 `data` 形状（JSON Schema）。
 *
 * 用途只有一个：REPL 把工具签名渲染成真实返回类型（spec core/repl-tool.md「公告
 * 分档呈现」），模型据此直接写 `const r = await Write(...); r.filePath`，不用先
 * 探一次。与 {@link WriteResultData} 逐字段对应，改一处必须改另一处。
 */
export const writeOutputSchema: Record<string, unknown> = {
  type: "object",
  properties: {
    type: {
      type: "string",
      enum: ["create", "update"],
      description:
        '"create" for a new file, "update" when an existing one was overwritten.',
    },
    filePath: {
      type: "string",
      description: "Resolved absolute path; usable as-is from a script.",
    },
    linesAdded: {
      type: "number",
      description:
        "Line count of what was written, so 0 for a no-op rewrite of identical content.",
    },
    linesRemoved: {
      type: "number",
      description:
        "Line count of the content this write replaced; 0 when the file did not exist.",
    },
    structuredPatch: {
      type: "array",
      description:
        "Hunks of what the overwrite changed, each line prefixed with ' ', '+' or '-'. Absent for a newly created file.",
      items: { type: "object" },
    },
  },
  required: ["type", "filePath", "linesAdded", "linesRemoved"],
  additionalProperties: false,
};
