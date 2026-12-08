import React from "react";
import { Box, Text } from "ink";
import { streamingTail } from "../utils/streamingText.js";
import { formatTokens } from "../utils/formatTokens.js";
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
  /** 这一轮到现在已经流出多少 token（纯字符估算，spec ui/focus-view.md
   * 场景 3）。一轮里模型会被请求多次（每次调完工具再来一次），这个数接着
   * 累加、不归零。不是上下文用量 —— 真实 `usage.total_tokens` 只喂通知组件
   * 的百分比与远控页的上下文环。0 时整段不显示。 */
  streamedTokens?: number;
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

/** token 数字追帧的节拍：50ms 一帧，与 CC CLI `SpinnerAnimationRow` 同一条
 * 动画时钟（那边 12 帧的雪花走 120ms，这颗计数走 50ms）。 */
export const STREAMED_TOKENS_FRAME_MS = 50;

/**
 * 数字每帧追上目标值的步长（tokens）：差得少走小步、差得多追得快。与 CC CLI
 * `SpinnerAnimationRow` 的同一条缓动（那边数的是字符，差 70 走 3、差 200 走
 * 15%、再大走 50），这里按 token 的量级收一档。
 */
const streamedTokensStep = (gap: number): number => {
  if (gap < 40) return 3;
  if (gap < 200) return Math.max(8, Math.ceil(gap * 0.15));
  return 30;
};

/**
 * 让数字一帧一帧追上目标值，而不是直接跳字（`tick` 每 50ms 前进一格）。
 *
 * 目标值变小时（会话被切走、消息列表被压缩替换）就直接落下，不做倒退动画：
 * 那不是「增长」，倒着滚看着像掉字。
 */
function useSmoothStreamedTokens(target: number, tick: number): number {
  const counterRef = React.useRef({ tick, displayed: target });
  const counter = counterRef.current;
  if (target < counter.displayed) counter.displayed = target;
  if (counter.tick !== tick) {
    counter.tick = tick;
    const gap = target - counter.displayed;
    if (gap > 0) {
      counter.displayed = Math.min(
        counter.displayed + streamedTokensStep(gap),
        target,
      );
    }
  }
  return counter.displayed;
}

export const LoadingIndicator = ({
  isLoading = false,
  isCommandRunning = false,
  isCompacting = false,
  streamedTokens = 0,
  compactionStream = "",
  reducedMotion = false,
}: LoadingIndicatorProps) => {
  // 数字按 50ms 一帧追上；只有这一轮真在跑、又不是压缩期间时才挂定时器。
  // 「减少动效」时不追，直接显示目标值。
  const tokenClock = useAnimationClock(
    isLoading && !isCompacting && !reducedMotion
      ? STREAMED_TOKENS_FRAME_MS
      : null,
  );
  const smoothedTokens = useSmoothStreamedTokens(streamedTokens, tokenClock);
  const displayedTokens = reducedMotion ? streamedTokens : smoothedTokens;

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
          {displayedTokens > 0 && (
            <>
              <Text color="gray" dimColor>
                {" | "}
              </Text>
              <Text color="blue" bold>
                {formatTokens(displayedTokens)}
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
