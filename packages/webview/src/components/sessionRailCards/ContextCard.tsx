import React from "react";
import type { ContextBreakdown } from "wave-agent-sdk/types";
import { SessionRailCard, type SessionRailCardSlots } from "../SessionRailCard";
import {
  categoryColor,
  categoryLabel,
  formatCompactTokens,
  legendRows,
} from "../../utils/contextCategories";
import { formatClock } from "../../utils/formatClock";
import "../../styles/sessionRailCards/context.css";

/**
 * 对话信息栏「上下文」卡（spec desktop-session-rail.md「列里的一张卡」与「上下文
 * 卡里直接看构成、就地压缩」场景 75–81）。
 *
 * 卡里放三样：用量条（有构成报告时是分段条）、一行「已用 / 窗口」tokens、以及分类
 * 图例（≤6 行）；卡头只写百分比文字，**不**再配一枚迷你用量指示器 —— 正文那条说的
 * 就是同一个数，卡头再画一遍等于把「42%」表达两次。构成明细只到「分类一行」—— 逐条
 * 清单在 `/context` 浮层，280 宽里摊开清单会把这张卡变成一张吃满整列的清单卡（见
 * 规格「非目标」）。分类的名字与颜色都取自 `utils/contextCategories`，与浮层同一套。
 *
 * 卡头只留折叠开关（spec 场景 83）：卡头**只有一颗箭头**，就是标题旁那颗折叠开关 ——
 * 不再挂「打开面板」那颗箭头。上下文卡也不是一个右侧面板的入口：那颗箭头按下去打开
 * 的是输入框上方的「上下文窗口」浮层，与折叠箭头同族并排、落点却不同，用户照着折叠
 * 去点就被一个浮层挡住（2026-12-01 现场反馈）。卡里也不另放「完整明细」：逐条清单从
 * 用量环 / `/context` 进 —— CC 桌面端的 rail 卡底也只有「压缩对话」，没有第二个通往
 * 明细的箭头（同日裁定「CC 没有我们也不要有」）。
 *
 * 卡片自己不取数，只画调用方给的数：用量来自宿主推送的那一份（百分比、条、tokens
 * 行同一来源），构成报告由调用方另取（缺了就退回单色条，见场景 77）。
 *
 * usedPercent 缺省或为 0 都整卡不渲染（返回 null）：列里「没数据不占位」由调用方
 * 的条件包裹负责（spec desktop-session-rail.md 场景 8），这里再兜一层，避免接线时
 * 先渲染出一个空盒子。0 是「没有数据」而不是「用了 0%」——压缩刚结束、还没有新一轮
 * 响应时宿主推的就是 0，照它画就是一张「0% 已用」的假卡。
 */
export interface ContextCardProps extends SessionRailCardSlots {
  usedPercent?: number; // 0–100
  usedTokens?: number;
  windowTokens?: number;
  /** 宿主算好的构成报告；缺省 = 只画单色用量条 + tokens 行（场景 78）。 */
  breakdown?: ContextBreakdown;
  /**
   * 这份报告的取数时刻（ms）：卡里那行「最后更新 {time}」读它（场景 86）。
   * 缺省 = 调用方没给时刻，那时整行不画 —— 宁可少一行，也不写一个编出来的时间。
   */
  breakdownAt?: number;
  /**
   * 这一轮还在进行（生成 / 压缩中）：那一行改说「本轮结束后自动刷新」，与
   * `/context` 浮层底部同一档文案。
   */
  refreshAfterTurn?: boolean;
  /** 「压缩对话」：与敲 `/compact`（不带附加指令）发的是同一条请求（场景 79）。 */
  onCompact?: () => void;
}

/** 百分比夹到 0–100 并取整：小数、越界值都收敛成一个能画条的数。 */
function clampPercent(percent: number): number {
  if (!Number.isFinite(percent)) return 0;
  return Math.min(100, Math.max(0, Math.round(percent)));
}

/** 卡头摘要里的百分比，如 42%。 */
function formatPercent(percent: number): string {
  return `${clampPercent(percent)}%`;
}

/**
 * 「已用 / 窗口」那一行（紧凑写法，千分位留给浮层）。窗口还没报上来（新会话首轮
 * 之前）时只给已用，反之只给窗口；两个都没有就不出这一行 —— 宁缺一行，也不写
 * 「0 / 0」这种假数。
 */
function tokensLabel(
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
 * 分段条的段。窗口未知或报告里没有任何体积（都是「没有可用构成」）时退回单色条：
 * 那时按分类切出来的段全是 0，画出来是一条空轨道，比现状更差。
 */
function canSegment(
  breakdown?: ContextBreakdown,
): breakdown is ContextBreakdown {
  return (
    breakdown !== undefined &&
    breakdown.contextWindow > 0 &&
    breakdown.categories.some((category) => category.tokens > 0)
  );
}

export const ContextCard: React.FC<ContextCardProps> = ({
  id = "context",
  usedPercent,
  usedTokens,
  windowTokens,
  breakdown,
  breakdownAt,
  refreshAfterTurn,
  onCompact,
  onHide,
  onMoveUp,
  onMoveDown,
}) => {
  // 0 / NaN 与缺省同义（都是「没有数据」），不能照数字画。写成 `!(x > 0)` 而不是
  // `x <= 0`：NaN 也要落进「不渲染」这一档。
  if (usedPercent === undefined || !(usedPercent > 0)) return null;
  const percent = clampPercent(usedPercent);
  const tokens = tokensLabel(usedTokens, windowTokens);
  const segmented = canSegment(breakdown);
  const rows = segmented
    ? legendRows(breakdown.categories, breakdown.contextWindow)
    : [];
  return (
    <SessionRailCard
      id={id}
      onHide={onHide}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
      title="上下文"
      // 卡头只写百分比，**不**再配一枚迷你用量条：正文那条（分段条 / 单色条）说的
      // 就是同一件事，卡头再来一枚只是把同一个百分比画两遍。折叠态也不靠它 ——
      // 那一行字本来就留在卡头上。
      summary={`${formatPercent(usedPercent)} 已用`}
    >
      {segmented ? (
        <div
          className="session-rail-context-meter"
          data-testid="session-rail-context-meter"
          role="img"
          aria-label="上下文占用"
        >
          {breakdown.categories.map((category) => (
            <div
              key={category.id}
              className="session-rail-context-segment"
              style={{
                flexGrow: Math.max(category.tokens, 0),
                backgroundColor: categoryColor(category.id),
              }}
              title={`${categoryLabel(category)}: ${category.tokens} tokens`}
            />
          ))}
        </div>
      ) : (
        <div
          className="session-rail-context-meter"
          data-testid="session-rail-context-meter"
          role="progressbar"
          aria-label="上下文用量"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <div
            className="session-rail-context-meter-fill"
            data-testid="session-rail-context-meter-fill"
            style={{ width: `${percent}%` }}
          />
        </div>
      )}
      {tokens !== null && (
        <div
          className="session-rail-context-tokens"
          data-testid="session-rail-context-tokens"
        >
          {tokens}
        </div>
      )}
      {rows.length > 0 && (
        <div
          className="session-rail-context-legend"
          data-testid="session-rail-context-legend"
        >
          {rows.map((row) => (
            <div
              className="session-rail-context-legend-row"
              key={row.key}
              data-testid={`session-rail-context-category-${row.key}`}
            >
              <span
                className="session-rail-context-legend-swatch"
                style={{ backgroundColor: row.color }}
              />
              <span className="session-rail-context-legend-name">
                {row.label}
              </span>
              <span className="session-rail-context-legend-tokens">
                {formatCompactTokens(row.tokens)}
              </span>
              <span className="session-rail-context-legend-percent">
                {row.percent}
              </span>
            </div>
          ))}
        </div>
      )}
      {segmented && breakdownAt !== undefined && (
        <div
          className="session-rail-context-updated"
          data-testid="session-rail-context-updated"
        >
          最后更新 {formatClock(new Date(breakdownAt))}。
          {refreshAfterTurn ? "本轮结束后自动刷新。" : "发一条消息即可刷新。"}
        </div>
      )}
      {/* 卡底只有「压缩对话」这一颗（场景 79/80/83）：卡里不另放明细入口，逐条清单
          从用量环 / `/context` 进 —— CC 桌面端的 rail 卡底也是这一颗。 */}
      {onCompact && (
        <button
          type="button"
          className="session-rail-context-compact"
          data-testid="session-rail-context-compact"
          onClick={onCompact}
        >
          压缩对话
        </button>
      )}
    </SessionRailCard>
  );
};
