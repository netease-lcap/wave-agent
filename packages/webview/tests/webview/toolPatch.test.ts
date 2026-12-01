import { describe, expect, it } from "vitest";
import { hunksFrom, hunksToUnified } from "../../src/utils/toolPatch";

/**
 * 工具结果里的 hunk 怎么校验、怎么拼成工具块渲染器吃得下的文本。
 *
 * 这条数据存在的理由：`Write` 的参数只有新全文（现算只能得出整文件全新增），
 * `Edit` 的 `replace_all` 用入参只能算出一处 —— 结果里那份 patch 才是真差异。
 */

const hunk = {
  oldStart: 3,
  oldLines: 2,
  newStart: 3,
  newLines: 2,
  lines: ["-old", "+new", " same"],
};

describe("hunksFrom", () => {
  it("形状不对的数组整个丢掉（别把半份数据喂进渲染器）", () => {
    expect(hunksFrom([hunk])).toEqual([hunk]);
    expect(hunksFrom([{ oldStart: 1 }])).toBeUndefined();
    expect(hunksFrom(undefined)).toBeUndefined();
  });
});

describe("hunksToUnified", () => {
  it("不带 --- / +++ 头：那两个前缀会被 parseHunks 当成删除行和新增行", () => {
    const text = hunksToUnified([hunk]);
    expect(text.startsWith("@@ ")).toBe(true);
    expect(text).not.toContain("---");
    expect(text).not.toContain("+++");
  });
});
