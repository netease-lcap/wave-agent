/**
 * 紧凑 token 数：`1234 → 1.2k` / `1000 → 1k` / `999950 → 1M` / `1.2M` / `1.5B`。
 *
 * 与 CC 同一口径：CLI 走 `utils/format.ts` 的 `formatNumber`/`formatTokens`
 * （`Intl.NumberFormat` 的 `compact` 再 `toLowerCase()`，≥1000 留一位小数），
 * 桌面端折叠卡走 claude.ai 前端 `shared-8` 的 `EF`/`DF` —— 两家都是「一位小数、
 * 去掉 `.0`、满一千升一档」，所以 999,950 写 `1M` 而不是 `1000k`，单位是小写 `k`。
 *
 * webview 侧有一份同样的实现（`utils/contextCategories.ts` 的
 * `formatCompactTokens`）：两个包各留一份，不为一个纯函数扩 SDK 公共面。
 */
export function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens)) return "0";
  const value = Math.round(tokens);
  const abs = Math.abs(value);
  if (abs < 1000) return String(value);
  const sign = value < 0 ? "-" : "";
  const scaled = (size: number) => `${sign}${trimZero(abs / size)}`;
  if (abs >= 1e9) return `${scaled(1e9)}B`;
  if (abs >= 1e6) {
    return Number(trimZero(abs / 1e6)) >= 1e3
      ? `${scaled(1e9)}B`
      : `${scaled(1e6)}M`;
  }
  return Number(trimZero(abs / 1e3)) >= 1e3
    ? `${scaled(1e6)}M`
    : `${scaled(1e3)}k`;
}

/** 去掉 `1.0` 那种尾零，只留一位小数。 */
function trimZero(value: number): string {
  const text = value.toFixed(1);
  return text.endsWith(".0") ? text.slice(0, -2) : text;
}
