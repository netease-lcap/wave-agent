/**
 * Real-command hook integration tests.
 *
 * Covers docs/specs/automation/hooks.md scenarios that the mocked suites
 * (tests/agent/hooks-exitcode-output/*, which stub executeHooks) cannot:
 * hook commands are REALLY executed through the OS shell via
 * Agent.create({ hooks }) and verified through agent.messages, per the
 * spec's "测试验证需求": 成功反馈 / 场景 1 (UserPromptSubmit stdout
 * injection), 阻止性错误处理 / 场景 1-2 (PreToolUse/PostToolUse exit 2)
 * and 异步 Hook 执行 / 场景 1 (async hooks don't block).
 *
 * TEST_HOOK_EXECUTION opts out of the NODE_ENV=test short-circuit in
 * executeCommand (see hook-windows-execution.test.ts).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";

import { Agent } from "../../src/agent.js";
import * as aiService from "../../src/services/aiService.js";
import type { PartialHookConfiguration } from "../../src/types/hooks.js";
import { getPowerShellPath } from "../../src/utils/shell/powershellDetection.js";
import {
  collectShellToolGateInput,
  POWERSHELL_TOOL_ENV_VAR,
} from "../../src/utils/shell/shellToolGate.js";
import { longFormTempDir } from "../helpers/tempDir.js";

vi.mock("../../src/services/aiService.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/services/aiService.js")>();
  return {
    ...actual,
    callAgent: vi.fn(),
  };
});

// 七个核心工具默认进池、不在 `tools[]`；这里的脚本模型是平铺调用 `Write`，要验的
// 是 PreToolUse / PostToolUse 对它的拦截，与池化无关，故把二级开关钉成关。
vi.mock("../../src/services/replAvailability.js", () => ({
  REPL_DEFAULT_ENABLED: true,
  REPL_CORE_TOOLS_DEFAULT_ENABLED: true,
  isReplEnabled: () => true,
  isReplCoreToolsEnabled: () => false,
  getNonDeferrableBuiltins: () => new Set<string>(),
}));

// Let hook commands really spawn (executeCommand short-circuits under test).
process.env.TEST_HOOK_EXECUTION = "true";

/** Concatenated text of a message's text blocks (Message content lives in blocks). */
function blockText(m: {
  blocks?: Array<{ type: string; content?: unknown }>;
}): string {
  return (m.blocks ?? [])
    .map((b) =>
      b.type === "text" ? String((b as { content: string }).content ?? "") : "",
    )
    .join("\n");
}

describe("Hook real-command execution (spec automation/hooks.md)", () => {
  let agent: Agent | undefined;
  let callAgent: ReturnType<typeof vi.fn>;
  let workdir: string;

  beforeEach(async () => {
    workdir = fs.mkdtempSync(path.join(longFormTempDir(), "wave-hook-real-"));
    callAgent = vi.mocked(aiService.callAgent);
    callAgent.mockClear();
  });

  afterEach(async () => {
    if (agent) {
      await agent.destroy();
      agent = undefined;
    }
    // The async-hook case spawns a detached child whose cwd is the temp dir;
    // on Windows the process handle may still hold the directory open for a
    // moment after it exits, so retry the cleanup on EBUSY/EPERM instead of
    // failing the whole suite.
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        fs.rmSync(workdir, { recursive: true, force: true });
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EBUSY" || code === "EPERM") {
          await new Promise((resolve) => setTimeout(resolve, 100));
          continue;
        }
        throw error;
      }
    }
  });

  it("blocks the tool and surfaces stderr when PreToolUse exits 2 (hooks.md / Hook 阻止性错误处理 / 场景 1)", async () => {
    const hooks: PartialHookConfiguration = {
      PreToolUse: [
        {
          matcher: "Write",
          hooks: [
            {
              type: "command",
              command:
                "node -e 'console.error(\"BLOCKED_BY_PRE_HOOK\"); process.exit(2)'",
            },
          ],
        },
      ],
    };
    agent = await Agent.create({ workdir, hooks });

    const target = path.join(workdir, "blocked.txt");
    callAgent
      .mockResolvedValueOnce({
        content: "",
        tool_calls: [
          {
            id: "call_hook",
            type: "function" as const,
            function: {
              name: "Write",
              arguments: JSON.stringify({
                file_path: target,
                content: "should not be written",
              }),
            },
          },
        ],
        finish_reason: "tool_calls",
      })
      .mockResolvedValueOnce({
        content: "I could not write the file.",
        finish_reason: "stop",
      });

    await agent.sendMessage("write the file");

    // Tool was blocked: the real Write tool never touched the filesystem.
    expect(fs.existsSync(target)).toBe(false);

    // The ToolBlock result carries the hook stderr (spec verification mode).
    const assistantMessage = agent.messages.find(
      (m) => m.role === "assistant" && m.blocks?.some((b) => b.type === "tool"),
    );
    const toolBlock = assistantMessage?.blocks?.find((b) => b.type === "tool");
    expect(toolBlock).toBeDefined();
    expect(String((toolBlock as { result?: unknown }).result)).toContain(
      "BLOCKED_BY_PRE_HOOK",
    );
    // The AI loop continued after the block (second call happened).
    expect(callAgent).toHaveBeenCalledTimes(2);
  });

  it.runIf(process.platform === "win32" && getPowerShellPath())(
    "blocks the tool when a PowerShell session's PreToolUse exits 2",
    async () => {
      // The same contract as the test above, one shell over: the hook runs
      // through PowerShell, and its block verdict has to survive the trip. It
      // only does because the PowerShell branch appends the `$LASTEXITCODE`
      // statement — plain `powershell -Command 'cmd /c exit 2'` exits 1, which
      // reads as "failed, do not block" and would let the Write through.
      fs.mkdirSync(path.join(workdir, ".wave"), { recursive: true });
      fs.writeFileSync(
        path.join(workdir, ".wave", "settings.json"),
        JSON.stringify({ env: { [POWERSHELL_TOOL_ENV_VAR]: "1" } }),
      );
      // Verify the pin before trusting the outcome: if this settings file did
      // not take, the hook falls back to Git Bash, where the PowerShell branch's
      // wrapper line is a bash syntax error — and bash also exits 2 for a syntax
      // error, so the test would pass for the wrong reason.
      expect(collectShellToolGateInput(workdir).envValue).toBe("1");
      const hooks: PartialHookConfiguration = {
        PreToolUse: [
          {
            matcher: "Write",
            hooks: [{ type: "command", command: "cmd /c exit 2" }],
          },
        ],
      };
      agent = await Agent.create({ workdir, hooks });

      const target = path.join(workdir, "ps-blocked.txt");
      callAgent
        .mockResolvedValueOnce({
          content: "",
          tool_calls: [
            {
              id: "call_ps_hook",
              type: "function" as const,
              function: {
                name: "Write",
                arguments: JSON.stringify({
                  file_path: target,
                  content: "should not be written",
                }),
              },
            },
          ],
          finish_reason: "tool_calls",
        })
        .mockResolvedValueOnce({
          content: "I could not write the file.",
          finish_reason: "stop",
        });

      await agent.sendMessage("write the file");

      expect(fs.existsSync(target)).toBe(false);
      expect(callAgent).toHaveBeenCalledTimes(2);
    },
  );

  it("injects UserPromptSubmit stdout as a second user message (hooks.md / Hook 成功反馈 / 场景 1)", async () => {
    const hooks: PartialHookConfiguration = {
      UserPromptSubmit: [
        {
          hooks: [
            {
              type: "command",
              command: "node -e 'console.log(\"HOOK_ADDED_CONTEXT\")'",
            },
          ],
        },
      ],
    };
    agent = await Agent.create({ workdir, hooks });
    callAgent.mockResolvedValue({ content: "ok", finish_reason: "stop" });

    await agent.sendMessage("hello");

    const userMessages = agent.messages.filter((m) => m.role === "user");
    // Spec: two user messages, the second carrying the hook stdout.
    expect(userMessages.length).toBeGreaterThanOrEqual(2);
    const hookContext = userMessages.find((m) =>
      blockText(m).includes("HOOK_ADDED_CONTEXT"),
    );
    expect(hookContext).toBeDefined();
  });

  it("lets PostToolUse exit 2 report stderr without undoing the tool (hooks.md / Hook 阻止性错误处理 / 场景 2)", async () => {
    const hooks: PartialHookConfiguration = {
      PostToolUse: [
        {
          matcher: "Write",
          hooks: [
            {
              type: "command",
              command:
                "node -e 'console.error(\"POST_HOOK_ERR\"); process.exit(2)'",
            },
          ],
        },
      ],
    };
    agent = await Agent.create({
      workdir,
      hooks,
      // The real Write tool needs permission approval to actually execute.
      canUseTool: async () => ({ behavior: "allow" }),
    });

    const target = path.join(workdir, "written.txt");
    callAgent
      .mockResolvedValueOnce({
        content: "",
        tool_calls: [
          {
            id: "call_post",
            type: "function" as const,
            function: {
              name: "Write",
              arguments: JSON.stringify({
                file_path: target,
                content: "written",
              }),
            },
          },
        ],
        finish_reason: "tool_calls",
      })
      .mockResolvedValueOnce({
        content: "File written.",
        finish_reason: "stop",
      });

    await agent.sendMessage("write a file");

    // The tool itself succeeded (PostToolUse runs after execution).
    expect(fs.existsSync(target)).toBe(true);
    // The hook stderr reaches the conversation as a user message.
    const hookError = agent.messages.find(
      (m) => m.role === "user" && blockText(m).includes("POST_HOOK_ERR"),
    );
    expect(hookError).toBeDefined();
    // AI continued after the non-blocking hook error.
    expect(callAgent).toHaveBeenCalledTimes(2);
  });

  it("runs async hooks in the background without blocking the turn (hooks.md / 异步 Hook 执行 / 场景 1)", async () => {
    // Deterministic handshake instead of a wall-clock race: the async hook
    // blocks on releaseFile, so when sendMessage returns the done file CANNOT
    // exist yet — the test has not written release. No fixed delay is part of
    // the verified behavior; a blocking hook would hang sendMessage on the
    // same wait and fail via the test timeout. The 15s hook timeout only
    // guards against a failed test leaving the child process behind.
    const releaseFile = path.join(workdir, "async-hook-release.txt");
    const doneFile = path.join(workdir, "async-hook-done.txt");
    const hooks: PartialHookConfiguration = {
      Stop: [
        {
          hooks: [
            {
              type: "command",
              async: true,
              timeout: 15,
              command: [
                `node -e 'const fs=require("fs");const r=process.argv[1],d=process.argv[2];`,
                `const t=setInterval(()=>{if(fs.existsSync(r)){clearInterval(t);fs.writeFileSync(d,"done")}},10)'`,
                releaseFile,
                doneFile,
              ].join(" "),
            },
          ],
        },
      ],
    };
    agent = await Agent.create({ workdir, hooks });
    callAgent.mockResolvedValue({ content: "finished", finish_reason: "stop" });

    await agent.sendMessage("wrap up");

    // The turn returned while the hook was still waiting on releaseFile, so
    // the done marker is guaranteed to be absent — no timing is assumed.
    expect(fs.existsSync(doneFile)).toBe(false);

    // Release the hook; it completes in the background afterwards.
    fs.writeFileSync(releaseFile, "go");
    const start = Date.now();
    while (!fs.existsSync(doneFile) && Date.now() - start < 5000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(fs.existsSync(doneFile)).toBe(true);
  });
});
