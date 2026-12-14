import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import React from "react";
import { Message } from "../../src/components/Message";
import { createMockVscode } from "./test-utils";
import { BASH_TOOL_NAME } from "wave-agent-sdk/constants";
import type { Message as MessageType } from "../../src/types";

// 命令输出首尾的空行是终端回显的残留，不该在 `pre-wrap` 下变成输出区里多出来的
// 空行；但首行缩进是排版语义，必须留住——`trim()` 会把两件事一起做错（连带把
// Windows 换行里的 \r 也带走一半）。剥空行走 `stripBlankEdges`，与错误正文同一条。

function renderBashOutput(result: string) {
  const message = {
    id: "msg-bash-blank-edges-1",
    role: "assistant",
    blocks: [
      {
        type: "tool",
        name: BASH_TOOL_NAME,
        parameters: JSON.stringify({ command: "npm test" }),
        compactParams: "npm test",
        stage: "end",
        success: true,
        result,
      },
    ],
  } as unknown as MessageType;
  const rendered = render(
    <Message message={message} vscode={createMockVscode()} />,
  );
  const output = rendered.container.querySelector(
    ".bash-command-output",
  ) as HTMLElement | null;
  return { ...rendered, output };
}

describe("bash output blank edges", () => {
  it("does not render leading and trailing blank lines as output lines", () => {
    const { output } = renderBashOutput("\nfirst\nsecond\n\n");

    expect(output?.textContent).toBe("first\nsecond");
  });

  it("keeps the indentation of the first output line", () => {
    const { output } = renderBashOutput("    indented first line\nsecond line");

    expect(output?.textContent).toBe("    indented first line\nsecond line");
  });

  it("draws no output area when the result is only blank lines", () => {
    const { output } = renderBashOutput("\n\n");

    expect(output).toBeNull();
  });
});
