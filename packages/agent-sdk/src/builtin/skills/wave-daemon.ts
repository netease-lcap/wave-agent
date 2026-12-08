import { basename } from "path";
import { BASH_TOOL_NAME, READ_TOOL_NAME } from "../../constants/tools.js";
import type { BuiltinSkillHook, SkillPromptContext } from "../skillHooks.js";

/**
 * `allowed-tools` 为什么长这样：注入的绝对路径前缀（见 `buildWaveDaemonPrompt`）
 * 不在 `Bash(wave daemon *)` 的覆盖范围内，不补规则就是每条命令都重新要一次确认
 * （`dontAsk` 下直接自动拒）。三条判据都在权限层：规则按**整串**匹配
 * （`^pattern$`，`*` → `.*`），叶子级还会拿去掉一层引号的版本再比一次
 * （`unquotedLeafCommand`），前导 `VAR=value` 由 `stripEnvVars` 剥掉——所以
 * 带引号、带 `ELECTRON_RUN_AS_NODE=1` 的命令照样命中；行为钉在
 * `tests/builtin-skills/wave-daemon-allowed-tools.test.ts`。
 *
 * 前导 `*` 会把「任意解释器 + 任意路径下同名文件」一起放开，所以按**目录 + 文件名**
 * 钉住入口：随包分发的是 `…/bin/wave-code.js`，dev 经 `WAVE_CLI_PATH` 跑的是
 * `…/dist/bundle/wave.mjs`（规则里那两条前导 `*` 是 glob，不是本注释的星号）。
 * 两种路径分隔符各写一条（glob 没有交替语法）；反斜杠
 * 那两条只在「Windows 上由 bash 类 shell 驱动」时才有机会命中——PowerShell 会话里
 * 工具名是 `PowerShell`，`Bash(…)` 规则一条都不匹配（`matchesRule` 先比工具名），
 * 那些会话照旧走确认，这是权限层的现状，不是这里能补的。
 */
export const waveDaemonSkill: Record<string, string> = {
  "skills/wave-daemon/SKILL.md": `---
name: wave-daemon
description: Delegate a development or research task to a background daemon session — create it in an isolated worktree, dispatch and re-scope messages, monitor progress, approve permissions, answer AskUserQuestion, and destroy it.
allowed-tools: ${BASH_TOOL_NAME}(wave daemon *), ${BASH_TOOL_NAME}(*/bin/wave-code.js daemon *), ${BASH_TOOL_NAME}(*\\bin\\wave-code.js daemon *), ${BASH_TOOL_NAME}(*/dist/bundle/wave.mjs daemon *), ${BASH_TOOL_NAME}(*\\dist\\bundle\\wave.mjs daemon *), ${BASH_TOOL_NAME}(git *), ${READ_TOOL_NAME}
---

# Wave daemon delegation

Delegate development work (code changes, bug fixes, features) and research work (reading code and producing conclusions — which often turns into code changes) to a **wave daemon session** instead of doing the long task inline. A daemon session runs in the background with no UI window, keeps generating while no client is attached, and survives client disconnects.

The authoritative command reference is the Wave documentation, CLI → *Daemon client commands* (\`docs/cli.md\` in the Wave repo). This skill is the playbook: what to run, in what order, and the traps to avoid.

## 0. Mental model

- \`wave --daemon <socket>\` starts the daemon (server side). \`wave daemon <subcommand>\` is the client that talks to it. The two never interfere.
- Every client subcommand connects to the fixed socket \`~/.wave/daemon.sock\` (\`$HOME/.wave/daemon.sock\`); there is no \`--socket\` override, so you are always talking to this machine's daemon for the current user. On Windows the same address is a named pipe (\`\\\\.\\pipe\\wave-daemon-<hash>\`) — both sides derive it from the path, so the client and server always agree; don't hand-craft a pipe name.
- A failed on-demand start reports the real reason (the child's exit code and the last line of its stderr, which the daemon appends to \`~/.wave/logs/daemon.log\`). An \`EACCES\`/\`ENOENT\` about a *file* socket on Windows means the path was not a pipe — nothing to debug in the models or the workdir.
- The daemon is **resident**: once started it does not exit when idle. It goes away only when stopped (\`wave daemon stop\`), killed, restarted after a CLI upgrade, or the machine restarts. It is not supervised by pm2/systemd, so it does not come back by itself.
- Every subcommand except \`stop\` starts a daemon on demand when the socket is absent, then retries. "No daemon is running" is therefore never a problem to work around — just run the command.
- Sessions are persisted as transcripts under \`~/.wave/projects/<project>/<sessionId>.jsonl\`, so a session can be re-hosted from disk after the daemon restarts.
- All subcommands are non-interactive: results on stdout, diagnostics on stderr.

## 1. Daemon lifecycle

\`\`\`bash
wave daemon stop      # graceful: every hosted session is destroyed (each saves its transcript), the socket is removed, the process exits; idempotent ("Daemon is not running" when none is up)
wave daemon restart   # stop the old daemon (if any), then start a fresh one from the current CLI
\`\`\`

**After upgrading the CLI, restart the daemon** — it runs the code it was started with and will not pick up a new build on its own. This is the main reason \`restart\` exists.

One-off edge: \`stop\` / \`restart\` cannot stop a daemon that predates the \`shutdown\` RPC (i.e. one still running an older build). The wait times out — \`daemon did not exit within 10000ms\` — because the old process ignores the request and the socket stays up. Kill that process yourself, then run any client subcommand (e.g. \`wave daemon list\`) to start a daemon from the current CLI; \`restart\` works normally from then on.

## 2. Creating a session

\`\`\`bash
wave daemon create --worktree [name] [--name <name>] --workdir <dir> --permission-mode bypassPermissions
wave daemon rename <session> <new name>
\`\`\`

- **Addressing.** Every \`<sessionId>\` in this skill also accepts a unique id prefix (at least 4 characters of hex) or the session's name — the three are interchangeable, and the full id always works (use that in scripts). \`wave daemon list\` prints the name.
- **Names never guess.** An ambiguous reference fails with the candidates listed (id, name, status, working directory, last message) and the command is **not** run; a name that matches nothing fails with \`No session id, id prefix or name matches "x". Known names: …\`. Duplicate names are allowed (a warning at create time), and they collide exactly here.
- Prints the new sessionId on the first line (scripts read it from there), then \`Name: <name>\`, then the worktree path and branch when \`--worktree\` was used.
- \`--name <name>\` sets the session's name; without it the name is the worktree name, else \`<workdir basename>-<n>\` with n picked so the name is not taken. \`rename\` changes it later — the name **is** the session title the desktop app and IDE plugins show, so a rename shows up there too.
- \`--worktree\` creates the session in a fresh git worktree, so it never touches your main checkout.
- \`--permission-mode\` defaults to \`bypassPermissions\` for daemon-created sessions, so a session created this way raises no approval prompts at all. Passing the flag explicitly is redundant but fine and self-documenting. Valid modes: \`default\`, \`bypassPermissions\`, \`acceptEdits\`, \`plan\`, \`dontAsk\`.
- \`--workdir\` defaults to the current directory.

## 3. Dispatching work and following up

\`\`\`bash
wave daemon send <sessionId> <message>                # async dispatch (the default)
wave daemon send <sessionId> <message> --wait 600     # wait up to 600s and print the reply
\`\`\`

- The default is fire-and-forget: the command exits 0 (printing \`Sent message to session: <sessionId>\`) as soon as the message is **delivered**. On an idle session it lands in history and the turn starts; on a busy session it is queued and takes effect when the current turn finishes.
- \`--wait <seconds>\` blocks until the reply to *that* message arrives and prints only the assistant's final reply text. On timeout it exits non-zero; if the session is stuck on a pending approval it says so and points at \`respond\`.
- A \`send --wait\` failure of \`Message aborted before producing a reply\` means the turn was interrupted mid-generation — the message was delivered, it just never produced text.

**An interrupted send is not a lost message.** If the shell or tool running \`wave daemon send\` is interrupted or times out, the message may already have been delivered and be executing in the daemon. Verify with \`wave daemon status <sessionId>\` before resending — a duplicate send duplicates the work.

To block on the work instead of checking it, follow the send with \`wave daemon wait <sessionId> --from-busy\` — the flag covers the moment right after an async send where the session still reports idle (§5).

## 4. Changing your mind: send --now

A \`send\` to a *generating* session is queued, not applied immediately — the current turn runs to completion first. To correct a task or change its scope mid-flight, send it with \`--now\`:

\`\`\`bash
wave daemon send <sessionId> <corrected task> --now                      # interrupt the current turn, start this
wave daemon send <sessionId> <corrected task> --now --wait 600           # ...and wait for its reply
\`\`\`

\`--now\` interrupts the running turn (its unfinished output is discarded), **keeps** the rest of the queue, and starts this message immediately. Use it for a changed requirement, a narrower scope, or a wrong direction.

Do **not** reproduce it as \`abort\` + \`send\`: a plain \`abort\` lets the queue resume on its own, so a message already waiting can start a turn ahead of your correction. Reach for \`wave daemon abort <sessionId>\` only when you want the session **stopped** — no next turn — e.g. to look at the state by hand first. \`abort\` is idempotent and a no-op on an idle session; neither command clears completed history or touches the permission mode.

## 5. Monitoring

\`\`\`bash
wave daemon list                   # live sessions: id, name, status, message count, working directory
wave daemon status <sessionId>     # one session: status, pending approvals, and the last message
wave daemon wait <sessionId>       # block until it settles, then print that same snapshot
wave daemon status <id> --lines 0  # status line only — no message text (single-shot snapshot)
wave daemon status <id> --lines 5  # widen the context window when the last message is not enough
\`\`\`

\`status\` reports one of three states — \`idle\`, \`generating\`, or \`waiting for approval\` (listed with the pending request ids). It is plain text; there is no \`--json\`.

\`--lines N\` prints the last N messages. **The default is 1** — the last message alone — because message text is never truncated, so a single long report is already tens of thousands of characters; the default has to stay bounded. N counts messages, not output lines.

- \`--lines 0\` prints no message text at all — just the header and the \`Status:\` line. Use it when a snapshot only needs the status (cheaper than pulling a report you will not read).
- text is whitespace-collapsed, and tool-only messages print nothing (they still count toward N);
- it is the last N **messages**, so behind a long tail of intermediate narration ("still investigating…") the final report can fall outside the window.

So the final report is what the default \`status <id>\` already gives you; raise \`--lines\` only when the last message is not the report you want.

**To wait for the report, use \`wave daemon wait <sessionId>\`** — do not build a polling loop. It attaches, blocks until your session settles, then prints exactly what \`status <id> --lines N\` prints, so \`msg=$(wave daemon wait <id>)\` captures the report itself. Your session's own \`loadingChange\` push is only the **wake-up**: the idle verdict is read from the daemon registry when it wakes, and the daemon broadcasts every session's notifications to every connection, so a concurrent session's push is ignored (it can neither end the wait nor count as the busy phase). Its exit code is the contract:

| exit | meaning |
| ---- | ------- |
| \`0\` | the session went idle — the snapshot on stdout is the final report |
| \`3\` | the session is hanging on a permission approval — the snapshot lists the pending request ids; answer them with \`respond\` (§6) and \`wait\` again |
| \`1\` | error — daemon unreachable, unknown sessionId, the session was destroyed while you waited, or \`--timeout\` elapsed |

- A session that is already idle when you call it returns \`0\` immediately (it never hangs).
- **\`--from-busy\` for the send-then-wait race.** An async \`send\` returns as soon as the message is *delivered*, so for a moment the session still reports idle and a plain \`wait\` would return before the turn even started. \`--from-busy\` makes the wait first obtain evidence that the busy phase really happened **for that session**, then idle — a concurrent session being busy does not count. Two kinds of evidence, either is enough: the wait *saw* the session busy (its own push, or the registry reporting it as generating), or the busy phase is **already over** — the session reads idle and its newest transcript message is an assistant one, i.e. the dispatched turn already produced a reply. That second case is the ordinary \`send\` → wait a few seconds → \`wait <id> --from-busy\` shape: the turn started and ended before the wait attached, so there is no busy phase left to observe. A session whose newest message is still a *user* message (the dispatched turn has not replied yet) keeps waiting, so the flag still shields you from the pre-turn idle reading.
- \`--timeout <seconds>\` bounds the wait (default: wait forever); on expiry it exits \`1\`.
- \`--lines N\` (default 1) and \`--lines 0\` behave exactly as in \`status\`; progress lines go to stderr, stdout carries only the snapshot.
- **Waiting on a session someone else destroys.** If another client runs \`wave daemon destroy <id>\` while you are blocked in \`wait\` (the daemon itself staying up), the wait does not hang: it notices the session left the registry and exits \`1\` with \`Session <id> no longer exists (destroyed while waiting)\` — a gone session is never reported as finished. The daemon drops the session from its registry *before* running the teardown, so this holds for the whole destroy window (the abort that clears the loading flag cannot be mistaken for a finished turn).
- **A re-keyed or in-place-reconfigured session is not a destroyed one.** A live session can change its id (a cleared chat mints a new one): the daemon announces it and the wait follows the *same* session on the new id instead of exiting \`1\` (\`send --wait\` follows it too, so the reply is not missed). A config reload rebuilds the session's agent in place: while that runs the session stays listed, is reported busy (never "listed + idle"), reads keep answering, and writes are refused with a retryable error — so the wait keeps waiting; only a **failed** rebuild drops the session, and then \`1\` with the same "no longer exists" error is correct.

**Unattended monitoring needs no wrapper script.** Those three exits cover every way a session can end: \`0\` = finished (stdout is the report), \`3\` = blocked on an approval (go \`respond\`, then \`wait\` again), \`1\` = error, including the session being destroyed out from under you. So \`msg=$(wave daemon wait <id>)\` plus a branch on the exit code replaces the hand-rolled poller completely — there is no fourth case left to poll for.

If the CLI on that host predates \`wave daemon wait\`, fall back to a **background poll** — run it in the background rather than blocking on \`send --wait\`:

\`\`\`bash
while true; do
  out=$(wave daemon status "$SESSION_ID" --lines 0)
  echo "$out"
  case "$out" in
    *"Status: idle"*|*"waiting for approval"*) break ;;
  esac
  sleep 30
done
\`\`\`

That loop is a pattern to re-create per session with whatever background-execution mechanism your host offers (on Windows, PowerShell's \`Start-Sleep\` in place of \`sleep\`), and one poller per session so they do not interfere. Prefer \`wait\`: one process, no poll latency, and an exit code that tells idle (0) apart from waiting-for-approval (3) and from error (1, a destroyed session included). \`waiting for approval\` is an action signal (go answer it, §6); \`idle\` means the turn settled and is worth a look.

Do not hand-parse the transcript jsonl (\`~/.wave/projects/<project>/<sessionId>.jsonl\`) to recover a report — \`status <id>\` / \`wait <id>\` are the supported paths. If you ever do read the raw file: each line is one message (\`{"timestamp":…,"role":…,"blocks":[…]}\`) and text lives in \`blocks[].content\` on the \`{"type":"text"}\` block. There is no \`blocks[].text\` field, so a lookup by \`text\` silently returns nothing and looks like "the session never reported".

An \`idle\` reading can also be a transient pause between turns (waiting on a verification run, a CI job, or a pending approval). Re-check \`status\` before concluding the task is finished, and if the session goes back to \`generating\`, block on it again (or \`wait --from-busy\` if the busy phase has not started yet).

## 6. Permission approvals

\`\`\`bash
wave daemon respond <sessionId> <requestId> --allow
wave daemon respond <sessionId> <requestId> --deny --reason "why"
wave daemon respond <sessionId> <requestId> --allow --rule "Bash(ls)"              # persist this allow rule for the session
wave daemon respond <sessionId> <requestId> --allow --mode bypassPermissions      # switch the session's permission mode
\`\`\`

- Exactly one of \`--allow\` / \`--deny\` is required. \`respond\` validates the requestId first (\`Request not found or already handled\`) and refuses to touch another session's request.
- \`--mode\` also applies a mode switch, so after that one answer the session stops asking. Requests already queued still need their own \`respond\`.
- An \`acceptEdits\` session asks for approval on every shell command; approving them one at a time cannot keep up with generation. Switch the mode with \`--mode bypassPermissions\` instead of responding in a loop.

**The root cause of an approval flood is a restarted daemon process.** The permission mode is not recorded in the session transcript, so when a new daemon process re-hosts a session from disk (after \`stop\` / a kill, a CLI-upgrade restart, or a machine reboot), the mode is re-derived from the current configuration — \`permissions.defaultMode\` from settings, else \`default\`. A session created with \`bypassPermissions\` therefore comes back as \`default\` and starts asking for approvals.

- \`abort\` does **not** cause this: the session stays in the daemon's memory with its mode intact. If approvals suddenly flood after a long interruption, look for a daemon restart, not for \`abort\`.
- Recovery is one command: \`respond <requestId> --allow --mode bypassPermissions\`.
- The symptom can be masked: if the repository's settings set \`permissions.defaultMode: bypassPermissions\`, the re-derived mode is bypass anyway and you will never see the fallback.

## 7. AskUserQuestion requests

\`status\` renders a pending \`AskUserQuestion\` in full: every question as \`Q<i> [header] <question>\`, with its options numbered from 0. Those option numbers are what \`--answer\` accepts.

\`\`\`bash
wave daemon respond <sessionId> <requestId> --allow --answer "0"       # option 0 of the only question
wave daemon respond <sessionId> <requestId> --allow --answer "1,0"     # one option number per question, in order
\`\`\`

The older form still works: a JSON object keyed by the full question text, with the chosen option label as the value — exactly what the GUI dialog submits:

\`\`\`bash
wave daemon respond <sessionId> <requestId> --allow --answer '{"<full question text>":"<option label>"}'
\`\`\`

Whether to answer at all depends on whether the user is around:

- If the user can see the session (they have the desktop app open), do not answer for them — relay the question and let them choose.
- If the user has explicitly handed the work over and is away ("I'm offline, it's on you"), answer with the recommended option (the first one, or an option the question marks as recommended), then report what you answered so they can override it.

Answering resolves the request and the session resumes generating on its own — no extra nudge is needed, though \`status\` may briefly still read \`generating\`.

## 8. Finishing: destroy, and the worktree

\`\`\`bash
wave daemon destroy <sessionId> --remove-worktree
\`\`\`

- \`destroy\` is idempotent, and does not require the session to be live in the registry.
- \`--remove-worktree\` is **two steps**: it resolves the session's worktree from its working directory and removes it (path + branch, through the worktree-removal protocol, which also fires the WorktreeRemove hook) and then destroys the session. It refuses to remove the main working tree, so a session that was not created in a linked worktree just fails that step.
- Because it is two steps, an interrupted \`destroy --remove-worktree\` can be **half-done**: the worktree directory, its branch and uncommitted changes are already gone while the session is still alive. After such an interruption verify all three: \`wave daemon list\` / \`status\` (is the session still there?), \`git worktree list\` and the repo's worktree directory (folder + branch), and \`~/.wave/projects/\` (transcript). A session that was killed but whose transcript survives is still recoverable from the jsonl.
- Destroy is destructive and irreversible: confirm with the user before running it.

Whose session is it? Only tear down sessions you created with \`wave daemon create\`. Never destroy a session created by the desktop app — the user may still be using it — or one you do not recognize. If you cannot tell who created it, ask.

## 9. Checklist

- Create with \`--worktree\` and \`--permission-mode bypassPermissions\` (the mode default is already bypass, so no approvals appear).
- \`send\` is async by default; after any interruption, check \`status\` before resending.
- \`abort\` before re-scoping a running session.
- Read the final report by blocking: \`wave daemon wait <id>\` (exit 0 = idle, 3 = stuck on an approval, 1 = error — session unknown or destroyed mid-wait; defaults to the last message, raise \`--lines\` if that one is not it). Use \`status <id>\` when you want a snapshot without blocking.
- To watch a session unattended, loop on \`wait\` and branch on its exit code — no shell polling script to maintain (§5).
- An approval flood means the daemon process restarted and the mode fell back — recover with \`--mode bypassPermissions\`.
- After a CLI upgrade, \`wave daemon restart\` (kill the old process first if \`restart\` times out).
- \`destroy --remove-worktree\` last, after user confirmation, only for sessions you created.
- Sessions the desktop app manages churn quickly on their own; a shifting \`wave daemon list\` is normal, not a fault.
`,
};

/**
 * `/wave-daemon` 的段落选择：把正文里的 `wave` 换成本会话自己的 CLI。
 *
 * 桌面端与 IDE 插件把 CLI 打包在安装包里、用自带运行时执行，客户机的 PATH 上
 * 没有 `wave`——正文里那几十条 `wave daemon …` 在那些端上全是 command not found。
 * 命令本身不用变：客户端连接失败时拉起 daemon 走的是重执行自己
 * （`process.execPath` + `process.argv[1]`），所以只要把前缀告诉模型，socket、
 * 协议与输出口径全都不动。
 *
 * 反过来，入口是 PATH 上的 shim 时**不**注入：npm 全局安装的 `wave` 就是 bin
 * 软链本身（`/usr/local/bin/wave`，node 不 realpath），正文里的 `wave …` 直接
 * 可用、也已由 `Bash(wave daemon *)` 预授权；改成绝对路径只会让每条命令重新
 * 要一次确认，还把那句「这台机器不一定有 wave」说成假话。
 */
export function buildWaveDaemonPrompt(ctx: SkillPromptContext): string {
  const { entry, runtime, electron } = ctx.cli;
  // 源码直跑（`pnpm run wave` 用 tsx 跑 `src/index.ts`）照源文件重执行跑不起来：
  // 此时不注入，正文里的 `wave` 继续按 PATH 解析。
  if (!entry || /\.(ts|mts|cts|tsx)$/i.test(entry)) return "";
  // PATH 上的 shim（见函数注释）：没有 `.js` 扩展名的入口就是 `wave` 本身，正文
  // 照写即可。
  if (!/\.[cm]?js$/i.test(basename(entry))) return "";

  const quoted = (value: string) => `"${value}"`;
  // 前缀 = 本会话自己的运行时 + 入口。Electron 运行时还差一个环境变量，否则
  // 拉起来的是第二个应用窗口而不是 CLI。
  const direct = `${quoted(runtime)} ${quoted(entry)}`;
  // 引号必须留着（路径里可能有空格），而它不影响 `allowed-tools` 命中：叶子级规则
  // 会去掉一层引号再比一次，前导这条赋值也会被 `stripEnvVars` 剥掉再比。
  const prefix = electron ? `ELECTRON_RUN_AS_NODE=1 ${direct}` : direct;
  const powerShellNote = electron
    ? [
        "The leading `ELECTRON_RUN_AS_NODE=1` is what makes the runtime of the app behave as node. Drop it and the command opens a second app window instead of a CLI. In a PowerShell session write it this way instead:",
        [
          "```",
          `$env:ELECTRON_RUN_AS_NODE=1; & ${direct} daemon list; Remove-Item Env:ELECTRON_RUN_AS_NODE`,
          "```",
        ].join("\n"),
      ].join("\n\n")
    : "";

  return [
    "## This session's own CLI",
    "Desktop apps and IDE extensions ship this CLI inside the app and run it on the app's own runtime, so `wave` is not necessarily on `PATH`. Where it is missing, put this prefix in place of a leading `wave` and copy the rest of the line unchanged — `wave daemon list` becomes:",
    ["```", `${prefix} daemon list`, "```"].join("\n"),
    powerShellNote,
    "- The socket is unchanged (`~/.wave/daemon.sock`), so this reaches the same daemon `wave daemon …` would, and a daemon missing at that socket is started on demand from this same bundle.",
    "- A `wave` on `PATH` reaches that same daemon — either form works, and nothing here needs the two to be the same version. Everything else in this skill — socket, subcommands, exit codes, approvals — is unaffected.",
  ]
    .filter((block) => block.trim())
    .join("\n\n");
}

/** `/wave-daemon` 的代码钩子：正文里的 `wave` 要换成本会话自己的 CLI。 */
export const waveDaemonSkillHooks: Record<string, BuiltinSkillHook> = {
  // `buildPrompt` 的形状固定是 `(raw, ctx)`。这个技能的段落只读运行时事实、不看
  // 参数，所以按位置取第二个——不为了凑形状留一个没人用的形参。
  "wave-daemon": {
    buildPrompt: (...[, ctx]: [string, SkillPromptContext]) =>
      buildWaveDaemonPrompt(ctx),
  },
};
