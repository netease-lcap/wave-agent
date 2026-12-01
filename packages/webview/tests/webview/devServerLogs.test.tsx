import { describe, expect, it, vi } from "vitest";
import React from "react";
import { fireEvent, render, screen, userEvent, waitFor } from "./test-utils";
import { DevServerLogs } from "../../src/components/devServers/DevServerLogs";
import type { DevServerLogLine } from "../../src/types";

/**
 * 预览面板底部的日志区（spec desktop/desktop-dev-servers.md 场景 15-18）。
 *
 * 断言分三层：头部只有「关闭日志区」（启停统一走面板头部的服务下拉）、正文档的
 * 颜色/折行/等宽（错误红、警告黄、长行不撑破面板）、以及跟随行为 —— 停在底部时
 * 跟随新行、上翻后不被拽回。跟随那两条是本组件最容易写错的地方（判定时机），
 * 所以放在真实 Chromium 里量 scrollTop / scrollHeight。
 */

const STDOUT: DevServerLogLine["stream"] = "stdout";

function lines(count: number, prefix = "line"): DevServerLogLine[] {
  return Array.from({ length: count }, (_, index) => ({
    line: prefix + " " + index,
    stream: STDOUT,
    timestamp: index,
  }));
}

const renderLogs = (
  over: Partial<React.ComponentProps<typeof DevServerLogs>> = {},
) => {
  const props = {
    server: { id: "web", name: "web", port: 5173 },
    lines: [] as DevServerLogLine[],
    onClose: vi.fn(),
    ...over,
  };
  const view = render(<DevServerLogs {...props} />);
  return { ...props, ...view };
};

const body = () => screen.getByTestId("dev-server-logs-body");

/** 距底部的距离（与组件里那条 8px 判定同义）。 */
const distanceToBottom = (el: HTMLElement) =>
  el.scrollHeight - el.scrollTop - el.clientHeight;

describe("预览面板底部日志区", () => {
  it("头部写「服务名 · localhost:<端口>」，没有端口时只写服务名", () => {
    const view = renderLogs();
    expect(screen.getByTestId("dev-server-logs-title").textContent).toBe(
      "web · localhost:5173",
    );
    view.unmount();

    renderLogs({ server: { id: "api", name: "api" } });
    expect(screen.getByTestId("dev-server-logs-title").textContent).toBe("api");
  });

  it("头部只有「关闭日志区」这一颗按钮（不停服务）", async () => {
    const { onClose } = renderLogs({ lines: lines(3) });

    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0].getAttribute("aria-label")).toBe("关闭日志区");

    await userEvent.click(screen.getByTestId("dev-server-logs-close"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("没有输出时显示「等待输出…」而不是一块空白", () => {
    renderLogs({ lines: [] });
    expect(screen.getByTestId("dev-server-logs-empty").textContent).toBe(
      "等待输出…",
    );
    expect(screen.queryAllByTestId("dev-server-logs-line")).toHaveLength(0);
  });

  it("逐行渲染并按数组顺序，ERROR 标红、WARN 标黄（大小写敏感）", () => {
    renderLogs({
      lines: [
        { line: "server started", stream: "stdout", timestamp: 1 },
        { line: "ERROR: port in use", stream: "stderr", timestamp: 2 },
        { line: "WARN: deprecated flag", stream: "stderr", timestamp: 3 },
        {
          line: "error: lowercase is just text",
          stream: "stdout",
          timestamp: 4,
        },
      ],
    });

    const rendered = screen.getAllByTestId("dev-server-logs-line");
    expect(rendered.map((node) => node.textContent)).toEqual([
      "server started",
      "ERROR: port in use",
      "WARN: deprecated flag",
      "error: lowercase is just text",
    ]);
    expect(rendered.map((node) => node.dataset.stream)).toEqual([
      "stdout",
      "stderr",
      "stderr",
      "stdout",
    ]);

    const colorOf = (index: number) =>
      window.getComputedStyle(rendered[index]).color;
    const parse = (color: string) => color.match(/\d+/g)!.map(Number);

    const [errorR, errorG, errorB] = parse(colorOf(1));
    const [warnR, warnG, warnB] = parse(colorOf(2));

    // 错误行偏红：红通道明显压过绿/蓝，且比正文亮。
    expect(errorR).toBeGreaterThan(errorG);
    expect(errorR).toBeGreaterThan(errorB);
    expect(errorR).toBeGreaterThan(120);
    // 警告行偏黄：红绿都高、蓝低。
    expect(warnR).toBeGreaterThan(150);
    expect(warnG).toBeGreaterThan(120);
    expect(warnB).toBeLessThan(80);
    // 小写 error 不算错误档：与普通行同色（规格原文大小写敏感）。
    expect(colorOf(3)).toBe(colorOf(0));
    // 三档确实互不相同，否则上面几条会在同一个颜色上「碰巧成立」。
    expect(colorOf(1)).not.toBe(colorOf(0));
    expect(colorOf(2)).not.toBe(colorOf(0));
  });

  it("等宽字体 + pre-wrap 折行，长行不横向撑破面板", () => {
    renderLogs({
      lines: [
        {
          line: "https://example.com/" + "a".repeat(400),
          stream: "stderr",
          timestamp: 1,
        },
      ],
    });

    const line = screen.getAllByTestId("dev-server-logs-line")[0];
    const style = window.getComputedStyle(line);
    expect(style.fontFamily).toMatch(/mono/i);
    expect(style.whiteSpace).toBe("pre-wrap");
    expect(style.overflowWrap).toBe("anywhere");
    // 内容真的折行了：行高远大于一行，且容器没有横向溢出。
    expect(line.getBoundingClientRect().height).toBeGreaterThan(18 * 2);
    expect(body().scrollWidth).toBeLessThanOrEqual(body().clientWidth);
  });

  it("默认高度 200px", () => {
    renderLogs();
    expect(
      window.getComputedStyle(screen.getByTestId("dev-server-logs")).height,
    ).toBe("200px");
  });

  it("停在底部时新行自动跟随", async () => {
    const { rerender } = renderLogs({ lines: lines(40) });
    const el = body();

    // 打开即停在底部（应看到最新的几行）。
    await waitFor(() => expect(distanceToBottom(el)).toBeLessThanOrEqual(8));

    rerender(
      <DevServerLogs
        server={{ id: "web", name: "web", port: 5173 }}
        lines={lines(60)}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(distanceToBottom(el)).toBeLessThanOrEqual(8));
  });

  it("用户上翻之后，新行不会把他拽回底部", async () => {
    const { rerender } = renderLogs({ lines: lines(60) });
    const el = body();
    await waitFor(() => expect(distanceToBottom(el)).toBeLessThanOrEqual(8));

    el.scrollTop = 0;
    fireEvent.scroll(el);
    await waitFor(() => expect(el.scrollTop).toBe(0));

    rerender(
      <DevServerLogs
        server={{ id: "web", name: "web", port: 5173 }}
        lines={lines(80)}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() =>
      expect(el.scrollHeight).toBeGreaterThan(el.clientHeight),
    );

    // 内容确实增长了，但视口不动 —— 判定用的是新行进 DOM 之前记下的位置。
    expect(el.scrollTop).toBe(0);
    expect(distanceToBottom(el)).toBeGreaterThan(8);
  });

  it("只渲染最近 1000 行（超出部分丢弃最旧的）", () => {
    renderLogs({ lines: lines(1200) });
    const rendered = screen.getAllByTestId("dev-server-logs-line");
    expect(rendered).toHaveLength(1000);
    expect(rendered[0].textContent).toBe("line 200");
    expect(rendered[rendered.length - 1].textContent).toBe("line 1199");
  });

  it("顶部分隔条可拖拽调高，范围 80px ~ 父容器 60%，拖动时不选中文字", async () => {
    render(
      <div style={{ height: 600 }}>
        <DevServerLogs
          server={{ id: "web", name: "web" }}
          lines={[]}
          onClose={vi.fn()}
        />
      </div>,
    );
    const panel = screen.getByTestId("dev-server-logs");
    const resizer = screen.getByTestId("dev-server-logs-resizer");
    const heightOf = () => window.getComputedStyle(panel).height;

    fireEvent.pointerDown(resizer, { pointerId: 1, button: 0, clientY: 500 });
    // 拖动期间 body 不许选字（松手后不会留下一片蓝色高亮）。
    expect(document.body.style.userSelect).toBe("none");

    // 往上拖 100px ⇒ 200 + 100 = 300（父容器 600 的 60% = 360 还没到顶）。
    fireEvent.pointerMove(window, { clientY: 400 });
    expect(heightOf()).toBe("300px");

    // 继续往上：夹在上限 360。
    fireEvent.pointerMove(window, { clientY: 0 });
    expect(heightOf()).toBe("360px");

    // 往下拖过下限：夹在 80。
    fireEvent.pointerMove(window, { clientY: 2000 });
    expect(heightOf()).toBe("80px");

    fireEvent.pointerUp(window, { pointerId: 1 });
    expect(document.body.style.userSelect).toBe("");
    // 松手后再移动不再改高度。
    fireEvent.pointerMove(window, { clientY: 500 });
    expect(heightOf()).toBe("80px");
  });
});
