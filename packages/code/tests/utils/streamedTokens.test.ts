import { describe, it, expect } from "vitest";
import type { Message, MessageBlock } from "wave-agent-sdk";
import { estimateTurnStreamedTokens } from "../../src/utils/streamedTokens.js";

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

/** 注入行（记忆、技能列表、系统提醒）：不给用户看，也不是这一轮的起点。 */
const metaLine = (content: string): Message => ({
  ...prompt(content),
  id: `meta-${content}`,
  isMeta: true,
});

describe("estimateTurnStreamedTokens", () => {
  it("counts the text, thinking and tool input of this turn", () => {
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
    expect(estimateTurnStreamedTokens(messages)).toBe(17);
  });

  it("keeps growing across the requests of one turn", () => {
    const messages = [
      prompt("go"),
      assistant("a1", [
        { type: "text", content: "a".repeat(400) },
        {
          type: "tool",
          name: "Bash",
          parameters: '{"command":"ls"}',
          stage: "end",
          result: "b".repeat(4000),
        },
      ]),
      // 工具跑完后 SDK 又开了一条 assistant 消息再来一次：数字接着涨，不归零。
      assistant("a2", [{ type: "text", content: "c".repeat(40) }]),
    ];
    // 100（正文）+ 8（工具入参）+ 10（第二次响应）
    expect(estimateTurnStreamedTokens(messages)).toBe(118);
  });

  it("stops at the user's own prompt, never the previous turns", () => {
    const messages = [
      assistant("a0", [{ type: "text", content: "x".repeat(4000) }]),
      prompt("go"),
      assistant("a1", [{ type: "text", content: "a".repeat(400) }]),
    ];
    expect(estimateTurnStreamedTokens(messages)).toBe(100);
  });

  it("doesn't stop at injected meta lines", () => {
    const messages = [
      prompt("go"),
      assistant("a1", [{ type: "text", content: "a".repeat(400) }]),
      metaLine("memory injected mid-turn"),
      assistant("a2", [{ type: "text", content: "b".repeat(40) }]),
    ];
    // meta 行是这一轮中途注入的，按它切会把这一轮截成两半、数字掉一截。
    expect(estimateTurnStreamedTokens(messages)).toBe(110);
  });

  it("is zero before any response has started", () => {
    expect(estimateTurnStreamedTokens([])).toBe(0);
    expect(estimateTurnStreamedTokens([prompt("go")])).toBe(0);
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
    expect(estimateTurnStreamedTokens(messages)).toBe(8);
  });
});
