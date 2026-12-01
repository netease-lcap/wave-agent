import React, { useMemo } from "react";
import { diffLines, type Change } from "diff";
import {
  transformToolBlockToChanges,
  transformParametersToChanges,
} from "../utils/diffTransform";
import { renderWordLevelDiff } from "../utils/diffHighlight";
import { parseHunks, type DiffRow } from "../utils/diffHunks";
import { hunksOf, hunksToUnified } from "../utils/toolPatch";
import { WRITE_TOOL_NAME, EDIT_TOOL_NAME } from "wave-agent-sdk/constants";
import type { ToolBlock } from "wave-agent-sdk/types";
import "../styles/DiffViewer.css";

interface DiffViewerProps {
  toolBlock?: ToolBlock;
  toolName?: string;
  parameters?: unknown;
  /**
   * `Write` 覆盖已有文件时的原文 —— 只有确认卡带得下来。工具还没执行，结果里的
   * `structuredPatch` 不存在，宿主又不碰文件系统，所以由 SDK 在弹卡前读一次盘。
   */
  oldContent?: string;
}

/**
 * DiffViewer component that extracts and displays diffs from tool blocks
 * Uses transformToolBlockToChanges from wave-agent-sdk to get file changes
 */
export const DiffViewer: React.FC<DiffViewerProps> = ({
  toolBlock,
  toolName,
  parameters,
  oldContent,
}) => {
  // Diff detection and transformation
  const changes = useMemo(() => {
    try {
      if (toolBlock) {
        // Skip parsing during streaming - parameters are still being received and incomplete
        if (toolBlock.stage === "streaming") {
          return [];
        }
        return transformToolBlockToChanges(toolBlock);
      } else if (toolName && parameters) {
        return transformParametersToChanges(toolName, parameters, oldContent);
      }
      return [];
    } catch (error) {
      console.warn("Error transforming tool block to changes:", error);
      return [];
    }
  }, [toolBlock, toolName, parameters, oldContent]);

  // The tool result carries the hunks the SDK computed from the whole file
  // before vs after. It is the only honest source for an overwrite (the
  // parameters hold just the new content) and for a `replace_all` (the
  // parameters describe one site, the file may hold N).
  const patch = useMemo(
    () => (toolBlock ? hunksOf(toolBlock) : undefined),
    [toolBlock],
  );

  const patchRows = useMemo(
    () => (patch ? parseHunks(hunksToUnified(patch)) : undefined),
    [patch],
  );

  const hasPatch = patchRows !== undefined && patchRows.length > 0;

  const showDiff =
    (changes.length > 0 || hasPatch) &&
    (toolBlock ? ["end"].includes(toolBlock.stage) : true) &&
    (toolBlock?.name || toolName) &&
    [WRITE_TOOL_NAME, EDIT_TOOL_NAME].includes(
      toolBlock?.name || toolName || "",
    );

  /**
   * Rows straight from the tool result's own hunks. Nothing is re-diffed here:
   * the SDK already compared the whole file before vs after, so an overwrite and
   * a replace-all both show every line they really touched.
   */
  const renderPatchDiff = () => {
    if (!patchRows) return null;
    const elements: React.ReactNode[] = [];
    patchRows.forEach((row: DiffRow, index: number) => {
      if (row.kind === "hunk") {
        elements.push(
          <div key={`patch-gap-${index}`} className="diff-line-ellipsis">
            ...
          </div>,
        );
        return;
      }
      if (row.kind === "no-newline") return;
      if (row.kind === "context") {
        elements.push(
          <div
            key={`patch-context-${index}`}
            className="diff-line diff-line-context"
          >
            <span className="diff-prefix"> </span>
            <span className="diff-content">{row.old?.text ?? ""}</span>
          </div>,
        );
        return;
      }
      if (row.kind === "pair") {
        const { removedParts, addedParts } = renderWordLevelDiff(
          row.old?.text ?? "",
          row.new?.text ?? "",
          `patch-pair-${index}`,
        );
        elements.push(
          <div
            key={`patch-removed-${index}`}
            className="diff-line diff-line-removed"
          >
            <span className="diff-prefix">-</span>
            <span className="diff-content">{removedParts}</span>
          </div>,
        );
        elements.push(
          <div
            key={`patch-added-${index}`}
            className="diff-line diff-line-added"
          >
            <span className="diff-prefix">+</span>
            <span className="diff-content">{addedParts}</span>
          </div>,
        );
        return;
      }
      if (row.kind === "removed") {
        elements.push(
          <div
            key={`patch-removed-only-${index}`}
            className="diff-line diff-line-removed"
          >
            <span className="diff-prefix">-</span>
            <span className="diff-content">{row.old?.text ?? ""}</span>
          </div>,
        );
        return;
      }
      elements.push(
        <div
          key={`patch-added-only-${index}`}
          className="diff-line diff-line-added"
        >
          <span className="diff-prefix">+</span>
          <span className="diff-content">{row.new?.text ?? ""}</span>
        </div>,
      );
    });
    return (
      <div className="diff-changes">
        <div className="diff-change">{elements}</div>
      </div>
    );
  };

  // Render expanded diff display using word-level diff for all scenarios
  const renderExpandedDiff = () => {
    if (changes.length === 0) return null;

    return (
      <div className="diff-changes">
        {changes.map((change, changeIndex) => {
          const lineDiffsResult = diffLines(
            change.oldContent || "",
            change.newContent || "",
          );

          // Extract removed and added lines for word-level comparison
          const diffLinesElements: React.ReactNode[] = [];
          let pendingRemoved: string[] = [];
          let pendingAdded: string[] = [];
          let groupIndex = 0;

          const splitLines = (text: string) => {
            if (!text) return [];
            const lines = text.split("\n");
            // If the last line is empty, it's usually because the text ended with a newline
            if (lines.length > 0 && lines[lines.length - 1] === "") {
              return lines.slice(0, -1);
            }
            return lines;
          };

          const flushPending = () => {
            const maxLines = Math.max(
              pendingRemoved.length,
              pendingAdded.length,
            );
            for (let i = 0; i < maxLines; i++) {
              const oldLine = pendingRemoved[i] || "";
              const newLine = pendingAdded[i] || "";

              if (i < pendingRemoved.length && i < pendingAdded.length) {
                // Both lines exist - do word-level diff
                const { removedParts, addedParts } = renderWordLevelDiff(
                  oldLine,
                  newLine,
                  `paired-${changeIndex}-${groupIndex}-${i}`,
                );

                diffLinesElements.push(
                  <div
                    key={`removed-${changeIndex}-${groupIndex}-${i}`}
                    className="diff-line diff-line-removed"
                  >
                    <span className="diff-prefix">-</span>
                    <span className="diff-content">{removedParts}</span>
                  </div>,
                );

                diffLinesElements.push(
                  <div
                    key={`added-${changeIndex}-${groupIndex}-${i}`}
                    className="diff-line diff-line-added"
                  >
                    <span className="diff-prefix">+</span>
                    <span className="diff-content">{addedParts}</span>
                  </div>,
                );
              } else if (i < pendingRemoved.length) {
                // Only removed line
                const { removedParts } = renderWordLevelDiff(
                  oldLine,
                  "",
                  `removed-only-${changeIndex}-${groupIndex}-${i}`,
                );

                diffLinesElements.push(
                  <div
                    key={`removed-only-${changeIndex}-${groupIndex}-${i}`}
                    className="diff-line diff-line-removed"
                  >
                    <span className="diff-prefix">-</span>
                    <span className="diff-content">{removedParts}</span>
                  </div>,
                );
              } else if (i < pendingAdded.length) {
                // Only added line
                const { addedParts } = renderWordLevelDiff(
                  "",
                  newLine,
                  `added-only-${changeIndex}-${groupIndex}-${i}`,
                );

                diffLinesElements.push(
                  <div
                    key={`added-only-${changeIndex}-${groupIndex}-${i}`}
                    className="diff-line diff-line-added"
                  >
                    <span className="diff-prefix">+</span>
                    <span className="diff-content">{addedParts}</span>
                  </div>,
                );
              }
            }
            pendingRemoved = [];
            pendingAdded = [];
            groupIndex++;
          };

          lineDiffsResult.forEach((part: Change, partIndex: number) => {
            if (part.removed) {
              pendingRemoved.push(...splitLines(part.value));
            } else if (part.added) {
              pendingAdded.push(...splitLines(part.value));
            } else {
              flushPending();
              const lines = splitLines(part.value);
              const contextLimit = 3;

              let displayLines = lines;
              let showEllipsisBefore = false;
              let showEllipsisAfter = false;

              if (partIndex === 0) {
                // Start of diff: show last N lines
                if (lines.length > contextLimit) {
                  displayLines = lines.slice(-contextLimit);
                  showEllipsisBefore = true;
                }
              } else if (partIndex === lineDiffsResult.length - 1) {
                // End of diff: show first N lines
                if (lines.length > contextLimit) {
                  displayLines = lines.slice(0, contextLimit);
                  showEllipsisAfter = true;
                }
              } else {
                // Middle of diff: show first N and last N lines
                if (lines.length > contextLimit * 2) {
                  displayLines = [
                    ...lines.slice(0, contextLimit),
                    "...",
                    ...lines.slice(-contextLimit),
                  ];
                }
              }

              if (showEllipsisBefore) {
                diffLinesElements.push(
                  <div
                    key={`ellipsis-before-${changeIndex}-${groupIndex}`}
                    className="diff-line-ellipsis"
                  >
                    ...
                  </div>,
                );
              }

              displayLines.forEach((line, lineIndex) => {
                if (line === "...") {
                  diffLinesElements.push(
                    <div
                      key={`ellipsis-middle-${changeIndex}-${groupIndex}-${lineIndex}`}
                      className="diff-line-ellipsis"
                    >
                      ...
                    </div>,
                  );
                  return;
                }
                const { addedParts } = renderWordLevelDiff(
                  line,
                  line,
                  `context-${changeIndex}-${groupIndex}-${lineIndex}`,
                );
                diffLinesElements.push(
                  <div
                    key={`context-${changeIndex}-${groupIndex}-${lineIndex}`}
                    className="diff-line diff-line-context"
                  >
                    <span className="diff-prefix"> </span>
                    <span className="diff-content">{addedParts}</span>
                  </div>,
                );
              });

              if (showEllipsisAfter) {
                diffLinesElements.push(
                  <div
                    key={`ellipsis-after-${changeIndex}-${groupIndex}`}
                    className="diff-line-ellipsis"
                  >
                    ...
                  </div>,
                );
              }
              groupIndex++;
            }
          });
          flushPending();

          return (
            <div key={changeIndex} className="diff-change">
              {diffLinesElements}
            </div>
          );
        })}
      </div>
    );
  };

  // Don't render anything if no diff should be shown
  if (!showDiff) {
    return null;
  }

  return (
    <div className="diff-viewer-container">
      <div className="diff-viewer-content" tabIndex={0}>
        {hasPatch ? renderPatchDiff() : renderExpandedDiff()}
        {!hasPatch && changes.length === 0 && (
          <div className="diff-empty">No changes</div>
        )}
      </div>
    </div>
  );
};
