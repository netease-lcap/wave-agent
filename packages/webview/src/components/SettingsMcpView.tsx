/**
 * SettingsMcpView - 设置页「MCP 服务」选项卡
 *
 * 由 /mcp 斜杠命令（或手动点击设置页「MCP 服务」导航）打开：按来源 Tab
 * （用户级 MCP / 项目级 MCP / 插件 MCP）展示服务器，项目级在「项目级 MCP」
 * Tab 平铺展示（仅当前项目，2026-09-01 用户拍板删项目分组卡片）。提供
 * 连接/断开、新建（预填 AI 对话框提示词）、编辑（预填提示词 + 打开配置文件）、
 * 删除（二次确认 + 直接删配置）。数据通过 getMcpServers RPC 由 host 下发
 * （含 scope 字段）。
 */

import React, { useState } from "react";
import { McpServerStatus } from "../types";
import { useHostMessage } from "../utils/useHostMessage";
import { useSettingsList } from "../utils/useSettingsList";
import { ConfirmDialog } from "./ConfirmDialog";
import { SettingsAddIcon } from "./HeaderIcons";
import { SettingsTabs, type SettingsTabDef } from "./SettingsManageComponents";
import "../styles/ConfigurationDialog.css";
import "../styles/SettingsPage.css";

const TABS: SettingsTabDef[] = [
  { key: "user", label: "用户级 MCP" },
  { key: "project", label: "项目级 MCP" },
  { key: "plugin", label: "插件 MCP" },
];

/**
 * A server that has not been dialed in this conversation still gets a tool list
 * from the machine-local snapshot (`toolsFromCache`) — shown as cached, never
 * as "connected". Only for a server that is really down: "reconnecting" still
 * holds its live tools, and "connected" has the real ones in `toolCount`.
 */
const hasCachedTools = (server: McpServerStatus): boolean =>
  (server.status === "disconnected" || server.status === "error") &&
  !!server.toolsFromCache;

export interface SettingsMcpViewProps {
  /** Host 消息桥（ChatApp desktop 分支 / settings-preview-entry 传入） */
  vscode?: { postMessage: (msg: unknown) => void };
  /** 当前工作目录（用于项目分组展示项目名） */
  workdir?: string;
  /** 关闭设置页并预填 AI 对话框提示词；编辑操作附带 openFile（配置文件路径）——
   *  desktop 在会话视图右侧文件面板打开该文件；插件端由 host 用自身编辑器打开。 */
  onPrefillPrompt?: (prompt: string, openFile?: string) => void;
}

const SettingsMcpView: React.FC<SettingsMcpViewProps> = ({
  vscode,
  workdir,
  onPrefillPrompt,
}) => {
  const {
    items: mcpServers,
    setItems: setMcpServers,
    loading,
    pendingDelete,
    setPendingDelete,
    cancelDelete,
    confirmDelete,
  } = useSettingsList<McpServerStatus[], McpServerStatus>({
    initialItems: [],
    fetchRequest: () => {
      vscode?.postMessage({ command: "getMcpServers" });
      vscode?.postMessage({ command: "getMcpConfigPaths" });
    },
    responseCommands: ["mcpServersResponse", "mcpServersUpdate"],
    pickItems: (message) => message.servers || [],
    onResponse: () => setMcpConnecting({}),
  });
  const [activeTab, setActiveTab] = useState<string>(TABS[0].key);
  const [mcpConnecting, setMcpConnecting] = useState<Record<string, boolean>>(
    {},
  );
  // 用户级 / 项目级配置文件路径（getMcpConfigPaths 下发，删除确认框展示用）
  const [mcpConfigPaths, setMcpConfigPaths] = useState<{
    userPath: string | null;
    projectPath: string | null;
  } | null>(null);

  useHostMessage((message) => {
    if (message.command === "mcpConfigPathsResponse") {
      setMcpConfigPaths({
        userPath:
          typeof message.userPath === "string" ? message.userPath : null,
        projectPath:
          typeof message.projectPath === "string" ? message.projectPath : null,
      });
    }
  });

  const handleConnect = (serverName: string) => {
    setMcpConnecting((prev) => ({ ...prev, [serverName]: true }));
    vscode?.postMessage({ command: "connectMcpServer", serverName });
  };

  const handleDisconnect = (serverName: string) => {
    setMcpConnecting((prev) => ({ ...prev, [serverName]: true }));
    vscode?.postMessage({ command: "disconnectMcpServer", serverName });
  };

  const tabServers = mcpServers.filter(
    (s) => (s.scope ?? "project") === activeTab,
  );
  const activeTabDef = TABS.find((t) => t.key === activeTab) ?? TABS[0];
  const projectName = workdir
    ? (workdir
        .split(/[\\/]+/)
        .filter(Boolean)
        .pop() ?? workdir)
    : "当前项目";

  const handleCreate = (scope: "user" | "project") => {
    const prompt =
      scope === "user"
        ? "/settings 帮我配个用户级 MCP 服务器<名字>：连<command/url>，参数<args>"
        : `/settings 帮我在【${projectName}】下配 MCP 服务器<名字>：连<command/url>，参数<args>`;
    onPrefillPrompt?.(prompt);
  };

  const handleEdit = (server: McpServerStatus) => {
    // 关闭设置页预填编辑提示词；同带配置文件路径——desktop 在会话视图右侧文件
    // 面板打开该文件、插件端用自身编辑器打开，便于对照修改。路径一律取 host 下发的
    // mcpConfigPathsResponse（绝对路径）：宿主按 OS 绝对路径打开文件、无法展开
    // `~`，故不在此自造 `~`/相对回退路径；缺失时仅预填提示词、不打开文件。
    const path =
      server.scope === "user"
        ? mcpConfigPaths?.userPath
        : mcpConfigPaths?.projectPath;
    onPrefillPrompt?.(
      `帮我编辑 MCP 服务器${server.name}：把<要改的内容>改成<新内容>`,
      path ?? undefined,
    );
  };

  const handleConfirmDelete = () => {
    confirmDelete((server) => {
      const scope = (server.scope ?? "project") as "user" | "project";
      vscode?.postMessage({
        command: "removeMcpServer",
        scope,
        serverName: server.name,
      });
      // 乐观移除；host 回发 mcpServersResponse 后最终一致
      setMcpServers((prev) => prev.filter((s) => s.name !== server.name));
    });
  };

  const configLabel = (server: McpServerStatus): string => {
    const cfg =
      server.rawConfig ?? server.config ?? ({} as Record<string, unknown>);
    if (cfg.url) return cfg.url;
    if (cfg.command) {
      return [cfg.command, ...(cfg.args ?? [])].join(" ");
    }
    return "";
  };

  const isEditable = activeTab === "user" || activeTab === "project";

  const renderServer = (server: McpServerStatus) => (
    <div key={server.name} className="mcp-server-item">
      <div className="mcp-server-info">
        <div className="mcp-server-header">
          <span
            className={`mcp-status-icon mcp-status-${server.status}`}
            title={server.status}
          >
            {server.status === "connected"
              ? "●"
              : server.status === "connecting" ||
                  server.status === "reconnecting"
                ? "⟳"
                : server.status === "error"
                  ? "✗"
                  : "○"}
          </span>
          <span className="mcp-server-name">{server.name}</span>
          {server.toolCount !== undefined && server.status === "connected" && (
            <span className="mcp-tool-count">{server.toolCount} tools</span>
          )}
          {hasCachedTools(server) && (
            <span className="mcp-tool-count">
              {server.toolsFromCache?.length} tools
            </span>
          )}
        </div>
        {configLabel(server) && (
          <div className="mcp-server-meta mcp-server-meta--break">
            {configLabel(server)}
          </div>
        )}
        {server.error && <div className="mcp-server-error">{server.error}</div>}
        {hasCachedTools(server) && (
          <div className="mcp-server-last-connected">
            工具来自缓存
            {server.toolsCachedAt
              ? ` · 上次连接 ${new Date(
                  server.toolsCachedAt,
                ).toLocaleTimeString()}`
              : ""}
          </div>
        )}
        {server.lastConnected && (
          <div className="mcp-server-last-connected">
            最近连接: {new Date(server.lastConnected).toLocaleTimeString()}
          </div>
        )}
      </div>
      <div className="mcp-server-actions">
        {(server.status === "disconnected" || server.status === "error") && (
          <button
            className="mcp-connect-btn"
            onClick={() => handleConnect(server.name)}
            disabled={mcpConnecting[server.name]}
          >
            {mcpConnecting[server.name] ? "连接中..." : "连接"}
          </button>
        )}
        {server.status === "connected" && (
          <button
            className="mcp-disconnect-btn"
            onClick={() => handleDisconnect(server.name)}
            disabled={mcpConnecting[server.name]}
          >
            {mcpConnecting[server.name] ? "断开中..." : "断开"}
          </button>
        )}
        {isEditable && (
          <>
            <button
              type="button"
              className="settings-row-btn"
              onClick={() => handleEdit(server)}
            >
              编辑
            </button>
            <button
              type="button"
              className="settings-row-btn settings-row-btn-danger"
              onClick={() => setPendingDelete(server)}
            >
              删除
            </button>
          </>
        )}
      </div>
    </div>
  );

  return (
    <div className="settings-view">
      <header className="settings-page-header">
        <h1>MCP 服务</h1>
        <p>管理 MCP 服务器连接。</p>
      </header>
      <section className="settings-section">
        <SettingsTabs
          tabs={TABS}
          activeTab={activeTab}
          onChange={setActiveTab}
          actions={
            activeTab === "user" || activeTab === "project" ? (
              <button
                type="button"
                className="settings-save-btn"
                onClick={() => handleCreate(activeTab as "user" | "project")}
              >
                <SettingsAddIcon />
                {activeTab === "project"
                  ? "新增 MCP 服务"
                  : "新增用户级 MCP 服务"}
              </button>
            ) : undefined
          }
        />
        {loading ? (
          <div className="empty-state">
            <p>加载中...</p>
          </div>
        ) : tabServers.length === 0 ? (
          <div className="empty-state">
            <p>{activeTabDef.label}暂无内容</p>
            <p className="mcp-hint">
              {activeTab === "user"
                ? "用户级配置存于 ~/.wave/mcp.json，全局可用"
                : activeTab === "project"
                  ? "项目级配置存于项目根目录 .mcp.json，仅当前项目可用"
                  : "插件 MCP 服务由插件提供，只读"}
            </p>
          </div>
        ) : (
          <div className="mcp-server-list">{tabServers.map(renderServer)}</div>
        )}
      </section>

      {pendingDelete && (
        <ConfirmDialog
          title={`删除 MCP 服务「${pendingDelete.name}」`}
          destructive
          description={`将从 ${
            pendingDelete.scope === "user"
              ? (mcpConfigPaths?.userPath ?? "~/.wave/mcp.json")
              : (mcpConfigPaths?.projectPath ?? "<项目>/.mcp.json")
          } 中移除该服务配置，此操作不可撤销。`}
          confirmText="确认删除"
          cancelText="取消"
          onConfirm={handleConfirmDelete}
          onCancel={cancelDelete}
        />
      )}
    </div>
  );
};

export default SettingsMcpView;
