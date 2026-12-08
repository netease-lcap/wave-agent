import { MessageInjector } from "./messageInjector.js";
import type { Message } from "wave-agent-sdk";

/**
 * 聚焦视图「一条进行中的 turn」的固定开局（聚焦视图的 e2e 共用这一份）。
 *
 * 持久 `viewMode` 只有远控页从 `setInitialState` 读（其它宿主走
 * `configurationData` 快照），所以 `setInitialState` → 推消息 → 开流式这三步的
 * 顺序不能省。时间戳默认取模块加载那一刻（同一份夹具里的两条消息对齐），需要
 * 「这一轮已经跑了 N 秒」的用例自己传 `startedAt`。
 */
export const NOW = new Date().toISOString();

export interface LiveTurnOptions {
  /** 用户那句话的正文。 */
  userText?: string;
  /** 助手在这一轮开头的叙述（进行态的卡就切在它后面）。 */
  leadIn?: string;
  /** 用户消息的时间戳（省略时与 `startedAt` 相同）。 */
  userStartedAt?: string;
  /** 助手消息的时间戳＝这一轮的起点（时长从这里算）。 */
  startedAt?: string;
}

/** 一条「用户说一句 → 助手叙述一句 + 若干过程块」的 turn。 */
export function liveTurn(
  lastBlocks: Message["blocks"],
  {
    userText = "跑一下",
    leadIn = "先看看",
    startedAt = NOW,
    userStartedAt = startedAt,
  }: LiveTurnOptions = {},
): Message[] {
  return [
    {
      id: "u0",
      role: "user",
      timestamp: userStartedAt,
      blocks: [{ type: "text", content: userText }],
    },
    {
      id: "a0",
      role: "assistant",
      timestamp: startedAt,
      blocks: [{ type: "text", content: leadIn }, ...(lastBlocks ?? [])],
    },
  ] as unknown as Message[];
}

export interface InitFocusOptions extends LiveTurnOptions {
  /** 开局就当成「这一轮还在跑」，默认 true（进行态才成立）。 */
  streaming?: boolean;
}

/** 远控页档的 focus 视图 + 一条 live turn。 */
export async function initFocus(
  injector: MessageInjector,
  blocks: Message["blocks"],
  { streaming = true, ...turn }: InitFocusOptions = {},
): Promise<void> {
  await injector.simulateExtensionMessage("setInitialState", {
    isAuthenticated: true,
    messages: [],
    isStreaming: false,
    sessions: [],
    permissionMode: "default",
    viewMode: "focus",
  });
  await injector.updateMessages(liveTurn(blocks, turn));
  if (streaming) await injector.startStreaming();
}
