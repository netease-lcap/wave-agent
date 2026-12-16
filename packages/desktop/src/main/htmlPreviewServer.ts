import http from "node:http";
import path from "node:path";
import { promises as fs } from "node:fs";

/**
 * Local HTML file re-hosting for the desktop preview pane (spec:
 * docs/specs/desktop/desktop-preview.md「本地 HTML 文件预览」).
 *
 * A &lt;webview&gt; guest cannot load `file://` URLs (the will-attach-webview gate
 * is localhost-http-only by design), and srcdoc injection breaks relative
 * references. Instead, the main process serves the file's parent directory
 * over a loopback-only HTTP server, so `report.html` plus its sibling
 * `./style.css` / `./app.js` / `./img/*` all resolve naturally — the same
 * approach Claude Desktop's `loadHtmlPreview` host bridge takes.
 *
 * Two backends, same semantics (the HTML's own directory is the serve root):
 * - local sessions read the served directory straight off disk;
 * - remote sessions pass a `RemotePreviewFetcher` and every request pulls the
 *   matching remote file over that session's host — nothing is cached locally,
 *   so the page's refresh button reloads the latest remote bytes (html and its
 *   relative resources alike) instead of a stale first fetch.
 *
 * One server per served root (multiple preview tabs with different roots
 * coexist — spec scenario 2), ref-counted per (pane, requested path): when the
 * last consumer of a root releases, that root's server closes; other roots are
 * untouched. Directory-traversal escapes are 404, non-GET is 405, and every
 * server binds 127.0.0.1 only.
 */
interface PreviewSourceLocal {
  kind: "local";
  rootDir: string;
}

interface PreviewSourceRemote {
  kind: "remote";
  host: string;
  rootDir: string;
}

type PreviewSource = PreviewSourceLocal | PreviewSourceRemote;

/** Outcome of pulling one remote file's bytes for re-hosting. */
export type RemotePreviewBytes =
  | { status: "ok"; bytes: Buffer }
  | { status: "missing" | "unreadable" | "tooLarge" };

/**
 * Remote byte source for directory-level re-hosting: given the session's host,
 * the remote file's absolute path and the byte cap, hand back its bytes (or
 * why it cannot be served). Injected by the desktop host
 * (`readRemoteFileBytes` in remoteCli.ts) so this module stays free of ssh
 * plumbing.
 */
export type RemotePreviewFetcher = (
  host: string,
  remotePath: string,
  maxBytes: number,
) => Promise<RemotePreviewBytes>;

interface PreviewEntry {
  url: string;
  source: PreviewSource;
  /** Ref keys (`${paneId}:${requestPath}`), one per previewing tab. */
  refs: Set<string>;
  server: http.Server;
}

export class HtmlPreviewServer {
  private static readonly MAX_SERVE_BYTES = 8 * 1024 * 1024;

  private readonly fetchRemoteBytes?: RemotePreviewFetcher;

  /** Live servers keyed by served root (`local:<dir>` / `remote:<host>:<dir>`). */
  private entries = new Map<string, PreviewEntry>();

  constructor(fetchRemoteBytes?: RemotePreviewFetcher) {
    this.fetchRemoteBytes = fetchRemoteBytes;
  }

  /**
   * Serve `rootDir` (starting a server for it if none yet) and get the URL for
   * `servePath` (must live inside `rootDir`). `requestPath` is the path the
   * user clicked — the ref-count key so the matching `release` cancels this
   * exact acquire even when a remote fetch re-homes the bytes.
   */
  async acquire(
    paneId: string,
    rootDir: string,
    servePath: string,
    requestPath: string,
  ): Promise<string> {
    const rel = path.relative(rootDir, servePath).split(path.sep).join("/");
    return this.acquireEntry(
      paneId,
      `local:${rootDir}`,
      { kind: "local", rootDir },
      rel,
      requestPath,
    );
  }

  /**
   * Remote session counterpart of `acquire`: the serve root is the remote
   * directory `rootDir` on `host`, and every request (the html itself plus
   * its relative css/js/img references) is fetched from there on demand.
   */
  async acquireRemote(
    paneId: string,
    host: string,
    rootDir: string,
    servePath: string,
    requestPath: string,
  ): Promise<string> {
    if (!this.fetchRemoteBytes) {
      throw new Error("预览服务未配置远端取数器");
    }
    const rel = path.posix.relative(rootDir, servePath);
    return this.acquireEntry(
      paneId,
      `remote:${host}:${rootDir}`,
      { kind: "remote", host, rootDir },
      rel,
      requestPath,
    );
  }

  private async acquireEntry(
    paneId: string,
    key: string,
    source: PreviewSource,
    relUrlPath: string,
    requestPath: string,
  ): Promise<string> {
    let entry = this.entries.get(key);
    if (!entry) {
      const server = await this.startServer(source);
      const address = server.address();
      if (address === null || typeof address === "string") {
        void server.close();
        throw new Error("预览服务启动失败");
      }
      entry = {
        url: `http://127.0.0.1:${address.port}`,
        source,
        refs: new Set(),
        server,
      };
      this.entries.set(key, entry);
    }
    entry.refs.add(`${paneId}:${requestPath}`);
    return this.previewUrl(entry, relUrlPath);
  }

  /**
   * Drop one (pane, path) reference. Only the root whose last reference went
   * away closes its server — other roots keep serving their tabs.
   */
  release(paneId: string, requestPath: string): void {
    const key = `${paneId}:${requestPath}`;
    for (const [root, entry] of this.entries) {
      if (entry.refs.delete(key) && entry.refs.size === 0) {
        this.entries.delete(root);
        void this.closeServer(entry);
      }
    }
  }

  dispose(): void {
    for (const entry of this.entries.values()) void this.closeServer(entry);
    this.entries.clear();
  }

  private previewUrl(entry: PreviewEntry, relUrlPath: string): string {
    // URL-encode each segment so spaces / CJK names survive; forward slashes
    // are kept as separators.
    const rel = relUrlPath
      .split("/")
      .filter((seg) => seg.length > 0)
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    return rel ? `${entry.url}/${rel}` : `${entry.url}/`;
  }

  private startServer(source: PreviewSource): Promise<http.Server> {
    const server = http.createServer((req, res) => {
      void this.handleRequest(source, req, res);
    });
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      // Port 0 → OS-assigned ephemeral port; bind loopback only.
      server.listen(0, "127.0.0.1", () => resolve(server));
    });
  }

  private async handleRequest(
    source: PreviewSource,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    try {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.statusCode = 405;
        res.end();
        return;
      }
      const rawPath = (req.url ?? "/").split("?")[0].split("#")[0];
      const decoded = decodeURIComponent(rawPath);
      if (source.kind === "remote") {
        await this.serveRemote(source, decoded, req, res);
        return;
      }
      await this.serveLocal(source.rootDir, decoded, req, res);
    } catch {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    }
  }

  private async serveLocal(
    rootDir: string,
    decoded: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const resolved = path.resolve(rootDir, `.${decoded}`);
    // Lexical containment is not enough for symlinks — the resolved real
    // path must stay under the served root.
    const [realRoot, realPath] = await Promise.all([
      fs.realpath(rootDir),
      fs
        .realpath(resolved)
        .then((p) => p)
        .catch(() => null),
    ]);
    if (
      realPath === null ||
      (realPath !== realRoot && !realPath.startsWith(realRoot + path.sep))
    ) {
      res.statusCode = 404;
      res.end();
      return;
    }
    const stat = await fs.stat(realPath).catch(() => null);
    if (!stat || !stat.isFile()) {
      res.statusCode = 404;
      res.end();
      return;
    }
    if (stat.size > HtmlPreviewServer.MAX_SERVE_BYTES) {
      res.statusCode = 413;
      res.end();
      return;
    }
    res.setHeader("Content-Type", contentTypeFor(realPath));
    res.setHeader("Content-Length", stat.size);
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const data = await fs.readFile(realPath);
    res.end(data);
  }

  /**
   * Remote counterpart of serveLocal: resolve the request path inside the
   * remote root, reject anything that climbs out, then pull that exact file's
   * bytes through the injected fetcher. Nothing is cached — a reload re-reads
   * the remote file, which is how the refresh button shows the latest HTML.
   */
  private async serveRemote(
    source: PreviewSourceRemote,
    decoded: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (decoded.includes("\0")) {
      res.statusCode = 404;
      res.end();
      return;
    }
    const resolved = path.posix.resolve(source.rootDir, `.${decoded}`);
    const rel = path.posix.relative(source.rootDir, resolved);
    if (rel === ".." || rel.startsWith("../") || path.posix.isAbsolute(rel)) {
      res.statusCode = 404;
      res.end();
      return;
    }
    const outcome = await this.fetchRemoteBytes!(
      source.host,
      resolved,
      HtmlPreviewServer.MAX_SERVE_BYTES,
    );
    if (outcome.status === "tooLarge") {
      res.statusCode = 413;
      res.end();
      return;
    }
    if (outcome.status !== "ok") {
      res.statusCode = 404;
      res.end();
      return;
    }
    if (outcome.bytes.byteLength > HtmlPreviewServer.MAX_SERVE_BYTES) {
      res.statusCode = 413;
      res.end();
      return;
    }
    res.setHeader(
      "Content-Type",
      contentTypeForExt(path.posix.extname(resolved)),
    );
    res.setHeader("Content-Length", outcome.bytes.byteLength);
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.end(outcome.bytes);
  }

  private closeServer(entry: PreviewEntry): Promise<void> {
    return new Promise<void>((resolve) => {
      entry.server.close(() => resolve());
      // In-flight keep-alive sockets keep a server "open" — destroy them so
      // the port is actually released once the last consumer is gone.
      entry.server.closeAllConnections?.();
    });
  }
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

function contentTypeForExt(ext: string): string {
  return MIME_BY_EXT[ext.toLowerCase()] ?? "application/octet-stream";
}

function contentTypeFor(filePath: string): string {
  return contentTypeForExt(path.extname(filePath));
}
