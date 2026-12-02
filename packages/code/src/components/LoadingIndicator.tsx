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
}

export const LoadingIndicator = ({
  isLoading = false,
  isCommandRunning = false,
  isCompacting = false,
  latestTotalTokens = 0,
  compactionStream = "",
}: LoadingIndicatorProps) => {
  return (
    <Box flexDirection="column">
      {/* No label on this row: what the turn is doing is written in the message
          list (`Running Bash…` / `Thinking`, both views), and a label here would
          change width as often as that word changes and shove the token count and
          the abort hint left and right (user report: 「后面的 tokens 和 ESC 文案
          左右晃」). The mark, the count and the hint stay put; the mark is what
          says "still running".
          A compaction takes the row over (`✻ Compacting` below) rather than
          labelling it: still one row on screen, and neither the token count nor
          the abort hint belongs to a compaction. */}
      {isLoading && !isCompacting && (
        <Box>
          <Text color="yellow">✻</Text>
          {latestTotalTokens > 0 && (
            <>
              <Text color="gray" dimColor>
                {" "}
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
            {latestTotalTokens > 0 ? " | " : " "}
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
