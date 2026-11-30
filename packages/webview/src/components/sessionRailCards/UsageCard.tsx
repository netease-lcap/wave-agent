import React from "react";
import { SessionRailCard, type SessionRailCardSlots } from "../SessionRailCard";
import { formatTokenCount } from "./ContextCard";
import "../../styles/sessionRailCards/usage.css";

/**
 * 对话信息栏「本次用量」卡（spec desktop-session-rail.md「列里的一张卡」）。
 *
 * 一行一个指标：输入 / 输出 / 缓存读三个 tokens 数，外加费用。耗时是这一列最
 * 常瞄的一眼，放进标题行摘要，不占正文一行。
 *
 * tokens 的格式化与「上下文」卡同一份（formatTokenCount）；所有字段都缺时整卡
 * 返回 null，不留空盒子。
 */
export interface UsageCardProps extends SessionRailCardSlots {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  durationMs?: number;
  costUsd?: number;
}

/**
 * 耗时：1.2s / 45s / 2m 3s。
 *
 * 一分钟以上按「整秒四舍五入后再拆分钟」，否则 119600ms 会显示成 1m 60s；
 * 十秒以上的整秒不带 .0（45s 而不是 45.0s）。
 */
export function formatDurationLabel(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${Math.round(ms / 100) / 10}s`;
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}

/**
 * 费用：一元以下给到 4 位小数（0.0123 → $0.0123，单次调用常常只有几千分之一
 * 元），一元以上两位小数够用（1.2345 → $1.23）。
 */
export function formatUsd(amount: number): string {
  const safe = Number.isFinite(amount) ? Math.max(amount, 0) : 0;
  return `$${safe.toFixed(safe < 1 ? 4 : 2)}`;
}

interface UsageMetric {
  key: string;
  label: string;
  value: string;
}

export const UsageCard: React.FC<UsageCardProps> = ({
  id = "usage",
  inputTokens,
  outputTokens,
  cacheReadTokens,
  durationMs,
  costUsd,
  onHide,
  onMoveUp,
  onMoveDown,
}) => {
  const metrics: UsageMetric[] = [];
  if (inputTokens !== undefined) {
    metrics.push({
      key: "input",
      label: "输入",
      value: `${formatTokenCount(inputTokens)} tokens`,
    });
  }
  if (outputTokens !== undefined) {
    metrics.push({
      key: "output",
      label: "输出",
      value: `${formatTokenCount(outputTokens)} tokens`,
    });
  }
  if (cacheReadTokens !== undefined) {
    metrics.push({
      key: "cache-read",
      label: "缓存读",
      value: `${formatTokenCount(cacheReadTokens)} tokens`,
    });
  }
  if (costUsd !== undefined) {
    metrics.push({ key: "cost", label: "费用", value: formatUsd(costUsd) });
  }
  // 「所有字段都缺」才算没内容；只剩耗时（正文一行都没有）也仍是有数据的一卡。
  if (metrics.length === 0 && durationMs === undefined) return null;
  return (
    <SessionRailCard
      id={id}
      onHide={onHide}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
      title="本次用量"
      summary={
        durationMs === undefined ? undefined : formatDurationLabel(durationMs)
      }
    >
      {metrics.map((metric) => (
        <div
          className="session-rail-row session-rail-row--static"
          data-testid={`session-rail-usage-${metric.key}`}
          key={metric.key}
        >
          <span className="session-rail-row-primary">{metric.label}</span>
          <span className="session-rail-row-secondary session-rail-usage-value">
            {metric.value}
          </span>
        </div>
      ))}
    </SessionRailCard>
  );
};
