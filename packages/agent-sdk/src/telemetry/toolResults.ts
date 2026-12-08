/***
 * One record per tool call — spec "enterprise/opentelemetry.md"
 * 「工具调用的逐次结果记录」.
 *
 * failureEvents.ts reports the calls that went wrong; this reports every call,
 * the ones that worked included. Both are needed: a failure stream alone can
 * prove that something broke, never how often it did not — a success rate needs
 * a denominator, and "the model never called the tool at all" is a third answer
 * neither stream can give by itself.
 *
 * The attribute set is Claude Code's claude_code.tool_result, field for field,
 * so a dashboard written against one works on the other. The sole omission is
 * git_commit_id / git_branch: Claude Code fills those from a per-call git
 * snapshot this side does not take, and neither helps count successes.
 *
 * Like the failure outlets, this is a side channel: it never throws, never
 * blocks the caller, and does nothing when telemetry is off.
 */

import { logOTelEvent } from "./events.js";
import { getCurrentConfig } from "./instrumentation.js";
import type { StandardAttributeContext } from "./attributes.js";

/**
 * What broke, as Claude Code files it under error_type.
 *
 * Technical only — it says which machinery failed, never who said no. A
 * rejected permission and a hook block are both tool_expected_error; the
 * refusal itself rides decision_source / decision_type, so "how often does the
 * user say no" is a group-by on those, not on this.
 */
export type ToolErrorType =
  | "tool_shell_error"
  | "tool_fs_error"
  | "tool_mcp_call_error"
  | "tool_mcp_auth_error"
  | "tool_mcp_transport_error"
  | "tool_malformed_command"
  | "tool_expected_error"
  | "tool_other_error";

/**
 * Characters kept from tool_input / tool_parameters / error when
 * OTEL_LOG_TOOL_CONTENT is on. Claude Code bounds the same three fields.
 */
const CONTENT_LIMIT = 4096;

export interface ToolResultRecord {
  sessionId: string;
  context?: StandardAttributeContext;
  toolName: string;
  /** The model's tool_use id — the same one for every hop of a script. */
  toolUseId: string;
  success: boolean;
  durationMs: number;
  /** Bytes the model sent, however big the arguments got. */
  inputSizeBytes: number;
  /** Only on success — a failed call produced no result body worth sizing. */
  resultSizeBytes?: number;
  /**
   * Which call of a script this was, counting from 0 under its outer
   * tool_use_id. Absent for a call the model made directly: there the id
   * already identifies it, and a constant 0 would be noise.
   */
  innerCallIndex?: number;
  /** Only on failure. */
  errorType?: ToolErrorType;
  /** The MCP server an mcp__<server>__<tool> name belongs to. */
  mcpServerScope?: string;
  /** Where the permission verdict came from — the only attribution for "denied". */
  decisionSource?: string;
  decisionType?: "accept" | "reject";
  /** The model request this call belonged to, when the caller knows it. */
  requestId?: string;
  /** Raw arguments; only read when OTEL_LOG_TOOL_CONTENT is on. */
  toolInput?: unknown;
  /** The part of the input worth keeping verbatim; same gate. */
  toolParameters?: unknown;
  /** The failure text; same gate. */
  errorDetail?: string;
}

/**
 * One value as a bounded string.
 *
 * Nothing here assumes a string: a call site hands over whatever the tool
 * reported, which for a thrown plugin is an Error or an arbitrary object.
 */
function bounded(value: unknown): string {
  let text: string;
  try {
    text =
      typeof value === "string"
        ? value
        : value instanceof Error
          ? value.message
          : (JSON.stringify(value) ?? "");
  } catch {
    return "";
  }
  return text.length > CONTENT_LIMIT ? text.slice(0, CONTENT_LIMIT) : text;
}

/**
 * Report one tool call.
 *
 * Every attribute is a string on purpose (Claude Code stringifies success and
 * duration_ms too): a log backend that sees true on one record and "true" on
 * the next cannot aggregate either.
 *
 * No per-session ceiling: this is the denominator, and a truncated one reports
 * a success rate nobody can reproduce. Volume belongs to the exporter.
 */
export async function reportToolResult(input: ToolResultRecord): Promise<void> {
  try {
    const content = getCurrentConfig()?.logToolContent === true;
    await logOTelEvent(
      "tool_result",
      {
        tool_use_id: input.toolUseId,
        tool_name: input.toolName,
        success: input.success ? "true" : "false",
        duration_ms: String(input.durationMs),
        tool_input_size_bytes: String(input.inputSizeBytes),
        tool_result_size_bytes:
          input.resultSizeBytes === undefined
            ? undefined
            : String(input.resultSizeBytes),
        inner_call_index:
          input.innerCallIndex === undefined
            ? undefined
            : String(input.innerCallIndex),
        error_type: input.errorType,
        mcp_server_scope: input.mcpServerScope,
        decision_source: input.decisionSource,
        decision_type: input.decisionType,
        request_id: input.requestId,
        // Gated on OTEL_LOG_TOOL_CONTENT: a call's arguments and a failed
        // call's message are the customer's code and file contents.
        tool_input:
          content && input.toolInput !== undefined
            ? bounded(input.toolInput)
            : undefined,
        tool_parameters:
          content && input.toolParameters !== undefined
            ? bounded(input.toolParameters)
            : undefined,
        error:
          content && input.errorDetail !== undefined
            ? bounded(input.errorDetail)
            : undefined,
      },
      input.context,
    );
  } catch {
    // Same rule as the failure outlets: a dropped record is not the caller's
    // problem, and the tool call must not fail because telemetry did.
  }
}
