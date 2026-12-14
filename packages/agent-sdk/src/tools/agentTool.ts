import type { ToolPlugin, ToolResult, ToolContext } from "./types.js";
import {
  EXPLORE_SUBAGENT_TYPE,
  FORK_SUBAGENT_TYPE,
} from "../constants/subagents.js";
import {
  createForkSubagentConfiguration,
  forkWorktreeNotice,
  FORK_SUBTASK_MAX_TURNS,
} from "../builtin/forkSubagent.js";
import {
  AGENT_TOOL_NAME,
  BASH_TOOL_NAME,
  READ_TOOL_NAME,
} from "../constants/tools.js";
import type { SubagentInstance } from "../managers/subagentManager.js";
import type { SubagentConfiguration } from "../utils/subagentParser.js";
import {
  renderAgentCompletedText,
  renderAgentResultData,
  type AgentAsyncLaunchedResultData,
  type AgentCompletedResultData,
} from "./resultData/agent.js";
import type { Message, ReasoningBlock, TextBlock } from "../types/messaging.js";
import {
  countToolBlocks,
  formatToolTokenSummary,
} from "../utils/messageOperations.js";

/**
 * Find the last streaming text/reasoning block across the subagent's messages.
 * The message manager finalizes streaming content blocks (stage → "end")
 * before a tool call begins, so at most one block is "streaming" at a time:
 * its presence means the subagent is currently generating content (thinking or
 * answering), its absence means it is in a tool phase (streaming/running/idle).
 */
function findActiveStreamingBlock(
  messages: Message[],
): TextBlock | ReasoningBlock | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const blocks = messages[i].blocks;
    for (let j = blocks.length - 1; j >= 0; j--) {
      const block = blocks[j];
      if (
        (block.type === "text" || block.type === "reasoning") &&
        block.stage === "streaming"
      ) {
        return block;
      }
    }
  }
  return undefined;
}

/**
 * Worktree 的路径与分支。CC 把它们挂进结果 `data`（`AgentTool.tsx:1342` 读
 * `worktreePath` / `worktreeBranch`）；我方带变更计数的整段报告由
 * `SubagentManager` 折进正文，这里只取定位用的两个标量。
 */
function agentWorktreeFields(instance: SubagentInstance): {
  worktreePath?: string;
  worktreeBranch?: string;
} {
  const session = instance.worktree?.session;
  if (!session) return {};
  return {
    worktreePath: session.worktreePath,
    // Hook-based worktrees carry an empty branch — leave the key out rather
    // than reporting a branch that does not exist.
    ...(session.worktreeBranch
      ? { worktreeBranch: session.worktreeBranch }
      : {}),
  };
}

/**
 * The subagent list is announced in the conversation (`utils/agentListing.ts`),
 * not inlined into this description.
 *
 * The set moves while a session runs — an MCP server connecting or dropping
 * takes its agents with it, an in-place plugin reload rebuilds the table, a
 * permission rule narrows what may be dispatched. This description sits in the
 * cached `tools[]` prefix, so inlining the list re-billed the whole tool-schema
 * prefix on every one of those changes. The description is now a constant and
 * the list is announced at the tail of the history, where an addition
 * invalidates nothing that already went out.
 */
const AGENT_LIST_SECTION =
  "Available agent types are listed in system-reminder messages in the conversation.";

/**
 * Agent tool plugin for launching specialized agents to handle complex tasks
 */
export const agentTool: ToolPlugin = {
  name: AGENT_TOOL_NAME,
  searchHint: "delegate work to a subagent",
  config: {
    type: "function" as const,
    function: {
      name: AGENT_TOOL_NAME,
      description:
        "Launch a new agent to handle complex, multi-step tasks autonomously.",
      parameters: {
        type: "object",
        properties: {
          description: {
            type: "string",
            description: "A short (3-5 word) description of the task",
          },
          prompt: {
            type: "string",
            description: "The task for the agent to perform",
          },
          subagent_type: {
            type: "string",
            description: "The type of specialized agent to use for this task",
          },
          run_in_background: {
            type: "boolean",
            description:
              "Agents run in the background by default and you are notified when one completes. Set to false only when your very next action depends on this agent's result and nothing else could usefully happen while it runs.",
          },
          isolation: {
            type: "string",
            enum: ["worktree"],
            description:
              'Set to "worktree" to run this agent in its own temporary git worktree instead of the current working directory. Use it when several agents will edit files in parallel. Changes stay in the worktree: the result reports its path, branch and change counts; nothing is applied to the parent working directory.',
          },
        },
        required: ["description", "prompt", "subagent_type"],
      },
    },
  },

  leanPrompt: () => {
    return `Launch a new agent to handle complex, multi-step tasks autonomously. Each agent type has specific capabilities and tools available to it.

${AGENT_LIST_SECTION}

You must specify a subagent_type from that list, choosing the one whose description best matches the task.

- For broad codebase exploration that is not a needle query for a specific file, class, or function, use the ${AGENT_TOOL_NAME} tool with subagent_type=${EXPLORE_SUBAGENT_TYPE} instead of running search commands directly.
- Prefer this tool over direct search commands for open-ended exploration that would fill your context with raw output.
- Agents run in the background by default; you are notified when one completes — do not sleep, poll, or guess at what it found. Pass \`run_in_background: false\` only when your very next action depends on the result.
- Use \`isolation: "worktree"\` when several agents will edit files in parallel: each agent then runs in its own temporary git worktree and reports that worktree's path, branch and change counts instead of touching the parent working directory.
- Avoid duplicating work a subagent is already doing.`;
  },
  prompt: () => {
    return `Launch a new agent to handle complex, multi-step tasks autonomously.

The Agent tool launches specialized agents (subprocesses) that autonomously handle complex tasks. Each agent type has specific capabilities and tools available to it.

${AGENT_LIST_SECTION}

When using the Agent tool, you must specify a subagent_type parameter to select which agent type to use from that list. Choose the agent whose description best matches the task you want to delegate.

- When doing file search, prefer to use the ${AGENT_TOOL_NAME} tool in order to reduce context usage.
- You should proactively use the ${AGENT_TOOL_NAME} tool with specialized agents when the task at hand matches the agent's description.
- VERY IMPORTANT: When exploring the codebase to gather context or to answer a question that is not a needle query for a specific file/class/function, it is CRITICAL that you use the ${AGENT_TOOL_NAME} tool with subagent_type=${EXPLORE_SUBAGENT_TYPE} instead of running search commands directly.
- Agents run in the background by default. When an agent runs in the background, you will be automatically notified when it completes — do NOT sleep, poll, or proactively check on its progress. Continue with other work or respond to the user instead.
- **Parallel edits**: pass \`isolation: "worktree"\` to run an agent in its own temporary git worktree. Use it when several agents will edit files in parallel (or when an agent's build/edit work must not touch the current checkout). A worktree with changes is kept after the agent finishes and its path, branch and change counts are reported in the result — nothing is applied to the parent working directory automatically.
- **Foreground vs background**: Pass \`run_in_background: false\` only when your very next action depends on the agent's result and nothing else could usefully happen while it runs — e.g., a research agent whose finding gates the edit you are about to make. Otherwise let it run in the background (the default) — this includes fire-and-forget work, independent investigations, and anything where the user might hand you something else in the meantime. Wanting the result "next" is not enough on its own.
- **Don't peek.** The tool result includes an output file path — do not Read or tail it unless the user explicitly asks for a progress check. You get a completion notification; trust it. Reading the transcript mid-flight pulls the agent's tool noise into your context, which defeats the point of backgrounding.
- **Don't race.** After launching, you know nothing about what the agent found. Never fabricate or predict agent results in any format — not as prose, summary, or structured output. The notification arrives as a user-role message in a later turn; it is never something you write yourself. If the user asks a follow-up before the notification lands, tell them the agent is still running — give status, not a guess.`;
  },

  execute: async (
    args: Record<string, unknown>,
    context: ToolContext,
  ): Promise<ToolResult> => {
    const subagentManager = context.subagentManager;
    if (!subagentManager) {
      return {
        success: false,
        content: "",
        error: "Subagent manager not available in tool context",
        shortResult: "Agent delegation failed",
      };
    }

    // Input validation
    const description = args.description as string;
    const prompt = args.prompt as string;
    const subagent_type = args.subagent_type as string;
    // 默认后台（spec multi-agent/subagent「子代理前后台默认值」）：只有显式传
    // false 才在前台同步跑。子代理（context.agentId 有值）派下层时一律同步——
    // 后台完成通知要回到它的父会话，而父会话可能在通知到达前就结束了。
    const run_in_background: boolean = context.agentId
      ? false
      : args.run_in_background !== false;
    const isolationArg = args.isolation;

    if (!description || typeof description !== "string") {
      return {
        success: false,
        content: "",
        error: "description parameter is required and must be a string",
        shortResult: "Agent delegation failed",
      };
    }

    if (!prompt || typeof prompt !== "string") {
      return {
        success: false,
        content: "",
        error: "prompt parameter is required and must be a string",
        shortResult: "Agent delegation failed",
      };
    }

    if (!subagent_type || typeof subagent_type !== "string") {
      return {
        success: false,
        content: "",
        error: "subagent_type parameter is required and must be a string",
        shortResult: "Agent delegation failed",
      };
    }

    if (isolationArg !== undefined && isolationArg !== "worktree") {
      return {
        success: false,
        content: "",
        error: 'isolation parameter must be "worktree" when provided',
        shortResult: "Agent delegation failed",
      };
    }

    // 一个 fork 就是「本会话的延续」（spec multi-agent/fork-subagent-tool）。
    // 它继承的是父会话的上下文，所以必须真的有一轮对话可继承：只有 notice、
    // 或刚开的新会话都算没有。与 /subtask 同一条判据（subtask-command.md 场景 6）。
    const isFork = subagent_type === FORK_SUBAGENT_TYPE;
    if (isFork) {
      const hasConversation =
        context.messageManager
          ?.getMessages()
          .some(
            (message) =>
              message.isMeta !== true &&
              message.blocks.some((block) => block.type !== "notice"),
          ) ?? false;
      if (!hasConversation) {
        return {
          success: false,
          content: "",
          error:
            "Cannot start a fork before the first conversation turn: a fork inherits this conversation, and there is nothing to inherit yet.",
          shortResult: "Fork needs a conversation",
        };
      }
    }

    // fork 里不许再要 fork（`ForkChild` 那个容器槽就是身份）：递归的代价是
    // 指数级的上下文拷贝，所以拒绝发生在调用时，而不是把 Agent 工具从清单里
    // 拿掉。只挡 fork —— 派具名子代理不在禁止范围内，CC 同样只在这一支拒绝
    // （`subagent_recursive_fork`），嵌套深度那条闸门照常约束。
    if (isFork && context.forkChild) {
      return {
        success: false,
        content: "",
        error:
          "Fork is not available inside a forked worker. Complete your task directly using your tools.",
        shortResult: "Fork cannot fork",
      };
    }

    // 「mod 派的子代理不再派（深度 1），防递归」（spec「派子代理」）：插件自己
    // 起了个子代理，那个子代理就不能再往下起，否则一个 mod 能指数级地开进程。
    if ((context.modAgentDepth ?? 0) > 0) {
      return {
        success: false,
        content: "",
        error:
          "This agent was started by a plugin ($.agent.spawn) and cannot delegate further (depth is limited to 1).",
        shortResult: "Agent delegation depth limit",
      };
    }

    try {
      // Subagent selection logic with explicit name matching only. `fork` is the
      // one reserved name: it is not a definition anything can resolve — the
      // tool synthesizes it here, ahead of every lookup, so a same-named file on
      // disk can never take its meaning (spec multi-agent/fork-subagent-tool).
      const configuration: SubagentConfiguration | null = isFork
        ? createForkSubagentConfiguration()
        : await subagentManager.findSubagent(subagent_type);

      if (!configuration) {
        // Error handling for nonexistent subagents with available subagents listing
        const allConfigs = subagentManager.getConfigurations();
        // `fork` is dispatchable without being a configuration anything can
        // list, so name it here: every available value has to be in this line,
        // or the model's two sources of truth disagree. Inside a fork it is not
        // available, and there it is deliberately absent.
        const availableNames = [
          ...(context.forkChild ? [] : [FORK_SUBAGENT_TYPE]),
          ...allConfigs.map((c) => c.name),
        ].join(", ");

        return {
          success: false,
          content: "",
          error: `No agent found matching "${subagent_type}". Available agents: ${availableNames || "none"}`,
          shortResult: "Agent not found",
        };
      }

      let isBackgrounded = false;

      // The definition is a lower bound: a per-call request can add worktree
      // isolation, never turn off isolation the definition already requires.
      const worktreeIsolation =
        configuration.isolation === "worktree" || isolationArg === "worktree";

      // `agent.offer` (spec「派子代理」): the model sees this type in the
      // subagent listing once, and names it at dispatch again — the engine asks
      // at both moments. A plugin's `{ isOffered: false }` refuses here without
      // waiting for `agent.spawn`, which then decides this one call.
      const modManager = context.modManager;
      if (modManager && !isFork) {
        const isOffered = await modManager.dispatchAgentOffer(
          {
            agent: configuration.name,
            description: configuration.description,
            // What the definition came from, so a matcher tells a built-in
            // from a user's agent of the same name (Claude Code's `source`).
            source:
              configuration.scope === "builtin"
                ? "built-in"
                : configuration.scope,
          },
          context.abortSignal,
        );
        if (!isOffered) {
          return {
            success: false,
            content: "",
            error: `Agent type "${subagent_type}" is hidden by a plugin (agent.offer returned { isOffered: false }).`,
            shortResult: "Agent not offered",
          };
        }
      }

      // CC 的 `AgentTool.tsx:753`：调用方手里有没有能把输出文件读回来的工具，
      // 决定后台结果里给不给 `output_file` 那几行。
      const canReadOutputFile =
        context.toolManager
          ?.list()
          .some(
            (tool) =>
              tool.name === READ_TOOL_NAME || tool.name === BASH_TOOL_NAME,
          ) ?? false;

      return new Promise<ToolResult>((resolve) => {
        void (async () => {
          /** Whether the chain's tail ran: a hook answering without `next` started none. */
          let dispatched = false;

          /**
           * The chain's tail — the real dispatch. `agent.spawn`'s `next(e)` hands
           * the rewritten event to it, so the subagent runs with the prompt,
           * description and model the plugins left behind.
           */
          const spawn = async (spawnEvent: unknown): Promise<unknown> => {
            dispatched = true;
            const startedAt = Date.now();
            const rewritten =
              typeof spawnEvent === "object" && spawnEvent !== null
                ? (spawnEvent as Record<string, unknown>)
                : {};
            const finalPrompt =
              typeof rewritten.prompt === "string" ? rewritten.prompt : prompt;
            const finalDescription =
              typeof rewritten.description === "string"
                ? rewritten.description
                : description;
            // A fork runs on the session's own model: a model override is
            // ignored for forks (Claude Code's wording), so neither the
            // definition nor a plugin-rewritten event may switch it.
            const finalModel = isFork
              ? undefined
              : typeof rewritten.model === "string" && rewritten.model
                ? rewritten.model
                : configuration.model;

            // Create subagent instance and execute agent
            const instance = await subagentManager.createInstance(
              configuration,
              {
                description: finalDescription,
                prompt: finalPrompt,
                subagent_type,
                worktreeIsolation,
                ...(finalModel ? { model: finalModel } : {}),
                // The fork's whole difference: the child starts from a copy of
                // this conversation instead of from nothing (spec
                // multi-agent/fork-subagent-tool), and the inherited messages
                // do not count against the turns it may run.
                ...(isFork
                  ? {
                      inheritParentContext: true,
                      // Whose conversation to copy: the one this call is being
                      // made from — the session for a top-level call, or the
                      // subagent's own history when a named agent forks. The
                      // manager's container only knows the main session.
                      ...(context.messageManager
                        ? { inheritFrom: context.messageManager }
                        : {}),
                      maxTurns: FORK_SUBTASK_MAX_TURNS,
                    }
                  : {}),
                // 谁派的：子代理派孙子时要把父记成它自己（spec
                // multi-agent/subagent「子代理嵌套委派」的父归属）。深度同理——
                // SubagentManager 是主容器单例，从它自己的 container 读不到父深度。
                ...(context.agentId ? { parentAgentId: context.agentId } : {}),
                parentSpawnDepth: context.agentSpawnDepth ?? 0,
              },
              run_in_background,
              () => {
                // Do not update shortResult if it is running in background
                if (run_in_background || isBackgrounded) return;

                const messages = instance.messageManager.getMessages();
                const tokens = instance.messageManager.getLatestTotalTokens();
                // While the subagent is streaming content (reasoning or reply text),
                // show the last ONE tool plus the streaming content tail; otherwise
                // (tool streaming/running/idle) keep the last two tools.
                const activeStreaming = findActiveStreamingBlock(messages);
                const usedTools = activeStreaming
                  ? instance.usedTools.slice(-1)
                  : instance.usedTools;

                const toolCount = countToolBlocks(messages);
                const summary = formatToolTokenSummary(toolCount, tokens);

                const getDisplayParam = (t: {
                  name: string;
                  parameters: string;
                  compactParams?: string;
                  stage?: string;
                }) => {
                  if (
                    (t.stage === "end" || t.stage === "running") &&
                    t.compactParams
                  ) {
                    return t.compactParams;
                  }
                  const flat = t.parameters.replace(/\n/g, "\\n");
                  return flat.length > 30 ? `…${flat.slice(-30)}` : flat;
                };

                let shortResult = "";
                if (toolCount > 2) {
                  shortResult += "... ";
                }
                shortResult += summary;
                if (usedTools.length > 0) {
                  shortResult +=
                    "\n" +
                    usedTools
                      .map((t) => `${t.name} ${getDisplayParam(t)}`)
                      .join("\n");
                }

                // Streaming content tail, on its own line below the tool lines
                // (compact style, mirroring the tool's truncated compact params).
                if (activeStreaming) {
                  const flat = activeStreaming.content
                    .replace(/\s+/g, " ")
                    .trim();
                  if (flat) {
                    const tail =
                      flat.length > 30 ? `…${flat.slice(-30)}` : flat;
                    shortResult += (shortResult ? "\n" : "") + tail;
                  }
                }

                context.onShortResultUpdate?.(shortResult);
              },
            );

            // A fork that was put in a worktree runs somewhere else than the
            // conversation it inherited (spec multi-agent/fork-subagent-tool
            // 「fork 跑在 worktree 里」): the notice lands before the directive,
            // once the worktree path exists.
            const forkWorktreePath = isFork
              ? instance.worktree?.session.worktreePath
              : undefined;
            if (forkWorktreePath) {
              instance.messageManager.addUserMessage({
                content: forkWorktreeNotice(context.workdir, forkWorktreePath),
                isMeta: true,
              });
            }

            // Register for backgrounding if not already in background
            if (!run_in_background && context.foregroundTaskManager) {
              context.foregroundTaskManager.registerForegroundTask({
                id: instance.subagentId,
                backgroundHandler: async () => {
                  isBackgrounded = true;
                  const taskId = await subagentManager.backgroundInstance(
                    instance.subagentId,
                  );
                  const outputPath =
                    context.backgroundTaskManager?.getTask(taskId)?.outputPath;
                  // 用户把一次前台运行转后台：CC 这条路径交回的就是异步档
                  // （`AgentTool.tsx:1039-1051`），所以与直接后台启动同形同文。
                  const data: AgentAsyncLaunchedResultData = {
                    status: "async_launched",
                    agentId: taskId,
                    description: finalDescription,
                    outputFile: outputPath,
                    canReadOutputFile,
                  };
                  resolve({
                    success: true,
                    data,
                    content: renderAgentResultData(data),
                    shortResult: "Agent backgrounded",
                    backgroundedByUser: true,
                    backgroundTaskId: taskId,
                  });
                },
              });
            }

            try {
              const result = await subagentManager.executeAgent(
                instance,
                finalPrompt,
                context.abortSignal,
                run_in_background,
              );

              if (isBackgrounded) {
                return;
              }

              if (run_in_background) {
                const outputPath =
                  context.backgroundTaskManager?.getTask(result)?.outputPath;
                const data: AgentAsyncLaunchedResultData = {
                  status: "async_launched",
                  agentId: result,
                  description: finalDescription,
                  outputFile: outputPath,
                  canReadOutputFile,
                };
                resolve({
                  success: true,
                  data,
                  content: renderAgentResultData(data),
                  shortResult: `Agent started in background: ${result}${outputPath ? ` → ${outputPath}` : ""}`,
                  // 后台子 agent 与后台 shell / Workflow 一样，工具行要能把人接回
                  // 任务面（spec task-background-execution.md「从工具行进入后台
                  // 任务详情」）；漏了这颗 id，行尾就没有入口。
                  backgroundTaskId: result,
                });
                return;
              }

              // Cleanup subagent instance after agent completion
              subagentManager.cleanupInstance(instance.subagentId);

              const messages = instance.messageManager.getMessages();
              const tokens = instance.messageManager.getLatestTotalTokens();
              const toolCount = countToolBlocks(messages);
              const summary = formatToolTokenSummary(toolCount, tokens);

              const data: AgentCompletedResultData = {
                status: "completed",
                agentId: instance.subagentId,
                agentType: configuration.name,
                content: result,
                totalToolUseCount: toolCount,
                totalDurationMs: Date.now() - startedAt,
                totalTokens: tokens,
                ...agentWorktreeFields(instance),
              };

              resolve({
                success: true,
                data,
                // 报告正文只在 `data.content`（CC 的 `data.content` 同义）：文本由渲染器
                // 从 `data` 现场生成，所以这里不是手写的文本字面量。
                content: renderAgentCompletedText(data),
                shortResult: `Agent completed${summary ? ` ${summary}` : ""}`,
              });
            } catch (error) {
              if (!isBackgrounded) {
                // A user cancel is not a completion: the run was cut short, so
                // whatever it had written so far is not reported as a result.
                // Claude Code keeps this case separate too (AgentTool.tsx:1215).
                if (context.abortSignal?.aborted) {
                  resolve({
                    success: false,
                    content: "",
                    error: "Agent was aborted",
                    shortResult: "Agent aborted",
                  });
                  return;
                }

                // A subagent that already produced assistant output is reported
                // back as a normal completion carrying only its `text` blocks —
                // "it failed" deliberately stays out of the parent model's
                // context (it is in the log stream and in the subagent panel).
                // Mirrors Claude Code's sync-agent branch (AgentTool.tsx:1223):
                // the error is re-thrown only when the subagent produced nothing
                // at all, which is the one case where the parent would otherwise
                // be handed an empty result with no explanation.
                let content = "";
                let hasAssistantMessage = false;
                try {
                  const messages = instance.messageManager.getMessages();
                  const assistants = messages.filter(
                    (m) => m.role === "assistant",
                  );
                  hasAssistantMessage = assistants.length > 0;
                  const lastAssistant = assistants.pop();
                  if (lastAssistant) {
                    // Only `text` crosses the agent boundary (messages.ts
                    // `extractTextContent`): a notice is narration for the human
                    // (a loop's round counter, an error line) and never a result.
                    content = lastAssistant.blocks
                      .filter((b) => b.type === "text")
                      .map((b) => (b as { content: string }).content)
                      .join("\n")
                      .trim();
                  }
                } catch {
                  // Ignore errors when extracting messages
                }

                if (hasAssistantMessage) {
                  // A worktree-isolated run reports its worktree even when it
                  // failed, so the caller knows whether files were left behind.
                  const resultContent = instance.worktreeSummary
                    ? `${content}${content ? "\n\n" : ""}${instance.worktreeSummary}`
                    : content;
                  // Same terminal as the completed path above: the caller has its
                  // answer, so the instance graph can be released.
                  subagentManager.cleanupInstance(instance.subagentId);
                  // 与成功档同形：CC 对「出错但有产出」也回 `completed`
                  // （`AgentTool.tsx:1223-1260`），父模型只看得到那段产出。
                  const data: AgentCompletedResultData = {
                    status: "completed",
                    agentId: instance.subagentId,
                    agentType: configuration.name,
                    content: resultContent,
                    totalToolUseCount: countToolBlocks(
                      instance.messageManager.getMessages(),
                    ),
                    totalDurationMs: Date.now() - startedAt,
                    totalTokens: instance.messageManager.getLatestTotalTokens(),
                    ...agentWorktreeFields(instance),
                  };
                  resolve({
                    success: true,
                    data,
                    content: renderAgentCompletedText(data),
                    shortResult: "Agent completed",
                  });
                } else {
                  // Nothing came back: the tool call itself fails and the parent
                  // gets the error text. A worktree-isolated run still reports
                  // its worktree, so the caller knows files were left behind.
                  const errorMsg = `Agent delegation failed: ${error instanceof Error ? error.message : String(error)}`;
                  resolve({
                    success: false,
                    content: instance.worktreeSummary
                      ? `${errorMsg}\n\n${instance.worktreeSummary}`
                      : errorMsg,
                    error: errorMsg,
                    shortResult: "Delegation error",
                  });
                }
              }
            } finally {
              if (!run_in_background && context.foregroundTaskManager) {
                context.foregroundTaskManager.unregisterForegroundTask(
                  instance.subagentId,
                );
              }
            }

            return { model: finalModel ?? "", agentId: instance.subagentId };
          };

          const spawnEvent: Record<string, unknown> = {
            tool_use_id: context.toolCallId ?? "",
            prompt,
            description,
            subagentType: subagent_type,
            ...(configuration.model ? { model: configuration.model } : {}),
          };

          try {
            if (!modManager) {
              await spawn(spawnEvent);
              return;
            }
            const decision = await modManager.dispatchAgentSpawn(
              spawnEvent,
              spawn,
              context.abortSignal,
            );
            // The tail never ran: either a `{ deny }`, or a hook that answered
            // without `next` — which started no subagent at all (Claude Code's
            // "a hook that answers without next started none"). Both leave the
            // model without an agent, so neither reads as success.
            if (!dispatched) {
              const reason =
                decision.deny ?? "插件接管了这次派发，但没有启动子代理";
              resolve({
                success: false,
                content: "",
                error: reason,
                shortResult: decision.deny
                  ? "Agent delegation denied"
                  : "Agent not started",
              });
            }
          } catch (error) {
            resolve({
              success: false,
              content: "",
              error: `Agent delegation failed: ${error instanceof Error ? error.message : String(error)}`,
              shortResult: "Delegation error",
            });
          }
        })();
      });
    } catch (error) {
      return {
        success: false,
        content: "",
        error: `Agent delegation failed: ${error instanceof Error ? error.message : String(error)}`,
        shortResult: "Delegation error",
      };
    }
  },

  formatCompactParams: (params: Record<string, unknown>) => {
    const subagent_type = params.subagent_type as string;
    const description = params.description as string;
    return `${subagent_type || "unknown"}: ${description || "no description"}`;
  },
};
