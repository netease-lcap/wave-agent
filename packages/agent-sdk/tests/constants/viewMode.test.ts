import { describe, expect, it } from "vitest";
import {
  DEFAULT_VIEW_MODE,
  isFocusViewMode,
} from "../../src/constants/viewMode.js";

/**
 * 视图档位的缺省与判定（spec ui/focus-view.md 场景 1）：缺省档是聚焦视图，
 * 四端都经这一个判定口 —— 未设置、`"focus"` 都算开，只有显式 `"verbose"` 才是
 * 普通视图（旧的 `"default"` 已退役，读到它等于未设置）。
 */
describe("viewMode", () => {
  it("缺省档是 focus", () => {
    expect(DEFAULT_VIEW_MODE).toBe("focus");
  });

  it("只有显式 verbose 才算关：未设置与 focus 都算开", () => {
    expect(isFocusViewMode(undefined)).toBe(true);
    expect(isFocusViewMode("focus")).toBe(true);
    expect(isFocusViewMode("verbose")).toBe(false);
  });
});
