import React from "react";
import { SessionRailCard, type SessionRailCardSlots } from "../SessionRailCard";
import { CopyPathIcon } from "../FilePaneToolbarIcons";
import "../../styles/sessionRailCards/environment.css";

/**
 * 对话信息栏里的「环境」卡（spec desktop-session-rail.md「列里的一块内容」）。
 *
 * 只回答三个问题、各占一行：在哪个目录、哪个仓库的哪个分支、能不能换个目录。
 * 「这一行没数据」由这里判断 —— 缺字段的那一行不渲染，一行正文都拼不出来时整卡
 * 返回 `null`：卡片壳的注释说得很明白，不要发出一个空壳。
 *
 * 目录行展示末段、完整路径放 `title`：列只有 280 宽，长路径整条挤进来会把用户
 * 真正在看的目录名挤掉。复制按钮与「切换目录」由调用方决定给不给。
 */
export interface EnvironmentCardProps extends SessionRailCardSlots {
  /** 绝对路径，展示时取末段做 label，完整路径进 title 属性。 */
  workdir: string;
  /** 省略 = local。 */
  hostKind?: "local" | "ssh" | "wsl";
  /** SSH 主机名，`hostKind` 为 ssh 时展示。 */
  hostLabel?: string;
  repoName?: string;
  branch?: string;
  /** 有则在下方给一行「切换目录」。 */
  onChooseFolder?: () => void;
  /** 有则在目录行右侧给复制按钮。 */
  onCopyPath?: () => void;
}

/** 摘要里各宿主的一句话叫法。 */
const HOST_TEXT: Record<"local" | "ssh" | "wsl", string> = {
  local: "本地",
  ssh: "SSH",
  wsl: "WSL",
};

/**
 * 路径末段。webview 里拿不到 `node:path`（浏览器 bundle 引不了），所以两种分隔符
 * 一起认：桌面端在 Windows 上给的是 `C:\…`，SSH / WSL 给的是 `/home/…`。
 * 末段为空（根目录 `/`）时退回整条路径，总比显示空字符串强。
 */
function lastPathSegment(workdir: string): string {
  const segments = workdir.split(/[\\/]+/).filter(Boolean);
  return segments.length > 0 ? segments[segments.length - 1] : workdir;
}

export const EnvironmentCard: React.FC<EnvironmentCardProps> = ({
  id = "environment",
  workdir,
  hostKind = "local",
  hostLabel,
  repoName,
  branch,
  onChooseFolder,
  onCopyPath,
  onHide,
  onMoveUp,
  onMoveDown,
}) => {
  // 空字符串按「没给」处理：宿主拿不到值时常常给 ""，照原样渲染会留下一条空行。
  const path = workdir.trim();
  const repo = repoName?.trim() || undefined;
  const branchName = branch?.trim() || undefined;

  const hasDirectory = path.length > 0;
  const hasRepo = repo !== undefined || branchName !== undefined;

  // 一行正文都没有就不发卡片（复制按钮挂在目录行上，单独给不构成一行）。
  if (!hasDirectory && !hasRepo && !onChooseFolder) return null;

  const sshLabel = hostLabel?.trim();
  const hostText =
    hostKind === "ssh" && sshLabel ? `SSH ${sshLabel}` : HOST_TEXT[hostKind];
  const summary = branchName ? `${hostText} · ${branchName}` : hostText;

  return (
    <SessionRailCard
      id={id}
      title="环境"
      summary={summary}
      onHide={onHide}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
    >
      {hasDirectory && (
        <div
          className="session-rail-row session-rail-row--static"
          data-testid="environment-row-directory"
        >
          <span className="session-rail-row-primary" title={workdir}>
            {lastPathSegment(path)}
          </span>
          {onCopyPath && (
            <button
              type="button"
              className="session-rail-env-copy"
              aria-label="复制路径"
              title="复制路径"
              data-testid="environment-copy-path"
              onClick={onCopyPath}
            >
              <CopyPathIcon className="session-rail-env-copy-icon" />
            </button>
          )}
        </div>
      )}
      {hasRepo && (
        <div
          className="session-rail-row session-rail-row--static"
          data-testid="environment-row-repo"
        >
          <span className="session-rail-row-primary" title={repo}>
            {repo ?? branchName}
          </span>
          {repo !== undefined && branchName !== undefined && (
            <span className="session-rail-row-secondary">{branchName}</span>
          )}
        </div>
      )}
      {onChooseFolder && (
        <button
          type="button"
          className="session-rail-row"
          data-testid="environment-row-choose-folder"
          onClick={onChooseFolder}
        >
          <span className="session-rail-row-primary">切换目录</span>
        </button>
      )}
    </SessionRailCard>
  );
};
