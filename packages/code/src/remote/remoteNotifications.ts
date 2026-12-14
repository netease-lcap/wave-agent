/**
 * The single table of notification **shapes**, shared by the two serving paths.
 *
 * `AgentBridge` (a daemon or a GUI-spawned `--stdio` child) puts the agent's
 * callbacks straight onto the wire; the foreground TUI has no notification
 * fan-out at all (`useRemoteControl` supplies it from its own React state). They
 * are two different hosts — one has a session registry, the other a component
 * tree — so each still decides *which* callbacks it emits. What must not exist in
 * two copies is the **contract**: a method name and the fields of its payload.
 * Both hosts build every frame they share from `remoteWire` below, so a payload
 * change lands once and the phone cannot tell which process served it (spec:
 * remote-control「前台 CLI 会话也能被手机接管」场景 10/11).
 *
 * What is deliberately *not* here: the families only a bridge emits (session
 * registry reads, `tasksChange`, `queuedMessagesChange`, `commandRunningChange`,
 * the compaction / plan / mcp changes). Nothing mirrors those, so there is no
 * shape to keep in sync — and the foreground host is not required to invent one:
 * the page reads that state off `getSessionInfo` on its alignment paths (spec
 * 同故事场景 11).
 */

import type {
  AgentCallbacks,
  BackgroundTask,
  BackgroundTaskSummary,
  NoticeLevel,
  NoticeScope,
  PermissionMode,
  ToolBlockUpdateCallbackParams,
  ToolPermissionContext,
} from "wave-agent-sdk";
import { getAutoCompactThreshold } from "wave-agent-sdk";
import { toolBlockUpdateForUi } from "../stdio/uiPayload.js";

/**
 * A content delta exactly as the SDK callback hands it over — derived rather
 * than re-declared, so a field added there cannot leave this table describing a
 * shape the agent does not produce.
 */
type StreamDelta = Parameters<
  NonNullable<AgentCallbacks["onAssistantContentUpdated"]>
>[0];

/**
 * The denominator of the CLI's context readout: the **auto-compaction
 * threshold**, not the raw window (`tokens / window` is the webview's ring,
 * `ringPercentOf`). The number that matters in one terminal line is "how much
 * room is left before compaction", not "how full is the window".
 *
 * Some host tests auto-mock the SDK barrel wholesale. Keep the wire helper
 * usable in that environment without changing production's shared formula.
 */
function autoCompactBase(
  contextWindow: number,
  maxOutputTokens: number,
): number {
  const calculatedThreshold = getAutoCompactThreshold(
    contextWindow,
    Number.isFinite(maxOutputTokens) && maxOutputTokens > 0
      ? maxOutputTokens
      : 32_000,
  );
  return Number.isFinite(calculatedThreshold) && calculatedThreshold > 0
    ? calculatedThreshold
    : contextWindow;
}

/**
 * What the CLI's token line shows: **percent left until auto-compaction**
 * (`N% until auto-compact`, and 0 becomes the literal `auto-compact next`).
 *
 * Same denominator as before (the threshold — see `autoCompactBase`), but the
 * direction is *remaining*, matching Claude Code's CLI
 * (`${Qt}% until auto-compact` / `"auto-compact next"` in its token-warning
 * component): a bare `57% context` reads as "57% of the window", which is the
 * wrong denominator; naming the event in the sentence removes that reading.
 * The webview's ring stays on `used / window` so one session never shows two
 * percentages of the same thing (spec `ui/notifications.md` 场景 2).
 *
 * 0 when the cap is unknown, so a caller that has one reads a number rather
 * than a special case — callers gate on the window themselves.
 */
export function remainingPercentOf(
  tokens: number,
  contextWindow: number,
  maxOutputTokens = 32_000,
): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0;
  const base = autoCompactBase(contextWindow, maxOutputTokens);
  // Rounded in the remaining direction (as Claude Code does), not as
  // `100 - round(used)`: those two disagree by a point on exact `.5` totals.
  const left = Math.round(((base - tokens) / base) * 100);
  return Math.max(0, Math.min(100, left));
}

/**
 * Context-window usage as the percentage the ring renders: `used / window`.
 *
 * Same denominator as the `/context` panel's `usedPercent` (spec
 * `ui/context-usage-indicator.md` 场景 4), so the ring and the panel can never
 * disagree about one session — one of those two numbers being 57% while the
 * other said 47% is exactly what this split fixes. The cost is that the ring
 * tops out below 100 in practice: auto-compaction fires at 83.5% of a 200k
 * window. 0 when the cap is unknown.
 */
export function ringPercentOf(tokens: number, contextWindow: number): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0;
  if (!Number.isFinite(tokens) || tokens <= 0) return 0;
  return Math.min(100, Math.round((tokens / contextWindow) * 100));
}

/** The shapes both hosts put on the wire, keyed by the method they ride under. */
export const remoteWire = {
  /**
   * A pure-delta frame carries the delta and nothing else — no accumulated value,
   * so a notification's size is independent of how long the stream has been
   * running (spec: stdio-transport「流式通知纯增量负载」). Explicit pick rather than
   * a spread, so a field added to the SDK callback does not silently join the wire.
   */
  assistantContentUpdated: (params: StreamDelta) => ({
    messageId: params.messageId,
    chunk: params.chunk,
    stage: params.stage,
  }),

  assistantReasoningUpdated: (params: StreamDelta) => ({
    messageId: params.messageId,
    chunk: params.chunk,
    stage: params.stage,
  }),

  /**
   * `streaming` frames carry only the delta (`parametersChunk`), while `start` /
   * `running` (one-time snapshots) and `end` (the authoritative full value) keep
   * `parameters`. The coalescer's merge rule is keyed on exactly this shape, so
   * this pick is what makes the 150 ms window behave the same in both hosts.
   *
   * `images` is cut on every stage: tool pictures are base64 that no UI renders
   * (specs/ui/stdio-transport.md「工具图片的字节不下发 UI」), and one of them can
   * be larger than a remote frame may be.
   */
  toolBlockUpdated: (params: ToolBlockUpdateCallbackParams) => {
    const trimmed = toolBlockUpdateForUi(params);
    if (trimmed.stage !== "streaming") return trimmed;
    const { parameters, ...rest } = trimmed;
    return rest;
  },

  noticeAdded: (notice: {
    level: NoticeLevel;
    content: string;
    scope?: NoticeScope;
  }) => notice,

  loadingChange: (loading: boolean, latestTotalTokens?: number) => ({
    loading,
    ...(latestTotalTokens === undefined ? {} : { latestTotalTokens }),
  }),

  /**
   * 上下文用量：百分比与它的两个原料（已用 tokens、窗口）**一起走**。
   *
   * 只发 percent 的话，界面上「百分比」和「已用 / 窗口」两行就落在两条不同的
   * 链路上（推 vs 拉），两条链路的取数时机与分母都不同，迟早对不上同一个会话
   * （spec desktop/desktop-session-rail.md「上下文卡」）。分母固定是窗口
   * （`ringPercentOf`），不是自动压缩阈值 —— 后者是 CLI 那行
   * `N% until auto-compact` 的口径。
   */
  contextUsage: (latestTotalTokens: number, contextWindow: number) => ({
    percent: ringPercentOf(latestTotalTokens, contextWindow),
    tokens: latestTotalTokens,
    window: contextWindow,
  }),

  permissionModeChange: (mode: PermissionMode) => ({ mode }),

  permissionRequest: (requestId: string, context: ToolPermissionContext) => ({
    requestId,
    context,
  }),

  /**
   * 这条请求已经不在待审批表里了（终端里答的、或本页答的）。远控页靠它撤掉
   * 对应会话列表上的「待确认」标记——标记是**读**出来的事实，但读要有触发点，
   * 而前台 TUI 宿主没有别的通路发这条（spec remote/remote-web.md 场景 1：
   * 「只有该请求被响应后才消失」）。形状与 bridge 的同名通知一致。
   */
  permissionResolved: (requestId: string) => ({ requestId }),

  /**
   * `messagesChange` has exactly one shape now — content-free, on **every** path
   * (spec「messagesChange 只有一种形态」): the bridge's re-attach push, the
   * foreground CLI's structural notice and the relay's fan-out all carry `{}`.
   * The phone answers it with `getMessages({ since })`; no producer attaches the
   * list.
   */
  messagesChangeSignal: () => ({}),
} as const;

/** The methods this table defines — the only ones a mirroring host may send. */
export type RemoteMethod = keyof typeof remoteWire;

/**
 * A background task (shell / subagent / workflow) as it may travel: the
 * serializable half of `BackgroundTask`.
 *
 * A shape, hence this table's business — the two hosts each own the *list* (the
 * bridge reads it off the agent on every snapshot, the foreground TUI off its own
 * state) and both have to describe a task the same way, or the `/tasks` dialog
 * renders two different things depending on which process served the page. The
 * fields dropped here are the reasons it exists: `process` (a `ChildProcess`) and
 * `onStop` (a function) cannot go over a relay, and the full `stdout`/`stderr` are
 * fetched per task instead (`getBackgroundTaskOutput`).
 */
export function toBackgroundTaskSummaries(
  tasks: BackgroundTask[],
): BackgroundTaskSummary[] {
  return tasks.map((task) => ({
    id: task.id,
    type: task.type,
    status: task.status,
    startTime: task.startTime,
    endTime: task.endTime,
    command: task.command,
    description: task.description,
    exitCode: task.exitCode,
    runtime: task.runtime,
    outputPath: task.outputPath,
  }));
}

/**
 * What `RemoteControlSink.sendNotification` expects of a frame, minus the
 * session it belongs to (the sink already knows). The method is narrowed to the
 * table's keys so a caller cannot mirror a family that has no agreed shape.
 */
export type RemoteNotify = (method: RemoteMethod, params: unknown) => void;

/**
 * The callbacks whose **payload** a foreground host has to mirror, mapped onto
 * the remote path under the bridge's method names.
 *
 * One rule decides membership: **can a pull get the change back?** A streaming
 * delta grows a reply the phone is already holding, and an error block is
 * appended *inside* the last message — in both cases the `since` anchor is that
 * very message, so a signal would be a round trip that returns nothing and the
 * change would never reach the phone (spec remote-control「前台 CLI 会话也能被手机
 * 接管」场景 10/11). Structural changes (the list's id composition) and the state
 * the page reads off `getSessionInfo` travel on the hook's own signals instead.
 */
export function remoteNotifications(
  notify: RemoteNotify,
): Required<
  Pick<
    AgentCallbacks,
    | "onAssistantContentUpdated"
    | "onAssistantReasoningUpdated"
    | "onToolBlockUpdated"
    | "onNoticeAdded"
  >
> {
  return {
    onAssistantContentUpdated: (params) => {
      notify(
        "assistantContentUpdated",
        remoteWire.assistantContentUpdated(params),
      );
    },
    onAssistantReasoningUpdated: (params) => {
      notify(
        "assistantReasoningUpdated",
        remoteWire.assistantReasoningUpdated(params),
      );
    },
    onToolBlockUpdated: (params) => {
      notify("toolBlockUpdated", remoteWire.toolBlockUpdated(params));
    },
    onNoticeAdded: (notice) => {
      notify("noticeAdded", remoteWire.noticeAdded(notice));
    },
  };
}
