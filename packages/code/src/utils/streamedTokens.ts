import type { Message } from "wave-agent-sdk";
import { estimateTokens } from "wave-agent-sdk";

/**
 * 本次模型响应已经流出多少 token（纯字符估算，spec ui/focus-view.md 场景 3）。
 *
 * CLI 的 `✻ Working | N tokens` 只在这一轮还在跑时存在，所以「本次响应」就是
 * 消息列表里最后一条 assistant 消息：每条新响应都会新加一条，模型重新开始
 * 生成就是从零重新数；工具执行期间没有新响应，数字自然停住。
 *
 * 口径与 webview 卡头同一套 —— 正文 + 思考 + 工具入参，不含工具结果与通知行，
 * 用 `estimateTokens` 的 CJK 感知估值，不拿 `usage` 回写。真实上下文用量不在
 * 这行：它归右下角通知组件的百分比与远控页的上下文环，每轮响应结束才更新一次。
 */
export function estimateStreamedTokens(messages: Message[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    let tokens = 0;
    for (const block of message.blocks ?? []) {
      if (block.type === "text" || block.type === "reasoning") {
        tokens += estimateTokens(block.content ?? "");
      } else if (block.type === "tool" && block.parameters) {
        tokens += estimateTokens(block.parameters, "json");
      }
    }
    return tokens;
  }
  return 0;
}
