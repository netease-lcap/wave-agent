/**
 * SSH port forwarding for the remote preview panel (spec: docs/specs/desktop/desktop-remote.md
 * 「SSH 远程主机」scenarios 15-18). Clicking a localhost link in a remote session's message
 * forwards the remote service to the local loopback via `ssh -N -L` and the
 * preview pane loads the rewritten local address.
 *
 * Forwarding is demand-driven and session-scoped: the same (host, remote port)
 * is reused while any session references it, and the tunnel lives as long as
 * its referencing sessions — closing a preview panel, switching sessions or
 * hosts never releases it. Only deleting the session (releaseSession), the ssh
 * process dying on its own, or the app quitting (dispose) tears it down
 * (scenario 18).
 *
 * Two one-shot forwards ride the same machinery: the SSO login callback
 * (forwardAuthCallback, closed when the login settles) and the MCP
 * authorization callback (forwardMcpCallback, idle-closed — the remote callback
 * listener outlives a single flow, so its tunnel may be reused, but nothing
 * keeps an ssh process alive indefinitely).
 */

import * as net from "net";
import { type ChildProcess } from "child_process";
import { spawnHidden } from "wave-agent-sdk/host";

import { LOCAL_HOST, buildSshPortForwardArgs } from "./sshHosts";

/** Local port assignment attempts (remote port, remote port+1, …) before failing. */
const MAX_PORT_ATTEMPTS = 20;
/** How long a tunnel may take to come up before the forward is failed. */
const READY_TIMEOUT_MS = 15_000;
/** Probe interval while waiting for the tunnel's local port to accept. */
const READY_PROBE_MS = 200;
const MAX_PORT = 65_535;
/**
 * How long an MCP authorization tunnel may sit unused before it is closed
 * (spec ecosystem/mcp.md 场景 37). Same order as the authorization flow's own
 * timeout: past that point nobody is waiting for a callback on it any more, and
 * re-authorizing rebuilds the tunnel.
 */
export const MCP_AUTH_TUNNEL_IDLE_MS = 10 * 60 * 1000;

export type ForwardState = "connecting" | "ready" | "failed";

interface ForwardWaiter {
  url: string;
  resolve: (result: ForwardResult) => void;
  reject: (err: Error) => void;
}

export interface ForwardEntry {
  /**
   * 这条转发是哪一种 —— 三种的远端地址、就绪判据与回给调用方的 URL 各不相同，
   * 靠它在一处决定，别再靠「entry 在哪个 Map 里」反查。
   *
   * - `preview`：预览面板，远端 `localhost`（服务可能只绑 IPv6/任意回环），
   *   URL 改写成 `127.0.0.1:<本地端口>`。
   * - `auth`：SSO 登录回调，远端 `127.0.0.1`，URL 的 `callback_url` 改写成本地端口。
   * - `mcp`：MCP 授权回调，远端 `127.0.0.1`、本地端口必须与远端**相同**，
   *   URL 原样返回（redirect_uri 是注册字符串）。
   */
  kind: TunnelKind;
  host: string;
  remotePort: number;
  localPort: number;
  /** Session ids referencing this tunnel — the tunnel dies when the set empties. */
  sessionIds: Set<string>;
  state: ForwardState;
  proc: ChildProcess | null;
  waiters: ForwardWaiter[];
  error?: string;
}

export type TunnelKind = "preview" | "auth" | "mcp";

export interface ForwardResult {
  /** Rewritten loopback URL the preview pane loads. */
  url: string;
  /** The original remote URL the user clicked (kept for comments). */
  originalUrl: string;
}

export interface AuthCallbackForward {
  /** Auth URL to open in the system browser — callback_url rewritten to the local forwarded port. */
  authUrl: string;
  /**
   * Tear the callback tunnel down. The login request only settles after the
   * code exchange, so the tunnel must stay up until the caller knows the login
   * is done (spec: SSO 登录 scenario 8).
   */
  close: () => void;
}

/**
 * Rewrite `url` to 127.0.0.1:<localPort>, preserving path/search/hash. The
 * hostname is pinned to 127.0.0.1 (not localhost) because the tunnel binds the
 * IPv4 loopback only — a browser resolving localhost to ::1 would miss it.
 */
export function rewriteForwardedUrl(url: string, localPort: number): string {
  const u = new URL(url);
  return `${u.protocol}//127.0.0.1:${localPort}${u.pathname}${u.search}${u.hash}`;
}

/**
 * The loopback port an MCP authorization URL redirects back to, or `undefined`
 * when there is nothing to forward (no `redirect_uri`, or it is not an
 * `http://127.0.0.1:<port>`-style callback — a custom scheme or a public
 * callback needs no tunnel).
 *
 * `redirect_uri` is what the SDK put in the authorization request, i.e. exactly
 * the string dynamic registration registered (spec ecosystem/mcp.md 场景 28/37).
 */
export function mcpAuthorizationCallbackPort(url: string): number | undefined {
  let authorization: URL;
  try {
    authorization = new URL(url);
  } catch {
    return undefined;
  }
  const redirect = authorization.searchParams.get("redirect_uri");
  if (!redirect) return undefined;
  let callback: URL;
  try {
    callback = new URL(redirect);
  } catch {
    return undefined;
  }
  if (callback.protocol !== "http:") return undefined;
  const host = callback.hostname;
  const loopback =
    host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  if (!loopback) return undefined;
  const port = Number(callback.port || 80);
  if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) return undefined;
  return port;
}

export class PortForwardManager {
  /** Session-scoped preview tunnels (acquire/releaseSession). */
  private entries = new Map<string, ForwardEntry>();
  /** One-shot SSO callback tunnels (forwardAuthCallback), closed on login settle. */
  private authEntries = new Map<string, ForwardEntry>();
  /** MCP authorization tunnels (forwardMcpCallback), idle-closed and reusable. */
  private mcpEntries = new Map<string, ForwardEntry>();
  /** Idle timer per MCP tunnel key, cleared together with its entry. */
  private mcpTimers = new Map<string, NodeJS.Timeout>();

  private key(host: string, remotePort: number): string {
    return `${host}\u0000${remotePort}`;
  }

  /** Whether `entry` is still tracked by this manager (either map). */
  private isTracked(entry: ForwardEntry): boolean {
    const key = this.key(entry.host, entry.remotePort);
    return (
      this.entries.get(key) === entry ||
      this.authEntries.get(key) === entry ||
      this.mcpEntries.get(key) === entry
    );
  }

  /** Drop `entry` from whichever map tracks it. Idempotent. */
  private untrack(entry: ForwardEntry): void {
    const key = this.key(entry.host, entry.remotePort);
    if (this.entries.get(key) === entry) this.entries.delete(key);
    if (this.authEntries.get(key) === entry) this.authEntries.delete(key);
    if (this.mcpEntries.get(key) === entry) {
      this.mcpEntries.delete(key);
      this.clearMcpTimer(key);
    }
  }

  /**
   * Resolve a preview URL to a forwarded loopback address. Local hosts pass
   * through unchanged. For remote hosts, a tunnel for (host, remote port) is
   * started on demand and reused while any session holds a reference.
   */
  acquire(
    host: string,
    url: string,
    sessionId?: string,
  ): Promise<ForwardResult> {
    if (host === LOCAL_HOST) return Promise.resolve({ url, originalUrl: url });
    let remotePort: number;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return Promise.reject(new Error("仅支持 http/https 链接"));
      }
      remotePort = Number(
        parsed.port || (parsed.protocol === "https:" ? 443 : 80),
      );
    } catch {
      return Promise.reject(new Error("无法解析链接"));
    }
    if (
      !Number.isInteger(remotePort) ||
      remotePort < 1 ||
      remotePort > MAX_PORT
    ) {
      return Promise.reject(new Error(`无效的端口：${remotePort}`));
    }
    const key = this.key(host, remotePort);
    const existing = this.entries.get(key);
    if (existing && existing.state !== "failed") {
      // Idempotent per session — re-clicking the same link does not double-count.
      if (sessionId) existing.sessionIds.add(sessionId);
      if (existing.state === "ready")
        return Promise.resolve(this.resultFor(existing, url));
      // Connecting — park on the shared waiter list; resolved/rejected when the
      // tunnel settles.
      return new Promise<ForwardResult>((resolve, reject) => {
        existing.waiters.push({ url, resolve, reject });
      });
    }
    // Set the entry into the map synchronously so a concurrent acquire of the
    // same (host, port) sees it instead of starting a second tunnel.
    const entry: ForwardEntry = {
      kind: "preview",
      host,
      remotePort,
      localPort: 0,
      sessionIds: sessionId ? new Set([sessionId]) : new Set(),
      state: "connecting",
      proc: null,
      waiters: [],
    };
    this.entries.set(key, entry);
    return this.startForward(entry).then(() => this.resultFor(entry, url));
  }

  /**
   * Forward the callback port of a remote host's SSO auth URL to the local
   * loopback (spec: SSO 登录 scenario 8). The daemon's callback server listens
   * on the REMOTE 127.0.0.1 — a browser on this machine redirects to its own
   * local 127.0.0.1, so without the tunnel the auth code never reaches the
   * daemon and the login hangs until timeout. `callback_url` is rewritten to
   * the local forwarded port; call `close()` once the login request settles.
   */
  async forwardAuthCallback(
    host: string,
    authUrl: string,
  ): Promise<AuthCallbackForward> {
    const remotePort = this.parseCallbackPort(authUrl);
    const entry: ForwardEntry = {
      kind: "auth",
      host,
      remotePort,
      localPort: 0,
      sessionIds: new Set(),
      state: "connecting",
      proc: null,
      waiters: [],
    };
    this.authEntries.set(this.key(host, remotePort), entry);
    try {
      await this.spawnForward(entry);
    } catch (err) {
      // spawnForward already failForward()ed on error; untrack is idempotent.
      this.untrack(entry);
      throw err;
    }
    const rewritten = new URL(authUrl);
    rewritten.searchParams.set(
      "callback_url",
      `http://127.0.0.1:${entry.localPort}`,
    );
    return {
      authUrl: rewritten.toString(),
      close: () => this.stopForward(entry),
    };
  }

  /**
   * Forward a remote host's MCP authorization callback to this machine's
   * loopback and hand back the URL unchanged (spec ecosystem/mcp.md 场景 37).
   *
   * **The local port must be the remote port.** The authorization request
   * advertises `redirect_uri=http://127.0.0.1:<port>/callback` — the exact
   * string dynamic registration registered — and the remote callback server
   * rejects any request whose Host header is not its own authority. Rewriting
   * `redirect_uri` to a free local port would therefore have to be accepted by
   * both the authorization server and the callback server, which is not ours to
   * decide. A taken local port is a hard failure (the caller falls back to the
   * paste box), never "try the next port".
   *
   * The tunnel is reused per (host, port) — the remote listener outlives a
   * single flow — and closed after {@link MCP_AUTH_TUNNEL_IDLE_MS} of no use.
   */
  async forwardMcpCallback(host: string, url: string): Promise<ForwardResult> {
    const remotePort = mcpAuthorizationCallbackPort(url);
    if (remotePort === undefined) {
      throw new Error("授权地址里没有可转发的本机回调地址");
    }
    const key = this.key(host, remotePort);
    const existing = this.mcpEntries.get(key);
    if (existing && existing.state === "ready") {
      this.touchMcpTimer(existing);
      return { url, originalUrl: url };
    }
    if (existing && existing.state === "connecting") {
      // 双击「去授权」会连着来两次：第二份必须等第一份的隧道，而不是另起一条
      // ssh（那一条会撞上 EADDRINUSE，还会把第一份的进程变成没人管的孤儿）。
      return new Promise<ForwardResult>((resolve, reject) => {
        existing.waiters.push({ url, resolve, reject });
      });
    }
    // 先占位再 await：连点两次「去授权」时，第二份要落在上面那条 connecting 分支
    // 上等这一份，而不是从 canBind 开始各走一遍。
    const entry: ForwardEntry = {
      kind: "mcp",
      host,
      remotePort,
      localPort: remotePort,
      sessionIds: new Set(),
      state: "connecting",
      proc: null,
      waiters: [],
    };
    this.mcpEntries.set(key, entry);
    try {
      if (!(await this.canBind(remotePort))) {
        throw new Error(
          `本机 ${remotePort} 端口已被占用，无法把授权回调转发到这里；可在这一行改用粘贴回调完成授权`,
        );
      }
      await this.spawnForward(entry, { localPort: remotePort });
    } catch (err) {
      // failForward also rejects any concurrent waiter; idempotent when
      // spawnForward already failed the entry.
      this.failForward(entry, err instanceof Error ? err.message : String(err));
      throw new Error(`授权回调端口转发失败：${entry.error}`);
    }
    this.touchMcpTimer(entry);
    return { url, originalUrl: url };
  }

  /** (Re)arm the idle timer of a live MCP tunnel; it dies when it elapses. */
  private touchMcpTimer(entry: ForwardEntry): void {
    const key = this.key(entry.host, entry.remotePort);
    this.clearMcpTimer(key);
    const timer = setTimeout(
      () => this.stopForward(entry),
      MCP_AUTH_TUNNEL_IDLE_MS,
    );
    // An idle tunnel must never be the reason the app refuses to quit.
    timer.unref?.();
    this.mcpTimers.set(key, timer);
  }

  private clearMcpTimer(key: string): void {
    const timer = this.mcpTimers.get(key);
    if (!timer) return;
    clearTimeout(timer);
    this.mcpTimers.delete(key);
  }

  private parseCallbackPort(authUrl: string): number {
    try {
      const u = new URL(authUrl);
      const callbackUrl = u.searchParams.get("callback_url");
      if (!callbackUrl) throw new Error("缺少 callback_url 参数");
      const callback = new URL(callbackUrl);
      if (callback.protocol !== "http:")
        throw new Error(`不支持的协议 ${callback.protocol}`);
      const port = Number(callback.port || 80);
      if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) {
        throw new Error(`无效的回调端口：${callback.port}`);
      }
      return port;
    } catch (err) {
      throw new Error(
        `无法解析 SSO 回调地址：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Drop a session's references — every tunnel referenced only by this session
   * dies. The tunnel is session-scoped (scenario 18): closing a preview panel,
   * switching sessions/hosts or clicking a different link never releases;
   * deleting the session does.
   */
  releaseSession(sessionId: string): void {
    for (const entry of this.entries.values()) {
      if (entry.sessionIds.delete(sessionId) && entry.sessionIds.size === 0) {
        this.stopForward(entry);
      }
    }
  }

  /** Kill every tunnel — app quit (scenario 18). */
  dispose(): void {
    for (const entry of [...this.entries.values()]) this.stopForward(entry);
    for (const entry of [...this.authEntries.values()]) this.stopForward(entry);
    for (const entry of [...this.mcpEntries.values()]) this.stopForward(entry);
  }

  private resultFor(entry: ForwardEntry, url: string): ForwardResult {
    return { url: rewriteForwardedUrl(url, entry.localPort), originalUrl: url };
  }

  /**
   * Like {@link resultFor}, but the MCP tunnel hands the URL back untouched: its
   * `redirect_uri` is the registered string and must keep pointing at the same
   * port, so rewriting it would defeat the whole forward.
   */
  private resultForEntry(entry: ForwardEntry, url: string): ForwardResult {
    // MCP hands the URL back untouched (see ForwardEntry.kind).
    if (entry.kind === "mcp") return { url, originalUrl: url };
    return this.resultFor(entry, url);
  }

  private async startForward(entry: ForwardEntry): Promise<void> {
    try {
      await this.spawnForward(entry);
    } catch (err) {
      this.failForward(entry, err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  private async spawnForward(
    entry: ForwardEntry,
    options: {
      /** Bind exactly this local port instead of preferred-then-next-free. */
      localPort?: number;
    } = {},
  ): Promise<void> {
    const localPort =
      options.localPort ?? (await this.pickLocalPort(entry.remotePort));
    entry.localPort = localPort;
    // The SSO and MCP callback servers bind the remote 127.0.0.1 explicitly, so
    // their remote end must be 127.0.0.1 (not localhost, which ssh may resolve
    // to ::1 and miss an IPv4-only listener). Preview tunnels use localhost (the
    // service may listen on either loopback).
    const remoteEnd =
      entry.kind === "preview"
        ? `localhost:${entry.remotePort}`
        : `127.0.0.1:${entry.remotePort}`;
    // MCP needs the bind report (see waitForBindSignal); its tunnel is also the
    // only one whose local port must be exactly the remote one, so it is the one
    // that must fail loudly instead of idling.
    const wantsBindSignal = entry.kind === "mcp";
    let markBound: (() => void) | undefined;
    const bound = new Promise<void>((resolve) => {
      markBound = resolve;
    });
    const proc = spawnHidden(
      "ssh",
      // `-N -L` are ssh OPTIONS and must precede the hostname — buildSshSpawnArgs
      // (remote-command form) is not applicable here.
      buildSshPortForwardArgs(entry.host, `127.0.0.1:${localPort}`, remoteEnd, {
        exitOnForwardFailure: wantsBindSignal,
        verbose: wantsBindSignal,
      }),
      wantsBindSignal
        ? { stdio: ["ignore", "ignore", "pipe"], windowsHide: true }
        : { stdio: "ignore", windowsHide: true },
    );
    if (wantsBindSignal && proc.stderr) {
      proc.stderr.setEncoding("utf8");
      // Keep the tail: one debug line per -L, printed the moment the local end
      // is bound, and a read boundary can fall in the middle of it — matching
      // per chunk would then never see the whole sentence and the wait would
      // end in a 15s timeout on a tunnel that is actually up.
      let stderrTail = "";
      proc.stderr.on("data", (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-4_096);
        if (stderrTail.includes("Local forwarding listening on")) markBound?.();
      });
    }
    entry.proc = proc;
    proc.on("error", (err) => {
      this.failForward(entry, `转发进程启动失败：${err.message}`);
    });
    proc.on("exit", (code, signal) => {
      if (!this.isTracked(entry)) return; // intentional stop
      // The tunnel died on its own (remote unreachable / connection dropped) —
      // fail so the pane shows an actionable error (scenario 16).
      this.failForward(
        entry,
        code !== null
          ? `转发连接已断开（退出码 ${code}）`
          : `转发进程被信号终止（${signal}）`,
      );
    });
    await (wantsBindSignal
      ? this.waitForBindSignal(entry, bound, proc)
      : this.waitForReady(entry));
    if (entry.state !== "connecting")
      throw new Error(entry.error ?? "转发建立失败");
    entry.state = "ready";
    for (const w of entry.waiters) w.resolve(this.resultForEntry(entry, w.url));
    entry.waiters = [];
  }

  /**
   * Wait until the tunnel's local port accepts connections. ssh binds the
   * local end as soon as the session is established, so a successful connect
   * means the tunnel is up (scenario 15).
   */
  private waitForReady(entry: ForwardEntry): Promise<void> {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + READY_TIMEOUT_MS;
      const attempt = (): void => {
        if (entry.state !== "connecting") {
          reject(new Error(entry.error ?? "转发建立失败"));
          return;
        }
        if (Date.now() >= deadline) {
          this.failForward(
            entry,
            "转发建立超时：无法连接远端主机，或远端服务未监听该端口",
          );
          reject(new Error(entry.error));
          return;
        }
        const socket = net.connect({
          host: "127.0.0.1",
          port: entry.localPort,
        });
        socket.once("connect", () => {
          socket.destroy();
          resolve();
        });
        socket.once("error", () => {
          socket.destroy();
          setTimeout(attempt, READY_PROBE_MS);
        });
      };
      attempt();
    });
  }

  /**
   * Readiness from ssh's own bind report rather than from the port accepting
   * connections.
   *
   * Why the port probe is not enough: on machines where something intercepts
   * loopback TCP (corporate security agents accept every 127.0.0.1 connect and
   * reset it immediately) the probe succeeds before ssh has even finished its
   * handshake — the tunnel is declared ready, the browser is opened, and its
   * first request is reset. With -v ssh prints `Local forwarding listening on
   * 127.0.0.1 port <n>.` exactly when the forward really exists, which is the
   * moment we want.
   */
  private waitForBindSignal(
    entry: ForwardEntry,
    bound: Promise<void>,
    proc: ChildProcess,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.failForward(
          entry,
          "转发建立超时：ssh 没能建起这条隧道（远端不可达，或端口转发被拒）",
        );
        reject(new Error(entry.error));
      }, READY_TIMEOUT_MS);
      // ssh exiting before it binds (auth refused, forward rejected) must fail
      // now instead of waiting out the timeout — and so must a spawn that never
      // produced a process at all (ssh missing from PATH only emits "error",
      // "exit" is not guaranteed).
      proc.once("exit", () => {
        clearTimeout(timer);
        reject(new Error(entry.error ?? "转发进程已退出"));
      });
      proc.once("error", (error) => {
        clearTimeout(timer);
        reject(new Error(entry.error ?? `转发进程启动失败：${error.message}`));
      });
      void bound.then(() => {
        clearTimeout(timer);
        if (entry.state !== "connecting") {
          reject(new Error(entry.error ?? "转发建立失败"));
          return;
        }
        resolve();
      });
    });
  }

  private async pickLocalPort(preferred: number): Promise<number> {
    for (let i = 0; i < MAX_PORT_ATTEMPTS; i++) {
      const candidate = preferred + i;
      if (candidate > MAX_PORT) break;
      if (this.isLocalPortTaken(candidate)) continue;
      if (await this.canBind(candidate)) return candidate;
    }
    throw new Error(
      `本地端口分配失败：${preferred}–${Math.min(preferred + MAX_PORT_ATTEMPTS - 1, MAX_PORT)} 均不可用`,
    );
  }

  /** Ports already assigned to live tunnels of this manager (preview + auth). */
  private isLocalPortTaken(port: number): boolean {
    for (const entry of this.entries.values()) {
      if (entry.state !== "failed" && entry.localPort === port) return true;
    }
    for (const entry of this.authEntries.values()) {
      if (entry.state !== "failed" && entry.localPort === port) return true;
    }
    for (const entry of this.mcpEntries.values()) {
      if (entry.state !== "failed" && entry.localPort === port) return true;
    }
    return false;
  }

  private canBind(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const server = net.createServer();
      server.once("error", () => resolve(false));
      server.listen({ host: "127.0.0.1", port }, () => {
        server.close(() => resolve(true));
      });
    });
  }

  /** Mark failed, reject waiters, drop the entry, kill the process. Idempotent. */
  private failForward(entry: ForwardEntry, error: string): void {
    if (entry.state === "failed") return;
    entry.state = "failed";
    entry.error = error;
    this.untrack(entry);
    for (const w of entry.waiters) w.reject(new Error(error));
    entry.waiters = [];
    this.killProc(entry);
  }

  /** Intentional teardown (last session released / login settled / dispose) — silent, no waiters rejected. */
  private stopForward(entry: ForwardEntry): void {
    entry.state = "failed";
    this.untrack(entry);
    entry.waiters = [];
    this.killProc(entry);
  }

  private killProc(entry: ForwardEntry): void {
    if (!entry.proc) return;
    try {
      entry.proc.kill();
    } catch {
      // already dead
    }
    entry.proc = null;
  }
}
