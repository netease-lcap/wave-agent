import type { Message } from "wave-agent-sdk";
import { estimateTokens } from "wave-agent-sdk";

/**
 * 这一轮到现在已经流出多少 token（纯字符估算，spec ui/focus-view.md 场景 3）。
 *
 * 一轮里模型会被请求多次（每调完一次工具就再来一次），每次都是新的一条
 * assistant 消息，所以要从末尾一直数到用户那条输入：第二次响应**接着涨**、
 * 不归零（2026-12-07 用户报「改成实时增长之后总是过一会儿就清零，明明本轮都
 * 还没有结束」。此前只数最后一条，于是每次工具调用后都从零重新涨）。
 *
 * 起点是**用户自己敲的那一句**，不是任何 user 消息：`isMeta` 的注入行（记忆、
 * 技能列表、系统提醒）出现在一轮中途，按它们切会把这一轮截成两半、数字又掉
 * 一截。
 *
 * 口径与 webview 卡头同一套 —— 正文 + 思考 + 工具入参，不含工具结果与通知行，
 * 用 `estimateTokens` 的 CJK 感知估值，不拿 `usage` 回写。真实上下文用量不在
 * 这行：它归右下角通知组件的百分比与远控页的上下文环，每轮响应结束才更新一次。
 */
export function estimateTurnStreamedTokens(messages: Message[]): number {
  let tokens = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === "user") {
      if (!message.isMeta) break;
      continue;
    }
    for (const block of message.blocks ?? []) {
      if (block.type === "text" || block.type === "reasoning") {
        tokens += estimateTokens(block.content ?? "");
      } else if (block.type === "tool" && block.parameters) {
        tokens += estimateTokens(block.parameters, "json");
      }
    }
  }
  return tokens;
}
