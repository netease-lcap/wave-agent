/**
 * `wave daemon` client subcommands (list / status / send / respond / abort) —
 * end-to-end against a real DaemonServer: the commands' SocketClient connects
 * to the unix socket, initialize+restoreSession re-attach to live sessions in
 * the daemon's in-memory registry, respond resolves in-process permission
 * promises and abort forwards to the agent's abortMessage.
 *
 * The SDK is mocked with a factory (NOT auto-mock) so the real
 * getMessageContent / tool-name constants used by commands.ts stay intact while
 * Agent.create + loadUserConfigEnv are stubbed.
 */

import { test, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { createInterface } from "readline";
import { PassThrough } from "stream";
import * as net from "net";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import {
  Agent,
  hasWorktreeCreateHook,
  listAllSessions,
  readSessionWorkdir,
  loadUserConfigEnv,
  validateWorktreeRemovalPath,
  type AgentCallbacks,
  type Message,
  type PermissionDecision,
} from "wave-agent-sdk";

// Socket addresses come from daemonTestSocketPath: a file socket on POSIX, a
// named pipe on Windows (a non-pipe path cannot be bound there at all). Both are
// shapes the daemon supports, so this suite runs on either platform.
import { daemonTestSocketPath } from "../helpers/daemonSocket.js";

// Factory mock: keep the real SDK utils/constants, stub only the entry points.
vi.mock("wave-agent-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("wave-agent-sdk")>();
  return {
    ...actual,
    Agent: { create: vi.fn() },
    loadUserConfigEnv: vi.fn(() => ({})),
    getGitMainRepoRoot: vi.fn(() => "/repo/main"),
    hasWorktreeCreateHook: vi.fn(() => false),
    loadMergedWaveConfig: vi.fn(() => ({})),
    validateWorktreeRemovalPath: vi.fn(),
    // Name resolution reads the on-disk index for sessions this daemon is not
    // hosting (that is what keeps a name usable across a daemon restart).
    // Answering it here keeps the suite off the developer's real ~/.wave/projects;
    // a test that needs disk sessions sets them (see `diskSessions`).
    listAllSessions: vi.fn(async () => []),
    // `initialize` resolves a restore's directory from the transcript header
    // before it creates the agent — the lookup that throws for a reference that
    // is not a UUID. `null` = "no recorded workdir", the answer for a session
    // this suite never wrote to disk.
    readSessionWorkdir: vi.fn(async () => null),
  };
});

// Daemon commands auto-start a daemon on connect failure (spec: 按需即用);
// stub spawn so tests never launch a real `wave --daemon` child process.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(), execFile: vi.fn() };
});

// destroy --remove-worktree runs git lookups through execFile; these
// module-level variables drive the mock per-test (set inside each test).
// `gitBranch` used to model `git branch --show-current` — removal no longer
// asks git what is checked out, so the mock answers it with a value no test
// may assert on (see `resolveWorktreeForRemoval`).
let gitTopLevel = "";
let gitBranch = "";
let gitLookupError: Error | null = null;
const execFileMock = vi.mocked(execFile) as unknown as ReturnType<typeof vi.fn>;
execFileMock.mockImplementation(
  (
    cmd: string,
    args: readonly string[] | null | undefined,
    _opts: unknown,
    cb: ((err: Error | null, stdout: string) => void) | null | undefined,
  ) => {
    if (!cb) return;
    if (gitLookupError) {
      cb(gitLookupError, "");
      return;
    }
    if (cmd === "git" && args?.[0] === "rev-parse") {
      cb(null, gitTopLevel + "\n");
      return;
    }
    if (cmd === "git" && args?.[0] === "branch") {
      cb(null, gitBranch + "\n");
      return;
    }
    cb(null, "");
  },
);

vi.mock("../../src/utils/worktree.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/utils/worktree.js")>();
  return {
    // The pure path/reporting helpers stay real: `destroy --remove-worktree`
    // runs `worktreeCreationBranch` on resolved paths, and stubbing it would
    // let the test pass without ever naming a branch.
    ...actual,
    createWorktree: vi.fn(),
    // `listDaemonSessions` derives each row's worktree off the filesystem and the
    // bridge's delete path asks for the same info: this suite's sessions are not
    // worktrees, which is exactly what `undefined` says.
    deriveWorktreeInfo: vi.fn(() => undefined),
    getWorktreeChanges: vi.fn(),
    removeWorktree: vi.fn(),
  };
});

// The restore dial carries the label this machine registered with, which comes
// from ~/.wave/remote-control.json. Keep the rest of that module real (settings
// / endpoint resolution) and answer the label from here, so the suite never
// reads the developer's own file.
let storedRemoteControlName: string | undefined;
vi.mock("../../src/remote/remoteControlConfig.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../src/remote/remoteControlConfig.js")
    >();
  return {
    ...actual,
    readStoredRemoteControlName: () => storedRemoteControlName,
  };
});

// Commands report diagnostics through console.error and a few raw stderr writes.
// `silent: "passed-only"` mutes the console path only (a raw write bypasses the
// reporter), so both are captured here; `stdoutLines` / `stderrText` read them
// back for assertions.
const stderrWriteSpy = vi
  .spyOn(process.stderr, "write")
  .mockImplementation(() => true);
const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

/** Every command terminates via process.exit; throwing keeps the flow terminal
 * (a no-op exit would let the command "continue" past the fail and pollute
 * assertions with double execution). */
class ExitSignal extends Error {
  constructor(public readonly code: number) {
    super(`process.exit(${code})`);
    this.name = "ExitSignal";
  }
}
const exitSpy = vi
  .spyOn(process, "exit")
  .mockImplementation((code?: string | number | null) => {
    throw new ExitSignal(Number(code ?? 0));
  });

import { DaemonServer } from "../../src/stdio/daemonServer.js";
import {
  daemonCreateCommand,
  daemonDestroyCommand,
  daemonListCommand,
  daemonStatusCommand,
  daemonWaitCommand,
  daemonSendCommand,
  daemonRespondCommand,
  daemonAbortCommand,
  daemonRenameCommand,
  daemonStopCommand,
  daemonRestartCommand,
  daemonStartTimeout,
  daemonExitGrace,
  waitPollInterval,
} from "../../src/daemon/commands.js";
import { createWorktree, removeWorktree } from "../../src/utils/worktree.js";
import { daemonLogFile } from "../../src/daemon/daemonLog.js";
import { JsonRpcClient } from "../../src/daemon/jsonRpcClient.js";
import { isWindowsPipeName } from "../../src/daemon/socketPath.js";
import { remoteRestorePolicy } from "../../src/remote/remoteControlRestore.js";
import type { RemoteControlSink } from "../../src/remote/remoteControlSink.js";
import type { RemoteControlSnapshot, RemoteControlState } from "wave-agent-sdk";

/** Where the on-demand daemon's stderr log lands (WAVE_LOGS_DIR override). */
const logsDir = path.join(os.tmpdir(), `wave-daemon-logs-${process.pid}`);

/** When set, the spawn mock starts a real daemon here so the retry succeeds. */
let autoStartSocket: string | undefined;
let autoStartServer: DaemonServer | undefined;
/** Remote control of the daemon the spawn mock starts — set by a test that
 * cares whether the fresh daemon was told to dial. Unset means the fresh daemon
 * has no remote control at all (the RPCs then answer "not enabled"). */
let autoStartRemoteSink: FakeRemoteSink | undefined;

/**
 * A remote-control sink double: the state the daemon would report, and a count
 * of dials. `afterConnect` is what the sink reports once `connect` lands — the
 * real service answers `connecting` immediately (the dial is async) and the
 * caller polls, so both shapes are representable here.
 */
interface FakeRemoteSink extends RemoteControlSink {
  state: RemoteControlState;
  message: string | undefined;
  connects: number;
  /** The label each dial carried — `undefined` when the dial carried none. */
  names: Array<string | undefined>;
}

function createFakeRemoteSink(
  options: {
    state?: RemoteControlState;
    afterConnect?: { state: RemoteControlState; message?: string };
  } = {},
): FakeRemoteSink {
  const sink: FakeRemoteSink = {
    state: options.state ?? "off",
    message: undefined,
    connects: 0,
    names: [],
    getSnapshot(): RemoteControlSnapshot {
      return {
        state: sink.state,
        ...(sink.message ? { message: sink.message } : {}),
      };
    },
    connect(name?: string): void {
      sink.connects += 1;
      sink.names.push(name);
      sink.state = options.afterConnect?.state ?? "connecting";
      sink.message = options.afterConnect?.message;
    },
    disconnect(): void {
      sink.state = "off";
      sink.message = undefined;
    },
    sendNotification(): void {},
    stop(): void {},
  };
  return sink;
}

/** What the fake `wave --daemon` child does once spawned: write to its stderr —
 * the log file the parent handed it — and exit with a code. That pair is what
 * the failure diagnostics report. Unset means "stays alive, says nothing". */
let fakeDaemonChild: { exitsWith: number; stderr?: string } | undefined;

// Simulate the detached `wave --daemon` child the commands spawn: start a real
// DaemonServer at autoStartSocket (success path); without one the daemon never
// comes up (failure path). The fake child is an EventEmitter so the client's
// `exit` listener — the trigger for fast-failing instead of waiting out the
// whole start timeout — sees a real event.
vi.mocked(spawn).mockImplementation(() => {
  if (autoStartSocket) {
    const remoteSink = autoStartRemoteSink;
    const s = new DaemonServer({
      socketPath: autoStartSocket,
      ...(remoteSink ? { createRemoteSink: () => remoteSink } : {}),
    });
    void s.start().then(() => {
      autoStartServer = s;
    });
  }
  const child = new EventEmitter() as unknown as ChildProcess;
  child.unref = () => {};
  const behavior = fakeDaemonChild;
  if (behavior) {
    // A real child inherits the log fd and writes through it; in-process that fd
    // is already closed by the parent, so append to the same file by path.
    if (behavior.stderr) fs.appendFileSync(daemonLogFile(), behavior.stderr);
    queueMicrotask(() => child.emit("exit", behavior.exitsWith, null));
  }
  return child;
});

function userMsg(id: string, content: string): Message {
  return {
    id,
    role: "user",
    blocks: [{ type: "text", content }],
    timestamp: "t",
  };
}

function assistantMsg(id: string, content: string): Message {
  return {
    id,
    role: "assistant",
    blocks: [{ type: "text", content }],
    timestamp: "t",
  };
}

/**
 * A mock Agent. Two properties matter for the daemon commands:
 *
 * - `isLoading` is a live getter/setter (not a frozen data property) because the
 *   registry — `listDaemonSessions` → `entry.agent.isLoading` — is what `wait`
 *   reads to decide "still generating"; a test models a turn ending by flipping it.
 * - `destroy()` / `abortMessage()` push `loadingChange:false` through the
 *   callbacks `Agent.create` was handed, like the real Agent (destroy aborts the
 *   in-flight turn, which clears the loading flag). The daemon broadcasts that
 *   push to EVERY attached client, so it is exactly what a waiter on a *different*
 *   session sees; an inert mock made the cross-session isolation tests pass for
 *   the wrong reason.
 */
function createMockAgent(
  overrides: Record<string, unknown> = {},
  callbacks?: AgentCallbacks,
) {
  const messages: Message[] = [];
  // Kept out of the spread below: a data property would shadow the accessor and
  // freeze the flag.
  const {
    isLoading: initialLoading,
    customTitle: initialTitle,
    ...rest
  } = overrides;
  let isLoading = Boolean(initialLoading);
  // A session's name is its `customTitle`, and the registry reports it
  // (`listDaemonSessions` → `entry.agent.customTitle`) — so it has to be a live
  // value here too, or `renameSession` would look like it did nothing.
  let customTitle = initialTitle as string | undefined;
  const agent = {
    sessionId: "test-session-id",
    currentWorkdir: "/test/workdir",
    latestTotalTokens: 0,
    getContextWindow: vi.fn().mockReturnValue(200000),
    messages,
    get customTitle(): string | undefined {
      return customTitle;
    },
    /** `wave daemon create --name` / `rename` land here (the bridge routes a
     * live session's title through the agent, not straight to the file). */
    renameSession: vi.fn(async (title: string) => {
      customTitle = title;
    }),
    get isLoading(): boolean {
      return isLoading;
    },
    set isLoading(value: boolean) {
      isLoading = value;
    },
    destroy: vi.fn(async () => {
      isLoading = false;
      callbacks?.onLoadingChange?.(false);
    }),
    restoreSession: vi.fn(),
    sendMessage: vi.fn(),
    bang: vi.fn(),
    abortMessage: vi.fn(() => {
      isLoading = false;
      callbacks?.onLoadingChange?.(false);
    }),
    clearMessages: vi.fn(),
    truncateHistory: vi.fn(),
    removeQueuedMessage: vi.fn(),
    getMessagePage: vi.fn(() => ({ messages: [], hasMore: false })),
    // 会话列表要的条数 / 首条正文 / 最近时间：列表从最近一次压缩开始，这些由 SDK
    // 的计数器给出，不从 `messages` 数。
    getThreadSummary: vi.fn(() => {
      const first = messages.find((m) => m.role === "user");
      const text = first?.blocks.find((b) => b.type === "text");
      return {
        messageCount: messages.length,
        ...(text && "content" in text && text.content
          ? { firstUserText: text.content }
          : {}),
        ...(messages.length > 0
          ? { lastActiveAt: messages[messages.length - 1].timestamp }
          : {}),
      };
    }),
    getPermissionMode: vi.fn().mockReturnValue("default"),
    setPermissionMode: vi.fn(),
    getMcpServers: vi.fn().mockReturnValue([]),
    connectMcpServer: vi.fn().mockResolvedValue(true),
    disconnectMcpServer: vi.fn().mockResolvedValue(true),
    getSlashCommands: vi.fn().mockReturnValue([]),
    getAvailableToolNames: vi.fn().mockReturnValue(["Bash"]),
    hasPendingMessages: false,
    hasRunningBackgroundWork: false,
    // The session-state family `getSessionInfo` reads (scenario 26).
    getTasks: vi.fn().mockResolvedValue([]),
    isCompacting: false,
    isCommandRunning: false,
    queuedMessages: [],
    getBackgroundTasks: vi.fn().mockReturnValue([]),
    ...rest,
  };
  return agent as unknown as import("wave-agent-sdk").Agent;
}

/**
 * Flip a mock Agent's loading flag. The real `Agent` exposes it readonly, and the
 * registry reads that same field (`listDaemonSessions`), so this is how a test
 * models "the turn finished" / "the turn started".
 */
function setLoading(
  agent: ReturnType<typeof createMockAgent>,
  loading: boolean,
): void {
  (agent as unknown as { isLoading: boolean }).isLoading = loading;
}

/**
 * Flip a mock Agent's background-work flags — the other two halves of the idle
 * predicate the registry reports (`listDaemonSessions` reads them off the same
 * live agent). This is how a test models the shape from the field: the model
 * launches a background bash task / subagent and ends its turn (`running`), the
 * task then finishes and its completion notification sits in the queue until the
 * follow-up turn consumes it (`pending`), and finally the session goes quiet.
 */
function setBackgroundFlags(
  agent: ReturnType<typeof createMockAgent>,
  flags: { running?: boolean; pending?: boolean },
): void {
  const target = agent as unknown as {
    hasRunningBackgroundWork: boolean;
    hasPendingMessages: boolean;
  };
  if (flags.running !== undefined) {
    target.hasRunningBackgroundWork = flags.running;
  }
  if (flags.pending !== undefined) target.hasPendingMessages = flags.pending;
}

/** Connect a JSON-RPC client socket to the daemon; resolves once a response arrives. */
function connectClient(socketPath: string) {
  const socket = net.connect(socketPath);
  const input = new PassThrough();
  socket.pipe(input);
  const rl = createInterface({ input });
  const lines: string[] = [];
  rl.on("line", (line: string) => {
    if (line.trim()) lines.push(line);
  });

  const ready = new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });

  return {
    socket,
    lines,
    async send(obj: unknown): Promise<unknown[]> {
      await ready;
      const before = lines.length;
      socket.write(JSON.stringify(obj) + "\n");
      await vi.waitFor(() => {
        expect(lines.length).toBeGreaterThan(before);
      });
      return lines.slice(before).map((l) => JSON.parse(l));
    },
    close(): void {
      socket.destroy();
    },
  };
}

/** Create a session via a raw client and trigger a pending permission request. */
async function createPendingRequest(
  toolName: string,
  toolInput: Record<string, unknown> = {},
): Promise<{ permissionPromise: Promise<PermissionDecision> }> {
  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  const options = vi.mocked(Agent.create).mock.calls[0][0];
  const permissionPromise = options.canUseTool!({
    toolName,
    permissionMode: "default",
    toolInput,
  }) as Promise<PermissionDecision>;
  await vi.waitFor(() => {
    expect(
      client.lines.some((l) => JSON.parse(l).method === "permissionRequest"),
    ).toBe(true);
  });
  client.close();
  return { permissionPromise };
}

const stdoutLines = () => logSpy.mock.calls.map((c) => c.join(" "));
const stderrText = () => errorSpy.mock.calls.map((c) => c.join(" ")).join("");

/** The reply to `id` among the lines a raw client received — notifications
 * (loadingChange and friends) interleave with replies, so never take line 0. */
function replyFor(
  lines: unknown[],
  id: number,
): {
  result?: {
    sessionId?: string;
    sessions?: unknown[];
    messages?: Message[];
  };
  error?: { message: string };
} {
  const found = lines.find((line) => (line as { id?: number }).id === id);
  return (found ?? {}) as ReturnType<typeof replyFor>;
}

/** Send a request and wait for ITS reply specifically: an RPC that emits
 * notifications (updateConfig pushes loadingChange as it tears the old agent
 * down) answers later than the first line it causes. */
async function requestReply(
  client: ReturnType<typeof connectClient>,
  request: { id: number; method: string; params?: unknown; sessionId?: string },
): Promise<ReturnType<typeof replyFor>> {
  const received = client.send(request);
  await vi.waitFor(() => {
    expect(
      client.lines.some(
        (line) => (JSON.parse(line) as { id?: number }).id === request.id,
      ),
    ).toBe(true);
  });
  await received.catch(() => {});
  return replyFor(
    client.lines.map((line) => JSON.parse(line)),
    request.id,
  );
}

/** stdout of ONE command run (the log spy is cumulative across a test). Every
 * command terminates via process.exit, so the ExitSignal rejection is the
 * expected ending. */
async function stdoutOf(run: () => Promise<unknown>): Promise<string[]> {
  const before = logSpy.mock.calls.length;
  await run().catch(() => {});
  return logSpy.mock.calls.slice(before).map((c) => c.join(" "));
}

let server: DaemonServer;
let socketPath: string;
/** Remote control of the daemon `beforeEach` starts. */
let hubRemoteSink: FakeRemoteSink;
/** The restore budget, restored after every test (tests shorten it). */
const savedRemoteRestorePolicy = { ...remoteRestorePolicy };

beforeEach(async () => {
  vi.clearAllMocks();
  gitTopLevel = "";
  gitBranch = "";
  gitLookupError = null;
  storedRemoteControlName = undefined;
  vi.mocked(loadUserConfigEnv).mockReturnValue({});
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
  // The on-disk session index is a per-test fact: `vi.clearAllMocks` keeps
  // implementations, so a test that set it would otherwise leak disk sessions
  // into every test after it (name resolution reads it).
  vi.mocked(listAllSessions).mockResolvedValue([]);
  // The auto-start child's stderr goes to a log file under this dir; keep it out
  // of the real ~/.wave/logs and per-test clean.
  process.env.WAVE_LOGS_DIR = logsDir;
  fs.rmSync(logsDir, { recursive: true, force: true });
  socketPath = daemonTestSocketPath("server");
  // Every daemon in this suite answers the three `remoteControl*` RPCs; its
  // state starts at `off`, which is what a machine that never dialed reports —
  // so `restart` has nothing to restore unless a test says otherwise.
  hubRemoteSink = createFakeRemoteSink();
  server = new DaemonServer({
    socketPath,
    createRemoteSink: () => hubRemoteSink,
  });
  await server.start();
});

afterEach(async () => {
  stderrWriteSpy.mockRestore();
  daemonStartTimeout.ms = 10_000;
  daemonExitGrace.ms = 1_500;
  waitPollInterval.ms = 2_000;
  Object.assign(remoteRestorePolicy, savedRemoteRestorePolicy);
  storedRemoteControlName = undefined;
  await autoStartServer?.stop();
  autoStartServer = undefined;
  autoStartSocket = undefined;
  autoStartRemoteSink = undefined;
  fakeDaemonChild = undefined;
  delete process.env.WAVE_LOGS_DIR;
  fs.rmSync(logsDir, { recursive: true, force: true });
  await server.stop();
  // A pipe name disappears with its listener; only a file socket leaves a path.
  if (!isWindowsPipeName(socketPath)) {
    try {
      fs.unlinkSync(socketPath);
    } catch {
      // already gone
    }
  }
});

// ── list ───────────────────────────────────────────────────────

test("list: empty daemon prints No sessions and exits 0 (idle exit is not an error)", async () => {
  await expect(daemonListCommand(socketPath)).rejects.toThrow("exit(0)");
  expect(logSpy).toHaveBeenCalledWith("No sessions");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("list: prints a padded table of hosted sessions (in-memory registry)", async () => {
  const busy = createMockAgent({
    sessionId: "session-busy",
    currentWorkdir: "/repo/a",
    isLoading: true,
  });
  busy.messages.push(userMsg("u1", "你好"));
  const idle = createMockAgent({
    sessionId: "session-idle",
    currentWorkdir: "/repo/b",
  });
  idle.messages.push(userMsg("u2", "x"), assistantMsg("a2", "y"));
  const agents = [busy, idle];
  let i = 0;
  vi.mocked(Agent.create).mockImplementation(async () => agents[i++]);

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  await client.send({ id: 2, method: "initialize", params: {} });
  client.close();

  await expect(daemonListCommand(socketPath)).rejects.toThrow("exit(0)");
  const out = stdoutLines();
  expect(out[0]).toContain("Session");
  expect(out[0]).toContain("Working directory");
  expect(out.join("\n")).toContain("session-busy");
  expect(out.join("\n")).toContain("generating");
  expect(out.join("\n")).toContain("/repo/a");
  expect(out.join("\n")).toContain("session-idle");
  expect(out.join("\n")).toContain("idle");
  expect(out.join("\n")).toContain("/repo/b");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("list: auto-starts a daemon on demand and retries when the socket is missing", async () => {
  const missing = daemonTestSocketPath("autostart");
  autoStartSocket = missing;
  await expect(daemonListCommand(missing)).rejects.toThrow("exit(0)");
  expect(spawn).toHaveBeenCalledWith(
    process.execPath,
    [process.argv[1], "--daemon", missing],
    expect.objectContaining({ detached: true }),
  );
  // The on-demand daemon is now live — an empty registry is not an error.
  expect(stdoutLines()).toEqual(["No sessions"]);
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("auto-start: re-supplies ELECTRON_RUN_AS_NODE for the daemon it re-execs", async () => {
  // The CLI deletes the flag at startup (utils/argvCompat.ts) so that tools can
  // launch Electron programs. This child is the same bundle re-executed through
  // the Electron runtime, so the flag must come back or the daemon starts as a
  // GUI app instead of a headless server.
  const missing = daemonTestSocketPath("autostart-electron");
  autoStartSocket = missing;
  const electronDescriptor = Object.getOwnPropertyDescriptor(
    process.versions,
    "electron",
  );
  const savedFlag = process.env.ELECTRON_RUN_AS_NODE;
  Object.defineProperty(process.versions, "electron", {
    value: "37.0.0",
    configurable: true,
    writable: true,
  });
  delete process.env.ELECTRON_RUN_AS_NODE;
  try {
    await expect(daemonListCommand(missing)).rejects.toThrow("exit(0)");
    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      [process.argv[1], "--daemon", missing],
      expect.objectContaining({
        env: expect.objectContaining({ ELECTRON_RUN_AS_NODE: "1" }),
      }),
    );
  } finally {
    if (electronDescriptor) {
      Object.defineProperty(process.versions, "electron", electronDescriptor);
    } else {
      delete (process.versions as { electron?: string }).electron;
    }
    if (savedFlag === undefined) {
      delete process.env.ELECTRON_RUN_AS_NODE;
    } else {
      process.env.ELECTRON_RUN_AS_NODE = savedFlag;
    }
  }
});

test("auto-start: a plain node CLI hands the daemon its own env object", async () => {
  const missing = daemonTestSocketPath("autostart-plain-env");
  autoStartSocket = missing;
  await expect(daemonListCommand(missing)).rejects.toThrow("exit(0)");
  const last = vi.mocked(spawn).mock.lastCall as unknown as
    | [string, string[], { env?: Record<string, string | undefined> }]
    | undefined;
  expect(last?.[2].env).toBe(process.env);
});

test("list: daemon that never comes up after auto-start exits 1 with the spec'd hint", async () => {
  const missing = daemonTestSocketPath("missing");
  daemonStartTimeout.ms = 200;
  await expect(daemonListCommand(missing)).rejects.toThrow("exit(1)");
  expect(spawn).toHaveBeenCalledWith(
    process.execPath,
    [process.argv[1], "--daemon", missing],
    expect.objectContaining({ detached: true }),
  );
  expect(stderrText()).toContain(`Cannot connect to daemon socket ${missing}`);
  expect(stderrText()).toContain("started a daemon but it did not come up");
  expect(stderrText()).toContain("(ENOENT)");
  expect(exitSpy).toHaveBeenCalledWith(1);
});

test("list: a daemon child that dies fast-fails with its exit code and stderr tail", async () => {
  const missing = daemonTestSocketPath("child-died");
  daemonExitGrace.ms = 200;
  fakeDaemonChild = {
    exitsWith: 1,
    stderr:
      "Error: listen EACCES: permission denied \\\\.\\pipe\\wave-daemon-x\n",
  };

  const startedAt = Date.now();
  await expect(daemonListCommand(missing)).rejects.toThrow("exit(1)");
  // The child is gone — no point waiting out the full start timeout.
  expect(Date.now() - startedAt).toBeLessThan(5_000);

  // stderr goes to the daemon log (never a pipe the resident daemon could write
  // into after this client is gone), and the tail is quoted back to the user.
  expect(spawn).toHaveBeenCalledWith(
    process.execPath,
    [process.argv[1], "--daemon", missing],
    expect.objectContaining({
      detached: true,
      stdio: ["ignore", "ignore", expect.any(Number)],
    }),
  );
  expect(fs.readFileSync(daemonLogFile(), "utf8")).toContain("EACCES");
  expect(stderrText()).toContain(`Cannot connect to daemon socket ${missing}`);
  expect(stderrText()).toContain("the daemon process exited with code 1");
  expect(stderrText()).toContain("listen EACCES: permission denied");
  expect(exitSpy).toHaveBeenCalledWith(1);
});

test("list: a refused child is not a failure when another daemon comes up", async () => {
  // Concurrent clients each launch a daemon; exactly one wins. The loser's own
  // child exits ("another daemon is already listening") while the winner is still
  // starting — the client must join that daemon instead of reporting a failure.
  const missing = daemonTestSocketPath("loser");
  autoStartSocket = missing;
  fakeDaemonChild = {
    exitsWith: 1,
    stderr: "Another wave daemon is already listening on x\n",
  };

  await expect(daemonListCommand(missing)).rejects.toThrow("exit(0)");
  expect(stdoutLines()).toEqual(["No sessions"]);
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("list: an unwritable log directory degrades instead of blocking the start", async () => {
  const missing = daemonTestSocketPath("no-log");
  fs.mkdirSync(logsDir, { recursive: true });
  const blocker = path.join(logsDir, "blocked");
  fs.writeFileSync(blocker, "");
  // A file where the log directory should be: mkdir fails, the daemon still runs.
  process.env.WAVE_LOGS_DIR = blocker;
  daemonStartTimeout.ms = 200;

  await expect(daemonListCommand(missing)).rejects.toThrow("exit(1)");
  expect(spawn).toHaveBeenCalledWith(
    process.execPath,
    [process.argv[1], "--daemon", missing],
    expect.objectContaining({ stdio: ["ignore", "ignore", "ignore"] }),
  );
  expect(stderrText()).toContain("started a daemon but it did not come up");
  expect(exitSpy).toHaveBeenCalledWith(1);
});

// ── create ─────────────────────────────────────────────────────

test("create: prints the new sessionId, uses defaults, and hosts the session", async () => {
  await expect(daemonCreateCommand(socketPath)).rejects.toThrow("exit(0)");
  // sessionId first (script-compatible), then the name every other subcommand
  // accepts in its place — no `--worktree` here, so the name comes from the
  // session's working directory.
  expect(stdoutLines()).toEqual(["test-session-id", "Name: workdir-1"]);
  const options = vi.mocked(Agent.create).mock.calls[0][0];
  expect(options.workdir).toBe(process.cwd());
  expect(options.permissionMode).toBe("bypassPermissions");
  expect(exitSpy).toHaveBeenCalledWith(0);

  // The new session is hosted in the daemon's registry.
  const client = connectClient(socketPath);
  const msgs = await client.send({
    id: 9,
    method: "listDaemonSessions",
    params: {},
  });
  const result = msgs[0] as { result: { sessions: unknown[] } };
  expect(result.result.sessions).toHaveLength(1);
  client.close();
});

test("create: --workdir / --permission-mode / --model are forwarded", async () => {
  await expect(
    daemonCreateCommand(socketPath, {
      workdir: "/tmp/wave-create-test",
      permissionMode: "acceptEdits",
      model: "gpt-test",
    }),
  ).rejects.toThrow("exit(0)");
  const options = vi.mocked(Agent.create).mock.calls[0][0];
  expect(options.workdir).toBe("/tmp/wave-create-test");
  expect(options.permissionMode).toBe("acceptEdits");
  expect(options.model).toBe("gpt-test");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("create: invalid --permission-mode fails without connecting or creating", async () => {
  await expect(
    daemonCreateCommand(socketPath, { permissionMode: "bogus" }),
  ).rejects.toThrow("exit(1)");
  expect(stderrText()).toContain(
    "Invalid permission mode: bogus (options: default, bypassPermissions, acceptEdits, plan, dontAsk)",
  );
  expect(vi.mocked(Agent.create)).not.toHaveBeenCalled();
  expect(exitSpy).toHaveBeenCalledWith(1);
});

// ── status ─────────────────────────────────────────────────────

test("status: busy session prints session/workdir/status + recent messages, stays hosted", async () => {
  const agent = createMockAgent({ isLoading: true });
  agent.messages.push(userMsg("u1", "你好"), assistantMsg("a1", "正在处理…"));
  vi.mocked(Agent.create).mockResolvedValue(agent);

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonStatusCommand(socketPath, "test-session-id", 2),
  ).rejects.toThrow("exit(0)");
  const out = stdoutLines();
  expect(out).toContain("Session: test-session-id");
  expect(out).toContain("Working directory: /test/workdir");
  expect(out).toContain("Status: generating");
  expect(out).toContain("Recent messages (2):");
  expect(out.join("\n")).toContain("[user] 你好");
  expect(out.join("\n")).toContain("[assistant] 正在处理…");
  expect(exitSpy).toHaveBeenCalledWith(0);

  // Attach is transient — the daemon still hosts the session afterwards.
  const b = connectClient(socketPath);
  const msgs = await b.send({
    id: 9,
    method: "listDaemonSessions",
    params: {},
  });
  const result = msgs[0] as { result: { sessions: unknown[] } };
  expect(result.result.sessions).toHaveLength(1);
  b.close();
});

test("status: defaults to the last message only (output stays bounded by history size)", async () => {
  const agent = createMockAgent();
  agent.messages.push(
    userMsg("u1", "任务一"),
    assistantMsg("a1", "中间narration"),
    userMsg("u2", "任务二"),
    assistantMsg("a2", "最终汇报"),
  );
  vi.mocked(Agent.create).mockResolvedValue(agent);

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonStatusCommand(socketPath, "test-session-id"),
  ).rejects.toThrow("exit(0)");
  const out = stdoutLines();
  expect(out).toContain("Recent messages (1):");
  expect(out.join("\n")).toContain("[assistant] 最终汇报");
  // Older history never leaks into the default window — the whole point of the
  // bounded default.
  expect(out.join("\n")).not.toContain("中间narration");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("status: --lines 0 prints no message text but keeps the Status line", async () => {
  const agent = createMockAgent();
  agent.messages.push(userMsg("u1", "你好"), assistantMsg("a1", "在忙"));
  vi.mocked(Agent.create).mockResolvedValue(agent);

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonStatusCommand(socketPath, "test-session-id", 0),
  ).rejects.toThrow("exit(0)");
  const out = stdoutLines();
  expect(out).toContain("Session: test-session-id");
  expect(out).toContain("Status: idle");
  // No messages section at all — and crucially not `slice(-0)` = the whole
  // history.
  expect(out.some((l) => l.includes("Recent messages"))).toBe(false);
  expect(out.join("\n")).not.toContain("在忙");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("status: idle session shows idle", async () => {
  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonStatusCommand(socketPath, "test-session-id"),
  ).rejects.toThrow("exit(0)");
  expect(stdoutLines()).toContain("Status: idle");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("status: pending approval shows waiting for approval + the request list", async () => {
  await createPendingRequest("Bash", { command: "ls -la" });

  await expect(
    daemonStatusCommand(socketPath, "test-session-id"),
  ).rejects.toThrow("exit(0)");
  const out = stdoutLines();
  expect(out).toContain("Status: waiting for approval");
  expect(out).toContain("Pending approval requests:");
  expect(
    out.some(
      (l) => l.includes("perm_1") && l.includes("Bash") && l.includes("ls -la"),
    ),
  ).toBe(true);
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("status: AskUserQuestion pending renders every question + numbered option in full, not a truncated JSON summary", async () => {
  await createPendingRequest("AskUserQuestion", {
    questions: [
      {
        question: "删除会话后转录内容如何处理？",
        header: "删除会话",
        options: [
          { label: "保留现状（推荐）", description: "jsonl 与目录共存" },
          { label: "一并清理", description: "删除 jsonl 并清理痕迹" },
        ],
      },
      {
        question: "历史对话弹窗列出哪些会话？",
        header: "恢复范围",
        options: [{ label: "全部项目" }, { label: "仅当前项目" }],
      },
    ],
  });

  await expect(
    daemonStatusCommand(socketPath, "test-session-id"),
  ).rejects.toThrow("exit(0)");
  const block = stdoutLines().join("\n");
  expect(block).toContain("Status: waiting for approval");
  expect(block).toContain("perm_1  AskUserQuestion");
  expect(block).toContain("Q1 [删除会话] 删除会话后转录内容如何处理？");
  expect(block).toContain("0. 保留现状（推荐） — jsonl 与目录共存");
  expect(block).toContain("1. 一并清理 — 删除 jsonl 并清理痕迹");
  expect(block).toContain("Q2 [恢复范围] 历史对话弹窗列出哪些会话？");
  expect(block).toContain("0. 全部项目");
  expect(block).toContain("1. 仅当前项目");
  // Rendered as readable lines, never as the single-line truncated JSON blob.
  expect(block).not.toContain('"questions":');
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("status: malformed AskUserQuestion input falls back to the single-line summary", async () => {
  await createPendingRequest("AskUserQuestion", {
    question: "没有 questions 数组的旧形态",
  });

  await expect(
    daemonStatusCommand(socketPath, "test-session-id"),
  ).rejects.toThrow("exit(0)");
  const out = stdoutLines();
  expect(out).toContain("Status: waiting for approval");
  expect(
    out.some((l) => l.includes("perm_1") && l.includes("AskUserQuestion")),
  ).toBe(true);
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("status: nonexistent session fails, destroys the junk fresh session, registry stays clean", async () => {
  const junk = createMockAgent({
    sessionId: "fresh",
    restoreSession: vi
      .fn()
      .mockRejectedValue(new Error("Session not found: ghost")),
  });
  vi.mocked(Agent.create).mockResolvedValue(junk);

  await expect(daemonStatusCommand(socketPath, "ghost")).rejects.toThrow(
    "exit(1)",
  );
  expect(stderrText()).toContain(
    "Session not found or not hosted by this daemon: ghost",
  );
  expect(exitSpy).toHaveBeenCalledWith(1);
  expect(junk.destroy).toHaveBeenCalled();

  const client = connectClient(socketPath);
  const msgs = await client.send({
    id: 9,
    method: "listDaemonSessions",
    params: {},
  });
  const result = msgs[0] as { result: { sessions: unknown[] } };
  expect(result.result.sessions).toEqual([]);
  client.close();
});

// ── wait ───────────────────────────────────────────────────────

test("wait: an already-idle session settles immediately with exit 0 and the status snapshot", async () => {
  // Also the regression guard for spec scenario 12: the existence check only
  // asks whether the sessionId is in the live registry, so a normal idle
  // session must never be mistaken for a vanished one.
  const agent = createMockAgent();
  agent.messages.push(userMsg("u1", "任务"), assistantMsg("a1", "最终汇报"));
  vi.mocked(Agent.create).mockResolvedValue(agent);

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonWaitCommand(socketPath, "test-session-id"),
  ).rejects.toThrow("exit(0)");
  const out = stdoutLines();
  expect(out).toContain("Session: test-session-id");
  expect(out).toContain("Working directory: /test/workdir");
  expect(out).toContain("Status: idle");
  expect(out).toContain("Recent messages (1):");
  expect(out.join("\n")).toContain("[assistant] 最终汇报");
  // Never entered the wait loop — the progress line only appears when blocking.
  expect(stderrText()).not.toContain("Waiting for session");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("wait: a generating session blocks until the idle push arrives, then prints the last reply and exits 0", async () => {
  let agent!: ReturnType<typeof createMockAgent>;
  let callbacks!: AgentCallbacks;
  vi.mocked(Agent.create).mockImplementation(async (options) => {
    callbacks = options.callbacks!;
    agent = createMockAgent({ isLoading: true });
    return agent;
  });

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  const waitPromise = daemonWaitCommand(socketPath, "test-session-id");
  // The command attached and is blocked in the wait loop: progress on stderr,
  // nothing on stdout until the final snapshot.
  await vi.waitFor(() => {
    expect(stderrText()).toContain("Waiting for session test-session-id");
  });
  expect(stdoutLines()).toEqual([]);

  // The turn finishes: the registry flag flips and the daemon pushes the
  // generating→idle transition. The push is only the wake-up — the loop re-reads
  // the flag — so a push with the session still busy must not end the wait.
  agent.messages.push(userMsg("u1", "继续"), assistantMsg("a1", "最终汇报"));
  setLoading(agent, false);
  callbacks.onLoadingChange?.(false);

  await expect(waitPromise).rejects.toThrow("exit(0)");
  const out = stdoutLines();
  expect(out).toContain("Status: idle");
  expect(out.join("\n")).toContain("[assistant] 最终汇报");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("wait: a session waiting for approval exits 3 immediately with the pending list", async () => {
  await createPendingRequest("Bash", { command: "ls -la" });

  await expect(
    daemonWaitCommand(socketPath, "test-session-id"),
  ).rejects.toThrow("exit(3)");
  const out = stdoutLines();
  expect(out).toContain("Status: waiting for approval");
  expect(out).toContain("Pending approval requests:");
  expect(
    out.some(
      (l) => l.includes("perm_1") && l.includes("Bash") && l.includes("ls -la"),
    ),
  ).toBe(true);
  expect(exitSpy).toHaveBeenCalledWith(3);
});

test("wait: an AskUserQuestion approval is rendered in full before exiting 3 (same rendering as status)", async () => {
  await createPendingRequest("AskUserQuestion", {
    questions: [
      {
        question: "删除会话后转录内容如何处理？",
        header: "删除会话",
        options: [
          { label: "保留现状（推荐）", description: "jsonl 与目录共存" },
          { label: "一并清理", description: "删除 jsonl 并清理痕迹" },
        ],
      },
    ],
  });

  await expect(
    daemonWaitCommand(socketPath, "test-session-id"),
  ).rejects.toThrow("exit(3)");
  const block = stdoutLines().join("\n");
  expect(block).toContain("Status: waiting for approval");
  expect(block).toContain("perm_1  AskUserQuestion");
  expect(block).toContain("Q1 [删除会话] 删除会话后转录内容如何处理？");
  expect(block).toContain("0. 保留现状（推荐） — jsonl 与目录共存");
  expect(block).toContain("1. 一并清理 — 删除 jsonl 并清理痕迹");
  expect(block).not.toContain('"questions":');
  expect(exitSpy).toHaveBeenCalledWith(3);
});

test("wait: a nonexistent session exits 1 and cleans up the junk fresh session", async () => {
  const junk = createMockAgent({
    sessionId: "fresh",
    restoreSession: vi
      .fn()
      .mockRejectedValue(new Error("Session not found: ghost")),
  });
  vi.mocked(Agent.create).mockResolvedValue(junk);

  await expect(daemonWaitCommand(socketPath, "ghost")).rejects.toThrow(
    "exit(1)",
  );
  expect(stderrText()).toContain(
    "Session not found or not hosted by this daemon: ghost",
  );
  expect(exitSpy).toHaveBeenCalledWith(1);
});

test("wait: --from-busy does not return on the stale idle snapshot — it waits for busy, then idle", async () => {
  let callbacks!: AgentCallbacks;
  vi.mocked(Agent.create).mockImplementation(async (options) => {
    callbacks = options.callbacks!;
    // Idle at attach: right after an async `send` the replayed snapshot is
    // still a stale loading:false even though the turn is about to start.
    return createMockAgent();
  });

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  let settled = false;
  const waitPromise = daemonWaitCommand(socketPath, "test-session-id", {
    fromBusy: true,
  }).then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await vi.waitFor(() => {
    expect(stderrText()).toContain("Waiting for session test-session-id");
  });
  // Real time must pass for the call-time idle snapshot to have had its chance
  // to (wrongly) end the wait.
  await new Promise((r) => setTimeout(r, 50));
  expect(settled).toBe(false);

  callbacks.onLoadingChange?.(true);
  callbacks.onLoadingChange?.(false);
  await waitPromise;
  expect(settled).toBe(true);
  expect(stdoutLines()).toContain("Status: idle");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("wait: --from-busy settles when the turn already finished BEFORE the waiter attached", async () => {
  // The issue #2744 shape: async `send` → the turn runs and ends → `wait
  // --from-busy` attaches afterwards. No busy signal is left to observe
  // (the replayed snapshot is idle, no `loadingChange:true` arrives, every
  // registry read says idle), so a waiter that insists on an observed busy
  // phase never accepts the idle it is looking at — with the default
  // unbounded `--timeout` it hangs forever. The finished turn is still
  // visible in the transcript, and that is what must settle it.
  const agent = createMockAgent();
  agent.messages.push(
    userMsg("u1", "只回复两个字：OK。"),
    assistantMsg("a1", "OK"),
  );
  vi.mocked(Agent.create).mockResolvedValue(agent);

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  // `--timeout` only bounds the test: before the fix this run cannot settle at
  // all (it would hang the suite / wait out the default forever).
  await expect(
    daemonWaitCommand(socketPath, "test-session-id", {
      fromBusy: true,
      timeout: 1,
    }),
  ).rejects.toThrow("exit(0)");
  const out = stdoutLines();
  expect(out).toContain("Status: idle");
  expect(out.join("\n")).toContain("[assistant] OK");
  // The call-instant snapshot was accepted: the waiter never blocked.
  expect(stderrText()).not.toContain("Waiting for session");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("wait: --from-busy holds while the dispatched turn still has no reply", async () => {
  // The race `--from-busy` exists for: the user message is already in history
  // (the async `send` returned after `userMessageAdded`) but the turn has not
  // produced anything yet, so the registry reads idle for a moment. An
  // unanswered dispatch leaves the user message as the newest one — the
  // waiter must keep holding, and only accept idle once the reply lands.
  let agent!: ReturnType<typeof createMockAgent>;
  let callbacks!: AgentCallbacks;
  vi.mocked(Agent.create).mockImplementation(async (options) => {
    callbacks = options.callbacks!;
    agent = createMockAgent();
    agent.messages.push(userMsg("u1", "只回复两个字：OK。"));
    return agent;
  });

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  let settled = false;
  const waitPromise = daemonWaitCommand(socketPath, "test-session-id", {
    fromBusy: true,
    timeout: 2,
  }).then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await vi.waitFor(() => {
    expect(stderrText()).toContain("Waiting for session test-session-id");
  });
  await new Promise((r) => setTimeout(r, 50));
  expect(settled).toBe(false);

  // The turn's reply lands; the push only wakes the waiter (payload false does
  // NOT count as an observed busy phase), so the settle comes from the
  // transcript check on the re-read.
  agent.messages.push(assistantMsg("a1", "OK"));
  callbacks.onLoadingChange?.(false);
  await waitPromise;
  expect(settled).toBe(true);
  expect(stdoutLines()).toContain("Status: idle");
  expect(stdoutLines().join("\n")).toContain("[assistant] OK");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("wait: --timeout gives up with exit 1 and a clear message (stdout stays empty)", async () => {
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({ isLoading: true }),
  );

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonWaitCommand(socketPath, "test-session-id", { timeout: 0.2 }),
  ).rejects.toThrow("exit(1)");
  expect(stderrText()).toContain(
    "Timed out waiting for session test-session-id to become idle (waited 0.2s)",
  );
  expect(stdoutLines()).toEqual([]);
  expect(exitSpy).toHaveBeenCalledWith(1);
});

test("wait: --lines 0 prints no message text (status-line-only snapshot)", async () => {
  const agent = createMockAgent();
  agent.messages.push(userMsg("u1", "任务"), assistantMsg("a1", "最终汇报"));
  vi.mocked(Agent.create).mockResolvedValue(agent);

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonWaitCommand(socketPath, "test-session-id", { lines: 0 }),
  ).rejects.toThrow("exit(0)");
  const out = stdoutLines();
  expect(out).toContain("Status: idle");
  expect(out.some((l) => l.includes("Recent messages"))).toBe(false);
  expect(out.join("\n")).not.toContain("最终汇报");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

// ── wait/status: background work is not idle (same predicate as `wave -p`) ──

/**
 * The shape from the field: the model launches a background bash task / subagent
 * (`run_in_background`), the foreground turn then ends immediately — so
 * `isLoading` flips false while the background work keeps running, and its
 * completion notification only arrives LATER and starts a follow-up turn. The
 * old predicate (registry `isLoading` alone) settled right here with a false
 * "done"; `wait` must instead follow the same three conditions `wave -p` uses:
 * no turn, no background work, nothing queued.
 */
test("wait: a session whose turn ended but still runs a background task is not idle", async () => {
  // Pushes only: park the backstop tick far away so a passing test proves the
  // wake came from `backgroundTasksChange` / `loadingChange`, not from polling.
  waitPollInterval.ms = 60_000;
  let agent!: ReturnType<typeof createMockAgent>;
  let callbacks!: AgentCallbacks;
  vi.mocked(Agent.create).mockImplementation(async (options) => {
    callbacks = options.callbacks!;
    agent = createMockAgent({ hasRunningBackgroundWork: true });
    agent.messages.push(
      userMsg("u1", "跑个后台任务"),
      assistantMsg("a1", "已在后台启动，等它跑完我再汇报"),
    );
    return agent;
  });

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  let settled = false;
  const waitPromise = daemonWaitCommand(socketPath, "test-session-id").then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await vi.waitFor(() => {
    expect(stderrText()).toContain("Waiting for session test-session-id");
  });
  await new Promise((r) => setTimeout(r, 60));
  // The foreground turn is over — this is exactly where the false "done" was
  // reported — but the background task is still running.
  expect((agent as unknown as { isLoading: boolean }).isLoading).toBe(false);
  expect(settled).toBe(false);
  expect(stdoutLines()).toEqual([]);

  // The task finishes. Its completion notification is enqueued right after the
  // status flips, so at the wake caused by `backgroundTasksChange` the first two
  // conditions already read false — `hasPendingMessages` is the only thing
  // keeping the wait from settling (the TOCTOU window `wave -p` guards too).
  setBackgroundFlags(agent, { running: false, pending: true });
  callbacks.onBackgroundTasksChange?.([]);
  await new Promise((r) => setTimeout(r, 60));
  expect(settled).toBe(false);
  expect(stdoutLines()).toEqual([]);

  // The queued notification starts the follow-up turn (the SDK re-asserts
  // loading for it)…
  setBackgroundFlags(agent, { pending: false });
  setLoading(agent, true);
  callbacks.onLoadingChange?.(true);
  await new Promise((r) => setTimeout(r, 60));
  expect(settled).toBe(false);

  // …which ends with the final reply. Only now is the session idle, and the
  // snapshot is the FOLLOW-UP turn's report.
  agent.messages.push(assistantMsg("a2", "后台任务已完成：全部通过"));
  setLoading(agent, false);
  callbacks.onLoadingChange?.(false);
  await vi.waitFor(() => {
    expect(settled).toBe(true);
  });
  await waitPromise;
  const out = stdoutLines();
  expect(out).toContain("Status: idle");
  expect(out.join("\n")).toContain("[assistant] 后台任务已完成：全部通过");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

/**
 * TOCTOU, isolated: the last background task has already flipped to `completed`
 * (so `hasRunningBackgroundWork` and `isLoading` both read false) and its
 * completion notification is still queued — the follow-up turn has not started
 * yet. `wave -p` waits on `hasPendingMessages` for exactly this reason; a wait
 * that ignores it reports "done" one instant before the agent starts working
 * again.
 */
test("wait: a background task's notification still sitting in the queue is not idle (TOCTOU)", async () => {
  waitPollInterval.ms = 60_000;
  let agent!: ReturnType<typeof createMockAgent>;
  let callbacks!: AgentCallbacks;
  vi.mocked(Agent.create).mockImplementation(async (options) => {
    callbacks = options.callbacks!;
    agent = createMockAgent({ hasPendingMessages: true });
    return agent;
  });

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  let settled = false;
  const waitPromise = daemonWaitCommand(socketPath, "test-session-id").then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await vi.waitFor(() => {
    expect(stderrText()).toContain("Waiting for session test-session-id");
  });
  await new Promise((r) => setTimeout(r, 60));
  expect(settled).toBe(false);
  expect(stdoutLines()).toEqual([]);

  // The notification is consumed into a follow-up turn, which ends.
  setBackgroundFlags(agent, { running: false, pending: false });
  setLoading(agent, true);
  callbacks.onLoadingChange?.(true);
  agent.messages.push(assistantMsg("a1", "后台任务结果已处理"));
  setLoading(agent, false);
  callbacks.onLoadingChange?.(false);
  await vi.waitFor(() => {
    expect(settled).toBe(true);
  });
  await waitPromise;
  expect(stdoutLines()).toContain("Status: idle");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

/**
 * `--from-busy` holds out for an observed busy phase. A session that is busy
 * ONLY because of background work is still busy — and if that work then goes
 * away without a follow-up turn (an abort kills a background task and the SDK
 * deliberately enqueues no notification for a killed task), there is no
 * `isLoading` busy phase left to observe. Counting the registry's background
 * flag as the busy phase is what keeps such a wait from holding out forever.
 */
test("wait: --from-busy counts a running background task as the busy phase", async () => {
  waitPollInterval.ms = 60_000;
  let agent!: ReturnType<typeof createMockAgent>;
  let callbacks!: AgentCallbacks;
  vi.mocked(Agent.create).mockImplementation(async (options) => {
    callbacks = options.callbacks!;
    agent = createMockAgent({ hasRunningBackgroundWork: true });
    return agent;
  });

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  let settled = false;
  const waitPromise = daemonWaitCommand(socketPath, "test-session-id", {
    fromBusy: true,
  }).then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await vi.waitFor(() => {
    expect(stderrText()).toContain("Waiting for session test-session-id");
  });
  await new Promise((r) => setTimeout(r, 60));
  expect(settled).toBe(false);

  // The background task is killed: no follow-up turn, no notification.
  setBackgroundFlags(agent, { running: false, pending: false });
  callbacks.onBackgroundTasksChange?.([]);
  await vi.waitFor(() => {
    expect(settled).toBe(true);
  });
  await waitPromise;
  expect(stdoutLines()).toContain("Status: idle");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

/**
 * Regression guard for the outward compatibility of the new fields: the daemon
 * is long-lived (upgrading the CLI does not restart it), so this client can talk
 * to an older daemon whose `listDaemonSessions` reports neither flag. An absent
 * field must read as "no background work" — never as "not idle", which would
 * wedge a wait forever.
 */
test("wait: a daemon that does not report the background flags still settles an idle session", async () => {
  const agent = createMockAgent();
  const older = agent as unknown as Record<string, unknown>;
  delete older.hasRunningBackgroundWork;
  delete older.hasPendingMessages;
  vi.mocked(Agent.create).mockResolvedValue(agent);

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonWaitCommand(socketPath, "test-session-id"),
  ).rejects.toThrow("exit(0)");
  expect(stdoutLines()).toContain("Status: idle");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("status: a session that ended its turn but still runs a background task shows generating", async () => {
  const agent = createMockAgent({ hasRunningBackgroundWork: true });
  vi.mocked(Agent.create).mockResolvedValue(agent);

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonStatusCommand(socketPath, "test-session-id"),
  ).rejects.toThrow("exit(0)");
  // `status` and `wait` share the idle predicate: saying idle here would
  // contradict a `wait` blocked on this very session.
  expect(stdoutLines()).toContain("Status: generating");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("list: a session with only background work running is reported as generating", async () => {
  const agent = createMockAgent({
    sessionId: "session-bg",
    hasRunningBackgroundWork: true,
  });
  vi.mocked(Agent.create).mockResolvedValue(agent);

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(daemonListCommand(socketPath)).rejects.toThrow("exit(0)");
  const row = stdoutLines().find((l) => l.includes("session-bg"));
  expect(row).toContain("generating");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

// ── wait: session destroyed by another client ──────────────────

/** A command's exit code, with a bounded wait so a hung command fails loudly
 * (a wait that never settles is the bug these tests are about). */
async function settledExitCode(
  promise: Promise<unknown>,
  timeoutMs = 3_000,
): Promise<number | "hung"> {
  return Promise.race([
    promise.then(
      () => -1, // unreachable: every subcommand exits via process.exit
      (err: unknown) => (err as ExitSignal).code,
    ),
    new Promise<"hung">((resolve) =>
      setTimeout(() => resolve("hung"), timeoutMs),
    ),
  ]);
}

/** Attach a client that destroys `sessionId` while the daemon keeps running. */
async function destroyFromAnotherClient(sessionId: string): Promise<void> {
  const killer = connectClient(socketPath);
  await killer.send({ id: 99, method: "destroy", sessionId });
  killer.close();
}

interface MockSession {
  sessionId: string;
  agent: ReturnType<typeof createMockAgent>;
  callbacks: AgentCallbacks;
}

/**
 * Host one session per spec through a raw client, each backed by its own mock
 * Agent (`busy` ones start generating). The mock is built with the callbacks the
 * daemon handed `Agent.create`, so its `destroy()` pushes the
 * `loadingChange:false` every attached client receives — the cross-session push
 * these tests are about. Returns the agents + callbacks so a test can flip
 * loading and push as each session.
 */
async function hostMockSessions(
  specs: Array<{ sessionId: string; busy?: boolean }>,
): Promise<MockSession[]> {
  const sessions = specs.map((spec) => ({
    ...spec,
    agent: undefined as unknown as ReturnType<typeof createMockAgent>,
    callbacks: undefined as unknown as AgentCallbacks,
  }));
  let created = 0;
  vi.mocked(Agent.create).mockImplementation(async (options) => {
    const session = sessions[created++];
    const agent = createMockAgent(
      { sessionId: session.sessionId, isLoading: session.busy },
      options.callbacks,
    );
    session.agent = agent;
    session.callbacks = options.callbacks!;
    return agent;
  });
  // One initialize per spec: each hosts a session (and calls Agent.create once).
  for (let i = 0; i < specs.length; i++) {
    const client = connectClient(socketPath);
    await client.send({ id: 1, method: "initialize", params: {} });
    client.close();
  }
  return sessions;
}

test("wait: a session destroyed while waiting exits 1 instead of hanging forever", async () => {
  waitPollInterval.ms = 10;
  vi.mocked(Agent.create).mockImplementation(async (options) =>
    createMockAgent({ isLoading: true }, options.callbacks),
  );

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  const code = settledExitCode(
    daemonWaitCommand(socketPath, "test-session-id"),
  );
  // The wait is attached and blocked. Destroying the session makes its agent
  // abort, which pushes `loadingChange:false` — indistinguishable from a
  // finished turn, so useless as a "gone" signal; the truth comes from the
  // registry check.
  await vi.waitFor(() => {
    expect(stderrText()).toContain("Waiting for session test-session-id");
  });

  await destroyFromAnotherClient("test-session-id");

  expect(await code).toBe(1);
  expect(stderrText()).toContain(
    "wave daemon wait failed: Session test-session-id no longer exists (destroyed while waiting)",
  );
  // No snapshot: the session is gone, there is nothing to report as finished.
  expect(stdoutLines()).toEqual([]);
  expect(exitSpy).toHaveBeenCalledWith(1);
});

test("wait: a stale idle push after the session was destroyed is never reported as success", async () => {
  waitPollInterval.ms = 10;
  let callbacks!: AgentCallbacks;
  vi.mocked(Agent.create).mockImplementation(async (options) => {
    callbacks = options.callbacks!;
    return createMockAgent({ isLoading: true }, options.callbacks);
  });

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  const code = settledExitCode(
    daemonWaitCommand(socketPath, "test-session-id"),
  );
  await vi.waitFor(() => {
    expect(stderrText()).toContain("Waiting for session test-session-id");
  });

  // Destroy pushes loading:false (it aborts the turn), so the idle decision is
  // reached while the session no longer exists — existence must win, otherwise
  // the wait reports a finished session that is gone.
  await destroyFromAnotherClient("test-session-id");
  callbacks.onLoadingChange?.(false);

  expect(await code).toBe(1);
  expect(stderrText()).toContain("no longer exists");
  expect(stdoutLines()).toEqual([]);
  expect(exitSpy).toHaveBeenCalledWith(1);
});

test("wait: a destroy that stalls after its abort push still exits 1, never a false idle", async () => {
  waitPollInterval.ms = 10;
  let releaseTeardown!: () => void;
  const teardownStalled = new Promise<void>((resolve) => {
    releaseTeardown = resolve;
  });
  vi.mocked(Agent.create).mockImplementation(async (options) => {
    const agent = createMockAgent({ isLoading: true }, options.callbacks);
    // The real Agent.destroy() aborts the in-flight turn first — that abort is
    // what pushes `loadingChange:false`, the notification a finished turn pushes
    // too — and only then runs the (much slower) teardown: transcript save,
    // subagent/mcp cleanup, auto-memory drain. Hold the teardown open so the
    // push lands while the destroy request is still in flight and the session is
    // already marked not-loading: this is the window in which the registry must
    // NOT still list the session, or a waiter reads "listed + idle" as finished.
    agent.destroy = vi.fn(async () => {
      setLoading(agent, false);
      options.callbacks?.onLoadingChange?.(false);
      await teardownStalled;
    });
    return agent;
  });

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  const code = settledExitCode(
    daemonWaitCommand(socketPath, "test-session-id"),
  );
  await vi.waitFor(() => {
    expect(stderrText()).toContain("Waiting for session test-session-id");
  });

  // Deliberately not awaited: the destroy RPC only answers once the teardown
  // finishes, and the point of the test is the registry read mid-teardown.
  const killer = connectClient(socketPath);
  killer
    .send({ id: 99, method: "destroy", sessionId: "test-session-id" })
    .catch(() => {});
  const settled = await code;

  // Let the teardown finish before asserting, so a failure cannot leave the
  // destroy request dangling.
  releaseTeardown();
  killer.close();

  // Both in one assertion: a regression shows the false success (exit 0) next to
  // the final-looking snapshot it printed for a session being removed.
  expect([settled, stdoutLines()]).toEqual([1, []]);
  expect(stderrText()).toContain(
    "wave daemon wait failed: Session test-session-id no longer exists (destroyed while waiting)",
  );
  expect(exitSpy).toHaveBeenCalledWith(1);
});

// ── wait: the session is reconfigured / re-keyed while we block ──

test("wait: a session being reconfigured (updateConfig) keeps waiting instead of exiting 1", async () => {
  waitPollInterval.ms = 10;
  let releaseTeardown!: () => void;
  const teardownStalled = new Promise<void>((resolve) => {
    releaseTeardown = resolve;
  });
  const created: Array<ReturnType<typeof createMockAgent>> = [];
  vi.mocked(Agent.create).mockImplementation(async (options) => {
    const outgoing = created.length === 0;
    const agent = createMockAgent(
      { sessionId: "session-x", isLoading: outgoing },
      options.callbacks,
    );
    if (outgoing) {
      // `updateConfig` destroys the outgoing agent before building its
      // replacement; hold that teardown open so the registry is read exactly
      // while the session has an entry but no usable agent. This is the window
      // that used to look like a settled (or a vanished) session.
      agent.destroy = vi.fn(async () => {
        setLoading(agent, false);
        options.callbacks?.onLoadingChange?.(false);
        await teardownStalled;
      });
    }
    created.push(agent);
    return agent;
  });

  const host = connectClient(socketPath);
  await host.send({ id: 1, method: "initialize", params: {} });
  created[0].messages.push(userMsg("u1", "在做的任务"));

  let settled: number | undefined;
  const waitPromise = daemonWaitCommand(socketPath, "session-x").then(
    () => {
      settled = -1; // unreachable: the command exits via process.exit
    },
    (err: unknown) => {
      settled = (err as ExitSignal).code;
    },
  );
  await vi.waitFor(() => {
    expect(stderrText()).toContain("Waiting for session session-x");
  });

  // Reconfigure in place (the settings page saving a config): the entry must stay
  // in the registry — the session was not destroyed — but it must never read as
  // "listed + idle" while its agent is being replaced.
  const reconfigured = requestReply(host, {
    id: 2,
    method: "updateConfig",
    params: { model: "m2" },
    sessionId: "session-x",
  });
  await new Promise((r) => setTimeout(r, 60));

  // Both facts in one assertion: a regression shows the false success (exit 0)
  // right next to the idle snapshot it printed for a session whose agent is
  // mid-replacement.
  expect([settled, stdoutLines()]).toEqual([undefined, []]);

  const listed = connectClient(socketPath);
  const sessionsReply = await requestReply(listed, {
    id: 1,
    method: "listDaemonSessions",
    params: {},
  });
  expect(sessionsReply).toEqual({
    id: 1,
    result: {
      sessions: [
        {
          sessionId: "session-x",
          sessionCwd: "/test/workdir",
          isLoading: true,
          // The two background flags mirror the (already aborted) outgoing agent
          // as-is; `isLoading: true` is what keeps this session out of the idle
          // predicate during the rebuild.
          hasRunningBackgroundWork: false,
          hasPendingMessages: false,
          messageCount: 1,
          // The label fields are read off the outgoing agent's transcript, same
          // as the read-only RPCs further down.
          firstMessage: "在做的任务",
          lastActiveAt: "t",
        },
      ],
    },
  });
  // State-changing RPCs refuse the reconfiguring session (a message would go to
  // the agent that is being thrown away); read-only ones still answer from the
  // outgoing agent's transcript.
  const refused = await requestReply(listed, {
    id: 3,
    method: "abortMessage",
    params: {},
    sessionId: "session-x",
  });
  expect(refused.error?.message).toContain(
    "is being reconfigured (config reload in progress), retry shortly",
  );
  const read = await requestReply(listed, {
    id: 4,
    method: "getMessages",
    params: {},
    sessionId: "session-x",
  });
  expect(read.result?.messages?.map((m) => m.id)).toEqual(["u1"]);
  // `getSessionInfo` is a read too — it is what `destroy --remove-worktree` uses to
  // resolve the worktree, and it must keep answering off the outgoing agent rather
  // than failing just because the session is mid-rebuild.
  const info = await requestReply(listed, {
    id: 6,
    method: "getSessionInfo",
    params: {},
    sessionId: "session-x",
  });
  expect(info.result?.sessionId).toBe("session-x");
  // Destroying the session mid-rebuild is refused: the rebuild would go on to
  // re-register a replacement for a session the caller just destroyed.
  const destroyed = await requestReply(listed, {
    id: 7,
    method: "destroy",
    params: {},
    sessionId: "session-x",
  });
  expect(destroyed.error?.message).toContain("is being reconfigured");
  // A restore into the outgoing agent (another conversation loaded into an agent
  // that is about to be destroyed — the load would be silently thrown away with
  // it) is refused too.
  const restore = await requestReply(listed, {
    id: 5,
    method: "restoreSession",
    params: { sessionId: "session-y" },
    sessionId: "session-x",
  });
  expect(restore.error?.message).toContain("is being reconfigured");
  listed.close();

  releaseTeardown();
  const updated = await reconfigured;
  expect(updated.result?.sessionId).toBe("session-x");

  // The replacement is idle, so the wait settles normally — the reconfiguration
  // was never mistaken for "the session no longer exists".
  setLoading(created[1], false);
  await waitPromise;
  expect(settled).toBe(0);
  expect(stdoutLines()).toContain("Status: idle");
  expect(exitSpy).toHaveBeenCalledWith(0);
  host.close();
});

test("wait: a failed reconfiguration drops the session (exit 1, no half-dead entry)", async () => {
  waitPollInterval.ms = 10;
  let created = 0;
  vi.mocked(Agent.create).mockImplementation(async (options) => {
    const outgoing = created++ === 0;
    const agent = createMockAgent(
      { sessionId: "session-x", isLoading: outgoing },
      options.callbacks,
    );
    if (outgoing) {
      // The teardown itself fails: no replacement agent is ever built.
      agent.destroy = vi.fn(async () => {
        setLoading(agent, false);
        options.callbacks?.onLoadingChange?.(false);
        throw new Error("teardown exploded");
      });
    }
    return agent;
  });

  const host = connectClient(socketPath);
  await host.send({ id: 1, method: "initialize", params: {} });

  let settled: number | undefined;
  const waitPromise = daemonWaitCommand(socketPath, "session-x").then(
    () => {
      settled = -1;
    },
    (err: unknown) => {
      settled = (err as ExitSignal).code;
    },
  );
  await vi.waitFor(() => {
    expect(stderrText()).toContain("Waiting for session session-x");
  });

  const rejected = requestReply(host, {
    id: 2,
    method: "updateConfig",
    params: { model: "m2" },
    sessionId: "session-x",
  });
  const failed = await rejected;
  expect(failed.error?.message).toContain("teardown exploded");

  // Nothing usable is left, so the session is gone from the registry like any
  // destroyed one: a half-dead entry (listed, unusable) is worse than an honest
  // "no longer exists".
  const listed = connectClient(socketPath);
  const sessionsReply = await requestReply(listed, {
    id: 1,
    method: "listDaemonSessions",
    params: {},
  });
  listed.close();
  expect(sessionsReply).toEqual({ id: 1, result: { sessions: [] } });

  await waitPromise;
  expect(settled).toBe(1);
  expect(stderrText()).toContain(
    "wave daemon wait failed: Session session-x no longer exists (destroyed while waiting)",
  );
  expect(stdoutLines()).toEqual([]);
  expect(exitSpy).toHaveBeenCalledWith(1);
  host.close();
});

test("wait: a session re-keyed while waiting is followed, not reported gone", async () => {
  waitPollInterval.ms = 10;
  const [target] = await hostMockSessions([
    { sessionId: "session-target", busy: true },
  ]);

  let settled: number | undefined;
  const waitPromise = daemonWaitCommand(socketPath, "session-target").then(
    () => {
      settled = -1; // unreachable: the command exits via process.exit
    },
    (err: unknown) => {
      settled = (err as ExitSignal).code;
    },
  );
  await vi.waitFor(() => {
    expect(stderrText()).toContain("Waiting for session session-target");
  });

  // `clearMessages` (and a from-another-id restore) re-keys the live session: the
  // SDK announces the new id, the daemon moves the registry entry with it. The
  // waiter must follow the same session — a re-key is not a destroy.
  target.callbacks.onSessionIdChange?.("session-renamed");
  await new Promise((r) => setTimeout(r, 60));
  // Both facts in one assertion: a regression ends the wait with exit 1 and the
  // "no longer exists" error for a session that is merely re-keyed.
  expect([settled, stderrText().includes("no longer exists")]).toEqual([
    undefined,
    false,
  ]);

  // Still generating under the new id: the wake-up push arrives with the new
  // envelope (the old one is dead) and the snapshot is read from the new id.
  target.agent.messages.push(
    userMsg("u1", "任务"),
    assistantMsg("a1", "最终汇报"),
  );
  setLoading(target.agent, false);
  target.callbacks.onLoadingChange?.(false);
  await waitPromise;
  expect(settled).toBe(0);
  const out = stdoutLines();
  expect(out).toContain("Session: session-renamed");
  expect(out).toContain("Status: idle");
  expect(out.join("\n")).toContain("[assistant] 最终汇报");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("wait: an updateConfig that cannot restore the transcript re-keys the session", async () => {
  waitPollInterval.ms = 10;
  let calls = 0;
  vi.mocked(Agent.create).mockImplementation(async (options) => {
    const call = calls++;
    if (call === 1) {
      // The rebuild cannot load the old transcript (cleared chat / never
      // persisted): the bridge fails soft and recreates WITHOUT
      // `restoreSessionId`, which mints a NEW id for the same session slot.
      throw new Error("Session not found: session-x");
    }
    return createMockAgent(
      {
        sessionId: call === 0 ? "session-x" : "session-x-recovered",
        isLoading: call === 0, // the outgoing agent is mid-turn
      },
      options.callbacks,
    );
  });

  const host = connectClient(socketPath);
  await host.send({ id: 1, method: "initialize", params: {} });

  let settled: number | undefined;
  const waitPromise = daemonWaitCommand(socketPath, "session-x").then(
    () => {
      settled = -1; // unreachable: the command exits via process.exit
    },
    (err: unknown) => {
      settled = (err as ExitSignal).code;
    },
  );
  await vi.waitFor(() => {
    expect(stderrText()).toContain("Waiting for session session-x");
  });

  const reconfigured = await requestReply(host, {
    id: 2,
    method: "updateConfig",
    params: { model: "m2" },
    sessionId: "session-x",
  });
  expect(reconfigured).toEqual({
    id: 2,
    result: { sessionId: "session-x-recovered" },
  });
  // The re-key is announced with the OLD id as the envelope — the client bound to
  // it is the one that has to hear about it — and the registry entry moves with it.
  const rename = host.lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .find((msg) => msg.method === "sessionIdChange");
  expect(rename).toEqual({
    method: "sessionIdChange",
    params: { sessionId: "session-x-recovered" },
    sessionId: "session-x",
  });

  // The waiter follows the rename instead of mourning the old id, and settles on
  // the NEW one: exit 1 with "no longer exists" here would report a live session
  // as destroyed.
  await waitPromise;
  expect(settled).toBe(0);
  expect(stderrText()).not.toContain("no longer exists");
  expect(stdoutLines()).toContain("Session: session-x-recovered");
  expect(stdoutLines()).toContain("Status: idle");
  expect(exitSpy).toHaveBeenCalledWith(0);
  host.close();
});

test("wait: destroying another session does not disturb the wait", async () => {
  waitPollInterval.ms = 10;
  const [target, other] = await hostMockSessions([
    { sessionId: "session-target", busy: true },
    { sessionId: "session-other" },
  ]);

  let settled: number | undefined;
  const waitPromise = daemonWaitCommand(socketPath, "session-target").then(
    () => {
      settled = -1; // unreachable: the command exits via process.exit
    },
    (err: unknown) => {
      settled = (err as ExitSignal).code;
    },
  );
  await vi.waitFor(() => {
    expect(stderrText()).toContain("Waiting for session session-target");
  });

  // Destroying the other session makes its agent abort, which pushes
  // `loadingChange:false` to every attached client — this waiter included. The
  // push describes a session that is not ours, so it must not be read as "the
  // target finished"; the target is still generating.
  await destroyFromAnotherClient("session-other");
  // Let several fallback ticks run with the other session gone: the check must
  // look at the target sessionId only, so the wait stays blocked.
  await new Promise((r) => setTimeout(r, 100));
  expect(stdoutLines()).toEqual([]);
  expect(settled).toBeUndefined();

  // The target session still settles the normal way.
  setLoading(target.agent, false);
  target.callbacks.onLoadingChange?.(false);
  await waitPromise;
  expect(settled).toBe(0);
  expect(stdoutLines()).toContain("Status: idle");
  expect(exitSpy).toHaveBeenCalledWith(0);
  // Both sessions existed; the destroy only removed the other one.
  expect(other.agent.destroy).toHaveBeenCalled();
});

test("wait: another session's idle push does not end a wait on a still-generating session", async () => {
  waitPollInterval.ms = 50;
  const [target, other] = await hostMockSessions([
    { sessionId: "session-target", busy: true },
    { sessionId: "session-other" },
  ]);
  target.agent.messages.push(
    userMsg("u1", "任务"),
    assistantMsg("a1", "最终汇报"),
  );

  let settled: number | undefined;
  const waitPromise = daemonWaitCommand(socketPath, "session-target", {
    lines: 2,
  }).then(
    () => {
      settled = -1; // unreachable: the command exits via process.exit
    },
    (err: unknown) => {
      settled = (err as ExitSignal).code;
    },
  );
  await vi.waitFor(() => {
    expect(stderrText()).toContain("Waiting for session session-target");
  });

  // The daemon broadcasts every session's notifications to EVERY attached
  // client, so this waiter sees the other session's turn end. It says nothing
  // about the target, which is still generating: the wait must stay blocked.
  other.callbacks.onLoadingChange?.(false);
  await new Promise((r) => setTimeout(r, 150));
  expect(stdoutLines()).toEqual([]);
  expect(settled).toBeUndefined();

  // The target really finishes: flag + push. The wait's snapshot must be exactly
  // what `status --lines 2` prints for the same session, so
  // `msg=$(wave daemon wait <id>)` is interchangeable with a status read.
  setLoading(target.agent, false);
  target.callbacks.onLoadingChange?.(false);
  await waitPromise;
  expect(settled).toBe(0);
  const waitOut = stdoutLines();
  const statusOut = await stdoutOf(() =>
    daemonStatusCommand(socketPath, "session-target", 2),
  );
  expect(waitOut).toEqual(statusOut);
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("wait: --from-busy is satisfied only by the target session's own busy phase", async () => {
  waitPollInterval.ms = 50;
  const [target, other] = await hostMockSessions([
    { sessionId: "session-target" },
    { sessionId: "session-other" },
  ]);

  let settled: number | undefined;
  const waitPromise = daemonWaitCommand(socketPath, "session-target", {
    fromBusy: true,
  }).then(
    () => {
      settled = -1; // unreachable: the command exits via process.exit
    },
    (err: unknown) => {
      settled = (err as ExitSignal).code;
    },
  );
  await vi.waitFor(() => {
    expect(stderrText()).toContain("Waiting for session session-target");
  });

  // A foreign `loading:true` used to count as "the target went busy", so
  // --from-busy then settled on the foreign `loading:false` that follows —
  // returning the idle snapshot of a session that never ran a turn.
  other.callbacks.onLoadingChange?.(true);
  other.callbacks.onLoadingChange?.(false);
  await new Promise((r) => setTimeout(r, 150));
  expect(stdoutLines()).toEqual([]);
  expect(settled).toBeUndefined();

  // The target's own busy phase (push + registry flag) is what arms it.
  setLoading(target.agent, true);
  target.callbacks.onLoadingChange?.(true);
  setLoading(target.agent, false);
  target.callbacks.onLoadingChange?.(false);
  await waitPromise;
  expect(settled).toBe(0);
  expect(stdoutLines()).toContain("Status: idle");
});

test("wait: a same-session idle flicker does not settle the wait while the session keeps generating", async () => {
  waitPollInterval.ms = 50;
  const [target] = await hostMockSessions([
    { sessionId: "session-target", busy: true },
  ]);

  let settled: number | undefined;
  const waitPromise = daemonWaitCommand(socketPath, "session-target").then(
    () => {
      settled = -1; // unreachable: the command exits via process.exit
    },
    (err: unknown) => {
      settled = (err as ExitSignal).code;
    },
  );
  await vi.waitFor(() => {
    expect(stderrText()).toContain("Waiting for session session-target");
  });

  // Aborting a turn clears the loading flag for a moment before the queued one
  // re-dispatches, so the waiter sees a `false` and — a real moment later — a
  // `true` while the session is genuinely busy. The push is only a wake-up: the
  // registry still reports generating, so the wait must not settle on the gap.
  target.callbacks.onLoadingChange?.(false);
  await new Promise((r) => setTimeout(r, 100));
  target.callbacks.onLoadingChange?.(true);
  await new Promise((r) => setTimeout(r, 100));
  expect(stdoutLines()).toEqual([]);
  expect(settled).toBeUndefined();

  setLoading(target.agent, false);
  target.callbacks.onLoadingChange?.(false);
  await waitPromise;
  expect(settled).toBe(0);
  expect(stdoutLines()).toContain("Status: idle");
});

// ── send ───────────────────────────────────────────────────────

test("send: prints the pure final reply text and exits 0 (idle session)", async () => {
  let agent!: ReturnType<typeof createMockAgent>;
  let callbacks!: AgentCallbacks;
  vi.mocked(Agent.create).mockImplementation(async (options) => {
    callbacks = options.callbacks!;
    agent = createMockAgent();
    agent.sendMessage = vi.fn(async () => {
      agent.messages.push(userMsg("u1", "继续"));
      agent.messages.push(assistantMsg("a1", "好的，我继续。"));
      callbacks.onUserMessageAdded?.({ content: "继续" });
      callbacks.onAssistantMessageAdded?.("a1");
      callbacks.onLoadingChange?.(false);
    });
    return agent;
  });

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonSendCommand(socketPath, "test-session-id", "继续", { wait: 5 }),
  ).rejects.toThrow("exit(0)");
  expect(stdoutLines()).toEqual(["好的，我继续。"]);
  expect(exitSpy).toHaveBeenCalledWith(0);
  expect(agent.sendMessage).toHaveBeenCalledWith("继续", undefined);

  // send is transient — the session stays hosted.
  const b = connectClient(socketPath);
  const msgs = await b.send({
    id: 9,
    method: "listDaemonSessions",
    params: {},
  });
  const result = msgs[0] as { result: { sessions: unknown[] } };
  expect(result.result.sessions).toHaveLength(1);
  b.close();
});

test("send: default (no --wait) is async dispatch — delivers, confirms, and exits without waiting for the reply", async () => {
  let agent!: ReturnType<typeof createMockAgent>;
  let callbacks!: AgentCallbacks;
  vi.mocked(Agent.create).mockImplementation(async (options) => {
    callbacks = options.callbacks!;
    agent = createMockAgent();
    agent.sendMessage = vi.fn(async () => {
      // The message lands in history (delivery confirmed by userMessageAdded)
      // but the turn never completes — async send must NOT wait for the reply.
      agent.messages.push(userMsg("u1", "继续"));
      callbacks.onUserMessageAdded?.({ content: "继续" });
    });
    return agent;
  });

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonSendCommand(socketPath, "test-session-id", "继续"),
  ).rejects.toThrow("exit(0)");
  expect(agent.sendMessage).toHaveBeenCalledWith("继续", undefined);
  expect(stdoutLines()).toEqual(["Sent message to session: test-session-id"]);
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("send: default async also returns immediately when the session is busy (message enqueued)", async () => {
  vi.mocked(Agent.create).mockImplementation(async () => {
    const agent = createMockAgent({ isLoading: true });
    // Busy session: sendMessage enqueues and returns immediately — no user
    // message is added until the queue drains. Delivery is confirmed by the
    // RPC response itself.
    agent.sendMessage = vi.fn(async () => {});
    return agent;
  });

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonSendCommand(socketPath, "test-session-id", "继续"),
  ).rejects.toThrow("exit(0)");
  expect(stdoutLines()).toEqual(["Sent message to session: test-session-id"]);
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("send --now asks the daemon to interrupt (force: true) and hands the send to the SDK", async () => {
  const agent = createMockAgent({ isLoading: true });
  agent.sendMessage = vi.fn(async () => {});
  vi.mocked(Agent.create).mockResolvedValue(agent);

  const requestSpy = vi.spyOn(JsonRpcClient.prototype, "request");
  try {
    const client = connectClient(socketPath);
    await client.send({ id: 1, method: "initialize", params: {} });
    client.close();

    await expect(
      daemonSendCommand(socketPath, "test-session-id", "改个方向", {
        wait: 0,
        now: true,
      }),
    ).rejects.toThrow("exit(0)");

    const sent = requestSpy.mock.calls.filter(
      ([method]) => method === "sendMessage",
    );
    expect(sent).toHaveLength(1);
    // Everything else is the daemon's: `force` is the existing protocol flag
    // whose handler already does "abort the running turn, then send" with
    // nothing awaited in between (agentBridge `sendMessage`). The CLI only has
    // to ask for it.
    expect(sent[0][1]).toEqual({ text: "改个方向", force: true });
  } finally {
    requestSpy.mockRestore();
  }
});

test("send without --now sends no force field — the default path never interrupts", async () => {
  const agent = createMockAgent({ isLoading: true });
  agent.sendMessage = vi.fn(async () => {});
  vi.mocked(Agent.create).mockResolvedValue(agent);

  const requestSpy = vi.spyOn(JsonRpcClient.prototype, "request");
  try {
    const client = connectClient(socketPath);
    await client.send({ id: 1, method: "initialize", params: {} });
    client.close();

    await expect(
      daemonSendCommand(socketPath, "test-session-id", "继续"),
    ).rejects.toThrow("exit(0)");

    const sent = requestSpy.mock.calls.filter(
      ([method]) => method === "sendMessage",
    );
    expect(sent).toHaveLength(1);
    // Absent, not `false`: a default send must stay a pure enqueue, so the flag
    // that would interrupt the running turn never reaches the daemon.
    expect(Object.keys(sent[0][1] as object)).toEqual(["text"]);
  } finally {
    requestSpy.mockRestore();
  }
});

test("send --now --wait prints the reply to THIS message", async () => {
  let callbacks!: AgentCallbacks;
  vi.mocked(Agent.create).mockImplementation(async (options) => {
    callbacks = options.callbacks!;
    const agent = createMockAgent({ isLoading: true });
    agent.sendMessage = vi.fn(async () => {
      agent.messages.push(userMsg("u1", "改个方向"));
      agent.messages.push(assistantMsg("a1", "好，改成 B 方案。"));
      callbacks.onUserMessageAdded?.({ content: "改个方向" });
      callbacks.onAssistantMessageAdded?.("a1");
      callbacks.onLoadingChange?.(false);
    });
    return agent;
  });

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonSendCommand(socketPath, "test-session-id", "改个方向", {
      wait: 5,
      now: true,
    }),
  ).rejects.toThrow("exit(0)");
  expect(stdoutLines()).toEqual(["好，改成 B 方案。"]);
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("send: a stale loading:false from the previous turn must not end the wait", async () => {
  let agent!: ReturnType<typeof createMockAgent>;
  let callbacks!: AgentCallbacks;
  vi.mocked(Agent.create).mockImplementation(async (options) => {
    callbacks = options.callbacks!;
    agent = createMockAgent({ isLoading: true });
    agent.sendMessage = vi.fn(async () => {
      // The PREVIOUS turn completes right after our message is enqueued — a
      // loading:false arrives before OUR reply exists. The wait must continue.
      callbacks.onLoadingChange?.(false);
      setTimeout(() => {
        agent.messages.push(userMsg("u1", "继续"));
        agent.messages.push(
          assistantMsg("a1", "好，等前一个任务结束我就开始。"),
        );
        callbacks.onUserMessageAdded?.({ content: "继续" });
        callbacks.onAssistantMessageAdded?.("a1");
        callbacks.onLoadingChange?.(false);
      }, 50);
    });
    return agent;
  });

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonSendCommand(socketPath, "test-session-id", "继续", { wait: 5 }),
  ).rejects.toThrow("exit(0)");
  expect(stdoutLines()).toEqual(["好，等前一个任务结束我就开始。"]);
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("send: a session re-keyed mid-turn still delivers its reply (no false timeout)", async () => {
  let agent!: ReturnType<typeof createMockAgent>;
  let callbacks!: AgentCallbacks;
  vi.mocked(Agent.create).mockImplementation(async (options) => {
    callbacks = options.callbacks!;
    agent = createMockAgent();
    agent.sendMessage = vi.fn(async () => {
      agent.messages.push(userMsg("u1", "继续"));
      callbacks.onUserMessageAdded?.({ content: "继续" });
      // The session is re-keyed mid-turn (clearMessages / a from-another-id
      // restore). The reply and the settle push arrive on the NEW id, so a
      // waiter still bound to the old one drops them and times out — for a turn
      // that finished.
      callbacks.onSessionIdChange?.("test-session-renamed");
      agent.messages.push(assistantMsg("a1", "好的，我继续。"));
      callbacks.onAssistantMessageAdded?.("a1");
      callbacks.onLoadingChange?.(false);
    });
    return agent;
  });

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonSendCommand(socketPath, "test-session-id", "继续", { wait: 1 }),
  ).rejects.toThrow("exit(0)");
  expect(stdoutLines()).toEqual(["好的，我继续。"]);
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("send: times out and points at respond when a permission approval is pending", async () => {
  await createPendingRequest("Bash", { command: "ls" });

  await expect(
    daemonSendCommand(socketPath, "test-session-id", "继续", { wait: 0.2 }),
  ).rejects.toThrow("exit(1)");
  expect(stderrText()).toContain(
    "Session is waiting for permission approval; handle it with `wave daemon respond test-session-id perm_1` and retry",
  );
  expect(exitSpy).toHaveBeenCalledWith(1);
});

test("send: times out with the generic message when nothing is pending", async () => {
  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonSendCommand(socketPath, "test-session-id", "继续", { wait: 0.2 }),
  ).rejects.toThrow("exit(1)");
  expect(stderrText()).toContain(
    "Timed out waiting for a reply (0.2s), no assistant reply received",
  );
  expect(exitSpy).toHaveBeenCalledWith(1);
});

test("send: an interrupted reply (reasoning only, no text) exits 1 with an interruption hint", async () => {
  let agent!: ReturnType<typeof createMockAgent>;
  let callbacks!: AgentCallbacks;
  vi.mocked(Agent.create).mockImplementation(async (options) => {
    callbacks = options.callbacks!;
    agent = createMockAgent();
    agent.sendMessage = vi.fn(async () => {
      agent.messages.push(userMsg("u1", "继续"));
      // Aborted mid-generation: the final reply carries only reasoning.
      agent.messages.push({
        id: "a1",
        role: "assistant",
        blocks: [{ type: "reasoning", content: "思考了一半…" }],
        timestamp: "t",
      });
      callbacks.onUserMessageAdded?.({ content: "继续" });
      callbacks.onAssistantMessageAdded?.("a1");
      callbacks.onLoadingChange?.(false);
    });
    return agent;
  });

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonSendCommand(socketPath, "test-session-id", "继续", { wait: 5 }),
  ).rejects.toThrow("exit(1)");
  expect(stderrText()).toContain("Message aborted before producing a reply");
  expect(stdoutLines()).toEqual([]);
  expect(exitSpy).toHaveBeenCalledWith(1);
});

test("send: nonexistent session fails without injecting a message", async () => {
  const junk = createMockAgent({
    sessionId: "fresh",
    restoreSession: vi
      .fn()
      .mockRejectedValue(new Error("Session not found: ghost")),
  });
  vi.mocked(Agent.create).mockResolvedValue(junk);

  await expect(daemonSendCommand(socketPath, "ghost", "hi")).rejects.toThrow(
    "exit(1)",
  );
  expect(stderrText()).toContain(
    "Session not found or not hosted by this daemon: ghost",
  );
  expect(exitSpy).toHaveBeenCalledWith(1);
  expect(junk.sendMessage).not.toHaveBeenCalled();
});

// ── respond ────────────────────────────────────────────────────

test("respond: --allow resolves a Bash request with behavior allow", async () => {
  const { permissionPromise } = await createPendingRequest("Bash", {
    command: "ls",
  });

  await expect(
    daemonRespondCommand(socketPath, "test-session-id", "perm_1", {
      allow: true,
    }),
  ).rejects.toThrow("exit(0)");
  expect(logSpy).toHaveBeenCalledWith("Handled approval request: perm_1");
  await expect(permissionPromise).resolves.toEqual({ behavior: "allow" });
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("respond: --deny with --reason resolves with deny + message", async () => {
  const { permissionPromise } = await createPendingRequest("Bash", {
    command: "rm -rf /",
  });

  await expect(
    daemonRespondCommand(socketPath, "test-session-id", "perm_1", {
      deny: true,
      reason: "危险操作",
    }),
  ).rejects.toThrow("exit(0)");
  await expect(permissionPromise).resolves.toEqual({
    behavior: "deny",
    message: "危险操作",
  });
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("respond: --allow on EnterPlanMode auto-completes newPermissionMode plan", async () => {
  const { permissionPromise } = await createPendingRequest("EnterPlanMode");

  await expect(
    daemonRespondCommand(socketPath, "test-session-id", "perm_1", {
      allow: true,
    }),
  ).rejects.toThrow("exit(0)");
  await expect(permissionPromise).resolves.toEqual({
    behavior: "allow",
    newPermissionMode: "plan",
  });
});

test("respond: --allow on ExitPlanMode auto-completes newPermissionMode default", async () => {
  const { permissionPromise } = await createPendingRequest("ExitPlanMode");

  await expect(
    daemonRespondCommand(socketPath, "test-session-id", "perm_1", {
      allow: true,
    }),
  ).rejects.toThrow("exit(0)");
  await expect(permissionPromise).resolves.toEqual({
    behavior: "allow",
    newPermissionMode: "default",
  });
});

test("respond: --answer provides the AskUserQuestion answers as JSON message", async () => {
  const { permissionPromise } = await createPendingRequest("AskUserQuestion", {
    question: "继续吗",
  });

  await expect(
    daemonRespondCommand(socketPath, "test-session-id", "perm_1", {
      allow: true,
      answer: '{"继续吗":"继续"}',
    }),
  ).rejects.toThrow("exit(0)");
  await expect(permissionPromise).resolves.toEqual({
    behavior: "allow",
    message: '{"继续吗":"继续"}',
  });
});

test("respond: AskUserQuestion without --answer fails", async () => {
  await createPendingRequest("AskUserQuestion", { question: "继续吗" });

  await expect(
    daemonRespondCommand(socketPath, "test-session-id", "perm_1", {
      allow: true,
    }),
  ).rejects.toThrow("exit(1)");
  expect(stderrText()).toContain(
    "AskUserQuestion requests require --answer: a JSON object of {question: answer}, or option numbers per question",
  );
  expect(exitSpy).toHaveBeenCalledWith(1);
});

test("respond: AskUserQuestion with an unparseable --answer fails", async () => {
  await createPendingRequest("AskUserQuestion", { question: "继续吗" });

  await expect(
    daemonRespondCommand(socketPath, "test-session-id", "perm_1", {
      allow: true,
      answer: "not-json",
    }),
  ).rejects.toThrow("exit(1)");
  expect(stderrText()).toContain(
    'Cannot parse --answer "not-json": not a JSON object of {question: answer} and the pending request has no questions to answer by number',
  );
  expect(exitSpy).toHaveBeenCalledWith(1);
});

test("respond: --answer with comma-separated option numbers maps to the question option labels", async () => {
  const { permissionPromise } = await createPendingRequest("AskUserQuestion", {
    questions: [
      {
        question: "Q1 继续处理吗？",
        header: "继续",
        options: [{ label: "保留现状" }, { label: "一并清理" }],
      },
      {
        question: "Q2 范围多大？",
        header: "范围",
        options: [
          { label: "仅当前项目" },
          { label: "全部项目" },
          { label: "其他" },
        ],
      },
    ],
  });

  await expect(
    daemonRespondCommand(socketPath, "test-session-id", "perm_1", {
      allow: true,
      answer: "1,0",
    }),
  ).rejects.toThrow("exit(0)");
  // The i-th number answers the i-th question (0-based options, matching the
  // numbering `wave daemon status` renders): 1 -> 一并清理, 0 -> 仅当前项目.
  await expect(permissionPromise).resolves.toEqual({
    behavior: "allow",
    message: JSON.stringify({
      "Q1 继续处理吗？": "一并清理",
      "Q2 范围多大？": "仅当前项目",
    }),
  });
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("respond: --answer by option number on a multiSelect question submits a label array like the dialog", async () => {
  const { permissionPromise } = await createPendingRequest("AskUserQuestion", {
    questions: [
      {
        question: "开启哪些功能？",
        header: "功能",
        multiSelect: true,
        options: [{ label: "钩子" }, { label: "技能" }],
      },
    ],
  });

  await expect(
    daemonRespondCommand(socketPath, "test-session-id", "perm_1", {
      allow: true,
      answer: "1",
    }),
  ).rejects.toThrow("exit(0)");
  await expect(permissionPromise).resolves.toEqual({
    behavior: "allow",
    message: JSON.stringify({ "开启哪些功能？": ["技能"] }),
  });
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("respond: --answer option numbers must match the question count", async () => {
  await createPendingRequest("AskUserQuestion", {
    questions: [
      {
        question: "Q1 继续吗？",
        header: "继续",
        options: [{ label: "是" }, { label: "否" }],
      },
    ],
  });

  await expect(
    daemonRespondCommand(socketPath, "test-session-id", "perm_1", {
      allow: true,
      answer: "0,1",
    }),
  ).rejects.toThrow("exit(1)");
  expect(stderrText()).toContain(
    "--answer must give one option number per question (1 question",
  );
  expect(exitSpy).toHaveBeenCalledWith(1);
});

test("respond: --answer option number out of range fails with the valid range", async () => {
  await createPendingRequest("AskUserQuestion", {
    questions: [
      {
        question: "Q1 继续吗？",
        header: "继续",
        options: [{ label: "是" }, { label: "否" }],
      },
    ],
  });

  await expect(
    daemonRespondCommand(socketPath, "test-session-id", "perm_1", {
      allow: true,
      answer: "5",
    }),
  ).rejects.toThrow("exit(1)");
  expect(stderrText()).toContain(
    "Option number 5 is out of range for question 1 (Q1 继续吗？): options are numbered 0..1",
  );
  expect(exitSpy).toHaveBeenCalledWith(1);
});

test("respond: --answer with a non-numeric option number fails", async () => {
  await createPendingRequest("AskUserQuestion", {
    questions: [
      {
        question: "Q1 继续吗？",
        header: "继续",
        options: [{ label: "是" }, { label: "否" }],
      },
    ],
  });

  await expect(
    daemonRespondCommand(socketPath, "test-session-id", "perm_1", {
      allow: true,
      answer: "yes",
    }),
  ).rejects.toThrow("exit(1)");
  expect(stderrText()).toContain(
    '--answer contains a non-numeric option number "yes" for question 1 (Q1 继续吗？)',
  );
  expect(exitSpy).toHaveBeenCalledWith(1);
});

test("respond: --rule persists an allowed rule on the decision", async () => {
  const { permissionPromise } = await createPendingRequest("Bash", {
    command: "ls",
  });

  await expect(
    daemonRespondCommand(socketPath, "test-session-id", "perm_1", {
      allow: true,
      rule: "Bash(ls)",
    }),
  ).rejects.toThrow("exit(0)");
  await expect(permissionPromise).resolves.toEqual({
    behavior: "allow",
    newPermissionRule: "Bash(ls)",
  });
});

test("respond: --mode switches the session's permission mode", async () => {
  const { permissionPromise } = await createPendingRequest("Bash", {
    command: "ls",
  });

  await expect(
    daemonRespondCommand(socketPath, "test-session-id", "perm_1", {
      allow: true,
      mode: "acceptEdits",
    }),
  ).rejects.toThrow("exit(0)");
  await expect(permissionPromise).resolves.toEqual({
    behavior: "allow",
    newPermissionMode: "acceptEdits",
  });
});

test("respond: invalid --mode fails with the accepted modes listed", async () => {
  await createPendingRequest("Bash", { command: "ls" });

  await expect(
    daemonRespondCommand(socketPath, "test-session-id", "perm_1", {
      allow: true,
      mode: "bogus",
    }),
  ).rejects.toThrow("exit(1)");
  expect(stderrText()).toContain(
    "Invalid permission mode: bogus (options: default, bypassPermissions, acceptEdits, plan, dontAsk)",
  );
  expect(exitSpy).toHaveBeenCalledWith(1);
});

test("respond: unknown requestId fails — the server would silently ignore it", async () => {
  await createPendingRequest("Bash", { command: "ls" });

  await expect(
    daemonRespondCommand(socketPath, "test-session-id", "perm_999", {
      allow: true,
    }),
  ).rejects.toThrow("exit(1)");
  expect(stderrText()).toContain("Request not found or already handled");
  expect(exitSpy).toHaveBeenCalledWith(1);
});

test("respond: another session's request is refused and left untouched", async () => {
  const agents = [
    createMockAgent({ sessionId: "s1" }),
    createMockAgent({ sessionId: "s2" }),
  ];
  let i = 0;
  vi.mocked(Agent.create).mockImplementation(async () => agents[i++]);

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  await client.send({ id: 2, method: "initialize", params: {} });
  const options = vi.mocked(Agent.create).mock.calls[0][0]!;
  const permissionPromise = options.canUseTool!({
    toolName: "Bash",
    permissionMode: "default",
    toolInput: { command: "ls" },
  }) as Promise<PermissionDecision>;
  await vi.waitFor(() => {
    expect(
      client.lines.some((l) => JSON.parse(l).method === "permissionRequest"),
    ).toBe(true);
  });
  client.close();

  await expect(
    daemonRespondCommand(socketPath, "s2", "perm_1", { allow: true }),
  ).rejects.toThrow("exit(1)");
  expect(stderrText()).toContain(
    "Session not found or not hosted by this daemon",
  );
  expect(exitSpy).toHaveBeenCalledWith(1);

  // The s1 request was never answered.
  let resolved = false;
  permissionPromise.then(() => {
    resolved = true;
  });
  await new Promise((r) => setTimeout(r, 50));
  expect(resolved).toBe(false);
});

test("respond: requires exactly one of --allow / --deny", async () => {
  await expect(
    daemonRespondCommand(socketPath, "test-session-id", "perm_1", {}),
  ).rejects.toThrow("exit(1)");
  expect(stderrText()).toContain("Specify either --allow or --deny");
  expect(exitSpy).toHaveBeenCalledWith(1);
});

// ── abort ─────────────────────────────────────────────────────

test("abort: forwards abortMessage on a generating session, prints confirmation and exits 0", async () => {
  const agent = createMockAgent({ isLoading: true });
  vi.mocked(Agent.create).mockResolvedValue(agent);

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonAbortCommand(socketPath, "test-session-id"),
  ).rejects.toThrow("exit(0)");
  expect(agent.abortMessage).toHaveBeenCalled();
  expect(logSpy).toHaveBeenCalledWith("Aborted session: test-session-id");
  expect(exitSpy).toHaveBeenCalledWith(0);

  // Abort is a transient attach — the session stays hosted.
  const b = connectClient(socketPath);
  const msgs = await b.send({
    id: 9,
    method: "listDaemonSessions",
    params: {},
  });
  const result = msgs[0] as { result: { sessions: unknown[] } };
  expect(result.result.sessions).toHaveLength(1);
  b.close();
});

test("abort: idle session is an idempotent no-op that still exits 0", async () => {
  const agent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(agent);

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonAbortCommand(socketPath, "test-session-id"),
  ).rejects.toThrow("exit(0)");
  expect(agent.abortMessage).toHaveBeenCalled();
  expect(logSpy).toHaveBeenCalledWith("Aborted session: test-session-id");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("abort: nonexistent session fails, destroys the junk fresh session, no abort sent", async () => {
  const junk = createMockAgent({
    sessionId: "fresh",
    restoreSession: vi
      .fn()
      .mockRejectedValue(new Error("Session not found: ghost")),
  });
  vi.mocked(Agent.create).mockResolvedValue(junk);

  await expect(daemonAbortCommand(socketPath, "ghost")).rejects.toThrow(
    "exit(1)",
  );
  expect(stderrText()).toContain(
    "Session not found or not hosted by this daemon: ghost",
  );
  expect(exitSpy).toHaveBeenCalledWith(1);
  expect(junk.destroy).toHaveBeenCalled();
  expect(junk.abortMessage).not.toHaveBeenCalled();
});

// ── destroy ────────────────────────────────────────────────────

test("destroy: removes a hosted session from the registry", async () => {
  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonDestroyCommand(socketPath, "test-session-id"),
  ).rejects.toThrow("exit(0)");
  expect(logSpy).toHaveBeenCalledWith("Destroyed session: test-session-id");
  expect(exitSpy).toHaveBeenCalledWith(0);

  // The registry is now empty — the session is gone.
  const b = connectClient(socketPath);
  const msgs = await b.send({
    id: 9,
    method: "listDaemonSessions",
    params: {},
  });
  const result = msgs[0] as { result: { sessions: unknown[] } };
  expect(result.result.sessions).toEqual([]);
  b.close();
});

test("destroy: a failing agent teardown still leaves the session out of the registry", async () => {
  const agent = createMockAgent();
  agent.destroy = vi.fn(async () => {
    throw new Error("teardown blew up");
  });
  vi.mocked(Agent.create).mockResolvedValue(agent);

  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonDestroyCommand(socketPath, "test-session-id"),
  ).rejects.toThrow("exit(1)");
  expect(exitSpy).toHaveBeenCalledWith(1);

  // The entry is dropped before the teardown runs, so a throwing destroy must
  // not leave a half-destroyed agent listed — the client got an error, and a
  // session left in the registry would be reachable but dead.
  const b = connectClient(socketPath);
  const msgs = await b.send({
    id: 9,
    method: "listDaemonSessions",
    params: {},
  });
  const result = msgs[0] as { result: { sessions: unknown[] } };
  expect(result.result.sessions).toEqual([]);
  b.close();
});

test("destroy: unknown session is an idempotent no-op that still exits 0", async () => {
  await expect(daemonDestroyCommand(socketPath, "ghost")).rejects.toThrow(
    "exit(0)",
  );
  expect(logSpy).toHaveBeenCalledWith("Destroyed session: ghost");
  expect(exitSpy).toHaveBeenCalledWith(0);
  expect(vi.mocked(Agent.create)).not.toHaveBeenCalled();
});

// ── create --worktree ──────────────────────────────────────────

test("create: --worktree creates a worktree first, then the session inside it", async () => {
  vi.mocked(createWorktree).mockResolvedValue({
    name: "feature-x",
    path: "/repo/main/.wave/worktrees/feature-x",
    branch: "feature-x",
    repoRoot: "/repo/main",
    hasUncommittedChanges: false,
    hasNewCommits: false,
    isNew: true,
    hookBased: false,
  });
  await expect(
    daemonCreateCommand(socketPath, { worktree: "feature-x" }),
  ).rejects.toThrow("exit(0)");
  // sessionId first (script-compatible), name second, worktree info last.
  expect(stdoutLines()).toEqual([
    "test-session-id",
    "Name: feature-x",
    "Worktree: /repo/main/.wave/worktrees/feature-x (branch: feature-x)",
  ]);
  expect(vi.mocked(createWorktree)).toHaveBeenCalledWith(
    "feature-x",
    process.cwd(),
    { baseBranch: undefined },
  );
  const options = vi.mocked(Agent.create).mock.calls[0][0];
  expect(options.workdir).toBe("/repo/main/.wave/worktrees/feature-x");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("create: bare --worktree auto-generates the worktree name", async () => {
  vi.mocked(createWorktree).mockResolvedValue({
    name: "generated-name",
    path: "/repo/main/.wave/worktrees/generated-name",
    branch: "generated-name",
    repoRoot: "/repo/main",
    hasUncommittedChanges: false,
    hasNewCommits: false,
    isNew: true,
    hookBased: false,
  });
  await expect(
    daemonCreateCommand(socketPath, { worktree: "" }),
  ).rejects.toThrow("exit(0)");
  // The daemon normalizes the empty name to a generated one.
  expect(vi.mocked(createWorktree)).toHaveBeenCalledWith(
    expect.any(String),
    process.cwd(),
    { baseBranch: undefined },
  );
  expect(vi.mocked(createWorktree).mock.calls[0][0]).not.toBe("");
  expect(stdoutLines()[0]).toBe("test-session-id");
  expect(exitSpy).toHaveBeenCalledWith(0);
});

// ── destroy --remove-worktree ──────────────────────────────────

test("destroy: --remove-worktree destroys the session before removing its worktree", async () => {
  gitTopLevel = "/repo/main/.wave/worktrees/feature-x";
  // What `git branch --show-current` would say inside the worktree. Removal
  // must not care: the branch to delete is the one the worktree was created on.
  gitBranch = "feature-x";
  // The order is the point (issue #2763): the session's own child processes
  // keep the worktree as their cwd, and Windows will not delete a directory a
  // live process sits in — so the directory may only go once agent.destroy()
  // has killed them.
  const order: string[] = [];
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({
      destroy: vi.fn(async () => {
        order.push("agent.destroy");
      }),
    }),
  );
  vi.mocked(removeWorktree).mockImplementationOnce(async () => {
    order.push("removeWorktree");
    return true;
  });
  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonDestroyCommand(socketPath, "test-session-id", {
      removeWorktree: true,
    }),
  ).rejects.toThrow("exit(0)");
  expect(order).toEqual(["agent.destroy", "removeWorktree"]);
  // git lookups ran against the session's workingDirectory.
  expect(execFile).toHaveBeenCalledWith(
    "git",
    ["rev-parse", "--show-toplevel"],
    { cwd: "/test/workdir", windowsHide: true },
    expect.any(Function),
  );
  // …and what is checked out there is never asked for: `branch --show-current`
  // follows an in-session `git checkout`, so it would name the user's branch.
  expect(execFile).not.toHaveBeenCalledWith(
    "git",
    ["branch", "--show-current"],
    expect.anything(),
    expect.anything(),
  );
  // The daemon's removeWorktree ran with the resolved values (bridge fills the
  // remaining WorktreeSession fields).
  expect(vi.mocked(removeWorktree)).toHaveBeenCalledWith({
    name: "",
    path: "/repo/main/.wave/worktrees/feature-x",
    branch: "worktree-feature-x",
    repoRoot: "/repo/main",
    hasUncommittedChanges: false,
    hasNewCommits: false,
    isNew: false,
    hookBased: false,
  });
  expect(stdoutLines()).toEqual([
    "Destroyed session: test-session-id",
    "Removed worktree: /repo/main/.wave/worktrees/feature-x (branch: worktree-feature-x)",
  ]);
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("destroy: --remove-worktree reports a surviving directory instead of claiming success", async () => {
  gitTopLevel = "/repo/main/.wave/worktrees/feature-x";
  gitBranch = "feature-x";
  // What the daemon reports when the directory could not be deleted (still
  // locked, gone read-only, …): the branch is kept on purpose, and the CLI's
  // job is to say so rather than print "Removed worktree" over the leftovers.
  vi.mocked(removeWorktree).mockResolvedValueOnce(false);
  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonDestroyCommand(socketPath, "test-session-id", {
      removeWorktree: true,
    }),
  ).rejects.toThrow("exit(0)");
  // The session is gone, so the command succeeded — but no removal is claimed.
  expect(stdoutLines()).toEqual(["Destroyed session: test-session-id"]);
  expect(stderrText()).toContain(
    "Worktree directory survived at /repo/main/.wave/worktrees/feature-x",
  );
  expect(stderrText()).toContain("kept branch worktree-feature-x");
  // The two commands that actually finish the job, for a human to paste.
  expect(stderrText()).toContain("rm -rf /repo/main/.wave/worktrees/feature-x");
  expect(stderrText()).toContain(
    "git -C /repo/main branch -D worktree-feature-x",
  );
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("destroy: --remove-worktree deletes the branch the worktree was created on, not the one checked out inside it", async () => {
  gitTopLevel = "/repo/main/.wave/worktrees/feature-x";
  // The agent ran `git checkout main` inside the worktree. `git branch
  // --show-current` would answer `main` here; deleting that would destroy the
  // user's own branch (and any commits only it reaches) while leaving
  // `worktree-feature-x` behind as the orphan.
  gitBranch = "main";
  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonDestroyCommand(socketPath, "test-session-id", {
      removeWorktree: true,
    }),
  ).rejects.toThrow("exit(0)");
  expect(vi.mocked(removeWorktree)).toHaveBeenCalledWith(
    expect.objectContaining({ branch: "worktree-feature-x" }),
  );
  expect(vi.mocked(removeWorktree)).not.toHaveBeenCalledWith(
    expect.objectContaining({ branch: "main" }),
  );
  expect(stdoutLines()[1]).toBe(
    "Removed worktree: /repo/main/.wave/worktrees/feature-x (branch: worktree-feature-x)",
  );
});

test("destroy: --remove-worktree anchors on the recorded creation workdir, not the session's drifted live workdir", async () => {
  // The session's bash `cd` moved it out of its worktree into the main repo
  // root (e.g. to run `git pull`), so agent.workingDirectory has drifted to
  // /repo/main. Removal must still resolve the worktree the session was
  // CREATED in — getSessionInfo reports the recorded workdir, so git lookups
  // run against the worktree path, not the main repo root (which would be
  // refused as the main working tree).
  gitTopLevel = "/repo/main/.wave/worktrees/feature-x";
  gitBranch = "feature-x";
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({ currentWorkdir: "/repo/main" }),
  );
  const client = connectClient(socketPath);
  await client.send({
    id: 1,
    method: "initialize",
    params: { workdir: "/repo/main/.wave/worktrees/feature-x" },
  });
  client.close();

  await expect(
    daemonDestroyCommand(socketPath, "test-session-id", {
      removeWorktree: true,
    }),
  ).rejects.toThrow("exit(0)");
  // git lookups ran against the RECORDED worktree path — not the drifted /repo/main.
  expect(execFile).toHaveBeenCalledWith(
    "git",
    ["rev-parse", "--show-toplevel"],
    { cwd: "/repo/main/.wave/worktrees/feature-x", windowsHide: true },
    expect.any(Function),
  );
  expect(vi.mocked(removeWorktree)).toHaveBeenCalledWith(
    expect.objectContaining({
      path: "/repo/main/.wave/worktrees/feature-x",
      branch: "worktree-feature-x",
      repoRoot: "/repo/main",
    }),
  );
  expect(stdoutLines()).toEqual([
    "Destroyed session: test-session-id",
    "Removed worktree: /repo/main/.wave/worktrees/feature-x (branch: worktree-feature-x)",
  ]);
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("destroy: --remove-worktree deletes no branch it cannot name", async () => {
  // A hand-made worktree outside `.wave/worktrees`: there is no path layout to
  // recover `worktree-<name>` from, so removal deletes the directory and keeps
  // every branch — never `git branch --show-current`, which would name the one
  // the agent left checked out.
  gitTopLevel = "/repo/main/linked/feature-x";
  gitBranch = "someone-elses-branch";
  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonDestroyCommand(socketPath, "test-session-id", {
      removeWorktree: true,
    }),
  ).rejects.toThrow("exit(0)");
  expect(vi.mocked(removeWorktree)).toHaveBeenCalledWith(
    expect.objectContaining({ branch: "" }),
  );
  expect(vi.mocked(removeWorktree)).not.toHaveBeenCalledWith(
    expect.objectContaining({ branch: "someone-elses-branch" }),
  );
  expect(stdoutLines()[1]).toBe(
    "Removed worktree: /repo/main/linked/feature-x (branch: none deleted)",
  );
});

test("destroy: --remove-worktree reports a removal error without failing the destroy", async () => {
  gitTopLevel = "/repo/main/.wave/worktrees/feature-x";
  gitBranch = "feature-x";
  // The daemon refuses the path after the session is already gone (a symlinked
  // worktree, say). The destroy itself succeeded, so exit 1 would tell the
  // caller to retry something that can never resolve again.
  vi.mocked(validateWorktreeRemovalPath).mockImplementationOnce(() => {
    throw new Error(
      "Refusing to remove worktree outside repo root: /repo/main/.wave/worktrees/feature-x",
    );
  });
  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonDestroyCommand(socketPath, "test-session-id", {
      removeWorktree: true,
    }),
  ).rejects.toThrow("exit(0)");
  expect(stdoutLines()).toEqual(["Destroyed session: test-session-id"]);
  expect(stderrText()).toContain(
    "Worktree removal failed: Refusing to remove worktree outside repo root",
  );
  // …and the manual way out, since nothing else will clean it up.
  expect(stderrText()).toContain(
    "Worktree directory survived at /repo/main/.wave/worktrees/feature-x",
  );
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("destroy: --remove-worktree refuses to remove the main working tree", async () => {
  // rev-parse resolves to the main repo root itself (a plain session).
  gitTopLevel = "/repo/main";
  gitBranch = "main";
  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonDestroyCommand(socketPath, "test-session-id", {
      removeWorktree: true,
    }),
  ).rejects.toThrow("exit(1)");
  expect(stderrText()).toContain(
    "wave daemon destroy failed: Refusing to remove the main working tree: /repo/main (not a linked worktree)",
  );
  expect(vi.mocked(removeWorktree)).not.toHaveBeenCalled();
  expect(exitSpy).toHaveBeenCalledWith(1);

  // The session is still hosted — nothing was removed or destroyed.
  const b = connectClient(socketPath);
  const msgs = await b.send({
    id: 9,
    method: "listDaemonSessions",
    params: {},
  });
  const result = msgs[0] as { result: { sessions: unknown[] } };
  expect(result.result.sessions).toHaveLength(1);
  b.close();
});

test("destroy: --remove-worktree forwards hookBased when the repo uses a WorktreeCreate hook", async () => {
  gitTopLevel = "/repo/main/.wave/worktrees/feature-x";
  gitBranch = "feature-x";
  vi.mocked(hasWorktreeCreateHook).mockReturnValue(true);
  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonDestroyCommand(socketPath, "test-session-id", {
      removeWorktree: true,
    }),
  ).rejects.toThrow("exit(0)");
  expect(vi.mocked(removeWorktree)).toHaveBeenCalledWith(
    expect.objectContaining({ hookBased: true }),
  );
  expect(stdoutLines()).toContain(
    "Removed worktree: /repo/main/.wave/worktrees/feature-x (branch: worktree-feature-x)",
  );
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("destroy: --remove-worktree on a non-git working directory fails with a clear message", async () => {
  gitLookupError = new Error(
    "fatal: not a git repository (or any of the parent directories): .git",
  );
  const client = connectClient(socketPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();

  await expect(
    daemonDestroyCommand(socketPath, "test-session-id", {
      removeWorktree: true,
    }),
  ).rejects.toThrow("exit(1)");
  expect(stderrText()).toContain(
    "wave daemon destroy failed: Cannot remove worktree: /test/workdir is not inside a git repository",
  );
  expect(vi.mocked(removeWorktree)).not.toHaveBeenCalled();
  expect(exitSpy).toHaveBeenCalledWith(1);
});

// ── stop / restart ──────────────────────────────────────────────

test("stop: gracefully stops a running daemon and exits 0 without auto-starting", async () => {
  // beforeEach started a real daemon at socketPath (no sessions).
  await expect(daemonStopCommand(socketPath)).rejects.toThrow("exit(0)");
  expect(stdoutLines()).toEqual(["Daemon stopped"]);
  expect(exitSpy).toHaveBeenCalledWith(0);
  // stop must not (re)start a daemon — the socket is simply gone.
  expect(spawn).not.toHaveBeenCalled();
  await expect(
    new Promise<void>((resolve, reject) => {
      const socket = net.connect(socketPath);
      socket.once("connect", resolve);
      socket.once("error", reject);
    }),
  ).rejects.toBeDefined();
});

test("stop: daemon not running is an idempotent success (never starts one)", async () => {
  const missing = daemonTestSocketPath("stop-missing");
  await expect(daemonStopCommand(missing)).rejects.toThrow("exit(0)");
  expect(stdoutLines()).toEqual(["Daemon is not running"]);
  expect(exitSpy).toHaveBeenCalledWith(0);
  expect(spawn).not.toHaveBeenCalled();
});

test("restart: gracefully stops the running daemon and starts a fresh one", async () => {
  autoStartSocket = socketPath;
  daemonStartTimeout.ms = 2_000;
  await expect(daemonRestartCommand(socketPath)).rejects.toThrow("exit(0)");
  expect(stdoutLines()).toEqual(["Daemon restarted"]);
  expect(exitSpy).toHaveBeenCalledWith(0);
  // A fresh detached daemon was spawned at the same socket.
  expect(spawn).toHaveBeenCalledWith(
    process.execPath,
    [process.argv[1], "--daemon", socketPath],
    expect.objectContaining({ detached: true }),
  );
  // The fresh daemon is up with an empty registry (old in-memory sessions are
  // gone with the stopped process).
  await vi.waitFor(() => expect(autoStartServer).toBeDefined());
  const client = connectClient(socketPath);
  const msgs = await client.send({
    id: 9,
    method: "listDaemonSessions",
    params: {},
  });
  const result = msgs[0] as { result: { sessions: unknown[] } };
  expect(result.result.sessions).toEqual([]);
  client.close();
});

test("restart: starts a fresh daemon when none is running", async () => {
  const missing = daemonTestSocketPath("restart-missing");
  autoStartSocket = missing;
  daemonStartTimeout.ms = 2_000;
  await expect(daemonRestartCommand(missing)).rejects.toThrow("exit(0)");
  expect(spawn).toHaveBeenCalledWith(
    process.execPath,
    [process.argv[1], "--daemon", missing],
    expect.objectContaining({ detached: true }),
  );
  expect(stdoutLines()).toEqual(["Daemon started"]);
  expect(exitSpy).toHaveBeenCalledWith(0);
});

// ── restart keeps the remote-control switch (spec: 场景 7) ──────

test("restart: an online machine is online again afterwards, without the page banner", async () => {
  hubRemoteSink.state = "online";
  autoStartSocket = socketPath;
  autoStartRemoteSink = createFakeRemoteSink({
    state: "off",
    afterConnect: { state: "online" },
  });
  storedRemoteControlName = "my-laptop";
  daemonStartTimeout.ms = 2_000;

  await expect(daemonRestartCommand(socketPath)).rejects.toThrow("exit(0)");

  // One short confirmation line, and nothing that looks like `remote-control
  // on`'s answer: no page address, no QR code.
  expect(stdoutLines()).toEqual([
    "Daemon restarted",
    "Remote control restored (online)",
  ]);
  expect(autoStartRemoteSink.connects).toBe(1);
  // The fresh daemon has no name of its own, so the dial carries the stored
  // label — otherwise the phone's row loses it on every restart.
  expect(autoStartRemoteSink.names).toEqual(["my-laptop"]);
  expect(exitSpy).toHaveBeenCalledWith(0);
});

test("restart: a machine that was off stays off", async () => {
  hubRemoteSink.state = "off";
  autoStartSocket = socketPath;
  autoStartRemoteSink = createFakeRemoteSink({ state: "off" });
  daemonStartTimeout.ms = 2_000;

  await expect(daemonRestartCommand(socketPath)).rejects.toThrow("exit(0)");

  expect(stdoutLines()).toEqual(["Daemon restarted"]);
  // The fresh daemon HAS remote control available — the only reason it was not
  // dialed is that nobody had turned it on before the restart.
  expect(autoStartRemoteSink.connects).toBe(0);
});

test("restart: a machine whose remote control was in error stays off", async () => {
  hubRemoteSink.state = "error";
  hubRemoteSink.message = "host token revoked";
  autoStartSocket = socketPath;
  autoStartRemoteSink = createFakeRemoteSink({
    state: "off",
    afterConnect: { state: "online" },
  });
  daemonStartTimeout.ms = 2_000;

  await expect(daemonRestartCommand(socketPath)).rejects.toThrow("exit(0)");

  // `error` is usually a revoked / expired host token (90-day, revocable): a
  // restart keeps the state, it does not retry a broken dial on the user's
  // behalf — so nothing is dialed and nothing is printed about it.
  expect(autoStartRemoteSink.connects).toBe(0);
  expect(stdoutLines()).toEqual(["Daemon restarted"]);
  expect(stderrText()).not.toContain("Remote control");
});

test("restart: a failed restore warns on stderr and still exits 0", async () => {
  hubRemoteSink.state = "online";
  autoStartSocket = socketPath;
  autoStartRemoteSink = createFakeRemoteSink({
    state: "off",
    afterConnect: {
      state: "error",
      message: "the relay refused this machine",
    },
  });
  daemonStartTimeout.ms = 2_000;

  await expect(daemonRestartCommand(socketPath)).rejects.toThrow("exit(0)");

  // The restart itself succeeded: stdout says so and the exit code stays 0.
  expect(stdoutLines()).toEqual(["Daemon restarted"]);
  expect(exitSpy).toHaveBeenCalledWith(0);
  const warning = stderrText();
  expect(warning).toContain("the relay refused this machine");
  // ... and the user is told the command that fixes it by hand.
  expect(warning).toContain("wave remote-control on");
});

test("restart: a machine with no daemon running never turns remote control on", async () => {
  const missing = daemonTestSocketPath("restart-rc-off");
  autoStartSocket = missing;
  autoStartRemoteSink = createFakeRemoteSink({ state: "off" });
  daemonStartTimeout.ms = 2_000;

  await expect(daemonRestartCommand(missing)).rejects.toThrow("exit(0)");

  // Nothing was there to sample, so nothing may be restored — the on-demand
  // start must never become an auto-start.
  expect(autoStartRemoteSink.connects).toBe(0);
  expect(stdoutLines()).toEqual(["Daemon started"]);
});

test("on-demand start: a subcommand that finds no daemon does not turn remote control on", async () => {
  const missing = daemonTestSocketPath("ondemand-rc-off");
  autoStartSocket = missing;
  autoStartRemoteSink = createFakeRemoteSink({ state: "off" });
  daemonStartTimeout.ms = 2_000;

  await expect(daemonListCommand(missing)).rejects.toThrow("exit(0)");

  expect(autoStartRemoteSink.connects).toBe(0);
  expect(stdoutLines()).toEqual(["No sessions"]);
});

test("restart: a dial still in flight warns without telling the user to re-dial", async () => {
  hubRemoteSink.state = "online";
  autoStartSocket = socketPath;
  // Never settles: the fresh daemon is still dialing when the budget runs out.
  autoStartRemoteSink = createFakeRemoteSink({ state: "off" });
  daemonStartTimeout.ms = 2_000;
  remoteRestorePolicy.attemptTimeoutMs = 200;
  remoteRestorePolicy.pollIntervalMs = 50;

  await expect(daemonRestartCommand(socketPath)).rejects.toThrow("exit(0)");

  expect(exitSpy).toHaveBeenCalledWith(0);
  const warning = stderrText();
  // The service keeps retrying inside its own window, so a second manual dial
  // would throw away a link that may be about to come up — point at `status`.
  expect(warning).toContain("still connecting");
  expect(warning).toContain("wave remote-control status");
  expect(warning).not.toContain("wave remote-control on");
  // One dial, not a retry loop: the budget is a single wait, ~4s in production.
  expect(autoStartRemoteSink.connects).toBe(1);
});

// ── session names: 按名字寻址会话 ──────────────────────────────
//
// A sessionId cannot be dictated, remembered, or typed from memory, so every
// subcommand also accepts a session's **name** (its `customTitle`) and a unique
// id prefix. The resolution rules themselves are pinned in ./sessionRef.test.ts;
// what follows is the part only the commands can show: that each `case` in the
// dispatch actually resolves, and that an ambiguous reference never picks one.

const ID_A = "c530abcd-1111-4111-8111-aaaaaaaaaaaa";
const ID_B = "c530ffff-2222-4222-8222-bbbbbbbbbbbb";
const ID_C = "7e112233-3333-4333-8333-cccccccccccc";

/** A session on the on-disk index (what a daemon restart leaves behind). */
function diskSession(fields: {
  id: string;
  customTitle?: string;
  sessionType?: "main" | "subagent";
  workdir?: string;
}) {
  return {
    id: fields.id,
    sessionType: fields.sessionType ?? "main",
    workdir: fields.workdir ?? "/repo/c",
    customTitle: fields.customTitle,
  };
}

function mockDiskSessions(
  sessions: Array<ReturnType<typeof diskSession>>,
): void {
  vi.mocked(listAllSessions).mockResolvedValue(
    sessions as unknown as Awaited<ReturnType<typeof listAllSessions>>,
  );
}

/**
 * Host sessions in this daemon with the ids/names a test wants. `initialize`
 * registers a session under its *agent's* sessionId, so handing out prepared
 * mocks in order is the only way to give two sessions in one daemon distinct
 * ids.
 *
 * An attach to an unknown reference still mints a junk fresh session (that is
 * the protocol's behaviour, cleaned up by the command), so the mock keeps
 * answering after the prepared agents run out — with an agent whose
 * `restoreSession` fails the way the real one does for a session that is on
 * neither disk nor in memory.
 */
async function hostSessions(
  ...sessions: Array<{
    sessionId: string;
    name?: string;
    workdir?: string;
    overrides?: Record<string, unknown>;
  }>
): Promise<Array<ReturnType<typeof createMockAgent>>> {
  const agents = sessions.map((session) => {
    const agent = createMockAgent({
      sessionId: session.sessionId,
      ...(session.workdir ? { currentWorkdir: session.workdir } : {}),
      ...(session.name ? { customTitle: session.name } : {}),
      ...session.overrides,
    });
    return agent;
  });
  let next = 0;
  vi.mocked(Agent.create).mockImplementation(async () => {
    const prepared = agents[next];
    next += 1;
    return (
      prepared ??
      createMockAgent({
        sessionId: "junk-attach",
        restoreSession: vi
          .fn()
          .mockRejectedValue(new Error("Session not found: junk-attach")),
      })
    );
  });
  const client = connectClient(socketPath);
  for (let i = 0; i < sessions.length; i++) {
    await client.send({ id: i + 1, method: "initialize", params: {} });
  }
  client.close();
  return agents;
}

test("create --name: the name is printed, recorded on the session, and listed", async () => {
  const agent = createMockAgent({ sessionId: ID_A });
  vi.mocked(Agent.create).mockResolvedValue(agent);

  expect(
    await stdoutOf(() => daemonCreateCommand(socketPath, { name: "fix-1275" })),
  ).toEqual([ID_A, "Name: fix-1275"]);

  // The name is the session's existing title, written through the same RPC the
  // desktop sidebar uses — that is what makes it visible to every host.
  expect(agent.renameSession).toHaveBeenCalledWith("fix-1275");
  const listed = await stdoutOf(() => daemonListCommand(socketPath));
  expect(listed[0]).toContain("Name");
  expect(listed[1]).toContain("fix-1275");
});

test("create: no --name gets <dir>-<n>, and the next one does not reuse it", async () => {
  const queue = [
    createMockAgent({ sessionId: ID_A }),
    createMockAgent({ sessionId: ID_B }),
  ];
  vi.mocked(Agent.create).mockImplementation(async () => queue.shift()!);

  // The default name must be unambiguous on its own: the user never sees it
  // being chosen, so a warning would arrive too late to act on.
  expect(await stdoutOf(() => daemonCreateCommand(socketPath))).toEqual([
    ID_A,
    "Name: workdir-1",
  ]);
  expect(await stdoutOf(() => daemonCreateCommand(socketPath))).toEqual([
    ID_B,
    "Name: workdir-2",
  ]);
});

test("create: a --name another session already has is warned about, not refused", async () => {
  const queue = [
    createMockAgent({ sessionId: ID_A }),
    createMockAgent({ sessionId: ID_B }),
  ];
  vi.mocked(Agent.create).mockImplementation(async () => queue.shift()!);

  await stdoutOf(() => daemonCreateCommand(socketPath, { name: "t1" }));
  expect(stderrText()).not.toContain("already named");

  await stdoutOf(() => daemonCreateCommand(socketPath, { name: "t1" }));
  expect(stderrText()).toContain(
    'Warning: another session is already named "t1"',
  );
  // Both exist: a title may repeat, addressing by it is what reports ambiguity.
  const listed = await stdoutOf(() => daemonListCommand(socketPath));
  expect(listed.filter((line) => line.includes("t1"))).toHaveLength(2);
});

test("create: an invalid --name fails without connecting or creating", async () => {
  await expect(
    daemonCreateCommand(socketPath, { name: "a".repeat(65) }),
  ).rejects.toThrow("exit(1)");
  expect(stderrText()).toContain(
    "Invalid --name: Session name must be at most 64 characters (got 65)",
  );
  expect(vi.mocked(Agent.create)).not.toHaveBeenCalled();
});

test("send: a live session is addressed by its name", async () => {
  const [agent] = await hostSessions({ sessionId: ID_A, name: "t1" });

  await expect(daemonSendCommand(socketPath, "t1", "继续")).rejects.toThrow(
    "exit(0)",
  );
  // The confirmation reports the sessionId that was actually addressed, so the
  // name never hides which session received the message.
  expect(stdoutLines()).toEqual([`Sent message to session: ${ID_A}`]);
  expect(agent.sendMessage).toHaveBeenCalledWith("继续", undefined);
});

test("wait / status / abort / destroy: every subcommand resolves a name", async () => {
  const [agentA] = await hostSessions(
    { sessionId: ID_A, name: "t1", workdir: "/repo/a" },
    { sessionId: ID_B, name: "t2", workdir: "/repo/b" },
  );

  expect(
    await stdoutOf(() => daemonStatusCommand(socketPath, "t1", 2)),
  ).toContain(`Session: ${ID_A}`);
  expect(await stdoutOf(() => daemonWaitCommand(socketPath, "t1"))).toContain(
    "Status: idle",
  );
  expect(await stdoutOf(() => daemonAbortCommand(socketPath, "t1"))).toContain(
    "Aborted session: " + ID_A,
  );
  expect(agentA.abortMessage).toHaveBeenCalled();

  expect(await stdoutOf(() => daemonDestroyCommand(socketPath, "t2"))).toEqual([
    `Destroyed session: ${ID_B}`,
  ]);
  const listed = await stdoutOf(() => daemonListCommand(socketPath));
  expect(listed.join("\n")).toContain(ID_A);
  expect(listed.join("\n")).not.toContain(ID_B);
});

test("destroy: a unique id prefix is enough to address a session", async () => {
  await hostSessions({ sessionId: ID_A, name: "t1" }, { sessionId: ID_C });

  await expect(daemonDestroyCommand(socketPath, "c530ab")).rejects.toThrow(
    "exit(0)",
  );
  expect(logSpy).toHaveBeenCalledWith(`Destroyed session: ${ID_A}`);
});

test("send: two sessions sharing a name are reported, never guessed at", async () => {
  const [agentA, agentB] = await hostSessions(
    {
      sessionId: ID_A,
      name: "t1",
      workdir: "/repo/a",
      // The Last-message column is what tells two same-named sessions apart, so
      // each candidate answers the newest-message read (`getMessages {limit:1}`).
      overrides: {
        getMessagePage: vi.fn(() => ({
          messages: [userMsg("u1", "在改单测")],
          hasMore: false,
        })),
      },
    },
    {
      sessionId: ID_B,
      name: "t1",
      workdir: "/repo/b",
      overrides: {
        getMessagePage: vi.fn(() => ({
          messages: [userMsg("u2", "在跑集成")],
          hasMore: false,
        })),
      },
    },
  );

  await expect(daemonSendCommand(socketPath, "t1", "继续")).rejects.toThrow(
    "exit(1)",
  );
  const out = stderrText();
  expect(out).toContain(
    'Ambiguous session reference "t1": matches 2 sessions by name',
  );
  expect(out).toContain(ID_A);
  expect(out).toContain(ID_B);
  expect(out).toContain("/repo/a");
  expect(out).toContain("/repo/b");
  expect(out).toContain("在改单测");
  expect(out).toContain("在跑集成");
  // Nothing was dispatched to either one.
  expect(agentA.sendMessage).not.toHaveBeenCalled();
  expect(agentB.sendMessage).not.toHaveBeenCalled();

  // The ids keep working — that is the way out of an ambiguity.
  await expect(daemonSendCommand(socketPath, ID_B, "继续")).rejects.toThrow(
    "exit(0)",
  );
  expect(agentB.sendMessage).toHaveBeenCalledWith("继续", undefined);
  expect(agentA.sendMessage).not.toHaveBeenCalled();
});

test("destroy: a shared id prefix is ambiguous and destroys nothing", async () => {
  await hostSessions(
    { sessionId: ID_A, name: "a" },
    { sessionId: ID_B, name: "b" },
  );

  await expect(daemonDestroyCommand(socketPath, "c530")).rejects.toThrow(
    "exit(1)",
  );
  expect(stderrText()).toContain("by session-id prefix");
  const listed = await stdoutOf(() => daemonListCommand(socketPath));
  expect(listed.join("\n")).toContain(ID_A);
  expect(listed.join("\n")).toContain(ID_B);
});

test("destroy: a name only the on-disk index knows still resolves (daemon restart)", async () => {
  // After a restart the session is not hosted here any more; its name lives in
  // the transcript. Resolution reads the index rather than declaring a miss.
  mockDiskSessions([diskSession({ id: ID_C, customTitle: "old-one" })]);

  await expect(daemonDestroyCommand(socketPath, "old-one")).rejects.toThrow(
    "exit(0)",
  );
  expect(logSpy).toHaveBeenCalledWith(`Destroyed session: ${ID_C}`);
});

test("destroy: a subagent transcript is not addressable by its name", async () => {
  // Only `main` sessions are addressable: a subagent has no conversation of its
  // own to attach to, so naming it must not resolve to something destroyable.
  mockDiskSessions([
    diskSession({ id: ID_C, customTitle: "sub", sessionType: "subagent" }),
  ]);

  await expect(daemonDestroyCommand(socketPath, "sub")).rejects.toThrow(
    "exit(0)",
  );
  expect(logSpy).toHaveBeenCalledWith("Destroyed session: sub");
  expect(stderrText()).toContain(
    'No session id, id prefix or name matches "sub"',
  );
});

test("a name resolves to the live session, not to a stale on-disk row with it", async () => {
  const [agent] = await hostSessions({ sessionId: ID_A, name: "t1" });
  // Same name, different session, not hosted: the live one is the answer, and
  // it must not turn into an ambiguity.
  mockDiskSessions([diskSession({ id: ID_C, customTitle: "t1" })]);

  await expect(daemonSendCommand(socketPath, "t1", "继续")).rejects.toThrow(
    "exit(0)",
  );
  expect(stdoutLines()).toEqual([`Sent message to session: ${ID_A}`]);
  expect(agent.sendMessage).toHaveBeenCalled();
});

test("a miss names the sessions that do exist instead of guessing", async () => {
  await hostSessions(
    { sessionId: ID_A, name: "fix-1275" },
    { sessionId: ID_B, name: "mods-x" },
  );

  await expect(
    daemonDestroyCommand(socketPath, "fix-1275-typo"),
  ).rejects.toThrow("exit(0)");
  expect(stderrText()).toContain(
    'No session id, id prefix or name matches "fix-1275-typo". Known names: fix-1275, mods-x',
  );
});

test("a name-shaped miss reports the miss and the known names, not an id-format error", async () => {
  await hostSessions({ sessionId: ID_A, name: "t1" });
  // A name is not a UUID, and `initialize` resolves the restore directory before
  // it creates any agent — so a typed name (or a typo of one) fails there, with
  // the SDK's "Invalid session ID format". That must still read as the miss it
  // is, next to the names that do exist.
  vi.mocked(readSessionWorkdir).mockRejectedValue(
    new Error(
      "Failed to load session t2: Error: Invalid session ID format: t2",
    ),
  );

  await expect(daemonSendCommand(socketPath, "t2", "x")).rejects.toThrow(
    "exit(1)",
  );
  const out = stderrText();
  expect(out).toContain("Session not found or not hosted by this daemon: t2");
  expect(out).toContain("Known names: t1");
  // Nothing was registered for the failed attach: only t1 is listed.
  const listed = await stdoutOf(() => daemonListCommand(socketPath));
  expect(listed.join("\n")).toContain(ID_A);
  expect(listed).toHaveLength(2);
});

test("rename: the old name stops resolving and the new one works", async () => {
  const [agent] = await hostSessions({ sessionId: ID_A, name: "t1" });

  expect(
    await stdoutOf(() => daemonRenameCommand(socketPath, "t1", "t1-renamed")),
  ).toEqual([`Renamed session: ${ID_A} -> t1-renamed`]);
  expect(agent.renameSession).toHaveBeenCalledWith("t1-renamed");

  // The old name is gone...
  await expect(daemonSendCommand(socketPath, "t1", "x")).rejects.toThrow(
    "exit(1)",
  );
  expect(stderrText()).toContain(
    'No session id, id prefix or name matches "t1". Known names: t1-renamed',
  );
  // ...and the new one addresses the same session.
  await expect(
    daemonSendCommand(socketPath, "t1-renamed", "x"),
  ).rejects.toThrow("exit(0)");
  expect(stdoutLines()).toEqual([
    `Renamed session: ${ID_A} -> t1-renamed`,
    `Sent message to session: ${ID_A}`,
  ]);
});

test("rename: renaming onto a taken name warns, and the name is then ambiguous", async () => {
  await hostSessions(
    { sessionId: ID_A, name: "a" },
    { sessionId: ID_B, name: "b" },
  );

  await stdoutOf(() => daemonRenameCommand(socketPath, "a", "b"));
  expect(stderrText()).toContain(
    'Warning: another session is already named "b"',
  );

  await expect(daemonSendCommand(socketPath, "b", "x")).rejects.toThrow(
    "exit(1)",
  );
  expect(stderrText()).toContain('Ambiguous session reference "b"');
});

test("rename: renaming to its own name is a no-op without a warning", async () => {
  await hostSessions({ sessionId: ID_A, name: "t1" });

  await stdoutOf(() => daemonRenameCommand(socketPath, "t1", "t1"));
  expect(stderrText()).not.toContain("already named");
});

test("rename: an invalid name fails before touching the daemon", async () => {
  await expect(daemonRenameCommand(socketPath, "t1", "  ")).rejects.toThrow(
    "exit(1)",
  );
  expect(stderrText()).toContain(
    "Invalid session name: Session name must not be empty or blank",
  );
});

test("rename: an unknown reference fails with the names that do exist", async () => {
  await hostSessions({ sessionId: ID_A, name: "t1" });

  await expect(daemonRenameCommand(socketPath, "ghost", "x")).rejects.toThrow(
    "exit(1)",
  );
  expect(stderrText()).toContain(
    "Session not found or not hosted by this daemon: ghost",
  );
  expect(stderrText()).toContain("Known names: t1");
});

test("list: the Name column shows the name, and '-' for a session never named", async () => {
  await hostSessions(
    { sessionId: ID_A, name: "t1", workdir: "/repo/a" },
    { sessionId: ID_C, workdir: "/repo/c" },
  );

  const out = await stdoutOf(() => daemonListCommand(socketPath));
  expect(out[0].split(/\s{2,}/)).toEqual([
    "Session",
    "Name",
    "Status",
    "Messages",
    "Working directory",
  ]);
  const named = out.find((line) => line.includes(ID_A))!;
  const unnamed = out.find((line) => line.includes(ID_C))!;
  expect(named.split(/\s{2,}/)).toEqual([ID_A, "t1", "idle", "0", "/repo/a"]);
  // `-` (not a synthesized name): an unnamed session is addressable by id or id
  // prefix only, and the column must not suggest otherwise.
  expect(unnamed.split(/\s{2,}/)).toEqual([ID_C, "-", "idle", "0", "/repo/c"]);
});
