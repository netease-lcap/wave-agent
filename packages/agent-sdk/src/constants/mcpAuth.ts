/**
 * Copy for the OAuth states of a **remote** MCP server, shared by every surface.
 *
 * These are not log lines: a server that needs a login is not a故障, and the
 * sentence a user reads has to be the same one wherever they meet it — the
 * settings panel, the session rail 的「待授权」badge, the CLI panel, the tool-call
 * failure and `wave mcp login`. Four surfaces phrasing the same situation four
 * ways is what made "where do I even start this login?" a question in the first
 * place (spec ecosystem/mcp.md 场景 26 / 场景 28).
 *
 * Dependency-free on purpose: this module is re-exported from
 * `wave-agent-sdk/constants`, which is the only SDK entry the webview bundle may
 * load.
 */

/** A login is pending: the user has a page to open, and it will connect itself. */
export const MCP_OAUTH_AUTH_REQUIRED_TEXT =
  "需要授权：打开授权页面完成登录后会自动连接";

/** The same state, third person, for a status badge or a one-line row. */
export const MCP_OAUTH_AUTH_REQUIRED_BADGE_TEXT = "待授权";

/** The login attempt ended badly (rejected, unexchangeable, timed out). */
export const MCP_OAUTH_AUTH_FAILED_TEXT = "授权失败";

/**
 * Copy for "the browser did not come back, paste the address instead".
 *
 * The same sentence Claude Code's desktop app shows after its 5-minute window
 * (`The browser didn't return for {name}. If you finished signing in, paste the
 * callback URL below.`): by then the loopback redirect was probably unreachable
 * from wherever the browser was, and the code the page carries is still good.
 */
export function mcpOAuthPastePrompt(serverName: string): string {
  return `浏览器没有把 ${serverName} 的授权结果送回来。如果你已经在浏览器里完成登录，请把回调地址粘贴到下面。`;
}

/** Neither a URL nor anything that could be an authorization code. */
export const MCP_OAUTH_PASTE_NOT_A_URL_TEXT =
  "这看起来不是一个地址。请复制浏览器被重定向到的完整地址。";

/** A URL, but the authorization code is not in it. */
export const MCP_OAUTH_PASTE_MISSING_CODE_TEXT =
  "这个地址里没有授权码。请复制浏览器被重定向到的完整地址。";

/**
 * The sentence that frames 「重新授权」/「清除授权」 on a server row.
 *
 * Taken from Claude Code's desktop app, because it answers the question those two
 * buttons raise: they only mean anything for a server you signed in to with
 * OAuth, not for a stdio server holding a token in its `env`.
 */
export const MCP_OAUTH_ACTIONS_SCOPE_TEXT =
  "「重新授权」与「清除授权」只对用 OAuth 登录过的服务器有效。";

/** Confirm-before-opening an authorization page on a hostname we have not seen. */
export function mcpOAuthOpenDomainConfirm(
  hostname: string,
  serverName: string,
): string {
  return `打开 ${hostname} 完成 ${serverName} 的授权？`;
}

/**
 * Why the confirm exists: the authorization URL comes from the server's own
 * config (`.mcp.json` can be committed by anyone), so opening it without asking
 * hands a browser tab — and whatever the user types into it — to a host nobody
 * chose.
 */
export const MCP_OAUTH_OPEN_DOMAIN_DETAIL_TEXT =
  "授权页面会把登录凭据交给这个域。只有在你信任该服务器时继续。";

/** Clearing authentication was confirmed by the authorization server. */
export const MCP_OAUTH_CLEARED_AND_REVOKED_TEXT =
  "已清除授权，并在授权服务器上撤销了它。之后可以重新授权。";

/**
 * Check a value pasted into a `URL >` box before it reaches the SDK.
 *
 * Two shapes are accepted because people paste two different things: the whole
 * redirect URL (what the address bar holds) and the bare `code` value. The
 * messages are Claude Code's desktop wording, and they live here so the
 * terminal panel and the settings row reject the same input for the same reason.
 *
 * Returns `undefined` when the value is worth trying.
 */
export function mcpOAuthPasteValidationError(raw: string): string | undefined {
  const text = raw.trim();
  if (!text) return MCP_OAUTH_PASTE_NOT_A_URL_TEXT;
  if (/^https?:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return MCP_OAUTH_PASTE_NOT_A_URL_TEXT;
    }
    // `error=` is a real answer from the authorization server (the user pressed
    // deny): let it through so the SDK reports the actual reason instead of
    // claiming the code is missing.
    if (!url.searchParams.get("code") && !url.searchParams.get("error")) {
      return MCP_OAUTH_PASTE_MISSING_CODE_TEXT;
    }
    return undefined;
  }
  // A bare authorization code: no whitespace, long enough to be one. Anything
  // else (a sentence, half a URL) is the 「不像一个地址」 case.
  if (!/\s/.test(text) && text.length >= 8) return undefined;
  return MCP_OAUTH_PASTE_NOT_A_URL_TEXT;
}

/** Only the local copy went away — the server-side grant may still be live. */
export function mcpOAuthClearedLocallyText(serverName: string): string {
  return `已清除 ${serverName} 在本机的授权凭据；服务端授权可能仍然有效。之后可以重新授权。`;
}
