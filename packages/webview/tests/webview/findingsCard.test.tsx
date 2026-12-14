import { describe, it, expect, vi } from "vitest";
import { render, fireEvent, screen } from "@testing-library/react";
import React from "react";
import { Message } from "../../src/components/Message";
import { REPORT_FINDINGS_TOOL_NAME } from "wave-agent-sdk/constants";
import type { Message as MessageType } from "wave-agent-sdk";

/**
 * 对话里的代码审查清单卡（spec ui/findings-card.md）：`ReportFindings` 成功时
 * 整块渲染成一张卡（卡头 + 按文件分组的行），细节点开那一行才出现；卡头两个
 * 动作都只是「发一条消息」。
 */

vi.mock("mermaid", () => ({
  default: {
    initialize: vi.fn(),
    render: vi
      .fn()
      .mockResolvedValue({ svg: "<svg></svg>", bindFunctions: vi.fn() }),
  },
}));

const FINDINGS = [
  {
    file: "packages/a.ts",
    line: 12,
    summary: "这里有个空指针：遇到坏输入会直接崩",
    short_summary: "空指针",
    failure_scenario: "传入 null 时崩溃",
    severity: "important",
  },
  {
    file: "packages/a.ts",
    line: 30,
    summary: "少一个 await",
    short_summary: "少一个 await",
    failure_scenario: "请求被吞掉",
    severity: "nit",
  },
  {
    file: "packages/b.ts",
    summary: "无用的空行",
    short_summary: "无用的空行",
    severity: "pre_existing",
  },
];

interface BlockOptions {
  stage?: "streaming" | "end";
  success?: boolean;
  error?: string;
  data?: unknown;
}

const findingsMessage = ({
  stage = "end",
  success = true,
  error,
  data = { count: FINDINGS.length, level: "high", findings: FINDINGS },
}: BlockOptions = {}): MessageType =>
  ({
    id: "m1",
    role: "assistant",
    content: "",
    blocks: [
      {
        type: "tool",
        id: "b1",
        name: REPORT_FINDINGS_TOOL_NAME,
        stage,
        success,
        error,
        compactParams: "",
        data,
      },
    ],
  }) as unknown as MessageType;

const renderFindings = (options: BlockOptions = {}) => {
  const onSendMessage = vi.fn();
  const onOpenFile = vi.fn();
  render(
    <Message
      message={findingsMessage(options)}
      vscode={
        { postMessage: vi.fn(), getState: vi.fn(), setState: vi.fn() } as never
      }
      workdir="/repo"
      onOpenFile={onOpenFile}
      onSendMessage={onSendMessage}
    />,
  );
  return { onSendMessage, onOpenFile };
};

describe("代码审查清单卡", () => {
  it("成功时整块换成一张卡：卡头给级别与条数，按文件分组，不画工具行", () => {
    renderFindings();
    expect(screen.getByText("代码审查")).toBeTruthy();
    expect(screen.getByText("high · 3 个发现")).toBeTruthy();
    expect(screen.getByText("packages/a.ts")).toBeTruthy();
    expect(screen.getByText("packages/b.ts")).toBeTruthy();
    // 工具行（工具名 + 状态点）让位给卡头。
    expect(screen.queryByText(REPORT_FINDINGS_TOOL_NAME)).toBeNull();
    // 压扁标签在折叠状态就看得见，细节不在。
    expect(screen.getByText("空指针")).toBeTruthy();
    expect(screen.queryByText("传入 null 时崩溃")).toBeNull();
  });

  it("折叠图标是设计系统那颗 chevron，不是文字三角", () => {
    renderFindings();
    const row = screen.getByText("空指针").closest("button") as HTMLElement;
    const chevrons = row.querySelectorAll("svg.finding-row-chevron");
    expect(chevrons).toHaveLength(1);
    expect(row.textContent).not.toContain("▸");
    expect(row.textContent).not.toContain("▾");
    expect(chevrons[0]?.classList.contains("expanded")).toBe(false);
    fireEvent.click(row);
    expect(
      row
        .querySelector("svg.finding-row-chevron")
        ?.classList.contains("expanded"),
    ).toBe(true);
  });

  it("点一行展开全文与失效场景，再点收起", () => {
    renderFindings();
    const row = screen.getByText("空指针").closest("button");
    expect(row?.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(row as HTMLElement);
    expect(row?.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("这里有个空指针：遇到坏输入会直接崩")).toBeTruthy();
    expect(screen.getByText("传入 null 时崩溃")).toBeTruthy();
    fireEvent.click(row as HTMLElement);
    expect(screen.queryByText("传入 null 时崩溃")).toBeNull();
  });

  it("展开细节只做行内代码与 Fix: 分段，不解析块级 markdown", () => {
    renderFindings({
      data: {
        count: 1,
        findings: [
          {
            file: "packages/a.ts",
            line: 3,
            summary: "把 `a.ts:3` 的值判空，**必现**。\nFix: 提前 return。",
            short_summary: "判空",
            failure_scenario: "`null` 传进来会崩",
          },
        ],
      },
    });
    const row = screen.getByText("判空").closest("button") as HTMLElement;
    fireEvent.click(row);
    const detail = row.parentElement as HTMLElement;
    // 反引号片段换成行内代码，反引号本身不再出现在文本里。
    expect(
      Array.from(detail.querySelectorAll("code"), (code) => code.textContent),
    ).toEqual(["a.ts:3", "null"]);
    expect(detail.textContent).not.toContain("`");
    // Fix: 之后自成一段；** 不解析，原样留在文本里。
    expect(screen.getByText(/^Fix: 提前 return。$/)).toBeTruthy();
    expect(screen.getByText(/的值判空/)).toBeTruthy();
    expect(detail.textContent).toContain("**必现**");
  });

  it("没写 Fix: 时换行原样留在同一段里", () => {
    renderFindings({
      data: {
        count: 1,
        findings: [
          {
            file: "packages/a.ts",
            summary: "第一行说问题\n第二行说位置",
            short_summary: "两行",
            failure_scenario: "传入 null\n第二次调用也崩",
          },
        ],
      },
    });
    const row = screen.getByText("两行").closest("button") as HTMLElement;
    fireEvent.click(row);
    const detail = row.parentElement as HTMLElement;
    expect(screen.getByText(/第一行说问题/)).toBeTruthy();
    // 换行不被 JS 侧折叠，显示交给 CSS 的 pre-wrap。
    expect(detail.textContent).toContain("第一行说问题\n第二行说位置");
    expect(detail.textContent).toContain("传入 null\n第二次调用也崩");
  });

  it("点分组标题或展开后的 path:line 都把路径交给 onOpenFile", () => {
    const { onOpenFile } = renderFindings();
    fireEvent.click(screen.getByText("packages/b.ts"));
    // Message 的 openFile 会按会话目录补成绝对路径，再交给宿主的 onOpenFile。
    expect(onOpenFile).toHaveBeenCalledWith(
      "/repo/packages/b.ts",
      undefined,
      undefined,
    );
    fireEvent.click(
      screen.getByText("空指针").closest("button") as HTMLElement,
    );
    fireEvent.click(screen.getByText("packages/a.ts:12"));
    expect(onOpenFile).toHaveBeenCalledWith("/repo/packages/a.ts", 12, 12);
  });

  it("「应用修复」把整份清单发成一条消息，「重新审查」沿用本次级别", () => {
    const { onSendMessage } = renderFindings();
    fireEvent.click(screen.getByText("应用修复"));
    const prompt = onSendMessage.mock.calls[0]?.[0] as string;
    expect(prompt).toContain("3 条发现");
    expect(prompt).toContain("packages/a.ts:12");
    expect(prompt).toContain("这里有个空指针：遇到坏输入会直接崩");
    fireEvent.click(screen.getByText("重新审查"));
    expect(onSendMessage).toHaveBeenLastCalledWith("/code-review high");
  });

  it("一条发现都没有时只给结论，不给「应用修复」", () => {
    renderFindings({ data: { count: 0, level: "low", findings: [] } });
    expect(screen.getByText("没有发现问题")).toBeTruthy();
    expect(screen.queryByText("应用修复")).toBeNull();
    expect(screen.getByText("重新审查")).toBeTruthy();
  });

  it("--fix 复报时卡头换成处理结果，并且不再给「应用修复」", () => {
    renderFindings({
      data: {
        count: 2,
        findings: [
          { ...FINDINGS[0], outcome: "fixed" },
          { ...FINDINGS[1], outcome: "skipped" },
        ],
      },
    });
    expect(screen.getByText("1 处已修 · 1 处跳过")).toBeTruthy();
    expect(screen.getByText("已修")).toBeTruthy();
    expect(screen.getByText("跳过")).toBeTruthy();
    expect(screen.queryByText("应用修复")).toBeNull();
  });

  it("data 里根本没有清单时退回工具行，不画一张「没有发现问题」的空卡", () => {
    renderFindings({ data: null });
    expect(screen.getByText(REPORT_FINDINGS_TOOL_NAME)).toBeTruthy();
    expect(screen.queryByText("没有发现问题")).toBeNull();
    expect(screen.queryByText("代码审查")).toBeNull();
  });

  it("还在跑或失败时退回普通工具行，不画卡", () => {
    renderFindings({ stage: "streaming" });
    expect(screen.getByText(REPORT_FINDINGS_TOOL_NAME)).toBeTruthy();
    expect(screen.queryByText("代码审查")).toBeNull();
  });

  it("失败时保留工具行与错误内容，不画卡", () => {
    render(
      <Message
        message={findingsMessage({ success: false, error: "boom" })}
        vscode={
          {
            postMessage: vi.fn(),
            getState: vi.fn(),
            setState: vi.fn(),
          } as never
        }
        workdir="/repo"
      />,
    );
    expect(screen.getByText(REPORT_FINDINGS_TOOL_NAME)).toBeTruthy();
    expect(screen.getByText("boom")).toBeTruthy();
    expect(screen.queryByText("代码审查")).toBeNull();
  });

  it("宿主没有发消息入口时两个动作都不渲染", () => {
    render(
      <Message
        message={findingsMessage()}
        vscode={
          {
            postMessage: vi.fn(),
            getState: vi.fn(),
            setState: vi.fn(),
          } as never
        }
        workdir="/repo"
      />,
    );
    expect(screen.getByText("代码审查")).toBeTruthy();
    expect(screen.queryByText("应用修复")).toBeNull();
    expect(screen.queryByText("重新审查")).toBeNull();
  });
});
