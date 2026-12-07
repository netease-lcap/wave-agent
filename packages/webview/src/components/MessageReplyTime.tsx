import React, { useEffect, useState } from "react";
import { Tooltip } from "./Tooltip";
import { formatReplyTime } from "../utils/messageActions";

/**
 * 操作条行尾那枚相对时间。
 *
 * 单独成一个叶子组件，是为了让它自己带节拍：相对时间按分钟变档（「刚刚」→
 * 「3 分钟前」→「2 小时前」），而 `Message` 是 `React.memo` —— props 一动不动
 * 就不重渲，时间挂在那条消息里就会停在它上一次重渲的那一刻（读了一小时还写着
 * 「刚刚」）。30 秒对齐一分钟一档，最多滞后半档，与账户卡的重置倒计时同档。
 *
 * 悬停仍给完整时间（spec `ui/message-actions.md` 故事 1 场景 6）。
 */
const TICK_MS = 30_000;

export const MessageReplyTime: React.FC<{ timestamp?: string }> = ({
  timestamp,
}) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), TICK_MS);
    return () => window.clearInterval(timer);
  }, []);

  const value = formatReplyTime(timestamp, now);
  if (!value) return null;
  return (
    <Tooltip text={value.full} position="top">
      <span className="message-reply-time" data-testid="message-reply-time">
        {value.label}
      </span>
    </Tooltip>
  );
};
