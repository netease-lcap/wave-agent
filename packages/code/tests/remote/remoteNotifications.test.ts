import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  remainingPercentOf,
  remoteNotifications,
  remoteWire,
  ringPercentOf,
} from "../../src/remote/remoteNotifications.js";
import {
  NotificationCoalescer,
  REMOTE_FRAME_WINDOW_MS,
  type RelayFrame,
} from "../../src/remote/notificationCoalescer.js";
import type { ToolBlockUpdateCallbackParams } from "wave-agent-sdk";

describe("remoteNotifications", () => {
  let sent: Array<{ method: string; params: unknown }>;

  beforeEach(() => {
    sent = [];
  });

  function callbacks() {
    return remoteNotifications((method, params) => {
      sent.push({ method, params });
    });
  }

  it("should put a text delta on the wire under the bridge's method name", () => {
    callbacks().onAssistantContentUpdated?.({
      messageId: "m1",
      chunk: "hel",
      stage: "streaming",
    });

    expect(sent).toEqual([
      {
        method: "assistantContentUpdated",
        params: { messageId: "m1", chunk: "hel", stage: "streaming" },
      },
    ]);
  });

  it("should carry the delta and nothing else, so a later field cannot join the wire", () => {
    callbacks().onAssistantReasoningUpdated?.({
      messageId: "m1",
      chunk: "think",
      stage: "streaming",
      // A field the SDK callback does not have today: the wire frame must stay
      // the three fields the coalescer's key and the phone's reducer expect.
      accumulated: "think",
    } as unknown as {
      messageId: string;
      chunk: string;
      stage: "streaming";
    });

    expect(sent).toEqual([
      {
        method: "assistantReasoningUpdated",
        params: { messageId: "m1", chunk: "think", stage: "streaming" },
      },
    ]);
  });

  it("should send only the parameters chunk while a tool block is streaming", () => {
    callbacks().onToolBlockUpdated?.({
      messageId: "m1",
      id: "t1",
      stage: "streaming",
      parametersChunk: '{"a"',
      parameters: '{"a":1}',
    } as ToolBlockUpdateCallbackParams);

    expect(sent).toEqual([
      {
        method: "toolBlockUpdated",
        params: {
          messageId: "m1",
          id: "t1",
          stage: "streaming",
          parametersChunk: '{"a"',
        },
      },
    ]);
  });

  it("should keep the authoritative parameters on the non-streaming stages", () => {
    for (const stage of ["start", "running", "end"] as const) {
      const params = {
        messageId: "m1",
        id: "t1",
        stage,
        parameters: '{"a":1}',
      } as ToolBlockUpdateCallbackParams;
      expect(remoteWire.toolBlockUpdated(params)).toEqual(params);
    }
  });

  it("should never put tool image bytes on the wire", () => {
    // The foreground CLI host mirrors this same builder, so the cut has to live
    // here rather than in the bridge (specs/ui/stdio-transport.md
    // 「工具图片的字节不下发 UI」).
    const params = {
      messageId: "m1",
      id: "t1",
      name: "Read",
      stage: "end",
      result: "Image file processed: a.png",
      images: [{ data: "aGVsbG8=", mediaType: "image/png" }],
    } as ToolBlockUpdateCallbackParams;

    const frame = remoteWire.toolBlockUpdated(params) as Record<
      string,
      unknown
    >;

    expect("images" in frame).toBe(false);
    expect(frame).toMatchObject({
      messageId: "m1",
      id: "t1",
      name: "Read",
      stage: "end",
      result: "Image file processed: a.png",
    });
  });

  it("should send a notice as its own payload frame", () => {
    // The one message family a signal cannot recover: the block is appended
    // *inside* the last message, and the phone's `since` anchor is that message
    // (spec remote-control「前台 CLI 会话也能被手机接管」场景 11).
    callbacks().onNoticeAdded?.({ level: "error", content: "API Error: 500" });

    expect(sent).toEqual([
      {
        method: "noticeAdded",
        params: { level: "error", content: "API Error: 500" },
      },
    ]);
  });

  it("should keep the shapes both hosts share identical", () => {
    // These builders are the ones `AgentBridge` emits through too (daemon /
    // `--stdio`), so a change here is a change to *both* hosts' wire contract —
    // which is the point of the table: one edit, no drift.
    expect(remoteWire.loadingChange(true, 100)).toEqual({
      loading: true,
      latestTotalTokens: 100,
    });
    // Absent tokens must not become an explicit `undefined` on the frame — the
    // CLI host knows the flag but not always the count.
    expect(remoteWire.loadingChange(false)).toEqual({ loading: false });
    // 环的口径是窗口分母：50k / 200k = 25%（与 /context 面板同一个数）。百分比
    // 与它的两个原料一起走：界面上「百分比」与「已用 / 窗口」必须出自同一份数据。
    expect(remoteWire.contextUsage(50_000, 200_000)).toEqual({
      percent: 25,
      tokens: 50_000,
      window: 200_000,
    });
    expect(remoteWire.permissionModeChange("plan")).toEqual({ mode: "plan" });
    expect(
      remoteWire.permissionRequest("perm_1", {
        toolName: "Bash",
        permissionMode: "default",
        toolInput: { command: "ls" },
      }),
    ).toEqual({
      requestId: "perm_1",
      context: {
        toolName: "Bash",
        permissionMode: "default",
        toolInput: { command: "ls" },
      },
    });
    // One shape only: the content-free structural signal. There is no
    // list-carrying variant left to test — the bridge and the CLI host both send
    // this, and the relay strips a payload from any older build that still
    // attaches one.
    expect(remoteWire.messagesChangeSignal()).toEqual({});
  });

  it("should keep the ring on the window and the CLI line on the threshold", () => {
    // CLI 那行是同一分母（阈值）的**剩余**方向：50000 / 167000 ⇒ 还剩 70%。
    expect(remainingPercentOf(50_000, 200_000, 32_000)).toBe(70);
    // 到阈值 / 超过阈值都是 0 —— 组件把它渲染成 "auto-compact next"。
    expect(remainingPercentOf(167_000, 200_000, 32_000)).toBe(0);
    expect(remainingPercentOf(200_000, 200_000, 32_000)).toBe(0);
    // 未知窗口：数字不可算，调用方负责不渲染（不会是 "auto-compact next"）。
    expect(remainingPercentOf(1_000, 0, 32_000)).toBe(0);
    // 环：窗口分母，与 /context 面板、宿主的两条读路径同一个数。
    expect(ringPercentOf(50_000, 200_000)).toBe(25);
    expect(ringPercentOf(167_000, 200_000)).toBe(84);
    // Capped, so an over-budget session reads 100 rather than growing the ring.
    expect(ringPercentOf(400_000, 200_000)).toBe(100);
    // Unknown cap: a number, not a special case (the read paths return it as-is).
    expect(ringPercentOf(1_000, 0)).toBe(0);
    // 阈值口径的**已用**方向还在 SDK 的 contextUsagePercent 里（mods 的
    // `$.session.usage().context.percent` 用它），CLI 不再显示它 —— 两者分母
    // 相同、方向相反，界面上只出现 CLI 的「剩余」这一个。
  });

  it("should emit frames the remote channel's own window merges", () => {
    // The point of the shapes above: they are the ones `mergeSpec` accepts. If
    // this test ever needs a second mechanism, the two hosts have drifted apart.
    vi.useFakeTimers();
    const written: RelayFrame[][] = [];
    const coalescer = new NotificationCoalescer((frames) =>
      written.push(frames),
    );
    const stream = remoteNotifications((method, params) => {
      coalescer.push(method, params, "s1");
    });

    for (const chunk of ["h", "e", "l", "l", "o"]) {
      stream.onAssistantContentUpdated?.({
        messageId: "m1",
        chunk,
        stage: "streaming",
      });
    }
    expect(written).toHaveLength(0);
    vi.advanceTimersByTime(REMOTE_FRAME_WINDOW_MS);

    expect(written).toHaveLength(1);
    expect(written[0][0].params).toEqual({
      messageId: "m1",
      stage: "streaming",
      chunk: "hello",
    });
    vi.useRealTimers();
  });
});
