import React from "react";
import { SessionRailCard, type SessionRailCardSlots } from "../SessionRailCard";
import "../../styles/sessionRailCards/changes.css";

/**
 * 对话信息栏「改动」卡（spec desktop-session-rail.md「列里的一张卡」）。
 *
 * 摘要给全量（文件数 + 增删行总数），正文只列前 maxRows 个文件，余下的收成
 * 一行不可点的「还有 N 个文件」—— 这一列长期常驻，几十个文件全铺开会把下面
 * 的卡全挤出去；完整清单在右侧面板（onOpenPanel）。
 *
 * 文件名只显示末段（280 宽放不下路径），完整路径挂在行的 title 上；增删行按
 * 编辑器的 git 装饰色分绿 / 红。
 */
export interface ChangesCardProps extends SessionRailCardSlots {
  files: Array<{
    path: string;
    status: "added" | "modified" | "deleted" | "renamed" | "untracked";
    additions: number;
    deletions: number;
  }>;
  onOpenFile?: (path: string) => void;
  onOpenPanel?: () => void;
  maxRows?: number; // 默认 5，超出给「还有 N 个文件」一行（不可点）
}

const DEFAULT_MAX_ROWS = 5;

/** 路径的末段：`src/a/b.ts` → `b.ts`（两种分隔符都认，Windows 路径也走这里）。 */
export function fileNameOf(filePath: string): string {
  const trimmed = filePath.replace(/[\\/]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return cut >= 0 ? trimmed.slice(cut + 1) : trimmed;
}

/** 全量增删行总数（摘要用）：`+12 / -3` 里的两个数。 */
export function changesTotals(files: ChangesCardProps["files"]): {
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    if (Number.isFinite(file.additions)) additions += file.additions;
    if (Number.isFinite(file.deletions)) deletions += file.deletions;
  }
  return { additions, deletions };
}

export const ChangesCard: React.FC<ChangesCardProps> = ({
  id = "changes",
  files,
  onOpenFile,
  onOpenPanel,
  maxRows = DEFAULT_MAX_ROWS,
  onHide,
  onMoveUp,
  onMoveDown,
}) => {
  if (files.length === 0) return null;
  const totals = changesTotals(files);
  const limit = Number.isFinite(maxRows)
    ? Math.max(0, Math.floor(maxRows))
    : DEFAULT_MAX_ROWS;
  const visible = files.slice(0, limit);
  const hidden = files.length - visible.length;
  return (
    <SessionRailCard
      id={id}
      onHide={onHide}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
      title="改动"
      summary={
        <>
          {files.length} 个文件{" "}
          <span className="session-rail-changes-add">+{totals.additions}</span>
          {" / "}
          <span className="session-rail-changes-del">-{totals.deletions}</span>
        </>
      }
      onOpenPane={onOpenPanel}
      openPaneLabel="打开面板"
    >
      {visible.map((file, index) => {
        const content = (
          <>
            <span className="session-rail-row-primary session-rail-changes-name">
              {fileNameOf(file.path)}
            </span>
            <span className="session-rail-changes-counts">
              <span className="session-rail-changes-add">
                +{file.additions}
              </span>
              <span className="session-rail-changes-del">
                -{file.deletions}
              </span>
            </span>
          </>
        );
        const key = `${file.path}#${index}`;
        // 只有给了 onOpenFile 时才真的可点：静态行不能长得像能点（cursor、hover
        // 面、焦点环都由 .session-rail-row--static 关掉）。
        return onOpenFile ? (
          <button
            type="button"
            className="session-rail-row"
            key={key}
            title={file.path}
            data-status={file.status}
            onClick={() => onOpenFile(file.path)}
          >
            {content}
          </button>
        ) : (
          <div
            className="session-rail-row session-rail-row--static"
            key={key}
            title={file.path}
            data-status={file.status}
          >
            {content}
          </div>
        );
      })}
      {hidden > 0 && (
        <div
          className="session-rail-row session-rail-row--static session-rail-changes-more"
          data-testid="session-rail-changes-more"
        >
          <span className="session-rail-row-primary">还有 {hidden} 个文件</span>
        </div>
      )}
    </SessionRailCard>
  );
};
