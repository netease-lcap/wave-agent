import type { Message, MessageBlock } from "../types";

/** 还在流式里的那一块（`stage` 只有正文块有，所以先 `in` 收窄）。 */
const isStreamingBlock = (block: MessageBlock): boolean =>
  "stage" in block && block.stage === "streaming";

/**
 * 一条助手回复的「正文原文」——操作条上复制的那一份，也是「这条消息配不配拥有
 * 操作条」的判据（spec `ui/message-actions.md` 故事 2 场景 3）。
 *
 * 只取 `text` 块：工具卡片、思考块、图片、压缩摘要、系统提示都不进剪贴板，
 * 它们的形态在纯文本编辑器里也没有意义。
 *
 * 返回 null 表示这条消息「不是以正文收尾的助手回复」——最后一块不是正文、正文
 * 还是空的、或者还有块在流式中（这一轮没结束）。三种情况都不该出现操作条：
 * 正文后面还跟着工具调用说明这条消息不是这一轮的收尾，这正是故事 4 场景 4
 * 要的「中间态不显示」。
 *
 * 末尾的 `notice`（中断原因 / 报错文案）不算内容：这一轮被打断时最后落下的就是
 * 它，若因此整轮没有操作条，用户连已经写出来的那半段正文都复制不走。跳过末尾
 * 连续几条 notice 再判「是不是以正文收尾」——正文后面跟着工具调用、思考块仍不算。
 */
export function replyTextOf(message: Message): string | null {
  if (message.role !== "assistant") return null;
  const blocks = message.blocks ?? [];
  if (blocks.length === 0) return null;
  let last = blocks.length - 1;
  while (last >= 0 && blocks[last].type === "notice") last--;
  if (last < 0) return null;
  if (blocks[last].type !== "text") return null;
  // 流式中不给操作条：正文还在长、复制出去的是半句话；这一帧之后它还会变。
  if (blocks.some(isStreamingBlock)) return null;
  const text = blocks
    .filter((block) => block.type === "text")
    .map((block) => (block as { content?: string }).content ?? "")
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .join("\n\n");
  return text || null;
}

/**
 * 操作条这一行占的高度：4 内衬 + 24 按钮（桌面端按钮 24×24；插件端 22，居中留
 * 2px、行高仍按这一档）。
 *
 * 它是**流内**的一行（`.message-reply-actions`，见 Message.css），所以这 28px 是
 * 真的占在消息盒子里（与 CC 桌面端同款：`pt-[4px]` 的流内行 + 容器的 gap）。
 * 这一行的下内衬因此单独一档（MessageList 的 `AFTER_REPLY_ACTIONS_GAP` = 16）：
 * 28 归内容高度，16 是按钮底边到下一条消息的呼吸，两者不相减。MessageList 的
 * `estimate` 按这个值补未挂载行的高度，两处必须同值。
 */
export const REPLY_ACTIONS_ROW_HEIGHT = 28;

/** 相对时间的档位上限（天）：7 天整仍写「7 天前」，满 8 天才换成日期。 */
const RELATIVE_DAYS_LIMIT = 7;

const pad2 = (value: number): string => String(value).padStart(2, "0");

const dateLabel = (date: Date): string =>
  `${date.getFullYear()}/${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}`;

/**
 * 操作条行尾的那个时间：平时写相对时间（`刚刚` / `N 分钟前` / `N 小时前` /
 * `N 天前`，超过 7 天写日期），悬停时给出完整时间（spec `ui/message-actions.md`
 * 故事 1 场景 6）。
 *
 * 用的是**这条消息自己的** `timestamp`，不是会话的 `lastActiveAt`：同一条会话里
 * 每条回复的时间各不相同，行尾写会话时间的话每一行都会显示同一个数。
 *
 * 与 `formatLastActive`（手机会话列表那一枚）刻意分开：那一枚没有「N 天前」也
 * 没有完整时间，改它会改到手机上会话列表的观感。
 */
export function formatReplyTime(
  timestamp: string | undefined,
  now: number = Date.now(),
): { label: string; full: string } | null {
  if (!timestamp) return null;
  const at = new Date(timestamp);
  const ms = at.getTime();
  if (Number.isNaN(ms)) return null;
  const full = `${dateLabel(at)} ${pad2(at.getHours())}:${pad2(
    at.getMinutes(),
  )}`;
  // 时钟漂移（宿主与这台机器的时钟差几秒）会让差值变成负数：当成「刚刚」，
  // 不写「-1 分钟前」。
  const diff = Math.max(0, now - ms);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return { label: "刚刚", full };
  if (minutes < 60) return { label: `${minutes} 分钟前`, full };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { label: `${hours} 小时前`, full };
  const days = Math.floor(hours / 24);
  if (days <= RELATIVE_DAYS_LIMIT) return { label: `${days} 天前`, full };
  return { label: dateLabel(at), full };
}
