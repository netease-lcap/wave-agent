import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "events";

const h = vi.hoisted(() => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
  existsSync: vi.fn(),
  unlinkSync: vi.fn(),
  createConnection: vi.fn(),
  createServer: vi.fn(),
  SocketClient: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  execFile: h.execFile,
  spawn: h.spawn,
}));

vi.mock("fs", () => ({
  existsSync: h.existsSync,
  unlinkSync: h.unlinkSync,
}));

vi.mock("net", () => ({
  createConnection: h.createConnection,
  createServer: h.createServer,
}));

vi.mock("../src/main/stdio/socketClient", () => ({
  SocketClient: h.SocketClient,
}));

import {
  getRemoteHomeDir,
  remoteDaemonSocketPath,
  localDaemonSocketPath,
  remoteDaemonAlive,
  startRemoteDaemon,
  waitForRemoteDaemon,
  ensureRemoteDaemon,
  connectRemoteDaemon,
  connectRemoteDaemonSocket,
  connectRemoteDaemonTcp,
  remoteRuntimeNodePath,
  runtimeMarker,
  DAEMON_START_TIMEOUT_MS,
  DAEMON_POLL_INTERVAL_MS,
} from "../src/main/remoteCli";
import { resetRemoteShellCache, shellQuote } from "../src/main/sshHosts";
import { buildSshTunnelArgs } from "../src/main/sshHosts";

type StubResult = { stdout?: string; error?: Error };
const LOGIN_SHELL: StubResult = { stdout: "/bin/bash" };
const SOCKET_MISSING = new Error("no such socket");

const HOME = "/home/alice";
/** The managed runtime the CLI and every remote probe run on. */
const RUNTIME_NODE = remoteRuntimeNodePath(HOME);

/** Runtime probe answering "glibc linux-x64, runtime already installed". */
const RUNTIME_INSTALLED: StubResult = {
  stdout:
    `WAVE_HOST_PLATFORM_V1 Linux|x86_64|glibc\n` +
    `WAVE_RUNTIME_MARKER_V1 ${runtimeMarker("linux-x64")}\n`,
};

/** Queue-driven execFile mock; when the queue runs dry, `dry` decides. */
/** node's real `execFile` callback: `(error, stdout, stderr)` — three arguments,
 *  not a merged `{ stdout }` object (that was the promisify-era fake). */
type ExecFileCallback = (
  error: Error | null,
  stdout: string,
  stderr: string,
) => void;

function stubExec(results: StubResult[], dry: "success" | "fail" = "success") {
  const queue = [...results];
  h.execFile.mockImplementation(
    (_cmd: string, _args: string[], _opts: unknown, cb: ExecFileCallback) => {
      const next =
        queue.shift() ??
        (dry === "fail" ? { error: SOCKET_MISSING } : { stdout: "" });
      // node's own callback shape: `(error, stdout, stderr)`.
      if (next.error) cb(next.error, "", "");
      else cb(null, next.stdout ?? "", "");
    },
  );
}

/** Fake tunnel child process: EventEmitter with stderr + kill. */
function makeTunnel() {
  const tunnel = new EventEmitter() as EventEmitter & {
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
  };
  tunnel.stderr = new EventEmitter();
  tunnel.kill = vi.fn();
  return tunnel;
}

/** Fake client socket: EventEmitter with destroy (SocketClient ctor hooks it). */
function makeSocket() {
  const sock = new EventEmitter() as EventEmitter & {
    destroy: ReturnType<typeof vi.fn>;
  };
  sock.destroy = vi.fn();
  return sock;
}

/** Fake `net.createServer` used by allocateLoopbackPort to pick a free port. */
function makePortAllocator(port: number) {
  return {
    once: vi.fn(),
    listen: vi.fn((_port: number, _host: string, cb: () => void) => cb()),
    address: vi.fn(() => ({ port, address: "127.0.0.1", family: "IPv4" })),
    close: vi.fn((cb: () => void) => cb()),
  };
}

beforeEach(() => {
  h.execFile.mockReset();
  h.spawn.mockReset();
  h.existsSync.mockReset();
  h.unlinkSync.mockReset();
  h.createConnection.mockReset();
  h.createServer.mockReset();
  h.SocketClient.mockReset();
  resetRemoteShellCache();
});

describe("getRemoteHomeDir", () => {
  it("returns the trimmed $HOME", async () => {
    stubExec([LOGIN_SHELL, { stdout: "/home/alice\n" }]);
    await expect(getRemoteHomeDir("prod")).resolves.toBe("/home/alice");
  });

  it("throws a user-facing error when the probe fails or is empty", async () => {
    stubExec([LOGIN_SHELL, { error: new Error("ssh: connect failed") }]);
    await expect(getRemoteHomeDir("prod")).rejects.toThrow(
      "无法获取主机 prod 的远端主目录（$HOME）",
    );

    // distinct host so the cached login shell from 'prod' doesn't shift the queue
    stubExec([LOGIN_SHELL, { stdout: "  \n" }]);
    await expect(getRemoteHomeDir("prod-empty")).rejects.toThrow(
      "无法获取主机 prod-empty 的远端主目录（$HOME）",
    );
  });
});

describe("daemon socket paths", () => {
  it("builds the remote socket under ~/.wave", () => {
    expect(remoteDaemonSocketPath("/home/alice")).toBe(
      "/home/alice/.wave/daemon-desktop.sock",
    );
  });

  it("builds a per-host local socket in the tmp dir (host chars sanitized)", () => {
    const p = localDaemonSocketPath("prod");
    expect(p.endsWith("wave-daemon-prod.sock")).toBe(true);
    const weird = localDaemonSocketPath("my host/with:chars");
    expect(weird.endsWith("wave-daemon-my_host_with_chars.sock")).toBe(true);
  });
});

describe("remoteDaemonAlive", () => {
  it("returns true when the probe connection succeeds", async () => {
    stubExec([LOGIN_SHELL, { stdout: "" }]);
    await expect(
      remoteDaemonAlive("prod", "/home/alice/.wave/daemon-desktop.sock"),
    ).resolves.toBe(true);
  });

  it("returns false when the probe fails (socket absent)", async () => {
    stubExec([LOGIN_SHELL, { error: SOCKET_MISSING }]);
    await expect(remoteDaemonAlive("prod", "/gone.sock")).resolves.toBe(false);
  });

  it("returns false when the socket exists but the daemon is dead (stale socket)", async () => {
    stubExec([LOGIN_SHELL, { error: new Error("ECONNREFUSED") }]);
    await expect(
      remoteDaemonAlive("prod", "/home/alice/.wave/daemon-desktop.sock"),
    ).resolves.toBe(false);
  });

  it("probes with a node net.connect so a stale socket reads as dead", async () => {
    stubExec([LOGIN_SHELL, { stdout: "" }]);
    await remoteDaemonAlive("prod", "/home/alice/.wave/daemon-desktop.sock");
    const remoteCmd = (h.execFile.mock.calls[1][1] as string[]).at(
      -1,
    ) as string;
    expect(remoteCmd).toContain("node -e");
    expect(remoteCmd).toContain(".connect(");
    expect(remoteCmd).toContain("/home/alice/.wave/daemon-desktop.sock");
  });

  it("runs the probe on the managed runtime when one is resolved", async () => {
    stubExec([LOGIN_SHELL, { stdout: "" }]);
    await remoteDaemonAlive(
      "prod",
      "/home/alice/.wave/daemon-desktop.sock",
      RUNTIME_NODE,
    );
    const remoteCmd = (h.execFile.mock.calls[1][1] as string[]).at(
      -1,
    ) as string;
    // Unquoted substring check: the login-shell wrapper re-quotes everything.
    expect(remoteCmd).toContain(".wave/runtime/node/bin/node");
  });
});

describe("startRemoteDaemon", () => {
  it("launches the shim on the managed runtime, detached", async () => {
    stubExec([LOGIN_SHELL, { stdout: "" }]);
    await startRemoteDaemon(
      "prod",
      RUNTIME_NODE,
      "/home/alice/.wave/cli/desktop/bin/wave-code.js",
      "/home/alice/.wave/daemon-desktop.sock",
    );
    const remoteCmd = (h.execFile.mock.calls[1][1] as string[]).at(
      -1,
    ) as string;
    // The login-shell wrapper re-quotes the whole command, so the inner
    // shellQuote literals appear escaped — build the expectation the same way.
    const expected = `/bin/bash -lic ${shellQuote(
      `nohup ${shellQuote(RUNTIME_NODE)} ${shellQuote("/home/alice/.wave/cli/desktop/bin/wave-code.js")} --daemon ${shellQuote("/home/alice/.wave/daemon-desktop.sock")} </dev/null >/dev/null 2>&1 &`,
    )}`;
    expect(remoteCmd).toBe(expected);
  });
});

describe("waitForRemoteDaemon", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns as soon as the socket appears", async () => {
    vi.useFakeTimers();
    // probe1: shell + probe (missing); probe2: cached shell + probe (ok).
    stubExec([LOGIN_SHELL, { error: SOCKET_MISSING }, { stdout: "" }]);
    const promise = waitForRemoteDaemon(
      "prod",
      "/home/alice/.wave/daemon-desktop.sock",
    );
    await vi.advanceTimersByTimeAsync(DAEMON_POLL_INTERVAL_MS);
    await expect(promise).resolves.toBeUndefined();
  });

  it("throws 启动超时 when the socket never appears", async () => {
    vi.useFakeTimers();
    stubExec([LOGIN_SHELL], "fail");
    const promise = waitForRemoteDaemon(
      "prod",
      "/home/alice/.wave/daemon-desktop.sock",
    );
    // Attach the rejection handler up front — the rejection lands mid-advance
    // and would otherwise be reported as an unhandled rejection.
    const assertion = expect(promise).rejects.toThrow(
      "远端 wave daemon 启动超时（prod）",
    );
    await vi.advanceTimersByTimeAsync(
      DAEMON_START_TIMEOUT_MS + DAEMON_POLL_INTERVAL_MS,
    );
    await assertion;
  });
});

describe("ensureRemoteDaemon", () => {
  // Bundled CLI source as desktopHost would load it (loadBundledCliSource).
  const BUNDLE_HASH = "a".repeat(64); // sha256 of the bundled wave.mjs
  const SOURCE = {
    dir: "/app/root/resources/wave-cli",
    bundleSha256: BUNDLE_HASH,
  };
  const SHIM = "/home/alice/.wave/cli/desktop/bin/wave-code.js";

  it("returns the socket path without launching when the daemon already runs", async () => {
    stubExec([
      LOGIN_SHELL, // login shell probe
      { stdout: HOME }, // echo $HOME
      RUNTIME_INSTALLED, // runtime probe → already installed
      { stdout: `${BUNDLE_HASH}\n` }, // hash probe == bundle → no push
      { stdout: "" }, // probe ok
    ]);
    const socketPath = await ensureRemoteDaemon("prod", SOURCE);
    expect(socketPath).toBe("/home/alice/.wave/daemon-desktop.sock");
    const commands = h.execFile.mock.calls.map(
      (c) => (c[1] as string[]).at(-1) as string,
    );
    expect(commands.some((c) => c.includes("nohup"))).toBe(false);
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it("launches nohup with the pushed shim on the managed runtime when the daemon is missing", async () => {
    stubExec([
      LOGIN_SHELL, // login shell probe
      { stdout: HOME }, // echo $HOME
      RUNTIME_INSTALLED, // runtime probe → already installed
      { stdout: `${BUNDLE_HASH}\n` }, // hash probe == bundle → no push
      { error: SOCKET_MISSING }, // probe → not alive
      { stdout: "" }, // nohup launch
      { stdout: "" }, // probe → alive
    ]);
    const socketPath = await ensureRemoteDaemon("prod", SOURCE);
    expect(socketPath).toBe("/home/alice/.wave/daemon-desktop.sock");
    const commands = h.execFile.mock.calls.map(
      (c) => (c[1] as string[]).at(-1) as string,
    );
    const launch = commands.find((c) => c.includes("nohup"));
    expect(launch).toBe(
      `/bin/bash -lic ${shellQuote(
        `nohup ${shellQuote(RUNTIME_NODE)} ${shellQuote(SHIM)} --daemon ${shellQuote("/home/alice/.wave/daemon-desktop.sock")} </dev/null >/dev/null 2>&1 &`,
      )}`,
    );
  });
});

describe("connectRemoteDaemonSocket", () => {
  it("forwards the remote socket over ssh -N -L and wraps it in a SocketClient", async () => {
    const tunnel = makeTunnel();
    h.spawn.mockReturnValue(tunnel);
    h.existsSync.mockReturnValue(true);
    const sock = makeSocket();
    h.createConnection.mockReturnValue(sock);
    setTimeout(() => sock.emit("connect"), 0);

    const result = await connectRemoteDaemonSocket(
      "prod",
      "/home/alice/.wave/daemon-desktop.sock",
    );
    expect(result.tunnel).toBe(tunnel);
    expect(h.SocketClient).toHaveBeenCalledWith(sock);
    expect(result.client).toBe(h.SocketClient.mock.instances[0]);

    const localSocket = localDaemonSocketPath("prod");
    expect(h.spawn).toHaveBeenCalledWith(
      "ssh",
      buildSshTunnelArgs(
        "prod",
        localSocket,
        "/home/alice/.wave/daemon-desktop.sock",
      ),
      expect.any(Object),
    );
    // Plain spawn — the tunnel runs no remote command, no login shell needed.
    const args = h.spawn.mock.calls[0][1] as string[];
    expect(args).not.toContain("-lic");
  });

  it("unlinks a stale local socket before starting the tunnel", async () => {
    const tunnel = makeTunnel();
    h.spawn.mockReturnValue(tunnel);
    h.existsSync.mockReturnValue(true);
    const sock = makeSocket();
    h.createConnection.mockReturnValue(sock);
    setTimeout(() => sock.emit("connect"), 0);

    await connectRemoteDaemonSocket(
      "prod",
      "/home/alice/.wave/daemon-desktop.sock",
    );
    expect(h.unlinkSync).toHaveBeenCalledWith(localDaemonSocketPath("prod"));
  });

  it("kills the tunnel and throws when ssh exits before the socket is ready", async () => {
    const tunnel = makeTunnel();
    h.spawn.mockReturnValue(tunnel);
    h.existsSync.mockReturnValue(false); // forward never materializes

    const pending = connectRemoteDaemonSocket(
      "prod",
      "/home/alice/.wave/daemon-desktop.sock",
    );
    tunnel.emit("exit", 255, null);
    await expect(pending).rejects.toThrow("无法连接远端 wave daemon");
    expect(tunnel.kill).toHaveBeenCalled();
  });
});

describe("connectRemoteDaemonTcp", () => {
  it("forwards to a free loopback port and wraps the connection in a SocketClient", async () => {
    const tunnel = makeTunnel();
    h.spawn.mockReturnValue(tunnel);
    h.createServer.mockReturnValue(makePortAllocator(43211));
    const sock = makeSocket();
    h.createConnection.mockReturnValue(sock);
    setTimeout(() => sock.emit("connect"), 0);

    const result = await connectRemoteDaemonTcp(
      "prod",
      "/home/alice/.wave/daemon-desktop.sock",
    );
    expect(result.tunnel).toBe(tunnel);
    expect(h.SocketClient).toHaveBeenCalledWith(sock);
    expect(result.client).toBe(h.SocketClient.mock.instances[0]);

    expect(h.createServer).toHaveBeenCalled();
    expect(h.spawn).toHaveBeenCalledWith(
      "ssh",
      buildSshTunnelArgs(
        "prod",
        "127.0.0.1:43211",
        "/home/alice/.wave/daemon-desktop.sock",
      ),
      expect.any(Object),
    );
    expect(h.createConnection).toHaveBeenCalledWith({
      host: "127.0.0.1",
      port: 43211,
    });
  });

  it("kills the tunnel and throws when ssh exits before the port is ready", async () => {
    const tunnel = makeTunnel();
    h.spawn.mockReturnValue(tunnel);
    h.createServer.mockReturnValue(makePortAllocator(43211));

    const pending = connectRemoteDaemonTcp(
      "prod",
      "/home/alice/.wave/daemon-desktop.sock",
    );
    tunnel.emit("exit", 255, null);
    await expect(pending).rejects.toThrow("无法连接远端 wave daemon");
    expect(tunnel.kill).toHaveBeenCalled();
  });
});

describe("connectRemoteDaemon transport selection", () => {
  it("uses the TCP transport on Windows", async () => {
    const original = process.platform;
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      const tunnel = makeTunnel();
      h.spawn.mockReturnValue(tunnel);
      h.createServer.mockReturnValue(makePortAllocator(43211));
      const sock = makeSocket();
      h.createConnection.mockReturnValue(sock);
      setTimeout(() => sock.emit("connect"), 0);

      await connectRemoteDaemon(
        "prod",
        "/home/alice/.wave/daemon-desktop.sock",
      );
      expect(h.createServer).toHaveBeenCalled();
      expect(h.spawn).toHaveBeenCalledWith(
        "ssh",
        buildSshTunnelArgs(
          "prod",
          "127.0.0.1:43211",
          "/home/alice/.wave/daemon-desktop.sock",
        ),
        expect.any(Object),
      );
    } finally {
      Object.defineProperty(process, "platform", { value: original });
    }
  });

  it("uses the unix-socket transport on POSIX", async () => {
    const original = process.platform;
    try {
      Object.defineProperty(process, "platform", { value: "linux" });
      const tunnel = makeTunnel();
      h.spawn.mockReturnValue(tunnel);
      h.existsSync.mockReturnValue(true);
      const sock = makeSocket();
      h.createConnection.mockReturnValue(sock);
      setTimeout(() => sock.emit("connect"), 0);

      await connectRemoteDaemon(
        "prod",
        "/home/alice/.wave/daemon-desktop.sock",
      );
      expect(h.createServer).not.toHaveBeenCalled();
      const localSocket = localDaemonSocketPath("prod");
      expect(h.spawn).toHaveBeenCalledWith(
        "ssh",
        buildSshTunnelArgs(
          "prod",
          localSocket,
          "/home/alice/.wave/daemon-desktop.sock",
        ),
        expect.any(Object),
      );
    } finally {
      Object.defineProperty(process, "platform", { value: original });
    }
  });
});
