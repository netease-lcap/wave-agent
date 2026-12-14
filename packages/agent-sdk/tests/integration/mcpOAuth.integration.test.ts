/**
 * End-to-end MCP OAuth against a **local fake authorization server**:
 * 401 → authorization URL → code → token → `tools/list` → expiry → refresh.
 *
 * Everything is real except the remote party — a real `http` server on
 * 127.0.0.1, the real SDK transport, the real loopback callback listener, the
 * real credential file. No network, no mock of the code under test.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer } from "http";
import type { IncomingMessage, Server, ServerResponse } from "http";
import type { AddressInfo } from "net";
import { mkdtemp, readFile, rm, stat, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { createHash, randomUUID } from "crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpOAuthService } from "@/utils/mcpOAuth/service.js";
import { mcpOAuthKey } from "@/utils/mcpOAuth/store.js";

interface IssuedCode {
  challenge: string;
  redirectUri: string;
  resource?: string;
}

interface FakeAs {
  base: string;
  mcpUrl: string;
  clientId: string | null;
  redirectUris: string[];
  codes: Map<string, IssuedCode>;
  accessTokens: Set<string>;
  refreshTokens: Set<string>;
  authorizationRequests: URL[];
  tokenRequests: Array<Record<string, string>>;
  registrationRequests: Array<Record<string, unknown>>;
  /** Pretend every issued access token has expired. */
  expireAccessTokens: () => void;
}

const isWindows = process.platform === "win32";

const s256 = (verifier: string): string =>
  createHash("sha256").update(verifier).digest("base64url");

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let body = "";
    req.setEncoding("utf-8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      resolve(body);
    });
    req.on("error", reject);
  });
}

function json(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function startFakeAs(): Promise<{ as: FakeAs; server: Server }> {
  const as: FakeAs = {
    base: "",
    mcpUrl: "",
    clientId: null,
    redirectUris: [],
    codes: new Map(),
    accessTokens: new Set(),
    refreshTokens: new Set(),
    authorizationRequests: [],
    tokenRequests: [],
    registrationRequests: [],
    expireAccessTokens: () => as.accessTokens.clear(),
  };

  let issued = 0;
  const issueTokens = (): Record<string, unknown> => {
    issued += 1;
    const accessToken = "access-" + issued;
    const refreshToken = "refresh-" + issued;
    as.accessTokens.add(accessToken);
    as.refreshTokens.add(refreshToken);
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: refreshToken,
      scope: "mcp",
    };
  };

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", as.base || "http://127.0.0.1");
      const path = url.pathname;

      // ── RFC 9728 Protected Resource Metadata ──────────────────────────
      if (
        path === "/.well-known/oauth-protected-resource" ||
        path === "/.well-known/oauth-protected-resource/mcp"
      ) {
        json(res, 200, {
          resource: as.mcpUrl,
          authorization_servers: [as.base],
          bearer_methods_supported: ["header"],
        });
        return;
      }

      // ── RFC 8414 / OIDC authorization-server metadata ─────────────────
      if (
        path === "/.well-known/oauth-authorization-server" ||
        path === "/.well-known/openid-configuration"
      ) {
        json(res, 200, {
          issuer: as.base,
          authorization_endpoint: as.base + "/authorize",
          token_endpoint: as.base + "/token",
          registration_endpoint: as.base + "/register",
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          scopes_supported: ["mcp"],
        });
        return;
      }

      // ── RFC 7591 dynamic client registration ─────────────────────────
      if (path === "/register" && req.method === "POST") {
        const body = JSON.parse(await readBody(req)) as {
          redirect_uris?: string[];
          token_endpoint_auth_method?: string;
        };
        as.registrationRequests.push(body as Record<string, unknown>);
        as.clientId = "wave-test-client";
        as.redirectUris = body.redirect_uris ?? [];
        json(res, 201, {
          client_id: as.clientId,
          redirect_uris: as.redirectUris,
          token_endpoint_auth_method: "none",
          client_id_issued_at: Math.floor(Date.now() / 1000),
        });
        return;
      }

      // ── Authorization endpoint ───────────────────────────────────────
      if (path === "/authorize") {
        as.authorizationRequests.push(url);
        const redirectUri = url.searchParams.get("redirect_uri") ?? "";
        const code = randomUUID();
        as.codes.set(code, {
          challenge: url.searchParams.get("code_challenge") ?? "",
          redirectUri,
          resource: url.searchParams.get("resource") ?? undefined,
        });
        const location =
          redirectUri +
          "?code=" +
          encodeURIComponent(code) +
          "&state=" +
          encodeURIComponent(url.searchParams.get("state") ?? "") +
          "&iss=" +
          encodeURIComponent(as.base) +
          "&redirect_uri=" +
          encodeURIComponent(redirectUri);
        res.writeHead(302, { location });
        res.end();
        return;
      }

      // ── Token endpoint ───────────────────────────────────────────────
      if (path === "/token" && req.method === "POST") {
        const raw = await readBody(req);
        const body: Record<string, string> = {};
        for (const [key, value] of new URLSearchParams(raw)) body[key] = value;
        as.tokenRequests.push(body);

        if (body.grant_type === "authorization_code") {
          const issuedCode = as.codes.get(body.code ?? "");
          if (!issuedCode) {
            json(res, 400, { error: "invalid_grant" });
            return;
          }
          as.codes.delete(body.code ?? "");
          if (s256(body.code_verifier ?? "") !== issuedCode.challenge) {
            json(res, 400, {
              error: "invalid_grant",
              error_description: "pkce",
            });
            return;
          }
          json(res, 200, issueTokens());
          return;
        }

        if (body.grant_type === "refresh_token") {
          if (!as.refreshTokens.has(body.refresh_token ?? "")) {
            json(res, 400, { error: "invalid_grant" });
            return;
          }
          // Rotation: the old refresh token dies with the old access token.
          as.refreshTokens.delete(body.refresh_token ?? "");
          for (const token of Array.from(as.accessTokens)) {
            as.accessTokens.delete(token);
          }
          json(res, 200, issueTokens());
          return;
        }

        json(res, 400, { error: "unsupported_grant_type" });
        return;
      }

      // ── The MCP endpoint itself ──────────────────────────────────────
      if (path === "/mcp") {
        if (req.method === "GET") {
          // No server-push stream: 405 is the SDK's "not offered" answer.
          res.writeHead(405, { allow: "POST" });
          res.end();
          return;
        }
        const authorization = req.headers.authorization ?? "";
        const token = authorization.replace(/^Bearer\s+/i, "");
        if (!as.accessTokens.has(token)) {
          res.writeHead(401, {
            "www-authenticate":
              'Bearer resource_metadata="' +
              as.base +
              '/.well-known/oauth-protected-resource", scope="mcp"',
          });
          res.end();
          return;
        }

        const message = JSON.parse(await readBody(req)) as {
          id?: string | number;
          method?: string;
          params?: { protocolVersion?: string };
        };
        if (!message.method) {
          res.writeHead(202);
          res.end();
          return;
        }
        if (message.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }
        if (message.method === "initialize") {
          json(res, 200, {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "fake-mcp", version: "1.0.0" },
            },
          });
          return;
        }
        if (message.method === "tools/list") {
          json(res, 200, {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              tools: [
                {
                  name: "ping",
                  description: "answers pong",
                  inputSchema: { type: "object", properties: {} },
                },
              ],
            },
          });
          return;
        }
        json(res, 200, {
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: "Method not found" },
        });
        return;
      }

      res.writeHead(404);
      res.end();
    })().catch(() => {
      res.writeHead(500);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  as.base = "http://127.0.0.1:" + address.port;
  as.mcpUrl = as.base + "/mcp";
  return { as, server };
}

describe("MCP OAuth end to end (fake authorization server)", () => {
  let as: FakeAs;
  let server: Server;
  let service: McpOAuthService;
  let dir: string;

  beforeAll(async () => {
    const started = await startFakeAs();
    as = started.as;
    server = started.server;
    dir = await mkdtemp(join(tmpdir(), "wave-mcp-oauth-"));
    service = new McpOAuthService({
      storePath: join(dir, "mcp-oauth.json"),
      flowTimeoutMs: 10_000,
    });
  });

  afterAll(async () => {
    await service?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  /**
   * One real dial, built the way `McpManager` builds it: `prepare()` first (that
   * is what puts the loopback listener up and reuses the cached provider), then
   * a transport that carries it.
   */
  const dial = async (serverName = "fake"): Promise<Client> => {
    const provider = await service.prepare(serverName, as.mcpUrl);
    if (!provider) throw new Error("no auth provider");
    const transport = new StreamableHTTPClientTransport(new URL(as.mcpUrl), {
      authProvider: provider,
    });
    const client = new Client(
      { name: "wave-test", version: "1.0.0" },
      { capabilities: {} },
    );
    await client.connect(transport);
    return client;
  };

  it("walks the whole chain, then refreshes after the token dies", async () => {
    const provider = await service.prepare("fake", as.mcpUrl);
    expect(provider).toBeDefined();

    // ── 1. First dial: the server refuses us, and an authorization starts ─
    await expect(dial()).rejects.toThrow();

    const pending = service.authState("fake");
    expect(pending.pending).toBe(true);
    expect(pending.url).toBeDefined();

    // Discovery, registration and PIP: the authorization request must carry
    // PKCE and the canonical resource indicator (RFC 8707).
    expect(as.registrationRequests).toHaveLength(1);
    expect(as.registrationRequests[0].token_endpoint_auth_method).toBe("none");
    const registeredRedirects = as.registrationRequests[0]
      .redirect_uris as string[];
    expect(registeredRedirects[0]).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/callback$/,
    );

    const authorizationUrl = new URL(pending.url as string);
    expect(authorizationUrl.searchParams.get("resource")).toBe(as.mcpUrl);
    expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe(
      "S256",
    );
    expect(authorizationUrl.searchParams.get("code_challenge")).toBeTruthy();
    expect(authorizationUrl.searchParams.get("response_type")).toBe("code");
    expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(
      registeredRedirects[0],
    );
    expect(authorizationUrl.searchParams.get("client_id")).toBe(
      "wave-test-client",
    );
    expect(authorizationUrl.searchParams.get("state")).toBeTruthy();

    // ── 2. The user authorizes; the callback comes back to a machine without
    // a browser sharing this loopback port, so it is pasted in. ──────────
    const authorizeResponse = await fetch(pending.url as string, {
      redirect: "manual",
    });
    expect(authorizeResponse.status).toBe(302);
    const callbackUrl = authorizeResponse.headers.get("location") as string;
    expect(callbackUrl.startsWith(registeredRedirects[0])).toBe(true);

    await expect(
      service.completeWithPastedValue("fake", callbackUrl),
    ).resolves.toEqual({ ok: true });
    expect(service.authState("fake").pending).toBe(false);

    // The code was exchanged with PKCE and the same resource indicator.
    expect(as.tokenRequests).toHaveLength(1);
    expect(as.tokenRequests[0].grant_type).toBe("authorization_code");
    expect(as.tokenRequests[0].resource).toBe(as.mcpUrl);
    expect(as.tokenRequests[0].client_id).toBe("wave-test-client");

    // ── 3. Credentials land in a user-only file, without the PKCE verifier ─
    const storePath = join(dir, "mcp-oauth.json");
    // POSIX modes only: NTFS ignores chmod and the file already lives inside the
    // user profile there, so there is no number worth asserting.
    if (!isWindows) {
      const mode = (await stat(storePath)).mode & 0o777;
      expect(mode).toBe(0o600);
    }
    const stored = await readFile(storePath, "utf-8");
    expect(stored).toContain("access_token");
    expect(stored).not.toContain("codeVerifier");

    // ── 4. Zero configuration from here: the same stored grant connects ───
    const client = await dial();
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toEqual(["ping"]);
    await client.close();
    expect(as.tokenRequests).toHaveLength(1);

    // ── 5. The access token dies; the next dial refreshes instead of asking ─
    as.expireAccessTokens();
    const refreshed = await dial();
    const refreshedTools = await refreshed.listTools();
    expect(refreshedTools.tools.map((tool) => tool.name)).toEqual(["ping"]);
    await refreshed.close();

    const refreshRequests = as.tokenRequests.filter(
      (request) => request.grant_type === "refresh_token",
    );
    expect(refreshRequests).toHaveLength(1);
    expect(refreshRequests[0].resource).toBe(as.mcpUrl);

    // ── 6. Logout forgets the grant, and the next dial needs authorization ─
    await service.logout("fake");
    expect(JSON.parse(await readFile(storePath, "utf-8")).servers).toEqual({});

    await expect(dial()).rejects.toThrow();
    expect(service.authState("fake").pending).toBe(true);
  }, 60_000);

  // A token the authorization server issued without `expires_in` and without a
  // refresh token: nothing on disk can say whether it is still good, and only the
  // server can. It refuses the token, so the flow has to run again — "no recorded
  // expiry" must not become "presumed authorized" (the login command's
  // `alreadyAuthorized` answer is about the *file*, never about a dial).
  it("authorizes again when a token with no recorded expiry is refused", async () => {
    const storePath = join(dir, "mcp-oauth.json");
    const serverName = "stale";
    const staleToken = "issued-without-expiry";
    await writeFile(
      storePath,
      JSON.stringify({
        version: 1,
        servers: {
          [mcpOAuthKey(serverName, as.mcpUrl)]: {
            serverName,
            serverUrl: as.mcpUrl,
            clientInformation: { client_id: "wave-test-client" },
            tokens: { access_token: staleToken, token_type: "Bearer" },
            updatedAt: Date.now(),
          },
        },
      }),
    );
    const tokenRequestsBefore = as.tokenRequests.length;

    const provider = await service.prepare(serverName, as.mcpUrl);
    if (!provider) throw new Error("no auth provider");
    // The transport attaches the stored token as-is, without asking the file
    // whether it looks expired: there is nothing to ask.
    expect((await provider.tokens())?.access_token).toBe(staleToken);
    const transport = new StreamableHTTPClientTransport(new URL(as.mcpUrl), {
      authProvider: provider,
    });
    const client = new Client(
      { name: "wave-test", version: "1.0.0" },
      { capabilities: {} },
    );
    await expect(client.connect(transport)).rejects.toThrow();

    // The 401 turned into a real authorization request, and no refresh was
    // attempted with a grant that has none.
    const state = service.authState(serverName);
    expect(state.pending).toBe(true);
    expect(state.url).toBeDefined();
    // A fresh authorization request, not a leftover: it carries a new state
    // value and the resource indicator the dial is for.
    const authorizationUrl = new URL(state.url as string);
    expect(authorizationUrl.searchParams.get("resource")).toBe(as.mcpUrl);
    expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe(
      "S256",
    );
    expect(
      as.tokenRequests
        .slice(tokenRequestsBefore)
        .filter((request) => request.grant_type === "refresh_token"),
    ).toEqual([]);

    // And the flow it opened is the ordinary one: authorize, paste the callback,
    // and the same server answers with tools.
    const authorizeResponse = await fetch(state.url as string, {
      redirect: "manual",
    });
    const callbackUrl = authorizeResponse.headers.get("location") as string;
    await expect(
      service.completeWithPastedValue(serverName, callbackUrl),
    ).resolves.toEqual({ ok: true });

    const fresh = await dial(serverName);
    const tools = await fresh.listTools();
    expect(tools.tools.map((tool) => tool.name)).toEqual(["ping"]);
    await fresh.close();
    const stored = JSON.parse(await readFile(storePath, "utf-8")).servers[
      mcpOAuthKey(serverName, as.mcpUrl)
    ];
    expect(stored.tokens.access_token).not.toBe(staleToken);
  }, 60_000);
});
