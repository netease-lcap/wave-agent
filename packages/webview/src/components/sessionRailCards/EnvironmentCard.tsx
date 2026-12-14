import React from "react";
import { SessionRailCard, type SessionRailCardSlots } from "../SessionRailCard";
import {
  ContextDirectoryIcon,
  ContextLocalIcon,
  SshHostIcon,
  WslHostIcon,
} from "../HeaderIcons";
import { GitBranchIcon } from "../GitBranchIcon";
import "../../styles/sessionRailCards/environment.css";

/**
 * 对话信息栏里的「环境」卡（spec desktop-session-rail.md「用户故事：环境卡的各行」）。
 *
 * 三行回答三件事：在哪台机器（主机行）、起点在哪个目录（文件夹行）、哪个分支
 * （分支行）。形态照 Claude Code 桌面端的 Session info 卡：每行行首一颗类型图标
 * （主机按类型换、文件夹、分支），左侧没有小字 label —— 图标只回答「这一行是
 * 什么」，不表达状态、每行恒定。三颗图标全部取本仓既有矢量（ContextLocalIcon /
 * SshHostIcon / WslHostIcon / ContextDirectoryIcon / GitBranchIcon，同 16 网格、
 * 同 1.4 描边），不引 codicon 字形：主机那三颗要与工作目录下拉里的「本地 / SSH /
 * WSL」同款。
 *
 * 工作树**不占一行**（2026-12-13 起，此前是独立的第四行）：CC 的分支行就是把
 * 「哪个分支」与「在不在工作树里」说在同一行 —— 分支名 + 行尾一枚灰字 `Worktree`。
 * 完整路径只挂 title（悬停可读、不常驻占宽）：分支名那格挂完整分支名（中间省略
 * 后要能核全名），那枚标注挂着工作树路径。另起一行的版本会让
 * 280 宽里出现两条目录行，而它们答的是同一个问题（这个会话在哪儿跑）。
 *
 * 文件夹行照 CC 写两段：目录名（主文案色）+ 父路径（灰字，前面一个「·」）。
 * 那截灰字是**路径**不是父目录名（2026-12-13 对齐 CC：它渲染的是 `basePath ??
 * path` 这条路径）—— 「dev」这种名字离开上下文读不出是哪儿，`~/dev` 才是坐标。
 * home 前缀缩成「~」是纯字符串替换，不向宿主讨 home 目录（路径自己就带着它）；
 * 父路径过长时省略前缀、最后一级恒完整（拆两段交给 CSS，按真实宽度定省多少）。
 * 两段放不下时先省父路径。
 *
 * 附加目录（配置里 permissions.additionalDirectories 那一份）**不在这张卡里**：
 * 既不成行、文件夹行尾也没有「+」（spec 场景 70–76）。Remote Control 那行我方
 * 没有数据源，**留空** —— 不铺假数据也不放占位。
 *
 * 行内没有复制键（2026-12-13 用户拍板下线）：CC 那张卡的行是干净的，完整路径
 * 悬停看 title 就够。附加目录那颗「+」更早在 2026-12-11 下线（spec 场景 72）。
 *
 * 「这一行没数据」由这里判断 —— 缺字段的那一行不渲染，一行正文都拼不出来时整卡
 * 返回 null：卡片壳的注释说得很明白，不要发出一个空壳。
 *
 * 卡头右端那截摘要写这台机器（本机「本地」、远端是宿主给的显示名）—— 它在
 * **折叠态**才显形（整列口径见 SessionRailCard 的 `summary`），正好回答「卡收起来
 * 之后这是哪台机器」。2026-12-13 曾整段下线（理由是正文第一行已经说过）；2026-12-16
 * 按 CC 桌面端 18.57950.2.0 复核加回：它那张 environment 卡仍传 `summary: t.label`。
 */
export interface EnvironmentCardProps extends SessionRailCardSlots {
  /** 会话**起点目录**的绝对路径，展示时取末段做名字、父路径做灰字（home 缩成 `~`），完整路径进 title。 */
  workdir: string;
  /** 省略 = local。 */
  hostKind?: "local" | "ssh" | "wsl";
  /** 主机的显示名（Ubuntu (WSL)、SSH 主机名），ssh / wsl 时展示。 */
  hostLabel?: string;
  /**
   * 工作树的绝对路径（会话被 EnterWorktree 换过工作根、还没换回来时给；勾
   * worktree 新建 / 恢复的会话起手就在里面）。
   * 给了就在分支行尾多一枚 `Worktree` 标注，路径本身只进 title —— 不再单独占一行。
   * 会话绑在 SSH / WSL 主机上时照样给（路径是**那台机器上**的绝对路径，由远端 CLI
   * 经 RPC 报回）：远端同样能勾 worktree 新建、`EnterWorktree` 也在那台机器上跑，
   * 所以这里不按 `hostKind` 分档（spec desktop-session-rail.md 场景 7）。
   */
  worktree?: string;
  branch?: string;
}

/** 主机行那颗图标：本地 / SSH / WSL 各一颗，与工作目录下拉里的同款。 */
const HOST_ICON = {
  local: ContextLocalIcon,
  ssh: SshHostIcon,
  wsl: WslHostIcon,
};

/** 路径末段。webview 里拿不到 node:path（浏览器 bundle 引不了），所以两种分隔符
 * 一起认：桌面端在 Windows 上给的是 C:\…，SSH / WSL 给的是 /home/…。
 * 末段为空（根目录 /）时退回整条路径，总比显示空字符串强。 */
function lastPathSegment(workdir: string): string {
  const segments = workdir.split(/[\\/]+/).filter(Boolean);
  return segments.length > 0 ? segments[segments.length - 1] : workdir;
}

/**
 * 分支名的中间省略（照 CC 的 branchName）：长名截成「头 13 + ... + 末 10」，
 * 两头都留得住 —— 截图里 `claude/casual...ing-a04873` 就是这一手，尾部那截哈希
 * 正是分辨同名分支的东西，尾部省略会把它切掉。短名原样返回（绝大多数分支名都短，
 * 剩下的窄屏兜底交给 CSS 的 ellipsis）。
 */
function middleEllipsis(name: string, head = 13, tail = 10): string {
  if (name.length <= head + tail + 3) return name;
  return name.slice(0, head) + "..." + name.slice(-tail);
}

/** home 前缀：`/Users/<u>`、`/home/<u>`、`/root` 缩成 `~`。
 *
 * Windows 的 `C:\Users\<u>` **不缩**：反斜杠配波浪线的 `~\github` 没人这么写。
 * 2026-12-14 重抓的 CC 前端（build `495794f80c`）里，环境卡的父路径就是原样绝对路径
 * （`C:\Us…github`，只做宽度省略），全库只剩 import 来源卡那一处带 Windows 分支的
 * `~` 缩写，跟这张卡无关。纯字符串替换，路径本身带着 home，不需要宿主再下发 home 目录。 */
const HOME_PREFIX = /^(?:\/(?:Users|home)\/[^/\\]+|\/root)(?=$|[\\/])/i;

/**
 * 把父路径拆成「前缀」与「最后一级」：省略只发生在前缀里，最后一级永远完整。
 *
 * 为什么要拆：CSS 的 `text-overflow` 只能尾部省略，而这里要的恰恰是**保住尾部**
 * （最后一级说明「挂在哪儿」）。拆两段后前缀吃满剩余宽度、真放不下才被 CSS 打
 * 省略号 ⇒ 视觉上就是中间省略，且省多少由**真实宽度**决定 —— 早先按字符数写死
 * 「头 9 + 末 8」，280 宽里右边还空着一大截就已经截了（2026-12-13 用户指出）。
 *
 * 分隔符归前缀（`head` 以 `/` 或 `\\` 结尾、`tail` 只有名字）：CC 桌面端的省略态
 * 是 `C:\\Us…github`，省略号直接贴着最后一级（本机 18.35363.2.0 的路径组件拼的
 * 就是 `${头}…${尾}`）。分隔符留在前缀里，被 `text-overflow` 连同后面的字符一起
 * 吃掉，即同一个形态；完整显示时拼回去仍是 `…/nested`。
 */
function splitParentPath(parent: string): { head: string; tail: string } {
  const sep = Math.max(parent.lastIndexOf("/"), parent.lastIndexOf("\\"));
  if (sep < 0) return { head: "", tail: parent };
  return { head: parent.slice(0, sep + 1), tail: parent.slice(sep + 1) };
}

/**
 * 文件夹行那截灰字：末段之前的那条路径，home 前缀缩成「~」。
 *
 * 给**路径**而不是父目录名：名字离开上下文读不出是哪儿（"dev" 是哪个 dev？），
 * 路径才是坐标 —— CC 那张卡右侧渲染的也是 `basePath ?? path` 这条路径。
 * 只有一级的（`/home`、`C:\`）没有可读的父路径，返回 undefined。
 */
function parentPathValue(workdir: string): string | undefined {
  const segments = workdir.split(/[\\/]+/).filter(Boolean);
  if (segments.length < 2) return undefined;
  // 去掉末段与可能的尾部分隔符；分隔符风格跟着原路径走（Windows 上是反斜杠）。
  const cut = workdir.replace(/[\\/]+$/, "");
  const sep = Math.max(cut.lastIndexOf("/"), cut.lastIndexOf("\\"));
  if (sep <= 0) return undefined;
  return cut.slice(0, sep).replace(HOME_PREFIX, "~");
}

/** 主机行的那句话：远端用宿主给的显示名（Ubuntu (WSL)、SSH 主机名），本地就是
 * 「本地」。宿主没给显示名时也退回「本地」—— 拼不出名字也总得回答「在哪」。 */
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
  onHide,
  onMoveUp,
  onMoveDown,
}) => {
  // 空字符串按「没给」处理：宿主拿不到值时常常给 ""，照原样渲染会留下一条空行。
  const path = workdir.trim();
  const branchName = branch?.trim() || undefined;
  // 工作树不分本机 / 远端：远端的路径由那台机器的 CLI 报回，与本机的在卡里一样读
  // （文件夹行的起点目录本来就是远端路径）。空字符串照样按「没给」处理。
  const worktreePath = worktree?.trim() || undefined;
  const hasDirectory = path.length > 0;
  const hasWorktree = worktreePath !== undefined;

  // 分支行的值：有分支用分支名；分支还没取到时退回工作树目录名 —— 那一行照样
  // 回答「在哪个工作树里跑」，不因为缺一个字段整行消失。
  const rawBranchValue =
    branchName ?? (worktreePath ? lastPathSegment(worktreePath) : undefined);
  const branchValue =
    rawBranchValue === undefined ? undefined : middleEllipsis(rawBranchValue);
  const hasBranchRow = branchValue !== undefined;

  // 文件夹行与分支行都没有就不发卡片：只剩主机行答不了「在哪干活」。
  if (!hasDirectory && !hasBranchRow) {
    return null;
  }

  // 主机行的文字，同时也是卡头那截摘要（折叠态才显形，见文件头注释）。
  const place = placeText(hostKind, hostLabel);
  const HostIcon = HOST_ICON[hostKind];
  const parentPath = hasDirectory ? parentPathValue(path) : undefined;
  // 两段渲染：前缀可被 CSS 省略，最后一级不缩 —— 尾部正是「挂在哪儿」。
  const parentParts =
    parentPath === undefined ? undefined : splitParentPath(parentPath);

  return (
    <SessionRailCard
      id={id}
      title="环境"
      summary={place}
      onHide={onHide}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
    >
      {/* 主机行：本地 / 远端主机名。目录名不在这里出现（那是下一行的事）。 */}
      <div
        className="session-rail-row session-rail-row--static"
        data-testid="environment-row-place"
      >
        <span className="session-rail-env-icon">
          <HostIcon />
        </span>
        <span className="session-rail-row-primary">{place}</span>
      </div>
      {hasDirectory && (
        <div
          className="session-rail-row session-rail-row--static"
          data-testid="environment-row-directory"
        >
          <span className="session-rail-env-icon">
            <ContextDirectoryIcon />
          </span>
          <span
            className="session-rail-row-primary session-rail-env-row-value"
            title={workdir}
          >
            <span className="session-rail-env-row-text">
              {lastPathSegment(path)}
            </span>
            {parentParts !== undefined && (
              <span className="session-rail-env-parent">
                <span className="session-rail-env-parent-lead">
                  · {parentParts.head}
                </span>
                <span className="session-rail-env-parent-tail">
                  {parentParts.tail}
                </span>
              </span>
            )}
          </span>
        </div>
      )}
      {hasBranchRow && (
        <div
          className="session-rail-row session-rail-row--static"
          data-testid="environment-row-branch"
        >
          <span className="session-rail-env-icon">
            <GitBranchIcon />
          </span>
          <span className="session-rail-row-primary" title={rawBranchValue}>
            {branchValue}
          </span>
          {hasWorktree && (
            // 标注自己带工作树路径：分支名那格的 title 是完整分支名（中间省略后
            // 要能悬停看全名），工作树路径没地方可挂，就挂在这枚标注上。
            <span
              className="session-rail-row-secondary session-rail-env-worktree-badge"
              title={worktreePath}
              data-testid="environment-worktree-badge"
            >
              Worktree
            </span>
          )}
        </div>
      )}
    </SessionRailCard>
  );
};
