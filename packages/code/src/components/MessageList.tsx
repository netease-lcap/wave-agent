import React, { useLayoutEffect, useRef } from "react";
import os from "os";
import { Box, Text, Static } from "ink";
import { useTerminalSize } from "../contexts/useTerminalSize.js";
import type { Message, MessageBlock } from "wave-agent-sdk";
import { MessageBlockItem } from "./MessageBlockItem.js";
import { Markdown } from "./Markdown.js";
import {
  projectFocusView,
  type FocusLive,
  type FocusRow,
} from "../utils/focusProjection.js";

const MAX_MESSAGES_COLLAPSED = 30;
const MAX_MESSAGES_EXPANDED = 10;

export interface MessageListProps {
  messages: Message[];
  isExpanded?: boolean;
  version?: string;
  workdir?: string;
  /**
   * Focus view (settings `viewMode: "focus"`, or `/focus` for this session):
   * every assistant text block stays, and the process between two of them
   * folds into one grey line.
   */
  focusView?: boolean;
  /**
   * The runtime's live-turn signal (`useChat`'s `isLoading`). Focus view only
   * settles a round once the turn is over — what it printed into the
   * append-only `<Static>` zone can never change.
   */
  isStreaming?: boolean;
}

const FocusRowItem = ({ row }: { row: FocusRow }) => {
  switch (row.kind) {
    case "question":
    case "kept":
    case "notice":
      return (
        <MessageBlockItem
          block={row.block}
          message={row.message}
          isExpanded={false}
          paddingTop={1}
        />
      );
    case "text":
      return (
        <Box paddingTop={1}>
          <Markdown>{row.content}</Markdown>
        </Box>
      );
    case "fold":
      return (
        <Box paddingTop={1}>
          <Text color="gray" dimColor>{`· 隐藏 ${row.count} 条过程`}</Text>
        </Box>
      );
  }
};

/** The dynamic zone of the round that is still running. */
const FocusLiveView = ({ text, status }: { text: string; status?: string }) => {
  if (!text.trim() && !status) return null;
  return (
    <Box flexDirection="column">
      {text.trim() && (
        <Box paddingTop={1}>
          <Markdown>{text}</Markdown>
        </Box>
      )}
      {status && (
        <Box paddingTop={1}>
          <Text color="gray" dimColor>{`· ${status}`}</Text>
        </Box>
      )}
    </Box>
  );
};

/**
 * The part of the streaming text that is not on screen yet.
 *
 * A text block can reopen (`stage "end"` → `"streaming"`) after its row was
 * handed to `<Static>`, which never rewrites a printed row: the frozen prefix
 * stays in the terminal output. The live zone must therefore render only what
 * came after **everything already printed**, or the first words appear twice
 * (the same reopen the normal view handles with `frozenContentRef`).
 *
 * The baseline is the accumulated printed length rather than the first row's
 * length: a block that reopens a second time already had its tail printed as a
 * `#n` row, so slicing from the first row would replay that middle tail.
 */
const liveTail = (
  live: FocusLive | undefined,
  printedLength: Map<string, number>,
): string => {
  if (!live?.text) return "";
  const printed = printedLength.get(live.text.key);
  return printed === undefined
    ? live.text.content
    : live.text.content.slice(printed);
};

export const MessageList = React.memo(
  ({
    messages,
    isExpanded = false,
    version,
    workdir,
    focusView = false,
    isStreaming = false,
  }: MessageListProps) => {
    const maxMessages = isExpanded
      ? MAX_MESSAGES_EXPANDED
      : MAX_MESSAGES_COLLAPSED;
    // Bound the <Static> history to the terminal width. The static node is
    // absolutely positioned, so without an explicit width Yoga measures it
    // against its content: any row whose natural width exceeds the terminal
    // (e.g. long tool compactParams) widens the node past the viewport, and
    // the node's height stays at the pre-resize measurement while children
    // re-layout at the wider width — leaving a block of blank rows between
    // the last message and the input box on session restore.
    const { columns } = useTerminalSize();

    const welcomeMessage = (
      <Box flexDirection="column" paddingTop={1}>
        <Text color="gray">WAVE{version ? ` v${version}` : ""}</Text>
        {workdir && (
          <Text color="gray" wrap="truncate-middle">
            {workdir.replace(os.homedir(), "~")}
          </Text>
        )}
      </Box>
    );

    // Filter out meta messages
    const visibleMessages = messages.filter((m) => !m.isMeta);

    // Focus view keeps every assistant text block and folds the process between
    // them into one line each. Ctrl+O ("expand") deliberately falls through to
    // the full view: that is the only way back to the process, so it must not
    // be folded.
    const focusProjection =
      focusView && !isExpanded
        ? projectFocusView({ messages: visibleMessages, isStreaming })
        : undefined;

    // Focus rows are committed into the append-only zone by key, never replaced:
    // `<Static>` finds its frozen prefix by position (`items.slice(index)`), so a
    // projection that drops a row would make it print a later row a second time.
    // Rows can drop — a text block reopens (stage "end" → "streaming") and the
    // projection hands it to the live zone until it ends again — and the
    // committed copy is what keeps the printed history intact through that.
    // How much of each text row already reached the screen: a reopened block
    // comes back under the same key with more content, and the printed row has
    // nowhere to put it.
    const committedFocusRowsRef = useRef(new Map<string, FocusRow>());
    const committedTextLengthRef = useRef(new Map<string, number>());
    if (focusProjection) {
      for (const row of focusProjection.rows) {
        const committed = committedFocusRowsRef.current;
        if (committed.has(row.key)) {
          if (row.kind !== "text") continue;
          const printed = committedTextLengthRef.current.get(row.key) ?? 0;
          if (row.content.length <= printed) continue;
          // The unprinted tail gets its own row. It lands at the end of the
          // append-only zone rather than right under the frozen prefix — nothing
          // can rewrite a printed row, and losing the tail would be worse.
          const tailKey = `${row.key}#${printed}`;
          committed.set(tailKey, {
            ...row,
            key: tailKey,
            content: row.content.slice(printed),
          });
          committedTextLengthRef.current.set(row.key, row.content.length);
          continue;
        }
        committed.set(row.key, row);
        if (row.kind === "text") {
          committedTextLengthRef.current.set(row.key, row.content.length);
        }
      }
    }

    const isRunning = (b: MessageBlock) =>
      (b.type === "tool" &&
        (b.stage === "running" ||
          b.stage === "streaming" ||
          b.stage === "start")) ||
      (b.type === "reasoning" && b.stage === "streaming") ||
      (b.type === "text" && b.stage === "streaming");

    // Flatten messages into blocks with metadata
    // Include streaming text blocks (rendered as truncated gray text)
    const allBlocks = visibleMessages.flatMap((message, messageIndex) => {
      return message.blocks.map((block, blockIndex) => ({
        block,
        message,
        messageIndex,
        // Unique key for each block to help Static component
        key: `${message.id}-${blockIndex}`,
      }));
    });

    // Find message indices that have any running/streaming block
    const runningMessageIndices = new Set<number>();
    for (const item of allBlocks) {
      if (isRunning(item.block)) {
        runningMessageIndices.add(item.messageIndex);
      }
    }

    // Determine which blocks are static vs dynamic
    // Blocks not in the last message are always static.
    // For the last message: if any block is running/streaming, blocks in that message are dynamic,
    // except text/reasoning blocks that have already completed (stage === "end")
    const lastMessageIndex = visibleMessages.length - 1;
    const blocksWithStatus = allBlocks.map((item) => {
      const isInLastMessage = item.messageIndex === lastMessageIndex;
      const isBlockCompleted =
        (item.block.type === "text" || item.block.type === "reasoning") &&
        item.block.stage === "end";
      const isDynamic =
        !isExpanded &&
        isInLastMessage &&
        !isBlockCompleted &&
        runningMessageIndices.has(item.messageIndex);
      return { ...item, isDynamic };
    });

    const staticBlocks = blocksWithStatus.filter((b) => !b.isDynamic);
    const dynamicBlocks = blocksWithStatus.filter((b) => b.isDynamic);

    const staticItems = [
      {
        isWelcome: true,
        key: "welcome",
        block: undefined,
        message: undefined,
        messageIndex: -1,
      },
      ...staticBlocks.map((b) => ({ ...b, isWelcome: false })),
    ];

    // Focus rows are already in display order; the welcome banner leads them.
    const focusStaticItems: ({ isWelcome: true; key: string } | FocusRow)[] = [
      { isWelcome: true, key: "welcome" },
      ...committedFocusRowsRef.current.values(),
    ];

    // Truncation keeps cutting on the message count (not on rows): a focus row
    // carries the index of its round's last message, so a round is dropped or
    // kept whole.
    const isTruncated = (messageIndex: number) =>
      visibleMessages.length > maxMessages &&
      messageIndex < visibleMessages.length - maxMessages;

    // Track the content that was written into the append-only <Static> zone for
    // each block. Ink's <Static> never updates an already-rendered item, so when
    // a text/reasoning block reopens (stage "end" -> "streaming") the frozen
    // prefix stays on screen while the dynamic zone would re-render the FULL
    // accumulated content — duplicating the first words. Rendering only the
    // delta (content beyond the frozen prefix) in the dynamic zone avoids the
    // overlap.
    const frozenContentRef = useRef(new Map<string, string>());
    // Mirrors <Static>'s internal index (the previous static items.length) so we
    // know which static items are actually appended to the terminal output in
    // this render pass. Only those items get their content frozen.
    const staticIndexRef = useRef(0);

    useLayoutEffect(() => {
      staticIndexRef.current = staticItems.length;
    }, [staticItems.length]);

    // Record the content of static items being appended this pass, and prune
    // keys for blocks that no longer exist (e.g. rewound or cleared messages).
    // Only text/reasoning blocks carry content and can reopen (end -> streaming).
    //
    // Focus rows are not part of this map: their own append-only commit (above)
    // keeps the printed history intact, and the live zone reads the same
    // committed rows to avoid reprinting a reopened block.
    const currentKeys = new Set<string>();
    if (!focusProjection) {
      staticItems.forEach((item, position) => {
        if (item.isWelcome) return;
        currentKeys.add(item.key);
        if (
          position >= staticIndexRef.current &&
          (item.block!.type === "text" || item.block!.type === "reasoning")
        ) {
          frozenContentRef.current.set(item.key, item.block!.content);
        }
      });
      for (const item of dynamicBlocks) {
        currentKeys.add(item.key);
      }
      for (const key of frozenContentRef.current.keys()) {
        if (!currentKeys.has(key)) {
          frozenContentRef.current.delete(key);
        }
      }
    }

    // Reopened blocks (in the dynamic zone but previously written to static)
    // must render only the content beyond the frozen prefix, otherwise the
    // already-displayed prefix appears twice on screen.
    const dynamicBlocksWithDelta = dynamicBlocks.map((item) => {
      const frozen = frozenContentRef.current.get(item.key);
      if (
        frozen !== undefined &&
        (item.block.type === "text" || item.block.type === "reasoning") &&
        item.block.content.length > frozen.length
      ) {
        return {
          ...item,
          block: {
            ...item.block,
            content: item.block.content.slice(frozen.length),
          },
        };
      }
      return item;
    });

    return (
      <Box flexDirection="column" paddingBottom={1}>
        {focusProjection ? (
          <Static items={focusStaticItems} style={{ width: columns }}>
            {(item) => {
              if ("isWelcome" in item) {
                return (
                  <React.Fragment key={item.key}>
                    {welcomeMessage}
                  </React.Fragment>
                );
              }
              if (isTruncated(item.messageIndex)) {
                return null;
              }
              return <FocusRowItem key={item.key} row={item} />;
            }}
          </Static>
        ) : (
          staticItems.length > 0 && (
            <Static items={staticItems} style={{ width: columns }}>
              {(item) => {
                if (item.isWelcome) {
                  return (
                    <React.Fragment key={item.key}>
                      {welcomeMessage}
                    </React.Fragment>
                  );
                }
                if (isTruncated(item.messageIndex)) {
                  return null;
                }
                return (
                  <MessageBlockItem
                    key={item.key}
                    block={item.block!}
                    message={item.message!}
                    isExpanded={isExpanded}
                    paddingTop={1}
                  />
                );
              }}
            </Static>
          )
        )}

        {/* The dynamic zone: focus view streams the text being written plus the
            state of the open process segment (the same two things the webview's
            last card shows), the full view its running blocks. */}
        {focusProjection ? (
          <FocusLiveView
            text={liveTail(
              focusProjection.live,
              committedTextLengthRef.current,
            )}
            status={focusProjection.live.status}
          />
        ) : (
          dynamicBlocksWithDelta.length > 0 && (
            <Box flexDirection="column">
              {dynamicBlocksWithDelta.map((item) => (
                <MessageBlockItem
                  key={item.key}
                  block={item.block}
                  message={item.message}
                  isExpanded={isExpanded}
                  paddingTop={1}
                />
              ))}
            </Box>
          )
        )}
      </Box>
    );
  },
);

// Add display name for debugging
MessageList.displayName = "MessageList";
