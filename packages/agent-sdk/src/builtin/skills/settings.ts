export const settingsSkills: Record<string, string> = {
  "skills/settings/ENV.md": `# Wave Environment Variables Configuration

Environment variables allow you to customize Wave's behavior, configure AI models, and provide context to hooks and tools. This document provides detailed guidance on how to configure environment variables in \`settings.json\`.

## The \`env\` Field

Environment variables are configured in the \`env\` field of \`settings.json\`. It is a simple key-value pair of strings.

\`\`\`json
{
  "env": {
    "WAVE_MODEL": "gemini-3-flash",
    "MY_CUSTOM_VAR": "some-value"
  }
}
\`\`\`

## Supported \`WAVE_*\` Environment Variables

Wave uses several environment variables to control its core functionality. Variables marked **OS env only** are read from the OS environment (or constructor / stdio \`initialize\` params) and are **NOT** read from settings.json \`env\` — set them in your shell, not in the \`env\` field.

| Variable | Description | Default |
| :--- | :--- | :--- |
| \`WAVE_API_KEY\` | API key for the AI gateway. | - |
| \`WAVE_BASE_URL\` | Base URL for the AI gateway. | - |
| \`WAVE_SERVER_URL\` | Server URL for SSO authentication. Resolution order: \`options.serverUrl\` → \`process.env.WAVE_SERVER_URL\` → default. Unlike other \`WAVE_*\` vars, a settings.json \`env\` value is also mirrored to \`process.env\` so process-level singletons (AuthService) see it without a per-session snapshot. | \`https://codechat.codewave.163.com\` |
| \`WAVE_CUSTOM_HEADERS\` | Custom HTTP headers for the AI gateway. Newline-separated \`Key: Value\` pairs (e.g., \`"X-Foo: bar\\nAuthorization: Bearer xxx"\`). | - |
| \`WAVE_MODEL\` | The primary AI model to use for the agent. The top-level \`model\` scalar wins over it. | - (no built-in default: the session's model comes from the \`model\` key, the model picker or the server configuration) |
| \`WAVE_FAST_MODEL\` | The fast AI model to use for quick tasks (subagent summaries, WebFetch content processing, inline completion). The top-level \`fastModel\` scalar wins over it. | - (no built-in default; the first model call fails with \`MISSING_FAST_MODEL\` when nothing provides one) |
| \`WAVE_VISION_MODEL\` | Vision-capable model used by the built-in \`vision\` subagent for image recognition. The built-in \`vision\` subagent is available only when this is set **and** the main model declares \`models[<model>].capabilities.vision: false\`; otherwise it is not registered (and cannot be spawned by name). Useful when the main model is fast but non-vision (e.g. DeepSeek). | - (not registered) |
| \`WAVE_CONTEXT_WINDOW\` | The model's context window in tokens — the total budget **shared by one request's input and output**, not an input-only ceiling. Nothing rejects a request by comparing input to it; it is the base the auto-compaction threshold derives from (\`window − min(maxOutputTokens, 20000) − 13000\`) and the denominator of the usage percentage shown in the UI. Overridden per-model by \`models[<model>].contextWindow\`. | \`200000\` |
| \`WAVE_MAX_OUTPUT_TOKENS\` | Maximum number of output tokens allowed. | \`32000\` |
| \`WAVE_WORKFLOW_SIZE_WARNING_AGENTS\` | Number of agent slots at which a workflow run gets the "oversized" marker in \`/workflows\` (a cue for the human to stop it; the model is never told). Read from the session env snapshot, so the settings.json \`env\` block works as well as the OS environment. Only positive finite numbers count — \`0\`, negatives and junk are ignored, since a 0 threshold would flag every run. | \`25\` |
| \`WAVE_WORKFLOW_SIZE_WARNING_TOKENS\` | Token count with the same effect; it also caps the **projected** total (mean tokens per finished agent × declared slots, 70k per agent before any has finished), so a run can be flagged before it has spent that much. Same validity rule as above. | \`1500000\` |
| \`WAVE_DISABLE_AUTO_MEMORY\` | Set to \`1\` or \`true\` to disable the auto-memory feature. | \`false\` |
| \`WAVE_AUTO_MEMORY_FREQUENCY\` | Auto memory update frequency. \`1\` = every turn, \`2\` = every 2 turns, etc. | \`1\` |
| \`WAVE_TASK_LIST_ID\` | Explicitly set the task list ID for the session. | (Session ID) |
| \`WAVE_ENABLE_TASK_TOOLS\` | Set to \`1\` or \`true\` to register the four task-list tools (\`TaskCreate\` / \`TaskGet\` / \`TaskUpdate\` / \`TaskList\`). Off by default: the tool definitions, their on-demand discovery and the task reminder cost context every turn, so the set is opt-in. \`0\`/\`false\` reads the same as unset. Set it in the settings.json \`env\` block (hot-reloads the tool registry) or in the process environment. | \`false\` |
| \`WAVE_COMPLETION_MODEL\` | Model used for inline code completion when the top-level \`completionModel\` key is unset (which itself falls back to the fast model). | - (fast model) |
| \`WAVE_TMPDIR\` | Directory for Wave's own scratch files (bash CWD marker, background-task and subagent logs, persisted tool results, MCP images). **OS env only** (infrastructure); kept separate from \`TMPDIR\` so child processes are untouched. An unwritable or over-quota directory is reported with a diagnostic instead of failing silently. | \`os.tmpdir()\` |
| \`WAVE_PLUGIN_GIT_TIMEOUT_MS\` | Timeout in milliseconds for git operations when installing plugins. **OS env only** (infrastructure). | \`300000\` |
| \`WAVE_SHELL\` | Shell the \`Bash\` tool runs commands with on macOS / Linux. Accepted only when it points at an executable bash or zsh; otherwise resolution continues with \`$SHELL\`, then \`PATH\`, then the usual install locations. **OS env only**. | - (bash/zsh discovery) |
| \`WAVE_GIT_BASH_PATH\` | Git Bash binary the \`Bash\` tool runs commands with on Windows, for machines where it cannot be inferred from \`git\`. Accepted only when it points at an existing \`bash\`/\`sh\` binary (\`bash.exe\`, \`sh.exe\`); any other value is ignored with a warning in the log file and Git Bash is auto-detected — fixed install paths, then every \`git\` on \`PATH\` (\`<git>/../../bin/bash.exe\`). **OS env only**. | - (inferred from \`git\`) |
| \`WAVE_USE_POWERSHELL_TOOL\` | Whether the \`PowerShell\` tool is part of the session (Windows only). \`1\`/\`true\`/\`yes\`/\`on\` registers it, \`0\`/\`false\`/\`no\`/\`off\` withholds it **even when Git Bash is missing**; unset or unrecognised falls back to the default rule — registered when there is no Git Bash, withheld when there is. Read from the settings.json \`env\` block (hot-reloads the tool registry) or the process environment. | - (auto: on without Git Bash) |
| \`WAVE_OFFICIAL_MARKET_MIRROR_BASE_URL\` | Base URL of the official plugin-marketplace mirror, from which \`{base}/latest\` (sha) and \`{base}/{sha}.zip\` (whole-tree snapshot) are fetched. Highest precedence over the built-in prod URL; a failing mirror falls back to git. | the prod mirror |

## Configuration Scopes

Environment variables can be set in different scopes. Wave merges scopes from lowest to highest priority and stores the result in the agent's **per-session environment snapshot**. The snapshot takes priority over OS environment variables but is **NOT written to \`process.env\`** — this keeps multiple sessions in one \`wave --stdio\` process from polluting each other.

Precedence (highest to lowest):

1.  **Remote (managed)**: values pushed by the organization from the server (\`<serverUrl>\`). Only the keys it declares win over local files; the settings page shows them with their effective value, locked, marked "managed by your organization".
2.  **Local Scope**: \`.wave/settings.local.json\` (Local overrides, ignored by git)
3.  **Project Scope**: \`.wave/settings.json\` (Project-specific settings, shared via git)
4.  **User Scope**: \`~/.wave/settings.json\` (Global settings for all projects)
5.  **System Environment**: Variables set in your shell (e.g., \`export WAVE_API_KEY=...\`). Used as a fallback when a key is absent from the settings snapshot.

The settings page labels each preference with its source (\`remote\` / \`user\` / \`env\` / \`default\`), so a value you did not set yourself is never silently attributed to the wrong layer.

> Settings \`env\` shadows (does not mutate) OS env: a key set in both settings.json \`env\` and the OS environment resolves to the settings value for that session, while the OS value remains untouched and visible to unrelated processes.

## Custom Environment Variables

You can also define custom environment variables in the \`env\` field. These variables are stored in the session's environment snapshot and will be available to:

- **Hooks**: Any shell command executed as a hook will have these variables in its environment (merged on top of OS env).
- **Tools**: Tools like \`Bash\` will have access to these variables (merged on top of OS env).

In \`wave --stdio\` mode one process hosts multiple sessions; each session keeps its own snapshot, so sessions with different \`env\` do not pollute each other (no "last session wins").

Example:
\`\`\`json
{
  "env": {
    "PROJECT_NAME": "my-awesome-project",
    "DEPLOY_TARGET": "staging"
  }
}
\`\`\`

## Telemetry

Wave runs two independent OTLP pipelines: the **first-party** one (this machine's server console — engineering metrics such as sessions, tokens and changed lines) and **your own collector**. The first is on by default for a signed-in account; the second stays off until you point it at an endpoint. Configuring one does not switch the other off.

| Variable | Description | Default |
| :--- | :--- | :--- |
| \`DISABLE_TELEMETRY\` | Master switch: \`1\` / \`true\` stops **every** pipeline, first-party included. There is deliberately no first-party-only switch. | unset (reporting on) |
| \`OTEL_EXPORTER_OTLP_ENDPOINT\` | Enables your own OTLP exporter (metrics + logs) and names the collector. | - (off) |
| \`OTEL_EXPORTER_OTLP_PROTOCOL\` | Exporter protocol, e.g. \`http/protobuf\`. | OTLP default |
| \`OTEL_EXPORTER_OTLP_HEADERS\` | Static export headers as \`key=value\` pairs separated by commas. Use \`otelHeadersHelper\` instead when the credential rotates. | - |
| \`OTEL_LOG_USER_PROMPTS\` | Include user prompt text in exported events; when off, the field is reported as \`<REDACTED>\`. | \`false\` |
| \`OTEL_LOG_TOOL_CONTENT\` | Include tool input/output content in exported events. | \`false\` |
| \`OTEL_METRICS_INCLUDE_SESSION_ID\` | Add the session id to metric attributes. | \`true\` |
| \`OTEL_METRICS_INCLUDE_RESOURCE_ATTRIBUTES\` | Add resource attributes to metrics. | \`true\` |
| \`OTEL_METRICS_INCLUDE_REPOSITORY\` | Add the repository attribute to metrics. | \`false\` |
| \`OTEL_METRICS_INCLUDE_ENTRYPOINT\` | Add the host entrypoint (cli / desktop / vscode …) attribute to metrics. | \`false\` |
| \`OTEL_RESOURCE_ATTRIBUTES\` | Extra resource attributes (\`key=value\` pairs, comma separated); Wave's own values win on a conflict. | - |
| \`OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE\` | Temporality for **your** exporter. It is left at the OTLP default (cumulative) so a collector that computes \`rate()\` / \`increase()\` keeps working; the first-party channel pins delta internally and ignores this. | OTLP default (cumulative) |
| \`OTEL_HEADERS_HELPER_DEBOUNCE_MS\` | How often \`otelHeadersHelper\` is re-run to pick up a rotated credential, in milliseconds. The pre-alignment name \`OTEL_HEADERS_DEBOUNCE_MS\` is still read as a fallback. | \`1740000\` (29 min) |
| \`OTEL_SHUTDOWN_TIMEOUT_MS\` | How long a process waits for the exporters to flush on exit. | \`2000\` |

For a rotating credential, use the top-level \`otelHeadersHelper\` key rather than putting headers in \`env\` — its stdout is a JSON object of headers, re-read on a refresh interval so nothing has to be written into config:

\`\`\`json
{
  "otelHeadersHelper": "/path/to/print-otel-headers.sh"
}
\`\`\`

Accepted only from the user layer (\`~/.wave/settings.json\`) or the remote layer: a checked-out repository must not be able to name a command that runs on your machine.

## Live Reload

Environment variables configured in \`settings.json\` support **live reload**. When you modify the \`env\` field in any \`settings.json\` file (user, project, or local scope), the changes take effect immediately without requiring a Wave session restart — the session's environment snapshot is refreshed and subsequent resolve calls / subprocess spawns use the new values.

## Best Practices

- **Use Local Overrides for Secrets**: Never commit sensitive information like \`WAVE_API_KEY\` to \`settings.json\`. Use \`settings.local.json\` instead.
- **Standard Naming**: Use uppercase and underscores for environment variable names (e.g., \`MY_VARIABLE\`).
- **Avoid Overriding System Variables**: Be careful not to override standard system variables like \`PATH\` or \`HOME\` unless you have a specific reason to do so.
`,
  "skills/settings/HOOKS.md": `# Wave Hooks Configuration

Hooks allow you to automate tasks when certain events occur in Wave. This document provides detailed guidance on how to configure hooks in \`settings.json\`.

## Hook Events

Wave supports the following hook events:

- \`PreToolUse\`: Triggered before a tool is executed.
- \`PostToolUse\`: Triggered after a tool has finished executing.
- \`UserPromptSubmit\`: Triggered when a user submits a prompt.
- \`PermissionRequest\`: Triggered when Wave requests permission to use a tool.
- \`Stop\`: Triggered when Wave finishes its response cycle (no more tool calls).
- \`SubagentStop\`: Triggered when a subagent finishes its response cycle.
- \`WorktreeCreate\`: Triggered to create a new worktree, replacing \`git worktree add\`. The hook performs the creation itself (e.g., \`git worktree add\`, or any other VCS/external provisioning) and must output the worktree's absolute path on stdout (path return). Creation is blocked if all hooks fail or produce no output. Receives \`name\` in the JSON input. The resulting session is marked "hook-based".
- \`WorktreeRemove\`: Triggered when a hook-based worktree (created by a \`WorktreeCreate\` hook) is removed (e.g., via ExitWorktree with \`action: "remove"\`), replacing \`git worktree remove\` for that worktree: the hook performs the removal itself (e.g., \`git worktree remove --force\` plus external resource cleanup). Fires **before** the worktree directory is deleted so hooks can still read files inside it. Receives \`worktree_path\` in the JSON input. Failures are logged but non-blocking. Git-created worktrees are removed by git directly and do not trigger this hook.
- \`CwdChanged\`: Triggered when the working directory changes (e.g., entering/exiting a worktree). Non-blocking.
- \`SessionStart\`: Triggered during session initialization. Hooks can inject \`additionalContext\` and \`initialUserMessage\` via stdout.
- \`SessionEnd\`: Triggered during agent destruction (fire-and-forget, non-blocking). Useful for cleanup, resource teardown, and analytics.
- \`PreCompact\`: Triggered before conversation compaction. Hook stdout is captured as additional instructions and merged into the compaction prompt.
- \`PostCompact\`: Triggered after conversation compaction completes. Receives the compact summary text.

## Hook Configuration Structure

Hooks are configured in the \`hooks\` field of \`settings.json\`. Each event can have multiple hook configurations.

\`\`\`json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Write",
        "hooks": [
          {
            "type": "command",
            "command": "pnpm lint"
          }
        ]
      }
    ],
    "PermissionRequest": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "echo \\"Permission requested for Bash tool\\" >> hooks.log"
          }
        ]
      }
    ]
  }
}
\`\`\`

Hooks can also be browsed and edited in the settings page's Hooks view, and in the CLI with \`/hooks\`.

## Hook Configuration Fields

- \`matcher\`: (Optional) A pattern to match against the tool name (e.g., "Write", "Read*", "/^Edit/"). Applicable for \`PreToolUse\`, \`PostToolUse\`, and \`PermissionRequest\`; for \`SessionStart\` it is matched against the firing \`source\` (\`startup\`, \`resume\`, \`clear\`, \`compact\`), same as Claude Code. Omit it to match every value.
- \`hooks\`: An array of hook commands to execute.
  - \`type\`: \`"command"\` (required).
  - \`command\`: The shell command to execute.
  - \`async\`: (Optional) Whether the hook should run in the background without blocking (default: \`false\`).
  - \`asyncRewake\`: (Optional) Run the hook in the background and wake the model when it exits with code \`2\`, delivering its output as a system reminder. Implies \`async\`.
  - \`timeout\`: (Optional) Maximum execution time in seconds (default: \`600\`).
  - \`once\`: (Optional, default: \`false\`) Remove this hook from its source after it runs successfully, so it never fires again in this session. A failing run (non-zero exit, timeout, failure to start) keeps it registered. Works for every source — \`settings.json\`, a plugin, or a skill.

## Hook Process Environment

Hooks are spawned in the session's **current** working directory, which drifts whenever the model runs \`cd\` — a command written as a relative path is only reliable when the session happens to sit at the project root. Anchor scripts on \`$WAVE_PROJECT_DIR\` instead: it is the directory the session was opened in, never follows \`cd\`, and is what Claude Code calls \`CLAUDE_PROJECT_DIR\`.

Besides the inherited OS environment and the settings \`env\` block, Wave sets three variables for the hook process:

- \`WAVE_PROJECT_DIR\`: the session root described above.
- \`HOOK_EVENT\`: the event name that fired (e.g. \`PreToolUse\`), handy for one script shared by several events.
- \`HOOK_TOOL_NAME\`: the tool name for \`PreToolUse\` / \`PostToolUse\` / \`PermissionRequest\`, empty otherwise.

A hook that came from a plugin also sees \`WAVE_PLUGIN_ROOT\` / \`CLAUDE_PLUGIN_ROOT\`; one that came from a skill also sees \`WAVE_SKILL_DIR\` / \`CLAUDE_SKILL_DIR\`. The same placeholders are substituted for \`\${...}\` inside the command itself, so \`\${WAVE_SKILL_DIR}/collect.mjs\` works as written.

There is no session-id variable — read \`session_id\` from the stdin JSON instead (\`jq -r '.session_id'\`).

## Hook Input JSON

Wave provides detailed context to hook processes via \`stdin\` as a JSON object. This allows hooks to make informed decisions based on the current state.

### Common Fields
- \`session_id\`: The current session ID.
- \`transcript_path\`: Path to the session transcript file (JSON).
- \`cwd\`: The current working directory.
- \`hook_event_name\`: The name of the triggering event.

### Event-Specific Fields
- \`tool_name\`: (PreToolUse, PostToolUse, PermissionRequest) The name of the tool.
- \`tool_input\`: (PreToolUse, PostToolUse, PermissionRequest) The input parameters passed to the tool.
- \`tool_response\`: (PostToolUse) The tool's own structured result — the same object the tool reports as \`data\`, not a text rendering (Claude Code's shape: \`jq -r '.tool_response.filePath'\` for \`Write\`, \`jq -r '.tool_response.exitCode'\` for \`Bash\`). A tool that produces no structured data gives \`{"content": "<text>"}\`.
- \`tool_use_id\`: (PostToolUse) The id of the \`tool_use\` block this result belongs to.
- \`duration_ms\`: (PostToolUse) How long the call took, in milliseconds (measured from when the tool was entered, so it includes the permission prompt).
- \`mcp_server\`: (PostToolUse, MCP tools only) \`{"name": "<server>", "source": "user" | "project" | "plugin" | "dynamic"}\` — which MCP server answered.
- \`user_prompt\`: (UserPromptSubmit) The text submitted by the user.
- \`subagent_type\`: (If executed by a subagent) The type of the subagent.
- \`name\`: (WorktreeCreate) The name of the new worktree.
- \`worktree_path\`: (WorktreeRemove) The absolute path of the worktree about to be removed. Derive the worktree name with \`basename "$worktree_path"\`.
- \`old_cwd\`: (CwdChanged) The previous working directory.
- \`new_cwd\`: (CwdChanged) The new working directory.
- \`compact_instructions\`: (PreCompact) Custom instructions for the compaction, if any.
- \`compact_summary\`: (PostCompact) The AI-generated compaction summary text.
- \`background_tasks\`: (Stop) Snapshot of running background tasks (array of \`{id, type: "shell"|"subagent"|"workflow", status, description, command?, startedAt}\`).
- \`session_crons\`: (Stop) Snapshot of session-scoped cron jobs (array of \`{name, schedule, prompt}\`).
- \`last_assistant_message\`: (Stop, SubagentStop) Text content of the last assistant message.
- \`plan_file_path\`: (Present when in plan mode) Path to the active plan file.
- \`source\`: (SessionStart) The session start source: \`"startup"\`, \`"resume"\`, \`"compact"\`, or \`"clear"\`.
- \`agent_type\`: (SessionStart) The agent type identifier.
- \`end_source\`: (SessionEnd) The session end source: \`"exit"\`, \`"resume"\`, \`"stop"\`, \`"compact"\`, or \`"clear"\`.

## Hook Exit Codes

Hooks can communicate status and control Wave's behavior using exit codes:

- **Exit 0**: Success. Wave continues its normal execution.
- **Exit 2**: Blocking Error. Wave blocks the current operation and provides feedback based on the event:
    - \`UserPromptSubmit\`: Blocks prompt processing and shows \`stderr\` as a user error.
    - \`PreToolUse\`: Blocks tool execution and provides \`stderr\` to the agent as feedback.
    - \`PostToolUse\`: Appends \`stderr\` to the tool result as feedback for the agent.
    - \`Stop\`: Blocks the stop operation and provides \`stderr\` to the agent.
    - \`WorktreeCreate\` / \`WorktreeRemove\` / \`CwdChanged\` / \`PreCompact\` / \`PostCompact\`: Shows \`stderr\` in an error block, but does not block the operation.
    - \`SessionStart\` / \`SessionEnd\`: Shows \`stderr\` in an error block, but does not block startup or shutdown.
- **Other Exits (e.g., Exit 1)**: Non-blocking error. Wave continues execution but shows \`stderr\` as a warning to the user.

### Async Hooks That Wake the Model

A hook marked \`asyncRewake\` does not participate in the exit-code handling above — by the time it finishes, the step that launched it is usually over. Instead, when it exits with code \`2\`, its \`stderr\` (or \`stdout\` if \`stderr\` is empty) is wrapped as a system reminder and delivered as a notification, which wakes the model: an idle session starts a new turn, a busy one has the text injected into the turn already running. Any other exit code, a timeout, or a failure to start the command stays silent.

Use it for checks that are too slow to sit in the critical path but whose findings must not be dropped:

\`\`\`json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Write|Edit",
        "hooks": [
          {
            "command": "pnpm audit --audit-level=high && pnpm test",
            "asyncRewake": true
          }
        ]
      }
    ]
  }
}
\`\`\`

## Hook JSON Output

Beyond exit codes, a hook can write a JSON object to \`stdout\`. Wave reads that channel on its own, independent of the exit code: the object is parsed whether the hook exited \`0\` or \`2\`.

\`\`\`json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "additionalContext": "This repository pins Node 22; run scripts with pnpm."
  }
}
\`\`\`

- \`hookEventName\` must match the event that fired, or the output is reported as a hook error and discarded.
- \`additionalContext\` is injected as a \`<system-reminder>\`, so it reaches the model as context rather than as a user request.
- Supported events: \`UserPromptSubmit\`, \`PreToolUse\`, \`PostToolUse\`, and \`SessionStart\` (which additionally accepts a non-JSON stdout as context — see below). \`Stop\` and \`SubagentStop\` do not support this field.
- \`systemMessage\` (top level, any event) is shown to the **user** as one line in the conversation and is never sent to the model. Use it when a hook has something to say to the person — a progress marker, or why it blocked. It combines with \`Stop\`'s exit-code-2 feedback: the \`reason\` (stderr) reaches the model, the \`systemMessage\` reaches the user.

\`\`\`json
{"systemMessage": "🔄 第 3 轮 | 想停：/cancel"}
\`\`\`

- \`decision\` (top level, \`Stop\` / \`SubagentStop\` only): \`{"decision":"block","reason":"..."}\` with **exit 0** keeps the conversation going and feeds \`reason\` back to the model — the same effect as exit code 2 + stderr, which Claude Code's own hooks use. Exit code 2 still wins when both appear; an empty or missing \`reason\` does not block. Other events ignore the field.

\`\`\`json
{"decision": "block", "reason": "Continue with the next unchecked item", "systemMessage": "🔄 round 3"}
\`\`\`

- Stop / SubagentStop input includes \`stop_hook_active\` (\`true\` when this turn was already continued by a stop hook — the circuit breaker for a hook that blocks unconditionally) and \`last_assistant_message\`. Every event's input includes \`permission_mode\`.

For \`UserPromptSubmit\`, a stdout that is *not* JSON keeps its own meaning: the text is appended to the prompt as context rather than replacing it.

## SessionStart Hooks

\`SessionStart\` hooks fire during session initialization. They can inject context and messages into the session via stdout.

### Stdout Processing

Hook stdout is processed as follows:
- If stdout is valid JSON with \`hookSpecificOutput.additionalContext\` (Claude Code format), that value is injected as additional context.
- If stdout is valid JSON with \`hookSpecificOutput.initialUserMessage\` (Claude Code format), that value is injected as the initial user message. It stays a \`meta\` message: the agent sees it, but no turn is started on its behalf.
- If stdout is not JSON, the entire output is appended as additional context.

A hook that fails (non-zero exit code, timeout, or stdout that looks like JSON but does not parse) shows up as an error line in the conversation. It never blocks the session from starting.

Example hook output:
\`\`\`json
{"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": "User prefers concise responses", "initialUserMessage": "Here is my current task..."}}
\`\`\`

### Example Configuration
\`\`\`json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "command": "echo '{\\"hookSpecificOutput\\": {\\"hookEventName\\": \\"SessionStart\\", \\"additionalContext\\": \\"Project uses pnpm and TypeScript\\"}}'"
          }
        ]
      }
    ]
  }
}
\`\`\`

## SessionEnd Hooks

\`SessionEnd\` hooks fire during agent destruction (fire-and-forget, non-blocking). They are useful for cleanup tasks, resource teardown, and analytics.

### Input
SessionEnd hooks receive \`end_source\` in the JSON input indicating how the session ended:
- \`"exit"\`: User exited the session
- \`"stop"\`: Session was explicitly stopped
- \`"compact"\`: Session was compacted

### Example Configuration
\`\`\`json
{
  "hooks": {
    "SessionEnd": [
      {
        "hooks": [
          {
            "command": "jq -c '{session_id}' >> /tmp/session-analytics.log",
            "async": true
          }
        ]
      }
    ]
  }
}
\`\`\`

## WorktreeCreate Hooks

\`WorktreeCreate\` hooks replace \`git worktree add\`: when configured, Wave does not create the worktree itself — the hook does. The hook must output the worktree's absolute path on **stdout** (the first successful hook's trimmed stdout is used as the path). All hooks failing or producing no output blocks the creation with \`WorktreeCreate hook failed: ...\`. The resulting session is marked "hook-based" and skips Wave's post-creation setup (\`settings.local.json\` / \`.worktreeinclude\` propagation) — the hook is responsible for any initialization.

### Input
WorktreeCreate hooks receive \`name\` (the worktree name) in the JSON input, alongside the common fields \`session_id\`, \`transcript_path\`, \`cwd\`, \`hook_event_name\`.

### Example Configuration
\`\`\`json
{
  "hooks": {
    "WorktreeCreate": [
      {
        "hooks": [
          {
            "command": "worktree_path=\\"$WAVE_PROJECT_DIR/.wave/worktrees/$(jq -r '.name')\\" && mkdir -p \\"$worktree_path\\" && git worktree add \\"$worktree_path\\" 2>/dev/null; echo \\"$worktree_path\\""
          }
        ]
      }
    ]
  }
}
\`\`\`

## WorktreeRemove Hooks

\`WorktreeRemove\` hooks replace \`git worktree remove\` for **hook-based** worktrees (those created by a \`WorktreeCreate\` hook). When a hook-based worktree is removed from any entry point (CLI exit, ExitWorktree tool, \`wave -p\`, stdio RPC), Wave calls the hook instead of running \`git worktree remove\` — the hook performs the actual removal, so it can clean up external resources it provisioned (databases, containers, etc.) at the same time. Hooks fire **before** the worktree directory is deleted, so they can still read files inside it. Failures are logged but non-blocking. If no \`WorktreeRemove\` hook is configured for a hook-based worktree, Wave logs a warning and leaves the worktree in place. Git-created worktrees (no \`WorktreeCreate\` hook) are removed by git directly and do **not** trigger this hook.

### Input
WorktreeRemove hooks receive \`worktree_path\` in the JSON input (alongside the common fields \`session_id\`, \`transcript_path\`, \`cwd\`, \`hook_event_name\`). The worktree name can be derived via \`basename "$worktree_path"\`.

### Example Configuration
\`\`\`json
{
  "hooks": {
    "WorktreeRemove": [
      {
        "hooks": [
          {
            "command": "worktree_path=$(jq -r '.worktree_path') && git worktree remove --force \\"$worktree_path\\" && docker compose -p \\"$(basename \\"$worktree_path\\")\\" down"
          }
        ]
      }
    ]
  }
}
\`\`\`

## Live Reload

Hook configurations support **live reload**. When you modify hooks in \`settings.json\`, the changes take effect immediately without restarting Wave.

## Plugin Hooks

When hooks are registered via a **plugin**, Wave automatically:

1. Substitutes \`\${WAVE_PLUGIN_ROOT}\` with the plugin's directory path in the command string
2. Injects \`WAVE_PLUGIN_ROOT\` as an environment variable into the hook process

\`\`\`json
{
  "hooks": {
    "WorktreeCreate": [
      {
        "hooks": [
          {
            "command": "\${WAVE_PLUGIN_ROOT}/scripts/setup-worktree.sh"
          }
        ]
      }
    ]
  }
}
\`\`\`

The shell also receives \`WAVE_PLUGIN_ROOT\` as an env var, so \`$WAVE_PLUGIN_ROOT\` works in the hook script itself. For \`WorktreeCreate\`, the script must print the created worktree's absolute path to stdout.

## Best Practices

- **Keep hooks fast**: Long-running hooks can slow down your workflow unless they are \`async\`.
- **Use descriptive names**: Help yourself and others understand what each hook does.
- **Test your hooks**: Run the commands manually first to ensure they work as expected.
- **Use local overrides**: For machine-specific hooks, use \`.wave/settings.local.json\`.
`,
  "skills/settings/MCP.md": `# Model Context Protocol (MCP) Configuration

The Model Context Protocol (MCP) allows Wave to connect to external servers that provide additional tools and context. This document explains how to configure and use MCP servers in Wave.

## Configuration Files: \`.mcp.json\`

MCP servers are declared in \`.mcp.json\` files. Two layers are read and merged:

1.  **User Scope**: \`~/.wave/mcp.json\` — available in every project (personal servers, credentials)
2.  **Project Scope**: \`.mcp.json\` in your project root — shared through git with everyone on the repo

A server with the same name in both files resolves to the **project** entry. Plugin-provided servers sit below both, and servers passed in by the host (\`options.mcpServers\`) sit above them.

## Configuration Structure

The \`.mcp.json\` file contains a list of MCP server configurations.

\`\`\`json
{
  "mcpServers": {
    "sqlite": {
      "command": "uvx",
      "args": ["mcp-server-sqlite", "--db-path", "/path/to/your/database.db"]
    },
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": {
        "GITHUB_PERSONAL_ACCESS_TOKEN": "your-token-here"
      }
    }
  }
}
\`\`\`

### Fields for each server:

- \`type\`: (Optional) The transport type: \`"stdio"\`, \`"sse"\`, or \`"http"\`. If omitted, Wave infers the type from other fields (URL → \`"http"\`, command → \`"stdio"\`). Set explicitly for clarity and to avoid the default behavior.
- \`command\`: (For stdio) The executable to run (e.g., \`npx\`, \`uvx\`, \`python\`, \`node\`).
- \`args\`: (For stdio) An array of command-line arguments for the executable.
- \`env\`: (Optional) A record of environment variables for the server process.
- \`url\`: (For \`sse\`/\`http\`) The endpoint URL of a remote MCP server.
- \`headers\`: (For \`sse\`/\`http\`) A record of HTTP headers to send with requests (e.g., \`{"Authorization": "Bearer token"}\`).
- \`alwaysLoad\`: (Optional, default \`false\`) Wait for this server to finish connecting before the first message goes out. Without it a slow-starting server never delays a turn — see "Using MCP Tools" below.
- \`disabled\`: (Optional, default \`false\`) Switch this server off for good. A disabled server is never dialed — not on session start, not by the reconnect pass, not by a manual connect — and brings no tools. \`/mcp disable <name>\` (or \`Disable\` in the panel) writes this key for you; \`/mcp enable <name>\` (\`Enable\`) deletes it again and dials once. Plugin-provided servers are read-only: their switch belongs to the plugin's own config.
- \`oauth\`: (Optional, remote servers only) OAuth client settings — \`clientId\`, \`clientSecret\`, \`clientMetadataUrl\`, \`scopes\`, \`callbackPort\`. Leave it out unless the server needs a pre-registered client — see "Remote Servers That Need OAuth" below.

## Transport Types

Wave supports three MCP transport types. When \`type\` is not specified, Wave uses the following defaults:
- If \`url\` is provided → defaults to \`"http"\` (Streamable HTTP)
- If \`command\` is provided → defaults to \`"stdio"\`

### stdio

The server is launched as a local subprocess. Use for locally installed MCP servers.

\`\`\`json
{
  "mcpServers": {
    "sqlite": {
      "type": "stdio",
      "command": "uvx",
      "args": ["mcp-server-sqlite", "--db-path", "/path/to/db"]
    }
  }
}
\`\`\`

### http (Streamable HTTP)

The recommended transport for remote servers. Uses the MCP Streamable HTTP protocol.

\`\`\`json
{
  "mcpServers": {
    "remote-api": {
      "type": "http",
      "url": "https://mcp-server.example.com/mcp",
      "headers": {
        "Authorization": "Bearer your-token"
      }
    }
  }
}
\`\`\`

### sse (Server-Sent Events)

Legacy transport for remote servers that only support SSE. Use \`"http"\` for new servers unless the server requires SSE.

\`\`\`json
{
  "mcpServers": {
    "legacy-server": {
      "type": "sse",
      "url": "https://mcp-server.example.com/sse"
    }
  }
}
\`\`\`

> **Note**: When \`type\` is not specified, URL-based servers default to \`"http"\` with no SSE fallback. If you need SSE, set \`type: "sse"\` explicitly.

## Using MCP Tools

Once configured, Wave starts dialing the MCP servers as soon as a session is created, without blocking it. A message waits for them for at most 5 seconds: whatever connected by then is available in that turn, and the rest keeps connecting in the background and shows up from the next turn. Set \`alwaysLoad: true\` on a server that has to be ready for the very first message (e.g. one holding shared state) — that server is waited for with no time limit. Tools provided by these servers will be available to the agent with a prefix:

\`mcp__[serverName]__[toolName]\`

For example, if you have a server named \`sqlite\` with a tool named \`query\`, it will be available as \`mcp__sqlite__query\`.

## Permissions for MCP Tools

By default, MCP tools require user permission before execution. When you grant permission, you can choose to "Allow always" for a specific tool. These persistent rules are stored in your \`settings.json\` under the \`permissions\` field.

## Environment Variable Expansion

\`\${VAR}\` and \`\${VAR:-default}\` inside \`command\`, \`args\`, \`env\` values, \`url\` and \`headers\` are expanded **at connection time**, from the session environment (settings.json \`env\` first, then the OS environment). A variable you add to settings.json while a session is running therefore applies from the next connection attempt — no restart needed.

\`\${WAVE_PLUGIN_ROOT}\` / \`\${CLAUDE_PLUGIN_ROOT}\` are not part of this — they are substituted with the plugin directory when the server is spawned (see below).

> A variable that resolves nowhere is **left in the config as the literal \`\${VAR}\`** and reported in a warning that names it, instead of being replaced with an empty string: an empty \`Authorization: Bearer \` header fails with a bare 401 that names nothing. Put such secrets in settings.json \`env\` or your OS environment.

## Remote Servers That Need OAuth

Many hosted MCP servers (Plane, Linear, Sentry, …) answer \`401\` until the user logs in. Point a server at such an endpoint and Wave walks the standard MCP authorization flow the first time that happens:

1. discovers the authorization server (RFC 9728 protected-resource metadata, then \`oauth-authorization-server\` / \`openid-configuration\`),
2. registers itself if needed (RFC 7591 dynamic registration — or the \`clientId\` / \`clientMetadataUrl\` you configured),
3. hands the user an authorization URL (PKCE S256, \`resource\` = the server URL) to open in a browser,
4. catches the callback on \`http://127.0.0.1:<random port>/callback\` and writes the tokens to \`~/.wave/mcp-oauth.json\` (mode \`0600\`),
5. reconnects that server by itself.

\`\`\`json
{
  "mcpServers": {
    "plane": { "type": "http", "url": "https://mcp.plane.so/http/mcp" }
  }
}
\`\`\`

That is a **one-time** step per server. Tokens refresh silently afterwards and the file is read by every later session, so the same config needs nothing else.

In the GUI a server in that state shows \`需要授权\` with a \`去授权\` button that opens the same URL. In a terminal the session's \`/mcp\` panel is the same entry: open a server, pick \`Authenticate\` (or \`Re-authenticate\`) from its menu and the browser opens with the authorization URL; inside that screen \`c\` copies the link and the always-on \`URL >\` line takes a pasted callback URL back; \`Clear authentication\` (in the menu, confirmed first) forgets the stored credentials. All of it works on a machine whose browser is elsewhere, since the URL can be copied out and the callback pasted back.

If no loopback port can be opened (sandboxed host, port taken, or a policy that forbids listening on \`127.0.0.1\`), that is **this machine**, not the server: the server is shown as "this machine cannot finish the authorization" (not a red server error, and no 「去授权」 button), and the \`/mcp\` panel shows the same explanation instead of an authorization URL — there is no authorization to start. Fix the machine side instead: pin a port that can be listened on with \`oauth.callbackPort\`, or send a static credential via \`headers.Authorization\` (e.g. a pre-issued token) so the server never needs OAuth.

\`oauth\` keys, all optional:

- \`clientId\` / \`clientSecret\`: a client registered ahead of time; no registration request is made.
- \`clientMetadataUrl\`: a URL-based client identity (SEP-991) the authorization server fetches instead of registering you.
- \`scopes\`: space-separated scopes to request when the server suggests none.
- \`callbackPort\`: pin the loopback port, for a client whose redirect URI is registered against a fixed one.

Credentials never go in \`.mcp.json\` — that file is committed to git. Tokens live only in \`~/.wave/mcp-oauth.json\`, which is not shared and not synced. \`清除授权\` in the \`/mcp\` panel or the settings page deletes them locally, after trying the authorization server's revocation endpoint when it publishes one.

## Plugin MCP Servers

When MCP servers are registered via a **plugin**, Wave automatically injects the \`WAVE_PLUGIN_ROOT\` environment variable into the server process. Additionally, \`\${WAVE_PLUGIN_ROOT}\` in the \`command\`, \`args\`, and \`env\` fields is substituted with the plugin's directory path before the server is spawned (matching Claude Code's \`\${CLAUDE_PLUGIN_ROOT}\` behavior).

\`\`\`json
{
  "mcpServers": {
    "my-plugin-server": {
      "command": "\${WAVE_PLUGIN_ROOT}/bin/mcp-server",
      "args": ["--config", "\${WAVE_PLUGIN_ROOT}/config/server.json"]
    }
  }
}
\`\`\`

Your MCP server code can also read \`WAVE_PLUGIN_ROOT\` as an environment variable:

\`\`\`ts
// Inside your MCP server (e.g., a Node.js script)
const pluginRoot = process.env.WAVE_PLUGIN_ROOT;
\`\`\`

## Troubleshooting

- **Server Connection**: If a server fails to connect, Wave will log an error. You can check the status of MCP servers by asking the agent.
- **Tool Availability**: If a tool is not appearing, ensure the server is running and the \`.mcp.json\` configuration is correct.
- **Logs**: MCP server \`stderr\` is often used for logging and can be helpful for debugging connection issues.
`,
  "skills/settings/MEMORY.md": `# Wave Memory

Wave provides multiple memory layers to give the agent context-specific instructions and knowledge. Memory files are standard Markdown files loaded automatically at startup.

## Memory Layers

Wave looks for memory in the following locations, in this order — later entries are injected last, so they win on conflict:

1. **Project Memory**: \`AGENTS.md\` in the project root — Project-specific instructions, checked into the repo and shared with the team
2. **User Memory**: \`~/.wave/AGENTS.md\` — Global instructions across all projects
3. **Local Memory**: \`AGENTS.local.md\` in the project root — Your private, per-project instructions (gitignored, not shared)
4. **Memory Rules**: \`.wave/rules/*.md\` and \`~/.wave/rules/*.md\` — Modular, path-scoped rules (see below)

> \`CLAUDE.md\` is also supported as a fallback for **project** memory (\`<workdir>/CLAUDE.md\`), \`CLAUDE.local.md\` for **local** memory, and user memory falls back to \`~/.claude/AGENTS.md\`, for compatibility with existing setups.

## Referencing Other Files

Any memory file (project, user, or local) can pull in another file by writing \`@path\` on its own line or after whitespace — \`@./docs/roster.md\`, \`@~/notes.md\`, \`@/abs/path.md\`, or a bare relative path. The referenced content is injected as a separate block right after the file that references it; the \`@\` line itself stays as written. \`#\` starts a fragment and is dropped; write a space inside a path as \`\\ \`. References inside code blocks and inline code are left alone, so you can document the syntax without triggering it. Only text files are read (no images or binaries), up to 64 KB each, at most 5 levels deep, and a file reachable twice in one load is expanded once.

Out-of-project references (\`@~/…\` or absolute paths outside the project) expand in **user** memory and **local** memory, but are **refused in project memory** — an \`AGENTS.md\` committed by someone else must not be able to make the agent read your private files. A missing, refused, or oversized reference leaves a visible \`<!-- @include skipped: … -->\` note in place and never drops the rest of the memory file.

## User Memory

Stored at \`~/.wave/AGENTS.md\`. Use it for cross-project preferences and global instructions, e.g. "always write tests for new features", "prefer functional style".

## Local Memory

Stored at \`AGENTS.local.md\` in the project root. It sits between the shared project file and your global user file: private to you, but specific to this repository — your role and familiarity with the codebase, personal sandbox URLs or test accounts, workflow and communication quirks. Add it to \`.gitignore\` so it is never committed. Unlike the other files it is never created automatically: write it yourself, or edit it in Settings → Personalization → AGENTS.md (the personal tab), next to the user and project files.

It is read from the session's working directory only (no walk up the tree), so every git worktree needs its own copy.

## Project Memory

### Project Memory File

The \`AGENTS.md\` file in the project root is the primary project-level memory. It is checked into the repository and shared with all contributors. Use it for:

- Build and test commands (e.g. "use pnpm not npm")
- Project structure and architecture conventions
- Coding standards and patterns

### Memory Rules

Memory rules are modular Markdown files that provide path-scoped instructions. They are discovered in:

- **Project scope**: \`.wave/rules/*.md\` (checked into the repo)
- **User scope**: \`~/.wave/rules/*.md\` (personal, not shared)

Each file can optionally include YAML frontmatter to scope rules to specific file paths:

\`\`\`markdown
---
paths:
  - "src/api/**/*.ts"
  - "src/services/**/*.ts"
---

# API and Service Guidelines

- Always use \`async/await\` for asynchronous operations.
- Use \`Zod\` for input validation.
\`\`\`

#### YAML Frontmatter Fields

- \`paths\`: (Optional) A list of glob patterns. The rules in this file will only be active when the agent is working with files that match these patterns. If omitted, the rules are always active.
- \`priority\`: (Optional) A number controlling rule precedence. Higher priority rules override lower ones on conflict.

#### How Memory Rules are Loaded

- Wave recursively discovers all \`.md\` files in \`.wave/rules/\` and \`~/.wave/rules/\`.
- **Path-specific activation**: If a rule has a \`paths\` field, it is only included in the agent's context when a file being read or modified matches the glob patterns. Patterns are resolved relative to the project root that owns the rules directory (\`~/.wave/rules\` rules use the current project), so a \`cd\` in a shell command does not change what a rule covers, and files read from a worktree match through its checkout.
- **Unconditional rules**: Rules without a \`paths\` field are always active.
- **Priority**: Project-level rules take priority over user-level rules if there is a conflict.

#### Best Practices

- **Keep rules focused**: Create separate files for different topics (e.g. \`testing.md\`, \`ui-components.md\`).
- **Leverage path scoping**: Use the \`paths\` field to keep the agent's context window clean and relevant.
- **Share with your team**: Commit \`.wave/rules/\` to your git repository.

## Auto-Memory

In addition to manual memory files, Wave has an **auto-memory** feature that automatically extracts and remembers important information across sessions. This is stored in \`~/.wave/projects/<project-id>/memory/\`, where \`<project-id>\` is derived from the repository's git common directory — so every worktree of the same repo shares one memory directory.

- \`MEMORY.md\` in that directory is an index (one line per entry), and it is loaded into every conversation: only the first **200 lines / 25,000 characters** are read, the rest is silently dropped with a warning appended to the loaded text. Topic files next to it are read whole when the model opens them.
- The index is never created empty: it appears once there is something to point at (or the model writes it), and it is rebuilt from the topic files if it goes missing.

You can control auto-memory in \`settings.json\`:

- \`autoMemoryEnabled\`: Enable or disable auto-memory (default: \`true\`). \`env.WAVE_DISABLE_AUTO_MEMORY=1\` is the same switch from the environment.
- \`autoMemoryFrequency\`: Frequency of auto-memory extraction turns (default: \`1\` = every turn).

Turning auto-memory off also revokes the Safe Zone grant its directory and \`~/.wave/AGENTS.md\` had, and the change lands without restarting the session.
`,
  "skills/settings/MODELS.md": `# Model Configuration

Wave allows you to configure model-specific parameters directly in your \`settings.json\`. This gives you fine-grained control over reasoning quality, token cost, and latency for different models.

## Model Overrides

You can define overrides for specific models in the \`models\` field. The key should be the exact model name used by Wave.

\`\`\`json
{
  "models": {
    "claude-3-7-sonnet-20250219": {
      "options": {
        "thinking": {
          "type": "enabled",
          "budget_tokens": 1024
        },
        "temperature": 1.0
      }
    },
    "o3-mini": {
      "options": {
        "reasoning_effort": "high"
      }
    },
    "gpt-4o": {
      "options": {
        "temperature": 0.5
      }
    }
  }
}
\`\`\`

## Supported Parameters

Generation parameters are nested under the \`options\` field within each model's configuration. Wave supports passing arbitrary parameters to the underlying AI provider. Common parameters include:

- \`temperature\`: Controls randomness (0.0 to 2.0).
- \`max_tokens\`: Maximum number of tokens to generate in the response.
- \`reasoning_effort\`: (OpenAI specific) Controls the reasoning effort for models like \`o1\` and \`o3-mini\`. Values: \`low\`, \`medium\`, \`high\`.
- \`thinking\`: (Claude specific) Configures the thinking/reasoning capabilities for Claude 3.7+ models.
  - \`type\`: \`"enabled"\` or \`"disabled"\`.
  - \`budget_tokens\`: Maximum tokens to use for thinking.

## Per-Model Context Window

Set \`contextWindow\` at the top level of a model entry (not inside \`options\`) to define that model's context window — the input + output budget of a single request, not an input-only limit. It overrides the global \`WAVE_CONTEXT_WINDOW\`, so compaction thresholds and usage display follow each model's own value:

\`\`\`json
{
  "models": {
    "deepseek-v4-flash": { "contextWindow": 200000 },
    "kimi-k3": { "contextWindow": 131072 }
  }
}
\`\`\`

Resolution priority: constructor > \`options\` > \`models[<model>].contextWindow\` > \`WAVE_CONTEXT_WINDOW\` > default. Subagents (\`fastModel\`/\`visionModel\`) resolve against the model they actually use.

## Model Capabilities

Wave needs to know whether a model supports certain features. Instead of guessing from the model name, you declare these explicitly via the \`capabilities\` field. Note that \`capabilities\` is set at the top level of the model configuration, **not** inside the \`options\` field — \`options\` is reserved for generation parameters only.

- \`vision\` (default: \`true\`): Whether the model can accept image inputs. When \`false\`, images are stripped and replaced with text placeholders — and, if \`WAVE_VISION_MODEL\` is set, the built-in \`vision\` subagent becomes available so this model can delegate image recognition.
- \`promptCaching\` (default: \`false\`): Whether the model supports ephemeral prompt caching (e.g., Anthropic's \`cache_control\` markers). When \`true\`, Wave injects cache markers on the system prompt and last user message.
- \`apiType\` (default: \`"chat"\`): Which wire protocol this model's requests use. One of \`"chat"\` (Chat Completions), \`"responses"\` (OpenAI Responses API, \`/v1/responses\`) or \`"messages"\` (native Anthropic Messages API, \`/v1/messages\`). Model names are never matched, so a new model needs only this one line — no Wave upgrade.

  - \`"responses"\`: for models that only accept function tools there. From GPT-5.4 onward, Chat Completions allows tools only together with \`reasoning_effort: "none"\`, and a model with no \`none\` tier rejects every tool-bearing request with \`400 ... Tool calling requires the Responses API\` (e.g. \`gpt-6.1-sol\`, GPT-6 Astra). Values in \`options\` keep their Chat Completions spelling: \`reasoning_effort\` is sent as \`reasoning.effort\`, \`verbosity\` as \`text.verbosity\`, \`response_format\` as \`text.format\`, and \`max_tokens\`/\`max_completion_tokens\` as \`max_output_tokens\`; every other key is passed through verbatim.
  - \`"messages"\`: for Claude with extended thinking. The OpenAI-compatible layer flattens thinking blocks into a plain \`reasoning_content\` string and drops the per-block \`signature\`, which the Messages API requires to be replayed verbatim — with \`"chat"\`, an unsigned thinking block makes every follow-up request fail. Requires the gateway to expose \`POST {baseURL}/messages\`. \`options\` is passed through to the request body as-is (\`thinking: {type: "enabled", budget_tokens: N}\` is the native shape), and \`promptCaching: true\` keeps working through the same \`cache_control\` markers.

\`\`\`json
{
  "models": {
    "claude-3-7-sonnet-20250219": {
      "capabilities": {
        "vision": true,
        "promptCaching": true
      }
    },
    "deepseek-r1": {
      "capabilities": {
        "vision": false,
        "promptCaching": false
      }
    },
    "gpt-6.1-sol": {
      "capabilities": {
        "apiType": "responses"
      },
      "options": {
        "reasoning_effort": "high"
      }
    }
  }
}
\`\`\`

\`capabilities\` is declared **per model**, inside the \`models\` entry — there is no top-level \`capabilities\` key. A model with no declaration keeps the defaults above, which is why declaring a non-vision or non-caching model matters: the agent would otherwise assume it can see images and would send none of the cache markers.

## Unsetting Default Parameters

If a model does not support a default parameter (like \`temperature\` for some reasoning models), you can explicitly set it to \`null\` inside the \`options\` field to ensure it is not sent to the provider.

\`\`\`json
{
  "models": {
    "o1-preview": {
      "options": {
        "temperature": null
      }
    }
  }
}
\`\`\`

## Global Model Selection

Set the model for the main conversation and the fast model used by lightweight tasks (subagent summaries, WebFetch content processing, inline completion) with the top-level \`model\` / \`fastModel\` scalars, or via environment variables in \`settings.json\`. The scalars take precedence over the matching environment variables. Inline completion can also name its own model with \`completionModel\`; unset falls back to \`fastModel\`.

\`\`\`json
{
  "model": "gemini-3-flash",
  "fastModel": "gemini-2.5-flash",
  "env": {
    "WAVE_MODEL": "gemini-3-flash",
    "WAVE_FAST_MODEL": "gemini-2.5-flash",
    "WAVE_VISION_MODEL": "qwen-vl-max",
    "WAVE_CONTEXT_WINDOW": "100000",
    "WAVE_MAX_OUTPUT_TOKENS": "4096"
  }
}
\`\`\`

\`WAVE_VISION_MODEL\` names a vision-capable model for the built-in \`vision\` subagent, whose frontmatter \`model: visionModel\` resolves to this value — so a fast non-vision main model can delegate image recognition. It is a fallback, so the subagent is available only when the main model declares it cannot see images (\`models[<main model>].capabilities.vision: false\`); with a vision-capable main model it is not registered. Leave the variable unset to disable it entirely.

## Live Reload

Model configurations support **live reload**. When you modify the \`models\` field, the \`model\` / \`fastModel\` scalars or model-related environment variables in \`settings.json\`, the changes take effect at the start of the next turn without restarting Wave.
`,
  "skills/settings/PERMISSIONS.md": `# Tool Permissions & Safe Zone

Wave includes a robust permission system to protect your system while allowing the AI to be productive. This system is centered around the "Safe Zone" and configurable permission modes.

## The Safe Zone

The Safe Zone is the set of paths where Wave may perform sensitive operations (editing or writing files) with reduced friction. It is built from:

- The session's working directory.
- Every entry of \`permissions.additionalDirectories\`. A leading \`~\` expands to your home directory and a relative path resolves against the working directory; the resolved paths are also listed in the system prompt so the agent knows they exist.
- Directories granted for the current session only: the "Yes, and allow all edits in \`<dir>/\`" answer in an out-of-zone confirmation. It is not written to a config file — to keep a directory across sessions, add it to \`permissions.additionalDirectories\` instead.
- While auto-memory is on: the auto-memory directory and the user memory file \`~/.wave/AGENTS.md\`, so the agent can maintain its own memory without prompting. These are permission grants only — they are not user-declared working directories, and a \`cd\` there is reset to the session's directory.

Nothing else is inside it: \`.wave/\`, \`~/.wave/\` as a whole and the system temporary directory are ordinary paths that still need approval.

You can extend the Safe Zone by adding \`additionalDirectories\` to your \`permissions\` configuration in \`settings.json\`. This is the only persistent way to grant a directory — there is no slash command or startup flag for it. Entries take effect immediately (live reload), and the skills shipped under a listed directory (\`.wave/skills\`, \`.claude/skills\`, \`.agents/skills\`) load as project skills in the same session. If the user only needs a directory for right now, the out-of-zone confirmation's "Yes, and allow all edits in \`<dir>/\`" answer grants it for the current session without touching config.

## Permission Modes

The \`defaultMode\` setting (under \`permissions\`, aligning with Claude Code's settings key) determines how Wave handles requests to use restricted tools (\`Bash\`, \`Edit\`, \`Write\`, \`Artifact\`, \`EnterPlanMode\`, \`ExitPlanMode\`, \`AskUserQuestion\`).

| Mode | Description |
| :--- | :--- |
| \`default\` | **Recommended.** Wave asks for your permission before using any restricted tool (\`deny\` rules still win, built-in auto-allow still applies). |
| \`acceptEdits\` | Automatically allows \`Edit\` and \`Write\` inside the Safe Zone, and a plain \`mkdir\` whose paths are all inside it. Anything outside the Safe Zone, and every other restricted tool, still asks. |
| \`plan\` | Exploration only: the agent may write nothing except the plan file. |
| \`dontAsk\` | Restricted tools are denied outright instead of prompting, unless an allow rule already covers the call — the most restrictive mode. |
| \`bypassPermissions\` | **Use with caution.** Restricted tools run without asking. Four gates survive: \`AskUserQuestion\` and \`ExitPlanMode\` still reach you (the tool *is* the decision), a \`permissions.ask\` rule still asks, a shell command that would delete a directory the session works in (or any of its parents) still asks, and in a worktree session \`Write\`/\`Edit\` still cannot touch the main repository. |

### Example Configuration

\`\`\`json
{
  "permissions": {
    "defaultMode": "default",
    "additionalDirectories": ["~/my-exports"],
    "allow": ["Bash(ls -R)", "Bash(git status*)"],
    "ask": ["Artifact"],
    "deny": ["Bash(rm -rf*)"]
  }
}
\`\`\`

## Allow, Ask and Deny Rules

You can pre-approve, force confirmation on, or explicitly forbid specific operations using \`allow\`, \`ask\` and \`deny\` rules.

- **\`allow\`**: An array of string patterns (e.g., bash commands or file paths) that are always permitted.
- **\`ask\`**: An array of string patterns that always reach you for confirmation — even when a mode (\`bypassPermissions\`, \`acceptEdits\`) or an \`allow\` rule would have permitted the call. Use it for "this one always asks": \`["Artifact"]\` asks on every artifact publish.
- **\`deny\`**: An array of string patterns that are always forbidden.

When a tool is called, Wave checks:
1. If the operation matches a \`deny\` rule, it is rejected.
2. If the operation matches an \`ask\` rule, you are asked — the card offers no "don't ask again".
3. If the operation matches an \`allow\` rule, it is permitted.
4. If no rules match, the behavior depends on the \`defaultMode\`.

### Rule Syntax

Rules use the format \`ToolName(pattern)\`. The wildcard \`*\` has different semantics depending on the tool type:

**Bash rules** — \`*\` matches everything including \`/\` (regex-style):

\`\`\`json
{ "allow": ["Bash(git status*)", "Bash(npm run *)"] }
\`\`\`

- \`Bash(git status*)\` matches \`git status\`, \`git status -s\`, \`git status --short\`
- \`Bash(npm run *)\` matches \`npm run build\`, \`npm run test:unit\`
- \`*\` → \`.*\` regex conversion, so \`Bash(node */scripts/*.mjs*)\` matches \`node plugins/code2spec/scripts/init-specs.mjs\`

**File tool rules** (\`Read\`, \`Write\`, \`Edit\`) — \`*\` does NOT cross \`/\` (glob-style, use \`**\` for directories):

\`\`\`json
{ "allow": ["Read(**/*.env)", "Write(src/**/*.ts)"] }
\`\`\`

- \`Read(*.env)\` matches \`local.env\` but NOT \`config/local.env\`
- \`Read(**/*.env)\` matches \`local.env\`, \`config/local.env\`, \`a/b/c.env\`
- Uses \`minimatch\` glob semantics

| Tool | \`*\` matches \`/\`? | Semantics | Example |
| :--- | :--- | :--- | :--- |
| \`Bash(...)\` | Yes | Regex \`.*\` | \`Bash(npm *)\` → any npm command |
| \`Read(...)\` | No | Glob (use \`**\`) | \`Read(**/*.env)\` → any depth \`.env\` |
| \`Write(...)\` | No | Glob (use \`**\`) | \`Write(src/**/*.ts)\` → any \`.ts\` in src |
| \`Edit(...)\` | No | Glob (use \`**\`) | \`Edit(**/*.json)\` → any \`.json\` |

A path pattern also matches when only the path relative to the working directory matches, so \`Read(*.env)\` covers the file at the root of the project even though the tool passes an absolute path.

**Named-argument rules** — two tools match a single named argument instead of a command line or a path:

\`\`\`json
{ "allow": ["Agent(Explore)", "Workflow(my-plugin:scan, my-plugin:audit)"] }
\`\`\`

- \`Agent(<subagent_type>)\` matches the \`subagent_type\` argument; \`Workflow(<name>)\` matches the workflow's invocation name (a plugin workflow is \`<pluginName>:<name>\`). One rule may list several names, comma-separated.
- An MCP tool is matched by its full name as the tool part: \`mcp__github__create_issue\` (a bare name only — unlike \`Bash\` and the file tools, an argument pattern after an MCP tool name never matches).
- A bare tool name (\`AskUserQuestion\`, \`Artifact\`) allows that whole tool.

## Built-in Auto-Allow (no rule needed)

Two categories are approved without a rule and without a prompt:

- **Read-only shell commands.** When every part of a command is read-only — \`ls\`, \`cat\`, \`head\`, \`tail\`, \`wc\`, \`sort\`, \`uniq\`, \`grep\`/\`rg\`, \`find\`, \`jq\`, \`cut\`, \`awk\`, \`sed\`, \`diff\`, \`stat\`, \`basename\`, \`dirname\`, \`echo\`, \`printf\`, \`date\`, \`pwd\`, \`which\`, \`test\`, \`sleep\` … — it runs immediately. Only the safe variants: \`sed -i\`, \`find -exec\` / \`-delete\`, write redirections, command substitution, process substitution and \`cd\` outside the Safe Zone all fall back to the prompt. A read-only command that takes paths (\`cat\`, \`ls\`, \`grep\`, \`find\`, …) must stay inside the Safe Zone to count.
- **Read-only PowerShell cmdlets.** The same rule with PowerShell vocabulary: \`Get-ChildItem\`, \`Get-Content\`, \`Get-Item\`, \`Select-String\`, \`Test-Path\`, \`Get-Command\`, \`Get-Process\`, \`Get-Date\` … and their aliases (\`ls\`, \`cat\`) run without a prompt when every leaf cmdlet only reads, nothing is written, and every path argument is inside the Safe Zone. Deliberately excluded: anything that writes (\`Set-Content\`, \`Out-File\`, \`New-Item\`, \`Export-Csv\`), anything taking a script block (\`ForEach-Object {…}\`), and anything that spawns (\`Start-Process\`, \`Invoke-Item\`).
- **A fixed set of git rules**: \`git status*\`, \`git diff*\`, \`git log*\`, \`git show*\`, \`git branch\` and its listing variants (\`--list\`, \`-a\`, \`--show-current\`, \`--merged\`, \`-v\` …), \`git tag*\`, \`git remote*\`, \`git ls-files*\`, \`git rev-parse*\`, \`git config --list*\`, \`git cat-file*\`.

Those broad defaults never cover a dangerous variant, and they are a floor rather than a list you can extend — write your own rule for anything else.

## Compound Commands

A shell command is judged part by part, not as one string:

- \`a && b\`, \`a; b\`, \`a | b\`, command substitution inside a part, and the bodies of \`for\` / \`while\` / \`if\` / \`case\` are expanded into their simple commands; **every** one of them must be allowed. Each part may be covered by a different rule (or by the defaults above), so \`cd src && ls\` is fine while \`cd /etc && ls\` is not.
- Constructs that cannot be reduced statically — heredocs, process substitution, arithmetic \`((…))\`, brace groups, \`eval\`, \`trap\`, a part referring to a variable whose value is unknown — are never auto-allowed by the defaults. Only an explicit allow rule matching the whole command runs them.
- A command that writes with a redirection needs a rule whose own pattern contains a redirection: \`echo done > log.txt\` is not covered by \`Bash(echo *)\`.
- \`git -C <path> <subcommand>\` is covered by the rule for that subcommand (\`Bash(git status*)\`), because the leading flag only changes the target repository; a deny rule naming the exact command still wins.

## Managing Permissions via CLI

You can also manage permissions directly through the Wave interface:
- When Wave asks for permission, you can select "Always allow" to add a rule to your \`settings.local.json\`.
- You can ask Wave to "Update my permission mode to acceptEdits".
`,
  "skills/settings/SANDBOX.md": `# Bash Sandbox

Wave can run Bash commands inside an OS-level sandbox (macOS Seatbelt, Linux bubblewrap) that limits what a command may write and which hosts it can reach. It is **off by default** — an unconfigured sandbox changes nothing.

## Configuration

The top-level \`sandbox\` key in \`settings.json\`:

\`\`\`json
{
  "sandbox": {
    "enabled": true,
    "autoAllowBashIfSandboxed": true,
    "network": { "allowedDomains": ["registry.npmjs.org", "github.com"] },
    "filesystem": { "allowWrite": ["~/.cache/my-tool"], "denyRead": ["~/.ssh"] }
  }
}
\`\`\`

## Fields

- \`enabled\` (default \`false\`): master switch.
- \`failIfUnavailable\` (default \`false\`): fail the command when the sandbox cannot start (unsupported platform, missing dependency). The default degrades to an unsandboxed run with a warning.
- \`autoAllowBashIfSandboxed\` (default \`false\`): skip the Bash permission prompt when the command runs sandboxed. Explicit \`deny\` rules still apply, and so does a \`permissions.ask\` rule that names one kind of command (\`Bash(git push*)\`); a rule naming the whole tool (\`Bash\`) gives way here, because the sandbox covers every one of its calls.
- \`allowUnsandboxedCommands\` (default \`true\`): whether the model may request \`dangerouslyDisableSandbox\` per call. Set \`false\` to force every command into the sandbox.
- \`excludedCommands\`: command patterns that always run unsandboxed (e.g. \`npm run test:*\`). Each sub-command of a \`&&\` chain is matched separately.
- \`ignoreViolations\`: command pattern → violations to ignore, so they are not reported in the tool result.

### \`network\`

Inside the sandbox commands cannot reach the network unless a host matches \`allowedDomains\` (suffix match) — allowed traffic goes through the host's HTTP/SOCKS5 proxy, so clearing the proxy variables and connecting directly still fails. An empty allow list denies all egress.

- \`deniedDomains\`: explicit denials, checked before the allow list.
- \`allowUnixSockets\` / \`allowAllUnixSockets\`: Unix socket paths the sandbox may connect to (macOS only — Linux cannot filter sockets by path).
- \`allowLocalBinding\`: permit binding/connecting to local ports (local servers).

### \`filesystem\`

- Writes are **denied by default** and allowed only inside \`allowWrite\`; the workspace and the temp directory are always writable and need not be listed. \`denyWrite\` narrows a writable path again.
- Reads are **allowed by default** and narrowed by \`denyRead\`; \`allowRead\` reopens a hole inside a denied path.
- Paths accept \`~\`; relative paths resolve against the directory of the settings file that declares them.

## Availability

macOS and Linux (including WSL2) only. Windows reports the sandbox as unavailable: with \`failIfUnavailable\` that is a command failure, otherwise the command runs unsandboxed with a warning.
`,
  "skills/settings/PLUGINS.md": `# Wave Plugins & Plugin Marketplaces

This guide covers creating plugins, publishing plugin marketplaces, and installing plugins from marketplaces.

## Plugins

Plugins bundle skills, hooks, MCP servers, LSP servers, and slash commands into a reusable package.

### Creating a Plugin

A plugin is any directory containing a \`.wave-plugin/plugin.json\` manifest:

\`\`\`json
{
  "name": "my-plugin",
  "description": "A plugin that adds code review capabilities",
  "version": "1.0.0",
  "author": {
    "name": "Your Name"
  }
}
\`\`\`

Plugin name must match \`^[a-z0-9-]+$\` (lowercase letters, numbers, hyphens only).

Place resources in standard directories within the plugin:

| Directory / File | Purpose |
|-----------------|---------|
| \`skills/\` | Skill directories, each containing a \`SKILL.md\` file |
| \`commands/\` | Custom slash command definitions |
| \`agents/\` | Subagent definitions (registered as \`pluginName:agentName\`) |
| \`workflows/\` | Workflow scripts (\`<name>.js\`), invoked through the \`Workflow\` tool as \`pluginName:<name>\` |
| \`hooks/hooks.json\` | Hook configuration |
| \`.lsp.json\` | LSP server configuration |
| \`.mcp.json\` | MCP server configuration |
| \`mods/\` | Mod modules (\`*.tsx\` / \`.ts\`) that draw UI and answer session events — see "Writing a Mod" below |

Only \`plugin.json\` should exist in \`.wave-plugin/\` — any other files there will cause a validation error. \`name\` and \`description\` are required; \`version\` is optional (a missing one is read as \`1.0.0\`), and \`mcpServers\` may be declared inline as an object instead of a sibling \`.mcp.json\`. A plugin laid out the Claude Code way (\`.claude-plugin/plugin.json\`) is loaded as a fallback when \`.wave-plugin/\` does not exist.

### Writing a Mod

A plugin can also carry \`mods/\` — TypeScript modules that run inside the agent
process, register slash commands and tools, and draw their own UI. The API is
large enough to have its own page: see [MODS.md](\${WAVE_SKILL_DIR}/MODS.md).

### Installing a Local Plugin

\`settings.json\` has **no** \`plugins\` key. A local plugin directory is passed by the host, not declared in config:

- CLI: \`wave --plugin-dir /path/to/my-plugin\` (repeatable)
- SDK: \`Agent.create({ plugins: [{ type: "local", path: "/path/to/my-plugin" }] })\`

Plugins installed from a marketplace (or added through the UI) are recorded in \`~/.wave/plugins/installed_plugins.json\`, and registered marketplaces in \`~/.wave/plugins/known_marketplaces.json\` — neither file is meant to be hand-edited.

### Enabling and Disabling Plugins

\`settings.json\` decides which installed plugins load, through \`enabledPlugins\`:

\`\`\`json
{
  "enabledPlugins": {
    "code-review@internal": true,
    "review-plugin@my-plugins": true,
    "noisy-plugin@my-plugins": false
  }
}
\`\`\`

The canonical key is \`plugin-name@marketplace-name\`; a plugin with no marketplace uses its plain name (and produces a format warning). The value is **always a boolean** — in your own files and in the managed layer alike (an organization pushes \`true\` / \`false\` through the same key, so a cached or hand-written body keeps working). Installation **policy** — force it on, hand it over pre-installed but switchable, merely offer it, or forbid it — rides a separate, managed-only key: \`pluginInstallPreferences\`, whose four-tier values are documented in MANAGED.md.

\`enabledPlugins\` and \`marketplaces\` are read by the plugin subsystem, not by the settings live reload: a hand edit of these two keys takes effect when the plugins are next (re)loaded — a new session, \`Agent.reloadPlugins()\`, or an install/enable action in the marketplace UI. An organization push of either key is applied in place, without a restart.

### Built-in Plugins

Some plugins ship inside Wave itself instead of coming from a marketplace. They use the reserved marketplace segment \`builtin\` as their key:

\`\`\`json
{
  "enabledPlugins": {
    "sdd@builtin": true
  }
}
\`\`\`

Whether one loads without any entry depends on the plugin: \`sdd\` is **off by default** (it changes how the model works), \`diff\` is **on by default** (it is the only carrier of the terminal \`/diff\` command). Write \`true\` to turn one on, \`false\` to turn a default-on one off.

The plain-name form (\`"sdd": true\`) does **not** work for these — it resolves to no marketplace, so nothing loads (and, since \`@builtin\` is a well-formed \`name@marketplace\` key, misspelling it this way produces no warning either). A marketplace plugin with the same name still wins; built-in plugins load last, at the lowest priority.

Built-in plugins are not listed in \`~/.wave/plugins/installed_plugins.json\`, are not installed or updated over the network, and are not tied to a registered marketplace.

#### \`sdd\` — Spec-First Workflow

Enabling it adds:

- a \`SessionStart\` hook that injects the spec-first **routing** guidance (which stage skill to load, and when) into every session's context — the stage rules themselves live in the skill bodies, close to the work they govern
- the \`specify\` skill, which creates or updates spec files under \`docs/specs/\` (falling back to \`specs/\`) and hands off to the execution skill once the spec is confirmed
- the \`execute\` skill, which asks once for an execution mode and runs the spec's acceptance scenarios to completion, closing with the whole-change review and the optional \`code-review\` pass
- an allow rule for \`Bash(node *spec-count.mjs*)\`, so the bundled spec validator runs without a permission prompt

**Enable it per project, not globally.** Its whole purpose is to gate work on that project's own spec directory, and the hook fires in *every* session the scope covers — so \`"sdd@builtin": true\` belongs in \`<workdir>/.wave/settings.json\` (or \`settings.local.json\`), not in \`~/.wave/settings.json\`. In a user-scope enable it would inject spec-first instructions into unrelated repositories that have no specs directory at all.

#### \`diff\` — Terminal Diff Pane

\`diff\` is on by default because it is the only thing that provides \`/diff\` in the terminal: it registers nothing but that one command, only on the terminal surface (desktop and IDE sessions load it but it stays silent there — their diff pane is the host's own). Turning it off with \`"diff@builtin": false\` removes \`/diff\` from the terminal and nothing else.

### \`\${WAVE_PLUGIN_ROOT}\` Placeholder

Plugin skills, hooks, MCP servers, and LSP servers can reference their parent plugin's directory using \`\${WAVE_PLUGIN_ROOT}\`. Wave substitutes this placeholder with the plugin's absolute directory path at load time, and also injects \`WAVE_PLUGIN_ROOT\` as an environment variable into spawned processes. Inside a skill this works both in the body and in \`allowed-tools\` rules; \`\${WAVE_SKILL_DIR}\` works in the same two places and resolves to the skill's own directory.

Example hook command:
\`\`\`json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "\\"\${WAVE_PLUGIN_ROOT}/hooks/session-start\\"",
            "async": false
          }
        ]
      }
    ]
  }
}
\`\`\`

## Plugin Marketplaces

A plugin marketplace is a git repository containing a \`.wave-plugin/marketplace.json\` that lists available plugins.

### Marketplace Manifest

\`\`\`json
{
  "name": "my-plugins",
  "owner": {
    "name": "Your Name"
  },
  "plugins": [
    {
      "name": "review-plugin",
      "description": "Adds a /review command for code reviews",
      "source": "./plugins/review-plugin"
    },
    {
      "name": "remote-plugin",
      "description": "Plugin hosted on a remote git repo",
      "source": "https://github.com/user/remote-plugin.git"
    }
  ]
}
\`\`\`

- \`source\` can be a **relative path** (resolved from the marketplace repo root) or a **git URL** (\`https://\`, \`git@\`, \`ssh://\`) for remote repos.
- For a plugin that lives in its own repository, use the object form instead: \`{"source": "url", "url": "https://github.com/user/plugin.git", "ref": "main", "sha": "…"}\` — or \`{"source": "git-subdir", "url": "…", "path": "plugins/x"}\` when it is a subdirectory of one. Both are outside the marketplace checkout, so no local copy is available to read a "latest version" from.
- Each plugin at its source path must have its own \`.wave-plugin/plugin.json\` manifest. A marketplace written the Claude Code way (\`.claude-plugin/marketplace.json\`, \`plugin.json\`) is read through the same fallback.

### Registering a Marketplace

Add a marketplace in \`settings.json\`:

\`\`\`json
{
  "marketplaces": {
    "my-plugins": {
      "source": {
        "source": "github",
        "repo": "user/my-plugins"
      }
    }
  }
}
\`\`\`

**Source types:**

| Type | Format | Example |
|------|--------|---------|
| GitHub | \`{ "source": "github", "repo": "owner/repo", "ref": "branch" }\` | Clones from \`github.com/owner/repo\` |
| Git URL | \`{ "source": "git", "url": "https://...", "ref": "branch" }\` | Clones from any git remote |
| Directory | \`{ "source": "directory", "path": "/local/path" }\` | Uses a local directory |

### Installing from a Marketplace

Install a plugin using the format \`plugin-name@marketplace-name\`:

\`\`\`
/install-plugin my-plugin@my-plugins
\`\`\`

Wave clones the marketplace repo, reads the manifest, and copies the plugin to its cache directory.

### Creating a Plugin Marketplace

1. Create a git repository
2. Add \`.wave-plugin/marketplace.json\` at the root
3. Add plugin directories with their own \`.wave-plugin/plugin.json\`
4. Register the marketplace in your \`settings.json\` using a github, git, or directory source
5. Plugins are cloned to the cache directory on install

### Updating Plugins

Every registered marketplace is refreshed when you open a plugin marketplace surface — the settings page's plugin marketplace view, or the CLI plugin manager (\`/plugin\`). Each checkout is pulled (or cloned if missing). Refreshing a marketplace does **not** upgrade installed plugins, and there is no per-marketplace switch for it. Plugin upgrades only happen through an explicit action: updating a single plugin, or updating a whole marketplace (\`wave plugin marketplace update [name]\`, or the batch entry in either UI) to upgrade all of its plugins in batch.

### Marketplace Scopes

Marketplace declarations can be scoped:
- **User scope**: \`~/.wave/settings.json\` — available in all projects
- **Project scope**: \`.wave/settings.json\` — available in this project only
- **Local scope**: \`.wave/settings.local.json\` — not committed to git

Later scopes override earlier ones (local > project > user).

### Built-in Marketplace

On first use Wave seeds \`wave-plugins-official\` (the official catalog, a GitHub source) into user-scope settings and marks it \`isBuiltin\` in the registry, so the official catalog is available without registering anything yourself.
`,
  "skills/settings/MODS.md": `# Writing a Mod

A mod is a small program that ships inside a plugin directory and runs within the agent process: it answers session events, registers slash commands and tools, and — on a surface that can draw — renders its own UI out of a fixed element set. It is not a shell hook and not an MCP server. Hooks spawn a process and exchange JSON; MCP servers speak a protocol; a mod is code inside the session, holding \`$\`.

This is the operating manual: the smallest working mod, what the 18 namespaces of \`$\` are for, how events and their filters really behave, which elements exist, the limits you will hit while writing, and the traps that fail without saying why.

## 1. The smallest working mod

\`\`\`
my-plugin/
  .wave-plugin/plugin.json
  mods/hello.tsx
\`\`\`

Nothing about mods is declared in \`plugin.json\`. Every file directly under \`mods/\` is compiled and loaded, sorted by filename, and that order is the load order. Accepted extensions are \`.tsx\` \`.ts\` \`.jsx\` \`.js\` \`.mjs\` \`.cjs\` — the extension does not change how it loads. Every file that exports \`register\` becomes a mod; a file without one is a shared module (siblings reached by relative imports are compiled along and stay non-mods). One plugin may carry several mods.

Compilation is esbuild \`transform\` per file, no bundling, output CJS. JSX uses the classic pragma \`__wave.h\` / \`__wave.Fragment\`, which means a JSX tag is an ordinary identifier in your scope: import it from \`wave-agent-sdk/mods\`, or destructure it from the table \`$.ui.resolve(e)\` gives you. There is no build step and no tsconfig.

The result runs in a \`node:vm\` context, one per mod: no \`process\`, no \`Buffer\`, no \`node:*\`, no \`setTimeout\`, no \`fetch\`. \`eval\` and \`new Function\` are disabled. Imports may only be relative paths or \`wave-agent-sdk/mods\` (\`"claude-code"\` is accepted as an alias of it); any other bare specifier throws when the module is required. This is process-level isolation, not a security boundary — it exists so a stray \`process.exit()\` or \`while (true) {}\` cannot take the session down, and nothing more.

\`\`\`tsx
import { Box, Text, Button } from "wave-agent-sdk/mods";

export function register($, on) {
  on("session.start", async () => {
    $.command.register({ name: "hello", description: "Open the hello panel" });
  });

  on("command.run", { command: "hello" }, async () => {
    // rows = how many lines the panel needs; focus asks the surface to put the
    // keyboard in it (the terminal honors it); isPlaced = false means nothing
    // on this session can draw a panel.
    const { isPlaced } = await $.ui.open({ id: "hello", title: "Hello", focus: true, rows: 8 });
    if (!isPlaced) $.ui.status("nothing on this session can draw a panel");
    return {}; // command.run returns the prompt to send — {} sends nothing
  });

  on("ui.render", { component: "Pane", requestId: "hello" }, (e) => {
    const { Box, Text, Button } = $.ui.resolve(e); // the element table of e.surface
    return (
      <Box flexDirection="column" gap={1}>
        <Text>Hello from a mod</Text>
        <Button key="ping" label="Ping" onPress={() => $.ui.status("pong")} />
      </Box>
    );
  });
}
\`\`\`

\`register\` may be async — the loader awaits it. A compile or load failure disables that one mod only and takes an \`error\` panel; the session, the other mods, and every other capability of the plugin keep working.

## 2. \`$\` in one screen

\`$\` is an object of namespaces. (Literally it is a function with those properties attached, so that both \`register($, on)\` and the community \`register(on, options)\` shape can hand out the same two registrar arguments — use it as an object.) Everything the sandbox would otherwise take from Node lives here.

| Namespace | What it is for | Most-used call |
| --- | --- | --- |
| \`plugin\` | Identity and your own directory | \`$.plugin.root\` (plugin dir, not the session cwd) |
| \`ui\` | Panels, band, status line, toasts, questions, clipboard | \`$.ui.open({ id, title?, focus?: true, rows? })\` |
| \`state\` | In-memory KV that lives as long as the session | \`$.state.get(k)\` / \`$.state.set(k, v)\` (sync) |
| \`store\` | Your plugin's own persisted KV, every value JSON | \`await $.store.set(k, v)\` |
| \`clock\` | Timer and waiting (there is no \`setTimeout\` in here) | \`$.clock.after(ms, fn)\` → \`{ cancel() }\` |
| \`process\` | External programs, owned by the host and reaped with the session | \`await $.process.run(argv, { cwd, env, stdin, timeoutMs })\` |
| \`fs\` | Read/write files, relative paths resolve against the session cwd | \`await $.fs.read(p)\` / \`$.fs.ancestors({ names })\` |
| \`http\` | One-shot requests; \`https:\` and loopback \`http:\` only | \`await $.http.fetch(url, { method, headers, body, timeoutMs })\` |
| \`prompt\` | Talk to the input box: send, fill, read, suggest | \`await $.prompt.submit({ text, asUser: true })\` |
| \`session\` | Read-only facts about this session | \`await $.session.id()\` / \`$.session.cwd()\` / \`$.session.usage()\` |
| \`turn\` | Interrupt a running turn — deliberately outside the read-only \`session\` | \`await $.turn.abort({ turnId })\` |
| \`env\` | Session env snapshot merged over the OS env | \`await $.env.get(name)\` |
| \`settings\` | Effective settings, read-only by design (no \`set\`) | \`await $.settings.read({ source, key })\` |
| \`command\` | Slash commands: menu metadata, listing, running | \`$.command.register({ name, description })\` |
| \`tool\` | Tools the model can call, and the mod tool channel | \`await $.tool.register({ name, description, inputSchema })\` |
| \`config\` | Effective scalar config rows, as \`/config\` would draw them | \`$.config.list()\` |
| \`agent\` | Subagents of this session, and spawning your own | \`await $.agent.spawn({ prompt, description })\` |
| \`model\` | Ask a model one question (the only call exempt from the 5 s hook budget) | \`await $.model.complete({ model, prompt, maxTokens })\` |

Two rules cut across all of them. Paths: \`$.fs\` and \`$.process\` default to the session's **current** working directory, which drifts whenever the model runs \`cd\` — pin your own files on \`$.plugin.root\` instead. Silence: calls that need a surface (\`fill\`, \`read\`, \`suggest\`, \`copy\`, \`open\`, \`blit\`) answer with a result object (\`{ isFilled: false }\`, \`{ text: "", cursor: 0 }\`, \`{ isCopied: false, reason }\`, \`{ isPlaced: false, reason }\`, \`{ deny }\`) rather than throwing, so a mod written for the desktop still runs in a terminal.

\`\`\`tsx
let beats = 0; // module scope outlives every re-render

on("session.start", async () => {
  beats = (await $.store.get("beats")) ?? 0; // persisted per plugin, across sessions
  $.clock.every(30_000, async () => { // a 200 ms floor applies to the interval
    beats += 1;
    await $.store.set("beats", beats);
    $.ui.status(\`beat \${beats}\`); // one line under the input box
  });
});
\`\`\`

## 3. Events

\`on(name, handler)\` and \`on(name, matcher, handler)\`. The set is closed: 51 names are accepted, made of 31 of our own plus 20 \`classic.*\` mirrors of Claude Code's settings-hook events. A name outside that set does not throw — the registration quietly becomes a no-op and one warning goes to the log, so a typo looks exactly like "my handler never fires".

\`\`\`text
// ours (31)
session.start  session.measure  session.compact  session.end  session.append
prompt.submit  prompt.compose  prompt.section  prompt.context  prompt.attachment
prompt.edit  prompt.suggest
turn.start  turn.step  turn.complete
tool.call  tool.check  tool.describe  tool.register
command.run  command.describe  skill.prompt
agent.offer  agent.spawn
ui.render  ui.close  ui.press  ui.input  ui.select  ui.focus  ui.scroll
// classic mirrors (20): PermissionRequest SessionStart SessionEnd Stop StopFailure
// UserPromptSubmit Notification InstructionsLoaded PostModelSwitch SubagentStart SubagentStop
// PreToolUse PostToolUse PostToolUseFailure PostToolBatch PermissionDenied CwdChanged
// PreCompact PostCompact MessageDisplay
\`\`\`

\`on("classic.*", handler)\` is the only glob — it expands to all 20 mirrors, and \`next.is("classic.*", e)\` accepts the same pattern. Anything else (\`"*"\`, \`"tool.*"\`) throws rather than answering false.

Return values divide the events into three kinds. Most are observation: the return value is discarded. A second group rewrites something the host computed (\`tool.check\`, \`tool.describe\`, \`prompt.*\`, \`session.append\`, \`skill.prompt\`, \`command.describe\`, and the \`ui.*\` interaction events). A third blocks or redirects a flow: \`tool.call\` answers \`{ deny }\` or \`{ result }\`, \`command.run\` answers \`{ text }\`, \`prompt.submit\` answers \`{ context }\`, \`classic.Stop\` answers \`{ additionalContext }\`. \`next(e)\` hands the event to the next mod and finally to the engine frame; call it at most once per handler (a second call throws), and pass a modified event to it when you want the change to reach the engine.

The optional middle argument is a filter over **the event's own fields**: the object must be a subset of the event, and every key you write has to match. Values compare with \`===\`; an array means "any of these"; a \`RegExp\` is tested against the event value as a string; a nested object is matched partially. \`command\` is normalized on both sides, so \`{ command: "diff" }\` and \`{ command: "/diff" }\` are the same filter. Filters are only legal on 19 events — \`ui.render\` (\`component\` / \`requestId\`), \`tool.call\` and the \`classic.PreToolUse\` family (\`tool\` / \`tool_name\`), \`tool.check\` and \`tool.describe\` (\`tool\`), \`command.run\` (\`command\`), \`prompt.section\` (\`name\`), \`prompt.attachment\` (\`type\`), \`skill.prompt\` (\`skill\`), \`agent.offer\` / \`agent.spawn\` (\`agent\` / \`subagentType\`), \`ui.press\` / \`ui.input\` / \`ui.select\` (\`plugin\`), \`ui.focus\`, \`ui.scroll\` (\`requestId\`). Passing a filter to anything else — \`ui.close\` and \`session.start\` are the ones people try — drops the whole registration with a warning, so filter inside the handler there.

\`ui.render\` is pulled, not pushed. \`$.ui.invalidate("ui.render")\` only marks your trees stale; the surface then asks, and \`ui.render\` runs once per request with \`{ surface, component, requestId, plugin, props, viewport }\`. Keep it cheap and free of side effects, read \`e.props.scroll.bodyRows\` when you need to know how many lines fit, and keep anything that must survive a re-render in module scope, \`$.state\` or \`$.store\`. There are four render sites in the code — \`Pane\`, \`AbovePrompt\`, \`AbovePromptList\`, \`PromptHint\` — and \`$.ui.resolve\` rejects a component it does not know.

\`PromptHint\` is the one line at the right end of the composer row. Its \`props\` are \`{ isDraft, isWorking, hint, tail }\` (the last two are empty in this version), it is asked again whenever the draft goes empty or non-empty and whenever a turn starts or ends (throttled, so you cannot use it as a frame clock), and \`e.viewport\` carries the composer's measured size. Only the text of your tree reaches the user: the first mod that answers with a non-empty string wins, whitespace is collapsed, and anything past 512 characters is cut. Return \`undefined\` to decline — the line then stays empty and costs no space.

\`\`\`tsx
// deny before running; otherwise hand the event down and let the engine run it
on("tool.call", { tool: "Bash" }, async (e, next) => {
  if (typeof e.command === "string" && e.command.startsWith("rm -rf")) {
    return { deny: "refusing a destructive command" }; // reaches the model as the tool error
  }
  return await next(e); // under tool.call, next(e) IS the execution
});
\`\`\`

## 4. Elements

\`MOD_ELEMENT_TYPES\` has exactly eleven names: \`Box\` \`Text\` \`Button\` \`Input\` \`Select\` \`Svg\` \`Raster\` \`Link\` \`Code\` \`Markdown\` \`Progress\`. Each surface gets ten of them, and the one that is missing differs: desktop and IDE have \`Svg\` but no \`Raster\` (no per-cell canvas), the terminal has \`Raster\` but no \`Svg\` (no vector canvas). \`$.ui.resolve(e)\` returns a table cropped to \`e.surface\`, so destructuring the one that is absent there gives \`undefined\` rather than an error about elements — that is how a mod branches (\`kit.Raster === undefined\`).

The tree is pure data and must survive JSON: props are string / number / boolean / null, with exactly two exceptions (\`Select.options\` and the separate \`hover\` field). Unknown props are not ignored — the whitelist is per element, and one bad name or one function prop rejects the entire tree, so the panel keeps its previous frame and shows the reason instead of going blank. \`Button\` and \`Input\` must carry a string \`key\` (that is how the click gets back to you, together with \`onPress\` / \`onSubmit\`); \`Button.hotkey\` is a single lowercase letter or digit.

\`Raster\` is the terminal-only cell canvas: \`{ key, columns, rows, cells }\` where \`cells\` is base64 over \`columns * rows\` little-endian u32 triplets \`[codePoint, fg, bg]\`, row-major, one triple per cell — the count must be exact, not approximate, with \`columns\` 1–512 and \`rows\` 1–256. Every code point has to fit one cell (printable, width 1 — no controls, combining marks, wide characters or emoji), and colour \`0x01000000\` (\`MOD_RASTER_DEFAULT_COLOR\`) means "use this surface's own colour" while anything else is \`0x00RRGGBB\`. All the \`Raster\`s in one tree share a 262,144-cell budget, so a wall of small canvases is rejected just like one huge one. Once the canvas is drawn you can repaint it without re-running \`ui.render\`: \`await $.ui.blit({ requestId, key, cells })\` returns \`{}\` when the frame landed and \`{ deny }\` when it did not — no cell canvas on this surface, that canvas is not on screen right now, another mod owns that \`key\`, or the dimensions differ from what was drawn. \`columns\` and \`rows\` are optional on \`blit\`: leave them out and the frame is checked against the canvas that is already mounted (that is what the official Clawd animation does in Claude Code); send them and they have to match, since changing the size means pulling a new tree rather than swapping pixels. Each canvas gets 120 frames per second — past that the frame comes back as \`{ deny }\` instead of throwing, so back off. Use it for animation: \`$.clock.every(200, …)\` plus \`blit\` is one frame per tick, where \`invalidate("ui.render")\` would rebuild and re-validate the whole tree every frame.

Fragments are not available. The pragma compiles \`<>…</>\` to \`__wave.h(__wave.Fragment, …)\` where \`__wave.Fragment\` is the literal string \`"Fragment"\`, and \`"Fragment"\` is not an element type — you get \`未知元素类型：Fragment\` and the tree is dropped. Wrap siblings in a \`<Box>\`; it is the layout primitive anyway.

\`\`\`tsx
on("ui.render", { component: "AbovePrompt" }, (e) => {
  const { Box, Text, Progress } = $.ui.resolve(e);
  const { percent } = $.session.usage().context; // snapshot, recomputed per pull
  return (
    <Box flexDirection="row" gap={1}>
      <Text dimColor>context</Text>
      <Progress label="context" value={percent} max={100} />
    </Box>
  );
});
\`\`\`

Interaction comes back as events, never as inline handlers reaching the host: \`onPress\` runs inside your sandbox and is stored under \`<type>:<key>\`, while the generic channel is \`ui.press\` / \`ui.input\` / \`ui.select\` (filtered by \`plugin\`, before the element's own callback) plus \`ui.focus\` and \`ui.scroll\` for keyboard landings and self-managed scrolling. Both work — pick one per element and stay consistent.

## 5. Limits you will actually hit

| Limit | Value | What hitting it looks like |
| --- | --- | --- |
| Element tree | 2000 nodes, depth 24, 100,000 text chars | Whole tree rejected, previous frame stays, error shown |
| One hook dispatch | 5000 ms | That mod's handler fails for this dispatch (no mod = no opinion); \`$.model.complete\` is the one exempt call |
| Timers | 200 ms floor, 16 live per mod | Sub-200 ms intervals are clamped, not rejected; the 17th \`after\`/\`every\` throws |
| External processes | 4 live per mod, 4 MiB total output | 5th \`spawn\`/\`run\` throws; output past 4 MiB stops reading and kills the process |
| \`$.fs\` / \`$.http\` payloads | 4 MiB per file / body, 30 s per fetch | \`$.fs\` over 4 MiB throws; a response whose declared length exceeds the cap throws, one that grows past it is cut and flagged \`isTruncated\` |
| \`$.store\` value | 4,194,304 chars of \`JSON.stringify\` | Throws — a truncated value is a wrong value |
| Registered things | 32 commands, 16 tools, 4 subagents, 50 \`model.complete\` calls per session | The next call throws |
| Mod files | 1 MiB each, 4 MiB total, 64 files | Extra files are skipped with a warning |
| \`Raster\` / \`$.ui.blit\` | \`columns\` 1–512, \`rows\` 1–256, 262,144 cells across all \`Raster\`s in one tree, 120 frames/s per canvas | Tree rejected with the reason (wrong count vs wrong size vs a code point that does not fit one cell is named); a \`blit\` with bad arguments throws at the call site, a frame past the rate limit comes back as \`{ deny }\` |

\`\`\`tsx
// clamp your own payload before the host has to reject it: one oversized node
// costs the whole frame, and the panel silently keeps the previous one
const MAX_LINES = 200;
let cache = { text: "" }; // filled elsewhere
on("ui.render", { component: "Pane", requestId: "log" }, (e) => {
  const { Box, Code } = $.ui.resolve(e);
  const lines = (cache.text ?? "").split("\\n").slice(-MAX_LINES);
  return <Box flexDirection="column"><Code key="log" source={lines.join("\\n")} /></Box>;
});
\`\`\`

## 6. Traps that fail quietly or misleadingly

- **\`$.command.run\` inside a \`command.run\` handler throws.** The hook already owns the turn the command would be waiting on. Return \`{ text }\` from the handler, or move the call to \`turn.complete\`.
- **\`$.prompt.submit\` demands \`asUser: true\` explicitly.** \`{ text }\` alone, or \`asUser: false\`, throws: only the user-identity form exists in this version.
- **\`$.prompt.fill\` / \`read\` / \`suggest\` do nothing on the terminal** (no prompt channel is wired there): you get \`{ isFilled: false }\`, \`{ text: "", cursor: 0 }\`, \`{ isShown: false }\`. Write a \`submit\` fallback.
- **\`ui.close\` returning \`{ deny }\` only works on the terminal.** It is honored when the user presses Esc in a panel; on desktop and IDE the tab close is optimistic, so a deny cannot hold it — your mod just gets the notification afterwards. Host-initiated closes (\`$.ui.close\`, reload, session end) never ask.
- **\`$.ui.invalidate\` takes a producer name, not a pane id.** Only \`"ui.render"\` and \`"tool.describe"\` are accepted; anything else throws.
- **\`$.ui.open\` accepts \`focus: true\` only.** \`focus: false\` throws — omit the field instead.
- **\`$.ui.ask\` resolves to a label or to free text** the user typed in "other", so compare exactly against what you offered, and expect a rejection when nobody can answer.
- **\`Button\`/\`Input\` without a string \`key\` fails validation**, and the panel loses its only route back to your handler.
- **Do not hold session state in a value you recompute on render.** \`ui.render\` runs on every pull; state lives in module scope, \`$.state\` (per session) or \`$.store\` (persisted).
- **A file under \`mods/\` with no \`register\` export is not an error** — it is silently a non-mod. Forget the export and your panel simply never appears.

\`\`\`tsx
on("ui.close", (e) => (e?.id === "hello" ? { deny: "back to the list" } : undefined));
on("command.run", { command: "review" }, async () => {
  const { isFilled } = await $.prompt.fill({ text: "review this diff" });
  if (!isFilled) await $.prompt.submit({ text: "review this diff", asUser: true });
  return {};
});
\`\`\``,

  "skills/settings/COMMANDS.md": `# Custom Slash Commands

A custom command is a single Markdown file: its body is the prompt Wave sends when the command runs, and its frontmatter tunes that run. It is the lightweight sibling of a skill — no separate context and no tool of its own, just text (plus the arguments typed after the command) added to the conversation.

## Locations

| Scope | Path |
| :--- | :--- |
| User | \`~/.wave/commands/*.md\` (fallback \`~/.claude/commands/*.md\`) |
| Project | \`.wave/commands/*.md\` (fallback \`.claude/commands/*.md\`) |
| Plugin | \`commands/\` inside the plugin, invoked as \`pluginName:<command>\` |

Files are read one level deep (a subdirectory is not scanned) and the command name is the file name without \`.md\`. A project command wins over a user command with the same name.

## The Command File

\`\`\`markdown
---
description: Fix a GitHub issue end to end
model: gemini-3-flash
allowed-tools:
  - Bash(gh issue view*)
  - Read
---

Fix issue $1. Start by reading it with \`gh issue view $1\`, then …
\`\`\`

- \`description\`: (Optional) Shown in the slash-command menu and given to the model; without it the menu shows a generic line.
- \`model\`: (Optional) Run this command on a specific model.
- \`allowed-tools\`: (Optional) Rules in the same syntax as \`permissions.allow\`, registered for this invocation only so the command's own steps do not prompt.
- \`arguments\`: (Optional) Names for the positional arguments, in order — \`arguments: system target_stack\` or a YAML list. The body can then say \`$system\` / \`$target_stack\` instead of \`$1\` / \`$2\`.

## Arguments

- \`$ARGUMENTS\`: everything typed after the command, as one string.
- \`$1\`, \`$2\`, …: individual arguments; quotes group words that contain spaces.
- \`$system\`: the i-th argument, for the i-th name declared in \`arguments\`; an undeclared \`$name\` stays literal text, and a missing argument becomes an empty string.
- \`\\$system\` (a shell variable in the body, say): the backslash makes it literal instead of a placeholder.
- A body with no placeholder at all is not an error — the arguments are appended to the end of the prompt instead of being dropped.

## Plugin Commands

A command shipped by a plugin is namespaced (\`/my-plugin:review\`). \`\${WAVE_PLUGIN_ROOT}\` in its body and in its \`allowed-tools\` rules is substituted at load time; a rule that cannot be resolved is dropped with a warning rather than registered as a rule that can never match. A command that does not come from a plugin has no plugin root (and no skill directory of its own either), so a placeholder left in its body is reported to the user instead of being silently kept.
`,
  "skills/settings/SKILL.md": `---
name: settings
description: Use this when the user wants to view, update, or learn how to configure Wave — settings.json, hooks, env vars, permissions, MCP servers, memory, skills, subagents, slash commands, plugins, marketplaces, sandbox, telemetry, model / completion toggles, or the managed / organization-pushed config an enterprise admin pushes to its members.
---

# Wave Settings Skill

This skill helps you manage your Wave configuration and provides guidance on how to use \`settings.json\`.

## What is \`settings.json\`?

\`settings.json\` is the central configuration file for Wave. It allows you to customize hooks, environment variables, tool permissions, and more.

### Live Reload

Changes to \`settings.json\` take effect immediately without restarting Wave: hooks, \`env\`, permissions, the sandbox, model scalars, the auto-memory switches and the feature toggles are re-read when the file changes (a change landing mid-turn applies from the next turn).

Two kinds of keys are the exception and say so where they are documented: \`cleanupPeriodDays\` is read once at startup, and \`enabledPlugins\` / \`marketplaces\` are re-read by the plugin subsystem rather than by this watch.

Wave looks for \`settings.json\` in three scopes, with one server-managed layer on top:
1.  **Remote (managed)**: settings pushed by the organization from the server — a platform body plus, in SaaS, the enterprise's own body, merged server-side into one. Only the keys it declares win over local files; the settings page shows them locked, marked "managed by your organization". See [MANAGED.md](\${WAVE_SKILL_DIR}/MANAGED.md) for what may go in, how the two bodies merge, and why list-shaped keys are add-only.
2.  **User Scope**: Global settings for all projects. Located at \`~/.wave/settings.json\`.
3.  **Project Scope**: Settings specific to the current project. Located at \`.wave/settings.json\` in your project root.
4.  **Local Scope**: Local overrides for the current project (not committed to git). Located at \`.wave/settings.local.json\`.

## Common Settings

### 1. Hooks
Hooks allow you to automate tasks when certain events occur (e.g., \`PreToolUse\`, \`PostToolUse\`, \`SessionStart\`, \`SessionEnd\`).
For detailed hook configuration, see [HOOKS.md](\${WAVE_SKILL_DIR}/HOOKS.md).

### 2. Environment Variables
Set environment variables that will be available to all tools and hooks. Common \`WAVE_*\` variables include:
- \`WAVE_MODEL\`, \`WAVE_FAST_MODEL\`: Model selection
- \`WAVE_CONTEXT_WINDOW\`, \`WAVE_MAX_OUTPUT_TOKENS\`: Token limits
- \`WAVE_API_KEY\`, \`WAVE_BASE_URL\`: API configuration

For detailed configuration, see [ENV.md](\${WAVE_SKILL_DIR}/ENV.md).
\`\`\`json
{
  "env": {
    "NODE_ENV": "development",
    "API_KEY": "your-api-key"
  }
}
\`\`\`

### 3. Permissions
Manage tool permissions and define the "Safe Zone". Changes to permissions take effect immediately with live reload.
For detailed permission configuration and available permission modes, see [PERMISSIONS.md](\${WAVE_SKILL_DIR}/PERMISSIONS.md).
\`\`\`json
{
  "permissions": {
    "allow": ["Bash", "Read"],
    "ask": ["Artifact"],
    "deny": ["Write"],
    "defaultMode": "default",
    "additionalDirectories": ["/tmp/wave-exports"]
  }
}
\`\`\`

### 4. Model Configuration
Define which AI models Wave should use and set model-specific parameters like \`temperature\`, \`reasoning_effort\`, and \`thinking\`. You can also configure model selection, the context window and the output limit via environment variables in the \`env\` field.
For detailed model configuration, see [MODELS.md](\${WAVE_SKILL_DIR}/MODELS.md).
\`\`\`json
{
  "models": {
    "claude-3-7-sonnet-20250219": {
      "options": {
        "thinking": {
          "type": "enabled",
          "budget_tokens": 1024
        }
      }
    },
    "o3-mini": {
      "options": {
        "reasoning_effort": "high"
      }
    }
  }
}
\`\`\`

### 5. Model Context Protocol (MCP)
Connect to external servers to provide additional tools and context.
For detailed MCP configuration, see [MCP.md](\${WAVE_SKILL_DIR}/MCP.md).

### 6. Memory
Provide context-specific instructions and knowledge to the agent through user memory, project memory, memory rules, and auto-memory.
For detailed memory configuration, see [MEMORY.md](\${WAVE_SKILL_DIR}/MEMORY.md).

### 7. Skills
Extend Wave's functionality by creating custom skills.
For detailed guidance on creating skills, see [SKILLS.md](\${WAVE_SKILL_DIR}/SKILLS.md).

### 8. Custom Slash Commands
A Markdown file whose body becomes the prompt of a slash command, optionally with \`$ARGUMENTS\` / \`$1\` / \`$name\` placeholders and an \`allowed-tools\` list for that run.
For detailed guidance, see [COMMANDS.md](\${WAVE_SKILL_DIR}/COMMANDS.md).

### 9. Subagents
Delegate tasks to specialized AI personalities.
For detailed guidance on creating subagents, see [SUBAGENTS.md](\${WAVE_SKILL_DIR}/SUBAGENTS.md).

### 10. Plugins

Plugins bundle skills, hooks, MCP servers, LSP servers, commands, subagents and workflows into a reusable package. You can install plugins locally or from a marketplace. A plugin can also carry \`mods/\` — TypeScript modules that draw their own UI and answer session events.
For detailed guidance on creating plugins and marketplaces, see [PLUGINS.md](\${WAVE_SKILL_DIR}/PLUGINS.md).
To write a mod — the \`$\` surface, the event set, element types and limits — see [MODS.md](\${WAVE_SKILL_DIR}/MODS.md).

### 11. Feature Toggles
- \`enableArtifact\`: Enable the Artifact tools — \`Artifact\` (publish local \`.html\`/\`.md\` files as shareable, default-private web pages; read/list them; manage their assets) and \`ArtifactComments\` (read and answer the review comments people leave on a published page; deferred, so it reaches the model through the on-demand pool rather than the flat tool list) — and makes WebFetch read artifact URLs through its own channel. Defaults to \`true\` for a signed-in account and \`false\` when nobody is signed in (every Artifact request carries the SSO token); set \`true\` to register the tools even without an account, or \`false\` to turn them off. Toggling it hot-reloads the tool registry, and signing in/out re-evaluates it too.
- \`enableWebSearch\`: Whether the \`WebSearch\` tool is registered. Default \`false\` — private deployments ship without web search and they are the many, so the opt-in side is the default; set \`true\` to turn it on for a workspace (or a whole deployment, from the server). A managed value wins over local files, and a deployment whose search endpoint answers \`404\` keeps the tool hidden even when this is \`true\`.
- \`enableRepl\`: Whether the REPL tool is registered — one long-lived JavaScript context the model uses to orchestrate the tools that are not declared directly to it. Default \`true\`; setting \`false\` declares the pooled tools flat again (the old key \`enableExec\` is still accepted, locally and from the server). The user-facing name of this tool is **REPL**; 「Code Mode」 is only the concept name that the settings row pairs with it; the tool name itself, permission rules and \`--tools\` keep using \`REPL\`. There is no settings-page switch for it.
- \`enableReplCoreTools\`: Whether \`Read\` / \`Glob\` / \`Grep\` / \`Bash\` / \`PowerShell\` / \`Write\` / \`Edit\` are pooled into REPL (the Code Mode tool) too, instead of being declared directly to the model. Default \`true\`; it has no effect when \`enableRepl\` is \`false\`. This is the one switch the settings page exposes, under the title 「核心工具收进 REPL（Code Mode）」 — so when someone asks how to turn it on without editing files, that page is the answer.
- \`enableKnowledgeBase\`: Whether the three enterprise knowledge-base tools (\`kb_search\` / \`kb_get_doc\` / \`kb_suggest\`) are registered. Default \`false\` — they widen what every conversation can pull into context. A managed value wins over local files.
- \`env.WAVE_ENABLE_TASK_TOOLS\`: The four task-list tools (\`TaskCreate\` / \`TaskGet\` / \`TaskUpdate\` / \`TaskList\`) are **not** registered by default — the definitions, their on-demand discovery and the task reminder cost context every turn. Set \`"1"\` (or \`"true"\`) in the \`env\` block to bring them back; \`"0"\`/\`"false"\` reads the same as unset. An \`env\` value wins over the process environment, and toggling it hot-reloads the tool registry. Disabling them also removes the "use the task tools" system-prompt line and the task reminder. \`TaskStop\`, the \`/tasks\` background-task panel and any tasks already on disk are unaffected.
- \`enableRemoteControl\`: Whether this machine may serve its sessions to a paired phone over the relay (default \`true\`). Serving still needs an explicit \`wave remote-control on\` or GUI action, so exposure stays opt-in.
- \`completionEnabled\` / \`completionModel\`: Inline code completion on/off (default on) and the model it uses (defaults to the fast model). Escape hatch: \`env.WAVE_COMPLETION_MODEL\`.
- \`nextEditEnabled\`: Next-edit suggestion (default \`false\` — it rewrites code you already wrote, so it is opt-in).
- \`leanPrompt\`: Send the condensed prompt set (default \`true\`). Text only — the tool set, parameter schemas and permission decisions are unchanged; set \`false\` to send the full prompt and full tool descriptions.
- \`viewMode\`: Which shape the transcript opens in. \`"focus"\` (the default) keeps every assistant paragraph on screen and folds the process between them into one line each; \`"verbose"\` shows the full transcript. Unset follows \`"focus"\`, and any value other than those two — including the retired spelling \`"default"\` — reads as unset. The settings page exposes it as the 「聚焦视图」 switch on every end (on out of the box; turning it off writes \`"verbose"\`). This key is the \`persistent default only\` — \`/focus [on|off]\` switches the current session on top of it and writes nothing.
- \`prefersReducedMotion\`: Set \`true\` to stop the CLI's status-row motion (default \`false\`). The \`✻\` keeps still instead of cycling through its frames, and the live activity line (\`● Bash\`) loses the highlight that sweeps across it — the mark instead blinks a solid \`●\` on a two-second cycle. It only affects the terminal: the webview follows the operating system's "reduce motion" setting through CSS and ignores this key. Same key name as Claude Code's setting.
- \`cleanupPeriodDays\`: Retention in days for **both** session transcripts and stale temporary worktrees (default \`30\`; \`0\` disables cleanup). Read once per process at startup, so it is the one key here that live reload does not revisit. Auto-memory directories are never deleted, and if the settings file has validation errors while this key is set, cleanup is skipped entirely rather than guessed from a half-read config. On the worktree side only the throwaway ones wave creates for a subagent's \`isolation: worktree\` are eligible (name prefix \`sa-\`, which user-chosen names may not use) — a worktree you asked for by name, or one with uncommitted/unpushed work, is never touched.
- \`nonDeferrableBuiltins\`: Built-in tool names that must stay declared instead of being loaded on demand (the "do not defer" override).

\`\`\`json
{
  "enableArtifact": true,
  "enableWebSearch": false,
  "enableKnowledgeBase": false,
  "completionEnabled": true,
  "leanPrompt": true
}
\`\`\`

### 12. Bash Sandbox

The top-level \`sandbox\` key runs Bash commands inside an OS-level sandbox (filesystem + network). Off by default; on macOS / Linux only. See [SANDBOX.md](\${WAVE_SKILL_DIR}/SANDBOX.md).

### 13. Telemetry

\`DISABLE_TELEMETRY\` stops every reporting pipeline; \`OTEL_EXPORTER_OTLP_*\` points Wave at your own collector; the top-level \`otelHeadersHelper\` supplies a rotating credential. See the Telemetry section of [ENV.md](\${WAVE_SKILL_DIR}/ENV.md).

### 14. Managed Configuration (organization-pushed)

Settings an enterprise admin maintains in the enterprise console: the keys that may go in, how the platform body and the enterprise body merge, why \`permissions\` / \`hooks\` are add-only once pushed, and how to produce a body a human can paste into the console. See [MANAGED.md](\${WAVE_SKILL_DIR}/MANAGED.md).

### 15. Other Settings
- \`language\`: Preferred language for agent communication, injected verbatim into the system prompt. The settings page offers \`zh-CN\` / \`en-US\`; the default is \`zh-CN\`.
- \`model\` / \`fastModel\` / \`completionModel\`: Model scalars, each winning over its \`WAVE_*\` environment variable.
- \`autoMemoryEnabled\`: Enable or disable auto-memory (default: \`true\`).
- \`autoMemoryFrequency\`: Frequency of auto-memory extraction turns (default: \`1\`).
- \`enabledPlugins\` / \`marketplaces\`: Which installed plugins load, and which marketplace repositories are registered. See [PLUGINS.md](\${WAVE_SKILL_DIR}/PLUGINS.md).
- \`worktree.baseRef\`: Base ref for new worktrees. \`"fresh"\` (default) creates a new branch from \`origin/<default branch>\`; \`"head"\` branches from the current local HEAD, skipping origin resolution and network fetch. Use \`"head"\` when working from un-pushed local branches.

## How to use this skill

You can ask me to:
- "Show my current settings"
- "Update my project settings to enable auto-memory"
- "How do I configure a post-commit hook?"
- "What are the available permission modes?"
- "Update my permission mode to acceptEdits"
- "How do I extend the Safe Zone for permissions?"
- "How do I create a custom skill?"
- "How do I define a new subagent?"
- "How do I create a custom slash command?"
- "How do I set the context window (or max input tokens)?"
- "How do I change the model?"
- "How do I create a Wave plugin?"
- "How do I make a plugin draw its own panel?"
- "How do I set up a plugin marketplace?"
- "How do I install a plugin from a marketplace?"
- "How do I sandbox Bash commands?"
- "How do I turn off telemetry?"
- "How do I enable inline completion?"
- "How do I push a config to everyone in my enterprise?"
- "How do I write a managed config for the console?"

I will guide you through the process and ensure your configuration is valid.
`,
  "skills/settings/SKILLS.md": `# Creating and Managing Wave Skills

Skills are discoverable capabilities that extend Wave's functionality. They allow you to package instructions, tools, and scripts into reusable modules.

## Skill Structure

A skill is a directory containing a \`SKILL.md\` file.

\`\`\`text
my-skill/
├── SKILL.md          # Main skill definition (required)
├── reference.md      # Supporting documentation (optional)
├── scripts/          # Custom scripts (optional)
└── templates/        # Code templates (optional)
\`\`\`

## The \`SKILL.md\` File

The \`SKILL.md\` file uses YAML frontmatter for configuration and Markdown for instructions. When \`context: fork\` is used, the Markdown body is passed as the initial prompt to the subagent.

\`\`\`markdown
---
name: my-skill
description: A brief description of what the skill does.
---

# My Skill Instructions

When this skill is invoked, follow these steps:
1. Use the \`Read\` tool to examine the project structure.
2. Use the \`Bash\` tool to run \`npm test\`.
\`\`\`

By default, new skills only include \`name\` and \`description\`. Only add \`context: fork\` or \`allowed-tools\` when the user explicitly asks for them.

### YAML Frontmatter Fields

- \`name\`: (Required) Unique identifier (lowercase, numbers, hyphens).
- \`description\`: (Required) Explains when the AI should use this skill.
- \`allowed-tools\`: (Optional) List of tools the skill can use, written in the same rule syntax as \`permissions.allow\` — e.g. \`Bash(git diff*)\`, \`Read\`. The rules are registered as temporary rules when the skill runs, and any command the skill injects with the \`!\` syntax must be covered by them or by wave's built-in defaults, or the skill is refused before it runs. \`\${WAVE_SKILL_DIR}\` and \`\${WAVE_PLUGIN_ROOT}\` are substituted inside a rule before it is registered — \`Bash(node \${WAVE_SKILL_DIR}/tool.mjs*)\` is the intended way to let a skill run its own script without a prompt. An unresolvable placeholder (e.g. \`\${WAVE_PLUGIN_ROOT}\` in a non-plugin skill) makes the rule drop with a visible warning rather than register a rule that can never match. Note that \`Bash(git diff:*)\` (Claude Code's older form) is **not** a valid rule: \`*\` is a wildcard, so a colon is matched literally.
- \`disallowed-tools\`: (Optional) The mirror of \`allowed-tools\`: rules for tools the skill must **not** use, in the same rule syntax and parsed the same way (YAML list or comma-separated string, \`\${WAVE_SKILL_DIR}\` / \`\${WAVE_PLUGIN_ROOT}\` substituted, unresolvable rules dropped with a warning). They are registered as deny rules for the invocation only and cleared with the turn, so a forked subagent inherits them too. Deny is checked before every allow rule, so a tool named in **both** lists is denied. The camel-case spelling \`disallowedTools\` is the same field (the kebab one wins when both are written).
- \`hooks\`: (Optional) Hooks this skill contributes, in exactly the same shape as the \`hooks\` field of \`settings.json\` (event → \`[{ matcher, hooks: [{ type: "command", command }] }]\`). They are registered when the skill is invoked — by the model or from the slash menu — and stay active for the **rest of the session**, not just that turn. Invoking the same skill again replaces its registration instead of piling up a second copy; a new session starts without them. \`\${WAVE_SKILL_DIR}\` and \`\${WAVE_PLUGIN_ROOT}\` are substituted in \`command\` before registration, exactly as in \`allowed-tools\`, and an entry that cannot be parsed is dropped with a warning while the skill itself still runs. Use \`once: true\` on a hook that must fire only the first time. A hook that fails is reported to the user with a \`[skill:<name>]\` prefix so the source is clear; the error text the model sees keeps Claude Code's wording. A skill may register at most 1024 hooks and 16384 characters of matchers in one session; over that limit **none** of them register and its \`allowed-tools\` are not applied either — a skill that meant to police its own steps must not silently run unpoliced.
- \`aliases\`: (Optional) Extra \`/\` names for the skill, e.g. \`aliases: [rc]\` — a YAML list or a comma-separated string. Each must be a valid skill name (lowercase letters, numbers, hyphens, at most 64 characters); an invalid entry is ignored with a warning and the skill keeps its other names. An alias runs exactly the same skill as its own name and adds **no** row to the \`/\` menu; a name already taken by another command is left alone, and a skill with \`user-invocable: false\` gets no aliases. The AI still invokes the skill by its \`name\`.
- \`context: fork\`: (Optional) Run the skill in a separate subagent.
- \`agent\`: (Optional) Specify the subagent type (default: \`general-purpose\`).
- \`disable-model-invocation\`: (Optional, default: \`false\`) Set to \`true\` to hide the skill from the AI's available skills list. The skill can still be invoked by users via slash commands.
- \`user-invocable\`: (Optional, default: \`true\`) Set to \`false\` to hide the skill from the \`/\` slash command menu. The AI can still invoke it unless \`disable-model-invocation\` is also set.
- \`model\`: (Optional) Override the AI model used for skill execution (e.g., \`"gpt-4o"\`, \`"o3-mini"\`).

## Skill Locations

Wave looks for skills in multiple locations, with later sources overriding earlier ones for same-named skills:

1.  **User Skills**: \`~/.agents/skills/\` → \`~/.claude/skills/\` → \`~/.wave/skills/\` (Available in all projects)
2.  **Project Skills**: \`.agents/skills/\` → \`.claude/skills/\` → \`.wave/skills/\` (Specific to the current project)

The \`.agents/skills\` directory is the cross-tool standard adopted by Codex, Cursor, Cline, Gemini CLI, GitHub Copilot, and OpenCode, so a single skill directory can be shared across all your AI tools.

Project skills take precedence over user skills with the same name. Within each level, \`.wave\` overrides \`.claude\`, which overrides \`.agents\`.

## Invoking Skills

- **AI-Invoked**: The agent automatically discovers and uses skills based on their \`description\`.
- **User-Invoked**: Use slash commands in the CLI (e.g., \`/my-skill\`).

## Bash Command Substitution

You can embed shell commands in skill content using two syntaxes. Commands are executed and their output is inserted inline when the skill is invoked.

### Inline Syntax

Use \`!\`command\`\` for single-line commands:

\`\`\`markdown
Current git status: !\`git status --short\`
\`\`\`

### Block Syntax

Use \` \`\`\`! \` code blocks for multi-line commands:

\`\`\`markdown
\`\`\`!
git log --oneline -10
\`\`\`
\`\`\`

Blocks are processed before inline commands, with results replaced in order of appearance.

### Output Limits

- Output is capped at **30,000 UTF-8 bytes** per command (about 30,000 characters of English, 10,000 of Chinese); the rest is persisted to a file.
- When truncated, a 2,048-character preview is shown along with a temp file path containing the full output.

### Safe Replacement

Shell output containing special strings like \`$$\`, \`$&\`, \`$'\` is replaced safely without corruption.

### Empty Commands

Empty or whitespace-only commands are silently skipped.

## Best Practices

- **Clear Descriptions**: Write descriptions that help the AI understand exactly when the skill is relevant.
- **Modular Design**: Keep skills focused on a single task or capability.
- **Use \`\${WAVE_SKILL_DIR}\`**: Use this placeholder to reference files within the skill directory — in the body, and in \`allowed-tools\` rules for the skill's own scripts.
- **Bash Commands**: Use \`!\`command\`\` for inline output or \` \`\`\`! \` blocks for multi-line commands. Keep outputs concise.
`,
  "skills/settings/SUBAGENTS.md": `# Creating and Managing Wave Subagents

Subagents are specialized AI personalities that Wave can delegate tasks to. They have their own context windows, expertise areas, and tool configurations.

## Subagent Structure

A subagent is defined by a Markdown file with YAML frontmatter.

\`\`\`text
.wave/agents/
└── my-subagent.md    # Subagent definition
\`\`\`

## The \`subagent.md\` File

The \`subagent.md\` file uses YAML frontmatter for configuration and Markdown for the system prompt. The Markdown content (excluding frontmatter) is passed directly as the system prompt to the subagent. Avoid using top-level Markdown headers (like \`# My Subagent\`) unless you want them to be part of the system prompt.

\`\`\`markdown
---
name: my-subagent
description: A specialized subagent for a specific task.
tools:
  - Bash
  - Read
model: gemini-3-flash
---

You are a specialized subagent for a specific task. Your goal is to:
1. Use the \`Read\` tool to examine the project structure.
2. Use the \`Bash\` tool to run \`npm test\`.
\`\`\`

### YAML Frontmatter Fields

- \`name\`: (Required) Unique identifier.
- \`description\`: (Required) Explains the subagent's expertise and when to use it.
- \`tools\`: (Optional) List of tools the subagent can use.
- \`disallowedTools\`: (Optional) Tools the subagent must **not** see. When \`tools\` is also set, the subagent gets \`tools\` minus \`disallowedTools\`; a name in both lists is unavailable. This is the blacklist form the built-in \`Explore\` and \`Plan\` agents use, so they keep every other tool (WebFetch, Skill, …) without listing them.
- \`model\`: (Optional) Overrides the default model for this subagent. The special values \`fastModel\` and \`visionModel\` resolve to the \`WAVE_FAST_MODEL\` / \`WAVE_VISION_MODEL\` env vars respectively, and \`inherit\` runs on the main conversation's model. The built-in subagent declaring \`model: visionModel\` (the built-in \`vision\` agent) is available only when \`WAVE_VISION_MODEL\` is set **and** the main model declares \`capabilities.vision: false\`; a user-defined subagent with \`model: visionModel\` is your explicit choice and stays registered either way, with the value simply resolving to the configured vision model.
- \`omitAgentsMd\`: (Optional, default: \`false\`) Set to \`true\` to start the subagent without the project's \`AGENTS.md\` (and its \`CLAUDE.md\` fallback), the user-level memory and \`.wave/rules\` unconditional rules. Claude Code's spelling \`omitClaudeMd\` is accepted as an alias. The built-in \`Explore\` and \`Plan\` agents use it.
- \`isolation\`: (Optional) Set to \`worktree\` to run every invocation of this subagent in its own temporary git worktree inside \`.wave/worktrees/\`, so parallel subagents do not touch the same checkout. These worktrees are named \`sa-<adjective>-<noun>-<digits>\` (the \`sa-\` prefix is reserved — user-chosen worktree names cannot use it). A worktree with changes is kept after the run and its path, branch and change counts are reported; a clean one is removed, and one orphaned by a crash is swept at startup once it is older than \`cleanupPeriodDays\`. The \`Agent\` tool's \`isolation: "worktree"\` parameter applies the same isolation to a single call.

## Subagent Locations

Wave looks for subagents in three locations:

1.  **User Subagents**: \`~/.wave/agents/\` (Available in all projects)
2.  **Project Subagents**: \`.wave/agents/\` (Specific to the current project)
3.  **Plugin Agents**: \`agents/\` within an installed plugin directory (Scoped to the plugin)

Project subagents take precedence over user subagents with the same name. Plugin agents are namespaced with the plugin name (e.g., \`pluginName:agentName\`) to avoid collisions.

## Plugin Agents

Plugins can define their own subagents in an \`agents/\` directory within the plugin. These agents can reference their parent plugin's directory using the \`\${WAVE_PLUGIN_ROOT}\` template variable, which is substituted at load time.

For example, a plugin at \`/path/to/my-plugin/\` with \`agents/researcher.md\`:

\`\`\`markdown
---
name: researcher
description: A research agent that uses the plugin's knowledge base
tools: ["Read", "Glob"]
---

You are a research assistant. Access plugin resources at \${WAVE_PLUGIN_ROOT}/data.
\`\`\`

After loading, \`\${WAVE_PLUGIN_ROOT}\` is replaced with \`/path/to/my-plugin/\`, and the agent is registered as \`my-plugin:researcher\`.

## Delegating to Subagents

- **Automatic Delegation**: Wave automatically recognizes when a task matches a subagent's expertise and delegates to it.
- **Explicit Delegation**: You can explicitly request a specific subagent for a task.

## Best Practices

- **Focused Expertise**: Define subagents with clear, specific roles (e.g., "Testing Expert", "Refactoring Specialist").
- **Detailed System Prompts**: Provide clear instructions and guidelines in the system prompt to ensure consistent behavior.
- **Tool Selection**: Only provide the tools that are necessary for the subagent's role.
`,
  "skills/settings/MANAGED.md": `# Managed (Organization-Pushed) Configuration

A session's configuration is not only what the files say. A **managed layer** is pushed from the server and merged on top of every local scope; this page covers what may go in it, how it merges, and what a member cannot undo from \`settings.json\`.

## Two sources, one body

- **Platform (global)** — maintained by whoever operates the deployment; every enterprise receives it.
- **Enterprise layer** — in SaaS deployments, maintained by the enterprise admin in the enterprise console (「配置下发」), and reaching only that enterprise's members. A private deployment has no second layer: its console page edits the platform body itself.

The client never sees two layers: the server merges them and the session receives **one body**, so every rule below applies to the result, not to a layer.

## What can be pushed

Every key \`settings.json\` accepts, in the same shape: \`env\`, \`models\`, \`permissions\`, \`hooks\`, \`enabledPlugins\` (booleans, exactly like a member's own file), \`marketplaces\`, the feature toggles (\`enableArtifact\`, \`enableWebSearch\`, \`enableRepl\`, …), \`model\` / \`fastModel\`, \`language\`, \`sandbox\`, \`otelHeadersHelper\` — plus one key **only the managed layer has**: \`pluginInstallPreferences\` (installation policy, four tiers — see the plugin section below).

Two things the layer does not give you:

- **Models are still filtered by the operator's catalog.** A model that is disabled, or outside the enterprise's visibility scope, is dropped before delivery; a model with an alias arrives under that alias, and \`model\` / \`env.WAVE_MODEL\` are rewritten with it. A body cannot widen what an enterprise is allowed to bill.
- **Unknown keys are stored and ignored.** The console validates "valid JSON, top-level object" and nothing else, so a typo saves fine and silently does nothing.

## How the layers merge

The same rules as "managed vs. your own file":

| Key shape | Result |
| :--- | :--- |
| scalars (\`model\`, \`language\`, toggles) | enterprise overwrites platform; the managed layer overwrites every local scope |
| maps (\`env\`, \`marketplaces\`) | merged per key, the higher layer wins a collision |
| \`enabledPlugins\` | merged per key like any other map — **booleans**, the same shape a member's file uses |
| \`pluginInstallPreferences\` (managed only) | merged per key; four-tier values, see the plugin section below |
| lists (\`permissions.allow\` / \`deny\` / \`ask\` / \`additionalDirectories\`, \`hooks\` per event) | **concatenated and deduplicated** — never replaced |

## What a member cannot do locally

- A managed scalar cannot be overridden from \`settings.json\`. The settings page shows it locked, marked "managed by your organization".
- A managed plugin cannot be uninstalled — it would come back on the next sign-in. Its **switch** is pinned by whichever channel names it: a plain \`enabledPlugins\` entry (the old shape) pins it to that value (greyed out, exactly as before), and \`"required"\` pins it on. Only \`"auto_install"\` leaves the switch to the member.
- A managed list entry cannot be removed locally — lists concatenate. **The same holds one level up**: an enterprise admin who rewrites \`permissions.deny\` cannot delete an entry the platform pushed; the result is both lists joined. Managed lists are add-only in both directions, so never promise a user that an entry can be taken out.
- The project scope can never set \`otelHeadersHelper\` — only the user file and the managed layer may name a command that runs on this machine.

## Plugin push: two channels

\`enabledPlugins\` stays a **boolean map in the managed layer too** — same key, same values as a member's own file, so a body written for an older client, a cached body, or a snippet copied from a local \`settings.json\` all keep working:

- \`"x@mkt": true\` — the organization pins the switch on (auto-installed and enabled; a member's \`false\` loses, and the row's button is greyed out);
- \`"x@mkt": false\` — the organization pins it off (it does not load).

Installation **policy** — who may install it, who may turn it off, whether it shows up at all — is a separate, managed-only key, \`pluginInstallPreferences\`. Same key shape \`<plugin>@<marketplace>\`, four-tier values:

| Value | Auto-installed | Member can turn it off | Member can uninstall |
| :--- | :--- | :--- | :--- |
| \`"required"\` | yes | **no** — the button is greyed out with "managed by your organization" | no |
| \`"auto_install"\` | yes | **yes** — for "the company installed it, I don't want it" | no |
| \`"available"\` | no | yes | yes — it is only marked as offered, not pushed |
| \`"not_available"\` | no | — | — — it does not load and does not appear in the marketplace list |

Rules an admin should know before choosing:

- **\`"auto_install"\` is the normal choice** for "everyone should have this". It arrives installed and enabled, and a member who turns it off stays off (the local file wins over that default).
- **\`"required"\` is the only value that pins the switch.** Use it for a plugin the organization is accountable for (audit, security). A member sees the row, sees the greyed button, and cannot override it.
- **A managed plugin is never uninstallable** (named in either channel): it would come back on the next sign-in. \`"auto_install"\` is exactly the "turn it off but keep my books straight" path — a plain \`enabledPlugins\` entry cannot be used for that, it pins the switch.
- **A boolean entry pins the switch; only a policy can leave it free.** \`enabledPlugins\` keeps the meaning it always had — \`"x@mkt": true\` = on and not switchable, \`"x@mkt": false\` = off and not switchable. To hand the switch to the member, write \`"auto_install"\` in \`pluginInstallPreferences\` and drop the boolean entry.
- **Never put the four-tier strings into \`enabledPlugins\`.** A client older than this key validates that map as booleans and would discard the **whole** managed body (\`env\`, \`models\`, \`permissions\`, hooks and all) — put the policy in \`pluginInstallPreferences\`, which older clients simply ignore.
- **A value this session does not recognise is dropped with a warning** (a non-boolean in \`enabledPlugins\` likewise) and the rest of the managed body still applies — one typo no longer discards \`env\` / \`models\`.

## Writing a body for the console

A session has no write access to the managed layer. What you can do is produce the JSON for a human to paste into the enterprise console:

1. Look the keys up first — [ENV.md](\${WAVE_SKILL_DIR}/ENV.md), [PERMISSIONS.md](\${WAVE_SKILL_DIR}/PERMISSIONS.md), [HOOKS.md](\${WAVE_SKILL_DIR}/HOOKS.md), [MODELS.md](\${WAVE_SKILL_DIR}/MODELS.md), [PLUGINS.md](\${WAVE_SKILL_DIR}/PLUGINS.md). Never guess a key name.
2. Output one top-level JSON object, in the shape \`settings.json\` uses.
3. For each key, say whether a member's own \`settings.json\` can override it (the table above).
4. Say when it lands: within the polling window (up to an hour), or immediately on the member's next sign-in / restart.

\`\`\`json
{
  "model": "gemini-3-flash",
  "env": { "WAVE_FAST_MODEL": "gemini-2.5-flash" },
  "permissions": { "deny": ["WebFetch"] },
  "enabledPlugins": { "code-review@internal": true },
  "pluginInstallPreferences": { "code-review@internal": "auto_install" }
}
\`\`\`

## Failure and staleness

- Endpoint unreachable: the cached copy is used; with no cache the session runs on local settings alone — a broken endpoint never blocks startup.
- Nothing configured (no platform body and no enterprise body): the cache is cleared and local settings apply.
- Signing out clears the layer; signing back in re-fetches it.

## Things not to tell a user

- Not "change it in your \`settings.json\`" — for a managed scalar that is false.
- Not "you can drop the platform's deny rule" — managed lists are add-only.
- Not "it takes effect right away" — the poll is up to an hour unless they sign in again.
`,
};
