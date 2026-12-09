import type { ToolBlock } from "wave-agent-sdk";
import {
  AGENT_TOOL_NAME,
  BASH_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  REPL_TOOL_NAME,
  TASK_CREATE_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
} from "wave-agent-sdk";
import { toOneLine } from "./oneLine.js";

/**
 * Tools whose own `description` is a one-line summary meant for people: for
 * these the call names itself, and the tool name would say nothing new.
 *
 * The set, the reasoning and the judgement are the webview's
 * (`packages/webview/src/utils/toolCallLabel.ts`'s `DESCRIPTION_AS_HEAD_TOOLS`,
 * spec ui/focus-view.md 场景 3): third-party tools pack ticket titles, review
 * comments or whole file bodies into that field, and the tool name is their only
 * stable identity (`mcp__server__tool` is not a description), so it stays an
 * allow-list of our own tools rather than "the parameters happen to have a
 * `description` key".
 *
 * This is a second copy on purpose: a pure function used by one terminal row
 * does not belong on the SDK's public surface, so `packages/code` keeps its own
 * and the two stay in step by hand (`docs/specs/ui/focus-view.md` names both).
 */
const DESCRIPTION_AS_HEAD_TOOLS: ReadonlySet<string> = new Set([
  BASH_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  REPL_TOOL_NAME,
  AGENT_TOOL_NAME,
  TASK_CREATE_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
]);

type DescriptionSource = Pick<ToolBlock, "stage" | "name" | "parameters">;

/**
 * Parsing results cached by block identity: the projection runs on every frame
 * while a turn streams, and re-parsing the raw parameters of a `Write` (whole
 * file body) or an `Edit` (old + new) per frame buys nothing. Only the label
 * of the last call in the open segment is ever read, but every process block
 * goes through the same pass.
 */
const descriptionCache = new WeakMap<DescriptionSource, string | undefined>();

/**
 * The call's own human-readable line, or `undefined` when it has none.
 *
 * Only once the call has entered execution (`running` / `end`): `start` and
 * `streaming` are the seconds where the parameters are still arriving, and
 * naming the tool there would change the row's wording (and width) twice for
 * one call (spec ui/focus-view.md 场景 3, 2026-12-15).
 *
 * Whitespace is collapsed to one line the same way `compactParams` is
 * (`toOneLine`): a `TaskCreate` description is often several paragraphs, and
 * the row is always one line. Length is not truncated here — the row is laid
 * out by Ink and cut by the terminal.
 */
export function executedToolDescription(
  block: DescriptionSource,
): string | undefined {
  if (descriptionCache.has(block)) return descriptionCache.get(block);
  const label = readDescription(block);
  descriptionCache.set(block, label);
  return label;
}

/**
 * The call's summary when its description may replace the tool name:
 * `compactParams` when it has one, the description otherwise (the task tools
 * have no `formatCompactParams`, so their summary is always empty).
 *
 * `undefined` means the row keeps the old wording ("tool name + params").
 */
export function executedToolHead(
  block: Pick<ToolBlock, "stage" | "name" | "parameters" | "compactParams">,
): string | undefined {
  const described = executedToolDescription(block);
  return described ? block.compactParams || described : undefined;
}

/**
 * What the focus view's live row says about one call: the same string the
 * webview's folded card header shows (spec ui/focus-view.md 场景 3) — the
 * description alone when the tool is in the allow-list and gave one, otherwise
 * "tool name + `compactParams`", and the bare name when there is neither
 * (`Bash` in bash mode, whose parameters are a bare command string rather than
 * JSON).
 *
 * `Poll` never reaches this: it is the REPL's async wait and names nothing, so
 * the caller skips it.
 */
export function lastStartedToolLabel(
  block: Pick<ToolBlock, "stage" | "name" | "parameters" | "compactParams">,
): string | undefined {
  if (!block.name) return undefined;
  const described = executedToolHead(block);
  if (described) return described;
  return block.compactParams
    ? block.name + " " + block.compactParams
    : block.name;
}

function readDescription(block: DescriptionSource): string | undefined {
  if (block.stage !== "running" && block.stage !== "end") return undefined;
  if (!block.name || !DESCRIPTION_AS_HEAD_TOOLS.has(block.name))
    return undefined;
  if (!block.parameters) return undefined;
  let args: unknown;
  try {
    args = JSON.parse(block.parameters);
  } catch {
    return undefined;
  }
  if (!args || typeof args !== "object") return undefined;
  const description = (args as Record<string, unknown>).description;
  if (typeof description !== "string") return undefined;
  const label = toOneLine(description);
  return label.length > 0 ? label : undefined;
}
