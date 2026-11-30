---
name: run-vscode
description: 跑起、驱动并截图 CodeWave IDE 的 VS Code 扩展——用 @vscode/test-electron 起真 Extension Development Host，登进扩展宿主执行命令、经 CDP 截图。改到 VS Code 侧的面板、侧边栏、设置页、命令、CLI 子进程时用它：build、launch、run the extension、drive VS Code、screenshot the extension。
---

# 跑起来：VS Code 扩展（`packages/vscode`）

扩展宿主（`extension.cjs`）经 StdioAgent 用 JSON-RPC 驱动内嵌的 `wave --stdio` 子进程，界面是同步自 `packages/webview` 的产物。

驱动脚本 `driver.mjs`（与本文件同级）用 `@vscode/test-electron` 的 `runTests` 起**真 VS Code**（`--extensionDevelopmentPath` 指向本包），扩展宿主里加载 `spec.cjs` 执行计划；截图走 CDP（driver 会带上 `--remote-debugging-port`），拿的是 Chromium 渲染的整个窗口，跟桌面上谁在最前面无关。

## Build

```bash
pnpm vsce:build
```

根目录的 `vsce:build` = 建 webview 产物 + 编扩展。它**不**建 `packages/code`：内置 CLI（`dist/wave-cli`）是从 `packages/code/dist/bundle/wave.mjs` 拷过来的，这份缺失或不新鲜时要先 `pnpm -F wave-code build`（`bundleCli` 会按 sha256 报「缺少 wave CLI 构建产物」）。

## Run（agent 路径）

```bash
cd packages/vscode
S="C:/Users/${USERNAME:-$USER}/AppData/Local/Temp/run-vscode-shots"
mkdir -p "$S"
printf 'launch\nexec wave-code.openChatTab\nwait 20000\nss 01-chat-tab.png\nexec wave-code.openChatSidebar\nwait 6000\nss 02-sidebar.png\nexec wave-code.openSettings\nwait 6000\nss 03-settings.png\nquit\n' > "$S/cmds.txt"
node .wave/skills/run-vscode/driver.mjs --shots "$S" < "$S/cmds.txt"
```

输出里每行 `[run-vscode] screenshot -> …\01-chat-tab.png` 就是截图：`01` 是编辑器区里的聊天标签页，`02` 是侧边栏视图，`03` 是设置页。看不了图就等于没验——用 Read 读那三张 png。

命令（stdin 一行一条）：

| 命令                      | 作用                                                           |
| ------------------------- | -------------------------------------------------------------- |
| `launch`                  | 起 Extension Development Host（整个脚本必须调一次）            |
| `exec <commandId> [json]` | 在扩展宿主里执行命令，如 `exec wave-code.openChatTab`          |
| `wait <ms>`               | 等界面稳下来；首次开会话 20000 起                              |
| `ss [file]`               | 经 CDP 截图；不给文件名就按 `01.png`、`02.png`… 落在 `--shots` |
| `note <text>`             | 往输出里打一行标记，方便对齐时间点                             |
| `quit`                    | 结束本轮、关掉窗口                                             |

进程参数：`--shots <dir>`（截图目录，默认系统 temp）、`--port <n>`（CDP 端口，默认 9333）、`--build`（先跑 `pnpm run compile`）。

可用的命令 id 来自 `package.json` 的 `contributes.commands` 与 `src/extension.ts`：`wave-code.openChatTab` / `openChatSidebar` / `openChatWindow` / `focusView` / `openSettings` / `wave-code.addToWave`，补全相关的是 `wave.acceptInlineCompletion` / `wave.nextEdit.jump`。

## 人类路径

```bash
pnpm vsce:run
```

根目录的 `vsce:run` = `pnpm -F wave-vscode run compile` + `code --extensionDevelopmentPath packages/vscode --new-window`（`scripts/dev.mjs` 负责跨平台，并给 CLI 带上 `LOG_LEVEL=DEBUG`）。窗口里手动点即可，跟 driver 的区别只是没人替你执行命令。

## 坑（都踩过）

- **`ELECTRON_RUN_AS_NODE=1` 会让 Code.exe 起成 node**：它把启动参数当模块加载，报 `Cannot find module <workspace>`，窗口根本不出现。本机 shell 就带着这个变量；driver 起进程前会删掉它。
- **不要靠 OS 截屏**：本机 AV 策略会拦 `Add-Type -MemberDefinition`（P/Invoke），拿不到窗口 rect；就算拿得到，桌面上别的窗口会随时盖上来（这台机器是真人在用的交互桌面，实测截到过任务视图和应用窗口）。CDP 截图没有这些问题。
- **`--disable-extensions` 会弹「All installed extensions are temporarily disabled」**：这是必然的，它挡的是用户装的扩展（包括 GitHub Copilot Chat 自带的行内 provider），本包的开发扩展照样加载。
- **编辑器区的聊天标签页会停在「正在启动会话…」**：本机该构建上实测 20s+ 仍未起来，而同时打开的**侧边栏视图**能立刻渲染空态。要截有内容的画面就开侧边栏或设置页；别把这个当成本次改动的回归，先对照同一份构建的侧边栏。
- **每次都是全新 profile**：`--user-data-dir` 指向 temp 里新建的目录，且只写了一条 `window.newWindowDimensions: maximized`。所以窗口里没有登录态、没有历史会话，跟用户日常那个 VS Code 完全隔离；想看真实用户态用人类路径。
- **`~/.wave/cli/vscode` 是扩展自己的 CLI 运行副本**：扩展把 `dist/wave-cli` 按内容 sha256 复制到真实用户主目录下（不是 temp），删掉它会触发重拷和「正在同步 CLI」阶段。
- **`runTests` 退出码不代表 UI 正常**：扩展宿主里的异常只写日志（`<profile>/logs/<时间>/window1/exthost/`、`~/.wave/logs/vscode.log`），进程照样 exit 0。判读靠截图和日志。

## Troubleshooting

| 症状                                        | 处理                                                                    |
| ------------------------------------------- | ----------------------------------------------------------------------- |
| `No VS Code found`                          | 设 `WAVE_E2E_VSCODE` 指向编辑器可执行文件                               |
| `dist/extension.cjs is missing`             | `pnpm vsce:build`                                                       |
| `CDP 里没有 page 目标`                      | 端口被占（`--port` 换一个）或 VS Code 没起来，看输出的 `session failed` |
| 截图里窗口很小 / 被别的窗口压着             | 截图是 CDP 抓的，不受影响；窗口小只是 profile 里那条最大化设置没生效    |
| 命令执行失败只打一行 `step failed (exec …)` | 命令 id 写错或扩展没激活（先 `exec wave-code.openChatTab` 把它唤醒）    |

## 分工

- 共享 UI（`packages/webview/src`）的行为与样式 → `/run-remote-page`（远控页）或 webview 的 e2e（`pnpm -F wave-webview run test:e2e`）。
- 扩展的自动化套件（行内补全 / IDE 上下文，真 IDE + 真模型）→ `pnpm -F wave-vscode run test:e2e:completion`、`test:e2e:ide-context`，写法见 `.wave/skills/real-machine-testing` 的插件端一节。
- CLI 侧（终端界面、工具调用、权限弹窗）→ `/run-cli`；SDK → `/run-agent-sdk`。
