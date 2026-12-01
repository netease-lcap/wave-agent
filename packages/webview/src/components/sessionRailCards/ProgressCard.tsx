import React from "react";
import { SessionRailCard, type SessionRailCardSlots } from "../SessionRailCard";
import "../../styles/sessionRailCards/progress.css";

/**
 * 对话信息栏的「进度」卡（spec desktop-session-rail.md「列里的一块内容」）。
 *
 * 数据是当前会话最后一份待办清单：标题行右边是「已完成/总数」，正文一行一条，状态
 * 用行首字形区分 —— 已完成（勾、删除线、次要色）、进行中（实心点、主题 accent）、
 * 待办（空心圈、次要色）。列只有 280 宽，所以每行单行省略；条数**不设上限**——
 * Claude Code 的进度卡也是把 steps 全列、不折行，理由是整个清单本来就是这张卡要
 * 说的事，折起来反而看不到还剩什么。
 */
export interface ProgressCardProps extends SessionRailCardSlots {
  todos: Array<{
    content: string;
    status: "pending" | "in_progress" | "completed";
  }>;
}

/** 行首字形与主对话流清单块同一套，不另画矢量图标。 */
const STATUS_GLYPH: Record<"pending" | "in_progress" | "completed", string> = {
  completed: "✓",
  in_progress: "●",
  pending: "○",
};

export const ProgressCard: React.FC<ProgressCardProps> = ({
  id = "progress",
  todos,
  onHide,
  onMoveUp,
  onMoveDown,
}) => {
  // 没有内容就不占位：空壳会让整列多出一条分隔线和一个空标题。
  if (todos.length === 0) return null;

  const completedCount = todos.filter(
    (item) => item.status === "completed",
  ).length;
  return (
    <SessionRailCard
      id={id}
      onHide={onHide}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
      title="进度"
      summary={`${completedCount}/${todos.length}`}
    >
      {todos.map((item, index) => (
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
    </SessionRailCard>
  );
};
