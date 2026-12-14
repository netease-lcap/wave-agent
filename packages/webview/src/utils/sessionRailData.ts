import { useEffect, useRef, useState } from "react";
import type {
  McpServerScope,
  McpServerStatus,
  Task,
  VsCodeApi,
} from "../types";
import { useHostMessage } from "./useHostMessage";
import { sessionUi } from "./sessionUiStore";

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
  status: "connected" | "connecting" | "auth" | "failed" | "disabled";
  /**
   * 来源档（用户级 / 项目级 / 插件），取值与设置页三个 Tab 同一口径。
   *
   * 卡里点一行要落到这台服务器**自己**那个 Tab（spec ecosystem/mcp.md 场景
   * 36）：一律落用户级会让「点 plant 的 MCP 行」变成一次白跑。缺失按
   * `project` 判 —— 与设置页列表分组同一条回退（`s.scope ?? "project"`）。
   */
  scope?: McpServerScope;
  toolCount?: number;
}

/**
 * MCP 状态 → 连接器卡的状态档（`reconnecting` 归到「连接中」）。
 *
 * 「需要授权」在状态机里是 `error`，但对用户不是失败：服务器好好的，只差在浏览器里
 * 点一下登录（本机开不出回调端口时也一样，那是环境限制，不是服务器坏了）。落到
 * 「失败」档会把这两件事都说成故障，用户照着去查服务器只会白费工夫
 * （spec ecosystem/mcp.md 场景 18/26）。
 */
export function connectorStatus(
  server: McpServerStatus,
): SessionRailConnector["status"] {
  if (
    server.auth?.state === "required" ||
    server.auth?.state === "unavailable"
  ) {
    return "auth";
  }
  switch (server.status) {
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
 * 连接器卡：既有的 `getMcpServers` 回包 + `mcpServersUpdate` 推送（设置页「MCP
 * 服务」用的同一条命令）。
 *
 * 数据按**会话**归属，不按主机、也不是「最后收到的那一份」（spec
 * desktop/desktop-session-rail.md 场景 27–29）：MCP 集合本来就是会话维度的 ——
 * 项目级 MCP 读 `<会话起点目录>/.mcp.json`，同一台主机上不同项目目录、不同工作树
 * 的会话各不相同。所以回包与推送都带 `sessionId`，落进会话快照（`sessionUi`），
 * 这里只读**当前会话**那一格：
 * - 切到一条还没取过的会话：读不到 → 空数组 → 整张卡不渲染，绝不拿上一条会话的
 *   列表顶位；
 * - 切回一条取过的会话：直接读快照，不等一次往返；
 * - 分屏两个 pane：两条会话各占一格，互相写不到对方那份。
 *
 * 宿主没带 `sessionId`（插件端的老形态 / 远控页）时一律丢弃 —— 那批宿主也没有这
 * 根列，收了只会让「这条数据属于谁」重新变成猜。
 */
export function useSessionRailConnectors(
  sessionId: string | undefined,
  enabled: boolean,
  vscode: VsCodeApi | undefined,
): SessionRailConnector[] {
  // 刚收到的那一份（可能属于任何一条会话）：渲染期按 sessionId 比对，不匹配就不
  // 用它 —— 与上下文卡「刚取到的那份优先、其次读快照」同一套写法，不在 effect 里
  // 清 state（那会多出一帧「先空一下再填」）。
  const [latest, setLatest] = useState<{
    sessionId: string;
    servers: McpServerStatus[];
  } | null>(null);
  // 在飞的取数：同一条会话不重复问（回包一到就清掉，失败也算 —— 下一次重新进屏
  // 会再问一次）。
  const inFlightRef = useRef(new Set<string>());

  useHostMessage((message) => {
    if (
      message?.command !== "mcpServersResponse" &&
      message?.command !== "mcpServersUpdate"
    ) {
      return;
    }
    const owner = message.sessionId;
    const list = message.servers;
    // 字段名与设置页同源（`pickItems: (m) => m.servers || []`），单源取数；
    // 没有归属的列表不落地（见上面那条）。同时把在飞标记全清掉：这条回复只可能
    // 是刚才那一问的应答，不清的话这条会话的取数名额被占住，切走再切回也不会再问。
    if (typeof owner !== "string" || !Array.isArray(list)) {
      inFlightRef.current.clear();
      return;
    }
    const servers = list as McpServerStatus[];
    inFlightRef.current.delete(owner);
    sessionUi.patch(owner, { mcpServers: { servers } });
    setLatest({ sessionId: owner, servers });
  });

  useEffect(() => {
    if (!enabled || vscode === undefined || sessionId === undefined) return;
    // 这条会话已经有一份（回包到过、或宿主推过）就不再问。
    if (sessionUi.get(sessionId)?.mcpServers !== undefined) return;
    if (inFlightRef.current.has(sessionId)) return;
    inFlightRef.current.add(sessionId);
    vscode.postMessage({ command: "getMcpServers" });
  }, [enabled, sessionId, vscode, latest]);

  const servers =
    latest !== null && latest.sessionId === sessionId
      ? latest.servers
      : sessionId === undefined
        ? []
        : (sessionUi.get(sessionId)?.mcpServers?.servers ?? []);
  return sessionRailConnectors(servers);
}

/**
 * `getMcpServers` 的服务器列表 → 连接器卡的行（纯映射，取数归 hook）。
 *
 * 来源档原样透传（含 `undefined`）：回退口径归设置页，卡里不自造一个。
 */
export function sessionRailConnectors(
  servers: McpServerStatus[],
): SessionRailConnector[] {
  return servers.map((server) => ({
    name: server.name,
    status: connectorStatus(server),
    ...(server.scope === undefined ? {} : { scope: server.scope }),
    ...(server.toolCount === undefined ? {} : { toolCount: server.toolCount }),
  }));
}
