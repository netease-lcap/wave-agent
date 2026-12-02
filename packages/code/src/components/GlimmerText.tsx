import React, { useMemo } from "react";
import { Text } from "ink";
import { useAnimationClock } from "../hooks/useAnimationClock.js";
import {
  GLIMMER_STEP_MS,
  glimmerIndex,
  litFlags,
  segmentByWidth,
} from "../utils/animation.js";

export interface GlimmerTextProps {
  /** 要扫光的文案（不含行首标记，标记不参与扫光）。 */
  text: string;
  /** 常态颜色，默认与结算后的摘要行同一种灰。 */
  color?: string;
  /** 光带经过时那一字的颜色。 */
  highlightColor?: string;
  /** 为真时不挂时钟、整行常态色（「减少动效」）。 */
  reducedMotion?: boolean;
}

/**
 * 一行动态文案上有一道高光自右向左循环扫过 —— spec ui/focus-view.md 场景 11。
 *
 * 画法照 Claude Code CLI 的 `GlimmerMessage`：按字素簇算列宽，光带只覆盖
 * `[center - 1, center + 1]` 这几列，落在这几列里的字换一种颜色，其余保持常态色。
 * 终端没有 CSS 的 mask，所以「一道斜光」只能是逐字改色 —— 这也是 CC 的做法。
 */
export const GlimmerText: React.FC<GlimmerTextProps> = ({
  text,
  color = "gray",
  highlightColor = "white",
  reducedMotion = false,
}) => {
  const segments = useMemo(() => segmentByWidth(text), [text]);
  const totalWidth = useMemo(
    () => segments.reduce((sum, part) => sum + part.width, 0),
    [segments],
  );
  const elapsedMs = useAnimationClock(reducedMotion ? null : GLIMMER_STEP_MS);
  const lit = litFlags(segments, glimmerIndex(elapsedMs, totalWidth));

  return (
    <Text color={color}>
      {segments.map((part, index) =>
        lit[index] ? (
          <Text key={index} color={highlightColor}>
            {part.segment}
          </Text>
        ) : (
          <Text key={index}>{part.segment}</Text>
        ),
      )}
    </Text>
  );
};

GlimmerText.displayName = "GlimmerText";
