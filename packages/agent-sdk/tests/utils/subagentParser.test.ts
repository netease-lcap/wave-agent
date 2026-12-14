import { describe, it, expect, vi, beforeEach } from "vitest";
import * as path from "path";
import { loadSubagentConfigurations } from "../../src/utils/subagentParser.js";
import * as configPaths from "../../src/utils/configPaths.js";

// Mock the filesystem operations
vi.mock("fs", () => ({
  readFileSync: vi.fn(),
  readdirSync: vi.fn(),
  statSync: vi.fn(),
}));

// Mock the config paths
vi.mock("../../src/utils/configPaths.js", () => ({
  getBuiltinSubagentsDir: vi.fn(),
}));

// Mock the logger
vi.mock("../../src/utils/globalLogger.js", () => ({
  logger: {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
  },
}));

// User-level agent dirs are resolved via os.homedir() (the same portable
// resolution every other user-path resolver in the SDK uses). Pin it so the
// tests below are deterministic regardless of the machine running them.
vi.mock("os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("os")>();
  return { ...actual, homedir: () => "/home/testuser" };
});

// The session's shell decides the shell-dependent lines of the builtin prompts.
// Resolving it for real would probe the filesystem (Git Bash discovery), which
// is both slow here and machine-dependent — and `fs` is mocked in this file.
const shellKind = vi.hoisted(() => ({
  current: "bash" as "bash" | "powershell" | "none",
}));

vi.mock("../../src/utils/shell/shellToolGate.js", () => ({
  collectShellToolGateInput: () => ({
    platform: "linux" as NodeJS.Platform,
    envValue: undefined,
    hasGitBash: true,
  }),
  resolveShellKind: () => shellKind.current,
}));

// Whether the session pools the core tools into the REPL decides whether the
// builtin prompts name a flat tool or a script call. Resolving it for real reads
// the user settings chain, so pin it per test like the shell above.
const pooledCoreTools = vi.hoisted(() => ({ current: false }));

vi.mock("../../src/services/replAvailability.js", () => ({
  isReplCoreToolsEnabled: () => pooledCoreTools.current,
  isReplEnabled: () => true,
}));

describe("SubagentParser with Built-ins", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pooledCoreTools.current = false;
    delete process.env.WAVE_VISION_MODEL;

    // Setup default builtin subagents dir mock
    vi.mocked(configPaths.getBuiltinSubagentsDir).mockReturnValue(
      "/builtin/subagents",
    );
  });

  describe("loadSubagentConfigurations", () => {
    it("should include built-in subagents in results", async () => {
      const mockFs = await import("fs");

      vi.mocked(mockFs.readdirSync).mockImplementation((dirPath) => {
        if (dirPath === "/builtin/subagents") {
          return ["explore.md"] as unknown as ReturnType<
            typeof import("fs").readdirSync
          >;
        }
        return [] as unknown as ReturnType<typeof import("fs").readdirSync>;
      });

      vi.mocked(mockFs.statSync).mockReturnValue({
        isFile: () => true,
      } as import("fs").Stats);

      vi.mocked(mockFs.readFileSync).mockImplementation((filePath) => {
        if (filePath === path.join("/builtin/subagents", "explore.md")) {
          return `---
description: Built-in codebase exploration agent
tools: [Glob, Grep, Read, Bash]
model: fastModel
---
You are a file search specialist...`;
        }
        return "";
      });

      const configs = await loadSubagentConfigurations("/test/workdir");

      expect(configs).toHaveLength(1);

      const explore = configs.find((c) => c.name === "explore");
      expect(explore).toBeDefined();
      expect(explore?.scope).toBe("builtin");
      expect(explore?.priority).toBe(3);
      expect(explore?.model).toBe("fastModel");
    });

    it("should parse a folded description and a block tools list", async () => {
      // 子代理 frontmatter 的块标量写法以前会解析成字面量 ">-"，描述整段丢光
      // （spec multi-agent/subagent 场景 6）。
      const mockFs = await import("fs");

      vi.mocked(mockFs.readdirSync).mockImplementation((dirPath) => {
        if (dirPath === path.join("/test/workdir", ".wave", "agents")) {
          return ["reviewer.md"] as unknown as ReturnType<
            typeof import("fs").readdirSync
          >;
        }
        return [] as unknown as ReturnType<typeof import("fs").readdirSync>;
      });

      vi.mocked(mockFs.statSync).mockReturnValue({
        isFile: () => true,
      } as import("fs").Stats);

      vi.mocked(mockFs.readFileSync).mockImplementation((filePath) => {
        if (
          filePath ===
          path.join("/test/workdir", ".wave", "agents", "reviewer.md")
        ) {
          return `---
name: reviewer
description: >-
  审查一段 diff。
  只报真正的问题。
tools:
  - Read
  - Grep
---

You are a reviewer.`;
        }
        return "";
      });

      const configs = await loadSubagentConfigurations("/test/workdir");

      expect(configs).toHaveLength(1);
      expect(configs[0].description).toBe("审查一段 diff。 只报真正的问题。");
      expect(configs[0].tools).toEqual(["Read", "Grep"]);
    });

    it("should have built-in subagents with lowest priority", async () => {
      const mockFs = await import("fs");

      vi.mocked(mockFs.readdirSync).mockImplementation((dirPath) => {
        if (dirPath === "/builtin/subagents") {
          return ["explore.md"] as unknown as ReturnType<
            typeof import("fs").readdirSync
          >;
        }
        return [] as unknown as ReturnType<typeof import("fs").readdirSync>;
      });

      vi.mocked(mockFs.statSync).mockReturnValue({
        isFile: () => true,
      } as import("fs").Stats);

      vi.mocked(mockFs.readFileSync).mockImplementation((filePath) => {
        if (filePath === path.join("/builtin/subagents", "explore.md")) {
          return `---
description: Built-in codebase exploration agent
---
test`;
        }
        return "";
      });

      const configs = await loadSubagentConfigurations("/test/workdir");

      const builtin = configs.find((c) => c.scope === "builtin");
      expect(builtin?.priority).toBe(3);
    });

    it("should load built-in vision subagent only when WAVE_VISION_MODEL is set", async () => {
      const mockFs = await import("fs");

      vi.mocked(mockFs.readdirSync).mockImplementation((dirPath) => {
        if (dirPath === "/builtin/subagents") {
          return ["vision.md"] as unknown as ReturnType<
            typeof import("fs").readdirSync
          >;
        }
        return [] as unknown as ReturnType<typeof import("fs").readdirSync>;
      });

      vi.mocked(mockFs.statSync).mockReturnValue({
        isFile: () => true,
      } as import("fs").Stats);

      vi.mocked(mockFs.readFileSync).mockImplementation((filePath) => {
        if (filePath === path.join("/builtin/subagents", "vision.md")) {
          return `---
description: Image recognition specialist
tools: [Read]
model: visionModel
---
You are an image recognition specialist...`;
        }
        return "";
      });

      // Without the env var, the vision subagent is filtered out
      const configsWithoutEnv = await loadSubagentConfigurations(
        "/test/workdir",
        {},
      );
      expect(configsWithoutEnv).toHaveLength(0);

      // With the env var (via the merged env param), it loads with model: visionModel
      const configsWithEnv = await loadSubagentConfigurations("/test/workdir", {
        WAVE_VISION_MODEL: "qwen-vl-max",
      });
      expect(configsWithEnv).toHaveLength(1);
      const vision = configsWithEnv.find((c) => c.name === "vision");
      expect(vision).toBeDefined();
      expect(vision?.scope).toBe("builtin");
      expect(vision?.tools).toEqual(["Read"]);
      expect(vision?.model).toBe("visionModel");
    });

    it("should treat WAVE_VISION_MODEL from process.env as set", async () => {
      const mockFs = await import("fs");

      vi.mocked(mockFs.readdirSync).mockImplementation((dirPath) => {
        if (dirPath === "/builtin/subagents") {
          return ["vision.md"] as unknown as ReturnType<
            typeof import("fs").readdirSync
          >;
        }
        return [] as unknown as ReturnType<typeof import("fs").readdirSync>;
      });

      vi.mocked(mockFs.statSync).mockReturnValue({
        isFile: () => true,
      } as import("fs").Stats);

      vi.mocked(mockFs.readFileSync).mockImplementation((filePath) => {
        if (filePath === path.join("/builtin/subagents", "vision.md")) {
          return `---
description: Image recognition specialist
model: visionModel
---
You are an image recognition specialist...`;
        }
        return "";
      });

      process.env.WAVE_VISION_MODEL = "qwen-vl-max";
      const configs = await loadSubagentConfigurations("/test/workdir");
      expect(configs.find((c) => c.name === "vision")).toBeDefined();
    });

    it("should sort configurations by priority then name", async () => {
      const mockFs = await import("fs");

      vi.mocked(mockFs.readdirSync).mockImplementation((dirPath) => {
        if (dirPath === "/builtin/subagents") {
          return ["z-explore.md", "a-explore.md"] as unknown as ReturnType<
            typeof import("fs").readdirSync
          >;
        }
        return [] as unknown as ReturnType<typeof import("fs").readdirSync>;
      });

      vi.mocked(mockFs.statSync).mockReturnValue({
        isFile: () => true,
      } as import("fs").Stats);

      vi.mocked(mockFs.readFileSync).mockImplementation(() => {
        return `---
description: test agent
---
test`;
      });

      const configs = await loadSubagentConfigurations("/test/workdir");

      expect(configs).toHaveLength(2);
      expect(configs[0].name).toBe("a-explore"); // Alphabetical order for same priority
      expect(configs[1].name).toBe("z-explore");
    });

    it("should handle priority override correctly", async () => {
      const mockFs = await import("fs");

      vi.mocked(mockFs.readdirSync).mockImplementation((dirPath) => {
        if (dirPath === "/builtin/subagents") {
          return ["explore.md"] as unknown as ReturnType<
            typeof import("fs").readdirSync
          >;
        }
        if (dirPath === path.join("/home/testuser", ".wave", "agents")) {
          return ["explore.md"] as unknown as ReturnType<
            typeof import("fs").readdirSync
          >;
        }
        return [] as unknown as ReturnType<typeof import("fs").readdirSync>;
      });

      vi.mocked(mockFs.statSync).mockReturnValue({
        isFile: () => true,
      } as import("fs").Stats);

      vi.mocked(mockFs.readFileSync).mockImplementation((filePath) => {
        if (filePath === path.join("/builtin/subagents", "explore.md")) {
          return `---
description: Built-in agent
---
builtin prompt`;
        }
        if (
          filePath ===
          path.join("/home/testuser", ".wave", "agents", "explore.md")
        ) {
          return `---
name: explore
description: Custom Explore agent
---
Custom system prompt for user override`;
        }
        return "";
      });

      const configs = await loadSubagentConfigurations("/test/workdir");

      // Should find the user config, not the built-in (higher priority)
      const exploreConfig = configs.find((c) => c.name === "explore");
      expect(exploreConfig?.scope).toBe("user"); // User config overrides built-in
      expect(exploreConfig?.priority).toBe(2); // User priority
      expect(exploreConfig?.systemPrompt).toBe(
        "Custom system prompt for user override",
      );
    });

    it("should load subagents from .claude/agents directories", async () => {
      const mockFs = await import("fs");

      vi.mocked(mockFs.readdirSync).mockImplementation((dirPath) => {
        if (dirPath === path.join("/home/testuser", ".claude", "agents")) {
          return ["claude-agent.md"] as unknown as ReturnType<
            typeof import("fs").readdirSync
          >;
        }
        if (dirPath === path.join("/test/workdir", ".claude", "agents")) {
          return ["project-claude-agent.md"] as unknown as ReturnType<
            typeof import("fs").readdirSync
          >;
        }
        return [] as unknown as ReturnType<typeof import("fs").readdirSync>;
      });

      vi.mocked(mockFs.statSync).mockReturnValue({
        isFile: () => true,
      } as import("fs").Stats);

      vi.mocked(mockFs.readFileSync).mockImplementation((filePath) => {
        if (
          filePath ===
          path.join("/home/testuser", ".claude", "agents", "claude-agent.md")
        ) {
          return `---
description: User-level Claude agent
---
Claude agent system prompt`;
        }
        if (
          filePath ===
          path.join(
            "/test/workdir",
            ".claude",
            "agents",
            "project-claude-agent.md",
          )
        ) {
          return `---
description: Project-level Claude agent
---
Project Claude agent system prompt`;
        }
        return "";
      });

      const configs = await loadSubagentConfigurations("/test/workdir");

      const userClaudeAgent = configs.find((c) => c.name === "claude-agent");
      expect(userClaudeAgent).toBeDefined();
      expect(userClaudeAgent?.scope).toBe("user");
      expect(userClaudeAgent?.description).toBe("User-level Claude agent");

      const projectClaudeAgent = configs.find(
        (c) => c.name === "project-claude-agent",
      );
      expect(projectClaudeAgent).toBeDefined();
      expect(projectClaudeAgent?.scope).toBe("project");
      expect(projectClaudeAgent?.description).toBe(
        "Project-level Claude agent",
      );
    });

    it("should let .wave/agents override .claude/agents for same-named agent", async () => {
      const mockFs = await import("fs");

      vi.mocked(mockFs.readdirSync).mockImplementation((dirPath) => {
        if (
          dirPath === path.join("/home/testuser", ".claude", "agents") ||
          dirPath === path.join("/home/testuser", ".wave", "agents")
        ) {
          return ["shared-agent.md"] as unknown as ReturnType<
            typeof import("fs").readdirSync
          >;
        }
        return [] as unknown as ReturnType<typeof import("fs").readdirSync>;
      });

      vi.mocked(mockFs.statSync).mockReturnValue({
        isFile: () => true,
      } as import("fs").Stats);

      vi.mocked(mockFs.readFileSync).mockImplementation((filePath) => {
        if (
          filePath ===
          path.join("/home/testuser", ".claude", "agents", "shared-agent.md")
        ) {
          return `---
name: shared-agent
description: Claude version
---
Claude version prompt`;
        }
        if (
          filePath ===
          path.join("/home/testuser", ".wave", "agents", "shared-agent.md")
        ) {
          return `---
name: shared-agent
description: Wave version
---
Wave version prompt`;
        }
        return "";
      });

      const configs = await loadSubagentConfigurations("/test/workdir");

      const agent = configs.find((c) => c.name === "shared-agent");
      expect(agent).toBeDefined();
      expect(agent?.description).toBe("Wave version");
      expect(agent?.systemPrompt).toBe("Wave version prompt");
    });

    it("should find user-level subagents when HOME is unset (Windows desktop)", async () => {
      // Windows GUI-launched processes (Electron desktop app) have no HOME env
      // var. Regression: user-level agents must resolve via os.homedir() (which
      // falls back to USERPROFILE on Windows), NOT process.env.HOME — otherwise
      // `~/.wave/agents` is treated as a literal relative path and a newly
      // created subagent (written to the real home by the Write tool) is
      // invisible to the Agent tool.
      const originalHome = process.env.HOME;
      delete process.env.HOME;
      try {
        const mockFs = await import("fs");

        vi.mocked(mockFs.readdirSync).mockImplementation((dirPath) => {
          if (dirPath === path.join("/home/testuser", ".wave", "agents")) {
            return ["arch-explorer.md"] as unknown as ReturnType<
              typeof import("fs").readdirSync
            >;
          }
          return [] as unknown as ReturnType<typeof import("fs").readdirSync>;
        });

        vi.mocked(mockFs.statSync).mockReturnValue({
          isFile: () => true,
        } as import("fs").Stats);

        vi.mocked(mockFs.readFileSync).mockImplementation((filePath) => {
          if (
            filePath ===
            path.join("/home/testuser", ".wave", "agents", "arch-explorer.md")
          ) {
            return `---
name: arch-explorer
description: Architecture exploration agent
---
Analyze the project architecture.`;
          }
          return "";
        });

        const configs = await loadSubagentConfigurations("/test/workdir");
        const config = configs.find((c) => c.name === "arch-explorer");
        expect(config).toBeDefined();
        expect(config?.scope).toBe("user");
      } finally {
        if (originalHome === undefined) {
          delete process.env.HOME;
        } else {
          process.env.HOME = originalHome;
        }
      }
    });
  });

  describe("tool blacklist and the AGENTS.md switch", () => {
    // Loads a single project-level agent so the whole frontmatter surface is
    // visible at once (spec `multi-agent/subagent` 故事「定义文件的上下文开关与
    // 工具黑名单」).
    const loadAgent = async (content: string) => {
      const mockFs = await import("fs");

      vi.mocked(mockFs.readdirSync).mockImplementation((dirPath) => {
        if (dirPath === path.join("/test/workdir", ".wave", "agents")) {
          return ["scout.md"] as unknown as ReturnType<
            typeof import("fs").readdirSync
          >;
        }
        return [] as unknown as ReturnType<typeof import("fs").readdirSync>;
      });

      vi.mocked(mockFs.statSync).mockReturnValue({
        isFile: () => true,
      } as import("fs").Stats);

      vi.mocked(mockFs.readFileSync).mockImplementation((filePath) => {
        if (
          filePath === path.join("/test/workdir", ".wave", "agents", "scout.md")
        ) {
          return content;
        }
        return "";
      });

      const configs = await loadSubagentConfigurations("/test/workdir");
      return configs.find((c) => c.name === "scout");
    };

    it("should parse a bracketed disallowedTools list next to tools", async () => {
      const config = await loadAgent(`---
name: scout
description: Scout
tools: [Read, Bash]
disallowedTools: [Bash, Write]
---
Prompt.`);

      expect(config?.tools).toEqual(["Read", "Bash"]);
      expect(config?.disallowedTools).toEqual(["Bash", "Write"]);
    });

    it("should parse a blacklist without a tools whitelist", async () => {
      const config = await loadAgent(`---
name: scout
description: Scout
disallowedTools:
  - Edit
  - Write
---
Prompt.`);

      expect(config?.tools).toBeUndefined();
      expect(config?.disallowedTools).toEqual(["Edit", "Write"]);
    });

    it("should parse omitAgentsMd and Claude Code's omitClaudeMd alias", async () => {
      const own = await loadAgent(`---
name: scout
description: Scout
omitAgentsMd: true
---
Prompt.`);
      expect(own?.omitAgentsMd).toBe(true);

      const alias = await loadAgent(`---
name: scout
description: Scout
omitClaudeMd: true
---
Prompt.`);
      expect(alias?.omitAgentsMd).toBe(true);
    });

    it("should leave both switches unset when the file does not declare them", async () => {
      const config = await loadAgent(`---
name: scout
description: Scout
---
Prompt.`);

      expect(config?.omitAgentsMd).toBeUndefined();
      expect(config?.disallowedTools).toBeUndefined();
    });
  });

  describe("shell-dependent prompt lines", () => {
    // The same file, parsed by two sessions that run different shells: the
    // builtin prompt names whichever shell tool that session registered.
    const loadExplore = async (content: string) => {
      const mockFs = await import("fs");
      const builtinDir = "/builtin/subagents";

      vi.mocked(configPaths.getBuiltinSubagentsDir).mockReturnValue(builtinDir);
      vi.mocked(mockFs.readdirSync).mockImplementation((dirPath) => {
        if (dirPath === builtinDir) {
          return ["explore.md"] as unknown as ReturnType<
            typeof import("fs").readdirSync
          >;
        }
        return [] as unknown as ReturnType<typeof import("fs").readdirSync>;
      });
      vi.mocked(mockFs.statSync).mockReturnValue({
        isFile: () => true,
      } as import("fs").Stats);
      vi.mocked(mockFs.readFileSync).mockImplementation((filePath) => {
        if (filePath === path.join(builtinDir, "explore.md")) {
          return content;
        }
        return "";
      });

      const configs = await loadSubagentConfigurations("/test/workdir");
      return configs.find((c) => c.name === "explore");
    };

    const content = `---
name: explore
description: Explore
---
Search with:
{{WAVE_SHELL_SEARCH_BULLETS}}
- Use Read for a known path
{{WAVE_SHELL_RESTRICTIONS}}`;

    beforeEach(() => {
      shellKind.current = "bash";
    });

    it("resolves the lines for a bash session", async () => {
      const config = await loadExplore(content);

      expect(config?.systemPrompt).toContain("- Use `find` in Bash for");
      expect(config?.systemPrompt).toContain("- Use Bash ONLY for read-only");
      expect(config?.systemPrompt).not.toContain("PowerShell");
    });

    it("resolves the lines for a PowerShell session", async () => {
      shellKind.current = "powershell";
      const config = await loadExplore(content);

      expect(config?.systemPrompt).toContain("- Use Glob for broad file");
      expect(config?.systemPrompt).toContain(
        "- Use PowerShell ONLY for read-only operations (Get-ChildItem",
      );
      expect(config?.systemPrompt).not.toContain("mkdir, touch");
    });

    it("says there is no shell when the session has neither", async () => {
      shellKind.current = "none";
      const config = await loadExplore(content);

      expect(config?.systemPrompt).toContain(
        "- This session has no shell tool",
      );
      expect(config?.systemPrompt).not.toContain("{{WAVE_");
    });
    // Pooled core tools: a flat Read / Grep / Bash call is refused, so the
    // bullets have to name the script form (the session really has no flat tool).
    it("names the script form when the core tools are pooled in the REPL", async () => {
      pooledCoreTools.current = true;
      const config = await loadExplore(content);

      expect(config?.systemPrompt).toContain("are pooled in REPL");
      expect(config?.systemPrompt).toContain(
        "`await tools.Grep({ pattern, path })`",
      );
      expect(config?.systemPrompt).toContain(
        "`await tools.Read({ file_path })`",
      );
      expect(config?.systemPrompt).toContain("- Use Bash ONLY for read-only");
      expect(config?.systemPrompt).not.toContain("- Use `find` in Bash for");
      expect(config?.systemPrompt).not.toContain("{{WAVE_");
    });
  });
});
