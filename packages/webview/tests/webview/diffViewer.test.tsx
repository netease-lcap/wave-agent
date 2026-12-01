import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderChatApp, sendCommand } from "./test-utils";
import type { Message } from "wave-agent-sdk";
import {
  EDIT_TOOL_NAME,
  WRITE_TOOL_NAME,
  READ_TOOL_NAME,
} from "wave-agent-sdk/constants";

describe("Diff Viewer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows the overwrite hunk from the tool result, not a whole-file addition", () => {
    // A Write only carries the new content, so deriving the diff from the
    // parameters shows every line as added. The result's own hunks are the only
    // honest source for an overwrite.
    renderChatApp();

    const mockWriteMessage: Message = {
      id: "msg_patch_write",
      role: "assistant" as const,
      timestamp: "2024-01-01T00:00:00.000Z",
      blocks: [
        {
          type: "tool",
          name: WRITE_TOOL_NAME,
          parameters: JSON.stringify({
            file_path: "src/example.ts",
            content: "new line\n",
          }),
          compactParams: "src/example.ts",
          stage: "end" as const,
          success: true,
          id: "write_patch_1",
          data: {
            type: "update",
            filePath: "src/example.ts",
            linesAdded: 1,
            linesRemoved: 1,
            structuredPatch: [
              {
                oldStart: 1,
                oldLines: 1,
                newStart: 1,
                newLines: 1,
                lines: ["-old line", "+new line"],
              },
            ],
          },
        },
      ],
    };

    sendCommand("updateMessages", { messages: [mockWriteMessage] });

    const removed = document.querySelector(".diff-line-removed");
    const added = document.querySelector(".diff-line-added");
    expect(removed?.textContent).toContain("old line");
    expect(added?.textContent).toContain("new line");
  });

  it("shows every replaced site of a replace_all Edit", () => {
    renderChatApp();

    const lines = [
      "-var x = 1;",
      "+let x = 1;",
      " var y = 2;",
      "-var z = 3;",
      "+let z = 3;",
    ];
    const mockEditMessage: Message = {
      id: "msg_patch_edit",
      role: "assistant" as const,
      timestamp: "2024-01-01T00:00:00.000Z",
      blocks: [
        {
          type: "tool",
          name: EDIT_TOOL_NAME,
          parameters: JSON.stringify({
            file_path: "src/example.ts",
            old_string: "var",
            new_string: "let",
            replace_all: true,
          }),
          compactParams: "src/example.ts",
          stage: "end" as const,
          success: true,
          id: "edit_patch_1",
          data: {
            filePath: "src/example.ts",
            replaceAll: true,
            linesAdded: 2,
            linesRemoved: 2,
            structuredPatch: [
              {
                oldStart: 1,
                oldLines: 3,
                newStart: 1,
                newLines: 3,
                lines,
              },
            ],
          },
        },
      ],
    };

    sendCommand("updateMessages", { messages: [mockEditMessage] });

    const removed = document.querySelectorAll(".diff-line-removed");
    const added = document.querySelectorAll(".diff-line-added");
    expect([...removed].map((el) => el.textContent)).toEqual([
      "-var x = 1;",
      "-var z = 3;",
    ]);
    expect([...added].map((el) => el.textContent)).toEqual([
      "+let x = 1;",
      "+let z = 3;",
    ]);
  });

  it("should render diff viewer for Edit tool block", () => {
    renderChatApp();

    // Create a mock message with an Edit tool that should show a diff
    const mockEditMessage: Message = {
      id: "msg_diff_1",
      role: "assistant" as const,
      timestamp: "2024-01-01T00:00:00.000Z",
      blocks: [
        {
          type: "tool",
          name: EDIT_TOOL_NAME,
          parameters: JSON.stringify({
            file_path: "src/example.ts",
            old_string: 'const hello = "world";',
            new_string: 'const greeting = "hello world";',
          }),
          compactParams: "src/example.ts",
          stage: "end" as const,
          success: true,
          id: "edit_123",
        },
      ],
    };

    sendCommand("updateMessages", { messages: [mockEditMessage] });

    // Check that tool block is present
    const toolBlock = document.querySelector(".write-tool-header");
    expect(toolBlock).toBeInTheDocument();

    // Check that diff viewer container is present within the tool block
    const diffContainer = document.querySelector(".diff-viewer-container");
    expect(diffContainer).toBeInTheDocument();

    // Check that diff content is displayed with proper lines
    const removedLine = document.querySelector(".diff-line-removed");
    expect(removedLine).toBeInTheDocument();
    const addedLine = document.querySelector(".diff-line-added");
    expect(addedLine).toBeInTheDocument();

    // Verify the container structure
    const diffContent = document.querySelector(
      ".diff-viewer-container .diff-viewer-content",
    );
    expect(diffContent).toBeInTheDocument();
  });

  it("should render a content preview (not a diff) for Write tool", () => {
    renderChatApp();

    const mockWriteMessage: Message = {
      id: "msg_diff_2",
      role: "assistant" as const,
      timestamp: "2024-01-01T00:00:00.000Z",
      blocks: [
        {
          type: "tool",
          name: WRITE_TOOL_NAME,
          parameters: JSON.stringify({
            file_path: "src/newFile.ts",
            content:
              'export const config = {\n  version: "1.0.0",\n  debug: true\n};',
          }),
          compactParams: "src/newFile.ts",
          stage: "end" as const,
          success: true,
          id: "write_456",
        },
      ],
    };

    sendCommand("updateMessages", { messages: [mockWriteMessage] });

    // Write now renders WriteToolPreview, not a DiffViewer
    const diffContainer = document.querySelector(".diff-viewer-container");
    expect(diffContainer).not.toBeInTheDocument();

    const previewBox = document.querySelector(".write-preview-box");
    expect(previewBox).toBeInTheDocument();
    expect(previewBox).toHaveTextContent(/export const config/);

    // Path and enlarge button are present
    expect(document.querySelector(".write-tool-path")).toHaveTextContent(
      "src/newFile.ts",
    );
    expect(
      document.querySelector('[data-testid="write-preview-open"]'),
    ).toBeInTheDocument();
  });

  it("should not show diff for non-file-editing tools", () => {
    renderChatApp();

    const mockReadMessage: Message = {
      id: "msg_diff_3",
      role: "assistant" as const,
      timestamp: "2024-01-01T00:00:00.000Z",
      blocks: [
        {
          type: "tool",
          name: READ_TOOL_NAME,
          parameters: JSON.stringify({
            file_path: "src/example.ts",
          }),
          compactParams: "src/example.ts",
          stage: "end" as const,
          success: true,
          result: 'const hello = "world";',
          id: "read_999",
        },
      ],
    };

    sendCommand("updateMessages", { messages: [mockReadMessage] });

    // Check that the Read tool container is present
    const toolContainer = document.querySelector(".tool-container");
    expect(toolContainer).toBeInTheDocument();

    // Check that NO diff viewer is rendered for Read tool
    const diffContainer = document.querySelector(".diff-viewer-container");
    expect(diffContainer).not.toBeInTheDocument();
  });

  it("should handle tool with running stage (no diff until complete)", () => {
    renderChatApp();

    const mockRunningEditMessage: Message = {
      id: "msg_diff_4",
      role: "assistant" as const,
      timestamp: "2024-01-01T00:00:00.000Z",
      blocks: [
        {
          type: "tool",
          name: EDIT_TOOL_NAME,
          parameters: JSON.stringify({
            file_path: "src/example.ts",
            old_string: "old content",
            new_string: "new content",
          }),
          compactParams: "src/example.ts",
          stage: "running" as const,
          id: "edit_running_123",
        },
      ],
    };

    sendCommand("updateMessages", { messages: [mockRunningEditMessage] });

    // Tool block should be visible
    const toolBlock = document.querySelector(".write-tool-header");
    expect(toolBlock).toBeInTheDocument();

    // Diff viewer should NOT be present for running stage
    const diffContainer = document.querySelector(".diff-viewer-container");
    expect(diffContainer).not.toBeInTheDocument();
  });

  it("should handle empty or malformed tool parameters gracefully", () => {
    renderChatApp();

    const mockMalformedMessage: Message = {
      id: "msg_diff_5",
      role: "assistant" as const,
      timestamp: "2024-01-01T00:00:00.000Z",
      blocks: [
        {
          type: "tool",
          name: EDIT_TOOL_NAME,
          parameters: "invalid json {malformed",
          compactParams: "unknown",
          stage: "end" as const,
          success: false,
          id: "edit_malformed_456",
        },
      ],
    };

    sendCommand("updateMessages", { messages: [mockMalformedMessage] });

    // Tool block should still be visible
    const toolBlock = document.querySelector(".write-tool-header");
    expect(toolBlock).toBeInTheDocument();

    // Diff viewer should not be present due to malformed parameters
    const diffContainer = document.querySelector(".diff-viewer-container");
    expect(diffContainer).not.toBeInTheDocument();
  });

  it("should display diff alongside other block types", () => {
    renderChatApp();

    const mockMessage: Message = {
      id: "msg_diff_6",
      role: "assistant" as const,
      timestamp: "2024-01-01T00:00:00.000Z",
      blocks: [
        {
          type: "text",
          content: "I will make these changes to your file:",
        },
        {
          type: "tool",
          name: EDIT_TOOL_NAME,
          parameters: JSON.stringify({
            file_path: "src/example.ts",
            old_string: 'const old = "value";',
            new_string: 'const updated = "value";',
          }),
          compactParams: "src/example.ts",
          stage: "end" as const,
          success: true,
          id: "edit_mixed_789",
        },
      ],
    };

    sendCommand("updateMessages", { messages: [mockMessage] });

    // Check that all block types are rendered in the correct order
    const assistantMessages = document.querySelectorAll(".message.assistant");
    const lastAssistant = assistantMessages[assistantMessages.length - 1];
    expect(lastAssistant).toBeInTheDocument();

    const messageContent = lastAssistant.querySelector(".message-content");
    expect(messageContent).toHaveTextContent(/I will make these changes/);

    const toolBlock = lastAssistant.querySelector(".write-tool-header");
    expect(toolBlock).toBeInTheDocument();

    const diffContainer = lastAssistant.querySelector(".diff-viewer-container");
    expect(diffContainer).toBeInTheDocument();

    // Verify diff content
    const removedLine = document.querySelector(".diff-line-removed");
    expect(removedLine).toHaveTextContent(/const old/);
    const addedLine = document.querySelector(".diff-line-added");
    expect(addedLine).toHaveTextContent(/const updated/);
  });

  it("should handle word-level diff for single-line changes", () => {
    renderChatApp();

    const mockSingleLineEdit: Message = {
      id: "msg_diff_7",
      role: "assistant" as const,
      timestamp: "2024-01-01T00:00:00.000Z",
      blocks: [
        {
          type: "tool",
          name: EDIT_TOOL_NAME,
          parameters: JSON.stringify({
            file_path: "src/config.js",
            old_string: "const port = 3000;",
            new_string: "const port = 8080;",
          }),
          compactParams: "src/config.js",
          stage: "end" as const,
          success: true,
          id: "edit_wordlevel_123",
        },
      ],
    };

    sendCommand("updateMessages", { messages: [mockSingleLineEdit] });

    // Check that diff viewer is present
    const diffContainer = document.querySelector(".diff-viewer-container");
    expect(diffContainer).toBeInTheDocument();

    // For single-line changes, should show both removed and added lines
    const removedLines = document.querySelectorAll(".diff-line-removed");
    expect(removedLines.length).toBeGreaterThanOrEqual(1);

    const addedLines = document.querySelectorAll(".diff-line-added");
    expect(addedLines.length).toBeGreaterThanOrEqual(1);

    // Check for word-level highlighting within the lines
    expect(removedLines[0]).toHaveTextContent(/3000/);
    expect(addedLines[0]).toHaveTextContent(/8080/);
  });
});
