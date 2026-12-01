import React from "react";
import { SessionRailCard, type SessionRailCardSlots } from "../SessionRailCard";
import "../../styles/sessionRailCards/settings.css";

/**
 * 对话信息栏里的「设置」卡（spec desktop-session-rail.md「列里的一块内容」）。
 *
 * 一屏可见的会话级设定（模型、权限模式、思考档…），每行「名称 —— 值」。值那一侧有
 * 三种形态，按行自己给的东西决定：
 *
 * - `control`：就地改这一项的控件（模型下拉 / 权限模式下拉，spec 场景 57–60）。控件
 *   与底栏那两颗是**同一份实现**，清单、键盘、命令都不另开一套；改完底栏跟着变，因为
 *   两边读的是同一份会话状态。
 * - `onSelect`：整行可点，跳到别处改这一项。
 * - 都没有：纯展示的值。
 *
 * 一行都没有时返回 `null` —— 卡片壳不要空壳，列里「有没有内容」的判据也靠这一点。
 */
export interface SettingsCardRow {
  label: string;
  /** 这一项当前值的文字形态（没有 `control` 时原样显示，也有 `title` 的作用）。 */
  value: string;
  /** 就地编辑这一项的控件；给了就不渲染 `value` 那一列。 */
  control?: React.ReactNode;
  /** 整行可点（跳到别处改这一项）。与 `control` 同时给时以 `control` 为准。 */
  onSelect?: () => void;
}

export interface SettingsCardProps extends SessionRailCardSlots {
  rows: SettingsCardRow[];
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
        // 只有可点的那一行用 button：纯展示的行套 button 会让读屏与键盘用户以为
        // 它能按，还会多出一个 Tab 落点。带控件的那一行同理 —— 按下去要有意义，
        // 而这一行的意义在控件本身。
        const key = `${row.label}-${index}`;
        const control = row.control;
        const onSelect = row.onSelect;
        if (control) {
          return (
            <div
              key={key}
              className="session-rail-row session-rail-row--static session-rail-row--control"
              data-testid={`settings-row-${index}`}
            >
              <span className="session-rail-row-primary">{row.label}</span>
              <span className="session-rail-setting-control">{control}</span>
            </div>
          );
        }
        const content = (
          <>
            <span className="session-rail-row-primary">{row.label}</span>
            <span className="session-rail-setting-value" title={row.value}>
              {row.value}
            </span>
          </>
        );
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
