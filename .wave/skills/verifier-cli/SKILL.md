---
name: verifier-cli
description: Drive the real wave CLI (`-p` / TUI / stdio) with a scripted model instead of an API key — for verifying tool-loop changes (input validation, permissions, hooks, tool results) and for reading the exact prompt the CLI assembles.
---

# 驱动真 CLI（脚本化模型）

没有 API key 也能跑通整条链路：起一个本地 OpenAI 兼容端点，脚本决定「模型」回什么，真 `wave` 进程跑真实的回合循环、校验层、权限层、hooks。观察点在 `--output-format stream-json` 的输出里。

## 一条命令

```bash
REPO=$(git rev-parse --show-toplevel)
T=$(mktemp -d /c/Users/$USER/AppData/Local/Temp/wave-probe-XXXX)   # Windows; Linux: mktemp -d
mkdir -p "$T/home" "$T/work"
cp "$REPO/.wave/skills/verifier-cli/scenario.example.mjs" "$T/scenario.mjs"

node "$REPO/.wave/skills/verifier-cli/mock-model.mjs" "$T/scenario.mjs" 8791 "$T" &
sleep 1

cd "$T/work" && USERPROFILE="C:\\Users\\$USER\\AppData\\Local\\Temp\\$(basename $T)\\home" HOME="$T/home" \
WAVE_BASE_URL=http://127.0.0.1:8791/v1 WAVE_API_KEY=fixture WAVE_MODEL=mock-model \
"$REPO/node_modules/.bin/tsx" --tsconfig "$REPO/packages/code/tsconfig.dev.json" \
  "$REPO/packages/code/src/index.ts" -p "PROBE" \
  --output-format stream-json --permission-mode bypassPermissions
```

剧本（`scenario.mjs` 的 `steps`）：`{ tool: "ReportFindings", args: {...} }` 让「模型」调工具，`{ text: "done" }` 收尾；每一步按请求里 `role: "tool"` 的条数取，所以无状态、可重试。

## 证据在哪

- stdout 的 stream-json：`{"type":"tool","subtype":"end",...,"success":false,"error":"<校验/权限/工具失败原文>"}`，最后一行为 `{"type":"result",...}`。
- `req-<n>.json`：CLI 真实发出的请求体 = system prompt（技能清单、工具目录、目录树）+ 回放的历史。问「agent 到底被告知了什么」时读它，别推断。
- `resp-<n>.json`：这一步「模型」说了什么。

## 坑（都踩过）

- **SSO 分支会赢**：本机登录态存在 `~/.wave` 下，只要 token 还在，`WAVE_BASE_URL` 直接被忽略（日志里 `[Gateway] mode=sso`）。必须给假 `USERPROFILE` / `HOME`（Windows 读前者），让 token 查不到，日志才会变成 `mode=direct`。
- **cwd 要是空目录**：在仓库根跑会把项目 `AGENTS.md`、`.wave/rules`、`settings.json` 全部拖进 prompt（也拖慢一眼看出证据）。用临时 workdir + tsx/tsconfig 绝对路径；`pnpm run wave` 只能在仓库根跑，所以这里直接叫 tsx。
- **端口**：一次探测一个端口，用完换下一个（8791 → 8792 → …），Windows 上回收慢。
- **git-bash 的 `/c/...` 交给 Node/Write 会变成 `C:\\c\\...`**：给 Node 的路径用 `C:/...`。
- **探斜杠命令要给 `-p` 那个前缀加 `MSYS_NO_PATHCONV=1`**：否则 git-bash 把 `"/modernize x"` 改写成 `C:/Program Files/Git/modernize x`，CLI 照常成功（exit 0、`result` 正常）、只是根本没命中命令 —— 没有报错，只有读 `req-1.json` 里的 user content 才看得出来。
- `DEP0205 module.register()` 是噪音，不是失败。
- 剧本里的 `usage` 有时读成 0 / `model_usage` 为空，与判定无关。

## 值得驱动的流程

- 工具入参校验：多给一条 / 多一个字 / 边界值（`maxItems`、`maxLength` 都是上界，越界应整份拒绝，不截断）。
- 权限：同一命令换 `--permission-mode` 看 auto-allow / 询问 / 拒绝。
- hooks：PreToolUse / PostToolUse 的注入与改写，读 `req-*.json` 看模型看到的那份。
- print-mode 契约：`text` / `json` / `stream-json` 三种输出与退出码。
- TUI：换成不带 `-p` 的真 pty（Windows 用 node-pty）；本文件只覆盖非交互面。
