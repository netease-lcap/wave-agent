/**
 * Model Context Protocol types
 * Dependencies: None
 */

export interface McpServerConfig {
  type?: "stdio" | "sse" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /**
   * Server-level opt-out from the turn's 5 s connection deadline
   * (spec ecosystem/mcp.md「连接 MCP 服务器的时机与超时」场景 4): the dial starts at
   * creation like every other server's, but a turn waits for *this* server to
   * connect or fail before it builds its tools, however long that takes.
   *
   * Not the same thing as the tool-level `_meta["anthropic/alwaysLoad"]` below:
   * that one is a server asking for one of its *tools* to be declared flat
   * instead of loaded on demand through the REPL pool — a question of how a tool
   * is announced, answered after the connection exists. This one is about
   * whether the connection exists by the time the turn starts.
   */
  alwaysLoad?: boolean;
  /**
   * The user turned this server off from the `/mcp` panel
   * (spec ecosystem/mcp.md「MCP 服务器的启用与禁用」).
   *
   * Lives in the config file rather than in memory because it is a decision
   * about the project, not about this session: a disabled server is never
   * dialed, so it spawns no process and contributes no tools, prompts or
   * resources to any later session either. Deleting the key (what 「启用」
   * does) is the same as never having disabled it, so a config written by
   * hand keeps working.
   */
  disabled?: boolean;
  /** Internal: plugin directory path when the server is registered by a plugin */
  pluginRoot?: string;
  /**
   * OAuth client options for a remote (`http` / `sse`) server
   * (spec ecosystem/mcp.md「远程 MCP 服务器的 OAuth 授权」).
   *
   * Everything here is optional: with nothing configured Wave registers itself
   * dynamically (RFC 7591) the first time the server answers 401 and keeps the
   * result next to the tokens. These keys exist for the two cases dynamic
   * registration cannot cover — an authorization server that does not allow it
   * (pre-registered client id) and one that wants a URL-based client id
   * (SEP-991) or a pinned callback port.
   */
  oauth?: McpOAuthClientConfig;
}

/** Per-server OAuth client settings (see `McpServerConfig.oauth`). */
export interface McpOAuthClientConfig {
  /** Pre-registered client id; skips dynamic registration. */
  clientId?: string;
  /** Secret for a confidential client (rare for a CLI / native app). */
  clientSecret?: string;
  /**
   * SEP-991 URL-based client id: an HTTPS metadata document the authorization
   * server fetches instead of registering us. Only used when the server
   * advertises support for it.
   */
  clientMetadataUrl?: string;
  /** Space-separated scopes to request when the server suggests none. */
  scopes?: string;
  /** Pin the loopback callback port (for a pre-registered redirect URI). */
  callbackPort?: number;
}

export interface McpConfig {
  mcpServers: Record<string, McpServerConfig>;
}

export interface McpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  /**
   * The schema the server declared for its *output*, raw as listed. Not passed
   * through `cleanSchema` like `inputSchema`: that cleaning exists because the
   * input schema travels inside a request, and this one is only ever rendered as
   * a return type. Absent for most servers today, and degenerate
   * (`{ type: "object" }`) when present.
   */
  outputSchema?: Record<string, unknown>;
  /**
   * The tool's `_meta` as the server listed it, passed through untouched. The only
   * key read from it today is `anthropic/alwaysLoad` — a server asking for this tool
   * to be declared flat instead of loaded on demand (see `utils/mcpUtils.ts`).
   *
   * Carried raw rather than picked apart at the connection site: which keys matter is
   * a question for the code that reads them, and this field's job is only to survive
   * the trip from `tools/list`.
   */
  _meta?: Record<string, unknown>;
}

/**
 * What one MCP tool call produced. Two audiences, two fields:
 *
 * - `content` is the display text the flat path hands the model — a placeholder
 *   when the tool said nothing (`No content`) or returned only images.
 * - `output` is what a sandbox `await` resolves to: the server's
 *   `structuredContent` when it returned one, otherwise its text, otherwise
 *   `null`. A signature renders its return type from this same rule, so a
 *   signature can never promise a shape the sandbox does not deliver.
 */
export interface McpToolCallResult {
  success: boolean;
  content: string;
  /**
   * The tool's structured result: the server's `content` blocks as it returned
   * them (Claude Code's MCP Output — see `mcpManager.executeToolOnConnection`).
   *
   * It exists for the two audiences `output` cannot serve: the PostToolUse
   * hook's `tool_response` (which must be the tool's own data, not a text
   * rendering) and a REPL script that wants the blocks. It never reaches the
   * transcript: MCP tools have no entry in `tools/resultData/`, so the block
   * still stores `result` text.
   */
  data?: unknown;
  output: unknown;
  serverName?: string;
  images?: Array<{ data: string; mediaType?: string }>;
}

export interface McpServerStatus {
  name: string;
  /**
   * The config exactly as declared, `${VAR}` placeholders intact. `config` is
   * the same config resolved against the session env snapshot, twice — at
   * registration and again at dial time (a plugin is loaded before
   * settings.json `env` reaches the snapshot).
   *
   * Which copy a panel draws depends on the field. `command` / `args` / `env` /
   * `headers` come from here: they can carry credentials, and the declaration is
   * what the user edits. The `url` a panel prints is `config.url` — the address
   * the dial actually uses, because a template there reads as a broken config
   * (spec ecosystem/mcp.md「`${VAR}` 的展开时机」②). Logs keep the declaration.
   */
  rawConfig?: McpServerConfig;
  config: McpServerConfig;
  /**
   * `${VAR}` names the last resolution could not fill — unset in the session
   * env and written without a `:-default`. Their placeholders stay verbatim in
   * `config` (see `expandEnvVars`), so a panel that shows an address still
   * reading `${VAR}` must also say why, or the user reads it as a broken
   * config (spec ecosystem/mcp.md「`${VAR}` 的展开时机」).
   *
   * Collected by the host while it resolves, and shipped with the server for
   * that reason: a display that recomputed the expansion could put a different
   * answer on screen than the one the dial used.
   */
  missingEnvVars?: string[];
  /**
   * The URL as declared, `${VAR}` intact. No longer what a panel prints (that is
   * `config.url`); it stays as the OAuth endpoint's fallback for a server whose
   * resolved config has no URL left.
   */
  originalUrl?: string;
  /** Config source: user (~/.wave/mcp.json), project (<workdir>/.mcp.json),
   *  or plugin (registered from a plugin manifest) */
  scope?: "user" | "project" | "plugin";
  status:
    | "disconnected"
    | "connected"
    | "connecting"
    | "reconnecting"
    | "error";
  /**
   * `config.disabled` as the last config read saw it.
   *
   * Kept beside `status` for the same reason `auth` is: "switched off by the
   * user" and "not connected" are different answers to "why is this server not
   * running", and every panel has to be able to tell them apart without
   * re-reading the config file. A disabled server keeps status
   * `disconnected` — nothing is broken, and the reconnect/backoff machinery
   * has no state to move.
   */
  disabled?: boolean;
  tools?: McpTool[];
  toolCount?: number;
  capabilities?: string[];
  /**
   * Usage notes the server described about itself during `initialize`
   * (`instructions`): rate limits, preconditions, how the server is meant to be
   * used. Server-level prose, announced once in the conversation instead of the
   * system prompt — see `utils/mcpInstructions.ts` for why, and for the per-server
   * cap — and already truncated by the time it lands here.
   * Retained across a reconnecting server (like `tools`) and cleared once the
   * server is gone, so a dropped server cannot keep talking to the model.
   */
  instructions?: string;
  lastConnected?: number;
  /**
   * Tool snapshot from this server's last successful connection, read from the
   * machine-local display cache (`~/.wave/mcp-tools-cache.json`). A conversation
   * that has not finished connecting (or whose dial the turn did not wait for)
   * has no tool list yet, but the panel still has to say what the server brings.
   *
   * Display only — never a source of tool declarations or calls (spec
   * ecosystem/mcp.md 场景 20), which is why only name/description are carried.
   * Absent when the config changed since the snapshot (the old tools are no
   * longer trustworthy) or when the server never connected on this machine.
   */
  toolsFromCache?: Array<{ name: string; description?: string }>;
  /** When `toolsFromCache` was captured (ms since epoch). */
  toolsCachedAt?: number;
  /**
   * Present when the dial was refused for lack of credentials, so the panel can
   * offer the one action that helps (spec ecosystem/mcp.md 场景 26).
   *
   * Kept beside `status: "error"` rather than as a new status value: the state
   * machine, the reconnect backoff and every panel switch already understand
   * `error`, and "needs authorization" differs from it only in what the user can
   * do about it. Absent = the last failure had nothing to do with credentials.
   */
  auth?: {
    /**
     * `required`: an authorization URL is waiting. `failed`: it went wrong.
     * `unavailable`: no authorization can run on this machine at all — the
     * OAuth callback listener could not open, so even a fresh login cannot
     * finish. That one is the environment, not the server, and it is the only
     * `auth` state whose fix is on the machine (spec ecosystem/mcp.md 场景 18).
     */
    state: "required" | "failed" | "unavailable";
    /**
     * The URL to open, while `state === "required"`. It carries a one-time
     * `state` value and a PKCE challenge — never a token — and must not be sent
     * to telemetry.
     */
    url?: string;
    /** One line explaining a `failed` / `unavailable` authorization. */
    error?: string;
  };
  error?: string;
}
