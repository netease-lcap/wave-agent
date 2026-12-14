import React, { useLayoutEffect, useRef } from "react";
import os from "os";
import { Box, Text, Static } from "ink";
import { useTerminalSize } from "../contexts/useTerminalSize.js";
import type { Message, MessageBlock } from "wave-agent-sdk";
import { MessageBlockItem } from "./MessageBlockItem.js";
import { GlimmerText } from "./GlimmerText.js";
import { Markdown } from "./Markdown.js";
import type { FocusProjection, FocusRow } from "../utils/focusProjection.js";
import { useMinDwellText } from "../hooks/useMinDwellText.js";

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
   *
   * Projected by the caller — `ChatInterface` owns it because the live
   * activity it carries is shown in `LoadingIndicator`'s line, outside this
   * list. Absent means the full view.
   */
  focusProjection?: FocusProjection;
  /**
   * 减少动效（settings.json 顶层 `prefersReducedMotion`）：进行态那行的扫光不
   * 出现，文案保持常态灰（spec ui/focus-view.md 场景 11）。
   */
  prefersReducedMotion?: boolean;
}

/**
 * A folded segment's line, worded exactly like the webview's card header (CLI
 * copy stays English): calls first, then failures, then the two fallbacks.
 *
 * The number counts tool calls only — thinking and compaction blocks are
 * folded too but are not what the line reports.
 *
 * The thinking fallback is a noun ("Thought process", the webview's
 * 「思考过程」), not the participle "Thinking": this line is printed when the
 * segment has *settled*, so present tense reads as if the model were still
 * reasoning. The call name belongs to the live line only (the focus view's
 * `Bash` / `Thinking` row below).
 */
const foldLabel = (row: FocusRow & { kind: "fold" }): string => {
  const base =
    row.toolCalls > 0
      ? `${row.toolCalls} tool call${row.toolCalls === 1 ? "" : "s"}`
      : row.hasReasoning
        ? "Thought process"
        : "Process";
  return row.failures > 0 ? `${base} · ${row.failures} failed` : base;
};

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
      // Plain gray, no `dimColor`: doubled dimming put this line below the
      // readable floor on real terminals (user report: 「摘要行的字体颜色太暗了」).
      // It still sits under the prose it summarizes, like the version line.
      // The mark is the tool block's solid `● `, not a middle dot: the
      // summary row reads as one more bullet in the same list (2026-12-02 用户
      // 要求「摘要行圆点换成工具那个实心圆点」).
      return (
        <Box paddingTop={1}>
          <Text color="gray">{`● ${foldLabel(row)}`}</Text>
        </Box>
      );
  }
};

export const MessageList = React.memo(
  ({
    messages,
    isExpanded = false,
    version,
    workdir,
    focusProjection,
    prefersReducedMotion = false,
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
    // 回落到兜底那句要挂满最低时长：这一段刚打印完，用户不该看到这条文案闪一下
    // （spec ui/focus-view.md 场景 5）。判据用 projection 的结构（这一段里有没有
    // 已经开始执行的工具），不比渲染出来的字符串。
    const liveActivity = useMinDwellText(
      focusProjection?.live.activity,
      focusProjection?.live.lastTool === undefined,
    );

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

        {/* Focus view's whole dynamic zone: the one line saying what this
            segment is about (`Bash` / `Thinking` — the last call that started
            executing in it, kept after the call is done). It changes with every
            tool call, so it must stay out of `<Static>` — printing it as
            history would freeze the first label on screen forever. No `✻`
            here: that belongs to `LoadingIndicator`'s row below, which keeps
            the token count and the abort hint still.
            The `● ` lead is the settled row's own marker (`● 1 tool call`, see
            the "fold" case above) and the tool blocks' own mark: same glyph,
            same two columns, so the line does not jump sideways when it settles.
            Same color too (`gray`, no `dimColor`): the live line and the summary
            it settles into are one row in two states, so it must not restyle on
            settle either (2026-12-02 user report: 进行态与完结态的颜色不统一).
            It does move while it lasts: a highlight sweeps across the activity
            word (2026-12 user report「摘要行是不是也可以换成动画」). Only the
            live line animates — the settled summary row is history and cannot
            be repainted, and the webview's folded card header follows the same
            rule (its sweep renders only while `.focus-fold.is-live`). */}
        {liveActivity && (
          <Box paddingTop={1}>
            <Text color="gray">{"● "}</Text>
            {/* 扫光只挂在这条进行态文案上（spec ui/focus-view.md 场景 11）：行首
                那个 `● ` 不参与，结算后的摘要行根本不渲染这个组件 —— 它已经进
                历史（`<Static>`），历史不能就地重绘。 */}
            <GlimmerText
              text={liveActivity}
              reducedMotion={prefersReducedMotion}
            />
          </Box>
        )}

        {/* The full view streams its running blocks here. */}
        {!focusProjection && dynamicBlocksWithDelta.length > 0 && (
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
        )}
      </Box>
    );
  },
);

// Add display name for debugging
MessageList.displayName = "MessageList";
