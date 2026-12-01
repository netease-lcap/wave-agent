import type { Message, MessageBlock, ToolBlock } from "wave-agent-sdk";
import {
  ASK_USER_QUESTION_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  SEND_USER_FILE_TOOL_NAME,
  SEND_USER_MESSAGE_TOOL_NAME,
} from "wave-agent-sdk";

/**
 * One row of the terminal's focus view (`--focus`).
 *
 * Rows carry the index of the round's **last** message rather than of the block
 * they came from: `<Static>` truncation keeps cutting on message count, and a
 * round must never be cut in half (its answer would print without its
 * question).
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
  /** The round's answer, rendered as markdown like any assistant text. */
  | { kind: "answer"; key: string; messageIndex: number; content: string }
  /** A result the user asked for (a file, a question, an approved plan). */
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
  /** The one-line count of what this round folded away. */
  | { kind: "hidden"; key: string; messageIndex: number; count: number };

export interface FocusProjectionInput {
  /** Messages in transcript order, with meta messages already filtered out. */
  messages: Message[];
  /**
   * The runtime's live-turn signal (`useChat`'s `isLoading`). A round only
   * settles once the turn is over: its answer and its count are printed into the
   * append-only `<Static>` zone and must never change afterwards.
   */
  isStreaming: boolean;
}

/** How one block of a round shows up in focus mode. */
type EntryRole =
  | "question"
  | "answer"
  | "notice"
  | "kept"
  | "hidden"
  | "invisible";

interface FocusRound {
  /** Index of the round's first message in the input list. */
  start: number;
  /** Index of its last message (inclusive). */
  end: number;
  /** Stable prefix for the keys of the rows derived from this round. */
  key: string;
}

const trimmed = (value: string | undefined): string | undefined => {
  const text = value?.trim();
  return text ? text : undefined;
};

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
 * The body a `SendUserMessage` call handed to the user.
 *
 * `result` is what the model read back and the text the run recorded; the
 * structured `data.message` is the fallback for a block whose text was
 * stripped on the way to storage.
 */
const sendUserMessageAnswer = (block: MessageBlock): string | undefined => {
  if (
    !isSuccessfulToolBlock(block) ||
    block.name !== SEND_USER_MESSAGE_TOOL_NAME
  ) {
    return undefined;
  }
  const fromResult = trimmed(block.result);
  if (fromResult) return fromResult;
  const data = block.data;
  if (!data || typeof data !== "object" || !("message" in data))
    return undefined;
  const { message } = data;
  return typeof message === "string" ? trimmed(message) : undefined;
};

/**
 * Tools whose block is a result for the user rather than process: a delivered
 * file, a question they had to answer, a plan they had to approve. Folding
 * those away would hide the very thing the round was waiting on.
 */
const KEPT_TOOL_NAMES = new Set([
  SEND_USER_FILE_TOOL_NAME,
  ASK_USER_QUESTION_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
]);

const isKeptTool = (block: MessageBlock): boolean =>
  isSuccessfulToolBlock(block) &&
  block.name !== undefined &&
  KEPT_TOOL_NAMES.has(block.name);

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
 * Classify one block. Both the projection and the count go through this, so a
 * hidden count can never disagree with what the rows actually show.
 */
const classifyBlock = (message: Message, block: MessageBlock): EntryRole => {
  if (!isRenderedInFullView(block)) return "invisible";
  if (message.role === "user") {
    // A prompt's text and images are the question; nothing else in a user
    // message has a row here.
    return block.type === "text" || block.type === "image"
      ? "question"
      : "invisible";
  }
  if (sendUserMessageAnswer(block)) return "answer";
  if (block.type === "notice") return "notice";
  if (isKeptTool(block)) return "kept";
  return "hidden";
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
      rounds.push({ start: index, end: index, key: `r${index}-${message.id}` });
      return;
    }
    rounds[rounds.length - 1].end = index;
  });
  return rounds;
};

/**
 * How many rows a round shows, and how many of them focus mode folds away.
 *
 * `visible` is the normal view's own row count, `hidden` what the count line
 * claims. The screen must add up — rows printed by focus mode plus `hidden`
 * equal `visible` — so both numbers come from one classification.
 */
export const countRoundEntries = (
  roundMessages: Message[],
): { visible: number; hidden: number } => {
  let visible = 0;
  let hidden = 0;
  for (const message of roundMessages) {
    for (const block of message.blocks) {
      const role = classifyBlock(message, block);
      if (role === "invisible") continue;
      visible += 1;
      if (role === "hidden") hidden += 1;
    }
  }
  return { visible, hidden };
};

const projectRound = (
  roundMessages: Message[],
  round: FocusRound,
  isLive: boolean,
): FocusRow[] => {
  const rows: FocusRow[] = [];
  let hidden = 0;
  let hasQuestion = false;

  roundMessages.forEach((message) => {
    // Every row of a round carries the round's LAST message index: truncation
    // keeps cutting on message count, so this is what makes a round atomic —
    // dropped whole or kept whole, never a answer without its question.
    const messageIndex = round.end;
    message.blocks.forEach((block, blockIndex) => {
      const key = `${round.key}:${message.id}:${blockIndex}`;
      const role = classifyBlock(message, block);
      switch (role) {
        case "invisible":
          return;
        case "question":
          hasQuestion = true;
          rows.push({ kind: "question", key, messageIndex, message, block });
          return;
        case "answer": {
          // The body the tool handed over, and nothing else: a round that never
          // called it prints no answer row of its own (spec scenario 3).
          const content = sendUserMessageAnswer(block);
          if (content === undefined) return;
          rows.push({ kind: "answer", key, messageIndex, content });
          return;
        }
        case "notice":
          rows.push({ kind: "notice", key, messageIndex, message, block });
          return;
        case "kept":
          rows.push({ kind: "kept", key, messageIndex, message, block });
          return;
        case "hidden":
          // The count is only printed once the round is over, so a number that
          // reached the screen is already final.
          hidden += 1;
          return;
      }
    });
  });

  // A live round prints only what it already has (its question, and an answer
  // once one was handed over); the count waits for it to settle. What is on
  // screen in the meantime is `LoadingIndicator`'s job.
  if (isLive) return rows;

  // A round with no question is a fragment of the transcript, not a turn the
  // user asked for: a compaction marker at the head of the window, or the tail
  // of a round whose prompt is already out of it. It gets no count — the count
  // would name a round that is not there.
  if (!hasQuestion) return rows;

  if (hidden > 0) {
    rows.push({
      kind: "hidden",
      key: `${round.key}:hidden`,
      messageIndex: round.end,
      count: hidden,
    });
  }
  return rows;
};

/**
 * The terminal's focus view: each round renders as its question, its answer and
 * one line counting the process it hid.
 *
 * Pure — the caller owns the live-turn signal. Rows are append-only per round:
 * a settled round's rows never change, and the live round only ever grows at the
 * end, which is what lets `<Static>` keep its frozen prefix.
 */
export const projectFocusView = ({
  messages,
  isStreaming,
}: FocusProjectionInput): FocusRow[] => {
  const rounds = splitRounds(messages);
  const rows: FocusRow[] = [];
  rounds.forEach((round, index) => {
    const roundMessages = messages.slice(round.start, round.end + 1);
    // The runtime signal decides; a block still marked in flight keeps the last
    // round live too, so a host that does not pass it cannot print a premature
    // answer.
    const isLive =
      index === rounds.length - 1 &&
      (isStreaming ||
        roundMessages.some((message) => message.blocks.some(isInFlight)));
    rows.push(...projectRound(roundMessages, round, isLive));
  });
  return rows;
};
