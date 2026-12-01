---
name: run-desktop
description: 跑起、驱动并截图 CodeWave IDE 桌面端（Electron）——启动真窗口、点界面、填输入框、按键、截图落盘。改到桌面端 pane、侧边栏、设置页、插件市场、会话列表这些真窗口里的东西时用它：build、launch、start、drive、screenshot、take a screenshot of the desktop app。
---

# 跑起来：CodeWave IDE（`packages/desktop`）

Electron 主进程包住共享 webview（`webview/` 由 `packages/webview/dist` 同步而来），每个会话 spawn 一个 `wave --stdio`。

驱动脚本 `driver.mjs`（与本文件同级）用 Playwright 的 `_electron` 起**真窗口**，站在 CDP 上操作页面：截图看的是真渲染，点击走的是真 React 事件。所有路径相对 `packages/desktop/`。

## Prerequisites

```bash
pnpm install
```

electron 二进制在第一次解析时自动下载（~`node_modules/.pnpm/electron@*/dist/electron`，Windows 上是 `electron.exe`）；`node-pty` 只在真会话里用到。

Linux 上没有桌面会话（`$DISPLAY` 为空）时还要 xvfb —— 不装窗口根本起不来：

```bash
apt-get install -y xvfb
```

## Build

```bash
pnpm -F wave-webview build      # 共享 UI 产物：syncWebview 只拷不建
pnpm -F wave-code build         # bundleCli 要 packages/code/dist/bundle/wave.mjs
pnpm -F wave-desktop compile    # sync:webview + bundleCli + tsup
```

三条都要：少了前两条，`compile` 会以「缺少 wave CLI 构建产物」或「Missing chat.js」退出。改 webview 源码后重跑第一条 + 第三条即可。

## Run（agent 路径）

Linux / macOS（没有 `$DISPLAY` 时 `xvfb-run -a` 是必需的；本机有桌面会话可以去掉这个前缀）：

```bash
cd packages/desktop
S="${TMPDIR:-/tmp}/run-desktop-shots"
mkdir -p "$S"
printf 'launch\nwait 4000\nss\nclick text=插件市场\nwait 1500\nss\nquit\n' > "$S/cmds.txt"
xvfb-run -a node .wave/skills/run-desktop/driver.mjs --shots "$S" < "$S/cmds.txt"
```

Windows（git bash）：

```bash
cd packages/desktop
S="C:/Users/${USERNAME:-$USER}/AppData/Local/Temp/run-desktop-shots"
mkdir -p "$S"
printf 'launch\nwait 4000\nss\nclick text=插件市场\nwait 1500\nss\nquit\n' > "$S/cmds.txt"
node .wave/skills/run-desktop/driver.mjs --shots "$S" < "$S/cmds.txt"
```

输出里每行 `[driver] screenshot -> …\01.png` / `02.png` 就是截图：`01` 是首屏，`02` 是点进插件市场之后。看不了图就等于没验——用 Read 读那两张 png。

命令（stdin 一行一条）：

| 命令                     | 作用                                                       |
| ------------------------ | ---------------------------------------------------------- |
| `launch`                 | 起 Electron 并拿到窗口（`--inspect` + CDP，窗口是真窗口）  |
| `wait <ms>`              | 等界面稳下来；首屏 4000 起                                 |
| `ss [file]`              | 截图；不给文件名就按 01/02… 落在 `--shots`                 |
| `text [selector]`        | 打印 `body.innerText`（或某元素的）——找选择器用            |
| `click <selector>`       | Playwright 选择器，如 `text=插件市场`、`[data-testid="x"]` |
| `fill <selector> <text>` | 往输入框灌文本                                             |
| `press <key>`            | `Enter` / `Escape` / `Control+a` …                         |
| `eval <expr>`            | 在页面里求值，拿不到界面上直接能看到的东西时用             |
| `show` / `hide`          | 把窗口摆回屏幕中央显示 / 再挪回屏幕外（见「静默启动」）    |
| `url` / `quit`           | 当前 URL / 关掉应用                                        |

进程参数：`--shots <dir>`（截图目录，默认系统 temp）、`--fresh`（先删 dev profile，从零状态开始）、`--show`（窗口正常显示，见「静默启动」）。

有用户数据才看得见会话列表和侧边栏：driver 用的是这个应用自己的 dev profile（`%APPDATA%\wave-desktop-dev`，见「坑」）。它在同一台机器的多次 dev 运行之间共享，所以首屏里可能已经有别的会话。

## 静默启动（默认，不打扰正在用桌面端的人）

`launch` 默认不抢前台：窗口挪到屏幕外、不进任务栏、不可聚焦，启动前那个窗口的前台立刻被还回去。驱动用 PowerShell P/Invoke（`GetForegroundWindow` / `SetForegroundWindow`）做这半件事，日志里能看到 `[driver] foreground hwnd=…` 和 `[driver] foreground restored`。

实测一轮 30 秒驱动（含 launch / 两次截图 / 一次点击 / quit），每 200 ms 采一次前台：143 个样本里只有 **2 个（0.22 秒）** 落在 electron 上，其余全是启动前那个窗口。改之前是整个运行期间都占着前台。

截图和点击不受影响 —— CDP 把窗口自己的 surface 截下来，不需要窗口在屏幕里、也不需要它拥有焦点（实测静默态截图与正常态一致：真渲染、页面脚本继续跑、点击照旧生效）。

需要人眼看、录屏、演示时加 `--show`；运行中也能用 `show` / `hide` 来回切。非 Windows 只有「挪窗口」这半件事（没有全局前台可归还）；PowerShell 被策略挡掉时这两行会是 `[driver] foreground … failed` 告警，窗口照样离屏，不影响验证。

## Run（human path）

```bash
pnpm -F wave-desktop run run
```

`prerun` 先重建 webview、杀掉上次遗留的 dev Electron，再同步 webview 并起窗口；**它会一直挂着**，Ctrl-C 退出（被信号杀掉时日志里会有 `StdioClient` / `GPU process exited unexpectedly: exit_code=143` 这类噪音，属正常）。它和 driver 用的是同一个 dev profile，两边看到的会话一致。

## 截图落在哪

`--shots` 指定的目录（默认 `<tmp>/run-desktop-shots`），文件名 `01.png`、`02.png`……按截图顺序递增。给 `ss <路径>` 就直接写到那个路径。分辨率取决于窗口尺寸（默认 1440×900 的 webview 视口）。

## 坑（都踩过）

- **`ELECTRON_RUN_AS_NODE=1` 会让 Electron 起成 node 进程**：环境里带着它时窗口根本不出现（报错也是 node 的）。driver 会从子进程 env 里删掉它；手工起 Electron 记得 `unset ELECTRON_RUN_AS_NODE`。
- **Linux 无 `$DISPLAY` 必须套 `xvfb-run -a`**：否则 Playwright 只报 `electron.launch: Process failed to launch!`，真正的 `Missing X server or $DISPLAY` 埋在十几行 launch 日志中间（实测）。driver 检测到这种情况会先打一行 `[driver] no DISPLAY — re-run under: xvfb-run -a node <this driver>`。
- **别用假 APPDATA/HOME 隔离 profile（Windows）**：Electron 43 的 appData 走 Windows shell 而不是环境变量，覆盖后启动直接 `Failed to get 'appData' path`（实测；把基目录先建出来也没用）。隔离只能靠 `--fresh` 清 dev profile。**Linux 上相反**：appData 跟随 `XDG_CONFIG_HOME`，`XDG_CONFIG_HOME=/tmp/xxx` 会把整个 dev profile 搬过去（实测 `/tmp/xxx/wave-desktop-dev` 会生成），要一次性干净环境时用它代替 `--fresh`。
- **dev profile 路径按平台不同**（`--fresh` 删的就是它）：Windows `%APPDATA%\wave-desktop-dev`、macOS `~/Library/Application Support/wave-desktop-dev`、Linux `${XDG_CONFIG_HOME:-~/.config}/wave-desktop-dev`。
- **首次点会话会同步 CLI**：中间态是「正在同步 Wave CLI…」，5 秒不够，等 `wait 15000`。同步完之后侧边栏的会话才真正可点。
- **陈旧会话会自己消失**：dev profile 里指向已删 worktree 的条目（例如别的机器上的路径）点一下就报「worktree 目录不存在…已从会话列表移除」并被清掉——这不是新 bug，收截图时别当成缺陷。
- **这个 driver 用的是真凭证**：窗口里发消息会走本机真实登录态（真模型、真计费）。只验 UI 时不要发送；要跑真模型回合用 `/run-cli` 或 `verifier-cli` 的隔离法。
- **`--fresh` 连登录态一起清**：清完侧边栏底部账号变成占位、模型选择变空（首屏能看到），要验登录/账户相关 UI 时别加这个开关。
- **窗口看不见是默认行为，不是没起来**：静默启动把它挪到屏幕外了。要看界面就加 `--show`，或运行中发一行 `show`；确认真起来了用 `ss` 截图或 `text` 看正文。
- **旧的 dev Electron 会抢单实例锁**：同一 profile 已有实例时新窗口不会出现（焦点跳过去）。`pnpm run run` 的 prerun 会杀，driver 不会——自己先确认没有残留。

## Troubleshooting

| 症状                                                                  | 处理                                                                               |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `bundleCli] 缺少 wave CLI 构建产物`                                   | 先 `pnpm -F wave-code build`                                                       |
| `Missing chat.js in packages/webview/dist`                            | 先 `pnpm -F wave-webview build`                                                    |
| `Failed to get 'appData' path`                                        | 你把 APPDATA/HOME 指向了别处；去掉覆盖，改用 `--fresh`                             |
| 窗口起来但截图是白屏/只有 logo                                        | 等更久（首屏 4s 起步，会话加载 15s）；先 `text` 看 `body.innerText` 到底有没有内容 |
| `electron.launch: Process failed to launch!` 且日志里是 node 报错     | `ELECTRON_RUN_AS_NODE` 还在，删掉                                                  |
| `Process failed to launch!` 且日志里有 `Missing X server or $DISPLAY` | Linux 没有桌面会话：命令前加 `xvfb-run -a`                                         |

## 分工

- CLI / TUI（终端界面、权限弹窗、工具调用渲染）→ `/run-cli`（`packages/code/.wave/skills/run-cli`）。
- 桌面端**主进程 ↔ CLI 协议**（不是界面）→ `pnpm -F wave-desktop run test:realhost`（真 host ↔ 真 stdio，模型走假 server）。
- webview 单测/e2e（Playwright + mock 宿主）→ `pnpm -F wave-webview run test:e2e`。本技能覆盖的是「真窗口里的 UI」。
