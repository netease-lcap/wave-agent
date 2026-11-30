import type { ToolPlugin, ToolResult, ToolContext } from "./types.js";
import { SKILL_TOOL_NAME } from "../constants/tools.js";
import { GENERAL_PURPOSE_SUBAGENT_TYPE } from "../constants/subagents.js";
import { logger } from "../utils/globalLogger.js";
import {
  countToolBlocks,
  formatToolTokenSummary,
} from "../utils/messageOperations.js";
import {
  renderSkillResultData,
  type SkillForkedResultData,
  type SkillInlineResultData,
} from "./resultData/skill.js";

/**
 * Skill tool plugin for invoking Wave skills
 */
const SKILL_TOOL_DESCRIPTION =
  "Execute a skill within the main conversation. When users ask you to perform tasks, check if any of the available skills match. Skills provide specialized capabilities and domain knowledge.";

/**
 * The description is a **constant**: the available-skill list is announced as a
 * meta message instead (`utils/skillListing.ts`), because the skill set changes
 * mid-session (watcher refresh, plugin reload, subtree discovery) and inlining
 * it here would rewrite `tools[]` — the cached prefix — on every such change.
 */
const SKILL_TOOL_PROMPT = `${SKILL_TOOL_DESCRIPTION} Do not invoke the same skill repeatedly if it has already been called with the same arguments. The skills available in this session are listed in a system message; pass one of those names as \`skill_name\`.`;

export const skillTool: ToolPlugin = {
  name: SKILL_TOOL_NAME,
  searchHint: "invoke a slash-command skill",
  config: {
    type: "function" as const,
    function: {
      name: SKILL_TOOL_NAME,
      description: SKILL_TOOL_DESCRIPTION,
      parameters: {
        type: "object",
        properties: {
          skill_name: {
            type: "string",
            description: "Name of the skill to invoke",
          },
          args: {
            type: "string",
            description: "Optional arguments to pass to the skill",
          },
        },
        required: ["skill_name"],
      },
    },
  },

  prompt: () => SKILL_TOOL_PROMPT,

  execute: async (
    args: Record<string, unknown>,
    context: ToolContext,
  ): Promise<ToolResult> => {
    try {
      const skillManager = context.skillManager;
      if (!skillManager) {
        return {
          success: false,
          content: "",
          error: "Skill manager not available in tool context",
        };
      }

      // Validate arguments
      const skillName = args.skill_name as string;
      const skillArgs = args.args as string | undefined;

      if (!skillName || typeof skillName !== "string") {
        return {
          success: false,
          content: "",
          error: "skill_name parameter is required and must be a string",
        };
      }

      const skillMetadata = skillManager.getSkillMetadata(skillName);

      if (skillMetadata?.disableModelInvocation) {
        // The skill is absent from the model-visible listing, so a body that names
        // it (verify / run point at /run-skill-generator) is the only way here.
        // Naming the human's next move is what keeps this from dead-ending: the
        // model cannot run it, only the user can type it. Wording mirrors Claude
        // Code's rejection for the same gate.
        return {
          success: false,
          content: "",
          error: `Skill "${skillName}" is not available for model invocation. Ask the user to run /${skillName} themselves — it cannot be invoked via the Skill tool.`,
        };
      }

      // Handle fork context
      if (skillMetadata?.context === "fork") {
        const subagentManager = context.subagentManager;
        if (!subagentManager) {
          return {
            success: false,
            content: "",
            error: "Subagent manager not available in tool context",
          };
        }

        const agentType = skillMetadata.agent || GENERAL_PURPOSE_SUBAGENT_TYPE;
        const configuration = await subagentManager.findSubagent(agentType);

        if (!configuration) {
          return {
            success: false,
            content: "",
            error: `No subagent found matching "${agentType}" for skill "${skillName}"`,
          };
        }

        // Execute the skill to get the content
        const skillResult = await skillManager.executeSkill({
          skill_name: skillName,
          args: skillArgs,
        });

        logger.debug(`Skill ${skillName} executed, allowedTools:`, {
          allowedTools: skillResult.allowedTools,
        });

        // Create subagent instance
        const instance = await subagentManager.createInstance(
          configuration,
          {
            description: `Skill: ${skillName}`,
            prompt: skillResult.content,
            subagent_type: agentType,
            allowedTools: skillResult.allowedTools,
            disallowedTools: skillResult.disallowedTools,
            model: skillMetadata.model,
          },
          false, // run_in_background
          () => {
            // Update shortResult
            const messages = instance.messageManager.getMessages();
            const tokens = instance.messageManager.getLatestTotalTokens();
            const usedTools = instance.usedTools;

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

            context.onShortResultUpdate?.(shortResult);
          },
        );

        try {
          const result = await subagentManager.executeAgent(
            instance,
            skillResult.content,
            context.abortSignal,
            false,
          );

          // Cleanup subagent instance after agent completion
          subagentManager.cleanupInstance(instance.subagentId);

          const messages = instance.messageManager.getMessages();
          const tokens = instance.messageManager.getLatestTotalTokens();
          const toolCount = countToolBlocks(messages);
          const summary = formatToolTokenSummary(toolCount, tokens);

          const data: SkillForkedResultData = {
            success: true,
            commandName: skillName,
            status: "forked",
            agentId: instance.subagentId,
            result,
          };

          return {
            success: true,
            data,
            content: renderSkillResultData(data),
            shortResult: `Invoked skill: ${skillName}${summary ? ` ${summary}` : ""}`,
          };
        } catch (error) {
          return {
            success: false,
            content: "",
            error: `Skill fork failed: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }

      // Standard execution
      const result = await skillManager.executeSkill({
        skill_name: skillName,
        args: skillArgs,
      });

      // Add temporary rules if allowedTools are present
      if (result.allowedTools && result.allowedTools.length > 0) {
        context.permissionManager?.addTemporaryRules(result.allowedTools);
      }
      // The skill's `disallowed-tools` are already registered by
      // `executeSkill` (it needs them in place before the skill's own `!`cmd``
      // blocks run); this is the same list applied again for symmetry with the
      // allow side above, and neither adds a duplicate.
      if (result.disallowedTools && result.disallowedTools.length > 0) {
        context.permissionManager?.addTemporaryDeniedRules(
          result.disallowedTools,
        );
      }

      const data: SkillInlineResultData = {
        success: true,
        commandName: skillName,
        // 技能正文（SKILL.md 的内容）只在这里：CC 把正文当 `newMessages` 另起一条
        // user 消息注入、tool_result 里只有 `Launching skill:` 一行，我方 SDK 没有
        // 那条通道（ToolResult 没有 newMessages），正文只能由 tool_result 承载——
        // 所以 `content` 就是渲染这份 `data.content` 得到的同一段文本（详见
        // resultData/skill.ts）。
        content: result.content,
        ...(result.allowedTools && result.allowedTools.length > 0
          ? { allowedTools: result.allowedTools }
          : {}),
        ...(skillMetadata?.model ? { model: skillMetadata.model } : {}),
      };

      return {
        success: true,
        data,
        content: renderSkillResultData(data),
        shortResult: `Invoked skill: ${skillName}`,
      };
    } catch (error) {
      return {
        success: false,
        content: "",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  },

  formatCompactParams: (params: Record<string, unknown>) => {
    const skillName = params.skill_name as string;
    return skillName || "unknown-skill";
  },
};
