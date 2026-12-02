import React from "react";
import { Box, Text } from "ink";
import { streamingTail } from "../utils/streamingText.js";

export interface LoadingIndicatorProps {
  isLoading?: boolean;
  isCommandRunning?: boolean;
  isCompacting?: boolean;
  latestTotalTokens?: number;
  /** Accumulated streaming text from the compaction fork; its last 30
   * characters render after the compacting hint (same tail style as the
   * main-loop streaming blocks). */
  compactionStream?: string;
  /**
   * What the turn is doing right now, replacing the plain `Thinking` label
   * (focus view: `Running Bash…`, or `Thinking` itself). It labels *this*
   * line instead of adding one, so the terminal keeps a single state row for
   * the whole turn — the line never blinks out between two tool calls — and it
   * keeps its tokens and `Esc` hint while a call runs.
   *
   * A compaction takes the row over instead of labelling it: the turn is then
   * doing one thing (compacting), and that state has its own row, without the
   * token count and the abort hint.
   */
  activity?: string;
}

export const LoadingIndicator = ({
  isLoading = false,
  isCommandRunning = false,
  isCompacting = false,
  latestTotalTokens = 0,
  compactionStream = "",
  activity,
}: LoadingIndicatorProps) => {
  return (
    <Box flexDirection="column">
      {/* A compaction takes this row over (`✻ Compacting` below) rather than
          borrowing it: still one row on screen, and neither the token count nor
          the abort hint belongs to a compaction. */}
      {isLoading && !isCompacting && (
        <Box>
          <Text color="yellow">✻ {activity ?? "Thinking"} </Text>
          {latestTotalTokens > 0 && (
            <>
              <Text color="gray" dimColor>
                |{" "}
              </Text>
              <Text color="blue" bold>
                {latestTotalTokens.toLocaleString()}
              </Text>
              <Text color="gray" dimColor>
                {" "}
                tokens{" "}
              </Text>
            </>
          )}
          <Text color="gray" dimColor>
            |{" "}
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
      {isCommandRunning && <Text color="blue">✻ Command is running...</Text>}
      {isCompacting && (
        <Box>
          <Text color="magenta">✻ Compacting</Text>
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
