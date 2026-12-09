import type { Message, MessageBlock, ToolBlock } from "wave-agent-sdk";
import {
  EXIT_PLAN_MODE_TOOL_NAME,
  POLL_TOOL_NAME,
  SEND_USER_FILE_TOOL_NAME,
} from "wave-agent-sdk";
import { lastStartedToolLabel } from "./toolHeadLabel.js";

/**
 * One row of the terminal's focus view (`viewMode: "focus"`, or `/focus`).
 *
 * Rows are cut on **assistant text blocks**: every text block stays, and the
 * process that sits between two of them (tool calls, thinking, compaction
 * blocks) folds into a single `fold` row per segment. Same split rule as the
 * webview's focus view (docs/specs/ui/focus-view.md); only the folded shape
 * differs, because terminal history cannot be expanded again.
 *
 * Rows carry the index of the round's **last** message rather than of the block
 * they came from: `<Static>` truncation keeps cutting on message count, and a
 * round must never be cut in half (its text would print without its question).
 */
export type FocusRow =
  /** The user's own words, text and images, printed in full. */
  | {
      kind: "question";
      key: string;
      messageIndex: number;
      message: Message;
      block: MessageBlock;
    }
  /** An assistant text block, rendered as markdown like any assistant text. */
  | { kind: "text"; key: string; messageIndex: number; content: string }
  /** A result the user asked for (a delivered file, an approved plan). */
  | {
      kind: "kept";
      key: string;
      messageIndex: number;
      message: Message;
      block: MessageBlock;
    }
  /** A notice line: it tells the user why a turn stopped, so it stays. */
  | {
      kind: "notice";
      key: string;
      messageIndex: number;
      message: Message;
      block: MessageBlock;
    }
  /**
   * One process segment, folded into a single line summarised the same way the
   * webview's card header is: tool calls, plus failures, plus whether the
   * segment holds thinking (a segment with neither falls back to "Process").
   *
   * Thinking blocks and compaction blocks are *in* the segment but are not
   * counted: the line reports calls, like the webview, not every folded entry.
   */
  | {
      kind: "fold";
      key: string;
      messageIndex: number;
      /** Tool calls folded in here; a kept delivery never enters a segment. */
      toolCalls: number;
      /** Calls that failed or were interrupted. */
      failures: number;
      /** Any non-blank thinking block here, for a segment without calls. */
      hasReasoning: boolean;
    };

/**
 * What the dynamic zone shows for the round that is still running.
 *
 * Only the last round can be live, and only while it has not settled
 * (`isStreaming`, or a block of it still in flight). A settled round leaves
 * this empty: its text has become a row by then.
 *
 * The body being written is deliberately absent. A text block reaches the
 * screen exactly once, when it ends (`stage "end"`); nothing of it is drawn
 * while it grows. Redrawing a growing paragraph moves rows that are already
 * visible, and on a Windows pseudo-console the in-between frames are pushed
 * into the scrollback, so scrolling up shows the same paragraph over and over
 * (docs/specs/ui/focus-view.md, 「CLI 的正文不流式渲染」).
 */
export interface FocusLive {
  /**
   * What the open segment is about: the summary of the last call in it that has
   * actually started executing (`Bash pnpm test`, or just the call's own
   * `description` when its tool lets the description replace the name —
   * `lastStartedToolLabel`), `Thinking` otherwise (model reasoning, the
   * parameters of a call still streaming in, nothing sent yet in this turn, an
   * automatic compaction in between).
   *
   * It names the last call, not the one running right now: once a call is done
   * the line keeps saying it, and only the next call — or a paragraph that
   * lands, which closes the segment — changes it (spec ui/focus-view.md 场景 2,
   * 2026-12-15). Same judgement, same string as the webview's folded card
   * header (only the language differs: this side stays English).
   *
   * Always set while the round is live. It is a row of its own at the bottom of
   * the message list (`● Bash`, same `● ` marker and same gray as the summary
   * line it settles into) — not the `✻` state row below the list, whose label
   * is the constant `Working` and never changes with this.
   */
  activity?: string;
  /**
   * The name of the last call that started executing in the open segment;
   * absent while the segment has none (the wording is the resting `Thinking`).
   * The renderer needs the distinction to hold the resting label for a minimum
   * dwell (spec ui/focus-view.md 场景 5) without comparing rendered strings.
   */
  lastTool?: string;
}

export interface FocusProjection {
  /**
   * Rows for the append-only `<Static>` zone, in display order.
   *
   * Invariant: a row is final when it appears here, so printing it can never
   * need a rewrite. Everything still moving is either withheld (and handed to
   * `live`) or counted as an open segment — that is what the "close a segment
   * only behind a resident row, or when the round settles" rule buys.
   *
   * The sequence is append-only with one exception: a text block that reopens
   * (stage "end" → "streaming") goes back to `live` until it ends again, so its
   * row is missing from this projection in between. The renderer commits rows by
   * key for exactly that case, which is what keeps `<Static>`'s frozen prefix
   * intact (see MessageList).
   */
  rows: FocusRow[];
  /** What the dynamic zone shows; empty once the last round has settled. */
  live: FocusLive;
}

export interface FocusProjectionInput {
  /** Messages in transcript order, with meta messages already filtered out. */
  messages: Message[];
  /**
   * The runtime's live-turn signal (`useChat`'s `isLoading`). A round only
   * settles once the turn is over: what it printed into the append-only
   * `<Static>` zone must never change afterwards.
   */
  isStreaming: boolean;
}

/**
 * How one block of a round shows up in focus mode.
 *
 * `process` blocks are the only ones that can be folded; everything else is a
 * resident row that stays on screen where it is.
 */
type BlockRole =
  | "invisible"
  | "question"
  | "text"
  | "kept"
  | "notice"
  | "process";

interface FocusRound {
  /** Index of the round's first message in the input list. */
  start: number;
  /** Index of its last message (inclusive). */
  end: number;
  /** Stable prefix for the keys of the rows derived from this round. */
  key: string;
}

/** Does the normal (non-focus) view print a row for this block at all? */
const isRenderedInFullView = (block: MessageBlock): boolean => {
  switch (block.type) {
    case "text":
      return block.content.trim() !== "";
    case "reasoning":
      // A blank thinking block renders nothing (ReasoningDisplay returns null).
      return block.content.trim() !== "";
    case "tool":
    case "compact":
    case "notice":
    case "image":
      return true;
    case "file_history":
    case "task_notification":
      // Neither has a terminal representation: host bookkeeping, not a row.
      return false;
  }
};

/** Is the block still working (tool executing, text or thinking streaming)? */
const isInFlight = (block: MessageBlock): boolean =>
  (block.type === "tool" &&
    (block.stage === "start" ||
      block.stage === "streaming" ||
      block.stage === "running")) ||
  ((block.type === "reasoning" || block.type === "text") &&
    block.stage === "streaming");

/**
 * A tool call that has finished and produced something to show.
 *
 * The stage check matters: a call in flight already carries its params, so
 * without it a slow `SendUserFile` would be printed into the append-only zone
 * as if it had been delivered, and could then never be corrected.
 */
const isSuccessfulToolBlock = (block: MessageBlock): block is ToolBlock =>
  block.type === "tool" &&
  !isInFlight(block) &&
  block.success !== false &&
  block.error === undefined;

/**
 * Tools whose block is a result for the user rather than process: a delivered
 * file, a plan they had to approve. Folding those away would hide the very
 * thing the round produced — and unlike a tool call there is no other place to
 * read them.
 *
 * `AskUserQuestion` is deliberately *not* here: its question and options are a
 * page-level dialog, and by the time the round is printed the answer is just
 * part of how the round got there.
 */
const KEPT_TOOL_NAMES = new Set([
  SEND_USER_FILE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
]);

const isKeptTool = (block: MessageBlock): boolean =>
  isSuccessfulToolBlock(block) &&
  block.name !== undefined &&
  KEPT_TOOL_NAMES.has(block.name);

/**
 * Classify one block. Both the rows and the segment summary go through this, so
 * a folded line can never disagree with what the rows actually show.
 */
const classifyBlock = (message: Message, block: MessageBlock): BlockRole => {
  if (!isRenderedInFullView(block)) return "invisible";
  if (message.role === "user") {
    // A prompt's text and images are the question. A tool block on a user
    // message is one too: bash mode's `!cmd` and a fork skill both hang their
    // run on the user's own message, and that run is the user's doing, not the
    // model's process. Folding it away printed neither the command nor its
    // output, which for `!cmd` is the whole point of having run it.
    switch (block.type) {
      case "text":
      case "image":
      case "tool":
        return "question";
      default:
        return "invisible";
    }
  }
  switch (block.type) {
    case "text":
      return "text";
    case "notice":
      return "notice";
    case "tool":
      return isKeptTool(block) ? "kept" : "process";
    case "reasoning":
    case "compact":
    case "image":
      return "process";
    case "file_history":
    case "task_notification":
      return "invisible";
  }
};

/**
 * Split the transcript into rounds: one user prompt starts a round and runs to
 * the message before the next one.
 *
 * A transcript that opens with assistant messages (a restored one whose prompt
 * is already out of the window) still gets a round, so no block is left
 * unclassified.
 */
const splitRounds = (messages: Message[]): FocusRound[] => {
  const rounds: FocusRound[] = [];
  messages.forEach((message, index) => {
    if (message.role === "user" || rounds.length === 0) {
      // The key must not carry the position: compaction rebuilds the list as
      // [summary, ...the last rounds] and every kept round shifts, which would
      // hand it a fresh key and make the append-only zone print it again.
      rounds.push({ start: index, end: index, key: message.id });
      return;
    }
    rounds[rounds.length - 1].end = index;
  });
  return rounds;
};

interface RoundProjection {
  rows: FocusRow[];
  live: FocusLive;
}

/**
 * Project one round: resident rows in place, process segments folded into one
 * line each, and the state of the open segment handed to `live`.
 */
const projectRound = (
  roundMessages: Message[],
  round: FocusRound,
  isLive: boolean,
): RoundProjection => {
  const rows: FocusRow[] = [];
  /**
   * Keys of the process blocks seen since the last resident row: they become
   * ONE `fold` row when the segment closes.
   *
   * A segment closes behind a resident row — one whose own row is printed in
   * this same pass, so a paragraph that is still being written does not close
   * it — or when the round settles: never earlier. `<Static>` cannot rewrite a
   * printed row, so the count has to be final at the moment it is printed, and
   * the tail segment of a running round is still going to grow.
   */
  let segment: string[] = [];
  /** What the open segment will report once it closes (webview's card header). */
  let segmentToolCalls = 0;
  let segmentFailures = 0;
  let segmentHasReasoning = false;
  /**
   * The last call of the open segment that has started executing: the live line
   * shows its summary (`lastStartedToolLabel`) and keeps showing it after the
   * call is done. Reset when the segment closes — those calls are in the
   * segment's summary by then, and the segment after the paragraph starts from
   * its own emptiness, like every webview card has its own header.
   */
  let lastTool: ToolBlock | undefined;

  const closeSegment = () => {
    lastTool = undefined;
    if (segment.length === 0) return;
    // The first block of the segment keys the row, so appending more process
    // blocks afterwards can never mint a second row for the same segment.
    rows.push({
      kind: "fold",
      key: `${segment[0]}:fold`,
      messageIndex: round.end,
      toolCalls: segmentToolCalls,
      failures: segmentFailures,
      hasReasoning: segmentHasReasoning,
    });
    segment = [];
    segmentToolCalls = 0;
    segmentFailures = 0;
    segmentHasReasoning = false;
  };

  for (const message of roundMessages) {
    message.blocks.forEach((block, blockIndex) => {
      const key = `${round.key}:${message.id}:${blockIndex}`;
      const role = classifyBlock(message, block);
      if (role === "invisible") return;
      // Only the last round can still be moving. In any other round the block
      // is final by definition: the user has already left it behind, and what
      // it holds must reach the screen.
      const pending = isLive && isInFlight(block);

      if (role === "process") {
        segment.push(key);
        if (block.type === "tool") {
          segmentToolCalls += 1;
          if (block.success === false || block.error !== undefined) {
            segmentFailures += 1;
          }
        } else if (block.type === "reasoning" && block.content.trim() !== "") {
          segmentHasReasoning = true;
        }
        // The line names the last call that has actually started executing. A
        // call whose parameters are still streaming has nothing to name yet:
        // naming it here would change the label twice per call — bare name
        // first, name plus params once the call runs — which is the width jump
        // the webview's card header was reported for (2026-12-15, same
        // judgement here). A call that is done keeps the label: no falling back
        // to `Thinking` between two calls.
        // `Poll` is the wait of the REPL's async lane (a dispatched script has
        // not come back yet): naming it says nothing, so the line stays on the
        // last call that actually did something — the same exception the
        // webview's card header makes (spec ui/focus-view.md 场景 3).
        if (
          block.type === "tool" &&
          block.name &&
          block.name !== POLL_TOOL_NAME &&
          block.stage !== "start" &&
          block.stage !== "streaming"
        ) {
          lastTool = block;
        }
        return;
      }

      // Every other role is a resident row: it stays on screen, in place, and
      // closes the process segment in front of it. The exception is a paragraph
      // that is still being written: nothing of it is on screen yet, its row
      // lands when it ends. Letting it close the segment printed the summary a
      // frame before the paragraph it belongs to — and until that paragraph
      // landed, the screen showed two grey `●` lines, the settled summary above
      // and the live activity line below (2026-12-02 user report「最后一条助手
      // 文本块流式传输期间会多渲染一个摘要行」). A row closes the segment only on
      // the pass in which that row really lands.
      const landsRow = role !== "text" || !pending;
      if (landsRow) closeSegment();

      switch (role) {
        case "question":
          // A prompt's text and image blocks are never in flight; a user-side
          // tool block is (`!cmd` runs for as long as it runs). Nothing about
          // it can be printed yet — it has no output, and `<Static>` cannot
          // correct a row — so it waits, and the live line reports what the
          // user's own command is doing instead of "Thinking".
          if (pending) {
            // A `!cmd` in flight is the last call that started executing here,
            // and the line names it instead of "Thinking".
            if (block.type === "tool" && block.name) lastTool = block;
            return;
          }
          rows.push({
            kind: "question",
            key,
            messageIndex: round.end,
            message,
            block,
          });
          return;
        case "notice":
          rows.push({
            kind: "notice",
            key,
            messageIndex: round.end,
            message,
            block,
          });
          return;
        case "kept":
          rows.push({
            kind: "kept",
            key,
            messageIndex: round.end,
            message,
            block,
          });
          return;
        case "text":
          // `role` came from the block, so this only narrows the type: a
          // non-text block never classifies as `text`.
          if (block.type !== "text") return;
          // Still growing: none of it reaches the screen until it ends.
          // Printing it now would freeze a prefix and lose the rest, and
          // redrawing it every frame moves rows that are already visible.
          if (pending) return;
          rows.push({
            kind: "text",
            key,
            messageIndex: round.end,
            content: block.content,
          });
          return;
      }
    });
  }

  // The tail segment of a running round stays open: what the user sees is the
  // live activity, and its summary would still grow before it is final.
  if (!isLive) closeSegment();

  if (!isLive) return { rows, live: {} };

  return {
    rows,
    live: {
      // A running round always has an activity: the line must never go blank
      // between two calls, only change what it says.
      activity: lastTool
        ? (lastStartedToolLabel(lastTool) ?? "Thinking")
        : "Thinking",
      lastTool: lastTool?.name,
    },
  };
};

/**
 * The terminal's focus view: every assistant text block stays, and the process
 * between two of them folds into one grey line.
 *
 * Pure — the caller owns the live-turn signal. Two outputs, two zones:
 *
 * - `rows` go to Ink's append-only `<Static>` zone. Everything they contain is
 *   final; a settled round's rows never change, and a running round only adds
 *   at the end — that is what lets `<Static>` keep its frozen prefix.
 * - `live` is the activity line of the round that is still running
 *   (`Bash` / `Thinking`). Empty once that round settles; the body
 *   stays off screen until each text block ends.
 */
export const projectFocusView = ({
  messages,
  isStreaming,
}: FocusProjectionInput): FocusProjection => {
  const rounds = splitRounds(messages);
  const rows: FocusRow[] = [];
  let live: FocusLive = {};
  rounds.forEach((round, index) => {
    const roundMessages = messages.slice(round.start, round.end + 1);
    // The runtime signal decides; a block still marked in flight keeps the last
    // round live too, so a host that does not pass it cannot print a premature
    // row.
    const isLive =
      index === rounds.length - 1 &&
      (isStreaming ||
        roundMessages.some((message) => message.blocks.some(isInFlight)));
    const projected = projectRound(roundMessages, round, isLive);
    rows.push(...projected.rows);
    if (isLive) live = projected.live;
  });
  return { rows, live };
};
