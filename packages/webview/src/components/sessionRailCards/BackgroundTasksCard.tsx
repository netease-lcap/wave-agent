import React from "react";
import { SessionRailCard, type SessionRailCardSlots } from "../SessionRailCard";
import type { BackgroundTaskSummary } from "../../types";
import "../../styles/sessionRailCards/backgroundTasks.css";

/**
 * 对话信息栏的「后台任务」卡（spec desktop-session-rail.md「列里的一块内容」）。
 *
 * 标题行右边是运行中的数量，正文一行一条任务：描述单行省略、右边是状态字，运行中的
 * 行首多一个静态圆点。这里**只做摘要** —— 命令行、日志尾巴、停止按钮都在右侧面板的
 * 「后台任务」视图里，给了 `onOpen` 就把箭头交给卡片壳去开那块。
 *
 * 圆点是静态的（没有动画、没有 spinner）：卡会随每次任务快照重绘，转圈的东西在这里
 * 读起来像页面卡住了。
 */
export interface BackgroundTasksCardProps extends SessionRailCardSlots {
  tasks: BackgroundTaskSummary[];
  /** 打开右侧面板的后台任务视图。 */
  onOpen?: () => void;
  maxRows?: number;
}

const DEFAULT_MAX_ROWS = 4;

/** 状态文案（与面板列表同口径的四档）。 */
const STATUS_LABEL: Record<BackgroundTaskSummary["status"], string> = {
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  killed: "已停止",
};

/** 一行显示什么：子 Agent / 工作流有 description，shell 任务通常只有 command。 */
const rowText = (task: BackgroundTaskSummary): string =>
  task.description || task.command || task.type;

export const BackgroundTasksCard: React.FC<BackgroundTasksCardProps> = ({
  id = "backgroundTasks",
  tasks,
  onOpen,
  maxRows = DEFAULT_MAX_ROWS,
  onHide,
  onMoveUp,
  onMoveDown,
}) => {
  // 没有任务就不占位（卡片壳会跟着从列里消失）。
  if (tasks.length === 0) return null;

  const runningCount = tasks.filter((task) => task.status === "running").length;
  const visible = tasks.slice(0, Math.max(0, maxRows));
  const hiddenCount = tasks.length - visible.length;

  return (
    <SessionRailCard
      id={id}
      onHide={onHide}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
      title="后台任务"
      summary={
        runningCount > 0 ? `${runningCount} 个运行中` : `${tasks.length} 个`
      }
      onOpenPane={onOpen}
      openPaneLabel="打开后台任务"
    >
      {visible.map((task) => (
        <div
          key={task.id}
          className="session-rail-row session-rail-row--static session-rail-background-task-row"
          data-testid="session-rail-background-task-row"
          data-status={task.status}
          title={rowText(task)}
        >
          {task.status === "running" && (
            <span
              className="session-rail-background-task-dot"
              data-testid="session-rail-background-task-dot"
              aria-hidden="true"
            />
          )}
          <span className="session-rail-row-primary">{rowText(task)}</span>
          <span className="session-rail-row-secondary">
            {STATUS_LABEL[task.status]}
          </span>
        </div>
      ))}
      {hiddenCount > 0 && (
        <div
          className="session-rail-empty"
          data-testid="session-rail-background-task-more"
        >
          还有 {hiddenCount} 个
        </div>
      )}
    </SessionRailCard>
  );
};
