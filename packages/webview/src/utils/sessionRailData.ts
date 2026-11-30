import { useEffect, useRef, useState } from "react";
import type { McpServerStatus, Task, VsCodeApi } from "../types";
import { useHostMessage } from "./useHostMessage";

/**
 * 对话信息栏里各张卡的数据派生（spec desktop-session-rail.md）。
 *
 * 这里只做「把已经有的数据摆成卡片要的形状」，不新增宿主契约：进度读 `ChatState.tasks`、
 * 改动读既有的 `desktopGetWorkspaceDiff` 回包、连接器读既有的 `getMcpServers` 回包。
 * 产出卡不在这里 —— 它直接用 `conversationFiles.ts` 的 `collectConversationFiles`
 * （文件面板「本会话的文件」就是那一份，两个入口不该各派生一遍）。
 *
 * 为什么集中在一个文件：四张卡的取数判据（什么时候算「有内容」、清空条件、去重口径）
 * 必须一致，否则会出现「列说这一块有内容、卡里却画不出东西」这类空壳。
 */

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

/** 改动卡的一行（字段与 `WorkspaceDiffFile` 对齐，只留卡片要的）。 */
export interface SessionRailChange {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed" | "untracked";
  additions: number;
  deletions: number;
}

export interface SessionRailChangesOptions {
  /** 列在屏上才发请求：列收起时不该有 git 读取。 */
  enabled: boolean;
  vscode: VsCodeApi | undefined;
  /** 会话标识，参与「什么时候重取」。 */
  sessionId?: string;
  /** 工作目录，参与「什么时候重取」。 */
  workdir?: string;
  /**
   * 生成中不重取，停下后再取一次（回包在半路会被下一轮的改动顶掉）。
   *
   * 只在「停下」这一刻取：开局那一帧的清单与本轮改动无关，取它等于让 git 白跑
   * 一遍（这一仓一次 diff 是十来个 git 进程、实测 1.3–1.4s），宿主侧的记忆缓存
   * 也会被这半路的一份顶掉。
   */
  isStreaming: boolean;
  /** 分屏时只收本 pane 的回执（宿主按 paneId 打标，DiffPane 同一口径）。 */
  paneId?: string;
}

/**
 * 改动卡：`desktopGetWorkspaceDiff`（未提交范围）的回包。
 *
 * 为什么复用面板那条命令而不是新开一条：它已经是四端注册过的桌面命令，回包里
 * 就带 `additions` / `deletions`；新开一条会为了同一份 git 数据多养一处注册点。
 * 代价是列与差异面板可能各发一次读取 —— 只在列显示、且会话/目录/生成态变化时发，
 * 量级与面板自己那颗一致。
 *
 * `requestId` 关联过滤照抄面板：旧请求的回包晚到不能覆盖新一轮的文件清单。
 */
export function useSessionRailChanges(
  options: SessionRailChangesOptions,
): SessionRailChange[] {
  const { enabled, vscode, sessionId, workdir, isStreaming, paneId } = options;
  const [changes, setChanges] = useState<SessionRailChange[]>([]);
  const requestIdRef = useRef(0);
  const answeredRef = useRef(0);
  // 会话 / 目录变了要重取；另外「生成结束」那一刻也要重取（本轮可能刚改过文件）。
  // 生成开始不算触发点：那一帧取到的还是上一轮的清单，等于多跑一遍 git。
  const contextKey = `${sessionId ?? ""}|${workdir ?? ""}`;
  const lastKeyRef = useRef<string | null>(null);
  const wasStreamingRef = useRef(isStreaming);

  useEffect(() => {
    const stopped = wasStreamingRef.current && !isStreaming;
    wasStreamingRef.current = isStreaming;
    if (!enabled || vscode === undefined) return;
    if (lastKeyRef.current === contextKey && !stopped) return;
    lastKeyRef.current = contextKey;
    const requestId = ++requestIdRef.current;
    vscode.postMessage({
      command: "desktopGetWorkspaceDiff",
      requestId,
      scope: "uncommitted",
      ...(paneId === undefined ? {} : { paneId }),
    });
  }, [enabled, vscode, contextKey, isStreaming, paneId]);

  // 列收起时把上一次的清单留下（不做清空）：再打开时先显示旧值、回包到了替换，
  // 比先闪成空白好；会话换了则靠 requestId 关联让旧值被新回包覆盖。
  useHostMessage(
    (message) => {
      if (message?.command !== "desktopWorkspaceDiff") return;
      const requestId = message.requestId as number | undefined;
      if (requestId === undefined || requestId <= answeredRef.current) return;
      answeredRef.current = requestId;
      const result = message.result;
      if (!result || result.kind !== "ok") {
        setChanges([]);
        return;
      }
      const files = (result.files ?? []) as Array<{
        path: string;
        status: SessionRailChange["status"];
        additions?: number;
        deletions?: number;
      }>;
      setChanges(
        files.map((file) => ({
          path: file.path,
          status: file.status,
          additions: file.additions ?? 0,
          deletions: file.deletions ?? 0,
        })),
      );
    },
    paneId === undefined ? {} : { paneId },
  );

  return changes;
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

/** 用量卡与上下文卡的公共取数：宿主 `desktopSessionUsage` 回包（`ModSessionUsage` 原样）。 */
export interface SessionRailUsage {
  startedAt: number;
  context: { tokens: number; window: number; percent: number };
  tokens: {
    prompt: number;
    completion: number;
    cacheRead: number;
    cacheCreation: number;
  };
  model?: string;
}

/**
 * 会话用量：`desktopGetSessionUsage` 的回包。
 *
 * 只在列显示时问；`refreshKey` 变化（生成结束）再问一次 —— 这一轮的 token 是在
 * 响应里才有的，流式过程中问到的永远是上一轮的数。宿主回 `usage: null`（还没有
 * 活动会话）时保持 `null`，两张卡各自按「没有数据就不显示」处理。
 */
export function useSessionRailUsage(
  enabled: boolean,
  vscode: VsCodeApi | undefined,
  refreshKey: string,
  paneId?: string,
): SessionRailUsage | null {
  const [usage, setUsage] = useState<SessionRailUsage | null>(null);
  const lastKeyRef = useRef<string | null>(null);
  // 请求关联：宿主回执原样回带 `requestId`（字符串），后发的请求一旦发出，
  // 先发那次晚到的快照就得丢掉 —— 否则「生成结束刷新」这一枪会被流式途中
  // 那枪的旧数覆盖。
  const requestedRef = useRef<string | null>(null);

  useHostMessage(
    (message) => {
      if (message?.command !== "desktopSessionUsage") return;
      const requestId = message.requestId as string | undefined;
      if (
        requestId !== undefined &&
        requestedRef.current !== null &&
        requestId !== requestedRef.current
      ) {
        return;
      }
      setUsage((message.usage as SessionRailUsage | null) ?? null);
    },
    // 分屏时每个 pane 一张卡：不带这个过滤，A 的用量会写进 B 的卡。
    paneId === undefined ? {} : { paneId },
  );

  useEffect(() => {
    if (!enabled || vscode === undefined) return;
    if (lastKeyRef.current === refreshKey) return;
    lastKeyRef.current = refreshKey;
    const requestId = `usage-${refreshKey}-${Date.now()}`;
    requestedRef.current = requestId;
    vscode.postMessage({
      command: "desktopGetSessionUsage",
      requestId,
      ...(paneId === undefined ? {} : { paneId }),
    });
  }, [enabled, vscode, refreshKey, paneId]);

  return usage;
}
