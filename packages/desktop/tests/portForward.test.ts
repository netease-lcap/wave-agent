import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "events";
import { SSH_BASE_OPTIONS, LOCAL_HOST } from "../src/main/sshHosts";

const h = vi.hoisted(() => ({
  spawn: vi.fn(),
  /** sshHosts imports execFile for its login-shell probe — unused here. */
  execFile: vi.fn(),
  /** per-port probe result for the ready check (absent = connect succeeds) */
  connectResults: new Map<number, boolean>(),
  /** per-port bind result for canBind (absent = bind succeeds) */
  listenResults: new Map<number, boolean>(),
  /** next port handed out by listen({ port: 0 }) — the hidden IPv6 leg */
  nextEphemeralPort: 60_000,
}));

class FakeChild extends EventEmitter {
  kill = vi.fn();
  /** MCP 隧道用 `-v` 的 bind 报告当就绪信号（stdio 带 pipe）。 */
  stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
}

class FakeSocket extends EventEmitter {
  constructor(private port: number) {
    super();
  }
  destroy(): void {
    this.removeAllListeners();
  }
}

class FakeServer extends EventEmitter {
  private boundPort = 0;
  listen(opts: { port: number }, cb?: () => void): void {
    if (opts.port === 0) {
      // OS-assigned port for the hidden IPv6 leg
      this.boundPort = h.nextEphemeralPort++;
      cb?.();
      return;
    }
    if (h.listenResults.get(opts.port) ?? true) {
      this.boundPort = opts.port;
      cb?.();
    } else {
      this.emit("error", new Error("EADDRINUSE"));
    }
  }
  address(): { port: number } {
    return { port: this.boundPort };
  }
  close(cb?: () => void): void {
    cb?.();
  }
}

vi.mock("node:child_process", () => ({ spawn: h.spawn, execFile: h.execFile }));

vi.mock("net", () => ({
  connect: (opts: { port: number }) => {
    const socket = new FakeSocket(opts.port);
    process.nextTick(() => {
      if (h.connectResults.get(opts.port) ?? true) socket.emit("connect");
      else socket.emit("error", new Error("ECONNREFUSED"));
    });
    return socket;
  },
  createServer: () => new FakeServer(),
}));

import {
  MCP_AUTH_TUNNEL_IDLE_MS,
  PortForwardManager,
  mcpAuthorizationCallbackPort,
  rewriteForwardedUrl,
  type LegProbe,
  type LegProber,
} from "../src/main/portForward";

const lastChild = (): FakeChild =>
  h.spawn.mock.results.at(-1)?.value as FakeChild;

/**
 * Preview acquires probe their two forwarded legs over loopback; tests must
 * never open a real socket, so every manager gets a fake prober. The default
 * answers "live" on both legs, i.e. the IPv4 leg wins.
 */
const newManager = (probeLeg: LegProber = async () => "live") =>
  new PortForwardManager({ probeLeg });

/** Prober whose answer depends on the local port each leg was given. */
const probesByPort = (
  results: Map<number, LegProbe>,
): { probeLeg: LegProber; probeLegSpy: ReturnType<typeof vi.fn> } => {
  const probeLegSpy = vi.fn(
    async (...args: unknown[]) => results.get(args[1] as number) ?? "unknown",
  );
  return { probeLeg: probeLegSpy as unknown as LegProber, probeLegSpy };
};

beforeEach(() => {
  h.spawn.mockReset();
  h.connectResults.clear();
  h.listenResults.clear();
  h.nextEphemeralPort = 60_000;
  h.spawn.mockImplementation(() => new FakeChild());
});

afterEach(() => {
  // any lingering forward would keep a fake child alive — nothing to leak, but
  // reset the singleton state between tests.
});

describe("PortForwardManager.acquire", () => {
  it("passes local hosts through without spawning ssh", async () => {
    const manager = newManager();
    await expect(
      manager.acquire(LOCAL_HOST, "http://localhost:5173/x"),
    ).resolves.toEqual({
      url: "http://localhost:5173/x",
      originalUrl: "http://localhost:5173/x",
    });
    expect(h.spawn).not.toHaveBeenCalled();
    manager.dispose();
  });

  it("rejects non-http(s) schemes and unparseable URLs", async () => {
    const manager = newManager();
    await expect(manager.acquire("prod", "file:///etc/passwd")).rejects.toThrow(
      "仅支持 http/https",
    );
    await expect(manager.acquire("prod", "not a url")).rejects.toThrow(
      "无法解析链接",
    );
    manager.dispose();
  });

  it("spawns ssh -N -L bound to 127.0.0.1 and returns the rewritten URL", async () => {
    const manager = newManager();
    const result = await manager.acquire(
      "prod",
      "http://localhost:5173/proto?x=1#top",
    );
    expect(h.spawn).toHaveBeenCalledWith(
      "ssh",
      [
        ...SSH_BASE_OPTIONS,
        // 每条 -N -L 都开应用层心跳：合盖/换网后 TCP 半开没有 RST，只有它能
        // 在有界时间内发现死隧道（buildSshTunnelArgs 的同一理由）。
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=4",
        "-N",
        // 远端两个回环族各一条腿，远端端点不写 localhost（sshd 会解析成 ::1
        // 且不回落，只绑 127.0.0.1 的服务会得到空响应）。
        "-L",
        "127.0.0.1:5173:127.0.0.1:5173",
        "-L",
        "127.0.0.1:60000:[::1]:5173",
        "prod",
      ],
      { stdio: "ignore", windowsHide: true },
    );
    expect(result).toEqual({
      url: "http://127.0.0.1:5173/proto?x=1#top",
      originalUrl: "http://localhost:5173/proto?x=1#top",
    });
    manager.dispose();
  });

  it("defaults https URLs to port 443", async () => {
    const manager = newManager();
    const result = await manager.acquire("prod", "https://example.test/");
    expect(h.spawn.mock.calls[0][1]).toContain("127.0.0.1:443:127.0.0.1:443");
    expect(result.url).toBe("https://127.0.0.1:443/");
    manager.dispose();
  });

  it("increments to the first free local port when the preferred one is taken", async () => {
    const manager = newManager();
    h.listenResults.set(5173, false);
    const result = await manager.acquire("prod", "http://localhost:5173/app");
    expect(h.spawn.mock.calls[0][1]).toContain("127.0.0.1:5174:127.0.0.1:5173");
    expect(result.url).toBe("http://127.0.0.1:5174/app");
    manager.dispose();
  });

  it("reuses a ready tunnel: repeated acquires do not spawn again", async () => {
    const manager = newManager();
    const first = await manager.acquire(
      "prod",
      "http://localhost:5173/a",
      "s1",
    );
    const second = await manager.acquire(
      "prod",
      "http://localhost:5173/b",
      "s1",
    );
    expect(h.spawn).toHaveBeenCalledTimes(1);
    expect(second.url).toBe("http://127.0.0.1:5173/b");
    expect(first.url).toBe("http://127.0.0.1:5173/a");
    // a second session sharing the tunnel keeps it alive after s1 drops it
    await manager.acquire("prod", "http://localhost:5173/c", "s2");
    manager.releaseSession("s1");
    expect(lastChild().kill).not.toHaveBeenCalled();
    // the tunnel dies only when the last referencing session releases
    manager.releaseSession("s2");
    expect(lastChild().kill).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it("shares a single tunnel between concurrent acquires while connecting", async () => {
    const manager = newManager();
    // Both acquires run before the ready probe resolves, so the second must
    // park on the first entry's waiter list.
    const [a, b] = await Promise.all([
      manager.acquire("prod", "http://localhost:5173/a", "s1"),
      manager.acquire("prod", "http://localhost:5173/b", "s2"),
    ]);
    expect(h.spawn).toHaveBeenCalledTimes(1);
    expect(a.url).toBe("http://127.0.0.1:5173/a");
    expect(b.url).toBe("http://127.0.0.1:5173/b");
    manager.dispose();
  });
});

describe("PortForwardManager preview loopback selection", () => {
  // 两条腿的本地端口：IPv4 腿 5173、IPv6 腿取 OS 临时端口（FakeServer 发 60000）。
  const V4 = 5173;
  const V6 = 60_000;

  it("loads the IPv6 leg's local port when only that remote loopback answers", async () => {
    const { probeLeg } = probesByPort(
      new Map([
        [V4, "dead"],
        [V6, "live"],
      ]),
    );
    const manager = newManager(probeLeg);
    const result = await manager.acquire("prod", "http://localhost:5173/app");
    expect(result.url).toBe(`http://127.0.0.1:${V6}/app`);
    manager.dispose();
  });

  it("keeps the IPv4 leg when both answer or neither does", async () => {
    const cases: Array<Map<number, LegProbe>> = [
      new Map([
        [V4, "live"],
        [V6, "live"],
      ]),
      new Map([
        [V4, "dead"],
        [V6, "dead"],
      ]),
      // 超时不算「没服务」：服务可能只是慢，仍按 IPv4 返回
      new Map([
        [V4, "unknown"],
        [V6, "unknown"],
      ]),
    ];
    for (const results of cases) {
      h.nextEphemeralPort = V6;
      const { probeLeg } = probesByPort(results);
      const manager = newManager(probeLeg);
      const result = await manager.acquire("prod", "http://localhost:5173/");
      expect(result.url).toBe(`http://127.0.0.1:${V4}/`);
      manager.dispose();
    }
  });

  it("falls back to the IPv6 leg when IPv4 is reset but IPv6 times out", async () => {
    const { probeLeg } = probesByPort(
      new Map([
        [V4, "dead"],
        [V6, "unknown"],
      ]),
    );
    const manager = newManager(probeLeg);
    const result = await manager.acquire("prod", "http://localhost:5173/");
    expect(result.url).toBe(`http://127.0.0.1:${V6}/`);
    manager.dispose();
  });

  it("re-probes an already ready tunnel on reuse and keeps one ssh process", async () => {
    // 服务晚于隧道启动：第一次两边都没有（默认 IPv4），重试时 IPv6 腿起来了。
    const results = new Map<number, LegProbe>([
      [V4, "dead"],
      [V6, "dead"],
    ]);
    const { probeLeg } = probesByPort(results);
    const manager = newManager(probeLeg);
    const first = await manager.acquire(
      "prod",
      "http://localhost:5173/a",
      "s1",
    );
    expect(first.url).toBe(`http://127.0.0.1:${V4}/a`);

    results.set(V6, "live");
    const retry = await manager.acquire(
      "prod",
      "http://localhost:5173/a",
      "s1",
    );
    expect(retry.url).toBe(`http://127.0.0.1:${V6}/a`);
    expect(h.spawn).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it("probes the legs for a concurrent waiter parked on the same tunnel", async () => {
    const { probeLeg } = probesByPort(
      new Map([
        [V4, "dead"],
        [V6, "live"],
      ]),
    );
    const manager = newManager(probeLeg);
    const [a, b] = await Promise.all([
      manager.acquire("prod", "http://localhost:5173/a", "s1"),
      manager.acquire("prod", "http://localhost:5173/b", "s2"),
    ]);
    expect(h.spawn).toHaveBeenCalledTimes(1);
    expect(a.url).toBe(`http://127.0.0.1:${V6}/a`);
    expect(b.url).toBe(`http://127.0.0.1:${V6}/b`);
    manager.dispose();
  });

  it("does not squat the adjacent port an MCP callback may need exactly", async () => {
    // 隐藏的 IPv6 腿拿 OS 临时端口，不再从远端端口往上扫：5173 的预览不会顺手
    // 占掉 5174，redirect_uri 固定为 5174 的 MCP 回调隧道仍然建得起来。
    const manager = newManager();
    await manager.acquire("prod", "http://localhost:5173/");
    h.spawn.mockImplementation(() => {
      const child = new FakeChild();
      queueMicrotask(() =>
        child.stderr.emit(
          "data",
          "debug1: Local forwarding listening on 127.0.0.1 port 5174.\n",
        ),
      );
      return child;
    });
    await expect(
      manager.forwardMcpCallback("prod", mcpAuthUrl(5174)),
    ).resolves.toEqual({
      url: mcpAuthUrl(5174),
      originalUrl: mcpAuthUrl(5174),
    });
    manager.dispose();
  });

  it("probes with the parsed scheme even when the link spells it uppercase", async () => {
    const protocols: string[] = [];
    const manager = newManager(async (protocol, localPort) => {
      protocols.push(protocol);
      return localPort === V6 ? "live" : "dead";
    });
    const [a, b] = await Promise.all([
      manager.acquire("prod", "HTTPS://localhost:5173/a", "s1"),
      manager.acquire("prod", "HTTPS://localhost:5173/b", "s2"),
    ]);
    expect(h.spawn).toHaveBeenCalledTimes(1);
    expect(a.url).toBe(`https://127.0.0.1:${V6}/a`);
    expect(b.url).toBe(`https://127.0.0.1:${V6}/b`);
    expect(protocols.length).toBeGreaterThan(0);
    expect(protocols.every((p) => p === "https:")).toBe(true);
    manager.dispose();
  });

  it("rejects when the tunnel dies while the legs are being probed", async () => {
    const manager = newManager(async () => {
      lastChild().emit("exit", 255, null);
      return "dead";
    });
    await expect(
      manager.acquire("prod", "http://localhost:5173/"),
    ).rejects.toThrow("转发连接已断开");
    manager.dispose();
  });
});

describe("PortForwardManager lifecycle", () => {
  it("kills the ssh process when the referencing session is deleted", async () => {
    const manager = newManager();
    await manager.acquire("prod", "http://localhost:5173/", "s1");
    expect(lastChild().kill).not.toHaveBeenCalled();
    manager.releaseSession("s1");
    expect(lastChild().kill).toHaveBeenCalledTimes(1);
    // a later acquire starts a fresh tunnel
    await manager.acquire("prod", "http://localhost:5173/", "s1");
    expect(h.spawn).toHaveBeenCalledTimes(2);
    manager.dispose();
  });

  it("acquiring from the same session is idempotent — one release kills the tunnel", async () => {
    const manager = newManager();
    await manager.acquire("prod", "http://localhost:5173/", "s1");
    await manager.acquire("prod", "http://localhost:5173/", "s1");
    manager.releaseSession("s1");
    expect(h.spawn).toHaveBeenCalledTimes(1);
    expect(lastChild().kill).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it("releasing a session with no references is a no-op", async () => {
    const manager = newManager();
    await manager.acquire("prod", "http://localhost:5173/", "s1");
    manager.releaseSession("s2");
    expect(lastChild().kill).not.toHaveBeenCalled();
    manager.dispose();
  });

  it("fails the forward when the ssh process exits on its own (remote unreachable)", async () => {
    const manager = newManager();
    await manager.acquire("prod", "http://localhost:5173/");
    const child = lastChild();
    child.emit("exit", 255, null);
    // entry is gone — the next acquire must re-spawn
    const result = await manager.acquire("prod", "http://localhost:5173/");
    expect(h.spawn).toHaveBeenCalledTimes(2);
    expect(result.url).toBe("http://127.0.0.1:5173/");
    manager.dispose();
  });

  it("rejects with an actionable error when the ssh process fails to spawn", async () => {
    const manager = newManager();
    // Keep the ready check open so the error lands while the entry is still
    // 'connecting' (a successful probe would resolve the acquire first).
    h.connectResults.set(5173, false);
    const p = manager.acquire("prod", "http://localhost:5173/");
    await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(1));
    (h.spawn.mock.results[0].value as FakeChild).emit(
      "error",
      new Error("ENOENT"),
    );
    await expect(p).rejects.toThrow("转发进程启动失败：ENOENT");
    // the failed entry is removed — retry re-spawns
    h.connectResults.set(5173, true);
    const result = await manager.acquire("prod", "http://localhost:5173/");
    expect(h.spawn).toHaveBeenCalledTimes(2);
    expect(result.url).toBe("http://127.0.0.1:5173/");
    manager.dispose();
  });

  it("fails with a timeout error when the tunnel never comes up (remote service down)", async () => {
    vi.useFakeTimers();
    try {
      const manager = newManager();
      h.connectResults.set(5173, false);
      const p = manager.acquire("prod", "http://localhost:5173/");
      // attach the rejection handler BEFORE advancing timers, or the timeout
      // rejection is flagged unhandled while advanceTimersByTimeAsync awaits.
      const assertion = expect(p).rejects.toThrow("转发建立超时");
      await vi.advanceTimersByTimeAsync(20_000);
      await assertion;
      // entry removed — retry starts a fresh tunnel
      h.connectResults.set(5173, true);
      const result = await manager.acquire("prod", "http://localhost:5173/");
      expect(h.spawn).toHaveBeenCalledTimes(2);
      expect(result.url).toBe("http://127.0.0.1:5173/");
      manager.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("dispose kills every live tunnel", async () => {
    const manager = newManager();
    await manager.acquire("prod", "http://localhost:5173/");
    await manager.acquire("prod", "http://localhost:8080/");
    const children = h.spawn.mock.results.map((r) => r.value as FakeChild);
    expect(children).toHaveLength(2);
    manager.dispose();
    expect(children[0].kill).toHaveBeenCalledTimes(1);
    expect(children[1].kill).toHaveBeenCalledTimes(1);
  });
});

describe("rewriteForwardedUrl", () => {
  it("pins the host to 127.0.0.1 and preserves path/search/hash", () => {
    expect(rewriteForwardedUrl("http://localhost:5173/app?a=1#sec", 5173)).toBe(
      "http://127.0.0.1:5173/app?a=1#sec",
    );
    expect(rewriteForwardedUrl("http://localhost:5173", 5174)).toBe(
      "http://127.0.0.1:5174/",
    );
  });
});

describe("PortForwardManager.forwardAuthCallback", () => {
  const authUrl = (port = 3456): string =>
    // Mirrors authService.startLocalAuthServer: callback_url is a bare
    // `http://127.0.0.1:<port>` (no path) — the server reads code from query only.
    `https://sso.example.test/login?client_id=x&callback_url=${encodeURIComponent(`http://127.0.0.1:${port}`)}`;

  it("spawns a 127.0.0.1→127.0.0.1 tunnel and rewrites callback_url to the local port", async () => {
    const manager = newManager();
    const forward = await manager.forwardAuthCallback("prod", authUrl());
    expect(h.spawn).toHaveBeenCalledWith(
      "ssh",
      [
        ...SSH_BASE_OPTIONS,
        // 每条 -N -L 都开应用层心跳：合盖/换网后 TCP 半开没有 RST，只有它能
        // 在有界时间内发现死隧道（buildSshTunnelArgs 的同一理由）。
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=4",
        "-N",
        "-L",
        "127.0.0.1:3456:127.0.0.1:3456",
        "prod",
      ],
      { stdio: "ignore", windowsHide: true },
    );
    // The daemon binds the remote 127.0.0.1 explicitly — the remote end must
    // be 127.0.0.1, not localhost (which ssh may resolve to ::1).
    const rewritten = new URL(forward.authUrl);
    expect(rewritten.searchParams.get("callback_url")).toBe(
      "http://127.0.0.1:3456",
    );
    // the SSO page and its other params are preserved
    expect(rewritten.searchParams.get("client_id")).toBe("x");
    forward.close();
    manager.dispose();
  });

  it("increments to the first free local port when the preferred one is taken", async () => {
    const manager = newManager();
    h.listenResults.set(3456, false);
    const forward = await manager.forwardAuthCallback("prod", authUrl());
    expect(h.spawn.mock.calls[0][1]).toContain("127.0.0.1:3457:127.0.0.1:3456");
    expect(new URL(forward.authUrl).searchParams.get("callback_url")).toBe(
      "http://127.0.0.1:3457",
    );
    forward.close();
    manager.dispose();
  });

  it("avoids colliding with a live preview tunnel on the same local port", async () => {
    const manager = newManager();
    await manager.forwardAuthCallback("prod", authUrl(5173));
    // same (host, remote port) key, but a different map — the preview tunnel
    // must still not reuse the auth tunnel's local port 5173
    const result = await manager.acquire("prod", "http://localhost:5173/");
    expect(result.url).toBe("http://127.0.0.1:5174/");
    manager.dispose();
  });

  it("rejects auth URLs without callback_url, with non-http protocol, or unparseable", async () => {
    const manager = newManager();
    await expect(
      manager.forwardAuthCallback("prod", "https://sso.example.test/login"),
    ).rejects.toThrow("缺少 callback_url");
    await expect(
      manager.forwardAuthCallback(
        "prod",
        `https://sso.example.test/login?callback_url=${encodeURIComponent("https://127.0.0.1:3456/cb")}`,
      ),
    ).rejects.toThrow("不支持的协议");
    await expect(
      manager.forwardAuthCallback("prod", "not a url"),
    ).rejects.toThrow("无法解析 SSO 回调地址");
    expect(h.spawn).not.toHaveBeenCalled();
    manager.dispose();
  });

  it("close() tears the tunnel down and a later login starts a fresh one", async () => {
    const manager = newManager();
    const forward = await manager.forwardAuthCallback("prod", authUrl());
    const child = lastChild();
    forward.close();
    expect(child.kill).toHaveBeenCalledTimes(1);
    await manager.forwardAuthCallback("prod", authUrl());
    expect(h.spawn).toHaveBeenCalledTimes(2);
    manager.dispose();
  });

  it("fails the tunnel when the ssh process dies on its own before the login settles", async () => {
    const manager = newManager();
    const forward = await manager.forwardAuthCallback("prod", authUrl());
    lastChild().emit("exit", 255, null);
    // entry is gone — a retry re-spawns
    await manager.forwardAuthCallback("prod", authUrl());
    expect(h.spawn).toHaveBeenCalledTimes(2);
    forward.close();
    manager.dispose();
  });

  it("dispose kills the callback tunnel", async () => {
    const manager = newManager();
    await manager.forwardAuthCallback("prod", authUrl(3456));
    const child = lastChild();
    manager.dispose();
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("rejects with an actionable error when ssh fails to spawn", async () => {
    const manager = newManager();
    h.connectResults.set(3456, false);
    const p = manager.forwardAuthCallback("prod", authUrl());
    await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(1));
    (h.spawn.mock.results[0].value as FakeChild).emit(
      "error",
      new Error("ENOENT"),
    );
    await expect(p).rejects.toThrow("转发进程启动失败：ENOENT");
    manager.dispose();
  });
});

const mcpAuthUrl = (port = 41234): string =>
  "https://as.example.com/authorize?client_id=wave&response_type=code" +
  "&code_challenge=x&state=abc" +
  "&redirect_uri=" +
  encodeURIComponent("http://127.0.0.1:" + port + "/callback");

describe("mcpAuthorizationCallbackPort", () => {
  it("takes the loopback port out of redirect_uri", () => {
    expect(mcpAuthorizationCallbackPort(mcpAuthUrl())).toBe(41234);
    expect(mcpAuthorizationCallbackPort(mcpAuthUrl(8080))).toBe(8080);
  });

  it("returns undefined when there is nothing a tunnel could serve", () => {
    expect(
      mcpAuthorizationCallbackPort("https://as.example.com/authorize?state=x"),
    ).toBe(undefined);
    // A public callback is reachable by the authorization server itself.
    expect(
      mcpAuthorizationCallbackPort(
        "https://as.example.com/authorize?redirect_uri=" +
          encodeURIComponent("https://wave.example.com/callback"),
      ),
    ).toBe(undefined);
    // Custom scheme (desktop deep link) needs no port forward either.
    expect(
      mcpAuthorizationCallbackPort(
        "https://as.example.com/authorize?redirect_uri=wave%3A%2Fcallback",
      ),
    ).toBe(undefined);
    expect(mcpAuthorizationCallbackPort("not a url")).toBe(undefined);
  });
});

describe("PortForwardManager.forwardMcpCallback", () => {
  /** ssh -v 打印的那一行 = 本地端真的 bind 了（就绪判据，见 waitForBindSignal）。 */
  const BIND_LINE =
    "debug1: Local forwarding listening on 127.0.0.1 port 41234.\n";

  beforeEach(() => {
    h.spawn.mockImplementation(() => {
      const child = new FakeChild();
      queueMicrotask(() => child.stderr.emit("data", BIND_LINE));
      return child;
    });
  });

  it("tunnels the remote 127.0.0.1 port into the SAME local port", async () => {
    const manager = newManager();
    const result = await manager.forwardMcpCallback("prod", mcpAuthUrl());

    // The local port must equal the remote one: redirect_uri (registered with DCR)
    // and the callback server's Host check both pin it (场景 37).
    expect(h.spawn.mock.calls[0][1]).toEqual([
      ...SSH_BASE_OPTIONS,
      "-o",
      "ExitOnForwardFailure=yes",
      // 应用层心跳：隧道被复用，半开的 socket 不会自己退出（见上一条用例）。
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=4",
      // -v：就绪判据来自 ssh 自己的 bind 报告，不是端口探测（本机回环拦截器
      // 会让探测在 ssh 握手完成前就成功）。
      "-v",
      "-N",
      "-L",
      "127.0.0.1:41234:127.0.0.1:41234",
      "prod",
    ]);
    // The URL handed to the browser is untouched — rewriting redirect_uri would
    // need the authorization server and the callback server to accept a string
    // neither of them ever saw.
    expect(result.url).toBe(mcpAuthUrl());
    manager.dispose();
  });

  it("refuses a taken local port instead of trying the next one", async () => {
    const manager = newManager();
    h.listenResults.set(41234, false);

    await expect(
      manager.forwardMcpCallback("prod", mcpAuthUrl()),
    ).rejects.toThrow("41234 端口已被占用");
    expect(h.spawn).not.toHaveBeenCalled();
    manager.dispose();
  });

  it("rejects URLs whose redirect_uri is not a loopback callback", async () => {
    const manager = newManager();
    await expect(
      manager.forwardMcpCallback("prod", "https://as.example.com/authorize"),
    ).rejects.toThrow("没有可转发的本机回调地址");
    expect(h.spawn).not.toHaveBeenCalled();
    manager.dispose();
  });

  it("reuses one tunnel per (host, port) across repeated authorizations", async () => {
    const manager = newManager();
    await manager.forwardMcpCallback("prod", mcpAuthUrl());
    await manager.forwardMcpCallback("prod", mcpAuthUrl());
    expect(h.spawn).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it("two authorizations racing share one tunnel and both keep the URL", async () => {
    const manager = newManager();
    // 连点两下「去授权」：第二份必须等第一份的隧道（不能另起一条 ssh）。
    const [first, second] = await Promise.all([
      manager.forwardMcpCallback("prod", mcpAuthUrl()),
      manager.forwardMcpCallback("prod", mcpAuthUrl()),
    ]);
    expect(h.spawn).toHaveBeenCalledTimes(1);
    // redirect_uri 一个字都不能改（注册字符串 + 回调服务器的 Host 校验）。
    expect(first.url).toBe(mcpAuthUrl());
    expect(second.url).toBe(mcpAuthUrl());
    manager.dispose();
  });

  it("a failed forward rejects the concurrent waiter too", async () => {
    const manager = newManager();
    h.listenResults.set(41234, false);
    const [first, second] = await Promise.allSettled([
      manager.forwardMcpCallback("prod", mcpAuthUrl()),
      manager.forwardMcpCallback("prod", mcpAuthUrl()),
    ]);
    expect(first.status).toBe("rejected");
    expect(second.status).toBe("rejected");
    expect(h.spawn).not.toHaveBeenCalled();
    manager.dispose();
  });

  it("closes an idle tunnel and rebuilds it on the next authorization", async () => {
    vi.useFakeTimers();
    try {
      const manager = newManager();
      await manager.forwardMcpCallback("prod", mcpAuthUrl());
      const child = lastChild();
      await vi.advanceTimersByTimeAsync(MCP_AUTH_TUNNEL_IDLE_MS);
      expect(child.kill).toHaveBeenCalledTimes(1);

      await manager.forwardMcpCallback("prod", mcpAuthUrl());
      expect(h.spawn).toHaveBeenCalledTimes(2);
      manager.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("dispose kills the MCP tunnel too", async () => {
    const manager = newManager();
    await manager.forwardMcpCallback("prod", mcpAuthUrl());
    const child = lastChild();
    manager.dispose();
    expect(child.kill).toHaveBeenCalledTimes(1);
  });
});
