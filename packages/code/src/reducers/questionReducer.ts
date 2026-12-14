import { Key } from "ink";
import type { PermissionDecision } from "wave-agent-sdk";

/** The single-select-only "Other" row appended after the real options. */
export const OTHER_OPTION_LABEL = "Other";

export interface QuestionOption {
  label: string;
  description?: string;
  preview?: string;
}

/** The subset of an AskUserQuestion question the reducer needs. */
export interface QuestionLike {
  question: string;
  options: QuestionOption[];
  multiSelect?: boolean;
}

/**
 * Whether this question switches to the side-by-side preview layout: single
 * select only, and only when at least one option carries a non-blank preview
 * (spec `ask-user-tool.md`「选项预览」场景 1 / 12).
 */
export const isPreviewQuestion = (q: {
  options: QuestionOption[];
  multiSelect?: boolean;
}): boolean =>
  !q.multiSelect &&
  q.options.some(
    (o) => typeof o.preview === "string" && o.preview.trim() !== "",
  );

/**
 * Options the user can navigate: the real options plus the always-present
 * "Other" row. Preview questions keep it too — it is the answer channel for
 * "none of these", and the preview panel just shows a placeholder while it is
 * focused (spec `ask-user-tool.md`「预览态与「其他」的关系」).
 */
const navigableOptions = (q: QuestionLike): QuestionOption[] => [
  ...q.options,
  { label: OTHER_OPTION_LABEL },
];

/**
 * Per-question buffers restored when navigating to a question for the first time.
 * Every question (preview or not) starts with its first row focused, so Enter
 * answers the first option without touching an arrow key.
 */
export const initialQuestionState = (): QuestionSavedState => ({
  selectedOptionIndex: 0,
  selectedOptionIndices: new Set<number>(),
  otherText: "",
  otherCursorPosition: 0,
});

export interface QuestionSavedState {
  selectedOptionIndex: number;
  selectedOptionIndices: Set<number>;
  otherText: string;
  otherCursorPosition: number;
}

export interface QuestionState {
  currentQuestionIndex: number;
  selectedOptionIndex: number;
  selectedOptionIndices: Set<number>;
  userAnswers: Record<string, string>;
  otherText: string;
  otherCursorPosition: number;
  savedStates: Record<number, QuestionSavedState>;
  decision: PermissionDecision | null;
}

export type QuestionAction =
  | { type: "SELECT_OPTION"; index: number }
  | { type: "MOVE_OPTION_UP"; maxIndex: number }
  | { type: "MOVE_OPTION_DOWN"; maxIndex: number }
  | {
      type: "TOGGLE_MULTI_SELECT";
      optionsLength: number;
    }
  | { type: "CYCLE_QUESTION"; shift: boolean; questions: QuestionLike[] }
  | { type: "INSERT_OTHER"; text: string; optionsLength: number }
  | { type: "DELETE_OTHER"; optionsLength: number }
  | { type: "MOVE_OTHER_LEFT"; optionsLength: number }
  | { type: "MOVE_OTHER_RIGHT"; optionsLength: number }
  | {
      type: "CONFIRM_ANSWER";
      currentQuestion: QuestionLike;
      options: Array<{ label: string }>;
      isMultiSelect: boolean;
      questions: QuestionLike[];
    }
  | { type: "CLEAR_DECISION" }
  | {
      type: "HANDLE_KEY";
      input: string;
      key: Key;
      questions: QuestionLike[];
    };

/**
 * The answer a question's buffers imply, or "" when nothing is answerable.
 * `options` is the caller's row list when it already holds one (the same list
 * `navigableOptions` would build) — the focus index points into that list.
 */
function answerFromBuffers(
  q: QuestionLike,
  s: QuestionSavedState,
  options: QuestionOption[] = navigableOptions(q),
): string {
  let answer = "";
  if (q.multiSelect) {
    const selectedLabels = Array.from(s.selectedOptionIndices)
      .filter((i) => i < q.options.length)
      .map((i) => q.options[i].label);
    if (s.selectedOptionIndices.has(options.length - 1) && s.otherText.trim()) {
      selectedLabels.push(s.otherText.trim());
    }
    answer = selectedLabels.join(", ");
  } else if (
    // The last row is always the "Other" row — preview questions included.
    s.selectedOptionIndex ===
    options.length - 1
  ) {
    answer = s.otherText.trim();
  } else {
    answer = options[s.selectedOptionIndex]?.label ?? "";
  }
  return answer;
}

/**
 * Build the confirmation message body: `{ answers, annotations? }`. Annotations
 * carry the full preview text of the selected option — the model wrote the
 * previews, so it needs them back to reason about what the user actually
 * compared (spec「选项预览」场景 10). `annotations` is omitted entirely when no
 * preview question produced one, which keeps old hosts (that only understand a
 * bare answers map) working unchanged.
 */
function buildDecisionMessage(
  questions: QuestionLike[],
  answers: Record<string, string>,
): string {
  const annotations: Record<string, { preview?: string }> = {};
  questions.forEach((q) => {
    if (!isPreviewQuestion(q)) return;
    const selected = q.options.find((o) => o.label === answers[q.question]);
    const preview =
      typeof selected?.preview === "string" ? selected.preview : "";
    if (preview.trim()) annotations[q.question] = { preview };
  });
  return JSON.stringify({
    answers,
    ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
  });
}

/** Snapshot of the current question's buffers, for `savedStates`. */
const currentSave = (state: QuestionState): QuestionSavedState => ({
  selectedOptionIndex: state.selectedOptionIndex,
  selectedOptionIndices: state.selectedOptionIndices,
  otherText: state.otherText,
  otherCursorPosition: state.otherCursorPosition,
});

/**
 * Answer the current question: record it, then either advance to the next one
 * or, on the last question, emit the decision. The decision only goes out once
 * every question has an answer — Enter with something unanswered is a no-op
 * (spec「多问题循环轮播」场景 7 / 10). "None of these" is the always-present
 * "Other" row, not an empty answer.
 */
function commitAnswer(
  state: QuestionState,
  questions: QuestionLike[],
  cq: QuestionLike,
  options: QuestionOption[],
): QuestionState {
  const savedStates = {
    ...state.savedStates,
    [state.currentQuestionIndex]: currentSave(state),
  };
  const answer = answerFromBuffers(cq, currentSave(state), options);
  if (!answer) return state;

  const userAnswers = { ...state.userAnswers, [cq.question]: answer };
  const isLastQuestion = state.currentQuestionIndex >= questions.length - 1;

  if (!isLastQuestion) {
    const nextIndex = state.currentQuestionIndex + 1;
    const nextState = savedStates[nextIndex] || initialQuestionState();
    return {
      ...state,
      currentQuestionIndex: nextIndex,
      ...nextState,
      userAnswers,
      savedStates,
    };
  }

  // 每题都得有答案才提交：未答的题不许被「跳过」带过去。
  const finalAnswers: Record<string, string> = {};
  for (const [key, value] of Object.entries(userAnswers)) {
    if (value) finalAnswers[key] = value;
  }
  for (const [idxStr, s] of Object.entries(savedStates)) {
    const idx = parseInt(idxStr, 10);
    const q = questions[idx];
    if (q && !finalAnswers[q.question]) {
      const a = answerFromBuffers(q, s);
      if (a) finalAnswers[q.question] = a;
    }
  }
  if (questions.some((q) => !finalAnswers[q.question])) return state;

  return {
    ...state,
    userAnswers: finalAnswers,
    savedStates,
    decision: {
      behavior: "allow",
      message: buildDecisionMessage(questions, finalAnswers),
    },
  };
}

export function questionReducer(
  state: QuestionState,
  action: QuestionAction,
): QuestionState {
  switch (action.type) {
    case "SELECT_OPTION":
      return { ...state, selectedOptionIndex: action.index };
    case "MOVE_OPTION_UP":
      return {
        ...state,
        selectedOptionIndex: Math.max(0, state.selectedOptionIndex - 1),
      };
    case "MOVE_OPTION_DOWN":
      return {
        ...state,
        selectedOptionIndex: Math.min(
          action.maxIndex,
          state.selectedOptionIndex + 1,
        ),
      };
    case "TOGGLE_MULTI_SELECT": {
      const nextIndices = new Set(state.selectedOptionIndices);
      if (nextIndices.has(state.selectedOptionIndex))
        nextIndices.delete(state.selectedOptionIndex);
      else nextIndices.add(state.selectedOptionIndex);
      return { ...state, selectedOptionIndices: nextIndices };
    }
    case "CYCLE_QUESTION": {
      const direction = action.shift ? -1 : 1;
      let nextIndex = state.currentQuestionIndex + direction;
      if (nextIndex < 0) nextIndex = action.questions.length - 1;
      if (nextIndex >= action.questions.length) nextIndex = 0;
      if (nextIndex === state.currentQuestionIndex) return state;
      const savedStates = {
        ...state.savedStates,
        [state.currentQuestionIndex]: {
          selectedOptionIndex: state.selectedOptionIndex,
          selectedOptionIndices: state.selectedOptionIndices,
          otherText: state.otherText,
          otherCursorPosition: state.otherCursorPosition,
        },
      };
      const nextState = savedStates[nextIndex] || initialQuestionState();
      return {
        ...state,
        currentQuestionIndex: nextIndex,
        ...nextState,
        savedStates,
      };
    }
    case "INSERT_OTHER": {
      if (state.selectedOptionIndex !== action.optionsLength - 1) return state;
      const sanitized = action.text.replace(/\r\n?|\n/g, " ");
      const newText =
        state.otherText.slice(0, state.otherCursorPosition) +
        sanitized +
        state.otherText.slice(state.otherCursorPosition);
      return {
        ...state,
        otherText: newText,
        otherCursorPosition: state.otherCursorPosition + sanitized.length,
      };
    }
    case "DELETE_OTHER":
      if (state.selectedOptionIndex !== action.optionsLength - 1) return state;
      if (state.otherCursorPosition > 0) {
        return {
          ...state,
          otherText:
            state.otherText.slice(0, state.otherCursorPosition - 1) +
            state.otherText.slice(state.otherCursorPosition),
          otherCursorPosition: state.otherCursorPosition - 1,
        };
      }
      return state;
    case "MOVE_OTHER_LEFT":
      if (state.selectedOptionIndex !== action.optionsLength - 1) return state;
      return {
        ...state,
        otherCursorPosition: Math.max(0, state.otherCursorPosition - 1),
      };
    case "MOVE_OTHER_RIGHT":
      if (state.selectedOptionIndex !== action.optionsLength - 1) return state;
      return {
        ...state,
        otherCursorPosition: Math.min(
          state.otherText.length,
          state.otherCursorPosition + 1,
        ),
      };
    case "CONFIRM_ANSWER":
      return commitAnswer(
        state,
        action.questions,
        action.currentQuestion,
        action.options,
      );
    case "CLEAR_DECISION":
      return { ...state, decision: null };
    case "HANDLE_KEY": {
      const { input, key, questions } = action;
      const currentQuestion = questions[state.currentQuestionIndex];
      if (!currentQuestion) return state;

      const options = navigableOptions(currentQuestion);
      const isMultiSelect = currentQuestion.multiSelect;

      if (key.return) {
        return commitAnswer(state, questions, currentQuestion, options);
      }

      if (input === " ") {
        const isOtherFocused = state.selectedOptionIndex === options.length - 1;
        if (
          isMultiSelect &&
          (!isOtherFocused ||
            !state.selectedOptionIndices.has(state.selectedOptionIndex))
        ) {
          const nextIndices = new Set(state.selectedOptionIndices);
          if (nextIndices.has(state.selectedOptionIndex))
            nextIndices.delete(state.selectedOptionIndex);
          else nextIndices.add(state.selectedOptionIndex);
          return { ...state, selectedOptionIndices: nextIndices };
        }
      }

      if (key.upArrow) {
        return {
          ...state,
          selectedOptionIndex: Math.max(0, state.selectedOptionIndex - 1),
        };
      }
      if (key.downArrow) {
        return {
          ...state,
          selectedOptionIndex: Math.min(
            options.length - 1,
            state.selectedOptionIndex + 1,
          ),
        };
      }

      if (key.tab) {
        const direction = key.shift ? -1 : 1;
        let nextIndex = state.currentQuestionIndex + direction;
        if (nextIndex < 0) nextIndex = questions.length - 1;
        if (nextIndex >= questions.length) nextIndex = 0;
        if (nextIndex === state.currentQuestionIndex) return state;
        const savedStates = {
          ...state.savedStates,
          [state.currentQuestionIndex]: currentSave(state),
        };
        const nextState = savedStates[nextIndex] || initialQuestionState();
        return {
          ...state,
          currentQuestionIndex: nextIndex,
          ...nextState,
          savedStates,
        };
      }

      // Text editing on the "Other" row (the last row of every question,
      // preview questions included).
      if (state.selectedOptionIndex === options.length - 1) {
        if (key.leftArrow) {
          return {
            ...state,
            otherCursorPosition: Math.max(0, state.otherCursorPosition - 1),
          };
        }
        if (key.rightArrow) {
          return {
            ...state,
            otherCursorPosition: Math.min(
              state.otherText.length,
              state.otherCursorPosition + 1,
            ),
          };
        }
        if (key.backspace || key.delete) {
          if (state.otherCursorPosition > 0) {
            return {
              ...state,
              otherText:
                state.otherText.slice(0, state.otherCursorPosition - 1) +
                state.otherText.slice(state.otherCursorPosition),
              otherCursorPosition: state.otherCursorPosition - 1,
            };
          }
          return state;
        }
        if (input && !key.ctrl && !key.meta) {
          const sanitized = input.replace(/\r\n?|\n/g, " ");
          const newText =
            state.otherText.slice(0, state.otherCursorPosition) +
            sanitized +
            state.otherText.slice(state.otherCursorPosition);
          return {
            ...state,
            otherText: newText,
            otherCursorPosition: state.otherCursorPosition + sanitized.length,
          };
        }
      }

      return state;
    }
    default:
      return state;
  }
}
