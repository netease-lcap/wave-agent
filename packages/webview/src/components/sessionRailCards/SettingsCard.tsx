import React from "react";
import { SessionRailCard, type SessionRailCardSlots } from "../SessionRailCard";
import "../../styles/sessionRailCards/settings.css";

/**
 * 对话信息栏里的「设置」卡（spec desktop-session-rail.md「列里的一块内容」）。
 *
 * 一屏可见的会话级设定（模型、权限模式、思考档…），每行「名称 —— 值」：给了
 * `onSelect` 的那行可点（改这一项），没给的就是纯展示。一行都没有时返回 `null`
 * —— 卡片壳不要空壳，列里「有没有内容」的判据也靠这一点。
 */
export interface SettingsCardProps extends SessionRailCardSlots {
  rows: Array<{ label: string; value: string; onSelect?: () => void }>;
}

export const SettingsCard: React.FC<SettingsCardProps> = ({
  id = "settings",
  rows,
  onHide,
  onMoveUp,
  onMoveDown,
}) => {
  if (rows.length === 0) return null;

  return (
    <SessionRailCard
      id={id}
      title="设置"
      summary={`${rows.length} 项`}
      onHide={onHide}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
    >
      {rows.map((row, index) => {
        const content = (
          <>
            <span className="session-rail-row-primary">{row.label}</span>
            <span className="session-rail-setting-value" title={row.value}>
              {row.value}
            </span>
          </>
        );
        // 只有可点的那一行用 button：纯展示的行套 button 会让读屏与键盘用户以为
        // 它能按，还会多出一个 Tab 落点。
        const key = `${row.label}-${index}`;
        const onSelect = row.onSelect;
        if (onSelect) {
          return (
            <button
              key={key}
              type="button"
              className="session-rail-row"
              data-testid={`settings-row-${index}`}
              onClick={onSelect}
            >
              {content}
            </button>
          );
        }
        return (
          <div
            key={key}
            className="session-rail-row session-rail-row--static"
            data-testid={`settings-row-${index}`}
          >
            {content}
          </div>
        );
      })}
    </SessionRailCard>
  );
};
