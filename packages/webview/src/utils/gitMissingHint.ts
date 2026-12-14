/**
 * 「需要 git」那一行的完整说明（中文），给桌面端新建对话页的分支 / worktree
 * 控件用 —— spec `desktop/desktop-sessions.md` 场景 4：git 装不上时那组控件
 * 留在原位但不可操作，行内只写原因（「需要 git」），装法 + 「装完重启应用」由
 * 气泡给全文。
 *
 * 为什么不复用 SDK 的 `utils/gitInstallHint.ts`：那一份是给 CLI 用的英文句
 * （CLI 一律英文），而且 webview 只准引 SDK 的 `/types`、`/constants` 两个
 * node-free 入口 —— 为一个纯函数扩公共面不值得，两份各留一份、靠这条注释互相
 * 指认（同 `utils/` 里其它「webview 自己重写一份」的先例）。
 *
 * 平台由**宿主**给（`GitBranchesResult.platform`，即真正跑 git 那个进程的
 * `process.platform`），不靠自己嗅探：桌面 pane 可能连的是 SSH / WSL 主机，
 * VS Code / JetBrains 也可能是 remote 工作区 —— 那时 git 在另一台机器上，装法
 * 得按它的系统说。只有老宿主没带这个字段时才退回嗅探本机。
 */
export function gitMissingHint(platform?: string): string {
  const why = "需要先安装 git 才能选分支或创建 worktree。";
  const kind = platformKind(platform);
  if (kind === "win") {
    return `${why}可从 https://git-scm.com/download/win 下载，安装后重启应用。`;
  }
  if (kind === "mac") {
    return `${why}运行 \`xcode-select --install\` 即可安装，装完重启应用。`;
  }
  return `${why}用系统的包管理器安装，装完重启应用。`;
}

/**
 * `process.platform` 的值（`win32` / `darwin` / `linux` …）与
 * `navigator.platform` / UA 的写法（`Win32` / `MacIntel`）混在一起，这里
 * 统一按子串判，两种来源都认。
 *
 * 顺序不能反：`darwin` 里含 `win`，先判 Windows 会把 macOS 当成 Windows。
 */
function platformKind(platform?: string): "win" | "mac" | "other" {
  const tag = platform
    ? platform.toLowerCase()
    : typeof navigator === "undefined"
      ? ""
      : `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`.toLowerCase();
  if (tag.includes("darwin") || tag.includes("mac")) return "mac";
  if (tag.includes("win")) return "win";
  return "other";
}
