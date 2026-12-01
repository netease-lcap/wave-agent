/**
 * Tool parameter transformation utilities for UI rendering
 * Uses tool parameter types from wave-agent-sdk with type assertions based on tool name
 */

import type { ToolBlock } from "wave-agent-sdk/types";
import type {
  WriteToolParameters,
  EditToolParameters,
} from "wave-agent-sdk/types";
import { WRITE_TOOL_NAME, EDIT_TOOL_NAME } from "wave-agent-sdk/constants";

export interface Change {
  oldContent: string;
  newContent: string;
}

/**
 * Parse tool block parameters
 */
function parseToolParameters(toolBlock: ToolBlock): unknown {
  if (!toolBlock.parameters) {
    return {};
  }

  try {
    return JSON.parse(toolBlock.parameters);
  } catch (error) {
    console.warn("Failed to parse tool parameters:", error);
    return {};
  }
}

/**
 * Transform Write tool parameters to changes
 */
export function transformWriteParameters(
  parameters: WriteToolParameters,
  /**
   * 被覆盖文件的原文。只有确认卡带得下来（SDK 在弹卡前读一次盘，工具还没执行、
   * 拿不到结果里的 structuredPatch）；新建文件或读不到时为空 ⇒ 整份算新增。
   */
  oldContent?: string,
): Change[] {
  // Validate required parameters
  if (!parameters || typeof parameters.content !== "string") {
    return [];
  }

  return [
    {
      oldContent: oldContent ?? "",
      newContent: parameters.content,
    },
  ];
}

/**
 * Transform Edit tool parameters to changes
 */
export function transformEditParameters(
  parameters: EditToolParameters,
): Change[] {
  // Validate required parameters
  if (
    !parameters ||
    typeof parameters.old_string !== "string" ||
    typeof parameters.new_string !== "string"
  ) {
    return [];
  }

  return [
    {
      oldContent: parameters.old_string,
      newContent: parameters.new_string,
    },
  ];
}

/**
 * Transform tool block parameters into standardized Change[] array for diff display
 * Forces type judgment based on tool name using type assertions
 */
export function transformParametersToChanges(
  toolName: string,
  parameters: unknown,
  oldContent?: string,
): Change[] {
  try {
    switch (toolName) {
      case WRITE_TOOL_NAME:
        return transformWriteParameters(
          parameters as WriteToolParameters,
          oldContent,
        );

      case EDIT_TOOL_NAME:
        return transformEditParameters(parameters as EditToolParameters);

      default:
        return [];
    }
  } catch (error) {
    console.warn("Failed to transform parameters to changes:", error);
    return [];
  }
}

/**
 * Transform tool block parameters into standardized Change[] array for diff display
 * Forces type judgment based on tool name using type assertions
 */
export function transformToolBlockToChanges(toolBlock: ToolBlock): Change[] {
  try {
    if (!toolBlock.name) {
      return [];
    }

    const parsedParams = parseToolParameters(toolBlock);
    return transformParametersToChanges(toolBlock.name, parsedParams);
  } catch (error) {
    console.warn("Failed to transform tool block to changes:", error);
    return [];
  }
}
