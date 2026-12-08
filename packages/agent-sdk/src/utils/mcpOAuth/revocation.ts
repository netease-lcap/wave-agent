/**
 * RFC 7009 token revocation for MCP OAuth.
 *
 * Why this exists at all: "clear authentication" has two halves, and only one of
 * them is ours. Deleting `~/.wave/mcp-oauth.json` forgets the token *here*; the
 * grant the user approved in the browser stays live on the authorization server
 * until it expires — or until someone revokes it. Saying 「已撤销」 while only our
 * copy is gone is a claim about a machine we do not control.
 *
 * So: read the tokens before deleting them, ask the authorization server to
 * revoke (refresh token first — revoking it usually takes the access token with
 * it — then the access token), and report exactly what happened. "The server
 * confirmed" is the only thing that earns the word 撤销.
 */

import type { OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";

/** How long one revocation request may take before we call it failed. */
const REVOCATION_TIMEOUT_MS = 10_000;

export type McpOAuthRevocationOutcome =
  | { revoked: true }
  | {
      revoked: false;
      /**
       * Why not. Meaningful to a user as prose, and used to pick one of the
       * honest sentences a caller prints (see `McpOAuthService.clear`).
       */
      reason: string;
    };

export interface McpOAuthRevocationOptions {
  /** The authorization server's RFC 7009 endpoint. */
  endpoint: string;
  /** Public client id (this is a loopback + PKCE client: no secret). */
  clientId?: string;
  tokens: Pick<OAuthTokens, "access_token" | "refresh_token">;
  /** Injected in tests. */
  fetchImpl?: typeof fetch;
  logger?: {
    warn: (message: string) => void;
    debug: (message: string) => void;
  };
}

/**
 * Ask the authorization server to revoke this client's tokens.
 *
 * Revokes the refresh token first and reports success as soon as the server
 * confirms it: per RFC 7009 §2.1 a server may invalidate related tokens along
 * with it, and the access token is short-lived anyway. Only when there is no
 * refresh token does the access token become the thing that must be revoked.
 *
 * A 200 counts as confirmed even when the token was already invalid — RFC 7009
 * §2.2 requires that answer for unknown tokens, and "it is not usable any more"
 * is exactly what the user asked for. Anything else (4xx, 5xx, network error,
 * timeout) is reported as not revoked, because the token may well still work.
 */
export async function revokeOAuthTokens(
  options: McpOAuthRevocationOptions,
): Promise<McpOAuthRevocationOutcome> {
  const { endpoint, clientId, tokens } = options;
  if (!tokens.refresh_token && !tokens.access_token) {
    return { revoked: false, reason: "没有可撤销的令牌" };
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return { revoked: false, reason: `撤销端点不是合法地址：${endpoint}` };
  }

  const attempts: Array<{
    token: string;
    hint: "refresh_token" | "access_token";
  }> = [];
  if (tokens.refresh_token) {
    attempts.push({ token: tokens.refresh_token, hint: "refresh_token" });
  }
  if (tokens.access_token) {
    attempts.push({ token: tokens.access_token, hint: "access_token" });
  }

  let firstFailure: string | undefined;
  for (const attempt of attempts) {
    const body = new URLSearchParams({
      token: attempt.token,
      token_type_hint: attempt.hint,
    });
    // Public client (RFC 6749 §2.3.1: there is no secret to keep) — the client id still
    // has to travel, or the server cannot tell whose token this is.
    if (clientId) body.set("client_id", clientId);
    try {
      const response = await (options.fetchImpl ?? fetch)(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: body.toString(),
        signal: AbortSignal.timeout(REVOCATION_TIMEOUT_MS),
      });
      if (response.ok) {
        options.logger?.debug(
          `MCP OAuth: authorization server confirmed revocation of the ${attempt.hint}`,
        );
        return { revoked: true };
      }
      // Read the body for the reason, but never let it become the whole story:
      // a 400 from a server that simply does not implement RFC 7009 is not an
      // error the user can act on beyond "the token is still valid there".
      let detail = "";
      try {
        detail = (await response.text()).slice(0, 200);
      } catch {
        /* body is optional */
      }
      firstFailure ??= detail
        ? `HTTP ${response.status}（${detail}）`
        : `HTTP ${response.status}`;
      options.logger?.warn(
        `MCP OAuth: revocation of the ${attempt.hint} answered HTTP ${response.status}`,
      );
    } catch (error) {
      firstFailure ??= error instanceof Error ? error.message : String(error);
      options.logger?.warn(
        `MCP OAuth: revocation request failed: ${firstFailure}`,
      );
    }
  }
  return {
    revoked: false,
    reason: firstFailure ?? "授权服务器没有确认撤销",
  };
}
