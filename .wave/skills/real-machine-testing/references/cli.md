# CLI：真 TTY、非交互模式与连真服务

**交互式 TUI 的驱动已经落成技能**：`packages/code/.wave/skills/run-cli/`（`/run-cli`）。`driver.mjs` 起真 pty（Windows 上是 ConPTY）+ 假 HOME + 可脚本化模型，`frame --save` 落下来的就是截图；「一次只发一个完整键」「可执行文件用绝对路径」「按帧静默判回合结束」这些坑都封在里面。要驱动 TUI、复现权限弹窗、验工具调用渲染，先读它。本文件只留 driver 之外的三件事：真模型凭证的隔离法、没有 node-pty 时的 tmux 退路、非交互三模式与连真服务。隔离与日志见 `environment.md`。

## 为什么交互行为只能靠真 TTY

`-p` 里 `AskUserQuestion` 无法作答、单测里 `ConfirmationSelector` 会被绕过——**「弹窗没出现但工具返回空答案」这类缺陷只有真会话能看见**。

## 真模型 + 假 HOME（`run-cli` 的 `--live` 之外）

`run-cli --live` 用的是本机真凭证、真 HOME；要**隔离**地跑一轮真模型（不碰本机配置），把 `~/.wave/auth.json` 与 `~/.wave/remote-settings.json`（后者带 `settings.env.WAVE_MODEL`）拷进假 HOME 的 `.wave/`，启动加 `--permission-mode bypassPermissions`，否则改文件会卡在权限弹窗等按键。**跑完立刻删掉这两份拷贝**——里面是真 SSO token，不该留在临时目录。

## 退路：没有 node-pty 时用 tmux

```sh
# 起会话（-x/-y 决定 TUI 宽度；cwd 就是 agent 的 workdir）
tmux new-session -d -s probe -x 140 -y 45 \
  "cd /path/to/workdir && /path/to/repo/node_modules/.bin/tsx --tsconfig /path/to/repo/packages/code/tsconfig.dev.json /path/to/repo/packages/code/src/index.ts"

tmux send-keys  -t probe -l "帮我看看这个仓库的 X"     # -l 防特殊键解释
tmux send-keys  -t probe Enter                        # Enter 单独发！
tmux capture-pane -p -t probe                          # 读屏；回看历史加 -S -120
```

- **`send-keys '/cmd' Enter` 和「先发文本再发 Enter」不是同一条路径**——前者文本与 `\r` 同一 chunk，走 `inputReducer.ts` 的 SSH-coalesced-Enter 分支（剥掉 `\r` 后立刻提交）。同一个缺陷可能一次复现一次不复现，先确认发送方式再改代码。
- **SDK 读源码还是 dist 由 `--tsconfig` 决定**：上面这条带了 `packages/code/tsconfig.dev.json`（把 `wave-agent-sdk` 映射到 `../agent-sdk/src`），所以验 SDK 源码不用 build；**去掉它才会读 `packages/agent-sdk/dist`**，那时不先 `pnpm -F wave-agent-sdk build`，验的就是旧逻辑。只想验 SDK 本身、不关心 TUI，就别绕 CLI，直接写 example（`sdk.md`，那边 import 的是 `src/`）。
- **Ink 下不要 `console.log`**（污染 TUI 且看不到）。临时在 reducer/handler 里 `appendFileSync("/tmp/x.log", …)` 打 action 流，定因后立刻删。

权限弹窗用 `send-keys Up/Down + Enter` 选；要它安静跑完可切到 `Yes, and bypass permissions`（状态行显示 `bypassPermissions`）。tmux 本机没有时按 `environment.md` 的平台对照装。

验收交互式覆盖层的口径是**顺不顺**：滚动跟手，且 `↑ N more` 这类数字与实际偏移对得上——「能打开」不算过。

## 非交互三模式

```sh
pnpm run wave -p "…"                 # print 模式，stdout 只有答案
pnpm run wave --stdio                # JSON-RPC over stdio，stdout 被 guardStdoutForJsonRpc 保护
pnpm run wave daemon list|status|wait <id>|send|respond|abort|destroy|stop|restart
```

- daemon socket 固定 `~/.wave/daemon.sock`，**没有 `--socket` 覆盖** ⇒ 隔离只能靠假 HOME。
- `daemon status <sessionId>` 是**会话**状态（不是进程状态）；`daemon wait` 退出码 0=空闲 / 3=待审批 / 1=错误。
- daemon 由任何需要它的命令按需拉起；`stop` 幂等（未运行也 exit 0）。

## 连真服务（测试环境 / 线上）

CLI 是最容易把「真服务」跑起来的一层：假 HOME + `WAVE_SERVER_URL` 指目标服务端 + 把对应登录态(`auth.json`)放进去，就是端到端全真。`auth.json` 与 serverUrl 绑定，跨环境会 401 ⇒ 换服务端就得一并换登录态（见 `environment.md`）。
