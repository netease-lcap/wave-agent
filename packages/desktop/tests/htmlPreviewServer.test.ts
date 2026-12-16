import path from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";

// Fixture paths must be real platform paths, not POSIX literals: the server
// resolves request paths and containment-checks them with the platform `path`
// module, so on Windows `path.resolve("/work/a", "./report.html")` yields
// `C:\work\a\report.html` and a literal "/work/a" root never matches (404).
const ROOT_A = path.resolve("/work/a");
const ROOT_B = path.resolve("/work/b");
/** A file below a served root, joined with the platform separator. */
const inRoot = (root: string, ...segments: string[]) =>
  path.join(root, ...segments);

// ---------------------------------------------------------------------------
// Mocks — the server class is unit-tested without real sockets or a real fs:
// * node:http's createServer hands us the request handler directly, so a
//   "request" is just invoking that handler with a fake req/res.
// * node:fs promises are backed by an in-memory file map (testing rule: no
//   mkdtemp / real disk in tests).
// ---------------------------------------------------------------------------

const hf = vi.hoisted(() => ({
  files: new Map<string, string | Buffer>(),
  // Explicit file sizes (byte cap test) — falls back to the content length.
  sizes: new Map<string, number>(),
  // Symlink table: realpath(p) → target (identity when absent).
  symlinks: new Map<string, string>(),
  // Every http server the module created, in creation order.
  servers: [] as Array<{
    handler: (req: unknown, res: unknown) => void;
    listen: ReturnType<typeof vi.fn>;
    address: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    closeAllConnections: ReturnType<typeof vi.fn>;
  }>,
}));

vi.mock("node:http", () => ({
  default: {
    createServer: (handler: (req: unknown, res: unknown) => void) => {
      // Port is captured before the push so the first server gets 45000.
      const port = 45000 + hf.servers.length;
      const server = {
        handler,
        listen: vi.fn((_port: number, host: string, cb: () => void) => {
          expect(host).toBe("127.0.0.1");
          cb();
        }),
        address: vi.fn(() => ({
          port,
          family: "IPv4",
          address: "127.0.0.1",
        })),
        close: vi.fn((cb: () => void) => cb()),
        closeAllConnections: vi.fn(),
        once: vi.fn(),
      };
      hf.servers.push(server);
      return server;
    },
  },
}));

vi.mock("node:fs", () => ({
  promises: {
    realpath: vi.fn(async (p: string) => hf.symlinks.get(p) ?? p),
    stat: vi.fn(async (p: string) => {
      const data = hf.files.get(p);
      if (data === undefined) {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      }
      return {
        isFile: () => true,
        isDirectory: () => false,
        size: hf.sizes.get(p) ?? Buffer.byteLength(data),
      };
    }),
    readFile: vi.fn(async (p: string) => {
      const data = hf.files.get(p);
      if (data === undefined) {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      }
      return data;
    }),
  },
}));

import { HtmlPreviewServer } from "../src/main/htmlPreviewServer";

interface FakeResponse {
  statusCode: number;
  setHeader: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
}

/** Drive one request through server #idx's handler and drain its microtasks.
 * `statusCode` starts at 200 like a real node http ServerResponse (the success
 * path never assigns it; only error paths do). */
async function serve(
  idx: number,
  method: string,
  url: string,
): Promise<FakeResponse> {
  const res: FakeResponse = {
    statusCode: 200,
    setHeader: vi.fn(),
    end: vi.fn(),
  };
  hf.servers[idx].handler({ method, url }, res);
  await new Promise((resolve) => setImmediate(resolve));
  return res;
}

beforeEach(() => {
  hf.files.clear();
  hf.sizes.clear();
  hf.symlinks.clear();
  hf.servers.length = 0;
});

describe("HtmlPreviewServer", () => {
  it("acquire serves the file's directory on a loopback-bound server", async () => {
    hf.files.set(inRoot(ROOT_A, "report.html"), "<html>hi</html>");
    const server = new HtmlPreviewServer();

    const url = await server.acquire(
      "pane-1",
      ROOT_A,
      inRoot(ROOT_A, "report.html"),
      inRoot(ROOT_A, "report.html"),
    );

    // Loopback-only listener on an OS-assigned port (spec scenario 8).
    expect(hf.servers).toHaveLength(1);
    expect(hf.servers[0].listen).toHaveBeenCalledWith(
      0,
      "127.0.0.1",
      expect.any(Function),
    );
    expect(url).toBe("http://127.0.0.1:45000/report.html");

    const res = await serve(0, "GET", "/report.html");
    expect(res.statusCode).toBe(200);
    expect(res.setHeader).toHaveBeenCalledWith(
      "Content-Type",
      "text/html; charset=utf-8",
    );
    expect(res.end).toHaveBeenCalledWith("<html>hi</html>");
  });

  it("serves sibling files (relative resources) and nested paths from the same root", async () => {
    hf.files.set(inRoot(ROOT_A, "style.css"), "body{}");
    hf.files.set(inRoot(ROOT_A, "img", "logo.png"), Buffer.from([1, 2, 3]));
    const server = new HtmlPreviewServer();
    await server.acquire(
      "pane-1",
      ROOT_A,
      inRoot(ROOT_A, "report.html"),
      inRoot(ROOT_A, "report.html"),
    );

    const css = await serve(0, "GET", "/style.css");
    expect(css.statusCode).toBe(200);
    expect(css.setHeader).toHaveBeenCalledWith(
      "Content-Type",
      "text/css; charset=utf-8",
    );

    const img = await serve(0, "GET", "/img/logo.png");
    expect(img.statusCode).toBe(200);
    expect(img.end).toHaveBeenCalledWith(Buffer.from([1, 2, 3]));
  });

  it("nested file URLs keep forward slashes on every platform", async () => {
    // The URL is consumed by the webview: a Windows `\` separator would stop
    // the guest resolving `./img/logo.png` against the page (scenario 3).
    const server = new HtmlPreviewServer();
    const url = await server.acquire(
      "pane-1",
      ROOT_A,
      inRoot(ROOT_A, "img", "logo.png"),
      inRoot(ROOT_A, "img", "logo.png"),
    );

    expect(url).toBe("http://127.0.0.1:45000/img/logo.png");
  });

  it("reuses one server for the same root across acquires (multiple tabs)", async () => {
    hf.files.set(inRoot(ROOT_A, "report.html"), "a");
    hf.files.set(inRoot(ROOT_A, "other.html"), "b");
    const server = new HtmlPreviewServer();

    await server.acquire(
      "pane-1",
      ROOT_A,
      inRoot(ROOT_A, "report.html"),
      inRoot(ROOT_A, "report.html"),
    );
    await server.acquire(
      "pane-2",
      ROOT_A,
      inRoot(ROOT_A, "other.html"),
      inRoot(ROOT_A, "other.html"),
    );

    expect(hf.servers).toHaveLength(1);
  });

  it("keeps distinct roots on separate servers; releasing one root does not kill the other", async () => {
    hf.files.set(inRoot(ROOT_A, "report.html"), "a");
    hf.files.set(inRoot(ROOT_B, "other.html"), "b");
    const server = new HtmlPreviewServer();

    await server.acquire(
      "pane-1",
      ROOT_A,
      inRoot(ROOT_A, "report.html"),
      inRoot(ROOT_A, "report.html"),
    );
    await server.acquire(
      "pane-1",
      ROOT_B,
      inRoot(ROOT_B, "other.html"),
      inRoot(ROOT_B, "other.html"),
    );
    expect(hf.servers).toHaveLength(2);

    // Close the tab previewing /work/a/report.html: only that root dies.
    server.release("pane-1", inRoot(ROOT_A, "report.html"));
    expect(hf.servers[0].close).toHaveBeenCalledTimes(1);
    expect(hf.servers[0].closeAllConnections).toHaveBeenCalledTimes(1);
    expect(hf.servers[1].close).not.toHaveBeenCalled();

    // The surviving root still serves.
    const res = await serve(1, "GET", "/other.html");
    expect(res.statusCode).toBe(200);
  });

  it("same-directory tabs share a root: closing one keeps the server for the other (spec scenario 8)", async () => {
    hf.files.set(inRoot(ROOT_A, "report.html"), "a");
    hf.files.set(inRoot(ROOT_A, "other.html"), "b");
    const server = new HtmlPreviewServer();

    await server.acquire(
      "pane-1",
      ROOT_A,
      inRoot(ROOT_A, "report.html"),
      inRoot(ROOT_A, "report.html"),
    );
    await server.acquire(
      "pane-1",
      ROOT_A,
      inRoot(ROOT_A, "other.html"),
      inRoot(ROOT_A, "other.html"),
    );

    server.release("pane-1", inRoot(ROOT_A, "report.html"));
    expect(hf.servers[0].close).not.toHaveBeenCalled();

    // Last reference of the root → server closes.
    server.release("pane-1", inRoot(ROOT_A, "other.html"));
    expect(hf.servers[0].close).toHaveBeenCalledTimes(1);
  });

  it("rejects directory traversal outside the served root (spec scenario 8)", async () => {
    hf.files.set(inRoot(ROOT_A, "report.html"), "a");
    // One level above the root: `/work/a/../secret.txt` resolves here.
    hf.files.set(inRoot(ROOT_A, "..", "secret.txt"), "token");
    const server = new HtmlPreviewServer();
    await server.acquire(
      "pane-1",
      ROOT_A,
      inRoot(ROOT_A, "report.html"),
      inRoot(ROOT_A, "report.html"),
    );

    const escape = await serve(0, "GET", "/../secret.txt");
    expect(escape.statusCode).toBe(404);
    expect(escape.end).toHaveBeenCalledWith(); // no body, no token

    // Encoded traversal must not slip past either.
    const encoded = await serve(0, "GET", "/..%2Fsecret.txt");
    expect(encoded.statusCode).toBe(404);
  });

  it("rejects symlink escapes via realpath containment", async () => {
    hf.files.set(inRoot(ROOT_A, "link.html"), "symlink");
    // The entry itself sits inside the root, but realpath resolves outside.
    hf.symlinks.set(inRoot(ROOT_A, "link.html"), "/etc/passwd");
    const server = new HtmlPreviewServer();
    await server.acquire(
      "pane-1",
      ROOT_A,
      inRoot(ROOT_A, "link.html"),
      inRoot(ROOT_A, "link.html"),
    );

    const res = await serve(0, "GET", "/link.html");
    expect(res.statusCode).toBe(404);
    expect(res.end).toHaveBeenCalledWith();
  });

  it("answers 404 for missing files and 405 for non-GET methods", async () => {
    hf.files.set(inRoot(ROOT_A, "report.html"), "a");
    const server = new HtmlPreviewServer();
    await server.acquire(
      "pane-1",
      ROOT_A,
      inRoot(ROOT_A, "report.html"),
      inRoot(ROOT_A, "report.html"),
    );

    expect((await serve(0, "GET", "/nope.html")).statusCode).toBe(404);
    expect((await serve(0, "POST", "/report.html")).statusCode).toBe(405);
    expect((await serve(0, "DELETE", "/report.html")).statusCode).toBe(405);
  });

  it("answers 413 past the byte cap", async () => {
    hf.files.set(inRoot(ROOT_A, "big.html"), "x");
    hf.sizes.set(inRoot(ROOT_A, "big.html"), 8 * 1024 * 1024 + 1);
    const server = new HtmlPreviewServer();
    await server.acquire(
      "pane-1",
      ROOT_A,
      inRoot(ROOT_A, "big.html"),
      inRoot(ROOT_A, "big.html"),
    );

    expect((await serve(0, "GET", "/big.html")).statusCode).toBe(413);
  });

  it("HEAD answers headers without a body", async () => {
    hf.files.set(inRoot(ROOT_A, "report.html"), "abc");
    const server = new HtmlPreviewServer();
    await server.acquire(
      "pane-1",
      ROOT_A,
      inRoot(ROOT_A, "report.html"),
      inRoot(ROOT_A, "report.html"),
    );

    const res = await serve(0, "HEAD", "/report.html");
    expect(res.statusCode).toBe(200);
    expect(res.setHeader).toHaveBeenCalledWith("Content-Length", 3);
    expect(res.end).toHaveBeenCalledWith(); // no body
  });

  it("URL-encodes segments so spaces and CJK filenames survive", async () => {
    hf.files.set(inRoot(ROOT_A, "我的 页面.html"), "x");
    const server = new HtmlPreviewServer();

    const url = await server.acquire(
      "pane-1",
      ROOT_A,
      inRoot(ROOT_A, "我的 页面.html"),
      inRoot(ROOT_A, "我的 页面.html"),
    );
    expect(url).toBe(
      `http://127.0.0.1:45000/${encodeURIComponent("我的")}%20${encodeURIComponent("页面")}.html`,
    );
  });

  it("dispose closes every live server", async () => {
    hf.files.set(inRoot(ROOT_A, "report.html"), "a");
    hf.files.set(inRoot(ROOT_B, "other.html"), "b");
    const server = new HtmlPreviewServer();
    await server.acquire(
      "pane-1",
      ROOT_A,
      inRoot(ROOT_A, "report.html"),
      inRoot(ROOT_A, "report.html"),
    );
    await server.acquire(
      "pane-1",
      ROOT_B,
      inRoot(ROOT_B, "other.html"),
      inRoot(ROOT_B, "other.html"),
    );

    server.dispose();
    expect(hf.servers[0].close).toHaveBeenCalledTimes(1);
    expect(hf.servers[1].close).toHaveBeenCalledTimes(1);
  });

  it("release for an unknown key is a no-op", async () => {
    const server = new HtmlPreviewServer();
    expect(() => server.release("pane-1", "/nope.html")).not.toThrow();
  });
});

// spec: desktop-preview.md「本地 HTML 文件预览」scene 3 — remote sessions get
// the same directory-level re-hosting as local ones: the remote html's parent
// dir is the serve root and every request (the html + its relative
// css/js/img) is pulled from the remote host on demand. Nothing is cached, so
// a reload (the refresh button) observes the latest remote bytes.
describe("HtmlPreviewServer remote roots", () => {
  const REMOTE_ROOT = "/remote/site";

  function fetcherFor(files: Map<string, Buffer>) {
    return vi.fn(
      async (_host: string, remotePath: string, maxBytes: number) => {
        const data = files.get(remotePath);
        if (data === undefined) return { status: "missing" as const };
        if (data.byteLength > maxBytes) return { status: "tooLarge" as const };
        return { status: "ok" as const, bytes: data };
      },
    );
  }

  async function acquireReport(
    server: HtmlPreviewServer,
    host = "prod",
    file = "report.html",
    paneId = "pane-1",
  ): Promise<string> {
    const path = `${REMOTE_ROOT}/${file}`;
    return server.acquireRemote(paneId, host, REMOTE_ROOT, path, path);
  }

  it("serves the html and its relative resources through the fetcher", async () => {
    const files = new Map<string, Buffer>([
      ["/remote/site/report.html", Buffer.from("<html>remote</html>")],
      ["/remote/site/style.css", Buffer.from("body{}")],
      ["/remote/site/img/logo.png", Buffer.from([1, 2, 3])],
    ]);
    const fetch = fetcherFor(files);
    const server = new HtmlPreviewServer(fetch);

    const url = await acquireReport(server);
    expect(url).toBe("http://127.0.0.1:45000/report.html");
    expect(hf.servers[0].listen).toHaveBeenCalledWith(
      0,
      "127.0.0.1",
      expect.any(Function),
    );

    const html = await serve(0, "GET", "/report.html");
    expect(html.statusCode).toBe(200);
    expect(html.setHeader).toHaveBeenCalledWith(
      "Content-Type",
      "text/html; charset=utf-8",
    );
    expect(html.end).toHaveBeenCalledWith(Buffer.from("<html>remote</html>"));

    const css = await serve(0, "GET", "/style.css");
    expect(css.statusCode).toBe(200);
    expect(css.setHeader).toHaveBeenCalledWith(
      "Content-Type",
      "text/css; charset=utf-8",
    );

    const img = await serve(0, "GET", "/img/logo.png");
    expect(img.statusCode).toBe(200);
    expect(img.setHeader).toHaveBeenCalledWith("Content-Type", "image/png");
    expect(img.end).toHaveBeenCalledWith(Buffer.from([1, 2, 3]));

    expect(fetch).toHaveBeenCalledWith(
      "prod",
      "/remote/site/img/logo.png",
      8 * 1024 * 1024,
    );
  });

  it("re-reads on every request so a reload sees the latest remote bytes (refresh)", async () => {
    const files = new Map<string, Buffer>([
      ["/remote/site/report.html", Buffer.from("v1")],
    ]);
    const server = new HtmlPreviewServer(fetcherFor(files));
    await acquireReport(server);

    expect((await serve(0, "GET", "/report.html")).end).toHaveBeenCalledWith(
      Buffer.from("v1"),
    );

    files.set("/remote/site/report.html", Buffer.from("v2"));
    expect((await serve(0, "GET", "/report.html")).end).toHaveBeenCalledWith(
      Buffer.from("v2"),
    );
  });

  it("rejects directory traversal without touching the remote host", async () => {
    const fetch = fetcherFor(new Map());
    const server = new HtmlPreviewServer(fetch);
    await acquireReport(server);

    const escapes = [
      "/../secret.txt",
      "/..%2Fsecret.txt",
      "/img/../../etc/hosts",
    ];
    for (const url of escapes) {
      const res = await serve(0, "GET", url);
      expect(res.statusCode).toBe(404);
      expect(res.end).toHaveBeenCalledWith();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("maps missing/unreadable to 404 and oversized to 413", async () => {
    const fetch = vi.fn(async (_host: string, remotePath: string) => {
      if (remotePath.endsWith("missing.css")) {
        return { status: "missing" as const };
      }
      if (remotePath.endsWith("secret.css")) {
        return { status: "unreadable" as const };
      }
      return { status: "tooLarge" as const };
    });
    const server = new HtmlPreviewServer(fetch);
    await acquireReport(server);

    expect((await serve(0, "GET", "/missing.css")).statusCode).toBe(404);
    expect((await serve(0, "GET", "/secret.css")).statusCode).toBe(404);
    expect((await serve(0, "GET", "/big.css")).statusCode).toBe(413);
  });

  it("shares one server per (host, dir) and closes it with the last reference", async () => {
    const server = new HtmlPreviewServer(fetcherFor(new Map()));
    await acquireReport(server);
    await server.acquireRemote(
      "pane-2",
      "prod",
      REMOTE_ROOT,
      "/remote/site/other.html",
      "/remote/site/other.html",
    );
    await acquireReport(server, "staging", "report.html", "pane-3");

    // Same host + dir → one server; a different host is a different root.
    expect(hf.servers).toHaveLength(2);

    server.release("pane-1", "/remote/site/report.html");
    expect(hf.servers[0].close).not.toHaveBeenCalled();
    server.release("pane-2", "/remote/site/other.html");
    expect(hf.servers[0].close).toHaveBeenCalledTimes(1);
    expect(hf.servers[1].close).not.toHaveBeenCalled();
  });

  it("acquireRemote without a fetcher fails loudly instead of opening a broken server", async () => {
    const server = new HtmlPreviewServer();
    await expect(acquireReport(server)).rejects.toThrow(
      "预览服务未配置远端取数器",
    );
    expect(hf.servers).toHaveLength(0);
  });
});
