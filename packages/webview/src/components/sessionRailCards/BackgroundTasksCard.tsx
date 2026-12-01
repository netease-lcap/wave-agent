import React from "react";
import {
  SessionRailCard,
  SessionRailExpander,
  useRailExpansion,
  type SessionRailCardSlots,
} from "../SessionRailCard";
import type { BackgroundTaskSummary } from "../../types";
import "../../styles/sessionRailCards/backgroundTasks.css";

/**
 * 对话信息栏的「后台任务」卡（spec desktop-session-rail.md「列里的一块内容」）。
 *
 * 标题行右边是运行中的数量，正文一行一条任务：描述单行省略、右边是状态字。这里
 * **只做摘要** —— 命令行、日志尾巴都在右侧面板的
 * 「后台任务」视图里，给了 `onOpen` 就把箭头交给卡片壳去开那块。
 *
 * 运行中的行尾还有一颗「停止」（spec 场景 53–56）：它发的是与面板里那颗**同一条**
 * 宿主命令，点下去先转圈并禁用，等宿主回执或任务快照落定再解除 —— 这两件事都在
 * `useBackgroundTaskStop` 里，卡只管画。按钮是定宽图标钮，且**每一行都占同一个槽**
 * （不能停的行留空）：状态字右端因此由槽左缘决定，运行中与已完成逐行对齐。
 *
 * 行首不放状态圆点：只有「运行中」的行有就会把任务名整体推右 12px，同一张卡里就
 * 对不齐了。状态靠任务名的文字色（非运行中压成次要色）与右侧状态字表达，运行中
 * 再多一颗停止钮 —— 三处都不占行首宽度。
 */
export interface BackgroundTasksCardProps extends SessionRailCardSlots {
  tasks: BackgroundTaskSummary[];
  /** 打开右侧面板的后台任务视图。 */
  onOpen?: () => void;
  /** 停一条任务。不给就不渲染「停止」按钮（纯摘要视图）。 */
  onStop?: (taskId: string) => void;
  /** 正在停的那一条：按钮换文案并禁用。同一时刻只会有一条（spec 场景 56）。 */
  stoppingId?: string | null;
  maxRows?: number;
}

/** 行尾那颗「停止」的图标：实心圆角方块（面板那颗是文字按钮，同一件事）。 */
const StopTaskIcon: React.FC = () => (
  <svg
    className="session-rail-task-icon"
    viewBox="0 0 12 12"
    aria-hidden="true"
    focusable="false"
  >
    <rect x="2.5" y="2.5" width="7" height="7" rx="1.5" fill="currentColor" />
  </svg>
);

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
  onStop,
  stoppingId,
  maxRows = DEFAULT_MAX_ROWS,
  onHide,
  onMoveUp,
  onMoveDown,
}) => {
  const limit = Math.max(0, maxRows);
  // 折起来的条数按限额算而不是按本次渲染了几行：展开态这一行变成「收起」，收起
  // 之后回到同一个 N。
  const hiddenCount = tasks.length - Math.min(tasks.length, limit);
  // 折行是卡内的临时状态（与产出卡 / 服务卡同一口径）：换会话时卡片重挂，回到
  // 默认收起。
  const [expanded, toggleExpanded] = useRailExpansion(hiddenCount);

  // 没有任务就不占位（卡片壳会跟着从列里消失）。
  if (tasks.length === 0) return null;

  const runningCount = tasks.filter((task) => task.status === "running").length;
  const visible = expanded ? tasks : tasks.slice(0, limit);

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
          <span className="session-rail-row-primary">{rowText(task)}</span>
          <span className="session-rail-row-secondary">
            {STATUS_LABEL[task.status]}
          </span>
          {/* 行尾恒定的操作槽：运行中放按钮，不能停的行留空。槽宽对所有行一样，
              所以状态字的右端在两种行上重合（对齐由构造保证，不看按钮文案多宽）。 */}
          {onStop && (
            <span className="session-rail-task-slot">
              {task.status === "running" && (
                <button
                  type="button"
                  className="session-rail-task-stop"
                  data-testid="session-rail-background-task-stop"
                  data-stopping={stoppingId === task.id ? "true" : undefined}
                  aria-label={
                    stoppingId === task.id ? "正在停止任务" : "停止任务"
                  }
                  title={stoppingId === task.id ? "正在停止" : "停止任务"}
                  disabled={stoppingId === task.id}
                  onClick={() => onStop(task.id)}
                >
                  {stoppingId === task.id ? (
                    <span
                      className="session-rail-task-spinner"
                      data-testid="session-rail-background-task-stop-spinner"
                    />
                  ) : (
                    <StopTaskIcon />
                  )}
                </button>
              )}
            </span>
          )}
        </div>
      ))}
      {hiddenCount > 0 && (
        <SessionRailExpander
          expanded={expanded}
          hiddenCount={hiddenCount}
          onToggle={toggleExpanded}
          testId="session-rail-background-task-more"
        />
      )}
    </SessionRailCard>
  );
};
