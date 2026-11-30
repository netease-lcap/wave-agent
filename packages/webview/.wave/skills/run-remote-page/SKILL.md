---
name: run-remote-page
description: 启动并驱动真的远控页（packages/webview/remote，手机档 / PC 档）——用生产构建 remote/dist 起静态服务、真 WebSocket 装作那台机器、真 Chromium 里点进去截图。改到远控页布局、会话切换、「更多」菜单、输入区、状态条、重连时用它确认「手机上真长什么样」。
---

# 跑起来：远控页（`packages/webview/remote`）

远控页是 webview 的第五种宿主：同一份 `packages/webview/src` 源码，由 `remote/build.mjs` 用同一份 esbuild 配置打出来，外加 `remote/shim.js` 当宿主胶水（它把 webview 的 `command` 翻成中继上的 JSON 帧）。线上它挂在 `{serverUrl}/remote/?ws=…`，另一端是 daemon + 中继。

驱动脚本 `driver.mjs`（与本文件同级）把这条链复刻出来、只把「那台机器」换成假中继：

1. 起静态服务，把 `remote/dist` 按真实 origin 发出去（`?ws=` 指向本地地址）；
2. 用 `page.routeWebSocket` 接住那个 socket —— **真 WebSocket 握手**，shim 走线上同一条路径，只是对面由本文件按方法名回包；
3. 真 Chromium + 手机档模拟（390×844、`hasTouch`、iPhone UA、DPR 3），或 `--viewport desktop`（1280×900）；
4. 截图落盘，`01.png` 起。

## 先出产物

```bash
pnpm -F wave-webview run build:remote
```

几秒，产物在 `packages/webview/remote/dist`（`index.html` + 带 hash 的 chat / shim）。**改了 `webview/src` 就必须重跑**：driver 只在 `dist` 缺失时自动建，否则读的是上一次的构建（`--rebuild` 可强制）。`remote/dist` 是 gitignored、发布又是手工的，看到老行为先怀疑产物。

## 跑起来（手机档）

```bash
cd "$(git rev-parse --show-toplevel)"
# Windows 借本机 Temp；Linux / macOS 换成 S=$(mktemp -d)
S="C:/Users/${USERNAME:-$USER}/AppData/Local/Temp/run-remote-shots"
rm -rf "$S"; mkdir -p "$S"
printf 'launch\nss\nclick [data-testid="session-switch-btn"]\nwait 600\nss\nclick [data-testid="remote-session-row-select-s-old"]\nwait 1200\nss\nclick [aria-label="更多"]\nwait 600\nss\nquit\n' > "$S/cmds.txt"
node packages/webview/.wave/skills/run-remote-page/driver.mjs --shots "$S" < "$S/cmds.txt"
```

四张图，逐个看得见才算验过：

| 图       | 内容                                                                     |
| -------- | ------------------------------------------------------------------------ |
| `01.png` | 首屏：假机器上最近那条会话的正文 + 输入区 + 底部那行 `3%` / `修改前询问` |
| `02.png` | 会话列表：搜索框 + 两行（当前那条高亮）                                  |
| `03.png` | 切到 `s-old` 之后：标题与正文都换了                                      |
| `04.png` | 「更多」菜单：切换电脑 / 开启通知 / 开启聚焦视图 / 企业控制台 / 帮助文档 |

第 4 张是这个技能最值钱的地方：远控页的菜单与桌面端**不同**（没有「设置」，多了「切换电脑」，聚焦视图那一项落在这里），改动常在这块翻车。

## 换「那台机器」给的答案（PC 档）

`relay <method> <json>` 覆盖假中继的任意一个回包，随手就能造出「只有一条会话」之类的场景：

```bash
cd "$(git rev-parse --show-toplevel)"
S="C:/Users/${USERNAME:-$USER}/AppData/Local/Temp/run-remote-desktop"
rm -rf "$S"; mkdir -p "$S"
printf 'launch\nss\nrelay listDaemonSessions {"sessions":[{"sessionId":"s-solo","sessionCwd":"/repo/demo","customTitle":"注入的会话","lastActiveAt":"2026-11-30T00:00:00.000Z","isBusy":false}]}\nclick [data-testid="session-switch-btn"]\nwait 600\nss\nquit\n' > "$S/cmds.txt"
node packages/webview/.wave/skills/run-remote-page/driver.mjs --viewport desktop --shots "$S" < "$S/cmds.txt"
```

`01.png` 是 PC 档的聊天页（正文居中等宽、输入框收窄），`02.png` 的会话列表只剩注入的那一条 —— 证明 `relay` 真的换了机器侧的数据。

## 命令与参数

| stdin 命令             | 作用                                                                  |
| ---------------------- | --------------------------------------------------------------------- |
| `launch`               | 出产物（缺才建）+ 起静态服务 + 起 Chromium + 打开页面，等到输入框可见 |
| `ss [文件]`            | 截图；不给文件名就按 `01.png` / `02.png` 递增落到 `--shots` 目录      |
| `click <选择器>`       | 点第一个匹配项（Playwright locator 语法）                             |
| `fill <选择器> <文本>` | 覆盖输入框的值（contenteditable 的聊天气泡用 `type` 更稳）            |
| `type <文本>`          | 往当前焦点敲字（先 `click` 输入框）                                   |
| `press <键>`           | `Enter` / `Escape` / `Control+A` …                                    |
| `text [选择器]`        | 打印第一个匹配项的内部文本，默认整页                                  |
| `eval <表达式>`        | 在页面里求值并打印 JSON（量尺寸、读 localStorage 用）                 |
| `relay <方法> <json>`  | 覆盖假中继对该方法的回包                                              |
| `wait <毫秒>`          | 原样等（断言前给动画留时间）                                          |
| `quit`                 | 关浏览器与静态服务                                                    |

进程参数：`--shots <目录>`（默认系统临时目录下的 `run-remote-page-shots`）、`--viewport phone\|desktop`（默认 phone）、`--rebuild`（强制重建 `remote/dist`）。

选择器就是 Playwright 的 locator 语法，最常用三种：`[data-testid="message-input"]`、`text=重新连接`、`[aria-label="更多"]`。

## 假中继回的是什么

| 方法                                                                                                                               | 默认回包                                                                        |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `listDaemonSessions`                                                                                                               | 两条会话：`s-live`（最近，标题「跑起来：远控页」）/ `s-old`（「昨天那条会话」） |
| `getMessages`                                                                                                                      | 按请求里的 `sessionId` 取那两条会话各自的正文                                   |
| `getSessionInfo` / `listPendingPermissions` / `getWorkflowRuns` / `getRecentWorkdirs` / `getConfiguredModels` / `getSlashCommands` | 空的合法形态（见 `driver.mjs` 顶部）                                            |
| 其它                                                                                                                               | `{}`                                                                            |

管线本身固定：`auth` → `auth_ok`、`ping` → `pong`、其余按 `{ id, method, params }` 回 `{ id, method: "result", params: { result } }`。要造别的场景（权限卡、后台任务、斜杠命令），把 `packages/webview/e2e/remote-*.e2e.ts` 里那份 `ANSWERS` 的形状抄过来，用 `relay` 打进去。

## 人类路径

真机上开线上页：`https://codechat.codewave.163.com/remote/?cb=<sha 前 8 位>`（要登录态，还要有一台跑着 daemon 的机器）。**线上跑的是手工发布的快照**：合 main ≠ 上线，出包是 `pnpm -F wave-webview run pack:remote` + `ops-upload --type remote`。

## 坑（都踩过）

- **`remote/dist` 陈旧**：改完 `webview/src` 不重建，截图与线上都是老行为。本地跑前先看 `dist/index.html` 里 chat 的 hash 变没变。
- **线上滞后于 main**：报「线上还是老样子」先核 sha（`curl -s --ssl-no-revoke "<url>/remote/?cb=$RANDOM" | grep -o "wave-remote-config[^>]*"`，必须带 cache-buster，裸 URL 会命中 CDN 边缘旧对象），别拿本地构建去推线上。
- **一屏装下的观感只能真机验**：无头浏览器里 `dvh`≈`vh`、`env(safe-area-inset-*)` 回落到 fallback，所以这里能验的是布局接线与元素在不在，safe-area / 键盘弹起后那截要真 iPhone。
- **「这个操作在 Web 端还没有接通：X」** = `remote/shim.js` 的 `default:` 分支（命令没实现，或该进 `UNSUPPORTED_NO_REPLY` 静默表却没进）。看到这条去 shim 找 case，别在 webview 侧瞎改。
- **别拿线上地址做实验**：本地这条路（假中继）足够复现布局与交互问题，也不会把测试消息发进自己的真实会话。
- **`click` 有超时**：选择器写错会直接报错退出，别以为是页面卡了；先用 `text` / `ss` 看清当前是哪个页面。

## 分工

- webview 共享 UI 的 e2e（真 Chromium + 宿主消息 mock，不带远控 shim）→ `pnpm -F wave-webview run test:e2e`，口径见 `real-machine-testing/references/webview.md`。
- 桌面端 / CLI / SDK → `run-desktop` / `run-cli` / `run-agent-sdk`。
- 远控页发布（`--type remote`）→ `ops-upload`。
