---
name: run-cli
description: 启动并驱动真的 wave CLI（React Ink TUI）——在真 pty 里跑起源码、发消息、按键、把渲染出的屏幕存成截图。改到 TUI 布局、输入框、斜杠命令、权限对话框、工具调用渲染、队列与流式行为时用它确认「真跑起来是什么样」。
---

# 跑起来：wave CLI（`packages/code`）

`packages/code` 是这个仓库唯一的单进程入口：`tsx` 直跑源码，不需要构建，也不吃桌面端 / webview 的产物。所以「把 app 跑起来看一眼」就是这里。

驱动脚本 `driver.mjs`（与本文件同级）做三件事：

1. 用 node-pty 起一个真 pty（Windows 上是 ConPTY），spawn 的正是 `pnpm run wave` 那条命令（`tsx --tsconfig packages/code/tsconfig.dev.json src/index.ts`）；
2. 给子进程一份**假 HOME**（`HOME` / `USERPROFILE` / `APPDATA` / `LOCALAPPDATA` 全指向临时目录），本机登录态读不到 → 不会走 SSO 网关；
3. 默认内嵌一个脚本化模型（本地 OpenAI 兼容端点，`--steps` 就是剧本），**不需要 API key、不需要登录**就能跑出真实回合。

## 跑起来（agent 路径）

```bash
REPO=$(git rev-parse --show-toplevel)
# Windows 借本机 Temp；Linux / macOS 换成 T=$(mktemp -d)
T="C:/Users/${USERNAME:-$USER}/AppData/Local/Temp/run-cli-shots"
mkdir -p "$T/work" "$T/shots"
printf 'launch\nframe --save %s\nsend hello there\nframe --save %s\nquit\n' \
  "$T/shots/01-launch.txt" "$T/shots/02-reply.txt" > "$T/cmds.txt"
node "$REPO/packages/code/.wave/skills/run-cli/driver.mjs" \
  --workdir "$T/work" --steps '[{"text":"HELLO-FROM-MOCK"}]' < "$T/cmds.txt"
cat "$T/shots/02-reply.txt"
```

最后一行就是截图——渲染出来的真屏幕（这里把用户消息和模型回复都打出来了）：

```text
WAVE v1.7.3
C:/Users/.../run-cli-shots/work

hello there

HELLO-FROM-MOCK

────────────────────────────────────────────────────────────
Type your message (use /help for more info)...
────────────────────────────────────────────────────────────
Mode: default (Shift+Tab to cycle)      Type /login to authenticate 100% until auto-compact
```

## 让它调工具

第一个剧本步写 `{ tool, args }` 就会发起真工具调用（权限默认会问，这里用 bypass 直接过）：

```bash
printf 'launch\nsend run the echo command\nframe --save %s\nquit\n' "$T/shots/03-tool.txt" > "$T/cmds2.txt"
node "$REPO/packages/code/.wave/skills/run-cli/driver.mjs" --workdir "$T/work" \
  --permission-mode bypassPermissions \
  --steps '[{"tool":"Bash","args":{"command":"echo DRIVER-TOOL-OK","description":"Print a marker line"}},{"text":"Tool finished."}]' \
  < "$T/cmds2.txt"
cat "$T/shots/03-tool.txt"
```

```text
● Bash Print a marker line
  DRIVER-TOOL-OK

Tool finished.
```

## 按键

`key` 发一个完整按键序列，发完会等屏幕静下来：

```bash
printf 'launch\nkey shift+tab\nframe\nquit\n' > "$T/cmds3.txt"
node "$REPO/packages/code/.wave/skills/run-cli/driver.mjs" --workdir "$T/work" < "$T/cmds3.txt"
```

底部那行从 `Mode: default (Shift+Tab to cycle)` 变成 `Mode: acceptEdits (Shift+Tab to cycle)`。

## 命令与参数

| stdin 命令                                                        | 作用                                                  |
| ----------------------------------------------------------------- | ----------------------------------------------------- |
| `launch`                                                          | 起进程，等到第一帧渲染完成（tsx 冷启动约 10s）        |
| `send <文本>`                                                     | 输入文本再回车，等到回合结束                          |
| `key <enter\|esc\|up\|down\|left\|right\|tab\|shift+tab\|ctrl+c>` | 发一个完整按键                                        |
| `frame [--save <文件>]`                                           | 打印当前屏幕；带 `--save` 落盘（截图）                |
| `raw`                                                             | 打印 pty 原始字节尾部（怀疑屏幕模型漏了转义序列时用） |
| `wait-idle [--timeout ms]`                                        | 等屏幕静下来                                          |
| `quit`                                                            | `ctrl+c` 后杀掉进程                                   |

进程参数：`--workdir <dir>`（必需，子进程的 cwd，也是 CLI 的 workdir）、`--steps '<json>'`（剧本，一步一个模型回合，按已用工具数取步，所以无状态可重试）、`--permission-mode <mode>`、`--live`（不装内嵌模型，用本机真凭证）、`--cols` / `--rows`（默认 120×40，太窄会折行，截图不好读）。

## 人类路径

在真终端里 `pnpm run wave`，同一份源码。**别在非 TTY 里跑 TUI**：`printf '' | pnpm run wave` 会以 `Raw mode is not supported on the current process.stdin` 崩掉——所以 agent 一侧一律走 driver。

## 坑（都踩过）

- **不重建 SDK 也能验**：driver 传了 `--tsconfig packages/code/tsconfig.dev.json`，它把 `wave-agent-sdk` 映射到 `packages/agent-sdk/src/index.ts`（实测 `import.meta.resolve("wave-agent-sdk")` 就指向 src），改 SDK 源码刷新即可；漏掉这个 flag 会去读 `dist` 的旧产物，改完源码看到老行为。
- **假 HOME 是必需的**，不是洁癖：本机 `~/.wave` 里有 token 时 SSO 分支会赢，`WAVE_BASE_URL` 直接被忽略。
- **一次写一个完整按键**：`send` 把文本与回车分两次写、间隔 120ms。合并成一次 `child.write("…\r")` 走的是另一条路径——`packages/code/src/managers/inputReducer.ts` 的 SSH-coalesced-Enter 分支（剥掉 `\r` 后立刻提交），和你逐字敲进去不等价；同一个缺陷可能一次复现一次不复现。
- **Windows 路径**：给 Node 的路径用 `C:/...`，git-bash 的 `/c/...` 传进去会变成 `C:\c\...`。
- **node-pty 从 `packages/desktop` 解析**（desktop 的依赖里有它），依赖没装就直接报错。
- 启动慢不代表卡死：`wait-idle`、「屏幕有内容」两个条件都满足才返回，超时会打印提示而不是静默继续。

## 分工

- 命令行面（`-p` / `--output-format stream-json` / 读模型真实收到的 prompt）→ `verifier-cli`。
- 桌面端、webview、远控页的跑法 → `/run-desktop`、`/run-remote-page`。本技能只覆盖 CLI。
