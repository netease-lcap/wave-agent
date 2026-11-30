import { describe, it, expect, afterEach, vi } from "vitest";
import {
  parseFrontmatter,
  parseMarkdownFile,
  parseBashCommands,
  replaceBashCommandsWithOutput,
  truncateOutput,
  executeBashCommands,
  BashCommandPermissionError,
  type BashCommandResult,
} from "../../src/utils/markdownParser.js";
import {
  writeFileSync,
  unlinkSync,
  readFileSync,
  existsSync,
  rmSync,
} from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  SKILL_BASH_MAX_OUTPUT_BYTES,
  PREVIEW_SIZE_BYTES,
} from "../../src/constants/toolLimits.js";

describe("markdownParser", () => {
  describe("parseFrontmatter", () => {
    it("should parse simple frontmatter", () => {
      const content = "---\ntitle: Test\n---\nBody content";
      const result = parseFrontmatter(content);
      expect(result.frontmatter).toEqual({ title: "Test" });
      expect(result.content).toBe("Body content");
    });

    it("should parse frontmatter with lists", () => {
      const content = "---\nallowed-tools:\n  - tool1\n  - tool2\n---\nBody";
      const result = parseFrontmatter(content);
      expect(result.frontmatter).toEqual({
        "allowed-tools": ["tool1", "tool2"],
      });
    });

    it("should handle quoted values in frontmatter", () => {
      const content =
        "---\ntitle: 'Single Quoted'\ndescription: \"Double Quoted\"\n---\nBody";
      const result = parseFrontmatter(content);
      expect(result.frontmatter).toEqual({
        title: "Single Quoted",
        description: "Double Quoted",
      });
    });

    it("should handle list items with quotes", () => {
      const content = "---\nitems:\n  - 'item1'\n  - \"item2\"\n---\nBody";
      const result = parseFrontmatter(content);
      expect(result.frontmatter).toEqual({
        items: ["item1", "item2"],
      });
    });

    it("should return content as-is if no frontmatter", () => {
      const content = "Just content";
      const result = parseFrontmatter(content);
      expect(result.frontmatter).toBeUndefined();
      expect(result.content).toBe(content);
    });

    it("should handle empty lines and comments in frontmatter", () => {
      const content = "---\ntitle: Test\n\n# Comment\nkey: value\n---\nBody";
      const result = parseFrontmatter(content);
      expect(result.frontmatter).toEqual({ title: "Test", key: "value" });
    });

    it("should handle CRLF line endings", () => {
      const content = "---\r\ntitle: Test\r\n---\r\nBody content";
      const result = parseFrontmatter(content);
      expect(result.frontmatter).toEqual({ title: "Test" });
      expect(result.content).toBe("Body content");
    });

    it("should parse a block scalar instead of returning its indicator", () => {
      // 自定义命令的 description 常见 `>-` 折叠写法；以前会解析成字面量 ">-"，
      // 命令选择器里显示的就是 ">-"（spec ui/slash-commands 场景 3）。
      const content = [
        "---",
        "description: >-",
        "  第一行描述",
        "  第二行描述",
        "",
        "  第三行描述",
        "allowed-tools:",
        "  - tool1",
        "  - tool2",
        "---",
        "Body",
      ].join("\n");

      const result = parseFrontmatter(content);

      expect(result.frontmatter).toEqual({
        description: "第一行描述 第二行描述\n第三行描述",
        "allowed-tools": ["tool1", "tool2"],
      });
      expect(result.content).toBe("Body");
    });
  });

  describe("parseMarkdownFile", () => {
    it("should read argument-hint into the command config", () => {
      // spec ui/slash-commands.md「命令的作者能给出参数提示」：键名照 CC 的
      // `argument-hint`，值原样保留（括号、尖括号都是作者写的），只去首尾空白。
      const filePath = join(tmpdir(), `test-arg-hint-${Date.now()}.md`);
      const content = '---\nargument-hint: "  [环境] [分支]  "\n---\nContent';
      writeFileSync(filePath, content);

      try {
        const result = parseMarkdownFile(filePath);
        expect(result.config?.argumentHint).toBe("[环境] [分支]");
      } finally {
        unlinkSync(filePath);
      }
    });

    it("should leave argumentHint unset when the frontmatter omits or blanks it", () => {
      const filePath = join(tmpdir(), `test-arg-hint-empty-${Date.now()}.md`);
      writeFileSync(filePath, '---\nargument-hint: "   "\n---\nContent');

      try {
        expect(
          parseMarkdownFile(filePath).config?.argumentHint,
        ).toBeUndefined();
      } finally {
        unlinkSync(filePath);
      }
    });

    it("should read `arguments` into the command config", () => {
      // spec commands/slash-commands.md「命令可以给位置参数起名字」：`arguments`
      // 声明位置参数的名字，写成 YAML 列表或空格/逗号分隔的字符串都认。
      const asList = join(tmpdir(), `test-args-list-${Date.now()}.md`);
      const asString = join(tmpdir(), `test-args-string-${Date.now()}.md`);
      writeFileSync(
        asList,
        "---\ndescription: d\narguments:\n  - system\n  - target_stack\n---\nContent",
      );
      writeFileSync(
        asString,
        "---\ndescription: d\narguments: system, target_stack\n---\nContent",
      );

      try {
        expect(parseMarkdownFile(asList).config?.arguments).toEqual([
          "system",
          "target_stack",
        ]);
        expect(parseMarkdownFile(asString).config?.arguments).toEqual([
          "system",
          "target_stack",
        ]);
      } finally {
        unlinkSync(asList);
        unlinkSync(asString);
      }
    });

    it("should leave arguments unset when the frontmatter omits it", () => {
      const filePath = join(tmpdir(), `test-args-empty-${Date.now()}.md`);
      writeFileSync(filePath, "---\ndescription: d\n---\nContent");

      try {
        expect(parseMarkdownFile(filePath).config?.arguments).toBeUndefined();
      } finally {
        unlinkSync(filePath);
      }
    });

    it("should read and parse a markdown file", () => {
      const filePath = join(tmpdir(), `test-${Date.now()}.md`);
      const content =
        "---\ndescription: Test Description\nmodel: gpt-4\nallowed-tools: t1, t2\n---\n# Title\nContent";
      writeFileSync(filePath, content);

      try {
        const result = parseMarkdownFile(filePath);
        expect(result.content).toBe("# Title\nContent");
        expect(result.config).toEqual({
          description: "Test Description",
          model: "gpt-4",
          allowedTools: ["t1", "t2"],
        });
      } finally {
        unlinkSync(filePath);
      }
    });

    it("should handle allowed-tools as a list", () => {
      const filePath = join(tmpdir(), `test-list-${Date.now()}.md`);
      const content = "---\nallowed-tools:\n  - t1\n  - t2\n---\nContent";
      writeFileSync(filePath, content);

      try {
        const result = parseMarkdownFile(filePath);
        expect(result.config?.allowedTools).toEqual(["t1", "t2"]);
      } finally {
        unlinkSync(filePath);
      }
    });

    it("should read a folded description into the command config", () => {
      const filePath = join(tmpdir(), `test-folded-${Date.now()}.md`);
      const content = [
        "---",
        "description: >-",
        "  审查一段 diff。",
        "  只报真正的问题。",
        "---",
        "Content",
      ].join("\n");
      writeFileSync(filePath, content);

      try {
        const result = parseMarkdownFile(filePath);
        expect(result.config?.description).toBe(
          "审查一段 diff。 只报真正的问题。",
        );
      } finally {
        unlinkSync(filePath);
      }
    });

    it("should throw error if file cannot be read", () => {
      expect(() => parseMarkdownFile("/non/existent/file.md")).toThrow(
        "Failed to parse markdown file",
      );
    });
  });

  describe("Bash Commands", () => {
    it("should parse inline bash commands", () => {
      const content = "Run this: !`ls -la` and then !`pwd`";
      const result = parseBashCommands(content);
      expect(result.commands).toEqual(["ls -la", "pwd"]);
    });

    it("should parse block bash commands", () => {
      const content = "Run this:\n```!\necho hello\n```\nDone";
      const result = parseBashCommands(content);
      expect(result.commands).toEqual(["echo hello"]);
    });

    it("should parse mixed block and inline commands", () => {
      const content =
        "Inline: !`echo foo`\n\n```!\necho bar\n```\nAnd: !`echo baz`";
      const result = parseBashCommands(content);
      expect(result.commands).toEqual(["echo bar", "echo foo", "echo baz"]);
    });

    it("should skip empty commands", () => {
      const content = "Empty: !`` and ```!\n\n```";
      const result = parseBashCommands(content);
      expect(result.commands).toEqual([]);
    });

    it("should skip whitespace-only commands", () => {
      const content = "Whitespace: !`   ` and ```!\n  \n```";
      const result = parseBashCommands(content);
      expect(result.commands).toEqual([]);
    });

    // Prose that ends a word or code span with `!` immediately before another
    // code span is not an injected command (Claude Code's INLINE_PATTERN has
    // the same whitespace lookbehind). Parsing it as one is not harmless: a
    // denied injected command aborts the whole skill, so a document that lists
    // error codes would stop working. First hit in the wild: the market
    // `document-skills/xlsx` skill, whose `#REF!`/`#DIV/0!` table broke.
    it("should not treat a code span after a word as an injected command", () => {
      const content = [
        "Common errors:",
        "- `#REF!`: Invalid cell references",
        "- `#DIV/0!`: Division by zero",
        "- `#VALUE!`: Wrong data type in formula",
      ].join("\n");
      const result = parseBashCommands(content);
      expect(result.commands).toEqual([]);
      expect(replaceBashCommandsWithOutput(content, [])).toBe(content);
    });

    it("should not treat a neighbouring code span as an injected command", () => {
      const result = parseBashCommands("Adjacent: `foo`!`bar` and `$!`");
      expect(result.commands).toEqual([]);
    });

    it("should parse inline commands at start of line", () => {
      const result = parseBashCommands("!`git status`\nand\n  !`git diff`");
      expect(result.commands).toEqual(["git status", "git diff"]);
    });

    it("should return original content without modification", () => {
      const content = "Run this: !`ls -la`";
      const result = parseBashCommands(content);
      expect(result.processedContent).toBe(content);
    });

    it("should replace inline bash commands with output", () => {
      const content = "Result: !`ls` and !`pwd`";
      const results: BashCommandResult[] = [
        { command: "ls", output: "file1.txt", exitCode: 0 },
        { command: "pwd", output: "/home", exitCode: 0 },
      ];
      const processed = replaceBashCommandsWithOutput(content, results);
      expect(processed).toBe("Result: file1.txt and /home");
    });

    it("should replace block bash commands with output", () => {
      const content = "Result:\n```!\nls\n```\nDone";
      const results: BashCommandResult[] = [
        { command: "ls", output: "file1.txt", exitCode: 0 },
      ];
      const processed = replaceBashCommandsWithOutput(content, results);
      expect(processed).toBe("Result:\nfile1.txt\nDone");
    });

    it("should replace mixed block and inline commands in order", () => {
      const content = "A: !`cmd1`\n\n```!\ncmd2\n```\nB: !`cmd3`";
      const results: BashCommandResult[] = [
        { command: "cmd2", output: "out2", exitCode: 0 },
        { command: "cmd1", output: "out1", exitCode: 0 },
        { command: "cmd3", output: "out3", exitCode: 0 },
      ];
      const processed = replaceBashCommandsWithOutput(content, results);
      expect(processed).toBe("A: out1\n\nout2\nB: out3");
    });

    it("should leave placeholders if no results available", () => {
      const content = "Result: !`ls`";
      const results: BashCommandResult[] = [];
      const processed = replaceBashCommandsWithOutput(content, results);
      expect(processed).toBe("Result: ");
    });

    it("should safely replace output containing $$ and $& without corruption", () => {
      const content = "Result: !`echo test`";
      const results: BashCommandResult[] = [
        { command: "echo test", output: "price: $$50, match: $&", exitCode: 0 },
      ];
      const processed = replaceBashCommandsWithOutput(content, results);
      expect(processed).toBe("Result: price: $$50, match: $&");
    });

    it("should safely replace output containing $' without corruption", () => {
      const content = "Result: !`echo test`";
      const results: BashCommandResult[] = [
        { command: "echo test", output: "it's $'special'", exitCode: 0 },
      ];
      const processed = replaceBashCommandsWithOutput(content, results);
      expect(processed).toBe("Result: it's $'special'");
    });
  });

  describe("truncateOutput", () => {
    const tempDir = join(tmpdir(), "wave-skill-bash");

    afterEach(() => {
      // Clean up temp files
      if (existsSync(tempDir)) {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("should return output unchanged when within limit", () => {
      const output = "short output";
      const result = truncateOutput(output);
      expect(result).toBe("short output");
    });

    it("should truncate and save to file when output exceeds limit", () => {
      const output = "x".repeat(SKILL_BASH_MAX_OUTPUT_BYTES + 100);
      const result = truncateOutput(output);

      expect(result.length).toBeLessThan(output.length);
      expect(result).toContain("[Output truncated");
      expect(result).toContain("Full output saved to:");
      expect(result).toContain(`(${output.length} chars)`);

      // Extract file path and verify content
      const pathMatch = result.match(/saved to: (.+)\]/);
      expect(pathMatch).not.toBeNull();
      const filePath = pathMatch![1];
      expect(existsSync(filePath)).toBe(true);
      expect(readFileSync(filePath, "utf-8")).toBe(output);
    });

    it("should include preview of truncated output", () => {
      const output = "x".repeat(SKILL_BASH_MAX_OUTPUT_BYTES + 100);
      const result = truncateOutput(output);

      expect(result).toContain(
        "x".repeat(Math.min(PREVIEW_SIZE_BYTES, output.length)),
      );
      expect(result).toContain("[Output truncated");
    });
  });

  describe("executeBashCommands", () => {
    it("should execute commands and capture stdout", async () => {
      const results = await executeBashCommands(["echo hello"], process.cwd());
      expect(results).toHaveLength(1);
      expect(results[0].command).toBe("echo hello");
      expect(results[0].output).toBe("hello");
      expect(results[0].exitCode).toBe(0);
    });

    it("should capture stderr and stdout together", async () => {
      const results = await executeBashCommands(
        ["echo stdout; echo stderr >&2"],
        process.cwd(),
      );
      expect(results[0].output).toContain("stdout");
      expect(results[0].output).toContain("stderr");
    });

    it("should capture error output from failed commands", async () => {
      const results = await executeBashCommands(["exit 1"], process.cwd());
      expect(results).toHaveLength(1);
      expect(results[0].exitCode).toBe(1);
    });

    it("should capture error output for nonexistent commands", async () => {
      const results = await executeBashCommands(
        ["nonexistent_command_xyz"],
        process.cwd(),
      );
      expect(results).toHaveLength(1);
      expect(results[0].exitCode).not.toBe(0);
    });

    it("should execute multiple commands in order", async () => {
      const results = await executeBashCommands(
        ["echo one", "echo two"],
        process.cwd(),
      );
      expect(results).toHaveLength(2);
      expect(results[0].output).toBe("one");
      expect(results[1].output).toBe("two");
    });

    it.runIf(process.platform === "win32")(
      "runs bash-only syntax via Git Bash on Windows",
      async () => {
        // Regression: skill templates use bash syntax (2>/dev/null, ||).
        // Under cmd.exe `/dev/null` fails with a localized path-not-found
        // error (and `true` is not a command); the command must run through
        // Git Bash instead, where `true 2>/dev/null` succeeds silently.
        const results = await executeBashCommands(
          ["true 2>/dev/null || echo fallback"],
          process.cwd(),
        );
        expect(results).toHaveLength(1);
        expect(results[0].exitCode).toBe(0);
        expect(results[0].output).toBe("");
      },
    );
  });

  // spec `ecosystem/agent-skills` / 注入命令执行前的权限校验
  describe("executeBashCommands permission gate", () => {
    it("runs the command and passes the workdir when the gate allows it", async () => {
      const check = vi.fn().mockResolvedValue({ behavior: "allow" });
      const results = await executeBashCommands(
        ["echo allowed"],
        process.cwd(),
        undefined,
        { check },
      );

      expect(check).toHaveBeenCalledWith("echo allowed", process.cwd());
      expect(results[0].output).toBe("allowed");
    });

    it("aborts with the Claude Code error text when the gate denies", async () => {
      const check = vi
        .fn()
        .mockResolvedValue({ behavior: "deny", message: "blocked by rule" });

      await expect(
        executeBashCommands(["echo nope"], process.cwd(), undefined, {
          check,
        }),
      ).rejects.toThrow(
        'Shell command permission check failed for pattern "echo nope": blocked by rule',
      );

      const error = await executeBashCommands(
        ["echo nope"],
        process.cwd(),
        undefined,
        { check },
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(BashCommandPermissionError);
      expect((error as BashCommandPermissionError).command).toBe("echo nope");
    });

    it("falls back to a default reason when the gate gives none", async () => {
      await expect(
        executeBashCommands(["echo nope"], process.cwd(), undefined, {
          check: async () => ({ behavior: "deny" }),
        }),
      ).rejects.toThrow(
        'Shell command permission check failed for pattern "echo nope": Permission denied',
      );
    });

    it("stops at the first denied command without judging later ones", async () => {
      const judged: string[] = [];
      const check = vi.fn().mockImplementation(async (command: string) => {
        judged.push(command);
        return command === "echo bad"
          ? { behavior: "deny" }
          : { behavior: "allow" };
      });

      await expect(
        executeBashCommands(
          ["echo ok", "echo bad", "echo never"],
          process.cwd(),
          undefined,
          { check },
        ),
      ).rejects.toThrow(
        'Shell command permission check failed for pattern "echo bad"',
      );

      expect(judged).toEqual(["echo ok", "echo bad"]);
    });

    it("leaves execution ungated when no gate is supplied", async () => {
      const results = await executeBashCommands(
        ["echo ungated"],
        process.cwd(),
      );
      expect(results[0].output).toBe("ungated");
    });
  });

  describe("performance gate", () => {
    it("should skip parsing when content has no bash patterns", () => {
      const content = "This is just regular markdown content with no commands.";
      const result = parseBashCommands(content);
      expect(result.commands).toEqual([]);
      expect(result.processedContent).toBe(content);
    });

    it("should detect inline pattern and parse", () => {
      const content = "Some text !`echo hi` more text";
      const result = parseBashCommands(content);
      expect(result.commands).toEqual(["echo hi"]);
    });

    it("should detect block pattern and parse", () => {
      const content = "Some text\n```!\necho hi\n```\nmore text";
      const result = parseBashCommands(content);
      expect(result.commands).toEqual(["echo hi"]);
    });
  });

  // Which shell runs an injected command is the session's own (P5: no
  // `cmd.exe` downgrade). Both branches are asserted with a fake
  // `child_process` so the argv shape is visible without spawning anything, and
  // the "no shell" case — a machine with neither Git Bash nor PowerShell — is
  // asserted as the actionable error it throws.
  describe("executeBashCommands shell routing", () => {
    type Recorded = {
      file: string;
      args: string[];
      options: { cwd?: string; timeout?: number; windowsHide?: boolean };
    };

    /**
     * Re-import markdownParser with a fake child_process that records argv.
     *
     * The code under test runs its command through `execFileAsyncHidden`
     * (utils/execFileHidden.ts), which calls `execFile(file, args, options,
     * callback)` itself one tick later — so the fake is callback-shaped and
     * answers through the callback. `windowsHide` still reaches `options`, and
     * the spread-then-force in the wrapper is what puts it there, which is what
     * the assertions below pin. Both module spellings are faked because the
     * wrapper imports `node:child_process` while the test names
     * `child_process`.
     */
    const loadWithFakeExec = async (sessionShell: unknown) => {
      const recorded: Recorded[] = [];
      vi.resetModules();
      vi.doMock("../../src/utils/shell/shellToolGate.js", () => ({
        resolveSessionShell: () => sessionShell,
      }));
      const execFileFake = () => ({
        execFile: (
          file: string,
          args: string[],
          options: Recorded["options"],
          callback: (error: null, stdout: string, stderr: string) => void,
        ) => {
          recorded.push({ file, args, options });
          callback(null, "ok", "");
          return {};
        },
      });
      vi.doMock("child_process", execFileFake);
      vi.doMock("node:child_process", execFileFake);
      const { executeBashCommands: execute } = await import(
        "../../src/utils/markdownParser.js"
      );
      return { recorded, execute };
    };

    afterEach(() => {
      vi.doUnmock("../../src/utils/shell/shellToolGate.js");
      vi.doUnmock("child_process");
      vi.doUnmock("node:child_process");
      vi.resetModules();
    });

    it("runs the command through the bash binary with -c", async () => {
      const { recorded, execute } = await loadWithFakeExec({
        kind: "bash",
        shellPath: "/usr/bin/bash",
      });

      const results = await execute(["gh pr view 2>/dev/null"], "/work");

      expect(results[0]!.output).toBe("ok");
      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.file).toBe("/usr/bin/bash");
      expect(recorded[0]!.args).toEqual(["-c", "gh pr view 2>/dev/null"]);
      expect(recorded[0]!.options).toMatchObject({
        cwd: "/work",
        windowsHide: true,
      });
    });

    it("runs the command through PowerShell with the one-shot argv, unrewritten", async () => {
      const { recorded, execute } = await loadWithFakeExec({
        kind: "powershell",
        shellPath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
      });

      // A Windows path, deliberately: only the bash branch rewrites paths.
      await execute(["Get-ChildItem C:\\temp"], "/work");

      expect(recorded[0]!.file).toBe(
        "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
      );
      expect(recorded[0]!.args).toEqual([
        "-NoProfile",
        "-NonInteractive",
        "-NoLogo",
        "-Command",
        "Get-ChildItem C:\\temp",
      ]);
    });

    it("refuses to run when the session has no shell", async () => {
      const { recorded, execute } = await loadWithFakeExec({
        problem:
          "No shell is available to run this command: Git Bash was not found and the PowerShell tool is off.",
      });

      await expect(execute(["echo hi"], "/work")).rejects.toThrow(
        "No shell is available",
      );
      expect(recorded).toHaveLength(0);
    });
  });
});
