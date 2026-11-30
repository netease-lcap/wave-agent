import React from "react";
import { SessionRailCard, type SessionRailCardSlots } from "../SessionRailCard";
import "../../styles/sessionRailCards/context.css";

/**
 * 对话信息栏「上下文」卡（spec desktop-session-rail.md「列里的一张卡」）。
 *
 * 这一列只有 280 宽，所以卡里只放三样：标题行的百分比摘要、一条用量条、一行
 * 「已用 / 窗口」tokens。构成明细（分类、MCP / 技能占比…）在右侧面板，由
 * onOpenPanel 交出去 —— 卡片自己不取数，只画调用方给的数。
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
  onOpenPanel?: () => void; // 面板里有上下文详情
}

/** 千分位分组的整数 tokens，如 12,345（与 /context 浮层同一口径）。 */
export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens)) return "0";
  return Math.round(tokens).toLocaleString("en-US");
}

/** 百分比夹到 0–100 并取整：小数、越界值都收敛成一个能画条的数。 */
function clampPercent(percent: number): number {
  if (!Number.isFinite(percent)) return 0;
  return Math.min(100, Math.max(0, Math.round(percent)));
}

/** 摘要里的百分比，如 42%。 */
export function formatPercent(percent: number): string {
  return `${clampPercent(percent)}%`;
}

/**
 * 「已用 / 窗口」那一行。窗口还没报上来（新会话首轮之前）时只给已用，反之只给
 * 窗口；两个都没有就不出这一行 —— 宁缺一行，也不写「0 / 0 tokens」这种假数。
 */
function tokensLabel(
  usedTokens?: number,
  windowTokens?: number,
): string | null {
  if (usedTokens !== undefined && windowTokens !== undefined) {
    return `${formatTokenCount(usedTokens)} / ${formatTokenCount(
      windowTokens,
    )} tokens`;
  }
  if (usedTokens !== undefined) {
    return `已用 ${formatTokenCount(usedTokens)} tokens`;
  }
  if (windowTokens !== undefined) {
    return `窗口 ${formatTokenCount(windowTokens)} tokens`;
  }
  return null;
}

export const ContextCard: React.FC<ContextCardProps> = ({
  id = "context",
  usedPercent,
  usedTokens,
  windowTokens,
  onOpenPanel,
  onHide,
  onMoveUp,
  onMoveDown,
}) => {
  // 0 / NaN 与缺省同义（都是「没有数据」），不能照数字画。写成 `!(x > 0)` 而不是
  // `x <= 0`：NaN 也要落进「不渲染」这一档。
  if (usedPercent === undefined || !(usedPercent > 0)) return null;
  const percent = clampPercent(usedPercent);
  const tokens = tokensLabel(usedTokens, windowTokens);
  return (
    <SessionRailCard
      id={id}
      onHide={onHide}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
      title="上下文"
      summary={`${formatPercent(usedPercent)} 已用`}
      onOpenPane={onOpenPanel}
      openPaneLabel="打开面板"
    >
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
      {tokens !== null && (
        <div
          className="session-rail-context-tokens"
          data-testid="session-rail-context-tokens"
        >
          {tokens}
        </div>
      )}
    </SessionRailCard>
  );
};
