/**
 * 字符口径的 token 估算（CJK 感知）。
 *
 * 这是**有意为之的第二份**，不是漏抽公共件：真正的实现住在
 * `agent-sdk/src/utils/tokenEstimate.ts`，而 webview 只准从
 * `wave-agent-sdk/types` 与 `wave-agent-sdk/constants` 拿东西
 * （`scripts/check-sdk-surface.mjs` 的导入口白名单）。为了一个纯函数去新开一条
 * 子路径、把 SDK 公共面从 4 个入口变成 5 个，不值当 —— 2026-12-13 拍板重写一份。
 *
 * **比例必须与那边逐字一致**，否则界面上「这一轮流出了多少」会和上下文占用
 * 对不上：CJK 1 字符 ≈ 1 token、其它 4 字符 ≈ 1 token、JSON/JSONL/JSONC 2 字符
 * ≈ 1 token（工具入参本来就是半截 JSON）。改一边记得改另一边。
 */

// CJK Unified Ideographs + Extension A + Hiragana + Katakana + Hangul Syllables
const CJK_REGEX =
  /[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af]/g;

/**
 * 估算一段文本的 token 数。
 *
 * @param content - 要估的文本
 * @param ext - 扩展名（不带点），如 "ts"、"json"；不给就按普通文本算
 */
export function estimateTokens(content: string, ext?: string): number {
  const cjkCount = (content.match(CJK_REGEX) || []).length;
  const otherCount = content.length - cjkCount;
  const bytesPerToken =
    ext === "json" || ext === "jsonl" || ext === "jsonc" ? 2 : 4;
  return Math.ceil(cjkCount + otherCount / bytesPerToken);
}
