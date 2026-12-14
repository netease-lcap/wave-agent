import React, { useEffect, useRef } from "react";
import type { SessionMetadata } from "wave-agent-sdk/types";
import type { SessionListStatus } from "../types";
import { formatSessionLabel } from "../utils/session";
import { LoadingRingIcon, StatusDotIcon } from "./HeaderIcons";

export interface SessionListProps {
  sessions: SessionMetadata[];
  currentSession?: SessionMetadata | null;
  onSessionSelect: (sessionId: string) => void;
  loading?: boolean;
  // When set, matching fragments of each session label are highlighted.
  highlightQuery?: string;
  /** Keyboard selection index (roving tabindex); the item at this index gets
   *  aria-selected + tabIndex 0. Managed by the popup's search input. */
  selectedIndex?: number;
  /** Render each session's project path under its label. Used where the list
   *  spans projects (desktop `/resume`), so two same-titled sessions from
   *  different directories are distinguishable. */
  showProject?: boolean;
  /** 「待确认 / 运行中」标记（远控 Web 页专用，见 ChatHeaderProps）。其余宿主不传，
   *  标记槽整体不渲染，行与从前一模一样。 */
  sessionStatus?: SessionListStatus;
}

/**
 * 会话行的状态标记。规则与桌面端侧栏一致（spec remote/remote-web.md「待确认只在它
 * 自己的对话里弹，对话状态在会话列表标出来」场景 1/2/6）：
 * - **每条会话都标，含当前正在看的那条**——待确认 / 运行中 / 有后台任务在跑都是
 *   「这条此刻是什么状态」的事实，不是未读提醒，打开对话不清除它们（2026-12-16
 *   起；此前当前那条只标「运行中」）；
 * - 优先级 **待确认 > 运行中 > 有后台任务在跑**（一条只出一个标记，不叠两个）；
 * - 「已完成」不标：绿点是「完成但没看」，桌面端靠打开会话消掉，这一页没有等价
 *   的已读状态来源，宁可不标（场景 6）。
 * 没有标记时返回 null —— 调用方据此整块不渲染，宿主不传 `sessionStatus` 时行的
 * DOM 与从前完全一致。
 */
const sessionStatusMarker = (
  status: SessionListStatus,
  sessionId: string,
): React.ReactNode => {
  if (status.waiting.includes(sessionId))
    return <StatusDotIcon color="#E6A23C" label="等待确认" size={16} />;
  if (status.running.includes(sessionId)) return <LoadingRingIcon size={16} />;
  if (status.background?.includes(sessionId))
    return <StatusDotIcon color="#409EFF" label="有后台任务在跑" size={16} />;
  return null;
};

/**
 * Split text into fragments, marking case-insensitive matches of query so they
 * can be rendered as highlighted spans. Avoids dangerouslySetInnerHTML.
 */
const highlightMatch = (text: string, query: string): React.ReactNode => {
  const trimmed = query.trim();
  if (!trimmed) return text;

  const lowerText = text.toLowerCase();
  const lowerQuery = trimmed.toLowerCase();
  const fragments: React.ReactNode[] = [];

  let cursor = 0;
  let matchIndex = lowerText.indexOf(lowerQuery, cursor);
  let key = 0;

  while (matchIndex !== -1) {
    if (matchIndex > cursor) {
      fragments.push(text.substring(cursor, matchIndex));
    }
    fragments.push(
      <span key={key++} className="session-list-highlight">
        {text.substring(matchIndex, matchIndex + lowerQuery.length)}
      </span>,
    );
    cursor = matchIndex + lowerQuery.length;
    matchIndex = lowerText.indexOf(lowerQuery, cursor);
  }

  if (cursor < text.length) {
    fragments.push(text.substring(cursor));
  }

  return fragments;
};

/**
 * Session list body shared by SessionListPopup (VS Code header popup).
 * Rendering only — search/filter state is owned by the parent.
 */
export const SessionList: React.FC<SessionListProps> = ({
  sessions,
  currentSession,
  onSessionSelect,
  loading = false,
  highlightQuery = "",
  selectedIndex = 0,
  showProject = false,
  sessionStatus,
}) => {
  const selectedItemRef = useRef<HTMLLIElement>(null);

  // Keep the keyboard-selected item in view while moving with the arrows.
  useEffect(() => {
    const el = selectedItemRef.current;
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [selectedIndex]);

  return (
    <div className="session-list-results">
      {loading ? (
        <div className="session-list-loading">
          <span className="codicon codicon-loading codicon-modifier-spin"></span>
          正在加载...
        </div>
      ) : sessions.length === 0 ? (
        <div className="session-list-empty">未找到匹配的历史记录</div>
      ) : (
        <ul className="session-list-items" role="listbox">
          {sessions.map((session, i) => {
            const isCurrent = session.id === currentSession?.id;
            const marker = sessionStatus
              ? sessionStatusMarker(sessionStatus, session.id)
              : null;
            return (
              <li
                key={session.id}
                ref={i === selectedIndex ? selectedItemRef : undefined}
                className={`session-list-item ${isCurrent ? "session-list-item--current" : ""} ${i === selectedIndex ? "session-list-item--selected" : ""}`}
                role="option"
                aria-selected={i === selectedIndex}
                tabIndex={i === selectedIndex ? 0 : -1}
                onClick={() => onSessionSelect(session.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSessionSelect(session.id);
                  }
                }}
                data-testid={`session-list-item-${session.id}`}
              >
                <div className="session-list-item-head">
                  <div className="session-list-item-title">
                    {highlightMatch(
                      formatSessionLabel(session),
                      highlightQuery,
                    )}
                  </div>
                  {/* Only rendered when there is something to show, so the row's
                      DOM is untouched for the hosts that pass no status. */}
                  {marker && (
                    <div
                      className="session-list-item-status"
                      data-testid={`session-list-status-${session.id}`}
                    >
                      {marker}
                    </div>
                  )}
                </div>
                {/* 目录缺失（spec desktop/desktop-sessions.md「会话目录缺失后的恢复
                    （换文件夹继续）」场景 1）：桌面端宿主的探测结果，行上给一条
                    独立的红点 + 文案。**不并进** `.session-list-item-status`：那个
                    槽是远控页「待确认 / 运行中」用的，两种标记的来源与含义都不同，
                    这里也不受 `sessionStatus` 传不传影响。行照旧可点。 */}
                {session.folderMissing === true && (
                  <div
                    className="session-list-item-folder-missing"
                    data-testid={`session-list-folder-missing-${session.id}`}
                  >
                    <span
                      className="session-list-item-folder-missing-dot"
                      aria-hidden="true"
                    />
                    目录不存在
                  </div>
                )}
                {showProject && session.workdir && (
                  <div
                    className="session-list-item-project"
                    title={session.workdir}
                  >
                    {session.workdir}
                  </div>
                )}
                {/* Missing for a session with no messages yet (a live session the
                    remote page lists before its first turn) — omitted rather than
                    rendered as an invalid date. */}
                {session.lastActiveAt && (
                  <div className="session-list-item-time">
                    {new Date(session.lastActiveAt).toLocaleString()}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
};

export default SessionList;
