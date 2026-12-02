import React from "react";
import { Box, Text } from "ink";
import { streamingTail } from "../utils/streamingText.js";
import { useAnimationClock } from "../hooks/useAnimationClock.js";
import {
  REDUCED_MOTION_DOT,
  REDUCED_MOTION_HALF_CYCLE_MS,
  SPINNER_FRAME_MS,
  reducedMotionDimmed,
  spinnerGlyph,
} from "../utils/animation.js";

export interface LoadingIndicatorProps {
  isLoading?: boolean;
  isCommandRunning?: boolean;
  isCompacting?: boolean;
  latestTotalTokens?: number;
  /** Accumulated streaming text from the compaction fork; its last 30
   * characters render after the compacting hint (same tail style as the
   * main-loop streaming blocks). */
  compactionStream?: string;
  /** 减少动效（settings.json 顶层 `prefersReducedMotion`）：雪花不再轮转，
   * 压成一颗 `●` 每 2 秒明暗一次（spec ui/focus-view.md 场景 11）。 */
  reducedMotion?: boolean;
}

/**
 * 行首那颗雪花：逐帧轮转，装在**固定两列**的盒子里。
 *
 * 画法与取值同 Claude Code CLI（`SpinnerGlyph` + `useAnimationFrame(120)`）：12
 * 帧 ping-pong、每帧 120ms；盒子宽度写死两列，所以字形换宽换窄都不会推动后面的
 * 标签、token 与 `Esc to abort`。引擎算出的每一帧都是「字形 + 一个空格」，与改
 * 动前那颗静止的 `✻ ` 同一列。
 */
const SpinnerMark = ({
  color,
  reducedMotion,
}: {
  color: string;
  reducedMotion: boolean;
}): React.ReactElement => {
  const elapsedMs = useAnimationClock(
    reducedMotion ? REDUCED_MOTION_HALF_CYCLE_MS : SPINNER_FRAME_MS,
  );
  const glyph = reducedMotion ? REDUCED_MOTION_DOT : spinnerGlyph(elapsedMs);
  return (
    <Box width={2}>
      <Text
        color={color}
        dimColor={reducedMotion && reducedMotionDimmed(elapsedMs)}
      >
        {glyph}
      </Text>
    </Box>
  );
};

export const LoadingIndicator = ({
  isLoading = false,
  isCommandRunning = false,
  isCompacting = false,
  latestTotalTokens = 0,
  compactionStream = "",
  reducedMotion = false,
}: LoadingIndicatorProps) => {
  return (
    <Box flexDirection="column">
      {/* The label is the constant `Working`, never the activity word: what the
          turn is doing is written in the message list (`Running Bash…` /
          `Thinking`), and a label that changed with it would change width as
          often as that word changes and shove the token count and the abort hint
          left and right (user report: 「后面的 tokens 和 ESC 文案左右晃」,
          2026-12-02). A constant label cannot move them, and it is the one cue
          that says "still running" even when the list is scrolled away.
          A compaction takes the row over (`✻ Compacting` below) rather than
          labelling it: still one row on screen, and neither the token count nor
          the abort hint belongs to a compaction.
          The mark itself turns (2026-12 user report「把雪花换成动画」): it is the
          only thing on this row that may move, and it moves inside its own fixed
          two-column slot — the reason the label stays constant applies to the
          glyph just as much. */}
      {isLoading && !isCompacting && (
        <Box>
          <SpinnerMark color="yellow" reducedMotion={reducedMotion} />
          <Text color="yellow">Working</Text>
          {latestTotalTokens > 0 && (
            <>
              <Text color="gray" dimColor>
                {" | "}
              </Text>
              <Text color="blue" bold>
                {latestTotalTokens.toLocaleString()}
              </Text>
              <Text color="gray" dimColor>
                {" "}
                tokens
              </Text>
            </>
          )}
          <Text color="gray" dimColor>
            {" | "}
          </Text>
          <Text color="red" bold>
            Esc
          </Text>
          <Text color="gray" dimColor>
            {" "}
            to abort
          </Text>
        </Box>
      )}
      {isCommandRunning && (
        <Box>
          <SpinnerMark color="blue" reducedMotion={reducedMotion} />
          <Text color="blue">Command is running...</Text>
        </Box>
      )}
      {isCompacting && (
        <Box>
          <SpinnerMark color="magenta" reducedMotion={reducedMotion} />
          <Text color="magenta">Compacting</Text>
          {compactionStream && (
            <Text color="gray" wrap="truncate-end">
              {" "}
              {streamingTail(compactionStream)}
            </Text>
          )}
        </Box>
      )}
    </Box>
  );
};

LoadingIndicator.displayName = "LoadingIndicator";
