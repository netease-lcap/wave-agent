import { EXIT_PLAN_MODE_TOOL_NAME } from "../constants/tools.js";
import { FORK_SUBAGENT_TYPE } from "../constants/subagents.js";
import type { SubagentConfiguration } from "../utils/subagentParser.js";

/**
 * How many turns `/subtask`'s fork gets for its own work. Matches the budget
 * Claude Code's fork agent is given. The conversation it inherits is history,
 * not turns, so it does not count against this: `maxTurns` bounds the loop the
 * fork runs, and the inherited snapshot is already behind that loop's start.
 */
export const FORK_SUBTASK_MAX_TURNS = 200;

/**
 * The fork's own role prompt.
 *
 * A fork inherits the parent conversation, so without this it reads as the
 * parent and keeps talking to the user. The text mirrors Claude Code's worker
 * fork boilerplate: execute one directive, never start another fork (enforced
 * at call time in the `Agent` tool, not by hiding the tool), report once.
 */
const FORK_SYSTEM_PROMPT = `You are a worker fork of the conversation above. Those messages are the parent session's history, inherited as reference — they are not your own situation, and you are not a continuation of that agent.

- Execute the one directive you were given, then stop.
- You are the fork, not the parent: do the work yourself instead of handing it on. The Agent tool refuses another fork from here; spawn a named subagent only if the directive truly cannot be done with your own tools.
- Report once. No follow-up questions, no proposed next steps, no waiting for the user.
- Stay in scope. Other work may be running in parallel; if you spot something outside your directive, note it in one sentence and move on.
- Be concise — as short as the answer allows. If you changed files or committed, list the paths and commit hashes in your report.`;

/**
 * The "this session, continued" fork, as a configuration
 * (specs `multi-agent/subtask-command.md` for `/subtask`,
 * `multi-agent/fork-subagent-tool.md` for the `Agent`-tool entry).
 *
 * Built in memory instead of joining the other builtin subagents on purpose:
 * the builtin definitions on disk are exactly the list `/agents` shows, and a
 * fork must not appear there as an editable definition. It is still announced
 * in the model's subagent listing (`aiManager.maybeAnnounceAgentListing`), and
 * the `Agent` tool synthesizes it on `subagent_type: "fork"` itself — the name
 * is reserved and never resolves through `SubagentManager`, so a same-named
 * agent file cannot claim it.
 *
 * The rest of the contract, aligned with the fork agent's definition in CC:
 * - every tool, like CC's `tools: ["*"]`. A `tools` list here is a whitelist
 *   and a literal `"*"` matches no tool by name, so "no list" is how this
 *   codebase spells "all tools".
 * - the parent's model and permission mode are inherited, not chosen: no
 *   `model` (an AIManager override would be ignored for a fork anyway in CC —
 *   here, leaving it unset is what makes the fork resolve the session's model)
 *   and no `permissionModeOverride` at creation.
 * - `ExitPlanMode` is denied, so a fork that inherits plan mode stays in plan
 *   mode instead of talking itself out of it.
 * - a worker prompt of its own (`FORK_SYSTEM_PROMPT`, not the parent's): the
 *   inherited conversation is history the fork read, not what it is doing, and
 *   without being told that it keeps talking to the user as the parent.
 */
export function createForkSubagentConfiguration(): SubagentConfiguration {
  return {
    name: FORK_SUBAGENT_TYPE,
    // Kept well under the listing's per-entry ceiling
    // (`MAX_LISTING_DESC_CHARS`): the entry is the only place the model learns
    // what this type is for, and the render cuts anything longer with "…".
    description:
      "Fork of this session: inherits the conversation above, same model and permissions, does one directive and reports back by task notification. Use it only when the work needs this conversation's context; zero-context searches go to Explore.",
    disallowedTools: [EXIT_PLAN_MODE_TOOL_NAME],
    systemPrompt: FORK_SYSTEM_PROMPT,
    // In-memory configuration: there is no definition file to point at.
    filePath: "",
    scope: "builtin",
    priority: 0,
  };
}

/**
 * Fork × `isolation: "worktree"`: both are allowed together, and the
 * combination needs saying out loud — the fork inherits a conversation recorded
 * in the parent's working directory, but runs in a fresh worktree of the base
 * branch, where neither the parent's uncommitted changes nor its `cd` are.
 * Claude Code injects the same warning for a forked worker it puts in a
 * worktree (`buildWorktreeNotice`); without it the fork "remembers" editing
 * files it has never seen.
 *
 * Delivered as a message ahead of the directive, once the worktree exists (its
 * path is only known after creation).
 */
export function forkWorktreeNotice(
  parentCwd: string,
  worktreePath: string,
): string {
  return [
    `You are working in the git worktree ${worktreePath}, not in ${parentCwd}.`,
    `The conversation you inherited was recorded in ${parentCwd}, so every path it mentions refers to that directory. Translate them before using them — ${parentCwd}/src/a.ts is ${worktreePath}/src/a.ts.`,
    "The worktree is checked out from the base branch, so the parent session's uncommitted changes are not here. Re-read a file before editing it instead of trusting the inherited history.",
    "Your changes stay in this worktree: the parent session's working tree is untouched, and what it learns about them is what you report.",
  ].join("\n\n");
}
