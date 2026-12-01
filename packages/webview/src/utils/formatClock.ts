/**
 * 时钟格式（如 `12:07`）。`/context` 浮层底部与对话信息栏的上下文卡都写一行
 * 「最后更新 {time}」，同一个时间在两处必须长得一样 —— 所以格式只留这一份实现
 * （spec desktop/desktop-session-rail.md 场景 86、spec commands/context-command.md
 * 场景 6）。
 */
export function formatClock(date: Date): string {
  return date.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
}
