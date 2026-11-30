import { describe, it, expect } from "vitest";
import {
  parseCommandArguments,
  substituteCommandParameters,
  parseSlashCommandInput,
  hasParameterPlaceholders,
  getUsedParameterPlaceholders,
  normalizeCommandArgumentNames,
} from "@/utils/commandArgumentParser.js";

describe("Command Argument Parser", () => {
  describe("parseCommandArguments", () => {
    it("should parse simple space-separated arguments", () => {
      expect(parseCommandArguments("arg1 arg2 arg3")).toEqual([
        "arg1",
        "arg2",
        "arg3",
      ]);
    });

    it("should handle quoted arguments with spaces", () => {
      expect(parseCommandArguments('arg1 "arg with spaces" arg3')).toEqual([
        "arg1",
        "arg with spaces",
        "arg3",
      ]);
    });

    it("should handle single quoted arguments", () => {
      expect(parseCommandArguments("arg1 'single quoted' arg3")).toEqual([
        "arg1",
        "single quoted",
        "arg3",
      ]);
    });

    it("should handle escaped quotes within arguments", () => {
      expect(parseCommandArguments('arg1 "escaped \\"quote\\"" arg3')).toEqual([
        "arg1",
        'escaped "quote"',
        "arg3",
      ]);
    });

    it("should handle mixed quote types", () => {
      expect(
        parseCommandArguments("arg1 \"double quotes\" 'single quotes' arg4"),
      ).toEqual(["arg1", "double quotes", "single quotes", "arg4"]);
    });

    it("should handle empty string", () => {
      expect(parseCommandArguments("")).toEqual([]);
    });

    it("should handle whitespace-only string", () => {
      expect(parseCommandArguments("   ")).toEqual([]);
    });

    it("should handle extra whitespace between arguments", () => {
      expect(parseCommandArguments("arg1    arg2   arg3")).toEqual([
        "arg1",
        "arg2",
        "arg3",
      ]);
    });

    it("should handle backslash escapes", () => {
      expect(parseCommandArguments("arg1 path\\\\to\\\\file arg3")).toEqual([
        "arg1",
        "path\\\\to\\\\file",
        "arg3",
      ]);
    });
  });

  describe("substituteCommandParameters", () => {
    it("should substitute $ARGUMENTS with all arguments", () => {
      const content = "Process issue #$ARGUMENTS";
      const args = "123 high-priority";
      expect(substituteCommandParameters(content, args)).toBe(
        "Process issue #123 high-priority",
      );
    });

    it("should substitute positional parameters", () => {
      const content = "Review PR #$1 with priority $2 and assign to $3";
      const args = "456 high alice";
      expect(substituteCommandParameters(content, args)).toBe(
        "Review PR #456 with priority high and assign to alice",
      );
    });

    it("should handle missing positional parameters", () => {
      const content = "Review PR #$1 with priority $2 and assign to $3";
      const args = "456";
      expect(substituteCommandParameters(content, args)).toBe(
        "Review PR #456 with priority  and assign to ",
      );
    });

    it("should handle quoted arguments with spaces", () => {
      const content = "Create commit with message: $1";
      const args = '"Fix bug in user authentication"';
      expect(substituteCommandParameters(content, args)).toBe(
        "Create commit with message: Fix bug in user authentication",
      );
    });

    it("should handle both $ARGUMENTS and positional parameters", () => {
      const content = "Command: $1, All args: [$ARGUMENTS], Second arg: $2";
      const args = "deploy staging --verbose";
      expect(substituteCommandParameters(content, args)).toBe(
        "Command: deploy, All args: [deploy staging --verbose], Second arg: staging",
      );
    });

    it("should handle high-numbered positional parameters correctly", () => {
      const content = "Args: $1 $10 $2";
      const args = "a b c d e f g h i j k";
      expect(substituteCommandParameters(content, args)).toBe("Args: a j b");
    });

    it("should handle no parameters in content by appending arguments", () => {
      const content = "No parameters here";
      const args = "some args";
      expect(substituteCommandParameters(content, args)).toBe(
        "No parameters here some args",
      );
    });

    it("should handle empty content with arguments", () => {
      const content = "";
      const args = "some args";
      expect(substituteCommandParameters(content, args)).toBe("some args");
    });

    it("should handle content with trailing spaces with arguments", () => {
      const content = "Content  ";
      const args = "some args";
      expect(substituteCommandParameters(content, args)).toBe(
        "Content  some args",
      );
    });

    it("should handle content without trailing spaces with arguments", () => {
      const content = "Content";
      const args = "some args";
      expect(substituteCommandParameters(content, args)).toBe(
        "Content some args",
      );
    });

    it("should handle empty arguments with content without placeholders", () => {
      const content = "Content";
      const args = "";
      expect(substituteCommandParameters(content, args)).toBe("Content");
    });

    it("should handle whitespace-only arguments with content without placeholders", () => {
      const content = "Content";
      const args = "   ";
      expect(substituteCommandParameters(content, args)).toBe("Content");
    });

    it("should handle empty arguments", () => {
      const content = "Test $1 and $ARGUMENTS";
      const args = "";
      expect(substituteCommandParameters(content, args)).toBe("Test  and ");
    });

    it("should handle complex real-world example", () => {
      const content = `Fix issue #$1 following our coding standards:

1. Analyze the problem in $2 component
2. Apply fix with priority: $3
3. Test thoroughly

All details: $ARGUMENTS`;

      const args = '123 "user-auth" high-priority';
      expect(substituteCommandParameters(content, args)).toBe(
        `Fix issue #123 following our coding standards:

1. Analyze the problem in user-auth component
2. Apply fix with priority: high-priority
3. Test thoroughly

All details: 123 "user-auth" high-priority`,
      );
    });
  });

  describe("parseSlashCommandInput", () => {
    it("should parse command with arguments", () => {
      expect(parseSlashCommandInput("/fix-issue 123 high-priority")).toEqual({
        command: "fix-issue",
        args: "123 high-priority",
      });
    });

    it("should parse command without arguments", () => {
      expect(parseSlashCommandInput("/clear")).toEqual({
        command: "clear",
        args: "",
      });
    });

    it("should handle extra whitespace", () => {
      expect(parseSlashCommandInput("/fix-issue   123   high  ")).toEqual({
        command: "fix-issue",
        args: "123   high",
      });
    });

    it("should throw error for input without slash", () => {
      expect(() => parseSlashCommandInput("fix-issue 123")).toThrow(
        "Input must start with /",
      );
    });

    it("should handle quoted arguments", () => {
      expect(
        parseSlashCommandInput('/commit "Fix bug in authentication"'),
      ).toEqual({
        command: "commit",
        args: '"Fix bug in authentication"',
      });
    });
  });

  describe("hasParameterPlaceholders", () => {
    it("should detect $ARGUMENTS placeholder", () => {
      expect(hasParameterPlaceholders("Process $ARGUMENTS")).toBe(true);
    });

    it("should detect positional placeholders", () => {
      expect(hasParameterPlaceholders("Review $1 and $2")).toBe(true);
    });

    it("should detect mixed placeholders", () => {
      expect(hasParameterPlaceholders("$1: $ARGUMENTS")).toBe(true);
    });

    it("should return false for content without placeholders", () => {
      expect(hasParameterPlaceholders("No placeholders here")).toBe(false);
    });

    it("should not detect invalid placeholders", () => {
      expect(hasParameterPlaceholders("Invalid $ABC $")).toBe(false);
    });
  });

  describe("getUsedParameterPlaceholders", () => {
    it("should extract all unique placeholders", () => {
      const content = "Test $1 and $2 and $ARGUMENTS and $1 again";
      expect(getUsedParameterPlaceholders(content)).toEqual([
        "$1",
        "$2",
        "$ARGUMENTS",
      ]);
    });

    it("should return empty array for no placeholders", () => {
      expect(getUsedParameterPlaceholders("No placeholders")).toEqual([]);
    });

    it("should handle high-numbered placeholders", () => {
      const content = "Args: $1 $10 $100";
      expect(getUsedParameterPlaceholders(content)).toEqual([
        "$1",
        "$10",
        "$100",
      ]);
    });
  });

  // spec commands/slash-commands.md「命令可以给位置参数起名字」：frontmatter
  // `arguments` 声明名字，正体 `$名字` 按声明顺序取第 1、2… 个参数。
  describe("normalizeCommandArgumentNames", () => {
    it("should take a YAML list in declaration order", () => {
      expect(normalizeCommandArgumentNames(["system", "target_stack"])).toEqual(
        ["system", "target_stack"],
      );
    });

    it("should split a whitespace or comma separated string", () => {
      expect(normalizeCommandArgumentNames("system target_stack")).toEqual([
        "system",
        "target_stack",
      ]);
      expect(normalizeCommandArgumentNames("system, target_stack")).toEqual([
        "system",
        "target_stack",
      ]);
    });

    it("should drop empty, purely numeric and duplicated names", () => {
      // 纯数字名字会和 `$1` 撞车，直接丢掉。
      expect(
        normalizeCommandArgumentNames(["system", "", "  ", "3", "system"]),
      ).toEqual(["system"]);
    });

    it("should ignore entries that are not strings", () => {
      expect(normalizeCommandArgumentNames(["system", 42, null])).toEqual([
        "system",
      ]);
      expect(normalizeCommandArgumentNames({ system: true })).toEqual([]);
      expect(normalizeCommandArgumentNames(undefined)).toEqual([]);
    });

    it("should cap at 64 names", () => {
      const many = Array.from({ length: 70 }, (_, i) => `p${i}`);
      expect(normalizeCommandArgumentNames(many)).toHaveLength(64);
    });
  });

  describe("substituteCommandParameters with named parameters", () => {
    const body = "system=$system stack=$target_stack all=$ARGUMENTS first=$1";

    it("should map names to arguments by declaration order", () => {
      expect(
        substituteCommandParameters(body, "billing legacy-net", [
          "system",
          "target_stack",
        ]),
      ).toBe(
        "system=billing stack=legacy-net all=billing legacy-net first=billing",
      );
    });

    it("should leave an undeclared name as literal text", () => {
      // 没在 `arguments` 里声明的 `$deploy` 是普通文本，不会被替换。
      expect(
        substituteCommandParameters("run $1 then $deploy", "billing", [
          "system",
        ]),
      ).toBe("run billing then $deploy");
    });

    it("should match the longest name first", () => {
      // 名字带标点时 lookahead 挡不住（`$a.b` 里 `$a` 后面的 `.` 不算单词字符），
      // 所以名字按长度倒序替换：先 `a.b`，再 `a`。
      expect(
        substituteCommandParameters("$a.b / $a", "one two", ["a", "a.b"]),
      ).toBe("two / one");
    });

    it("should not touch a name that continues into a word or an index", () => {
      expect(
        substituteCommandParameters("$system[0] $systems $system", "billing", [
          "system",
        ]),
      ).toBe("$system[0] $systems billing");
    });

    it("should keep an escaped \\\$name literal", () => {
      expect(
        substituteCommandParameters("\\$system vs $system", "billing", [
          "system",
        ]),
      ).toBe("$system vs billing");
    });

    it("should substitute an empty string for a missing argument", () => {
      expect(
        substituteCommandParameters("[$system][$target_stack]", "billing", [
          "system",
          "target_stack",
        ]),
      ).toBe("[billing][]");
    });

    it("should keep extra arguments reachable through $ARGUMENTS", () => {
      expect(
        substituteCommandParameters("$system|$ARGUMENTS", "billing extra", [
          "system",
        ]),
      ).toBe("billing|billing extra");
    });

    it("should paste an argument containing $& as data", () => {
      // 替换走函数形式：参数里的 `$&` 是数据，不能被 `String.replace` 展开成匹配串。
      expect(
        substituteCommandParameters("$system $ARGUMENTS", "a$&b", ["system"]),
      ).toBe("a$&b a$&b");
    });

    it("should still append arguments when the body has no placeholder", () => {
      expect(substituteCommandParameters("正文", "billing", ["system"])).toBe(
        "正文 billing",
      );
    });

    it("should report a declared name as a placeholder", () => {
      expect(hasParameterPlaceholders("$system", ["system"])).toBe(true);
      expect(hasParameterPlaceholders("$deploy", ["system"])).toBe(false);
    });
  });
});
