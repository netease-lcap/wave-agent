import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ChatCompletionContentPart,
  ChatCompletionMessageParam,
} from "openai/resources.js";
import {
  OUTBOUND_MEDIA_BYTE_HYSTERESIS,
  OUTBOUND_MEDIA_DROPPED_SEEN,
  OUTBOUND_MEDIA_DROPPED_UNSEEN,
  OUTBOUND_MEDIA_ITEM_HYSTERESIS,
  OUTBOUND_MEDIA_MAX_BYTES,
  OUTBOUND_MEDIA_MAX_ITEMS,
  OUTBOUND_REQUEST_BODY_LIMIT_BYTES,
  applyOutboundMediaBudget,
} from "../../src/utils/outboundMediaBudget.js";
import { logger } from "../../src/utils/globalLogger.js";

/** An inline image carrying exactly `payloadBytes` base64 characters. */
function imagePart(payloadBytes = 8): ChatCompletionContentPart {
  return {
    type: "image_url",
    image_url: { url: `data:image/png;base64,${"A".repeat(payloadBytes)}` },
  };
}

function textPart(text = "hi"): ChatCompletionContentPart {
  return { type: "text", text };
}

function userMessage(
  ...parts: ChatCompletionContentPart[]
): ChatCompletionMessageParam {
  return { role: "user", content: parts };
}

function imageCount(messages: ChatCompletionMessageParam[]): number {
  let count = 0;
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    count += message.content.filter((part) => part.type === "image_url").length;
  }
  return count;
}

describe("outbound media budget constants", () => {
  it("pins Claude Code's own ceilings", () => {
    // 2.1.336 literals: RFd=100 / T2a=20 / C2a=25165824 / R2a=10485760.
    expect(OUTBOUND_MEDIA_MAX_ITEMS).toBe(100);
    expect(OUTBOUND_MEDIA_ITEM_HYSTERESIS).toBe(20);
    expect(OUTBOUND_REQUEST_BODY_LIMIT_BYTES).toBe(33554432);
    expect(OUTBOUND_MEDIA_MAX_BYTES).toBe(25165824);
    expect(OUTBOUND_MEDIA_MAX_BYTES).toBe(
      OUTBOUND_REQUEST_BODY_LIMIT_BYTES - 8 * 1024 * 1024,
    );
    expect(OUTBOUND_MEDIA_BYTE_HYSTERESIS).toBe(10485760);
  });
});

describe("applyOutboundMediaBudget", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns the input untouched while both caps hold", () => {
    const messages = [
      userMessage(textPart(), imagePart()),
      userMessage(imagePart()),
    ];
    const result = applyOutboundMediaBudget(messages);
    expect(result.messages).toBe(messages);
    expect(result.removedItems).toBe(0);
    expect(result.removedBytes).toBe(0);
  });

  it("drops the oldest images down to the cap minus hysteresis", () => {
    // One image per message, oldest first: 101 images crosses the 100 cap.
    const messages = Array.from({ length: 101 }, () =>
      userMessage(imagePart()),
    );
    const result = applyOutboundMediaBudget(messages);

    // 100 - 20 = 80 survive, 21 oldest go.
    expect(result.removedItems).toBe(21);
    expect(imageCount(result.messages)).toBe(80);
    expect(result.messages).not.toBe(messages);

    // The survivors are the NEWEST ones: the last message still carries an image,
    // the oldest 21 became the placeholder note.
    const first = result.messages[0].content;
    const last = result.messages[100].content;
    expect(Array.isArray(first) && first[0]).toEqual({
      type: "text",
      text: OUTBOUND_MEDIA_DROPPED_UNSEEN,
    });
    expect(Array.isArray(last) && last[0]?.type).toBe("image_url");
  });

  it("drops by bytes as well, oldest first", () => {
    const messages = [
      userMessage(imagePart(1000)),
      userMessage(imagePart(1000)),
      userMessage(imagePart(1000)),
    ];
    const result = applyOutboundMediaBudget(messages, {
      maxBytes: 2000,
      byteHysteresis: 0,
    });

    expect(result.removedItems).toBe(1);
    expect(result.removedBytes).toBe(1000);
    expect(imageCount(result.messages)).toBe(2);
    const first = result.messages[0].content;
    expect(Array.isArray(first) && first[0]).toEqual({
      type: "text",
      text: OUTBOUND_MEDIA_DROPPED_UNSEEN,
    });
  });

  it("counts remote URLs as items but not as bytes", () => {
    const remote: ChatCompletionContentPart = {
      type: "image_url",
      image_url: { url: "https://example.com/a.png" },
    };
    const messages = [userMessage(remote)];
    const result = applyOutboundMediaBudget(messages, { maxBytes: 0 });
    // Zero bytes on the wire, so the byte cap cannot be what drops it.
    expect(result.removedItems).toBe(0);
    expect(result.messages).toBe(messages);
  });

  it("keeps a text part after the image in the same message", () => {
    const messages = [userMessage(imagePart(), textPart("caption"))];
    const result = applyOutboundMediaBudget(messages, {
      maxItems: 1,
      itemHysteresis: 0,
      maxBytes: 1,
      byteHysteresis: 0,
    });
    const content = result.messages[0].content;
    expect(Array.isArray(content)).toBe(true);
    expect(Array.isArray(content) && content).toEqual([
      { type: "text", text: OUTBOUND_MEDIA_DROPPED_UNSEEN },
      { type: "text", text: "caption" },
    ]);
  });

  it("never mutates the input, so the next turn recounts from the full history", () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const messages = Array.from({ length: 101 }, () =>
      userMessage(imagePart()),
    );
    const first = applyOutboundMediaBudget(messages);
    // The trimmed copy is what goes out; the caller's history keeps every image.
    expect(imageCount(messages)).toBe(101);
    // The next turn recounts from that full history, not from the previous result.
    const second = applyOutboundMediaBudget(messages);
    expect(second.removedItems).toBe(first.removedItems);
    expect(imageCount(second.messages)).toBe(imageCount(first.messages));
  });

  it("logs one warning naming the dropped items, bytes and both caps", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const messages = Array.from({ length: 101 }, () =>
      userMessage(imagePart()),
    );
    applyOutboundMediaBudget(messages);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain("dropped 21 older image(s)");
    expect(line).toContain("within 100 images");
    expect(line).toContain(String(OUTBOUND_MEDIA_MAX_BYTES));
  });

  it("counts every image source toward items, only inline data toward bytes", () => {
    const remote: ChatCompletionContentPart = {
      type: "image_url",
      image_url: { url: "https://example.com/a.png" },
    };
    const messages = [
      userMessage(remote),
      userMessage(imagePart(1000)),
      userMessage(imagePart(500)),
    ];
    const result = applyOutboundMediaBudget(messages, {
      maxItems: 2,
      itemHysteresis: 0,
    });
    // The remote URL is oldest, so the item cap drops it — but it never counted
    // toward the byte total, hence removedBytes stays 0.
    expect(result.removedItems).toBe(1);
    expect(result.removedBytes).toBe(0);
    expect(imageCount(result.messages)).toBe(2);
  });

  it("does not evict extra images just because the byte cap was crossed", () => {
    // 91 ten-byte images: the count cap (100) is never crossed, only the byte
    // cap. Claude Code trims dimension by dimension, so exactly one image goes —
    // not the 11 that trimming down to 100 - 20 would take.
    const messages = Array.from({ length: 91 }, () =>
      userMessage(imagePart(10)),
    );
    const result = applyOutboundMediaBudget(messages, {
      maxBytes: 900,
      byteHysteresis: 0,
    });
    expect(result.removedItems).toBe(1);
    expect(imageCount(result.messages)).toBe(90);
  });

  it("trims bytes down to the cap minus hysteresis, not to the cap", () => {
    // 4 x 1000 bytes against a 3000-byte cap: stopping at 3000 would sit exactly
    // on the ceiling, so the 1000-byte hysteresis has to take two images out.
    const messages = [
      userMessage(imagePart(1000)),
      userMessage(imagePart(1000)),
      userMessage(imagePart(1000)),
      userMessage(imagePart(1000)),
    ];
    const result = applyOutboundMediaBudget(messages, {
      maxBytes: 3000,
      byteHysteresis: 1000,
    });
    expect(result.removedItems).toBe(2);
    expect(result.removedBytes).toBe(2000);
    // 4000 - 2000 = 2000 bytes left in two images.
    expect(imageCount(result.messages)).toBe(2);
  });

  it("tells the model whether it had already seen the dropped image", () => {
    // The first image sits before an assistant reply (the model has seen it);
    // the second never reached the model. A one-image cap drops the seen one.
    const messages: ChatCompletionMessageParam[] = [
      userMessage(imagePart()),
      { role: "assistant", content: "ok" },
      userMessage(imagePart()),
    ];
    const result = applyOutboundMediaBudget(messages, {
      maxItems: 1,
      itemHysteresis: 0,
    });
    const first = result.messages[0].content;
    expect(Array.isArray(first) && first[0]).toEqual({
      type: "text",
      text: OUTBOUND_MEDIA_DROPPED_SEEN,
    });
    expect(imageCount(result.messages)).toBe(1);
  });
});
