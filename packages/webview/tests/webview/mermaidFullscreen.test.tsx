/**
 * Mermaid 图全屏的回归（抽 `ZoomPanViewer` 之前它没有任何测试）。
 *
 * 图片大图与图表全屏现在共用一个查看器（spec `desktop-file-panel.md` 场景 27
 * 要求两处「同一套手势与同一套控件」），这条用例守住图表这一侧：点图仍进全屏、
 * SVG 还在里面、滚轮照样改百分比、ESC 照样关。
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { render, fireEvent, screen, waitFor } from "@testing-library/react";
import React from "react";
import { MermaidRenderer } from "../../src/components/MermaidRenderer";

vi.mock("mermaid", () => ({
  default: {
    initialize: vi.fn(),
    render: vi.fn().mockResolvedValue({
      svg: "<svg data-mermaid-svg></svg>",
      bindFunctions: vi.fn(),
    }),
  },
}));

afterEach(() => {
  document.body.classList.remove("vscode-dark", "vscode-light");
  document.documentElement.removeAttribute("data-theme");
});

describe("Mermaid 图全屏", () => {
  it("点图进全屏查看器，SVG 在里面，滚轮与 ESC 与图片大图同一套", async () => {
    render(<MermaidRenderer content={"graph TD\nA-->B"} />);

    // 渲染是防抖 + 异步的，等 SVG 真落到容器里再点。
    const container = await waitFor(() => {
      const el = document.querySelector(".mermaid-container");
      expect(el?.querySelector("svg")).toBeTruthy();
      return el as HTMLElement;
    });

    fireEvent.click(container);

    const viewer = await screen.findByTestId("zoom-viewer");
    expect(viewer).toHaveAttribute("aria-label", "图表");
    expect(viewer.querySelector(".fullscreen-diagram svg")).toBeTruthy();

    fireEvent.wheel(screen.getByTestId("zoom-viewer-content"), {
      deltaY: -120,
    });
    expect(screen.getByTestId("zoom-viewer-scale")).toHaveTextContent("110%");

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("zoom-viewer")).toBeNull();
  });
});
