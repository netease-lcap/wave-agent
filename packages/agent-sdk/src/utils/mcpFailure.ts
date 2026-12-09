/**
 * Why an MCP dial produced nothing — as a stable, closed set — plus the
 * summary that is safe to put in telemetry.
 *
 * Two problems this solves (both visible in the field as one opaque
 * `MCP server X failed to connect`):
 *
 * - The manager's dial used to collapse every failure into a boolean, so the
 *   reason it already had (`updateServerStatus({status: 'error', error})`, which
 *   the settings panel shows) never reached the reporting call site.
 * - A raw `error.message` can carry an absolute path, a URL with a token in its
 *   query, or a `Bearer …` header pasted in by a server's response body. That
 *   must not leave the process (spec enterprise/opentelemetry.md 属性面).
 *
 * The reason list is deliberately short. Claude Code 2.1.331 has a ~40-value
 * `errorCode` vocabulary plus a message hash channel (`2990:7476-7535`); we only
 * need monitoring to separate "the command does not exist" from "the server
 * rejected our auth" from "it answered but its tool list failed", so the same
 * handful of values covers every branch this code can reach.
 */

import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";

/** What a failed dial failed on. Reported as `mcp_failure_reason`. */
export type McpFailureReason =
  /** The executable could not be started (ENOENT / EACCES / EPERM). */
  | "spawn"
  /** A connection or handshake that gave up on a timer the SDK already had. */
  | "timeout"
  /** The server answered and refused us (401 / 403). */
  | "auth"
  /**
   * The server refused us **and we handed the user an authorization URL**
   * (spec ecosystem/mcp.md「远程 MCP 服务器的 OAuth 授权」).
   *
   * Split from `auth` because it is the one auth outcome with an action
   * attached: nothing is broken, somebody just has to finish a login. Reported
   * as a dial failure all the same — the dial really did not connect — so it
   * stays inside the closed set instead of becoming a new event shape.
   */
  | "auth_required"
  /**
   * The server refused us **and no authorization could be started here**: this
   * machine could not open the OAuth loopback listener (port taken, or a policy
   * that forbids listening), so there is no URL to click and logging in again
   * would fail the same way (spec ecosystem/mcp.md 场景 18).
   *
   * A value of its own rather than `auth` or `auth_required`, because the three
   * have three different owners: `auth` is the server's answer, `auth_required`
   * waits on the user's login, `auth_unavailable` waits on this machine's
   * configuration. Only the last one is not fixed by "try again" — folding it
   * into either would make a fleet-wide "auth failures are spiking" alert point
   * at the wrong thing.
   */
  | "auth_unavailable"
  /** Handshake-level protocol problem: version mismatch, invalid initialize reply. */
  | "protocol"
  /**
   * The channel was closed before the handshake finished — in practice the
   * server process exited right after being spawned (wrong args, missing env,
   * a crash on startup). Its own bucket because it is the most common real
   * failure and files nothing like a rejected token or a bad config.
   */
  | "closed"
  /** Our own validation of the config: unknown type, missing command/url, unparsable URL. */
  | "config"
  /** The handshake succeeded but `listTools()` failed. */
  | "list_tools"
  /** Anything else — the SDK error did not land in a bucket above. */
  | "other";

/** How far the dial got before it failed; `list_tools` is the interesting one. */
export type McpDialStage = "connect" | "list_tools";

/**
 * A config problem this repo detected itself (unknown `type`, missing
 * `command`/`url`).
 *
 * Its own class rather than a bare `Error` so classification is structural
 * instead of a message match — and so `error_type` says something more useful
 * than `Error`.
 */
export class McpConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpConfigError";
  }
}

/** Upper bound on the failure summary handed to telemetry. */
export const MCP_FAILURE_MESSAGE_LIMIT = 200;

/** Spawn failures `cross-spawn` reports through `error.code`. */
const SPAWN_ERROR_CODES = new Set(["ENOENT", "EACCES", "EPERM"]);

/** `McpError` codes that mean "the peer spoke JSON-RPC wrong" (-32700…-32600). */
function isJsonRpcErrorCode(code: number): boolean {
  return code >= -32700 && code <= -32600;
}

function codeOf(error: unknown): unknown {
  if (typeof error !== "object" || error === null) return undefined;
  return (error as { code?: unknown }).code;
}

function nameOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const name = (error as { name?: unknown }).name;
  return typeof name === "string" ? name : undefined;
}

/**
 * The error plus whatever it wraps, outermost first.
 *
 * A refusal from inside a call is re-thrown as one flat sentence
 * (`Tool execution failed: …`), and that wrapper carries neither the SDK's
 * `UnauthorizedError` class nor its `code = 401` — so judging the wrapper alone
 * turns a 401 mid-session into "other", and the server keeps looking connected
 * with no way to sign in again. The chain is short in practice (one wrap); the
 * bound is only there to stay safe on a cycle.
 */
function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth += 1) {
    if (typeof current !== "object" || current === null) break;
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
    if (current === undefined) break;
  }
  return chain.length > 0 ? chain : [error];
}

export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : String(error);
}

/**
 * Bucket a failed dial.
 *
 * `stage` is the only thing that separates `list_tools` from the rest: the
 * handshake already succeeded at that point, which is a different situation
 * from "we never reached the server" and worth telling apart in monitoring.
 * It has to be passed in because no property of the thrown error says it.
 */
export function classifyMcpFailure(
  error: unknown,
  stage: McpDialStage = "connect",
): McpFailureReason {
  const message = messageOf(error);
  const code = codeOf(error);
  const chain = errorChain(error);

  // Config problems are ours, and structural — no message guessing needed.
  if (error instanceof McpConfigError) return "config";
  // `new URL(str)` throws a TypeError with `Invalid URL` for a url field that
  // does not parse; that is a config problem, not a network one.
  if (error instanceof TypeError && /\binvalid url\b/i.test(message)) {
    return "config";
  }

  const refused = chain.some(
    (link) =>
      codeOf(link) === 401 ||
      codeOf(link) === 403 ||
      // The SDK's own 401 class. It sets neither `name` nor `code`
      // (`client/auth.js:7` in 1.29.0 — the constructor only calls `super()`), so
      // identity is the only thing that catches it: a real-machine dial after the
      // stored credentials were cleared threw exactly this and was bucketed as
      // `other`, which cost the panel its "needs authorization" state.
      link instanceof UnauthorizedError ||
      nameOf(link) === "UnauthorizedError" ||
      /\(HTTP 40[13]\)/.test(messageOf(link)),
  );

  if (refused) {
    // `auth_required` / `auth_unavailable` are decided by the caller, not here:
    // only the dial knows whether an authorization URL was handed out for this
    // failure, or whether this machine could not even open the callback port
    // (see `McpManager.connectServer`). This is the "credentials were refused"
    // answer.
    return "auth";
  }

  // A spawn failure is a *connect* story only: by the `list_tools` stage the
  // server has already answered a handshake, so there is no process left that
  // could have failed to start — the stage is the better answer there.
  if (stage === "connect") {
    if (typeof code === "string" && SPAWN_ERROR_CODES.has(code)) return "spawn";
    // `spawn npx ENOENT` — cross-spawn keeps the code on the error, but a
    // wrapped error on Windows can arrive with the message alone.
    if (
      /\b(ENOENT|EACCES|EPERM)\b/.test(message) &&
      /\bspawn\b/i.test(message)
    ) {
      return "spawn";
    }
  }

  if (
    code === -32001 || // McpError.RequestTimeout
    code === "ETIMEDOUT" ||
    /timed out|timeout/i.test(message)
  ) {
    return "timeout";
  }

  // `McpError.ConnectionClosed` (-32000): the peer stopped answering before the
  // handshake completed. Verified on a real machine with a server script that
  // calls `process.exit(1)` immediately.
  if (code === -32000 || /connection closed/i.test(message)) return "closed";

  if (typeof code === "number" && isJsonRpcErrorCode(code)) {
    return "protocol";
  }
  if (
    /protocol version/i.test(message) ||
    /unexpected content type/i.test(message)
  ) {
    return "protocol";
  }

  // Nothing structural matched. The stage is then the only thing left to say:
  // "it got through the handshake and `tools/list` was the call that failed" is
  // a better bucket than "other". Answering `list_tools` *before* looking at the
  // error (as this did) hid every structured reason behind it — a 401 during
  // `listTools()` was reported as "list_tools", so the dial could not tell an
  // account that needs a login from a server that broke while listing its tools.
  return stage === "list_tools" ? "list_tools" : "other";
}

/**
 * Turn an error into a one-line summary that carries no customer paths and no
 * credentials.
 *
 * Kept deliberately crude — a regex, not a parser — because it runs on an
 * arbitrary string:
 *
 * 1. Newlines collapse, so a multi-line HTTP body stays one attribute.
 * 2. The session workdir is replaced by `<workdir>` and the home directory by
 *    `~`. The dial's own cwd is a plain path with no diagnostic value in it.
 * 3. URLs keep scheme/host/path: userinfo and the query string are where tokens
 *    live (`?access_token=…`, `https://user:pass@host`).
 * 4. `Bearer …` tokens are masked, in case a server echoed a header back.
 * 5. The result is truncated. The full original stays in the local log
 *    (`logger?.error` at the dial site) — telemetry is not the place to debug
 *    from.
 */
export function sanitizeMcpFailureMessage(
  error: unknown,
  options: { workdir?: string; homeDir?: string } = {},
): string {
  let text = messageOf(error).replace(/\s+/g, " ").trim();

  for (const [value, placeholder] of [
    [options.workdir, "<workdir>"],
    [options.homeDir, "~"],
  ] as const) {
    if (!value || value.length < 2) continue;
    // The same directory may reach us with either separator, in either
    // direction: a config written on one platform and read on another, or (on
    // Windows) a POSIX-style home like `/tmp` joined by `path.win32` into
    // `\tmp`. Matching only the value's own spelling would leak the path into
    // telemetry in exactly those cases.
    const forms = new Set([
      value,
      value.replace(/\\/g, "/"),
      value.replace(/\//g, "\\"),
    ]);
    for (const form of forms) {
      if (form.length < 2) continue;
      text = text.split(form).join(placeholder);
    }
  }

  text = text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, redactUrl);
  text = text.replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1<redacted>");

  return text.length <= MCP_FAILURE_MESSAGE_LIMIT
    ? text
    : `${text.slice(0, MCP_FAILURE_MESSAGE_LIMIT)}…`;
}

/** Drop userinfo, query and fragment; keep enough of the URL to recognise it. */
function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`;
  } catch {
    // Not a URL the platform understands. Still strip the parts that carry
    // credentials rather than passing them through untouched.
    return raw
      .replace(/\/\/[^/@]*@/, "//<redacted>@")
      .split("?")[0]
      .split("#")[0];
  }
}
