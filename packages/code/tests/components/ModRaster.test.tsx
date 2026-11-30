import { describe, it, expect, afterEach } from "vitest";
import React from "react";
import type { ModTreeNode } from "wave-agent-sdk/types";
import { cleanup, render } from "../helpers/inkHarness.js";
import { ModTreeView } from "../../src/components/mods/ModTreeView.js";
import {
  modRasterDimsOf,
  rasterCanvasKey,
  registerModRasterCanvas,
  type ModRasterFrame,
} from "../../src/components/mods/ModRaster.js";

/** 一个格子 12 字节：小端 u32 三元组 `[codePoint, fg, bg]`，行优先。 */
function cellsOf(
  rows: string[],
  colorOf: (char: string) => { fg: number; bg: number } = () => ({
    fg: 0x01000000,
    bg: 0x01000000,
  }),
): string {
  const columns = rows[0].length;
  const bytes = Buffer.alloc(columns * rows.length * 12);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  rows.forEach((line, y) => {
    for (let x = 0; x < columns; x += 1) {
      const char = line[x];
      const { fg, bg } = colorOf(char);
      const at = (y * columns + x) * 12;
      view.setUint32(at, char.codePointAt(0)!, true);
      view.setUint32(at + 4, fg, true);
      view.setUint32(at + 8, bg, true);
    }
  });
  return bytes.toString("base64");
}

function rasterNode(
  key: string,
  rows: string[],
  cells = cellsOf(rows),
): ModTreeNode {
  return {
    type: "Raster",
    props: { key, columns: rows[0].length, rows: rows.length, cells },
    children: [],
  } as unknown as ModTreeNode;
}

function renderRaster(
  node: ModTreeNode,
  rasterFrames?: Record<string, ModRasterFrame>,
) {
  return render(
    <ModTreeView node={node} requestId="p1" rasterFrames={rasterFrames} />,
  );
}

afterEach(() => {
  cleanup();
});

describe("ModRaster（终端里逐 cell 上色的画布）", () => {
  it("把 cells 解成逐行文本，尺寸就是 columns × rows", () => {
    const view = renderRaster(rasterNode("art", ["ab", "cd"]));
    expect(view.lastFrame()).toContain("ab");
    expect(view.lastFrame()).toContain("cd");
  });

  it("同色段合成的文本不丢字：换成逐格异色也一样", () => {
    const colored = cellsOf(["aab"], (char) =>
      char === "b"
        ? { fg: 0xff0000, bg: 0x01000000 }
        : { fg: 0x01000000, bg: 0x01000000 },
    );
    const view = renderRaster(rasterNode("art", ["aab"], colored));
    expect(view.lastFrame()).toContain("aab");
  });

  it("blit 帧尺寸与树一致时盖上去，树里那帧当旧像素", () => {
    const frames = {
      [rasterCanvasKey("p1", "art")]: {
        columns: 2,
        rows: 1,
        cells: cellsOf(["XY"]),
      },
    };
    const view = renderRaster(rasterNode("art", ["ab"]), frames);
    expect(view.lastFrame()).toContain("XY");
    expect(view.lastFrame()).not.toContain("ab");
  });

  it("尺寸对不上的 blit 帧不盖：改了大小要重新 ui.render", () => {
    const frames = {
      [rasterCanvasKey("p1", "art")]: {
        columns: 3,
        rows: 1,
        cells: cellsOf(["XYZ"]),
      },
    };
    const view = renderRaster(rasterNode("art", ["ab"]), frames);
    expect(view.lastFrame()).toContain("ab");
    expect(view.lastFrame()).not.toContain("XYZ");
  });

  it("内容解不出来（不是 12 字节的整数倍）画 [Raster] 占位，不崩", () => {
    const view = renderRaster(rasterNode("art", ["ab"], "AAAA"));
    expect(view.lastFrame()).toContain("[Raster]");
  });

  it("画布台账：挂载即登记，卸载即撤销", () => {
    // 只为了挂载：登记发生在 effect 里，断言看的是台账。
    renderRaster(rasterNode("ledger", ["ab", "cd"]));
    expect(modRasterDimsOf("p1", "ledger")).toEqual({ columns: 2, rows: 2 });
    cleanup();
    expect(modRasterDimsOf("p1", "ledger")).toBeUndefined();
  });

  it("旧画布的撤销不会误删抢到同一格的新画布", () => {
    const dropOld = registerModRasterCanvas("p2", "same", 1, 1);
    registerModRasterCanvas("p2", "same", 4, 4);
    dropOld();
    expect(modRasterDimsOf("p2", "same")).toEqual({ columns: 4, rows: 4 });
  });
});
