import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import React from "react";
import { ReasoningBlockView } from "../../src/components/ReasoningBlockView";
import type { ReasoningBlock } from "../../src/types";

const renderContent = (content: string) => <div className="rc">{content}</div>;

describe("ReasoningBlockView", () => {
  // 网关偶发只给一个 "\n" 作为 reasoning_content（模型报了 reasoning_tokens
  // 却没给真实文本，见 docs/specs/core/stream-content-updates.md「思考块默认
  // 展开、不计时」）。Message.renderBlock 已经在调用这个组件前过滤掉了，这里
  // 是第二道防线：任何忘记做那层判空的调用方，也不会渲染出一个空壳。
  it("renders nothing when content is whitespace-only", () => {
    const block = {
      type: "reasoning",
      content: "\n",
      stage: "end",
      startTime: 1000,
      endTime: 2000,
    } as ReasoningBlock;
    const { container } = render(
      <ReasoningBlockView block={block} renderContent={renderContent} />,
    );

    expect(container.querySelector(".reasoning-block")).not.toBeInTheDocument();
  });

  it("renders nothing when content is an empty string", () => {
    const block = {
      type: "reasoning",
      content: "",
      stage: "streaming",
      startTime: 1000,
    } as ReasoningBlock;
    const { container } = render(
      <ReasoningBlockView block={block} renderContent={renderContent} />,
    );

    expect(container.querySelector(".reasoning-block")).not.toBeInTheDocument();
  });

  // 默认展开是这一块的基线（spec core/stream-content-updates.md「思考块默认
  // 展开、不计时」）：生成中也把正文摆出来，标题只写「思考」——没有秒数、
  // 没有流式尾部。
  it("is expanded by default while streaming, with no counter and no tail", () => {
    const block = {
      type: "reasoning",
      content: "thinking hard",
      stage: "streaming",
      startTime: 1000,
    } as ReasoningBlock;
    const { container } = render(
      <ReasoningBlockView block={block} renderContent={renderContent} />,
    );

    expect(container.querySelector(".reasoning-content")).toHaveTextContent(
      "thinking hard",
    );
    const title = container.querySelector(".reasoning-title") as HTMLElement;
    expect(title).toHaveTextContent("思考");
    expect(title.textContent).not.toMatch(/\d+s|用时/);
    expect(container.querySelector(".reasoning-tail")).not.toBeInTheDocument();

    const header = container.querySelector(".reasoning-header") as HTMLElement;
    expect(header.tagName).not.toBe("BUTTON");
    expect(header).toHaveClass("reasoning-header--static");
    expect(header).not.toHaveAttribute("aria-expanded");
    expect(
      container.querySelector(".reasoning-chevron"),
    ).not.toBeInTheDocument();
  });

  it("does not offer a collapse affordance while streaming", async () => {
    const user = userEvent.setup();
    const block = {
      type: "reasoning",
      content: "streaming thoughts",
      stage: "streaming",
    } as ReasoningBlock;
    const { container } = render(
      <ReasoningBlockView block={block} renderContent={renderContent} />,
    );

    await user.click(
      container.querySelector(".reasoning-header") as HTMLElement,
    );
    expect(container.querySelector(".reasoning-content")).toHaveTextContent(
      "streaming thoughts",
    );
  });

  it("grows the body as more content streams in", () => {
    const first = {
      type: "reasoning",
      content: "step one",
      stage: "streaming",
    } as ReasoningBlock;
    const { container, rerender } = render(
      <ReasoningBlockView block={first} renderContent={renderContent} />,
    );
    expect(container.querySelector(".reasoning-content")).toHaveTextContent(
      "step one",
    );

    const second = {
      type: "reasoning",
      content: "step one, step two",
      stage: "streaming",
    } as ReasoningBlock;
    rerender(
      <ReasoningBlockView block={second} renderContent={renderContent} />,
    );
    expect(container.querySelector(".reasoning-content")).toHaveTextContent(
      "step one, step two",
    );
  });

  it("stays expanded after the block finishes and only then becomes togglable", async () => {
    const user = userEvent.setup();
    const streaming = {
      type: "reasoning",
      content: "live",
      stage: "streaming",
    } as ReasoningBlock;
    const { container, rerender } = render(
      <ReasoningBlockView block={streaming} renderContent={renderContent} />,
    );
    expect(container.querySelector(".reasoning-content")).toBeInTheDocument();

    const ended = {
      type: "reasoning",
      content: "live",
      stage: "end",
      startTime: 1000,
      endTime: 16000,
    } as ReasoningBlock;
    rerender(
      <ReasoningBlockView block={ended} renderContent={renderContent} />,
    );

    // 正文还在，标题仍然不带耗时（「思考 (用时 15s)」已作废）。
    expect(container.querySelector(".reasoning-content")).toHaveTextContent(
      "live",
    );
    const title = container.querySelector(".reasoning-title") as HTMLElement;
    expect(title).toHaveTextContent("思考");
    expect(title.textContent).not.toMatch(/\d+s|用时/);
    const header = container.querySelector(".reasoning-header") as HTMLElement;
    expect(header.tagName).toBe("BUTTON");
    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(container.querySelector(".reasoning-chevron")).toHaveClass(
      "expanded",
    );

    // Togglable now: click collapses to a single title row, click again opens.
    await user.click(header);
    expect(
      container.querySelector(".reasoning-content"),
    ).not.toBeInTheDocument();
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(container.querySelector(".reasoning-chevron")).not.toHaveClass(
      "expanded",
    );
    await user.click(header);
    expect(container.querySelector(".reasoning-content")).toHaveTextContent(
      "live",
    );
  });

  it("starts expanded when mounted already finished (e.g. loaded from history)", () => {
    const block = {
      type: "reasoning",
      content: "past thoughts",
      stage: "end",
      startTime: 1000,
      endTime: 16000,
    } as ReasoningBlock;
    const { container } = render(
      <ReasoningBlockView block={block} renderContent={renderContent} />,
    );

    expect(container.querySelector(".reasoning-content")).toHaveTextContent(
      "past thoughts",
    );
    expect(container.querySelector(".reasoning-tail")).not.toBeInTheDocument();
    expect(container.querySelector(".reasoning-chevron")).toHaveClass(
      "expanded",
    );
  });

  it("keeps a user-collapsed block collapsed when it re-renders as finished", async () => {
    const user = userEvent.setup();
    const ended = {
      type: "reasoning",
      content: "details",
      stage: "end",
    } as ReasoningBlock;
    const { container, rerender } = render(
      <ReasoningBlockView block={ended} renderContent={renderContent} />,
    );

    await user.click(
      container.querySelector(".reasoning-header") as HTMLElement,
    );
    expect(
      container.querySelector(".reasoning-content"),
    ).not.toBeInTheDocument();

    rerender(
      <ReasoningBlockView
        block={{ ...ended, endTime: 1234 } as ReasoningBlock}
        renderContent={renderContent}
      />,
    );
    expect(
      container.querySelector(".reasoning-content"),
    ).not.toBeInTheDocument();
  });

  it("treats a block without stage as finished (legacy transcripts stay togglable)", async () => {
    const user = userEvent.setup();
    const block = {
      type: "reasoning",
      content: "legacy thoughts",
    } as ReasoningBlock;
    const { container } = render(
      <ReasoningBlockView block={block} renderContent={renderContent} />,
    );

    expect(container.querySelector(".reasoning-content")).toHaveTextContent(
      "legacy thoughts",
    );
    const header = container.querySelector(".reasoning-header") as HTMLElement;
    expect(header.tagName).toBe("BUTTON");
    await user.click(header);
    expect(
      container.querySelector(".reasoning-content"),
    ).not.toBeInTheDocument();
  });
});
