import React from "react";
import { render } from "../helpers/inkHarness.js";
import { describe, it, expect, afterEach, vi } from "vitest";
import {
  LoadingIndicator,
  STREAMED_TOKENS_FRAME_MS,
} from "../../src/components/LoadingIndicator.js";
import {
  REDUCED_MOTION_DOT,
  SPINNER_FRAMES,
  SPINNER_FRAME_MS,
} from "../../src/utils/animation.js";

/** 行首那颗雪花每帧都在换，断言只钉「一个字符的标记 + 一个空格 + 文案」这个形态。 */
const firstGlyph = (frame: string): string => Array.from(frame)[0] ?? "";

describe("LoadingIndicator", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("should render nothing when idle", () => {
    const { lastFrame } = render(<LoadingIndicator />);
    expect(lastFrame()).toBe("");
  });

  it("should label the row Working and keep the abort hint while a turn runs", () => {
    const { lastFrame } = render(<LoadingIndicator isLoading />);
    const frame = lastFrame() ?? "";
    // A constant label, never the activity word: what the turn is doing is the
    // message list's own row (`Running Bash…` / `Thinking`), and a label that
    // changed with it shoved the count and the hint around.
    expect(frame).toMatch(/^\S Working \| Esc to abort$/u);
    expect(frame).not.toContain("Thinking");
    expect(frame).not.toContain("Compacting");
    // 行首那颗是动画的帧（2026-12：「把雪花换成动画」），不再是固定的 `✻`。
    expect(SPINNER_FRAMES).toContain(firstGlyph(frame));
  });

  it("turns the mark a frame at a time and never moves the label", async () => {
    vi.useFakeTimers();
    const { lastFrame, rerender } = render(<LoadingIndicator isLoading />);
    const first = lastFrame() ?? "";
    expect(first.startsWith(`${SPINNER_FRAMES[0]} Working`)).toBe(true);

    vi.advanceTimersByTime(SPINNER_FRAME_MS);
    rerender(<LoadingIndicator isLoading />);
    const second = lastFrame() ?? "";
    expect(second.startsWith(`${SPINNER_FRAMES[1]} Working`)).toBe(true);
    // 标记占固定两列：换帧只换第一个字符，标签与后面几段一个字符都不挪。
    expect(Array.from(first).slice(1).join("")).toBe(
      Array.from(second).slice(1).join(""),
    );
  });

  it("parks a still dot there when motion is reduced", () => {
    vi.useFakeTimers();
    const { lastFrame } = render(<LoadingIndicator isLoading reducedMotion />);
    expect(lastFrame()).toBe(`${REDUCED_MOTION_DOT} Working | Esc to abort`);
  });

  it("should show the compacting hint", () => {
    const { lastFrame } = render(<LoadingIndicator isCompacting />);
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/^\S Compacting$/u);
    expect(frame).not.toContain("Thinking");
    expect(frame).not.toContain("Working");
  });

  it("should not show a streaming tail before any compaction output arrives", () => {
    const { lastFrame } = render(
      <LoadingIndicator isCompacting compactionStream="" />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/^\S Compacting$/u);
    expect(frame).not.toContain("…");
  });

  it("should show a short compaction stream in full as the tail", () => {
    const { lastFrame } = render(
      <LoadingIndicator isCompacting compactionStream="summarizing" />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/^\S Compacting summarizing$/u);
  });

  it("should show only the last 30 characters of a long compaction stream", () => {
    const stream =
      "We started by reviewing the failing test, then traced the root cause " +
      "into the streaming path and patched the race condition";
    const { lastFrame } = render(
      <LoadingIndicator isCompacting compactionStream={stream} />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain(`…${stream.slice(-30)}`);
    expect(frame).not.toContain("We started by reviewing");
  });

  it("should flatten newlines in the compaction stream tail", () => {
    const stream = "line one\nline two";
    const { lastFrame } = render(
      <LoadingIndicator isCompacting compactionStream={stream} />,
    );
    expect(lastFrame()).toContain("line one\\nline two");
  });

  it("labels the row, then reports tokens and the abort hint", () => {
    const { lastFrame } = render(
      <LoadingIndicator isLoading streamedTokens={1234} />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/^\S Working \| 1,234 tokens \| Esc to abort$/u);
    expect(frame).not.toContain("Thinking");
  });

  it("counts this response up a frame at a time instead of jumping", () => {
    vi.useFakeTimers();
    const { lastFrame, rerender } = render(
      <LoadingIndicator isLoading streamedTokens={100} />,
    );
    expect(lastFrame()).toContain("100 tokens");

    // 内容一次追上来（目标 500）：显示值先只走一小步，下一帧再走一步。
    rerender(<LoadingIndicator isLoading streamedTokens={500} />);
    expect(lastFrame()).toContain("100 tokens");

    vi.advanceTimersByTime(STREAMED_TOKENS_FRAME_MS);
    rerender(<LoadingIndicator isLoading streamedTokens={500} />);
    // gap 400 ≥ 200 ⇒ 这一帧追 30。
    expect(lastFrame()).toContain("130 tokens");

    vi.advanceTimersByTime(STREAMED_TOKENS_FRAME_MS);
    rerender(<LoadingIndicator isLoading streamedTokens={500} />);
    expect(lastFrame()).toContain("160 tokens");
  });

  it("drops straight to a new response's count instead of rolling backwards", () => {
    const { lastFrame, rerender } = render(
      <LoadingIndicator isLoading streamedTokens={900} />,
    );
    expect(lastFrame()).toContain("900 tokens");

    // 下一次响应从零数起：这不是「增长」，不做倒退动画。
    rerender(<LoadingIndicator isLoading streamedTokens={12} />);
    expect(lastFrame()).toContain("12 tokens");
  });

  it("shows the streamed count as-is when motion is reduced", () => {
    const { lastFrame, rerender } = render(
      <LoadingIndicator isLoading reducedMotion streamedTokens={40} />,
    );
    expect(lastFrame()).toContain("40 tokens");

    rerender(<LoadingIndicator isLoading reducedMotion streamedTokens={500} />);
    expect(lastFrame()).toContain("500 tokens");
  });

  it("hands the row over to Compacting during an automatic compaction", () => {
    const { lastFrame } = render(
      <LoadingIndicator
        isLoading
        isCompacting
        streamedTokens={1234}
        compactionStream="summarizing"
      />,
    );
    const frame = lastFrame() ?? "";
    // One row on screen either way: the compaction takes the row over instead
    // of standing next to the activity, and neither the token count nor the
    // abort hint belongs to a compaction.
    expect(frame).toMatch(/^\S Compacting summarizing$/u);
    expect(frame).not.toContain("Thinking");
    expect(frame).not.toContain("Working");
    expect(frame).not.toContain("1,234");
    expect(frame).not.toContain("to abort");
    expect(SPINNER_FRAMES).toContain(firstGlyph(frame));
  });

  it("should show the command running indicator", () => {
    const { lastFrame } = render(<LoadingIndicator isCommandRunning />);
    expect(lastFrame()).toMatch(/^\S Command is running\.\.\.$/u);
  });
});
