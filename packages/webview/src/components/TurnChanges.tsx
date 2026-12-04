import React from "react";
import { isInsideSessionFolders, type TurnChange } from "../utils/turnChanges";
import { Tooltip } from "./Tooltip";
import "../styles/TurnChanges.css";

/**
 * 对话流里「本轮的改动条」（spec desktop/desktop-session-rail.md
 * 「对话流本轮的改动条」）。
 *
 * 挂在**这一轮最后一条助手消息下面**、随消息一起滚动：这一轮改了什么就在这一轮
 * 末尾回答，不需要去右侧面板或翻工具结果。
 *
 * 形状对齐 CC 桌面端：一个文件时只有一行文件行（右侧「撤销」），两个及以上先给
 * 一行标题（文件数 + 合计增删 + 「撤销」），下面默认最多列 3 行、其余收进
 * 「还有 N 个文件」（可展开 / 收起）。这一块挤在消息流里，行数不能随文件数无限
 * 长 —— 一次改二十个文件时它会把下面这一轮顶出屏幕。
 *
 * 出现时机：这一轮**还在生成时不渲染**（spec「时机」）—— 由 MessageList 按宿主
 * 推的 `isStreaming` 决定，组件自己只看「有没有改动」，不判时间。
 */

/** 默认最多列出的文件行数，余下的收进「还有 N 个文件」。 */
export const TURN_CHANGES_MAX_ROWS = 3;

/** 工作区外的文件打不开：原因挂在悬停 tooltip 上（口径同 CC 桌面端，文案用中文）。 */
const OUTSIDE_TOOLTIP = "这个文件不在本会话的目录内，无法在这里打开。";

const ROW_HEIGHT_PX = 28;
const HEADER_HEIGHT_PX = 32;
const BORDER_PX = 2;
const GAP_PX = 6;
/** 条底内衬（末行不贴下边框）与单文件形态的行上内衬（没有标题行）。 */
const BOTTOM_PAD_PX = 4;
const SINGLE_TOP_PAD_PX = 4;

/**
 * 改动条的估高（虚拟列表用，实测由 `measureRow` 校正）：只算**收起态**，
 * 展开是用户点了之后的事，那一次的增量由 ResizeObserver 量回来。
 */
export function estimateTurnChangesHeight(fileCount: number): number {
  if (fileCount <= 0) return 0;
  const rows = Math.min(fileCount, TURN_CHANGES_MAX_ROWS);
  const header = fileCount > 1 ? HEADER_HEIGHT_PX : SINGLE_TOP_PAD_PX;
  const more = fileCount > TURN_CHANGES_MAX_ROWS ? ROW_HEIGHT_PX : 0;
  return (
    GAP_PX + BORDER_PX + header + rows * ROW_HEIGHT_PX + more + BOTTOM_PAD_PX
  );
}

/** 路径末段：`src/a/b.ts` → `b.ts`（两种分隔符都认，Windows 路径也走这里）。 */
export function fileNameOf(filePath: string): string {
  const trimmed = filePath.replace(/[\\/]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return cut >= 0 ? trimmed.slice(cut + 1) : trimmed;
}

/** 父目录：`src/a/b.ts` → `src/a`；没有目录（`b.ts` / `/b.ts`）时为空串。 */
function parentDirOf(filePath: string): string {
  const trimmed = filePath.replace(/[\\/]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return cut > 0 ? trimmed.slice(0, cut) : "";
}

export interface TurnChangesProps {
  changes: TurnChange[];
  /**
   * 当前展开着吗。**展开态由调用方持有**，不在组件里 `useState`：条挂在虚拟
   * 行里，行随时会被卸载重建（新消息插进来、滚出视口再回来），存在组件里的
   * 话用户什么都没做，它自己就变回收起了。
   */
  expanded: boolean;
  /** 点「还有 N 个文件」/「收起」：交给调用方按轮记下这个选择。 */
  onToggleExpanded: (next: boolean) => void;
  /**
   * 点一行文件。路径原样交出去 —— 补绝对路径的口径只有一处
   * （ChatApp 的 `handleOpenFile`），这里再拼一次就会和消息里点路径分叉。
   */
  onOpenFile?: (path: string) => void;
  /** 点「撤销」：由调用方发一条请模型回滚这一轮这些文件的消息。 */
  onUndo?: (changes: TurnChange[]) => void;
  /**
   * 会话的根目录集合（工作目录 + 附加目录，工作目录在第一个）。不在里面的行
   * 只作记录、不给点击入口 —— 差异面板走 git 树，工作区外的文件在那棵树里没
   * 有位置（spec desktop/desktop-session-rail.md 场景 36）。缺席 = 每行都可点。
   */
  roots?: readonly string[];
}

export const TurnChanges: React.FC<TurnChangesProps> = ({
  changes,
  expanded,
  onToggleExpanded,
  onOpenFile,
  onUndo,
  roots,
}) => {
  // 这一轮没改文件：连壳都不留（空白与分隔线也算噪音，spec 场景 23）。
  if (changes.length === 0) return null;

  let additions = 0;
  let deletions = 0;
  for (const change of changes) {
    additions += change.additions;
    deletions += change.deletions;
  }
  const single = changes.length === 1;
  const hiddenCount = Math.max(0, changes.length - TURN_CHANGES_MAX_ROWS);
  const visible = expanded ? changes : changes.slice(0, TURN_CHANGES_MAX_ROWS);

  const fileRow = (change: TurnChange, index: number) => {
    const parent = parentDirOf(change.path);
    const content = (
      <>
        <span className="turn-changes-name">{fileNameOf(change.path)}</span>
        {parent !== "" && <span className="turn-changes-dir">{parent}</span>}
        <span className="turn-changes-diff">
          <span className="turn-changes-add">+{change.additions}</span>
          <span className="turn-changes-del">−{change.deletions}</span>
        </span>
      </>
    );
    const key = `${change.path}#${index}`;
    // 工作区外的文件：差异面板走的是 git 树，那棵树里没有这个文件，所以在改动条
    // 里就把入口断掉（口径同 CC 桌面端 —— 这行降级成一条只作记录的行），不是让
    // 用户点进面板再看一个空。**不额外加灰度**：CC 的静态行（`onOpen === null`）
    // 那套样式里没有任何颜色类，与可点的行只差 hover 面与 focus 环，这里跟着来。
    const outside =
      roots !== undefined && !isInsideSessionFolders(change.path, roots);
    // 没有 onOpenFile 时不能长得像能点：静态行不给 hover 面、不进 Tab 序列。
    if (!onOpenFile || outside) {
      const row = (
        <div
          key={key}
          className="turn-changes-row turn-changes-row--static"
          data-testid="turn-changes-row"
          data-outside={outside ? true : undefined}
          title={outside ? undefined : change.path}
        >
          {content}
        </div>
      );
      // 打不开的原因用真 tooltip 说，不用原生 `title`：后者的浮层由浏览器画，
      // 晚约一秒才出、样式不可控，也留不进截图。CC 那边同样是一个 tooltip 组件
      //（`An`）包住整行，不是 `title`。
      if (!outside) return row;
      // `portal`：这一行上面套着 `.turn-changes`（`overflow: hidden`）与虚拟列表
      //（`transform` 会换掉 fixed 的包含块），气泡留在原地会被裁掉。
      // `multiline`：气泡默认是 `nowrap` + 省略号，这句中文会被截断；开了才折行。
      return (
        <Tooltip
          key={key}
          text={OUTSIDE_TOOLTIP}
          // `top-right` = 气泡左缘贴行左缘（Tooltip 的命名：这颗是「贴左」）。
          // 用居中的 `top` 时，行很宽，气泡会落到卡片正中、压住上面那一行，
          // 看起来像在指别人。
          position="top-right"
          multiline
          portal
          className="turn-changes-row-wrap"
        >
          {row}
        </Tooltip>
      );
    }
    return (
      <button
        type="button"
        key={key}
        className="turn-changes-row"
        data-testid="turn-changes-row"
        title={change.path}
        onClick={() => onOpenFile(change.path)}
      >
        {content}
      </button>
    );
  };

  const undo = onUndo ? (
    <button
      type="button"
      className="turn-changes-undo"
      data-testid="turn-changes-undo"
      title="让模型撤销这一轮对这些文件的改动"
      onClick={() => onUndo(changes)}
    >
      撤销
    </button>
  ) : null;

  return (
    <div className="turn-changes" data-testid="turn-changes">
      {single ? (
        // 一个文件：不配标题行（「本轮改动 1 个文件」是废话），撤销跟在同一行右侧。
        <div className="turn-changes-single">
          {fileRow(changes[0], 0)}
          {undo}
        </div>
      ) : (
        <>
          <div className="turn-changes-head">
            <span className="turn-changes-title">
              本轮改动 {changes.length} 个文件
            </span>
            <span className="turn-changes-totals">
              <span className="turn-changes-add">+{additions}</span>
              <span className="turn-changes-del">−{deletions}</span>
            </span>
            {undo}
          </div>
          {visible.map(fileRow)}
          {hiddenCount > 0 && (
            <button
              type="button"
              className="turn-changes-more"
              data-testid="turn-changes-more"
              aria-expanded={expanded}
              onClick={() => onToggleExpanded(!expanded)}
            >
              {expanded ? "收起" : `还有 ${hiddenCount} 个文件`}
            </button>
          )}
        </>
      )}
    </div>
  );
};
