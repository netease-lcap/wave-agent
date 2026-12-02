import { describe, it, expect } from "vitest";
import {
  GLIMMER_STEP_MS,
  REDUCED_MOTION_HALF_CYCLE_MS,
  SPINNER_FRAMES,
  SPINNER_FRAME_MS,
  glimmerIndex,
  graphemeWidth,
  litFlags,
  reducedMotionDimmed,
  segmentByWidth,
  spinnerFrameGlyphs,
  spinnerGlyph,
} from "../../src/utils/animation.js";

/**
 * 状态行动效的参数（spec ui/focus-view.md 场景 11）。取值照 Claude Code CLI 的
 * `src/components/Spinner/`：雪花 12 帧 ping-pong 每帧 120ms、扫光每 200ms 一列、
 * 「减少动效」下 `●` 每 2 秒明暗一次。这里只测算得出来的那部分 —— 帧时钟在
 * hooks/useAnimationClock.ts，组件里怎么用它见 LoadingIndicator 的测试。
 */
/** 当前这一帧亮着的是哪几个字（按下标）。 */
const litIndexes = (
  segments: Array<{ segment: string; width: number }>,
  center: number,
): number[] =>
  litFlags(segments, center).flatMap((lit, index) => (lit ? [index] : []));

describe("spinner frames", () => {
  it("plays the base frames forward then backward, so the loop does not jump", () => {
    expect(spinnerFrameGlyphs("darwin", undefined)).toEqual([
      "·",
      "✢",
      "✳",
      "✶",
      "✻",
      "✽",
      "✽",
      "✻",
      "✶",
      "✳",
      "✢",
      "·",
    ]);
  });

  it("swaps ✳ for * off macOS, as CC does", () => {
    const win = spinnerFrameGlyphs("win32", "xterm-256color");
    expect(win).toHaveLength(12);
    expect(win[2]).toBe("*");
    expect(win).not.toContain("✳");
    expect(win).toEqual([...win].reverse());
  });

  it("swaps the closing ✽ for * on Ghostty", () => {
    const ghostty = spinnerFrameGlyphs("linux", "xterm-ghostty");
    expect(ghostty[5]).toBe("*");
    expect(ghostty[6]).toBe("*");
  });

  it("advances one frame per SPINNER_FRAME_MS and wraps after a full round", () => {
    expect(spinnerGlyph(0)).toBe(SPINNER_FRAMES[0]);
    expect(spinnerGlyph(SPINNER_FRAME_MS - 1)).toBe(SPINNER_FRAMES[0]);
    expect(spinnerGlyph(SPINNER_FRAME_MS)).toBe(SPINNER_FRAMES[1]);
    expect(spinnerGlyph(SPINNER_FRAME_MS * 12)).toBe(SPINNER_FRAMES[0]);
    expect(spinnerGlyph(SPINNER_FRAME_MS * 13)).toBe(SPINNER_FRAMES[1]);
  });

  it("dims the reduced-motion mark on alternate one-second halves", () => {
    expect(reducedMotionDimmed(0)).toBe(false);
    expect(reducedMotionDimmed(REDUCED_MOTION_HALF_CYCLE_MS - 1)).toBe(false);
    expect(reducedMotionDimmed(REDUCED_MOTION_HALF_CYCLE_MS)).toBe(true);
    expect(reducedMotionDimmed(REDUCED_MOTION_HALF_CYCLE_MS * 2)).toBe(false);
  });
});

describe("glimmer sweep", () => {
  it("starts off the right edge, then walks one column per step", () => {
    const width = 10;
    expect(glimmerIndex(0, width)).toBe(width + 10);
    expect(glimmerIndex(GLIMMER_STEP_MS, width)).toBe(width + 9);
    expect(glimmerIndex(GLIMMER_STEP_MS * 10, width)).toBe(width);
    expect(glimmerIndex(GLIMMER_STEP_MS * 19, width)).toBe(1);
  });

  it("leaves the text on the left and comes back from the right", () => {
    const width = 10;
    const cycleLength = width + 20;
    expect(glimmerIndex(GLIMMER_STEP_MS * 20, width)).toBe(0);
    expect(glimmerIndex(GLIMMER_STEP_MS * 21, width)).toBe(-1);
    // 光带走到字外再回来：一个周期后回到起点，接缝处没有跳变。
    expect(glimmerIndex(GLIMMER_STEP_MS * cycleLength, width)).toBe(width + 10);
  });

  // 组件里只有被 `litFlags` 标亮的字换色，所以「亮哪几个字」是扫光的全部行为；
  // Ink 的帧里拿不到颜色（测试里 chalk 不上色），只能在这里量。
  it("lights the characters the 3-column band covers", () => {
    const segments = segmentByWidth("Running Bash");
    expect(litIndexes(segments, 3)).toEqual([2, 3, 4]);
    expect(litIndexes(segments, 0)).toEqual([0, 1]);
    expect(litIndexes(segments, 11)).toEqual([10, 11]);
  });

  it("lights nothing while the band is still off the text", () => {
    const segments = segmentByWidth("Running Bash");
    expect(litFlags(segments, segments.length + 10)).toEqual(
      segments.map(() => false),
    );
  });

  it("covers every character exactly once per pass as the clock advances", () => {
    const segments = segmentByWidth("Running Bash");
    const width = segments.length;
    const covered: number[] = [];
    for (let step = 0; step < width; step += 1) {
      covered.push(...litIndexes(segments, width - step));
    }
    expect([...new Set(covered)].sort((a, b) => a - b)).toEqual(
      segments.map((_, index) => index),
    );
  });

  it("keeps a wide character whole when the band only grazes one of its columns", () => {
    // 「中」占两列：光带擦到它任意一列，整字都亮 —— 否则会看到半个字换色。
    const segments = segmentByWidth("A中");
    expect(litIndexes(segments, 1)).toEqual([0, 1]);
    expect(litIndexes(segments, 3)).toEqual([1]);
  });
});

describe("width helpers", () => {
  it("counts wide characters as two columns", () => {
    expect(graphemeWidth("Bash")).toBe(4);
    expect(graphemeWidth("…")).toBe(1);
    expect(graphemeWidth("●")).toBe(1);
    expect(graphemeWidth("中文")).toBe(4);
    expect(graphemeWidth("正在执行 Bash")).toBe(13);
  });

  it("splits text into code points each carrying its own width", () => {
    expect(segmentByWidth("A中…")).toEqual([
      { segment: "A", width: 1 },
      { segment: "中", width: 2 },
      { segment: "…", width: 1 },
    ]);
  });
});
