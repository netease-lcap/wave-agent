import React from "react";
import { MCP_OAUTH_AUTH_REQUIRED_BADGE_TEXT } from "wave-agent-sdk/constants";
import {
  handleRailRowKeyDown,
  SessionRailCard,
  SessionRailExpander,
  useRailExpansion,
  type SessionRailCardSlots,
} from "../SessionRailCard";
import type { SessionRailConnector } from "../../utils/sessionRailData";
import "../../styles/sessionRailCards/connectors.css";

/**
 * 对话信息栏的「连接器」卡（spec desktop-session-rail.md「列里首批承载的卡片」里的
 * 「连接器（MCP 连接状态）」）。
 *
 * 只列状态、不做动作：每行一个 MCP 服务器，左边名称、右边状态字；标题行右侧给
 * 「已连 N/M」，一眼看出这一列里还有几个没连上。**整行是去设置页的热区**（规格
 * 场景 26）—— 行尾那枚状态字只是文字，不是第二颗按钮：授权 / 重连 / 连接断开都
 * 在设置页的 MCP 一节，卡里点一下只是把人带到能动它的地方（对齐 CC 桌面端的连接器
 * 行：整行是 button、点下去打开连接器面板，不是当场发起授权）。
 *
 * `servers` 为空返回 `null`：空壳会让整列白占一格（`data-rail-section` 是「有没有
 * 内容」的判据）。
 *
 * 超过 `maxRows`（默认 3，与 Claude Code 连接器卡的 `limit: 3` 同一上限）就折成
 * 一行「还有 N 个」，点它全展开、再点收起。
 */
export interface ConnectorsCardProps extends SessionRailCardSlots {
  /** 一行一台服务器 —— 就是 `useSessionRailConnectors` 的产物（含来源档）。 */
  servers: SessionRailConnector[];
  /**
   * 点某一行：打开设置页的「MCP 服务」一节，**并落到这行所属来源的 Tab**
   * （插件 / 用户级 / 项目级，规格场景 26）。参数就是被点的那一行 —— 不带服务器
   * 上下文的入口（`/mcp`、设置页导航）仍在设置页默认那一档。不给就退回只读行。
   */
  onOpenMcpSettings?: (server: SessionRailConnector) => void;
  /** 最多画几行，其余折成「还有 N 个」。默认 3。 */
  maxRows?: number;
}

/** 默认画几行，其余折成「还有 N 个」（Claude Code 连接器卡 limit: 3）。 */
const DEFAULT_MAX_ROWS = 3;

/** 状态字：五个状态各一句话，不再按宿主自己的英文状态名展示。 */
const STATUS_LABEL: Record<
  ConnectorsCardProps["servers"][number]["status"],
  string
> = {
  connected: "已连接",
  connecting: "连接中",
  // 「待授权」不是失败：差在浏览器里点一下（spec ecosystem/mcp.md 场景 26）。
  // 文案取 SDK 常量：设置页那一行、CLI 面板、这条侧栏卡必须说同一句话。
  auth: MCP_OAUTH_AUTH_REQUIRED_BADGE_TEXT,
  failed: "失败",
  disabled: "已停用",
};

export const ConnectorsCard: React.FC<ConnectorsCardProps> = ({
  id = "connectors",
  servers,
  onOpenMcpSettings,
  maxRows = DEFAULT_MAX_ROWS,
  onHide,
  onMoveUp,
  onMoveDown,
}) => {
  const limit = Math.max(1, Math.floor(maxRows));
  // 折行是卡内的临时状态（与产出卡 / 服务卡同一口径）。放在早退之前 —— 早退之后
  // 就不能再调 hook 了。
  const hiddenCount = servers.length - Math.min(servers.length, limit);
  const [expanded, toggleExpanded] = useRailExpansion(hiddenCount);

  if (servers.length === 0) return null;

  const connected = servers.filter((s) => s.status === "connected").length;
  const shown = expanded ? servers : servers.slice(0, limit);

  return (
    <SessionRailCard
      id={id}
      onHide={onHide}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
      title="连接器"
      summary={`已连 ${connected}/${servers.length}`}
    >
      {shown.map((server, index) => {
        const statusText = STATUS_LABEL[server.status];
        // 五种状态都可点，不按状态决定能不能点、也不按状态换落点：这一行回答的是
        // 「这台服务器在哪」（规格场景 26）。行内没有别的控件，所以行用 div +
        // role/tabIndex 而不是 button —— 与后台任务卡 / 服务卡同一套写法。
        return (
          <div
            key={`${server.name}-${index}`}
            className={`session-rail-row${
              onOpenMcpSettings ? "" : " session-rail-row--static"
            }`}
            data-testid={`connectors-row-${index}`}
            role={onOpenMcpSettings ? "button" : undefined}
            tabIndex={onOpenMcpSettings ? 0 : undefined}
            aria-label={
              onOpenMcpSettings ? `${server.name} ${statusText}` : undefined
            }
            title={server.name}
            onClick={
              onOpenMcpSettings ? () => onOpenMcpSettings(server) : undefined
            }
            onKeyDown={
              onOpenMcpSettings
                ? (event) =>
                    handleRailRowKeyDown(event, () => onOpenMcpSettings(server))
                : undefined
            }
          >
            <span className="session-rail-row-primary">{server.name}</span>
            <span
              className={`session-rail-row-secondary session-rail-connector-status${
                server.status === "failed"
                  ? " session-rail-connector-status--failed"
                  : server.status === "auth"
                    ? " session-rail-connector-status--auth"
                    : ""
              }`}
              data-status={server.status}
              data-testid={`connectors-status-${index}`}
            >
              {statusText}
            </span>
          </div>
        );
      })}
      {hiddenCount > 0 && (
        <SessionRailExpander
          expanded={expanded}
          hiddenCount={hiddenCount}
          onToggle={toggleExpanded}
          testId="connectors-more"
        />
      )}
    </SessionRailCard>
  );
};

export default ConnectorsCard;
