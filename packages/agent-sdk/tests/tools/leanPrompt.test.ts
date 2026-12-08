import { describe, it, expect, vi, beforeEach } from "vitest";
import { ToolManager } from "@/managers/toolManager.js";
import { Container } from "@/utils/container.js";
import { artifactTool } from "@/tools/artifactTool.js";
import { replTool } from "@/tools/replTool.js";
import {
  SKILL_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  REPORT_FINDINGS_TOOL_NAME,
} from "@/constants/tools.js";

const { isLeanPromptEnabled } = vi.hoisted(() => ({
  isLeanPromptEnabled: vi.fn(() => false),
}));

vi.mock("@/services/leanPrompt.js", () => ({
  LEAN_PROMPT_DEFAULT_ENABLED: true,
  isLeanPromptEnabled,
}));

// 本文件断言的是 `Read` 扁平声明时的描述文本（lean vs full）。七剑默认进池、
// 不在 `tools[]` 之后，那个形态只在显式关掉二级开关时出现，所以在这里说清楚，
// 而不是跟着代码默认值走（常量仍照实报 true）。
vi.mock("@/services/replAvailability.js", () => ({
  REPL_DEFAULT_ENABLED: true,
  REPL_CORE_TOOLS_DEFAULT_ENABLED: true,
  isReplEnabled: () => true,
  isReplCoreToolsEnabled: () => false,
  getNonDeferrableBuiltins: () => new Set<string>(),
}));

function createManager(): ToolManager {
  const container = new Container();
  container.register("PermissionManager", {
    isToolDenied: vi.fn().mockReturnValue(false),
    getCurrentEffectiveMode: vi.fn().mockReturnValue("default"),
  });
  container.register("TaskManager", {} as unknown as Record<string, unknown>);
  container.register(
    "ReversionManager",
    {} as unknown as Record<string, unknown>,
  );
  container.register(
    "BackgroundTaskManager",
    {} as unknown as Record<string, unknown>,
  );
  container.register(
    "ForegroundTaskManager",
    {} as unknown as Record<string, unknown>,
  );
  container.register("LspManager", {} as unknown as Record<string, unknown>);
  container.register("McpManager", {
    isMcpTool: vi.fn().mockReturnValue(false),
    executeMcpToolByRegistry: vi.fn(),
    getAllConnectedTools: vi.fn().mockReturnValue([]),
    getMcpToolsConfig: vi.fn().mockReturnValue([]),
    getMcpToolOutputSchemas: vi.fn().mockReturnValue(new Map()),
    getMcpToolPlugins: vi.fn().mockReturnValue([]),
  } as unknown as Record<string, unknown>);

  const manager = new ToolManager({ container });
  manager.initializeBuiltInTools();
  return manager;
}

describe("lean prompt mode", () => {
  beforeEach(() => {
    isLeanPromptEnabled.mockReturnValue(false);
  });

  it("declares a lean description on every built-in tool", () => {
    // Falling back to the full description is allowed, but silently forgetting
    // one is the failure mode this guards: lean mode is opt-in per tool, and a
    // new built-in that ships without `leanPrompt` would quietly stay verbose.
    const manager = createManager();
    // `Skill` is the deliberate exception: its full description is already two
    // sentences — the skill list it used to carry is announced as a meta message
    // per turn (`utils/skillListing.ts`), so there is nothing left to condense.
    // `PowerShell` is the other one, and its reason is upstream: CC's
    // PowerShellTool has no lean variant (`@343320400` — its `prompt` takes no
    // `leanPrompt` argument, unlike BashTool's `@330422200`), and its full
    // description carries the bash → PowerShell mapping table that lean would
    // otherwise drop. Only registered on a PowerShell session, so a bash-less
    // Windows run is where this entry matters.
    // `ReportFindings` 的理由同 `PowerShell`，来自上游：CC 2.1.332 的
    // `ReportFindings` 只有一段描述（`description()` 与 `prompt()` 都返回 `X1i`，
    // `1050-213838B-CQo.js:2866-2871`），没有 lean 变体。我方逐字照抄那段话，
    // 所以 lean 模式回退到全文是**照 CC**，不是漏写。
    const exempt = new Set([
      SKILL_TOOL_NAME,
      POWERSHELL_TOOL_NAME,
      REPORT_FINDINGS_TOOL_NAME,
    ]);
    const missing = manager
      .list()
      .filter((tool) => tool.leanPrompt === undefined && !exempt.has(tool.name))
      .map((tool) => tool.name);

    expect(missing).toEqual([]);
  });

  it("declares a lean description on the opt-in tools too", () => {
    // Artifact's registration depends on the account (it defaults on only for a
    // logged-in user), so the sweep above may or may not have seen it.
    expect(artifactTool.leanPrompt).toBeDefined();
    expect(replTool.leanPrompt).toBeDefined();
  });

  it("sends the lean description when the switch is on", () => {
    isLeanPromptEnabled.mockReturnValue(true);
    const manager = createManager();

    const read = manager
      .getToolsConfig()
      .find((tool) => tool.function.name === "Read");

    expect(read?.function.description).toContain(
      "Reads a file from the local filesystem.",
    );
    expect(read?.function.description).not.toContain(
      "You have the capability to call multiple tools in a single response",
    );
  });

  it("sends the full description when the switch is off", () => {
    const manager = createManager();

    const read = manager
      .getToolsConfig()
      .find((tool) => tool.function.name === "Read");

    expect(read?.function.description).toContain(
      "You have the capability to call multiple tools in a single response",
    );
    expect(read?.function.description).not.toContain(
      "a path the user provides can be assumed valid",
    );
  });

  it("keeps the parameter schema identical in both modes", () => {
    const full = createManager()
      .getToolsConfig()
      .find((tool) => tool.function.name === "Read");
    isLeanPromptEnabled.mockReturnValue(true);
    const lean = createManager()
      .getToolsConfig()
      .find((tool) => tool.function.name === "Read");

    expect(lean?.function.parameters).toEqual(full?.function.parameters);
    expect(lean?.function.name).toBe(full?.function.name);
  });
});
