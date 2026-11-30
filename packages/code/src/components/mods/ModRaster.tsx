import React, { useEffect, useMemo } from "react";
import { Box, Text } from "ink";
import { MOD_RASTER_DEFAULT_COLOR, checkRasterCells } from "wave-agent-sdk";

/**
 * 一块 `Raster` 的内容（spec `ecosystem/plugin-mods.md`「画一张 cell 画布」）。
 *
 * `cells` 与树里那个 prop 同一种编码，尺寸另存一份：`$.ui.blit` 只换像素，
 * 换了 `columns` / `rows` 的那一帧必须走 `ui.render` 重画一棵树，所以尺寸对不上
 * 时这一帧不能盖上去。
 */
export interface ModRasterFrame {
  columns: number;
  rows: number;
  cells: string;
}

/**
 * 画布的键：站点实例 + 元素 `key`。`$.ui.blit` 也按这两段找目标，所以两边必须
 * 用同一个拼法。
 */
export function rasterCanvasKey(requestId: string, key: string): string {
  return `${requestId}\u0000${key}`;
}

/**
 * 「这一刻屏幕上真有一块这样的画布」—— `$.ui.blit` 的判据就在这份台账里。
 *
 * 由 {@link ModRaster} 挂载时登记、卸载时撤掉：没画出来的画布（面板被 `Esc`
 * 收起、这一帧的树里没有它）接不住像素，blit 该答 `deny` 而不是把帧存起来假装
 * 画上了。
 */
const canvases = new Map<
  string,
  { columns: number; rows: number; modId: string }
>();

/** 登记一块画布，返回撤销函数（effect 的 cleanup 直接用）。 */
export function registerModRasterCanvas(
  requestId: string,
  key: string,
  columns: number,
  rows: number,
  modId: string,
): () => void {
  const id = rasterCanvasKey(requestId, key);
  const dims = { columns, rows, modId };
  canvases.set(id, dims);
  return () => {
    // 同一块画布可能刚被新的挂载抢走（换面板时旧的一次卸载与新的一次挂载同批
    // 提交）：只有自己登记的那一份才由自己撤。
    if (canvases.get(id) === dims) canvases.delete(id);
  };
}

/** 屏幕上那块画布的尺寸与它归谁；没有就是 `undefined`（没画出来）。 */
export function modRasterDimsOf(
  requestId: string,
  key: string,
): { columns: number; rows: number; modId: string } | undefined {
  return canvases.get(rasterCanvasKey(requestId, key));
}

/** 一帧 blit 的裁决：画上去（尺寸已经解析好），或者一句给人看的原因。 */
export type ModRasterBlitOutcome = { frame: ModRasterFrame } | { deny: string };

/**
 * 判一帧能不能画上去（spec「画一张 cell 画布」）。
 *
 * 三件事在这一层判，因为只有这一端知道屏幕上画的是哪块：有没有这块画布、
 * 它归谁、尺寸对不对。尺寸**可以省略** —— 省了就按已经画出来的那块算（与
 * Claude Code 同一条 `columns ?? 已挂载的 columns`），所以内容校验也要用
 * **解析之后**的尺寸，而不是调用方给的那两个。
 */
export function resolveModRasterBlit(payload: {
  requestId: string;
  key: string;
  modId: string;
  columns?: number;
  rows?: number;
  cells: string;
}): ModRasterBlitOutcome {
  const canvas = modRasterDimsOf(payload.requestId, payload.key);
  if (!canvas) return { deny: "这块画布现在没画在屏幕上" };
  // 画布归画它的那个 mod：带站点里所有 mod 共用一个实例 id，光靠 key 分得开
  // 名字、分不开主人。
  if (canvas.modId !== payload.modId) {
    return { deny: "这块画布不是这个插件画的" };
  }
  const columns = payload.columns ?? canvas.columns;
  const rows = payload.rows ?? canvas.rows;
  if (columns !== canvas.columns || rows !== canvas.rows) {
    return {
      deny: `画布是 ${canvas.columns}×${canvas.rows}，这一帧是 ${columns}×${rows}（改尺寸要重新 ui.render）`,
    };
  }
  const problem = checkRasterCells(payload.cells, columns, rows);
  if (problem !== null) return { deny: problem };
  return { frame: { columns, rows, cells: payload.cells } };
}

/** `0x00RRGGBB` → chalk 认的 `#rrggbb`；`MOD_RASTER_DEFAULT_COLOR` 是「不指定」。 */
function rasterColor(value: number): string | undefined {
  if (value === MOD_RASTER_DEFAULT_COLOR) return undefined;
  return `#${(value & 0xffffff).toString(16).padStart(6, "0")}`;
}

/** 一行里的连续同色段：终端画字比画格子便宜，同色的合起来只包一层 `Text`。 */
interface RasterRun {
  text: string;
  fg: number;
  bg: number;
}

/**
 * base64 → 逐行的同色段。
 *
 * 一个格子 12 字节（小端 u32 三元组 `[codePoint, fg, bg]`），行优先。解不出来
 * （长度不是 12 的整数倍）给 `null`：校验器本来就拦了这种树，走到这里说明是
 * 旧树 / 旧宿主，画一行占位比让面板崩掉好。
 */
function decodeRaster(
  cells: string,
  columns: number,
  rows: number,
): RasterRun[][] | null {
  const bytes = Buffer.from(cells, "base64");
  if (bytes.length !== columns * rows * 12) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lines: RasterRun[][] = [];
  for (let y = 0; y < rows; y += 1) {
    const runs: RasterRun[] = [];
    for (let x = 0; x < columns; x += 1) {
      const at = (y * columns + x) * 12;
      const codePoint = view.getUint32(at, true);
      const fg = view.getUint32(at + 4, true);
      const bg = view.getUint32(at + 8, true);
      const char = String.fromCodePoint(codePoint);
      const last = runs[runs.length - 1];
      if (last && last.fg === fg && last.bg === bg) last.text += char;
      else runs.push({ text: char, fg, bg });
    }
    lines.push(runs);
  }
  return lines;
}

export interface ModRasterProps {
  /** 站点实例（面板就是 pane id，带是 `above-prompt`）。 */
  requestId: string;
  /** 画这棵树的 mod：画布归它，别的 mod 拿同一个 `key` 碰不到。 */
  modId: string;
  /** 画布元素的 `key`（`$.ui.blit` 靠它找这一块）。 */
  frameKey: string;
  columns: number;
  rows: number;
  /** 树里带下来的那帧内容（`ui.render` 画出来的）。 */
  cells: string;
  /** 这一端已经收到的 blit 帧，按 {@link rasterCanvasKey} 排。 */
  frames?: Record<string, ModRasterFrame>;
}

/**
 * 一块逐 cell 上色的画布（spec「画一张 cell 画布」）。
 *
 * 内容有两份来源：树里那份是 `ui.render` 画的，{@link ModRasterProps.frames} 里
 * 那份是 `$.ui.blit` 后来换上去的像素。尺寸与这一帧的树一致才用 blit 那份 ——
 * 改了尺寸的那一帧得重画树，盖上去只会错位。
 */
export const ModRaster: React.FC<ModRasterProps> = ({
  requestId,
  modId,
  frameKey,
  columns,
  rows,
  cells,
  frames,
}) => {
  // 挂载即「屏幕上真有这块画布」：`$.ui.blit` 的 `deny` 判据就是这份台账。
  useEffect(
    () => registerModRasterCanvas(requestId, frameKey, columns, rows, modId),
    [requestId, modId, frameKey, columns, rows],
  );

  const frame = frames?.[rasterCanvasKey(requestId, frameKey)];
  const painted =
    frame !== undefined && frame.columns === columns && frame.rows === rows
      ? frame.cells
      : cells;
  const lines = useMemo(
    () => decodeRaster(painted, columns, rows),
    [painted, columns, rows],
  );
  if (lines === null) return <Text dimColor>[Raster]</Text>;
  return (
    <Box flexDirection="column">
      {lines.map((runs, y) => (
        <Text key={y}>
          {runs.map((run, index) => (
            <Text
              key={index}
              color={rasterColor(run.fg)}
              backgroundColor={rasterColor(run.bg)}
            >
              {run.text}
            </Text>
          ))}
        </Text>
      ))}
    </Box>
  );
};
