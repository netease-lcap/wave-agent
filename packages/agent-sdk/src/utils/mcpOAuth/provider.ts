/**
 * The `OAuthClientProvider` the MCP SDK drives.
 *
 * The SDK already owns the protocol walk (RFC 9728 discovery, RFC 8414 / OIDC
 * metadata, RFC 7591 dynamic registration or SEP-991 URL-based client ids, PKCE
 * S256, RFC 8707 resource indicators, refresh, and error-driven credential
 * invalidation). This class is therefore **only** the places where the flow
 * touches us: where credentials live, what client identity we present, which
 * redirect we accept, and how the user is told that a browser is waiting.
 *
 * Everything a flow produces (client registration, PKCE verifier, discovery
 * results, tokens) is persisted as it arrives, because the flow can span two
 * process lifetimes — a dial that fails with "needs authorization" and a
 * callback that lands minutes later, or an authorization started from the panel
 * in between.
 */

import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { checkResourceAllowed } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import { randomBytes } from "crypto";
import { McpOAuthRejectedError } from "./errors.js";
import type { McpOAuthCredentials, McpOAuthStore } from "./store.js";
import { mcpOAuthKey } from "./store.js";
import type { Logger, McpOAuthClientConfig } from "../../types/index.js";

export type { McpOAuthClientConfig };

/** What the browser was sent to, as recorded when the SDK asks us to redirect. */
export interface PendingAuthorization {
  serverName: string;
  authorizationUrl: string;
  /** The AS issuer discovered for this flow, for RFC 9207 validation. */
  issuer?: string;
}

export interface WaveOAuthProviderOptions {
  serverName: string;
  serverUrl: string;
  store: McpOAuthStore;
  /** `undefined` until the loopback listener is up (see `McpOAuthService`). */
  redirectUrl: () => string | undefined;
  client?: McpOAuthClientConfig;
  clientName?: string;
  /** Called when an authorization URL has been opened for the user. */
  onAuthorizationRequired?: (pending: PendingAuthorization) => void;
  /**
   * Re-throw when the credential file cannot be written.
   *
   * An explicit authorization (the panel's authorize action) promises the token
   * is on disk, so it must fail loudly when it is not. A dial is the opposite: a
   * read-only HOME has to cost "the grant is not saved", never "this server is
   * broken".
   */
  persistStrictly?: boolean;
  logger?: Logger;
}

/** How long a discovery result is trusted before it is re-fetched (24h). */
export const MCP_OAUTH_DISCOVERY_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Do two redirect URIs name the same address?
 *
 * Compared as parsed URLs when both parse (so a trailing slash, default port or
 * percent-encoding spelling difference does not count as a mismatch), and as
 * plain strings otherwise. Deliberately not a "same loopback, any port" match:
 * the authorization server compares what it stored against what we send, so a
 * different port is a different redirect no matter what RFC 8252 §7.3 says the
 * server *should* do.
 *
 * The path matters too: `/callback` and `/` are different endpoints.
 */
function sameRedirectUri(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    const left = new URL(a);
    const right = new URL(b);
    return (
      left.protocol === right.protocol &&
      left.hostname === right.hostname &&
      left.port === right.port &&
      left.pathname === right.pathname
    );
  } catch {
    return false;
  }
}

export class WaveOAuthProvider implements OAuthClientProvider {
  readonly key: string;
  private cached?: McpOAuthCredentials;
  /**
   * Set when a write failed and this instance holds credentials the file does
   * not have.
   *
   * Every read re-reads the file (a daemon session and the panel share it), so a
   * failed write would otherwise be undone by the very next read: the
   * grant would be missing from `tokens()`, the server would answer 401 again,
   * and a read-only HOME would turn every request into a new authorization.
   * While this is set, the instance's own copy wins.
   */
  private unsaved = false;
  /**
   * The PKCE verifier of the flow *this instance* started.
   *
   * The verifier is one-flow state, but the store slot that holds it is keyed
   * by server name + URL — and a daemon hosts several sessions, each with its
   * own provider pointed at the same server. Keeping the authoritative copy on
   * the instance is what stops two concurrent authorizations from exchanging
   * each other's verifier (the server answers "PKCE verification failed").
   */
  private verifier?: string;

  constructor(private readonly options: WaveOAuthProviderOptions) {
    this.key = mcpOAuthKey(options.serverName, options.serverUrl);
  }

  get serverName(): string {
    return this.options.serverName;
  }

  get serverUrl(): string {
    return this.options.serverUrl;
  }

  get redirectUrl(): string | URL | undefined {
    return this.options.redirectUrl();
  }

  get clientMetadataUrl(): string | undefined {
    return this.options.client?.clientMetadataUrl;
  }

  /**
   * What we claim to be during registration.
   *
   * `token_endpoint_auth_method: "none"` is the honest answer for a CLI: there is
   * no place to keep a client secret that a local user cannot read, and a
   * loopback redirect with PKCE is the spec's native-app shape. `application_type`
   * would say the same thing, but the SDK's metadata schema strips unknown keys
   * before the registration POST, so it is not passed on — the loopback redirect
   * URI is what servers actually key off.
   */
  get clientMetadata(): OAuthClientMetadata {
    const redirectUrl = this.options.redirectUrl();
    if (!redirectUrl) {
      // Reached when the session is being torn down under a request that is
      // still in flight (a live session always has a listener before a provider
      // exists). Says what is missing and what to do, and does not claim a bug:
      // the same condition reached at dial time is "this machine cannot open a
      // port" (see MCP_OAUTH_CALLBACK_UNAVAILABLE_TEXT), not a defect.
      throw new McpOAuthRejectedError(
        "当前没有可用的本地 OAuth 回调端口，授权无法发起；请重新连接这台服务器后再试",
      );
    }
    return {
      client_name: this.options.clientName ?? "Wave Code",
      redirect_uris: [redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(this.options.client?.scopes
        ? { scope: this.options.client.scopes }
        : {}),
    };
  }

  state(): string {
    return randomBytes(32).toString("hex");
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    // A pre-registered client from the config wins over anything on disk: the
    // user pinned an identity, and dynamic registration would create another.
    const configured = this.options.client;
    if (configured?.clientId) {
      return {
        client_id: configured.clientId,
        ...(configured.clientSecret
          ? { client_secret: configured.clientSecret }
          : {}),
      };
    }
    const stored = await this.load();
    const cimd = configured?.clientMetadataUrl;
    if (!cimd) {
      const info = stored?.clientInformation;
      if (!info) return undefined;
      return this.registrationMatchesRedirect(info, stored) ? info : undefined;
    }
    // A CIMD (SEP-991) client id is a *document* the user pointed us at, and
    // the SDK only consults `clientMetadataUrl` when this method answers
    // `undefined`. A registration left over from an earlier dynamic
    // registration would therefore make the configured URL permanently dead
    // weight — re-registering instead of using the identity the user chose.
    //
    // Answering `undefined` for *everything* broke CIMD outright: the SDK reads
    // the client id back through this method when it exchanges the code, and
    // refuses to exchange at all without one. So exactly the two identities that
    // belong to the current configuration are handed over, and nothing else:
    //  - the URL-based client id the SDK stored a step earlier, and
    //  - a registration made while this URL was configured, i.e. the dynamic
    //    registration the SDK falls back to when the authorization server does
    //    not advertise `client_id_metadata_document_supported`.
    const info = stored?.clientInformation;
    if (!info) return undefined;
    // A URL-based client id is a document, not a registration: there is no
    // redirect bound to it, so it stays usable on every port.
    if (info.client_id === cimd) return info;
    if (stored?.clientMetadataUrl === cimd) {
      return this.registrationMatchesRedirect(info, stored) ? info : undefined;
    }
    return undefined;
  }

  /**
   * Was this client registration made for the redirect we are listening on now?
   *
   * A loopback redirect carries a **random port per session** (RFC 8252 §7.3: the
   * authorization server must accept any port for `127.0.0.1`, but only for a
   * client whose registration covers loopback — and servers do compare the
   * registered string). Handing back a registration made on last session's port
   * therefore does not fail until the browser reaches the authorization endpoint,
   * where the user gets "redirect_uri is not registered for this client" with
   * nothing to click and no way to retry from Wave: the registration is stored, so
   * every later attempt reproduces the same page.
   *
   * Answering `undefined` instead makes the SDK register again for the port we
   * actually hold, and `saveClientInformation` overwrites the entry. The cost is
   * one registration per session on servers that key on the exact redirect (and a
   * client row accumulating server-side); the alternative costs the user the
   * login entirely.
   */
  private registrationMatchesRedirect(
    info: OAuthClientInformationMixed,
    stored: McpOAuthCredentials | undefined,
  ): boolean {
    const current = this.options.redirectUrl();
    // No listener right now: nothing to compare against, and the flow that asked
    // fails earlier with its own explanation (see `clientMetadata`).
    if (!current) return true;
    const currentUri = String(current);
    // What the server said it registered, when it said anything. RFC 7591 makes
    // `redirect_uris` part of a registration response, but servers differ in
    // whether they echo it — so a missing list is not evidence of a match.
    const declared = (info as { redirect_uris?: unknown }).redirect_uris;
    if (Array.isArray(declared) && declared.length > 0) {
      return declared.some(
        (uri) => typeof uri === "string" && sameRedirectUri(uri, currentUri),
      );
    }
    // Our own record of the redirect this registration was requested with.
    if (stored?.redirectUri !== undefined) {
      return sameRedirectUri(stored.redirectUri, currentUri);
    }
    // Nothing recorded (an entry written before this field existed). Keeping it
    // is the historical behaviour; the first re-registration records the URI and
    // later sessions are exact.
    return true;
  }

  async saveClientInformation(
    clientInformation: OAuthClientInformationMixed,
  ): Promise<void> {
    const redirect = this.options.redirectUrl();
    const currentRedirect = redirect ? String(redirect) : undefined;
    // A URL-based client id (SEP-991) is saved through this same hook but is not
    // a registration, so it must not carry a redirect marker: the next session
    // would otherwise think a document-based identity expired with the port.
    const isUrlBasedClientId =
      currentRedirect !== undefined &&
      clientInformation.client_id === this.options.client?.clientMetadataUrl;
    // What the server will actually compare against. Our own copy is recorded
    // regardless (see `redirectUri`), but a response naming a redirect we did not
    // ask for means the next browser hop dies on the server's page — worth one
    // line in the log, since by then the only visible symptom is a dead login.
    if (currentRedirect && !isUrlBasedClientId) {
      const declared = (clientInformation as { redirect_uris?: unknown })
        .redirect_uris;
      if (
        Array.isArray(declared) &&
        declared.length > 0 &&
        !declared.some(
          (uri) =>
            typeof uri === "string" && sameRedirectUri(uri, currentRedirect),
        )
      ) {
        this.options.logger?.warn(
          `MCP server ${this.options.serverName}: the registered redirect_uris (${declared
            .filter((uri): uri is string => typeof uri === "string")
            .join(
              ", ",
            )}) do not include the redirect this flow uses (${currentRedirect}); the authorization page will reject it`,
        );
      }
    }
    await this.patch((current) => ({
      ...current,
      clientInformation,
      // Which client identity this registration belongs to. A URL-based client
      // id and a dynamic registration both land here, and only this marker tells
      // a registration made under the current CIMD config apart from one that
      // predates it (see `clientInformation`).
      clientMetadataUrl: this.options.client?.clientMetadataUrl,
      redirectUri: isUrlBasedClientId ? undefined : currentRedirect,
    }));
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    const stored = await this.load();
    return stored?.tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    await this.patch((current) => ({
      ...current,
      tokens,
      expiresAt:
        typeof tokens.expires_in === "number" && tokens.expires_in > 0
          ? Date.now() + tokens.expires_in * 1000
          : undefined,
      // A verifier is single-use; keeping it past its exchange invites a replay
      // if the same code ever comes back.
      codeVerifier: undefined,
    }));
    this.verifier = undefined;
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    // Memory first: see `verifier`. The stored copy is a fallback for a flow
    // completed by another process, and the two can disagree when a second
    // session authorizes the same server at the same time.
    this.verifier = codeVerifier;
    await this.patch((current) => ({ ...current, codeVerifier }));
  }

  async codeVerifier(): Promise<string> {
    if (this.verifier) return this.verifier;
    const stored = await this.load();
    if (!stored?.codeVerifier) {
      throw new McpOAuthRejectedError(
        "找不到这次授权的 PKCE 校验值，请重新发起授权",
      );
    }
    return stored.codeVerifier;
  }

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    await this.patch((current) => ({
      ...current,
      discovery: state,
      discoveryAt: Date.now(),
    }));
  }

  /**
   * The cached discovery result, unless it has gone stale.
   *
   * The SDK reuses this to skip RFC 9728 / RFC 8414 probing entirely, so a cache
   * without an expiry pins the authorization server's endpoints for the life of
   * the entry: a server that moved to another issuer stays unreachable until the
   * user logs out (which is not a step anybody thinks to take for that).
   */
  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    const stored = await this.load();
    if (!stored?.discovery) return undefined;
    if (
      stored.discoveryAt !== undefined &&
      Date.now() - stored.discoveryAt > MCP_OAUTH_DISCOVERY_TTL_MS
    ) {
      return undefined;
    }
    return stored.discovery;
  }

  async invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery",
  ): Promise<void> {
    this.options.logger?.debug(
      `MCP OAuth credentials invalidated for ${this.options.serverName} (${scope})`,
    );
    // The in-memory copy is the authoritative one (see `verifier`); an
    // invalidation the server asked for has to reach it too.
    if (scope === "all" || scope === "verifier") this.verifier = undefined;
    await this.patch((current) => {
      if (scope === "all") return undefined;
      const next = { ...current };
      if (scope === "tokens") {
        next.tokens = undefined;
        next.expiresAt = undefined;
      }
      if (scope === "client") {
        next.clientInformation = undefined;
        next.clientMetadataUrl = undefined;
        next.redirectUri = undefined;
      }
      if (scope === "verifier") next.codeVerifier = undefined;
      if (scope === "discovery") next.discovery = undefined;
      return next;
    });
  }

  /**
   * RFC 8707 resource indicator, sent on **both** the authorization request and
   * the token request.
   *
   * Implementing this hook is what makes that unconditional: left to the SDK, the
   * `resource` parameter is only attached when the server publishes RFC 9728
   * metadata, and the spec says it must be there regardless of what the
   * authorization server supports. A server that publishes metadata is still
   * believed about *which* resource it is — but only after checking that what it
   * declares actually matches the endpoint we are talking to.
   */
  async validateResourceURL(
    serverUrl: string | URL,
    resource?: string,
  ): Promise<URL | undefined> {
    const requested = new URL(String(serverUrl));
    requested.hash = "";
    if (!resource) return requested;

    let declared: URL;
    try {
      declared = new URL(resource);
    } catch {
      throw new McpOAuthRejectedError(
        `资源元数据里的 resource 不是合法 URL：${resource}`,
      );
    }
    if (
      !checkResourceAllowed({
        requestedResource: requested,
        configuredResource: declared,
      })
    ) {
      throw new McpOAuthRejectedError(
        `资源元数据声明的 resource（${declared.origin}${declared.pathname}）与要连接的 MCP 服务器（${requested.origin}${requested.pathname}）不一致，已拒绝这次授权`,
      );
    }
    // `declared` only had to be a match; the value that travels as `resource`
    // is the MCP endpoint itself (RFC 8707 §2: the resource the token is for).
    // Sending what the PRM declared would hand out a token scoped to a broader
    // resource than the one we talk to.
    return requested;
  }

  /** The SDK hands us the URL it built; the browser is the user's move. */
  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    const issuer = this.cached?.discovery?.authorizationServerMetadata?.issuer;
    this.options.onAuthorizationRequired?.({
      serverName: this.options.serverName,
      authorizationUrl: authorizationUrl.href,
      issuer,
    });
  }

  /** Local view for status lines — never the tokens themselves. */
  async summary(): Promise<{
    hasTokens: boolean;
    hasClient: boolean;
    expiresAt?: number;
  }> {
    const stored = await this.load();
    return {
      hasTokens: !!stored?.tokens?.access_token,
      hasClient: !!(this.options.client?.clientId ?? stored?.clientInformation),
      expiresAt: stored?.expiresAt,
    };
  }

  private async load(): Promise<McpOAuthCredentials | undefined> {
    // The instance's copy wins while it holds a change the file never received
    // (see `unsaved`); for everything else the file is the shared truth.
    if (this.unsaved) return this.cached;
    this.cached = await this.options.store.get(this.key);
    return this.cached;
  }

  private async patch(
    updater: (current: McpOAuthCredentials) => McpOAuthCredentials | undefined,
  ): Promise<void> {
    const seed = (current?: McpOAuthCredentials): McpOAuthCredentials =>
      current ?? { serverUrl: this.options.serverUrl, updatedAt: Date.now() };
    try {
      // The updater runs against whatever is on disk *now*, not against this
      // instance's copy: two processes (a daemon session and the panel) can hold
      // the same server, and a blind overwrite would drop the other's write.
      this.cached = await this.options.store.update(
        this.key,
        {
          serverName: this.options.serverName,
          serverUrl: this.options.serverUrl,
        },
        (current) => updater(seed(current)),
      );
      this.unsaved = false;
    } catch (error) {
      // A credential file that cannot be written (read-only HOME, full disk) may
      // only cost "the grant is not saved". Letting the failure escape turns
      // every dial of this server into a plain error with no way forward — the
      // dial dies inside the authorization flow, before a URL ever exists. The
      // store has already logged the path and the system's reason.
      if (this.options.persistStrictly) throw error;
      // Rebuild the value the write would have produced, without the write, and
      // make it authoritative for this instance: the flow keeps the credential it
      // just obtained, the file keeps whatever was already in it.
      this.cached = updater(
        seed(
          this.unsaved ? this.cached : await this.options.store.get(this.key),
        ),
      );
      this.unsaved = true;
      this.options.logger?.warn(
        `MCP server ${this.options.serverName}: could not save OAuth credentials to ${this.options.store.path}; this session keeps using its copy in memory, but nothing was written: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
