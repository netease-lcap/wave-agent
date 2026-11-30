import {
  MOD_ELEMENT_TYPES,
  MOD_LIMITS,
  MOD_RASTER_DEFAULT_COLOR,
  MOD_SURFACE_ELEMENTS,
  type ModElementType,
  type ModTreeNode,
  type ModRenderSurface,
} from "../types/mods.js";
import { isAllowedUrl } from "./url.js";

/**
 * mod 返回的元素树校验（spec「限额」）。
 *
 * 校验发生在**宿主侧**，也就是 mod 的返回值离开沙箱之后、进 RPC 之前：
 * 沙箱只能保证它自己没被 `eval` 逃出去，树有多大、`href` 指向哪里得由宿主
 * 说了算。任一条不过就整棵树不画，并给出一条可见的错误摘要 —— 静默丢弃会
 * 让插件作者对着空白面板猜。
 */

const ELEMENT_TYPES = new Set<string>(MOD_ELEMENT_TYPES);

/**
 * 各端能画的元素（spec「元素表按端分」）—— 与 `$.ui.resolve(e)` 用的同一份名单。
 *
 * 模块导入拿的是并集表，所以照桌面端写的树可能在终端里含 `Svg`；这里按 `e.surface`
 * 再查一遍，错误点名是哪一端、缺的是哪个名字，而不是让渲染器画出空白。
 */
const SURFACE_ELEMENT_SETS: Record<string, ReadonlySet<string>> = {
  desktop: new Set(MOD_SURFACE_ELEMENTS.desktop),
  // IDE 那两端画的是与桌面端同一份 webview（spec「在 IDE 插件里画」）。
  vscode: new Set(MOD_SURFACE_ELEMENTS.vscode),
  terminal: new Set(MOD_SURFACE_ELEMENTS.terminal),
};

/**
 * 每个元素认的 prop 名（spec「元素（一期）」那张表）。
 *
 * 是白名单，不是「认得的挑出来、别的不出声」：拼错一个 prop（`label2`、或者照
 * 别的框架习惯写 `className` / `style`）静默丢弃时，作者只看到效果没出现、却
 * 拿不到任何反馈。Claude Code 的元素校验同样按名字挑（它连 `variant` 的取值
 * 都会挑出来），这里的错误文案点名元素、prop 和该元素的可用名单。
 *
 * `onPress` / `onSubmit` 不列：它们在沙箱的 `h()` 里就被摘进处理函数表了，
 * 根本到不了树上（见 `ModPropValue`）。
 */
const ELEMENT_PROPS: Record<ModElementType, ReadonlySet<string>> = {
  Box: new Set([
    "flexDirection",
    "flexWrap",
    "flexGrow",
    "flexShrink",
    "gap",
    "padding",
    "paddingX",
    "paddingY",
    "columnGap",
    "rowGap",
    "paddingTop",
    "paddingRight",
    "paddingBottom",
    "paddingLeft",
    "margin",
    "marginX",
    "marginY",
    "marginTop",
    "marginRight",
    "marginBottom",
    "marginLeft",
    "width",
    "height",
    "minWidth",
    "minHeight",
    "borderStyle",
    "borderColor",
    "borderDimColor",
    "backgroundColor",
    "alignItems",
    "alignSelf",
    "justifyContent",
    "display",
    "position",
    "top",
    "left",
    "right",
    "bottom",
    "overflow",
  ]),
  Text: new Set([
    "color",
    "backgroundColor",
    "weight",
    "size",
    "bold",
    "italic",
    "dimColor",
    "underline",
    "strikethrough",
    "inverse",
    "wrap",
  ]),
  Button: new Set([
    "key",
    "label",
    "variant",
    "plain",
    "dimColor",
    "role",
    "autoFocus",
    "hotkey",
  ]),
  Input: new Set([
    "key",
    "label",
    "placeholder",
    "value",
    "submitLabel",
    "autoFocus",
    "rows",
  ]),
  Select: new Set(["key", "label", "options", "value", "autoFocus"]),
  Svg: new Set(["source", "alt", "width", "height", "isInteractive"]),
  Link: new Set(["href", "label"]),
  Code: new Set(["source", "language", "path", "startLine", "format", "wrap"]),
  Markdown: new Set(["text"]),
  Progress: new Set(["label", "value", "max", "valueText", "color"]),
  Raster: new Set(["key", "columns", "rows", "cells"]),
};

/**
 * `hover` 的 key 集（spec「元素」）：`Box` 一套、`Text` / `Button` 一套。
 *
 * 两套都是**封闭**的 —— 悬停态只在少数几个样式上有意义，放开成任意 prop 会让
 * 「hover 里写 `width` 想改宽度但没效果」这类问题静默过去。
 */
const HOVER_PROPS: Readonly<Record<string, ReadonlySet<string>>> = {
  Box: new Set([
    "scope",
    "borderStyle",
    "borderColor",
    "borderDimColor",
    "backgroundColor",
    "display",
    "top",
    "left",
    "right",
    "bottom",
  ]),
  Text: new Set([
    "scope",
    "color",
    "backgroundColor",
    "dimColor",
    "bold",
    "italic",
    "underline",
    "strikethrough",
    "inverse",
  ]),
  Button: new Set([
    "scope",
    "color",
    "backgroundColor",
    "dimColor",
    "bold",
    "italic",
    "underline",
    "strikethrough",
    "inverse",
  ]),
};

/** `hover` 里那几个布尔开关；给别的类型也照旧报错。 */
const HOVER_BOOLEANS = new Set([
  "borderDimColor",
  "dimColor",
  "bold",
  "italic",
  "underline",
  "strikethrough",
  "inverse",
]);

/** `hover` 里只有 `position: absolute` 用得上的四个偏移量。 */
const HOVER_OFFSETS = new Set(["top", "left", "right", "bottom"]);

export type ModTreeValidation =
  | { ok: true; tree: ModTreeNode }
  | { ok: false; error: string };

function fail(error: string): ModTreeValidation {
  return { ok: false, error };
}

/**
 * `Link.href` 的白名单与 `$.http.fetch` 共用一份（`./url.js`）。
 *
 * 两处各写一份必然漂移，而漂移的方向总是更宽松的那份。
 */
function isAllowedHref(href: string): boolean {
  return isAllowedUrl(href, MOD_LIMITS.hrefChars);
}

/** 这三个都是叶子：带 children 说明作者把有内容的元素搞混了。 */
const LEAF_ELEMENTS = new Set(["Select", "Svg", "Progress", "Raster"]);

/** `Svg` 的 `width` / `height`：可选，但给出来就是 0–4096 的有限正数。 */
function isSvgDimension(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "number" &&
      Number.isFinite(value) &&
      value > 0 &&
      value <= MOD_LIMITS.svgDimension)
  );
}

/** `Progress` 的 `value` / `max`：可选，给出来就必须是数字。 */
function isOptionalNumber(value: unknown): boolean {
  return value === undefined || typeof value === "number";
}

function checkSelectProps(props: Record<string, unknown>): void {
  const key = props.key;
  if (typeof key !== "string" || key === "") {
    throw new Error(
      `Select 必须带一个非空的字符串 key（否则选择无法路由回 mod）`,
    );
  }
  const options = props.options;
  if (!Array.isArray(options) || options.length === 0) {
    throw new Error(
      `Select「${key}」需要 options，一个 { value, label? } 的非空数组`,
    );
  }
  if (options.length > MOD_LIMITS.selectOptions) {
    throw new Error(
      `Select「${key}」的 options 最多 ${MOD_LIMITS.selectOptions} 项`,
    );
  }
  const seen = new Set<string>();
  for (const option of options) {
    const shape = option as { value?: unknown; label?: unknown } | null;
    if (
      typeof shape !== "object" ||
      shape === null ||
      Array.isArray(shape) ||
      Object.keys(shape).some((name) => name !== "value" && name !== "label")
    ) {
      throw new Error(
        `Select「${key}」的 options 每一项都得是 { value, label? }`,
      );
    }
    if (typeof shape.value !== "string") {
      throw new Error(`Select「${key}」的 options 里每一项的 value 是字符串`);
    }
    if (shape.label !== undefined && typeof shape.label !== "string") {
      throw new Error(`Select「${key}」的 options 里 label 是字符串`);
    }
    if (seen.has(shape.value)) {
      throw new Error(
        `Select「${key}」的 options 里 value「${shape.value}」重复（value 必须唯一）`,
      );
    }
    seen.add(shape.value);
  }
  for (const name of ["label", "value"] as const) {
    if (props[name] !== undefined && typeof props[name] !== "string") {
      throw new Error(`Select「${key}」的 ${name} 是字符串`);
    }
  }
  if (props.autoFocus !== undefined && typeof props.autoFocus !== "boolean") {
    throw new Error(`Select「${key}」的 autoFocus 是布尔值`);
  }
}

function checkSvgProps(props: Record<string, unknown>): void {
  const source = props.source;
  if (typeof source !== "string" || source === "") {
    throw new Error("Svg 需要 source（一段 SVG 标记），不能为空");
  }
  if (source.length > MOD_LIMITS.svgSourceChars) {
    throw new Error(`Svg.source 超过 ${MOD_LIMITS.svgSourceChars} 字符上限`);
  }
  if (typeof props.alt !== "string") {
    throw new Error("Svg 需要 alt（这张图在说什么），一段文字");
  }
  if (!isSvgDimension(props.width) || !isSvgDimension(props.height)) {
    throw new Error(
      `Svg 的 width / height 是像素数，最多 ${MOD_LIMITS.svgDimension}`,
    );
  }
  if (
    props.isInteractive !== undefined &&
    typeof props.isInteractive !== "boolean"
  ) {
    throw new Error("Svg 的 isInteractive 是布尔值");
  }
}

/**
 * `columns` / `rows`：`Raster` 与 `$.ui.blit` 共用的那两个尺寸字段。
 *
 * 上下限与 Claude Code 同一档：列 1–512、行 1–**256**（它的行上限只有列的一半）。
 * 只收整数：0 列画不出东西，分数列没有意义，超出上限的值在解码之前就该拒掉
 * （512×256 一帧解出来是 1.5 MB 字节）。
 */
export function assertRasterAxis(
  name: "columns" | "rows",
  value: unknown,
): void {
  const limit =
    name === "columns" ? MOD_LIMITS.rasterColumns : MOD_LIMITS.rasterRows;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > limit
  ) {
    throw new Error(`Raster 的 ${name} 是 1 到 ${limit} 的整数`);
  }
}

/** 两个尺寸都给时用这个（`Raster` 的 props 必填）。 */
export function assertRasterSize(columns: unknown, rows: unknown): void {
  assertRasterAxis("columns", columns);
  assertRasterAxis("rows", rows);
}

/**
 * `$.ui.blit` 的尺寸是**可选**的：省略就沿用已经画出来的那块画布的尺寸（与
 * Claude Code 同一条，它那边是 `columns ?? 已挂载的 columns`）。给了哪个就校验
 * 哪个。
 */
export function assertOptionalRasterSize(
  columns: unknown,
  rows: unknown,
): void {
  if (columns !== undefined) assertRasterAxis("columns", columns);
  if (rows !== undefined) assertRasterAxis("rows", rows);
}

/** `cells` 的 base64 形状（字符集 + 填充 + 4 的倍数）：与尺寸无关，先判掉。 */
export function assertCellsIsBase64(cells: unknown): asserts cells is string {
  if (typeof cells !== "string") {
    throw new Error("Raster 的 cells 是 base64 字符串");
  }
  if (cells.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cells)) {
    throw new Error("Raster 的 cells 不是完整的 base64");
  }
}

/**
 * BMP 内落在东亚宽 / 全角区间的码点：一格放不下，画出来会把整块地图挤歪。
 *
 * 区间与 `string-width` 那套表里落在 BMP 的部分一致（超过 BMP 的码点在第一步就
 * 已经被拒了，所以这里不用列）。
 */
const WIDE_CODE_POINT_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x115f],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xa960, 0xa97f],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
];

/**
 * 一个码点画得进一格吗 —— 与 Claude Code 的 `tm()` 同一档判据。
 *
 * 三个条件：在 BMP 内（代理对/补充平面不在这一档里管）、不是控制符与格式符、
 * 宽度是 1。少了这一道，宽字符（汉字、emoji）会占两列、组合符会贴到前一格上，
 * 整块画布从那一格开始全错位。
 */
function isSingleCellCodePoint(codePoint: number): boolean {
  if (codePoint > 0xffff) return false;
  if (codePoint <= 0x1f) return false;
  if (codePoint >= 0x7f && codePoint <= 0x9f) return false;
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return false;
  const char = String.fromCharCode(codePoint);
  // 组合符（`\p{M}`）与格式符（`\p{Cf}`，零宽连接之类）都不占一格的宽度。
  if (/[\p{M}\p{Cf}]/u.test(char)) return false;
  return !WIDE_CODE_POINT_RANGES.some(
    ([from, to]) => codePoint >= from && codePoint <= to,
  );
}

/**
 * `cells` 与 `columns` / `rows` 对不对得上（spec「画一张 cell 画布」）。
 *
 * 返回 null 表示这一帧可以画；否则是一句能给 mod 作者看的原因。**不抛错**：帧是
 * 数据，画不上就是 `{ deny }`（Blit 的调用点与 `ui.render` 的校验都借这个函数，
 * 一个要 deny、一个要把树整棵拒掉，抛不抛由调用方决定）。
 *
 * 编码是 base64 的 `columns * rows` 个小端 u32 三元组 `[codePoint, fg, bg]`，
 * 一个格子 12 字节 —— 所以长度能反推出格子数，与 `columns * rows * 12` 精确
 * 相等。「差不多」在这里不成立：少一格的图会整体错位，多一格则写到画布外面。
 * 解出来之后逐格再看两件事：字符画得进一格（{@link isSingleCellCodePoint}），
 * 颜色要么是 `0x00RRGGBB`、要么是「用这一端自己的默认色」。
 */
export function checkRasterCells(
  cells: unknown,
  columns: number,
  rows: number,
): string | null {
  if (typeof cells !== "string") {
    return "Raster 的 cells 是 base64 字符串";
  }
  const cellCount = columns * rows;
  // 一格 12 字节 → 3 字节 4 个 base64 字符，正好整出，没有填充。
  const expectedChars = cellCount * 16;
  if (cells.length !== expectedChars) {
    return `Raster 的 cells 是 ${cells.length} 个字符，而 ${columns}×${rows} 需要 ${expectedChars} 个（${cellCount} 个格子，一格 12 字节）`;
  }
  if (cells.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cells)) {
    return "Raster 的 cells 不是完整的 base64";
  }
  const bytes = Buffer.from(cells, "base64");
  if (bytes.length !== cellCount * 12) {
    return "Raster 的 cells 不是标准的 base64（解出来的字节数与尺寸对不上）";
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < cellCount; index += 1) {
    const at = index * 12;
    const codePoint = view.getUint32(at, true);
    if (!isSingleCellCodePoint(codePoint)) {
      const hex = codePoint.toString(16).toUpperCase().padStart(4, "0");
      return `Raster 第 ${index} 格是 U+00${hex}，不是可打印、宽度 1 的字符（控制符、组合符与宽字符都画不进一格）`;
    }
    for (const [name, color] of [
      ["前景色", view.getUint32(at + 4, true)],
      ["背景色", view.getUint32(at + 8, true)],
    ] as const) {
      if (color !== MOD_RASTER_DEFAULT_COLOR && color > 0xffffff) {
        const hex = color.toString(16).toUpperCase().padStart(6, "0");
        return `Raster 第 ${index} 格的${name}是 0x${hex}，既不是 0xRRGGBB 也不是默认色`;
      }
    }
  }
  return null;
}

/** `checkRasterCells` 的抛错版本（树校验：一条不过就整棵不画）。 */
export function assertRasterCells(
  cells: unknown,
  columns: number,
  rows: number,
): void {
  const problem = checkRasterCells(cells, columns, rows);
  if (problem !== null) throw new Error(problem);
}

/**
 * `Raster` 的 props 校验：`key`（blit 的目标）、尺寸、cells。
 *
 * `key` 必填的理由与 `Button` 不同：按钮靠它回传事件，画布靠它接 `$.ui.blit`
 * ——没有 key 的画布画得出、却永远改不了像素。
 */
function checkRasterProps(props: Record<string, unknown>): void {
  const key = props.key;
  if (typeof key !== "string" || key === "") {
    throw new Error(
      `Raster 必须带一个非空的字符串 key（$.ui.blit 靠它找这块画布）`,
    );
  }
  assertRasterSize(props.columns, props.rows);
  assertRasterCells(props.cells, props.columns as number, props.rows as number);
}

function checkProgressProps(props: Record<string, unknown>): void {
  const label = props.label;
  if (typeof label !== "string" || label.trim() === "") {
    throw new Error("Progress 需要 label（这一条在做什么），一段非空文字");
  }
  if (!isOptionalNumber(props.value) || !isOptionalNumber(props.max)) {
    throw new Error(`Progress「${label}」的 value 与 max 是数字`);
  }
  for (const name of ["valueText", "color"] as const) {
    if (props[name] !== undefined && typeof props[name] !== "string") {
      throw new Error(`Progress「${label}」的 ${name} 是字符串`);
    }
  }
}

const ELEMENT_CHECKS: Readonly<
  Record<string, (props: Record<string, unknown>) => void>
> = {
  Select: checkSelectProps,
  Svg: checkSvgProps,
  Progress: checkProgressProps,
  Raster: checkRasterProps,
};

/** 取值是枚举的 prop（spec「元素」）：写别的当场点名，不静默画成默认样子。 */
const ENUM_PROPS: Readonly<
  Record<string, Readonly<Record<string, readonly string[]>>>
> = {
  Box: {
    alignSelf: ["flex-start", "center", "flex-end", "auto"],
    display: ["flex", "none"],
    position: ["relative", "absolute"],
  },
  Text: {
    weight: ["regular", "medium", "semibold", "bold"],
    size: ["caption", "footnote", "body", "heading", "title"],
  },
  Code: {
    format: ["diff"],
    wrap: ["wrap", "truncate-end"],
  },
};

/** 取值只能是布尔的 prop。 */
const BOOLEAN_PROPS: Readonly<Record<string, readonly string[]>> = {
  Box: ["borderDimColor"],
  Text: ["strikethrough", "inverse"],
  Button: ["plain", "dimColor", "autoFocus"],
  Input: ["autoFocus"],
  Select: ["autoFocus"],
};

/** `Box` 上单位是 px 的偏移量（只有 `position: absolute` 时才生效）。 */
const BOX_OFFSETS = ["top", "left", "right", "bottom"] as const;

function checkElementValues(
  type: string,
  props: Record<string, unknown>,
): void {
  const enums = ENUM_PROPS[type];
  if (enums) {
    for (const [name, allowed] of Object.entries(enums)) {
      const value = props[name];
      if (value === undefined) continue;
      if (typeof value !== "string" || !allowed.includes(value)) {
        throw new Error(
          `${type}.${name} 只允许 ${allowed.map((item) => `"${item}"`).join(" / ")}，拿到的是 ${JSON.stringify(value)}`,
        );
      }
    }
  }
  for (const name of BOOLEAN_PROPS[type] ?? []) {
    const value = props[name];
    if (value !== undefined && typeof value !== "boolean") {
      throw new Error(
        `${type}.${name} 是布尔值，拿到的是 ${JSON.stringify(value)}`,
      );
    }
  }
  if (type === "Box") {
    for (const name of BOX_OFFSETS) {
      const value = props[name];
      if (value !== undefined && typeof value !== "number") {
        throw new Error(`Box.${name} 是数字（px，可为负）`);
      }
    }
  }
  if (type === "Input" && props.rows !== undefined) {
    const rows = props.rows;
    if (typeof rows !== "number" || !Number.isInteger(rows) || rows < 1) {
      throw new Error(
        `Input.rows 是 ≥1 的整数，拿到的是 ${JSON.stringify(rows)}`,
      );
    }
  }
  if (type === "Button" && props.hotkey !== undefined) {
    // 一个数字或一个小写字母（Claude Code 的取值面）：它是**裸按键**，带修饰键
    // 的组合归宿主自己（Ctrl+C 那一类）。
    if (typeof props.hotkey !== "string" || !/^[a-z0-9]$/.test(props.hotkey)) {
      throw new Error(
        `Button.hotkey 是一个数字或一个小写字母，拿到的是 ${JSON.stringify(props.hotkey)}`,
      );
    }
  }
}

/**
 * 校验 `hover` 并返回规范化后的副本（spec「元素」的悬停态）。
 *
 * `hover` 是节点的独立字段，key 集按元素封闭：只有 `Box` / `Text` / `Button`
 * 有悬停态，写别的元素上是作者搞混了（`<Input hover={…}>` 不会变色）。
 */
function checkHover(
  type: string,
  hover: unknown,
): ModTreeNode["hover"] | undefined {
  if (hover === undefined) return undefined;
  const allowed = HOVER_PROPS[type];
  if (!allowed) {
    throw new Error(
      `${type} 不支持 hover（只有 ${Object.keys(HOVER_PROPS).join(" / ")} 能随指针变）`,
    );
  }
  if (typeof hover !== "object" || hover === null || Array.isArray(hover)) {
    throw new Error(`${type} 的 hover 是对象，比如 hover={{ color: "error" }}`);
  }
  const out: Record<string, string | number | boolean> = {};
  for (const [name, value] of Object.entries(hover)) {
    if (!allowed.has(name)) {
      throw new Error(
        `${type} 的 hover 上没有「${name}」（可用：${[...allowed].join("、")}）`,
      );
    }
    if (name === "scope") {
      if (typeof value !== "string" || value.trim() === "") {
        throw new Error(`${type} 的 hover.scope 是一个非空字符串`);
      }
      out.scope = value;
      continue;
    }
    if (HOVER_BOOLEANS.has(name)) {
      if (typeof value !== "boolean") {
        throw new Error(`${type} 的 hover.${name} 是布尔值`);
      }
      out[name] = value;
      continue;
    }
    if (HOVER_OFFSETS.has(name)) {
      if (typeof value !== "number") {
        throw new Error(`${type} 的 hover.${name} 是数字（px，可为负）`);
      }
      out[name] = value;
      continue;
    }
    if (name === "display") {
      // 只用来 reveal 一个 `display: "none"` 的 Box：别的值会让布局跳。
      if (value !== "flex") {
        throw new Error(`Box 的 hover.display 只允许 "flex"`);
      }
      out[name] = value;
      continue;
    }
    if (typeof value !== "string") {
      throw new Error(`${type} 的 hover.${name} 是颜色字符串`);
    }
    out[name] = value;
  }
  return out;
}

interface WalkState {
  nodes: number;
  textChars: number;
  /** 这棵树里所有 `Raster` 的格子加总（spec「画一张 cell 画布」的每棵树上限）。 */
  rasterCells: number;
  /** 画这棵树的那一端：元素名按它的名单再查一遍（spec「元素表按端分」）。 */
  surface: Extract<ModRenderSurface, "terminal" | "desktop" | "vscode">;
}

function walkNode(
  node: unknown,
  depth: number,
  state: WalkState,
  /** 最近的悬停 scope 名（带 `key` 的 `Box` 或给了 `hover.scope` 的元素）。 */
  scope: string | undefined,
): ModTreeNode | string {
  if (typeof node === "string") {
    state.textChars += node.length;
    if (state.textChars > MOD_LIMITS.treeTextChars) {
      throw new Error(`元素树文本超过 ${MOD_LIMITS.treeTextChars} 字符上限`);
    }
    return node;
  }
  if (typeof node !== "object" || node === null) {
    throw new Error(`元素树里有非法节点：${typeof node}`);
  }
  const element = node as Partial<ModTreeNode>;
  const type = element.type;
  if (typeof type !== "string" || !ELEMENT_TYPES.has(type)) {
    throw new Error(`未知元素类型：${String(type)}`);
  }
  if (!SURFACE_ELEMENT_SETS[state.surface].has(type)) {
    throw new Error(`${state.surface} 的元素表里没有 ${type}`);
  }
  if (depth > MOD_LIMITS.treeDepth) {
    throw new Error(`元素树深度超过 ${MOD_LIMITS.treeDepth} 层上限`);
  }
  state.nodes += 1;
  if (state.nodes > MOD_LIMITS.treeNodes) {
    throw new Error(`元素树节点数超过 ${MOD_LIMITS.treeNodes} 上限`);
  }

  const props = element.props ?? {};
  if (typeof props !== "object" || props === null || Array.isArray(props)) {
    throw new Error(`${type} 的 props 必须是对象`);
  }
  // 只有 `Select.options` 是数组（元素自己的检查负责它的形状）；其余元素的
  // prop 一律只认原始值 —— 树要过 RPC，函数与普通对象到不了渲染端。
  for (const [propName, value] of Object.entries(props)) {
    if (type === "Select" && propName === "options") continue;
    if (
      typeof value !== "string" &&
      typeof value !== "number" &&
      typeof value !== "boolean" &&
      value !== null
    ) {
      throw new Error(`${type} 的 prop「${propName}」不是可序列化的原始值`);
    }
  }
  const allowed = ELEMENT_PROPS[type as ModElementType];
  for (const name of Object.keys(props)) {
    // `key` 每个元素都能带：列表里的稳定标识（`<Box key={...}>` 是自然写法，
    // Claude Code 也保留 Box 的 key）。渲染器不读它。
    if (name !== "key" && !allowed.has(name)) {
      throw new Error(
        `${type} 上没有 prop「${name}」（可用：${[...allowed].join("、")}）`,
      );
    }
  }
  if (type === "Button" && props.variant !== undefined) {
    if (props.variant !== "primary" && props.variant !== "secondary") {
      throw new Error(`Button.variant 只允许 "primary" 或 "secondary"`);
    }
  }
  // `role` 只有一个值：它是「这个按钮关闭本站点」的绘制提示（与 Claude Code 的
  // `role is "dismiss" or absent` 同一档），写别的说明作者想要的语义我们画不出。
  if (
    type === "Button" &&
    props.role !== undefined &&
    props.role !== "dismiss"
  ) {
    throw new Error(`Button.role 只允许 "dismiss"`);
  }
  checkElementValues(type, props);
  const hover = checkHover(
    type,
    element.hover === undefined ? undefined : element.hover,
  );
  // 一个带字符串 `key` 的 `Box` 自己就是一个 scope；`hover.scope` 给名字时加入
  // 那个同名 scope（画在行外的卡片靠它跟着行内元素一起亮，spec「元素」）。
  const nodeScope =
    (typeof hover?.scope === "string" ? hover.scope : undefined) ??
    (type === "Box" && typeof props.key === "string" ? props.key : undefined) ??
    scope;
  if (hover && nodeScope === undefined) {
    throw new Error(
      `${type} 上的 hover 找不到 scope：要么给最近的 Box 一个字符串 key，要么在 hover 里写 scope`,
    );
  }
  if (hover) {
    // 悬停态的取值也计入树内文本预算：不设上限时它能绕开树的大小限制。
    state.textChars += JSON.stringify(hover).length;
    if (state.textChars > MOD_LIMITS.treeTextChars) {
      throw new Error(`元素树文本超过 ${MOD_LIMITS.treeTextChars} 字符上限`);
    }
  }
  // 三个新元素的语义全在 prop 上（选哪几项、画哪段图、填充到几分之几），所以
  // 名字对了还要查取值：空 options、重复 value、超限的 svg source 都当场点名。
  ELEMENT_CHECKS[type]?.(props);
  if (type === "Raster") {
    // 一块一块单独看都不大，几十块拼起来就是几十 MB 的解码 —— 上限按**整棵树**
    // 加总（与 Claude Code 同一个数：262,144 格）。
    state.rasterCells += (props.columns as number) * (props.rows as number);
    if (state.rasterCells > MOD_LIMITS.rasterCellsPerTree) {
      throw new Error(
        `元素树里的 Raster 格子总数超过 ${MOD_LIMITS.rasterCellsPerTree} 上限`,
      );
    }
  }
  if (type === "Link") {
    const href = props.href;
    if (typeof href !== "string" || !isAllowedHref(href)) {
      throw new Error(
        `Link.href 只允许 https: 或本地 http:，且不超过 ${MOD_LIMITS.hrefChars} 字符`,
      );
    }
  }
  if (
    (type === "Button" || type === "Input") &&
    typeof props.key !== "string"
  ) {
    throw new Error(`${type} 必须带一个字符串 key（否则点击无法路由回 mod）`);
  }

  const children = element.children ?? [];
  if (!Array.isArray(children)) {
    throw new Error(`${type} 的 children 必须是数组`);
  }
  if (LEAF_ELEMENTS.has(type) && children.length > 0) {
    throw new Error(
      `${type} 是叶子元素，不带 children（内容全在它的 prop 里）`,
    );
  }
  const outChildren: Array<ModTreeNode | string> = [];
  for (const child of children) {
    outChildren.push(walkNode(child, depth + 1, state, nodeScope));
  }
  return {
    type: type as ModElementType,
    props: props as ModTreeNode["props"],
    ...(hover === undefined ? {} : { hover }),
    children: outChildren,
  };
}

/** 校验一棵树；通过时返回**规范化**后的副本（只保留已知字段）。 */
export function validateModTree(
  input: unknown,
  surface: Extract<
    ModRenderSurface,
    "terminal" | "desktop" | "vscode"
  > = "desktop",
): ModTreeValidation {
  try {
    const state: WalkState = {
      nodes: 0,
      textChars: 0,
      rasterCells: 0,
      surface,
    };
    const tree = walkNode(input, 1, state, undefined);
    if (typeof tree === "string") {
      // 根节点是裸文本：包一个 Text，免得 webview 侧要处理两种根类型。
      return {
        ok: true,
        tree: { type: "Text", props: {}, children: [tree] },
      };
    }
    return { ok: true, tree };
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
