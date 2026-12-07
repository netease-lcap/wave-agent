import React from "react";
import {
  handleRailRowKeyDown,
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
 * 标题行右边是进行中的条数（一条都没有就不写数量，场景 86），正文**只列进行中**
 * 的任务（场景 85）：一行一条，描述单行省略；已结束的三种状态不逐条占行，在卡底
 * 折成一行「N 个已完成」。这里
 * **只做摘要** —— 命令行、日志尾巴都在右侧面板的
 * 「后台任务」视图里，**点一行**就直接进那条任务的详情（规格场景 79；卡头不挂
 * 「打开面板」箭头，见场景 81 —— 对齐 CC 桌面端：它的行是 button、点开该任务）。
 *
 * 运行中的行尾还有一颗「停止」（spec 场景 57–60）：它发的是与面板里那颗**同一条**
 * 宿主命令，点下去先转圈并禁用，等宿主回执或任务快照落定再解除 —— 这两件事都在
 * `useBackgroundTaskStop` 里，卡只管画。按钮是定宽图标钮，且**每一行都占同一个槽**
 * （不能停的行留空）：状态字右端因此由槽左缘决定，运行中与已完成逐行对齐。
 *
 * 行首是类型图标（场景 83）：每行都有、固定 14px 列，所以任务名的左缘逐行对齐；
 * 状态只靠行尾的状态字与那颗停止钮表达，不占行首宽度。
 */
export interface BackgroundTasksCardProps extends SessionRailCardSlots {
  tasks: BackgroundTaskSummary[];
  /** 点某一行：打开右侧面板并直接进这条任务的详情（不启动、也不停止它）。 */
  onOpenTask?: (taskId: string) => void;
  /** 点卡底那行「N 个已完成」：打开右侧面板的任务列表（不定位到某一条）。 */
  onOpenFinished?: () => void;
  /** 停一条任务。不给就不渲染「停止」按钮（纯摘要视图）。 */
  onStop?: (taskId: string) => void;
  /** 正在停的那一条：按钮换文案并禁用。同一时刻只会有一条（spec 场景 58）。 */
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

/**
 * 行首的类型图标（规格场景 83）：按任务类型取字形，只回答「这条任务是什么」，
 * 不表达状态（运行中不换形状、不叠角标、不加转圈）。
 *
 * 语义照 CC 桌面端的 `dX(row)` 三档映射（`local_bash`→`CommandLine`、其余 task→
 * `AgentsSimple`、loop→`Clock`），但 CC 那套是它自己的图标集，字形抄不过来 ——
 * 我方落到本仓已装的 `@vscode/codicons`（`packages/webview/src/index.tsx` 引了
 * `codicon.css`，634 个字形），插件端与面板工具条用的是同一套。
 *
 * 三档挑的是 14px 下还认得出的字形：`terminal`（方框里 `>_`）、`robot`（机器人
 * 头）、`type-hierarchy-sub`（三人形节点树）。没用 `codicon-agent` —— 它是左右
 * 尖括号，14px 下缩成一个菱形，会被读成「代码」而不是「代理」。
 */
const TASK_KIND_ICON: Record<BackgroundTaskSummary["type"], string> = {
  shell: "codicon-terminal",
  subagent: "codicon-robot",
  workflow: "codicon-type-hierarchy-sub",
};

/** 一行显示什么：子 Agent / 工作流有 description，shell 任务通常只有 command。 */
const rowText = (task: BackgroundTaskSummary): string =>
  task.description || task.command || task.type;

export const BackgroundTasksCard: React.FC<BackgroundTasksCardProps> = ({
  id = "backgroundTasks",
  tasks,
  onOpenTask,
  onOpenFinished,
  onStop,
  stoppingId,
  maxRows = DEFAULT_MAX_ROWS,
  onHide,
  onMoveUp,
  onMoveDown,
}) => {
  const limit = Math.max(0, maxRows);
  // 卡内只列**进行中**的（场景 85）：已结束的三种状态不逐条占行，折成卡底那一行
  // 汇总。分成两拨之后，折行的 N 与卡头的计数都只按进行中算 —— 否则「还有 2 个」
  // 展开出来会混进已完成的行，卡头的「N 个运行中」也会把跑完的算进去。
  const runningTasks = tasks.filter((task) => task.status === "running");
  // 折起来的条数按限额算而不是按本次渲染了几行：展开态这一行变成「收起」，收起
  // 之后回到同一个 N。
  const hiddenCount =
    runningTasks.length - Math.min(runningTasks.length, limit);
  // 折行是卡内的临时状态（与产出卡 / 服务卡同一口径）：换会话时卡片重挂，回到
  // 默认收起。
  const [expanded, toggleExpanded] = useRailExpansion(hiddenCount);

  // 没有任务就不占位（卡片壳会跟着从列里消失）。
  if (tasks.length === 0) return null;

  const finishedCount = tasks.length - runningTasks.length;
  const failedCount = tasks.filter((task) => task.status === "failed").length;
  const visible = expanded ? runningTasks : runningTasks.slice(0, limit);

  // 卡底汇总行的内容（场景 85）：集合图标 + 条数 + 失败数。有回调时整行是按钮，
  // 没有（纯摘要视图）时保留信息、去掉可点性。
  const finishedRow = (
    <>
      <i
        className="codicon codicon-history session-rail-task-kind-icon"
        aria-hidden="true"
      />
      <span className="session-rail-row-primary">{finishedCount} 个已完成</span>
      {failedCount > 0 && (
        <span className="session-rail-row-secondary session-rail-finished-tasks-failed">
          {failedCount} 个失败
        </span>
      )}
    </>
  );

  return (
    <SessionRailCard
      id={id}
      onHide={onHide}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
      title="后台任务"
      summary={
        // 场景 86：一条进行中的都没有时不写数量 —— 卡底那行汇总已经写着条数，
        // 280 宽里再写一遍就是同一信息出现两次。
        runningTasks.length > 0 ? `${runningTasks.length} 个运行中` : null
      }
    >
      {visible.map((task) => (
        <div
          key={task.id}
          className="session-rail-row session-rail-background-task-row"
          data-testid="session-rail-background-task-row"
          data-status={task.status}
          // 整行是「进这一条的详情」的热区（与服务卡同一套写法）：行内还有一颗
          // 「停止」按钮，button 套 button 不合法，所以行用 div + role/tabIndex。
          role="button"
          tabIndex={0}
          aria-label={`${rowText(task)} ${STATUS_LABEL[task.status]}`}
          title={rowText(task)}
          onClick={() => onOpenTask?.(task.id)}
          onKeyDown={(event) =>
            handleRailRowKeyDown(event, () => onOpenTask?.(task.id))
          }
        >
          <i
            className={`codicon ${TASK_KIND_ICON[task.type]} session-rail-task-kind-icon`}
            aria-hidden="true"
          />
          <span className="session-rail-row-primary">{rowText(task)}</span>
          <span className="session-rail-row-secondary">
            {STATUS_LABEL[task.status]}
          </span>
          {/* 行尾恒定的操作槽。卡里只列进行中的行（场景 85），所以这个槽现在恒
              有按钮；这里照旧判一次 status，是把「只给运行中的任务显示停止」这条
              口径留在渲染处，不靠上游过滤兜着。槽宽对所有行一样，状态字的右端
              因此由槽左缘决定，与按钮文案多宽无关。 */}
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
                  onClick={(event) => {
                    // 行本身是「进详情」的热区：不拦住冒泡，一次点击会既停任务
                    // 又开面板（与服务卡那颗同一条）。
                    event.stopPropagation();
                    onStop(task.id);
                  }}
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
      {/* 卡底那行汇总：已结束的一批不逐条占行（场景 85），点它打开面板的任务列表
          —— 落在列表态，不定位到某一条（逐条详情还是点那条任务才进）。 */}
      {finishedCount > 0 &&
        (onOpenFinished ? (
          <button
            type="button"
            className="session-rail-row session-rail-finished-tasks"
            data-testid="session-rail-finished-tasks"
            onClick={onOpenFinished}
          >
            {finishedRow}
          </button>
        ) : (
          <div
            className="session-rail-row session-rail-row--static session-rail-finished-tasks"
            data-testid="session-rail-finished-tasks"
          >
            {finishedRow}
          </div>
        ))}
    </SessionRailCard>
  );
};
