/**
 * Loopback HTTP listener for the OAuth redirect (`http://127.0.0.1:<port>/callback`).
 *
 * Three constraints shape it:
 * - **Loopback only.** Bound to `127.0.0.1`, never `0.0.0.0`: an authorization
 *   code on the LAN is a code someone else can exchange.
 * - **Alive exactly as long as the client.** The SDK can decide "this request
 *   needs a fresh authorization" at any point in a session (`auth()` runs on any
 *   401), and it wants a redirect URI *then* — so the owner keeps this listener
 *   for the life of the process rather than reopening a socket per flow. It is
 *   `unref`ed (never keeps the process alive) and closed when the owning service
 *   closes. Port 0 (kernel-assigned) unless the config pins one — a fixed port is
 *   only there for authorization servers that demand a pre-registered redirect
 *   URI.
 * - **Readable failures.** The browser is the only channel the user has at that
 *   moment, so every rejection (state mismatch, issuer mismatch, provider
 *   `error`) comes back as a page that says what happened, not a JSON body.
 */

import { createServer } from "http";
import type { IncomingMessage, Server, ServerResponse } from "http";
import type { AddressInfo } from "net";
import { mcpOAuthErrorReason } from "./errors.js";
import type { Logger } from "../../types/index.js";

/** What one redirect carried back. */
export interface OAuthCallbackParams {
  code?: string;
  state?: string;
  /** RFC 9207 authorization-server issuer. */
  iss?: string;
  /**
   * Echoed back by some servers. Compared against the redirect URI we sent, so a
   * code minted for another client's callback cannot be exchanged here.
   */
  redirectUri?: string;
  error?: string;
  errorDescription?: string;
}

/** What the listener should show the browser, and whether it worked. */
export interface OAuthCallbackOutcome {
  ok: boolean;
  /** Page title, already user-facing. */
  title: string;
  /** One-paragraph explanation. */
  message: string;
}

const CALLBACK_PATH = "/callback";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderPage(outcome: OAuthCallbackOutcome): string {
  const accent = outcome.ok ? "#1a7f37" : "#b42318";
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(outcome.title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
         margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
         background: Canvas; color: CanvasText; }
  main { max-width: 32rem; padding: 2rem; text-align: center; }
  h1 { font-size: 1.25rem; margin: 0 0 .75rem; color: ${accent}; }
  p { line-height: 1.6; margin: 0; white-space: pre-wrap; }
</style>
</head>
<body><main>
  <h1>${escapeHtml(outcome.title)}</h1>
  <p>${escapeHtml(outcome.message)}</p>
</main></body>
</html>`;
}

export class LoopbackCallbackServer {
  private server?: Server;
  private redirectUrlValue?: string;
  /** `host:port` as the kernel assigned it, for the Host-header check. */
  private localAuthority?: string;
  /** The port the kernel assigned, for diagnostics. */
  private listeningPort?: number;
  /** Requests whose response is not finished yet (see `close`). */
  private inFlight = 0;
  /** The server a `close()` is waiting on, so the last response can release it. */
  private draining?: Server;

  constructor(
    private readonly options: {
      /** 0 (default) lets the kernel pick a free port. */
      port?: number;
      onCallback: (
        params: OAuthCallbackParams,
      ) => Promise<OAuthCallbackOutcome>;
      logger?: Logger;
    },
  ) {}

  get redirectUrl(): string | undefined {
    return this.redirectUrlValue;
  }

  get running(): boolean {
    return this.server !== undefined;
  }

  /** The port actually bound (kernel-assigned unless the config pinned one). */
  get port(): number | undefined {
    return this.listeningPort;
  }

  /** Start listening; idempotent (a second call returns the same URL). */
  async start(): Promise<string> {
    if (this.server && this.redirectUrlValue) return this.redirectUrlValue;

    const host = "127.0.0.1";
    const server = createServer((req, res) => {
      void this.handle(req, res);
    });
    // An idle keep-alive socket must not hold the process open.
    server.keepAliveTimeout = 1000;

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      server.once("error", onError);
      server.listen(this.options.port ?? 0, host, () => {
        server.off("error", onError);
        resolve();
      });
    });

    const address = server.address() as AddressInfo | null;
    if (!address || typeof address === "string") {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw new Error("OAuth callback listener has no port");
    }

    this.server = server;
    this.localAuthority = `${host}:${address.port}`;
    this.listeningPort = address.port;
    this.redirectUrlValue = `http://${this.localAuthority}${CALLBACK_PATH}`;
    // The socket outlives a single flow (see `McpOAuthService`): a session with
    // remote servers keeps it open so the SDK can ask for a redirect at any
    // moment. `unref` guarantees it is never the reason this process stays
    // alive — the kernel closes the port when we exit.
    server.unref();
    this.options.logger?.debug(
      `MCP OAuth callback listener on ${this.redirectUrlValue}`,
    );
    return this.redirectUrlValue;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.redirectUrlValue = undefined;
    this.localAuthority = undefined;
    this.listeningPort = undefined;
    if (!server) return;
    this.draining = server;
    await new Promise<void>((resolve) => {
      server.close(() => {
        if (this.draining === server) this.draining = undefined;
        resolve();
      });
      // Idle keep-alive sockets must not hold `close` open, but a response that
      // is still being written must reach the browser: that page is the only
      // thing the user sees after an authorization, and destroying the socket
      // mid-write turns it into a connection reset. So connections are dropped
      // immediately only when nothing is in flight; otherwise the last response
      // releases the draining server (see `handle`).
      if (this.inFlight === 0) server.closeAllConnections?.();
    });
  }

  private async handle(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    // Counted from the moment the request arrives, so a `close()` that lands
    // while this page is being written waits for it instead of resetting it.
    this.inFlight += 1;
    res.once("close", () => {
      this.inFlight = Math.max(0, this.inFlight - 1);
      // That was the response a `close()` was waiting for: the socket is idle
      // now, so drop it rather than waiting out `keepAliveTimeout`.
      if (this.inFlight === 0) this.draining?.closeAllConnections?.();
    });

    const fail = (status: number, title: string, message: string): void => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
      res.end(renderPage({ ok: false, title, message }));
    };

    // DNS-rebinding guard: a page on another origin that resolves its own host
    // name to 127.0.0.1 still sends its own Host header.
    if (req.headers.host !== this.localAuthority) {
      fail(421, "回调地址不对", "这个请求不是发给 Wave 的本地授权回调端口的。");
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${this.localAuthority}`);
    } catch {
      fail(400, "回调地址不对", "回调请求无法解析。");
      return;
    }

    if (req.method !== "GET" || url.pathname !== CALLBACK_PATH) {
      fail(404, "没有这个地址", "Wave 只在这个端口上等 OAuth 回调。");
      return;
    }

    const params: OAuthCallbackParams = {
      code: url.searchParams.get("code") ?? undefined,
      state: url.searchParams.get("state") ?? undefined,
      iss: url.searchParams.get("iss") ?? undefined,
      redirectUri: url.searchParams.get("redirect_uri") ?? undefined,
      error: url.searchParams.get("error") ?? undefined,
      errorDescription: url.searchParams.get("error_description") ?? undefined,
    };

    let outcome: OAuthCallbackOutcome;
    try {
      outcome = await this.options.onCallback(params);
    } catch (error) {
      outcome = {
        ok: false,
        title: "授权失败",
        message: mcpOAuthErrorReason(error),
      };
      this.options.logger?.debug(
        `MCP OAuth callback threw: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    res.writeHead(outcome.ok ? 200 : 400, {
      "content-type": "text/html; charset=utf-8",
      // A page that can be replayed with a different `code` is a page worth
      // keeping out of a cache.
      "cache-control": "no-store",
    });
    res.end(renderPage(outcome));
  }
}
