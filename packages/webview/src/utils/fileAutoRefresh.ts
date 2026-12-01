/**
 * File-panel auto-refresh helpers (spec: 文件面板自动刷新).
 *
 * The desktop file panel re-reads its open file when the agent finishes a write
 * on it. This module keeps the detection pure so it can be unit tested: which
 * tool blocks wrote what, and whether a target path refers to the file currently
 * shown in the panel.
 *
 * 「写过文件」的判据不在这里 —— 它集中在 `toolFileOps.ts`（顶层 `Write` / `Edit`
 * 块与 `REPL` 块里嵌套调用展开成同一串写操作）。这一层只回答「哪一块、什么时候
 * 结束、写了哪些路径」。
 */

import {
  EDIT_TOOL_NAME,
  REPL_TOOL_NAME,
  WRITE_TOOL_NAME,
} from "wave-agent-sdk/constants";
import type { Message } from "../types";
import { normalizeFilePath } from "./messageUtils";
import { collectFileOps, extractToolTargetPath } from "./toolFileOps";

export { extractToolTargetPath };

/** 一个可能写过文件的工具块，按块汇总。 */
export interface WriteBlockRef {
  messageId: string;
  blockId: string;
  /**
   * 这一块的写已经生效：普通块是「已结束且没失败」，`REPL` 块是「脚本已结束」
   * （它里面的每次写各自成功才会被记下来）。
   */
  settled: boolean;
  /** 这一块写过的每条路径（一个 REPL 脚本可能写多个文件）。 */
  targetPaths: string[];
}

/**
 * 哪些块即使这次还没写也要报出来：`REPL` 跑着的时候结果还没回来（`targetPaths`
 * 为空），而「这一块从跑着变成结束」正是自动刷新的触发点。
 */
const WRITER_BLOCKS: ReadonlySet<string> = new Set([
  WRITE_TOOL_NAME,
  EDIT_TOOL_NAME,
  REPL_TOOL_NAME,
]);

/**
 * 所有会写文件的工具块（含 REPL 内的嵌套写），一个块一条。
 *
 * 按块而不是按每次写：调用方记的是「上次看到这一块是什么状态」，「从没结束变成
 * 结束」只该触发一次；按次报会让同一脚本里写第二个文件的那一次被漏掉。
 */
export const collectWriteBlocks = (messages: Message[]): WriteBlockRef[] => {
  const out: WriteBlockRef[] = [];
  for (const block of collectFileOps(messages)) {
    if (!block.blockId) continue;
    const targetPaths = block.ops
      .filter((op) => op.kind === "write")
      .map((op) => op.path);
    if (targetPaths.length === 0 && !WRITER_BLOCKS.has(block.blockName)) {
      continue;
    }
    out.push({
      messageId: block.messageId,
      blockId: block.blockId,
      settled: block.settled,
      targetPaths,
    });
  }
  return out;
};

const normalize = (p: string) => p.replace(/\\/g, "/");

/** Resolve a possibly-relative path against the session workdir (string-only;
    browser has no node path, and remote paths are not local disk paths).
    The result is normalized (`.` / `..` folded) so the panel's opened path —
    which carries a workdir-merged, normalized path — and a tool path written
    as `../x.ts` still compare equal (desktop-file-panel spec 场景 7). */
const toAbsolute = (p: string, workdir: string): string => {
  const n = normalize(p);
  if (n.startsWith("/") || /^[a-zA-Z]:\//.test(n)) return normalizeFilePath(n);
  return normalizeFilePath(`${normalize(workdir).replace(/\/+$/, "")}/${n}`);
};

/**
 * Whether a tool target path refers to the panel's open file. Matches on the
 * raw spelling first (the same session usually writes a path the same way it
 * clicked it), then falls back to resolving both against the workdir so a
 * relative tool path and an absolute panel path still line up.
 */
export const pathsMatch = (
  toolPath: string,
  panelPath: string,
  workdir?: string,
): boolean => {
  if (normalize(toolPath) === normalize(panelPath)) return true;
  if (!workdir) return false;
  return toAbsolute(toolPath, workdir) === toAbsolute(panelPath, workdir);
};
