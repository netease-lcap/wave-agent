import React from "react";
import {
  SessionRailCard,
  SessionRailExpander,
  useRailExpansion,
  type SessionRailCardSlots,
} from "../SessionRailCard";
import type { DevServerEntry, DevServerStatus } from "../../types";
import "../../styles/sessionRailCards/servers.css";

/**
 * 对话信息栏的「服务」卡（spec desktop/desktop-dev-servers.md 场景 1/4/6/8/10-13）。
 *
 * 只做「看一眼当前有哪些服务、它们什么状态、点一下看日志、顺手停掉」——
 * **卡上不提供任何启动入口**：起服务要么走面板头部的「服务」下拉，要么由 agent
 * 自己用 Bash / 后台任务起（规格「非目标」里那条「本卡不接管它们的进程」）。
 * 少了这个入口，误触一下也不会凭空起一个进程。
 *
 * 数据全由调用方给（已按当前会话工作根过滤好，场景 13），排序由本卡负责。
 */
export interface ServersCardProps extends SessionRailCardSlots {
  /** 已按当前会话工作根过滤好的服务（排序由本卡自己负责）。 */
  servers: DevServerEntry[];
  /** 打开右侧预览面板的「服务」视图（标题行/摘要点击）。 */
  onOpenPane?: () => void;
  /** 点某一行：打开预览面板并展开该服务日志（不启动任何进程）。 */
  onOpenLogs: (id: string) => void;
  /** 行尾「停止」按钮。 */
  onStop: (id: string) => void;
  /** 同目录下被跳过的坏配置条目数（规格场景 4 的底部灰字）。 */
  unavailableCount?: number;
  maxRows?: number; // 默认 4
}

/**
 * 正文默认显示多少行（规格场景 1：最多 4 行，超出折成「还有 N 个」；那一行是
 * 按钮，点一次全展开、再点收起）。
 */
const DEFAULT_MAX_ROWS = 4;

/**
 * 状态文案的唯一一张表（别在 JSX 里散落三元）：
 * - 运行中的行不写「运行中」，改写实际地址（见 `statusText`），这张表里那一档是
 *   端口还没上报时的兜底 —— 宁可写「运行中」，也不画一条 `localhost:undefined`；
 * - `stopped` 既覆盖「从未运行」也覆盖「用户停过」，对用户是同一件事：没在跑。
 */
const STATUS_LABEL: Record<DevServerStatus, string> = {
  running: "运行中",
  starting: "启动中",
  failed: "启动失败",
  exited: "已退出",
  stopped: "未运行",
};

/**
 * 行右端的字：运行中给 `localhost:<实际端口>`（`port` 而不是 `configuredPort` ——
 * 端口被占时会自动避让，卡片必须显示真正能点开的那个，场景 12），其余给状态字。
 */
const statusText = (entry: DevServerEntry): string =>
  entry.status === "running" && entry.port !== undefined
    ? `localhost:${entry.port}`
    : STATUS_LABEL[entry.status];

/**
 * 行 title：只在「这行还需要一句补充」时给。
 * - 失败：`error` 是唯一能指向原因的东西，行里放不下，收进悬停提示（场景 8）；
 * - 运行中且实际端口与配置端口不同：用户回头对 launch.json 时会以为配置写错了，
 *   这里点明「已改用」（场景 12）。
 * 其余行不给 title —— 名字与状态都写在行上了，再重复一遍只是噪音。
 */
const rowTitle = (entry: DevServerEntry): string | undefined => {
  if (entry.status === "failed" && entry.error) return entry.error;
  if (
    entry.status === "running" &&
    entry.port !== undefined &&
    entry.configuredPort !== undefined &&
    entry.configuredPort !== entry.port
  ) {
    return `配置端口 ${entry.configuredPort}，已改用 ${entry.port}`;
  }
  return undefined;
};

/**
 * 启动时间倒序：刚点的那条落在第一行。
 *
 * 从未启动过的（没有 `startedAt`）整组排在最后，而不是当成 0 混进时间序 —— 它们
 * 之间没有时间可比，塞进时间序会让「刚启动的那条」随无关条目新增而上下跳位。这
 * 一组内部保持调用方给的顺序（宿主按 launch.json 的声明顺序下发，那就是它们自然
 * 的次序）；`filter` 保序 + `sort` 是稳定排序，两句就够。
 */
const sortByStartedAt = (servers: DevServerEntry[]): DevServerEntry[] => {
  const started = servers.filter((entry) => entry.startedAt !== undefined);
  started.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  const idle = servers.filter((entry) => entry.startedAt === undefined);
  return [...started, ...idle];
};

/**
 * 键盘开日志。行的 `role="button"` / `tabIndex` 靠这里配套，光挂 `onClick` 的 div
 * 键盘用户打不开（规格场景 10 的「点某一行」不只指鼠标）。
 */
const handleRowKeyDown = (
  event: React.KeyboardEvent<HTMLElement>,
  openLogs: () => void,
): void => {
  // 事件会从行尾那颗「停止」冒上来（回车在按钮上本来就等于点击），那颗按钮有自己的
  // 按键行为，不能顺带把日志也打开 —— 只认落点就是行本身的按键。
  if (event.target !== event.currentTarget) return;
  if (event.key !== "Enter" && event.key !== " ") return;
  // 空格默认会滚动整列，回车在 role=button 上没有默认行为，一并挡掉。
  event.preventDefault();
  openLogs();
};

/**
 * 行尾「停止」。必须拦住冒泡：行本身是「打开日志」的热区，不拦的话一次点击会同时
 * 停掉服务并展开日志，用户看到的是两件事都发生了。
 */
const handleStopClick = (
  event: React.MouseEvent<HTMLButtonElement>,
  stop: () => void,
): void => {
  event.stopPropagation();
  stop();
};

export const ServersCard: React.FC<ServersCardProps> = ({
  id = "servers",
  servers,
  onOpenPane,
  onOpenLogs,
  onStop,
  unavailableCount = 0,
  maxRows = DEFAULT_MAX_ROWS,
  onHide,
  onMoveUp,
  onMoveDown,
}) => {
  const sorted = sortByStartedAt(servers);
  const limit = Math.max(1, Math.floor(maxRows));
  // 折起来的条数按限额算而不是按本次渲染了几行：展开态这一行变成「收起」，收起
  // 之后回到同一个 N。
  const hiddenCount = sorted.length - Math.min(sorted.length, limit);
  // 折行是卡内的临时状态（与产出卡同一口径）：换会话时卡片重挂，回到默认收起。
  const [expanded, toggleExpanded] = useRailExpansion(hiddenCount);

  // 空卡不渲染：`data-rail-section` 是整列「有没有内容」的判据，空壳会让列白占一格
  // （规格场景 3：没有配置时信息栏里不占位）。
  if (servers.length === 0) return null;

  const runningCount = servers.filter(
    (entry) => entry.status === "running",
  ).length;
  const visible = expanded ? sorted : sorted.slice(0, limit);

  return (
    <SessionRailCard
      id={id}
      title="服务"
      // 摘要只在有服务在跑时出现（与后台任务卡同一口径）：0 个运行中时这一格该留给
      // 「这张卡在说什么」，不是一句「0 个运行中」的假热闹。
      summary={runningCount > 0 ? `${runningCount} 个运行中` : undefined}
      onOpenPane={onOpenPane}
      openPaneLabel="打开服务"
      onHide={onHide}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
    >
      {visible.map((entry) => {
        // 「停止」只在真在跑（或正在起）时出现：其余状态没有进程可停，摆一颗按钮
        // 只会让人以为服务还活着。
        const canStop =
          entry.status === "running" || entry.status === "starting";
        return (
          <div
            key={entry.id}
            className="session-rail-row session-rail-servers-row"
            data-testid="servers-row"
            data-server-id={entry.id}
            data-status={entry.status}
            // 行整体就是「文字 + 状态」那块热区，可它内部还得放一颗「停止」按钮 ——
            // button 套 button 不是合法结构。所以行用 div + role/tabIndex，键盘行为
            // 由 handleRowKeyDown 补上。
            role="button"
            tabIndex={0}
            aria-label={`${entry.name} ${statusText(entry)}`}
            title={rowTitle(entry)}
            // 点未运行的行也只是打开面板看日志，**绝不触发启动**：本卡根本没有启动
            // 回调，一次误点不会凭空起进程（规格场景 10、非目标「本卡不接管进程」）。
            onClick={() => onOpenLogs(entry.id)}
            onKeyDown={(event) =>
              handleRowKeyDown(event, () => onOpenLogs(entry.id))
            }
          >
            <span className="session-rail-row-primary">{entry.name}</span>
            <span
              className="session-rail-row-secondary session-rail-servers-status"
              data-testid="servers-status"
              data-status={entry.status}
            >
              {statusText(entry)}
            </span>
            {canStop && (
              <button
                type="button"
                className="session-rail-servers-stop"
                data-testid="servers-stop"
                data-server-id={entry.id}
                aria-label={`停止 ${entry.name}`}
                title={`停止 ${entry.name}`}
                onClick={(event) =>
                  handleStopClick(event, () => onStop(entry.id))
                }
              >
                停止
              </button>
            )}
          </div>
        );
      })}
      {hiddenCount > 0 && (
        <SessionRailExpander
          expanded={expanded}
          hiddenCount={hiddenCount}
          onToggle={toggleExpanded}
          testId="servers-more"
        />
      )}
      {/* 一条坏配置不该让整张卡消失（场景 4）：能用的照常列出，坏的只在这里报个
          数 —— 用户去 launch.json 里找那条，而不是怀疑「我的服务怎么不见了」。 */}
      {unavailableCount > 0 && (
        <div className="session-rail-empty" data-testid="servers-unavailable">
          {unavailableCount} 条配置不可用
        </div>
      )}
    </SessionRailCard>
  );
};

export default ServersCard;
