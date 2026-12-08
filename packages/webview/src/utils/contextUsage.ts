/**
 * 上下文用量的「一份可渲染视图」：百分比取整、格式化、阈值分档全在这里。
 *
 * 输入框底栏那枚用量环与对话信息栏的「上下文」卡是**同一个组件的两种 presentation**
 * （照 CC 桌面端的 `presentation: "ring" | "inline"`），`/context` 浮层也读同一份
 * 取词 —— 三处说的是同一个百分比，所以「42.4% 该写 42 还是 43」只能有一处答案。
 * 此前环按 `Math.ceil`、卡按 `Math.round` 各取一次整，同一个会话能同时出现 43% 与
 * 42%；现在两边都走 `toContextPercent`。
 *
 * 分档照 CC 桌面端：≥90 为 danger、≥75 为 warning，其余 normal（环的描边/数字与
 * 卡头那行文字同一条规则）。
 */

import { formatCompactTokens } from "./contextCategories";

/** 用量分档：环的描边与数字、卡头的百分比文字都按它取色。 */
export type ContextUsageLevel = "normal" | "warning" | "danger";

/** 到这一档开始告警（对齐 CC 桌面端的 75）。 */
export const CONTEXT_USAGE_WARNING_PERCENT = 75;
/** 到这一档算危险（对齐 CC 桌面端的 90）。 */
export const CONTEXT_USAGE_DANGER_PERCENT = 90;
/** 离自动压缩不足这么多 token 时那行改说「即将自动压缩」—— CC 用的也是 30k 这个绝对值。 */
export const AUTO_COMPACT_SOON_TOKENS = 30_000;

/**
 * 卡底那颗「压缩对话」从这一档百分比开始出现：**用量不到半个窗口时整行都不渲染**
 * （不是置灰、不是留白，是连按钮带同行小字一起没有）。
 *
 * 阈值对齐 CC 桌面端：它的 rail 上下文卡把「给不给这颗按钮」算成
 * `contextPct >= minPct`（`~/github/claude-ai/c0e82e24a-qZNoISxv.js:2079` 的 `Jp`），
 * `minPct` 在 `sm` 里缺省 50（同文件 `:2122`）；不到阈值的档是 `{kind:"hidden"}`，
 * 卡底那一行因此整行不渲染（`c2d611398-7iyUUxTr.js:165`）。那颗按钮回答的是
 * 「快满了、要不要就地腾一下」，离窗口还有大半时它只是一颗常驻而没事可做的按钮
 * （spec desktop-session-rail.md 场景 25）。
 *
 * 判的是**取整后**的那个百分比（与卡头写出来的那个数同一个），所以界面里不会出现
 * 「卡头写 50% 而按钮没出现」这种自相矛盾。
 */
export const CONTEXT_COMPACT_VISIBLE_PERCENT = 50;

/**
 * 百分比收敛成能画的那个整数：**界面里唯一一处取整**。
 *
 * 缺省 / 非数给 `undefined`（读作「这一份没说」，不是 0），其余夹到 0–100 再四舍五入
 * —— 宿主按下窗口算出来的那一份本来就是整数，这里是给老宿主、手写用例与将来的
 * 小数来源兜底，同一份输入在环、卡、浮层三处必然得到同一个数。
 */
export function toContextPercent(percent?: number): number | undefined {
  if (percent === undefined || !Number.isFinite(percent)) return undefined;
  return Math.min(100, Math.max(0, Math.round(percent)));
}

/** 百分比落在哪一档（输入先按 `toContextPercent` 收敛，判的是用户看到的那个数）。 */
export function contextUsageLevel(percent: number): ContextUsageLevel {
  const value = toContextPercent(percent) ?? 0;
  if (value >= CONTEXT_USAGE_DANGER_PERCENT) return "danger";
  if (value >= CONTEXT_USAGE_WARNING_PERCENT) return "warning";
  return "normal";
}

/** 百分比文字，如 `42%`。 */
export function formatContextPercent(percent: number): string {
  return `${toContextPercent(percent) ?? 0}%`;
}

/** 环的 tooltip / aria-label：点明这个数是上下文用量。 */
export function formatContextUsageTooltip(percent: number): string {
  return `上下文已使用 ${toContextPercent(percent) ?? 0}%`;
}

/** 卡头摘要，如 `42% 已用`。 */
export function formatContextUsageSummary(percent: number): string {
  return `${formatContextPercent(percent)} 已用`;
}

/**
 * 「已用 / 窗口」那一行（紧凑写法，千分位留给浮层）。
 *
 * 窗口还没报上来（新会话首轮之前、老宿主只发 percent）时只给已用，反之只给窗口；
 * 两个都没有就是 `null` —— 宁缺一行，也不写「0 / 0」这种假数。
 */
export function formatContextTokensLine(
  usedTokens?: number,
  windowTokens?: number,
): string | null {
  if (usedTokens !== undefined && windowTokens !== undefined) {
    return `${formatCompactTokens(usedTokens)} / ${formatCompactTokens(
      windowTokens,
    )}`;
  }
  if (usedTokens !== undefined)
    return `已用 ${formatCompactTokens(usedTokens)}`;
  if (windowTokens !== undefined) {
    return `窗口 ${formatCompactTokens(windowTokens)}`;
  }
  return null;
}

/**
 * 「还有多少才自动压缩」那一行（绝对 token 数，spec core/message-compact.md
 * 「用量百分比的分母按端分工」：压缩阈值只以绝对 token 数出现，不折算第二个百分比）。
 *
 * 阈值来自构成报告（`ContextBreakdown.autoCompactThreshold`）—— 用量推送里没有
 * 它，所以取不到报告时这一行不出现（不是写 0）。剩余量按**上面那一行同一个已用数**
 * 算，两行不会一个说 12.3k 用了、另一个按旧数说还剩多少。
 */
export function formatAutoCompactRemaining(
  usedTokens?: number,
  autoCompactThreshold?: number,
): string | null {
  if (usedTokens === undefined || !Number.isFinite(usedTokens)) return null;
  if (autoCompactThreshold === undefined || !(autoCompactThreshold > 0)) {
    return null;
  }
  const remaining = autoCompactThreshold - usedTokens;
  if (remaining < AUTO_COMPACT_SOON_TOKENS) return "即将自动压缩";
  return `离自动压缩还有 ${formatCompactTokens(remaining)}`;
}

/** 环与卡共用的那份视图：两种 presentation 读的是同一个对象。 */
export interface ContextUsageView {
  /** 收敛后的整数百分比（0–100）。 */
  percent: number;
  level: ContextUsageLevel;
  /** `42%` */
  percentLabel: string;
  /** `上下文已使用 42%`（环的气泡与无障碍名） */
  tooltipLabel: string;
  /** `42% 已用`（卡头摘要） */
  summaryLabel: string;
  /** `12.3k / 200K`；缺字段时为 `null` */
  tokensLabel: string | null;
  /** 已用 tokens（原样透传，给「离自动压缩还有 N」用）。 */
  tokens?: number;
  /** 上下文窗口（原样透传）。 */
  window?: number;
}

/** 一份用量快照 → 能直接画的视图；用量未知（缺省 / 0）时没有视图。 */
export function describeContextUsage(usage: {
  percent?: number;
  tokens?: number;
  window?: number;
}): ContextUsageView | undefined {
  const percent = toContextPercent(usage.percent);
  // 0 与「未知」同义：宿主在压缩刚收尾时推的就是 0（spec ui/context-usage-indicator
  // 场景 4 与 desktop-session-rail 场景 46/88），照数字画就是一张「0%」的假卡。
  if (percent === undefined || percent <= 0) return undefined;
  return {
    percent,
    level: contextUsageLevel(percent),
    percentLabel: formatContextPercent(percent),
    tooltipLabel: formatContextUsageTooltip(percent),
    summaryLabel: formatContextUsageSummary(percent),
    tokensLabel: formatContextTokensLine(usage.tokens, usage.window),
    tokens: usage.tokens,
    window: usage.window,
  };
}
