import { describe, expect, it } from "vitest";
import type { ToolBlock } from "wave-agent-sdk/types";
import {
  applyFindingsPrompt,
  findingBadge,
  findingLocation,
  parseInlineFindingText,
  readReportedFindings,
  rerunReviewCommand,
  splitFindingSummary,
  squashFindingLabel,
} from "../../src/utils/reportedFindings";

/** 一份 `ReportFindings` 的 `data`，只带要测的那几个字段。 */
const block = (data: unknown): ToolBlock =>
  ({
    type: "tool",
    id: "b1",
    name: "ReportFindings",
    stage: "end",
    data,
  }) as unknown as ToolBlock;

describe("readReportedFindings", () => {
  it("按文件分组，组与组内都保持清单原本的顺序", () => {
    const result = readReportedFindings(
      block({
        count: 3,
        level: "high",
        findings: [
          { file: "a.ts", line: 10, summary: "A1", failure_scenario: "x" },
          { file: "b.ts", summary: "B1", failure_scenario: "y" },
          { file: "a.ts", line: 20, summary: "A2", failure_scenario: "z" },
        ],
      }),
    );
    expect(result.level).toBe("high");
    expect(result.count).toBe(3);
    expect(result.groups.map((group) => group.file)).toEqual(["a.ts", "b.ts"]);
    expect(result.groups[0]?.findings.map((finding) => finding.label)).toEqual([
      "A1",
      "A2",
    ]);
  });

  it("丢弃读不出位置的条目，脏数据不让整条消息渲染成错误", () => {
    const result = readReportedFindings(
      block({
        count: 3,
        findings: [
          { file: "", summary: "没有文件", failure_scenario: "x" },
          { file: "a.ts", failure_scenario: "x" },
          { file: "b.ts", short_summary: "只有压扁标签" },
          "not an object",
          null,
        ],
      }),
    );
    expect(result.count).toBe(1);
    expect(result.groups[0]?.file).toBe("b.ts");
    expect(result.groups[0]?.findings[0]?.summary).toBe("只有压扁标签");
  });

  it("没有 findings 数组时是空清单，并标明「没拿到清单」", () => {
    const result = readReportedFindings(block(undefined));
    expect(result).toMatchObject({
      groups: [],
      count: 0,
      outcomes: { fixed: 0, skipped: 0, noChangeNeeded: 0 },
      structured: false,
    });
    expect(
      readReportedFindings(block({ count: 0, findings: [] })).structured,
    ).toBe(true);
  });

  it("统计 --fix 复报的处理结果，并丢掉不认识的枚举值", () => {
    const result = readReportedFindings(
      block({
        count: 3,
        level: "bogus",
        findings: [
          { file: "a.ts", summary: "A", outcome: "fixed", severity: "blocker" },
          { file: "a.ts", summary: "B", outcome: "skipped" },
          { file: "a.ts", summary: "C", outcome: "no_change_needed" },
        ],
      }),
    );
    expect(result.level).toBeUndefined();
    expect(result.outcomes).toEqual({
      fixed: 1,
      skipped: 1,
      noChangeNeeded: 1,
    });
    expect(result.groups[0]?.findings[0]?.severity).toBeUndefined();
  });

  it("空字符串与「-」的失效场景当作没有", () => {
    const result = readReportedFindings(
      block({
        count: 2,
        findings: [
          { file: "a.ts", summary: "A", failure_scenario: "  " },
          { file: "a.ts", summary: "B", failure_scenario: "-" },
        ],
      }),
    );
    expect(result.groups[0]?.findings.map((f) => f.failureScenario)).toEqual([
      undefined,
      undefined,
    ]);
  });
});

describe("squashFindingLabel", () => {
  it("short_summary 优先于 summary", () => {
    expect(
      squashFindingLabel({ summary: "长陈述", shortSummary: "压扁标签" }),
    ).toBe("压扁标签");
  });

  it("没有 short_summary 时取首句：去掉尾部句读，不截断短句", () => {
    expect(squashFindingLabel({ summary: " 这里有个空指针。" })).toBe(
      "这里有个空指针",
    );
  });

  it("超过 72 字时按词回退并加省略号", () => {
    const words = Array.from({ length: 30 }, (_, index) => "word" + index);
    const label = squashFindingLabel({ summary: words.join(" ") + "." });
    expect(label.endsWith("…")).toBe(true);
    expect(label.length).toBeLessThanOrEqual(73);
    expect(label).not.toContain("word29");
  });
});

describe("findingBadge", () => {
  const base = { file: "a.ts", summary: "A", label: "A" };

  it("处理结果优先于核实结论与严重程度", () => {
    expect(
      findingBadge({ ...base, outcome: "fixed", verdict: "CONFIRMED" }),
    ).toEqual({ label: "已修", tone: "success" });
  });

  it("核实结论优先于严重程度", () => {
    expect(
      findingBadge({ ...base, verdict: "PLAUSIBLE", severity: "important" }),
    ).toEqual({ label: "待确认", tone: "warning" });
  });

  it("三档严重程度各有一枚徽章，类别兜底，都没有就不画", () => {
    expect(findingBadge({ ...base, severity: "important" })).toEqual({
      label: "重要",
      tone: "danger",
    });
    expect(findingBadge({ ...base, severity: "pre_existing" })).toEqual({
      label: "既有问题",
      tone: "warning",
    });
    expect(findingBadge({ ...base, severity: "nit" })).toEqual({
      label: "小问题",
      tone: "muted",
    });
    expect(findingBadge({ ...base, category: "correctness" })).toEqual({
      label: "correctness",
      tone: "muted",
    });
    expect(findingBadge(base)).toBeUndefined();
  });
});

describe("findingLocation", () => {
  it("有行号给 path:line，没有就只有路径", () => {
    expect(
      findingLocation({ file: "a.ts", line: 12, summary: "", label: "" }),
    ).toBe("a.ts:12");
    expect(findingLocation({ file: "a.ts", summary: "", label: "" })).toBe(
      "a.ts",
    );
  });
});

describe("applyFindingsPrompt", () => {
  it("把清单序列化成一条消息：条数 + 每条的 path:line 与失效场景", () => {
    const prompt = applyFindingsPrompt([
      {
        file: "a.ts",
        line: 12,
        summary: "空指针",
        label: "空指针",
        failureScenario: "传 null 时崩溃",
      },
      { file: "b.ts", summary: "泄漏", label: "泄漏" },
    ]);
    expect(prompt).toContain("2 条发现");
    expect(prompt).toContain("`a.ts:12` — 空指针：传 null 时崩溃");
    expect(prompt).toContain("`b.ts` — 泄漏");
  });
});

describe("parseInlineFindingText", () => {
  it("反引号片段切出来，其余按原文，反引号本身不进文本", () => {
    expect(parseInlineFindingText("让 `foo()` 返回 undefined")).toEqual([
      { text: "让 ", code: false },
      { text: "foo()", code: true },
      { text: " 返回 undefined", code: false },
    ]);
  });

  it("没配对的或跨行的反引号原样留着，不当代码片段", () => {
    expect(parseInlineFindingText("半截 `abc 没收")).toEqual([
      { text: "半截 `abc 没收", code: false },
    ]);
  });

  it("连续两个反引号时整段原样输出（作者用它关掉着色）", () => {
    expect(parseInlineFindingText("写 `` 就是不解析 `foo`")).toEqual([
      { text: "写 `` 就是不解析 `foo`", code: false },
    ]);
  });
});

describe("splitFindingSummary", () => {
  it("句末标点加空格后的 Fix: 拆成问题与修复两段，Fix: 归在修复段", () => {
    expect(splitFindingSummary("遇到坏输入会崩。 Fix: 先判空再取值。")).toEqual(
      { problem: "遇到坏输入会崩。", fix: "Fix: 先判空再取值。" },
    );
  });

  it("换行之后的 Fix: 也拆，且换行本身留在各自那段的边界上", () => {
    expect(splitFindingSummary("遇到坏输入会崩\nFix: 先判空再取值。")).toEqual({
      problem: "遇到坏输入会崩",
      fix: "Fix: 先判空再取值。",
    });
  });

  it("句中或反引号片段里的 Fix: 不算分段点", () => {
    expect(splitFindingSummary("日志写的是 Fix: 之后的返回值")).toEqual({
      problem: "日志写的是 Fix: 之后的返回值",
    });
    expect(splitFindingSummary("让 `a。 Fix: b` 这一段不要拆。")).toEqual({
      problem: "让 `a。 Fix: b` 这一段不要拆。",
    });
  });

  it("连着两个反引号时既不着色也不分段", () => {
    expect(splitFindingSummary("照原样显示 `` 和 Fix: 这个词。")).toEqual({
      problem: "照原样显示 `` 和 Fix: 这个词。",
    });
  });

  it("没有 Fix: 时就只有问题段", () => {
    expect(splitFindingSummary("少一个 await")).toEqual({
      problem: "少一个 await",
    });
  });
});

describe("rerunReviewCommand", () => {
  it("带上本次审查的级别；没有级别就跑默认档", () => {
    expect(rerunReviewCommand("max")).toBe("/code-review max");
    expect(rerunReviewCommand(undefined)).toBe("/code-review");
  });
});
