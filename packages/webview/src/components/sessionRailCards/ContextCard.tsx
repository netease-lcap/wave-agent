import React from "react";
import type { ContextBreakdown } from "wave-agent-sdk/types";
import { SessionRailCard, type SessionRailCardSlots } from "../SessionRailCard";
import {
  categoryColor,
  categoryLabel,
  formatCompactTokens,
  legendRows,
} from "../../utils/contextCategories";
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
 * 用量还不知道时（宿主一次都没推过，或推来的就是 0 —— 压缩刚收尾就是这一档），
 * 卡片**不消失**，只把正文换成一行灰字（spec 场景 44/87）：卡头不写百分比，不画条、
 * 不画图例、不画 tokens 行，也不挂「压缩对话」。落成「卡消失几秒再回来」时，列里
 * 下面那几张卡会跟着上下跳一次（2026-12-02 现场反馈）；而 0 照数字画又是一张
 * 「0% 已用」的假卡 —— 两头都不对，只有换文案这一条路。空会话看不到这张卡是因为
 * 整列在新对话页不出现（场景 51），不是这张卡自己躲起来。
 *
 * 卡里**不**出现「最后更新 {time}／本轮结束后自动刷新」这类尾行（场景 86）：百分比
 * 是实时推的（每完成一次模型请求就一份），构成报告才是这一轮结束或发下一条消息时
 * 取一次，两种节奏写在同一行里就成了自相矛盾的话。
 */
export interface ContextCardProps extends SessionRailCardSlots {
  usedPercent?: number; // 0–100
  usedTokens?: number;
  windowTokens?: number;
  /** 宿主算好的构成报告；缺省 = 只画单色用量条 + tokens 行（场景 78）。 */
  breakdown?: ContextBreakdown;
  /**
   * 这一轮还在进行（生成 / 压缩中）：用量未知时那行灰字改说「下一次响应后显示新的
   * 用量。」，空闲时说「发送一条消息后显示用量。」—— 百分比是实时推的，压缩收尾后
   * 缺的只是「下一次请求的用量」，不是要等这一轮结束（场景 44）。
   */
  turnRunning?: boolean;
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
  turnRunning,
  onCompact,
  onHide,
  onMoveUp,
  onMoveDown,
}) => {
  // 用量还不知道：0 / NaN 与缺省同义（都还没有一个能画的数），不能照数字画，但也
  // **不**把整卡撤掉 —— 只把正文换成一行灰字（场景 44/87）。写成 `!(x > 0)` 而不是
  // `x <= 0`：NaN 也要落进这一档。这一档不写卡头摘要、不挂「压缩对话」：还没有一个
  // 数能说明为什么要压缩，而压缩往往刚刚发生过。
  if (usedPercent === undefined || !(usedPercent > 0)) {
    return (
      <SessionRailCard
        id={id}
        onHide={onHide}
        onMoveUp={onMoveUp}
        onMoveDown={onMoveDown}
        title="上下文"
      >
        <div
          className="session-rail-context-hint"
          data-testid="session-rail-context-hint"
        >
          {turnRunning
            ? "下一次响应后显示新的用量。"
            : "发送一条消息后显示用量。"}
        </div>
      </SessionRailCard>
    );
  }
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
