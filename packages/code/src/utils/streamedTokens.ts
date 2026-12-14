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
export function estimateTurnStreamedTokens(
  messages: Message[],
  /**
   * 这一段的起点（毫秒时间戳）。后台任务 / 子代理完成的通知**唤醒起来的是新的一轮**
   * （轮末注入，spec core/background-task-notification.md 场景 9），那一段只数唤醒
   * 之后的输出；轮中注入的通知（场景 8）仍在同一轮里，按整轮累计。
   *
   * 起点由 SDK 打在开启新一段的那条注入行上（`Message.startsTurn`），不是靠消息形状
   * 或 loading 边沿猜：通知行本身也是 `isMeta`，与记忆、技能列表那些注入行长得一样，
   * 而轮末注入重启发生在同一次循环里、loading 全程为 true，没有边沿可看。
   */
  segmentStartedAt?: number,
): number {
  let tokens = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    // 段起点之前的输出属于上一段：到了就停，不再往前数。
    if (segmentStartedAt !== undefined) {
      const at = Date.parse(message.timestamp);
      if (!Number.isNaN(at) && at < segmentStartedAt) break;
    }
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
