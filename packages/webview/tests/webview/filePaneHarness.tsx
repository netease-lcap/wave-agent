import React from "react";
import { FilePane, type FilePaneProps } from "../../src/components/FilePane";
import type { FileViewState } from "../../src/types";

/**
 * Test-only adapter for the file panel: the panel's real contract is `file` —
 * one file per first-level tab (spec「文件以一级 Tab 排列」) — but the legacy
 * suites describe a single open file as one `FileViewState`. This renders that
 * one file tab. `fileView: null` renders the conversation file **list** tab
 * (a `kind: "file"` tab with no `file`, at most one). The tab bar itself
 * (labels, same-name suffixes, closing, right-click menu) is covered in
 * `desktopFileTabs.test.tsx`.
 */
export type SingleFilePaneProps = Omit<FilePaneProps, "file"> & {
  /** The one open file; null = the list tab (no file open). */
  fileView: FileViewState | null;
  /** markdown files: which face the tab shows (default rendered preview). */
  markdownView?: "preview" | "source";
};

export const SingleFilePane: React.FC<SingleFilePaneProps> = ({
  fileView,
  markdownView,
  ...rest
}) => (
  <FilePane
    file={
      fileView
        ? {
            path: fileView.path,
            startLine: fileView.startLine,
            endLine: fileView.endLine,
            markdownView,
            fileView,
          }
        : undefined
    }
    {...rest}
  />
);
