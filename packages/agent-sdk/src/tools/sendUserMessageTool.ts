import { SEND_USER_MESSAGE_TOOL_NAME } from "../constants/tools.js";
import type { SendUserMessageResultData } from "./resultData/sendUserMessage.js";
import type { ToolPlugin, ToolResult } from "./types.js";

/**
 * `SendUserMessage` — the answer channel of the CLI's focus view
 * (spec `ui/focus-view-cli.md`).
 *
 * In that view the screen only keeps the user's own messages and the body of this
 * call, so the answer has to be a deliberate act instead of whatever the model
 * happened to say last. It is registered only while the view is on
 * (`AgentOptions.focusView`): an ordinary session keeps its plain text channel and
 * gains nothing to trip over.
 */
export const sendUserMessageTool: ToolPlugin = {
  name: SEND_USER_MESSAGE_TOOL_NAME,
  // Declared flat, not deferred: it is the end of every turn in focus view, and a
  // search round-trip in front of it would cost a request each time.
  searchHint: "deliver the answer the user reads in focus view",
  config: {
    type: "function",
    function: {
      name: SEND_USER_MESSAGE_TOOL_NAME,
      description:
        "Deliver your answer to the user. Call it whenever you are about to end a turn and have a conclusion for them: in focus view the user only sees the body of this tool, so text you write outside it is not shown there (in the normal view it is).",
      parameters: {
        type: "object",
        properties: {
          message: {
            type: "string",
            description:
              "The answer to hand to the user, in markdown. Shown verbatim.",
          },
        },
        required: ["message"],
      },
    },
  },
  prompt: () => `
Deliver the answer the user reads through this tool.

- Call it once, at the end of the turn, when you have the conclusion they asked for: what you found, what you changed, what to do next.
- In focus view the user only sees their own messages and the body of this tool — narration between tool calls, reasoning and the calls themselves are not shown. The answer therefore has to be delivered here, not written next to it.
- Do not use it to recap the work or to report progress mid-turn; it is the answer, not a log. A turn that needs several tool calls still sends one message, at the end.
- The \`message\` argument is markdown and is shown verbatim. Make it as long as the answer really is: complete enough to stand on its own, without padding.
`,
  leanPrompt:
    "Deliver the user-facing answer with this tool — in focus view it is the only text they see. `message` (markdown), once at the end of the turn, as long as the answer needs.",
  formatCompactParams: (params) =>
    oneLineSummary(typeof params.message === "string" ? params.message : ""),
  execute: async (args: Record<string, unknown>): Promise<ToolResult> => {
    const message = typeof args.message === "string" ? args.message.trim() : "";
    if (!message) {
      return {
        success: false,
        content: "",
        error:
          "message parameter is required: pass the answer text the user should read",
      };
    }

    const data: SendUserMessageResultData = { message };
    return {
      success: true,
      // A receipt, not the answer: the text rendered from `data` is what the model
      // reads back (see `resultData/sendUserMessage.ts`), so this is only what the
      // tool would say on a path that lost its renderer.
      content: "Delivered to the user.",
      shortResult: oneLineSummary(message),
      data,
    };
  },
};

/**
 * First non-empty line of the answer, cut to a row's worth of characters. The
 * collapsed tool row and the parameter label both read one line: a full answer in
 * either place would push everything else off the screen.
 */
function oneLineSummary(message: string, max = 80): string {
  const line = message
    .split("\n")
    .map((part) => part.replace(/\s+/g, " ").trim())
    .find((part) => part.length > 0);
  if (!line) return "";
  // Count code points, not UTF-16 units: cutting at 80 units can split an emoji
  // (or a CJK extension-B character) into half a surrogate pair, which the
  // terminal renders as a replacement character.
  const chars = Array.from(line);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : line;
}
