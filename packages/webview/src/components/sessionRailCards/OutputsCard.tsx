import React from "react";
import { SessionRailCard, type SessionRailCardSlots } from "../SessionRailCard";
import "../../styles/sessionRailCards/outputs.css";

/**
 * 对话信息栏的「产出」卡（spec desktop-session-rail.md「列里首批承载的卡片」里的
 * 「产出（本会话写出的文件）」）。
 *
 * 纯展示：卡只画调用方给的一份文件列表，数据从哪来不归它管（本会话写出的文件可
 * 从消息流派生，见 `utils/conversationFiles.ts` 与 `Message` 里的 artifact 卡片）。
 * 标题行、折叠、右端「打开面板」的箭头都由 `SessionRailCard` 兜住。
 *
 * 三件事定在这里：
 * - 行文案取末段文件名（列只有 280 宽，完整路径放 `title`）；
 * - `kind` 给不同的小前缀，让「改的」「新建的 / 发布成 artifact 的」一眼分开；
 * - 超过 `maxRows` 的折成「还有 N 个」—— 列里不该被一张卡占满。
 */
export interface OutputsCardProps extends SessionRailCardSlots {
  items: Array<{
    path: string;
    label?: string;
    kind?: "file" | "diff" | "artifact";
  }>;
  onOpen?: (path: string) => void;
  maxRows?: number; // 默认 5
}

/** 正文默认显示多少行，其余折成「还有 N 个」。 */
const DEFAULT_MAX_ROWS = 5;

/**
 * `kind` 的小前缀：diff 用增删号（这一份是改动），artifact 用「作」字（发布到
 * 创作集）。纯 file 不给前缀 —— 大多数行都是它，加前缀只会变成噪音。
 */
const kindPrefix = (kind: "file" | "diff" | "artifact" | undefined): string => {
  switch (kind) {
    case "diff":
      return "+/−";
    case "artifact":
      return "作";
    default:
      return "";
  }
};

/**
 * 路径分隔符：POSIX 的斜杠与 Windows 的反斜杠。反斜杠按码点判（92），源码里
 * 不出现转义序列，也就不会被层层转义吃掉。
 */
const isSeparator = (ch: string): boolean =>
  ch === "/" || ch.charCodeAt(0) === 92;

/** 行文案：路径末段（`a/b/c.ts` → `c.ts`），拆不出末段时退回原串。 */
const fileName = (path: string): string => {
  const normalized = Array.from(path, (ch) => (isSeparator(ch) ? "/" : ch));
  const parts = normalized.join("").split("/").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : path;
};

/**
 * 行右端的次要信息：只在「能区分两行」时出现。
 *
 * 调用方给的 `label` 有两种：普通行是文件名本身（与左侧主文案一模一样，再画一遍
 * 只是噪音），重名行是相对路径（`packages/webview/src/x/SessionRail.css`，比 280px
 * 的列宽得多）。所以这里只留「父目录」的末一段（`sessionRailCards`）；末一段撞了
 * 才再往上带一级。左侧是文件名、右侧是它在哪个目录，一眼能分开同名文件。
 */
const folderLabels = (
  rows: Array<{ path: string; label?: string }>,
): Array<string | undefined> => {
  const parents = rows.map((row) => {
    if (!row.label || row.label === fileName(row.path)) return null;
    const parts = Array.from(row.label, (ch) => (isSeparator(ch) ? "/" : ch))
      .join("")
      .split("/")
      .filter(Boolean);
    return parts.length > 1 ? parts.slice(0, -1) : null;
  });
  const last = parents.map((p) => (p ? p[p.length - 1] : undefined));
  const collided = new Set(
    last.filter(
      (value, index) => value !== undefined && last.indexOf(value) !== index,
    ),
  );
  return parents.map((p, index) => {
    if (!p) return undefined;
    return collided.has(last[index]) ? p.slice(-2).join("/") : last[index];
  });
};

export const OutputsCard: React.FC<OutputsCardProps> = ({
  id = "outputs",
  items,
  onOpen,
  maxRows = DEFAULT_MAX_ROWS,
  onHide,
  onMoveUp,
  onMoveDown,
}) => {
  // 空卡不渲染：`data-rail-section` 是整列「有没有内容」的判据，空壳会让列白占一格。
  if (items.length === 0) return null;

  const limit = Math.max(1, Math.floor(maxRows));
  const shown = items.slice(0, limit);
  const rest = items.length - shown.length;
  const secondaryLabels = folderLabels(shown);

  return (
    <SessionRailCard
      id={id}
      title="产出"
      summary={`${items.length} 个`}
      onHide={onHide}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
    >
      {shown.map((item, index) => {
        const prefix = kindPrefix(item.kind);
        const name = fileName(item.path);
        const secondary = secondaryLabels[index];
        const content = (
          <>
            {prefix && (
              <span className="session-rail-output-prefix" aria-hidden="true">
                {prefix}
              </span>
            )}
            <span className="session-rail-row-primary session-rail-output-name">
              {name}
            </span>
            {secondary && (
              <span className="session-rail-row-secondary">{secondary}</span>
            )}
          </>
        );
        // 只有给了 onOpen 的行才画成 button：没有回调却画成按钮，点下去什么也
        // 不会发生，读屏与键盘用户还会先以为它能按。
        const key = `${item.path}-${index}`;
        return onOpen ? (
          <button
            key={key}
            type="button"
            className="session-rail-row"
            title={item.path}
            data-testid={`outputs-row-${index}`}
            onClick={() => onOpen(item.path)}
          >
            {content}
          </button>
        ) : (
          <div
            key={key}
            className="session-rail-row session-rail-row--static"
            title={item.path}
            data-testid={`outputs-row-${index}`}
          >
            {content}
          </div>
        );
      })}
      {rest > 0 && (
        <div className="session-rail-empty" data-testid="outputs-more">
          还有 {rest} 个
        </div>
      )}
    </SessionRailCard>
  );
};

export default OutputsCard;
