import React from "react";
import type { ContextBreakdown } from "wave-agent-sdk/types";
import { Tooltip } from "./Tooltip";
import {
  categoryColor,
  categoryLabel,
  formatCompactTokens,
  legendRows,
} from "../utils/contextCategories";
import {
  describeContextUsage,
  formatAutoCompactRemaining,
  type ContextUsageView,
} from "../utils/contextUsage";

/**
 * 上下文用量的**一个组件、两种摆放位置**（照 CC 桌面端的
 * `presentation: "ring" | "inline"`）：
 *
 * - `ring`：输入框底栏那枚 12–14px 的小环（点它开 `/context` 浮层）；
 * - `inline`：对话信息栏「上下文」卡的正文（分段条 + tokens 行 + 图例 + 压缩）。
 *
 * 百分比、tokens 写法、阈值分档全部来自 `utils/contextUsage` 的同一份视图 ——
 * 两个位置读的是同一个 `percent`，所以不会像此前那样一个 `ceil`、一个 `round`，
 * 把 42.4% 画成 43% 与 42% 两行。
 *
 * 卡片自己的壳（标题行、折叠、隐藏/上移/下移）不在这里：那是 rail 的卡片机制
 * （`SessionRailCard`），与「上下文用量怎么读」无关。`ContextCard` 是
 * `presentation="inline"` 的薄壳。
 */

/** 环的几何：viewBox 24×24 里半径 8 的那一圈。 */
const RING_RADIUS = 8;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/** 环这一种表现：composer 底栏那颗环。 */
export interface ContextUsageRingProps {
  presentation: "ring";
  /** 宿主算好的百分比（分母是上下文窗口）。 */
  percent?: number;
  /**
   * 环旁要不要写百分比。
   *
   * 桌面端**恒不写**（对齐 CC 桌面端：它的环本来就不带数字，这个数只在气泡、
   * rail 卡头与 `/context` 浮层里）。判据只看「是不是桌面端」，不看 rail 在不在屏
   * —— 按后者判过一版，rail 一出现/收起，数字随之消失/回来，看着像读数丢了。
   * 插件端（VS Code / JetBrains）与远控页没有 rail，环是那一屏上唯一的读数 ——
   * 那里照旧写。环没在屏上时（新对话页、用量未知）整块不渲染，与这个开关无关。
   */
  showPercent?: boolean;
  /** 浮层此刻是否开着（`aria-expanded`）。 */
  open?: boolean;
  onOpen: () => void;
  /** 环自己的节点：调用方用它取浮层锚点、并豁免「点外部关闭」。 */
  buttonRef?: React.Ref<HTMLButtonElement>;
}

/** 卡这一种表现：对话信息栏「上下文」卡的正文。 */
export interface ContextUsageInlineProps {
  presentation: "inline";
  percent?: number;
  tokens?: number;
  window?: number;
  /** 宿主那份构成报告；缺省 = 只画单色条 + tokens 行（spec 场景 78）。 */
  breakdown?: ContextBreakdown;
  /** 「压缩对话」：与敲 `/compact`（不带附加指令）发的是同一条请求。 */
  onCompact?: () => void;
  /**
   * 为什么这颗按钮此刻点不动（不传 = 可点）。
   *
   * 这一轮还在回复 / 压缩时给「这一轮结束后可用」：压缩会撞上正在进行的请求，
   * 没落地之前不给点。按钮**留在原位、只置灰** —— 直接把它藏起来会让卡底那行
   * 跟着忽隐忽现，用户以为卡坏了（对齐 CC 桌面端：`Yp` 在 `reason:"replying"` 档
   * 返回的是禁用态而不是 hidden，`~/github/claude-ai/c0e82e24a-qZNoISxv.js:2081`）。
   */
  compactDisabledReason?: string;
}

export type ContextUsageProps = ContextUsageRingProps | ContextUsageInlineProps;

const ContextUsageRing: React.FC<ContextUsageRingProps> = ({
  percent,
  showPercent = true,
  open,
  onOpen,
  buttonRef,
}) => {
  // 0 / NaN / 缺省都读作「还不知道」：整块不渲染，工具栏不留占位（spec
  // ui/context-usage-indicator 场景 4）。
  const view: ContextUsageView | undefined = describeContextUsage({ percent });
  if (!view) return null;
  return (
    <Tooltip text={view.tooltipLabel} position="top">
      <button
        type="button"
        ref={buttonRef}
        className={`compress-context-button is-${view.level}${
          showPercent ? "" : " is-icon-only"
        }`}
        data-context-usage-level={view.level}
        // 数字可以不画，但无障碍名与气泡始终带着它：屏幕阅读器与悬停都读得到。
        aria-label={view.tooltipLabel}
        aria-haspopup="dialog"
        aria-expanded={!!open}
        onClick={onOpen}
      >
        <svg
          className="compress-context-ring"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          {/* Track = full ring（设计师 0916：「100% 时应该是进度沾满，而不是半圈
              轨道」—— 原先是左半环 path，进度一旦超过 50% 就长到没有轨道的位置）。 */}
          <circle
            className="compress-context-ring-track"
            cx="12"
            cy="12"
            r={RING_RADIUS}
          />
          <circle
            className="compress-context-ring-fill"
            cx="12"
            cy="12"
            r={RING_RADIUS}
            strokeDasharray={`${(RING_CIRCUMFERENCE * view.percent) / 100} ${
              RING_CIRCUMFERENCE
            }`}
            // Mirror the circle so its stroke sweeps counter-clockwise from
            // 3 o'clock like the designer's.
            transform="scale(-1, 1) translate(-24, 0)"
          />
        </svg>
        {showPercent && (
          <span
            className="compress-context-pct"
            data-testid="context-usage-pct"
          >
            {view.percentLabel}
          </span>
        )}
      </button>
    </Tooltip>
  );
};

/**
 * 分段条的段。窗口未知或报告里没有任何体积（都是「没有可用构成」）时退回单色条：
 * 那时按分类切出来的段全是 0，画出来是一条空轨道，比单色条更差。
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

const ContextUsageInline: React.FC<ContextUsageInlineProps> = ({
  percent,
  tokens,
  window: windowTokens,
  breakdown,
  onCompact,
  compactDisabledReason,
}) => {
  const view = describeContextUsage({
    percent,
    tokens,
    window: windowTokens,
  });
  if (!view) return null;
  const segmented = canSegment(breakdown);
  const rows = segmented
    ? legendRows(breakdown.categories, breakdown.contextWindow)
    : [];
  // 「离自动压缩还有 N」按上面 tokens 行**同一个已用数**算；阈值只来自构成报告，
  // 所以取不到报告时这一行不出现（不写 0，也不自己造阈值）。
  const autoCompactLabel = formatAutoCompactRemaining(
    view.tokens ?? breakdown?.usedTokens,
    breakdown?.autoCompactThreshold,
  );
  return (
    <>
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
          aria-valuenow={view.percent}
        >
          <div
            className={`session-rail-context-meter-fill is-${view.level}`}
            data-testid="session-rail-context-meter-fill"
            style={{ width: `${view.percent}%` }}
          />
        </div>
      )}
      {view.tokensLabel !== null && (
        <div
          className="session-rail-context-tokens"
          data-testid="session-rail-context-tokens"
        >
          {view.tokensLabel}
        </div>
      )}
      {autoCompactLabel !== null && (
        <div
          className="session-rail-context-auto-compact"
          data-testid="session-rail-context-auto-compact"
        >
          {autoCompactLabel}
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
          从用量环 / `/context` 进 —— CC 桌面端的 rail 卡底也是这一颗。
          这一轮还在回复时**留在屏上但置灰**、悬停说原因（场景 6）；「用量不到半个
          窗口就整行不出现」那条闸在 ContextCard 里（它手里才有百分比的口径），
          所以这一层拿到 onCompact 就照画。 */}
      {onCompact && (
        <Tooltip
          text={compactDisabledReason ?? ""}
          position="top"
          className="session-rail-context-compact-tooltip"
          disabled={compactDisabledReason === undefined}
        >
          <button
            type="button"
            className="session-rail-context-compact"
            data-testid="session-rail-context-compact"
            disabled={compactDisabledReason !== undefined}
            onClick={onCompact}
          >
            压缩对话
          </button>
        </Tooltip>
      )}
    </>
  );
};

/**
 * 上下文用量的那个组件：`presentation` 决定摆在哪儿，取数与取词只在一处。
 */
export const ContextUsage: React.FC<ContextUsageProps> = (props) =>
  props.presentation === "ring" ? (
    <ContextUsageRing {...props} />
  ) : (
    <ContextUsageInline {...props} />
  );
