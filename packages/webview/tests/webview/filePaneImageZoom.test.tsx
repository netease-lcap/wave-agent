/**
 * 文件面板里的图片大图（spec `desktop-file-panel.md` 场景 27）。
 *
 * 内联态按面板宽等比缩放，放大走「点图片」这唯一入口：查看器与 Mermaid 图全屏
 * 是同一套手势与控件（滚轮 10%/格、拖拽平移、「重置」、ESC 关闭）。这里断言的是
 * 用户看得见的那几件事——查看器开合、百分比读数、变换真的落到图上、以及换文件
 * 时不会留着一张属于上一个文件的 overlay。
 */

import { describe, it, expect } from "vitest";
import { render, fireEvent, screen, waitFor } from "@testing-library/react";
import React from "react";
import { SingleFilePane } from "./filePaneHarness";
import type { FileViewState } from "../../src/types";

/** 查看器只把 src 原样塞进 <img>，不解码也不测量，所以假 data URL 就够。 */
const IMAGE_A = "data:image/png;base64,AAAA";
const IMAGE_B = "data:image/png;base64,BBBB";

function makeImageFile(path = "/work/a/pic.png", src = IMAGE_A): FileViewState {
  return { path, host: "local", imageBase64: src };
}

function renderPane(fileView: FileViewState = makeImageFile()) {
  const result = render(<SingleFilePane fileView={fileView} width={420} />);
  const rerenderWith = (next: FileViewState) =>
    result.rerender(<SingleFilePane fileView={next} width={420} />);
  return { ...result, rerenderWith };
}

const inlineImage = () => document.querySelector(".file-pane-image")!;
const stage = () =>
  screen.getByTestId("zoom-viewer-content").firstElementChild as HTMLElement;

/** 打开大图（点内联图片），返回查看器的内容区。 */
function openViewer() {
  fireEvent.click(inlineImage());
  return screen.getByTestId("zoom-viewer-content");
}

describe("文件面板图片大图（场景 27）", () => {
  it("内联图片给放大光标，点开是覆盖窗口的图片查看器", () => {
    renderPane();
    expect(getComputedStyle(inlineImage()).cursor).toBe("zoom-in");
    expect(screen.queryByTestId("zoom-viewer")).toBeNull();

    openViewer();

    const viewer = screen.getByTestId("zoom-viewer");
    expect(viewer).toHaveAttribute("role", "dialog");
    expect(viewer).toHaveAttribute("aria-label", "图片");
    expect(screen.getByTestId("zoom-viewer-image")).toHaveAttribute(
      "src",
      IMAGE_A,
    );
    // 打开即 100%：缩放与位移都不带进来。
    expect(screen.getByTestId("zoom-viewer-scale")).toHaveTextContent("100%");
    expect(
      screen.getByText("滚轮缩放 | 拖拽移动 | ESC关闭"),
    ).toBeInTheDocument();
    // 真的铺满窗口、真的在最上层（真 Chromium 才有布局可量）。
    const style = getComputedStyle(viewer);
    expect(style.position).toBe("fixed");
    expect(Number(style.zIndex)).toBeGreaterThan(1000);
    expect(viewer.getBoundingClientRect().width).toBeGreaterThan(
      window.innerWidth * 0.95,
    );
    expect(viewer.getBoundingClientRect().height).toBeGreaterThan(
      window.innerHeight * 0.95,
    );
  });

  it("滚轮每格 10%，放大到 500%、缩小到 10% 就停住", () => {
    renderPane();
    const content = openViewer();
    const scaleText = () => screen.getByTestId("zoom-viewer-scale").textContent;

    fireEvent.wheel(content, { deltaY: 120 });
    expect(scaleText()).toBe("90%");
    expect(stage().style.transform).toContain("scale(0.9)");

    // 上限：多滚十几格仍停在 500%。
    for (let i = 0; i < 60; i++) fireEvent.wheel(content, { deltaY: -120 });
    expect(scaleText()).toBe("500%");

    // 下限：一路缩回去仍停在 10%。
    for (let i = 0; i < 120; i++) fireEvent.wheel(content, { deltaY: 120 });
    expect(scaleText()).toBe("10%");
  });

  it("拖拽平移，重置把缩放与位移一起复原", () => {
    renderPane();
    const content = openViewer();

    fireEvent.wheel(content, { deltaY: -120 });
    fireEvent.mouseDown(content, { clientX: 100, clientY: 100 });
    fireEvent.mouseMove(document, { clientX: 160, clientY: 130 });
    fireEvent.mouseUp(document);
    expect(stage().style.transform).toContain("translate(60px, 30px)");

    fireEvent.click(screen.getByTestId("zoom-viewer-reset"));
    expect(screen.getByTestId("zoom-viewer-scale")).toHaveTextContent("100%");
    expect(stage().style.transform).toBe("translate(0px, 0px) scale(1)");
  });

  it("ESC 与点查看器外的空白都能关掉，关掉后回到文件面板", () => {
    renderPane();
    openViewer();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("zoom-viewer")).toBeNull();
    expect(inlineImage()).toBeInTheDocument();

    fireEvent.click(inlineImage());
    fireEvent.click(screen.getByTestId("zoom-viewer"));
    expect(screen.queryByTestId("zoom-viewer")).toBeNull();
  });

  it("换到另一个文件时收起大图，不留下一个属于上一个文件的 overlay", () => {
    const { rerenderWith } = renderPane();
    openViewer();
    expect(screen.getByTestId("zoom-viewer")).toBeInTheDocument();

    rerenderWith(makeImageFile("/work/a/other.png", IMAGE_B));
    expect(screen.queryByTestId("zoom-viewer")).toBeNull();
  });

  // 打开一张照片应当先看到**整张**：100% 是「刚好放进窗口」而不是原始像素
  // （否则 2000px 宽的图在 1280 的窗口里左右都被裁掉，用户第一眼看不到四角）。
  it("大图打开后整张在窗口内，小图不被拉大", async () => {
    /** 有确定 intrinsic 尺寸的 SVG，省掉生成真位图。 */
    const svgOf = (width: number, height: number) =>
      `data:image/svg+xml;utf8,${encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"></svg>`,
      )}`;

    const big = svgOf(2000, 1200);
    const { unmount } = renderPane(makeImageFile("/work/a/big.svg", big));
    openViewer();
    const bigImg = screen.getByTestId("zoom-viewer-image") as HTMLImageElement;
    await waitFor(() => expect(bigImg.naturalWidth).toBe(2000));
    const bigRect = bigImg.getBoundingClientRect();
    expect(bigRect.width).toBeLessThanOrEqual(window.innerWidth);
    expect(bigRect.height).toBeLessThanOrEqual(window.innerHeight);
    // 等比：宽高比仍是 5:3（没有被拉伸变形）。
    expect(bigRect.width / bigRect.height).toBeCloseTo(2000 / 1200, 1);
    unmount();

    renderPane(makeImageFile("/work/a/icon.svg", svgOf(100, 100)));
    openViewer();
    const iconImg = screen.getByTestId("zoom-viewer-image") as HTMLImageElement;
    await waitFor(() => expect(iconImg.naturalWidth).toBe(100));
    expect(iconImg.getBoundingClientRect().width).toBeCloseTo(100, 0);
  });
});
