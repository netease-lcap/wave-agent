import React, { useState } from "react";
import { QueueChevronIcon } from "./HeaderIcons";
import { useHoldScroll } from "./ScrollHoldContext";
import type { ReasoningBlock } from "../types";

interface ReasoningBlockViewProps {
  block: ReasoningBlock;
  renderContent: (content: string) => React.ReactNode;
}

export const ReasoningBlockView: React.FC<ReasoningBlockViewProps> = ({
  block,
  renderContent,
}) => {
  // 默认展开（2026-12-10 用户拍板，spec core/stream-content-updates.md「思考块
  // 默认展开、不计时」）：思考是模型当下给出的解释，不该每轮再多点一次才看得见；
  // 标题也不再带秒数。生成期间没有折叠入口（头部是惰性的 div），结束后头部才
  // 变成按钮，之后展开 / 收起只由用户操作决定，不被任何后续更新覆盖。
  const [collapsed, setCollapsed] = useState(false);
  // 收起/展开是就地变矮长高，先解除钉底，被点的标题原地不动（见 ScrollHoldContext）。
  const holdScroll = useHoldScroll();

  // Defense in depth: Message.renderBlock already skips empty reasoning
  // blocks before calling this component (the gateway occasionally sends a
  // reasoning_content of just "\n" — the model reports reasoning_tokens but
  // gives no real text). Keeping the same guard here means a future call
  // site that forgets that check still can't render an empty shell,
  // matching the CLI's ReasoningDisplay.tsx.
  if (!block.content || !block.content.trim()) {
    return null;
  }

  const streaming = block.stage === "streaming";

  const header = (
    <>
      <span className="reasoning-dot" />
      <span className="reasoning-title">思考</span>
      {!streaming && (
        <QueueChevronIcon
          className={`reasoning-chevron${collapsed ? "" : " expanded"}`}
        />
      )}
    </>
  );

  return (
    <div className="reasoning-block">
      {/* Streaming header is inert on purpose: no chevron, not a button, no
          aria-expanded. Only a finished block is togglable (F-11 / WCAG
          2.1.1 / 4.1.2: a button gets Enter/Space for free and exposes
          aria-expanded; Message.css resets its UA styling so the
          appearance matches the original div). */}
      {streaming ? (
        <div className="reasoning-header reasoning-header--static">
          {header}
        </div>
      ) : (
        <button
          type="button"
          className="reasoning-header"
          aria-expanded={!collapsed}
          onClick={() => {
            holdScroll();
            setCollapsed((c) => !c);
          }}
        >
          {header}
        </button>
      )}
      {!collapsed && (
        <div className="reasoning-content">
          {renderContent(block.content || "")}
        </div>
      )}
    </div>
  );
};
