/**
 * Request-wide media budget: how many images one request may carry and how many
 * bytes they may add up to. Aligned with Claude Code's pre-flight trim
 * (`stripExcessMediaItems` in the 2026-03 source snapshot, `Z$o` in 2.1.336):
 * images are queued in message order and, once a cap is crossed, the OLDEST are
 * dropped down to `cap - hysteresis`, each replaced by a text note so the model
 * knows it lost something.
 *
 * Why before the request instead of after a rejection: `imageBudget.ts` bounds
 * a SINGLE image; what actually crosses a provider's whole-body limit (DeepSeek
 * refuses a request over 50MB) is the accumulated images in the history. Waiting
 * for that rejection hands the user an error they cannot act on, for a request
 * we built ourselves.
 *
 * Every number here is Claude Code's own, taken as-is (2.1.336 constants):
 * - 100 media items per request, trimming down to 80 (`RFd` plus the 20-item
 *   hysteresis `we = o - r`, `r = T2a = 20`).
 * - 24MiB of media bytes, trimming down to 14MiB (`C2a = 25165824` plus
 *   `R2a = 10MiB` hysteresis). Their derivation is a 32MiB body ceiling minus
 *   8MiB of headroom for the system prompt, tools, text and JSON escaping.
 *
 * 32MiB is below every provider limit we talk to (DeepSeek refuses bodies over
 * 50MB), so the same numbers are safe everywhere instead of being retuned per
 * provider.
 */
import type {
  ChatCompletionContentPart,
  ChatCompletionContentPartRefusal,
  ChatCompletionMessageParam,
} from "openai/resources.js";
import { logger } from "./globalLogger.js";

/** Media items (images + documents) one request may carry. */
export const OUTBOUND_MEDIA_MAX_ITEMS = 100;

/**
 * Trim down to `max - this` once the item cap is crossed, so that adding one
 * image does not evict exactly one old image on every turn.
 */
export const OUTBOUND_MEDIA_ITEM_HYSTERESIS = 20;

/** Whole-request ceiling; Claude Code's `Ldn` (32MiB). */
export const OUTBOUND_REQUEST_BODY_LIMIT_BYTES = 32 * 1024 * 1024;

/** Room for system prompt, tools, text and JSON escaping. */
export const OUTBOUND_MEDIA_BYTE_HEADROOM_BYTES = 8 * 1024 * 1024;

/** Media bytes one request may carry: 24MiB, i.e. Claude Code's `C2a`. */
export const OUTBOUND_MEDIA_MAX_BYTES =
  OUTBOUND_REQUEST_BODY_LIMIT_BYTES - OUTBOUND_MEDIA_BYTE_HEADROOM_BYTES;

/** Same hysteresis idea as the item cap, expressed in bytes. */
export const OUTBOUND_MEDIA_BYTE_HYSTERESIS = 10 * 1024 * 1024;

/**
 * What a dropped image part becomes. Claude Code's wording (2.1.336), minus its
 * third variant: the note never blames a dimension, so a byte-driven trim does
 * not tell the model "too many images" when the request held three.
 */
const DROPPED_PREFIX = "[media removed: request limit.";
const DROPPED_RE_READ_NOTE =
  "Re-reading pushes out others and re-sends everything, so don't re-read them all.]";

/** The model already answered past this image, so it has seen the image. */
export const OUTBOUND_MEDIA_DROPPED_SEEN = `${DROPPED_PREFIX} You have already seen this, and what you concluded from it still stands. It made room for newer images and documents. ${DROPPED_RE_READ_NOTE}`;

/** The image never reached the model: it did not fit in this request. */
export const OUTBOUND_MEDIA_DROPPED_UNSEEN = `${DROPPED_PREFIX} You have not seen this: it did not fit in the request. If you need it, get it again once, by itself. If it is dropped again, go on without it and say so. ${DROPPED_RE_READ_NOTE}`;

/** Base64 characters a data URL carries; 0 for a remote URL. */
function mediaBytes(url: string): number {
  if (!url.startsWith("data:")) return 0;
  const comma = url.indexOf(",");
  return comma < 0 ? 0 : url.length - comma - 1;
}

/** Any element of an array-shaped message content. */
type MediaContentPart =
  | ChatCompletionContentPart
  | ChatCompletionContentPartRefusal;

interface MediaSlot {
  part: ChatCompletionContentPart;
  bytes: number;
  /** The placeholder this image leaves behind, chosen by whether it was seen. */
  note: string;
}

/**
 * Overrides for tests. A cap and its hysteresis are one pair: raising `maxItems`
 * without lowering `itemHysteresis` leaves the trim target below the cap it
 * just raised. Production callers pass nothing.
 */
export interface OutboundMediaLimits {
  maxItems?: number;
  maxBytes?: number;
  itemHysteresis?: number;
  byteHysteresis?: number;
}

export interface OutboundMediaTrim {
  messages: ChatCompletionMessageParam[];
  removedItems: number;
  removedBytes: number;
}

/**
 * Drop the oldest images until the request fits `maxItems` and `maxBytes`.
 * Returns the input unchanged (same reference) when nothing has to go.
 */
export function applyOutboundMediaBudget(
  messages: ChatCompletionMessageParam[],
  limits: OutboundMediaLimits = {},
): OutboundMediaTrim {
  const maxItems = limits.maxItems ?? OUTBOUND_MEDIA_MAX_ITEMS;
  const maxBytes = limits.maxBytes ?? OUTBOUND_MEDIA_MAX_BYTES;

  // An image is "seen" once an assistant message follows it: the model already
  // answered past it. Claude Code draws the same line by counting turns.
  let lastAssistantIndex = -1;
  for (const [index, message] of messages.entries()) {
    if (message.role === "assistant") lastAssistantIndex = index;
  }

  // Queue every image in message order: index 0 is the oldest.
  const slots: MediaSlot[] = [];
  for (const [index, message] of messages.entries()) {
    const content = message.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part.type !== "image_url") continue;
      slots.push({
        part,
        bytes: mediaBytes(part.image_url?.url ?? ""),
        note:
          index < lastAssistantIndex
            ? OUTBOUND_MEDIA_DROPPED_SEEN
            : OUTBOUND_MEDIA_DROPPED_UNSEEN,
      });
    }
  }

  let items = slots.length;
  let bytes = slots.reduce((total, slot) => total + slot.bytes, 0);
  if (items <= maxItems && bytes <= maxBytes) {
    return { messages, removedItems: 0, removedBytes: 0 };
  }

  // Each cap trims to its own target: crossing the byte cap must NOT also evict
  // images the count cap would have kept. Claude Code runs three independent
  // blocks for exactly this reason (`if (ce.length > o)`, `if (Te > g)`).
  const targetItems =
    items > maxItems
      ? Math.max(
          0,
          maxItems - (limits.itemHysteresis ?? OUTBOUND_MEDIA_ITEM_HYSTERESIS),
        )
      : maxItems;
  const targetBytes =
    bytes > maxBytes
      ? Math.max(
          0,
          maxBytes - (limits.byteHysteresis ?? OUTBOUND_MEDIA_BYTE_HYSTERESIS),
        )
      : maxBytes;
  const droppedParts = new Map<MediaContentPart, string>();
  let removedItems = 0;
  let removedBytes = 0;
  for (const slot of slots) {
    if (items <= targetItems && bytes <= targetBytes) break;
    droppedParts.set(slot.part, slot.note);
    items -= 1;
    bytes -= slot.bytes;
    removedItems += 1;
    removedBytes += slot.bytes;
  }
  if (removedItems === 0) {
    return { messages, removedItems: 0, removedBytes: 0 };
  }

  logger.warn(
    `Outbound media budget: dropped ${removedItems} older image(s) (${removedBytes} bytes) so the request stays within ${maxItems} images / ${maxBytes} bytes`,
  );

  const trimmed = messages.map((message) => {
    const content = message.content;
    if (!Array.isArray(content)) return message;
    if (!content.some((part) => droppedParts.has(part))) return message;
    return {
      ...message,
      content: content.map((part) => {
        const note = droppedParts.get(part);
        return note === undefined ? part : { type: "text", text: note };
      }),
    } as ChatCompletionMessageParam;
  });

  return { messages: trimmed, removedItems, removedBytes };
}
