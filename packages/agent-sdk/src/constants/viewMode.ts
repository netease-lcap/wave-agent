/**
 * 视图档位（settings.json 顶层 `viewMode`）的缺省与判定。
 *
 * 只有两档：`"focus"` 聚焦视图、`"verbose"` 完整转录。**缺省是聚焦视图** —— 没写
 * 这个键就按 `"focus"` 生效（2026-12-10 拍板；`"verbose"` 与参考实现同名，旧的
 * `"default"` 写法退役，按未设置处理）。四端（CLI / VS Code / JetBrains / 桌面端 /
 * 远控页）共用这一个判定口，别在各自那里写 `=== "focus"`：缺省翻过之后，
 * `=== "focus"` 会把「没设置」读成普通视图。
 *
 * 本模块必须保持零依赖（只允许 type import）：它经 node-free 的
 * `wave-agent-sdk/constants` 出口到达 webview。
 */
import type { ViewMode } from "../types/configuration.js";

/** 缺省档位：没写 `viewMode` 时生效的就是它。 */
export const DEFAULT_VIEW_MODE: ViewMode = "focus";

/** 是否走聚焦视图：只有显式 `"verbose"` 才是普通视图。 */
export function isFocusViewMode(mode: ViewMode | undefined): boolean {
  return mode !== "verbose";
}
