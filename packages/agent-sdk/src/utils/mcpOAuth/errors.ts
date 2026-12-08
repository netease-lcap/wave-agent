/**
 * Error vocabulary for MCP OAuth.
 *
 * Two jobs: give the dial classifier something structural to recognise (a
 * message match on "Unauthorized" cannot tell "the user has not logged in yet"
 * from "the server rejected the token"), and turn whatever the authorization
 * server said into one line that is safe to show — an OAuth error body can carry
 * a `code`, a `state` and sometimes the whole request back.
 */

/** An authorization did not complete: bad state, bad issuer, or a refused code. */
export class McpOAuthRejectedError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "McpOAuthRejectedError";
  }
}

/** Upper bound on the one-liner handed to a page or a status line. */
const REASON_LIMIT = 300;

/**
 * One line explaining why an authorization failed.
 *
 * Deliberately regex-based rather than a parser: it runs on an arbitrary string
 * produced by someone else's server. Bounded and single-line so it can go into a
 * status field, and never echoes a URL (a redirect URL carries `code` and
 * `state`).
 */
export function mcpOAuthErrorReason(error: unknown): string {
  if (error instanceof McpOAuthRejectedError) return clip(error.message);
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "number" && code === 401) {
      return "授权服务器拒绝了这次登录（HTTP 401）。";
    }
    // Two messages the SDK produces itself, in English, at the two points where
    // the user has to do something. Passing them through unchanged is how a
    // Chinese UI ends up saying "Existing OAuth client information is required
    // when exchanging an authorization code".
    if (/Existing OAuth client information is required/i.test(error.message)) {
      return "授权服务器不再认这次登录用的客户端注册，请重新发起授权。";
    }
    if (/does not support dynamic client registration/i.test(error.message)) {
      return "授权服务器不支持动态注册客户端：请在 MCP 配置里用 oauth.clientId 指定一个已注册的 client_id，或配置 oauth.clientMetadataUrl。";
    }
    return clip(error.message.replace(/\s+/g, " "));
  }
  if (typeof error === "string") return clip(error.replace(/\s+/g, " "));
  return "授权失败，原因未知。";
}

function clip(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "授权失败，原因未知。";
  return trimmed.length <= REASON_LIMIT
    ? trimmed
    : `${trimmed.slice(0, REASON_LIMIT)}…`;
}
