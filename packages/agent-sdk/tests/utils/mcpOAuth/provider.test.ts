import { describe, it, expect, vi, beforeEach } from "vitest";
import type { OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import {
  WaveOAuthProvider,
  MCP_OAUTH_DISCOVERY_TTL_MS,
  type WaveOAuthProviderOptions,
} from "@/utils/mcpOAuth/provider.js";
import { mcpOAuthKey } from "@/utils/mcpOAuth/store.js";
import type {
  McpOAuthCredentials,
  McpOAuthStore,
} from "@/utils/mcpOAuth/store.js";

const SERVER_URL = "https://mcp.plane.so/http/mcp";

/** In-memory stand-in for the on-disk store (that one has its own suite). */
class FakeStore {
  readonly path = "/fake/wave/mcp-oauth.json";
  readonly entries = new Map<string, McpOAuthCredentials>();

  async get(key: string): Promise<McpOAuthCredentials | undefined> {
    return this.entries.get(key);
  }

  async update(
    key: string,
    meta: { serverName: string; serverUrl: string },
    updater: (
      current: McpOAuthCredentials | undefined,
    ) => McpOAuthCredentials | undefined,
  ): Promise<McpOAuthCredentials | undefined> {
    const next = updater(this.entries.get(key));
    if (next)
      this.entries.set(key, {
        ...next,
        serverName: meta.serverName,
        serverUrl: meta.serverUrl,
        updatedAt: Date.now(),
      });
    else this.entries.delete(key);
    return this.entries.get(key);
  }

  async remove(key: string): Promise<void> {
    this.entries.delete(key);
  }

  /**
   * The real store's contract: exact name for entries that record an owner, the
   * (sanitized, truncated) name segment only as the fallback when no endpoint is
   * known, and the count of entries kept because they could not be attributed.
   */
  async removeByServer(name: string, serverUrl?: string): Promise<number> {
    let kept = 0;
    for (const [key, entry] of Array.from(this.entries.entries())) {
      let owner = entry.serverName;
      if (owner === undefined) {
        const segmentMatches = key.startsWith(`${name}|`);
        const exact =
          serverUrl !== undefined && key === mcpOAuthKey(name, serverUrl);
        owner =
          exact || (serverUrl === undefined && segmentMatches)
            ? name
            : undefined;
        if (owner === undefined && segmentMatches) kept += 1;
      }
      if (owner === name) this.entries.delete(key);
    }
    return kept;
  }
}

const REDIRECT = "http://127.0.0.1:43210/callback";
/** A CIMD (SEP-991) client id: a document URL, used as the `client_id` itself. */
const META_URL = "https://wave.example/oauth/client.json";

describe("WaveOAuthProvider", () => {
  let store: FakeStore;

  const makeProvider = (
    options: {
      redirectUrl?: string | undefined;
      client?: {
        clientId?: string;
        clientSecret?: string;
        scopes?: string;
        clientMetadataUrl?: string;
      };
      persistStrictly?: boolean;
      logger?: WaveOAuthProviderOptions["logger"];
      onAuthorizationRequired?: (pending: {
        serverName: string;
        authorizationUrl: string;
        issuer?: string;
      }) => void;
    } = {},
  ) =>
    new WaveOAuthProvider({
      serverName: "plane",
      serverUrl: SERVER_URL,
      store: store as unknown as McpOAuthStore,
      redirectUrl: () =>
        "redirectUrl" in options ? options.redirectUrl : REDIRECT,
      client: options.client,
      persistStrictly: options.persistStrictly,
      logger: options.logger,
      onAuthorizationRequired: options.onAuthorizationRequired,
    });

  beforeEach(() => {
    store = new FakeStore();
  });

  describe("client identity", () => {
    it("declares itself a public native client on the loopback redirect", () => {
      const provider = makeProvider();
      expect(provider.clientMetadata).toMatchObject({
        redirect_uris: [REDIRECT],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      });
      // No secret can be kept from a local user, so we never ask for one
      // (the SDK's schema drops unknown keys, hence the explicit read).
      expect(
        (provider.clientMetadata as { client_secret?: string }).client_secret,
      ).toBeUndefined();
    });

    it("passes the configured scope through to registration and the AS", () => {
      const provider = makeProvider({ client: { scopes: "read write" } });
      expect(provider.clientMetadata.scope).toBe("read write");
    });

    it("refuses to describe itself before the callback listener is up", () => {
      const provider = makeProvider({ redirectUrl: undefined });
      expect(() => provider.clientMetadata).toThrow(/回调端口/);
    });

    it("prefers a pre-registered client over anything on disk", async () => {
      const provider = makeProvider({
        client: { clientId: "pre-registered", clientSecret: "s3cret" },
      });
      await provider.saveClientInformation({
        client_id: "dynamically-registered",
      });

      await expect(provider.clientInformation()).resolves.toEqual({
        client_id: "pre-registered",
        client_secret: "s3cret",
      });
    });

    it("falls back to the dynamically registered client", async () => {
      const provider = makeProvider();
      await provider.saveClientInformation({ client_id: "dcr-client" });
      await expect(provider.clientInformation()).resolves.toEqual({
        client_id: "dcr-client",
      });
    });

    it("stops reporting a registration made before a metadata URL was configured", async () => {
      // The SDK only reads `clientMetadataUrl` when this method answers
      // `undefined`. A DCR registration left on disk from before the user pinned
      // a metadata document would otherwise make that document dead weight: the
      // flow keeps re-registering instead of using the identity they chose.
      await makeProvider().saveClientInformation({ client_id: "dcr-client" });

      const provider = makeProvider({
        client: { clientMetadataUrl: META_URL },
      });

      await expect(provider.clientInformation()).resolves.toBeUndefined();
    });

    it("hands the CIMD client id back so the code exchange can run", async () => {
      // The SDK stores `{ client_id: <metadata URL> }` on the authorization leg and
      // reads it back through this method when it exchanges the code — and it
      // refuses to exchange at all without client information. Answering
      // `undefined` there made every server with a configured metadata document
      // impossible to authorize.
      const provider = makeProvider({
        client: { clientMetadataUrl: META_URL },
      });
      await provider.saveClientInformation({ client_id: META_URL });

      await expect(provider.clientInformation()).resolves.toEqual({
        client_id: META_URL,
      });
    });

    it("keeps the registration the authorization server fell back to", async () => {
      // `client_id_metadata_document_supported` is the server's call: when it is
      // missing, the SDK registers dynamically *even though* a metadata URL is
      // configured. That registration was made under the current config, so the
      // exchange has to get it back.
      const provider = makeProvider({
        client: { clientMetadataUrl: META_URL },
      });
      await provider.saveClientInformation({ client_id: "dcr-fallback" });

      await expect(provider.clientInformation()).resolves.toEqual({
        client_id: "dcr-fallback",
      });
    });

    it("exposes a SEP-991 metadata URL only when configured", () => {
      expect(makeProvider().clientMetadataUrl).toBeUndefined();
      expect(
        makeProvider({
          client: { clientMetadataUrl: "https://wave.example/client.json" },
        }).clientMetadataUrl,
      ).toBe("https://wave.example/client.json");
    });
  });

  describe("loopback redirect port changes between sessions", () => {
    const KEY = mcpOAuthKey("plane", SERVER_URL);
    /** The port a previous session happened to listen on. */
    const OTHER_PORT = "http://127.0.0.1:39365/callback";

    it("stops reporting a registration made on another port", async () => {
      // RFC 8252 §7.3 lets the authorization server accept any port on
      // 127.0.0.1, but servers still compare the registered string. Handing back
      // last session's registration does not fail here — it fails in the
      // browser, on "redirect_uri is not registered for this client", and since
      // the registration is on disk every later attempt reproduces that page.
      // Answering undefined makes the SDK register again for the port we hold.
      await makeProvider({ redirectUrl: OTHER_PORT }).saveClientInformation({
        client_id: "dcr-client",
        redirect_uris: [OTHER_PORT],
      });

      await expect(makeProvider().clientInformation()).resolves.toBeUndefined();
    });

    it("hands back a registration made for the port we hold", async () => {
      // The same session that registered: the exchange reads the client id back
      // through `clientInformation`, and it refuses to exchange without one.
      const provider = makeProvider();
      await provider.saveClientInformation({
        client_id: "dcr-client",
        redirect_uris: [REDIRECT],
      });

      await expect(provider.clientInformation()).resolves.toEqual({
        client_id: "dcr-client",
        redirect_uris: [REDIRECT],
      });
    });

    it("records the redirect itself, for servers that echo no redirect_uris", async () => {
      // RFC 7591 makes `redirect_uris` part of a registration response, but
      // servers differ in whether they echo it — so a missing list cannot be
      // read as "matches", and our own record decides instead.
      await makeProvider({ redirectUrl: OTHER_PORT }).saveClientInformation({
        client_id: "dcr-client",
      });
      expect(store.entries.get(KEY)?.redirectUri).toBe(OTHER_PORT);

      await expect(
        makeProvider({ redirectUrl: OTHER_PORT }).clientInformation(),
      ).resolves.toEqual({ client_id: "dcr-client" });
      await expect(makeProvider().clientInformation()).resolves.toBeUndefined();
    });

    it("keeps an entry written before the port was recorded", async () => {
      // The historical behaviour: nothing recorded, nothing to compare, and the
      // first re-registration records the URI so later sessions are exact.
      await store.update(
        KEY,
        { serverName: "plane", serverUrl: SERVER_URL },
        () => ({
          serverUrl: SERVER_URL,
          updatedAt: Date.now(),
          clientInformation: { client_id: "legacy" },
        }),
      );

      await expect(makeProvider().clientInformation()).resolves.toEqual({
        client_id: "legacy",
      });
    });

    it("keeps a CIMD identity across ports: a document is not a registration", async () => {
      const provider = makeProvider({
        client: { clientMetadataUrl: META_URL },
        redirectUrl: OTHER_PORT,
      });
      await provider.saveClientInformation({ client_id: META_URL });
      // No redirect marker: a URL-based client id is not bound to a port.
      expect(store.entries.get(KEY)?.redirectUri).toBeUndefined();

      await expect(
        makeProvider({
          client: { clientMetadataUrl: META_URL },
          redirectUrl: REDIRECT,
        }).clientInformation(),
      ).resolves.toEqual({ client_id: META_URL });
    });

    it("warns when the server registered a redirect we did not ask for", async () => {
      // By the time this bites, the only visible symptom is a dead login page,
      // so the diagnosis has to be written down when the response arrives.
      const logger = {
        error: vi.fn(),
        warn: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
      };
      await makeProvider({ logger }).saveClientInformation({
        client_id: "dcr-client",
        redirect_uris: ["http://127.0.0.1:39999/callback"],
      });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      const line = String(logger.warn.mock.calls[0]?.[0]);
      expect(line).toContain("39999");
      expect(line).toContain("43210");
    });

    it("stays quiet when the registered redirect is the one we use", async () => {
      const logger = {
        error: vi.fn(),
        warn: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
      };
      await makeProvider({ logger }).saveClientInformation({
        client_id: "dcr-client",
        redirect_uris: [REDIRECT],
      });

      expect(logger.warn).not.toHaveBeenCalled();
    });
  });
  describe("state", () => {
    it("is long, random and never repeated", () => {
      const provider = makeProvider();
      const first = provider.state();
      const second = provider.state();
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      expect(first).not.toBe(second);
    });
  });

  describe("resource indicator (RFC 8707)", () => {
    it("always sends the MCP endpoint itself when nothing is declared", async () => {
      const provider = makeProvider();
      const resource = await provider.validateResourceURL(SERVER_URL + "#hash");
      expect(resource?.href).toBe(SERVER_URL);
    });

    it("believes a declared resource that matches the endpoint", async () => {
      const provider = makeProvider();
      const resource = await provider.validateResourceURL(
        SERVER_URL,
        "https://mcp.plane.so/http/mcp",
      );
      expect(resource?.href).toBe("https://mcp.plane.so/http/mcp");
    });

    it("sends the endpoint itself, not the wider resource the server declared", async () => {
      // RFC 8707 §2: `resource` names the resource the token is for. A PRM that
      // declares the whole origin only proves the endpoint belongs to it — the
      // token must still be scoped to the MCP endpoint we actually talk to.
      const provider = makeProvider();
      const resource = await provider.validateResourceURL(
        SERVER_URL,
        "https://mcp.plane.so/",
      );
      expect(resource?.href).toBe(SERVER_URL);
    });

    it("refuses a declared resource pointing somewhere else", async () => {
      const provider = makeProvider();
      await expect(
        provider.validateResourceURL(SERVER_URL, "https://evil.example/mcp"),
      ).rejects.toThrow(/resource/);
    });
  });

  // A daemon hosts several sessions; each has its own provider pointed at the
  // same server, so the store slot for the PKCE verifier is shared state.
  describe("PKCE verifier", () => {
    it("keeps the flow's own verifier even when another session overwrites the slot", async () => {
      const provider = makeProvider();
      await provider.saveCodeVerifier("verifier-mine");

      // What a second session authorizing the same server does to the shared
      // entry: same key, its own verifier.
      const entry = store.entries.get(mcpOAuthKey("plane", SERVER_URL));
      if (!entry) throw new Error("nothing was stored");
      entry.codeVerifier = "verifier-theirs";

      await expect(provider.codeVerifier()).resolves.toBe("verifier-mine");
    });

    it("forgets it once the exchange is done, and is single-use", async () => {
      const provider = makeProvider();
      await provider.saveCodeVerifier("verifier-1");
      await provider.saveTokens({ access_token: "a", token_type: "Bearer" });

      await expect(provider.codeVerifier()).rejects.toThrow(/PKCE/);
    });

    it("drops the in-memory copy when the server invalidates credentials", async () => {
      const provider = makeProvider();
      await provider.saveCodeVerifier("verifier-1");

      await provider.invalidateCredentials("all");

      await expect(provider.codeVerifier()).rejects.toThrow(/PKCE/);
      await expect(provider.tokens()).resolves.toBeUndefined();
    });
  });

  describe("tokens", () => {
    it("records an expiry so a later dial can refresh first", async () => {
      const provider = makeProvider();
      const before = Date.now();
      await provider.saveCodeVerifier("verifier-1");
      await provider.saveTokens({
        access_token: "access-1",
        token_type: "Bearer",
        expires_in: 60,
        refresh_token: "refresh-1",
      });

      const stored = await provider.tokens();
      expect(stored?.access_token).toBe("access-1");
      const summary = await provider.summary();
      expect(summary.hasTokens).toBe(true);
      expect(summary.expiresAt).toBeGreaterThanOrEqual(before + 60_000);
      // The verifier is single-use: it must not survive the exchange.
      await expect(provider.codeVerifier()).rejects.toThrow(/PKCE/);
    });

    it("does not invent an expiry when the server omits expires_in", async () => {
      const provider = makeProvider();
      await provider.saveTokens({ access_token: "a", token_type: "Bearer" });
      expect((await provider.summary()).expiresAt).toBeUndefined();
    });
  });

  describe("discovery cache", () => {
    const DISCOVERY = {
      authorizationServerUrl: "https://as.plane.so",
      authorizationServerMetadata: {
        issuer: "https://as.plane.so",
        authorization_endpoint: "https://as.plane.so/authorize",
        token_endpoint: "https://as.plane.so/token",
        response_types_supported: ["code"],
      },
    } as unknown as OAuthDiscoveryState;

    it("hands the SDK its cached discovery result", async () => {
      const provider = makeProvider();
      await provider.saveDiscoveryState(DISCOVERY);

      await expect(provider.discoveryState()).resolves.toMatchObject({
        authorizationServerUrl: "https://as.plane.so",
      });
      expect(
        store.entries.get(mcpOAuthKey("plane", SERVER_URL))?.serverName,
      ).toBe("plane");
    });

    it("re-probes once the cache is older than the TTL", async () => {
      // A cached issuer pins the authorization server for the life of the entry:
      // a server that moved would stay unreachable until the user logged out,
      // which nobody thinks to do for that.
      const provider = makeProvider();
      await provider.saveDiscoveryState(DISCOVERY);

      const entry = store.entries.get(mcpOAuthKey("plane", SERVER_URL));
      if (!entry) throw new Error("nothing was stored");
      entry.discoveryAt = Date.now() - MCP_OAUTH_DISCOVERY_TTL_MS - 1;

      await expect(provider.discoveryState()).resolves.toBeUndefined();
    });
  });

  describe("invalidateCredentials", () => {
    it("drops tokens but keeps the client registration", async () => {
      const provider = makeProvider();
      await provider.saveClientInformation({ client_id: "dcr-client" });
      await provider.saveTokens({ access_token: "a", token_type: "Bearer" });

      await provider.invalidateCredentials("tokens");

      await expect(provider.tokens()).resolves.toBeUndefined();
      await expect(provider.clientInformation()).resolves.toEqual({
        client_id: "dcr-client",
      });
    });

    it("drops the whole entry for scope all", async () => {
      const provider = makeProvider();
      await provider.saveClientInformation({ client_id: "dcr-client" });
      await provider.saveTokens({ access_token: "a", token_type: "Bearer" });

      await provider.invalidateCredentials("all");

      expect(store.entries.has(mcpOAuthKey("plane", SERVER_URL))).toBe(false);
      const summary = await provider.summary();
      expect(summary.hasTokens).toBe(false);
      expect(summary.hasClient).toBe(false);
    });
  });

  describe("redirectToAuthorization", () => {
    it("hands the URL (and the discovered issuer) to the owner", async () => {
      const onAuthorizationRequired = vi.fn();
      const provider = makeProvider({ onAuthorizationRequired });
      await provider.saveDiscoveryState({
        authorizationServerUrl: "https://as.plane.so",
        authorizationServerMetadata: {
          issuer: "https://as.plane.so",
          authorization_endpoint: "https://as.plane.so/authorize",
          token_endpoint: "https://as.plane.so/token",
          response_types_supported: ["code"],
        },
      } as unknown as OAuthDiscoveryState);

      await provider.redirectToAuthorization(
        new URL("https://as.plane.so/authorize?state=abc123"),
      );

      expect(onAuthorizationRequired).toHaveBeenCalledWith({
        serverName: "plane",
        authorizationUrl: "https://as.plane.so/authorize?state=abc123",
        issuer: "https://as.plane.so",
      });
    });
  });

  // A read-only HOME (or a full disk) may only cost "the grant is not saved". Left
  // to escape, the write failure kills the dial inside the authorization flow —
  // before an authorization URL exists — and the server reads as broken with no
  // way forward.
  describe("credential file that cannot be written", () => {
    const breakDisk = (): void => {
      store.update = vi.fn(async () => {
        throw new Error(
          "无法保存 MCP 授权凭据：/fake/wave/mcp-oauth.json 写入失败（EACCES: permission denied）",
        );
      });
    };

    it("does not fail a dial when the file cannot be written", async () => {
      const provider = makeProvider();
      breakDisk();

      // The SDK calls several of these inside one flow; none may throw.
      await expect(
        provider.saveDiscoveryState({
          authorizationServerUrl: "https://as.plane.so",
        } as unknown as OAuthDiscoveryState),
      ).resolves.toBeUndefined();
      await expect(
        provider.saveClientInformation({ client_id: "dcr-client" }),
      ).resolves.toBeUndefined();
      await expect(
        provider.saveTokens({ access_token: "a", token_type: "Bearer" }),
      ).resolves.toBeUndefined();
      // And the copy is actually readable afterwards: the reads re-read the file
      // on every call, so without the unsaved copy winning, the grant the flow
      // just obtained would be missing here — the next request would go out with
      // no token, the server would answer 401, and a read-only HOME would keep
      // opening authorizations.
      await expect(provider.tokens()).resolves.toEqual({
        access_token: "a",
        token_type: "Bearer",
      });
      await expect(
        provider.saveClientInformation({ client_id: "after-the-failure" }),
      ).resolves.toBeUndefined();
      await expect(provider.clientInformation()).resolves.toEqual({
        client_id: "after-the-failure",
      });

      // An invalidation is a write too: it must take effect in memory even when
      // it never reaches the disk.
      await expect(
        provider.invalidateCredentials("all"),
      ).resolves.toBeUndefined();
      await expect(provider.tokens()).resolves.toBeUndefined();
    });

    it("fails loudly for an explicit authorization, which promises a saved token", async () => {
      const provider = makeProvider({ persistStrictly: true });
      breakDisk();

      await expect(
        provider.saveTokens({ access_token: "a", token_type: "Bearer" }),
      ).rejects.toThrow(/无法保存 MCP 授权凭据/);
    });
  });
});
