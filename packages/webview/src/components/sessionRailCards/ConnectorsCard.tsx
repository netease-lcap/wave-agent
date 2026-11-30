import React from "react";
import { SessionRailCard, type SessionRailCardSlots } from "../SessionRailCard";
import "../../styles/sessionRailCards/connectors.css";

/**
 * 对话信息栏的「连接器」卡（spec desktop-session-rail.md「列里首批承载的卡片」里的
 * 「连接器（MCP 连接状态）」）。
 *
 * 纯展示：每行一个 MCP 服务器，左边名称、右边状态字；标题行右侧给「已连 N/M」，
 * 一眼看出这一列里还有几个没连上。明细（配置、连接/断开、工具清单）在设置页，
 * 由 `onOpenSettings` 交给卡片壳右端的箭头。
 *
 * `servers` 为空返回 `null`：空壳会让整列白占一格（`data-rail-section` 是「有没有
 * 内容」的判据）。
 */
export interface ConnectorsCardProps extends SessionRailCardSlots {
  servers: Array<{
    name: string;
    status: "connected" | "connecting" | "failed" | "disabled";
    toolCount?: number;
  }>;
  onOpenSettings?: () => void;
}

/** 状态字：四个状态各一句话，不再按宿主自己的英文状态名展示。 */
const STATUS_LABEL: Record<
  ConnectorsCardProps["servers"][number]["status"],
  string
> = {
  connected: "已连接",
  connecting: "连接中",
  failed: "失败",
  disabled: "已停用",
};

export const ConnectorsCard: React.FC<ConnectorsCardProps> = ({
  id = "connectors",
  servers,
  onOpenSettings,
  onHide,
  onMoveUp,
  onMoveDown,
}) => {
  if (servers.length === 0) return null;

  const connected = servers.filter((s) => s.status === "connected").length;

  return (
    <SessionRailCard
      id={id}
      onHide={onHide}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
      title="连接器"
      summary={`已连 ${connected}/${servers.length}`}
      onOpenPane={onOpenSettings}
      openPaneLabel="管理连接器"
    >
      {servers.map((server, index) => (
        <div
          key={`${server.name}-${index}`}
          className="session-rail-row session-rail-row--static"
          data-testid={`connectors-row-${index}`}
        >
          <span className="session-rail-row-primary">{server.name}</span>
          <span
            className={`session-rail-row-secondary session-rail-connector-status${
              server.status === "failed"
                ? " session-rail-connector-status--failed"
                : ""
            }`}
            data-status={server.status}
            data-testid={`connectors-status-${index}`}
          >
            {STATUS_LABEL[server.status]}
          </span>
        </div>
      ))}
    </SessionRailCard>
  );
};

export default ConnectorsCard;
