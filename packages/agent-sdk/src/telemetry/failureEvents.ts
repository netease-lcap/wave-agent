/**
 * Local-log outlets for the two failures a user can feel that carry **no**
 * telemetry event — spec `enterprise/opentelemetry.md`
 * 「可感知的失败里，只有工具执行有遥测出口」.
 *
 * A failed transcript write and an unreachable MCP server are both real, and
 * neither has a customer-facing event in Claude Code (they exist only in its
 * internal `tengu_*` stream). This side has no internal stream, so they stop at
 * the local log — which is what a support engineer reads anyway.
 *
 * What the old telemetry outlets got right is kept: the once-per-session dedup
 * (a drifted transcript directory fails on every tool step, an unreachable
 * server fails on every dial) and a bounded summary, so `cli.log` stays
 * readable.
 */

import { logger } from "../utils/globalLogger.js";
import type { McpFailureReason } from "../utils/mcpFailure.js";

/** Upper bound on the free-text failure summary written to the log. */
const MESSAGE_LIMIT = 500;

/** Dedup keys already reported: `<sessionId>:<surface>:<detail>`. */
const reportedOnce = new Set<string>();

/**
 * Claim the right to log a once-per-session failure. Returns false when this
 * exact failure was already logged.
 */
function claimOnce(key: string): boolean {
  if (reportedOnce.has(key)) return false;
  reportedOnce.add(key);
  return true;
}

/**
 * Forget that a persistence failure was logged — called after a write finally
 * succeeds, so a later relapse produces a fresh line instead of silence.
 */
export function releasePersistFailure(sessionId: string): void {
  reportedOnce.delete(`${sessionId}:persist`);
}

/** Test seam: forget every dedup key. */
export function resetFailureEventState(): void {
  reportedOnce.clear();
}

function clip(text: string): string {
  return text.length <= MESSAGE_LIMIT
    ? text
    : `${text.slice(0, MESSAGE_LIMIT)}…`;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : String(error);
}

/**
 * Log a transcript write failure — once per session.
 *
 * The directory logged is the one the write actually used, not the session's
 * opening directory (`SessionWorkdir`): when the two disagree, that
 * disagreement *is* what is being diagnosed.
 */
export function reportPersistFailure(input: {
  error: unknown;
  sessionId: string;
  workdir: string;
}): void {
  if (!claimOnce(`${input.sessionId}:persist`)) return;
  logger?.error("Transcript write failed", {
    workdir: input.workdir,
    error: clip(messageOf(input.error)),
  });
}

/**
 * Log an MCP server that could not be reached — once per server per session.
 *
 * `reason` is the part that makes the line diagnosable: without it every entry
 * read `failed to connect`, and there was no telling a missing `npx` from a
 * rejected token from a bad config.
 */
export function reportMcpConnectionFailure(input: {
  error?: unknown;
  /** Why the dial produced nothing, from the closed set in `utils/mcpFailure`. */
  reason: McpFailureReason;
  sessionId: string;
  serverName: string;
  phase: "initialize" | "lazy" | "config";
}): void {
  if (!claimOnce(`${input.sessionId}:mcp:${input.serverName}`)) return;
  logger?.warn("MCP server failed to connect", {
    serverName: input.serverName,
    phase: input.phase,
    reason: input.reason,
    error: input.error === undefined ? undefined : clip(messageOf(input.error)),
  });
}
