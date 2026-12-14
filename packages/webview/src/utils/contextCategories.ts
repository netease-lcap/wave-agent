/**
 * 上下文构成的取词与配色：`/context` 浮层与对话信息栏的上下文卡共用这一份。
 *
 * 两处显示的是**同一份** `ContextBreakdown`，所以「哪个分类用什么颜色、中文名叫
 * 什么、百分比和 tokens 怎么写」只能有一份 —— 分头写必然漂移（浮层换了个色，列里
 * 的条还是旧的那一个，同一个分类在两处两个名字）。
 *
 * 判据仍是 `id` / `kind`，绝不用 `name`：SDK 下发的 `name` 是英文，且被 CLI 的
 * `/context` 报告共用（`formatContextBreakdown` 的输出与它的测试钉着原文），所以
 * 中文化只在这一层按 `id` 映射，遇到未知 id 退回 SDK 的名字。
 */

import type { ContextCategory } from "wave-agent-sdk/types";

/** 分类色块：`used` 按 `id` 分色，`buffer` / `free` 两档灰。未知 id 落到这里。 */
const CATEGORY_COLORS: Record<string, string> = {
  systemPrompt: "#8b7bd8",
  systemTools: "#5a9bd5",
  mcpTools: "#4bb3a5",
  memory: "#d8a657",
  skills: "#b5838d",
  agents: "#7a9e7e",
  messages: "#e07a5f",
  buffer: "#6b6b6b",
  free: "#2f2f2f",
};

/** 未知分类 / 「其他（N 项）」那一行的色块。 */
const OTHER_COLOR = "#555";

/** 分类显示名（按 `id`）：与浮层同一套，两处不各立一个名字。 */
const CATEGORY_LABELS: Record<string, string> = {
  systemPrompt: "系统提示词",
  systemTools: "系统工具",
  mcpTools: "MCP 工具",
  memory: "记忆文件",
  skills: "技能",
  agents: "自定义代理",
  messages: "对话消息",
  buffer: "自动压缩预留",
  free: "剩余空间",
};

export function categoryColor(id: string): string {
  return CATEGORY_COLORS[id] ?? OTHER_COLOR;
}

export function categoryLabel(category: ContextCategory): string {
  return CATEGORY_LABELS[category.id] ?? category.name;
}

/** 千分位分组的整数 tokens，如 12,345（浮层那种精确读数）。 */
export function formatTokens(tokens: number): string {
  return tokens.toLocaleString("en-US");
}

/** 去掉 `1.0` 那种尾零，只留一位小数。 */
function trimZero(value: number): string {
  const text = value.toFixed(1);
  return text.endsWith(".0") ? text.slice(0, -2) : text;
}

/**
 * 紧凑 tokens：`1234 → 1.2k` / `1000 → 1k` / `999950 → 1M` / `1.2M` / `1.5B` ——
 * 列里扫一眼的那一档。千分位留给浮层（那里是精确读数），卡里写 `12,345` 只会在
 * 280 宽里挤掉别的字。
 *
 * 与 CC 桌面端同一口径（claude.ai 前端 `shared-8` 里那个 `EF`/`DF`：≥1000 留一位
 * 小数、去掉结尾 `.0`，四舍五入后满一千就升一档 —— 所以 999,950 写 `1M` 而不是
 * `1000k`），单位是小写 `k`，高档是 `M` / `B`。
 */
export function formatCompactTokens(tokens: number): string {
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

/** `tokens` 占窗口的百分比文本，如 `83.5% `；窗口未知给 `—`。 */
export function sharePercentLabel(tokens: number, window: number): string {
  if (!(window > 0)) return "—";
  const percent = (tokens / window) * 100;
  if (percent > 0 && percent < 0.1) return "<0.1%";
  return `${percent.toFixed(1)}%`;
}

/**
 * 一行图例的百分比：`free` / `buffer` 不占对话可用量，给 `—`（spec
 * commands/context-command.md 场景 2）。
 */
export function percentLabel(
  category: ContextCategory,
  window: number,
): string {
  if (category.kind !== "used") return "—";
  return sharePercentLabel(category.tokens, window);
}

/** 图例的一行：列里那张卡的空间只够这四个格子。 */
export interface ContextLegendRow {
  key: string;
  label: string;
  color: string;
  tokens: number;
  percent: string;
}

/**
 * 卡里的分类图例（spec desktop-session-rail.md 场景 77）。
 *
 * `used` 按体积降序 —— 列里只有几行，用户要的是「谁最大」；超过 `limit` 行时折成
 * 「前 `limit`-1 项 + 其他（N 项）」，tokens 取这几类的合计。`buffer` / `free` 不
 * 参与折叠、恒跟在末尾：它们是「条为什么没走满」的答案，折进去就没人解释得清了。
 */
export function legendRows(
  categories: ContextCategory[],
  window: number,
  limit = 6,
): ContextLegendRow[] {
  const row = (category: ContextCategory): ContextLegendRow => ({
    key: category.id,
    label: categoryLabel(category),
    color: categoryColor(category.id),
    tokens: category.tokens,
    percent: percentLabel(category, window),
  });
  const used = categories
    .filter((category) => category.kind === "used")
    .sort((a, b) => b.tokens - a.tokens);
  const rows = used.slice(0, used.length > limit ? limit - 1 : limit).map(row);
  if (used.length > limit) {
    const rest = used.slice(limit - 1);
    const tokens = rest.reduce((sum, category) => sum + category.tokens, 0);
    rows.push({
      key: "other",
      label: `其他（${rest.length} 项）`,
      color: OTHER_COLOR,
      tokens,
      percent: sharePercentLabel(tokens, window),
    });
  }
  for (const category of categories) {
    if (category.kind !== "used") rows.push(row(category));
  }
  return rows;
}
