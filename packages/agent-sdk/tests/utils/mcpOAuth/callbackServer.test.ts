import { describe, it, expect, vi, afterEach } from "vitest";
import { request } from "http";
import type { IncomingHttpHeaders } from "http";
import { LoopbackCallbackServer } from "@/utils/mcpOAuth/callbackServer.js";
import type { OAuthCallbackOutcome } from "@/utils/mcpOAuth/callbackServer.js";

const OK: OAuthCallbackOutcome = {
  ok: true,
  title: "授权完成",
  message: "已登录 plane，可以关闭这个页面回到 Wave。",
};

interface RawResponse {
  status: number;
  body: string;
  headers: IncomingHttpHeaders;
}

/** Raw request: `fetch` refuses to set a Host header, and that is the guard under test. */
function rawGet(
  url: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<RawResponse> {
  return new Promise<RawResponse>((resolve, reject) => {
    const req = request(
      url,
      { method: options.method ?? "GET", headers: options.headers },
      (res) => {
        let body = "";
        res.setEncoding("utf-8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body, headers: res.headers });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const started: LoopbackCallbackServer[] = [];

async function startServer(
  onCallback: (params: unknown) => Promise<OAuthCallbackOutcome> = async () =>
    OK,
  port?: number,
): Promise<LoopbackCallbackServer> {
  const server = new LoopbackCallbackServer({
    port,
    onCallback: onCallback as never,
  });
  await server.start();
  started.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(started.splice(0).map((server) => server.close()));
});

describe("LoopbackCallbackServer", () => {
  it("listens on 127.0.0.1 with a kernel-assigned port", async () => {
    const server = await startServer();
    expect(server.redirectUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    // A second start must not open a second port (the provider reads it while a
    // flow is in flight).
    expect(await server.start()).toBe(server.redirectUrl);
  });

  it("honours a pinned port", async () => {
    const first = await startServer();
    const pinned = Number(new URL(first.redirectUrl as string).port);
    await first.close();
    started.length = 0;

    const second = await startServer(async () => OK, pinned);
    expect(second.redirectUrl).toBe("http://127.0.0.1:" + pinned + "/callback");
  });

  it("parses the redirect and answers a page the user can read", async () => {
    const onCallback = vi.fn(async () => OK);
    const server = await startServer(onCallback);

    const response = await rawGet(
      (server.redirectUrl as string) +
        "?code=the-code&state=the-state&iss=https%3A%2F%2Fas.example&redirect_uri=http%3A%2F%2F127.0.0.1%2Fcallback",
    );

    expect(onCallback).toHaveBeenCalledWith({
      code: "the-code",
      state: "the-state",
      iss: "https://as.example",
      redirectUri: "http://127.0.0.1/callback",
      error: undefined,
      errorDescription: undefined,
    });
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toContain("授权完成");
  });

  it("reports a rejected flow as an error page, not a JSON body", async () => {
    const server = await startServer(async () => ({
      ok: false,
      title: "授权状态不匹配",
      message: "这个回调不带 Wave 认识的一次性 state 值，已拒绝。",
    }));

    const response = await rawGet(
      (server.redirectUrl as string) + "?code=c&state=x",
    );

    expect(response.status).toBe(400);
    expect(response.body).toContain("授权状态不匹配");
  });

  it("escapes what it echoes back into the page", async () => {
    const onCallback = vi.fn(async () => ({
      ok: false,
      title: "<script>alert(1)</script>",
      message: "a & b",
    }));
    const server = await startServer(onCallback);

    const response = await rawGet(
      (server.redirectUrl as string) + "?code=c&state=x",
    );

    expect(response.body).not.toContain("<script>alert(1)</script>");
    expect(response.body).toContain("&lt;script&gt;");
    expect(response.body).toContain("a &amp; b");
  });

  it("only answers the callback path", async () => {
    const server = await startServer();
    const base = new URL(server.redirectUrl as string);

    const other = await rawGet("http://" + base.host + "/something-else");
    expect(other.status).toBe(404);

    const posted = await rawGet(server.redirectUrl as string, {
      method: "POST",
    });
    expect(posted.status).toBe(404);
  });

  it("refuses a request whose Host header is another origin (DNS rebinding)", async () => {
    const onCallback = vi.fn(async () => OK);
    const server = await startServer(onCallback);
    const base = new URL(server.redirectUrl as string);

    const response = await rawGet(
      "http://" + base.host + "/callback?code=c&state=x",
      {
        headers: { host: "attacker.example" },
      },
    );

    expect(response.status).toBe(421);
    expect(onCallback).not.toHaveBeenCalled();
  });

  it("still delivers the result page when the server closes underneath it", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const onCallback = vi.fn(async () => {
      await gate;
      return OK;
    });
    const server = await startServer(onCallback);

    const pending = rawGet((server.redirectUrl as string) + "?code=c&state=x");
    // Closed while the page is still being produced — exactly what a caller does
    // when it treats the flow as over. The browser must still get the page: an
    // unconditional `closeAllConnections` resets the socket it is reading.
    await vi.waitFor(() => expect(onCallback).toHaveBeenCalled());
    const closing = server.close();
    release();

    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.body).toContain("授权完成");
    await closing;
  });

  it("closes the port when the flow is over", async () => {
    const server = await startServer();
    const url = server.redirectUrl as string;
    await server.close();

    expect(server.running).toBe(false);
    expect(server.redirectUrl).toBeUndefined();
    await expect(rawGet(url)).rejects.toThrow();
  });
});
