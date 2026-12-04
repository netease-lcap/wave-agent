import { useEffect, useRef, useState } from "react";
import type { McpServerStatus, Task, VsCodeApi } from "../types";
import { useHostMessage } from "./useHostMessage";

/**
 * 对话信息栏里各张卡的数据派生（spec desktop-session-rail.md）。
 *
 * 这里只做「把已经有的数据摆成卡片要的形状」，不新增宿主契约：进度读 `ChatState.tasks`、
 * 连接器读既有的 `getMcpServers` 回包。
 * 产出卡不在这里 —— 它直接用 `conversationFiles.ts` 的 `collectConversationFiles`
 * （文件面板「本会话的文件」就是那一份，两个入口不该各派生一遍）。
 *
 * 「改动」不在这里：本会话改过哪些文件在右侧的差异面板里看（见
 * `docs/specs/desktop/desktop-diff-panel.md`）。
 *
 * 为什么集中在一个文件：这几张卡的取数判据（什么时候算「有内容」、清空条件、去重口径）
 * 必须一致，否则会出现「列说这一块有内容、卡里却画不出东西」这类空壳。
 */

/**
 * 环境卡的两个路径（spec desktop/desktop-session-rail.md 场景 39/40）：
 * `folder` = 会话的**起点目录**（CC 的 `Folder` 行同样是 `originCwd`），
 * `worktree` = 此刻的工作树（起点不是它时才给）。
 *
 * 起点不能只看会话目录：勾 worktree 新建/恢复的会话，CLI 起手就在工作树里
 * （会话目录 == 工作根），主仓只有 `repoRoot` 认得出——认不出就会把工作树自己
 * 当成起点、工作树行整行不出现。绝不回落到「最近打开的目录」：那会把主仓当成
 * 这个会话的目录（#3225 现象 1）。
 */
export function environmentCardPaths(input: {
  repoRoot?: string;
  sessionCwd?: string;
  workspaceRoot?: string;
  fallbackWorkdir?: string;
}): { folder: string | undefined; worktree: string | undefined } {
  const folder =
    input.repoRoot ??
    input.sessionCwd ??
    input.workspaceRoot ??
    input.fallbackWorkdir;
  const worktree =
    input.workspaceRoot !== undefined && input.workspaceRoot !== folder
      ? input.workspaceRoot
      : undefined;
  return { folder, worktree };
}

/** 进度卡的一行：`content` 取任务的标题（没标题才回落到描述）。 */
export interface SessionRailTaskItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

/**
 * 任务清单 → 进度卡。
 *
 * `deleted` 是任务系统里的墓碑状态（`TaskStatus`），不是「做完了」——它连同一
 * 起来都不该出现在进度里，所以在这里滤掉，而不是让卡片自己判断。
 */
export function sessionRailProgress(tasks: Task[]): SessionRailTaskItem[] {
  const items: SessionRailTaskItem[] = [];
  for (const task of tasks) {
    // `deleted` 是墓碑而不是「完成」，先挡掉：continue 之后 status 也只剩三档。
    if (task.status === "deleted") continue;
    const content = task.subject || task.description;
    if (content.length === 0) continue;
    items.push({ content, status: task.status });
  }
  return items;
}

/** 连接器卡的一行。 */
export interface SessionRailConnector {
  name: string;
  status: "connected" | "connecting" | "failed" | "disabled";
  toolCount?: number;
}

/** MCP 状态 → 连接器卡的状态档（`reconnecting` 归到「连接中」）。 */
function connectorStatus(
  status: McpServerStatus["status"],
): SessionRailConnector["status"] {
  switch (status) {
    case "connected":
      return "connected";
    case "connecting":
    case "reconnecting":
      return "connecting";
    case "error":
      return "failed";
    default:
      return "disabled";
  }
}

/**
 * 连接器卡：既有的 `getMcpServers` 回包（设置页「MCP 服务」用的同一条命令）。
 *
 * 只在列显示时问一次，之后靠 `mcpServersUpdate` 跟随 —— 状态变化由宿主推，
 * 这里不轮询。
 */
export function useSessionRailConnectors(
  enabled: boolean,
  vscode: VsCodeApi | undefined,
): SessionRailConnector[] {
  const [servers, setServers] = useState<McpServerStatus[]>([]);
  const askedRef = useRef(false);

  useHostMessage((message) => {
    if (
      message?.command !== "mcpServersResponse" &&
      message?.command !== "mcpServersUpdate"
    ) {
      return;
    }
    // 字段名与设置页同源（`pickItems: (m) => m.servers || []`），单源取数。
    const list = message.servers as McpServerStatus[] | undefined;
    if (Array.isArray(list)) setServers(list);
  });

  useEffect(() => {
    if (!enabled || vscode === undefined || askedRef.current) return;
    askedRef.current = true;
    vscode.postMessage({ command: "getMcpServers" });
  }, [enabled, vscode]);

  return servers.map((server) => ({
    name: server.name,
    status: connectorStatus(server.status),
    ...(server.toolCount === undefined ? {} : { toolCount: server.toolCount }),
  }));
}
