import { describe, it, expect } from "vitest";
import type { Message, MessageBlock } from "wave-agent-sdk";
import { estimateStreamedTokens } from "../../src/utils/streamedTokens.js";

const assistant = (id: string, blocks: MessageBlock[]): Message => ({
  id,
  role: "assistant",
  blocks,
  timestamp: "2026-01-01T00:00:00.000Z",
});

const prompt = (content: string): Message => ({
  id: `u-${content}`,
  role: "user",
  blocks: [{ type: "text", content }],
  timestamp: "2026-01-01T00:00:00.000Z",
});

describe("estimateStreamedTokens", () => {
  it("counts this response alone: text, thinking and tool input", () => {
    const messages = [
      prompt("go"),
      assistant("a1", [
        { type: "reasoning", content: "thinking about it" },
        { type: "text", content: "你好世界" },
        {
          type: "tool",
          name: "Bash",
          parameters: '{"command":"ls"}',
          stage: "streaming",
        },
      ]),
    ];
    // 4 CJK + 17/4 → 5 + 16/2（JSON 更紧的比例）→ 8
    expect(estimateStreamedTokens(messages)).toBe(17);
  });

  it("only counts the last response, never the earlier ones", () => {
    const messages = [
      assistant("a1", [{ type: "text", content: "a".repeat(4000) }]),
      prompt("again"),
      assistant("a2", [{ type: "text", content: "ok" }]),
    ];
    expect(estimateStreamedTokens(messages)).toBe(1);
  });

  it("is zero before any response has started", () => {
    expect(estimateStreamedTokens([])).toBe(0);
    expect(estimateStreamedTokens([prompt("go")])).toBe(0);
  });

  it("ignores tool results and notice lines", () => {
    const messages = [
      assistant("a1", [
        {
          type: "tool",
          name: "Bash",
          parameters: '{"command":"ls"}',
          stage: "end",
          result: "x".repeat(400),
        },
        { type: "notice", level: "info", content: "hook said something long" },
      ]),
    ];
    expect(estimateStreamedTokens(messages)).toBe(8);
  });
});
