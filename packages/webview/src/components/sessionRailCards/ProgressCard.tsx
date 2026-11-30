import React from "react";
import { SessionRailCard, type SessionRailCardSlots } from "../SessionRailCard";
import "../../styles/sessionRailCards/progress.css";

/**
 * 对话信息栏的「进度」卡（spec desktop-session-rail.md「列里的一块内容」）。
 *
 * 数据是当前会话最后一份待办清单：标题行右边是「已完成/总数」，正文一行一条，状态
 * 用行首字形区分 —— 已完成（勾、删除线、次要色）、进行中（实心点、主题 accent）、
 * 待办（空心圈、次要色）。列只有 280 宽，所以每行单行省略，超出 `maxRows` 的部分
 * 只报一个数量（「还有 N 项」），完整清单在主对话流的清单块里。
 */
export interface ProgressCardProps extends SessionRailCardSlots {
  todos: Array<{
    content: string;
    status: "pending" | "in_progress" | "completed";
  }>;
  maxRows?: number;
}

const DEFAULT_MAX_ROWS = 6;

/** 行首字形与主对话流清单块同一套，不另画矢量图标。 */
const STATUS_GLYPH: Record<"pending" | "in_progress" | "completed", string> = {
  completed: "✓",
  in_progress: "●",
  pending: "○",
};

export const ProgressCard: React.FC<ProgressCardProps> = ({
  id = "progress",
  todos,
  maxRows = DEFAULT_MAX_ROWS,
  onHide,
  onMoveUp,
  onMoveDown,
}) => {
  // 没有内容就不占位：空壳会让整列多出一条分隔线和一个空标题。
  if (todos.length === 0) return null;

  const completedCount = todos.filter(
    (item) => item.status === "completed",
  ).length;
  const visible = todos.slice(0, Math.max(0, maxRows));
  const hiddenCount = todos.length - visible.length;

  return (
    <SessionRailCard
      id={id}
      onHide={onHide}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
      title="进度"
      summary={`${completedCount}/${todos.length}`}
    >
      {visible.map((item, index) => (
        <div
          key={index}
          // 复用卡片壳的行样式（静态行版），省得自己再定一套间距与省略规则。
          className={`session-rail-row session-rail-row--static session-rail-progress-row session-rail-progress-row--${item.status}`}
          data-testid="session-rail-progress-row"
          data-status={item.status}
        >
          <span className="session-rail-progress-mark" aria-hidden="true">
            {STATUS_GLYPH[item.status]}
          </span>
          <span className="session-rail-row-primary">{item.content}</span>
        </div>
      ))}
      {hiddenCount > 0 && (
        <div
          className="session-rail-empty"
          data-testid="session-rail-progress-more"
        >
          还有 {hiddenCount} 项
        </div>
      )}
    </SessionRailCard>
  );
};
