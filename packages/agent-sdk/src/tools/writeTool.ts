import { readFile, mkdir, stat } from "fs/promises";
import { createHash } from "crypto";
import { dirname } from "path";
import { logger } from "../utils/globalLogger.js";
import { atomicWriteFile } from "../utils/atomicWrite.js";
import type { ToolPlugin, ToolResult, ToolContext } from "./types.js";
import { resolvePath, getDisplayPath } from "../utils/path.js";
import { READ_TOOL_NAME } from "../constants/tools.js";
import {
  renderWriteResultData,
  writeOutputSchema,
  type WriteResultData,
} from "./resultData/write.js";
import { buildFileHunks } from "./resultData/patch.js";

/**
 * File Write Tool Plugin
 */
export const writeTool: ToolPlugin = {
  name: "Write",
  searchHint: "create or overwrite files",
  outputSchema: writeOutputSchema,
  isConcurrencySafe: false,
  config: {
    type: "function",
    function: {
      name: "Write",
      description: "Writes a file to the local filesystem.",
      parameters: {
        type: "object",
        properties: {
          file_path: {
            type: "string",
            description:
              "The absolute path to the file to write (must be absolute, not relative)",
          },
          content: {
            type: "string",
            description: "The content to write to the file",
          },
        },
        required: ["file_path", "content"],
        additionalProperties: false,
      },
    },
  },
  prompt: () => `Writes a file to the local filesystem.

Usage:
- This tool will overwrite the existing file if there is one at the provided path.
- If this is an existing file, you MUST use the \`${READ_TOOL_NAME}\` tool first to read the file's contents. This tool will fail if you did not read the file first.
- ALWAYS prefer editing existing files in the codebase. NEVER write new files unless explicitly required.
- NEVER proactively create documentation files (*.md) or README files. Only create documentation files if explicitly requested by the User.
- Only use emojis if the user explicitly requests it. Avoid writing emojis to files unless asked.
- IMPORTANT: Always provide file_path parameter before content parameter when calling this tool.`,
  leanPrompt: `Writes a file to the local filesystem, overwriting if one exists.

When to use: creating a new file, or fully replacing one you've already ${READ_TOOL_NAME}. Overwriting an existing file you haven't ${READ_TOOL_NAME} will fail. For partial changes, use Edit instead.`,
  execute: async (
    args: Record<string, unknown>,
    context: ToolContext,
  ): Promise<ToolResult> => {
    const filePath = args.file_path as string;
    const content = args.content as string;

    // Validate required parameters
    if (!filePath || typeof filePath !== "string") {
      return {
        success: false,
        content: "",
        error: "file_path parameter is required and must be a string",
      };
    }

    if (typeof content !== "string") {
      return {
        success: false,
        content: "",
        error: "content parameter is required and must be a string",
      };
    }

    const resolvedPath = resolvePath(filePath, context.workdir);

    // Trigger conditional rule loading for this file. Resolved like the write
    // itself so rule matching never depends on a relative path's base. Subtree
    // skill discovery rides the same event: work has reached this directory.
    context.messageManager?.triggerFileRead(resolvedPath);
    context.messageManager?.triggerSkillDiscovery(resolvedPath);

    try {
      // Check if file already exists
      let originalContent = "";
      let isExistingFile = false;

      try {
        originalContent = await readFile(resolvedPath, "utf-8");
        isExistingFile = true;
      } catch {
        // File doesn't exist, this is normal for new file creation
        isExistingFile = false;
      }

      // Staleness check, aligned with Claude Code and shared with editTool. It
      // only applies to an existing file this session read: an unread file has
      // no state to compare against, so it is overwritten straight through (see
      // docs/specs/core/fs-tools.md "不要求先读取"). Unlike Edit, Write has no
      // "applies cleanly" escape hatch — it replaces the whole file, so a read
      // state that no longer matches the disk content is still refused. The
      // full-read content-hash fallback avoids false positives from git
      // checkout / editor round-trip save / cloud sync / antivirus.
      // Plan mode is excluded: it has its own stricter write gate (plan-file-
      // only, enforced in permissionManager) whose denial message must surface
      // first.
      if (
        isExistingFile &&
        context.readFileState &&
        context.permissionMode !== "plan"
      ) {
        const state = context.readFileState.get(resolvedPath);
        const currentStats = state ? await stat(resolvedPath) : undefined;
        if (
          state &&
          currentStats &&
          currentStats.mtime.getTime() > state.mtime
        ) {
          const isFullRead =
            state.offset === undefined && state.limit === undefined;
          const contentUnchanged =
            isFullRead &&
            createHash("sha256").update(originalContent).digest("hex") ===
              state.hash;
          if (!contentUnchanged) {
            return {
              success: false,
              content: "",
              error:
                "File has been unexpectedly modified since last read. Read it again before writing to it.",
            };
          }
        }
      }

      // Check if overwriting existing file but content is the same. CC has no
      // such path (it rewrites and reports an update), but skipping a no-op
      // write is worth keeping — same shape and text as a real update, so the
      // model still gets the CC answer.
      if (isExistingFile && originalContent === content) {
        // 一个字节都没变：`+0 −0`，`wave.lines.changed` 也就不涨。
        const data: WriteResultData = {
          type: "update",
          filePath: resolvedPath,
          linesAdded: 0,
          linesRemoved: 0,
        };
        return {
          success: true,
          data,
          content: renderWriteResultData(data),
          shortResult: "No changes needed",
          filePath: resolvedPath,
        };
      }

      // Permission check after validation but before real operation
      if (context.permissionManager) {
        try {
          const permissionContext = context.permissionManager.createContext(
            "Write",
            context.permissionMode || "default",
            context.canUseToolCallback,
            { file_path: filePath, content },
            context.toolCallId,
          );
          const permissionResult =
            await context.permissionManager.checkPermission(permissionContext);

          if (permissionResult.behavior === "deny") {
            return {
              success: false,
              content: "",
              error: `Write operation denied by user, reason: ${permissionResult.message || "No reason provided"}`,
            };
          }
        } catch {
          return {
            success: false,
            content: "",
            error: "Permission check failed",
          };
        }
      }

      // An "allow" that arrives after the call was cancelled must not let a
      // finished call write the file anyway (same rule as Edit).
      if (context.abortSignal?.aborted) {
        return {
          success: false,
          content: "",
          error: "Write was cancelled before the file was written",
        };
      }

      // Ensure directory exists only once the call will actually write: a denied
      // or cancelled call must not leave a directory behind either.
      const fileDir = dirname(resolvedPath);
      try {
        await mkdir(fileDir, { recursive: true });
      } catch (mkdirError) {
        // Ignore directory already exists error
        if (
          mkdirError instanceof Error &&
          !mkdirError.message.includes("EEXIST")
        ) {
          logger.warn(
            `Failed to create directory ${fileDir}: ${mkdirError.message}`,
          );
        }
      }

      // Record snapshot for reversion
      let snapshotId: string | undefined;
      if (context.reversionManager && context.messageId) {
        snapshotId = await context.reversionManager.recordSnapshot(
          context.messageId,
          resolvedPath,
          isExistingFile ? "modify" : "create",
        );
      }

      // Snapshot reading the old file is async too: a cancellation that lands
      // while it is in flight must still stop the write.
      if (context.abortSignal?.aborted) {
        return {
          success: false,
          content: "",
          error: "Write was cancelled before the file was written",
        };
      }

      // Write file (atomic: temp file + rename, so concurrent readers never
      // observe a truncated file). Staleness/OCC was checked above.
      try {
        await atomicWriteFile(resolvedPath, content);
        // Commit snapshot on success
        if (context.reversionManager && snapshotId) {
          await context.reversionManager.commitSnapshot(snapshotId);
        }
      } catch (writeError) {
        return {
          success: false,
          content: "",
          error: `Failed to write file: ${writeError instanceof Error ? writeError.message : String(writeError)}`,
        };
      }

      // Update readFileState so subsequent serialized edits pass staleness check
      if (context.readFileState) {
        const newStats = await stat(resolvedPath);
        const hash = createHash("sha256").update(content).digest("hex");
        context.readFileState.set(resolvedPath, {
          mtime: newStats.mtime.getTime(),
          hash,
          source: "write",
          content,
          offset: undefined,
          limit: undefined,
        });
      }

      const shortResult = isExistingFile ? "File overwritten" : "File created";

      // Line delta for the `wave.lines.changed` metric and the host's `+N −M`:
      // it rides `data`, so the result shape carries it instead of
      // `ToolResult.metadata`.
      const lines = content.split("\n").length;
      const linesRemoved = isExistingFile
        ? originalContent.split("\n").length
        : 0;
      // Hunks only for an overwrite: a new file's whole content is already the
      // `content` parameter, so diffing it would be a second copy of the same text.
      const data: WriteResultData = {
        type: isExistingFile ? "update" : "create",
        filePath: resolvedPath,
        linesAdded: lines,
        linesRemoved,
        ...(isExistingFile
          ? {
              structuredPatch: buildFileHunks(
                resolvedPath,
                originalContent,
                content,
              ),
            }
          : {}),
      };

      logger.debug(`Write tool: ${shortResult}`);

      return {
        success: true,
        data,
        content: renderWriteResultData(data),
        shortResult,
        filePath: resolvedPath,
        startLineNumber: 1,
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      logger.error(`Write tool error: ${errorMessage}`);
      return {
        success: false,
        content: "",
        error: errorMessage,
      };
    }
  },
  formatCompactParams: (
    params: Record<string, unknown>,
    context: ToolContext,
  ) => {
    const filePath = params.file_path as string;
    const content = params.content as string;

    let displayPath = getDisplayPath(filePath || "", context.workdir);

    if (content) {
      const lines = content.split("\n").length;
      const chars = content.length;
      displayPath += ` ${lines} lines, ${chars} chars`;
    }

    return displayPath;
  },
};
