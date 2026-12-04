import React from "react";
import {
  SessionRailCard,
  SessionRailExpander,
  useRailExpansion,
  type SessionRailCardSlots,
} from "../SessionRailCard";
import { baseNameOf } from "../../utils/fileTreePaths";
import type { FileLines } from "../../utils/conversationFiles";
import { FileTypeIcon } from "../FileTypeIcon";
import { normalizeFilePath } from "../../utils/messageUtils";
import "../../styles/sessionRailCards/outputs.css";

/**
 * 对话信息栏的「产出」卡（spec desktop-session-rail.md「产出卡只列本会话写出的
 * 文件」）。
 *
 * 纯展示：卡只画调用方给的一份文件列表，数据从哪来不归它管（本会话写出的文件从
 * 消息流派生，见 `utils/conversationFiles.ts`）。标题行、折叠、右端「打开面板」
 * 的箭头都由 `SessionRailCard` 兜住。
 *
 * 四件事定在这里：
 * - 行首一颗文件类型图标：按扩展名取，与文件面板的文件树、对话流交付清单同一套
 *   图标集（`FileTypeIcon`），认不出的扩展名用通用文件图标 —— 图标只回答「这是
 *   什么文件」，不带状态、不 hover 才出（对齐 CC 桌面端 Outputs 卡的行首图标）；
 * - 行文案取末段文件名（列只有 280 宽，完整路径放 `title`）；
 * - 行的右端给 `+N −M`：这份文件被写出时增删了多少行（与工具块 diff 同一份
 *   判据、同一组增删配色）；
 * - 超过 `maxRows`（默认 5，对齐 CC 的 Outputs 卡）的折成「还有 N 个」，那一行
 *   是按钮：点一次全展开、再点收起 —— 列里不该被一张卡占满，折起来的也不能是死
 *   信息（列里没有第二个入口能看到它们）。
 */
export interface OutputsCardProps extends SessionRailCardSlots {
  items: Array<{
    path: string;
    label?: string;
    /** 写出这个文件的增删行数；没有就不画 `+N −M`（缺 = 不知道，不是 0 行）。 */
    lines?: FileLines;
  }>;
  onOpen?: (path: string) => void;
  maxRows?: number; // 默认 5
}

/** 正文默认显示多少行，其余折成「还有 N 个」。 */
const DEFAULT_MAX_ROWS = 5;

/**
 * 行右端的次要信息：只在「能区分两行」时出现。
 *
 * 调用方给的 `label` 有两种：普通行是文件名本身（与左侧主文案一模一样，再画一遍
 * 只是噪音），重名行是相对路径（`packages/webview/src/x/SessionRail.css`，比 280px
 * 的列宽得多）。所以这里只留「父目录」的末一段（`sessionRailCards`）；末一段撞了
 * 就逐级往上带一级，直到这一行与同组其它行读起来不同。左侧是文件名、右侧是它在
 * 哪个目录，一眼能分开同名文件。
 *
 * `label` 不含路径分隔符时（调用方给的是展示名而非路径），
 * 整条原样当作次要信息：`label` 的公开语义就是「行右端的次要信息」，它不一定是
 * 路径，也就没有目录可往上带。
 */
const folderLabels = (
  rows: Array<{ path: string; label?: string }>,
): Array<string | undefined> => {
  // 每行的 label 拆段；`null` = 这行不给次要信息（没 label，或 label 就是文件名本身）。
  const segments = rows.map((row) => {
    if (!row.label || row.label === baseNameOf(row.path)) return null;
    const parts = normalizeFilePath(row.label)
      .split(/[\\/]+/)
      .filter(Boolean);
    return parts.length > 0 ? parts : null;
  });

  const labels: Array<string | undefined> = rows.map(() => undefined);
  // 拆不出目录段的行（展示名）整条原样给出，不参与下面的路径消歧 —— 它不是路径，
  // 往上带一级只会把展示名切碎。有父目录的行进 `paths` 逐级往上带。
  const paths: number[] = [];
  segments.forEach((parts, index) => {
    if (!parts) return;
    if (parts.length === 1) labels[index] = parts[0];
    else paths.push(index);
  });

  // 同组消歧：depth 从 1（父目录末段）逐级加到父目录的全部段数，某一行在这一组
  // 候选里第一次唯一时就定下来；取到根仍撞（两条完全同名的相对路径）退回整条
  // label。已经定下来的行也算进比较 —— 它的字仍显示在列里，候选撞上它照样让
  // 两行读起来一样。
  const depth = new Map<number, number>(paths.map((index) => [index, 1]));
  let pending = paths;
  while (pending.length > 0) {
    const parentsOf = (index: number) => segments[index]!.slice(0, -1);
    const candidates = new Map<number, string>();
    for (const index of pending) {
      const parents = parentsOf(index);
      candidates.set(index, parents.slice(-depth.get(index)!).join("/"));
    }
    const seen = new Map<string, number>();
    for (const value of [...labels, ...candidates.values()]) {
      if (value === undefined) continue;
      seen.set(value, (seen.get(value) ?? 0) + 1);
    }
    const next: number[] = [];
    for (const index of pending) {
      const candidate = candidates.get(index)!;
      if ((seen.get(candidate) ?? 0) === 1) {
        labels[index] = candidate;
      } else if (depth.get(index)! >= parentsOf(index).length) {
        labels[index] = segments[index]!.join("/");
      } else {
        depth.set(index, depth.get(index)! + 1);
        next.push(index);
      }
    }
    pending = next;
  }

  return labels;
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
  const limit = Math.max(1, Math.floor(maxRows));
  // 折起来的条数按「限额」算而不是按「本次渲染了几行」：展开态那一行还要显示
  // 「收起」，N 不变，用户收起后看到的数字与展开前一致。
  const rest = items.length - Math.min(items.length, limit);
  // 折行是卡内的临时状态（不跨会话、不进偏好）：换会话时卡片按 key 重挂，
  // 用户重新看到的是默认收起的卡；折起来的项没了也会自动收回（见 useRailExpansion）。
  const [expanded, toggleExpanded] = useRailExpansion(rest);

  // 空卡不渲染：`data-rail-section` 是整列「有没有内容」的判据，空壳会让列白占一格。
  if (items.length === 0) return null;

  const shown = expanded ? items : items.slice(0, limit);
  // 次要信息（同名文件的父目录）按**这次真画出来的行**消歧：展开后多出同名的几行，
  // 收起时定下来的短标签可能撞名，得跟着重算。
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
        const name = baseNameOf(item.path);
        const secondary = secondaryLabels[index];
        const content = (
          <>
            <span className="session-rail-output-icon">
              <FileTypeIcon fileName={name} size={16} />
            </span>
            <span className="session-rail-row-primary session-rail-output-name">
              {name}
            </span>
            {secondary && (
              <span className="session-rail-row-secondary">{secondary}</span>
            )}
            {item.lines && (
              <span className="session-rail-output-counts">
                <span className="session-rail-output-add">
                  +{item.lines.additions}
                </span>
                <span className="session-rail-output-del">
                  −{item.lines.deletions}
                </span>
              </span>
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
        <SessionRailExpander
          expanded={expanded}
          hiddenCount={rest}
          onToggle={toggleExpanded}
          testId="outputs-more"
        />
      )}
    </SessionRailCard>
  );
};

export default OutputsCard;
