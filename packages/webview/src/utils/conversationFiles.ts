/**
 * Conversation file list (spec: 文件展示优化).
 *
 * The desktop file panel used to open empty: it could only show the single file
 * a user had clicked. It now lists "this conversation's files" on its own, so
 * the question "which files has this conversation touched" is answered here.
 *
 * Derived from the message stream rather than asked of the host: the agent's
 * file tools already record every file it read or wrote, the panel auto-refresh
 * (`fileAutoRefresh.ts`) parses those blocks the same way, and a derived list
 * keeps the panel working on remote sessions and on every host with no extra
 * RPC. Pure and unit-tested on purpose — the ordering and dedupe rules are the
 * whole contract.
 *
 * 判据不在这个文件里：「哪些调用算碰过文件」由 `toolFileOps.ts` 统一展开 —— 顶层
 * `Read` / `Write` / `Edit` 与 `REPL` 块里的嵌套调用都走它。核心工具收进 REPL
 * 之后顶层只剩 `REPL`，按顶层块名判会得到一个恒为空的列表（产出卡随之消失）。
 *
 * Artifacts are deliberately absent: an artifact is a URL, not a file with a
 * folder, so it has no place in a file list (the panel offers no reveal/open
 * -with actions for it). A published `.html` still shows up here as the plain
 * file the agent wrote.
 */

import type { Message } from "../types";
import { toAbsoluteFilePath, toRelativePath } from "./messageUtils";
import { collectFileOpList } from "./toolFileOps";

/** 一次写报出来的增删行数。 */
export interface FileLines {
  additions: number;
  deletions: number;
}

/** One file this conversation touched. */
export interface ConversationFileEntry {
  /**
   * Workdir-resolved absolute path — the dedupe key, and what the panel would
   * hand to a host that needs an absolute path.
   */
  absolutePath: string;
  /** Path as the tool wrote it: what `openFile` is given (hosts resolve it). */
  path: string;
  /**
   * The list row's label: the file name, or the relative path when two files
   * share a name (otherwise two rows would read identically).
   */
  name: string;
  /** Workdir-relative display path (falls back to the absolute path). */
  displayPath: string;
  /**
   * Whether this conversation **wrote** the file (`Write` / `Edit`), as opposed
   * to only reading it. The rail's outputs card lists only these; the panel's
   * list keeps showing every touched file.
   */
  written: boolean;
  /**
   * Lines this conversation added to / removed from the file, summed over its
   * successful writes. `undefined` while no write reported counts (an old /
   * unexpected tool result) — "unknown" is not the same number as "0 lines".
   */
  lines?: FileLines;
}

const basename = (p: string): string => {
  const parts = p.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : p;
};

/** 一次写的计数合并进此前的计数：`Write` 整体覆盖，`Edit` 累加。 */
const mergeLines = (
  previous: FileLines | undefined,
  additions: number,
  deletions: number,
  overwrite: boolean,
): FileLines =>
  previous === undefined || overwrite
    ? { additions, deletions }
    : {
        additions: previous.additions + additions,
        deletions: previous.deletions + deletions,
      };

/**
 * This conversation's files, most recently touched first.
 *
 * A block counts once it finished successfully (`stage === "end"` with no
 * error) — a call that is still streaming, or that failed (a Read of a missing
 * path, a rejected Edit), never puts a file in the list. A file hit several
 * times keeps one entry, moved to the front by its latest hit.
 */
export const collectConversationFiles = (
  messages: Message[],
  workdir?: string,
): ConversationFileEntry[] => {
  // Insertion order doubles as recency order: re-inserting on every hit keeps
  // the last hit last, so the final reverse() reads "newest first".
  const byPath = new Map<string, ConversationFileEntry>();

  // 读/写都算「碰过这个文件」：判据与展开都在 `toolFileOps.ts` —— 顶层
  // `Read` / `Write` / `Edit` 一块一条，`REPL` 块按它 `data.fileOps` 里的嵌套调用展开。
  // 少了这一层，核心工具收进 REPL 之后这个列表恒为空（产出卡随之整卡不出现）。
  for (const op of collectFileOpList(messages)) {
    const path = op.path;
    // Without a workdir a relative path cannot be resolved; it is then its
    // own key and its own display path (same fallback as the click path).
    const absolutePath = toAbsoluteFilePath(path, workdir) ?? path;
    const previous = byPath.get(absolutePath);
    const write = op.kind === "write";
    const counts =
      write &&
      typeof op.additions === "number" &&
      typeof op.deletions === "number"
        ? { additions: op.additions, deletions: op.deletions }
        : undefined;
    byPath.delete(absolutePath);
    byPath.set(absolutePath, {
      absolutePath,
      path,
      name: basename(path),
      displayPath: toRelativePath(absolutePath, workdir),
      written: previous?.written === true || write,
      lines: counts
        ? mergeLines(
            previous?.lines,
            counts.additions,
            counts.deletions,
            op.overwrite,
          )
        : previous?.lines,
    });
  }

  const files = Array.from(byPath.values()).reverse();

  // Same file name from different folders: fall back to the relative path for
  // every member of that name group, so no two rows look identical.
  const nameCounts = new Map<string, number>();
  for (const file of files) {
    nameCounts.set(file.name, (nameCounts.get(file.name) ?? 0) + 1);
  }
  for (const file of files) {
    if ((nameCounts.get(file.name) ?? 0) > 1) file.name = file.displayPath;
  }

  return files;
};
