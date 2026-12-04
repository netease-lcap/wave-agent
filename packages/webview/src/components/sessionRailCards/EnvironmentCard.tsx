import React from "react";
import { SessionRailCard, type SessionRailCardSlots } from "../SessionRailCard";
import { CopyPathIcon } from "../FilePaneToolbarIcons";
import { Tooltip } from "../Tooltip";
import "../../styles/sessionRailCards/environment.css";

/**
 * 对话信息栏里的「环境」卡（spec desktop-session-rail.md「用户故事：环境卡的各行」）。
 *
 * 一行回答一个问题：这是什么地方（地点行）、起点在哪个目录（文件夹行）、这次会话
 * 改在哪个工作树里跑（工作树行，只有工作树会话才有）、哪个分支（分支行）。与
 * Claude Code 的 Session info 卡同构——它也是 `Folder` 行给会话起点（`originCwd`）、
 * `Worktree` 行另起一行给工作树（`workingDir`），主机是 `Host` 行、从不带目录名；
 * 一张行同时说两个事实，就会出现「地点行和目录行同名」这种重复。附加目录（配置里
 * `permissions.additionalDirectories` 那一份）**不在这张卡里**：既不成行、文件夹行尾
 * 也没有「+」（spec 场景 70–76），那份列表仍由宿主推给界面、只供改动条判根；
 * Remote Control 那行我方没有数据源，**留空**——不铺假数据也不放占位。
 *
 * 每一行也是照 CC 摆的：左端一枚弱化小字 label（主机 / 文件夹 / 工作树 / 分支），
 * 右边是值。CC 的行没有类别图标——它的行渲染里只有 label 与 value——所以这里也不放
 * 图标：14px 下「文件夹」和「工作树」两个近似的目录图形分不出谁是谁，而汉字 label
 * 一眼就能读。
 *
 * 复制键的位置也照 CC 的槽位分工：复制键在名字**之后**（`after` 槽，卷 A 的
 * `zD`）。文件夹行与工作树行的复制键是各自跟着目录名走的、本来就不在同一列 ——
 * 不为了让这两行对齐把两颗键都推到行尾；行尾的 `trailing` 槽现在空着（原先那颗「+」
 * 已在 2026-12-11 随附加目录一起下线，spec 场景 72）。
 *
 * 「这一行没数据」由这里判断 —— 缺字段的那一行不渲染，一行正文都拼不出来时整卡
 * 返回 `null`：卡片壳的注释说得很明白，不要发出一个空壳。
 *
 * 摘要（折叠态那一行）就是地点行的文字：折叠起来先回答「在哪台机器上」。目录行与
 * 工作树行都只展示末段、完整路径进 `title`：列只有 280 宽，长路径整条挤进来会把
 * 用户真正在看的目录名挤掉（CC 靠 `~` 缩写 + `truncate`，它的卡是 360 宽，我们这
 * 280 宽照搬会把末段也切掉）。父目录不另占一段。复制按钮由调用方决定给不给。
 */
export interface EnvironmentCardProps extends SessionRailCardSlots {
  /** 会话**起点目录**的绝对路径，展示时取末段做 label，完整路径进 title 属性。 */
  workdir: string;
  /** 省略 = local。 */
  hostKind?: "local" | "ssh" | "wsl";
  /** 主机的显示名（`Ubuntu (WSL)`、SSH 主机名），ssh / wsl 时展示。 */
  hostLabel?: string;
  /**
   * 工作树的绝对路径（本地会话被 EnterWorktree 换过工作根、还没换回来时才有）。
   * 给了就多出「工作树」一行 —— 与文件夹行分开，不再往地点行里塞目录名。
   * 远端会话的工作树在远端，不在这张卡的口径里。
   */
  worktree?: string;
  branch?: string;
  /** 有则在文件夹行右侧给复制按钮。 */
  onCopyPath?: () => void;
  /** 有则在工作树行右侧也给复制按钮（复制工作树完整路径）。 */
  onCopyWorktreePath?: () => void;
}

/**
 * 路径末段。webview 里拿不到 `node:path`（浏览器 bundle 引不了），所以两种分隔符
 * 一起认：桌面端在 Windows 上给的是 `C:\…`，SSH / WSL 给的是 `/home/…`。
 * 末段为空（根目录 `/`）时退回整条路径，总比显示空字符串强。
 */
function lastPathSegment(workdir: string): string {
  const segments = workdir.split(/[\\/]+/).filter(Boolean);
  return segments.length > 0 ? segments[segments.length - 1] : workdir;
}

/**
 * 地点行的那句话：远端用宿主给的显示名（`Ubuntu (WSL)`、SSH 主机名），本地就是
 * `本地`。宿主没给显示名时也退回 `本地`——拼不出名字也总得回答「在哪」。
 */
function placeText(
  kind: "local" | "ssh" | "wsl",
  hostLabel: string | undefined,
): string {
  if (kind !== "local") return hostLabel?.trim() || "本地";
  return "本地";
}

export const EnvironmentCard: React.FC<EnvironmentCardProps> = ({
  id = "environment",
  workdir,
  hostKind = "local",
  hostLabel,
  worktree,
  branch,
  onCopyPath,
  onCopyWorktreePath,
  onHide,
  onMoveUp,
  onMoveDown,
}) => {
  // 空字符串按「没给」处理：宿主拿不到值时常常给 ""，照原样渲染会留下一条空行。
  const path = workdir.trim();
  const branchName = branch?.trim() || undefined;
  // 工作树行只在本地会话里露（远端会话的工作树不在本机）。
  const worktreePath =
    hostKind === "local" ? worktree?.trim() || undefined : undefined;
  const hasDirectory = path.length > 0;
  const hasWorktree = worktreePath !== undefined;
  const hasBranch = branchName !== undefined;

  // 一行正文都没有就不发卡片（复制按钮挂在目录行上，单独给不构成一行）。
  if (!hasDirectory && !hasWorktree && !hasBranch) {
    return null;
  }

  // 地点行同时是摘要：折叠起来先回答「在哪台机器上」。
  const place = placeText(hostKind, hostLabel);

  return (
    <SessionRailCard
      id={id}
      title="环境"
      summary={place}
      onHide={onHide}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
    >
      {/* 地点行：本地 / 远端主机名。目录名不在这里出现（那是下面两行的事）。 */}
      <div
        className="session-rail-row session-rail-row--static"
        data-testid="environment-row-place"
      >
        <span className="session-rail-env-row-label">主机</span>
        <span className="session-rail-row-primary">{place}</span>
      </div>
      {hasDirectory && (
        <div
          className="session-rail-row session-rail-row--static"
          data-testid="environment-row-directory"
        >
          <span className="session-rail-env-row-label">文件夹</span>
          <span
            className="session-rail-row-primary session-rail-env-row-value"
            title={workdir}
          >
            <span className="session-rail-env-row-text">
              {lastPathSegment(path)}
            </span>
            {onCopyPath && (
              <Tooltip
                text="复制路径"
                position="bottom"
                className="session-rail-env-copy-tip"
              >
                <button
                  type="button"
                  className="session-rail-env-copy"
                  aria-label="复制路径"
                  data-testid="environment-copy-path"
                  onClick={onCopyPath}
                >
                  <CopyPathIcon className="session-rail-env-copy-icon" />
                </button>
              </Tooltip>
            )}
          </span>
        </div>
      )}
      {worktreePath !== undefined && (
        <div
          className="session-rail-row session-rail-row--static"
          data-testid="environment-row-worktree"
        >
          <span className="session-rail-env-row-label">工作树</span>
          <span
            className="session-rail-row-primary session-rail-env-row-value"
            title={worktreePath}
          >
            <span className="session-rail-env-row-text">
              {lastPathSegment(worktreePath)}
            </span>
            {onCopyWorktreePath && (
              <Tooltip
                text="复制工作树路径"
                position="bottom"
                className="session-rail-env-copy-tip"
              >
                <button
                  type="button"
                  className="session-rail-env-copy"
                  aria-label="复制工作树路径"
                  data-testid="environment-copy-worktree"
                  onClick={onCopyWorktreePath}
                >
                  <CopyPathIcon className="session-rail-env-copy-icon" />
                </button>
              </Tooltip>
            )}
          </span>
        </div>
      )}
      {hasBranch && (
        <div
          className="session-rail-row session-rail-row--static"
          data-testid="environment-row-branch"
        >
          <span className="session-rail-env-row-label">分支</span>
          <span className="session-rail-row-primary">{branchName}</span>
        </div>
      )}
    </SessionRailCard>
  );
};
