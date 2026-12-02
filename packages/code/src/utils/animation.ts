/**
 * 终端状态行的动效参数（纯函数，无 React）—— spec ui/focus-view.md 场景 11。
 *
 * 全部照 Claude Code CLI 的取值（`src/components/Spinner/`）：雪花 12 帧 ping-pong
 * 、每帧 120ms；旁白扫光每 200ms 前进一列、光带 ±1 列、从文案右端走到左端；
 * 「减少动效」下雪花退成一颗 `●`、每 2 秒明暗一次。CC 里那套是按 `React Ink` 的
 * `useAnimationFrame` 写的，这边只保留算得出的那部分，帧时钟见
 * hooks/useAnimationClock.ts。
 */

/** 一帧多少毫秒（CC：`useAnimationFrame(120)`）。 */
export const SPINNER_FRAME_MS = 120;

/**
 * 一轮的帧序：基础帧正放一遍再倒放一遍，前后相接处不跳。
 *
 * 平台差异与 CC 一致（`getDefaultCharacters()`）：macOS 用 `✳`，其它平台换成
 * `*`（`✳` 在部分终端上渲染偏位）；Ghostty 再把收尾的 `✽` 换成 `*`。
 *
 * 字形在格子里的水平位置归终端字体，不归这里的布局：`·` 由正文字体画，
 * `✢ ✶ ✻ ✽` 落到符号 fallback 字体（2026-12 在 Windows 上逐格对号），两者
 * 的 side bearing 差一点点，所以首尾两帧之间有一丝 sub-cell 位移。字符网格里
 * 补不出半列，盒子里加居中也没有可分配的余量（字形 1 列、盒宽 2 列），换帧表
 * 才是唯一能全对齐的做法——代价是失去雪花。CC 同样不修（它的 #41007 与
 * #76424 都是 NOT_PLANNED），只按终端换字符躲开它观测到的那几个。
 */
export function spinnerFrameGlyphs(
  platform: NodeJS.Platform = process.platform,
  term: string | undefined = process.env.TERM,
): string[] {
  const base =
    term === "xterm-ghostty"
      ? ["·", "✢", "✳", "✶", "✻", "*"]
      : platform === "darwin"
        ? ["·", "✢", "✳", "✶", "✻", "✽"]
        : ["·", "✢", "*", "✶", "✻", "✽"];
  return [...base, ...[...base].reverse()];
}

/** 本进程的帧序（模块加载时定一次，与 CC 一样不看运行时开关）。 */
export const SPINNER_FRAMES = spinnerFrameGlyphs();

/** 「减少动效」用的静止字形（CC：`REDUCED_MOTION_DOT`）。 */
export const REDUCED_MOTION_DOT = "●";

/** 「减少动效」的明暗半周期：2 秒一轮 = 1 秒亮、1 秒暗（CC 同值）。 */
export const REDUCED_MOTION_HALF_CYCLE_MS = 1000;

/** 当前帧字形。`elapsedMs` 是挂载后累计的毫秒数。 */
export function spinnerGlyph(elapsedMs: number): string {
  const frame =
    Math.floor(elapsedMs / SPINNER_FRAME_MS) % SPINNER_FRAMES.length;
  return SPINNER_FRAMES[frame];
}

/** 「减少动效」下这一帧该不该压暗。 */
export function reducedMotionDimmed(elapsedMs: number): boolean {
  return Math.floor(elapsedMs / REDUCED_MOTION_HALF_CYCLE_MS) % 2 === 1;
}

/** 扫光走一列需要的毫秒数（CC：`glimmerSpeed` 的非 requesting 档）。 */
export const GLIMMER_STEP_MS = 200;

/** 光带半宽：只提亮 `[center - 1, center + 1]` 这三列（CC：`glimmerIndex ± 1`）。 */
export const GLIMMER_BAND = 1;

/**
 * 这一帧光带中心落在第几列。
 *
 * `cycleLength = 文案宽度 + 20`，起点在 `width + 10`、每帧减 1 —— 于是光带先在
 * 字外右侧待 10 帧、自右向左穿过整行、再在左侧待 10 帧，循环接缝看不见。
 */
export function glimmerIndex(elapsedMs: number, textWidth: number): number {
  const cycleLength = textWidth + 20;
  const position = Math.floor(elapsedMs / GLIMMER_STEP_MS) % cycleLength;
  return textWidth + 10 - position;
}

/** 一段文字的显示列宽：全角/宽字符算两列，其余算一列。 */
export function graphemeWidth(segment: string): number {
  let width = 0;
  for (const char of segment) {
    const code = char.codePointAt(0) ?? 0;
    width += isWideCodePoint(code) ? 2 : 1;
  }
  return width;
}

/**
 * 界面文案里会出现的宽字符区间（CJK / 全角标点 / 谚文）。只覆盖我们自己文案可能
 * 用到的范围：`●`、`…`、`·` 这类符号按一列算，与 Ink 的 string-width 判断一致。
 */
function isWideCodePoint(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6)
  );
}

/**
 * 这一段文案里哪几段落在光带下（扫光要逐段换色）。
 *
 * `center` 来自 {@link glimmerIndex}；某一段只要与 `[center - 1, center + 1]`
 * 有交叠就算被盖住 —— 宽字符占两列，所以「盖住半格」也算亮。
 */
export function litFlags(
  segments: Array<{ width: number }>,
  center: number,
): boolean[] {
  let column = 0;
  return segments.map((part) => {
    const start = column;
    const end = column + part.width - 1;
    column += part.width;
    return end >= center - GLIMMER_BAND && start <= center + GLIMMER_BAND;
  });
}

/**
 * 把文案切成一段段「同宽度的最小单位」并带上各自列宽：扫光要按列着色，不能按
 * UTF-16 下标（一个宽字符占两列）。
 *
 * 按码点切而不是按字素簇：这行文案是英文工具名加省略号，码点与显示单位一一对应；
 * CC 那边用 `Intl.Segmenter` 是因为它的文案里会出现 emoji，这边用不上（也省掉
 * 一个 `lib` 依赖）。
 */
export function segmentByWidth(text: string): Array<{
  segment: string;
  width: number;
}> {
  return Array.from(text, (segment) => ({
    segment,
    width: graphemeWidth(segment),
  }));
}
