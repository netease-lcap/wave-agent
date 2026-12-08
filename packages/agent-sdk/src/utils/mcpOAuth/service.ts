/**
 * Orchestrates MCP OAuth for one process (one `McpManager`).
 *
 * Responsibilities the SDK leaves to the embedder:
 * - own the one loopback listener of the process (see `ensureCallbackServer`);
 * - remember which authorization is pending per server, so a dial that failed
 *   with "needs authorization" can be retried once the callback lands;
 * - complete the exchange afterwards — from the callback, or from a code the user
 *   pasted (headless / remote session with no browser on this machine);
 * - answer "does this server have credentials?" for status lines.
 *
 * Tokens never leave `McpOAuthStore`. Nothing here logs a token, an
 * authorization code or a `code_verifier`; a pending URL does carry them, so it
 * stays in memory and in the status object the user has to click — never in
 * telemetry.
 */

import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { LoopbackCallbackServer } from "./callbackServer.js";
import type {
  OAuthCallbackOutcome,
  OAuthCallbackParams,
} from "./callbackServer.js";
import { mcpOAuthErrorReason } from "./errors.js";
import { WaveOAuthProvider } from "./provider.js";
import { revokeOAuthTokens } from "./revocation.js";
import type { McpOAuthClientConfig, PendingAuthorization } from "./provider.js";
import { McpOAuthStore, mcpOAuthKey } from "./store.js";
import type { McpOAuthCredentials } from "./store.js";
import type { Logger } from "../../types/index.js";

/** How long an authorization URL stays valid for a callback. */
export const MCP_OAUTH_FLOW_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Copy for "this machine cannot open a loopback port".
 *
 * This is the one authorization failure that is neither the server's fault nor a
 * bug in Wave: the environment forbids what OAuth needs. So the text names the
 * machine, says the server is fine, and offers three things a user can actually
 * do. Never contribute "internal error" wording here — a limitation users can
 * work around must not read like a crash (spec ecosystem/mcp.md 场景 18).
 */
export const MCP_OAUTH_CALLBACK_UNAVAILABLE_TEXT =
  "本机无法启动 OAuth 回调端口（端口被占用，或被安全策略禁止监听），这台机器完成不了登录——不是服务器的问题。可以在 MCP 配置里用 oauth.callbackPort 指定一个可监听的端口，或改用静态 Authorization 头 / 预签发令牌。";

/**
 * Copy for "an authorization URL is waiting for you".
 *
 * Re-exported from `constants/mcpAuth.ts` because the webview and the CLI panel
 * render the same sentence and neither may import this module (it owns a loopback
 * listener and the SDK's auth client). One string, one place (spec
 * ecosystem/mcp.md 场景 26 / 场景 28).
 */
export { MCP_OAUTH_AUTH_REQUIRED_TEXT } from "../../constants/mcpAuth.js";

interface PendingFlow extends PendingAuthorization {
  provider: WaveOAuthProvider;
  state: string;
  serverUrl: string;
  redirectUrl: string;
  createdAt: number;
}

export interface McpOAuthAuthState {
  /** An authorization URL has been handed out and is waiting for the browser. */
  pending: boolean;
  /** The URL the user must open, while `pending`. */
  url?: string;
  /**
   * No authorization can run on this machine at all: the loopback listener this
   * process needs never opened. Outranks `error` — it is the reason the next
   * attempt cannot start, not the outcome of the last one.
   */
  unavailable?: boolean;
  /** Why the last attempt failed, or the actionable reason it cannot start. */
  error?: string;
}

export interface McpOAuthLoginResult {
  ok: boolean;
  /** True when the stored token was already usable (nothing to authorize). */
  alreadyAuthorized?: boolean;
  /**
   * One sentence for the user when `alreadyAuthorized` needs a caveat — today
   * only "there is a token and no way to tell whether it still works".
   */
  note?: string;
  authorizationUrl?: string;
  error?: string;
}

/** What "clear this server's authentication" actually achieved. */
export interface McpOAuthClearResult {
  /** The local credentials are gone. */
  ok: boolean;
  /**
   * The authorization server **confirmed** the revocation (RFC 7009).
   *
   * False means only this machine forgot the token — the grant may still be live
   * on the server, and nothing here may say 「已撤销」 for that case.
   */
  revoked: boolean;
  /**
   * Credential entries the store kept because they could not be attributed to
   * this server (see `logout`). Non-zero means the clear was partial.
   */
  kept: number;
  /** One honest sentence for the user when `revoked` is false. */
  note?: string;
  /** The clear itself failed (the credential file could not be written). */
  error?: string;
}

export interface McpOAuthLoginOptions {
  serverName: string;
  serverUrl: string;
  client?: McpOAuthClientConfig;
  /** Where to print/send the authorization URL for a human. */
  onAuthorizationUrl?: (url: string) => void;
  /** Give up after this long. */
  timeoutMs?: number;
  /**
   * Authorize even though credentials are already on disk.
   *
   * For the case the stored token looks usable and the server disagrees
   * (revoked on the other side, key rotated, token issued for another
   * audience): "already authorized" is then the one answer that leaves the user
   * with no way forward, so `--force` drops the token and starts the browser
   * flow for real.
   */
  force?: boolean;
}

/** A provider plus the config it was built from (see `prepare`). */
type SignaturedProvider = WaveOAuthProvider & { clientSignature?: string };

export class McpOAuthService {
  private readonly store: McpOAuthStore;
  private callback?: LoopbackCallbackServer;
  /** The listener currently being opened; concurrent `prepare()`s join it. */
  private starting?: Promise<LoopbackCallbackServer>;
  private readonly providers = new Map<string, SignaturedProvider>();
  private readonly pendingByState = new Map<string, PendingFlow>();
  private readonly lastError = new Map<string, string>();
  /**
   * Servers whose `prepare()` could not open a loopback listener. The cause is
   * the machine, so it is not retried per attempt; a listener that does open (or
   * `close()`) clears it.
   */
  private readonly callbackUnavailable = new Set<string>();
  /**
   * Everyone currently waiting on one server's authorization.
   *
   * A set, not a single slot: two sessions (or a panel login and a dial) can
   * wait on the same server at once, and overwriting the slot left the earlier
   * waiter's promise pending until its own timeout even after the login
   * succeeded.
   */
  private readonly waiters = new Map<
    string,
    Set<(result: McpOAuthLoginResult) => void>
  >();
  private closed = false;

  constructor(
    private readonly options: {
      logger?: Logger;
      storePath?: string;
      /** Override the callback window (tests use a short one). */
      flowTimeoutMs?: number;
      /**
       * Called after tokens were stored, so the owner can dial the server again
       * without waiting for the user to click "connect".
       */
      onAuthorized?: (serverName: string) => void;
      /**
       * Called when a flow that was in flight ends badly — the user rejected the
       * authorization, the code could not be exchanged, or it timed out. The
       * status has to move from "waiting for you" to "the login did not work",
       * otherwise a dead URL would keep being offered.
       */
      onAuthorizationFailed?: (serverName: string, error: string) => void;
    } = {},
  ) {
    this.store = new McpOAuthStore(options.storePath, options.logger);
  }

  /** Where credentials live — for `wave mcp logout` and for tests. */
  get storePath(): string {
    return this.store.path;
  }

  /**
   * Build (or reuse) the provider for one server, making sure the redirect URI it
   * will advertise is actually listening.
   *
   * Returns `undefined` when no loopback port can be opened — the caller then
   * dials without an auth provider, which degrades to earlier behaviour (a 401
   * reported as an auth failure) instead of a dial that cannot possibly finish.
   */
  async prepare(
    serverName: string,
    serverUrl: string,
    client?: McpOAuthClientConfig,
    /**
     * `persistStrictly`: fail when the credential file cannot be written.
     * `wave mcp login` asks for it (it promises a saved token); a dial does not,
     * because a read-only HOME must not kill the dial.
     */
    options: { persistStrictly?: boolean } = {},
  ): Promise<WaveOAuthProvider | undefined> {
    if (this.closed) return undefined;
    let callback: LoopbackCallbackServer;
    try {
      callback = await this.ensureCallbackServer(client?.callbackPort);
    } catch (error) {
      // Remembered, not just logged: the dial that follows is about to fail with
      // 401, and "the server rejected us" would be the wrong story to tell
      // (there is no browser the user could open to fix it).
      this.callbackUnavailable.add(serverName);
      this.options.logger?.warn(
        `MCP server ${serverName}: could not start the OAuth callback listener, dialing without OAuth: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }

    // The first server to dial could not pin its port (another one got there
    // first), so say so instead of silently answering on a different port: a
    // pre-registered redirect URI will not match.
    // `callbackPort: 0` means "any port" — the same thing the default does — so
    // it is not a pin and cannot be "ignored".
    if (
      client?.callbackPort !== undefined &&
      client.callbackPort > 0 &&
      callback.port !== undefined &&
      callback.port !== client.callbackPort
    ) {
      this.options.logger?.warn(
        `MCP server ${serverName}: oauth.callbackPort ${client.callbackPort} is already taken by this process's OAuth callback listener (port ${callback.port}); authorization servers must accept a loopback redirect on any port (RFC 8252 §7.3)`,
      );
    }

    const redirectUrl = callback.redirectUrl;
    if (!redirectUrl) return undefined;
    // The listener opened: whatever blocked it before is gone.
    this.callbackUnavailable.clear();

    const key = mcpOAuthKey(serverName, serverUrl);
    const persistStrictly = options.persistStrictly === true;
    const signature = JSON.stringify([client ?? null, persistStrictly]);
    const existing = this.providers.get(key);
    if (existing) {
      // The provider closes over the config it was built with（clientId、secret、
      // scopes、clientMetadataUrl）. Reusing it after the user edited those in the
      // panel would keep presenting the old identity for the rest of the
      // session, so a changed config rebuilds it.
      if (existing.clientSignature === signature) return existing;
      this.providers.delete(key);
    }

    const provider: SignaturedProvider = new WaveOAuthProvider({
      serverName,
      serverUrl,
      store: this.store,
      client,
      // Read live: the listener is the process's, not the flow's, so this stays
      // valid for as long as the service does.
      redirectUrl: () => this.callback?.redirectUrl,
      persistStrictly,
      logger: this.options.logger,
      onAuthorizationRequired: (pending) => {
        this.recordPending(pending, provider, serverUrl, redirectUrl);
      },
    });
    provider.clientSignature = signature;
    this.providers.set(key, provider);
    return provider;
  }

  /**
   * Forget any flow this process is waiting on for `serverName`.
   *
   * Called when a dial succeeds: the credentials work, so an authorization this
   * process still believes is pending was completed elsewhere (`wave mcp login`
   * in another process) or is simply obsolete, and keeping it would paint the
   * live connection as "needs authorization" later.
   */
  clearPending(serverName: string): void {
    this.dropPendingForServer(serverName);
  }

  /** Is the user in the middle of authorizing this server? */
  authState(serverName: string): McpOAuthAuthState {
    const flow = this.findPending(serverName);
    const unavailable = this.callbackUnavailable.has(serverName);
    return {
      pending: !!flow,
      url: flow?.authorizationUrl,
      unavailable,
      error: unavailable
        ? MCP_OAUTH_CALLBACK_UNAVAILABLE_TEXT
        : this.lastError.get(serverName),
    };
  }

  /**
   * Finish an authorization with a code the user pasted (headless hosts, remote
   * sessions, or a browser that cannot reach the loopback port).
   *
   * Accepts either the raw code or the whole redirect URL — people paste both.
   */
  async completeWithPastedValue(
    serverName: string,
    raw: string,
  ): Promise<{ ok: boolean; error?: string }> {
    const text = raw.trim();
    if (!text) return { ok: false, error: "没有收到授权码" };

    const flow = this.findPending(serverName);
    if (!flow) return { ok: false, error: "这台服务器当前没有等待完成的授权" };

    let params: OAuthCallbackParams;
    if (/^https?:\/\//i.test(text)) {
      let url: URL;
      try {
        url = new URL(text);
      } catch {
        return { ok: false, error: "粘贴回来的地址无法解析" };
      }
      params = {
        code: url.searchParams.get("code") ?? undefined,
        state: url.searchParams.get("state") ?? undefined,
        iss: url.searchParams.get("iss") ?? undefined,
        redirectUri: url.searchParams.get("redirect_uri") ?? undefined,
        error: url.searchParams.get("error") ?? undefined,
        errorDescription:
          url.searchParams.get("error_description") ?? undefined,
      };
    } else {
      params = { code: text, state: flow.state };
    }

    const outcome = await this.handleCallback(params);
    return outcome.ok ? { ok: true } : { ok: false, error: outcome.message };
  }

  /**
   * Run the whole flow once, for `wave mcp login`: authorize if needed, then wait
   * for the callback (or a pasted code).
   */
  async login(options: McpOAuthLoginOptions): Promise<McpOAuthLoginResult> {
    const {
      serverName,
      serverUrl,
      client,
      onAuthorizationUrl,
      timeoutMs = this.options.flowTimeoutMs ?? MCP_OAUTH_FLOW_TIMEOUT_MS,
      force = false,
    } = options;
    // Strictly persisted: this command's promise is a token on disk, and the
    // rules for a dial (a read-only HOME must not kill it) do not apply here.
    const provider = await this.prepare(serverName, serverUrl, client, {
      persistStrictly: true,
    });
    if (!provider) {
      // Same copy as the status path: one explanation of the one cause, whether
      // the user started this from the panel or from `wave mcp login`.
      return {
        ok: false,
        error:
          this.authState(serverName).error ??
          MCP_OAUTH_CALLBACK_UNAVAILABLE_TEXT,
      };
    }

    // Login is idempotent (spec ecosystem/mcp.md 场景 19) and `auth()` can only
    // refresh or re-authorize: a server that hands out an access token **without**
    // a refresh token would send the user to a browser even though the token on
    // disk is perfectly good. An unexpired access token means there is nothing to
    // do; an expired token — or one whose expiry the server never told us — with a
    // refresh token is what `auth()` handles below.
    if (force) {
      // Dropped before `summary()`, because the whole point is that the summary
      // is the thing lying: a token that is on disk and unexpired can still be
      // one the server refuses (revoked elsewhere, key rotated, wrong audience),
      // and answering "已经授权，无需登录" there is a dead end the user cannot get
      // past — the dial keeps failing and nothing in this command offers a way
      // to try again.
      await provider.invalidateCredentials("tokens");
    }
    const summary = await provider.summary();
    if (!force && summary.hasTokens) {
      if (summary.expiresAt !== undefined && summary.expiresAt > Date.now()) {
        this.dropPendingForServer(serverName);
        this.lastError.delete(serverName);
        return { ok: true, alreadyAuthorized: true };
      }
      // No expiry on record（the server did not send `expires_in`）is *unknown*,
      // not "valid forever" — but when there is no refresh token either, the only
      // thing `auth()` can do with that unknown is send the user to a browser and
      // block this command for the whole window, to replace a token that may well
      // still work. So say what is true (a token is stored, whether it still works
      // is unknown), keep the browser shut, and name the one step that forces a
      // fresh login. A server that really is refusing the token is caught by the
      // dial, which authorizes again on the 401 (spec ecosystem/mcp.md 场景 19).
      if (summary.expiresAt === undefined) {
        const stored = await provider.tokens();
        if (!stored?.refresh_token) {
          this.dropPendingForServer(serverName);
          this.lastError.delete(serverName);
          return {
            ok: true,
            alreadyAuthorized: true,
            note: `服务器 ${serverName} 在本机已有凭据，但授权服务器没有给出到期时间、也没有 refresh token，无法判断它是否仍然有效，所以这次没有重新打开浏览器。如果服务器已经在拒绝它：先执行 wave mcp logout ${serverName}，再重新登录。`,
          };
        }
      }
    }
    // An expired token, or one with no expiry but a refresh token, is `auth()`'s
    // call: it refreshes, and only a real lack of a usable grant reaches the
    // redirect branch.

    let result: "AUTHORIZED" | "REDIRECT";
    try {
      // Existing tokens are used (and refreshed) here; only a real lack of a
      // usable grant reaches the redirect branch.
      result = await auth(provider, { serverUrl });
    } catch (error) {
      const message = mcpOAuthErrorReason(error);
      this.lastError.set(serverName, message);
      return { ok: false, error: message };
    }

    if (result === "AUTHORIZED") {
      this.dropPendingForServer(serverName);
      this.lastError.delete(serverName);
      return { ok: true, alreadyAuthorized: true };
    }

    const flow = this.findPending(serverName);
    if (!flow) {
      return { ok: false, error: "授权服务器没有给出授权地址" };
    }
    onAuthorizationUrl?.(flow.authorizationUrl);
    return await this.waitFor(flow, timeoutMs);
  }

  /**
   * Forget every credential this machine holds for one server.
   *
   * Scoped to the server *name*: the person asking to log out has exactly one
   * unit in mind, and a URL that moved is still the same server to them. Every
   * entry that records its owner therefore goes, whatever endpoint it names.
   *
   * The one gap is the pre-upgrade entry that records no owner: all it leaves is
   * a key whose name segment is sanitized (`plane!` and `plane?` collide), so it
   * is deleted only when `serverUrl` — the endpoint the config still has — makes
   * the match exact. Everything else is kept, and **counted**: this returns how
   * many such entries survived, so a caller that would otherwise print "cleared"
   * can say the logout was partial instead. That number is the only reason a
   * logout is not simply "void".
   *
   * No listener is needed: the credentials are a file, whatever the config says.
   * The listener stays up — the next dial answers 401 and needs a redirect URI.
   */
  /**
   * Drop the stored tokens, keeping the registration and the discovery cache.
   *
   * This is what "re-authenticate" needs and "log out" must not do: a fresh flow
   * on the same client (and the same authorization server) is the point, so the
   * registration would only have to be made again. See `clear` for the removal
   * that also forgets the client.
   */
  async forgetTokens(serverName: string, serverUrl?: string): Promise<void> {
    if (!serverUrl) return;
    this.dropPendingForServer(serverName);
    this.lastError.delete(serverName);
    const key = mcpOAuthKey(serverName, serverUrl);
    await this.store.update(key, { serverName, serverUrl }, (current) =>
      current
        ? {
            ...current,
            tokens: undefined,
            expiresAt: undefined,
            codeVerifier: undefined,
          }
        : current,
    );
  }

  /**
   * Clear this machine's authentication for one server, revoking it on the
   * authorization server when that server allows it.
   *
   * The order matters: revocation needs the tokens the deletion is about to
   * remove, so it happens first. It is also strictly best-effort — a server that
   * publishes no `revocation_endpoint`, or refuses the call, leaves the local
   * clear as the only real outcome, and `revoked: false` plus `note` is how the
   * callers (panel, `wave mcp logout`) avoid claiming more than that.
   */
  async clear(
    serverName: string,
    serverUrl?: string,
    client?: McpOAuthClientConfig,
  ): Promise<McpOAuthClearResult> {
    const revocation = await this.revokeStoredTokens(
      serverName,
      serverUrl,
      client,
    );
    if (revocation.kind === "revoked") {
      // The grant is dead everywhere, so a partial local clear stops being a
      // caveat: there is nothing left on the server that a leftover local entry
      // could be used against.
      this.options.logger?.info(
        `MCP server ${serverName}: authorization revoked on the authorization server`,
      );
    }
    let kept = 0;
    try {
      kept = await this.logout(serverName, serverUrl);
    } catch (error) {
      return {
        ok: false,
        revoked: revocation.kind === "revoked",
        kept: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    return {
      ok: true,
      revoked: revocation.kind === "revoked",
      kept,
      note: revocation.kind === "revoked" ? undefined : revocation.note,
    };
  }

  /**
   * Ask the authorization server to revoke, reading the tokens it needs before
   * they are deleted.
   */
  private async revokeStoredTokens(
    serverName: string,
    serverUrl: string | undefined,
    client: McpOAuthClientConfig | undefined,
  ): Promise<{ kind: "revoked" } | { kind: "not-revoked"; note: string }> {
    const notRevoked = (
      why: string,
    ): { kind: "not-revoked"; note: string } => ({
      kind: "not-revoked",
      // One sentence, and never the word 撤销: the caller has no evidence the
      // grant is gone, and telling a user their token was revoked while it still
      // works is worse than telling them nothing.
      note: `已清除本机凭据；${why}，服务端授权可能仍然有效`,
    });
    if (!serverUrl) {
      return notRevoked("授权服务器信息已无法读取");
    }
    let entry: McpOAuthCredentials | undefined;
    try {
      entry = await this.store.get(mcpOAuthKey(serverName, serverUrl));
    } catch (error) {
      return notRevoked(
        `读取本机凭据失败（${error instanceof Error ? error.message : String(error)}）`,
      );
    }
    const tokens = entry?.tokens;
    if (!tokens?.refresh_token && !tokens?.access_token) {
      // Nothing to revoke, so nothing to claim: answering `revoked` would print
      // 「并已在授权服务器上撤销」 about a server we never asked. The local clear is
      // the whole outcome, and the sentence says just that.
      return {
        kind: "not-revoked",
        note: "已清除本机凭据（本机没有可撤销的令牌）",
      };
    }
    // `revocation_endpoint` (RFC 7009) is not part of the SDK's
    // `AuthorizationServerMetadata` type, so it is read as an unknown property
    // instead of asserted into the type: metadata comes off the wire, and a
    // server that publishes the field still gets a string here.
    const metadata = entry?.discovery?.authorizationServerMetadata;
    const endpoint =
      metadata &&
      "revocation_endpoint" in metadata &&
      typeof metadata.revocation_endpoint === "string"
        ? metadata.revocation_endpoint
        : undefined;
    if (!endpoint) {
      return notRevoked("授权服务器没有公布撤销端点");
    }
    const outcome = await revokeOAuthTokens({
      endpoint,
      clientId: client?.clientId ?? entry?.clientInformation?.client_id,
      tokens,
      logger: this.options.logger,
    });
    if (outcome.revoked) return { kind: "revoked" };
    return notRevoked(`撤销请求未被授权服务器确认（${outcome.reason}）`);
  }

  async logout(serverName: string, serverUrl?: string): Promise<number> {
    this.dropPendingForServer(serverName);
    this.lastError.delete(serverName);
    this.settle(serverName, { ok: false, error: "已取消授权" });
    // `serverUrl` is optional on purpose: a logout has to work when the config can
    // no longer be read. It is what makes a pre-upgrade entry (one that records no
    // server name) attributable instead of guessed by its sanitized name segment.
    return await this.store.removeByServer(serverName, serverUrl);
  }

  /** Agent teardown: the listener and the flows cannot outlive the session. */
  async close(): Promise<void> {
    this.closed = true;
    this.pendingByState.clear();
    this.callbackUnavailable.clear();
    for (const resolvers of Array.from(this.waiters.values())) {
      for (const resolve of Array.from(resolvers)) {
        resolve({ ok: false, error: "会话已结束，授权流程被中断" });
      }
    }
    this.waiters.clear();
    // A port still opening closes itself (see `ensureCallbackServer`).
    await this.starting?.catch(() => {});
    const callback = this.callback;
    this.callback = undefined;
    // Nothing may keep a provider — and through it, tokens — alive past the
    // session that used it.
    this.providers.clear();
    await callback?.close();
  }

  /** The listener answers every redirect through here (and so does a paste). */
  async handleCallback(
    params: OAuthCallbackParams,
  ): Promise<OAuthCallbackOutcome> {
    const redirectUri = this.callback?.redirectUrl;
    const flow = params.state
      ? this.pendingByState.get(params.state)
      : undefined;

    if (params.error) {
      const message = `授权服务器返回了错误：${params.error}${
        params.errorDescription ? `（${params.errorDescription}）` : ""
      }`;
      this.failFlow(flow, message);
      return { ok: false, title: "授权未完成", message };
    }

    if (!flow) {
      // Deliberately checked before anything else: a callback whose state we
      // never issued is an injection attempt, not a user mistake.
      return {
        ok: false,
        title: "授权状态不匹配",
        message:
          "这个回调不带 Wave 认识的一次性 state 值，已拒绝。请回到 Wave 重新发起授权（不要使用旧标签页里的链接）。",
      };
    }

    // RFC 9207: whoever answered must be the issuer we were sent to. A missing
    // iss is tolerated (sending it is the server's choice); a *wrong* one means
    // the code came from somewhere else and must not be exchanged.
    if (params.iss && flow.issuer && params.iss !== flow.issuer) {
      const message = `授权回调的签发方（${params.iss}）与发现的授权服务器（${flow.issuer}）不一致，已拒绝这次登录`;
      this.failFlow(flow, message);
      return { ok: false, title: "授权签发方不匹配", message };
    }

    if (
      params.redirectUri &&
      redirectUri &&
      params.redirectUri !== redirectUri
    ) {
      const message =
        "授权回调里的 redirect_uri 不是 Wave 发起这次授权时使用的地址，已拒绝";
      this.failFlow(flow, message);
      return { ok: false, title: "回调地址不匹配", message };
    }

    if (!params.code) {
      // The flow has to end here like every other rejection: leaving it pending
      // kept a dead URL on offer and made the login wait out the full 10-minute
      // window for a callback that was already complete.
      const message = "授权服务器没有带回 code，请回到 Wave 重新发起授权。";
      this.failFlow(flow, message);
      return { ok: false, title: "回调里没有授权码", message };
    }

    try {
      // Exchange through the provider instance that started the flow: its PKCE
      // verifier, client registration and discovery state are what the token
      // request has to be built from.
      await auth(flow.provider, {
        serverUrl: flow.serverUrl,
        authorizationCode: params.code,
      });
    } catch (error) {
      const message = mcpOAuthErrorReason(error);
      this.failFlow(flow, message);
      this.options.logger?.warn(
        `MCP server ${flow.serverName}: OAuth code exchange failed: ${message}`,
      );
      return { ok: false, title: "授权失败", message };
    }

    this.pendingByState.delete(flow.state);
    this.lastError.delete(flow.serverName);
    this.settle(flow.serverName, { ok: true });
    this.options.logger?.info(
      `MCP server ${flow.serverName}: authorized, token stored`,
    );
    this.options.onAuthorized?.(flow.serverName);
    return {
      ok: true,
      title: "授权完成",
      message: `已登录 ${flow.serverName}，可以关闭这个页面回到 Wave。`,
    };
  }

  private recordPending(
    pending: PendingAuthorization,
    provider: WaveOAuthProvider,
    serverUrl: string,
    redirectUrl: string,
  ): void {
    const state = getStateFromUrl(pending.authorizationUrl);
    if (!state) {
      this.options.logger?.warn(
        `MCP server ${pending.serverName}: authorization URL carries no state; the callback will be rejected`,
      );
    }
    const flow: PendingFlow = {
      ...pending,
      provider,
      state: state ?? "",
      serverUrl,
      redirectUrl,
      createdAt: Date.now(),
    };
    // A second flow for the same server supersedes the first: only the newest
    // URL can be completed, and the older state value is dead either way.
    this.dropPendingForServer(pending.serverName);
    this.pendingByState.set(flow.state, flow);
    this.lastError.delete(pending.serverName);

    const timeout = this.options.flowTimeoutMs ?? MCP_OAUTH_FLOW_TIMEOUT_MS;
    const timer = setTimeout(() => {
      if (this.pendingByState.get(flow.state) !== flow) return;
      this.failFlow(flow, "授权超时，请重新发起授权");
    }, timeout);
    timer.unref?.();
  }

  private failFlow(flow: PendingFlow | undefined, message: string): void {
    if (!flow) return;
    this.pendingByState.delete(flow.state);
    this.lastError.set(flow.serverName, message);
    this.settle(flow.serverName, { ok: false, error: message });
    // The URL we handed out is dead now (rejected, unexchangeable, timed out).
    // Tell the owner so the UI can offer a new attempt instead of an old link.
    this.options.onAuthorizationFailed?.(flow.serverName, message);
  }

  /**
   * The one callback listener of this process.
   *
   * Two properties matter more than they look:
   *
   * - **One at a time.** A dial batch runs three servers at once, and each of
   *   them calls `prepare()` before it knows whether it needs a login; joining a
   *   single in-flight start is what keeps that from opening one port per
   *   server — the losers of that race used to hold a socket nobody would ever
   *   close.
   * - **Session-scoped, not flow-scoped.** The SDK runs `auth()` on *any* 401, not
   *   just during a dial, and it reads `provider.redirectUrl` while doing so. A
   *   listener that only lived during the dial is already gone by then, the SDK
   *   takes "no redirect URI" to mean "this client cannot use a browser", and the
   *   request dies with an internal error instead of offering a login. Keeping
   *   the socket for the life of the service is what makes mid-session
   *   re-authorization possible at all.
   */
  private ensureCallbackServer(port?: number): Promise<LoopbackCallbackServer> {
    if (this.callback) return Promise.resolve(this.callback);
    if (!this.starting) {
      const server = new LoopbackCallbackServer({
        port,
        logger: this.options.logger,
        onCallback: (params) => this.handleCallback(params),
      });
      this.starting = server.start().then(
        () => {
          this.starting = undefined;
          if (this.closed) {
            // Closed while the port was opening: do not publish a socket that
            // nobody owns.
            void server.close();
          } else {
            this.callback = server;
          }
          return server;
        },
        (error) => {
          this.starting = undefined;
          throw error;
        },
      );
    }
    return this.starting;
  }

  private findPending(serverName: string): PendingFlow | undefined {
    for (const flow of this.pendingByState.values()) {
      if (flow.serverName === serverName) return flow;
    }
    return undefined;
  }

  private dropPendingForServer(serverName: string): void {
    for (const [state, flow] of Array.from(this.pendingByState.entries())) {
      if (flow.serverName === serverName) this.pendingByState.delete(state);
    }
  }

  private settle(serverName: string, result: McpOAuthLoginResult): void {
    const resolvers = this.waiters.get(serverName);
    if (!resolvers) return;
    this.waiters.delete(serverName);
    for (const resolve of Array.from(resolvers)) resolve(result);
  }

  /**
   * Wait for the flow this call started — that one, not "whatever this server has
   * pending when the timer fires".
   *
   * A second login (the panel and `wave mcp login`, or two of either) supersedes
   * the first flow, and the newer one has somebody else waiting behind a URL they
   * may already have open. Ending *that* flow because an older waiter's deadline
   * passed revoked a link nobody had finished with yet.
   */
  private waitFor(
    flow: PendingFlow,
    timeoutMs: number,
  ): Promise<McpOAuthLoginResult> {
    const serverName = flow.serverName;
    let timer: NodeJS.Timeout | undefined;
    return new Promise<McpOAuthLoginResult>((resolve) => {
      let done = false;
      const finish = (value: McpOAuthLoginResult): void => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        this.waiters.get(serverName)?.delete(finish);
        if (this.waiters.get(serverName)?.size === 0) {
          this.waiters.delete(serverName);
        }
        resolve(value);
      };
      const waiters = this.waiters.get(serverName) ?? new Set();
      waiters.add(finish);
      this.waiters.set(serverName, waiters);
      timer = setTimeout(() => {
        const message = `等待授权超时（${Math.round(timeoutMs / 1000)} 秒）`;
        // The caller gave up, so its flow is over: stop offering its URL and stop
        // accepting a late callback for it. A timeout that only stopped *waiting*
        // left a dead link on offer and let a callback minutes later "complete" a
        // login nobody was waiting for any more.
        //
        // Guarded on identity because this flow may have been superseded already
        // (its URL died with the supersede): what is pending now belongs to
        // another waiter, whose own deadline is the only one that may end it.
        if (this.pendingByState.get(flow.state) === flow) {
          this.failFlow(flow, message);
        }
        // No-op when `failFlow` already settled this waiter with the same reason.
        finish({ ok: false, error: message });
      }, timeoutMs);
      // Not a reason for the process to stay up. A caller that must outlive the
      // loop (the CLI waiting for a human) holds its own handle.
      timer.unref?.();
    });
  }
}

function getStateFromUrl(authorizationUrl: string): string | undefined {
  try {
    return new URL(authorizationUrl).searchParams.get("state") ?? undefined;
  } catch {
    return undefined;
  }
}
