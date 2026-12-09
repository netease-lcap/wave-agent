/**
 * OpenTelemetry Event Logging
 *
 * Provides the `logOTelEvent` API for structured session lifecycle events
 * with PII gates.
 *
 * The record shape is Claude Code's, down to the details its own consumers
 * depend on: `body` carries the product prefix (`claude_code.<name>` there,
 * `wave.<name>` here) while `event.name` stays bare, every record carries
 * `event.timestamp` and an in-process `event.sequence`, and the record's
 * severity is left at the OTel default — Claude Code's emitter sets no
 * `severityNumber` at all, so "which records are failures" is a question about
 * `event.name`, not about a level this side would have to invent.
 */

import type { Attributes } from "@opentelemetry/api";
import type { OTelEventName } from "../types/telemetry.js";
import { createHash } from "node:crypto";
import { isInitialized, getCurrentConfig } from "./instrumentation.js";
import { getServiceVersion, standardAttributes } from "./attributes.js";
import type { StandardAttributeContext } from "./attributes.js";

interface OTelLogger {
  emit: (logRecord: {
    timestamp?: Date;
    body?: unknown;
    attributes?: Attributes;
  }) => void;
}

/**
 * Where each record sits in this process's stream of records.
 *
 * A batch exporter delivers records out of order and a collector that merges
 * two hosts cannot tell "this came later" from "this arrived later" — the
 * timestamp has second granularity in some backends. Claude Code stamps the
 * same counter for the same reason.
 */
let nextSequence = 0;

let cachedLogger: OTelLogger | undefined;
let cachedProvider: unknown;

async function getOTelLogger(): Promise<OTelLogger | undefined> {
  try {
    const { logs } = await import("@opentelemetry/api-logs");
    // Keyed on the provider: `shutdownTelemetry()` unregisters it, and a logger
    // captured from the retired provider would keep dropping every event.
    const provider = logs.getLoggerProvider();
    if (!cachedLogger || cachedProvider !== provider) {
      cachedLogger = logs.getLogger(
        "wave.events",
        getServiceVersion(),
      ) as OTelLogger;
      cachedProvider = provider;
    }
    return cachedLogger;
  } catch {
    return undefined;
  }
}

/**
 * Logs a structured event via the OTEL logs API. Respects PII gates.
 *
 * `context` carries what the caller knows about the record (the session it
 * belongs to, and its working directory); every event gets the standard
 * attributes, not just the session bookends — one process hosts several
 * sessions, so an event without `session.id` cannot be attributed to the turn
 * it describes.
 */
export async function logOTelEvent(
  eventName: OTelEventName,
  metadata: Record<string, string | undefined>,
  context?: StandardAttributeContext,
): Promise<void> {
  if (!isInitialized()) return;

  const log = await getOTelLogger();
  if (!log) return;

  const config = getCurrentConfig();
  const attributes: Attributes = {
    // The whole context rides along (session, entrypoint, …): events carry
    // the standard attributes unconditionally, and re-listing the fields here
    // is how `app.entrypoint` went missing while metrics kept it.
    ...standardAttributes({
      ...context,
      includeRepository: config?.includeRepository,
    }),
    // Bare name here, product-prefixed body below — the split Claude Code uses,
    // and the reason a rule written against `event.name = "tool_result"` does
    // not have to know the product.
    "event.name": eventName,
    "event.timestamp": new Date().toISOString(),
    "event.sequence": nextSequence++,
  };

  for (const [key, value] of Object.entries(metadata)) {
    if (value === undefined) continue;
    // Redacted, not dropped: Claude Code sends `<REDACTED>` when its prompt
    // gate is off, so a consumer can tell "this event had a prompt and it was
    // withheld" from "this event never carries a prompt". Dropping the key made
    // those two cases identical.
    attributes[key] =
      key === "prompt" && !config?.logUserPrompts ? "<REDACTED>" : value;
  }

  log.emit({
    timestamp: new Date(),
    body: `wave.${eventName}`,
    attributes,
  });
}

// -- Request-content events (opt-in via OTEL_LOG_TOOL_CONTENT) --

/** System prompt hashes already emitted — the full text is sent once per hash */
const seenSystemPromptHashes = new Set<string>();

/** SHA-256 of content, first 12 hex chars — the dedupe key for content events */
function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex").substring(0, 12);
}

/**
 * Emit the system prompt event, deduped by hash so a long session sends each
 * variant once instead of on every request. Gated by `OTEL_LOG_TOOL_CONTENT` —
 * with the gate off this is a no-op, and the caller does not have to check.
 *
 * Claude Code also emits a `tool_schema` event here; Wave no longer does. It is
 * not one of Claude Code's event names, so a dashboard built against Claude Code
 * has no rule for it, and the schema itself is recoverable from the request.
 */
export async function logRequestContentEvents(
  input: {
    systemPrompt?: string;
  },
  context?: StandardAttributeContext,
): Promise<void> {
  if (!isInitialized()) return;
  const config = getCurrentConfig();
  if (!config?.logToolContent) return;

  const systemPrompt = input.systemPrompt;
  if (!systemPrompt) return;

  const hash = hashContent(systemPrompt);
  if (seenSystemPromptHashes.has(hash)) return;
  seenSystemPromptHashes.add(hash);

  logOTelEvent(
    "system_prompt",
    {
      system_prompt_hash: hash,
      system_prompt: systemPrompt,
      // Claude Code's own field: the hash proves two requests shared a prompt,
      // the length says how big the shared one was.
      system_prompt_length: String(systemPrompt.length),
    },
    context,
  ).catch(() => {});
}

/**
 * Forget which content variants were already sent. Called after compaction:
 * the next request's context is a different shape, and re-reporting it is what
 * the dedupe would otherwise suppress.
 */
export function resetContentEventState(): void {
  seenSystemPromptHashes.clear();
}
