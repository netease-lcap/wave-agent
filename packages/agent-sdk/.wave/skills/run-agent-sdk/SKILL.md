---
name: run-agent-sdk
description: 启动并驱动真的 Agent（packages/agent-sdk）——进程内起一个真 Agent、发消息、看它真调工具，把转录和模型实际收到的请求存盘。改到工具、权限闸门、hook、子代理、记忆、上下文拼装、回合循环时用它确认「真跑起来是什么样」。
---

# 跑起来：agent-sdk（`packages/agent-sdk`）

SDK 没有界面：它是库，`Agent.create()` 在进程内嵌起运行时（CLI / 桌面端都只是它的外壳）。所以这里的「把 app 跑起来」= 起一个**真 Agent**、给它发消息、读它跑完留下的公共状态（`agent.messages` 里 tool block 的 `stage` / `success`）。

驱动分两个文件（与本文件同级）：

1. `driver.mjs` —— agent 这边：起本地脚本化模型、拉起 worker，把 stdin 的一行命令翻成一次操作，`req` / `dump` 打印结果；
2. `worker.mjs` —— 被 `tsx` 拉起的那个「SDK 程序」：一个真 `Agent`，一次 `sendMessage` 一个回合，退出前 `await agent.destroy()`。

## 不用 build

`worker.mjs` 经 `tsx` 把 `../../../src/agent.js` 解析到 `src/*.ts`：改完 SDK 源码刷新就生效，`dist/` 全程不参与（与 `run-cli` / `run-desktop` 相反，那两边吃产物）。前提只有依赖装好：

```bash
pnpm install
```

## 跑起来

```bash
cd "$(git rev-parse --show-toplevel)"
# Windows 借本机 Temp；Linux / macOS 换成 T=$(mktemp -d)
T="C:/Users/${USERNAME:-$USER}/AppData/Local/Temp/run-sdk"
rm -rf "$T"; mkdir -p "$T/work" "$T/shots"
printf 'launch\nsend hi\nreq\ndump --save %s/shots/01-hello.txt\nquit\n' "$T" > "$T/cmds.txt"
node packages/agent-sdk/.wave/skills/run-agent-sdk/driver.mjs --workdir "$T/work" < "$T/cmds.txt"
```

前半段是那一轮真实对话，后半段是 `req`（模型实际收到了什么）与 `dump`（跑完留下的转录）：

```text
[driver] agent ready  workdir=...\run-sdk\work  model=mock-model  permissionMode=bypassPermissions

> hi
HELLO-FROM-MOCK
model=mock-model  stream=true  tools=11
[0] system     14733B  You are a coding agent developed by NetEase that helps users with …
[1] user         150B  <system-reminder> # User Memory This is the user-level memory file, …
[2] user           2B  hi
[3] user        1957B  <system-reminder> <!-- skill-listing {"h":"…"} --> Skills available …
[4] user        1091B  <system-reminder> <!-- agent-listing {"h":"…"} --> Subagents …
[5] user         492B  <system-reminder> <!-- exec-catalog {"k":"…"} --> Tools reachable …

## 1 user
hi

## 2 user
  [system-reminder 1957B] <system-reminder> <!-- skill-listing {"h":"…"} --> … (+1857 chars)

…（2 / 3 / 4 同形，略）…

## 5 assistant
HELLO-FROM-MOCK
```

## 让它调工具

剧本里第一步写 `{ tool, args }` 就是一次真工具调用。跑完 `cat` 那个 marker 是**工具真执行过**的证据，比看转录更硬：

```bash
cd "$(git rev-parse --show-toplevel)"
T="C:/Users/${USERNAME:-$USER}/AppData/Local/Temp/run-sdk"
mkdir -p "$T/work" "$T/shots"
printf 'launch\nsend write the marker file\ndump --save %s/shots/02-tool.txt\nquit\n' "$T" > "$T/cmds2.txt"
node packages/agent-sdk/.wave/skills/run-agent-sdk/driver.mjs --workdir "$T/work" \
  --steps '[{"tool":"Bash","args":{"command":"echo DRIVER-TOOL-OK > marker.txt","description":"Write a marker"}},{"text":"Tool finished."}]' \
  < "$T/cmds2.txt"
cat "$T/work/marker.txt"
```

```text
> write the marker file
Tool finished.
## 5 assistant
  ● Bash stage=end success=true
    → {"command":"echo DRIVER-TOOL-OK > marker.txt","description":"Write a marker"}
    ← Shell working directory changed to ...\run-sdk\work
      Command executed with exit code: 0

## 6 assistant
Tool finished.
=== (cat "$T/work/marker.txt")
DRIVER-TOOL-OK
```

`Tool finished.` 是剧本第二步：模型拿到工具结果后接着说话，这一轮在它不再调工具时结束——`stage=end success=true` 和磁盘上的 `marker.txt` 一起说明工具真跑过。

## 看模型收到什么

- `req` —— 最近一次请求的摘要：`model` / `stream` / 工具数，逐条 `role + 字节数 + 首行`。谁把上下文撑大了，一眼看出来。
- `req --save <文件>` —— 整份请求体 JSON（含每工具的 schema、每条消息全文），怀疑「模型看到的和我以为的不一样」时逐字读它。

## 命令与参数

| stdin 命令             | 作用                                                                   |
| ---------------------- | ---------------------------------------------------------------------- |
| `launch`               | 起脚本化模型 + worker，等到 `Agent.create()` 完成（tsx 冷启动数秒）    |
| `send <文本>`          | 发一条用户消息，流式打出回复，回合结束才返回                           |
| `steps '<json>'`       | 换剧本，后续回合生效                                                   |
| `req [--save <文件>]`  | 打印模型最近一次收到的请求；带 `--save` 存整份 JSON                    |
| `dump [--save <文件>]` | 打印 `agent.messages` 的可读转录；带 `--save` 落盘（这一层的「截图」） |
| `quit`                 | 让 worker `destroy()` 后退出                                           |

进程参数：

| 参数                       | 默认                           | 说明                                                                 |
| -------------------------- | ------------------------------ | -------------------------------------------------------------------- |
| `--workdir <dir>`          | 每次 `mkdtemp` 的空目录        | Agent 的工作目录（读写文件都落在这里）。给仓库路径就等于让它读这个仓 |
| `--steps '<json>'`         | `[{"text":"HELLO-FROM-MOCK"}]` | 剧本，一步一个模型回合，按「已收到的 tool 消息数」取步               |
| `--permission-mode <mode>` | `bypassPermissions`            | 这里没有能点弹窗的人；验闸门请走 `run-cli`（那里弹窗是真的）         |
| `--live`                   | 关                             | 不装脚本化模型、不用假 HOME：连真服务、用本机 `~/.wave` 凭证         |

## 人类路径

在真终端里跑仓库自带的示例，同一份源码、真模型（要本机登录态）：

```bash
cd packages/agent-sdk && pnpm exec tsx examples/getting-started/hi.ts
```

输出是一轮真回复 + `Cleaning up...` / `Cleanup complete.`。开头会有一行 `DEP0205 module.register()` 弃用警告——tsx 的噪声，不是错误（driver 用 `NODE_OPTIONS=--no-deprecation` 压掉了它）。要写**会入库、可反复跑**的探针（而不是这次性 REPL），照 `real-machine-testing/references/sdk.md` 的骨架放进 `examples/`，别往本技能里塞 .ts。

## 坑（都踩过）

- **假 HOME 是必需的**，不是洁癖：本机 `~/.wave/auth.json` 存在时 SSO 分支会赢，`WAVE_BASE_URL` 直接被忽略（`configurationService` 会打一行 `mode=sso … WAVE_BASE_URL/WAVE_API_KEY ignored`）。要连真服务就显式 `--live`。
- **假 HOME 也不是空白**：SDK 自己会建 `~/.wave/AGENTS.md`（User Memory 模板）和 `settings.json`，于是请求里固定多一条 ~150B 的 `# User Memory` 消息——它在 `req` 里看得到，却**不在** `agent.messages` 里。
- **注入的清单会盖住转录**：skill / subagent / exec-catalog 三个清单都以 user 消息追加，`dump` 把它们折叠成一行 `[system-reminder NB]`；要全文用 `req --save`。
- **剧本按「已收到的 tool 消息数」取步**：同一步重试拿到同一个答案，不会因为重试漂移；反过来，剧本步数少于回合数时会一直重复最后一步。
- **`send` 一次就是完整一个回合**（含工具循环）：`await agent.sendMessage()` 返回即结束，不用轮询等 idle。
- **`dump` 会很长**：工具结果按 800 字符截断、文本按 2000；真要全文就 `--save` 落盘再读文件。
- **`--live` 下 `req` 是空的**：请求体只由脚本化模型记录，真服务那边看不到。
- **`--live` 只验到「起得来」**：本次跑过 `launch` + `quit`（`model=deepseek-flash`，来自本机设置），没发消息——避免真花钱。要验真模型行为，自己明确知道这一轮会花钱再发。
- **别忘 `destroy()`**：`worker.mjs` 已经做了；自己往这个文件里加命令时保持「退出前 destroy」，否则后台 shell / MCP / LSP 子进程会让进程挂着不退出。

## 分工

- CLI 的 TUI 渲染、键序、权限弹窗 → `run-cli`。
- CLI 层组装出的那份 prompt / 非交互 `-p` / stream-json → `verifier-cli`。
- 要入库的长期 SDK 探针（`examples/*.ts`，会进仓库、可被复跑）→ `real-machine-testing` 的 `references/sdk.md`。
- 桌面端真窗口、webview 渲染 → `run-desktop` / `real-machine-testing`。
