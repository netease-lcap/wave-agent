import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { BrowserWindow, MessageBoxOptions } from "electron";
import * as os from "os";
import * as path from "path";
import { createHash } from "crypto";
import { BASH_TOOL_NAME, MESSAGE_PAGE_SIZE } from "wave-agent-sdk/constants";
import { fixtures, type HostToWebviewMessage } from "wave-webview-fixtures";
import { DevServerManager } from "../src/main/devServers/manager";

// ---------------------------------------------------------------------------
// fs mock — ConfigStore persistence + desktopHost's tmpdir/artifact helpers
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({
  files: new Map<string, string | Buffer>(),
  existingPaths: new Set<string>(),
  // Paths that exist but are directories (file panel local reads).
  dirPaths: new Set<string>(),
  // fs.watchFile / unwatchFile calls — the dev-server config hot-reload poller.
  // The fs mock had neither, so the desktopHost suite could not reach any code
  // path that loads launch.json before this was added.
  watchFileCalls: [] as string[],
  unwatchFileCalls: [] as string[],
  // realpath overrides: a path that is a symlink to somewhere else (the file
  // panel's workdir containment check resolves both ends).
  realpaths: new Map<string, string>(),
  // When set, fs.promises.writeFile rejects — the file panel's save failure path.
  writeFileError: null as Error | null,
  // When set, fs.writeFileSync throws — the artifact upload's per-file failure
  // path (local uploads write the bytes with the sync API).
  writeFileSyncError: null as Error | null,
  agentInstances: [] as Array<Record<string, unknown>>,
  // `sessionId` is the JSON-RPC envelope's third argument (absent when the host
  // sent no session) — recorded so tests can pin which session an RPC targeted.
  clientRequests: [] as Array<{
    method: string;
    params: unknown;
    sessionId?: string;
  }>,
  // searchFiles 的回包（`@` 下拉）。默认空列表；测试要文件与子代理条目排序
  // 时才给值。
  searchFilesResult: null as null | { files: Array<Record<string, string>> },
  // 创作集 RPC 回包（`artifact*`）：键是方法名，值是 CLI 侧那份 `{ok,...}`
  // 信封。没登记的按「未打桩」失败返回。
  artifactResponses: new Map<string, unknown>(),
  authUrlHandler: null as ((params: unknown) => void) | null,
  // Every `router.registerGlobal` handler, by method name — CLI-side notifications
  // that carry no sessionId (`startupStage`) are delivered through it.
  globalHandlers: {} as Record<string, ((params: unknown) => void) | undefined>,
  // Shared RPC implementation for the local StdioClient mock and the remote
  // daemon client returned by the connectRemoteDaemon mock — both must answer
  // the same utility methods so auth/worktree/git flows work on every host.
  handleClientRequest: (method: string, params?: unknown) => {
    switch (method) {
      case "listSessions": {
        const workdir =
          (params as { workdir?: string } | undefined)?.workdir ?? "";
        return { sessions: h.dirSessions.get(workdir) ?? [] };
      }
      // /resume picker: every project on this host's disk (CLI-created sessions
      // included), unlike the per-workdir listSessions above.
      case "listAllSessions":
        return { sessions: h.allSessions };
      case "getAuthStatus":
        return {
          isAuthenticated: h.authStatusResults.shift() ?? false,
          serverUrl: h.authServerUrl,
        };
      case "getPromptHistory":
      case "searchPromptHistory":
        return { history: [] };
      case "searchFiles":
        return h.searchFilesResult ?? { files: [] };
      case "writeArtifactFile": {
        // Remote daemon writes to ITS artifacts dir and returns a remote path.
        const name = (params as { name?: string } | undefined)?.name ?? "file";
        return { path: `/remote/tmp/wave-artifacts/${name}` };
      }
      case "listPlugins":
        return { plugins: [] };
      case "listMarketplaces":
        return { marketplaces: [] };
      // addMarketplace 回带市场清单里的名字（非用户输入）→ 成功 toast 取它。
      case "addMarketplace":
        return { name: "team-plugins" };
      case "listGitBranches": {
        if (!h.branchesResult) throw new Error("not a git repository");
        return h.branchesResult;
      }
      case "listDirectories": {
        const dir = (params as { dir?: string } | undefined)?.dir ?? "";
        const queued = h.dirListResults.shift();
        if (queued instanceof Error) throw queued;
        if (queued) return queued;
        if (h.dirListGate) {
          return new Promise<{ resolvedPath: string; dirs: string[] }>(
            (resolve) => {
              h.dirListRelease = resolve;
            },
          );
        }
        return { resolvedPath: dir, dirs: [] };
      }
      // File panel tree: one level per call (spec desktop-file-panel.md
      // 「文件面板工作区目录树」); results are queued so a test can also queue
      // an Error to exercise the retryable-failure reply.
      case "listDirectoryEntries": {
        const dir = (params as { dir?: string } | undefined)?.dir ?? "";
        const queued = h.dirEntriesResults.shift();
        if (queued instanceof Error) throw queued;
        return queued ?? { resolvedPath: dir, entries: [], total: 0 };
      }
      // Diff-panel query: answered by the CLI on the host that owns the repo,
      // so the desktop never runs git (or ssh) for it.
      case "getWorkspaceDiff": {
        if (h.workspaceDiffError) throw h.workspaceDiffError;
        return h.workspaceDiffResult;
      }
      case "createWorktree": {
        if (h.worktreeError) throw h.worktreeError;
        if (!h.worktreeResult) throw new Error("createWorktree not stubbed");
        return h.worktreeResult;
      }
      case "removeWorktree":
        if (h.removeWorktreeError) throw h.removeWorktreeError;
        if (h.removeWorktreeGate)
          return h.removeWorktreeGate.then(() => ({
            removed: !h.removeWorktreeSurvived,
          }));
        return { removed: !h.removeWorktreeSurvived };
      case "getWorktreeChanges":
        if (h.worktreeChangesError) throw h.worktreeChangesError;
        return h.worktreeChangesResult;
      case "listPendingPermissions":
        return { requests: h.pendingPermissionRequests };
      // 创作集：宿主只转发，CLI 进程里那份 `{ ok, data | error }` 信封原样回。
      case "artifactGalleryList":
      case "artifactShareView":
      case "artifactShareSave":
      case "artifactDelete":
      case "artifactMembersSearch":
        return (
          h.artifactResponses.get(method) ?? {
            ok: false,
            error: `${method} not stubbed`,
          }
        );
      // 机器侧最近目录（spec core/recent-workdirs.md）。默认 `{}` 就是旧版机器的
      // 观感：方法不存在，桌面端保留本地缓存那份而不是清空列表。
      case "getRecentWorkdirs":
        return h.machineRecentWorkdirs ? { dirs: h.machineRecentWorkdirs } : {};
      case "rememberRecentWorkdir":
        return null;
      case "forgetRecentWorkdir":
        if (h.forgetRecentWorkdirError) throw h.forgetRecentWorkdirError;
        return null;
      // 「换文件夹继续」：CLI 把转录搬进新目录并改写转录头。默认回执是成功形状
      // （没有 `ok` 字段——只有拒绝回执才带 `ok: false`）。
      case "relocateSessionTranscript":
        if (h.relocateError) throw h.relocateError;
        return (
          h.relocateResult ?? {
            relocated: true,
            copiedFiles: 1,
            from: (params as { fromWorkdir?: string } | undefined)?.fromWorkdir,
            to: (params as { toWorkdir?: string } | undefined)?.toWorkdir ?? "",
            headerUpdated: true,
          }
        );
      default:
        return {};
    }
  },
  // Sequential getAuthStatus results, consumed FIFO by the stdio mock. Empty
  // means "logged out" — pushInitialState queries once at webview-ready.
  authStatusResults: [] as boolean[],
  // 服务地址由 CLI 侧 getAuthStatus 解析（宿主只缓存/转发），故 mock 从这里出。
  authServerUrl: "",
  // Per-workdir listSessions results, keyed by directory (FR-020 session tree).
  dirSessions: new Map<string, unknown[]>(),
  // listAllSessions result (the /resume picker's cross-project disk list).
  allSessions: [] as unknown[],
  // FR-052..054: stdio git method stubs. `worktreeError` makes createWorktree
  // reject; `branchesResult: null` simulates a non-git workdir.
  worktreeResult: null as null | {
    name: string;
    path: string;
    branch: string;
    baseBranch: string;
    repoRoot: string;
    isNew: boolean;
  },
  worktreeError: null as Error | null,
  branchesResult: null as null | { branches: string[]; current: string },
  // listDirectories RPC queue (remote dir browser + remote existence probes).
  // Each entry is consumed once: an Error entry rejects the request — with the
  // bridge's「目录不存在或不可读：…」verdict it means "missing dir", anything
  // else is a transport failure; a result entry is returned verbatim. An
  // empty queue answers a generic success for the requested dir.
  dirListResults: [] as Array<{ resolvedPath: string; dirs: string[] } | Error>,
  // listDirectoryEntries RPC queue (file panel tree). Same convention as
  // dirListResults: an Error entry rejects the request (→ retryable error in
  // the tree), a result entry is returned verbatim, an empty queue answers an
  // empty listing for the requested dir.
  dirEntriesResults: [] as Array<
    | {
        resolvedPath: string;
        entries: Array<{ name: string; type: string }>;
        total: number;
      }
    | Error
  >,
  // When set, the listDirectories RPC parks until released via dirListRelease
  // (simulates a slow probe so a test can prove the optimistic switch
  // precedes it). Reset per-test like removeWorktreeGate.
  dirListGate: false as boolean,
  dirListRelease: null as
    | null
    | ((v: { resolvedPath: string; dirs: string[] }) => void),
  // getWorkspaceDiff RPC result, returned verbatim to the diff panel.
  workspaceDiffResult: null as unknown,
  // When set, the getWorkspaceDiff RPC rejects (host unreachable, daemon gone,
  // workdir not a repo) — the panel must fall back to the non-repo placeholder.
  workspaceDiffError: null as Error | null,
  // relocateSessionTranscript 的回执（换文件夹继续）。null = 成功形状的默认回执；
  // 设成 `{ ok: false, reason }` 就模拟 CLI 的预期内拒绝。
  relocateResult: null as unknown,
  // When set, the relocateSessionTranscript RPC rejects (transport failure).
  relocateError: null as Error | null,
  // When set, the removeWorktree RPC awaits this promise (simulates a slow
  // multi-second git worktree remove in the shared stdio process).
  removeWorktreeGate: null as Promise<void> | null,
  // When set, the removeWorktree RPC rejects (host unreachable, stale CLI
  // without the method, path validation refused) — the host must log why
  // instead of swallowing the worktree cleanup failure.
  removeWorktreeError: null as Error | null,
  // When true the removeWorktree RPC answers { removed: false } — git deleted
  // what it could but the directory survived (a held file, permissions).
  removeWorktreeSurvived: false as boolean,
  // getWorktreeChanges RPC (delete-confirmation loss summary). null = the CLI
  // could not inspect the worktree.
  worktreeChangesResult: null as null | { files: number; commits: number },
  worktreeChangesError: null as Error | null,
  // 机器自己的最近打开目录（`~/.wave/recent-workdirs.json`）。null = 旧版机器：
  // `getRecentWorkdirs` 回 `{}`，桌面端据此保留本地缓存那份。
  machineRecentWorkdirs: null as string[] | null,
  // `forgetRecentWorkdir` 的失败注入（远端不可达），用于验证「保留条目」。
  forgetRecentWorkdirError: null as Error | null,
  // When set, agent.initialize awaits this promise (simulates the multi-second
  // stdio startup so a real webview re-fires webviewReady while the new pane's
  // agent is still mid-spawn and not yet bound to the pane).
  initializeGate: null as Promise<void> | null,
  // When set, agent.initialize rejects — the spawn failure path (CLI 起不来)。
  initializeError: null as Error | null,
  // The `repoRoot` the CLI's initialize reply carries for the next spawned
  // agent (set when the session root is a linked git worktree). The real
  // StdioAgent takes it from the reply; the mock has no JSON-RPC, so it reads
  // it from here instead.
  sessionRepoRootReply: undefined as string | undefined,
  // The `worktree` record the CLI's initialize reply carries for the next
  // spawned agent (present when the session root is a linked git worktree).
  // The real StdioAgent takes it from the reply; the mock reads it from here.
  sessionWorktreeReply: undefined as
    | {
        path: string;
        branch?: string;
        repoRoot: string;
        hookBased?: boolean;
      }
    | undefined,
  // Multi-agent pool: each StdioAgent instance gets a unique sessionId so the
  // host's agents Map keys don't collapse (FR-031).
  agentCounter: 0,
  // onClosed handlers registered by ensureRemoteHostClient on each
  // connectRemoteDaemon client — tests fire them to simulate a disconnect.
  // `onClosed` 的回调本身不带参数（jsonRpcClient.ts），用例也只按「断了」来触发。
  closedHandlers: [] as Array<() => void>,
  // onClosed handlers registered on the local / WSL `wave --stdio` child — the
  // local one is fired to simulate a CLI crash.
  stdioClosedHandlers: [] as Array<(reason: string) => void>,
  // How many `StdioClient`s were spawned: 1 after the first connect, 2 after a
  // crash-then-access (the lazy restart path).
  stdioClientCount: 0,
  // listPendingPermissions result for the remote daemon client (SSH remote
  // background: re-surfaced pending approvals on attach).
  pendingPermissionRequests: [] as Array<{
    requestId: string;
    sessionId?: string;
    context: unknown;
  }>,
}));

vi.mock("fs", () => ({
  readFileSync: vi.fn((p: string) => {
    const data = h.files.get(p);
    if (data === undefined) {
      const err = new Error(
        `ENOENT: no such file or directory, open '${p}'`,
      ) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
    return data;
  }),
  writeFileSync: vi.fn((p: string, data: string | Buffer) => {
    if (h.writeFileSyncError) throw h.writeFileSyncError;
    h.files.set(p, data);
  }),
  renameSync: vi.fn((from: string, to: string) => {
    h.files.set(to, h.files.get(from) ?? "");
    h.files.delete(from);
  }),
  mkdirSync: vi.fn(),
  existsSync: vi.fn((p: string) => h.existingPaths.has(p)),
  watchFile: vi.fn((p: string) => {
    h.watchFileCalls.push(p);
  }),
  unwatchFile: vi.fn((p: string) => {
    h.unwatchFileCalls.push(p);
  }),
  promises: {
    mkdir: vi.fn(async () => undefined),
    writeFile: vi.fn(async (p: string, data: string | Buffer) => {
      if (h.writeFileError) throw h.writeFileError;
      h.files.set(p, data);
    }),
    readFile: vi.fn(async (p: string) => {
      const data = h.files.get(p);
      if (data === undefined) {
        const err = new Error(
          `ENOENT: no such file or directory, open '${p}'`,
        ) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      return data;
    }),
    stat: vi.fn(async (p: string) => {
      if (!h.existingPaths.has(p) && !h.files.has(p)) {
        const err = new Error(
          `ENOENT: no such file or directory, stat '${p}'`,
        ) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      return {
        isDirectory: () => h.dirPaths.has(p),
        isFile: () => !h.dirPaths.has(p),
        mode: 0o644,
      } as unknown as Awaited<ReturnType<typeof import("fs").promises.stat>>;
    }),
    // Symlink resolution for the file panel's workdir containment check. The
    // mock has no inode table, so unknown paths resolve to themselves and
    // `h.realpaths` supplies the cases where a path leads somewhere else.
    realpath: vi.fn(async (p: string) => {
      if (!h.existingPaths.has(p) && !h.files.has(p) && !h.dirPaths.has(p)) {
        const err = new Error(
          `ENOENT: no such file or directory, realpath '${p}'`,
        ) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      return h.realpaths.get(p) ?? p;
    }),
    chmod: vi.fn(async () => undefined),
    unlink: vi.fn(async (p: string) => {
      h.files.delete(p);
      h.existingPaths.delete(p);
    }),
    rename: vi.fn(async (from: string, to: string) => {
      const data = h.files.get(from);
      if (data === undefined) {
        const err = new Error(
          `ENOENT: no such file or directory, rename '${from}'`,
        ) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      h.files.set(to, data);
      h.files.delete(from);
    }),
    open: vi.fn(async (p: string) => ({
      read: vi.fn(
        async (
          buf: Buffer,
          offset: number,
          length: number,
          position: number,
        ) => {
          const data = h.files.get(p);
          if (data === undefined) return { bytesRead: 0 };
          const content = Buffer.isBuffer(data)
            ? data
            : Buffer.from(data, "utf8");
          const slice = content.subarray(position, position + length);
          slice.copy(buf, offset);
          return { bytesRead: slice.length };
        },
      ),
      close: vi.fn(async () => undefined),
    })),
  },
}));

// ---------------------------------------------------------------------------
// stdio layer mocks
// ---------------------------------------------------------------------------

vi.mock("../src/main/stdio/stdioClient", () => ({
  StdioClient: class {
    constructor() {
      h.stdioClientCount += 1;
    }
    onNotification = vi.fn();
    removeOnNotification = vi.fn();
    dispose = vi.fn();
    onClosed = vi.fn((handler: (reason: string) => void) => {
      h.stdioClosedHandlers.push(handler);
    });
    request = vi.fn(
      async (method: string, params?: unknown, sessionId?: string) => {
        h.clientRequests.push({
          method,
          params,
          ...(sessionId === undefined ? {} : { sessionId }),
        });
        return h.handleClientRequest(method, params);
      },
    );
  },
}));

vi.mock("wave-agent-sdk/host", async (importOriginal) => ({
  // Spread the real host surface — desktopHost also takes shared literals from
  // this entry; only the two RPC classes and the login-shell probe are
  // replaced.
  ...(await importOriginal<Record<string, unknown>>()),
  // The login-shell probe spawns a real shell and rewrites process.env; the
  // host awaits it before spawning the CLI, so stub it as a no-op here.
  primeProcessEnvFromLoginShell: vi.fn(async () => ({ adopted: [] })),
  NotificationRouter: class {
    attach = vi.fn();
    registerSession = vi.fn();
    unregisterSession = vi.fn();
    registerGlobal = vi.fn(
      (method: string, handler: (params: unknown) => void) => {
        h.globalHandlers[method] = handler;
        if (method === "authUrl") h.authUrlHandler = handler;
      },
    );
  },

  StdioAgent: class {
    sessionId: string | undefined;
    currentWorkdir: string | undefined;
    sessionCwd: string | undefined;
    workspaceRoot: string | undefined;
    sessionRepoRoot: string | undefined;
    sessionWorktree:
      | { path: string; branch?: string; repoRoot: string; hookBased?: boolean }
      | undefined;
    latestTotalTokens = 0;
    /**
     * CLI 侧的显示流 —— `getMessages` 的取数源。宿主对消息内容零状态（spec
     * ui/message-rendering-system.md「宿主不保留消息内容，用的时候现取」），
     * 所以这个类上**没有** `messages` 字段：谁想读消息，只能调 `getMessages()`
     * 现取，拿到的那份用完即弃。
     */
    daemonMessages: unknown[] | undefined = undefined;
    threadSummary:
      | { messageCount: number; firstUserText?: string }
      | undefined = undefined;
    tasks: unknown[] = [];
    backgroundTasks: unknown[] = [];
    queuedMessages: unknown[] = [];
    isStreaming = false;
    isCommandRunning = false;
    isCompacting = false;
    permissionMode: "default" | "plan" | undefined;
    callbacks: Record<string, (...args: never[]) => void>;

    initialize = vi.fn(async function (
      this: {
        currentWorkdir?: string;
        sessionCwd?: string;
        workspaceRoot?: string;
        sessionRepoRoot?: string;
        sessionWorktree?:
          | {
              path: string;
              branch?: string;
              repoRoot: string;
              hookBased?: boolean;
            }
          | undefined;
        sessionId?: string;
      },
      params: { workdir?: string },
    ) {
      this.currentWorkdir = params.workdir;
      this.sessionCwd = params.workdir;
      this.workspaceRoot = params.workdir;
      this.sessionRepoRoot = h.sessionRepoRootReply;
      this.sessionWorktree = h.sessionWorktreeReply;
      this.sessionId = `sess-${++h.agentCounter}`;
      if (h.initializeError) throw h.initializeError;
      if (h.initializeGate) await h.initializeGate;
    });
    destroy = vi.fn(async () => undefined);
    restoreSession = vi.fn(async function (
      this: { sessionId?: string; daemonMessages?: unknown[] },
      sessionId: string,
    ) {
      this.sessionId = sessionId;
      // Mirror the real StdioAgent: restore is a bare RPC — the daemon switches
      // to the session and holds its history daemon-side. Nothing is loaded
      // here; the host pulls it with getMessages() when it needs the list.
      this.daemonMessages = [
        {
          id: "restored-u1",
          role: "user",
          blocks: [{ type: "text", content: "历史会话的第一条消息" }],
        },
      ];
    });
    updateConfig = vi.fn(async () => undefined);
    sendMessage = vi.fn(async () => undefined);
    bang = vi.fn(async () => undefined);
    abortMessage = vi.fn(async () => undefined);
    // Mirror the real flow: the session's content is gone, then a fresh
    // sessionId fires through the sessionIdChange notification.
    clearMessages = vi.fn(async function (this: {
      daemonMessages?: unknown[];
      sessionId?: string;
      callbacks: Record<string, (id: string) => void>;
    }) {
      this.daemonMessages = [];
      const newId = `sess-${++h.agentCounter}`;
      this.sessionId = newId;
      this.callbacks.onSessionIdChange(newId);
    });
    compact = vi.fn(async () => undefined);
    rewindToMessage = vi.fn(async () => ({ inputContent: "rewound draft" }));
    askBtw = vi.fn(async () => "**Sunny** weather");
    closeBtw = vi.fn();
    // Mirrors StdioAgent.getMessages(): no argument → the whole list; with a
    // window → that page (`{ messages, hasMore }`, `anchorLost` when the
    // anchor is gone). Either way the two **state** side effects the host is
    // allowed to keep (thread summary + context usage) are refreshed. No cache
    // is written — the array is discarded.
    getMessages = vi.fn(async function (
      this: {
        daemonMessages?: unknown[];
        threadSummary:
          | { messageCount: number; firstUserText?: string }
          | undefined;
      },
      window?: { since?: string; before?: string; limit?: number },
    ) {
      const all = (this.daemonMessages ?? []) as Array<{
        id?: string;
        role?: string;
        blocks?: Array<{ type?: string; content?: string }>;
      }>;
      const firstUser = all.find((m) => m.role === "user") as
        | { blocks?: Array<{ type?: string; content?: string }> }
        | undefined;
      const firstText = firstUser?.blocks?.find(
        (b) => b.type === "text",
      )?.content;
      this.threadSummary = {
        messageCount: all.length,
        ...(firstText ? { firstUserText: firstText } : {}),
      };
      if (!window) return all;
      let slice = all;
      if (window.before !== undefined) {
        const at = all.findLastIndex((m) => m.id === window.before);
        // 锚点不在（/rewind 之类）：让页面重定位，而不是替它判「到底」。
        if (at === -1)
          return { messages: [], hasMore: false, anchorLost: true };
        slice = all.slice(0, at);
      }
      const limit = window.limit ?? slice.length;
      const messages = slice.slice(Math.max(0, slice.length - limit));
      return { messages, hasMore: slice.length > messages.length };
    });
    listRewindCheckpoints = vi.fn(async () => ({
      checkpoints: [{ id: "u1", content: "hello" }],
    }));
    /**
     * `/export` 的归档回包：三样东西**由 CLI 进程算好**（转录在它那台机器上），
     * 宿主只负责落盘打包。默认给一份最小的可读版 + 清单 + 原始字节。
     */
    exportTranscriptArchive = vi.fn(async () => ({
      markdown: "# 会话记录\n\n## 用户\n\n你好\n",
      manifestJson: '{ "messages": 1 }\n',
      jsonlBase64: Buffer.from('{"id":"m1","role":"user"}\n').toString(
        "base64",
      ),
      jsonlBytes: 27,
      jsonlTooLarge: false,
    }));
    /**
     * 插件 mod 面板的元信息旁路（spec ecosystem/plugin-mods.md）：宿主不缓存树，
     * 切会话 / webview 重建时靠这份元信息恢复 mod tab。默认空 —— 只有专门测
     * mod 恢复的用例才给它塞帧。
     */
    getModPanels = vi.fn(async () => [] as unknown[]);
    getConfiguredModels = vi.fn(async () => ({
      models: ["gpt-4", "claude"],
      currentModel: "gpt-4",
    }));
    setModel = vi.fn(async () => undefined);
    removeQueuedMessage = vi.fn(async () => undefined);
    updateQueuedMessageById = vi.fn(async () => true);
    removeQueuedMessageById = vi.fn(async () => undefined);
    setPermissionMode = vi.fn(async () => undefined);
    getPermissionMode = vi.fn(() => undefined);
    getPlanFile = vi.fn(async () => ({
      path: "/mock/plan.md",
      content: "mock plan content",
    }));
    sendPermissionResponse = vi.fn();
    getBackgroundTaskOutput = vi.fn(async () => null);
    stopBackgroundTask = vi.fn(async () => true);
    getWorkflowRuns = vi.fn(async () => []);
    getMcpServers = vi.fn(async () => []);
    connectMcpServer = vi.fn(async () => true);
    disconnectMcpServer = vi.fn(async () => true);
    // 弹窗那批命令由服务端组装：SDK 那一半 + 本入口（`surface: "desktop"`）的
    // 宿主本地命令，后者来自 packages/code 的一张表（由
    // `hostSlashCommands.test.ts` 钉住每条归属哪个入口）。这里只要几行代表性
    // 数据，够验宿主「照原样转发」即可。
    getSlashCommands = vi.fn(async () => [
      {
        id: "review",
        name: "review",
        description: "Code review",
        skillSource: "builtin",
      },
      {
        id: "remote-control",
        name: "remote-control",
        description: "远程控制（用手机接管本机会话）",
        runOnSelect: true,
      },
      {
        id: "plan",
        name: "plan",
        description: "启用规划模式或查看当前方案",
        runOnSelect: true,
      },
      {
        id: "rewind",
        name: "rewind",
        description: "回退到之前的用户消息",
        runOnSelect: true,
      },
      {
        id: "status",
        name: "status",
        description: "查看当前状态",
        runOnSelect: true,
      },
      {
        id: "btw",
        name: "btw",
        description: "旁路提问（不进入聊天记录）",
        argumentHint: "<你的问题>",
      },
    ]);
    getSkillMetadata = vi.fn(async () => [
      {
        name: "deep-research",
        description: "Deep research",
        type: "builtin",
      },
    ]);
    remoteControlStatus = vi.fn(async () => ({
      state: "online",
      url: "wss://relay.example/v1/hosts/ws/h1/client",
      pageUrl: "https://relay.example/remote/?host=h1",
    }));
    remoteControlConnect = vi.fn(async () => ({ state: "connecting" }));
    remoteControlDisconnect = vi.fn(async () => ({ state: "off" }));

    constructor(
      _client: unknown,
      _router: unknown,
      callbacks: Record<string, (...args: never[]) => void>,
    ) {
      this.callbacks = callbacks;
      h.agentInstances.push(this as unknown as Record<string, unknown>);
    }
  },
}));

vi.mock("../src/main/stdio/binaryResolver", () => ({
  resolveWaveBinary: vi.fn(async () => "/mock/wave"),
  // Second arg is the "a copy really happened" callback (progress stage); the
  // default mock is a cache hit, i.e. it never fires.
  ensureCliUpToDate: vi.fn(
    async (_targetVersion?: string, _onCopy?: () => void) => "/mock/wave",
  ),
  loadBundledCliSource: vi.fn(() => ({
    dir: "/app/root/resources/wave-cli",
    bundleSha256:
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  })),
}));

// electron-updater — the auto-update service for logged-in (serverUrl) installs.
// The on() mock records listeners so tests can fire update-available /
// update-downloaded / error to assert the host's update.status wiring.
// (the download runs from update-available with no push at all — only
// update-downloaded makes the card's 更新 button appear.)
const auListeners: Record<string, Array<(info: unknown) => void>> = {};
vi.mock("electron-updater", () => ({
  autoUpdater: {
    checkForUpdates: vi.fn(async () => null),
    downloadUpdate: vi.fn(async () => []),
    setFeedURL: vi.fn(),
    quitAndInstall: vi.fn(),
    on: vi.fn((event: string, cb: (info: unknown) => void) => {
      (auListeners[event] ??= []).push(cb);
    }),
  },
}));

// `/export` 的落盘一半：真实实现在暂存目录里写文件再 `tar`，本套用例只验宿主
// 的接线（对话框 → RPC → 打包 → 提示），所以打包器换成可断言的桩；文件名那段
// 逻辑有自己的用例（tests/exportSessionArchive.test.ts）。
const sessionArchiveMock = vi.hoisted(() => ({
  writeSessionArchive: vi.fn(
    async (
      target: string,
      _contents: {
        jsonl: Buffer | null;
        markdown: string;
        manifestJson: string;
      },
    ) => target,
  ),
  defaultSessionArchivePath: vi.fn(
    () => "/mock/home/Desktop/wave-session-20261120-120000-1a2b3c4d.tar.gz",
  ),
}));
vi.mock("../src/main/exportSessionArchive", () => sessionArchiveMock);

// PortForwardManager spawns real `ssh -N -L` processes — stub it entirely and
// assert the wiring (messages in, forwarded results out, session-scoped teardown).
vi.mock("../src/main/portForward", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/main/portForward")>();
  class MockPortForwardManager {
    acquire = vi.fn(async () => ({
      url: "http://127.0.0.1:5173/app",
      originalUrl: "http://localhost:5173/app",
    }));
    releaseSession = vi.fn();
    dispose = vi.fn();
    forwardAuthCallback = vi.fn();
    forwardMcpCallback = vi.fn(async (_host: string, url: string) => ({
      url,
      originalUrl: url,
    }));
  }
  return {
    // The ssh spawner stays stubbed (real ssh -N -L processes); the URL parser
    // is pure, so the real one keeps the routing assertions honest.
    ...actual,
    PortForwardManager: MockPortForwardManager,
  };
});

// HtmlPreviewServer opens real loopback listeners — stub it here; the class
// itself is covered by tests/htmlPreviewServer.test.ts. The shared call log
// lets the message-flow tests assert acquire/release wiring.
const htmlPreviewMock = vi.hoisted(() => ({
  acquire: vi.fn(
    async (_paneId: string, rootDir: string, servePath: string) =>
      `http://127.0.0.1:45000/${path.basename(servePath)}`,
  ),
  acquireRemote: vi.fn(
    async (
      _paneId: string,
      _host: string,
      _rootDir: string,
      servePath: string,
    ) => `http://127.0.0.1:45000/${path.posix.basename(servePath)}`,
  ),
  release: vi.fn(),
  dispose: vi.fn(),
}));
vi.mock("../src/main/htmlPreviewServer", () => {
  class MockHtmlPreviewServer {
    acquire = htmlPreviewMock.acquire;
    acquireRemote = htmlPreviewMock.acquireRemote;
    release = htmlPreviewMock.release;
    dispose = htmlPreviewMock.dispose;
  }
  return { HtmlPreviewServer: MockHtmlPreviewServer };
});

// remoteCli spawns real `ssh` processes — stub the probes, keep the exported
// constants real so file-panel truncation tests assert against true limits.
vi.mock("../src/main/remoteCli", async () => {
  const actual = await vi.importActual<typeof import("../src/main/remoteCli")>(
    "../src/main/remoteCli",
  );
  return {
    ...actual,
    resolveRemoteWaveBinary: vi.fn(async (host: string) => ({
      binaryPath: `/remote/wave-${host}`,
      runtimePath: `/remote/node-${host}`,
    })),
    ensureRemoteDaemon: vi.fn(
      async (host: string) => `/home/${host}/.wave/daemon.sock`,
    ),
    connectRemoteDaemon: vi.fn(async () => ({
      client: {
        onNotification: vi.fn(),
        onClosed: vi.fn((handler: () => void) => {
          h.closedHandlers.push(handler);
        }),
        dispose: vi.fn(),
        request: vi.fn(
          async (method: string, params?: unknown, sessionId?: string) => {
            h.clientRequests.push({
              method,
              params,
              ...(sessionId === undefined ? {} : { sessionId }),
            });
            return h.handleClientRequest(method, params);
          },
        ),
      },
      tunnel: { kill: vi.fn() },
    })),
    readRemoteFile: vi.fn(async () => ({
      type: "text",
      mime: "text/plain",
      contentBase64: Buffer.from("remote content").toString("base64"),
      truncated: false,
    })),
  };
});

// withRemoteLoginShell probes the remote login shell via a real `echo $SHELL`
// ssh round trip — stub it to keep host tests offline. Everything else in
// sshHosts (config parsing, spawn args, quoting) stays real.
vi.mock("../src/main/sshHosts", async () => {
  const actual = await vi.importActual<typeof import("../src/main/sshHosts")>(
    "../src/main/sshHosts",
  );
  return {
    ...actual,
    withRemoteLoginShell: vi.fn(
      async (_host: string, command: string) => command,
    ),
  };
});

// `wsl.exe --list` is a real process spawn — stub the probe so host tests stay
// offline and the picker list is deterministic (spec
// docs/specs/desktop/desktop-wsl.md). Everything else in wslHosts (id parsing,
// labels, UNC mapping) stays real.
const wslProbe = vi.hoisted(() => ({ distros: [] as unknown[] }));
vi.mock("../src/main/wslHosts", async () => {
  const actual = await vi.importActual<typeof import("../src/main/wslHosts")>(
    "../src/main/wslHosts",
  );
  return {
    ...actual,
    // WSL only exists on Windows; the stub keeps the picker tests identical on
    // every CI platform.
    isWslSupportedPlatform: vi.fn(() => true),
    listWslDistros: vi.fn(async () => wslProbe.distros),
  };
});

import { DesktopHost } from "../src/main/desktopHost";
import { ConfigStore } from "../src/main/configStore";
import { setSshConnections } from "../src/main/sshHosts";
import { HOST_CHANNEL } from "../src/main/channels";
import {
  app,
  shell,
  dialog,
  nativeTheme,
  powerMonitor,
  Notification,
} from "electron";
import { autoUpdater } from "electron-updater";
import {
  ensureRemoteDaemon,
  connectRemoteDaemon,
  readRemoteFile,
  REMOTE_FILE_MAX_LINES,
  REMOTE_FILE_MAX_BYTES,
  RemoteHostUnreachableError,
} from "../src/main/remoteCli";
import {
  backoffForFailure,
  IDLE_BACKOFF_MS,
  PRESENCE_POLL_MS,
} from "../src/main/sshReconnect";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const STORE_PATH = "/mock-userData/wave-desktop.json";

/**
 * `vi.mock("electron")` 把这两个换成 `tests/__mocks__/electron.ts` 里的替身，它们
 * 比 electron 的真类型多几个用例用的开关（`__setSystemDark` / `__setIdleState` /
 * `__reset`）。这里按替身自己的形状取一次类型，而不是每个调用点各写一遍。
 */
type ElectronMock = typeof import("./__mocks__/electron");
const themeMock = nativeTheme as unknown as ElectronMock["nativeTheme"];
const powerMock = powerMonitor as unknown as ElectronMock["powerMonitor"];
const notificationMock =
  Notification as unknown as ElectronMock["Notification"];
const appMock = app as unknown as ElectronMock["app"];

/** The send mock of the most recently created host (shownToasts reads it). */
let lastSend: ReturnType<typeof vi.fn> | undefined;

/** The message/action of every update toast the host pushed to the webview. */
function shownToasts(): Array<{
  message: string;
  type?: string;
  position?: string;
  actionLabel?: string;
  action?: { type: string };
}> {
  const send = lastSend;
  if (!send) return [];
  return send.mock.calls
    .filter(
      ([channel, msg]) =>
        channel === HOST_CHANNEL &&
        (msg as { command?: string }).command === "showToast",
    )
    .map(
      ([, msg]) =>
        (
          msg as {
            toast: {
              message: string;
              type?: string;
              position?: string;
              actionLabel?: string;
              action?: { type: string };
            };
          }
        ).toast,
    );
}

/**
 * 插件变更的强引导弹窗计数（`pluginChangePending`，spec plugin「插件变更提示」
 * 2026-09-23 起：桌面端改弹确认框，不再发 toast）。
 */
function pendingPluginPrompts(): number {
  const send = lastSend;
  if (!send) return 0;
  return send.mock.calls.filter(
    ([channel, msg]) =>
      channel === HOST_CHANNEL &&
      (msg as { command?: string }).command === "pluginChangePending",
  ).length;
}

/** Make one utility RPC method throw; returns a restore function for after the test. */
function failRpc(method: string, message: string): () => void {
  const orig = h.handleClientRequest;
  h.handleClientRequest = (m: string, params?: unknown) => {
    if (m === method) throw new Error(message);
    return orig(m, params);
  };
  return () => {
    h.handleClientRequest = orig;
  };
}

function createHost(winWidth = 1280, winHeight = 800) {
  const store = new ConfigStore(STORE_PATH);
  const host = new DesktopHost(store);
  createdHosts.push(host);
  const send = vi.fn();
  lastSend = send;
  // Focus state the reconnect sequence reads to decide whether somebody is at
  // the computer (spec「SSH 远程会话断线自动重连」场景 9).
  let focused = true;
  // Presence the system-notification service reads (spec desktop-notifications.md
  // story 1): visible + not minimized by default, so the default window counts as
  // "in front of the user" and nothing is posted unless a case flips a probe.
  let visible = true;
  let minimized = false;
  // Window events the host subscribes to (story 4: `focus` in setMainWindow →
  // stop the taskbar flash). `fire` replays them for a case.
  const windowListeners = new Map<string, Set<() => void>>();
  // 内容区尺寸（窗口 resize 后由 setContentSize 改，getContentSize 现读）。
  let contentWidth = winWidth;
  let contentHeight = winHeight;
  const win = {
    webContents: { send },
    isDestroyed: () => false,
    isFocused: () => focused,
    isVisible: () => visible,
    isMinimized: () => minimized,
    show: vi.fn(),
    restore: vi.fn(),
    focus: vi.fn(),
    getContentSize: () => [contentWidth, contentHeight],
    on: vi.fn((event: string, cb: () => void) => {
      const set = windowListeners.get(event) ?? new Set();
      set.add(cb);
      windowListeners.set(event, set);
    }),
    flashFrame: vi.fn(),
  } as unknown as BrowserWindow;
  host.setMainWindow(win);
  // Typed against the shared host→webview contract: an unknown command string
  // or a field access outside the command's payload is a compile error, so a
  // contract rename breaks this suite the same way it breaks the webview one.
  const sent = <C extends HostToWebviewMessage["command"]>(command: C) =>
    send.mock.calls
      .filter(
        ([channel, msg]) =>
          channel === HOST_CHANNEL &&
          (msg as { command?: string }).command === command,
      )
      .map(([, msg]) => msg as Extract<HostToWebviewMessage, { command: C }>);
  /**
   * 按命令名取消息，**不**经过共享契约的类型约束。
   *
   * 有几个命令还没进 `HostToWebviewMessage` 联合（宿主和 webview 两侧都在用，
   * 属契约缺口，见本轮报告）：`listPluginsResponse` / `listMarketplacesResponse` /
   * `compactionContentUpdate`；`desktopRebuildPrompt` 则是随「重建确认框已废止」
   * 从产品侧整体消失，这两处断言是「别再出现」的护栏。
   */
  const rawSent = (command: string) =>
    send.mock.calls
      .filter(
        ([channel, msg]) =>
          channel === HOST_CHANNEL &&
          (msg as { command?: string }).command === command,
      )
      .map(([, msg]) => msg as Record<string, unknown>);
  return {
    host,
    store,
    send,
    sent,
    rawSent,
    /** The window stand-in itself (its show / focus / flashFrame are spies). */
    win,
    /** Fire a window event the host subscribed to (`focus`, …). */
    fire: (event: string) => {
      for (const cb of [...(windowListeners.get(event) ?? [])]) cb();
    },
    /**
     * 改内容区尺寸并触发 `resize`（宿主据此重新分配可见分屏，spec
     * desktop-split-pane.md「窗口变窄时分屏让位」）。
     */
    setContentSize: (width: number, height: number) => {
      contentWidth = width;
      contentHeight = height;
      for (const cb of [...(windowListeners.get("resize") ?? [])]) cb();
    },
    setFocused: (value: boolean) => {
      focused = value;
    },
    setMinimized: (value: boolean) => {
      minimized = value;
    },
  };
}

/**
 * 本文件 `vi.mock` 工厂里那个 `StdioAgent` 的实例形状。
 *
 * 真 `StdioAgent` 上没有这些字段 —— `daemonMessages` / `threadSummary` /
 * `isStreaming` 等都是「CLI 侧状态」的测试替身，工厂类负责提供。`vi.mock` 只
 * 把模块换成真类型，拿不到工厂类的 `this`，所以在 `lastAgent()` 里一次性断言
 * 成这个形状，而不是让每个用例各自 `as` 一遍。
 */
type MockAgent = {
  sessionId: string | undefined;
  currentWorkdir: string | undefined;
  sessionCwd: string | undefined;
  workspaceRoot: string | undefined;
  sessionRepoRoot: string | undefined;
  sessionWorktree:
    | { path: string; branch?: string; repoRoot: string; hookBased?: boolean }
    | undefined;
  latestTotalTokens: number;
  daemonMessages: unknown[] | undefined;
  threadSummary: { messageCount: number; firstUserText?: string } | undefined;
  tasks: unknown[];
  backgroundTasks: unknown[];
  queuedMessages: unknown[];
  isStreaming: boolean;
  isCommandRunning: boolean;
  isCompacting: boolean;
  permissionMode: "default" | "plan" | undefined;
  callbacks: Record<string, (...args: unknown[]) => void>;
  initialize: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  restoreSession: ReturnType<typeof vi.fn>;
  updateConfig: ReturnType<typeof vi.fn>;
  sendMessage: ReturnType<typeof vi.fn>;
  bang: ReturnType<typeof vi.fn>;
  abortMessage: ReturnType<typeof vi.fn>;
  clearMessages: ReturnType<typeof vi.fn>;
  compact: ReturnType<typeof vi.fn>;
  rewindToMessage: ReturnType<typeof vi.fn>;
  askBtw: ReturnType<typeof vi.fn>;
  closeBtw: ReturnType<typeof vi.fn>;
  // 用例会直接 await 它（其余方法只查调用记录）：`vi.fn()` 的返回类型带着
  // `Constructable`，不带签名的 Mock 调不动，所以这里写明形状。
  getMessages: ReturnType<typeof vi.fn<() => Promise<unknown[]>>>;
  listRewindCheckpoints: ReturnType<typeof vi.fn>;
  getModPanels: ReturnType<typeof vi.fn>;
  getConfiguredModels: ReturnType<typeof vi.fn>;
  setModel: ReturnType<typeof vi.fn>;
  removeQueuedMessage: ReturnType<typeof vi.fn>;
  updateQueuedMessageById: ReturnType<typeof vi.fn>;
  removeQueuedMessageById: ReturnType<typeof vi.fn>;
  setPermissionMode: ReturnType<typeof vi.fn>;
  getPermissionMode: ReturnType<typeof vi.fn>;
  getPlanFile: ReturnType<typeof vi.fn>;
  sendPermissionResponse: ReturnType<typeof vi.fn>;
  getBackgroundTaskOutput: ReturnType<typeof vi.fn>;
  stopBackgroundTask: ReturnType<typeof vi.fn>;
  getWorkflowRuns: ReturnType<typeof vi.fn>;
  getMcpServers: ReturnType<typeof vi.fn>;
  connectMcpServer: ReturnType<typeof vi.fn>;
  disconnectMcpServer: ReturnType<typeof vi.fn>;
  removeMcpServer: ReturnType<typeof vi.fn>;
  getSlashCommands: ReturnType<typeof vi.fn>;
  getSkillMetadata: ReturnType<typeof vi.fn>;
  deleteSkill: ReturnType<typeof vi.fn>;
  getSubagentConfigurations: ReturnType<typeof vi.fn>;
  deleteSubagent: ReturnType<typeof vi.fn>;
  getHooksByScope: ReturnType<typeof vi.fn>;
  deleteHook: ReturnType<typeof vi.fn>;
  remoteControlStatus: ReturnType<typeof vi.fn>;
  remoteControlConnect: ReturnType<typeof vi.fn>;
  remoteControlDisconnect: ReturnType<typeof vi.fn>;
  exportTranscriptArchive: ReturnType<typeof vi.fn>;
};

function lastAgent(): MockAgent {
  const agent = h.agentInstances[h.agentInstances.length - 1];
  expect(agent).toBeDefined();
  return agent as unknown as MockAgent;
}

/** 每次 spawn 时 `initialize` 拿到的 workdir（跨所有 mock agent，按时间序）。 */
function initializedWorkdirs(): string[] {
  return h.agentInstances.flatMap((agent) => {
    const initialize = agent.initialize as ReturnType<typeof vi.fn>;
    return initialize.mock.calls.map(
      (call: unknown[]) => (call[0] as { workdir?: string }).workdir ?? "",
    );
  });
}

/** Mirror what the real StdioAgent does on sessionIdChange: set the field, then fire. */
function fireSessionId(agent: ReturnType<typeof lastAgent>, sessionId: string) {
  agent.sessionId = sessionId;
  agent.callbacks.onSessionIdChange(sessionId);
}

let seededMessageCounter = 0;
/**
 * 让 agent 成为「一条有内容的会话」——用一个真实的用户消息事件表达。
 *
 * 宿主对消息内容零状态（spec ui/message-rendering-system.md「宿主不保留消息
 * 内容，用的时候现取」）：它没有自己的数组可以塞，判据是「收到过消息事件」与
 * 会话索引，所以造数据也只能造事件（CLI 侧那份 `daemonMessages` 跟着长，重拉
 * 时才拉得到东西）。
 */
function fireUserMessage(
  agent: ReturnType<typeof lastAgent>,
  text = "你好",
): {
  id: string;
  role: string;
  blocks: Array<{ type: string; content: string }>;
} {
  const message = {
    id: `u-${++seededMessageCounter}`,
    role: "user",
    blocks: [{ type: "text", content: text }],
  };
  agent.daemonMessages = [
    ...((agent.daemonMessages as unknown[] | undefined) ?? []),
    message,
  ];
  agent.callbacks.onUserMessageAdded(message);
  return message;
}

/** Seed a live conversation: an id-change notification, then a real user turn. */
function seedConversation(
  agent: ReturnType<typeof lastAgent>,
  sessionId: string,
  text = "你好",
) {
  fireSessionId(agent, sessionId);
  fireUserMessage(agent, text);
  return agent;
}

async function readyHost(winWidth?: number, winHeight?: number) {
  const ctx = createHost(winWidth ?? 1280, winHeight ?? 800);
  // workdir is never persisted — pick it from recents like the real UI flow.
  ctx.store.addRecentWorkdir({ host: "local", path: "/work/a" });
  h.existingPaths.add("/work/a");
  await ctx.host.handleWebviewMessage({ command: "desktopReady" });
  await ctx.host.handleWebviewMessage({
    command: "desktopSelectRecentWorkdir",
    path: "/work/a",
  });
  await ctx.host.handleWebviewMessage({ command: "webviewReady" });
  return ctx;
}

let consoleSpies: Array<ReturnType<typeof vi.spyOn>> = [];
/** Hosts built by createHost, disposed after each case (reconnect timers). */
const createdHosts: DesktopHost[] = [];

beforeEach(() => {
  wslProbe.distros.length = 0;
  h.files.clear();
  h.existingPaths.clear();
  h.dirPaths.clear();
  h.watchFileCalls.length = 0;
  h.unwatchFileCalls.length = 0;
  h.realpaths.clear();
  h.writeFileError = null;
  h.writeFileSyncError = null;
  h.agentInstances.length = 0;
  h.clientRequests.length = 0;
  h.searchFilesResult = null;
  h.authStatusResults.length = 0;
  h.authServerUrl = "";
  h.authUrlHandler = null;
  h.globalHandlers = {};
  h.dirSessions.clear();
  h.allSessions = [];
  h.worktreeResult = null;
  h.worktreeError = null;
  h.branchesResult = null;
  h.dirListResults.length = 0;
  h.dirEntriesResults.length = 0;
  h.dirListGate = false;
  h.dirListRelease = null;
  h.workspaceDiffResult = null;
  h.workspaceDiffError = null;
  h.relocateResult = null;
  h.relocateError = null;
  h.removeWorktreeGate = null;
  h.removeWorktreeError = null;
  h.removeWorktreeSurvived = false;
  h.worktreeChangesResult = null;
  h.worktreeChangesError = null;
  h.machineRecentWorkdirs = null;
  h.forgetRecentWorkdirError = null;
  h.initializeGate = null;
  h.initializeError = null;
  h.sessionRepoRootReply = undefined;
  h.sessionWorktreeReply = undefined;
  h.agentCounter = 0;
  h.closedHandlers.length = 0;
  h.stdioClosedHandlers.length = 0;
  h.stdioClientCount = 0;
  h.pendingPermissionRequests = [];
  h.artifactResponses.clear();
  htmlPreviewMock.acquire.mockClear();
  htmlPreviewMock.acquireRemote.mockClear();
  htmlPreviewMock.release.mockClear();
  htmlPreviewMock.dispose.mockClear();
  // sshHosts 的连接库是模块级注册表：上一个用例装进去的条目不能漏到下一条
  // （每条用例的 DesktopHost 构造时会按自己的 store 重新装一次）。
  setSshConnections([]);
  vi.clearAllMocks();
  for (const key of Object.keys(auListeners)) delete auListeners[key];
  themeMock.__reset();
  powerMock.__reset();
  notificationMock.__reset();
  // Silence error logs from intentionally-triggered failure paths (restore
  // session tunnel down, SSO callback forward failure, update check failure…).
  consoleSpies = [vi.spyOn(console, "error"), vi.spyOn(console, "warn")].map(
    (s) => s.mockImplementation(() => {}),
  );
});

afterEach(async () => {
  // A dropped host keeps a reconnect sequence running by design; dispose every
  // host this case built so its timers cannot outlive the case and re-dial on
  // the next one's mocks.
  await Promise.all(
    createdHosts.splice(0).map((created) => created.dispose().catch(() => {})),
  );
  DesktopHost.reconnectTimeScale = 1;
  for (const s of consoleSpies) s.mockRestore();
});

// ---------------------------------------------------------------------------
// workdir lifecycle (FR-001/002/003)
// ---------------------------------------------------------------------------

describe("workdir lifecycle", () => {
  it("desktopReady always starts fresh: no workdir restored, recents still listed", async () => {
    const { host, store, sent } = createHost();
    store.addRecentWorkdir({ host: "local", path: "/work/a" });
    store.addRecentWorkdir({ host: "local", path: "/work/b" });

    await host.handleWebviewMessage({ command: "desktopReady" });

    const states = sent("desktopWorkdirState");
    expect(states).toHaveLength(1);
    expect(states[0]).toEqual({
      command: "desktopWorkdirState",
      workdir: undefined,
      host: "local",
      hosts: [],
      // The picker's option list ships with every workdir state (spec
      // docs/specs/desktop/desktop-wsl.md 场景 1); WSL entries only appear
      // after the probe lands, which never happens inside a unit test.
      hostOptions: [{ id: "local", label: "本地", kind: "local" }],
      recentWorkdirs: ["/work/b", "/work/a"],
      // 连接库条目随之一起下发（「添加主机…」的编辑弹窗要回填每个字段）。
      sshConnections: [],
    });
  });

  it("desktopReady posts an empty state when no workdir was ever chosen", async () => {
    const { host, sent } = createHost();
    await host.handleWebviewMessage({ command: "desktopReady" });

    const states = sent("desktopWorkdirState");
    expect(states[0]).toMatchObject({
      workdir: undefined,
      host: "local",
      hosts: [],
      recentWorkdirs: [],
    });
  });

  it("desktopRemoveRecentWorkdir removes the entry on the machine, then locally", async () => {
    const { host, store, sent } = createHost();
    store.addRecentWorkdir({ host: "local", path: "/work/a" });
    store.addRecentWorkdir({ host: "local", path: "/work/b" });

    await host.handleWebviewMessage({
      command: "desktopRemoveRecentWorkdir",
      path: "/work/a",
    });

    // 机器那份是真相：只删本地缓存的话，紧接着的重读会把条目带回来
    // （spec core/recent-workdirs.md 场景 6）。
    expect(h.clientRequests).toContainEqual({
      method: "forgetRecentWorkdir",
      params: { workdir: "/work/a" },
    });
    expect(store.getRecentWorkdirs()).toEqual([
      { host: "local", path: "/work/b" },
    ]);
    const states = sent("desktopWorkdirState");
    expect(states[states.length - 1]).toMatchObject({
      recentWorkdirs: ["/work/b"],
    });
  });

  it("desktopRemoveRecentWorkdir keeps the entry when the host is unreachable", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    h.existingPaths.add("/remote/repo");
    const { host, store } = await readyHost();
    await host.handleWebviewMessage({
      command: "desktopSelectRemotePath",
      host: "prod",
      path: "/remote/repo",
    });

    // 「远端主机不可达时不得删除最近目录」（desktop-remote.md）。
    h.forgetRecentWorkdirError = new RemoteHostUnreachableError(
      "prod",
      new Error("connect timeout"),
    );
    await host.handleWebviewMessage({
      command: "desktopRemoveRecentWorkdir",
      host: "prod",
      path: "/remote/repo",
    });

    expect(store.getRecentWorkdirs()).toContainEqual({
      host: "prod",
      path: "/remote/repo",
    });
    expect(
      shownToasts().some((t) => t.message.includes("最近目录已保留")),
    ).toBe(true);
  });

  it("desktopRemoveRecentWorkdir still clears the local copy on a machine without the method", async () => {
    const { host, store } = createHost();
    store.addRecentWorkdir({ host: "local", path: "/work/a" });

    // 旧版 CLI 没有 forgetRecentWorkdir：降级为只清本地那份，不报错。
    h.forgetRecentWorkdirError = new Error("Method not found");

    await host.handleWebviewMessage({
      command: "desktopRemoveRecentWorkdir",
      path: "/work/a",
    });

    expect(store.getRecentWorkdirs()).toEqual([]);
  });

  it("switching workdir destroys the empty agent it replaces instead of leaking it in the pool", async () => {
    const { host } = await readyHost();
    const replaced = lastAgent(); // the fresh empty agent bound to the pane
    h.existingPaths.add("/work/b");

    await host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: "/work/b",
    });

    expect(lastAgent()).not.toBe(replaced);
    expect(lastAgent().initialize).toHaveBeenCalledWith(
      expect.objectContaining({ workdir: "/work/b" }),
    );
    expect(replaced.destroy).toHaveBeenCalledTimes(1);
  });

  it("desktopSelectRecentWorkdir drops a stale path and keeps the current agent", async () => {
    const { host, sent, store } = await readyHost();
    const agentBefore = lastAgent();

    await host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: "/gone",
    });

    expect(store.getRecentWorkdirs()).not.toEqual(
      expect.arrayContaining([{ host: "local", path: "/gone" }]),
    );
    expect(lastAgent()).toBe(agentBefore);
    expect(
      shownToasts().some((t) => t.message.includes("已从最近列表移除")),
    ).toBe(true);
    expect(
      sent("appendMessage").filter((m) =>
        JSON.stringify(m).includes("已从最近列表移除"),
      ),
    ).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// file suggestions (@file) — workdir resolution
// ---------------------------------------------------------------------------

describe("file suggestions", () => {
  it("falls back to the most recent workdir while the auto new-session agent is still starting (fresh launch)", async () => {
    // Fresh launch: recents list a directory, so the host starts the automatic
    // 新对话 spawn at that dir (spec desktop-sessions.md「会话管理」scenario 2).
    // While that spawn is still initializing no agent is bound yet and host-side
    // this.workdir is unset — an @file request typed in that window must still
    // search the default directory instead of returning an empty list.
    const { host, store } = createHost();
    store.addRecentWorkdir({ host: "local", path: "/work/a" });
    h.existingPaths.add("/work/a");
    let releaseGate!: () => void;
    h.initializeGate = new Promise<void>((resolve) => (releaseGate = resolve));
    await host.handleWebviewMessage({ command: "desktopReady" });
    // Fire (don't await): the auto spawn holds on initializeGate mid-init. Wait
    // until the spawn has created its agent — the stdio client is ready by then
    // (spawnAgent ensures it before creating the agent) while the pane is still
    // unbound, which is exactly the transient window the fallback covers.
    void host.handleWebviewMessage({ command: "webviewReady" });
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(1);
    });
    await host.handleWebviewMessage({
      command: "requestFileSuggestions",
      filterText: "app",
      requestId: "r1",
    });

    const search = h.clientRequests.find((r) => r.method === "searchFiles");
    expect(search?.params).toMatchObject({
      workdir: "/work/a",
      query: "app",
      maxResults: 50,
    });
    // Release the gate — the pane settles on the auto new-session agent at /work/a.
    releaseGate();
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(1);
    });
    expect(lastAgent().currentWorkdir).toBe("/work/a");
  });

  it("stays anchored to the session root after bash cd drifts the working directory", async () => {
    const { host, sent } = await readyHost();
    const first = lastAgent();
    seedConversation(first, "sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    await vi.waitFor(() => {
      expect(
        (sent("desktopPanes").at(-1)!.panes as Array<{ sessionId?: string }>)[1]
          ?.sessionId,
      ).toBe("sess-2");
    });
    const panes = sent("desktopPanes").at(-1)!.panes as Array<{
      paneId: string;
    }>;

    // The agent ran `cd src` — the CLI broadcast workdirChange, drifting the
    // agent's currentWorkdir.
    first.currentWorkdir = "/work/a/src";
    first.callbacks.onWorkdirChange("/work/a/src");

    // Switching back to the drifted pane re-anchors host workdir to the
    // subdir. @file suggestions must still search the session root.
    await host.handleWebviewMessage({
      command: "desktopFocusPane",
      paneId: panes[0].paneId,
    });
    await host.handleWebviewMessage({
      command: "requestFileSuggestions",
      filterText: "app",
      requestId: "r1",
    });

    const search = h.clientRequests.find((r) => r.method === "searchFiles");
    expect(search?.params).toMatchObject({
      workdir: "/work/a",
      query: "app",
      maxResults: 50,
    });
  });

  it("merges this session's subagents ahead of the file suggestions", async () => {
    // `@` 下拉只有一个列表：子代理条目排在文件建议前面（spec
    // multi-agent/subagent.md「显式子代理调用」）。宿主只报「有哪些子代理」，
    // 名字/描述的过滤留给 webview。
    const { host, sent } = await readyHost();
    const agent = lastAgent();
    agent.getSubagentConfigurations = vi.fn(async () => [
      { name: "Explore", description: "只读探索代码库" },
    ]);
    h.searchFilesResult = { files: [{ path: "src/app.ts", type: "file" }] };

    await host.handleWebviewMessage({
      command: "requestFileSuggestions",
      filterText: "app",
      requestId: "r1",
    });

    const response = sent("fileSuggestionsResponse").at(-1) as {
      suggestions: Array<Record<string, unknown>>;
    };
    expect(response.suggestions[0]).toMatchObject({
      // `path` 是占位符——webview 靠 `agentName` 认条目，不猜 path 前缀。
      path: "agent:Explore",
      name: "Explore",
      agentName: "Explore",
      agentDescription: "只读探索代码库",
      icon: "codicon-hubot",
      isDirectory: false,
    });
    expect(response.suggestions[1]).toMatchObject({
      name: "app.ts",
      path: path.join("/work/a", "src/app.ts"),
      isDirectory: false,
    });
    expect(response.suggestions[1].agentName).toBeUndefined();
  });

  it("keeps file suggestions working when the subagent list cannot be read", async () => {
    // 候选增强不该让整条 `@` 回包失败：读不到子代理就只给文件建议。
    const { host, sent } = await readyHost();
    lastAgent().getSubagentConfigurations = vi.fn(async () => {
      throw new Error("no agent context");
    });
    h.searchFilesResult = { files: [{ path: "src/app.ts", type: "file" }] };

    await host.handleWebviewMessage({
      command: "requestFileSuggestions",
      filterText: "app",
      requestId: "r1",
    });

    const response = sent("fileSuggestionsResponse").at(-1) as {
      suggestions: Array<Record<string, unknown>>;
    };
    expect(response.suggestions).toHaveLength(1);
    expect(response.suggestions[0]).toMatchObject({ name: "app.ts" });
    expect(sent("fileSuggestionsError")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// file uploads (+ 上传文件 → uploadFilesToArtifacts)
// ---------------------------------------------------------------------------

describe("uploadFilesToArtifacts", () => {
  it("local session writes to the local artifacts dir and returns the local path", async () => {
    const { host, sent } = await readyHost();
    // NOTE: not Buffer.from('hello').buffer — that returns the shared Buffer
    // pool ArrayBuffer (multi-KB, stale bytes), not a 5-byte buffer.
    const data = new TextEncoder().encode("hello").buffer;

    await host.handleWebviewMessage({
      command: "uploadFilesToArtifacts",
      files: [{ name: "note.txt", data }],
    });

    const success = sent("uploadSuccess").at(-1) as { uploadedFiles: string[] };
    const expected = path.join(os.tmpdir(), "wave-artifacts", "note.txt");
    expect(success.uploadedFiles[0]).toBe(expected);
    // Bytes landed on the local filesystem (mock fs).
    expect(h.files.get(expected)).toEqual(Buffer.from("hello"));
    // Local uploads must not hit the remote-daemon RPC.
    expect(h.clientRequests.some((r) => r.method === "writeArtifactFile")).toBe(
      false,
    );
  });

  it("remote session routes the bytes to the remote daemon and returns the remote path", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, store, sent } = createHost();
    store.addRecentWorkdir({ host: "local", path: "/work/a" });
    store.upsertSession({
      sessionId: "sess-remote",
      title: "remote",
      host: "prod",
      workdir: "/work/a",
      cwd: "/work/a",
      createdAt: 1,
      lastActiveAt: 1,
    });
    h.existingPaths.add("/work/a");
    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: "/work/a",
    });
    await host.handleWebviewMessage({ command: "webviewReady" });
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-remote",
    });
    // The remote pane's client is established before uploads route to it.
    await vi.waitFor(() => {
      expect(vi.mocked(connectRemoteDaemon)).toHaveBeenCalledWith(
        "prod",
        expect.any(String),
      );
    });

    const data = new TextEncoder().encode("hello").buffer;
    await host.handleWebviewMessage({
      command: "uploadFilesToArtifacts",
      files: [{ name: "note.txt", data }],
    });

    // The bytes go over the tunnel to the remote daemon's writeArtifactFile.
    const write = h.clientRequests.find(
      (r) => r.method === "writeArtifactFile",
    );
    expect(write?.params).toMatchObject({
      name: "note.txt",
      contentBase64: "aGVsbG8=",
    });
    // The inserted path is the remote one the agent can read — not a local path.
    const success = sent("uploadSuccess").at(-1) as { uploadedFiles: string[] };
    expect(success.uploadedFiles[0]).toBe(
      "/remote/tmp/wave-artifacts/note.txt",
    );
    // Nothing written to the local artifacts dir.
    expect(
      h.files.has(path.join(os.tmpdir(), "wave-artifacts", "note.txt")),
    ).toBe(false);
  });

  it("echoes the originating paneId on uploadSuccess so a pane-scoped input can insert the chip", async () => {
    // Regression: the reply must carry the request's paneId — the webview's
    // MessageInput rejects uploadSuccess without a matching paneId for
    // pane-scoped ChatApp instances (the desktop app renders every chat
    // pane-scoped once a session is bound, so the chip silently never
    // appeared in conversations with messages).
    const { host, sent } = await readyHost();
    const data = new TextEncoder().encode("hello").buffer;

    await host.handleWebviewMessage({
      command: "uploadFilesToArtifacts",
      paneId: "pane-1",
      files: [{ name: "note.txt", data }],
    });

    const success = sent("uploadSuccess").at(-1) as {
      uploadedFiles: string[];
      paneId?: string;
    };
    expect(success.paneId).toBe("pane-1");
  });

  it("falls back to the focused pane when the request carries no paneId", async () => {
    // A request without paneId (e.g. the root, pre-pane instance) routes the
    // reply to the focused pane — still deliverable because the root input's
    // paneId guard only applies to pane-scoped instances.
    const { host, sent } = await readyHost();
    const data = new TextEncoder().encode("hello").buffer;

    await host.handleWebviewMessage({
      command: "uploadFilesToArtifacts",
      files: [{ name: "note.txt", data }],
    });

    const success = sent("uploadSuccess").at(-1) as {
      uploadedFiles: string[];
      paneId?: string;
    };
    expect(success.paneId).toBe("pane-1");
  });

  it("单个文件失败时：uploadError 回包照旧，另补一条窗口级 toast", async () => {
    // 回包只到发起上传的那个输入框的安全网里；用户面对的仍是「点了上传，什么
    // 都没发生」（spec 场景：附件上传失败必须可见）。
    const { host, sent } = await readyHost();
    h.writeFileSyncError = new Error("EACCES: permission denied");
    const data = new TextEncoder().encode("hello").buffer;

    await host.handleWebviewMessage({
      command: "uploadFilesToArtifacts",
      files: [{ name: "note.txt", data }],
    });

    const err = lastMessage(sent("uploadError"));
    // 契约里 `UploadErrorMessage` 只声明了「整段抛错」那一形状（`error`）；
    // 部分文件失败走的是 `errors: string[]`（desktopHost.ts 的两条发送点），
    // 共享类型还没覆盖到这个形状。见本轮报告里的契约缺口。
    expect(err).toMatchObject({
      errors: [expect.stringContaining("note.txt")],
    });

    const toast = sent("showToast").at(-1);
    expect(toast?.toast.type).toBe("error");
    expect(toast?.toast.message).toContain("部分文件上传失败");
    // 摘要够短：只带第一个失败文件，不把整段细节铺进 toast。
    expect(toast?.toast.message).toContain("note.txt");
    expect(toast?.toast.message.length).toBeLessThan(300);
  });

  it("整个上传处理抛错时也补一条 toast（安全网不能只有回包）", async () => {
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "uploadFilesToArtifacts",
      files: undefined,
    });

    expect(sent("uploadError")).toHaveLength(1);
    const toast = sent("showToast").at(-1);
    expect(toast?.toast.type).toBe("error");
    expect(toast?.toast.message).toContain("文件上传失败");
  });
});

// ---------------------------------------------------------------------------
// initial state
// ---------------------------------------------------------------------------

describe("webviewReady / setInitialState", () => {
  it("initializes the stdio client + agent and posts the full initial state", async () => {
    const { sent } = await readyHost();

    const states = sent("setInitialState");
    expect(states.length).toBeGreaterThanOrEqual(1);
    const last = states[states.length - 1];
    expect(last).toMatchObject({
      command: "setInitialState",
      messages: [],
      isStreaming: false,
      isCommandRunning: false,
      isAuthenticated: false,
      workdir: "/work/a",
    });
    // 全局配置是窗口级数据：随 pushAppLevelState 未打标签下发，不在 pane 快照里
    expect(
      sent("configurationResponse").at(-1)!.configurationData,
    ).toBeDefined();

    // Contract gates: setInitialState must always carry inputContent ('' when
    // no draft) and the pane id. These mirror the shared fixture defaults — if
    // the host stops sending them or the fixture default changes, both layers
    // go red together instead of one passing on mock-defined expectations.
    const anchors = fixtures.setInitialState();
    expect(last.inputContent).toBe(anchors.inputContent);
    expect(last.isAuthenticated).toBe(false);
    expect(last.messages).toEqual(anchors.messages);
    expect(last.tasks).toEqual(anchors.tasks);
    expect(last.backgroundTasks).toEqual(anchors.backgroundTasks);
    expect(last.workflowRuns).toEqual(anchors.workflowRuns);
    expect(last.queuedMessages).toEqual(anchors.queuedMessages);
    expect(last.pendingConfirmations).toEqual(anchors.pendingConfirmations);
    expect(last.paneId).toBeTypeOf("string");
  });

  it("declares the desktop entrypoint so telemetry can attribute the session", async () => {
    await readyHost();

    // The value travels the wire as `initialize.entrypoint` and is what the SDK
    // exports as `app.entrypoint` (spec enterprise/opentelemetry.md).
    expect(lastAgent().initialize).toHaveBeenCalledWith(
      expect.objectContaining({ entrypoint: "desktop" }),
    );
  });

  it("starts a fresh session on every launch: agent.initialize never carries restoreSessionId", async () => {
    await readyHost();

    const agent = lastAgent();
    for (const [params] of agent.initialize.mock.calls) {
      expect(params).not.toHaveProperty("restoreSessionId");
    }
    expect(agent.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ workdir: "/work/a" }),
    );
  });

  it("shows a toast instead of throwing when initialization fails", async () => {
    const { ensureCliUpToDate } = await import(
      "../src/main/stdio/binaryResolver"
    );
    vi.mocked(ensureCliUpToDate).mockRejectedValueOnce(new Error("no binary"));

    const { host, store, sent } = createHost();
    store.addRecentWorkdir({ host: "local", path: "/work/a" });
    h.existingPaths.add("/work/a");
    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: "/work/a",
    });

    const toasts = shownToasts().filter((t) =>
      t.message.includes("wave CLI 获取失败"),
    );
    expect(toasts).toHaveLength(1);
    expect(
      sent("appendMessage").filter((m) =>
        JSON.stringify(m).includes("wave CLI 获取失败"),
      ),
    ).toHaveLength(0);
  });

  it("surfaces a local CLI download failure as a toast, not a chat message", async () => {
    const { ensureCliUpToDate } = await import(
      "../src/main/stdio/binaryResolver"
    );
    vi.mocked(ensureCliUpToDate).mockRejectedValueOnce(
      new Error("下载失败（HTTP 500）"),
    );

    const { host, store, sent } = createHost();
    store.addRecentWorkdir({ host: "local", path: "/work/a" });
    h.existingPaths.add("/work/a");
    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: "/work/a",
    });

    expect(
      shownToasts().some((t) => t.message.includes("wave CLI 获取失败")),
    ).toBe(true);
    expect(
      sent("appendMessage").filter((m) =>
        JSON.stringify(m).includes("wave CLI 获取失败"),
      ),
    ).toHaveLength(0);
  });

  it("surfaces the remote daemon CLI upgrade progress as a toast, not a chat message", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, sent } = createHost();
    vi.mocked(ensureRemoteDaemon).mockImplementationOnce(
      async (_host, _version, onNotice) => {
        onNotice?.("正在升级 wave-code 到 v1.0.7，请稍候…");
        return "/home/prod/.wave/daemon.sock";
      },
    );

    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });

    await vi.waitFor(() => {
      expect(
        shownToasts().some((t) => t.message.includes("正在升级 wave-code")),
      ).toBe(true);
    });
    expect(
      sent("appendMessage").filter((m) =>
        JSON.stringify(m).includes("正在升级 wave-code"),
      ),
    ).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// fresh-launch auto new-session (spec desktop-sessions.md「会话管理」scenario 2:
// 2026-09-08 拍板「刚打开桌面端就跟点击新对话的效果一样」)
// ---------------------------------------------------------------------------

describe("fresh launch auto new-session", () => {
  it("spawns and binds a conversation at the most recent directory on first ready", async () => {
    const { host, store, sent } = createHost();
    store.addRecentWorkdir({ host: "local", path: "/work/a" });
    h.existingPaths.add("/work/a");

    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({ command: "webviewReady" });

    // Equivalent to one automatic 新对话 click: a fresh agent is spawned and
    // bound to the pane at recents[0], workdir is pushed, input gets focus.
    expect(h.agentInstances).toHaveLength(1);
    expect(lastAgent().currentWorkdir).toBe("/work/a");
    expect(sent("desktopPanes").at(-1)?.panes[0].sessionId).toBe(
      lastAgent().sessionId,
    );
    expect(sent("desktopWorkdirState").at(-1)?.workdir).toBe("/work/a");
    expect(sent("setInitialState").at(-1)).toMatchObject({
      session: { id: lastAgent().sessionId },
      messages: [],
      isStreaming: false,
    });
    expect(sent("focusInput").length).toBeGreaterThanOrEqual(1);
  });

  it("flags a freshly spawned pane as having no content, then flips it on the first message", async () => {
    // The renderer cannot tell "brand-new session" from "existing session whose
    // transcript was emptied" (`/rewind` back to the first message, `/clear`) —
    // both show an empty list. `hasContent` is the host's answer, and the
    // webview gates the new-session worktree flow on it
    // (spec desktop-sessions.md「基于分支的 worktree 隔离会话」场景 1/9).
    const { host, store, sent } = createHost();
    store.addRecentWorkdir({ host: "local", path: "/work/a" });
    h.existingPaths.add("/work/a");

    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({ command: "webviewReady" });

    expect(sent("desktopPanes").at(-1)?.panes[0].hasContent).toBe(false);

    // The first message flips it; the host pushes panes so the renderer's
    // copy cannot stay stale at the value from spawn time.
    fireUserMessage(lastAgent(), "你好");

    expect(sent("desktopPanes").at(-1)?.panes[0].hasContent).toBe(true);
  });

  it("keeps the blank choose-a-directory welcome when there are no recents", async () => {
    const { host, sent } = createHost();

    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({ command: "webviewReady" });

    // No recents → nothing to auto-bind: no agent, no workdir, the pane stays
    // the blank new-session state (scenario 10 semantics).
    expect(h.agentInstances).toHaveLength(0);
    expect(sent("desktopWorkdirState").at(-1)).toMatchObject({
      workdir: undefined,
      recentWorkdirs: [],
    });
    expect(sent("desktopPanes").at(-1)?.panes[0].sessionId).toBeUndefined();
  });

  it("carries a mode chosen in the blank new-session pane into the session that follows", async () => {
    // 用户上报：新对话（还没有会话）里把档位切成「跳过权限确认」，发第一条消息
    // 仍然按「修改前询问」执行。`setPermissionMode` 只能打在活的 agent 上，没有
    // agent 时以前是**静默丢弃**，会话按配置默认档建起来。
    const { host, store, sent } = createHost();
    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({ command: "webviewReady" });
    expect(h.agentInstances).toHaveLength(0); // 空白新对话：没有会话

    await host.handleWebviewMessage({
      command: "setPermissionMode",
      mode: "bypassPermissions",
    });
    // 输入框上的档位要立刻跟着变（没有 agent 也回一条），否则用户看不到自己点过
    expect(sent("updatePermissionMode").at(-1)).toMatchObject({
      mode: "bypassPermissions",
    });

    // 用户挑一个目录 → 真正的会话这时才建起来
    store.addRecentWorkdir({ host: "local", path: "/work/c" });
    h.existingPaths.add("/work/c");
    await host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: "/work/c",
    });

    expect(h.agentInstances).toHaveLength(1);
    expect(lastAgent().setPermissionMode).toHaveBeenCalledWith(
      "bypassPermissions",
    );
  });

  it("does not override a restored session's mode with a blank-pane choice", async () => {
    // 恢复出来的会话有自己的档位来源（CLI 选项 > 配置默认档），空白态里顺手选
    // 的那一档不该盖掉它。
    const { host, store } = await readyHost();
    fireUserMessage(lastAgent());
    store.upsertSession({
      sessionId: "sess-old",
      title: "old",
      workdir: "/work/a",
      cwd: "/work/a",
      host: "local",
      createdAt: 1000,
      lastActiveAt: 1000,
    });
    // 只留一份会被删掉的最近目录 → 点「新对话」后分屏退回空白态（没有会话）
    store.removeRecentWorkdir({ host: "local", path: "/work/a" });
    await host.handleWebviewMessage({ command: "newSession" });
    await host.handleWebviewMessage({
      command: "setPermissionMode",
      mode: "bypassPermissions",
    });
    const before = h.agentInstances.length;

    // 用户在空白态里点了侧边栏的历史会话：恢复落地
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-old",
    });

    expect(h.agentInstances).toHaveLength(before + 1);
    expect(lastAgent().setPermissionMode).not.toHaveBeenCalled();
  });

  it("fires once per launch: repeat desktopReady/webviewReady never spawn a second agent", async () => {
    const { host, store } = createHost();
    store.addRecentWorkdir({ host: "local", path: "/work/a" });
    h.existingPaths.add("/work/a");
    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({ command: "webviewReady" });
    expect(h.agentInstances).toHaveLength(1);
    const auto = lastAgent();

    // A webview reload re-fires desktopReady + webviewReady; new panes and
    // settings round-trips remount ChatApp → more webviewReady. None of them
    // may spawn a second automatic agent on the same pane.
    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({ command: "webviewReady" });
    await host.handleWebviewMessage({ command: "webviewReady" });

    expect(h.agentInstances).toHaveLength(1);
    expect(lastAgent()).toBe(auto);
  });

  it("defers to a historical session the user selects while the auto spawn is initializing", async () => {
    const { host, store, sent } = createHost();
    store.addRecentWorkdir({ host: "local", path: "/work/a" });
    h.existingPaths.add("/work/a");
    store.upsertSession({
      sessionId: "sess-1",
      title: "old",
      workdir: "/work/a",
      cwd: "/work/a",
      host: "local",
      createdAt: 1000,
      lastActiveAt: 1000,
    });
    let releaseInit!: () => void;
    h.initializeGate = new Promise<void>((r) => (releaseInit = r));

    await host.handleWebviewMessage({ command: "desktopReady" });
    const readyPromise = host.handleWebviewMessage({ command: "webviewReady" });
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(1); // the auto spawn is mid-init
    });
    const autoAgent = lastAgent();
    expect(autoAgent.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ workdir: "/work/a" }),
    );

    // Mid-spawn the user clicks a historical session — its (un-gated) restore
    // lands first and owns the pane.
    h.initializeGate = null;
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-1",
    });
    await vi.waitFor(() => {
      expect(sent("setInitialState").at(-1)).toMatchObject({
        isRestoring: false,
        session: { id: "sess-1" },
      });
    });

    // The auto spawn completes into an already-rebound pane — it must destroy
    // itself instead of lingering orphaned in the agent pool.
    releaseInit();
    await readyPromise;

    expect(autoAgent.destroy).toHaveBeenCalledTimes(1);
    expect(h.agentInstances.at(-1)).not.toBe(autoAgent);
    expect(sent("setInitialState").at(-1)).toMatchObject({
      session: { id: "sess-1" },
    });
  });
});

// ---------------------------------------------------------------------------
// message sending
// ---------------------------------------------------------------------------

describe("sendMessage", () => {
  it("forwards plain text to the agent", async () => {
    const { host } = await readyHost();
    await host.handleWebviewMessage({ command: "sendMessage", text: "hello" });

    expect(lastAgent().sendMessage).toHaveBeenCalledWith(
      "hello",
      undefined,
      false,
    );
  });

  it("maps webview image payloads to { path, mimeType }", async () => {
    const { host } = await readyHost();
    await host.handleWebviewMessage({
      command: "sendMessage",
      text: "look",
      images: [{ data: "/tmp/a.png", mediaType: "image/png" }],
    });

    expect(lastAgent().sendMessage).toHaveBeenCalledWith(
      "look",
      [{ path: "/tmp/a.png", mimeType: "image/png" }],
      false,
    );
  });

  it("routes bang commands to agent.bang without the prefix", async () => {
    const { host } = await readyHost();
    await host.handleWebviewMessage({
      command: "sendMessage",
      text: "!ls -la",
    });

    expect(lastAgent().bang).toHaveBeenCalledWith("ls -la");
    expect(lastAgent().sendMessage).not.toHaveBeenCalled();
  });

  it("replies with a system message when the agent is not initialized", async () => {
    const { host, sent } = createHost();
    await host.handleWebviewMessage({ command: "sendMessage", text: "hi" });

    const hints = sent("appendMessage").filter((m) =>
      JSON.stringify(m).includes("请先选择工作目录"),
    );
    expect(hints).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// agent → webview notifications
// ---------------------------------------------------------------------------

describe("agent notifications", () => {
  it("onLoadingChange toggles start/endStreaming", async () => {
    const { sent } = await readyHost();
    const { callbacks } = lastAgent();
    callbacks.onLoadingChange(true);
    callbacks.onLoadingChange(false);

    expect(sent("startStreaming")).toHaveLength(1);
    expect(sent("endStreaming")).toHaveLength(1);
  });

  it("restoreSession delivers the restored list via setInitialState, never via updateMessages (FR-031)", async () => {
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "restoreSession",
      sessionId: "sess-x",
    });

    // Restore is optimistic: the pane switches immediately (isRestoring) while
    // the agent spawns + replays in the background — the restored list lands on
    // the final setInitialState, not the first one.
    await vi.waitFor(() => {
      const states = sent("setInitialState");
      expect(states.at(-1)?.messages).toEqual([
        {
          id: "restored-u1",
          role: "user",
          blocks: [{ type: "text", content: "历史会话的第一条消息" }],
        },
      ]);
    });
    expect(sent("updateMessages")).toHaveLength(0);
  });

  it("restoreSession 的首屏列表来自一次 getMessages 现取（不是缓存残留）", async () => {
    const { host } = await readyHost();

    await host.handleWebviewMessage({
      command: "restoreSession",
      sessionId: "sess-x",
    });

    // The daemon emits no transcript on restore and this host keeps none —
    // the list has to be pulled, or a re-attached session (remote or local)
    // opens with an empty message list.
    await vi.waitFor(() => {
      expect(lastAgent().getMessages).toHaveBeenCalled();
    });
  });

  it("onMessagesChange never pushes the full list — each message arrives once via appendMessage", async () => {
    const { sent } = await readyHost();
    const agent = lastAgent();
    // Contract: the desktop does not subscribe to messagesChange at all —
    // incremental notifications are forwarded, never turned into a snapshot.
    expect(agent.callbacks.onMessagesChange).toBeUndefined();
    const userMsg = {
      id: "u1",
      role: "user",
      blocks: [{ type: "text", content: "你好" }],
    };
    agent.callbacks.onUserMessageAdded(userMsg);

    expect(sent("updateMessages")).toHaveLength(0);
    expect(sent("appendMessage")).toEqual([
      expect.objectContaining({ message: userMsg }),
    ]);
  });

  it("discarding a half assistant message only tells the pane — the host has no list to fix", async () => {
    const { sent } = await readyHost();
    const agent = lastAgent();
    const partialAssistant = {
      id: "a-partial",
      role: "assistant",
      blocks: [{ type: "text", content: "我先看看", stage: "streaming" }],
    };
    agent.callbacks.onAssistantMessageAdded(partialAssistant);

    agent.callbacks.onAssistantMessageDiscarded("a-partial");

    // No mirror to keep consistent: the next pull simply will not contain the
    // half message (spec「宿主不保留消息内容，用的时候现取」场景 2).
    expect("messages" in agent).toBe(false);
    expect(sent("discardMessage")).toEqual([
      expect.objectContaining({ messageId: "a-partial" }),
    ]);
  });

  it("notices are forwarded as level + text — the renderer places the block with its own rule", async () => {
    const { sent } = await readyHost();
    const agent = lastAgent();

    agent.callbacks.onNoticeAdded({ level: "error", content: "插件执行失败" });

    // APPEND_NOTICE_BLOCK (webview reducer) puts the block on the last message
    // when it is an assistant one, otherwise on a new assistant message below
    // the latest user message — the same rule the host used to apply to its own
    // copy, and what VS Code / JetBrains have always relied on. The host sends
    // level + text only, and holds nothing.
    expect(sent("updateNoticeBlock")).toEqual([
      expect.objectContaining({ level: "error", content: "插件执行失败" }),
    ]);
    expect(sent("appendMessage")).toHaveLength(0);
    expect("messages" in agent).toBe(false);
  });

  it("流式增量原样转发，宿主不再合并（自己那份副本已经不存在）", async () => {
    const { sent } = await readyHost();
    const agent = lastAgent();
    const assistantMsg = { id: "a1", role: "assistant", blocks: [] };
    agent.callbacks.onAssistantMessageAdded(assistantMsg);
    agent.callbacks.onAssistantContentUpdated({
      messageId: "a1",
      chunk: "Hello",
      stage: "streaming",
    });
    agent.callbacks.onAssistantContentUpdated({
      messageId: "a1",
      chunk: " world",
      stage: "end",
    });
    agent.callbacks.onAssistantReasoningUpdated({
      messageId: "a1",
      chunk: "思考中",
      stage: "end",
    });
    agent.callbacks.onToolBlockUpdated({
      messageId: "a1",
      id: "tool-1",
      name: "read_file",
      stage: "end",
      result: "file content",
      success: true,
    });

    // 「宿主原样转发、自己不留不合并」(spec 场景 2)：每条增量都到了渲染进程，
    // 内容由它自己的 reducer 累加；宿主这边没有任何数组被写过。
    expect("messages" in agent).toBe(false);
    expect(sent("updateStreamingContent").at(-1)).toMatchObject({
      paneId: "pane-1",
      messageId: "a1",
      chunk: " world",
      stage: "end",
    });
    expect(sent("updateStreamingReasoning").at(-1)).toMatchObject({
      paneId: "pane-1",
      messageId: "a1",
      chunk: "思考中",
      stage: "end",
    });
    expect(sent("updateToolBlock").at(-1)?.params).toMatchObject({
      messageId: "a1",
      id: "tool-1",
      result: "file content",
    });
  });

  it("first user message registers the new session in the sidebar tree with a truncated title (FR-024)", async () => {
    const { sent } = await readyHost();
    const agent = lastAgent();
    // The CLI assigns sessionId during initialize() without emitting
    // sessionIdChange, so nothing is in the index yet.
    expect(sent("desktopSessionTree")).toHaveLength(0);

    const longText = "x".repeat(40);
    const userMsg = {
      id: "u1",
      role: "user",
      blocks: [{ type: "text", content: longText }],
    };
    // 标题优先读 SDK 的计数器：列表只剩一页，那条首条消息已经不在里面了。
    agent.threadSummary = { messageCount: 1, firstUserText: longText };
    agent.callbacks.onUserMessageAdded(userMsg);

    const tree = sent("desktopSessionTree").at(-1);
    const sessions = (
      (tree?.groups as Array<{
        sessions: Array<{ sessionId: string; title: string }>;
      }>) ?? []
    ).flatMap((g) => g.sessions);
    expect(sessions).toContainEqual(
      expect.objectContaining({
        sessionId: "sess-1",
        title: "x".repeat(30) + "...",
      }),
    );

    // A later message does NOT rewrite the established title.
    const second = {
      id: "u2",
      role: "user",
      blocks: [{ type: "text", content: "另一条消息" }],
    };
    agent.callbacks.onUserMessageAdded(second);
    const sessionsAfter = (
      (sent("desktopSessionTree").at(-1)?.groups as Array<{
        sessions: Array<{ sessionId: string; title: string }>;
      }>) ?? []
    ).flatMap((g) => g.sessions);
    expect(sessionsAfter.find((s) => s.sessionId === "sess-1")?.title).toBe(
      "x".repeat(30) + "...",
    );
  });

  it("a fresh session titles itself from the message event when the thread summary is unknown", async () => {
    const { sent } = await readyHost();
    const agent = lastAgent();
    // 新会话没走过 restore、也没压缩过 ⇒ 还没有任何一次 pull 带回 firstUserText
    // （真机上它只随 `getMessages` 的回包到达）。宿主手里没有数组可翻，标题的兜底
    // 来源换成**触发登记的那条消息事件**（userMessageAdded 自带的 message）。
    expect(agent.threadSummary?.firstUserText).toBeUndefined();
    const meta = {
      id: "m1",
      role: "user",
      isMeta: true,
      blocks: [{ type: "text", content: "<system-reminder>注入的规则" }],
    };
    const userMsg = {
      id: "u1",
      role: "user",
      blocks: [{ type: "text", content: "你好" }],
    };
    // 注入的 isMeta 行先到：它不能当标题（登记时标题为空）。
    agent.callbacks.onUserMessageAdded(meta);
    agent.callbacks.onUserMessageAdded(userMsg);

    const sessions = (
      (sent("desktopSessionTree").at(-1)?.groups as Array<{
        sessions: Array<{ sessionId: string; title: string }>;
      }>) ?? []
    ).flatMap((g) => g.sessions);
    // 注入的 isMeta 行不能当标题。
    expect(sessions.find((s) => s.sessionId === "sess-1")?.title).toBe("你好");
  });

  it("setInitialState backfills session.firstMessage from the index after compaction truncated the messages", async () => {
    const { host, sent } = await readyHost();
    const agent = lastAgent();

    // First user message establishes the index title (same as the sidebar).
    const userMsg = {
      id: "u1",
      role: "user",
      blocks: [{ type: "text", content: "帮我重构登录模块" }],
    };
    agent.threadSummary = {
      messageCount: 1,
      firstUserText: "帮我重构登录模块",
    };
    agent.callbacks.onUserMessageAdded(userMsg);

    // Compaction folds the display stream down to the compact boundary, so a
    // re-pushed pane state can no longer derive the title from the list.
    const compactMsg = {
      id: "c1",
      role: "assistant",
      blocks: [{ type: "compact", content: "对话摘要" }],
    };
    agent.daemonMessages = [compactMsg];
    agent.callbacks.onCompactBlockAdded("对话摘要", compactMsg);

    await host.handleWebviewMessage({ command: "webviewReady" });

    expect(sent("setInitialState").at(-1)?.session).toMatchObject({
      id: "sess-1",
      firstMessage: "帮我重构登录模块",
    });
  });

  it("compaction appends the summary block incrementally instead of re-pushing the list", async () => {
    const { sent } = await readyHost();
    const agent = lastAgent();
    const updateMessagesBefore = sent("updateMessages").length;
    // readyHost 已经为首屏拉过一次；清掉，下面断言的是这次回调自己的行为。
    agent.getMessages.mockClear();

    const compactMsg = {
      id: "c1",
      role: "assistant",
      blocks: [{ type: "compact", content: "对话摘要" }],
    };
    agent.callbacks.onCompactBlockAdded("对话摘要", compactMsg);

    // The webview is told about the one new message ...
    expect(sent("appendMessage").at(-1)?.message).toMatchObject({ id: "c1" });
    // ... and the host keeps nothing of it (spec「宿主不保留消息内容」场景 2).
    expect("messages" in agent).toBe(false);
    // No full-list pull/push: compaction is a pure append on the display stream
    // (spec 场景「压缩完成时页面不被整表替换」).
    expect(sent("updateMessages")).toHaveLength(updateMessagesBefore);
    expect(agent.getMessages).not.toHaveBeenCalled();
  });

  it("compaction without a message on the wire falls back to the full pull", async () => {
    const { sent } = await readyHost();
    const agent = lastAgent();
    const updateMessagesBefore = sent("updateMessages").length;

    // An older CLI sends only the summary text.
    agent.callbacks.onCompactBlockAdded("对话摘要");

    await vi.waitFor(() => {
      expect(sent("updateMessages")).toHaveLength(updateMessagesBefore + 1);
    });
    expect(agent.getMessages).toHaveBeenCalled();
  });

  it("a notification message is forwarded to the pane and nothing else", async () => {
    const { sent } = await readyHost();
    const agent = lastAgent();

    const notification = {
      id: "n1",
      role: "user",
      isMeta: true,
      blocks: [
        {
          type: "task_notification",
          taskId: "t1",
          taskType: "bash",
          status: "completed",
          summary: "后台任务完成",
        },
      ],
    };
    agent.callbacks.onNotificationMessageAdded({
      taskId: "t1",
      taskType: "bash",
      status: "completed",
      summary: "后台任务完成",
      message: notification,
    });

    // The webview is told about the new message (it is filtered out of the
    // rendered stream, but still moves the "last message" the error block
    // attaches to) and the host keeps no copy (spec 场景 2).
    expect(sent("appendMessage").at(-1)?.message).toMatchObject({ id: "n1" });
    expect("messages" in agent).toBe(false);
  });

  it("一条屏外会话收到过消息事件，就不会在关闭分屏时被当成空脚手架销毁", async () => {
    const { host, sent } = await readyHost();
    const agent = lastAgent();
    // 真实场景：后台会话在屏外跑了一轮，通知已经转发过、列表却还没被拉过
    // （宿主不留消息内容，所以「有没有内容」只能靠事件标记）。关闭分屏时它必须
    // 留在池里继续跑，而不是被当成新建会话的脚手架销毁。
    agent.callbacks.onUserMessageAdded({
      id: "m1",
      role: "user",
      blocks: [{ type: "text", content: "后台还在跑" }],
    });
    await host.newSessionInNewPane();
    const layout = () =>
      sent("desktopPanes").at(-1)!.panes as Array<{ paneId: string }>;
    expect(layout()).toHaveLength(2);
    agent.destroy.mockClear();

    await host.handleWebviewMessage({
      command: "desktopClosePane",
      paneId: layout()[0].paneId,
    });

    expect(layout()).toHaveLength(1);
    expect(agent.destroy).not.toHaveBeenCalled();
  });

  it("restoring a historical session backfills its sidebar title from history (FR-024)", async () => {
    const { host, store, sent } = await readyHost();
    store.upsertSession({
      sessionId: "hist-1",
      title: "",
      workdir: "/work/a",
      cwd: "/work/a",
      host: "local",
      createdAt: 1,
      lastActiveAt: 1,
    });

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "hist-1",
    });

    // The title backfill happens after the background restore completes.
    await vi.waitFor(() => {
      const tree = sent("desktopSessionTree").at(-1);
      const sessions = (
        (tree?.groups as Array<{
          sessions: Array<{ sessionId: string; title: string }>;
        }>) ?? []
      ).flatMap((g) => g.sessions);
      expect(sessions.find((s) => s.sessionId === "hist-1")?.title).toBe(
        "历史会话的第一条消息",
      );
    });
  });

  it("onSessionIdChange posts updateCurrentSession (session id is never persisted)", async () => {
    const { sent } = await readyHost();
    const { callbacks } = lastAgent();

    callbacks.onSessionIdChange("sess-2");

    const updates = sent("updateCurrentSession");
    expect(updates[updates.length - 1]).toMatchObject({
      session: { id: "sess-2" },
    });
  });

  it("onPermissionModeChange posts updatePermissionMode", async () => {
    const { sent } = await readyHost();
    lastAgent().callbacks.onPermissionModeChange("plan");
    expect(sent("updatePermissionMode")[0]).toMatchObject({ mode: "plan" });
  });

  it("onBtwContent posts btwStream to the pane", async () => {
    const { sent } = await readyHost();
    lastAgent().callbacks.onBtwContent({
      question: "weather?",
      content: "thinking chunk",
      type: "thinking",
    });

    const msg = sent("btwStream")[0];
    expect(msg).toMatchObject({
      question: "weather?",
      content: "thinking chunk",
      type: "thinking",
    });
    expect(msg.paneId).toBeDefined();
  });

  it("onBackgroundTasksChange posts tasks and refreshes workflow runs", async () => {
    const { sent } = await readyHost();
    const runsBefore = sent("updateWorkflowRuns").length;
    lastAgent().callbacks.onBackgroundTasksChange([{ task_id: "t1" }]);

    expect(sent("updateBackgroundTasks")[0]).toMatchObject({
      tasks: [{ task_id: "t1" }],
    });
    // A fresh refresh lands after the background-task change (session pushes
    // also refresh in the background, so assert a new one, not a total count).
    await vi.waitFor(() => {
      expect(sent("updateWorkflowRuns").length).toBeGreaterThan(runsBefore);
    });
  });

  it("runningBackgroundWork rides the session tree and refreshes it only on the flip", async () => {
    const { sent } = await readyHost();
    const agent = seedConversation(lastAgent(), "sess-1");
    const runningTask = { task_id: "t1", status: "running" } as const;

    const bgFlag = () => {
      const groups =
        (sent("desktopSessionTree").at(-1)?.groups as Array<{
          sessions: Array<{
            sessionId: string;
            runningBackgroundWork?: boolean;
          }>;
        }>) ?? [];
      return groups
        .flatMap((g) => g.sessions)
        .find((s) => s.sessionId === "sess-1")?.runningBackgroundWork;
    };

    // 前台回合结束、后台任务还在跑 ⇒ 侧栏蓝点的数据来源（spec 场景 26）。
    agent.callbacks.onBackgroundTasksChange([runningTask]);
    await vi.waitFor(() => expect(bgFlag()).toBe(true));

    // 后台任务持续输出会反复推任务快照，但没有翻转 ⇒ 不重推整棵树。
    const treesBefore = sent("desktopSessionTree").length;
    agent.callbacks.onBackgroundTasksChange([runningTask]);
    expect(sent("desktopSessionTree").length).toBe(treesBefore);

    // 任务收尾 ⇒ 蓝点该消失，翻转那一次把树重推出去。
    agent.callbacks.onBackgroundTasksChange([
      { ...runningTask, status: "completed" },
    ]);
    await vi.waitFor(() => expect(bgFlag()).toBeUndefined());
  });

  it("a deleted session leaves the blue-dot ledger", async () => {
    const { host } = await readyHost();
    const agent = seedConversation(lastAgent(), "sess-1");
    // 账本是 Set<StdioAgent>（强引用，与同族的 WeakSet 不同）：销毁的 agent
    // 必须离开它，否则那份 agent 连同闭包里的宿主活到进程退出。
    const ledger = (host as unknown as { backgroundWorkAgents: Set<unknown> })
      .backgroundWorkAgents;

    agent.callbacks.onBackgroundTasksChange([
      { task_id: "t1", status: "running" },
    ]);
    await vi.waitFor(() => expect(ledger.has(agent)).toBe(true));

    await host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: "sess-1",
    });
    await vi.waitFor(() => expect(ledger.has(agent)).toBe(false));
  });

  it("authUrl global notification opens the browser (FR-008)", async () => {
    await readyHost();
    h.authUrlHandler?.({ url: "https://sso.example.com/login" });
    expect(shell.openExternal).toHaveBeenCalledWith(
      "https://sso.example.com/login",
    );
  });
});

// ---------------------------------------------------------------------------
// permission confirmation flow
// ---------------------------------------------------------------------------

describe("permission confirmations", () => {
  async function triggerPermission(
    sent: ReturnType<typeof createHost>["sent"],
    toolName = "Edit",
  ) {
    const { callbacks } = lastAgent();
    callbacks.onPermissionRequest("req-1", {
      toolName,
      toolInput: { file_path: "/x.ts" },
    });
    await vi.waitFor(() => {
      expect(sent("showConfirmation")).toHaveLength(1);
    });
    const msg = sent("showConfirmation")[0];
    return msg.confirmationId as string;
  }

  it("maps Edit to the code-modification confirmation type", async () => {
    const { sent } = await readyHost();
    await triggerPermission(sent, "Edit");
    expect(sent("showConfirmation")[0]).toMatchObject({
      toolName: "Edit",
      confirmationType: "代码修改待确认",
    });
  });

  it("ExitPlanMode showConfirmation carries the plan content to the webview", async () => {
    const { sent } = await readyHost();
    lastAgent().callbacks.onPermissionRequest("req-plan", {
      toolName: "ExitPlanMode",
      permissionMode: "plan",
      planContent: "## 重构方案\n- 步骤一",
    });
    await vi.waitFor(() => {
      expect(sent("showConfirmation")).toHaveLength(1);
    });
    const msg = sent("showConfirmation")[0];
    expect(msg).toMatchObject({
      toolName: "ExitPlanMode",
      confirmationType: "计划待确认",
      planContent: "## 重构方案\n- 步骤一",
    });
    expect(msg.paneId).toBeDefined();
  });

  it("a setInitialState snapshot carries the pending ExitPlanMode plan (pane rebind replay)", async () => {
    const { host, store, sent } = await readyHost();
    // Give the first agent a registered session entry (like seedSession).
    const agent1 = lastAgent();
    seedConversation(agent1, "sess-1");
    store.upsertSession({
      sessionId: "sess-1",
      title: "任务A",
      host: "local",
      workdir: "/work/a",
      cwd: "/work/a",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
    });

    // Open a second pane, then close the first: sess-1's agent drops out of
    // the pane but stays live in the pool — an unbound background session,
    // exactly the state where ExitPlanMode fires with no paneId (no dialog).
    const before = h.agentInstances.length;
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(before + 1);
    });
    await host.handleWebviewMessage({
      command: "desktopClosePane",
      paneId: "pane-1",
    });

    agent1.callbacks.onPermissionRequest("req-plan", {
      toolName: "ExitPlanMode",
      permissionMode: "plan",
      planContent: "## 重构方案\n- 步骤一",
    });
    // Unbound agent → the request sits pending; no dialog can pop.
    expect(sent("showConfirmation")).toHaveLength(0);

    // Sidebar click on the session → activateAgentInPane pushes a fresh
    // setInitialState snapshot. The replay must carry the pending plan, or the
    // webview reopens the dialog over an empty「等待计划生成…」pane.
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-1",
    });

    const last = lastMessage(sent("setInitialState"));
    expect(last.paneId).toBe("pane-2");
    expect(last.pendingConfirmations).toContainEqual(
      expect.objectContaining({
        toolName: "ExitPlanMode",
        confirmationType: "计划待确认",
        planContent: "## 重构方案\n- 步骤一",
      }),
    );
  });

  it("approval resolves an allow decision", async () => {
    const { host, sent } = await readyHost();
    const confirmationId = await triggerPermission(sent, "Bash");

    await host.handleWebviewMessage({
      command: "confirmationResponse",
      confirmationId,
      approved: true,
    });

    expect(lastAgent().sendPermissionResponse).toHaveBeenCalledWith("req-1", {
      behavior: "allow",
    });
  });

  it("rejection resolves a deny decision and aborts the message", async () => {
    const { host, sent } = await readyHost();
    const confirmationId = await triggerPermission(sent);

    await host.handleWebviewMessage({
      command: "confirmationResponse",
      confirmationId,
      approved: false,
    });

    expect(lastAgent().sendPermissionResponse).toHaveBeenCalledWith("req-1", {
      behavior: "deny",
      message: "用户拒绝了操作",
    });
    expect(lastAgent().abortMessage).toHaveBeenCalled();
  });

  it("ignores responses for unknown confirmation ids", async () => {
    const { host } = await readyHost();
    await host.handleWebviewMessage({
      command: "confirmationResponse",
      confirmationId: "nope",
      approved: true,
    });
    expect(lastAgent().sendPermissionResponse).not.toHaveBeenCalled();
  });

  // 用户从桌面端开了远程控制、在手机上把审批点完：请求只有一份，卡却每个
  // 客户端各挂一份，别处答掉之后本端这张必须撤（spec ui/confirm-ui.md
  // 「同一条审批只有一份，谁答都算数」）。不撤的话回到桌面端就是一叠已经答过
  // 的卡，点它只会发一条 requestId 已消失的 permissionResponse。
  it("a request answered elsewhere drops the local dialog without replying", async () => {
    const { sent } = await readyHost();
    const confirmationId = await triggerPermission(sent);

    lastAgent().callbacks.onPermissionResolved("req-1");

    expect(sent("hideConfirmation")).toEqual([
      expect.objectContaining({ confirmationId }),
    ]);
    // 答复已经由答话的那一处发过，本端不能再发一条。
    expect(lastAgent().sendPermissionResponse).not.toHaveBeenCalled();
    // 卡片所在的 pane 收到撤卡指令（webview 按 paneId 过滤归属）。
    expect(sent("hideConfirmation")[0].paneId).toBeDefined();
  });

  it("permissionResolved for an unknown request is a no-op", async () => {
    const { sent } = await readyHost();
    await triggerPermission(sent);

    lastAgent().callbacks.onPermissionResolved("another-request");

    expect(sent("hideConfirmation")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// background session confirmation toasts
// (desktop-sessions.md「后台会话确认提醒」) + the 已完成 green dot
// ---------------------------------------------------------------------------

describe("background session toasts", () => {
  /** Give the bound agent a registered session entry (title drives toast copy). */
  function seedSession(
    store: ReturnType<typeof createHost>["store"],
    sessionId: string,
    title: string,
  ) {
    const agent = lastAgent();
    seedConversation(agent, sessionId);
    store.upsertSession({
      sessionId,
      title,
      host: "local",
      workdir: "/work/a",
      cwd: "/work/a",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
    });
    return agent;
  }

  /** Open a second pane (spawns + focuses its agent) — pane-1's agent goes background. */
  async function openSecondPane(host: ReturnType<typeof createHost>["host"]) {
    const before = h.agentInstances.length;
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(before + 1);
    });
  }

  /**
   * Detach the pane-1 agent from every pane: open pane-2, then close pane-1.
   * The seeded agent keeps running with no pane (spec「后台会话确认提醒」:
   * toasts only fire for sessions shown in no pane at all).
   */
  async function sendToBackground(host: ReturnType<typeof createHost>["host"]) {
    await openSecondPane(host);
    await host.handleWebviewMessage({
      command: "desktopClosePane",
      paneId: "pane-1",
    });
  }

  const confirmationToasts = (sent: ReturnType<typeof createHost>["sent"]) =>
    sent("showToast").filter((m) => m.toast.message.includes("需要确认"));

  /** Sidebar「已完成未读」green dot state for a session (spec desktop-sessions.md
   *  「后台会话「已完成未读」绿点」) — the sole 已完成 reminder now that the
   *  completion toast was removed (2026-09-10 拍板). */
  const newCompletedFor = (
    sent: ReturnType<typeof createHost>["sent"],
    sessionId: string,
  ): boolean => {
    const tree = sent("desktopSessionTree").at(-1) as
      | {
          groups?: Array<{
            sessions: Array<{ sessionId: string; newCompleted?: boolean }>;
          }>;
        }
      | undefined;
    return (
      (tree?.groups ?? [])
        .flatMap((g) => g.sessions)
        .find((s) => s.sessionId === sessionId)?.newCompleted ?? false
    );
  };

  it("toasts a confirmation request from a pane-less background session with a 查看 action", async () => {
    const { host, store, sent } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);

    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: {},
    });

    const toasts = confirmationToasts(sent);
    expect(toasts).toHaveLength(1);
    expect(toasts[0].toast.message).toBe(
      "会话「任务A」需要确认：命令执行待确认",
    );
    expect(toasts[0].toast.actionLabel).toBe("查看");
    // 2026-09-10 拍板：会话确认 toast 显式声明右下角位置（不并入 app 级顶部形态）
    expect(toasts[0].toast.position).toBe("bottomRight");
    expect(toasts[0].toast.action).toEqual({
      type: "focusSession",
      host: "local",
      sessionId: "sess-1",
    });
  });

  it("does not toast a confirmation for a session shown in a non-focused pane", async () => {
    const { host, store, sent } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    // Pane-1 shows the session side by side while pane-2 holds focus — the
    // dialog is already visible in pane-1, so no toast (spec scenario 2).
    await openSecondPane(host);

    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: {},
    });

    expect(confirmationToasts(sent)).toHaveLength(0);
    expect(sent("showConfirmation")).toHaveLength(1); // the dialog pops instead
  });

  it("does not toast a confirmation for the session the user is watching", async () => {
    const { store, sent } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");

    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: {},
    });

    expect(sent("showToast")).toHaveLength(0);
    expect(sent("showConfirmation")).toHaveLength(1); // the dialog pops instead
  });

  it("announces a waiting session once per cycle, then again once all requests resolve", async () => {
    const { host, store, sent } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);

    // A burst of follow-up requests while the first is pending: one toast.
    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: {},
    });
    agent1.callbacks.onPermissionRequest("req-2", {
      toolName: "Edit",
      toolInput: { file_path: "/x.ts" },
    });
    expect(confirmationToasts(sent)).toHaveLength(1);

    // 查看 re-opens the pane-less session in the focused pane — the pending
    // dialogs pop there, and resolving them ends the wait cycle.
    await host.handleWebviewMessage({
      command: "toastAction",
      toastId: "t-1",
      action: { type: "focusSession", host: "local", sessionId: "sess-1" },
    });
    await vi.waitFor(() => {
      expect(sent("showConfirmation")).toHaveLength(2);
    });
    for (const id of sent("showConfirmation").map(
      (m) => m.confirmationId as string,
    )) {
      await host.handleWebviewMessage({
        command: "confirmationResponse",
        confirmationId: id,
        approved: true,
      });
    }

    // Close the session's pane again, then a fresh request starts a new
    // cycle and announces again.
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-3",
    });
    await vi.waitFor(() => {
      expect(sent("desktopPanes").at(-1)!.focusedPaneId).toBe("pane-3");
    });
    await host.handleWebviewMessage({
      command: "desktopClosePane",
      paneId: "pane-2",
    });

    agent1.callbacks.onPermissionRequest("req-3", {
      toolName: "Bash",
      toolInput: {},
    });
    expect(confirmationToasts(sent)).toHaveLength(2);
  });

  it("flags the pane-less session for the sidebar green dot without toasting 已完成", async () => {
    const { host, store, sent } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);

    agent1.callbacks.onLoadingChange(true);
    agent1.callbacks.onLoadingChange(false);

    // 2026-09-10 拍板：「已完成」不再弹 toast —— 侧边栏「已完成未读」绿点是
    // 唯一提醒通道。
    expect(sent("showToast")).toHaveLength(0);
    expect(newCompletedFor(sent, "sess-1")).toBe(true);
  });

  it("does not flag the green dot from a loading snapshot replayed mid-restore", async () => {
    const { host, sent } = await readyHost();
    // Hold the restore agent mid-initialize: it exists but is not yet bound to
    // any pane (activateAgentInPane runs after restore + getMessages). This is
    // exactly when agentBridge.restoreSession's re-attach branch replays the
    // settled loading state — for an idle historical session, loading:false
    // without any preceding loading:true.
    let release: () => void;
    h.initializeGate = new Promise<void>((resolve) => (release = resolve));
    const before = h.agentInstances.length;

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-x",
    });
    await vi.waitFor(() => {
      expect(h.agentInstances.length).toBe(before + 1);
    });
    const restoring = lastAgent();
    restoring.sessionId = "sess-x";
    restoring.callbacks.onLoadingChange(false); // replayed snapshot, not a finish

    expect(sent("showToast")).toHaveLength(0);
    expect(newCompletedFor(sent, "sess-x")).toBe(false);

    // Once the restore finishes and binds the pane, still no toast/dot.
    release!();
    await vi.waitFor(() => {
      expect(
        sent("desktopPanes")
          .at(-1)
          ?.panes?.some((p) => p.sessionId === "sess-x"),
      ).toBe(true);
    });
    expect(sent("showToast")).toHaveLength(0);
    expect(newCompletedFor(sent, "sess-x")).toBe(false);
  });

  it("never flags the green dot for a turn the user aborted, and a new turn resets that", async () => {
    const { host, store, sent } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);

    await host.handleWebviewMessage({
      command: "abortMessage",
      paneId: "pane-1",
    });
    agent1.callbacks.onLoadingChange(false);
    expect(sent("showToast")).toHaveLength(0);
    expect(newCompletedFor(sent, "sess-1")).toBe(false);

    // A new turn clears the abort marker — its finish flags the dot normally.
    agent1.callbacks.onLoadingChange(true);
    agent1.callbacks.onLoadingChange(false);
    expect(sent("showToast")).toHaveLength(0);
    expect(newCompletedFor(sent, "sess-1")).toBe(true);
  });

  it("delivers a pane-less session's pending confirmation via setInitialState when re-bound from the sidebar", async () => {
    const { host, store, sent } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);
    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: {},
    });
    // A pane-less session keeps the request pending — no dialog yet, just the
    // sidebar 等待确认 dot.
    expect(sent("showConfirmation")).toHaveLength(0);

    // Sidebar click re-binds the session to the focused pane: the pending
    // confirmation rides on setInitialState (the navigation guarantee that
    // replaces the removed toast 查看 entry point).
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-1",
    });

    const state = sent("setInitialState").at(-1) as {
      pendingConfirmations?: Array<{ confirmationId: string }>;
    };
    expect(state.pendingConfirmations).toHaveLength(1);
  });

  it("查看 on the toast re-opens the pane-less session and re-pops its dialog", async () => {
    const { host, store, sent } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);
    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: {},
    });
    // A pane-less session keeps the request pending — no dialog yet, just the toast.
    expect(sent("showConfirmation")).toHaveLength(0);
    expect(confirmationToasts(sent)).toHaveLength(1);

    await host.handleWebviewMessage({
      command: "toastAction",
      toastId: "t-1",
      action: { type: "focusSession", host: "local", sessionId: "sess-1" },
    });

    // The pane-less session is activated into the focused pane.
    await vi.waitFor(() => {
      const layout = sent("desktopPanes").at(-1)!;
      expect(layout.panes.some((p) => p.sessionId === "sess-1")).toBe(true);
    });
    // The pending dialog is re-posted for the freshly focused pane. It lands
    // after the pane's state push (activation re-pulls a page first), so it
    // follows the toast handler rather than this test's await.
    await vi.waitFor(() => {
      expect(sent("showConfirmation")).toHaveLength(1);
    });
    expect(sent("showConfirmation").at(-1)?.paneId).toBe("pane-2");
  });
});

// ---------------------------------------------------------------------------
// system notifications (desktop-notifications.md story 1)
//
// The in-app channels (sidebar dot, dialog, bottom-right toast) all need the
// window in front of the user; this is the second channel for when it is not.
// Every case here is about the wiring in pushPendingConfirmation / the resolve
// paths — the window-probe and lifecycle rules themselves live in
// notificationService.test.ts.
// ---------------------------------------------------------------------------

describe("system notifications (desktop-notifications.md story 1)", () => {
  /** Every Electron Notification the host built in this case, oldest first. */
  const notifications = () => notificationMock.__instances();
  const notificationFor = (index = 0) => notifications()[index];
  const confirmationToasts = (sent: ReturnType<typeof createHost>["sent"]) =>
    sent("showToast").filter((m) => m.toast.message.includes("需要确认"));

  /** A registered session the host can title and locate (agent pool + index). */
  function seedSession(
    store: ReturnType<typeof createHost>["store"],
    sessionId: string,
    title: string,
    workdir = "/work/a",
  ) {
    const agent = lastAgent();
    seedConversation(agent, sessionId);
    store.upsertSession({
      sessionId,
      title,
      host: "local",
      workdir,
      cwd: workdir,
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
    });
    return agent;
  }

  /** Detach the seeded agent from every pane: open pane-2, then close pane-1. */
  async function sendToBackground(host: ReturnType<typeof createHost>["host"]) {
    const before = h.agentInstances.length;
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(before + 1);
    });
    await host.handleWebviewMessage({
      command: "desktopClosePane",
      paneId: "pane-1",
    });
  }

  it("posts a system notification for a background session while the window is unfocused", async () => {
    const { host, store, sent, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);
    setFocused(false);

    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: { command: "pnpm test --filter desktop\n&& echo done" },
    });

    expect(notifications()).toHaveLength(1);
    expect(notificationFor().options).toMatchObject({
      title: "任务A",
      // 类别 + 命令首行压成一行（spec 故事 1 场景 1）。
      body: "命令执行待确认：pnpm test --filter desktop",
    });
    expect(notificationFor().show).toHaveBeenCalledTimes(1);
    // The in-app channel is untouched: the background-session toast still goes.
    expect(confirmationToasts(sent)).toHaveLength(1);
  });

  it("posts a system notification for a minimized window even while it reports focus", async () => {
    const { store, setMinimized } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    setMinimized(true);

    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Edit",
      toolInput: { file_path: "/work/a/packages/desktop/src/main/index.ts" },
    });

    expect(notifications()).toHaveLength(1);
    expect(notificationFor().options.body).toBe(
      "代码修改待确认：/work/a/packages/desktop/src/main/index.ts",
    );
  });

  it("posts no system notification while the window is in front (the in-app channels carry it)", async () => {
    const { host, store, sent } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);

    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: { command: "pnpm test" },
    });

    expect(notifications()).toHaveLength(0);
    // Existing in-app behaviour is unchanged.
    expect(confirmationToasts(sent)).toHaveLength(1);
  });

  it("closes the notification once the request is resolved elsewhere", async () => {
    const { host, store, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);
    setFocused(false);
    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: { command: "pnpm test" },
    });
    expect(notificationFor().close).not.toHaveBeenCalled();

    // e.g. answered from the remote-control page.
    agent1.callbacks.onPermissionResolved("req-1");

    expect(notificationFor().close).toHaveBeenCalledTimes(1);
  });

  it("closes the notification when the user answers in-app", async () => {
    const { host, store, sent, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    // The dialog pops in pane-1 while the window is unfocused → notification.
    setFocused(false);
    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: { command: "pnpm test" },
    });
    expect(notifications()).toHaveLength(1);

    // The user comes back and clicks the dialog.
    const confirmationId = sent("showConfirmation")[0].confirmationId as string;
    await host.handleWebviewMessage({
      command: "confirmationResponse",
      confirmationId,
      approved: true,
    });

    expect(notificationFor().close).toHaveBeenCalledTimes(1);
  });

  it("carries the first question, flattened and truncated, for an AskUserQuestion", async () => {
    const { store, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    setFocused(false);
    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "AskUserQuestion",
      toolInput: {
        questions: [
          {
            question: "  用哪种方案？\n  顺便跑测试吗？  ",
            header: "方案",
            options: [],
          },
          { question: "第二个问题不该出现", header: "其他", options: [] },
        ],
      },
    });
    expect(notificationFor().options.body).toBe(
      "问题待回答：用哪种方案？ 顺便跑测试吗？",
    );

    agent1.callbacks.onPermissionResolved("req-1");
    agent1.callbacks.onPermissionRequest("req-2", {
      toolName: "AskUserQuestion",
      toolInput: {
        questions: [{ question: "x".repeat(200), header: "方案", options: [] }],
      },
    });
    expect(notifications()[1].options.body).toBe(
      "问题待回答：" + "x".repeat(120) + "…",
    );
  });

  it("clicking the notification reveals the window and re-opens the pane-less session's dialog (scenario 3)", async () => {
    const { host, store, sent, setFocused, win } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);
    setFocused(false);
    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: { command: "pnpm test" },
    });
    // Pane-less: the request stays pending — no dialog anywhere yet, and
    // nothing has woken the window.
    expect(sent("showConfirmation")).toHaveLength(0);
    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();

    notificationFor().__click();

    // The window is brought to the front (show + focus; the minimized →
    // restore branch is the service's own test).
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.focus).toHaveBeenCalledTimes(1);
    // The click retires the notification it came from.
    expect(notificationFor().close).toHaveBeenCalledTimes(1);
    // Located by (host, sessionId): the pane-less session is activated into
    // the focused pane and its pending dialog re-pops there — the same chain
    // as the toast's 查看.
    await vi.waitFor(() => {
      expect(sent("showConfirmation")).toHaveLength(1);
    });
    expect(sent("showConfirmation").at(-1)?.paneId).toBe("pane-2");
  });

  it("replaces the notification instead of stacking a second one for the same session (scenario 5)", async () => {
    const { host, store, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);
    setFocused(false);
    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: { command: "pnpm test" },
    });
    const first = notificationFor();
    expect(first.show).toHaveBeenCalledTimes(1);

    agent1.callbacks.onPermissionRequest("req-2", {
      toolName: "Edit",
      toolInput: { file_path: "/work/a/x.ts" },
    });

    // Still one on screen: the first is retracted, the second carries the
    // later request's content.
    expect(notifications()).toHaveLength(2);
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(notifications()[1].show).toHaveBeenCalledTimes(1);
    expect(notifications()[1].close).not.toHaveBeenCalled();
    expect(notifications()[1].options.body).toBe(
      "代码修改待确认：/work/a/x.ts",
    );
  });

  it("keeps the notification until the session's last pending request is answered (scenario 4/5)", async () => {
    const { host, store, sent, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    // The dialogs pop in pane-1 while the window is unfocused → notification.
    setFocused(false);
    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: { command: "pnpm test" },
    });
    agent1.callbacks.onPermissionRequest("req-2", {
      toolName: "Edit",
      toolInput: { file_path: "/work/a/x.ts" },
    });
    // Two requests → the second replaced the first on screen; the one to
    // watch from here on is the latest instance.
    const latest = notifications().at(-1)!;
    expect(notifications()[0].close).toHaveBeenCalledTimes(1);

    // One of two answered in-app: the other is still waiting → keep it.
    await host.handleWebviewMessage({
      command: "confirmationResponse",
      confirmationId: sent("showConfirmation")[0].confirmationId as string,
      approved: true,
    });
    expect(latest.close).not.toHaveBeenCalled();

    // The last one answered elsewhere (remote-control page) → retract.
    agent1.callbacks.onPermissionResolved("req-2");
    expect(latest.close).toHaveBeenCalledTimes(1);
  });

  it("retracts the notification when its session is deleted (scenario 7, after it was posted)", async () => {
    const { host, store, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);
    setFocused(false);
    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: { command: "pnpm test" },
    });
    expect(notificationFor().close).not.toHaveBeenCalled();

    await host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: "sess-1",
    });

    expect(notificationFor().close).toHaveBeenCalledTimes(1);
  });

  it("creates no notification for a session that is in neither the agent pool nor the index (scenario 7)", async () => {
    const { host, store, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);
    setFocused(false);
    // Deleted: gone from the pool and the index, but the (mock) process is
    // still around to deliver one more request.
    await host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: "sess-1",
    });
    await vi.waitFor(() => {
      expect(
        store.getSessionIndex().some((e) => e.sessionId === "sess-1"),
      ).toBe(false);
    });

    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: { command: "pnpm test" },
    });

    expect(notifications()).toHaveLength(0);
  });

  it("posts no notification for a request that arrives after dispose", async () => {
    const { host, store, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    setFocused(false);
    // closeAll() has run and the agents are still being destroyed — a request
    // landing in that window must not light a notification nobody retracts.
    await host.dispose();

    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: { command: "pnpm test" },
    });

    expect(notifications()).toHaveLength(0);
  });

  it("titles the notification with the project name until the session has a title (scenario 1)", async () => {
    const { store, setFocused } = await readyHost();
    // First registration writes title || "" — the model has not titled the
    // session yet; only its workdir (the sidebar group key) is known.
    const agent1 = seedSession(store, "sess-1", "", "/tmp/some-repo");
    setFocused(false);
    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: { command: "pnpm test" },
    });
    expect(notificationFor().options.title).toBe("some-repo");

    // Once a title exists it wins.
    agent1.callbacks.onPermissionResolved("req-1");
    store.upsertSession({
      ...store.getSessionIndex().find((e) => e.sessionId === "sess-1")!,
      title: "任务A",
    });
    agent1.callbacks.onPermissionRequest("req-2", {
      toolName: "Bash",
      toolInput: { command: "pnpm lint" },
    });
    expect(notifications()[1].options.title).toBe("任务A");
  });
});

// ---------------------------------------------------------------------------
// system notifications (desktop-notifications.md story 2)
//
// A turn that finished on its own while the window is not in front of the user.
// Every case here is about the wiring in onLoadingChange(false) / onNoticeAdded
// — the trigger is the same finished-turn boundary as the sidebar green dot
// (loading:true observed, not an abort, not a restore-replayed snapshot). The
// service's own rules (window probes, merge, rank below a confirmation) live
// in notificationService.test.ts.
// ---------------------------------------------------------------------------

describe("system notifications (desktop-notifications.md story 2)", () => {
  const notifications = () => notificationMock.__instances();
  const notificationFor = (index = 0) => notifications()[index];

  /** A registered session the host can title and locate (agent pool + index). */
  function seedSession(
    store: ReturnType<typeof createHost>["store"],
    sessionId: string,
    title: string,
  ) {
    const agent = lastAgent();
    seedConversation(agent, sessionId);
    store.upsertSession({
      sessionId,
      title,
      host: "local",
      workdir: "/work/a",
      cwd: "/work/a",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
    });
    return agent;
  }

  /** Detach the seeded agent from every pane: open pane-2, then close pane-1. */
  async function sendToBackground(host: ReturnType<typeof createHost>["host"]) {
    const before = h.agentInstances.length;
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(before + 1);
    });
    await host.handleWebviewMessage({
      command: "desktopClosePane",
      paneId: "pane-1",
    });
  }

  const newCompletedFor = (
    sent: ReturnType<typeof createHost>["sent"],
    sessionId: string,
  ): boolean => {
    const tree = sent("desktopSessionTree").at(-1) as
      | {
          groups?: Array<{
            sessions: Array<{ sessionId: string; newCompleted?: boolean }>;
          }>;
        }
      | undefined;
    return (
      (tree?.groups ?? [])
        .flatMap((g) => g.sessions)
        .find((s) => s.sessionId === sessionId)?.newCompleted ?? false
    );
  };

  it("posts a system notification when a background session's turn finishes while the window is unfocused", async () => {
    const { host, store, sent, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);
    setFocused(false);

    agent1.callbacks.onLoadingChange(true);
    agent1.callbacks.onLoadingChange(false);

    expect(notifications()).toHaveLength(1);
    expect(notificationFor().options).toMatchObject({
      title: "任务A",
      body: "已完成",
    });
    expect(notificationFor().show).toHaveBeenCalledTimes(1);
    // The green dot is untouched: the two channels are independent.
    expect(newCompletedFor(sent, "sess-1")).toBe(true);
  });

  it("posts it for a session displayed in a pane too — what matters is the window, not the pane", async () => {
    // Unlike the green dot (pane-less sessions only), a session in a split is
    // equally invisible once the user has switched to another app.
    const { store, sent, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    setFocused(false);

    agent1.callbacks.onLoadingChange(true);
    agent1.callbacks.onLoadingChange(false);

    expect(notifications()).toHaveLength(1);
    expect(notificationFor().options.body).toBe("已完成");
    // Existing green-dot rule is unchanged: a session shown in a pane never
    // lights it.
    expect(newCompletedFor(sent, "sess-1")).toBe(false);
  });

  it("posts none while the window is in front (scenario 4)", async () => {
    const { host, store, sent } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);

    agent1.callbacks.onLoadingChange(true);
    agent1.callbacks.onLoadingChange(false);

    expect(notifications()).toHaveLength(0);
    // The green dot still carries it.
    expect(newCompletedFor(sent, "sess-1")).toBe(true);
  });

  it("posts none for a turn the user stopped (scenario 2)", async () => {
    const { host, store, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    agent1.callbacks.onLoadingChange(true);
    setFocused(false);

    // The stop button, on the pane still showing the session (pane-1) — the
    // userAbortedAgents path the green dot excludes too.
    await host.handleWebviewMessage({
      command: "abortMessage",
      paneId: "pane-1",
    });
    expect(agent1.abortMessage).toHaveBeenCalledTimes(1);
    agent1.callbacks.onLoadingChange(false);

    expect(notifications()).toHaveLength(0);

    // A new turn clears the abort marker — its finish notifies normally.
    agent1.callbacks.onLoadingChange(true);
    agent1.callbacks.onLoadingChange(false);
    expect(notifications()).toHaveLength(1);
    expect(notificationFor().options.body).toBe("已完成");
  });

  it("a non-blocking error — a hook that failed while the model ran on — still says 已完成 (scenario 3)", async () => {
    const { host, store, sent, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);
    setFocused(false);

    // The real sequence of a hook crash: the error notice lands with no scope
    // (event-level), the model keeps going and answers, the turn ends normally.
    agent1.callbacks.onLoadingChange(true);
    agent1.callbacks.onNoticeAdded({ level: "error", content: "插件执行失败" });
    agent1.callbacks.onAssistantMessageAdded({
      id: "a1",
      role: "assistant",
      blocks: [],
    });
    agent1.callbacks.onLoadingChange(false);

    expect(notifications()).toHaveLength(1);
    expect(notificationFor().options.body).toBe("已完成");
    expect(newCompletedFor(sent, "sess-1")).toBe(true);
  });

  it("says the task errored when the error notice is scoped to the turn (scenario 3)", async () => {
    const { host, store, sent, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);
    setFocused(false);

    agent1.callbacks.onLoadingChange(true);
    agent1.callbacks.onNoticeAdded({ level: "info", content: "hook 叙述" });
    agent1.callbacks.onNoticeAdded({
      level: "error",
      content: "API Error: 500",
      scope: "turn",
    });
    agent1.callbacks.onLoadingChange(false);

    expect(notifications()).toHaveLength(1);
    expect(notificationFor().options.body).toContain("出错");
    expect(notificationFor().options.body).not.toBe("已完成");
    // An errored turn is still a finished turn for the green dot.
    expect(newCompletedFor(sent, "sess-1")).toBe(true);
  });

  it('scope: "event" is the same as no scope — a non-blocking error does not mark the turn as errored', async () => {
    const { host, store, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);
    setFocused(false);

    agent1.callbacks.onLoadingChange(true);
    agent1.callbacks.onNoticeAdded({
      level: "error",
      content: "Failed to compact conversation history",
      scope: "event",
    });
    agent1.callbacks.onLoadingChange(false);

    expect(notifications()).toHaveLength(1);
    expect(notificationFor().options.body).toBe("已完成");
  });

  it("forgets the previous turn's error once a new turn starts", async () => {
    const { host, store, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);
    setFocused(false);

    agent1.callbacks.onLoadingChange(true);
    agent1.callbacks.onNoticeAdded({
      level: "error",
      content: "上一轮的错误",
      scope: "turn",
    });
    agent1.callbacks.onLoadingChange(false);
    expect(notificationFor().options.body).toContain("出错");

    // Next turn runs clean → 已完成, not a stale "errored".
    agent1.callbacks.onLoadingChange(true);
    agent1.callbacks.onLoadingChange(false);
    expect(notifications()).toHaveLength(2);
    expect(notifications()[1].options.body).toBe("已完成");
  });

  it("yields to the session's waiting confirmation (scenario 5)", async () => {
    const { host, store, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);
    setFocused(false);
    agent1.callbacks.onLoadingChange(true);

    // The model asks for a command approval — its notification is on screen…
    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: { command: "pnpm test" },
    });
    expect(notifications()).toHaveLength(1);
    const confirmation = notificationFor();

    // …and then the turn ends while it is still pending. The confirmation
    // must stay on top — nothing new is built, the old one is not retracted.
    agent1.callbacks.onLoadingChange(false);

    expect(notifications()).toHaveLength(1);
    expect(confirmation.close).not.toHaveBeenCalled();
    expect(confirmation.options.body).toBe("命令执行待确认：pnpm test");
  });

  it("posts nothing for a turn that ends while the model is still waiting — even with no confirmation notification on screen (scenario 5)", async () => {
    // The request arrived while the user was in front of the window (so no
    // confirmation notification was posted), then the user switched away and
    // the turn ended. 「已完成」would be a lie: the session is still waiting.
    // Only the host's pendingConfirmations guard can catch this — there is
    // nothing on screen for the service to yield to.
    const { host, store, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);
    agent1.callbacks.onLoadingChange(true);
    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: { command: "pnpm test" },
    });
    expect(notifications()).toHaveLength(0);

    setFocused(false);
    agent1.callbacks.onLoadingChange(false);

    expect(notifications()).toHaveLength(0);
  });

  it("notifies once the confirmation is answered and a later turn ends", async () => {
    const { host, store, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);
    setFocused(false);
    agent1.callbacks.onLoadingChange(true);
    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: { command: "pnpm test" },
    });
    agent1.callbacks.onPermissionResolved("req-1");
    agent1.callbacks.onLoadingChange(false);

    expect(notifications()).toHaveLength(2);
    expect(notifications()[1].options.body).toBe("已完成");
  });

  it("posts none from a loading snapshot replayed mid-restore (not a finished turn)", async () => {
    const { host, store, setFocused } = await readyHost();
    setFocused(false);
    // A real, indexed historical session — live as far as the service can
    // tell, so only the finished-turn guard can keep this silent.
    store.upsertSession({
      sessionId: "sess-x",
      title: "历史会话",
      host: "local",
      workdir: "/work/a",
      cwd: "/work/a",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
    });
    let release: () => void;
    h.initializeGate = new Promise<void>((resolve) => (release = resolve));
    const before = h.agentInstances.length;

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-x",
    });
    await vi.waitFor(() => {
      expect(h.agentInstances.length).toBe(before + 1);
    });
    const restoring = lastAgent();
    restoring.sessionId = "sess-x";
    // agentBridge.restoreSession's re-attach branch replays the settled
    // loading state — loading:false without a preceding loading:true.
    restoring.callbacks.onLoadingChange(false);

    expect(notifications()).toHaveLength(0);
    release!();
  });

  it("posts none for a turn that ends after dispose", async () => {
    const { host, store, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    setFocused(false);
    agent1.callbacks.onLoadingChange(true);
    await host.dispose();

    agent1.callbacks.onLoadingChange(false);

    expect(notifications()).toHaveLength(0);
  });

  it("clicking the notification reveals the window and opens the session (scenario 6)", async () => {
    const { host, store, sent, setFocused, win } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);
    setFocused(false);
    agent1.callbacks.onLoadingChange(true);
    agent1.callbacks.onLoadingChange(false);
    expect(
      sent("desktopPanes")
        .at(-1)!
        .panes?.some((p) => p.sessionId === "sess-1"),
    ).toBe(false);
    // Precondition for the assertion at the end: the background finish lit
    // the green dot, so the click below has something to clear.
    expect(newCompletedFor(sent, "sess-1")).toBe(true);

    notificationFor().__click();

    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.focus).toHaveBeenCalledTimes(1);
    expect(notificationFor().close).toHaveBeenCalledTimes(1);
    // Located by (host, sessionId): the pane-less session is activated into
    // the focused pane — the same chain as the confirmation notification.
    await vi.waitFor(() => {
      expect(
        sent("desktopPanes")
          .at(-1)!
          .panes?.some((p) => p.sessionId === "sess-1"),
      ).toBe(true);
    });
    // Revealed in a pane → no longer "completed & unviewed": the green dot
    // goes with it.
    await vi.waitFor(() => {
      expect(newCompletedFor(sent, "sess-1")).toBe(false);
    });
  });

  it("stopping the turn while a confirmation is pending drops it — and the next turn's finish notifies again", async () => {
    const { host, store, sent, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    setFocused(false);
    const waitingConfirmationFor = (sessionId: string) =>
      treeSessions(sent("desktopSessionTree").at(-1)).find(
        (s) => s.sessionId === sessionId,
      )?.waitingConfirmation;
    agent1.callbacks.onLoadingChange(true);

    // The model asks for a command approval — the dialog pops in pane-1 and,
    // the window being unfocused, its system notification goes up.
    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: { command: "pnpm test" },
    });
    expect(notifications()).toHaveLength(1);
    const confirmation = notificationFor();
    expect(sent("showConfirmation")).toHaveLength(1);
    expect(sent("showConfirmation")[0].paneId).toBe("pane-1");
    expect(waitingConfirmationFor("sess-1")).toBe(true);

    // The user hits the stop button instead of answering. The SDK will not
    // send permissionResolved for an aborted turn — only the host can drop it.
    await host.handleWebviewMessage({
      command: "abortMessage",
      paneId: "pane-1",
    });
    expect(agent1.abortMessage).toHaveBeenCalledTimes(1);

    // The pending record is gone (sidebar flag off), the card is retracted
    // in its pane, the notification is closed, nothing re-pops.
    expect(waitingConfirmationFor("sess-1")).toBe(false);
    expect(sent("hideConfirmation")).toEqual([
      expect.objectContaining({
        paneId: "pane-1",
        confirmationId: sent("showConfirmation")[0].confirmationId,
      }),
    ]);
    expect(sent("showConfirmation")).toHaveLength(1);
    expect(confirmation.close).toHaveBeenCalledTimes(1);
    // 本端不再回包：回合都没了，没有答复可发。
    expect(agent1.sendPermissionResponse).not.toHaveBeenCalled();

    // The aborted turn ends — no 已完成 (scenario 2, unchanged).
    agent1.callbacks.onLoadingChange(false);
    expect(notifications()).toHaveLength(1);

    // The next turn finishes on its own — its notification must go through.
    // The stale record used to hold it back for every later turn of the session.
    agent1.callbacks.onLoadingChange(true);
    agent1.callbacks.onLoadingChange(false);
    expect(notifications()).toHaveLength(2);
    expect(notifications()[1].options.body).toBe("已完成");
  });

  it("denying one of two pending confirmations drops the other too — same semantics as the stop button", async () => {
    const { host, store, sent, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    setFocused(false);
    const waitingConfirmationFor = (sessionId: string) =>
      treeSessions(sent("desktopSessionTree").at(-1)).find(
        (s) => s.sessionId === sessionId,
      )?.waitingConfirmation;
    agent1.callbacks.onLoadingChange(true);

    // Two requests pile up on one session (parallel tools): the second
    // replaces the first on screen, so the one to watch is the latest instance.
    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: { command: "pnpm test" },
    });
    agent1.callbacks.onPermissionRequest("req-2", {
      toolName: "Bash",
      toolInput: { command: "pnpm lint" },
    });
    expect(notifications()[0].close).toHaveBeenCalledTimes(1);
    const confirmation = notifications().at(-1)!;
    expect(waitingConfirmationFor("sess-1")).toBe(true);

    // The user denies the first one. A denial ends the turn on the user's
    // terms — like the stop button — so the second request must not survive it.
    await host.handleWebviewMessage({
      command: "confirmationResponse",
      confirmationId: sent("showConfirmation")[0].confirmationId,
      approved: false,
    });
    expect(agent1.abortMessage).toHaveBeenCalledTimes(1);

    // The other card is retracted (the denied one is dismissed by the webview
    // itself), the sidebar flag is off, the notification is closed, and the
    // denied turn's end announces nothing.
    expect(sent("hideConfirmation")).toEqual([
      expect.objectContaining({
        paneId: "pane-1",
        confirmationId: sent("showConfirmation")[1].confirmationId,
      }),
    ]);
    expect(waitingConfirmationFor("sess-1")).toBe(false);
    expect(confirmation.close).toHaveBeenCalledTimes(1);
    // The denied turn ends on the user's terms: no third notification.
    agent1.callbacks.onLoadingChange(false);
    expect(notifications()).toHaveLength(2);
  });

  it("does not flag the queued turn that follows an aborted one — the abort's own notice arrives late", async () => {
    const { host, store, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    setFocused(false);
    agent1.callbacks.onLoadingChange(true);

    // Stop while a second message is queued. `abortMessage()` dispatches the
    // queued turn synchronously (#2965), so the wire order is: the aborted
    // turn ends → the queued turn starts → only then does the aborted turn's
    // error notice land (its catch block runs in a later microtask). The SDK
    // sends that notice without `scope`; a `"turn"` here would be attributed
    // to the queued turn.
    await host.handleWebviewMessage({
      command: "abortMessage",
      paneId: "pane-1",
    });
    agent1.callbacks.onLoadingChange(false);
    agent1.callbacks.onLoadingChange(true);
    agent1.callbacks.onNoticeAdded({
      level: "error",
      content: "Request was aborted",
    });

    // The queued turn finishes on its own: its notification must say 已完成,
    // not 任务出错 (spec scenario 3 keeps a normal turn-end off the error list).
    agent1.callbacks.onLoadingChange(false);
    expect(notifications()).toHaveLength(1);
    expect(notifications()[0].options.body).toBe("已完成");
  });
});

// ---------------------------------------------------------------------------
// system notifications (desktop-notifications.md story 3)
//
// 等级与提示音可调：webview setNotificationSettings → configStore（桌面端本地
// 偏好，与主题 / 更新通道同档）→ 全量广播 desktopNotificationSettings。service
// 每次发通知现读 getLevel / getSound，所以「即时生效」不需要 host 再做什么 ——
// 这里钉的是命令边界（守卫 / 合并 / 广播形状）、落点（wave-desktop.json 而非
// settings.json）以及它确实接到了发通知的那条路上。
// ---------------------------------------------------------------------------

describe("system notifications (desktop-notifications.md story 3)", () => {
  const notifications = () => notificationMock.__instances();
  const settingsSent = (rawSent: ReturnType<typeof createHost>["rawSent"]) =>
    rawSent("desktopNotificationSettings");
  const ALL_BANNER = {
    permission: "banner",
    question: "banner",
    idle: "banner",
  };

  /** A registered session the host can title and locate (agent pool + index). */
  function seedSession(
    store: ReturnType<typeof createHost>["store"],
    sessionId: string,
    title: string,
  ) {
    const agent = lastAgent();
    seedConversation(agent, sessionId);
    store.upsertSession({
      sessionId,
      title,
      host: "local",
      workdir: "/work/a",
      cwd: "/work/a",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
    });
    return agent;
  }

  /** Detach the seeded agent from every pane: open pane-2, then close pane-1. */
  async function sendToBackground(host: ReturnType<typeof createHost>["host"]) {
    const before = h.agentInstances.length;
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(before + 1);
    });
    await host.handleWebviewMessage({
      command: "desktopClosePane",
      paneId: "pane-1",
    });
  }

  const setSettings = (
    host: ReturnType<typeof createHost>["host"],
    msg: Record<string, unknown>,
  ) =>
    host.handleWebviewMessage({ command: "setNotificationSettings", ...msg });

  it("setNotificationSettings merges the patch, persists it and broadcasts the full state window-level", async () => {
    const { host, store, rawSent } = await readyHost();

    await setSettings(host, { levels: { idle: "off" } });

    expect(store.getNotificationLevels()).toEqual({
      ...ALL_BANNER,
      idle: "off",
    });
    // sound / drawAttention were not in the patch → untouched.
    expect(store.getNotificationSound()).toBe("system");
    expect(store.getNotificationDrawAttention()).toBe(false);
    const broadcasts = settingsSent(rawSent);
    expect(broadcasts.at(-1)).toEqual({
      command: "desktopNotificationSettings",
      levels: { ...ALL_BANNER, idle: "off" },
      sound: "system",
      drawAttention: false,
    });
    // Window-level like desktopUpdateChannel: the settings page's root instance
    // does not consume pane-tagged messages.
    expect(broadcasts.at(-1)).not.toHaveProperty("paneId");
  });

  it("takes effect on the next notification without a restart (scenario 6)", async () => {
    const { host, store, sent, rawSent, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    await sendToBackground(host);
    setFocused(false);

    await setSettings(host, { levels: { idle: "off" } });
    agent1.callbacks.onLoadingChange(true);
    agent1.callbacks.onLoadingChange(false);
    expect(notifications()).toHaveLength(0);
    // In-app channels are untouched: the sidebar green dot still lights (scenario 4).
    const tree = sent("desktopSessionTree").at(-1) as
      | {
          groups?: Array<{
            sessions: Array<{ sessionId: string; newCompleted?: boolean }>;
          }>;
        }
      | undefined;
    expect(
      (tree?.groups ?? [])
        .flatMap((g) => g.sessions)
        .find((s) => s.sessionId === "sess-1")?.newCompleted,
    ).toBe(true);

    await setSettings(host, { levels: { idle: "banner" } });
    agent1.callbacks.onLoadingChange(true);
    agent1.callbacks.onLoadingChange(false);
    expect(notifications()).toHaveLength(1);
    expect(notifications()[0].options.body).toBe("已完成");
    // Exactly one broadcast per set, both carrying the full state.
    expect(settingsSent(rawSent).map((m) => m.levels)).toEqual([
      ALL_BANNER,
      { ...ALL_BANNER, idle: "off" },
      { ...ALL_BANNER, idle: "banner" },
    ]);
  });

  it("a channel turned off still gets its in-app confirmation dialog (scenario 4)", async () => {
    const { host, store, sent, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    setFocused(false);

    await setSettings(host, { levels: { permission: "off" } });
    agent1.callbacks.onPermissionRequest("req-1", {
      toolName: "Bash",
      toolInput: { command: "pnpm test" },
    });
    expect(notifications()).toHaveLength(0);
    expect(sent("showConfirmation")).toHaveLength(1);
    // The question channel is a separate switch: still banner.
    agent1.callbacks.onPermissionRequest("req-2", {
      toolName: "AskUserQuestion",
      toolInput: {},
    });
    expect(notifications()).toHaveLength(1);
  });

  it("sound:「无」mutes the notifications that follow (scenario 5)", async () => {
    const { host, store, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    setFocused(false);

    await setSettings(host, { sound: "none" });
    agent1.callbacks.onLoadingChange(true);
    agent1.callbacks.onLoadingChange(false);
    expect(notifications()).toHaveLength(1);
    expect(notifications()[0].options.silent).toBe(true);
    // levels were not in the patch → untouched.
    expect(store.getNotificationLevels()).toEqual(ALL_BANNER);
  });

  it("drawAttention: 开关进广播与落盘，且不改 levels（场景 6）", async () => {
    const { host, store, rawSent } = await readyHost();

    await setSettings(host, { drawAttention: true });

    expect(store.getNotificationDrawAttention()).toBe(true);
    expect(store.getNotificationLevels()).toEqual(ALL_BANNER);
    expect(settingsSent(rawSent).at(-1)).toMatchObject({
      levels: ALL_BANNER,
      sound: "system",
      drawAttention: true,
    });
    expect(
      JSON.parse(h.files.get(STORE_PATH)?.toString() ?? "{}")
        .notificationDrawAttention,
    ).toBe(true);
  });

  it("ignores malformed items wholesale and still broadcasts the (unchanged) full state", async () => {
    const { host, store, rawSent } = await readyHost();
    await setSettings(host, { levels: { idle: "off" }, sound: "none" });
    const before = settingsSent(rawSent).length;

    await expect(
      setSettings(host, {
        levels: { idle: "loud", permission: "banner" },
        sound: "no",
        drawAttention: "yes",
      }),
    ).resolves.toBeUndefined();

    // One bad level voids the whole levels item — the valid permission entry in
    // the same object does not sneak in either.
    expect(store.getNotificationLevels()).toEqual({
      ...ALL_BANNER,
      idle: "off",
    });
    expect(store.getNotificationSound()).toBe("none");
    const broadcasts = settingsSent(rawSent);
    expect(broadcasts).toHaveLength(before + 1);
    expect(broadcasts.at(-1)).toMatchObject({
      levels: { ...ALL_BANNER, idle: "off" },
      sound: "none",
      drawAttention: false,
    });

    // 回合完成的「仅标记」与坏值同级：落盘校验拒绝，保持原值。
    await setSettings(host, { levels: { idle: "mark" } });
    expect(store.getNotificationLevels()).toEqual({
      ...ALL_BANNER,
      idle: "off",
    });
  });

  it("webviewReady pushes the initial state: all banner, sound on, persisted values win", async () => {
    const defaults = await readyHost();
    const pushes = settingsSent(defaults.rawSent);
    expect(pushes.length).toBeGreaterThan(0);
    expect(pushes.at(-1)).toEqual({
      command: "desktopNotificationSettings",
      levels: ALL_BANNER,
      sound: "system",
      drawAttention: false,
    });

    // 重启后保持（场景 5 / 场景 6）：磁盘上的偏好随启动下发一起推给设置页。
    new ConfigStore(STORE_PATH).setNotificationLevels({ question: "mark" });
    new ConfigStore(STORE_PATH).setNotificationSound("none");
    new ConfigStore(STORE_PATH).setNotificationDrawAttention(true);
    const restored = await readyHost();
    expect(settingsSent(restored.rawSent).at(-1)).toMatchObject({
      levels: { ...ALL_BANNER, question: "mark" },
      sound: "none",
      drawAttention: true,
    });
  });

  it("setNotificationSettings never touches settings.json (scenario 6)", async () => {
    const { host, store } = await readyHost();

    await setSettings(host, {
      levels: { idle: "off" },
      sound: "none",
      drawAttention: true,
    });

    // settings.json is written only through updateUserSettings in the session
    // process (the user-preference path); the notification settings are a
    // desktop-local preference and must not ride along.
    expect(
      h.clientRequests.filter((r) => r.method === "updateUserSettings"),
    ).toEqual([]);
    expect(store.getConfiguration()).toEqual({});
    // They land in wave-desktop.json instead, next to theme / updateChannel.
    const onDisk = JSON.parse(h.files.get(STORE_PATH)?.toString() ?? "{}");
    expect(onDisk.notificationLevels).toEqual({ ...ALL_BANNER, idle: "off" });
    expect(onDisk.notificationSound).toBe("none");
    expect(onDisk.notificationDrawAttention).toBe(true);
    expect(onDisk).not.toHaveProperty("configuration.notificationLevels");
  });
});

// ---------------------------------------------------------------------------
// system notifications (desktop-notifications.md story 4)
//
// 任务栏闪烁 / Dock 弹跳与角标 —— 宿主接线那一段：窗口失焦时来了确认请求 →
// app.setBadgeCount(1) + 主窗口 flashFrame(true) + app.dock.bounce；窗口 focus
// 事件（setMainWindow 挂的）→ flashFrame(false) + cancelBounce(id)，角标留着；
// 答掉 → setBadgeCount(0)。按会话去重、mark 也计数、场景 6 的 try/catch 这些
// service 自己的判定在 notificationService.test.ts「attention」里钉；这里钉的
// 是宿主那一侧：哪些 Electron 调用真的发出、focus 挂在哪、没有 dock 走可选链、
// 等级降级把屏上那条撤掉、会话消失角标跟着走。
// ---------------------------------------------------------------------------

describe("system notifications (desktop-notifications.md story 4)", () => {
  const notifications = () => notificationMock.__instances();
  /** Every count the OS badge was handed, in order (what the icon went through). */
  const badgeCalls = () => appMock.setBadgeCount.mock.calls.map(([n]) => n);
  const flashCalls = (win: BrowserWindow) =>
    vi.mocked(win.flashFrame).mock.calls;
  const ALL_BANNER = {
    permission: "banner",
    question: "banner",
    idle: "banner",
  };

  /** A registered session the host can title and locate (agent pool + index). */
  function seedSession(
    store: ReturnType<typeof createHost>["store"],
    sessionId: string,
    title: string,
  ) {
    const agent = lastAgent();
    seedConversation(agent, sessionId);
    store.upsertSession({
      sessionId,
      title,
      host: "local",
      workdir: "/work/a",
      cwd: "/work/a",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
    });
    return agent;
  }

  const setSettings = (
    host: ReturnType<typeof createHost>["host"],
    msg: Record<string, unknown>,
  ) =>
    host.handleWebviewMessage({ command: "setNotificationSettings", ...msg });

  const permissionRequest = (
    agent: ReturnType<typeof lastAgent>,
    requestId: string,
  ) =>
    agent.callbacks.onPermissionRequest(requestId, {
      toolName: "Bash",
      toolInput: { command: "pnpm test" },
    });

  /**
   * 打开「通知时提醒我」（产品默认关，与 CC 桌面端的 dockBounceEnabled 同口径）：
   * 本段所有关于任务栏闪烁 / Dock 弹跳的断言都要它，否则 flash / bounce 一次都不发。
   */
  async function enableFlash(host: ReturnType<typeof createHost>["host"]) {
    await setSettings(host, { drawAttention: true });
  }

  it("a confirmation arriving unfocused badges 1 and flashes; focus stops the flash; answering clears the badge", async () => {
    const { host, store, sent, win, setFocused, fire } = await readyHost();
    const agent = seedSession(store, "sess-1", "任务A");
    setFocused(false);
    await enableFlash(host);

    permissionRequest(agent, "req-1");

    expect(notifications()).toHaveLength(1);
    expect(badgeCalls()).toEqual([1]);
    expect(flashCalls(win)).toEqual([[true]]);
    expect(appMock.dock?.bounce).toHaveBeenCalledWith("informational");

    // 用户回到前台：setMainWindow 挂的 focus 监听停闪、停跳；角标不动（场景 3）。
    setFocused(true);
    fire("focus");
    expect(flashCalls(win)).toEqual([[true], [false]]);
    expect(appMock.dock?.cancelBounce).toHaveBeenCalledWith(7);
    expect(badgeCalls()).toEqual([1]);

    // 答掉最后一条：通知撤掉、角标清零（场景 1 / 4）。
    await host.handleWebviewMessage({
      command: "confirmationResponse",
      confirmationId: sent("showConfirmation")[0].confirmationId as string,
      approved: true,
    });
    expect(notifications()[0].close).toHaveBeenCalledTimes(1);
    expect(badgeCalls()).toEqual([1, 0]);
  });

  it("two waiting sessions badge 2; one resolved drops it to 1 and keeps the flash (scenario 1 / 4)", async () => {
    const { host, store, win, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    // A second session in a second pane: the host spawns a second agent.
    const before = h.agentInstances.length;
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(before + 1);
    });
    const agent2 = seedSession(store, "sess-2", "任务B");
    setFocused(false);
    await enableFlash(host);

    permissionRequest(agent1, "req-1");
    permissionRequest(agent2, "req-2");

    expect(badgeCalls()).toEqual([1, 2]);
    expect(flashCalls(win)).toEqual([[true]]);

    // Answered elsewhere (remote-control page): one still waiting → badge 1,
    // flash keeps going.
    agent1.callbacks.onPermissionResolved("req-1");
    expect(badgeCalls()).toEqual([1, 2, 1]);
    expect(flashCalls(win)).toEqual([[true]]);

    agent2.callbacks.onPermissionResolved("req-2");
    expect(badgeCalls()).toEqual([1, 2, 1, 0]);
    expect(flashCalls(win)).toEqual([[true], [false]]);
  });

  it("「仅标记」: no banner, but the badge and the flash still go out (story 3 scenario 3)", async () => {
    const { host, store, win, setFocused } = await readyHost();
    const agent = seedSession(store, "sess-1", "任务A");
    setFocused(false);
    await setSettings(host, {
      levels: { permission: "mark" },
      drawAttention: true,
    });

    permissionRequest(agent, "req-1");

    expect(notifications()).toHaveLength(0);
    expect(badgeCalls()).toEqual([1]);
    expect(flashCalls(win)).toEqual([[true]]);
  });

  it("turning a channel down from banner retracts its on-screen notification (story 3 scenario 6)", async () => {
    const { host, store, setFocused } = await readyHost();
    const agent = seedSession(store, "sess-1", "任务A");
    setFocused(false);
    agent.callbacks.onLoadingChange(true);
    agent.callbacks.onLoadingChange(false);
    const [idle] = notifications();
    expect(notifications()).toHaveLength(1);

    await setSettings(host, { levels: { idle: "off" } });

    expect(idle.close).toHaveBeenCalledTimes(1);
    // And the next turn end of that channel is silent.
    agent.callbacks.onLoadingChange(true);
    agent.callbacks.onLoadingChange(false);
    expect(notifications()).toHaveLength(1);
    // Other channels untouched: a permission request still banners.
    permissionRequest(agent, "req-1");
    expect(notifications()).toHaveLength(2);
    expect(notifications()[1].options.body).toBe("命令执行待确认：pnpm test");
  });

  it("a downgrade to mark retracts the banner but keeps the badge it counted", async () => {
    const { host, store, setFocused } = await readyHost();
    const agent = seedSession(store, "sess-1", "任务A");
    setFocused(false);
    permissionRequest(agent, "req-1");
    expect(badgeCalls()).toEqual([1]);

    await setSettings(host, { levels: { permission: "mark" } });

    expect(notifications()[0].close).toHaveBeenCalledTimes(1);
    expect(badgeCalls()).toEqual([1]);
  });

  it("a channel that stays at banner, or goes back up, retracts nothing", async () => {
    const { host, store, setFocused } = await readyHost();
    const agent = seedSession(store, "sess-1", "任务A");
    setFocused(false);
    permissionRequest(agent, "req-1");

    await setSettings(host, {
      levels: { permission: "banner", question: "off" },
    });
    expect(notifications()[0].close).not.toHaveBeenCalled();

    await setSettings(host, { sound: false });
    expect(notifications()[0].close).not.toHaveBeenCalled();
  });

  it("a platform without a Dock (Linux) neither throws nor loses the badge or the banner (scenario 6)", async () => {
    const dock = appMock.dock;
    appMock.__setDock(undefined);
    try {
      const { host, store, setFocused } = await readyHost();
      const agent = seedSession(store, "sess-1", "任务A");
      setFocused(false);
      await enableFlash(host);

      permissionRequest(agent, "req-1");

      expect(notifications()).toHaveLength(1);
      expect(badgeCalls()).toEqual([1]);
      expect(dock?.bounce).not.toHaveBeenCalled();
    } finally {
      appMock.__setDock(dock);
    }
  });

  it("a session deleted from elsewhere drops its notification and its badge too", async () => {
    const { host, store, setFocused } = await readyHost();
    const agent1 = seedSession(store, "sess-1", "任务A");
    setFocused(false);
    permissionRequest(agent1, "req-1");
    expect(badgeCalls()).toEqual([1]);
    // 远控页删掉了这条会话：pool 里的 agent 成了僵尸，任何读都回 Session not
    // found —— 桌面端是在「从侧边栏点它、活 agent 分支拉首屏消息」时发现的。
    await host.handleWebviewMessage({ command: "newSession" });
    seedConversation(lastAgent(), "sess-2");
    agent1.getMessages.mockRejectedValue(
      new Error("Session not found: sess-1"),
    );

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-1",
    });

    expect(store.getSessionIndex().some((e) => e.sessionId === "sess-1")).toBe(
      false,
    );
    expect(notifications()[0].close).toHaveBeenCalledTimes(1);
    expect(badgeCalls()).toEqual([1, 0]);
  });

  it("a confirmation that arrived while the window was focused loses its badge when its host is dropped", async () => {
    // 用户在场时远端会话来确认：角标 +1、无横幅、不闪（service 的在场分支）。
    // 此时 `active` 里没有它 —— SSH 断连 → dropHostAgents → closeHost 只能靠
    // service 自己扫 pending 计数，不然角标卡在 1 直到重启。
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    h.existingPaths.add("/remote/repo");
    const { host, win } = await readyHost(); // focused by default
    await host.handleWebviewMessage({
      command: "desktopSelectRemotePath",
      host: "prod",
      path: "/remote/repo",
    });
    await vi.waitFor(() => expect(h.closedHandlers).toHaveLength(1));
    const remoteAgent = lastAgent();
    registerAgentInIndex(remoteAgent);

    permissionRequest(remoteAgent, "req-1");

    expect(badgeCalls()).toEqual([1]);
    expect(notifications()).toHaveLength(0);
    expect(flashCalls(win)).toEqual([]);

    h.closedHandlers[0]();

    expect(badgeCalls()).toEqual([1, 0]);
  });

  it("setNotificationSettings still broadcasts the full state after a downgrade", async () => {
    const { host, rawSent } = await readyHost();

    await setSettings(host, { levels: { permission: "mark" } });

    expect(rawSent("desktopNotificationSettings").at(-1)).toEqual({
      command: "desktopNotificationSettings",
      levels: { ...ALL_BANNER, permission: "mark" },
      sound: "system",
      drawAttention: false,
    });
  });
});

// ---------------------------------------------------------------------------
// configuration / status / external links
// ---------------------------------------------------------------------------

describe("configuration and status", () => {
  it("getConfiguration replies with user preferences only (no host-storage keys)", async () => {
    const { host, store, sent } = createHost();
    store.setConfiguration({ serverUrl: "https://console.example.com" });

    await host.handleWebviewMessage({ command: "getConfiguration" });

    const payload = sent("configurationResponse").at(-1)!.configurationData;
    // 本地存储的键不进配置回包：服务地址随 authStatusResponse 下发；凭证管道已
    // 移除（spec sso-auth「IDE 宿主不再有直连免登录旁路」）。
    expect(payload).not.toHaveProperty("serverUrl");
    expect(payload).not.toHaveProperty("model");
    expect(payload).not.toHaveProperty("fastModel");
    expect(payload).not.toHaveProperty("apiKey");
    expect(payload).not.toHaveProperty("headers");
    expect(payload).not.toHaveProperty("baseURL");
  });

  it("updateConfiguration writes only user preferences, never host-storage keys", async () => {
    const { host, store, sent } = await readyHost();
    store.setConfiguration({ serverUrl: "https://console.example.com" });

    await host.handleWebviewMessage({
      command: "updateConfiguration",
      configurationData: { language: "English" },
    });

    // 用户偏好落 settings.json，宿主的本地存储（服务地址）原样不动。
    expect(store.getConfiguration()).toEqual({
      serverUrl: "https://console.example.com",
    });
    expect(sent("configurationUpdated")).toHaveLength(1);
    const payload = sent("configurationResponse").at(-1)!.configurationData;
    expect(payload).not.toHaveProperty("serverUrl");
    expect(payload).not.toHaveProperty("model");
    expect(payload).not.toHaveProperty("fastModel");
    expect(payload).not.toHaveProperty("apiKey");
    expect(payload).not.toHaveProperty("headers");
    expect(payload).not.toHaveProperty("baseURL");
  });

  /**
   * Regression（Bug #2115：设置页关掉「自动记忆」后仍记忆）：
   *
   * `autoMemoryEnabled` / `autoMemoryFrequency` 都是可选参数，任何一环漏传都不会
   * 编译报错，只在 SDK 侧静默回落到 settings.json / 默认值——开关看起来保存成功
   * 却不起作用。**PR-2 后这一环不再是 `updateConfig` 覆盖层**（那会永久遮蔽
   * settings.json），而是 `updateUserSettings` 落会话进程的用户级 settings.json：
   * 关闭状态（false）与轮次必须真的出现在发给 CLI 的参数里（不能被 `||` / 缺字段
   * 吞掉），且不得转而走 `updateConfig`。完整语义见下面
   * 「user preference save path and rebuild timing」describe。
   */
  it("updateConfiguration forwards the auto-memory toggle to the CLI, not as an updateConfig overlay", async () => {
    const { host } = await readyHost();

    await host.handleWebviewMessage({
      command: "updateConfiguration",
      configurationData: { autoMemoryEnabled: false, autoMemoryFrequency: 5 },
    });

    // 关闭状态必须原样落到会话进程的 settings.json（fake 的 `||` 会静默变 true）。
    expect(
      h.clientRequests
        .filter((r) => r.method === "updateUserSettings")
        .map((r) => r.params),
    ).toEqual([{ autoMemoryEnabled: false, autoMemoryFrequency: 5 }]);
    expect(lastAgent().updateConfig).not.toHaveBeenCalled();
  });

  it("updateConfiguration forwards the completion model / switch to the CLI (top-level keys)", async () => {
    const { host } = await readyHost();

    await host.handleWebviewMessage({
      command: "updateConfiguration",
      configurationData: {
        completionModel: "qwen2.5-coder",
        completionEnabled: false,
      },
    });

    // 与对话模型不同：补全模型/开关是配置文件里的**用户偏好键**（顶层
    // completionModel / completionEnabled，spec ui/code-completion.md 故事 4–5），
    // 故走 updateUserSettings；`false` 不得被吞掉。
    expect(
      h.clientRequests
        .filter((r) => r.method === "updateUserSettings")
        .map((r) => r.params),
    ).toEqual([{ completionModel: "qwen2.5-coder", completionEnabled: false }]);
    expect(lastAgent().updateConfig).not.toHaveBeenCalled();
  });

  it("updateConfiguration drops a blank completion model (clearing the dropdown writes nothing)", async () => {
    const { host } = await readyHost();

    await host.handleWebviewMessage({
      command: "updateConfiguration",
      configurationData: { completionModel: "  " },
    });

    // 空载荷 = 不改该键：写一个空模型名会让「显示未设置 ≡ 生效值」分叉。
    // （本宿主对空 patch 仍发一次 `updateUserSettings`——CLI 侧把空 patch 当
    // 「无差异保存」只回读、不落盘，故这里断言的是**载荷里没有该键**。）
    expect(
      h.clientRequests
        .filter((r) => r.method === "updateUserSettings")
        .map((r) => r.params),
    ).toEqual([{}]);
  });

  it("getStatus replies with app version, session id and workdir", async () => {
    const { host, sent } = await readyHost();
    await host.handleWebviewMessage({ command: "getStatus" });

    expect(sent("statusResponse")[0]).toMatchObject({
      version: "0.19.7",
      sessionId: "sess-1",
      workdir: "/work/a",
    });
  });

  it("getStatus keeps the session root workdir after bash cd drifts the working directory", async () => {
    const { host, sent } = await readyHost();
    // The agent ran `cd src` — the CLI broadcast workdirChange, which drifts
    // the agent's currentWorkdir. The /status popup must still report the
    // session root, not the subdir the agent cd'd into.
    const agent = lastAgent();
    agent.currentWorkdir = "/work/a/src";
    agent.callbacks.onWorkdirChange("/work/a/src");

    await host.handleWebviewMessage({ command: "getStatus" });

    expect(sent("statusResponse")[0]).toMatchObject({ workdir: "/work/a" });
  });

  it("openExternal allows https URLs (FR-008)", async () => {
    const { host, sent } = await readyHost();
    await host.handleWebviewMessage({
      command: "openExternal",
      url: "https://example.com",
    });
    expect(shell.openExternal).toHaveBeenCalledWith("https://example.com");
    // The browser coming forward is its own feedback — no toast on success.
    expect(sent("showToast")).toHaveLength(0);
  });

  it("openExternal reports a failure the user can see", async () => {
    const { host, sent } = await readyHost();
    vi.mocked(shell.openExternal).mockRejectedValueOnce(
      new Error("no browser"),
    );
    await host.handleWebviewMessage({
      command: "openExternal",
      url: "https://example.com",
    });
    expect(sent("showToast").at(-1)?.toast.message).toBe(
      "打开外部链接失败：no browser",
    );
  });

  it("openExternal refuses unexpected schemes", async () => {
    const { host, sent } = await readyHost();
    await host.handleWebviewMessage({
      command: "openExternal",
      url: "file:///etc/passwd",
    });
    expect(shell.openExternal).not.toHaveBeenCalled();
    expect(sent("showToast").at(-1)?.toast.message).toBe(
      "打开外部链接失败：链接无效",
    );
  });
});

// ---------------------------------------------------------------------------
// 用户偏好保存路径与重建时机
// (agent-config.md「设置实时重载」/「用户偏好的保存路径与重建时机」、
//  desktop-settings.md「设置页反馈语义」)
// ---------------------------------------------------------------------------

describe("user preference save path and rebuild timing", () => {
  /** 覆盖两个会话无关的用户设置 RPC（默认 handleClientRequest 对未知名返回 {}）。 */
  function stubUserSettingsRpc(handlers: {
    get?: Record<string, unknown>;
    update?: Record<string, unknown>;
  }) {
    const orig = h.handleClientRequest;
    h.handleClientRequest = (m: string, params?: unknown) => {
      if (m === "getUserSettings") return handlers.get ?? {};
      if (m === "updateUserSettings") return handlers.update ?? params ?? {};
      return orig(m, params);
    };
    return () => {
      h.handleClientRequest = orig;
    };
  }

  const rpcParams = (method: string) =>
    h.clientRequests.filter((r) => r.method === method).map((r) => r.params);

  /** 池内第 i 个 agent 的可变视图（isStreaming / queuedMessages 是模拟实例字段）。 */
  type MutableAgent = {
    isStreaming: boolean;
    queuedMessages: Array<{ id: string; text: string }>;
    updateConfig: ReturnType<typeof vi.fn>;
    abortMessage: ReturnType<typeof vi.fn>;
  };
  const agentAt = (index: number) =>
    h.agentInstances[index] as unknown as MutableAgent;

  /** 打开第二个 pane（新 agent 聚焦），返回新 pane 的 agent。 */
  async function openSecondPane(host: ReturnType<typeof createHost>["host"]) {
    const before = h.agentInstances.length;
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    await vi.waitFor(() => expect(h.agentInstances).toHaveLength(before + 1));
    return agentAt(before);
  }

  it("saving user preferences writes settings.json in the session process and never rebuilds", async () => {
    const { host, store, sent } = await readyHost();
    const agent = agentAt(0);
    // 会话正在流式输出且有待发送消息：保存用户偏好不得打断它。
    agent.isStreaming = true;
    agent.queuedMessages = [{ id: "q1", text: "排队消息" }];
    const readBack = {
      language: "English",
      contextLength: 200,
      autoMemoryEnabled: false,
      autoMemoryFrequency: 5,
    };
    const restore = stubUserSettingsRpc({ update: readBack, get: readBack });
    try {
      await host.handleWebviewMessage({
        command: "updateConfiguration",
        configurationData: { ...readBack },
      });
    } finally {
      restore();
    }

    // 用户偏好整体经 updateUserSettings 写入会话所在进程（远端即远端机器上的
    // ~/.wave/settings.json），进程内转换 K↔env.WAVE_CONTEXT_WINDOW。
    expect(rpcParams("updateUserSettings")).toEqual([readBack]);
    // 不重建任何会话：不下发覆盖层、不中止排队消息、不动流式状态。
    expect(agent.updateConfig).not.toHaveBeenCalled();
    expect(agent.abortMessage).not.toHaveBeenCalled();
    expect(agent.isStreaming).toBe(true);
    // 用户偏好不落桌面本地配置（落点唯一 = settings.json）；设置页也不再送
    // 本地存储键（服务地址），故本地存储保持为空。
    expect(store.getConfiguration()).toEqual({});
    // 回执立即给出：toast + configurationResponse 带会话进程读回的值。
    // 成功静默：即时提交没有提示（spec「设置页反馈语义」）。
    expect(shownToasts().filter((t) => t.message === "保存成功")).toHaveLength(
      0,
    );
    expect(
      sent("configurationResponse").at(-1)!.configurationData,
    ).toMatchObject(readBack);
    expect(sent("configurationError")).toHaveLength(0);
  });

  it("只带改动过的键的载荷：未提供的键不进 RPC patch（未设置态不落盘）", async () => {
    const { host, sent } = await readyHost();
    const agent = agentAt(0);
    const restore = stubUserSettingsRpc({ update: { language: "en-US" } });
    try {
      // 设置页的 diff 载荷：用户只改了语言（其余键仍处于未设置态）。
      await host.handleWebviewMessage({
        command: "updateConfiguration",
        configurationData: { language: "en-US" },
      });
    } finally {
      restore();
    }

    // 宿主不得给缺失键补默认值，否则「省略」会被翻译成一次写入——正是
    // 「进设置页随手保存一次，把系统环境里的 WAVE_CONTEXT_WINDOW 钉成
    // 200000」的成因（spec agent-config 边界说明「省略键 = 不改该键」）。
    // 断言键集而非仅取值：带 `undefined` 的键在 JSON 序列化时会被丢掉，只比取值
    // 的话「host 里又写回 `configData.contextLength ?? 200`」这类回归看不出来。
    const patch = rpcParams("updateUserSettings")[0] as object;
    expect(Object.keys(patch)).toEqual(["language"]);
    expect(patch).toEqual({ language: "en-US" });
    expect(agent.updateConfig).not.toHaveBeenCalled();
    expect(
      sent("configurationResponse").at(-1)!.configurationData,
    ).toMatchObject({ language: "en-US" });
  });

  it("空载荷（一个字都没改）→ RPC patch 为空键集，只回读不落盘", async () => {
    const { host, sent } = await readyHost();
    const restore = stubUserSettingsRpc({ update: {}, get: {} });
    try {
      await host.handleWebviewMessage({
        command: "updateConfiguration",
        configurationData: {},
      });
    } finally {
      restore();
    }

    // patch 里一个键都没有（CLI 侧「patch 为空只回读、不落盘」），回执照发。
    expect(rpcParams("updateUserSettings")).toEqual([{}]);
    expect(Object.keys(rpcParams("updateUserSettings")[0] as object)).toEqual(
      [],
    );
    // 成功静默：即时提交没有提示（spec「设置页反馈语义」）。
    expect(shownToasts().filter((t) => t.message === "保存成功")).toHaveLength(
      0,
    );
    // 回执照发（末尾一条；首次是启动时的窗口级推送）
    expect(
      sent("configurationResponse").at(-1)!.configurationData,
    ).toBeDefined();
    expect(sent("configurationError")).toHaveLength(0);
  });

  it("a no-diff save is still just a receipt: no rebuild, no queue drain", async () => {
    const { host } = await readyHost();
    const agent = agentAt(0);
    agent.queuedMessages = [{ id: "q1", text: "排队消息" }];
    const data = {
      language: "zh-CN",
      contextLength: 128,
      autoMemoryEnabled: true,
      autoMemoryFrequency: 10,
    };
    const restore = stubUserSettingsRpc({ update: data, get: data });
    try {
      await host.handleWebviewMessage({
        command: "updateConfiguration",
        configurationData: data,
      });
      await host.handleWebviewMessage({
        command: "updateConfiguration",
        configurationData: data,
      });
    } finally {
      restore();
    }

    expect(rpcParams("updateUserSettings")).toHaveLength(2);
    expect(agent.updateConfig).not.toHaveBeenCalled();
    expect(agent.abortMessage).not.toHaveBeenCalled();
    // 两次提交、两条都静默（成功不产生任何 toast）。
    expect(shownToasts().filter((t) => t.message === "保存成功")).toHaveLength(
      0,
    );
  });

  it("settings page values come from the session process, not host-private storage", async () => {
    const { host, store, sent } = await readyHost();
    const prefs = {
      language: "English",
      contextLength: 200,
      autoMemoryEnabled: false,
      autoMemoryFrequency: 5,
    };
    // 本地存储里放一份「不该出现在设置页」的服务地址（真实来源是 auth 域）。
    store.setConfiguration({ serverUrl: "https://console.example.com" });
    const restore = stubUserSettingsRpc({ get: prefs });
    try {
      await host.handleWebviewMessage({ command: "getConfiguration" });
    } finally {
      restore();
    }

    expect(h.clientRequests.some((r) => r.method === "getUserSettings")).toBe(
      true,
    );
    // 回包 = 会话进程读到的用户偏好，**不含**宿主本地存储键。
    expect(sent("configurationResponse").at(-1)!.configurationData).toEqual(
      prefs,
    );
    // 宿主本地存储里没有第二份用户偏好副本。
    expect(store.getConfiguration()).toEqual({
      serverUrl: "https://console.example.com",
    });
  });

  it("plugin change never rebuilds: busy sessions keep running, one pending toast (no prompt)", async () => {
    const { host, rawSent } = await readyHost();
    const pane1 = agentAt(0);
    pane1.isStreaming = true;
    const pane2 = await openSecondPane(host);

    await host.handleWebviewMessage({
      command: "setBuiltinPluginEnabled",
      pluginId: "sdd@builtin",
      enabled: true,
      scope: "user",
    });

    // 变更落盘只产生一次「待应用」信号 —— 一次强引导弹窗（spec plugin
    // 「插件变更提示」），不是一句会被忽略的 toast。
    expect(pendingPluginPrompts()).toBe(1);
    // 不重建任何会话：正在生成的回合不被打断、排队消息不清空。
    expect(pane1.updateConfig).not.toHaveBeenCalled();
    expect(pane2.updateConfig).not.toHaveBeenCalled();
    expect(pane1.isStreaming).toBe(true);
    // 重建确认框已整体废弃（spec「重建确认框已废止」）。
    expect(rawSent("desktopRebuildPrompt")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// update checks (FR-010)
// ---------------------------------------------------------------------------

describe("update checks without a serverUrl (logged out)", () => {
  it("stays silent on the automatic startup check when logged out", async () => {
    // 未登录（无 serverUrl）→ 不执行任何更新检查（2026-09-09 拍板），自动检查
    // 静默：既无 toast 也不触碰 electron-updater。
    await readyHost();
    expect(shownToasts()).toHaveLength(0);
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });

  it("checks nothing when a channel re-check arrives anyway — no trigger, no toast", async () => {
    // 应用里已没有手动检查入口（status 对话框的按钮已移除）；唯一还带用户反馈的
    // 触发是设置页的 Beta 开关，而它在未登录时置灰。防御性地直接派发命令也不得
    // 触碰 electron-updater，且不该凭空冒出一句「登录后可检查更新」。
    const { host } = await readyHost();
    await host.handleWebviewMessage({
      command: "setUpdateChannel",
      channel: "beta",
    });

    expect(autoUpdater.setFeedURL).not.toHaveBeenCalled();
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(shownToasts()).toHaveLength(0);
  });
});

describe("update checks with a configured serverUrl", () => {
  const SERVER = "https://codechat.example.com";

  // Like readyHost() but the serverUrl is in place BEFORE webviewReady, so the
  // one-shot automatic check takes the electron-updater path too.
  async function readyHostWithServerUrl() {
    const ctx = createHost();
    ctx.store.addRecentWorkdir({ host: "local", path: "/work/a" });
    h.existingPaths.add("/work/a");
    ctx.store.setConfiguration({ serverUrl: SERVER });
    await ctx.host.handleWebviewMessage({ command: "desktopReady" });
    await ctx.host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: "/work/a",
    });
    await ctx.host.handleWebviewMessage({ command: "webviewReady" });
    return ctx;
  }

  /** 启动自动检查是异步发起的：等到它真的打过 electron-updater 再断言。 */
  async function waitForStartupCheck() {
    await vi.waitFor(() => {
      expect(autoUpdater.checkForUpdates).toHaveBeenCalled();
    });
  }

  /** 触发器只剩自动路径；切换「接收 Beta 版更新」开关会即时重查一次（场景 3）。 */
  const recheck = (
    ctx: Awaited<ReturnType<typeof readyHostWithServerUrl>>,
    channel: "stable" | "beta" = "beta",
  ) => ctx.host.handleWebviewMessage({ command: "setUpdateChannel", channel });

  it("routes the automatic startup check through electron-updater against the codechat feed", async () => {
    vi.mocked(autoUpdater.checkForUpdates).mockResolvedValue({
      updateInfo: { version: "0.20.0", files: [], path: "wave-0.20.0.dmg" },
      isUpdateAvailable: true,
    } as never);
    await readyHostWithServerUrl();
    await waitForStartupCheck();

    expect(autoUpdater.setFeedURL).toHaveBeenCalledWith({
      provider: "generic",
      url: `${SERVER}/api/downloads/desktop/${
        process.platform === "win32" ? "win" : "mac"
      }/`,
    });
    // The electron-updater path is authoritative when logged in — no GitHub fallback.
  });

  it("keeps the card button-less while the download runs in the background (S0)", async () => {
    vi.mocked(autoUpdater.checkForUpdates).mockResolvedValue({
      updateInfo: { version: "0.20.0", files: [], path: "wave-0.20.0.dmg" },
      isUpdateAvailable: true,
    } as never);
    const ctx = await readyHostWithServerUrl();
    await waitForStartupCheck();

    for (const cb of auListeners["update-available"] ?? []) {
      cb({ version: "0.20.0", files: [], path: "wave-0.20.0.dmg" });
    }

    // 下载中不推任何可见状态：卡片没有 update → 不出现按钮。也不发 toast。
    expect(ctx.sent("desktopAccountInfo").at(-1)?.update).toBeNull();
    expect(shownToasts().some((t) => t.message.includes("发现新版本"))).toBe(
      false,
    );
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
  });

  it("update-downloaded pushes the ready snapshot that makes the 更新 button appear (S0 → S1)", async () => {
    vi.mocked(autoUpdater.checkForUpdates).mockResolvedValue({
      updateInfo: { version: "0.20.0", files: [], path: "wave-0.20.0.dmg" },
      isUpdateAvailable: true,
    } as never);
    const ctx = await readyHostWithServerUrl();
    await waitForStartupCheck();

    for (const cb of auListeners["update-available"] ?? []) {
      cb({ version: "0.20.0", releaseNotes: "- 修复更新按钮卡在下载中\n" });
    }
    expect(ctx.sent("desktopAccountInfo").at(-1)?.update).toBeNull();

    // update-downloaded 不带记录时，沿用检查阶段同一版本的记录（确认框唯一该
    // 展示它的那一屏不能丢）。
    for (const cb of auListeners["update-downloaded"] ?? []) {
      cb({ version: "0.20.0", files: [], path: "wave-0.20.0.dmg" });
    }
    expect(ctx.sent("desktopAccountInfo").at(-1)?.update).toEqual({
      available: true,
      version: "0.20.0",
      releaseNotes: [{ version: "0.20.0", note: "- 修复更新按钮卡在下载中" }],
    });
  });

  it("a re-check or a repeated update-downloaded must not downgrade the ready state", async () => {
    vi.mocked(autoUpdater.checkForUpdates).mockResolvedValue({
      updateInfo: { version: "0.20.0", files: [], path: "wave-0.20.0.dmg" },
      isUpdateAvailable: true,
    } as never);
    const ctx = await readyHostWithServerUrl();
    await waitForStartupCheck();

    for (const cb of auListeners["update-available"] ?? []) {
      cb({ version: "0.20.0" });
    }
    for (const cb of auListeners["update-downloaded"] ?? []) {
      cb({ version: "0.20.0", files: [], path: "wave-0.20.0.dmg" });
    }
    const readyPush = ctx.sent("desktopAccountInfo").length;

    // 就绪后再查一次（轮询 / 开关重查）：按钮保持出现，且不重复推快照。
    await recheck(ctx);
    for (const cb of auListeners["update-available"] ?? []) {
      cb({ version: "0.20.0" });
    }
    for (const cb of auListeners["update-downloaded"] ?? []) {
      cb({ version: "0.20.0", files: [], path: "wave-0.20.0.dmg" });
    }
    expect(ctx.sent("desktopAccountInfo").length).toBe(readyPush);
    expect(ctx.sent("desktopAccountInfo").at(-1)?.update).toMatchObject({
      available: true,
      version: "0.20.0",
    });
  });

  it("desktopUpdateRestart resets the state and quits to install (S3)", async () => {
    vi.mocked(autoUpdater.checkForUpdates).mockResolvedValue({
      updateInfo: { version: "0.20.0", files: [], path: "wave-0.20.0.dmg" },
      isUpdateAvailable: true,
    } as never);
    const ctx = await readyHostWithServerUrl();
    await waitForStartupCheck();

    for (const cb of auListeners["update-available"] ?? []) {
      cb({ version: "0.20.0" });
    }
    for (const cb of auListeners["update-downloaded"] ?? []) {
      cb({ version: "0.20.0" });
    }

    await ctx.host.handleWebviewMessage({ command: "desktopUpdateRestart" });

    expect(ctx.sent("desktopAccountInfo").at(-1)?.update).toBeNull();
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    // quitAndInstall 直连宿主，不再经 toast action / 原生对话框。
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it("desktopUpdateRestart installs right away even with sessions running, and skips the quit confirm", async () => {
    vi.mocked(autoUpdater.checkForUpdates).mockResolvedValue({
      updateInfo: { version: "0.20.0", files: [], path: "wave-0.20.0.dmg" },
      isUpdateAvailable: true,
    } as never);
    const ctx = await readyHostWithServerUrl();
    const agent = seedConversation(lastAgent(), "sess-1");
    agent.isStreaming = true;
    await waitForStartupCheck();
    for (const cb of auListeners["update-available"] ?? []) {
      cb({ version: "0.20.0" });
    }
    for (const cb of auListeners["update-downloaded"] ?? []) {
      cb({ version: "0.20.0" });
    }

    await ctx.host.handleWebviewMessage({ command: "desktopUpdateRestart" });

    // 用户在确认框里点的「立即重启」就是知情下的强制重启：宿主照办，不再等会话结束。
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(ctx.sent("desktopAccountInfo").at(-1)?.update).toBeNull();
    // 同一次退出不再走退出确认框（一次性的标记，取走即清）。
    expect(ctx.host.consumeUpdateRestartQuit()).toBe(true);
    expect(ctx.host.consumeUpdateRestartQuit()).toBe(false);
  });

  it("counts only local running sessions (远端会话不算退出确认的判据)", async () => {
    // 连接条目在构造时一次性载入（升级导入 + 应用自有的连接库），所以 config
    // 里的主机必须在建宿主之前就位。
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host } = await readyHostWithServerUrl();
    const local = seedConversation(lastAgent(), "sess-1");
    local.isStreaming = true;
    expect(host.countRunningLocalSessions()).toBe(1);

    // 远端 host 上的会话在远端 daemon 里跑：退出/重启都不会打断它。
    await host.handleWebviewMessage({
      command: "desktopSelectRemotePath",
      host: "prod",
      path: "/remote/repo",
    });
    await vi.waitFor(() => expect(h.closedHandlers).toHaveLength(1));
    const remote = lastAgent();
    remote.isStreaming = true;

    expect(host.countRunningLocalSessions()).toBe(1);
    local.isStreaming = false;
    expect(host.countRunningLocalSessions()).toBe(0);
  });

  it("a failed download keeps the card button-less and only logs (S0)", async () => {
    vi.mocked(autoUpdater.checkForUpdates).mockResolvedValue({
      updateInfo: { version: "0.20.0", files: [], path: "wave-0.20.0.dmg" },
      isUpdateAvailable: true,
    } as never);
    const ctx = await readyHostWithServerUrl();
    await waitForStartupCheck();

    for (const cb of auListeners["update-available"] ?? []) {
      cb({ version: "0.20.0" });
    }
    const beforeError = ctx.sent("desktopAccountInfo").length;
    for (const cb of auListeners["error"] ?? []) {
      cb(new Error("download failed"));
    }

    // 失败不推任何可点状态（不推快照、不弹手动下载页 toast），等下次检查重试。
    expect(ctx.sent("desktopAccountInfo").length).toBe(beforeError);
    expect(ctx.sent("desktopAccountInfo").at(-1)?.update).toBeNull();
    expect(
      shownToasts().filter((n) => n.message.includes("0.20.0")),
    ).toHaveLength(0);
  });

  it("a ready-state error is ignored — restart stays the user's call", async () => {
    vi.mocked(autoUpdater.checkForUpdates).mockResolvedValue({
      updateInfo: { version: "0.20.0", files: [], path: "wave-0.20.0.dmg" },
      isUpdateAvailable: true,
    } as never);
    const ctx = await readyHostWithServerUrl();
    await waitForStartupCheck();

    for (const cb of auListeners["update-available"] ?? []) {
      cb({ version: "0.20.0" });
    }
    for (const cb of auListeners["update-downloaded"] ?? []) {
      cb({ version: "0.20.0" });
    }
    for (const cb of auListeners["error"] ?? []) {
      cb(new Error("Code signature did not pass validation"));
    }

    expect(ctx.sent("desktopAccountInfo").at(-1)?.update).toMatchObject({
      available: true,
      version: "0.20.0",
    });
    expect(shownToasts().some((t) => t.message.includes("发现新版本"))).toBe(
      false,
    );
  });

  it("runs an automatic check once after the first webviewReady (logged in)", async () => {
    await readyHostWithServerUrl();
    await waitForStartupCheck();
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it("a failed startup check is silent; the beta switch surfaces it once", async () => {
    vi.mocked(autoUpdater.checkForUpdates).mockRejectedValue(
      new Error("ECONNREFUSED"),
    );
    const ctx = await readyHostWithServerUrl();
    await waitForStartupCheck();

    // 自动检查失败静默（场景 5）。
    expect(
      shownToasts().filter((n) => n.message.includes("检查更新失败")),
    ).toHaveLength(0);

    // 唯一带反馈的重查：用户刚拨了「接收 Beta 版更新」开关。
    await recheck(ctx);
    const toasts = shownToasts().filter((n) =>
      n.message.includes("检查更新失败"),
    );
    expect(toasts).toHaveLength(1);
    expect(ctx.sent("desktopAccountInfo").at(-1)?.update).toBeNull();
    vi.mocked(autoUpdater.checkForUpdates).mockResolvedValue(null);
  });

  it('says "already latest" via a toast when the beta switch re-checks and finds nothing', async () => {
    vi.mocked(autoUpdater.checkForUpdates).mockResolvedValue({
      updateInfo: { version: "0.19.7", files: [], path: "wave-0.19.7.dmg" },
      isUpdateAvailable: false,
    } as never);
    const ctx = await readyHostWithServerUrl();
    await waitForStartupCheck();

    // The one-shot automatic check stays silent on no-update.
    expect(
      shownToasts().filter((n) => n.message.includes("已是最新")),
    ).toHaveLength(0);

    // 拨到 beta → 即时重查 → 同版本 → 提示「当前已是最新版本」。
    await recheck(ctx);
    const toasts = shownToasts().filter((n) => n.message.includes("已是最新"));
    expect(toasts).toHaveLength(1);
  });

  it("closing the beta switch reports 正式版发布后将自动更新 when the feed lags the installed version", async () => {
    // app.getVersion() = 0.19.7；stable feed 只到 0.19.0（曾接收测试版、正式未
    // 追平）→ 不降级、不改查 beta feed，提示等待正式发布（场景 5）。
    vi.mocked(autoUpdater.checkForUpdates).mockResolvedValue({
      updateInfo: { version: "0.19.0", files: [], path: "wave-0.19.0.dmg" },
      isUpdateAvailable: false,
    } as never);
    const ctx = createHost();
    ctx.store.addRecentWorkdir({ host: "local", path: "/work/a" });
    h.existingPaths.add("/work/a");
    ctx.store.setConfiguration({ serverUrl: SERVER });
    ctx.store.setUpdateChannel("beta");
    await ctx.host.handleWebviewMessage({ command: "desktopReady" });
    await ctx.host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: "/work/a",
    });
    await ctx.host.handleWebviewMessage({ command: "webviewReady" });
    await waitForStartupCheck();

    await recheck(ctx, "stable");

    const toasts = shownToasts().filter((n) =>
      n.message.includes("正式版发布后将自动更新"),
    );
    expect(toasts).toHaveLength(1);
    expect(shownToasts().some((n) => n.message.includes("已是最新"))).toBe(
      false,
    );
  });

  it("pane-scoped setInitialState omits the window-level fields", async () => {
    // 回归锁：分屏下渲染设置页的是 root 实例，而 root 不消费带 paneId 的快照
    // （forThisPane）——theme/updateChannel/configurationData 一旦进了 pane 快照
    // 就永远送不到设置页（「接收 Beta 版更新」重启后回落的根因）。它们只走
    // pushAppLevelState 的未打标签消息。
    const { sent } = await readyHostWithServerUrl();
    const snapshot = sent("setInitialState")[0];
    expect(snapshot).not.toHaveProperty("updateChannel");
    expect(snapshot).not.toHaveProperty("theme");
    expect(snapshot).not.toHaveProperty("configurationData");
  });

  it("broadcasts the persisted preferences at startup (重启后保持)", async () => {
    // 窗口级数据走未打标签的消息：启动时与「用户切换」同一条通道下发一次，设置页
    // 才能显示已落盘的真实值（spec desktop-distribution「接收 Beta 版更新」场景 3：
    // 持久化并重启后保持）。
    const ctx = createHost();
    ctx.store.addRecentWorkdir({ host: "local", path: "/work/a" });
    h.existingPaths.add("/work/a");
    ctx.store.setConfiguration({ serverUrl: SERVER });
    h.authServerUrl = SERVER;
    ctx.store.setUpdateChannel("beta");
    ctx.store.setThemeSource("dark");
    await ctx.host.handleWebviewMessage({ command: "desktopReady" });
    await ctx.host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: "/work/a",
    });
    await ctx.host.handleWebviewMessage({ command: "webviewReady" });

    const channels = ctx.sent("desktopUpdateChannel");
    expect(channels[channels.length - 1]).toMatchObject({ channel: "beta" });
    const themes = ctx.sent("desktopThemeSource");
    expect(themes[themes.length - 1]).toMatchObject({ source: "dark" });
    // 未打标签（窗口级）——root 实例才收得到
    expect(themes[themes.length - 1]).not.toHaveProperty("paneId");
    expect(channels[channels.length - 1]).not.toHaveProperty("paneId");
    // 服务地址随**认证响应**窗口级下发（不是配置回包）：账户卡片的「控制台 /
    // 帮助文档」在设置页打开前就可用。
    const auths = ctx.sent("authStatusResponse");
    expect(auths[auths.length - 1]).toMatchObject({ serverUrl: SERVER });
    expect(auths[auths.length - 1]).not.toHaveProperty("paneId");
    // 全局配置同样窗口级下发，但只承载用户偏好（模型 / 服务地址都不在里面）。
    const config = ctx.sent("configurationResponse");
    expect(config[config.length - 1]).not.toHaveProperty("paneId");
    expect(config[config.length - 1].configurationData).not.toHaveProperty(
      "serverUrl",
    );
  });

  it("setUpdateChannel persists, broadcasts and re-checks against the beta feed", async () => {
    vi.mocked(autoUpdater.checkForUpdates).mockResolvedValue({
      updateInfo: { version: "0.20.0", files: [], path: "wave-0.20.0.dmg" },
      isUpdateAvailable: true,
    } as never);
    const ctx = await readyHostWithServerUrl();
    const platformDir = process.platform === "win32" ? "win" : "mac";
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1); // 启动自动检查（stable）
    expect(autoUpdater.setFeedURL).toHaveBeenLastCalledWith({
      provider: "generic",
      url: `${SERVER}/api/downloads/desktop/${platformDir}/`,
    });

    await ctx.host.handleWebviewMessage({
      command: "setUpdateChannel",
      channel: "beta",
    });

    expect(ctx.store.getUpdateChannel()).toBe("beta");
    const broadcasts = ctx.sent("desktopUpdateChannel");
    expect(broadcasts[broadcasts.length - 1]).toMatchObject({
      channel: "beta",
    });
    // 切换即时重查（spec 场景 3）→ 命中 desktop-beta feed
    expect(autoUpdater.setFeedURL).toHaveBeenLastCalledWith({
      provider: "generic",
      url: `${SERVER}/api/downloads/desktop-beta/${platformDir}/`,
    });
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it("setUpdateChannel falls back to stable for malformed input", async () => {
    const { host, store } = createHost();
    await host.handleWebviewMessage({ command: "desktopReady" });

    await host.handleWebviewMessage({
      command: "setUpdateChannel",
      channel: "neon",
    });
    expect(store.getUpdateChannel()).toBe("stable");
  });
});

// ---------------------------------------------------------------------------
// periodic update polling (spec desktop-distribution「桌面端自动更新」场景 11)
// ---------------------------------------------------------------------------

describe("periodic update polling", () => {
  const SERVER = "https://codechat.example.com";
  const POLL_MS = 60 * 60 * 1000;
  const pollIntervalField = DesktopHost as unknown as {
    updatePollIntervalMs: number;
  };

  /** Shrink the poll interval for a test; returns a restore fn for the finally. */
  function setPollInterval(ms: number): () => void {
    const original = pollIntervalField.updatePollIntervalMs;
    pollIntervalField.updatePollIntervalMs = ms;
    return () => {
      pollIntervalField.updatePollIntervalMs = original;
    };
  }

  // Like readyHost() but the serverUrl is in place BEFORE webviewReady so both
  // the one-shot startup check and the poll timer take the updater path.
  async function readyHostWithServerUrl() {
    const ctx = createHost();
    ctx.store.addRecentWorkdir({ host: "local", path: "/work/a" });
    h.existingPaths.add("/work/a");
    ctx.store.setConfiguration({ serverUrl: SERVER });
    await ctx.host.handleWebviewMessage({ command: "desktopReady" });
    await ctx.host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: "/work/a",
    });
    await ctx.host.handleWebviewMessage({ command: "webviewReady" });
    return ctx;
  }

  it("defaults the interval to 1 hour (spec 场景 11 首版取值)", () => {
    expect(pollIntervalField.updatePollIntervalMs).toBe(POLL_MS);
  });

  it("re-checks on each interval and stops after dispose", async () => {
    const restore = setPollInterval(POLL_MS);
    vi.useFakeTimers();
    try {
      const ctx = await readyHostWithServerUrl();
      // 启动那次「只跑一次」检查已经跑过（与轮询相互独立）。
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(POLL_MS);
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);

      vi.advanceTimersByTime(POLL_MS);
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);

      // dispose 后轮询停止：不得留下悬挂定时器再触发检查。
      await ctx.host.dispose();
      vi.advanceTimersByTime(POLL_MS * 5);
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
      restore();
    }
  });

  it("does not fire before the interval elapses and never doubles the startup check", async () => {
    const restore = setPollInterval(POLL_MS);
    vi.useFakeTimers();
    try {
      await readyHostWithServerUrl();
      // 启动检查只跑一次（updateCheckTriggered 语义不变），轮询间隔未到不触发。
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(POLL_MS - 1);
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      restore();
    }
  });

  it("a repeat webviewReady does not stack a second poll timer", async () => {
    const restore = setPollInterval(POLL_MS);
    vi.useFakeTimers();
    try {
      const ctx = await readyHostWithServerUrl();
      await ctx.host.handleWebviewMessage({ command: "webviewReady" });
      // 启动检查仍只一次；重复 ready 不得叠加出第二个轮询定时器。
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(POLL_MS);
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      restore();
    }
  });

  it("polling stays silent on a failed check (like the startup check)", async () => {
    const restore = setPollInterval(POLL_MS);
    vi.useFakeTimers();
    try {
      await readyHostWithServerUrl();
      vi.mocked(autoUpdater.checkForUpdates).mockRejectedValue(
        new Error("ECONNREFUSED"),
      );

      // 异步推进并 flush：轮询触发的检查链路完整跑完。
      await vi.advanceTimersByTimeAsync(POLL_MS);

      // 非手动检查失败不 toast（场景 5：自动检查静默）。
      expect(
        shownToasts().filter((n) => n.message.includes("检查更新失败")),
      ).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      restore();
    }
  });
});

describe("account card (desktopAccountInfo)", () => {
  /**
   * 生效套餐（计费结论形态甲，codechat `GET /api/v1/account` → `billing`）：本月不
   * 限额、本周 1 分，2027-03-01 到期 —— 只用于断言宿主原样透传，不做卡片侧解读。
   */
  const planBilling = {
    mode: "plan",
    plan: {
      monthUsed: 0,
      monthLimit: null,
      weekUsed: 1,
      weekLimit: 100,
      expireDate: "2027-03-01",
    },
  };

  /** getAuthStatus/getAccountInfo/login return rich payloads (email + usage). */
  function stubAccountRpc(
    user: { id: string; email: string },
    account: { billing: unknown; apiQuota: unknown },
    authenticated: boolean,
  ): () => void {
    const orig = h.handleClientRequest;
    h.handleClientRequest = (m: string, params?: unknown) => {
      if (m === "getAuthStatus")
        return {
          isAuthenticated: authenticated,
          user,
          serverUrl: h.authServerUrl,
        };
      if (m === "getAccountInfo") return account;
      if (m === "login") return { user };
      return orig(m, params);
    };
    return () => {
      h.handleClientRequest = orig;
    };
  }

  /**
   * 数一数接下来发生了多少次 `getAccountInfo`（用量核对）：60s 轮询删除后，这条
   * RPC 只该在「登录 / 切主机 / webview 就绪 / 打开用量浮层」时出现。
   */
  function countAccountQueries(): { calls: () => number; restore: () => void } {
    const orig = h.handleClientRequest;
    let calls = 0;
    h.handleClientRequest = (m: string, params?: unknown) => {
      if (m === "getAccountInfo") calls += 1;
      return orig(m, params);
    };
    return {
      calls: () => calls,
      restore: () => {
        h.handleClientRequest = orig;
      },
    };
  }

  it("pushes the account card on webviewReady with the auth user and usage", async () => {
    const restore = stubAccountRpc(
      { id: "u1", email: "alice@example.com" },
      {
        billing: planBilling,
        apiQuota: { limit: null, used: 1.15314 },
      },
      true,
    );
    const { sent } = await readyHost();

    await vi.waitFor(() => {
      const card = sent("desktopAccountInfo").at(-1);
      expect(card).toMatchObject({
        isAuthenticated: true,
        user: { id: "u1", email: "alice@example.com" },
        billing: planBilling,
        apiQuota: { limit: null, used: 1.15314 },
      });
    });
    restore();
  });

  it("forwards a gateway credential to both the account card and authStatusResponse", async () => {
    // 凭据形态由 CLI 算（spec desktop-account「认证方式」），宿主只透传：卡片形态
    // 与发送入口判据都读它 —— 漏掉这一跳，配了 WAVE_API_KEY 的人会被渲染成
    // 「未登录 + 登录按钮」。
    const credential = {
      kind: "gateway",
      gateway: { host: "api.example.com" },
    };
    const orig = h.handleClientRequest;
    h.handleClientRequest = (m: string, params?: unknown) => {
      if (m === "getAuthStatus")
        return {
          isAuthenticated: false,
          credential,
          serverUrl: h.authServerUrl,
        };
      if (m === "getAccountInfo") return { billing: null, apiQuota: null };
      return orig(m, params);
    };

    const { sent } = await readyHost();

    await vi.waitFor(() => {
      expect(sent("desktopAccountInfo").at(-1)).toMatchObject({
        isAuthenticated: false,
        credential,
      });
    });
    expect(sent("authStatusResponse").at(-1)).toMatchObject({
      isAuthenticated: false,
      credential,
    });
    h.handleClientRequest = orig;
  });

  it("keeps the last successful usage when the getAccountInfo RPC fails (spec 场景 9)", async () => {
    const restoreStub = stubAccountRpc(
      { id: "u1", email: "alice@example.com" },
      {
        billing: planBilling,
        apiQuota: { limit: null, used: 1 },
      },
      true,
    );
    const { host, sent } = await readyHost();
    await vi.waitFor(() => {
      expect(sent("desktopAccountInfo").at(-1)).toMatchObject({
        billing: planBilling,
      });
    });

    // The next usage query fails (401/网络) — the card keeps the last data.
    const restore = failRpc("getAccountInfo", "Account query failed (401)");
    await host.dispose();
    restore();
    // Re-seed via a fresh webviewReady on a new host: pushInitialState's usage
    // refresh now fails, but the card must keep the previously cached usage.
    const restore2 = failRpc("getAccountInfo", "Account query failed (401)");
    h.authStatusResults = [true];
    await host.handleWebviewMessage({ command: "webviewReady" });
    restore2();

    await vi.waitFor(() => {
      const card = sent("desktopAccountInfo").at(-1);
      expect(card).toMatchObject({
        isAuthenticated: true,
        billing: planBilling,
        apiQuota: { limit: null, used: 1 },
      });
    });
    restoreStub();
  });

  it("seeds the account card on login and fetches usage", async () => {
    const restore = stubAccountRpc(
      { id: "u1", email: "carol@example.com" },
      {
        billing: planBilling,
        apiQuota: { limit: null, used: 0 },
      },
      false,
    );
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({ command: "login" });

    await vi.waitFor(() => {
      const card = sent("desktopAccountInfo").at(-1);
      expect(card).toMatchObject({
        isAuthenticated: true,
        user: { id: "u1", email: "carol@example.com" },
        billing: planBilling,
      });
    });
    restore();
  });

  it("额度头驱动卡片：响应里带 x-codechat-quota-* 就推送新读数（spec 场景 1）", async () => {
    const restoreStub = stubAccountRpc(
      { id: "u1", email: "alice@example.com" },
      { billing: planBilling, apiQuota: { limit: null, used: 1 } },
      true,
    );
    const { sent } = await readyHost();
    await vi.waitFor(() => {
      expect(sent("desktopAccountInfo").at(-1)).toMatchObject({
        billing: planBilling,
      });
    });

    // 一次模型调用的响应（成功路径）：头里是本次调用前的额度读数。
    lastAgent().callbacks.onQuotaHeaders({
      "x-codechat-quota-status": "allowed",
      "x-codechat-quota-weekly-used": "50",
      "x-codechat-quota-weekly-limit": "100",
      "x-codechat-quota-monthly-used": "600",
      "x-codechat-quota-monthly-limit": "1000",
      "x-codechat-quota-plan-expire": "2027-03-01",
    });

    expect(sent("desktopAccountInfo").at(-1)).toMatchObject({
      isAuthenticated: true,
      billing: {
        mode: "plan",
        plan: {
          monthUsed: 600,
          monthLimit: 1000,
          weekUsed: 50,
          weekLimit: 100,
          expireDate: "2027-03-01",
        },
      },
      // 头里没发 api-*（ok_plan 路径不查余额）⇒ 保留上次已知的余额维度。
      apiQuota: { limit: null, used: 1 },
    });
    restoreStub();
  });

  it("被阻断的错误响应同样刷新读数（spec 场景 2）", async () => {
    const restoreStub = stubAccountRpc(
      { id: "u1", email: "alice@example.com" },
      { billing: planBilling, apiQuota: { limit: 20, used: 2 } },
      true,
    );
    const { sent } = await readyHost();
    await vi.waitFor(() => {
      expect(sent("desktopAccountInfo").at(-1)).toMatchObject({
        billing: planBilling,
      });
    });

    // 402 阻断：错误路径的头与成功路径同等对待。
    lastAgent().callbacks.onQuotaHeaders({
      "x-codechat-quota-status": "rejected",
      "x-codechat-quota-code": "USER_QUOTA_ZERO",
      "x-codechat-quota-api-limit": "20",
      "x-codechat-quota-api-used": "20",
    });

    expect(sent("desktopAccountInfo").at(-1)).toMatchObject({
      billing: {
        mode: "blocked",
        code: "USER_QUOTA_ZERO",
        // 头里没发套餐字段（老服务端）⇒ 沿用上一次已知的套餐事实：套餐维度回落成
        // 上次那一份，而不是把 402 的积分文案挂上去（缺陷单 3525819196034816）。
        plan: planBilling.plan,
      },
      apiQuota: { limit: 20, used: 20 },
    });
    restoreStub();
  });

  it("没有额度头 → 不更新、不额外请求（spec 场景 6）", async () => {
    const restoreStub = stubAccountRpc(
      { id: "u1", email: "alice@example.com" },
      { billing: planBilling, apiQuota: { limit: 10, used: 3 } },
      true,
    );
    const { sent } = await readyHost();
    await vi.waitFor(() => {
      expect(sent("desktopAccountInfo").at(-1)).toMatchObject({
        billing: planBilling,
      });
    });
    const pushes = sent("desktopAccountInfo").length;
    const queries = countAccountQueries();

    // 私有化 / 自定义网关 / 中间层剥掉自定义头：这次响应没有新信息。
    lastAgent().callbacks.onQuotaHeaders({
      "content-type": "application/json",
    });

    expect(sent("desktopAccountInfo")).toHaveLength(pushes);
    expect(queries.calls()).toBe(0);
    queries.restore();
    restoreStub();
  });

  it("打开用量浮层时核对一次（desktopRefreshAccountUsage，spec 场景 4）", async () => {
    const account = {
      billing: planBilling as unknown,
      apiQuota: { limit: 10, used: 3 } as unknown,
    };
    const restoreStub = stubAccountRpc(
      { id: "u1", email: "alice@example.com" },
      account,
      true,
    );
    const { host, sent } = await readyHost();
    await vi.waitFor(() => {
      expect(sent("desktopAccountInfo").at(-1)).toMatchObject({
        billing: planBilling,
      });
    });

    // 账户接口知道头部看不到的那部分（到期日 / 企业池 / 余额）。
    account.billing = {
      mode: "api",
      reason: "no_plan",
      plan: { expireDate: "2025-01-01" },
    };
    account.apiQuota = { limit: 10, used: 9.5 };
    const queries = countAccountQueries();

    await host.handleWebviewMessage({ command: "desktopRefreshAccountUsage" });

    expect(queries.calls()).toBe(1);
    expect(sent("desktopAccountInfo").at(-1)).toMatchObject({
      billing: {
        mode: "api",
        reason: "no_plan",
        plan: { expireDate: "2025-01-01" },
      },
      apiQuota: { limit: 10, used: 9.5 },
    });
    queries.restore();
    restoreStub();
  });

  it("登录后不再周期性请求账户接口（60s 轮询已删除，spec 场景 5）", async () => {
    const restoreStub = stubAccountRpc(
      { id: "u1", email: "alice@example.com" },
      { billing: planBilling, apiQuota: { limit: null, used: 1 } },
      true,
    );
    const { sent } = await readyHost();
    await vi.waitFor(() => {
      expect(sent("desktopAccountInfo").at(-1)).toMatchObject({
        billing: planBilling,
      });
    });

    const queries = countAccountQueries();
    // 走满两个原来的轮询周期（60s × 2）：刷新源只剩「状态变化 / 响应头 /
    // 打开浮层核对」，定时器不该再打账户接口。
    vi.useFakeTimers();
    try {
      await vi.advanceTimersByTimeAsync(125_000);
    } finally {
      vi.useRealTimers();
    }
    expect(queries.calls()).toBe(0);
    queries.restore();
    restoreStub();
  });

  it("登录进行中再点「登录」不会起第二轮授权（PM 3500343150983424）", async () => {
    const orig = h.handleClientRequest;
    let loginCalls = 0;
    let releaseLogin: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseLogin = resolve;
    });
    h.handleClientRequest = async (m: string, params?: unknown) => {
      if (m === "login") {
        loginCalls += 1;
        await gate;
        return { user: { id: "u1", email: "a@b.com" } };
      }
      if (m === "getAccountInfo") return { billing: null, apiQuota: null };
      return orig(m, params);
    };
    const { host, sent } = await readyHost();

    // 授权还没回到本地回调时又点了一次：第二次不应再起一套登录流程
    // （新的回调 server + 又一次全量 agent 重建）。
    const first = host.handleWebviewMessage({ command: "login" });
    const second = host.handleWebviewMessage({ command: "login" });
    await vi.waitFor(() => expect(loginCalls).toBe(1));

    releaseLogin();
    await Promise.all([first, second]);

    expect(loginCalls).toBe(1);
    expect(sent("loginResponse")).toHaveLength(1);
    h.handleClientRequest = orig;
  });

  it("登录成功后推送的卡片带 sso 凭据（否则卡片停在登录按钮）", async () => {
    // 登录前的那次 getAuthStatus 留下 `none`（无网关），登录成功后的推送若沿用
    // 它，webview 会按凭据形态把卡片渲染回「登录」按钮——客户端表现就是「登录
    // 成功后要等很久按钮才变成用户」。
    const orig = h.handleClientRequest;
    h.handleClientRequest = (m: string, params?: unknown) => {
      if (m === "getAuthStatus")
        return {
          isAuthenticated: false,
          credential: { kind: "none" },
          user: null,
          serverUrl: h.authServerUrl,
        };
      if (m === "getAccountInfo") return { billing: null, apiQuota: null };
      if (m === "login") return { user: { id: "u1", email: "a@b.com" } };
      return orig(m, params);
    };
    const { host, sent } = await readyHost();
    await vi.waitFor(() =>
      expect(sent("desktopAccountInfo").at(-1)).toMatchObject({
        isAuthenticated: false,
      }),
    );

    await host.handleWebviewMessage({ command: "login" });

    expect(sent("desktopAccountInfo").at(-1)).toMatchObject({
      isAuthenticated: true,
      user: { id: "u1", email: "a@b.com" },
      credential: { kind: "sso", gateway: null },
    });
    h.handleClientRequest = orig;
  });

  it("登录失败时除了回包还给一条 toast（失败分支 webview 不处理）", async () => {
    const orig = h.handleClientRequest;
    h.handleClientRequest = (m: string, params?: unknown) => {
      if (m === "login") throw new Error("授权码已失效，请重新登录");
      if (m === "getAccountInfo") return { billing: null, apiQuota: null };
      return orig(m, params);
    };
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({ command: "login" });

    // 回包照旧（成功/失败的信封不变）。
    expect(sent("loginResponse").at(-1)).toMatchObject({
      success: false,
      error: "授权码已失效，请重新登录",
    });
    // webview 只处理 success 分支，所以提示必须由宿主自己给。
    const toasts = sent("showToast").filter((m) =>
      String(m.toast.message).startsWith("登录失败"),
    );
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.toast.type).toBe("error");
    expect(toasts[0]?.toast.message).toBe("登录失败：授权码已失效，请重新登录");
    h.handleClientRequest = orig;
  });

  it("过长的失败原因截断到一句话，且保留尾部（真实原因在末尾）", async () => {
    const orig = h.handleClientRequest;
    const long = `${"前置噪音 ".repeat(60)}Caused by: 无法连接授权服务`;
    h.handleClientRequest = (m: string, params?: unknown) => {
      if (m === "login") throw new Error(`登录请求失败\n${long}`);
      if (m === "getAccountInfo") return { billing: null, apiQuota: null };
      return orig(m, params);
    };
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({ command: "login" });

    const message = String(
      sent("showToast").find((m) =>
        String(m.toast.message).startsWith("登录失败"),
      )?.toast.message,
    );
    // 折成一行、总长可控（前缀 + 200 字符），尾部原因还在。
    expect(message).not.toContain("\n");
    expect(message.endsWith("Caused by: 无法连接授权服务")).toBe(true);
    expect(message.length).toBeLessThanOrEqual("登录失败：…".length + 200);
    h.handleClientRequest = orig;
  });

  it("clears the account card on logout", async () => {
    const restore = stubAccountRpc(
      { id: "u1", email: "bob@example.com" },
      {
        billing: planBilling,
        apiQuota: { limit: null, used: 0 },
      },
      true,
    );
    const { host, sent } = await readyHost();
    await vi.waitFor(() => {
      expect(sent("desktopAccountInfo").at(-1)).toMatchObject({
        isAuthenticated: true,
      });
    });

    await host.handleWebviewMessage({ command: "logout" });

    await vi.waitFor(() => {
      const card = sent("desktopAccountInfo").at(-1);
      expect(card).toMatchObject({
        isAuthenticated: false,
        user: null,
        billing: null,
        apiQuota: null,
      });
    });
    restore();
  });

  it("pushes the newly focused pane's host account (spec 场景 8)", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, store, sent } = createHost();
    store.addRecentWorkdir({ host: "local", path: "/work/a" });
    store.upsertSession({
      sessionId: "sess-remote",
      title: "remote",
      host: "prod",
      workdir: "/work/a",
      cwd: "/work/a",
      createdAt: 1,
      lastActiveAt: 1,
    });
    h.existingPaths.add("/work/a");
    // getAuthStatus 按 FIFO 消费（mock 客户端不区分主机），顺序 = 开场聚焦本地
    // （refreshAuthStatus）→ webviewReady（pushInitialState，本地）→ 打开远端会话
    // （该主机未缓存 → 按需查一次，未登录）→ 聚焦回本地分屏 → 聚焦远端分屏。
    h.authStatusResults = [true, true, false, true, false];

    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: "/work/a",
    });
    await host.handleWebviewMessage({ command: "webviewReady" });
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-remote",
    });
    const panes = (
      sent("desktopPanes").at(-1) as {
        panes: Array<{ paneId: string; host: string }>;
      }
    ).panes;
    expect(panes[1]).toMatchObject({ host: "prod" });
    // 远端会话的恢复是异步的（spawn agent → restoreSession）；它会在落地时聚焦
    // 该分屏并同步卡片。先等它落定，后面的聚焦断言才只反映聚焦切换本身。
    await vi.waitFor(() => {
      const last = sent("setInitialState")
        .filter((m) => m.paneId === panes[1].paneId)
        .at(-1) as { isRestoring?: boolean; session?: { id?: string } };
      expect(last).toMatchObject({
        isRestoring: false,
        session: { id: "sess-remote" },
      });
    });

    // 本地 pane：卡片保持已登录（本地缓存）
    await host.handleWebviewMessage({
      command: "desktopFocusPane",
      paneId: panes[0].paneId,
    });
    await vi.waitFor(() => {
      expect(sent("desktopAccountInfo").at(-1)).toMatchObject({
        isAuthenticated: true,
      });
    });

    // prod pane：卡片跟随为未登录
    await host.handleWebviewMessage({
      command: "desktopFocusPane",
      paneId: panes[1].paneId,
    });
    await vi.waitFor(() => {
      expect(sent("desktopAccountInfo").at(-1)).toMatchObject({
        isAuthenticated: false,
      });
    });
  });

  /**
   * 「没查过」不等于「未登录」：升级重启后第一次接触远端主机，如果是打开一个远端
   * 会话（而不是在主机选择器里切到该主机），缓存里并没有该主机的条目 —— 卡片据此
   * 推的未登录快照会让左下角永久停在登录按钮（用量轮询直接跳过未登录条目），必须
   * 真的查一次该主机。
   */
  it("打开远端会话时须查询该主机，未缓存不得推成未登录", async () => {
    const restore = stubAccountRpc(
      { id: "u1", email: "alice@example.com" },
      {
        billing: planBilling,
        apiQuota: { limit: null, used: 1 },
      },
      true,
    );
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, store, send, sent } = createHost();
    store.addRecentWorkdir({ host: "local", path: "/work/a" });
    store.upsertSession({
      sessionId: "sess-remote",
      title: "remote",
      host: "prod",
      workdir: "/work/b",
      cwd: "/work/b",
      createdAt: 1,
      lastActiveAt: 1,
    });
    h.existingPaths.add("/work/a");
    h.existingPaths.add("/work/b");

    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: "/work/a",
    });
    await host.handleWebviewMessage({ command: "webviewReady" });

    // 只看打开远端会话之后的卡片（此前那些属于本地主机）。
    send.mockClear();
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/b",
      sessionId: "sess-remote",
    });

    await vi.waitFor(() => {
      expect(sent("desktopAccountInfo").at(-1)).toMatchObject({
        isAuthenticated: true,
        user: { id: "u1", email: "alice@example.com" },
        billing: planBilling,
      });
    });
    // 这条路径上任何一次未登录快照都会点着左下角的登录按钮（远端确实已登录）。
    expect(
      sent("desktopAccountInfo").filter((c) => c.isAuthenticated !== true),
    ).toEqual([]);
    restore();
  });

  /**
   * 首次查询恰好失败（远端 daemon 正在被 CLI 升级重启）时，「没查过」仍只是未知
   * —— 卡片不得回落成未登录。60s 轮询已删（spec「用量刷新时机」场景 5），自愈改由
   * 「用户打开的核对」承担：打开用量浮层（`desktopRefreshAccountUsage`）走一次带
   * 登录态的查询，未知主机就补上，不用手动切一次主机。
   */
  it("首次查询失败时卡片不回落成未登录，并由「打开浮层的核对」自愈", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, store, send, sent } = createHost();
    store.addRecentWorkdir({ host: "local", path: "/work/a" });
    store.upsertSession({
      sessionId: "sess-remote",
      title: "remote",
      host: "prod",
      workdir: "/work/b",
      cwd: "/work/b",
      createdAt: 1,
      lastActiveAt: 1,
    });
    h.existingPaths.add("/work/a");
    h.existingPaths.add("/work/b");
    // 两台主机都已登录：只有「未知」才会让卡片显示登录按钮。
    h.authStatusResults = Array(8).fill(true);

    let queries = 0;
    const orig = h.handleClientRequest;
    h.handleClientRequest = (m: string, params?: unknown) => {
      if (m === "getAuthStatus") {
        queries += 1;
        // 第 1 次 = webviewReady（本地，成功）；第 2 次 = 打开远端会话那次（失败，
        // 模拟远端 daemon 正被 CLI 升级重启）。
        if (queries === 2) throw new Error("remote daemon restarting");
      }
      return orig(m, params);
    };

    try {
      await host.handleWebviewMessage({ command: "desktopReady" });
      await host.handleWebviewMessage({
        command: "desktopSelectRecentWorkdir",
        path: "/work/a",
      });
      await host.handleWebviewMessage({ command: "webviewReady" });

      send.mockClear();
      await host.handleWebviewMessage({
        command: "desktopSelectSession",
        workdir: "/work/b",
        sessionId: "sess-remote",
      });
      await vi.waitFor(() => {
        expect(queries).toBeGreaterThanOrEqual(2);
      });
      // 查询失败 → 该主机仍是未知，不得推未登录快照。
      expect(
        sent("desktopAccountInfo").filter((c) => c.isAuthenticated !== true),
      ).toEqual([]);

      // 用户打开用量浮层 → 一次核对重查未知主机 → 卡片自愈为已登录。
      await host.handleWebviewMessage({
        command: "desktopRefreshAccountUsage",
      });
      await vi.waitFor(() => {
        expect(queries).toBeGreaterThanOrEqual(3);
        expect(sent("desktopAccountInfo").at(-1)).toMatchObject({
          isAuthenticated: true,
        });
      });
    } finally {
      h.handleClientRequest = orig;
    }
  });
});

// ---------------------------------------------------------------------------
// misc commands
// ---------------------------------------------------------------------------

describe("misc commands", () => {
  it("newSession spawns a fresh session without clearing the old one (FR-031)", async () => {
    const { host } = await readyHost();
    fireUserMessage(lastAgent()); // make the active session non-empty
    const oldAgent = lastAgent();
    const before = h.agentInstances.length;

    await host.handleWebviewMessage({ command: "newSession" });

    expect(h.agentInstances).toHaveLength(before + 1);
    expect(oldAgent.clearMessages).not.toHaveBeenCalled();
    expect(oldAgent.destroy).not.toHaveBeenCalled();
    expect(oldAgent.abortMessage).not.toHaveBeenCalled();
  });

  it("newSession destroys the spawned agent when another session claims the pane mid-spawn", async () => {
    const { host, sent } = await readyHost();
    const active = lastAgent();
    fireUserMessage(active); // the active session is non-empty, so newSession spawns
    let resolveInit!: () => void;
    h.initializeGate = new Promise<void>((r) => {
      resolveInit = r;
    });

    const spawnPromise = host.handleWebviewMessage({ command: "newSession" });
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(2);
    });
    const spawned = lastAgent();

    // Mid-spawn the user picks a historical session whose restore lands first
    // and rebinds the pane. The original spawn then has no pane to bind to —
    // it must be destroyed instead of orphaned in the agent pool.
    h.initializeGate = null;
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-other",
    });
    await vi.waitFor(() => {
      expect(sent("setInitialState").at(-1)).toMatchObject({
        isRestoring: false,
        session: { id: "sess-other" },
      });
    });

    resolveInit();
    await spawnPromise;

    expect(spawned.destroy).toHaveBeenCalledTimes(1);
  });

  it("newSession on an empty active session spawns a fresh session (replaces the blank agent)", async () => {
    const { host, sent } = await readyHost();
    const blank = lastAgent();
    const before = h.agentInstances.length;
    await host.handleWebviewMessage({ command: "newSession" });
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(before + 1);
    });
    // The blank agent is replaced by the fresh one, not leaked into the pool.
    expect(blank.destroy).toHaveBeenCalled();
    expect(sent("setInitialState").at(-1)).toMatchObject({
      session: { id: lastAgent().sessionId },
    });
  });

  it("newSession with no recent workdirs releases the pane to the blank state instead of dropping the click (scenario 10)", async () => {
    const { host, store, sent } = await readyHost();
    const realAgent = lastAgent();
    fireUserMessage(realAgent); // a real session — must stay re-selectable
    store.removeRecentWorkdir({ host: "local", path: "/work/a" });
    const before = h.agentInstances.length;

    await host.handleWebviewMessage({ command: "newSession" });

    // No workdir to spawn at: no new agent, and the real session is not
    // discarded (it remains re-selectable from the sidebar).
    expect(h.agentInstances).toHaveLength(before);
    expect(realAgent.destroy).not.toHaveBeenCalled();
    // The pane is released to the blank new-session state (workdir picker
    // shows the "选择工作目录…" placeholder).
    const initialState = sent("setInitialState").at(-1);
    expect(initialState?.session).toBeUndefined();
    expect(initialState?.messages).toEqual([]);
    expect(sent("desktopWorkdirState").at(-1)?.workdir).toBeUndefined();
    expect(sent("desktopPanes").at(-1)?.panes[0].sessionId).toBeUndefined();
  });

  it("intercepts a message sent in the released blank pane with the workdir hint (scenario 10)", async () => {
    const { host, store, sent } = await readyHost();
    fireUserMessage(lastAgent());
    store.removeRecentWorkdir({ host: "local", path: "/work/a" });
    await host.handleWebviewMessage({ command: "newSession" });

    await host.handleWebviewMessage({ command: "sendMessage", text: "hi" });

    const hints = sent("appendMessage").filter((m) =>
      JSON.stringify(m).includes("请先选择工作目录"),
    );
    expect(hints).toHaveLength(1);
    expect(lastAgent().sendMessage).not.toHaveBeenCalled();
  });

  it("newSession skips a recent workdir that no longer exists", async () => {
    // 「文件夹被删后，点击新建会有问题」的另一半：新对话的目录取自最近目录，而
    // recents 里那份可能已经被删掉了。CLI 不校验 workdir，照旧 spawn 会把分屏变
    // 成「空白会话 + 目录缺失」，输入框被恢复提示顶掉。
    const { host, store } = await readyHost();
    fireUserMessage(lastAgent()); // 当前会话有内容，新对话才会真的 spawn
    store.addRecentWorkdir({ host: "local", path: "/gone" }); // 最新的那份已不存在

    await host.handleWebviewMessage({ command: "newSession" });

    // 跳过不存在的那份，落在下一个可用的最近目录（/work/a）上。
    expect(initializedWorkdirs().at(-1)).toBe("/work/a");
    expect(initializedWorkdirs()).not.toContain("/gone");
    // 最近目录记录本身不动：目录可能只是暂时不可见（外接盘拔掉）。
    expect(store.getRecentWorkdirsForHost("local")).toContain("/gone");
  });

  it("clearChat is a no-op after desktop /clear removal (2026-09-05)", async () => {
    const { host, send } = await readyHost();
    const agent = lastAgent();
    fireUserMessage(agent);
    const before = h.agentInstances.length;
    const sendsBefore = send.mock.calls.length;

    await host.handleWebviewMessage({ command: "clearChat" });

    // Desktop /clear was removed end-to-end: the webview no longer intercepts
    // /clear nor sends clearChat, so the host must not clear messages, spawn a
    // new agent, or push anything in response.
    expect(agent.clearMessages).not.toHaveBeenCalled();
    // The CLI's list is untouched (the host keeps none of its own to clear).
    expect(agent.daemonMessages).toHaveLength(1);
    expect(h.agentInstances).toHaveLength(before);
    expect(send.mock.calls.length).toBe(sendsBefore);
  });

  it("restoreSession forwards to the agent and refreshes the session tree", async () => {
    const { host, store, sent } = await readyHost();
    store.upsertSession({
      sessionId: "sess-x",
      title: "x",
      workdir: "/work/a",
      cwd: "/work/a",
      host: "local",
      createdAt: 1000,
      lastActiveAt: 1000,
    });

    await host.handleWebviewMessage({
      command: "restoreSession",
      sessionId: "sess-x",
    });

    // Restore runs in the background now — the agent spawn + restoreSession
    // land after the handler returns.
    await vi.waitFor(() => {
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("sess-x");
      // The daemon reuses the live agent for the session being restored —
      // initialize must carry the restoreSessionId (dedupe on re-attach).
      expect(lastAgent().initialize).toHaveBeenCalledWith(
        expect.objectContaining({ restoreSessionId: "sess-x" }),
      );
      expect(sent("desktopSessionTree").length).toBeGreaterThanOrEqual(1);
    });
  });

  it("compact forwards custom instructions", async () => {
    const { host } = await readyHost();
    await host.handleWebviewMessage({
      command: "compact",
      customInstructions: "keep it short",
    });
    expect(lastAgent().compact).toHaveBeenCalledWith("keep it short");
  });

  it("requestSlashCommands asks the machine for the desktop set", async () => {
    // 宿主不再自持本地命令表：它只把入口标识带上去，由服务端拼 SDK 那半与本入口
    // 那半（spec ui/slash-commands.md「弹窗里的宿主命令只有一份表」）。
    const { host, sent } = await readyHost();
    await host.handleWebviewMessage({
      command: "requestSlashCommands",
      filterText: "",
    });

    expect(lastAgent().getSlashCommands).toHaveBeenCalledWith("desktop");

    const resp = sent("slashCommandsResponse")[0];
    const names = (resp.commands as Array<{ name: string }>).map((c) => c.name);
    expect(names).toContain("review");
    expect(names).toContain("remote-control");
  });

  it("requestSlashCommands filters by text", async () => {
    const { host, sent } = await readyHost();
    await host.handleWebviewMessage({
      command: "requestSlashCommands",
      filterText: "rewind",
    });

    const resp = sent("slashCommandsResponse")[0];
    const names = (resp.commands as Array<{ name: string }>).map((c) => c.name);
    expect(names).toEqual(["rewind"]);
  });

  it("requestSlashCommands includes plan in the merged list", async () => {
    const { host, sent } = await readyHost();
    await host.handleWebviewMessage({
      command: "requestSlashCommands",
      filterText: "",
    });

    const resp = sent("slashCommandsResponse")[0];
    const names = (resp.commands as Array<{ name: string }>).map((c) => c.name);
    expect(names).toContain("plan");
  });

  it("requestSlashCommands keeps skillSource on skill commands only", async () => {
    const { host, sent } = await readyHost();
    await host.handleWebviewMessage({
      command: "requestSlashCommands",
      filterText: "",
    });

    const resp = sent("slashCommandsResponse")[0];
    const commands = resp.commands as Array<{
      name: string;
      skillSource?: "builtin" | "user" | "project" | "plugin";
    }>;
    // Skill command keeps its source for the popup tag…
    const review = commands.find((c) => c.name === "review");
    expect(review?.skillSource).toBe("builtin");
    // …while local/system commands never carry a source tag.
    const config = commands.find((c) => c.name === "config");
    expect(config?.skillSource).toBeUndefined();
  });

  it("requestSlashCommands flags local commands runOnSelect, /btw excepted", async () => {
    // webview 靠这条标记决定「发回宿主执行」还是「插入命令名等参数」——它不再
    // 自带命令名名单，所以每条本地指令的标记必须由宿主给全。
    const { host, sent } = await readyHost();
    await host.handleWebviewMessage({
      command: "requestSlashCommands",
      filterText: "",
    });

    const resp = sent("slashCommandsResponse")[0];
    const commands = resp.commands as Array<{
      name: string;
      runOnSelect?: boolean;
      skillSource?: string;
    }>;
    // /btw 要让用户接着补问题，唯一不标的本地指令
    expect(commands.find((c) => c.name === "btw")?.runOnSelect).toBeUndefined();
    for (const name of ["status", "remote-control", "plan"]) {
      expect(commands.find((c) => c.name === name)?.runOnSelect).toBe(true);
    }
    // SDK 命令一律不带（技能 / 自定义 / 插件命令都走插入文本）
    expect(
      commands.find((c) => c.name === "review")?.runOnSelect,
    ).toBeUndefined();
  });

  it("requestSlashCommands passes argumentHint through", async () => {
    // 参数提示也照原样转发（webview 拿它画命令后面的灰字，spec
    // commands/slash-commands.md「命令的作者能给出参数提示」）。
    const { host, sent } = await readyHost();
    await host.handleWebviewMessage({
      command: "requestSlashCommands",
      filterText: "",
    });

    const resp = sent("slashCommandsResponse")[0];
    const commands = resp.commands as Array<{
      name: string;
      argumentHint?: string;
    }>;
    expect(commands.find((c) => c.name === "btw")?.argumentHint).toBe(
      "<你的问题>",
    );
    // 没有提示的命令不多带一个空键——webview 靠「有没有这个字段」决定画不画。
    expect(
      commands.find((c) => c.name === "status")?.argumentHint,
    ).toBeUndefined();
  });

  it("/plan outside plan mode switches to plan mode without sending a message", async () => {
    const { host, sent } = await readyHost();
    const agent = lastAgent();
    agent.permissionMode = "default";

    await host.handleWebviewMessage({ command: "planCommand" });

    expect(agent.setPermissionMode).toHaveBeenCalledWith("plan");
    expect(agent.sendMessage).not.toHaveBeenCalled();
    expect(
      sent("showToast").some((m) => m.toast.message.includes("已启用规划模式")),
    ).toBe(true);
  });

  it("/plan with a description outside plan mode starts the plan query", async () => {
    const { host } = await readyHost();
    const agent = lastAgent();
    agent.permissionMode = "default";

    await host.handleWebviewMessage({
      command: "planCommand",
      args: "Add user auth",
    });

    expect(agent.setPermissionMode).toHaveBeenCalledWith("plan");
    expect(agent.sendMessage).toHaveBeenCalledWith("Add user auth");
  });

  it("/plan open is treated as a bare /plan (no external editor)", async () => {
    const { host, sent } = await readyHost();
    const agent = lastAgent();
    agent.permissionMode = "default";

    await host.handleWebviewMessage({
      command: "planCommand",
      args: "open",
    });

    expect(agent.setPermissionMode).toHaveBeenCalledWith("plan");
    expect(agent.sendMessage).not.toHaveBeenCalled();
    expect(
      sent("showToast").some((m) => m.toast.message.includes("已启用规划模式")),
    ).toBe(true);
  });

  it("/plan inside plan mode pushes the current plan file to the Plan pane", async () => {
    const { host, sent } = await readyHost();
    const agent = lastAgent();
    agent.permissionMode = "plan";
    agent.getPlanFile.mockResolvedValueOnce({
      path: "/tmp/plan.md",
      content: "# 当前方案",
    });

    await host.handleWebviewMessage({ command: "planCommand" });

    expect(agent.setPermissionMode).not.toHaveBeenCalled();
    expect(agent.getPlanFile).toHaveBeenCalled();
    expect(sent("planContent")[0]).toMatchObject({
      content: "# 当前方案",
    });
  });

  it("/plan with no plan file yet does not open the Plan pane", async () => {
    const { host, sent } = await readyHost();
    const agent = lastAgent();
    agent.permissionMode = "plan";
    agent.getPlanFile.mockResolvedValueOnce({ path: null, content: null });

    await host.handleWebviewMessage({ command: "planCommand" });

    expect(agent.getPlanFile).toHaveBeenCalled();
    expect(sent("planContent")).toHaveLength(0);
  });

  it("updateQueuedMessage notifies the webview when the message is gone", async () => {
    const { host, sent } = await readyHost();
    lastAgent().updateQueuedMessageById.mockResolvedValueOnce(false);

    await host.handleWebviewMessage({
      command: "updateQueuedMessage",
      id: "q1",
      text: "new",
    });

    expect(sent("updateQueuedMessageMissing")[0]).toMatchObject({ id: "q1" });
  });

  it("getMcpServers replies with the agent server list", async () => {
    const { host, sent } = await readyHost();
    await host.handleWebviewMessage({ command: "getMcpServers" });
    // 回包带上归属会话（spec desktop/desktop-session-rail.md 场景 27–29）：连接器
    // 卡按会话存这份列表，没有这个字段的话，切会话时它就会被当成「最后收到的那一份」
    // 留在卡里。
    expect(sent("mcpServersResponse")[0]).toMatchObject({
      servers: [],
      sessionId: lastAgent().sessionId,
    });
  });

  it("MCP 状态推送带上归属会话（连接器卡按会话存）", async () => {
    const { sent } = await readyHost();
    const agent = lastAgent();
    agent.callbacks.onMcpServersChange([
      { name: "filesystem", status: "connected" },
    ]);
    // 归属取自推这份状态的 agent，不是「当前 pane 那一条」：切会话的瞬间两者可能
    // 不是同一个，按 pane 现取会把旧 agent 的状态记到新会话头上（场景 27–29）。
    expect(sent("mcpServersUpdate")[0]).toMatchObject({
      sessionId: agent.sessionId,
      servers: [{ name: "filesystem" }],
    });
  });

  it("getSkillMetadata replies with the agent skill list", async () => {
    const { host, sent } = await readyHost();
    await host.handleWebviewMessage({ command: "getSkillMetadata" });
    expect(sent("skillMetadataResponse")[0]).toMatchObject({
      skills: [
        {
          name: "deep-research",
          description: "Deep research",
          type: "builtin",
        },
      ],
    });
  });

  it("getHooksByScope replies with the CLI-resolved absolute configPath", async () => {
    // 桌面「用户级钩子 → 编辑」把该路径交给右侧文件面板打开；面板按 OS 绝对
    // 路径 stat，无法展开 `~`（webview 自造 `~/.wave/settings.json` 会报
    // 「文件不存在：~/.wave/settings.json」）。故路径必须由 CLI 侧解析后回带。
    const { host, sent } = await readyHost();
    const agent = lastAgent();
    agent.getHooksByScope = vi.fn(async () => ({
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [] }] },
      configPath: "/home/u/.wave/settings.json",
    }));

    await host.handleWebviewMessage({
      command: "getHooksByScope",
      scope: "user",
    });

    expect(sent("hooksResponse")[0]).toMatchObject({
      scope: "user",
      configPath: "/home/u/.wave/settings.json",
    });
  });

  it("deleteHook replies with the refreshed hooks and configPath", async () => {
    const { host, sent } = await readyHost();
    const agent = lastAgent();
    agent.deleteHook = vi.fn(async () => undefined);
    agent.getHooksByScope = vi.fn(async () => ({
      hooks: {},
      configPath: "/home/u/.wave/settings.json",
    }));

    await host.handleWebviewMessage({
      command: "deleteHook",
      scope: "user",
      hookName: "PreToolUse",
    });

    expect(sent("hooksResponse")[0]).toMatchObject({
      hooks: {},
      configPath: "/home/u/.wave/settings.json",
    });
  });

  it("connectMcpServer failure surfaces as a toast, not a chat message", async () => {
    const { host, sent } = await readyHost();
    lastAgent().connectMcpServer.mockRejectedValueOnce(
      new Error("server not found"),
    );

    await host.handleWebviewMessage({
      command: "connectMcpServer",
      serverName: "srv",
    });

    expect(
      shownToasts().some((t) => t.message.includes("连接 MCP 服务器失败")),
    ).toBe(true);
    expect(sent("appendMessage")).toHaveLength(0);
  });

  it("disconnectMcpServer failure surfaces as a toast, not a chat message", async () => {
    const { host, sent } = await readyHost();
    lastAgent().disconnectMcpServer.mockRejectedValueOnce(
      new Error("not connected"),
    );

    await host.handleWebviewMessage({
      command: "disconnectMcpServer",
      serverName: "srv",
    });

    expect(
      shownToasts().some((t) => t.message.includes("断开 MCP 服务器失败")),
    ).toBe(true);
    expect(sent("appendMessage")).toHaveLength(0);
  });

  // -- 设置页反馈语义（2026-09-09 设计师走查拍板：设置页不得自建提示，保存类
  //    成功/失败与删除类成功均经宿主全局 toast 提示；删除写操作无 live agent 时
  //    不得静默成功——见 desktop-settings「设置页反馈语义」） --

  it("deleteSkill success surfaces a global toast with the skill name", async () => {
    const { host, sent } = await readyHost();
    const agent = lastAgent();
    agent.deleteSkill = vi.fn(async () => undefined);

    await host.handleWebviewMessage({ command: "deleteSkill", name: "demo" });

    expect(agent.deleteSkill).toHaveBeenCalledWith("demo");
    expect(shownToasts().some((t) => t.message === "已删除技能「demo」")).toBe(
      true,
    );
    expect(sent("skillMetadataResponse")).toHaveLength(1);
  });

  it("deleteSkill without a live agent surfaces a failure toast, not a silent no-op", async () => {
    const { host, sent } = await readyHost();

    // 该 pane 未绑定任何 agent（正常 UI 不会发出，宿主须防御直接命令调用）
    await host.handleWebviewMessage({
      command: "deleteSkill",
      name: "demo",
      paneId: "no-such-pane",
    });

    expect(shownToasts().some((t) => t.message.includes("删除技能失败"))).toBe(
      true,
    );
    expect(sent("skillMetadataResponse")).toHaveLength(0);
  });

  it("deleteSkill failure surfaces a failure toast and skips the list refresh", async () => {
    const { host, sent } = await readyHost();
    lastAgent().deleteSkill = vi.fn(async () => {
      throw new Error("permission denied");
    });

    await host.handleWebviewMessage({ command: "deleteSkill", name: "demo" });

    expect(
      shownToasts().some(
        (t) =>
          t.message.includes("删除技能失败") &&
          t.message.includes("permission denied"),
      ),
    ).toBe(true);
    // 删除没成功就不能回发「已刷新」的列表（否则 webview 会以为删掉了）
    expect(sent("skillMetadataResponse")).toHaveLength(0);
  });

  it("deleteSubagent success surfaces a global toast with the subagent name", async () => {
    const { host, sent } = await readyHost();
    const agent = lastAgent();
    agent.deleteSubagent = vi.fn(async () => undefined);
    agent.getSubagentConfigurations = vi.fn(async () => []);

    await host.handleWebviewMessage({ command: "deleteSubagent", name: "sde" });

    expect(agent.deleteSubagent).toHaveBeenCalledWith("sde");
    expect(shownToasts().some((t) => t.message === "已删除子代理「sde」")).toBe(
      true,
    );
    expect(sent("subagentConfigurationsResponse")).toHaveLength(1);
  });

  it("deleteSubagent without a live agent surfaces a failure toast, not a silent no-op", async () => {
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "deleteSubagent",
      name: "sde",
      paneId: "no-such-pane",
    });

    expect(
      shownToasts().some((t) => t.message.includes("删除子代理失败")),
    ).toBe(true);
    expect(sent("subagentConfigurationsResponse")).toHaveLength(0);
  });

  it("deleteSubagent failure surfaces a failure toast and skips the list refresh", async () => {
    const { host, sent } = await readyHost();
    lastAgent().deleteSubagent = vi.fn(async () => {
      throw new Error("no such file");
    });

    await host.handleWebviewMessage({ command: "deleteSubagent", name: "sde" });

    expect(
      shownToasts().some(
        (t) =>
          t.message.includes("删除子代理失败") &&
          t.message.includes("no such file"),
      ),
    ).toBe(true);
    expect(sent("subagentConfigurationsResponse")).toHaveLength(0);
  });

  it("deleteHook success surfaces a global toast with the hook name", async () => {
    const { host, sent } = await readyHost();
    const agent = lastAgent();
    agent.deleteHook = vi.fn(async () => undefined);
    agent.getHooksByScope = vi.fn(async () => ({
      hooks: {},
      configPath: null,
    }));

    await host.handleWebviewMessage({
      command: "deleteHook",
      scope: "user",
      hookName: "PreToolUse",
    });

    expect(agent.deleteHook).toHaveBeenCalledWith("user", "PreToolUse");
    expect(
      shownToasts().some((t) => t.message === "已删除钩子「PreToolUse」"),
    ).toBe(true);
    expect(sent("hooksResponse")).toHaveLength(1);
  });

  it("deleteHook without a live agent surfaces a failure toast, not a silent no-op", async () => {
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "deleteHook",
      scope: "user",
      hookName: "PreToolUse",
      paneId: "no-such-pane",
    });

    expect(shownToasts().some((t) => t.message.includes("删除钩子失败"))).toBe(
      true,
    );
    expect(sent("hooksResponse")).toHaveLength(0);
  });

  it("deleteHook failure surfaces a failure toast and skips the list refresh", async () => {
    const { host, sent } = await readyHost();
    lastAgent().deleteHook = vi.fn(async () => {
      throw new Error("invalid hook name");
    });

    await host.handleWebviewMessage({
      command: "deleteHook",
      scope: "user",
      hookName: "PreToolUse",
    });

    expect(
      shownToasts().some(
        (t) =>
          t.message.includes("删除钩子失败") &&
          t.message.includes("invalid hook name"),
      ),
    ).toBe(true);
    expect(sent("hooksResponse")).toHaveLength(0);
  });

  it("removeMcpServer success surfaces a global toast with the server name", async () => {
    const { host, sent } = await readyHost();
    const agent = lastAgent();
    agent.removeMcpServer = vi.fn(async () => undefined);

    await host.handleWebviewMessage({
      command: "removeMcpServer",
      scope: "user",
      serverName: "files",
    });

    expect(agent.removeMcpServer).toHaveBeenCalledWith("user", "files");
    expect(
      shownToasts().some((t) => t.message === "已移除 MCP 服务器「files」"),
    ).toBe(true);
    expect(sent("mcpServersResponse")).toHaveLength(1);
  });

  it("removeMcpServer without a live agent surfaces a failure toast, not a silent no-op", async () => {
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "removeMcpServer",
      scope: "user",
      serverName: "files",
      paneId: "no-such-pane",
    });

    expect(
      shownToasts().some((t) => t.message.includes("移除 MCP 服务器失败")),
    ).toBe(true);
    expect(sent("mcpServersResponse")).toHaveLength(0);
  });

  it("removeMcpServer failure surfaces a failure toast and skips the list refresh", async () => {
    const { host, sent } = await readyHost();
    lastAgent().removeMcpServer = vi.fn(async () => {
      throw new Error("mcp.json is read-only");
    });

    await host.handleWebviewMessage({
      command: "removeMcpServer",
      scope: "user",
      serverName: "files",
    });

    expect(
      shownToasts().some(
        (t) =>
          t.message.includes("移除 MCP 服务器失败") &&
          t.message.includes("mcp.json is read-only"),
      ),
    ).toBe(true);
    expect(sent("mcpServersResponse")).toHaveLength(0);
  });

  it("updateConfiguration success stays silent (no toast at all)", async () => {
    const { host } = await readyHost();

    await host.handleWebviewMessage({
      command: "updateConfiguration",
      configurationData: { language: "English" },
    });

    // 即时提交下控件的新状态就是回执：成功一条提示都不弹（spec「设置页反馈
    // 语义」），否则连续改几个开关就会被「保存成功」刷屏、淹没失败提示。
    expect(
      shownToasts().filter((t) => t.message.includes("保存")),
    ).toHaveLength(0);
  });

  it("updateConfiguration failure names the key and carries no action", async () => {
    const { host } = await readyHost();
    // 保存路径不再经 updateConfig 重建会话，失败来自用户偏好落盘（settings.json）。
    const restore = failRpc("updateUserSettings", "disk full");
    try {
      await host.handleWebviewMessage({
        command: "updateConfiguration",
        configurationData: { language: "English" },
      });
    } finally {
      restore();
    }

    // 具名（哪个键没写进去）但**不带动作**：失败原因是权限/磁盘/远端连接，打开
    // settings.json 帮不上忙，真正的补救是界面回滚到生效值（2026-11-04 拍板）。
    const toast = shownToasts().find((t) => t.type === "error");
    expect(toast?.message).toBe("设置未写入「AI 回复语言」：disk full");
    expect(toast?.actionLabel).toBeUndefined();
    expect(toast?.action).toBeUndefined();
  });

  it("setAgentsContent success surfaces a 保存成功 toast and replies agentsContentSaved ok", async () => {
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "setAgentsContent",
      scope: "user",
      content: "# User Memory",
    });

    expect(shownToasts().some((t) => t.message === "保存成功")).toBe(true);
    expect(sent("agentsContentSaved")[0]).toMatchObject({
      scope: "user",
      ok: true,
    });
  });

  it("setAgentsContent failure surfaces a 保存失败 toast and replies agentsContentSaved ok:false", async () => {
    const { host, sent } = await readyHost();
    const restore = failRpc("setAgentsContent", "disk full");
    try {
      await host.handleWebviewMessage({
        command: "setAgentsContent",
        scope: "user",
        content: "# User Memory",
      });
    } finally {
      restore();
    }

    expect(shownToasts().some((t) => t.message.startsWith("保存失败："))).toBe(
      true,
    );
    expect(sent("agentsContentSaved")[0]).toMatchObject({
      scope: "user",
      ok: false,
    });
  });

  it("getAgentsContent project scope reads the focused pane session's workdir, not the webview-sent path", async () => {
    const { host, sent } = await readyHost();
    // readyHost binds pane-1 to a session whose agent currentWorkdir is /work/a.
    const orig = h.handleClientRequest;
    const seen: Array<{ method: string; params: unknown }> = [];
    h.handleClientRequest = (method, params) => {
      if (method === "getAgentsContent") {
        seen.push({ method, params });
        return { content: "# from the bound session" };
      }
      return orig(method, params);
    };
    try {
      await host.handleWebviewMessage({
        command: "getAgentsContent",
        scope: "project",
        // The settings full-page runs on the root webview instance, which has
        // no session of its own — it used to forward the head of the window's
        // recents here, so reads hit the wrong (non-current) project.
        workdir: "/work/recents-head",
      });
    } finally {
      h.handleClientRequest = orig;
    }

    expect(seen).toEqual([
      {
        method: "getAgentsContent",
        params: { scope: "project", workdir: "/work/a" },
      },
    ]);
    expect(sent("agentsContentResponse")[0]).toMatchObject({
      scope: "project",
      content: "# from the bound session",
    });
  });

  it("setAgentsContent project scope writes to the focused pane session's workdir, not the webview-sent path", async () => {
    const { host, sent } = await readyHost();
    const orig = h.handleClientRequest;
    const seen: Array<{ method: string; params: unknown }> = [];
    h.handleClientRequest = (method, params) => {
      if (method === "setAgentsContent") {
        seen.push({ method, params });
        return { ok: true };
      }
      return orig(method, params);
    };
    try {
      await host.handleWebviewMessage({
        command: "setAgentsContent",
        scope: "project",
        content: "# new project rules",
        workdir: "/work/recents-head",
      });
    } finally {
      h.handleClientRequest = orig;
    }

    expect(seen).toEqual([
      {
        method: "setAgentsContent",
        params: {
          scope: "project",
          content: "# new project rules",
          workdir: "/work/a",
        },
      },
    ]);
    expect(shownToasts().some((t) => t.message === "保存成功")).toBe(true);
    expect(sent("agentsContentSaved")[0]).toMatchObject({
      scope: "project",
      ok: true,
    });
  });

  // 个人级（第三档，`<workdir>/AGENTS.local.md`）：与项目级同一个 workdir 口径
  // —— 都用聚焦 pane 的会话稳定根，webview 传的路径不采信。
  it("getAgentsContent local scope reads the focused pane session's workdir, not the webview-sent path", async () => {
    const { host, sent } = await readyHost();
    const orig = h.handleClientRequest;
    const seen: Array<{ method: string; params: unknown }> = [];
    h.handleClientRequest = (method, params) => {
      if (method === "getAgentsContent") {
        seen.push({ method, params });
        return { content: "# my personal notes" };
      }
      return orig(method, params);
    };
    try {
      await host.handleWebviewMessage({
        command: "getAgentsContent",
        scope: "local",
        workdir: "/work/recents-head",
      });
    } finally {
      h.handleClientRequest = orig;
    }

    expect(seen).toEqual([
      {
        method: "getAgentsContent",
        params: { scope: "local", workdir: "/work/a" },
      },
    ]);
    expect(sent("agentsContentResponse")[0]).toMatchObject({
      scope: "local",
      content: "# my personal notes",
    });
  });

  it("setAgentsContent local scope writes to the focused pane session's workdir, not the webview-sent path", async () => {
    const { host, sent } = await readyHost();
    const orig = h.handleClientRequest;
    const seen: Array<{ method: string; params: unknown }> = [];
    h.handleClientRequest = (method, params) => {
      if (method === "setAgentsContent") {
        seen.push({ method, params });
        return { ok: true };
      }
      return orig(method, params);
    };
    try {
      await host.handleWebviewMessage({
        command: "setAgentsContent",
        scope: "local",
        content: "# my personal rules",
        workdir: "/work/recents-head",
      });
    } finally {
      h.handleClientRequest = orig;
    }

    expect(seen).toEqual([
      {
        method: "setAgentsContent",
        params: {
          scope: "local",
          content: "# my personal rules",
          workdir: "/work/a",
        },
      },
    ]);
    expect(shownToasts().some((t) => t.message === "保存成功")).toBe(true);
    expect(sent("agentsContentSaved")[0]).toMatchObject({
      scope: "local",
      ok: true,
    });
  });

  it("local scope without a bound pane session falls back exactly like project scope", async () => {
    const { host } = await readyHost();
    const orig = h.handleClientRequest;
    const seen: Array<{ method: string; params: unknown }> = [];
    h.handleClientRequest = (method, params) => {
      if (method === "getAgentsContent") {
        seen.push({ method, params });
        return { content: "" };
      }
      return orig(method, params);
    };
    try {
      // pane-2 上还没有会话：projectRootForPane 只能回落到 host 的 workdir。
      for (const scope of ["project", "local"] as const) {
        await host.handleWebviewMessage({
          command: "getAgentsContent",
          paneId: "pane-2",
          scope,
        });
      }
    } finally {
      h.handleClientRequest = orig;
    }

    // 两档解析出的 workdir 完全一致（回落口径不许分叉）。
    expect(seen).toEqual([
      {
        method: "getAgentsContent",
        params: { scope: "project", workdir: "/work/a" },
      },
      {
        method: "getAgentsContent",
        params: { scope: "local", workdir: "/work/a" },
      },
    ]);
  });

  // 场景 3「保存后记忆缓存失效」在宿主侧的那一环：会话 id 必须随 RPC 信封发出
  // （`request(method, params, sessionId)`），CLI 据此把请求落到这个 pane 的 live
  // agent 上 —— 保存走 writeLocalMemoryContent → MemoryService.clearCache。少了它
  // CLI 走「不带 session」的直写分支，缓存一个字不动，当前会话下一轮注入的还是旧
  // 内容，只有换会话才看得到。读侧同一个信封字段（读也走 live agent 的 memory
  // service，口径一致）。
  it("AGENTS.md read and write carry the pane session id on the RPC envelope", async () => {
    const { host } = await readyHost();
    // readyHost 的第一个 agent = pane-1 的会话（initialize 里取 sess-1）。
    const bound = h.agentInstances[0] as { sessionId?: string };
    expect(bound.sessionId).toBe("sess-1");
    h.clientRequests.length = 0;

    await host.handleWebviewMessage({
      command: "setAgentsContent",
      scope: "local",
      content: "# mine",
    });
    await host.handleWebviewMessage({
      command: "getAgentsContent",
      scope: "local",
    });

    const calls = h.clientRequests.filter(
      (r) => r.method === "getAgentsContent" || r.method === "setAgentsContent",
    );
    expect(calls.map((r) => r.method)).toEqual([
      "setAgentsContent",
      "getAgentsContent",
    ]);
    for (const call of calls) {
      // 信封第三参（不是 params 里的同名字段）：CLI 只认信封那个。
      expect(call.sessionId).toBe("sess-1");
      expect(call.params).not.toHaveProperty("sessionId");
    }
  });

  it("AGENTS.md RPC omits the session id when the pane has no session yet", async () => {
    const { host } = await readyHost();
    h.clientRequests.length = 0;

    // pane-2 上还没有会话：不发会话 id，CLI 走「无 agent 时直读直写文件」的兜底
    // （spec 场景 5 的既有行为，不能因为补会话 id 变成报错）。
    await host.handleWebviewMessage({
      command: "setAgentsContent",
      paneId: "pane-2",
      scope: "project",
      content: "# rules",
    });

    const call = h.clientRequests.find((r) => r.method === "setAgentsContent");
    expect(call?.params).toEqual({
      scope: "project",
      content: "# rules",
      workdir: "/work/a",
    });
    expect(call?.sessionId).toBeUndefined();
  });

  // ── 并发保护 / 读状态透传 ───────────────────────────────────────────────
  //
  // spec core/memory-management「设置页三档记忆编辑器」场景 8/10/12/13：判定
  // （hash 是否一致、要不要拒绝写入）全在 CLI，宿主只搬字段 —— 不重算 hash、
  // 不改判定，但三态（字符串 / null / 省略）必须原样过去，`null` 不许被吞成省略。

  it("getAgentsContent forwards exists/readable/hash/path from the CLI verbatim", async () => {
    const { host, sent } = await readyHost();
    const orig = h.handleClientRequest;
    h.handleClientRequest = (method, params) => {
      if (method === "getAgentsContent") {
        return {
          content: "# rules",
          path: "/work/a/AGENTS.md",
          exists: true,
          readable: true,
          hash: "sha256:abc123",
        };
      }
      return orig(method, params);
    };
    try {
      await host.handleWebviewMessage({
        command: "getAgentsContent",
        scope: "project",
      });
    } finally {
      h.handleClientRequest = orig;
    }

    const reply = sent("agentsContentResponse")[0] as unknown as Record<
      string,
      unknown
    >;
    expect(reply).toMatchObject({
      scope: "project",
      content: "# rules",
      path: "/work/a/AGENTS.md",
      exists: true,
      readable: true,
      hash: "sha256:abc123",
    });
    expect(reply).not.toHaveProperty("error");
  });

  // 「读失败」不许被表达成「文件为空」（场景 10）：回包形状与 CLI 自己读不到时
  // 一致（readable:false + 原因），编辑器据此显示失败态并**禁止保存**。两个布尔
  // 值必须都在 —— webview 缺了它们就把回包当成「老宿主」并退回可编辑。
  it("getAgentsContent read failure settles the editor as unreadable", async () => {
    const { host, sent } = await readyHost();
    const restore = failRpc("getAgentsContent", "EACCES: permission denied");
    try {
      await host.handleWebviewMessage({
        command: "getAgentsContent",
        scope: "project",
      });
    } finally {
      restore();
    }

    const reply = sent("agentsContentResponse")[0] as unknown as Record<
      string,
      unknown
    >;
    expect(reply).toMatchObject({
      scope: "project",
      content: "",
      exists: true,
      readable: false,
      hash: null,
      error: "EACCES: permission denied",
    });
  });

  it("setAgentsContent forwards the expectedHash the webview read with", async () => {
    const { host, sent } = await readyHost();
    const orig = h.handleClientRequest;
    const seen: unknown[] = [];
    h.handleClientRequest = (method, params) => {
      if (method === "setAgentsContent") {
        seen.push(params);
        return { ok: true };
      }
      return orig(method, params);
    };
    try {
      await host.handleWebviewMessage({
        command: "setAgentsContent",
        scope: "project",
        content: "# new rules",
        expectedHash: "sha256:abc123",
      });
    } finally {
      h.handleClientRequest = orig;
    }

    expect(seen).toEqual([
      {
        scope: "project",
        content: "# new rules",
        workdir: "/work/a",
        expectedHash: "sha256:abc123",
      },
    ]);
    expect(sent("agentsContentSaved")[0]).toMatchObject({
      scope: "project",
      ok: true,
    });
  });

  // `null` 与「字段不存在」语义不同：null = 编辑时文件还不存在，磁盘上后来
  // 出现了文件也算冲突；省略 = 不校验（场景 13）。宿主必须把两者分开送出去。
  it("setAgentsContent keeps an explicit null expectedHash distinct from an omitted one", async () => {
    const { host } = await readyHost();
    const orig = h.handleClientRequest;
    const seen: Array<{ params?: unknown }> = [];
    h.handleClientRequest = (method, params) => {
      if (method === "setAgentsContent") {
        seen.push({ params });
        return { ok: true };
      }
      return orig(method, params);
    };
    try {
      await host.handleWebviewMessage({
        command: "setAgentsContent",
        scope: "local",
        content: "# mine",
        expectedHash: null,
      });
      await host.handleWebviewMessage({
        command: "setAgentsContent",
        scope: "local",
        content: "# mine",
      });
    } finally {
      h.handleClientRequest = orig;
    }

    const [withNull, without] = seen.map(
      (call) => call.params as Record<string, unknown>,
    );
    expect(withNull).toHaveProperty("expectedHash", null);
    expect(without).not.toHaveProperty("expectedHash");
  });

  it("setAgentsContent relays a conflict without claiming the save succeeded", async () => {
    const { host, sent } = await readyHost();
    const orig = h.handleClientRequest;
    h.handleClientRequest = (method, params) => {
      if (method === "setAgentsContent") {
        return {
          ok: false,
          conflict: true,
          error: "文件已被外部改动，请重新加载后再编辑",
        };
      }
      return orig(method, params);
    };
    try {
      await host.handleWebviewMessage({
        command: "setAgentsContent",
        scope: "project",
        content: "# new rules",
        expectedHash: "sha256:stale",
      });
    } finally {
      h.handleClientRequest = orig;
    }

    expect(shownToasts().some((t) => t.message === "保存成功")).toBe(false);
    const toast = shownToasts().find((t) => t.type === "error");
    expect(toast?.message).toBe(
      "保存失败：文件已被外部改动，请重新加载后再编辑",
    );
    expect(sent("agentsContentSaved")[0]).toMatchObject({
      scope: "project",
      ok: false,
      conflict: true,
      error: "文件已被外部改动，请重新加载后再编辑",
    });
  });

  it("listPlugins failure surfaces as a toast, not a chat message", async () => {
    const { host, sent } = await readyHost();
    const restore = failRpc("listPlugins", "plugin service down");
    try {
      await host.handleWebviewMessage({ command: "listPlugins" });
    } finally {
      restore();
    }
    expect(
      shownToasts().some((t) => t.message.includes("获取插件列表失败")),
    ).toBe(true);
    expect(sent("appendMessage")).toHaveLength(0);
  });

  it("plugin mutations reuse the anchor pinned when the list was fetched", async () => {
    const { host, store } = await readyHost();
    h.clientRequests.length = 0;
    await host.handleWebviewMessage({ command: "listPlugins" });
    expect(h.clientRequests).toContainEqual({
      method: "listPlugins",
      params: { workdir: "/work/a" },
    });

    // 看完列表后又切到另一个工程（真机上这一步会先关闭整页，这里直接验证宿主侧
    // 的不变量）：写操作必须沿用列表那一次的锚点…
    store.addRecentWorkdir({ host: "local", path: "/work/b" });
    h.existingPaths.add("/work/b");
    await host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: "/work/b",
    });
    h.clientRequests.length = 0;

    await host.handleWebviewMessage({
      command: "uninstallPlugin",
      pluginId: "demo",
      scope: "user",
    });

    // …而不是「此刻的当前工程」（/work/b），否则记录会写进另一条对话的工程。
    expect(h.clientRequests).toContainEqual({
      method: "uninstallPlugin",
      params: { pluginId: "demo", scope: "user", workdir: "/work/a" },
    });
  });

  it("plugin mutation failure surfaces as a toast, not a chat message", async () => {
    const { host, sent } = await readyHost();
    const restore = failRpc("enablePlugin", "plugin service down");
    try {
      await host.handleWebviewMessage({
        command: "enablePlugin",
        pluginId: "demo",
        scope: "user",
      });
    } finally {
      restore();
    }
    expect(shownToasts().some((t) => t.message.includes("插件操作失败"))).toBe(
      true,
    );
    expect(sent("appendMessage")).toHaveLength(0);
  });

  it("refreshMarketplaces pulls the checkouts, then re-pushes both lists with the refreshed flag", async () => {
    // spec 插件市场场景 5/2：打开插件市场视图 → 后台只刷各市场检出（不升级插件），
    // 完成后把两份最新列表推给已打开的视图（带 refreshed 标记收起「检查更新中…」）。
    const { host, rawSent } = await readyHost();
    const orig = h.handleClientRequest;
    const seen: Array<{ method: string; params: unknown }> = [];
    h.handleClientRequest = (method, params) => {
      if (method === "refreshMarketplaces") {
        seen.push({ method, params });
        return null;
      }
      return orig(method, params);
    };
    try {
      await host.handleWebviewMessage({ command: "refreshMarketplaces" });
    } finally {
      h.handleClientRequest = orig;
    }

    expect(seen).toEqual([
      { method: "refreshMarketplaces", params: { workdir: "/work/a" } },
    ]);
    expect(rawSent("listMarketplacesResponse")[0]).toMatchObject({
      refreshed: true,
    });
    expect(rawSent("listPluginsResponse")[0]).toMatchObject({
      refreshed: true,
    });
    // 刷新不升级插件：不出现任何市场更新调用
    expect(
      h.clientRequests.filter((r) => r.method === "updateMarketplace"),
    ).toHaveLength(0);
  });

  it("refreshMarketplaces failure stays silent but still re-pushes the current lists", async () => {
    // spec 插件市场场景 9：刷新失败静默记日志（不弹 toast），列表仍按刷新前的清单呈现。
    const { host, rawSent } = await readyHost();
    const restore = failRpc("refreshMarketplaces", "network down");
    try {
      await host.handleWebviewMessage({ command: "refreshMarketplaces" });
    } finally {
      restore();
    }

    expect(shownToasts()).toHaveLength(0);
    expect(rawSent("listMarketplacesResponse")[0]).toMatchObject({
      refreshed: true,
    });
    expect(rawSent("listPluginsResponse")[0]).toMatchObject({
      refreshed: true,
    });
  });

  it("getProjectSettings failure surfaces as a toast, not a chat message", async () => {
    const { host, sent } = await readyHost();
    const restore = failRpc("getProjectSettings", "settings down");
    try {
      await host.handleWebviewMessage({ command: "getProjectSettings" });
    } finally {
      restore();
    }
    expect(
      shownToasts().some((t) => t.message.includes("获取项目设置失败")),
    ).toBe(true);
    expect(sent("appendMessage")).toHaveLength(0);
  });

  it("setBuiltinPluginEnabled failure surfaces as a toast, not a chat message", async () => {
    const { host, sent } = await readyHost();
    const restore = failRpc("setBuiltinPluginEnabled", "settings down");
    try {
      await host.handleWebviewMessage({
        command: "setBuiltinPluginEnabled",
        pluginId: "builtin-review",
        enabled: true,
        scope: "user",
      });
    } finally {
      restore();
    }
    expect(
      shownToasts().some((t) => t.message.includes("修改项目设置失败")),
    ).toBe(true);
    expect(sent("appendMessage")).toHaveLength(0);
  });

  it("setBuiltinPluginEnabled only notifies — it never rebuilds a session inline", async () => {
    const { host, sent, rawSent } = await readyHost();
    const agent = lastAgent();
    const orig = h.handleClientRequest;
    h.handleClientRequest = (m: string, params?: unknown) =>
      m === "setBuiltinPluginEnabled"
        ? { enabledPlugins: { "sdd@builtin": true } }
        : orig(m, params);
    try {
      await host.handleWebviewMessage({
        command: "setBuiltinPluginEnabled",
        pluginId: "sdd@builtin",
        enabled: true,
        scope: "project",
      });
      // 落盘 + 开关翻转回执完成后只给一次「待应用」信号，本次不重建任何会话
      // （spec plugin「插件变更的就地重载」场景 1）。
      expect(sent("projectSettings")).toHaveLength(1);
      expect(pendingPluginPrompts()).toBe(1);
      expect(agent.updateConfig).not.toHaveBeenCalled();
      expect(rawSent("desktopRebuildPrompt")).toHaveLength(0);
    } finally {
      h.handleClientRequest = orig;
    }
  });

  it("/reload-plugins asks the CLI to swap plugins into its live sessions and reports success", async () => {
    const { host } = await readyHost();
    const orig = h.handleClientRequest;
    h.handleClientRequest = (m: string, params?: unknown) =>
      m === "reloadPlugins"
        ? { plugins: ["sdd@builtin"], failures: [] }
        : orig(m, params);
    try {
      await host.handleWebviewMessage({ command: "reloadPlugins" });
    } finally {
      h.handleClientRequest = orig;
    }
    // 一次 RPC 覆盖该 CLI 进程内的全部 live 会话——宿主只发这一条。
    expect(
      h.clientRequests.filter((r) => r.method === "reloadPlugins"),
    ).toHaveLength(1);
    expect(shownToasts().at(-1)?.message).toBe("插件已重载。");
  });

  it("/reload-plugins reports the plugins that failed to load", async () => {
    const { host } = await readyHost();
    const orig = h.handleClientRequest;
    h.handleClientRequest = (m: string, params?: unknown) =>
      m === "reloadPlugins"
        ? { plugins: [], failures: [{ path: "/p/bad", error: "boom" }] }
        : orig(m, params);
    try {
      await host.handleWebviewMessage({ command: "reloadPlugins" });
    } finally {
      h.handleClientRequest = orig;
    }
    // 失败清单如实回显，不回滚已成功的那部分（spec 场景 11）。
    expect(shownToasts().at(-1)?.message).toBe(
      "插件已重载。部分插件加载失败：/p/bad: boom",
    );
  });

  it("/reload-plugins failure surfaces as a toast, not a chat message", async () => {
    const { host, sent } = await readyHost();
    const restore = failRpc("reloadPlugins", "cli down");
    try {
      await host.handleWebviewMessage({ command: "reloadPlugins" });
    } finally {
      restore();
    }
    expect(shownToasts().at(-1)?.message).toContain("插件重载失败");
    expect(sent("appendMessage")).toHaveLength(0);
  });

  it("listMarketplaces failure surfaces as a toast, not a chat message", async () => {
    const { host, sent } = await readyHost();
    const restore = failRpc("listMarketplaces", "marketplace down");
    try {
      await host.handleWebviewMessage({ command: "listMarketplaces" });
    } finally {
      restore();
    }
    expect(
      shownToasts().some((t) => t.message.includes("获取市场列表失败")),
    ).toBe(true);
    expect(sent("appendMessage")).toHaveLength(0);
  });

  it("marketplace mutation failure surfaces as a toast, not a chat message", async () => {
    const { host, sent } = await readyHost();
    const restore = failRpc("addMarketplace", "marketplace down");
    try {
      await host.handleWebviewMessage({
        command: "addMarketplace",
        input: { name: "m", url: "https://m" },
      });
    } finally {
      restore();
    }
    expect(shownToasts().some((t) => t.message.includes("市场操作失败"))).toBe(
      true,
    );
    expect(sent("appendMessage")).toHaveLength(0);
  });

  // 插件市场操作成功提示（spec plugin「插件市场操作提示」2026-09-16 原型文案口径）：
  // 桌面端走 showToast，只断言文案逐字，不约束颜色/图标/位置等视觉形态。
  // 插件变更类操作还会追加一次「待应用」提示（spec plugin「插件变更的就地重载」
  // 场景 1），故断言用「包含」而非「最后一条」。
  describe("plugin marketplace success toasts", () => {
    /** 已弹出的所有 toast 文案，按顺序。 */
    function toastMessages(): string[] {
      return shownToasts().map((t) => t.message);
    }

    /** 覆盖某个 RPC 的返回值（提示文案要从回包/刷新后的列表里取名字与版本）。 */
    function rpcResult(method: string, result: unknown): () => void {
      const orig = h.handleClientRequest;
      h.handleClientRequest = (m: string, params?: unknown) =>
        m === method ? result : orig(m, params);
      return () => {
        h.handleClientRequest = orig;
      };
    }

    it("addMarketplace reports the marketplace name returned by the SDK", async () => {
      const { host } = await readyHost();
      const restore = rpcResult("addMarketplace", { name: "团队市场" });
      try {
        await host.handleWebviewMessage({
          command: "addMarketplace",
          input: "owner/repo",
        });
      } finally {
        restore();
      }
      expect(shownToasts().at(-1)?.message).toBe("已添加市场「团队市场」");
    });

    it("removeMarketplace reports the removed marketplace name", async () => {
      const { host } = await readyHost();
      await host.handleWebviewMessage({
        command: "removeMarketplace",
        name: "团队市场",
      });
      expect(shownToasts().at(-1)?.message).toBe("已移除市场「团队市场」");
    });

    it("updateMarketplace reports the market name and the upgraded count", async () => {
      const { host } = await readyHost();
      const restore = rpcResult("updateMarketplace", { updated: 3 });
      try {
        await host.handleWebviewMessage({
          command: "updateMarketplace",
          name: "团队市场",
        });
      } finally {
        restore();
      }
      expect(toastMessages()).toContain("「团队市场」已更新 3 个插件");
      // 批量更新也是插件变更 ⇒ 追加一次「待应用」弹窗。
      expect(pendingPluginPrompts()).toBe(1);
    });

    it("updateMarketplace with nothing to upgrade reports 已是最新", async () => {
      const { host } = await readyHost();
      await host.handleWebviewMessage({
        command: "updateMarketplace",
        name: "团队市场",
      });
      expect(shownToasts().at(-1)?.message).toBe("「团队市场」已是最新");
    });

    it("installPlugin reports the plugin name and the chosen scope", async () => {
      const { host } = await readyHost();
      const restore = rpcResult("listPlugins", {
        plugins: [{ id: "demo@团队市场", name: "demo", version: "1.0.0" }],
      });
      try {
        await host.handleWebviewMessage({
          command: "installPlugin",
          pluginId: "demo@团队市场",
          scope: "project",
        });
      } finally {
        restore();
      }
      expect(toastMessages()).toContain("已安装「demo」（作用域：project）");
      expect(pendingPluginPrompts()).toBe(1);
    });

    it("uninstallPlugin reports the plugin name taken from the plugin id", async () => {
      const { host } = await readyHost();
      await host.handleWebviewMessage({
        command: "uninstallPlugin",
        pluginId: "demo@团队市场",
      });
      expect(toastMessages()).toContain("已卸载「demo」");
    });

    it("uninstallPlugin forwards the scope picked in the dialog", async () => {
      // spec plugin A-015：卸载作用于弹窗里选中的作用域
      const { host } = await readyHost();
      await host.handleWebviewMessage({
        command: "uninstallPlugin",
        pluginId: "demo@团队市场",
        scope: "project",
      });
      expect(h.clientRequests).toContainEqual({
        method: "uninstallPlugin",
        params: expect.objectContaining({
          pluginId: "demo@团队市场",
          scope: "project",
        }),
      });
    });

    it("updatePlugin reports the version from the refreshed plugin list", async () => {
      const { host } = await readyHost();
      const restore = rpcResult("listPlugins", {
        plugins: [{ id: "demo@团队市场", name: "demo", version: "1.2.0" }],
      });
      try {
        await host.handleWebviewMessage({
          command: "updatePlugin",
          pluginId: "demo@团队市场",
        });
      } finally {
        restore();
      }
      expect(toastMessages()).toContain("已更新「demo」至 v1.2.0");
    });

    it("enable/disable report no result toast, but still emit the pending hint", async () => {
      const { host } = await readyHost();
      await host.handleWebviewMessage({
        command: "enablePlugin",
        pluginId: "demo@团队市场",
        scope: "user",
      });
      await host.handleWebviewMessage({
        command: "disablePlugin",
        pluginId: "demo@团队市场",
        scope: "user",
      });
      // 原型没给启用/禁用定义结果文案，但它是插件变更 ⇒ 每次变更各一次「待应用」
      // 信号（两个信号都落到同一个弹窗上，webview 侧布尔态不叠加）。
      expect(toastMessages()).toEqual([]);
      expect(pendingPluginPrompts()).toBe(2);
    });
  });

  it("listRewindCheckpoints replies with the agent checkpoints", async () => {
    const { host, sent } = await readyHost();
    await host.handleWebviewMessage({ command: "listRewindCheckpoints" });
    expect(lastAgent().listRewindCheckpoints).toHaveBeenCalled();
    expect(sent("rewindCheckpoints")[0]).toMatchObject({
      checkpoints: [{ id: "u1", content: "hello" }],
    });
  });

  it("getConfiguredModels replies with the agent model list for this pane", async () => {
    const { host, sent } = await readyHost();
    await host.handleWebviewMessage({ command: "getConfiguredModels" });
    expect(lastAgent().getConfiguredModels).toHaveBeenCalled();
    expect(sent("configuredModels")[0]).toMatchObject({
      models: ["gpt-4", "claude"],
      currentModel: "gpt-4",
      paneId: expect.any(String),
    });
  });

  it("setModel forwards the picked model to the pane agent", async () => {
    const { host } = await readyHost();
    await host.handleWebviewMessage({ command: "setModel", model: "claude" });
    expect(lastAgent().setModel).toHaveBeenCalledWith("claude");
  });

  it("askBtw replies with the agent answer and echoed question", async () => {
    const { host, sent } = await readyHost();
    await host.handleWebviewMessage({
      command: "askBtw",
      question: "weather?",
    });
    expect(lastAgent().askBtw).toHaveBeenCalledWith("weather?", {
      requestId: undefined,
      history: undefined,
    });
    expect(sent("btwResponse")[0]).toMatchObject({
      question: "weather?",
      answer: "**Sunny** weather",
    });
  });

  it("askBtw forwards the follow-up history and echoes the requestId back", async () => {
    const { host, sent } = await readyHost();
    const history = [{ question: "weather?", answer: "Sunny" }];
    await host.handleWebviewMessage({
      command: "askBtw",
      question: "and tomorrow?",
      requestId: "btw-2",
      history,
    });

    expect(lastAgent().askBtw).toHaveBeenCalledWith("and tomorrow?", {
      requestId: "btw-2",
      history,
    });
    // 回包带 requestId：多轮之后面板靠它把答案放回对应那一轮
    expect(sent("btwResponse")[0]).toMatchObject({
      question: "and tomorrow?",
      requestId: "btw-2",
    });
  });

  it("askBtw forwards the side-chat segment id so the engine freezes the prefix", async () => {
    const { host } = await readyHost();
    await host.handleWebviewMessage({
      command: "askBtw",
      question: "weather?",
      segmentId: "btwseg-1",
    });

    expect(lastAgent().askBtw).toHaveBeenCalledWith("weather?", {
      requestId: undefined,
      history: undefined,
      segmentId: "btwseg-1",
    });
  });

  it("closeBtw tells the pane's agent to drop that segment", async () => {
    const { host } = await readyHost();
    await host.handleWebviewMessage({
      command: "closeBtw",
      segmentId: "btwseg-1",
    });

    expect(lastAgent().closeBtw).toHaveBeenCalledWith("btwseg-1");
  });

  it("askBtw posts btwError when the agent is missing", async () => {
    // A host that never spawned an agent (no workdir picked) has no pane agent.
    const { host, sent } = createHost();
    await host.handleWebviewMessage({
      command: "askBtw",
      question: "weather?",
    });
    expect(sent("btwError")[0]).toMatchObject({
      question: "weather?",
      error: expect.any(String),
    });
  });

  it("requestSlashCommands includes btw in the merged list", async () => {
    const { host, sent } = await readyHost();
    await host.handleWebviewMessage({
      command: "requestSlashCommands",
      filterText: "",
    });

    const resp = sent("slashCommandsResponse")[0];
    const names = (resp.commands as Array<{ name: string }>).map((c) => c.name);
    expect(names).toContain("btw");
  });

  it("dispose destroys the agent and the client", async () => {
    const { host } = await readyHost();
    await host.dispose();
    expect(lastAgent().destroy).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// dev servers (desktop-dev-servers.md)
// ---------------------------------------------------------------------------

describe("dev servers (desktop-dev-servers.md)", () => {
  /** launch.json 的落盘位置：宿主与 launchConfig 都用 path.resolve 后的绝对路径。 */
  const launchFileOf = (workdir: string) =>
    path.join(path.resolve(workdir), ".wave", "launch.json");

  /** 往 mock 的 fs 文件表里塞一份 launch.json。 */
  const seedLaunchConfig = (workdir: string, configurations: unknown[]) => {
    h.files.set(
      launchFileOf(workdir),
      JSON.stringify({ configurations }, null, 2),
    );
  };

  /**
   * 一条会话索引。worktree 会话的两个目录是不同的：cwd 是工作树，workdir 是
   * 侧边栏分组用的原仓库根，所以两者都要能单独指定。
   */
  const indexEntry = (sessionId: string, cwd: string, workdir = cwd) => ({
    sessionId,
    title: sessionId,
    host: "local",
    workdir,
    cwd,
    createdAt: 1,
    lastActiveAt: 1,
  });

  it("desktopDevServersSync 广播整表：条目带绝对 workdir，坏条目计入 unavailableByWorkdir", async () => {
    const { host, sent } = createHost();
    const workdir = path.resolve("/work/a");
    seedLaunchConfig("/work/a", [
      { name: "web", runtimeExecutable: "npm", runtimeArgs: ["run", "dev"] },
      // 缺 runtimeExecutable：launchConfig 跳过这一条并计数（场景 4），
      // 卡片底部靠这个数字显示「N 条配置不可用」。
      { name: "broken", runtimeArgs: ["run", "start"] },
    ]);

    await host.handleWebviewMessage({
      command: "desktopDevServersSync",
      workdir: "/work/a",
    });

    const change = sent("devServersChange").at(-1);
    expect(change?.servers).toEqual([
      { id: `${workdir}::web`, name: "web", workdir, status: "stopped" },
    ]);
    // 坏条目数按工作根下发（卡片底部「1 条配置不可用」）；键是宿主的绝对
    // 路径，不是 webview 传进来的原始字符串（归一由下一条用例钉）。
    expect(change?.unavailableByWorkdir).toEqual({ [workdir]: 1 });
  });

  it("同一服务名重复 sync 不重复出现，坏条目计数也不累加", async () => {
    const { host, sent } = createHost();
    const workdir = path.resolve("/work/a");
    seedLaunchConfig("/work/a", [
      { name: "web", runtimeExecutable: "npm", runtimeArgs: ["run", "dev"] },
    ]);

    for (let i = 0; i < 3; i += 1) {
      await host.handleWebviewMessage({
        command: "desktopDevServersSync",
        workdir: "/work/a",
      });
    }

    // 同一个工作根的另一种写法（webview 的 sessionCwd 可能带尾部分隔符）：
    // 归一之后必须落到同一条记录、同一张 map 键上，否则卡片按自己那份
    // 绝对路径查不到条目。
    await host.handleWebviewMessage({
      command: "desktopDevServersSync",
      workdir: "/work/a/.",
    });

    const change = sent("devServersChange").at(-1);
    // 记录按 id（工作根 + 名字）去重：换成「每次 sync 追加一条」就是两行同名卡。
    expect(change?.servers).toHaveLength(1);
    expect(change?.servers[0]?.name).toBe("web");
    // 每轮都重新读盘，计数是「这一份文件里坏了几条」而不是累计值；
    // 键也只有一个，说明两次 sync 落在同一个工作根上。
    expect(change?.unavailableByWorkdir).toEqual({ [workdir]: 0 });
  });

  it("desktopDevServerLogs 用请求里的 id 查日志，回包字段叫 serverId", async () => {
    const { host, sent } = createHost();
    const id = `${path.resolve("/work/a")}::web`;

    await host.handleWebviewMessage({
      command: "desktopDevServerLogs",
      id,
      requestId: "logs-1",
    });

    // 请求带 id、回包带 serverId（契约两侧字段名不同）；把 id 原样回成 id
    // 会让 webview 认不出这份历史属于哪个服务。
    expect(sent("desktopDevServerLogsResult")).toEqual([
      {
        command: "desktopDevServerLogsResult",
        paneId: "pane-1",
        requestId: "logs-1",
        serverId: id,
        lines: [],
      },
    ]);
  });

  it("desktopDevServerAdd 拒绝不可用候选：ok=false 且不写 launch.json", async () => {
    const { host, sent } = createHost();
    // 这一笔不该走到启动；桩上只为「万一走到了，断言能抓住」。
    const startSpy = vi.spyOn(DevServerManager.prototype, "start");
    try {
      await host.handleWebviewMessage({
        command: "desktopDevServerAdd",
        workdir: "/work/a",
        requestId: "add-1",
        candidate: {
          name: "dev",
          framework: "unknown",
          port: 3000,
          // 白名单外的 runner：静态发现会标 runner-not-allowed，宿主落盘前
          // 还要自己再验一遍（候选来自页面，不能信）。
          runtimeExecutable: "cargo",
          runtimeArgs: ["run"],
          blockedReason: "runner-not-allowed",
        },
      });

      expect(sent("desktopDevServerAddResult")).toEqual([
        {
          command: "desktopDevServerAddResult",
          paneId: "pane-1",
          requestId: "add-1",
          name: "dev",
          ok: false,
          error: "这条候选不可用：runner-not-allowed",
        },
      ]);
      // 不写盘、不启动：不可用的候选一律不能一键落成配置。
      expect(h.files.has(launchFileOf("/work/a"))).toBe(false);
      expect(startSpy).not.toHaveBeenCalled();
    } finally {
      // 断言必须赶在 mockRestore 之前 —— restore 会连带清空调用记录。
      startSpy.mockRestore();
    }
  });

  it("desktopDevServerAdd 接受合法候选：ok=true、launch.json 追加一条、立刻交给 manager 启动", async () => {
    const { host, sent } = createHost();
    const workdir = path.resolve("/work/a");
    const launchFile = launchFileOf("/work/a");
    h.existingPaths.add(workdir);
    seedLaunchConfig("/work/a", [
      { name: "web", runtimeExecutable: "npm", runtimeArgs: ["run", "dev"] },
    ]);
    // 启动那一步会真的 spawn 一个 npm，这一笔只钉「落盘 + 交给 manager 启动」；
    // 进程托管本身由 devServers.manager.test.ts 用注入的 spawn 覆盖。
    const startSpy = vi
      .spyOn(DevServerManager.prototype, "start")
      .mockResolvedValue({ ok: true });
    try {
      await host.handleWebviewMessage({
        command: "desktopDevServerAdd",
        workdir: "/work/a",
        requestId: "add-2",
        candidate: {
          name: "vite",
          framework: "vite",
          port: 5173,
          runtimeExecutable: "npm",
          runtimeArgs: ["run", "vite"],
        },
      });

      expect(sent("desktopDevServerAddResult")).toEqual([
        {
          command: "desktopDevServerAddResult",
          paneId: "pane-1",
          requestId: "add-2",
          name: "vite",
          ok: true,
        },
      ]);
      const written = JSON.parse(String(h.files.get(launchFile))) as {
        configurations: unknown[];
      };
      // 追加而不是覆盖：用户原有的那条必须原样留着（写坏了等于删配置）。
      expect(written.configurations).toEqual([
        { name: "web", runtimeExecutable: "npm", runtimeArgs: ["run", "dev"] },
        {
          name: "vite",
          runtimeExecutable: "npm",
          runtimeArgs: ["run", "vite"],
          port: 5173,
        },
      ]);
      // 落盘之后必须接着启动：配置写好了不启动，用户还要自己点一次「启动」。
      expect(startSpy).toHaveBeenCalledWith(workdir, "vite");
    } finally {
      startSpy.mockRestore();
    }
  });

  it("desktopDevServerStopAll 没有运行中的服务时回 ok=true", async () => {
    const { host, sent } = createHost();

    await host.handleWebviewMessage({
      command: "desktopDevServerStopAll",
      workdir: "/work/a",
      requestId: "stop-all-1",
    });

    expect(sent("desktopDevServerStopAllResult")).toEqual([
      {
        command: "desktopDevServerStopAllResult",
        paneId: "pane-1",
        requestId: "stop-all-1",
        ok: true,
      },
    ]);
  });

  it("删会话时该工作根上再无别的会话，才停这个根上的服务（场景 27）", async () => {
    const { host, store } = await readyHost();
    // worktree 会话：停的是工作树（cwd），不是侧边栏分组用的原仓库根（workdir）。
    store.upsertSession(indexEntry("del-1", "/work/solo", "/work/repo"));
    const stopSpy = vi
      .spyOn(DevServerManager.prototype, "stopForWorkdir")
      .mockResolvedValue(undefined);
    try {
      await host.handleWebviewMessage({
        command: "desktopDeleteSession",
        sessionId: "del-1",
      });

      // 停的是**归一后的绝对路径**：宿主把索引里的 cwd 直接 path.resolve 后传下去。
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(stopSpy).toHaveBeenCalledWith(path.resolve("/work/solo"));
    } finally {
      stopSpy.mockRestore();
    }
  });

  it("同一工作根下还有别的会话时，删会话不停服务", async () => {
    const { host, store } = await readyHost();
    store.upsertSession(indexEntry("del-1", "/work/shared"));
    store.upsertSession(indexEntry("keep-1", "/work/shared"));
    const stopSpy = vi
      .spyOn(DevServerManager.prototype, "stopForWorkdir")
      .mockResolvedValue(undefined);
    try {
      await host.handleWebviewMessage({
        command: "desktopDeleteSession",
        sessionId: "del-1",
      });

      // 服务按工作根归属、不是按会话：同目录还有会话就一条都不能停。
      expect(stopSpy).not.toHaveBeenCalled();
    } finally {
      stopSpy.mockRestore();
    }
  });

  it("dispose() 收回 launch.json 的轮询并正常返回", async () => {
    const { host } = createHost();
    seedLaunchConfig("/work/a", []);
    await host.handleWebviewMessage({
      command: "desktopDevServersSync",
      workdir: "/work/a",
    });
    const watched = h.watchFileCalls.slice();
    expect(watched).toEqual([
      path.join(path.resolve("/work/a"), ".wave", "launch.json"),
      path.join(path.resolve("/work/a"), ".claude", "launch.json"),
    ]);

    await expect(host.dispose()).resolves.toBeUndefined();

    // 漏掉 unwatchFile 的轮询会在窗口销毁后继续读盘（Electron 退出前还会
    // 触发一次 refresh，对着已经没了的 webContents 推消息）。
    expect(h.unwatchFileCalls.slice().sort()).toEqual(watched.slice().sort());
  });

  it("manager 的 dispose 卡住时，宿主退出仍在上限内返回（4s 上限）", async () => {
    const { host } = createHost();
    // 模拟一棵杀不干净的进程树：manager.dispose() 永不 resolve。
    const hang = vi
      .spyOn(DevServerManager.prototype, "dispose")
      .mockReturnValue(new Promise<void>(() => {}));
    vi.useFakeTimers();
    try {
      const disposed = host.dispose();
      // 退出总预算只有 5s（quitHandler 的 SHUTDOWN_TIMEOUT_MS），disposeDevServers
      // 用 Promise.race 把等待截到 4s：时钟推过去之后退出必须已经完成。
      await vi.advanceTimersByTimeAsync(4000);
      await expect(disposed).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
      hang.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// sidebar session tree (FR-020)
// ---------------------------------------------------------------------------

describe("session tree", () => {
  const makeIndexEntry = (
    sessionId: string,
    workdir: string,
    overrides: Record<string, unknown> = {},
  ) => ({
    sessionId,
    title: `Session ${sessionId}`,
    host: "local",
    workdir,
    cwd: workdir,
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    ...overrides,
  });

  it("derives groups from the session index (not recents) on webviewReady", async () => {
    const { host, store, sent } = createHost();
    // /work/only-recent is in recents but has no sessions -> must NOT appear as a group.
    // /work/only-index has sessions but is not in recents -> still a group.
    // 新对话只落在还存在的最近目录上（见 firstExistingRecentWorkdir），这里要的是
    // 「按最近目录起了唯一一个空会话」，所以那份目录得在磁盘上。
    store.addRecentWorkdir({ host: "local", path: "/work/only-recent" });
    h.existingPaths.add("/work/only-recent");
    store.upsertSession(makeIndexEntry("s1", "/work/a", { createdAt: 1000 }));
    store.upsertSession(makeIndexEntry("s2", "/work/a", { createdAt: 2000 }));
    store.upsertSession(
      makeIndexEntry("s3", "/work/only-index", { createdAt: 3000 }),
    );

    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({ command: "webviewReady" });

    await vi.waitFor(() => {
      expect(sent("desktopSessionTree").length).toBeGreaterThanOrEqual(1);
    });
    const tree = sent("desktopSessionTree").at(-1);
    // Groups ordered by latest session createdAt desc; sessions within a group desc.
    // 两个目录都不在 h.existingPaths 里 ⇒ 组级 folderMissing（侧栏标题行尾那颗
    // 「新建对话」据此不渲染，spec「侧栏分组标题上直接新建对话」场景 5）。
    expect(tree?.groups).toEqual([
      {
        host: "local",
        hostLabel: "本地",
        workdir: "/work/only-index",
        folderMissing: true,
        sessions: [expect.objectContaining({ sessionId: "s3" })],
      },
      {
        host: "local",
        hostLabel: "本地",
        workdir: "/work/a",
        folderMissing: true,
        sessions: [
          expect.objectContaining({ sessionId: "s2" }),
          expect.objectContaining({ sessionId: "s1" }),
        ],
      },
    ]);
    // Fresh-launch auto new-session (spec「会话管理」scenario 2) spawns ONE agent
    // at the most recent directory — /work/only-recent — even though that dir
    // has no index entries; the sidebar tree itself still derives groups from
    // the desktop session index, so /work/only-recent must not appear as a group.
    expect(h.agentInstances).toHaveLength(1);
    expect(lastAgent().currentWorkdir).toBe("/work/only-recent");
  });

  it("groups one directory spelled with either slash style into one group", async () => {
    const { host, store, sent } = createHost();
    // A worktree session's workdir is the repo root as `git worktree list`
    // printed it (`C:/…` on Windows); a plain open stores the OS spelling
    // (`C:\…`). Same directory, so the sidebar must show a single group.
    store.upsertSession(
      makeIndexEntry("wt", "C:/Users/foo/repo", { createdAt: 1000 }),
    );
    store.upsertSession(
      makeIndexEntry("plain", "C:\\Users\\foo\\repo", { createdAt: 2000 }),
    );

    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({ command: "webviewReady" });

    await vi.waitFor(() => {
      expect(sent("desktopSessionTree").length).toBeGreaterThanOrEqual(1);
    });
    const groups = sent("desktopSessionTree").at(-1)?.groups as Array<{
      workdir: string;
      sessions: Array<{ sessionId: string }>;
    }>;
    expect(groups).toHaveLength(1);
    expect(groups[0].workdir).toBe("C:\\Users\\foo\\repo");
    expect(groups[0].sessions.map((s) => s.sessionId)).toEqual(["plain", "wt"]);
  });

  it("shows every session in a group, not a capped subset", async () => {
    const { host, store, sent } = createHost();
    store.addRecentWorkdir({ host: "local", path: "/work/a" });
    for (let i = 0; i < 7; i++) {
      store.upsertSession(
        makeIndexEntry(`s${i}`, "/work/a", { createdAt: Date.now() + i }),
      );
    }

    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({ command: "webviewReady" });

    await vi.waitFor(() => {
      expect(sent("desktopSessionTree").length).toBeGreaterThanOrEqual(1);
    });
    const groups = sent("desktopSessionTree").at(-1)?.groups as Array<{
      sessions: Array<{ sessionId: string }>;
    }>;
    expect(groups[0].sessions).toHaveLength(7);
    // Sorted by createdAt desc — the newest first.
    expect(groups[0].sessions[0].sessionId).toBe("s6");
  });

  it("keeps creation order when activity bumps lastActiveAt", async () => {
    const { host, store, sent } = createHost();
    store.upsertSession(
      makeIndexEntry("s1", "/work/a", { createdAt: 1000, lastActiveAt: 1000 }),
    );
    store.upsertSession(
      makeIndexEntry("s2", "/work/a", { createdAt: 2000, lastActiveAt: 2000 }),
    );

    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({ command: "webviewReady" });
    await vi.waitFor(() => {
      expect(sent("desktopSessionTree").length).toBeGreaterThanOrEqual(1);
    });

    // Activity on the older session must not move it above the newer one.
    store.touchSession("s1", Date.now() + 5000);
    await host.handleWebviewMessage({ command: "webviewReady" });

    await vi.waitFor(() => {
      expect(sent("desktopSessionTree").length).toBeGreaterThanOrEqual(2);
    });
    const groups = sent("desktopSessionTree").at(-1)?.groups as Array<{
      sessions: Array<{ sessionId: string }>;
    }>;
    expect(groups[0].sessions.map((s) => s.sessionId)).toEqual(["s2", "s1"]);
  });

  it("re-registering an existing session keeps its original createdAt", async () => {
    const { store } = await readyHost();
    store.upsertSession(
      makeIndexEntry("sess-x", "/work/a", {
        createdAt: 1000,
        lastActiveAt: 1000,
      }),
    );

    // The live agent re-registers the same session (sessionIdChange after
    // restore) — creation time must survive while activity time still bumps.
    // A message event marks it as a real conversation first; the id change then
    // re-registers it in the index.
    fireUserMessage(lastAgent());
    fireSessionId(lastAgent(), "sess-x");

    const entry = store.getSessionIndex().find((e) => e.sessionId === "sess-x");
    expect(entry?.createdAt).toBe(1000);
    expect(entry?.lastActiveAt).toBeGreaterThan(1000);
  });

  it("desktopSelectSession on a historical session spawns a fresh agent and restores (FR-031)", async () => {
    const { host } = await readyHost();
    const before = h.agentInstances.length;

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-x",
    });

    // Spawn + restore run behind the sweep overlay — both resolve in the background.
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(before + 1);
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("sess-x");
    });
  });

  it("desktopSelectSession in another directory switches workdir first", async () => {
    const { host, store } = await readyHost();
    store.addRecentWorkdir({ host: "local", path: "/work/b" });
    h.existingPaths.add("/work/b");
    const before = h.agentInstances.length;

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/b",
      sessionId: "sess-y",
    });

    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(before + 1);
      expect(lastAgent().initialize).toHaveBeenCalledWith(
        expect.objectContaining({ workdir: "/work/b" }),
      );
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("sess-y");
    });
  });

  it("desktopSelectSession with a gone directory still enters the session", async () => {
    const { host, store, sent } = await readyHost();
    store.upsertSession(makeIndexEntry("sess-z", "/gone"));

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/gone",
      sessionId: "sess-z",
    });

    // 「换文件夹继续」：目录没了不等于会话没了 —— 转录还在
    // `~/.wave/projects/<…>/<sessionId>.jsonl` 里，历史读得到，所以本地会话照样
    // spawn + restore，界面把输入框换成恢复提示（desktop-sessions.md「会话目录
    // 缺失后的恢复（换文件夹继续）」场景 2/3）。
    await vi.waitFor(() => {
      expect(lastAgent().initialize).toHaveBeenCalledWith(
        expect.objectContaining({ workdir: "/gone" }),
      );
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("sess-z");
    });
    // 索引条目与最近目录一律不动，也不再弹「已从会话列表移除」这类删除提示。
    expect(store.getSessionIndex().some((e) => e.sessionId === "sess-z")).toBe(
      true,
    );
    expect(store.getRecentWorkdirs()).toEqual(
      expect.arrayContaining([{ host: "local", path: "/work/a" }]),
    );
    expect(
      shownToasts().some((t) =>
        t.message.includes("已从最近列表与会话列表移除"),
      ),
    ).toBe(false);
    // 扫光遮罩期间的这一帧就要带上「目录缺失」：遮罩下面/落地之后都该是恢复
    // 提示，而不是一个能打字的输入框。
    expect(
      sent("setInitialState").filter((s) => s?.session?.id === "sess-z")[0],
    ).toMatchObject({
      isRestoring: true,
      session: { folderMissing: true },
    });
  });

  it("desktopSelectSession keeps folderMissing on session/title updates (local only)", async () => {
    const { host, store, sent } = await readyHost();
    store.upsertSession(makeIndexEntry("sess-live", "/gone"));

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/gone",
      sessionId: "sess-live",
    });
    await vi.waitFor(() => {
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("sess-live");
    });

    // sessionIdChange 推的当前会话也要带标记（宿主只在这个字段上表达侧栏那张
    // 「目录缺失」的恢复提示，缺字段等于「目录正常」）。
    fireSessionId(lastAgent(), "sess-live");
    expect(sent("updateCurrentSession").at(-1)?.session).toMatchObject({
      id: "sess-live",
      folderMissing: true,
    });

    // 改名只换标题：不能顺手把「目录缺失」抹掉，否则恢复入口会在改名后消失。
    await host.handleWebviewMessage({
      command: "renameSession",
      sessionId: "sess-live",
      title: "新标题",
      requestId: "req-rename",
    });
    expect(sent("updateCurrentSession").at(-1)?.session).toMatchObject({
      id: "sess-live",
      customTitle: "新标题",
      folderMissing: true,
    });
  });

  it("marks a session whose directory is gone as folderMissing (local only)", async () => {
    const { host, store, sent } = createHost();
    h.existingPaths.add("/work/a");
    store.upsertSession(makeIndexEntry("sess-ok", "/work/a", { createdAt: 1 }));
    store.upsertSession(makeIndexEntry("sess-gone", "/gone", { createdAt: 2 }));
    // 远端目录在这里无从探测（探测是异步 RPC，且「连不上」不等于「目录没了」），
    // 所以远端会话一律不置字段 —— 条目照样留在树上。
    store.upsertSession(
      makeIndexEntry("sess-remote", "/work/remote-x", {
        host: "ssh.example",
        createdAt: 3,
      }),
    );

    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({ command: "webviewReady" });

    await vi.waitFor(() => {
      expect(sent("desktopSessionTree").length).toBeGreaterThanOrEqual(1);
    });
    const sessions = (sent("desktopSessionTree").at(-1)?.groups ?? []).flatMap(
      (group) => group.sessions,
    );
    expect(sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionId: "sess-gone",
          folderMissing: true,
        }),
        expect.objectContaining({ sessionId: "sess-ok" }),
        expect.objectContaining({ sessionId: "sess-remote" }),
      ]),
    );
    const byId = (id: string) => sessions.find((s) => s.sessionId === id);
    expect(byId("sess-ok")).not.toHaveProperty("folderMissing");
    expect(byId("sess-remote")).not.toHaveProperty("folderMissing");
  });

  it("refreshes the tree when a turn ends (touchSessionInIndex)", async () => {
    const { sent } = await readyHost();
    // readyHost leaves the index empty -> no tree posts yet. Seed a session so
    // refreshSessionTree actually emits (an empty index is a no-op post). The
    // sessionIdChange registration only fires for sessions with content.
    seedConversation(lastAgent(), "sess-1");
    await vi.waitFor(() => {
      expect(sent("desktopSessionTree").length).toBeGreaterThanOrEqual(1);
    });
    const before = sent("desktopSessionTree").length;

    lastAgent().callbacks.onLoadingChange(false);

    await vi.waitFor(() => {
      expect(sent("desktopSessionTree").length).toBe(before + 1);
    });
  });

  it("refreshes the tree when a new session starts (registerSessionInIndex)", async () => {
    const { sent } = await readyHost();
    // readyHost leaves the index empty -> no tree posts yet.
    expect(sent("desktopSessionTree")).toHaveLength(0);

    seedConversation(lastAgent(), "sess-2");

    await vi.waitFor(() => {
      expect(sent("desktopSessionTree").length).toBe(1);
    });
  });

  it("desktopDeleteSession removes from index and refreshes tree", async () => {
    const { host, store, sent } = await readyHost();
    store.upsertSession(makeIndexEntry("del-1", "/work/a"));
    store.upsertSession(makeIndexEntry("del-2", "/work/a"));

    await host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: "del-1",
    });

    await vi.waitFor(() => {
      const tree = sent("desktopSessionTree").at(-1);
      const sessions =
        (tree?.groups as Array<{ sessions: Array<{ sessionId: string }> }>)?.[0]
          ?.sessions ?? [];
      expect(sessions.some((s) => s.sessionId === "del-1")).toBe(false);
      expect(sessions.some((s) => s.sessionId === "del-2")).toBe(true);
    });
  });

  it("desktopDeleteSession on the live session destroys it and returns to a fresh session (FR-031)", async () => {
    const { host, store } = await readyHost();
    lastAgent().callbacks.onSessionIdChange("live-1");
    const doomed = lastAgent();
    const before = h.agentInstances.length;

    await host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: "live-1",
    });

    expect(doomed.destroy).toHaveBeenCalled();
    expect(store.getSessionIndex().some((e) => e.sessionId === "live-1")).toBe(
      false,
    );
    // A fresh session replaced the deleted active one.
    expect(h.agentInstances).toHaveLength(before + 1);
  });

  it("repro: 终止并删除唯一会话后再次新建对话立即生效（用户反馈「点不动」）", async () => {
    const { host, store } = await readyHost();
    const doomed = lastAgent();
    seedConversation(doomed, "live-1");
    doomed.isStreaming = true;

    // 终止（mock 的 abortMessage 不改变流式态，手动复位模拟真实行为）
    await host.handleWebviewMessage({ command: "abortMessage" });
    doomed.isStreaming = false;

    // 删除唯一会话：pane 释放 → 自动补一个空白新会话（agent C）
    await host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: "live-1",
    });
    await vi.waitFor(() => {
      expect(
        store.getSessionIndex().some((e) => e.sessionId === "live-1"),
      ).toBe(false);
    });
    expect(doomed.destroy).toHaveBeenCalled();

    // 再次新建对话：必须立即生效（不再被空白 agent 的 no-op 守卫拦截），
    // 空白 agent C 被替换销毁，不留孤儿
    const before = h.agentInstances.length;
    await host.handleWebviewMessage({ command: "newSession" });
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(before + 1);
    });
  });

  it("desktopDeleteSession on the active session does not clobber a session selected while destroy is in flight", async () => {
    const { host, store, sent } = await readyHost();
    fireSessionId(lastAgent(), "live-1");
    const doomed = lastAgent();
    store.upsertSession(makeIndexEntry("hist-b", "/work/a"));

    // Destroy is slow in the real CLI (telemetry shutdown, MCP/LSP cleanup),
    // so the delete handler stays in flight while the user clicks another session.
    let releaseDestroy: () => void = () => {};
    doomed.destroy.mockImplementation(
      () =>
        new Promise<undefined>((resolve) => {
          releaseDestroy = () => resolve(undefined);
        }),
    );

    const deletePromise = host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: "live-1",
    });
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "hist-b",
    });

    releaseDestroy();
    await deletePromise;

    const states = sent("setInitialState");
    const last = states.at(-1);
    expect(last?.session).toMatchObject({ id: "hist-b" });
    expect(last?.messages).toHaveLength(1);
  });

  it("desktopSelectSession on a historical session activates only after restore (no empty-state flash)", async () => {
    const { host, store, send, sent } = await readyHost();
    store.upsertSession(makeIndexEntry("hist-1", "/work/a"));
    send.mockClear();

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "hist-1",
    });

    // Optimistic switch: the very first setInitialState already targets the
    // selected session and raises the sweep overlay — no interim empty state.
    const states = sent("setInitialState");
    expect(states[0]?.isRestoring).toBe(true);
    expect(states[0]?.session).toMatchObject({ id: "hist-1" });
    expect(states[0]?.messages).toHaveLength(0);

    // Restore completes in the background: overlay drops, transcript lands.
    await vi.waitFor(() => {
      const last = sent("setInitialState").at(-1);
      expect(last?.isRestoring).toBe(false);
      expect(last?.session).toMatchObject({ id: "hist-1" });
      expect(last?.messages).toHaveLength(1);
    });
  });

  it("selecting another session while a restore is in flight supersedes it and discards the stale agent", async () => {
    const { host, sent } = await readyHost();
    const before = h.agentInstances.length;

    // Real stdio startup takes seconds — gate initialize so both restores stay
    // in flight until the second selection has landed.
    let resolveInit!: () => void;
    h.initializeGate = new Promise<void>((r) => {
      resolveInit = r;
    });
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-A",
    });
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(before + 1);
    });
    const staleAgent = lastAgent();
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-B",
    });
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(before + 2);
    });
    const winningAgent = lastAgent();

    resolveInit();

    // The superseded restore aborts at the token check and its freshly spawned
    // agent is destroyed, while the winning restore lands in the pane.
    await vi.waitFor(() => {
      expect(staleAgent.destroy).toHaveBeenCalled();
      expect(sent("setInitialState").at(-1)).toMatchObject({
        isRestoring: false,
        session: { id: "sess-B" },
      });
    });
    expect(staleAgent.restoreSession).not.toHaveBeenCalled();
    expect(winningAgent.destroy).not.toHaveBeenCalled();
    expect(winningAgent.restoreSession).toHaveBeenCalledWith("sess-B");
  });

  it("a failed restore drops the overlay, keeps the previous agent, and pushes a system message", async () => {
    const { host, sent } = await readyHost();
    const agent1 = lastAgent(); // sess-1 bound to the sole pane
    const before = h.agentInstances.length;

    let resolveInit!: () => void;
    h.initializeGate = new Promise<void>((r) => {
      resolveInit = r;
    });
    const selectPromise = host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-bad",
    });
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(before + 1);
    });
    // Parked at initialize — restoreSession hasn't run yet; make it fail.
    const restoreAgent = lastAgent();
    restoreAgent.restoreSession.mockRejectedValueOnce(new Error("boom"));

    resolveInit();
    await selectPromise;

    // The overlay clears and the previous session's state falls back.
    await vi.waitFor(() => {
      const last = sent("setInitialState").at(-1);
      expect(last?.isRestoring).toBe(false);
      expect(last?.session).toMatchObject({ id: "sess-1" });
    });
    expect(restoreAgent.destroy).toHaveBeenCalled();
    expect(agent1.destroy).not.toHaveBeenCalled();
    expect(agent1.restoreSession).not.toHaveBeenCalled();
    const sysMsgs = sent("appendMessage").filter((m) =>
      JSON.stringify(m).includes("恢复会话失败"),
    );
    expect(sysMsgs).toHaveLength(1);
  });

  it("a restore failing with not-found-on-disk removes the entry and toasts (no raw error in chat)", async () => {
    const { host, store, sent } = await readyHost();
    const agent1 = lastAgent(); // sess-1 bound to the sole pane
    const before = h.agentInstances.length;
    store.upsertSession(makeIndexEntry("gone-2", "/work/a"));

    let resolveInit!: () => void;
    h.initializeGate = new Promise<void>((r) => {
      resolveInit = r;
    });
    const selectPromise = host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "gone-2",
    });
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(before + 1);
    });
    const restoreAgent = lastAgent();
    restoreAgent.restoreSession.mockRejectedValueOnce(
      new Error("Session gone-2 not found on disk"),
    );

    resolveInit();
    await selectPromise;

    await vi.waitFor(() => {
      // Index entry dropped — the sidebar must not keep a permanently broken
      // session that re-fails on every click (spec「会话记录在磁盘上不存在或中段
      // 损坏」).
      expect(
        store.getSessionIndex().some((e) => e.sessionId === "gone-2"),
      ).toBe(false);
      // A toast explains, and the raw engine error never reaches the chat.
      expect(
        shownToasts().some((t) =>
          t.message.includes("会话记录在磁盘上不存在或已损坏"),
        ),
      ).toBe(true);
      expect(
        sent("appendMessage").filter((m) =>
          JSON.stringify(m).includes("not found on disk"),
        ),
      ).toHaveLength(0);
      expect(
        sent("appendMessage").filter((m) =>
          JSON.stringify(m).includes("恢复会话失败"),
        ),
      ).toHaveLength(0);
      // The pane falls back to the previous agent, not a stuck overlay.
      const last = sent("setInitialState").at(-1);
      expect(last?.isRestoring).toBe(false);
      expect(last?.session).toMatchObject({ id: "sess-1" });
    });
    expect(restoreAgent.destroy).toHaveBeenCalled();
    expect(agent1.destroy).not.toHaveBeenCalled();
  });

  it("a slow remote directory probe does not delay the pane switch (spec: 动画先于连接建立)", async () => {
    const { host, store, send, sent } = await readyHost();
    store.upsertSession(
      makeIndexEntry("rem-1", "/work/remote", { host: "ssh.example" }),
    );
    send.mockClear();

    // The probe rides the host's daemon tunnel (`listDirectories` RPC) — it
    // must not gate the "selected" feedback: park it on the gate and prove
    // the optimistic switch happens first.
    h.dirListGate = true;

    const selectPromise = host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/remote",
      sessionId: "rem-1",
    });

    // The pane switches and the sweep overlay raises while the probe is still
    // in flight.
    await vi.waitFor(() => {
      const first = sent("setInitialState")[0];
      expect(first?.isRestoring).toBe(true);
      expect(first?.session).toMatchObject({ id: "rem-1" });
    });
    await vi.waitFor(() => {
      expect(h.clientRequests.some((r) => r.method === "listDirectories")).toBe(
        true,
      );
    });

    h.dirListRelease?.({ resolvedPath: "/work/remote", dirs: [] });
    h.dirListGate = false;
    await selectPromise;
    await vi.waitFor(() => {
      const last = sent("setInitialState").at(-1);
      expect(last?.isRestoring).toBe(false);
      expect(last?.session).toMatchObject({ id: "rem-1" });
      expect(last?.messages).toHaveLength(1);
    });
  });

  it("a vanished remote directory is cleaned up in the background after the switch", async () => {
    const { host, store, send, sent } = await readyHost();
    store.upsertSession(
      makeIndexEntry("gone-1", "/work/remote", { host: "ssh.example" }),
    );
    send.mockClear();
    h.dirListResults.push(new Error("目录不存在或不可读：/work/remote"));

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/remote",
      sessionId: "gone-1",
    });

    // The optimistic overlay still raises; once the probe reports the directory
    // is gone, the restore is cancelled, the stale index entry removed, and a
    // system message explains — all behind the switch, never in front of it.
    await vi.waitFor(() => {
      const states = sent("setInitialState");
      expect(states.some((s) => s?.isRestoring === true)).toBe(true);
      expect(
        store.getSessionIndex().some((e) => e.sessionId === "gone-1"),
      ).toBe(false);
      const toasts = shownToasts().filter((t) =>
        t.message.includes("目录不存在"),
      );
      expect(toasts).toHaveLength(1);
      expect(
        sent("appendMessage").filter((m) =>
          JSON.stringify(m).includes("目录不存在"),
        ),
      ).toHaveLength(0);
      expect(states.at(-1)?.isRestoring).toBe(false);
    });
  });

  it("keeps the session index entry when the remote host is unreachable", async () => {
    const { host, store, send, sent } = await readyHost();
    store.upsertSession(
      makeIndexEntry("down-1", "/work/remote", { host: "ssh.example" }),
    );
    send.mockClear();
    // A dead host is a transport failure, not a vanished directory — the
    // probe must NOT clean up the session (desktop-remote.md「远端主机不可
    // 达时不得删除会话/最近目录」).
    h.dirListResults.push(
      new Error("ssh: connect to host ssh.example port 22: Connection refused"),
    );

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/remote",
      sessionId: "down-1",
    });

    await vi.waitFor(() => {
      expect(
        store.getSessionIndex().some((e) => e.sessionId === "down-1"),
      ).toBe(true);
      expect(
        shownToasts().some((t) =>
          t.message.includes("无法连接主机 ssh.example"),
        ),
      ).toBe(true);
      expect(shownToasts().some((t) => t.message.includes("目录不存在"))).toBe(
        false,
      );
      // Overlay drops and the previous session's state falls back.
      expect(sent("setInitialState").at(-1)).toMatchObject({
        isRestoring: false,
        session: { id: "sess-1" },
      });
    });
  });

  it("keeps a recent workdir when its remote host is unreachable", async () => {
    const { host, store, send } = await readyHost();
    store.addRecentWorkdir({ host: "ssh.example", path: "/work/remote" });
    send.mockClear();
    h.dirListResults.push(new Error("host down"));

    await host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      host: "ssh.example",
      path: "/work/remote",
    });

    expect(
      store.getRecentWorkdirs().some((r) => r.path === "/work/remote"),
    ).toBe(true);
    expect(
      shownToasts().some((t) => t.message.includes("无法连接主机 ssh.example")),
    ).toBe(true);
    expect(
      shownToasts().some((t) => t.message.includes("已从最近列表移除")),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 首次启动的进度文案 (spec ui/stdio-transport.md「首次启动的进度文案（运行时 /
// CLI / 工具依赖）」)
// ---------------------------------------------------------------------------

describe("startup progress line", () => {
  const indexEntry = (sessionId: string, workdir: string, host?: string) => ({
    sessionId,
    title: `Session ${sessionId}`,
    workdir,
    cwd: workdir,
    // 本地会话的 host 就是 "local"（与产品侧 upsertSession 的兜底一致）。
    host: host ?? "local",
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
  });

  it("pushes remote startup stages to the pane waiting for that host, then clears", async () => {
    const { host, store, send, sent } = await readyHost();
    store.upsertSession(indexEntry("rem-1", "/work/remote", "ssh.example"));
    send.mockClear();
    vi.mocked(ensureRemoteDaemon).mockImplementationOnce(
      async (_host, _source, _onNotice, onStage) => {
        onStage?.("checkingEnvironment");
        onStage?.("downloadingRuntime");
        return "/home/ssh.example/.wave/daemon.sock";
      },
    );

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/remote",
      sessionId: "rem-1",
    });

    // One line advancing in place (连接 → 检查环境 → 下载运行时), then a `null`
    // that ends the stage stream as the restore lands.
    await vi.waitFor(() => {
      expect(sent("loadingStage").at(-1)?.text).toBeNull();
    });
    const stages = sent("loadingStage");
    expect(stages.map((s) => s?.text)).toEqual([
      "正在连接 ssh.example…",
      "正在检查远端环境…",
      "正在下载 Node.js 运行时（约 50 MB）…",
      null,
    ]);
    // Stages are host-level, the text is pane-level: everything lands on the one
    // pane that is currently waiting for this host.
    const restoringPane = sent("setInitialState")[0]?.paneId;
    expect(restoringPane).toBeTruthy();
    expect(stages.every((s) => s?.paneId === restoringPane)).toBe(true);
  });

  it("shows the CLI-side stages (tool deps) delivered over the stdio channel", async () => {
    const { host, store, send, sent } = await readyHost();
    store.upsertSession(indexEntry("hist-1", "/work/a"));
    send.mockClear();
    // Real stdio startup takes seconds: hold the restore agent mid-initialize so
    // the pane is still waiting when the CLI reports its own stage.
    let releaseInit!: () => void;
    h.initializeGate = new Promise<void>((r) => {
      releaseInit = r;
    });

    const selectPromise = host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "hist-1",
    });
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(2);
    });
    h.globalHandlers.startupStage?.({ stage: "downloadingToolDeps" });

    h.initializeGate = null;
    releaseInit();
    await selectPromise;

    await vi.waitFor(() => {
      expect(sent("loadingStage").at(-1)?.text).toBeNull();
    });
    expect(sent("loadingStage").map((s) => s?.text)).toEqual([
      "正在下载工具依赖（搜索与图片处理）…",
      null,
    ]);
  });

  it("stays silent when the CLI copy is a cache hit", async () => {
    const { host, store, send, sent } = await readyHost();
    store.upsertSession(indexEntry("hist-2", "/work/a"));
    send.mockClear();

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "hist-2",
    });

    // Nothing to report, nothing shown — the 「正在同步 Wave CLI…」 line belongs
    // to a real copy only (spec 场景 3).
    await vi.waitFor(() => {
      expect(sent("setInitialState").at(-1)?.isRestoring).toBe(false);
    });
    expect(sent("loadingStage")).toHaveLength(0);
  });

  it("pushes host stages to a NEW-session pane too, and ends the line when the branch query lands", async () => {
    // 新会话里首次连一台远程主机：分支查询在等这次连接（隧道 + 运行时 + CLI），
    // 新会话的输入卡上就只有「分支加载中…」那一行——阶段文案也落到那里（spec
    // ui/stdio-transport.md 场景 9）。
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, store, send, sent } = await readyHost();
    store.addRecentWorkdir({ host: "prod", path: "/remote/repo" });
    send.mockClear();
    vi.mocked(ensureRemoteDaemon).mockImplementationOnce(
      async (_host, _source, _onNotice, onStage) => {
        onStage?.("checkingEnvironment");
        return "/home/prod/.wave/daemon.sock";
      },
    );

    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });

    // 这个分屏没有在恢复（没有 pendingRestore），照样是「此刻在等这台主机的人」。
    await vi.waitFor(() => {
      expect(sent("loadingStage").at(-1)?.text).toBeNull();
    });
    expect(sent("loadingStage").map((s) => s?.text)).toEqual([
      "正在连接 prod…",
      "正在检查远端环境…",
      null,
    ]);
    expect(sent("loadingStage").every((s) => s?.paneId === "pane-1")).toBe(
      true,
    );

    // CLI 侧阶段（工具依赖 / 启动会话）是在客户端连上之后才到线上的：文案重新出现…
    h.globalHandlers.startupStage?.({ stage: "downloadingToolDeps" });
    expect(sent("loadingStage").at(-1)?.text).toBe(
      "正在下载工具依赖（搜索与图片处理）…",
    );

    // …分支查询回包 = 那一行的等待结束，文案跟着它一起收（不留到下一次查询）。
    h.branchesResult = { branches: ["main"], current: "main" };
    await host.handleWebviewMessage({
      command: "desktopListGitBranches",
      workdir: "/remote/repo",
      paneId: "pane-1",
    });
    expect(sent("desktopGitBranches").at(-1)).toMatchObject({
      workdir: "/remote/repo",
      result: { current: "main" },
    });
    expect(sent("loadingStage").at(-1)?.text).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 宿主一次性提示（`hostNotice`：私有化未授权 / 登录过期 / settings 解析失败）
// (spec enterprise/server-managed-config.md「私有化未授权时给出一次性提示」)
// ---------------------------------------------------------------------------

describe("host notice toast", () => {
  const LICENSE_MESSAGE = "产品尚未授权，请联系企业管理员上传 license";

  it("surfaces the CLI-side notice as an error toast, verbatim", async () => {
    const { sent } = await readyHost();

    h.globalHandlers.hostNotice?.({
      kind: "licenseBlocked",
      message: LICENSE_MESSAGE,
    });

    const toasts = sent("showToast");
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.toast.message).toBe(LICENSE_MESSAGE);
    expect(toasts[0]?.toast.type).toBe("error");
  });

  it("shows each distinct copy once, and never repeats the same one", async () => {
    const { sent } = await readyHost();

    h.globalHandlers.hostNotice?.({
      kind: "licenseBlocked",
      message: LICENSE_MESSAGE,
    });
    // SDK 已按来源去重，主机侧兜住多主机（本地/WSL/远端各一个 CLI 进程）重复
    // 上报的同一条。
    h.globalHandlers.hostNotice?.({
      kind: "licenseBlocked",
      message: LICENSE_MESSAGE,
    });
    // 换了一条 = 新情况，文案不同，再弹一次。
    h.globalHandlers.hostNotice?.({
      kind: "authExpired",
      message: "您的订阅已到期，不可使用该产品!",
    });

    expect(sent("showToast").map((m) => m.toast.message)).toEqual([
      LICENSE_MESSAGE,
      "您的订阅已到期，不可使用该产品!",
    ]);
  });

  it("ignores a notification without copy", async () => {
    const { sent } = await readyHost();

    h.globalHandlers.hostNotice?.({ kind: "licenseBlocked" });
    h.globalHandlers.hostNotice?.({ kind: "licenseBlocked", message: "  " });

    expect(sent("showToast")).toHaveLength(0);
  });

  it("shows an expired-session notice the same way — the host does not pick kinds", async () => {
    // 桌面端不关心 `kind`：三类提示都是 SDK 拼好的、给用户看的一句话，一律原样
    // 以 error toast 露出。挑 kind 就等于把「哪类值得告诉用户」的判定搬到宿主，
    // 和 SDK 那条通道的契约相反。
    const { sent } = await readyHost();

    h.globalHandlers.hostNotice?.({
      kind: "authExpired",
      message: "登录状态已过期，请重新登录",
    });

    const toasts = sent("showToast");
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.toast.message).toBe("登录状态已过期，请重新登录");
    expect(toasts[0]?.toast.type).toBe("error");
  });
});

// ---------------------------------------------------------------------------
// 本地 CLI 崩溃（`wave --stdio` 退出）
// ---------------------------------------------------------------------------

describe("local CLI crash", () => {
  // 真实关停原因：第一行是退出摘要，后面是 stderr 尾巴（StdioClient 拼的）。
  const EXIT_REASON =
    "wave --stdio process exited (code: 1, signal: null)\n" +
    "stderr:\nError: Cannot find module 'wave-agent-sdk'\n    at Module._resolveFilename";

  it("tells the user immediately and lets the next access respawn the CLI", async () => {
    const { host, sent } = await readyHost();
    const agent = lastAgent();
    seedConversation(agent, "sess-local");
    // 崩溃前：会话挂在分屏上。
    expect(
      (
        sent("desktopPanes").at(-1) as {
          panes: Array<{ sessionId?: string }>;
        }
      ).panes[0].sessionId,
    ).toBe("sess-local");
    expect(h.stdioClientCount).toBe(1);

    h.stdioClosedHandlers[0]?.(EXIT_REASON);

    // 1) 立刻告诉用户：只带退出摘要，stderr 尾巴（可能很长）只进日志。
    const toast = sent("showToast").at(-1);
    expect(toast?.toast.type).toBe("error");
    expect(toast?.toast.message).toBe(
      "wave 进程已退出（code: 1, signal: null），重新打开该会话将自动重启",
    );
    expect(toast?.toast.message).not.toContain("Cannot find module");

    // 2) 本地 agent 解绑（进程没了，它也不在了），但绝不 destroy：transcript 还
    //    在磁盘上，侧栏照旧能恢复它。
    expect(agent.destroy).not.toHaveBeenCalled();
    expect(
      (
        sent("desktopPanes").at(-1) as {
          panes: Array<{ sessionId?: string; host: string }>;
        }
      ).panes[0],
    ).toMatchObject({ host: "local", sessionId: undefined });

    // 3) 下一次访问本地会话 → 重新 spawn（`initPromise = null` 就是那条既有的
    //    懒重启路径，不另造重启循环）。
    await host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: "/work/a",
    });
    await vi.waitFor(() => expect(h.stdioClientCount).toBe(2));
  });

  it("stays silent when the shutdown comes from dispose (app quit)", async () => {
    const { host, sent } = await readyHost();

    await host.dispose();
    // dispose 会主动关掉子进程，同一条 onClosed 处理器也会被触发 —— 退出应用
    // 不是意外崩溃，不该弹提示。
    h.stdioClosedHandlers[0]?.(EXIT_REASON);

    expect(sent("showToast")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// /resume disk session picker (desktop-sessions.md「跨客户端会话来源」)
// ---------------------------------------------------------------------------

describe("/resume disk sessions", () => {
  const diskSession = (id: string, workdir: string) => ({
    id,
    workdir,
    firstMessage: "历史会话的第一条消息",
    createdAt: 1000,
    lastActiveAt: 2000,
    branch: "main",
  });

  it("lists every project on disk (sessions the app never created) and replies with them", async () => {
    const { host, sent } = await readyHost();
    // Both projects still exist on this machine — nothing gets marked as
    // missing (that flag is covered in the case below).
    h.existingPaths.add("/other/project");
    h.existingPaths.add("/another/project");
    h.allSessions = [
      diskSession("cli-1", "/other/project"),
      diskSession("cli-2", "/another/project"),
    ];

    await host.handleWebviewMessage({
      command: "desktopListResumeSessions",
      requestId: "req-1",
    });

    const reply = sent("desktopResumeSessions").at(-1);
    expect(reply).toMatchObject({ requestId: "req-1" });
    expect(reply?.sessions).toEqual(h.allSessions);
    // The disk list, not the desktop-owned index (FR-024).
    expect(h.clientRequests.some((r) => r.method === "listAllSessions")).toBe(
      true,
    );
  });

  it("surfaces an RPC failure as a toast plus an error reply (never a silent empty list)", async () => {
    const { host, sent } = await readyHost();
    const restore = failRpc("listAllSessions", "listAllSessions failed");

    await host.handleWebviewMessage({
      command: "desktopListResumeSessions",
      requestId: "req-2",
    });
    restore();

    expect(sent("desktopResumeSessions").at(-1)).toMatchObject({
      requestId: "req-2",
      error: "listAllSessions failed",
    });
    expect(
      shownToasts().some((t) =>
        t.message.includes("无法读取会话列表：listAllSessions failed"),
      ),
    ).toBe(true);
  });

  it("switches to an index-outside session at its own workdir and registers it", async () => {
    const { host, store } = await readyHost();
    h.existingPaths.add("/other/project");
    expect(store.getSessionIndex().some((e) => e.sessionId === "cli-1")).toBe(
      false,
    );

    await host.handleWebviewMessage({
      command: "desktopResumeSession",
      sessionId: "cli-1",
      workdir: "/other/project",
    });

    // Spawn + restore run behind the sweep overlay.
    await vi.waitFor(() => {
      expect(lastAgent().initialize).toHaveBeenCalledWith(
        expect.objectContaining({ workdir: "/other/project" }),
      );
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("cli-1");
      // Registering the foreign session makes it durable in the sidebar/board.
      const entry = store
        .getSessionIndex()
        .find((e) => e.sessionId === "cli-1");
      expect(entry?.workdir).toBe("/other/project");
    });
  });

  it("resumes an indexed session at its own cwd, never at the group's repo root", async () => {
    const { host, store } = await readyHost();
    // Indexed worktree session: the sidebar group is the repo root while the
    // session itself lives in the worktree. The index entry is what this app
    // has been maintaining, so it wins over whatever workdir a caller passes.
    store.upsertSession({
      sessionId: "wt-1",
      title: "Worktree session",
      host: "local",
      workdir: "/repo",
      cwd: "/repo/.wave/worktrees/feat",
      createdAt: 1000,
      lastActiveAt: 2000,
      worktree: {
        path: "/repo/.wave/worktrees/feat",
        branch: "wave-worktree-feat",
        baseBranch: "main",
        repoRoot: "/repo",
      },
    });
    h.existingPaths.add("/repo");
    h.existingPaths.add("/repo/.wave/worktrees/feat");

    await host.handleWebviewMessage({
      command: "desktopResumeSession",
      sessionId: "wt-1",
      workdir: "/repo",
    });

    await vi.waitFor(() => {
      // Spawned at the entry's own cwd (the worktree), not at the workdir the
      // caller passed — otherwise the resumed conversation would land in the
      // repo root even though its transcript lives in the worktree.
      expect(lastAgent().initialize).toHaveBeenCalledWith(
        expect.objectContaining({ workdir: "/repo/.wave/worktrees/feat" }),
      );
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("wt-1");
    });
  });

  it("groups a resumed worktree session under its repo root (no index entry)", async () => {
    const { host, store, sent } = await readyHost();
    const worktreePath = "/repo/.wave/worktrees/feat";
    h.existingPaths.add(worktreePath);
    // The CLI derives the repo root from the session root; the desktop has no
    // entry for a session it never created, so this is its only source.
    h.sessionRepoRootReply = "/repo";

    await host.handleWebviewMessage({
      command: "desktopResumeSession",
      sessionId: "cli-wt-1",
      workdir: worktreePath,
    });

    await vi.waitFor(() => {
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("cli-wt-1");
      const entry = store
        .getSessionIndex()
        .find((e) => e.sessionId === "cli-wt-1");
      // Sidebar group = repo root (what a new worktree conversation shows),
      // while the session still runs inside the worktree itself.
      expect(entry?.workdir).toBe("/repo");
      expect(entry?.cwd).toBe(worktreePath);
      expect(sent("desktopSessionTree").at(-1)?.groups).toEqual([
        expect.objectContaining({ workdir: "/repo" }),
      ]);
    });
  });

  it("records the worktree of a resumed session so deleting it removes that worktree", async () => {
    const { host, store } = await readyHost();
    const worktreePath = "/repo/.wave/worktrees/feat";
    h.existingPaths.add(worktreePath);
    h.sessionRepoRootReply = "/repo";
    // The CLI derives the full record from the session root; a session this app
    // never created has no index entry to take it from.
    h.sessionWorktreeReply = {
      path: worktreePath,
      branch: "worktree-feat",
      repoRoot: "/repo",
      hookBased: false,
    };

    await host.handleWebviewMessage({
      command: "desktopResumeSession",
      sessionId: "cli-wt-2",
      workdir: worktreePath,
    });

    await vi.waitFor(() => {
      const entry = store
        .getSessionIndex()
        .find((e) => e.sessionId === "cli-wt-2");
      expect(entry?.worktree).toEqual({
        path: worktreePath,
        branch: "worktree-feat",
        repoRoot: "/repo",
        hookBased: false,
      });
    });

    // Deleting the conversation must take the checkout with it — same path as a
    // session this app created itself.
    await host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: "cli-wt-2",
    });

    await vi.waitFor(() => {
      expect(h.clientRequests).toContainEqual({
        method: "removeWorktree",
        params: {
          path: worktreePath,
          branch: "worktree-feat",
          repoRoot: "/repo",
          hookBased: false,
        },
      });
    });
  });

  it("resumes a local session whose directory is gone (recovery prompt)", async () => {
    const { host, store } = await readyHost();

    await host.handleWebviewMessage({
      command: "desktopResumeSession",
      sessionId: "cli-1",
      workdir: "/gone",
    });

    // 本地会话的目录没了照样进（「换文件夹继续」）：转录还在磁盘上，界面给的是
    // 恢复提示而不是一条拒绝（desktop-sessions.md「会话目录缺失后的恢复」场景
    // 2/3）。远端保持旧行为，见下一个用例。
    await vi.waitFor(() => {
      expect(lastAgent().initialize).toHaveBeenCalledWith(
        expect.objectContaining({ workdir: "/gone" }),
      );
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("cli-1");
    });
    expect(
      shownToasts().some((t) => t.message.includes("该会话的目录已不存在")),
    ).toBe(false);
    // 恢复落地后会登记进索引（缺目录不影响登记，恢复入口靠它留下来）。
    await vi.waitFor(() => {
      expect(store.getSessionIndex().some((e) => e.sessionId === "cli-1")).toBe(
        true,
      );
    });
  });

  it("refuses a remote session whose directory is gone (this release's scope)", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, sent } = await readyHost();
    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });
    const before = h.agentInstances.length;
    // The remote probe says the directory is gone (a transport failure is a
    // different verdict — the next test).
    h.dirListResults.push(new Error("目录不存在或不可读：/work/remote-tmp"));

    await host.handleWebviewMessage({
      command: "desktopResumeSession",
      sessionId: "cli-1",
      workdir: "/work/remote-tmp",
    });

    expect(
      shownToasts().some((t) =>
        t.message.includes("该会话的目录已不存在：/work/remote-tmp"),
      ),
    ).toBe(true);
    expect(h.agentInstances).toHaveLength(before);
    expect(
      sent("setInitialState").some((s) => s?.session?.id === "cli-1"),
    ).toBe(false);
  });

  it("marks resume rows whose directory is gone (local only)", async () => {
    const { host, sent } = await readyHost();
    h.allSessions = [
      diskSession("cli-1", "/gone"),
      diskSession("cli-2", "/work/a"),
    ];

    await host.handleWebviewMessage({
      command: "desktopListResumeSessions",
      requestId: "req-missing",
    });

    // 行本身保留（点它照样能进，进的是恢复提示），只是多一个「目录缺失」标记，
    // 让选择器能把恢复入口和正常会话区分开（desktop-sessions.md「会话目录缺失后
    // 的恢复」场景 1）。
    const rows = sent("desktopResumeSessions").at(-1)?.sessions ?? [];
    expect(rows).toEqual([
      expect.objectContaining({ id: "cli-1", folderMissing: true }),
      expect.objectContaining({ id: "cli-2" }),
    ]);
    expect(rows[1]).not.toHaveProperty("folderMissing");
  });

  it("does not mark resume rows on a remote host", async () => {
    // 远端的同一个不存在的路径也不能标：那边只能探测一次 RPC，而「探测不到」不等于
    // 「目录没了」（desktop-remote.md「远端主机不可达时不得删除会话」）。
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, sent } = await readyHost();
    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });
    h.allSessions = [
      diskSession("cli-1", "/gone"),
      diskSession("cli-2", "/work/a"),
    ];

    await host.handleWebviewMessage({
      command: "desktopListResumeSessions",
      requestId: "req-remote",
    });

    const rows = sent("desktopResumeSessions").at(-1)?.sessions ?? [];
    expect(rows.map((s) => s.id)).toEqual(["cli-1", "cli-2"]);
    expect(rows.some((s) => "folderMissing" in s)).toBe(false);
  });

  it("refuses the switch when the conversation's host is unreachable", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, sent } = await readyHost();
    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });
    const before = h.agentInstances.length;
    // An unreachable host says nothing about the directory — the probe must not
    // be read as "missing" (desktop-remote.md「远端主机不可达时不得删除会话」).
    h.dirListResults.push(new Error("host down"));

    await host.handleWebviewMessage({
      command: "desktopResumeSession",
      sessionId: "cli-1",
      workdir: "/work/remote",
    });

    expect(
      shownToasts().some((t) =>
        t.message.includes("无法连接主机 prod，会话未切换，可稍后重试"),
      ),
    ).toBe(true);
    expect(shownToasts().some((t) => t.message.includes("目录已不存在"))).toBe(
      false,
    );
    expect(h.agentInstances).toHaveLength(before);
    expect(
      sent("setInitialState").some((s) => s?.session?.id === "cli-1"),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// session switch shortcut (FR-038)
// ---------------------------------------------------------------------------

describe("session switch shortcut (FR-038)", () => {
  const entry = (sessionId: string, workdir: string, createdAt: number) => ({
    sessionId,
    title: `Session ${sessionId}`,
    host: "local",
    workdir,
    cwd: workdir,
    createdAt,
    lastActiveAt: createdAt,
  });

  // Seeds s1/s2 in /work/a + s3 in /work/b (all dirs exist), then runs the
  // ready flow so the tree is derived. Flattened order: s3 (the /work/b group
  // leads — its session is the latest created overall), then s2, s1.
  async function hostWithTree() {
    const ctx = createHost();
    ctx.store.addRecentWorkdir({ host: "local", path: "/work/a" });
    h.existingPaths.add("/work/a");
    h.existingPaths.add("/work/b");
    ctx.store.upsertSession(entry("s1", "/work/a", 1000));
    ctx.store.upsertSession(entry("s2", "/work/a", 2000));
    ctx.store.upsertSession(entry("s3", "/work/b", 3000));
    await ctx.host.handleWebviewMessage({ command: "desktopReady" });
    await ctx.host.handleWebviewMessage({ command: "webviewReady" });
    return ctx;
  }

  it("cycles through the flattened tree across directories and wraps around", async () => {
    const { host, sent } = await hostWithTree();

    // Restores are optimistic (fire-and-forget) — wait for each one to fully
    // land (overlay dropped, session active) before the next press, otherwise
    // the token guard supersedes the in-flight restore by design.
    const waitActive = async (sessionId: string) => {
      await vi.waitFor(() => {
        const last = sent("setInitialState").at(-1);
        expect(last?.isRestoring).toBe(false);
        expect(last?.session).toMatchObject({ id: sessionId });
      });
    };

    // No current session: next lands on the first entry (s3, leading group).
    await host.activateAdjacentSession(1);
    await waitActive("s3");
    expect(lastAgent().initialize).toHaveBeenCalledWith(
      expect.objectContaining({ workdir: "/work/b" }),
    );

    // s3 → s2: the cycle crosses directory groups (back to /work/a).
    await host.activateAdjacentSession(1);
    await waitActive("s2");
    expect(lastAgent().initialize).toHaveBeenCalledWith(
      expect.objectContaining({ workdir: "/work/a" }),
    );

    // s2 → s1.
    await host.activateAdjacentSession(1);
    await waitActive("s1");

    // s1 is the last entry: next wraps to s3, whose agent is still live —
    // activated in place, no new spawn and no restore.
    const before = h.agentInstances.length;
    await host.activateAdjacentSession(1);
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(before);
      expect(sent("setInitialState").at(-1)?.session).toMatchObject({
        id: "s3",
      });
    });

    // s3 is the first entry: prev wraps to the last entry (s1, also live).
    await host.activateAdjacentSession(-1);
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(before);
      expect(sent("setInitialState").at(-1)?.session).toMatchObject({
        id: "s1",
      });
    });
  });

  it("drops the frozen cycle order when the session changes outside the cycle", async () => {
    const { host, sent } = await hostWithTree();
    await host.activateAdjacentSession(1); // s3, snapshot frozen at [s3, s2, s1]
    await vi.waitFor(() => {
      expect(sent("setInitialState").at(-1)?.isRestoring).toBe(false);
      expect(sent("setInitialState").at(-1)?.session).toMatchObject({
        id: "s3",
      });
    });

    // Clicking s2 (outside the cycle) drops the frozen snapshot — the next
    // press re-derives from the (creation-ordered, stable) tree.
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "s2",
    });
    await vi.waitFor(() => {
      expect(sent("setInitialState").at(-1)?.isRestoring).toBe(false);
      expect(sent("setInitialState").at(-1)?.session).toMatchObject({
        id: "s2",
      });
    });

    // The stale snapshot would cycle onto the already-current s2 (a no-op);
    // the fresh order [s3, s2, s1] starts after s2 and lands on s1 instead.
    await host.activateAdjacentSession(1);
    await vi.waitFor(() => {
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("s1");
    });
  });

  it("deleting a session drops it from the cycle — Ctrl+Tab must not resurrect it", async () => {
    const { host, store, sent } = await hostWithTree();
    await host.activateAdjacentSession(1); // s3, snapshot frozen at [s3, s2, s1]
    await vi.waitFor(() => {
      expect(sent("setInitialState").at(-1)?.isRestoring).toBe(false);
      expect(sent("setInitialState").at(-1)?.session).toMatchObject({
        id: "s3",
      });
    });

    // Delete s2 — a historical session that is NOT the focused pane's current
    // one. The frozen snapshot (whose invalidation only fires on a current
    // session change) must not keep it selectable.
    await host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: "s2",
    });
    await vi.waitFor(() => {
      expect(store.getSessionIndex().some((e) => e.sessionId === "s2")).toBe(
        false,
      );
    });

    // Continue cycling: the fresh order [s3, s1] steps from s3 to s1. The
    // stale snapshot would instead step onto the deleted s2 and re-restore it.
    await host.activateAdjacentSession(1);
    await vi.waitFor(() => {
      expect(sent("setInitialState").at(-1)?.isRestoring).toBe(false);
      expect(sent("setInitialState").at(-1)?.session).toMatchObject({
        id: "s1",
      });
    });

    // The deleted session was never restored or re-registered.
    expect(
      h.agentInstances.some((a) =>
        (a.restoreSession as ReturnType<typeof vi.fn>).mock.calls.some(
          ([id]) => id === "s2",
        ),
      ),
    ).toBe(false);
    expect(store.getSessionIndex().some((e) => e.sessionId === "s2")).toBe(
      false,
    );
  });

  it("deleting a session mid-restore cancels the restore (spec 恢复加载期间删除会话)", async () => {
    const { host, store, sent } = await hostWithTree();
    // Park the restore's agent at initialize so the delete can land mid-flight.
    let releaseInit: () => void = () => {};
    h.initializeGate = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });
    const before = h.agentInstances.length;

    await host.activateAdjacentSession(1); // starts restoring s3, parked
    await vi.waitFor(() => {
      expect(h.agentInstances.length).toBe(before + 1);
    });

    // Delete s3 while its restore is still in flight.
    await host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: "s3",
    });
    await vi.waitFor(() => {
      expect(store.getSessionIndex().some((e) => e.sessionId === "s3")).toBe(
        false,
      );
    });

    releaseInit();
    // The restore completes past initialize but must discard the agent and
    // never land the deleted session (it stays on the pane's previous agent).
    await vi.waitFor(() => {
      const restoredAgent = h.agentInstances.at(-1);
      expect(restoredAgent?.destroy).toHaveBeenCalled();
      expect(store.getSessionIndex().some((e) => e.sessionId === "s3")).toBe(
        false,
      );
    });
    expect(sent("setInitialState").at(-1)?.session?.id).not.toBe("s3");
  });

  it("is a no-op on an empty tree", async () => {
    const { host } = createHost();
    await host.activateAdjacentSession(1);
    await host.activateAdjacentSession(-1);
    expect(h.agentInstances).toHaveLength(0);
  });

  it("is a no-op when the tree holds only the current session", async () => {
    const ctx = createHost();
    ctx.store.addRecentWorkdir({ host: "local", path: "/work/a" });
    h.existingPaths.add("/work/a");
    ctx.store.upsertSession(entry("s1", "/work/a", 1000));
    await ctx.host.handleWebviewMessage({ command: "desktopReady" });
    await ctx.host.handleWebviewMessage({ command: "webviewReady" });

    await ctx.host.activateAdjacentSession(1); // activates s1
    // Settle first: until the restore lands, the pane still shows the fresh
    // agent (sessionId sess-1) and a press would restart the restore.
    await vi.waitFor(() => {
      expect(ctx.sent("setInitialState").at(-1)?.isRestoring).toBe(false);
      expect(ctx.sent("setInitialState").at(-1)?.session).toMatchObject({
        id: "s1",
      });
    });
    const before = h.agentInstances.length;
    const restores = lastAgent().restoreSession.mock.calls.length;

    await ctx.host.activateAdjacentSession(1);
    await ctx.host.activateAdjacentSession(-1);
    expect(h.agentInstances).toHaveLength(before);
    expect(lastAgent().restoreSession.mock.calls.length).toBe(restores);
  });

  it("treats a fresh unregistered session as outside the tree (next → first entry)", async () => {
    const { host, store } = await readyHost(); // active agent, empty index/tree
    store.upsertSession(entry("s9", "/work/a", 5000));
    store.upsertSession(entry("s8", "/work/a", 4000));
    // Re-derive the tree (webviewReady refreshes it without a new agent).
    await host.handleWebviewMessage({ command: "webviewReady" });

    await host.activateAdjacentSession(1);
    await vi.waitFor(() => {
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("s9");
    });
  });

  it("enters a stale-directory entry encountered while cycling (same as clicking it)", async () => {
    const ctx = createHost();
    ctx.store.addRecentWorkdir({ host: "local", path: "/work/a" });
    h.existingPaths.add("/work/a");
    ctx.store.upsertSession(entry("s1", "/work/a", 1000));
    ctx.store.upsertSession(entry("s2", "/gone", 3000)); // /gone leads the tree
    await ctx.host.handleWebviewMessage({ command: "desktopReady" });
    await ctx.host.handleWebviewMessage({ command: "webviewReady" });
    // The fresh-launch auto new-session agent is bound to the pane at /work/a.
    expect(h.agentInstances).toHaveLength(1);

    await ctx.host.activateAdjacentSession(1);
    // 「换文件夹继续」：循环到一条目录没了的会话与点击它同义 —— 照样进去（在新
    // 目录里继续），索引条目留着当恢复入口，而不是把会话从列表里删掉。
    await vi.waitFor(() => {
      expect(lastAgent().initialize).toHaveBeenCalledWith(
        expect.objectContaining({ workdir: "/gone" }),
      );
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("s2");
    });
    expect(ctx.store.getSessionIndex().some((e) => e.sessionId === "s2")).toBe(
      true,
    );
    expect(
      shownToasts().some((t) =>
        t.message.includes("已从最近列表与会话列表移除"),
      ),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// worktree flow (FR-022..FR-025)
// ---------------------------------------------------------------------------

describe("worktree flow", () => {
  const worktree = {
    name: "gentle-pike-147",
    path: "/work/a/.wave/worktrees/gentle-pike-147",
    branch: "worktree-gentle-pike-147",
    baseBranch: "main",
    repoRoot: "/work/a",
    isNew: true,
  };

  it("desktopListGitBranches pushes the branch list", async () => {
    const { host, sent } = await readyHost();
    h.branchesResult = { branches: ["main", "dev"], current: "main" };

    await host.handleWebviewMessage({
      command: "desktopListGitBranches",
      workdir: "/work/a",
    });

    const msg = sent("desktopGitBranches").at(-1);
    expect(msg).toMatchObject({
      workdir: "/work/a",
      result: { branches: ["main", "dev"], current: "main" },
    });
  });

  it("desktopListGitBranches on a non-git dir pushes result null", async () => {
    const { host, sent } = await readyHost();
    h.branchesResult = null;

    await host.handleWebviewMessage({
      command: "desktopListGitBranches",
      workdir: "/work/a",
    });

    const msg = sent("desktopGitBranches").at(-1);
    expect(msg).toMatchObject({ workdir: "/work/a", result: null });
  });

  it("desktopCreateWorktree destroys the empty agent it replaces instead of leaking it in the pool", async () => {
    const { host } = await readyHost();
    const replaced = lastAgent(); // the fresh empty agent bound to the pane
    expect(await replaced.getMessages()).toEqual([]);
    h.worktreeResult = worktree;
    h.existingPaths.add(worktree.path);

    await host.handleWebviewMessage({
      command: "desktopCreateWorktree",
      workdir: "/work/a",
    });

    expect(lastAgent()).not.toBe(replaced);
    expect(replaced.destroy).toHaveBeenCalledTimes(1);
  });

  it("desktopListGitBranches arriving before the stdio client is ready waits for init instead of replying null", async () => {
    // Fresh-launch sequence: the webview's branch query (mount effect) lands
    // before webviewReady has spawned the stdio client. It must await the
    // client init, otherwise the reply is null and the webview never re-queries
    // — the branch/worktree controls stay hidden until the user re-picks a
    // workdir.
    const { host, sent } = createHost();
    h.branchesResult = { branches: ["main", "dev"], current: "main" };

    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({
      command: "desktopListGitBranches",
      workdir: "/work/a",
    });

    const msg = sent("desktopGitBranches").at(-1);
    expect(msg).toMatchObject({
      workdir: "/work/a",
      result: { branches: ["main", "dev"], current: "main" },
    });
  });

  it("desktopCreateWorktree switches workdir into the worktree", async () => {
    const { host, store, sent } = await readyHost();
    h.worktreeResult = worktree;
    h.existingPaths.add(worktree.path);
    const before = h.agentInstances.length;

    await host.handleWebviewMessage({
      command: "desktopCreateWorktree",
      workdir: "/work/a",
      baseBranch: "dev",
    });

    expect(h.clientRequests).toContainEqual({
      method: "createWorktree",
      params: { workdir: "/work/a", baseBranch: "dev", name: undefined },
    });
    expect(h.agentInstances).toHaveLength(before + 1);
    expect(lastAgent().initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        workdir: worktree.path,
        worktreeName: worktree.name,
        isNewWorktree: true,
      }),
    );
    expect(sent("desktopWorkdirState").at(-1)).toMatchObject({
      workdir: worktree.path,
    });
    // FR-023: recents record the repo root, never the ephemeral worktree path.
    expect(store.getRecentWorkdirs()).toEqual(
      expect.arrayContaining([{ host: "local", path: "/work/a" }]),
    );
    expect(store.getRecentWorkdirs()).not.toEqual(
      expect.arrayContaining([{ host: "local", path: worktree.path }]),
    );
    // The ack ends the webview's "worktree 创建中" state on the pane that
    // started the creation.
    expect(sent("desktopWorktreeCreated").at(-1)).toMatchObject({
      paneId: "pane-1",
    });
  });

  it("desktopCreateWorktree with a first message forwards it after the switch", async () => {
    const { host } = await readyHost();
    h.worktreeResult = worktree;
    h.existingPaths.add(worktree.path);

    await host.handleWebviewMessage({
      command: "desktopCreateWorktree",
      workdir: "/work/a",
      baseBranch: "main",
      text: "hello worktree",
    });

    expect(lastAgent().initialize).toHaveBeenCalledWith(
      expect.objectContaining({ workdir: worktree.path }),
    );
    expect(lastAgent().sendMessage).toHaveBeenCalledWith(
      "hello worktree",
      undefined,
      false,
    );
  });

  it("desktopCreateWorktree acks before the first message's AI turn finishes", async () => {
    const { host, sent } = await readyHost();
    h.worktreeResult = worktree;
    h.existingPaths.add(worktree.path);
    let resolveInit!: () => void;
    h.initializeGate = new Promise<void>((r) => {
      resolveInit = r;
    });

    const done = host.handleWebviewMessage({
      command: "desktopCreateWorktree",
      workdir: "/work/a",
      baseBranch: "main",
      text: "hello worktree",
    });
    // Pause agent initialization so we can swap in a sendMessage that stays
    // open — mirroring the real RPC, which resolves only when the whole AI
    // turn finishes (InteractionService awaits sendAIMessage).
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(2);
    });
    const spawned = lastAgent();
    let releaseSend!: () => void;
    const sendHeld = new Promise<void>((r) => {
      releaseSend = r;
    });
    spawned.sendMessage = vi.fn(async () => {
      await sendHeld;
    });

    h.initializeGate = null;
    resolveInit();
    // The worktree is created and the session is live — the ack must already
    // be out even though the forwarded first message is still in flight.
    await vi.waitFor(() => {
      expect(sent("desktopWorktreeCreated").at(-1)).toMatchObject({
        paneId: "pane-1",
      });
    });
    expect(spawned.sendMessage).toHaveBeenCalledWith(
      "hello worktree",
      undefined,
      false,
    );

    releaseSend();
    await done;
  });

  it("desktopCreateWorktree on an existing worktree (isNew: false) does not mark it new", async () => {
    const { host } = await readyHost();
    h.worktreeResult = { ...worktree, isNew: false };
    h.existingPaths.add(worktree.path);

    await host.handleWebviewMessage({
      command: "desktopCreateWorktree",
      workdir: "/work/a",
      name: worktree.name,
    });

    expect(lastAgent().initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        workdir: worktree.path,
        worktreeName: worktree.name,
        isNewWorktree: false,
      }),
    );
  });

  it("new session after a worktree session starts in the repo root, not the worktree path (FR-005)", async () => {
    const { host, sent } = await readyHost();
    h.worktreeResult = worktree;
    h.existingPaths.add(worktree.path);
    await host.handleWebviewMessage({
      command: "desktopCreateWorktree",
      workdir: "/work/a",
    });
    fireUserMessage(lastAgent());

    await host.handleWebviewMessage({ command: "newSession" });

    expect(lastAgent().initialize).toHaveBeenCalledWith(
      expect.objectContaining({ workdir: "/work/a" }),
    );
    expect(sent("desktopWorkdirState").at(-1)).toMatchObject({
      workdir: "/work/a",
    });
  });

  it("new session in a new pane (并排新对话) after a worktree session spawns at the repo root", async () => {
    const { host, sent } = await readyHost();
    h.worktreeResult = worktree;
    h.existingPaths.add(worktree.path);
    await host.handleWebviewMessage({
      command: "desktopCreateWorktree",
      workdir: "/work/a",
    });
    // After the worktree session activates, host.workdir is the worktree path,
    // but recents[0] is still the repo root — a new pane must spawn at the repo
    // root, never at the worktree path.
    fireUserMessage(lastAgent());

    await host.newSessionInNewPane();

    expect(lastAgent().initialize).toHaveBeenCalledWith(
      expect.objectContaining({ workdir: "/work/a" }),
    );
    expect(sent("desktopWorkdirState").at(-1)).toMatchObject({
      workdir: "/work/a",
    });
  });

  it("a repeat webviewReady while the new pane's agent is still mid-spawn does not spawn a worktree-path agent (no leak via this.workdir)", async () => {
    const { host, sent } = await readyHost();
    h.worktreeResult = worktree;
    h.existingPaths.add(worktree.path);
    await host.handleWebviewMessage({
      command: "desktopCreateWorktree",
      workdir: "/work/a",
    });
    // After the worktree session activates, host.workdir follows it = the worktree path.
    fireUserMessage(lastAgent());

    // Real stdio startup takes seconds — gate the next spawn's initialize() so
    // the new pane stays empty (agent created but not yet bound) while the
    // webview re-fires webviewReady when the pane mounts.
    let resolveInit!: () => void;
    h.initializeGate = new Promise<void>((r) => {
      resolveInit = r;
    });
    const spawnPromise = host.newSessionInNewPane();
    // Let handleNewSessionInNewPane progress into the awaiting initialize().
    await vi.waitFor(() => {
      expect(
        (
          h.agentInstances.at(-1) as {
            initialize?: { mock?: { calls: unknown[][] } };
          }
        )?.initialize?.mock?.calls?.length,
      ).toBeGreaterThan(0);
    });
    const agentCountBefore = h.agentInstances.length;
    // The focused pane is the new empty pane (no agent yet), but pane-1 still
    // holds the worktree agent — handleWebviewReady must NOT read !this.activeAgent
    // as "no agent at all" and spawn yet another agent at this.workdir (worktree).
    // Fire (don't await): a repeat webviewReady's spawn would also hit the gate and hang.
    void host.handleWebviewMessage({ command: "webviewReady" });
    // Flush microtasks so the repeat webviewReady's spawnAgent progresses past the
    // cached ensureClient to createAgent, which would push a new instance if the leak path fires.
    await new Promise((r) => setImmediate(r));
    expect(h.agentInstances).toHaveLength(agentCountBefore);

    resolveInit(); // let the original repo-root spawn finish
    await spawnPromise;
    expect(lastAgent().initialize).toHaveBeenCalledWith(
      expect.objectContaining({ workdir: "/work/a" }),
    );
    expect(sent("desktopWorkdirState").at(-1)).toMatchObject({
      workdir: "/work/a",
    });
  });

  it("desktopCreateWorktree failure pushes a system message and keeps the workdir", async () => {
    const { host, sent } = await readyHost();
    h.worktreeError = new Error("branch already exists");
    const before = h.agentInstances.length;

    await host.handleWebviewMessage({
      command: "desktopCreateWorktree",
      workdir: "/work/a",
      baseBranch: "dev",
      text: "never sent",
    });

    expect(h.agentInstances).toHaveLength(before);
    expect(sent("desktopWorkdirState").at(-1)).toMatchObject({
      workdir: "/work/a",
    });
    const sysMsgs = sent("appendMessage").filter((m) =>
      JSON.stringify(m).includes("创建 worktree 失败"),
    );
    expect(sysMsgs).toHaveLength(1);
    // Failure also ends the "worktree 创建中" state.
    expect(sent("desktopWorktreeCreated").at(-1)).toMatchObject({
      paneId: "pane-1",
    });
  });

  it("registers the worktree session under the repo root with cwd = worktree path", async () => {
    const { host, store } = await readyHost();
    h.worktreeResult = worktree;
    h.existingPaths.add(worktree.path);

    await host.handleWebviewMessage({
      command: "desktopCreateWorktree",
      workdir: "/work/a",
    });
    seedConversation(lastAgent(), "sess-wt");

    const entry = store
      .getSessionIndex()
      .find((e) => e.sessionId === "sess-wt");
    expect(entry).toMatchObject({
      workdir: worktree.repoRoot,
      cwd: worktree.path,
      worktree: {
        path: worktree.path,
        branch: worktree.branch,
        baseBranch: worktree.baseBranch,
        repoRoot: worktree.repoRoot,
      },
    });
  });

  it("desktopSelectSession on a worktree session switches to entry.cwd", async () => {
    const { host, store } = await readyHost();
    store.upsertSession({
      sessionId: "sess-wt",
      title: "wt",
      workdir: worktree.repoRoot,
      cwd: worktree.path,
      host: "local",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      worktree: {
        path: worktree.path,
        branch: worktree.branch,
        baseBranch: "main",
        repoRoot: worktree.repoRoot,
      },
    });
    h.existingPaths.add(worktree.path);
    const before = h.agentInstances.length;

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: worktree.repoRoot,
      sessionId: "sess-wt",
    });

    expect(h.agentInstances).toHaveLength(before + 1);
    await vi.waitFor(() => {
      expect(lastAgent().initialize).toHaveBeenCalledWith(
        expect.objectContaining({ workdir: worktree.path }),
      );
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("sess-wt");
    });
  });

  it("restoring a worktree session keeps it grouped under the repo root", async () => {
    const { host, store } = await readyHost();
    store.upsertSession({
      sessionId: "sess-wt",
      title: "wt",
      workdir: worktree.repoRoot,
      cwd: worktree.path,
      host: "local",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      worktree: {
        path: worktree.path,
        branch: worktree.branch,
        baseBranch: "main",
        repoRoot: worktree.repoRoot,
      },
    });
    h.existingPaths.add(worktree.path);

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: worktree.repoRoot,
      sessionId: "sess-wt",
    });
    // The real CLI emits sessionIdChange after restore — it must not clobber
    // the index entry or pollute recents with the ephemeral worktree path.
    lastAgent().callbacks.onSessionIdChange("sess-wt");

    const entry = store
      .getSessionIndex()
      .find((e) => e.sessionId === "sess-wt");
    expect(entry).toMatchObject({
      workdir: worktree.repoRoot,
      cwd: worktree.path,
    });
    expect(entry?.worktree?.repoRoot).toBe(worktree.repoRoot);
    expect(store.getRecentWorkdirs()).not.toEqual(
      expect.arrayContaining([{ host: "local", path: worktree.path }]),
    );
  });

  it("desktopSelectSession with a gone worktree still enters the session", async () => {
    const { host, store } = await readyHost();
    store.upsertSession({
      sessionId: "sess-wt",
      title: "wt",
      workdir: worktree.repoRoot,
      cwd: worktree.path,
      host: "local",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      worktree: {
        path: worktree.path,
        branch: worktree.branch,
        baseBranch: "main",
        repoRoot: worktree.repoRoot,
      },
    });
    // worktree.path NOT added to existingPaths — removed externally.

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: worktree.repoRoot,
      sessionId: "sess-wt",
    });

    // 「换文件夹继续」同样适用于外部删掉的 worktree：会话照样进去（在新目录里
    // 继续），索引条目保留 —— 这是恢复入口的前提（desktop-sessions.md
    //「会话目录缺失后的恢复」场景 1/2）。
    await vi.waitFor(() => {
      expect(lastAgent().initialize).toHaveBeenCalledWith(
        expect.objectContaining({ workdir: worktree.path }),
      );
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("sess-wt");
    });
    expect(store.getSessionIndex().some((e) => e.sessionId === "sess-wt")).toBe(
      true,
    );
    // Repo root stays in recents, and nothing claims the session was removed.
    expect(store.getRecentWorkdirs()).toEqual(
      expect.arrayContaining([{ host: "local", path: "/work/a" }]),
    );
    expect(
      shownToasts().some((t) => t.message.includes("worktree 目录不存在")),
    ).toBe(false);
  });

  it("desktopGetWorktreeChanges answers with the worktree's loss summary", async () => {
    const { host, store, sent } = await readyHost();
    h.worktreeChangesResult = { files: 2, commits: 1 };
    store.upsertSession({
      sessionId: "sess-wt",
      title: "wt",
      workdir: worktree.repoRoot,
      cwd: worktree.path,
      host: "local",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      worktree: {
        path: worktree.path,
        branch: worktree.branch,
        baseBranch: "main",
        repoRoot: worktree.repoRoot,
      },
    });

    await host.handleWebviewMessage({
      command: "desktopGetWorktreeChanges",
      sessionId: "sess-wt",
      requestId: "req-1",
    });

    expect(h.clientRequests).toContainEqual({
      method: "getWorktreeChanges",
      params: { path: worktree.path, baseBranch: "main" },
    });
    expect(sent("desktopWorktreeChanges")).toEqual([
      expect.objectContaining({
        sessionId: "sess-wt",
        requestId: "req-1",
        changes: { files: 2, commits: 1 },
      }),
    ]);
  });

  it("desktopGetWorktreeChanges reports null when the check fails", async () => {
    const { host, store, sent } = await readyHost();
    h.worktreeChangesError = new Error("Host unreachable");
    store.upsertSession({
      sessionId: "sess-wt",
      title: "wt",
      workdir: worktree.repoRoot,
      cwd: worktree.path,
      host: "local",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      worktree: {
        path: worktree.path,
        branch: worktree.branch,
        baseBranch: "main",
        repoRoot: worktree.repoRoot,
      },
    });

    await host.handleWebviewMessage({
      command: "desktopGetWorktreeChanges",
      sessionId: "sess-wt",
      requestId: "req-2",
    });

    // Unknown, not clean: the webview falls back to a generic warning and the
    // deletion itself is never blocked by an unreachable host.
    expect(sent("desktopWorktreeChanges")).toEqual([
      expect.objectContaining({ requestId: "req-2", changes: null }),
    ]);
  });

  it("desktopGetWorktreeChanges answers null for a non-worktree session", async () => {
    const { host, store, sent } = await readyHost();
    store.upsertSession({
      sessionId: "sess-plain",
      title: "plain",
      workdir: "/work/a",
      cwd: "/work/a",
      host: "local",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
    });

    await host.handleWebviewMessage({
      command: "desktopGetWorktreeChanges",
      sessionId: "sess-plain",
      requestId: "req-3",
    });

    expect(
      h.clientRequests.some((r) => r.method === "getWorktreeChanges"),
    ).toBe(false);
    expect(sent("desktopWorktreeChanges")).toEqual([
      expect.objectContaining({ requestId: "req-3", changes: null }),
    ]);
  });

  it("desktopDeleteSession on a worktree session requests removeWorktree", async () => {
    const { host, store } = await readyHost();
    // The worktree still exists — the cleanup is scheduled (a missing one is
    // skipped, see below).
    h.existingPaths.add(worktree.path);
    store.upsertSession({
      sessionId: "sess-wt",
      title: "wt",
      workdir: worktree.repoRoot,
      cwd: worktree.path,
      host: "local",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      worktree: {
        path: worktree.path,
        branch: worktree.branch,
        baseBranch: "main",
        repoRoot: worktree.repoRoot,
      },
    });

    await host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: "sess-wt",
    });

    expect(store.getSessionIndex().some((e) => e.sessionId === "sess-wt")).toBe(
      false,
    );
    expect(h.clientRequests).toContainEqual({
      method: "removeWorktree",
      params: {
        path: worktree.path,
        branch: worktree.branch,
        repoRoot: worktree.repoRoot,
      },
    });
  });

  it("desktopDeleteSession skips worktree cleanup when the directory is already gone", async () => {
    const { host, store } = await readyHost();
    store.upsertSession({
      sessionId: "sess-wt-gone",
      title: "wt",
      workdir: worktree.repoRoot,
      cwd: worktree.path,
      host: "local",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      worktree: {
        path: worktree.path,
        branch: worktree.branch,
        baseBranch: "main",
        repoRoot: worktree.repoRoot,
      },
    });
    // 目录已被外部删掉（「换文件夹继续」之后最常见的一种会话形态）。

    await host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: "sess-wt-gone",
    });

    // 删除本身照常完成（索引移除、分屏重置），但不再发一条注定失败的
    // `git worktree remove`（desktop-sessions.md 边界情况「删除 worktree 会话时
    // worktree 已被外部删除：git 清理命令失败不得阻塞删除流程」）。
    expect(
      store.getSessionIndex().some((e) => e.sessionId === "sess-wt-gone"),
    ).toBe(false);
    expect(h.clientRequests.some((r) => r.method === "removeWorktree")).toBe(
      false,
    );
    expect(consoleSpies[0]).not.toHaveBeenCalled();
    expect(consoleSpies[1]).not.toHaveBeenCalled();
  });

  it("logs a failed removeWorktree request instead of swallowing it", async () => {
    const { host, store } = await readyHost();
    h.removeWorktreeError = new Error("Host unreachable");
    // The directory is still there (only the RPC fails), so the cleanup is
    // attempted and its failure has to be logged.
    h.existingPaths.add(worktree.path);
    store.upsertSession({
      sessionId: "sess-wt-fail",
      title: "wt",
      workdir: worktree.repoRoot,
      cwd: worktree.path,
      host: "local",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      worktree: {
        path: worktree.path,
        branch: worktree.branch,
        baseBranch: "main",
        repoRoot: worktree.repoRoot,
      },
    });

    await host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: "sess-wt-fail",
    });

    // consoleSpies[1] is the console.warn spy installed in beforeEach — the
    // request failing here used to be an empty catch, leaving no trace at all
    // of why a worktree directory survived the session delete.
    await vi.waitFor(() => expect(consoleSpies[1]).toHaveBeenCalled());
    const logged = consoleSpies[1].mock.calls
      .map((c: unknown[]) => c.map(String).join(" "))
      .join("\n");
    expect(logged).toContain(worktree.path);
    expect(logged).toContain("Host unreachable");
  });

  it("records the removal intent before the cleanup and drops it once the directory goes", async () => {
    const { host, store } = await readyHost();
    h.existingPaths.add(worktree.path);
    let releaseRemoval: () => void = () => {};
    h.removeWorktreeGate = new Promise<void>((resolve) => {
      releaseRemoval = () => resolve();
    });
    store.upsertSession({
      sessionId: "sess-wt-ledger",
      title: "wt",
      workdir: worktree.repoRoot,
      cwd: worktree.path,
      host: "local",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      worktree: {
        path: worktree.path,
        branch: worktree.branch,
        baseBranch: "main",
        repoRoot: worktree.repoRoot,
      },
    });

    await host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: "sess-wt-ledger",
    });

    // 清理请求还在飞（gate 未放开）：账本里已经有一条「清理中」——写入先于
    // 清理动作，也先于会话索引被移除（spec desktop-sessions.md 场景 1）。
    expect(store.listPendingWorktreeRemovals()).toEqual([
      expect.objectContaining({
        path: worktree.path,
        branch: worktree.branch,
        state: "removing",
      }),
    ]);

    releaseRemoval();
    await vi.waitFor(() =>
      expect(store.listPendingWorktreeRemovals()).toEqual([]),
    );
  });

  it("keeps a ledger record when the directory survives the removal", async () => {
    const { host, store } = await readyHost();
    h.removeWorktreeSurvived = true;
    h.existingPaths.add(worktree.path);
    store.upsertSession({
      sessionId: "sess-wt-survive",
      title: "wt",
      workdir: worktree.repoRoot,
      cwd: worktree.path,
      host: "local",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      worktree: {
        path: worktree.path,
        branch: worktree.branch,
        baseBranch: "main",
        repoRoot: worktree.repoRoot,
      },
    });

    await host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: "sess-wt-survive",
    });

    // RPC 正常返回、但目录仍在（removed:false）——过去这条路径连日志都没有。
    await vi.waitFor(() => {
      const [record] = store.listPendingWorktreeRemovals();
      expect(record).toEqual(
        expect.objectContaining({
          path: worktree.path,
          state: "failed",
          attempts: 1,
          lastError: "目录仍在磁盘上",
        }),
      );
    });
    const [record] = store.listPendingWorktreeRemovals();
    // 退避：下一次重试不是下一轮清扫（场景 6）。
    expect(record.nextAttemptAt ?? 0).toBeGreaterThan(
      Date.now() + 60 * 60 * 1000,
    );
  });

  it("retries a record left in 清理中 at startup and clears it once the removal succeeds", async () => {
    const { host, store } = await readyHost();
    h.existingPaths.add(worktree.path);
    // 上次清理途中退出：意图已落盘、结果未知（场景 7）。
    store.beginPendingWorktreeRemoval({
      host: "local",
      path: worktree.path,
      branch: worktree.branch,
      repoRoot: worktree.repoRoot,
    });

    host.startWorktreeRecovery();

    await vi.waitFor(() =>
      expect(store.listPendingWorktreeRemovals()).toEqual([]),
    );
    expect(h.clientRequests).toContainEqual({
      method: "removeWorktree",
      params: {
        path: worktree.path,
        branch: worktree.branch,
        repoRoot: worktree.repoRoot,
      },
    });
  });

  it("leaves a record for a host that is not connected instead of dialing it", async () => {
    const { host, store } = await readyHost();
    h.existingPaths.add(worktree.path);
    store.beginPendingWorktreeRemoval({
      host: "local",
      path: worktree.path,
      branch: worktree.branch,
      repoRoot: worktree.repoRoot,
    });
    store.beginPendingWorktreeRemoval({
      host: "devbox",
      path: "/home/u/repo/.wave/worktrees/wt-b",
      branch: "worktree-wt-b",
      repoRoot: "/home/u/repo",
    });

    host.startWorktreeRecovery();

    // 本地那条被回收，证明这一轮清扫确实跑过。
    await vi.waitFor(() =>
      expect(store.listPendingWorktreeRemovals()).toHaveLength(1),
    );
    // 远端没连上：记录保留、不累加尝试次数、也不去连它（场景 8：后台清扫
    // 不得替用户弹出连接进度）。
    expect(store.listPendingWorktreeRemovals()[0]).toEqual(
      expect.objectContaining({ host: "devbox", attempts: 0 }),
    );
    expect(
      h.clientRequests.some(
        (r) =>
          r.method === "removeWorktree" &&
          (r.params as { repoRoot?: string }).repoRoot === "/home/u/repo",
      ),
    ).toBe(false);
  });

  it("desktopDeleteSession refreshes the tree without waiting for worktree removal", async () => {
    const { host, store, sent } = await readyHost();
    h.existingPaths.add(worktree.path);
    store.upsertSession({
      sessionId: "sess-wt-slow",
      title: "wt",
      workdir: worktree.repoRoot,
      cwd: worktree.path,
      host: "local",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      worktree: {
        path: worktree.path,
        branch: worktree.branch,
        baseBranch: "main",
        repoRoot: worktree.repoRoot,
      },
    });
    // A second surviving session keeps the tree non-empty after the delete,
    // so refreshSessionTree actually posts an update.
    store.upsertSession({
      sessionId: "sess-keep",
      title: "keep",
      workdir: worktree.repoRoot,
      cwd: worktree.repoRoot,
      host: "local",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
    });
    // Block the removeWorktree RPC — the delete must not wait for it. If the
    // handler awaited removal, the await below would hang until test timeout.
    let releaseRemoval: () => void = () => {};
    h.removeWorktreeGate = new Promise<void>((resolve) => {
      releaseRemoval = () => resolve();
    });

    await host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: "sess-wt-slow",
    });

    expect(
      store.getSessionIndex().some((e) => e.sessionId === "sess-wt-slow"),
    ).toBe(false);
    const tree = sent("desktopSessionTree").at(-1);
    expect(JSON.stringify(tree).includes("sess-wt-slow")).toBe(false);
    // Removal was still kicked off in the background.
    expect(h.clientRequests).toContainEqual({
      method: "removeWorktree",
      params: {
        path: worktree.path,
        branch: worktree.branch,
        repoRoot: worktree.repoRoot,
      },
    });
    releaseRemoval();
  });

  it("desktopDeleteSession on the live worktree session switches back to the repo root first", async () => {
    const { host, store, sent } = await readyHost();
    h.worktreeResult = worktree;
    h.existingPaths.add(worktree.path);
    await host.handleWebviewMessage({
      command: "desktopCreateWorktree",
      workdir: "/work/a",
      baseBranch: "main",
    });
    seedConversation(lastAgent(), "live-wt");

    await host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: "live-wt",
    });

    // Agent moved back to the repo root before the worktree was removed.
    expect(lastAgent().initialize).toHaveBeenCalledWith(
      expect.objectContaining({ workdir: "/work/a" }),
    );
    expect(sent("desktopWorkdirState").at(-1)).toMatchObject({
      workdir: "/work/a",
    });
    expect(h.clientRequests).toContainEqual({
      method: "removeWorktree",
      params: {
        path: worktree.path,
        branch: worktree.branch,
        repoRoot: worktree.repoRoot,
      },
    });
    expect(store.getSessionIndex().some((e) => e.sessionId === "live-wt")).toBe(
      false,
    );
  });

  it("desktopDeleteSession removes the worktree only after the agent is destroyed", async () => {
    const { host, store } = await readyHost();
    h.worktreeResult = worktree;
    h.existingPaths.add(worktree.path);
    await host.handleWebviewMessage({
      command: "desktopCreateWorktree",
      workdir: "/work/a",
      baseBranch: "main",
    });
    const wtAgent = lastAgent();
    seedConversation(wtAgent, "live-wt");

    // Gate the agent's destroy so the ordering is observable: removeWorktree
    // must not be requested until destroy resolves. This reproduces the race
    // where a fast `git worktree remove` deletes the agent's cwd before the
    // slow Agent.destroy() reaches saveSession (which realpath's the workdir).
    let releaseDestroy = () => {};
    wtAgent.destroy = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseDestroy = () => resolve();
        }),
    );

    await host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: "live-wt",
    });

    // destroy is still pending — removeWorktree must NOT have been requested yet.
    expect(h.clientRequests.some((r) => r.method === "removeWorktree")).toBe(
      false,
    );

    releaseDestroy();
    // destroy resolves → the chained removeWorktree runs now.
    await vi.waitFor(() => {
      expect(h.clientRequests).toContainEqual({
        method: "removeWorktree",
        params: {
          path: worktree.path,
          branch: worktree.branch,
          repoRoot: worktree.repoRoot,
        },
      });
    });

    expect(store.getSessionIndex().some((e) => e.sessionId === "live-wt")).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// 换文件夹继续 (desktop-sessions.md「会话目录缺失后的恢复（换文件夹继续）」)
// ---------------------------------------------------------------------------

describe("relocate session (换文件夹继续)", () => {
  type OpenResult = Awaited<ReturnType<typeof dialog.showOpenDialog>>;

  const indexEntry = (
    sessionId: string,
    workdir: string,
    overrides: Record<string, unknown> = {},
  ) => ({
    sessionId,
    title: `Session ${sessionId}`,
    workdir,
    cwd: workdir,
    host: "local",
    createdAt: 1,
    lastActiveAt: 2,
    ...overrides,
  });

  const relocateRequests = () =>
    h.clientRequests.filter((r) => r.method === "relocateSessionTranscript");

  it("moves the transcript, re-anchors the index and respawns in the new folder", async () => {
    const { host, store, sent } = await readyHost();
    store.upsertSession(indexEntry("sess-move", "/gone"));
    h.existingPaths.add("/work/new");
    h.dirPaths.add("/work/new");

    await host.handleWebviewMessage({
      command: "desktopRelocateSession",
      sessionId: "sess-move",
      workdir: "/work/new",
    });

    // 搬迁由 CLI 做（宿主不碰文件）：源目录 = 会话文件所在的目录。
    expect(relocateRequests()).toEqual([
      {
        method: "relocateSessionTranscript",
        params: {
          sessionId: "sess-move",
          fromWorkdir: "/gone",
          toWorkdir: "/work/new",
        },
      },
    ]);
    // 索引跟着搬：分组键（workdir）与实际工作目录（cwd）都换掉。
    const moved = store
      .getSessionIndex()
      .find((e) => e.sessionId === "sess-move");
    expect(moved).toMatchObject({ workdir: "/work/new", cwd: "/work/new" });
    // 重启这条会话时遮罩下面报的也是新目录（不是那个已经没了的旧目录）。
    expect(
      sent("setInitialState").filter((s) => s?.session?.id === "sess-move")[0],
    ).toMatchObject({ isRestoring: true, session: { workdir: "/work/new" } });
    // 随后在新目录里重新拉起同一条会话（不是留在空分屏里）。
    await vi.waitFor(() => {
      expect(lastAgent().initialize).toHaveBeenCalledWith(
        expect.objectContaining({ workdir: "/work/new" }),
      );
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("sess-move");
    });
    // 侧栏跟着更新到新目录。
    expect(sent("desktopSessionTree").at(-1)?.groups).toEqual([
      expect.objectContaining({ workdir: "/work/new" }),
    ]);
    expect(shownToasts()).toContainEqual(
      expect.objectContaining({
        message: "会话已移到 /work/new，已复制 1 个文件",
      }),
    );
  });

  it("moves a worktree session out of the worktree path and drops the worktree record", async () => {
    const { host, store } = await readyHost();
    const worktreePath = "/work/a/.wave/worktrees/gone-feat";
    store.upsertSession(
      indexEntry("sess-wt-move", "/work/a", {
        cwd: worktreePath,
        worktree: {
          path: worktreePath,
          branch: "worktree-gone-feat",
          baseBranch: "main",
          repoRoot: "/work/a",
        },
      }),
    );
    h.existingPaths.add("/work/new");
    h.dirPaths.add("/work/new");

    await host.handleWebviewMessage({
      command: "desktopRelocateSession",
      sessionId: "sess-wt-move",
      workdir: "/work/new",
    });

    // 源目录是 worktree 路径（会话文件在那儿），不是分组用的仓库根。
    expect(relocateRequests()).toEqual([
      {
        method: "relocateSessionTranscript",
        params: {
          sessionId: "sess-wt-move",
          fromWorkdir: worktreePath,
          toWorkdir: "/work/new",
        },
      },
    ]);
    const moved = store
      .getSessionIndex()
      .find((e) => e.sessionId === "sess-wt-move");
    expect(moved).toMatchObject({ workdir: "/work/new", cwd: "/work/new" });
    // 那棵树已经不在原来那个仓库里了 —— 留着只会让「删除会话」去清理一个不存在
    // 的 worktree。
    expect(moved?.worktree).toBeUndefined();
    await vi.waitFor(() => {
      expect(lastAgent().initialize).toHaveBeenCalledWith(
        expect.objectContaining({ workdir: "/work/new" }),
      );
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("sess-wt-move");
    });
  });

  it("warns when the transcript header could not be rewritten", async () => {
    const { host, store } = await readyHost();
    store.upsertSession(indexEntry("sess-old", "/gone"));
    h.existingPaths.add("/work/new");
    h.dirPaths.add("/work/new");
    // 老转录没有 metadata 头：文件搬了，但重启后靠头里的 workdir 选目录那步会
    // 退回调用方目录，历史不一定还找得到（spec 场景 5 要求的告警）。
    h.relocateResult = {
      relocated: true,
      copiedFiles: 1,
      to: "/work/new",
      headerUpdated: false,
    };

    await host.handleWebviewMessage({
      command: "desktopRelocateSession",
      sessionId: "sess-old",
      workdir: "/work/new",
    });

    expect(shownToasts()).toContainEqual(
      expect.objectContaining({
        message: "会话已在新目录，但历史可能无法在重启后保留。",
      }),
    );
    // 不要同时报「已复制 N 个文件」—— 两条提示互相矛盾。
    expect(shownToasts().some((t) => t.message.includes("已复制"))).toBe(false);
    expect(
      store.getSessionIndex().find((e) => e.sessionId === "sess-old")?.workdir,
    ).toBe("/work/new");
  });

  it("keeps everything in place when the CLI refuses the move", async () => {
    const { host, store } = await readyHost();
    store.upsertSession(indexEntry("sess-busy", "/gone"));
    h.existingPaths.add("/work/new");
    h.dirPaths.add("/work/new");
    const before = h.agentInstances.length;
    // 预期内的拒绝（不是异常）：CLI 说这条会话还活着。
    h.relocateResult = { ok: false, reason: "busy" };

    await host.handleWebviewMessage({
      command: "desktopRelocateSession",
      sessionId: "sess-busy",
      workdir: "/work/new",
    });

    // 索引不改、不 respawn —— 会话仍是那条能进入的缺目录会话，可以重试。
    expect(
      store.getSessionIndex().find((e) => e.sessionId === "sess-busy"),
    ).toMatchObject({ workdir: "/gone", cwd: "/gone" });
    expect(h.agentInstances).toHaveLength(before);
    expect(shownToasts()).toContainEqual(
      expect.objectContaining({
        message: "更换目录失败：该会话仍在运行中，请稍后再试",
        type: "error",
      }),
    );
  });

  it("reports a transport failure and puts the live session back in its old folder", async () => {
    const { host, store } = await readyHost();
    store.upsertSession(indexEntry("sess-down", "/gone"));
    // 先进入这条缺目录会话：搬迁时它有一个活着的 agent，必须先拆掉（CLI 的
    // `busy` 拒绝判的就是它还握着旧路径）。
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/gone",
      sessionId: "sess-down",
    });
    await vi.waitFor(() => {
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("sess-down");
    });
    const liveAgent = lastAgent();
    h.existingPaths.add("/work/new");
    h.dirPaths.add("/work/new");
    h.relocateError = new Error("daemon not running");

    await host.handleWebviewMessage({
      command: "desktopRelocateSession",
      sessionId: "sess-down",
      workdir: "/work/new",
    });

    expect(liveAgent.destroy).toHaveBeenCalled();
    expect(shownToasts()).toContainEqual(
      expect.objectContaining({
        message: "更换目录失败：daemon not running",
        type: "error",
      }),
    );
    expect(
      store.getSessionIndex().find((e) => e.sessionId === "sess-down"),
    ).toMatchObject({ workdir: "/gone", cwd: "/gone" });
    // 一次都不许在新目录里 spawn。
    expect(initializedWorkdirs()).not.toContain("/work/new");
    // 被拆掉的会话按原目录还回来：仍是「能进入、历史读得到」的缺目录态。
    await vi.waitFor(() => {
      expect(lastAgent().initialize).toHaveBeenCalledWith(
        expect.objectContaining({ workdir: "/gone" }),
      );
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("sess-down");
    });
  });

  it("refuses to move a session that is still generating", async () => {
    const { host, store } = await readyHost();
    store.upsertSession(indexEntry("sess-live", "/gone"));
    // 先进入缺目录会话，拿到一个活着的 agent，并让它处于生成中。
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/gone",
      sessionId: "sess-live",
    });
    await vi.waitFor(() => {
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("sess-live");
    });
    const liveAgent = lastAgent();
    liveAgent.isStreaming = true;
    h.existingPaths.add("/work/new");
    h.dirPaths.add("/work/new");

    await host.handleWebviewMessage({
      command: "desktopRelocateSession",
      sessionId: "sess-live",
      workdir: "/work/new",
    });

    // 搬迁第一步是「拆掉活 agent」——正在生成的这一轮会被静默扔掉，所以先拒绝。
    expect(liveAgent.destroy).not.toHaveBeenCalled();
    expect(relocateRequests()).toEqual([]);
    expect(shownToasts()).toContainEqual(
      expect.objectContaining({
        message: "该会话仍在运行中，请等这一轮结束后再换目录",
        type: "error",
      }),
    );
    expect(
      store.getSessionIndex().find((e) => e.sessionId === "sess-live"),
    ).toMatchObject({ workdir: "/gone", cwd: "/gone" });
  });

  it("asks the user for a folder when no workdir is given", async () => {
    const { host, store } = await readyHost();
    store.upsertSession(indexEntry("sess-pick", "/gone"));
    h.existingPaths.add("/work/picked");
    h.dirPaths.add("/work/picked");
    vi.mocked(dialog.showOpenDialog).mockImplementationOnce(
      async () =>
        ({
          canceled: false,
          filePaths: ["/work/picked"],
        }) as unknown as OpenResult,
    );

    await host.handleWebviewMessage({
      command: "desktopRelocateSession",
      sessionId: "sess-pick",
    });

    expect(dialog.showOpenDialog).toHaveBeenCalledTimes(1);
    expect(dialog.showOpenDialog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        properties: ["openDirectory", "createDirectory"],
      }),
    );
    expect(relocateRequests()).toEqual([
      {
        method: "relocateSessionTranscript",
        params: {
          sessionId: "sess-pick",
          fromWorkdir: "/gone",
          toWorkdir: "/work/picked",
        },
      },
    ]);
  });

  it("does nothing when the folder picker is cancelled", async () => {
    const { host, store } = await readyHost();
    store.upsertSession(indexEntry("sess-cancel", "/gone"));

    await host.handleWebviewMessage({
      command: "desktopRelocateSession",
      sessionId: "sess-cancel",
    });

    // 取消是用户改主意，不是失败：不提示、不动任何状态、不发 RPC。
    expect(dialog.showOpenDialog).toHaveBeenCalledTimes(1);
    expect(relocateRequests()).toHaveLength(0);
    expect(shownToasts()).toHaveLength(0);
    expect(
      store.getSessionIndex().find((e) => e.sessionId === "sess-cancel")
        ?.workdir,
    ).toBe("/gone");
  });

  it("refuses a target that is not an existing directory", async () => {
    const { host, store } = await readyHost();
    store.upsertSession(indexEntry("sess-bad", "/gone"));

    await host.handleWebviewMessage({
      command: "desktopRelocateSession",
      sessionId: "sess-bad",
      workdir: "/work/nowhere",
    });

    expect(relocateRequests()).toHaveLength(0);
    expect(shownToasts()).toContainEqual(
      expect.objectContaining({
        message: "目标文件夹不存在：/work/nowhere",
        type: "error",
      }),
    );
    expect(
      store.getSessionIndex().find((e) => e.sessionId === "sess-bad")?.workdir,
    ).toBe("/gone");
  });

  it("treats the session's own folder as a no-op", async () => {
    const { host, store } = await readyHost();
    store.upsertSession(indexEntry("sess-same", "/work/a"));
    h.dirPaths.add("/work/a");

    await host.handleWebviewMessage({
      command: "desktopRelocateSession",
      sessionId: "sess-same",
      workdir: "/work/a",
    });

    expect(relocateRequests()).toHaveLength(0);
    expect(shownToasts()).toHaveLength(0);
  });

  it("refuses a remote session (this release's scope)", async () => {
    const { host, store } = await readyHost();
    store.upsertSession(
      indexEntry("sess-remote", "/work/remote", {
        host: "ssh.example",
        cwd: "/work/remote",
      }),
    );
    h.existingPaths.add("/work/new");
    h.dirPaths.add("/work/new");

    await host.handleWebviewMessage({
      command: "desktopRelocateSession",
      sessionId: "sess-remote",
      workdir: "/work/new",
    });

    expect(relocateRequests()).toHaveLength(0);
    expect(shownToasts()).toContainEqual(
      expect.objectContaining({
        message: "远端会话暂不支持更换目录",
        type: "error",
      }),
    );
  });

  it("reports an unknown session instead of failing silently", async () => {
    const { host } = await readyHost();

    await host.handleWebviewMessage({
      command: "desktopRelocateSession",
      sessionId: "no-such-session",
      workdir: "/work/new",
    });

    expect(relocateRequests()).toHaveLength(0);
    expect(shownToasts()).toContainEqual(
      expect.objectContaining({ message: "找不到该会话", type: "error" }),
    );
  });

  it("relocates a blank new session that is not in the index yet (no transcript to move)", async () => {
    // 用户上报的现场：文件夹被删之后，分屏里还停着一场**空白的新对话**（它的目录
    // 取自最近目录），恢复提示的「选择文件夹」按 sessionId 查索引必然查不到——这条
    // 会话还没产生任何消息，首条消息才登记——以前就报「找不到该会话」，而输入框已经
    // 被提示顶掉，分屏成了死路。
    const { host, store, sent } = createHost();
    store.addRecentWorkdir({ host: "local", path: "/gone" });
    h.existingPaths.add("/gone");
    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({ command: "webviewReady" });
    const blank = lastAgent();
    expect(blank.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ workdir: "/gone" }),
    );
    const sessionId = blank.sessionId as string;
    expect(store.getSessionIndex().some((e) => e.sessionId === sessionId)).toBe(
      false,
    );
    // 用户在 Finder 里把目录删掉，下一次推送（这里是 webview 重载）就带上
    // 「目录缺失」——渲染端因此挂恢复提示，与截图的前置状态一致。
    h.existingPaths.delete("/gone");
    await host.handleWebviewMessage({ command: "webviewReady" });
    expect(sent("setInitialState").at(-1)?.session).toMatchObject({
      id: sessionId,
      folderMissing: true,
    });
    h.existingPaths.add("/work/new");
    h.dirPaths.add("/work/new");

    await host.handleWebviewMessage({
      command: "desktopRelocateSession",
      sessionId,
      workdir: "/work/new",
    });

    // 没有转录要搬：一次搬迁 RPC 都不发，也不报「找不到该会话」。
    expect(relocateRequests()).toEqual([]);
    expect(shownToasts().some((t) => t.message === "找不到该会话")).toBe(false);
    // 空会话直接在新目录里重开一个，分屏回到可用状态（恢复提示随 folderMissing 消失）。
    await vi.waitFor(() => {
      expect(lastAgent().initialize).toHaveBeenCalledWith(
        expect.objectContaining({ workdir: "/work/new" }),
      );
    });
    expect(blank.destroy).toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(sent("setInitialState").at(-1)?.session).toMatchObject({
        workdir: "/work/new",
      });
    });
    expect(sent("setInitialState").at(-1)?.session).not.toHaveProperty(
      "folderMissing",
    );
    // 用户刚为这场会话挑了这个目录：它成了最新的「最近目录」，下一次「新对话」落在这儿。
    expect(store.getRecentWorkdirsForHost("local")[0]).toBe("/work/new");
  });

  it("refuses to relocate a blank session while it is still generating", async () => {
    const { host, store, sent } = createHost();
    store.addRecentWorkdir({ host: "local", path: "/gone" });
    h.existingPaths.add("/gone");
    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({ command: "webviewReady" });
    const blank = lastAgent();
    blank.isStreaming = true;
    const before = h.agentInstances.length;
    h.existingPaths.add("/work/new");
    h.dirPaths.add("/work/new");

    await host.handleWebviewMessage({
      command: "desktopRelocateSession",
      sessionId: blank.sessionId as string,
      workdir: "/work/new",
    });

    // 搬迁要先丢掉这个 agent —— 正在生成的那一轮会被静默扔掉，所以先拒绝。
    expect(blank.destroy).not.toHaveBeenCalled();
    expect(h.agentInstances).toHaveLength(before);
    expect(shownToasts()).toContainEqual(
      expect.objectContaining({
        message: "该会话仍在运行中，请等这一轮结束后再换目录",
        type: "error",
      }),
    );
    expect(sent("setInitialState").at(-1)?.session).toMatchObject({
      id: blank.sessionId,
    });
  });
});

// ---------------------------------------------------------------------------
// theme switching & preference (FR-018/FR-019 + 设置页「主题」三态)
// ---------------------------------------------------------------------------

describe("theme", () => {
  it("pushes the resolved effective theme at startup as a window-level message", async () => {
    // 主题（生效值 + 选中态）是窗口级数据：随 pushAppLevelState 未打标签下发，
    // 渲染设置页的 root 实例才收得到（FR-018 首帧应用 + FR-019）。
    const { sent } = await readyHost();
    const changes = sent("desktopThemeChange");
    expect(changes[changes.length - 1]).toMatchObject({ effective: "light" });
    expect(changes[changes.length - 1]).not.toHaveProperty("paneId");
    const sources = sent("desktopThemeSource");
    expect(sources[sources.length - 1]).toMatchObject({ source: "system" });
  });

  it("getInitialEffectiveTheme follows the OS appearance (FR-019)", async () => {
    const { host } = createHost();
    await host.handleWebviewMessage({ command: "desktopReady" });
    // Light OS → light.
    expect(host.getInitialEffectiveTheme()).toBe("light");

    themeMock.__setSystemDark(true);
    expect(host.getInitialEffectiveTheme()).toBe("dark");
  });

  it("posts desktopThemeChange when the OS appearance flips", async () => {
    const { host, sent } = createHost();
    await host.handleWebviewMessage({ command: "desktopReady" });

    themeMock.__setSystemDark(true);
    const changes = sent("desktopThemeChange");
    expect(changes[changes.length - 1]).toMatchObject({ effective: "dark" });
  });

  it("dispose unsubscribes from nativeTheme updates", async () => {
    const { host, sent } = createHost();
    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.dispose();

    const before = sent("desktopThemeChange").length;
    themeMock.__setSystemDark(true);
    expect(sent("desktopThemeChange").length).toBe(before);
  });

  it("applies a persisted theme preference at construction (首帧即按所选主题)", async () => {
    // 预置磁盘偏好（固定深色），再启动 host —— 构造时须应用到 nativeTheme，
    // 使首帧与启动时的窗口级广播都呈现深色，即使系统外观为浅色。
    new ConfigStore(STORE_PATH).setThemeSource("dark");
    const { host, sent } = await readyHost();

    expect(host.getInitialEffectiveTheme()).toBe("dark");
    const changes = sent("desktopThemeChange");
    expect(changes[changes.length - 1]).toMatchObject({ effective: "dark" });
    const sources = sent("desktopThemeSource");
    expect(sources[sources.length - 1]).toMatchObject({ source: "dark" });
  });

  it("setThemeSource persists, applies to nativeTheme and broadcasts both messages", async () => {
    const { host, store, sent } = createHost();
    await host.handleWebviewMessage({ command: "desktopReady" });

    await host.handleWebviewMessage({
      command: "setThemeSource",
      source: "light",
    });
    expect(store.getThemeSource()).toBe("light");
    expect(nativeTheme.themeSource).toBe("light");
    const sourceMessages = sent("desktopThemeSource");
    expect(sourceMessages[sourceMessages.length - 1]).toMatchObject({
      source: "light",
    });
    const changes = sent("desktopThemeChange");
    expect(changes[changes.length - 1]).toMatchObject({ effective: "light" });

    // 固定浅色时不跟随系统外观（spec 场景 4）
    themeMock.__setSystemDark(true);
    expect(host.getInitialEffectiveTheme()).toBe("light");

    // 切回「跟随系统」→ 恢复 OS 外观驱动（此时系统为暗色）
    await host.handleWebviewMessage({
      command: "setThemeSource",
      source: "system",
    });
    expect(store.getThemeSource()).toBe("system");
    expect(host.getInitialEffectiveTheme()).toBe("dark");
    const sourcesBack = sent("desktopThemeSource");
    expect(sourcesBack[sourcesBack.length - 1]).toMatchObject({
      source: "system",
    });
  });

  it("setThemeSource ignores malformed sources (falls back to system)", async () => {
    const { host, store } = createHost();
    await host.handleWebviewMessage({ command: "desktopReady" });

    await host.handleWebviewMessage({
      command: "setThemeSource",
      source: "neon",
    });
    expect(store.getThemeSource()).toBe("system");
    expect(nativeTheme.themeSource).toBe("system");
  });
});

// ---------------------------------------------------------------------------
// multi-session parallel (FR-031)
// ---------------------------------------------------------------------------

describe("context usage across conversation switches", () => {
  const entry = (sessionId: string, createdAt: number) => ({
    sessionId,
    title: `Session ${sessionId}`,
    host: "local",
    workdir: "/work/a",
    cwd: "/work/a",
    createdAt,
    lastActiveAt: createdAt,
  });

  /** desktopReady + webviewReady with a ready-to-select index of /work/a. */
  async function hostWithTree(
    ...sessions: Array<{ sessionId: string; createdAt: number }>
  ) {
    const ctx = createHost();
    ctx.store.addRecentWorkdir({ host: "local", path: "/work/a" });
    h.existingPaths.add("/work/a");
    for (const s of sessions)
      ctx.store.upsertSession(entry(s.sessionId, s.createdAt));
    await ctx.host.handleWebviewMessage({ command: "desktopReady" });
    await ctx.host.handleWebviewMessage({ command: "webviewReady" });
    return ctx;
  }

  it("keeps the usage of a restored session whose replay landed mid-restore (no pane bound yet)", async () => {
    const ctx = await hostWithTree({ sessionId: "sess-x", createdAt: 3000 });
    // Hold the restore mid-initialize: the spawned agent exists but is not yet
    // bound to any pane — exactly when the CLI's usage replay lands
    // (runPaneRestore restores the session, then activates it in the pane).
    let release: () => void;
    h.initializeGate = new Promise<void>((resolve) => (release = resolve));

    await ctx.host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-x",
    });
    await vi.waitFor(() => {
      expect(h.agentInstances.length).toBeGreaterThan(0);
    });
    const restoring = lastAgent();
    // replay while the pane is still empty
    restoring.callbacks.onContextUsage({
      percent: 37,
      tokens: 74_000,
      window: 200_000,
    });

    expect(ctx.sent("contextUsage")).toHaveLength(0); // nothing to show yet

    // The pane-less replay must not be dropped: once the restore finishes and
    // binds the pane, the ring shows 37% without waiting for a new turn.
    release!();
    await vi.waitFor(() => {
      expect(ctx.sent("contextUsage").at(-1)).toEqual(
        expect.objectContaining({ percent: 37, paneId: "pane-1" }),
      );
    });
  });

  it("re-activating a pool-resident session replays its last known usage", async () => {
    const ctx = await hostWithTree(
      { sessionId: "s3", createdAt: 3000 },
      { sessionId: "s1", createdAt: 1000 },
    );

    // Activate s3 (spawn + restore), then report live usage from its pane.
    await ctx.host.activateAdjacentSession(1);
    await vi.waitFor(() => {
      const last = ctx.sent("setInitialState").at(-1);
      expect(last?.isRestoring).toBe(false);
      expect(last?.session).toMatchObject({ id: "s3" });
    });
    const agent3 = lastAgent();
    agent3.callbacks.onContextUsage({
      percent: 45,
      tokens: 90_000,
      window: 200_000,
    });
    expect(ctx.sent("contextUsage").at(-1)).toEqual(
      expect.objectContaining({ percent: 45 }),
    );

    // Switch to s1 (a second agent), leaving s3 live in the pool.
    await ctx.host.activateAdjacentSession(1);
    await vi.waitFor(() => {
      const last = ctx.sent("setInitialState").at(-1);
      expect(last?.isRestoring).toBe(false);
      expect(last?.session).toMatchObject({ id: "s1" });
    });

    // Switching back to s3 activates the live agent in place — no CLI round
    // trip fires a usage push, so the host must replay the cached percent.
    const before = ctx.sent("contextUsage").length;
    await ctx.host.activateAdjacentSession(1);
    await vi.waitFor(() => {
      expect(ctx.sent("contextUsage").length).toBeGreaterThan(before);
    });
    // 缓存的必须是**整份**快照：上下文卡的 tokens 行靠它重放，只留百分比
    // 切回来就只剩一个「45% 已用」而没有「已用 / 窗口」。
    expect(ctx.sent("contextUsage").at(-1)).toEqual(
      expect.objectContaining({
        percent: 45,
        tokens: 90_000,
        window: 200_000,
      }),
    );
  });
});

describe("multi-session parallel (FR-031)", () => {
  /** Give the active agent content + register its session in the index. */
  const seedActiveSession = (sessionId: string) =>
    seedConversation(lastAgent(), sessionId);

  it("desktopSelectSession on a live agent activates it without spawning or restoring", async () => {
    const { host, sent } = await readyHost();
    const agent1 = seedActiveSession("sess-1");
    await host.handleWebviewMessage({ command: "newSession" });
    seedActiveSession("sess-2");
    const before = h.agentInstances.length;

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-1",
    });

    expect(h.agentInstances).toHaveLength(before);
    expect(agent1.restoreSession).not.toHaveBeenCalled();
    expect(sent("setInitialState").at(-1)).toMatchObject({
      session: { id: "sess-1" },
    });
  });

  it("池中的会话已被远控页删除：点侧边栏自动移除条目并回落新会话", async () => {
    const { host, store, sent } = await readyHost();
    const agent1 = seedActiveSession("sess-1");
    await host.handleWebviewMessage({ command: "newSession" });
    seedActiveSession("sess-2");
    // 远控页的删除只发生在持有这条会话的那个进程里（bridge 摘注册表 + destroy），
    // 桌面端 pool 里这个 agent 随之变成僵尸：任何读都回 "Session not found"。
    agent1.getMessages.mockRejectedValue(
      new Error("Session not found: sess-1"),
    );

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-1",
    });

    // 曾经的症状是「点了没反应，还停在新对话页」——条目与分屏绑定都得作废，
    // 不能留一个永远点不进去、又一直在侧边栏里的僵尸。
    expect(store.getSessionIndex().some((e) => e.sessionId === "sess-1")).toBe(
      false,
    );
    expect(
      shownToasts().some((t) => t.message.includes("该会话已被删除")),
    ).toBe(true);
    expect(sent("setInitialState").at(-1)?.session?.id).not.toBe("sess-1");
    expect(agent1.destroy).toHaveBeenCalled();
    expect(JSON.stringify(sent("desktopSessionTree").at(-1))).not.toContain(
      "sess-1",
    );
  });

  it("配置重建窗口里读会话失败不算「已被删除」（条目保留）", async () => {
    const { host, store } = await readyHost();
    const agent1 = seedActiveSession("sess-1");
    await host.handleWebviewMessage({ command: "newSession" });
    seedActiveSession("sess-2");
    // 重建期间 bridge 会先摘掉会话的注册表项，读消息同样回 "Session not
    // found"，但那是重建的一部分——不能据此把活会话从侧边栏删掉。
    let releaseUpdate!: () => void;
    const updateGate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    agent1.updateConfig.mockImplementation(() => updateGate);
    agent1.getMessages.mockRejectedValue(
      new Error("Session not found: sess-1"),
    );

    const logout = host.handleWebviewMessage({ command: "logout" });
    await vi.waitFor(() => expect(agent1.updateConfig).toHaveBeenCalled());

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-1",
    });

    expect(store.getSessionIndex().some((e) => e.sessionId === "sess-1")).toBe(
      true,
    );

    releaseUpdate();
    await logout;
  });

  it("desktopSelectSession on the current session is a no-op", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    const states = sent("setInitialState").length;

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-1",
    });

    expect(h.agentInstances).toHaveLength(1);
    expect(sent("setInitialState")).toHaveLength(states);
  });

  it("switching back to a directory starts a fresh session instead of reviving its old one (场景 22)", async () => {
    const { host, store, sent } = await readyHost();
    const first = seedActiveSession("sess-1");
    store.addRecentWorkdir({ host: "local", path: "/work/b" });
    h.existingPaths.add("/work/b");

    await host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: "/work/b",
    });
    expect(h.agentInstances).toHaveLength(2);

    await host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: "/work/a",
    });

    // 选目录 = 新对话：sess-1 的 agent 仍在池中存活，但分屏绑的是新会话，
    // 不是当初在 /work/a 的那条（回到旧会话只经侧边栏会话树）。
    expect(h.agentInstances).toHaveLength(3);
    const third = lastAgent();
    expect(third).not.toBe(first);
    expect(sent("setInitialState").at(-1)).toMatchObject({
      session: { id: third.sessionId },
    });
    expect(first.destroy).not.toHaveBeenCalled();
  });

  it("keeps the running dot on background sessions in the tree", async () => {
    const { host, sent } = await readyHost();
    const agent1 = seedActiveSession("sess-1");
    agent1.isStreaming = true;
    agent1.callbacks.onLoadingChange(true);

    await host.handleWebviewMessage({ command: "newSession" });
    expect(agent1.destroy).not.toHaveBeenCalled();
    const agent2 = seedActiveSession("sess-2");
    agent2.isStreaming = true;
    agent2.callbacks.onLoadingChange(true);

    const sessions = treeSessions(sent("desktopSessionTree").at(-1));
    expect(sessions.find((s) => s.sessionId === "sess-1")?.running).toBe(true);
    expect(sessions.find((s) => s.sessionId === "sess-2")?.running).toBe(true);

    // Background turn end: no endStreaming for the view, but the dot clears.
    agent1.isStreaming = false;
    agent1.callbacks.onLoadingChange(false);
    expect(sent("endStreaming")).toHaveLength(0);
    const after = treeSessions(sent("desktopSessionTree").at(-1));
    expect(after.find((s) => s.sessionId === "sess-1")?.running).toBe(false);
    expect(after.find((s) => s.sessionId === "sess-2")?.running).toBe(true);
  });

  it("flags a pane-less background session new-completed when its turn ends, then clears it once opened", async () => {
    const { host, sent } = await readyHost();
    const agent1 = seedActiveSession("sess-1");
    // pane-1 now shows sess-2; sess-1 keeps running with no pane.
    await host.handleWebviewMessage({ command: "newSession" });
    seedActiveSession("sess-2");

    agent1.callbacks.onLoadingChange(true);
    agent1.callbacks.onLoadingChange(false);

    const flagged = treeSessions(sent("desktopSessionTree").at(-1));
    expect(flagged.find((s) => s.sessionId === "sess-1")?.newCompleted).toBe(
      true,
    );
    // The session in the focused pane is being watched — no unread dot.
    expect(flagged.find((s) => s.sessionId === "sess-2")?.newCompleted).toBe(
      false,
    );

    // Opening the session into the focused pane clears the flag for real — the
    // tree must stop advertising an unread completion the user just saw.
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-1",
    });
    const cleared = treeSessions(sent("desktopSessionTree").at(-1));
    expect(cleared.find((s) => s.sessionId === "sess-1")?.newCompleted).toBe(
      false,
    );
  });

  it("does not flag a turn finished in a session visible in a non-focused pane", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({ command: "newSession" });
    const agent2 = seedActiveSession("sess-2"); // bound to pane-1, focused

    // Show sess-1 in a second pane: pane-2 takes focus, sess-2 stays visible
    // in pane-1 but is no longer focused. Its completion is still on screen,
    // so no unread dot is needed.
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-1",
    });
    expect(
      sent("desktopPanes")
        .at(-1)
        ?.panes?.some((p) => p.sessionId === "sess-1" && p.paneId === "pane-2"),
    ).toBe(true);

    agent2.callbacks.onLoadingChange(true);
    agent2.callbacks.onLoadingChange(false);

    const after = treeSessions(sent("desktopSessionTree").at(-1));
    expect(after.find((s) => s.sessionId === "sess-2")?.newCompleted).toBe(
      false,
    );
    expect(after.find((s) => s.sessionId === "sess-1")?.newCompleted).toBe(
      false,
    );
  });

  it("does not re-light the new-completed dot for a session the user opened then left", async () => {
    const { host, sent } = await readyHost();
    const agent1 = seedActiveSession("sess-1");
    await host.handleWebviewMessage({ command: "newSession" });
    seedActiveSession("sess-2");

    agent1.callbacks.onLoadingChange(true);
    agent1.callbacks.onLoadingChange(false);
    const flagged = treeSessions(sent("desktopSessionTree").at(-1));
    expect(flagged.find((s) => s.sessionId === "sess-1")?.newCompleted).toBe(
      true,
    );

    // View sess-1, then leave it for sess-2: sess-1 returns to the background
    // but must not re-light — its flag was cleared when opened, not merely
    // hidden by the webview for as long as the session stays in view.
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-1",
    });
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    const after = treeSessions(sent("desktopSessionTree").at(-1));
    expect(after.find((s) => s.sessionId === "sess-1")?.newCompleted).toBe(
      false,
    );
  });

  it("flags a background session waiting-confirmation in the tree until resolved", async () => {
    const { host, sent } = await readyHost();
    const agent1 = seedActiveSession("sess-1");
    await host.handleWebviewMessage({ command: "newSession" });
    seedActiveSession("sess-2");

    // Background permission request: no dialog, but the tree flags the session.
    agent1.callbacks.onPermissionRequest("req-bg", {
      toolName: "Edit",
      toolInput: { file_path: "/x.ts" },
    });
    expect(sent("showConfirmation")).toHaveLength(0);
    const flagged = treeSessions(sent("desktopSessionTree").at(-1));
    expect(
      flagged.find((s) => s.sessionId === "sess-1")?.waitingConfirmation,
    ).toBe(true);
    expect(
      flagged.find((s) => s.sessionId === "sess-2")?.waitingConfirmation,
    ).toBe(false);

    // Switching back surfaces the pending confirmation via initial state;
    // responding clears the tree flag.
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-1",
    });
    const state = sent("setInitialState").at(-1) as {
      pendingConfirmations?: Array<{ confirmationId: string }>;
    };
    expect(state.pendingConfirmations).toHaveLength(1);
    await host.handleWebviewMessage({
      command: "confirmationResponse",
      confirmationId: state.pendingConfirmations![0].confirmationId,
      approved: true,
    });

    const cleared = treeSessions(sent("desktopSessionTree").at(-1));
    expect(
      cleared.find((s) => s.sessionId === "sess-1")?.waitingConfirmation,
    ).toBe(false);
  });

  it("flags the active session waiting-confirmation alongside the dialog", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");

    lastAgent().callbacks.onPermissionRequest("req-1", {
      toolName: "Edit",
      toolInput: { file_path: "/x.ts" },
    });
    await vi.waitFor(() => {
      expect(sent("showConfirmation")).toHaveLength(1);
    });
    const flagged = treeSessions(sent("desktopSessionTree").at(-1));
    expect(
      flagged.find((s) => s.sessionId === "sess-1")?.waitingConfirmation,
    ).toBe(true);

    const confirmationId = sent("showConfirmation")[0].confirmationId as string;
    await host.handleWebviewMessage({
      command: "confirmationResponse",
      confirmationId,
      approved: true,
    });
    const cleared = treeSessions(sent("desktopSessionTree").at(-1));
    expect(
      cleared.find((s) => s.sessionId === "sess-1")?.waitingConfirmation,
    ).toBe(false);
  });

  it("gates background agent view callbacks until the session is activated", async () => {
    const { host, sent } = await readyHost();
    const agent1 = seedActiveSession("sess-1");
    await host.handleWebviewMessage({ command: "newSession" });
    seedActiveSession("sess-2");

    const appends = sent("appendMessage").length;
    // 屏外会话的副本随切走丢掉了；它这一轮新产出的消息留在 CLI 的显示流里。
    agent1.daemonMessages = [{ id: "m-sess-1" }, { id: "bg-1" }];
    agent1.callbacks.onAssistantMessageAdded({ id: "bg-1" });
    expect(sent("appendMessage")).toHaveLength(appends);
    // 宿主替它留着的只有「收到过消息」这一位状态，没有列表。
    expect("messages" in agent1).toBe(false);

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-1",
    });
    expect(sent("setInitialState").at(-1)?.messages).toEqual([
      { id: "m-sess-1" },
      { id: "bg-1" },
    ]);
  });

  it("pushes isCompacting from the activated session so the compaction hint does not leak across sessions", async () => {
    const { host, sent } = await readyHost();
    const agent1 = seedActiveSession("sess-1");
    await host.handleWebviewMessage({ command: "newSession" });
    seedActiveSession("sess-2");
    // Switch back to sess-1, then start a compaction on it (active session).
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-1",
    });
    agent1.isCompacting = true;
    agent1.callbacks.onCompactionStateChange(true);
    expect(sent("compactionStateChange").at(-1)).toMatchObject({
      isCompacting: true,
    });

    // Switch to sess-2 (not compacting): the pushed initial state must not
    // inherit sess-1's compaction hint.
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    expect(sent("setInitialState").at(-1)).toMatchObject({
      isCompacting: false,
    });

    // Switch back to sess-1 (still compacting): the hint must reappear from
    // the agent's cached flag.
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-1",
    });
    expect(sent("setInitialState").at(-1)).toMatchObject({
      isCompacting: true,
    });
  });

  it("forwards compactionContentUpdate so the webview can render the streaming tail", async () => {
    const { rawSent } = await readyHost();
    const agent1 = seedActiveSession("sess-1");

    agent1.callbacks.onCompactionContentUpdate("streaming summary");
    expect(lastMessage(rawSent("compactionContentUpdate"))).toMatchObject({
      content: "streaming summary",
    });
  });

  it("forwards planFileUpdated to the pane so an open Plan pane refreshes live", async () => {
    const { sent } = await readyHost();
    const agent1 = seedActiveSession("sess-1");

    agent1.callbacks.onPlanFileUpdated("## v2\n- 新步骤");

    const msg = sent("planFileUpdated").at(-1);
    expect(msg).toMatchObject({ content: "## v2\n- 新步骤" });
    // Scoped to the owning pane: the refresh must not leak to other panes.
    expect(msg?.paneId).toBeTruthy();
  });

  it("never evicts idle agents — the pool is unbounded until session deletion", async () => {
    const { host } = await readyHost();
    const agents = [seedActiveSession("sess-1")];
    // Spawn well beyond the old pool cap; each new session needs a non-empty active one.
    for (let i = 2; i <= 10; i++) {
      await host.handleWebviewMessage({ command: "newSession" });
      agents.push(seedActiveSession(`sess-${i}`));
    }

    for (const a of agents) expect(a.destroy).not.toHaveBeenCalled();

    // Switching back to the oldest session still reuses its live agent.
    const before = h.agentInstances.length;
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-1",
    });
    expect(h.agentInstances).toHaveLength(before);
    expect(agents[0].restoreSession).not.toHaveBeenCalled();
  });

  it("dispose destroys every live agent in the pool", async () => {
    const { host } = await readyHost();
    const agent1 = seedActiveSession("sess-1");
    await host.handleWebviewMessage({ command: "newSession" });
    const agent2 = seedActiveSession("sess-2");

    await host.dispose();

    expect(agent1.destroy).toHaveBeenCalled();
    expect(agent2.destroy).toHaveBeenCalled();
  });
});

describe("split-view panes (FR-032~036)", () => {
  const seedActiveSession = (sessionId: string) =>
    seedConversation(lastAgent(), sessionId);

  const panePushes = (sent: ReturnType<typeof createHost>["sent"]) =>
    sent("desktopPanes").map(
      (m) =>
        m as {
          panes: Array<{ paneId: string; sessionId?: string; width?: number }>;
          focusedPaneId: string;
        },
    );

  it("webviewReady pushes an initial single-pane layout", async () => {
    const { sent } = await readyHost();
    const layouts = panePushes(sent);
    expect(layouts.length).toBeGreaterThan(0);
    expect(layouts.at(-1)?.panes).toHaveLength(1);
    expect(layouts.at(-1)?.focusedPaneId).toBe(layouts.at(-1)?.panes[0].paneId);
  });

  it("desktopOpenPane appends a pane, restores the session into it and focuses it", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    const before = h.agentInstances.length;

    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-old",
    });

    // A new agent was spawned + restored for the dropped session. The restore
    // runs behind the sweep overlay, so settle it before asserting.
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(before + 1);
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("sess-old");
      const layout = panePushes(sent).at(-1)!;
      expect(layout.panes).toHaveLength(2);
      expect(layout.panes[1].sessionId).toBe("sess-old");
      expect(layout.focusedPaneId).toBe(layout.panes[1].paneId);
    });
    // The restored pane received its initial state, tagged with its paneId.
    const init = sent("setInitialState").at(-1);
    expect(init?.paneId).toBe(panePushes(sent).at(-1)!.panes[1].paneId);
  });

  it("desktopOpenPane on a worktree session spawns the agent at entry.cwd, not the repo root", async () => {
    const { host, store, sent } = await readyHost();
    seedActiveSession("sess-1");
    const worktree = {
      path: "/work/a/.wave/worktrees/gentle-pike-147",
      branch: "worktree-gentle-pike-147",
      repoRoot: "/work/a",
    };
    // The sidebar groups worktree sessions under the repo root, so the webview
    // sends the repo root as workdir while the session files live at cwd.
    store.upsertSession({
      sessionId: "sess-wt",
      title: "wt",
      workdir: worktree.repoRoot,
      cwd: worktree.path,
      host: "local",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      worktree: {
        path: worktree.path,
        branch: worktree.branch,
        baseBranch: "main",
        repoRoot: worktree.repoRoot,
      },
    });
    h.existingPaths.add(worktree.path);
    const before = h.agentInstances.length;

    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: worktree.repoRoot,
      sessionId: "sess-wt",
    });

    // Spawning at the repo root makes restoreSession look in the wrong project
    // store — it throws and the pane stays a new session.
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(before + 1);
      expect(lastAgent().initialize).toHaveBeenCalledWith(
        expect.objectContaining({ workdir: worktree.path }),
      );
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("sess-wt");
      expect(panePushes(sent).at(-1)?.panes[1].sessionId).toBe("sess-wt");
    });
    // The ephemeral worktree path must not leak into recents.
    expect(store.getRecentWorkdirs()).not.toEqual(
      expect.arrayContaining([{ host: "local", path: worktree.path }]),
    );
  });

  it("desktopOpenPane with insertionIndex inserts the pane at that position and focuses it", async () => {
    const { host, sent } = await readyHost(1600);
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });

    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-3",
      insertionIndex: 1,
    });

    // The newest restore (sess-3) settles last and owns the focus.
    await vi.waitFor(() => {
      const layout = panePushes(sent).at(-1)!;
      expect(layout.panes.map((p) => p.sessionId)).toEqual([
        "sess-1",
        "sess-3",
        "sess-2",
      ]);
      expect(layout.focusedPaneId).toBe(layout.panes[1].paneId);
    });
  });

  it("desktopOpenPane clamps an out-of-range insertionIndex and appends on a non-number", async () => {
    const { host, sent } = await readyHost(1600);
    seedActiveSession("sess-1");

    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
      insertionIndex: 99,
    });
    await vi.waitFor(() => {
      expect(
        panePushes(sent)
          .at(-1)!
          .panes.map((p) => p.sessionId),
      ).toEqual(["sess-1", "sess-2"]);
    });

    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-3",
      insertionIndex: "bogus",
    });
    await vi.waitFor(() => {
      expect(
        panePushes(sent)
          .at(-1)!
          .panes.map((p) => p.sessionId),
      ).toEqual(["sess-1", "sess-2", "sess-3"]);
    });
  });

  it("desktopOpenPane for an already-visible session focuses its pane instead of duplicating", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    // The first open must finish binding sess-2 to its pane, otherwise the
    // second open would not see it as visible and would spawn a duplicate.
    await vi.waitFor(() => {
      expect(panePushes(sent).at(-1)?.panes[1].sessionId).toBe("sess-2");
    });
    const before = h.agentInstances.length;

    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });

    expect(h.agentInstances).toHaveLength(before);
    expect(panePushes(sent).at(-1)?.panes).toHaveLength(2);
  });

  it("desktopFocusPane switches focus and pushes the layout", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    // Settle the restore first — its activation would otherwise re-focus the
    // restored pane after the explicit focus below.
    await vi.waitFor(() => {
      expect(panePushes(sent).at(-1)?.panes[1].sessionId).toBe("sess-2");
    });
    const panes = panePushes(sent).at(-1)!.panes;

    await host.handleWebviewMessage({
      command: "desktopFocusPane",
      paneId: panes[0].paneId,
    });

    expect(panePushes(sent).at(-1)?.focusedPaneId).toBe(panes[0].paneId);
  });

  it("desktopFocusPane ignores unknown pane ids", async () => {
    const { host, sent } = await readyHost();
    const layouts = panePushes(sent).length;

    await host.handleWebviewMessage({
      command: "desktopFocusPane",
      paneId: "pane-nope",
    });

    expect(panePushes(sent)).toHaveLength(layouts);
  });

  it("desktopFocusPane surfaces the newly focused host connect failure as a toast", async () => {
    seedSshConfig("Host prod\n");
    const { host, sent } = await readyHost();
    // pane-1's picker is pinned to prod (no agent bound yet), so focusing back
    // onto it must establish the prod client again — and fail here.
    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });
    await vi.waitFor(() => {
      expect(shownToasts().length).toBe(0); // eager connect succeeded, no toast
    });
    // Open a local pane-2 so focus can move away from pane-1.
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-9",
    });
    await vi.waitFor(() => {
      expect(panePushes(sent).at(-1)?.panes).toHaveLength(2);
    });
    const pane1 = panePushes(sent)
      .at(-1)!
      .panes.find((p) => p.sessionId !== "sess-2")!;
    // Drop the prod tunnel: the cached client is released, and the next access
    // re-attempts the connection.
    h.closedHandlers.at(-1)?.();
    vi.mocked(connectRemoteDaemon).mockRejectedValueOnce(
      new Error("tunnel down"),
    );

    await host.handleWebviewMessage({
      command: "desktopFocusPane",
      paneId: pane1.paneId,
    });

    await vi.waitFor(() => {
      expect(
        shownToasts().some((t) => t.message.includes("连接主机 prod 失败")),
      ).toBe(true);
    });
    expect(sent("appendMessage")).toHaveLength(0);
  });

  it("desktopClosePane removes the pane without destroying its agent, and moves focus to a neighbor", async () => {
    const { host, sent } = await readyHost();
    const agent1 = seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    // Settle the restore before closing: an in-flight restore is discarded
    // (its agent destroyed) on close — the "agent survives" contract applies
    // to pane-bound agents only.
    await vi.waitFor(() => {
      expect(panePushes(sent).at(-1)?.panes[1].sessionId).toBe("sess-2");
    });
    const agent2 = lastAgent();
    const focusedPane = panePushes(sent).at(-1)!.focusedPaneId;

    await host.handleWebviewMessage({
      command: "desktopClosePane",
      paneId: focusedPane,
    });

    const layout = panePushes(sent).at(-1)!;
    expect(layout.panes).toHaveLength(1);
    expect(layout.panes[0].sessionId).toBe("sess-1");
    // Focus moved to the remaining pane; both agents stay alive.
    expect(layout.focusedPaneId).toBe(layout.panes[0].paneId);
    expect(agent1.destroy).not.toHaveBeenCalled();
    expect(agent2.destroy).not.toHaveBeenCalled();
  });

  it("desktopClosePane destroys a message-less agent on the closed pane", async () => {
    const { host, sent } = await readyHost();
    const agent1 = seedActiveSession("sess-1"); // pane-1 keeps a real conversation
    await host.newSessionInNewPane();
    const layout = panePushes(sent).at(-1)!;
    expect(layout.panes).toHaveLength(2);
    const spawned = lastAgent(); // the fresh empty agent bound to pane-2

    await host.handleWebviewMessage({
      command: "desktopClosePane",
      paneId: layout.panes[1].paneId,
    });

    const after = panePushes(sent).at(-1)!;
    expect(after.panes).toHaveLength(1);
    expect(spawned.destroy).toHaveBeenCalledTimes(1);
    expect(agent1.destroy).not.toHaveBeenCalled();
  });

  it("newSessionInNewPane destroys the spawned agent when its pane is closed mid-spawn", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    let resolveInit!: () => void;
    h.initializeGate = new Promise<void>((r) => {
      resolveInit = r;
    });

    const spawnPromise = host.newSessionInNewPane();
    const newPaneId = await vi.waitFor(() => {
      const layout = panePushes(sent).at(-1)!;
      expect(layout.panes).toHaveLength(2);
      return layout.panes[1].paneId;
    });
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(2);
    });
    const spawned = lastAgent();

    // Mid-spawn the user closes the new pane. When initialize finishes, the
    // agent has no pane to bind to — it must be destroyed, not orphaned.
    h.initializeGate = null;
    await host.handleWebviewMessage({
      command: "desktopClosePane",
      paneId: newPaneId,
    });

    resolveInit();
    await spawnPromise;

    expect(spawned.destroy).toHaveBeenCalledTimes(1);
  });

  it("desktopClosePane on the last remaining pane is a no-op", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    const onlyPane = panePushes(sent).at(-1)!.panes[0].paneId;
    const layouts = panePushes(sent).length;

    await host.handleWebviewMessage({
      command: "desktopClosePane",
      paneId: onlyPane,
    });

    expect(panePushes(sent)).toHaveLength(layouts);
    expect(panePushes(sent).at(-1)?.panes).toHaveLength(1);
  });

  it("a pane-bound agent survives any number of later sessions", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    // Pin sess-2 in a second pane (pane-1 keeps sess-1). Settle the restore
    // first: while it is in flight its bindAgentToPane steals focus, which
    // would redirect the newSession loop below into pane-1.
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    await vi.waitFor(() => {
      expect(panePushes(sent).at(-1)?.panes[1].sessionId).toBe("sess-2");
    });
    const paneAgent = lastAgent();
    const firstPane = panePushes(sent).at(-1)!.panes[0];

    // Focus pane-1 so the spawn loop only replaces ITS agent, leaving the
    // sess-2 pane bound.
    await host.handleWebviewMessage({
      command: "desktopFocusPane",
      paneId: firstPane.paneId,
    });
    for (let i = 3; i <= 10; i++) {
      await host.handleWebviewMessage({ command: "newSession" });
      seedActiveSession(`sess-${i}`);
    }

    // No eviction: the sess-2 pane is untouched and its agent stays alive.
    expect(paneAgent.destroy).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      const layout = panePushes(sent).at(-1)!;
      expect(layout.panes).toHaveLength(2);
      expect(layout.panes[1].sessionId).toBe("sess-2");
    });
  });

  it("desktopDeleteSession closes the focused pane showing it instead of resetting to a fresh session", async () => {
    const { host, sent } = await readyHost();
    const agent1 = seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    // The delete resolves the target + bound pane through the registered
    // session, so the restore must have re-keyed the agent first.
    await vi.waitFor(() => {
      expect(panePushes(sent).at(-1)?.panes[1].sessionId).toBe("sess-2");
    });
    const agent2 = lastAgent();
    const spawned = h.agentInstances.length;
    // pane-2 (sess-2) is focused after the drop.

    await host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: "sess-2",
    });

    const layout = panePushes(sent).at(-1)!;
    expect(layout.panes).toHaveLength(1);
    expect(layout.panes[0].sessionId).toBe("sess-1");
    expect(layout.focusedPaneId).toBe(layout.panes[0].paneId);
    expect(agent2.destroy).toHaveBeenCalled();
    expect(agent1.destroy).not.toHaveBeenCalled();
    // The pane closed — no fresh session was spawned to fill it.
    expect(h.agentInstances).toHaveLength(spawned);
  });

  it("desktopDeleteSession closes a non-focused pane showing the deleted session", async () => {
    const { host, sent } = await readyHost();
    const agent1 = seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    await vi.waitFor(() => {
      expect(panePushes(sent).at(-1)?.panes[1].sessionId).toBe("sess-2");
    });
    const agent2 = lastAgent();
    // Focus pane-1 so sess-2 lives in a background pane.
    const firstPane = panePushes(sent).at(-1)!.panes[0];
    await host.handleWebviewMessage({
      command: "desktopFocusPane",
      paneId: firstPane.paneId,
    });

    await host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: "sess-2",
    });

    const layout = panePushes(sent).at(-1)!;
    expect(layout.panes).toHaveLength(1);
    expect(layout.panes[0].sessionId).toBe("sess-1");
    expect(layout.focusedPaneId).toBe(firstPane.paneId);
    expect(agent2.destroy).toHaveBeenCalled();
    expect(agent1.destroy).not.toHaveBeenCalled();
  });

  it("host pushes carry the paneId of the pane they belong to", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    const panes = panePushes(sent).at(-1)!.panes;

    // Send a message scoped to the first pane while the second is focused.
    await host.handleWebviewMessage({
      command: "sendMessage",
      text: "hello",
      paneId: panes[0].paneId,
    });

    // It reached pane-1's agent, not the focused pane's.
    const [firstAgent, secondAgent] = h.agentInstances as Array<
      ReturnType<typeof lastAgent>
    >;
    expect(firstAgent.sendMessage).toHaveBeenCalledWith(
      "hello",
      undefined,
      false,
    );
    expect(secondAgent.sendMessage).not.toHaveBeenCalled();

    // Mirror the real agent: a user message fires onUserMessageAdded, and the
    // resulting appendMessage push is tagged with the owning pane's id.
    firstAgent.callbacks.onUserMessageAdded({
      id: "u-1",
      role: "user",
      blocks: [],
    });
    const append = sent("appendMessage").at(-1);
    expect(append?.paneId).toBe(panes[0].paneId);
  });
});

describe("pane rows (two-row layout)", () => {
  const seedActiveSession = (sessionId: string) =>
    seedConversation(lastAgent(), sessionId);

  const panePushes = (sent: ReturnType<typeof createHost>["sent"]) =>
    sent("desktopPanes").map(
      (m) =>
        m as {
          panes: Array<{
            paneId: string;
            sessionId?: string;
            width?: number;
            row: number;
          }>;
          rowHeights?: number[];
          focusedPaneId: string;
        },
    );

  const lastSystemMessage = (sent: ReturnType<typeof createHost>["sent"]) =>
    sent("appendMessage")
      .map(
        (m) =>
          m.message as {
            role: string;
            blocks: Array<{ type: string; content: string }>;
          },
      )
      // 宿主自己插的提示一律是 assistant 文本行；造数据用的用户消息不能混进来
      // （宿主不保留消息内容，测试里「会话有内容」也只能靠消息事件表达）。
      .filter(
        (msg) => msg.role === "assistant" && msg.blocks?.[0]?.type === "text",
      )
      .at(-1);

  it("webviewReady pushes a single-row layout without rowHeights", async () => {
    const { sent } = await readyHost();
    const layout = panePushes(sent).at(-1)!;
    expect(layout.panes).toHaveLength(1);
    expect(layout.panes[0].row).toBe(0);
    expect(layout.rowHeights).toBeUndefined();
  });

  it("desktopOpenPane with newRow: below splits the layout into two rows", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");

    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
      newRow: "below",
    });

    await vi.waitFor(() => {
      const layout = panePushes(sent).at(-1)!;
      expect(layout.panes.map((p) => [p.sessionId, p.row])).toEqual([
        ["sess-1", 0],
        ["sess-2", 1],
      ]);
      expect(layout.rowHeights).toEqual([0.5, 0.5]);
      expect(layout.focusedPaneId).toBe(layout.panes[1].paneId);
    });
  });

  it("desktopOpenPane with newRow: above pushes existing panes into the bottom row", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");

    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
      newRow: "above",
    });

    await vi.waitFor(() => {
      const layout = panePushes(sent).at(-1)!;
      expect(layout.panes.map((p) => [p.sessionId, p.row])).toEqual([
        ["sess-2", 0],
        ["sess-1", 1],
      ]);
      expect(layout.rowHeights).toEqual([0.5, 0.5]);
    });
  });

  it("desktopOpenPane with newRow refuses the split when the window is too short", async () => {
    const { host, sent } = await readyHost(1280, 500);
    seedActiveSession("sess-1");
    const spawned = h.agentInstances.length;
    const appends = sent("appendMessage").length;

    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
      newRow: "below",
    });

    // No new pane, no agent spawn, and a toast explains the refusal.
    expect(h.agentInstances).toHaveLength(spawned);
    const layout = panePushes(sent).at(-1)!;
    expect(layout.panes).toHaveLength(1);
    expect(layout.rowHeights).toBeUndefined();
    expect(
      shownToasts().some((t) => t.message === "窗口高度不足，无法拆分为两行"),
    ).toBe(true);
    expect(sent("appendMessage")).toHaveLength(appends);
  });

  it("desktopShowHint relays a webview hint to the global toast stack", async () => {
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "desktopShowHint",
      text: "空间不足，无法添加更多分屏",
    });

    expect(
      shownToasts().some((t) => t.message === "空间不足，无法添加更多分屏"),
    ).toBe(true);
    // The hint must never become a chat message.
    expect(sent("appendMessage")).toHaveLength(0);
  });

  it("desktopOpenPane without a target row spills into a fresh second row when the single row is full", async () => {
    // chatArea = 900 - 240 = 660px: one pane fits (660), two would not (330).
    const { host, sent } = await readyHost(900, 800);
    seedActiveSession("sess-1");

    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });

    await vi.waitFor(() => {
      const layout = panePushes(sent).at(-1)!;
      expect(layout.panes.map((p) => [p.sessionId, p.row])).toEqual([
        ["sess-1", 0],
        ["sess-2", 1],
      ]);
      expect(layout.rowHeights).toEqual([0.5, 0.5]);
      expect(layout.focusedPaneId).toBe(layout.panes[1].paneId);
    });
  });

  it("desktopOpenPane without a target row overflows into the other row when the focused row is full", async () => {
    // chatArea = 1200 - 240 = 960px: row 0 with two panes is full (960/3 =
    // 320 < 360), row 1 with one pane still fits a second (960/2 = 480).
    const { host, sent } = await readyHost(1200, 800);
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-3",
      newRow: "below",
    });
    // Layout: row0 [sess-1, sess-2], row1 [sess-3]. Focus the top row.
    const sess1Pane = panePushes(sent)
      .at(-1)!
      .panes.find((p) => p.sessionId === "sess-1")!;
    await host.handleWebviewMessage({
      command: "desktopFocusPane",
      paneId: sess1Pane.paneId,
    });

    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-4",
    });

    await vi.waitFor(() => {
      const layout = panePushes(sent).at(-1)!;
      expect(layout.panes.map((p) => [p.sessionId, p.row])).toEqual([
        ["sess-1", 0],
        ["sess-2", 0],
        ["sess-3", 1],
        ["sess-4", 1],
      ]);
      // Row 0 keeps its ratios; row 1 splits evenly.
      expect(layout.panes[0].width).toBeCloseTo(0.5);
      expect(layout.panes[1].width).toBeCloseTo(0.5);
      expect(layout.panes[2].width).toBeCloseTo(0.5);
      expect(layout.panes[3].width).toBeCloseTo(0.5);
    });
  });

  it("desktopOpenPane without a target row refuses with a hint when the full single row cannot split", async () => {
    const { host, sent } = await readyHost(900, 500);
    seedActiveSession("sess-1");
    const spawned = h.agentInstances.length;
    const appends = sent("appendMessage").length;

    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });

    expect(h.agentInstances).toHaveLength(spawned);
    expect(panePushes(sent).at(-1)!.panes).toHaveLength(1);
    expect(
      shownToasts().some((t) => t.message === "空间不足，无法添加更多分屏"),
    ).toBe(true);
    expect(sent("appendMessage")).toHaveLength(appends);
  });

  it("desktopOpenPane without a target row refuses with a hint when both rows are full", async () => {
    // chatArea = 660px: each row fits exactly one pane.
    const { host, sent } = await readyHost(900, 800);
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
      newRow: "below",
    });
    const sess1Pane = panePushes(sent)
      .at(-1)!
      .panes.find((p) => p.sessionId === "sess-1")!;
    await host.handleWebviewMessage({
      command: "desktopFocusPane",
      paneId: sess1Pane.paneId,
    });
    const spawned = h.agentInstances.length;
    const appends = sent("appendMessage").length;

    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-3",
    });

    expect(h.agentInstances).toHaveLength(spawned);
    expect(panePushes(sent).at(-1)!.panes).toHaveLength(2);
    expect(
      shownToasts().some((t) => t.message === "窗口宽度不足，无法添加更多分屏"),
    ).toBe(true);
    expect(sent("appendMessage")).toHaveLength(appends);
  });

  it("desktopOpenPane with a named target row squeezes into a narrow row like a pane move", async () => {
    // chatArea = 660px: one pane fits, two would be 330px each — below the
    // min width. A drag drop names its target row and is always honored.
    const { host, sent } = await readyHost(900, 800);
    seedActiveSession("sess-1");

    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
      row: 0,
    });

    await vi.waitFor(() => {
      const layout = panePushes(sent).at(-1)!;
      expect(layout.panes.map((p) => [p.sessionId, p.row])).toEqual([
        ["sess-1", 0],
        ["sess-2", 0],
      ]);
    });
    expect(lastSystemMessage(sent)).toBeUndefined();
  });

  it("desktopOpenPane with newRow targets the derived row when two rows already exist", async () => {
    const { host, sent } = await readyHost(1600);
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
      newRow: "below",
    });

    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-3",
      newRow: "above",
    });

    // Rows already exist, so "above" just means row 0 — no second split.
    await vi.waitFor(() => {
      const layout = panePushes(sent).at(-1)!;
      expect(layout.panes.map((p) => [p.sessionId, p.row])).toEqual([
        ["sess-1", 0],
        ["sess-3", 0],
        ["sess-2", 1],
      ]);
      expect(layout.rowHeights).toEqual([0.5, 0.5]);
    });
  });

  it("desktopOpenPane with row inserts the pane into the given row and rebalances only that row", async () => {
    const { host, sent } = await readyHost(1600);
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
      newRow: "below",
    });

    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-3",
      row: 1,
    });

    await vi.waitFor(() => {
      const layout = panePushes(sent).at(-1)!;
      expect(layout.panes.map((p) => [p.sessionId, p.row])).toEqual([
        ["sess-1", 0],
        ["sess-2", 1],
        ["sess-3", 1],
      ]);
      // Row 0 keeps its untouched width; row 1 splits evenly.
      expect(layout.panes[0].width).toBeUndefined();
      expect(layout.panes[1].width).toBeCloseTo(0.5);
      expect(layout.panes[2].width).toBeCloseTo(0.5);
    });
  });

  it("desktopMovePane with newRow moves the pane alone into a fresh row", async () => {
    const { host, sent } = await readyHost(1600);
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    const first = panePushes(sent).at(-1)!.panes[0];

    await host.handleWebviewMessage({
      command: "desktopMovePane",
      paneId: first.paneId,
      newRow: "below",
    });

    // The opened session binds asynchronously (fire-and-forget restore) — wait
    // for the binding push so the layout assertion sees the final row state.
    await vi.waitFor(() => {
      const layout = panePushes(sent).at(-1)!;
      expect(layout.panes.map((p) => [p.sessionId, p.row])).toEqual([
        ["sess-2", 0],
        ["sess-1", 1],
      ]);
    });
    const layout = panePushes(sent).at(-1)!;
    // The remaining top-row pane re-expands to the full row width.
    expect(layout.panes[0].width).toBeCloseTo(1);
    expect(layout.panes[1].width).toBeUndefined();
    expect(layout.rowHeights).toEqual([0.5, 0.5]);
  });

  it("desktopMovePane with newRow is a no-op for a single pane", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    const onlyPane = panePushes(sent).at(-1)!.panes[0];
    const pushes = panePushes(sent).length;

    await host.handleWebviewMessage({
      command: "desktopMovePane",
      paneId: onlyPane.paneId,
      newRow: "below",
    });

    expect(panePushes(sent)).toHaveLength(pushes);
    expect(panePushes(sent).at(-1)!.panes).toHaveLength(1);
  });

  it("desktopMovePane with toRow/toIndex moves the pane across rows and rebalances both rows", async () => {
    const { host, sent } = await readyHost(1600);
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
      newRow: "below",
    });
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-3",
    });
    // Layout: row0 [sess-1], row1 [sess-2, sess-3].
    const sess3Pane = await vi.waitFor(() => {
      const pane = panePushes(sent)
        .at(-1)!
        .panes.find((p) => p.sessionId === "sess-3");
      if (!pane) throw new Error("sess-3 pane not bound yet");
      return pane;
    });

    await host.handleWebviewMessage({
      command: "desktopMovePane",
      paneId: sess3Pane.paneId,
      toRow: 0,
      toIndex: 0,
    });

    await vi.waitFor(() => {
      const layout = panePushes(sent).at(-1)!;
      expect(layout.panes.map((p) => [p.sessionId, p.row])).toEqual([
        ["sess-3", 0],
        ["sess-1", 0],
        ["sess-2", 1],
      ]);
      expect(layout.panes[0].width).toBeCloseTo(0.5);
      expect(layout.panes[1].width).toBeCloseTo(0.5);
      // The abandoned row re-expands to full width.
      expect(layout.panes[2].width).toBeCloseTo(1);
    });
  });

  it("desktopMovePane with toIndex alone reorders within its own row", async () => {
    const { host, sent } = await readyHost(1600);
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-3",
    });
    const sess3Pane = await vi.waitFor(() => {
      const pane = panePushes(sent)
        .at(-1)!
        .panes.find((p) => p.sessionId === "sess-3");
      if (!pane) throw new Error("sess-3 pane not bound yet");
      return pane;
    });

    await host.handleWebviewMessage({
      command: "desktopMovePane",
      paneId: sess3Pane.paneId,
      toIndex: 0,
    });

    await vi.waitFor(() => {
      const layout = panePushes(sent).at(-1)!;
      expect(layout.panes.map((p) => p.sessionId)).toEqual([
        "sess-3",
        "sess-1",
        "sess-2",
      ]);
      expect(layout.panes.every((p) => p.row === 0)).toBe(true);
      expect(layout.rowHeights).toBeUndefined();
    });
  });

  it("desktopResizePanes applies widths only to the addressed row", async () => {
    const { host, sent } = await readyHost(1600);
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
      newRow: "below",
    });
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-3",
    });
    // Layout: row0 [sess-1], row1 [sess-2, sess-3].

    await host.handleWebviewMessage({
      command: "desktopResizePanes",
      widths: [0.3, 0.7],
      row: 1,
    });

    let layout = panePushes(sent).at(-1)!;
    expect(layout.panes[0].width).toBeUndefined(); // row 0 untouched
    expect(layout.panes[1].width).toBeCloseTo(0.3);
    expect(layout.panes[2].width).toBeCloseTo(0.7);

    // A length that doesn't match the row's pane count is ignored.
    await host.handleWebviewMessage({
      command: "desktopResizePanes",
      widths: [0.5, 0.5],
      row: 0,
    });
    layout = panePushes(sent).at(-1)!;
    expect(layout.panes[0].width).toBeUndefined();
  });

  it("desktopResizePaneRows normalizes pixel heights into rowHeights", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
      newRow: "below",
    });

    await host.handleWebviewMessage({
      command: "desktopResizePaneRows",
      heights: [300, 500],
    });

    const layout = panePushes(sent).at(-1)!;
    expect(layout.rowHeights![0]).toBeCloseTo(0.375);
    expect(layout.rowHeights![1]).toBeCloseTo(0.625);
  });

  it("desktopResizePaneRows ignores malformed payloads and single-row layouts", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
      newRow: "below",
    });
    // The pane binds asynchronously — settle it before counting pushes, so a
    // late restore binding push can't be miscounted as an ignored payload.
    await vi.waitFor(() => {
      expect(
        panePushes(sent)
          .at(-1)!
          .panes.some((p) => p.sessionId === "sess-2"),
      ).toBe(true);
    });

    await host.handleWebviewMessage({
      command: "desktopResizePaneRows",
      heights: [300, 500],
    });
    const pushes = panePushes(sent).length;

    await host.handleWebviewMessage({
      command: "desktopResizePaneRows",
      heights: [600],
    });
    await host.handleWebviewMessage({
      command: "desktopResizePaneRows",
      heights: [0, 800],
    });
    await host.handleWebviewMessage({
      command: "desktopResizePaneRows",
      heights: "bogus",
    });

    expect(panePushes(sent)).toHaveLength(pushes);
    expect(panePushes(sent).at(-1)!.rowHeights![0]).toBeCloseTo(0.375);

    // Single-row layout: the command is meaningless and ignored.
    const solo = await readyHost();
    const soloPushes = panePushes(solo.sent).length;
    await solo.host.handleWebviewMessage({
      command: "desktopResizePaneRows",
      heights: [400, 400],
    });
    expect(panePushes(solo.sent)).toHaveLength(soloPushes);
  });

  it("closing the last pane of a row collapses the layout back to one row", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
      newRow: "below",
    });
    const bottomPane = panePushes(sent).at(-1)!.panes[1];

    await host.handleWebviewMessage({
      command: "desktopClosePane",
      paneId: bottomPane.paneId,
    });

    const layout = panePushes(sent).at(-1)!;
    expect(layout.panes).toHaveLength(1);
    expect(layout.panes[0].sessionId).toBe("sess-1");
    expect(layout.panes[0].row).toBe(0);
    expect(layout.rowHeights).toBeUndefined();
  });

  it("closing every top-row pane promotes the bottom row to row 0", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
      newRow: "below",
    });
    await vi.waitFor(() => {
      expect(
        panePushes(sent)
          .at(-1)!
          .panes.some((p) => p.sessionId === "sess-2"),
      ).toBe(true);
    });
    const topPane = panePushes(sent).at(-1)!.panes[0];

    await host.handleWebviewMessage({
      command: "desktopClosePane",
      paneId: topPane.paneId,
    });

    const layout = panePushes(sent).at(-1)!;
    expect(layout.panes).toHaveLength(1);
    expect(layout.panes[0].sessionId).toBe("sess-2");
    expect(layout.panes[0].row).toBe(0);
    expect(layout.rowHeights).toBeUndefined();
  });
});

describe("pane reflow (窗口变窄时分屏让位)", () => {
  const seedActiveSession = (sessionId: string) =>
    seedConversation(lastAgent(), sessionId);

  const panePushes = (sent: ReturnType<typeof createHost>["sent"]) =>
    sent("desktopPanes").map(
      (m) =>
        m as {
          panes: Array<{
            paneId: string;
            sessionId?: string;
            width?: number;
            row: number;
            parked?: boolean;
          }>;
          rowHeights?: number[];
          focusedPaneId: string;
        },
    );

  const lastLayout = (sent: ReturnType<typeof createHost>["sent"]) =>
    panePushes(sent).at(-1)!;

  /** 分屏在一行里的占比：不下发 width 就是等分。 */
  const ratio = (pane: { width?: number }) => pane.width ?? 1;

  /** 顶行两个、底行一个（1280 宽：一行放得下两个分屏）。 */
  async function threePaneHost() {
    const ctx = await readyHost();
    seedActiveSession("sess-1");
    await ctx.host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    await ctx.host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-3",
      newRow: "below",
    });
    await vi.waitFor(() => {
      expect(
        lastLayout(ctx.sent)
          .panes.map((p) => [p.sessionId, p.row])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      ).toEqual([
        ["sess-1", 0],
        ["sess-2", 0],
        ["sess-3", 1],
      ]);
      expect(lastLayout(ctx.sent).rowHeights).toEqual([0.5, 0.5]);
    });
    return ctx;
  }

  it("窗口变窄：放不下的分屏从行尾收起，会话、比例与所在行都留着", async () => {
    const { sent, setContentSize } = await threePaneHost();
    const before = lastLayout(sent).panes;
    const spawned = h.agentInstances.length;

    // 900 − 240 = 660 的聊天区只放得下一列（360）。
    setContentSize(900, 800);

    const layout = lastLayout(sent);
    expect(
      layout.panes.map((p) => [p.sessionId, p.row, p.parked === true]),
    ).toEqual([
      ["sess-1", 0, false],
      ["sess-2", 0, true],
      ["sess-3", 1, false],
    ]);
    // 看得见的分屏按各行可见和归一化铺满整行；收起的保留它收起前的比例。
    expect(ratio(layout.panes[0])).toBeCloseTo(1);
    expect(ratio(layout.panes[1])).toBeCloseTo(ratio(before[1]));
    expect(ratio(layout.panes[2])).toBeCloseTo(1);
    expect(layout.rowHeights).toEqual([0.5, 0.5]);
    // 会话不丢、进程不杀：agent 一个都没少，也没一个被 destroy。
    expect(h.agentInstances).toHaveLength(spawned);
    for (const agent of h.agentInstances) {
      expect(
        (agent as ReturnType<typeof lastAgent>).destroy,
      ).not.toHaveBeenCalled();
    }
  });

  it("窗口再变宽：被收起的分屏原样放回（顺序与比例），并补推一次会话快照", async () => {
    const { sent, setContentSize } = await threePaneHost();
    const before = lastLayout(sent).panes;
    const parkedPaneId = before[1].paneId;
    setContentSize(900, 800);
    expect(lastLayout(sent).panes[1].parked).toBe(true);
    const snapshots = sent("setInitialState").length;

    setContentSize(1280, 800);

    const layout = lastLayout(sent);
    expect(layout.panes.map((p) => [p.sessionId, p.row])).toEqual([
      ["sess-1", 0],
      ["sess-2", 0],
      ["sess-3", 1],
    ]);
    expect(layout.panes.some((p) => p.parked === true)).toBe(false);
    layout.panes.forEach((pane, i) => {
      expect(ratio(pane)).toBeCloseTo(ratio(before[i]));
    });
    expect(layout.rowHeights).toEqual([0.5, 0.5]);
    // 收起期间这份 ChatApp 已经卸载：放回来必须重推一次快照，否则是空会话。
    await vi.waitFor(() => {
      expect(
        sent("setInitialState")
          .slice(snapshots)
          .some((m) => (m as { paneId?: string }).paneId === parkedPaneId),
      ).toBe(true);
    });
  });

  it("焦点所在分屏被收起时，焦点落到仍可见的分屏（左邻优先）", async () => {
    const { host, sent, setContentSize } = await threePaneHost();
    const panes = lastLayout(sent).panes;
    await host.handleWebviewMessage({
      command: "desktopFocusPane",
      paneId: panes[1].paneId,
    });
    expect(lastLayout(sent).focusedPaneId).toBe(panes[1].paneId);

    setContentSize(900, 800);

    expect(lastLayout(sent).panes[1].parked).toBe(true);
    expect(lastLayout(sent).focusedPaneId).toBe(panes[0].paneId);
  });

  it("高度不足两行时底行一并收起，变高后原样恢复", async () => {
    const { host, sent, setContentSize } = await readyHost();
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
      newRow: "below",
    });
    await vi.waitFor(() => {
      expect(lastLayout(sent).rowHeights).toEqual([0.5, 0.5]);
    });

    // 500 / 2 = 250 < 280：两行放不下。
    setContentSize(1280, 500);

    const narrow = lastLayout(sent);
    expect(
      narrow.panes.map((p) => [p.sessionId, p.row, p.parked === true]),
    ).toEqual([
      ["sess-1", 0, false],
      ["sess-2", 1, true],
    ]);
    expect(narrow.rowHeights).toBeUndefined();

    setContentSize(1280, 800);

    const wide = lastLayout(sent);
    expect(
      wide.panes.map((p) => [p.sessionId, p.row, p.parked === true]),
    ).toEqual([
      ["sess-1", 0, false],
      ["sess-2", 1, false],
    ]);
    expect(wide.rowHeights).toEqual([0.5, 0.5]);
  });

  it("关闭可见分屏腾出来的位置先还给被收起的；关掉的那个不会因为变宽回来", async () => {
    const { host, sent, setContentSize } = await readyHost();
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    await vi.waitFor(() => {
      expect(lastLayout(sent).panes).toHaveLength(2);
    });
    const [first, second] = lastLayout(sent).panes;

    setContentSize(900, 800);
    expect(
      lastLayout(sent).panes.find((p) => p.paneId === second.paneId)?.parked,
    ).toBe(true);

    await host.handleWebviewMessage({
      command: "desktopClosePane",
      paneId: first.paneId,
    });

    await vi.waitFor(() => {
      expect(
        lastLayout(sent).panes.map((p) => [p.sessionId, p.parked === true]),
      ).toEqual([["sess-2", false]]);
    });
    expect(ratio(lastLayout(sent).panes[0])).toBeCloseTo(1);

    // 用户关掉的是「从布局里移除」，变宽不会再把它放回来。
    setContentSize(1280, 800);
    expect(lastLayout(sent).panes.map((p) => p.sessionId)).toEqual(["sess-2"]);
  });

  it("有分屏被收起时新增分屏的判断照旧（两行都满就拒绝）", async () => {
    // 1280 − 240 = 1040：每行放得下两个。
    const { host, sent, setContentSize } = await readyHost();
    seedActiveSession("sess-1");
    for (const [sessionId, newRow] of [
      ["sess-2", undefined],
      ["sess-3", "below"],
      ["sess-4", undefined],
    ] as const) {
      await host.handleWebviewMessage({
        command: "desktopOpenPane",
        workdir: "/work/a",
        sessionId,
        newRow,
      });
    }
    await vi.waitFor(() => {
      expect(lastLayout(sent).panes).toHaveLength(4);
    });
    const spawned = h.agentInstances.length;

    // 700 − 240 = 460：一行只放得下一个 ⇒ 每行各收起一个。
    setContentSize(700, 800);
    expect(
      lastLayout(sent).panes.filter((p) => p.parked === true),
    ).toHaveLength(2);

    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-5",
    });

    // 被收起的那些不占位置，但一行的可见容量也确实已经满了 —— 判断语义没变。
    expect(h.agentInstances).toHaveLength(spawned);
    expect(lastLayout(sent).panes).toHaveLength(4);
    expect(
      shownToasts().some((t) => t.message === "窗口宽度不足，无法添加更多分屏"),
    ).toBe(true);
  });

  it("侧栏点一条被收起分屏里的会话：落到看得见的分屏里，不重复显示", async () => {
    const { host, sent, setContentSize } = await readyHost();
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    await vi.waitFor(() => {
      expect(lastLayout(sent).panes).toHaveLength(2);
    });
    const [first, second] = lastLayout(sent).panes;
    setContentSize(900, 800);
    expect(
      lastLayout(sent).panes.find((p) => p.paneId === second.paneId)?.parked,
    ).toBe(true);
    await host.handleWebviewMessage({
      command: "desktopFocusPane",
      paneId: first.paneId,
    });

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-2",
    });

    await vi.waitFor(() => {
      const layout = lastLayout(sent);
      // 会话搬到焦点所在的可见分屏；被收起的那个不再绑着它（一条会话一个分屏）。
      const focused = layout.panes.find(
        (p) => p.paneId === layout.focusedPaneId,
      );
      expect(focused?.sessionId).toBe("sess-2");
      expect(
        layout.panes.find((p) => p.paneId === second.paneId)?.sessionId,
      ).toBeUndefined();
      expect(layout.panes).toHaveLength(2);
    });
  });

  it("预览面板把聊天区挤窄时同样让位，关掉预览后放回", async () => {
    const { host, sent } = await threePaneHost();

    // 1280 − 240 − 400 = 640：一列。
    await host.handleWebviewMessage({
      command: "desktopPreviewState",
      width: 400,
    });
    expect(
      lastLayout(sent).panes.map((p) => [p.sessionId, p.parked === true]),
    ).toEqual([
      ["sess-1", false],
      ["sess-2", true],
      ["sess-3", false],
    ]);

    await host.handleWebviewMessage({
      command: "desktopPreviewState",
      width: 0,
    });
    expect(
      lastLayout(sent).panes.map((p) => [p.sessionId, p.parked === true]),
    ).toEqual([
      ["sess-1", false],
      ["sess-2", false],
      ["sess-3", false],
    ]);
  });
});

describe("newSessionInNewPane (new session side-by-side)", () => {
  const seedActiveSession = (sessionId: string) =>
    seedConversation(lastAgent(), sessionId);

  const panePushes = (sent: ReturnType<typeof createHost>["sent"]) =>
    sent("desktopPanes").map(
      (m) =>
        m as {
          panes: Array<{
            paneId: string;
            sessionId?: string;
            width?: number;
            row: number;
          }>;
          rowHeights?: number[];
          focusedPaneId: string;
        },
    );

  it("opens a fresh session in a new pane next to the current one", async () => {
    const { host, sent } = await readyHost();
    const original = seedActiveSession("sess-1");
    const spawned = h.agentInstances.length;

    await host.newSessionInNewPane();

    const layout = panePushes(sent).at(-1)!;
    expect(layout.panes).toHaveLength(2);
    expect(layout.panes[0].sessionId).toBe("sess-1");
    expect(layout.panes[1].sessionId).not.toBe("sess-1"); // fresh session, its own id
    expect(layout.panes.map((p) => p.row)).toEqual([0, 0]);
    expect(layout.focusedPaneId).toBe(layout.panes[1].paneId);
    // The original pane keeps its agent; the new pane gets a fresh empty one.
    expect(h.agentInstances).toHaveLength(spawned + 1);
    expect(lastAgent()).not.toBe(original);
    expect(lastAgent().currentWorkdir).toBe("/work/a");
    // 新分屏拿到的是一个空会话（CLI 那边整份列表就是空的）。
    expect(await lastAgent().getMessages()).toEqual([]);
  });

  it("focuses the sole empty pane instead of adding another one", async () => {
    const { host, sent } = await readyHost();
    const spawned = h.agentInstances.length;
    const focusBefore = sent("focusInput").length;

    await host.newSessionInNewPane();

    expect(h.agentInstances).toHaveLength(spawned);
    expect(panePushes(sent).at(-1)!.panes).toHaveLength(1);
    const focus = sent("focusInput");
    expect(focus).toHaveLength(focusBefore + 1);
    expect((focus.at(-1) as { paneId?: string }).paneId).toBe("pane-1");
  });

  it("opens a blank pane without spawning when no recent workdirs exist (scenario 10)", async () => {
    const { host, store, sent } = await readyHost();
    seedActiveSession("sess-1");
    store.removeRecentWorkdir({ host: "local", path: "/work/a" });
    const spawned = h.agentInstances.length;

    await host.newSessionInNewPane();

    const layout = panePushes(sent).at(-1)!;
    expect(layout.panes).toHaveLength(2);
    expect(layout.panes[0].sessionId).toBe("sess-1");
    // The new pane is blank: no session, no agent — workdir to be picked later.
    expect(layout.panes[1].sessionId).toBeUndefined();
    expect(layout.focusedPaneId).toBe(layout.panes[1].paneId);
    expect(h.agentInstances).toHaveLength(spawned);
    expect(sent("setInitialState").at(-1)?.session).toBeUndefined();
  });

  it("focuses the sole empty pane even when no recent workdirs exist (scenario 10)", async () => {
    const { host, store, sent } = await readyHost();
    store.removeRecentWorkdir({ host: "local", path: "/work/a" });
    const spawned = h.agentInstances.length;
    const focusBefore = sent("focusInput").length;

    await host.newSessionInNewPane();

    // The empty-pane lookup runs before the empty-recents early return, so the
    // entry still lands on the blank pane instead of silently dead-ending.
    expect(h.agentInstances).toHaveLength(spawned);
    expect(panePushes(sent).at(-1)!.panes).toHaveLength(1);
    const focus = sent("focusInput");
    expect(focus).toHaveLength(focusBefore + 1);
    expect((focus.at(-1) as { paneId?: string }).paneId).toBe("pane-1");
  });

  it("reuses an empty non-focused pane instead of opening a third", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    // First call: pane-1 is busy, so a fresh empty pane-2 appears (focused).
    await host.newSessionInNewPane();
    const pane1 = panePushes(sent).at(-1)!.panes[0];
    const pane2 = panePushes(sent).at(-1)!.panes[1];
    await host.handleWebviewMessage({
      command: "desktopFocusPane",
      paneId: pane1.paneId,
    });
    const spawned = h.agentInstances.length;

    await host.newSessionInNewPane();

    expect(h.agentInstances).toHaveLength(spawned);
    const layout = panePushes(sent).at(-1)!;
    expect(layout.panes).toHaveLength(2);
    expect(layout.focusedPaneId).toBe(pane2.paneId);
    expect((sent("focusInput").at(-1) as { paneId?: string }).paneId).toBe(
      pane2.paneId,
    );
  });

  it("overflows into a second row when the single row is full", async () => {
    // chatArea = 900 - 240 = 660px: one pane fits, two would not.
    const { host, sent } = await readyHost(900, 800);
    seedActiveSession("sess-1");

    await host.newSessionInNewPane();

    const layout = panePushes(sent).at(-1)!;
    expect(layout.panes).toHaveLength(2);
    expect(layout.panes.map((p) => p.row)).toEqual([0, 1]);
    expect(layout.rowHeights).toEqual([0.5, 0.5]);
    expect(layout.focusedPaneId).toBe(layout.panes[1].paneId);
    expect(await lastAgent().getMessages()).toEqual([]);
  });

  it("refuses with a hint when the full single row cannot split", async () => {
    const { host, sent } = await readyHost(900, 500);
    seedActiveSession("sess-1");
    const spawned = h.agentInstances.length;
    const appends = sent("appendMessage").length;

    await host.newSessionInNewPane();

    expect(h.agentInstances).toHaveLength(spawned);
    expect(panePushes(sent).at(-1)!.panes).toHaveLength(1);
    expect(
      shownToasts().some((t) => t.message === "空间不足，无法添加更多分屏"),
    ).toBe(true);
    expect(sent("appendMessage")).toHaveLength(appends);
  });

  it("still opens a new pane while the current one is streaming", async () => {
    const { host, sent } = await readyHost();
    const agent = seedActiveSession("sess-1");
    agent.isStreaming = true;

    await host.newSessionInNewPane();

    const layout = panePushes(sent).at(-1)!;
    expect(layout.panes).toHaveLength(2);
    expect(agent.isStreaming).toBe(true); // untouched, keeps generating in the background
  });

  it("exposes the same flow through newSessionInNewPane() for the menu accelerator", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");

    await host.newSessionInNewPane();

    const layout = panePushes(sent).at(-1)!;
    expect(layout.panes).toHaveLength(2);
    expect(layout.focusedPaneId).toBe(layout.panes[1].paneId);
  });
});

describe("input focus on conversation switch", () => {
  const seedActiveSession = (sessionId: string) =>
    seedConversation(lastAgent(), sessionId);

  const panePushes = (sent: ReturnType<typeof createHost>["sent"]) =>
    sent("desktopPanes").map(
      (m) =>
        m as {
          panes: Array<{ paneId: string; sessionId?: string }>;
          focusedPaneId: string;
        },
    );

  it("desktopSelectSession on a live session focuses the input", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({ command: "newSession" });
    seedActiveSession("sess-2");
    const paneId = panePushes(sent).at(-1)!.focusedPaneId;
    const before = sent("focusInput").length;

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-1",
    });

    const focus = sent("focusInput");
    expect(focus.length).toBeGreaterThan(before);
    expect(focus.at(-1)).toMatchObject({ paneId });
  });

  it("desktopSelectSession on a historical session focuses the input after restore", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    const paneId = panePushes(sent).at(-1)!.focusedPaneId;
    const before = sent("focusInput").length;

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "hist-1",
    });

    await vi.waitFor(() => {
      expect(lastAgent().restoreSession).toHaveBeenCalledWith("hist-1");
      const focus = sent("focusInput");
      expect(focus.length).toBeGreaterThan(before);
      expect(focus.at(-1)).toMatchObject({ paneId });
    });
  });

  it("activateAdjacentSession (switch shortcut) focuses the input", async () => {
    const { host, sent, store } = createHost();
    store.addRecentWorkdir({ host: "local", path: "/work/a" });
    h.existingPaths.add("/work/a");
    store.upsertSession({
      sessionId: "s1",
      title: "Session s1",
      workdir: "/work/a",
      cwd: "/work/a",
      host: "local",
      createdAt: 1000,
      lastActiveAt: 1000,
    });
    store.upsertSession({
      sessionId: "s2",
      title: "Session s2",
      workdir: "/work/a",
      cwd: "/work/a",
      host: "local",
      createdAt: 2000,
      lastActiveAt: 2000,
    });
    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({ command: "webviewReady" });
    const before = sent("focusInput").length;

    await host.activateAdjacentSession(1);

    await vi.waitFor(() => {
      const focus = sent("focusInput");
      expect(focus.length).toBeGreaterThan(before);
      expect(focus.at(-1)).toMatchObject({
        paneId: panePushes(sent).at(-1)!.focusedPaneId,
      });
    });
  });

  it("selecting a session already visible in another pane focuses that pane input", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    // Settle the restore — its activation would otherwise re-focus pane-2
    // after the select below focuses pane-1.
    await vi.waitFor(() => {
      expect(panePushes(sent).at(-1)?.panes[1].sessionId).toBe("sess-2");
    });
    // pane-2 (sess-2) is focused; sess-1 stays visible in pane-1.
    const firstPane = panePushes(sent).at(-1)!.panes[0];

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-1",
    });

    expect(panePushes(sent).at(-1)?.focusedPaneId).toBe(firstPane.paneId);
    expect(sent("focusInput").at(-1)).toMatchObject({
      paneId: firstPane.paneId,
    });
  });

  it("desktopOpenPane on an already-visible session focuses that pane input", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    await vi.waitFor(() => {
      expect(panePushes(sent).at(-1)?.panes[1].sessionId).toBe("sess-2");
    });
    const firstPane = panePushes(sent).at(-1)!.panes[0];

    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-1",
    });

    expect(sent("focusInput").at(-1)).toMatchObject({
      paneId: firstPane.paneId,
    });
  });

  it("desktopClosePane on the focused pane focuses the neighbor input", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    const [firstPane, secondPane] = panePushes(sent).at(-1)!.panes;

    await host.handleWebviewMessage({
      command: "desktopClosePane",
      paneId: secondPane.paneId,
    });

    expect(panePushes(sent).at(-1)?.focusedPaneId).toBe(firstPane.paneId);
    expect(sent("focusInput").at(-1)).toMatchObject({
      paneId: firstPane.paneId,
    });
  });

  it("desktopFocusPane (pane mousedown) does not steal input focus", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    // The restore's activation ends with a focusInput — settle it first so the
    // baseline count below is stable.
    await vi.waitFor(() => {
      expect(panePushes(sent).at(-1)?.panes[1].sessionId).toBe("sess-2");
    });
    const firstPane = panePushes(sent).at(-1)!.panes[0];
    const before = sent("focusInput").length;

    // A click anywhere in an unfocused pane (e.g. selecting message text)
    // refocuses the pane but must not yank the caret into the input.
    await host.handleWebviewMessage({
      command: "desktopFocusPane",
      paneId: firstPane.paneId,
    });

    expect(sent("focusInput")).toHaveLength(before);
  });
});

// ---------------------------------------------------------------------------
// per-session input drafts (desktop-sessions.md 会话管理 scenario 11/12)
// ---------------------------------------------------------------------------

describe("input drafts per session (desktop-sessions.md scenario 11/12)", () => {
  const seedActiveSession = (sessionId: string) =>
    seedConversation(lastAgent(), sessionId);

  const makeEntry = (
    sessionId: string,
    workdir: string,
    overrides: Record<string, unknown> = {},
  ) => ({
    sessionId,
    title: `Session ${sessionId}`,
    workdir,
    cwd: workdir,
    host: "local",
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    ...overrides,
  });

  const panePushes = (sent: ReturnType<typeof createHost>["sent"]) =>
    sent("desktopPanes").map(
      (m) =>
        m as {
          panes: Array<{ paneId: string; sessionId?: string }>;
          focusedPaneId: string;
        },
    );

  const lastState = (sent: ReturnType<typeof createHost>["sent"]) =>
    sent("setInitialState").at(-1) as Record<string, unknown> | undefined;

  // The optimistic overlay push (isRestoring: true) and the post-restore push
  // both carry the target session — only the latter has the restore settled.
  const waitForSettledSession = async (
    sent: ReturnType<typeof createHost>["sent"],
    sessionId: string,
  ) => {
    await vi.waitFor(() => {
      const state = lastState(sent);
      expect(state?.session).toMatchObject({ id: sessionId });
      expect(state?.isRestoring).toBeFalsy();
    });
  };

  it("typing in A, switching to B shows B empty, switching back restores the text (scenario 11)", async () => {
    const { host, store, sent } = await readyHost();
    seedActiveSession("sess-A");
    await host.handleWebviewMessage({
      command: "updateInputContent",
      sessionId: "sess-A",
      content: "1",
    });

    // Switch to a historical B — its own (empty) draft shows, not A's text.
    store.upsertSession(makeEntry("sess-B", "/work/a"));
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-B",
    });
    await waitForSettledSession(sent, "sess-B");
    expect(lastState(sent)?.inputContent).toBe("");

    // Switch back — the unsent '1' comes back with the conversation.
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-A",
    });
    await waitForSettledSession(sent, "sess-A");
    expect(lastState(sent)?.inputContent).toBe("1");
  });

  it("a debounced save tagged with the old session lands after the switch without polluting the new session (scenario 12)", async () => {
    const { host, store, sent } = await readyHost();
    seedActiveSession("sess-A");
    await host.handleWebviewMessage({
      command: "updateInputContent",
      sessionId: "sess-A",
      content: "1",
    });

    store.upsertSession(makeEntry("sess-B", "/work/a"));
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-B",
    });
    await waitForSettledSession(sent, "sess-B");

    // Type '2' in B, then A's pending debounce fires — it is still tagged with
    // sess-A, so it must not clobber B's draft.
    await host.handleWebviewMessage({
      command: "updateInputContent",
      sessionId: "sess-B",
      content: "2",
    });
    await host.handleWebviewMessage({
      command: "updateInputContent",
      sessionId: "sess-A",
      content: "1",
    });

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-A",
    });
    await waitForSettledSession(sent, "sess-A");
    expect(lastState(sent)?.inputContent).toBe("1");

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-B",
    });
    await waitForSettledSession(sent, "sess-B");
    expect(lastState(sent)?.inputContent).toBe("2");
  });

  it("an untagged update falls back to the pane-current session", async () => {
    const { host, store, sent } = await readyHost();
    seedActiveSession("sess-A");
    // Session-less hosts (VSCE-style) omit the tag — lands on the current pane session.
    await host.handleWebviewMessage({
      command: "updateInputContent",
      content: "legacy draft",
    });

    store.upsertSession(makeEntry("sess-B", "/work/a"));
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-B",
    });
    await waitForSettledSession(sent, "sess-B");
    expect(lastState(sent)?.inputContent).toBe("");

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-A",
    });
    await waitForSettledSession(sent, "sess-A");
    expect(lastState(sent)?.inputContent).toBe("legacy draft");
  });

  it("rewindToMessage stores the rewound draft under the session", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-A");

    await host.handleWebviewMessage({
      command: "rewindToMessage",
      messageId: "u1",
    });

    await vi.waitFor(() => {
      expect(lastAgent().rewindToMessage).toHaveBeenCalledWith("u1");
      expect(lastState(sent)?.inputContent).toBe("rewound draft");
    });
  });

  it("rewindToMessage with a requestId replies and then re-pulls the list", async () => {
    const { host, sent } = await readyHost();
    const agent = seedActiveSession("sess-A");
    // Compaction can leave the same id twice; the CLI cuts at the LAST
    // occurrence of the anchor.
    agent.daemonMessages = [
      { id: "u1" },
      { id: "a1" },
      { id: "u2" },
      { id: "u3" },
      { id: "u2" },
      { id: "a3" },
    ];
    // The rewind is the CLI's own truncation — mirror it daemon-side, so the
    // snapshot below can only show the cut list by having gone and asked.
    agent.rewindToMessage.mockImplementationOnce(async () => {
      agent.daemonMessages = [
        { id: "u1" },
        { id: "a1" },
        { id: "u2" },
        { id: "u3" },
      ];
      return { inputContent: "rewound draft" };
    });
    agent.getMessages.mockClear();

    await host.handleWebviewMessage({
      command: "rewindToMessage",
      messageId: "u2",
      requestId: "rewind-1",
    });

    await vi.waitFor(() => {
      expect(lastAgent().rewindToMessage).toHaveBeenCalledWith("u2");
      expect(lastState(sent)?.inputContent).toBe("rewound draft");
    });

    // The reply carries the attribution key and the outcome — never a list.
    const reply = lastMessage(sent("rewindResult"));
    expect(reply).toMatchObject({
      requestId: "rewind-1",
      messageId: "u2",
      ok: true,
    });
    // 别只看类型里没这个字段 —— 直接查实际报文里有没有这个键。
    expect(reply).not.toHaveProperty("messages");
    // The snapshot that follows carries the post-rewind list, pulled fresh from
    // the CLI (spec 场景 5: 宿主不自己截, 交给回执 + 重拉).
    await vi.waitFor(() => {
      expect(lastState(sent)?.messages).toHaveLength(4);
    });
    expect(agent.getMessages).toHaveBeenCalled();
    expect(
      (lastState(sent)!.messages as Array<{ id: string }>).map((m) => m.id),
    ).toEqual(["u1", "a1", "u2", "u3"]);
    expect(lastState(sent)).not.toMatchObject({ keepMessages: true });
  });

  it("rewindResult reports failure when the rewind throws", async () => {
    const { host, sent } = await readyHost();
    const agent = seedActiveSession("sess-A");
    agent.rewindToMessage.mockRejectedValueOnce(new Error("disk full"));

    await host.handleWebviewMessage({
      command: "rewindToMessage",
      messageId: "u1",
      requestId: "rewind-2",
    });

    await vi.waitFor(() => {
      const reply = lastMessage(sent("rewindResult"));
      expect(reply).toMatchObject({
        requestId: "rewind-2",
        messageId: "u1",
        ok: false,
      });
      expect(typeof reply.error).toBe("string");
    });
  });

  it("closing a pane keeps the session draft — reopening the session elsewhere restores it", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-A");
    await host.handleWebviewMessage({
      command: "updateInputContent",
      sessionId: "sess-A",
      content: "1",
    });

    // A second pane with its own fresh session and draft.
    await host.newSessionInNewPane();
    await vi.waitFor(() => {
      expect(panePushes(sent).at(-1)?.panes).toHaveLength(2);
      expect(panePushes(sent).at(-1)?.panes[1].sessionId).toBeDefined();
    });
    const [, pane2] = panePushes(sent).at(-1)!.panes;
    const sess2 = pane2.sessionId!;
    await host.handleWebviewMessage({
      command: "updateInputContent",
      paneId: pane2.paneId,
      sessionId: sess2,
      content: "2",
    });

    // Close pane-2 — only a pane-scoped `new:` draft would die with it.
    await host.handleWebviewMessage({
      command: "desktopClosePane",
      paneId: pane2.paneId,
    });

    // Reopen the closed pane's session: its draft survived the close.
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: sess2,
    });
    await waitForSettledSession(sent, sess2);
    expect(lastState(sent)?.inputContent).toBe("2");
  });

  it("an unbound pane draft stays pane-scoped and never leaks into the session that binds later", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-A");
    const before = h.agentInstances.length;

    // Park the spawn so the new pane exists in the unbound welcome state.
    let resolveInit!: () => void;
    h.initializeGate = new Promise<void>((r) => {
      resolveInit = r;
    });
    const openPromise = host.newSessionInNewPane();
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(before + 1);
    });
    const newPane = panePushes(sent).at(-1)!.panes[1];

    // Untagged draft typed while the pane has no session yet → pane-scoped key.
    await host.handleWebviewMessage({
      command: "updateInputContent",
      paneId: newPane.paneId,
      content: "fresh pane draft",
    });

    resolveInit();
    await openPromise;

    // The session that binds later starts clean — the pane-scoped text is not inherited.
    await vi.waitFor(() => {
      expect(panePushes(sent).at(-1)?.panes[1].sessionId).toBeDefined();
    });
    const states = sent("setInitialState").filter(
      (s) => s?.paneId === newPane.paneId,
    );
    expect(states.at(-1)?.session).toBeDefined();
    expect(states.at(-1)?.inputContent).toBe("");
  });
});

// ---------------------------------------------------------------------------
// native menu actions (spec: desktop-split-view-multi-chat §原生菜单)
// ---------------------------------------------------------------------------

describe("native menu actions", () => {
  const seedActiveSession = (sessionId: string) =>
    seedConversation(lastAgent(), sessionId);

  const panePushes = (sent: ReturnType<typeof createHost>["sent"]) =>
    sent("desktopPanes").map(
      (m) =>
        m as {
          panes: Array<{ paneId: string; sessionId?: string }>;
          focusedPaneId: string;
        },
    );

  it("newSessionInFocusedPane resets the focused pane to a new session", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    const agentsBefore = h.agentInstances.length;

    await host.newSessionInFocusedPane();

    expect(h.agentInstances.length).toBe(agentsBefore + 1);
    const layout = panePushes(sent).at(-1)!;
    expect(layout.panes).toHaveLength(1);
    expect(layout.panes[0].sessionId).not.toBe("sess-1");
  });

  it("newSessionInFocusedPane spawns a new session even while the active agent streams", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    const streaming = lastAgent();
    streaming.isStreaming = true;
    const agentsBefore = h.agentInstances.length;

    await host.newSessionInFocusedPane();

    expect(h.agentInstances.length).toBe(agentsBefore + 1);
    expect(streaming.destroy).not.toHaveBeenCalled();
    const layout = panePushes(sent).at(-1)!;
    expect(layout.panes).toHaveLength(1);
    expect(layout.panes[0].sessionId).not.toBe("sess-1");
  });

  it("closeFocusedPane closes the focused pane and keeps its agent alive", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    const left = lastAgent();
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    expect(panePushes(sent).at(-1)!.panes).toHaveLength(2);
    // Settle the restore before closing: an in-flight restore is discarded on
    // close, while a pane-bound agent survives (asserted below).
    await vi.waitFor(() => {
      expect(panePushes(sent).at(-1)?.panes[1].sessionId).toBe("sess-2");
    });
    const right = lastAgent();

    await host.closeFocusedPane();

    const layout = panePushes(sent).at(-1)!;
    expect(layout.panes).toHaveLength(1);
    expect(layout.panes[0].sessionId).toBe("sess-1");
    expect(left.destroy).not.toHaveBeenCalled();
    expect(right.destroy).not.toHaveBeenCalled();
  });

  it("closeFocusedPane on the sole pane with a session resets it to a new session", async () => {
    const { host, sent } = await readyHost();
    seedActiveSession("sess-1");
    const old = lastAgent();
    const agentsBefore = h.agentInstances.length;

    await host.closeFocusedPane();

    expect(h.agentInstances.length).toBe(agentsBefore + 1);
    expect(old.destroy).not.toHaveBeenCalled();
    const layout = panePushes(sent).at(-1)!;
    expect(layout.panes).toHaveLength(1);
    expect(layout.panes[0].sessionId).not.toBe("sess-1");
  });

  it("closeFocusedPane on the sole pane with an empty new session is a no-op", async () => {
    const { host, sent } = await readyHost();
    const agentsBefore = h.agentInstances.length;
    const pushesBefore = panePushes(sent).length;

    await host.closeFocusedPane();

    expect(h.agentInstances.length).toBe(agentsBefore);
    expect(panePushes(sent).length).toBe(pushesBefore);
  });

  it("onMenuStateChange fires on pushPanes with enabled states, not on stream toggles", async () => {
    const { host } = await readyHost();
    const fn = vi.fn();
    host.onMenuStateChange = fn;

    // Stream toggles don't change menu enablement — 新对话 stays available
    // while streaming, same as the sidebar button.
    const agent = lastAgent();
    agent.isStreaming = true;
    agent.callbacks.onLoadingChange(true);
    agent.isStreaming = false;
    agent.callbacks.onLoadingChange(false);
    expect(fn).not.toHaveBeenCalled();

    seedActiveSession("sess-1");
    expect(fn).toHaveBeenLastCalledWith({
      canNewSession: true,
      canClosePane: true,
    });

    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    expect(fn).toHaveBeenLastCalledWith({
      canNewSession: true,
      canClosePane: true,
    });
  });
});

// ---------------------------------------------------------------------------
// SSH remote hosts (spec: desktop-remote.md 「SSH 远程主机」)
// ---------------------------------------------------------------------------

const sshConfigPath = () => path.join(os.homedir(), ".ssh", "config");
const seedSshConfig = (content: string) =>
  h.files.set(sshConfigPath(), content);

/** Give an agent content + fire its sessionId so it registers in the index. */
function registerAgentInIndex(agent: ReturnType<typeof lastAgent>) {
  seedConversation(agent, agent.sessionId as string, "hi");
}

/** Flatten the sidebar session tree into a sessionId → running-marker lookup. */
/**
 * 最后一条消息。`sent()` 返回数组，`.at(-1)` 恒带 `| undefined`；而这里每处断言
 * 的前提就是「宿主确实发过这条消息」——先显式要求非空，缺了它属于被测行为没发生，
 * 不该让后面的字段断言在 undefined 上静默通过。
 */
function lastMessage<M>(messages: M[]): M {
  expect(messages.length).toBeGreaterThan(0);
  return messages[messages.length - 1];
}

/** `openFile` 最后推的那份文件视图（字段按共享契约，不再逐处手写形状）。 */
function lastFileView(
  messages: Array<
    Extract<HostToWebviewMessage, { command: "desktopFileContent" }>
  >,
) {
  return lastMessage(messages).fileView;
}

function treeSessions(
  tree:
    | Extract<HostToWebviewMessage, { command: "desktopSessionTree" }>
    | undefined,
) {
  return (tree?.groups ?? []).flatMap((g) => g.sessions);
}

describe("SSH remote hosts", () => {
  /**
   * A negative assertion ("it never dials again") is only worth something if
   * the window outlasts the tick the loop *would* have scheduled. Every delay
   * in the reconnect sequence is scaled by `reconnectTimeScale`, so derive the
   * window from the constant that produces that tick. A fixed 300ms stops
   * covering it the day a constant grows — the test then stays green without
   * observing anything.
   */
  const sleepForTick = (ms: number) =>
    new Promise((resolve) =>
      setTimeout(resolve, ms * DesktopHost.reconnectTimeScale + 100),
    );

  it("desktopSelectHost with an unknown host is rejected with a toast", async () => {
    const { host, sent } = await readyHost();
    const statesBefore = sent("desktopWorkdirState").length;

    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "unknown",
    });

    expect(
      shownToasts().some((t) => t.message.includes("未知主机：unknown")),
    ).toBe(true);
    // A picker refusal must not insert a message that hides the selectors.
    expect(sent("appendMessage")).toHaveLength(0);
    // No workdir state re-send — the picker stays put.
    expect(sent("desktopWorkdirState").length).toBe(statesBefore);
    expect(vi.mocked(connectRemoteDaemon)).not.toHaveBeenCalled();
  });

  it("desktopSelectHost surfaces an eager-connect failure as a toast, not a chat message", async () => {
    seedSshConfig("Host prod\n");
    vi.mocked(connectRemoteDaemon).mockRejectedValueOnce(
      new Error("tunnel down"),
    );
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });

    await vi.waitFor(() => {
      expect(
        shownToasts().some((t) => t.message.includes("连接主机 prod 失败")),
      ).toBe(true);
    });
    expect(sent("appendMessage")).toHaveLength(0);
  });

  it("desktopSelectHost switches the picker to a host from ~/.ssh/config and shows its recents", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, store, sent } = createHost();
    store.addRecentWorkdir({ host: "prod", path: "/remote/repo" });

    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });

    // The host's client is established eagerly so auth failures surface early.
    await vi.waitFor(() => {
      expect(vi.mocked(connectRemoteDaemon)).toHaveBeenCalledWith(
        "prod",
        expect.any(String),
      );
    });
    const state = sent("desktopWorkdirState").at(-1);
    expect(state).toMatchObject({
      command: "desktopWorkdirState",
      host: "prod",
      hosts: ["prod"],
      recentWorkdirs: ["/remote/repo"],
    });
  });

  it("desktopSelectHost re-pushes the machine's own recent workdirs after the local cache", async () => {
    // spec core/recent-workdirs.md：本地缓存（configStore，按 host 分组）先发——
    // 它同步可得，也是旧版机器唯一的来源；机器那份读到后补推一次，桌面端与远控
    // Web 页从此共用同一份列表。
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    h.machineRecentWorkdirs = ["/machine/alpha", "/machine/beta"];
    const { host, store, sent } = createHost();
    store.addRecentWorkdir({ host: "prod", path: "/remote/repo" });

    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });

    await vi.waitFor(() => {
      expect(sent("desktopWorkdirState").at(-1)?.recentWorkdirs).toEqual([
        "/machine/alpha",
        "/machine/beta",
      ]);
    });
    // 先发的那一份仍是本地缓存，不是被机器列表提前顶替。
    expect(sent("desktopWorkdirState")[0]?.recentWorkdirs).toEqual([
      "/remote/repo",
    ]);
  });

  it("desktopSelectHost keeps the local cache when the machine has no getRecentWorkdirs", async () => {
    // 旧版电脑：方法不存在，宿主拿到的是 `{}`。此时**不能**把列表清空——本地缓存
    // 那份是唯一的回退。
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, store, sent } = createHost();
    store.addRecentWorkdir({ host: "prod", path: "/remote/repo" });

    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });

    await vi.waitFor(() => {
      expect(
        h.clientRequests.some((r) => r.method === "getRecentWorkdirs"),
      ).toBe(true);
    });
    expect(
      sent("desktopWorkdirState").every(
        (state) =>
          JSON.stringify(state.recentWorkdirs) ===
          JSON.stringify(["/remote/repo"]),
      ),
    ).toBe(true);
  });

  it("writing a picked workdir records it on the machine that owns it", async () => {
    // 谁让用户选目录谁写（spec core/recent-workdirs.md）：远控 Web 页在 shim 里
    // 写，桌面端在这里写——两边落到同一台机器的同一份文件。
    await readyHost(); // 选 /work/a（本地）

    await vi.waitFor(() => {
      expect(h.clientRequests).toContainEqual({
        method: "rememberRecentWorkdir",
        params: { workdir: "/work/a" },
      });
    });
  });

  it("desktopSelectHost clears the stale workdir so the picker defaults to the new host's first recent", async () => {
    // After 新对话 on 本地 the webview's state.workdir holds /work/a. Switching
    // host must not leave that stale local path selected — the picker has to
    // fall back to the new host's first recent directory instead (spec
    // scenario 23). Regression: effectiveWorkdir = state.workdir ?? recents[0]
    // resolved to the old host's directory.
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, store, sent } = await readyHost(); // activates local /work/a
    store.addRecentWorkdir({ host: "prod", path: "/remote/repo" });

    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });

    // The host no longer reports the local path as the current workdir, so the
    // webview falls back to prod's recents[0].
    expect(sent("desktopWorkdirState").at(-1)).toMatchObject({
      host: "prod",
      workdir: undefined,
      recentWorkdirs: ["/remote/repo"],
    });
    // ...and it explicitly clears the webview's stale state.workdir for this
    // pane; otherwise the `state.workdir ?? recents[0]` fallback keeps /work/a.
    const clear = sent("updateWorkdir").at(-1);
    expect(clear).toMatchObject({ workdir: undefined });
    expect(clear?.paneId).toBe("pane-1");
  });

  it("desktopSelectHost opens a session on the new host's default directory", async () => {
    // 新对话切到远程主机后，分屏不能停在「显示了远端目录、却没有会话」的半残状态：
    // 斜杠命令弹层要过 agent 取命令（没有会话 → 列表空 → 弹层不出现），直接发送
    // 消息则被「请先选择工作目录」拦下。切主机把空白 agent 解绑之后必须在默认目录
    // 上补一个，与本地新对话的状态一致（spec scenario 23）。
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, store, sent } = await readyHost(); // 本地会话 /work/a
    store.addRecentWorkdir({ host: "prod", path: "/remote/repo" });
    const before = h.agentInstances.length;

    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });

    // 建会话是异步的（切主机本身不等远端），等它落到分屏上。
    await vi.waitFor(() => {
      const panes = sent("desktopPanes").at(-1) as {
        panes: Array<{ sessionId?: string; host: string }>;
      };
      expect(panes.panes[0]).toMatchObject({ host: "prod" });
      expect(panes.panes[0].sessionId).toBeDefined();
    });
    expect(h.agentInstances).toHaveLength(before + 1);
    expect(lastAgent().initialize).toHaveBeenCalledWith(
      expect.objectContaining({ workdir: "/remote/repo" }),
    );

    // 用户就在这个状态下输入 `/`：命令列表必须非空，否则弹层不出现。
    await host.handleWebviewMessage({
      command: "requestSlashCommands",
      filterText: "",
    });
    await vi.waitFor(() => {
      const reply = sent("slashCommandsResponse").at(-1) as {
        commands?: unknown[];
      };
      expect(reply.commands?.length ?? 0).toBeGreaterThan(0);
    });
  });

  it("desktopSelectHost leaves the picker alone when the host has no recent directory", async () => {
    // 没有默认目录时无处开会话，分屏就停在「选择工作目录…」——不得为了让 `/` 有行
    // 可用而凭空建一个没有目录的会话。
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, sent } = await readyHost();
    const before = h.agentInstances.length;
    const authBefore = sent("authStatusResponse").length;

    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });

    // 登录态重查是切主机那条链上建会话之前的最后一步：等到它就等于等链跑完。
    await vi.waitFor(() => {
      expect(sent("authStatusResponse").length).toBeGreaterThan(authBefore);
    });
    expect(h.agentInstances).toHaveLength(before);
    expect(sent("updateWorkdir").at(-1)).toMatchObject({
      paneId: "pane-1",
      workdir: undefined,
    });
  });

  it("desktopSelectHost drops the auto session when the user switches host again mid-spawn", async () => {
    // 自动建会话期间用户又换了主机（或绑了别的会话）：刚 spawn 的空会话必须丢弃，
    // 不得把它绑到分屏上抢走用户的视图。
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, store } = await readyHost();
    store.addRecentWorkdir({ host: "prod", path: "/remote/repo" });
    let releaseGate = () => {};
    h.initializeGate = new Promise<void>((resolve) => (releaseGate = resolve));
    const before = h.agentInstances.length;

    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });
    await vi.waitFor(() => {
      expect(h.agentInstances).toHaveLength(before + 1);
    });
    const prodAgent = lastAgent();

    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "local",
    });
    releaseGate();

    await vi.waitFor(() => {
      expect(prodAgent.destroy).toHaveBeenCalled();
    });
  });

  it("desktopSelectHost re-pushes the pane layout so the webview host label refreshes", async () => {
    // The webview derives a pane's host from the authoritative `desktopPanes`
    // push, not from desktopWorkdirState — a stale pane layout keeps the host
    // selector on 本地 no matter what host was selected (regression: clicking
    // an SSH host in a new conversation appeared to do nothing).
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, sent } = createHost();

    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });

    const panes = sent("desktopPanes").at(-1) as {
      panes: Array<{ host: string }>;
    };
    expect(panes.panes[0]).toMatchObject({ host: "prod" });
  });

  it("desktopSelectHost re-queries the auth status on the selected host", async () => {
    // lastIsAuthenticated is cached at webview-ready against the then-current
    // host (本地, logged out). Without a re-query on the selected host, the
    // welcome page keeps showing 登录 even when that host is already logged in.
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, sent } = createHost();
    h.authStatusResults = [false, true]; // 本地 logged out, prod logged in

    await host.handleWebviewMessage({ command: "webviewReady" });
    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });

    await vi.waitFor(() => {
      const response = sent("authStatusResponse").at(-1);
      expect(response).toMatchObject({ isAuthenticated: true });
    });
  });

  it("desktopFocusPane re-queries the auth status on the newly focused pane's host", async () => {
    // The more-menu login/logout entry targets the focused pane's host, and the
    // cached auth state belongs to the previously focused pane — so switching
    // panes must re-query the newly focused pane's host instead of reusing the
    // stale cache (spec scenario 6).
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, store, sent } = createHost();
    store.addRecentWorkdir({ host: "local", path: "/work/a" });
    store.upsertSession({
      sessionId: "sess-remote",
      title: "remote",
      host: "prod",
      workdir: "/work/a",
      cwd: "/work/a",
      createdAt: 1,
      lastActiveAt: 1,
    });
    h.existingPaths.add("/work/a");
    // FIFO: webview-ready 本地 (logged out) → focus 本地 pane (logged out) →
    // focus prod pane (logged in).
    h.authStatusResults = [false, false, true];

    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: "/work/a",
    });
    await host.handleWebviewMessage({ command: "webviewReady" });
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-remote",
    });
    const panes = (
      sent("desktopPanes").at(-1) as {
        panes: Array<{ paneId: string; host: string }>;
      }
    ).panes;
    expect(panes[1]).toMatchObject({ host: "prod" });

    // desktopOpenPane already focused the remote pane. Switch back to 本地 and
    // then to prod again — each focus must re-query the newly focused pane's
    // host rather than reusing the state cached at webview-ready.
    await host.handleWebviewMessage({
      command: "desktopFocusPane",
      paneId: panes[0].paneId,
    });
    await host.handleWebviewMessage({
      command: "desktopFocusPane",
      paneId: panes[1].paneId,
    });

    const authQueries = h.clientRequests.filter(
      (r) => r.method === "getAuthStatus",
    );
    expect(authQueries.length).toBeGreaterThanOrEqual(3);
    await vi.waitFor(() => {
      const response = sent("authStatusResponse").at(-1);
      expect(response).toMatchObject({ isAuthenticated: true });
    });
  });

  it("desktopSelectHost releases a bound message-less agent so the picker host takes effect", async () => {
    // After 新对话 the pane is bound to a fresh empty agent; its host pins the
    // pane label to 本地 no matter what host is picked. Switching host must
    // release it (regression: with an existing local conversation, clicking an
    // SSH host in the new-session picker appeared to do nothing).
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });

    const panes = sent("desktopPanes").at(-1) as {
      panes: Array<{ host: string }>;
    };
    expect(panes.panes[0]).toMatchObject({ host: "prod" });
  });

  it("desktopSelectHost destroys the message-less agent it releases from the pane", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host } = await readyHost();
    const released = lastAgent(); // the fresh empty agent bound to the pane

    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });

    expect(released.destroy).toHaveBeenCalledTimes(1);
  });

  it("desktopSaveSshConnection stores the entry, auto-selects it and eagerly connects", async () => {
    const { host, store, sent } = createHost();
    const configBefore = h.files.get(sshConfigPath());

    await host.handleWebviewMessage({
      command: "desktopSaveSshConnection",
      input: { host: "user@newhost", port: "2222" },
      requestId: "req-1",
    });

    const saved = store.getSshConnections();
    expect(saved).toHaveLength(1);
    // 名称留空时默认取主机栏（场景 5）。
    expect(saved[0]).toMatchObject({
      name: "user@newhost",
      host: "user@newhost",
      port: 2222,
    });
    // 应用的连接库是唯一存储：用户的 ~/.ssh/config 一个字节都不动（场景 5/12）。
    expect(h.files.get(sshConfigPath())).toBe(configBefore);
    // 成功回执带上新条目的 id，弹窗据此关闭。
    expect(sent("desktopSshConnectionResult").at(-1)).toMatchObject({
      requestId: "req-1",
      id: saved[0].id,
      ok: true,
    });
    // The success notice is a window-global toast — never a chat message, or the
    // new-session picker (host/workdir selectors) would be hidden by the
    // visible-message state the append would create.
    expect(
      shownToasts().some((t) => t.message.includes("已添加主机：user@newhost")),
    ).toBe(true);
    expect(sent("appendMessage")).toHaveLength(0);
    await vi.waitFor(() => {
      expect(vi.mocked(connectRemoteDaemon)).toHaveBeenCalledWith(
        saved[0].id,
        expect.any(String),
      );
    });
    expect(sent("desktopWorkdirState").at(-1)).toMatchObject({
      command: "desktopWorkdirState",
      host: saved[0].id,
      hosts: [saved[0].id],
      sshConnections: [
        expect.objectContaining({ id: saved[0].id, host: "user@newhost" }),
      ],
    });
  });

  it("desktopSaveSshConnection surfaces an eager-connect failure as a toast, not a chat message", async () => {
    vi.mocked(connectRemoteDaemon).mockRejectedValueOnce(
      new Error("tunnel down"),
    );
    const { host, store, sent } = createHost();

    await host.handleWebviewMessage({
      command: "desktopSaveSshConnection",
      input: { host: "user@newhost", port: "2222" },
      requestId: "req-2",
    });

    const saved = store.getSshConnections();
    await vi.waitFor(() => {
      expect(
        shownToasts().some((t) =>
          t.message.includes(`连接主机 ${saved[0].id} 失败`),
        ),
      ).toBe(true);
    });
    expect(sent("appendMessage")).toHaveLength(0);
  });

  it("desktopSaveSshConnection also re-queries the auth status on the auto-selected host", async () => {
    const { host, sent } = createHost();
    h.authStatusResults = [true, true]; // webview-ready 本地 + 新主机都 logged in

    await host.handleWebviewMessage({ command: "webviewReady" });
    await host.handleWebviewMessage({
      command: "desktopSaveSshConnection",
      input: { host: "user@newhost", port: "2222" },
      requestId: "req-3",
    });

    await vi.waitFor(() => {
      const response = sent("authStatusResponse").at(-1);
      expect(response).toMatchObject({ isAuthenticated: true });
    });
  });

  it("desktopSaveSshConnection with an invalid host reports the error and stores nothing", async () => {
    const { host, store, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "desktopSaveSshConnection",
      input: { host: "ssh://user@host" },
      requestId: "req-4",
    });

    expect(sent("desktopSshConnectionResult").at(-1)).toMatchObject({
      requestId: "req-4",
      ok: false,
      error: "去掉 ssh:// 前缀，只填 user@hostname",
    });
    expect(store.getSshConnections()).toEqual([]);
    expect(sent("appendMessage")).toHaveLength(0);
    expect(sent("desktopWorkdirState").at(-1)).toMatchObject({ host: "local" });
  });

  it("desktopSaveSshConnection edits an entry in place and keeps the pane bound to it", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, store, sent } = await readyHost();
    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });

    await host.handleWebviewMessage({
      command: "desktopSaveSshConnection",
      input: { id: "prod", name: "生产机", host: "prod", port: "2200" },
      requestId: "req-5",
    });

    // 改名 + 改端口都落在同一条上：id 不变，绑定关系因此不丢（场景 30）。
    expect(store.getSshConnections()).toEqual([
      { id: "prod", name: "生产机", host: "prod", port: 2200 },
    ]);
    expect(sent("desktopSshConnectionResult").at(-1)).toMatchObject({
      requestId: "req-5",
      id: "prod",
      ok: true,
    });
    // 面板标签跟着新名称走，且没有把分屏踢回本地（编辑不重连）。
    expect(sent("desktopPanes").at(-1)?.panes[0]).toMatchObject({
      host: "prod",
      hostLabel: "生产机",
    });
    expect(sent("desktopWorkdirState").at(-1)).toMatchObject({
      host: "prod",
      hostOptions: expect.arrayContaining([
        expect.objectContaining({ id: "prod", label: "生产机", kind: "ssh" }),
      ]),
    });
  });

  it("desktopDeleteSshConnection removes the entry and keeps its recents", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, store, sent } = await readyHost();
    store.addRecentWorkdir({ host: "prod", path: "/remote/repo" });

    await host.handleWebviewMessage({
      command: "desktopDeleteSshConnection",
      id: "prod",
      requestId: "req-6",
    });

    expect(store.getSshConnections()).toEqual([]);
    expect(sent("desktopSshConnectionResult").at(-1)).toMatchObject({
      requestId: "req-6",
      id: "prod",
      ok: true,
    });
    // 最近目录与会话索引不清（主机可能只是被临时移除，场景 31）。
    expect(store.getRecentWorkdirsForHost("prod")).toContain("/remote/repo");
    expect(sent("desktopWorkdirState").at(-1)).toMatchObject({
      hosts: [],
      sshConnections: [],
    });
  });

  it("desktopDeleteSshConnection on an unknown id replies with an error", async () => {
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "desktopDeleteSshConnection",
      id: "ssh-gone",
      requestId: "req-7",
    });

    expect(sent("desktopSshConnectionResult").at(-1)).toMatchObject({
      requestId: "req-7",
      ok: false,
      error: "该连接已不存在",
    });
  });

  it("desktopSelectRemotePath validates the directory and activates a remote session", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, store, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "desktopSelectRemotePath",
      host: "prod",
      path: "/remote/repo",
    });

    // Validation now rides the host's listDirectories RPC (ssh shell retired).
    expect(
      h.clientRequests.some(
        (r) =>
          r.method === "listDirectories" &&
          (r.params as { dir?: string })?.dir === "/remote/repo",
      ),
    ).toBe(true);
    const agent = lastAgent();
    expect(agent.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ workdir: "/remote/repo" }),
    );
    expect(store.getRecentWorkdirs()).toEqual(
      expect.arrayContaining([{ host: "prod", path: "/remote/repo" }]),
    );
    expect(sent("desktopWorkdirState").at(-1)).toMatchObject({
      host: "prod",
      recentWorkdirs: ["/remote/repo"],
    });

    // Session index + tree group are tagged with the remote host.
    registerAgentInIndex(agent);
    const index = store.getSessionIndex();
    expect(index.find((e) => e.cwd === "/remote/repo")?.host).toBe("prod");
    await vi.waitFor(() => {
      const tree = sent("desktopSessionTree").at(-1) as {
        groups?: Array<{ host: string }>;
      };
      expect(tree?.groups?.some((g) => g.host === "prod")).toBe(true);
    });
  });

  it("desktopSelectRemotePath rejects a directory that does not exist on the host", async () => {
    seedSshConfig("Host prod\n");
    const { host, sent } = await readyHost();
    // The bridge's explicit "missing dir" verdict — not a transport failure.
    h.dirListResults.push(new Error("目录不存在或不可读：/gone"));

    await host.handleWebviewMessage({
      command: "desktopSelectRemotePath",
      host: "prod",
      path: "/gone",
    });

    expect(
      shownToasts().some((t) => t.message.includes("远端目录不存在：/gone")),
    ).toBe(true);
    expect(sent("appendMessage")).toHaveLength(0);
    expect(h.agentInstances.length).toBe(1); // the local ready agent only
    expect(sent("desktopWorkdirState").at(-1)).toMatchObject({ host: "local" });
  });

  it("desktopSelectRecentWorkdir drops a vanished directory with a toast", async () => {
    const { host, store, sent } = await readyHost();
    store.addRecentWorkdir({ host: "local", path: "/gone" });

    await host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: "/gone",
    });

    // The stale entry is removed from recents; the notice is a toast so the
    // new-session picker stays visible.
    expect(store.getRecentWorkdirs()).not.toEqual(
      expect.arrayContaining([{ host: "local", path: "/gone" }]),
    );
    expect(
      shownToasts().some((t) =>
        t.message.includes("目录不存在：/gone，已从最近列表移除"),
      ),
    ).toBe(true);
    expect(sent("appendMessage")).toHaveLength(0);
  });

  it("local and remote sessions in the same path stay separate agents", async () => {
    seedSshConfig("Host prod\n");
    h.existingPaths.add("/repo");
    const { host, store, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "desktopSelectRemotePath",
      host: "prod",
      path: "/repo",
    });
    const remoteAgent = lastAgent();
    fireUserMessage(remoteAgent); // the user chatted in the remote session, so it must survive

    await host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: "/repo",
      host: "local",
    });
    const localAgent = lastAgent();

    expect(localAgent).not.toBe(remoteAgent);
    // readyHost's /work/a agent + one per path-host combination.
    expect(h.agentInstances.length).toBe(3);
    expect(remoteAgent.destroy).not.toHaveBeenCalled();
    expect(localAgent.destroy).not.toHaveBeenCalled();
    expect(store.getRecentWorkdirs()).toEqual(
      expect.arrayContaining([
        { host: "prod", path: "/repo" },
        { host: "local", path: "/repo" },
      ]),
    );

    registerAgentInIndex(remoteAgent);
    registerAgentInIndex(localAgent);
    const index = store.getSessionIndex();
    expect(
      index.find((e) => e.cwd === "/repo" && e.host === "prod"),
    ).toBeDefined();
    expect(
      index.find((e) => e.cwd === "/repo" && e.host === "local"),
    ).toBeDefined();

    // Picking the same remote path again starts a NEW session — selecting a
    // directory never reopens the one already open there (scenario 22), and the
    // two sessions in the same path stay separate processes either way.
    await host.handleWebviewMessage({
      command: "desktopSelectRemotePath",
      host: "prod",
      path: "/repo",
    });
    expect(h.agentInstances.length).toBe(4);
    const third = lastAgent();
    expect(third).not.toBe(remoteAgent);
    expect(third).not.toBe(localAgent);
    const panes = sent("desktopPanes").at(-1) as {
      panes: Array<{ sessionId: string; host: string }>;
    };
    expect(panes.panes[0]).toMatchObject({
      sessionId: third.sessionId,
      host: "prod",
    });
    expect(panes.panes[0].sessionId).not.toBe(remoteAgent.sessionId);
    // The sessions it replaced keep running — a directory pick never destroys
    // anything.
    expect(remoteAgent.destroy).not.toHaveBeenCalled();
    expect(localAgent.destroy).not.toHaveBeenCalled();
  });

  it("选同一目录再次打开时必须新开会话，不复用池中该目录的旧会话（场景 22）", async () => {
    const { host, sent } = await readyHost();
    const first = lastAgent(); // pane-1, /work/a
    registerAgentInIndex(first); // has content → stays alive in the pool when replaced
    h.existingPaths.add("/work/b");

    // The user picks another directory, then comes back to the first one.
    await host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: "/work/b",
    });
    const second = lastAgent();
    expect(second).not.toBe(first);

    await host.handleWebviewMessage({
      command: "desktopSelectRecentWorkdir",
      path: "/work/a",
    });

    // 回到 /work/a 是「新对话」，不是「回到刚才那条对话」。
    expect(h.agentInstances.length).toBe(3);
    const third = lastAgent();
    expect(third).not.toBe(first);
    expect(third).not.toBe(second);
    expect(third.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ workdir: "/work/a" }),
    );
    const panes = sent("desktopPanes").at(-1) as {
      panes: Array<{ sessionId?: string }>;
    };
    expect(panes.panes[0].sessionId).toBe(third.sessionId);
    expect(panes.panes[0].sessionId).not.toBe(first.sessionId);
    // 旧会话仍在池中存活，只是不再显示在这个分屏。
    expect(first.destroy).not.toHaveBeenCalled();
  });

  it("desktopListRemoteDir replies with the resolved path and subdirectory list", async () => {
    seedSshConfig("Host prod\n");
    const { host, sent } = await readyHost();
    h.dirListResults.push({
      resolvedPath: "/remote/repo/src",
      dirs: ["app", "lib"],
    });

    await host.handleWebviewMessage({
      command: "desktopListRemoteDir",
      host: "prod",
      path: "/remote/repo/src",
      requestId: "r9",
    });

    // The listing rides the host's daemon tunnel — the same host-agnostic
    // RPC the Web page uses (remote-control 场景 3), no ssh shell runs.
    expect(
      h.clientRequests.some(
        (r) =>
          r.method === "listDirectories" &&
          (r.params as { dir?: string })?.dir === "/remote/repo/src",
      ),
    ).toBe(true);
    expect(sent("desktopRemoteDirList")).toEqual([
      {
        command: "desktopRemoteDirList",
        host: "prod",
        requestId: "r9",
        resolvedPath: "/remote/repo/src",
        dirs: ["app", "lib"],
      },
    ]);
  });

  it("desktopListRemoteDir returns a retryable error in the reply on failure", async () => {
    seedSshConfig("Host prod\n");
    const { host, sent } = await readyHost();
    h.dirListResults.push(new Error("目录不存在或不可读：/gone"));

    await host.handleWebviewMessage({
      command: "desktopListRemoteDir",
      host: "prod",
      path: "/gone",
      requestId: "r10",
    });

    expect(sent("desktopRemoteDirList")).toEqual([
      {
        command: "desktopRemoteDirList",
        host: "prod",
        requestId: "r10",
        error: "目录不存在或不可读：/gone",
      },
    ]);
    // No session side effects — the browser stays put for a retry.
    expect(h.agentInstances.length).toBe(1);
  });

  it("desktopListRemoteDir ignores local-host, empty-path and empty-requestId messages", async () => {
    seedSshConfig("Host prod\n");
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "desktopListRemoteDir",
      host: "local",
      path: "/x",
      requestId: "r1",
    });
    await host.handleWebviewMessage({
      command: "desktopListRemoteDir",
      host: "prod",
      path: "",
      requestId: "r2",
    });
    await host.handleWebviewMessage({
      command: "desktopListRemoteDir",
      host: "prod",
      path: "/x",
      requestId: "",
    });

    expect(h.clientRequests.some((r) => r.method === "listDirectories")).toBe(
      false,
    );
    expect(sent("desktopRemoteDirList")).toEqual([]);
  });

  it("a live remote session switch does not wait for the workflow-runs RPC", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    h.existingPaths.add("/remote/repo");
    const { host, store, send, sent } = await readyHost();

    // Start a remote session — a live agent in the pool, bound to the pane.
    await host.handleWebviewMessage({
      command: "desktopSelectRemotePath",
      host: "prod",
      path: "/remote/repo",
    });
    const remoteAgent = lastAgent();
    registerAgentInIndex(remoteAgent); // pool + index, keyed by host prod
    const remoteSessionId = remoteAgent.sessionId as string;

    // Park the remote session in the background (a closed pane also keeps its
    // agent running): activate a local historical session so the pane binds to
    // a different agent while the remote one stays live in the pool.
    store.upsertSession({
      sessionId: "sess-local",
      title: "Local history",
      workdir: "/work/a",
      cwd: "/work/a",
      host: "local",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
    });
    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-local",
    });
    // Wait for the restore to fully settle — startPaneRestore pushes an
    // optimistic overlay (isRestoring: true) before the local agent binds, and
    // selecting the remote session while the pane is still bound to it would
    // early-return as "already shown".
    await vi.waitFor(() => {
      expect(sent("setInitialState").at(-1)).toMatchObject({
        session: { id: "sess-local" },
        isRestoring: false,
      });
    });
    expect(lastAgent()).not.toBe(remoteAgent);

    send.mockClear();

    // A congested SSH hop (the streaming session floods the connection with
    // notification lines) makes the workflow-runs round trip slow — it must
    // not delay the title + message switch to the live session.
    let resolveRuns!: (runs: unknown[]) => void;
    remoteAgent.getWorkflowRuns.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRuns = resolve;
        }),
    );

    const selectPromise = host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/remote/repo",
      sessionId: remoteSessionId,
    });

    // The switch lands immediately from cached state; the fresh workflow runs
    // refresh in the background and arrive afterwards.
    await vi.waitFor(() => {
      const first = sent("setInitialState")[0];
      expect(first?.session).toMatchObject({ id: remoteSessionId });
      expect(first?.messages).toHaveLength(1);
    });
    expect(remoteAgent.getWorkflowRuns).toHaveBeenCalled();

    resolveRuns([{ runId: "run-1" }]);
    await selectPromise;
    await vi.waitFor(() => {
      expect(sent("updateWorkflowRuns").at(-1)?.runs).toEqual([
        { runId: "run-1" },
      ]);
    });
  });

  it("a dropped tunnel releases the host entry so the next access re-attaches", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host } = createHost();

    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });
    await vi.waitFor(() => expect(h.closedHandlers).toHaveLength(1));
    const first = (await vi.mocked(connectRemoteDaemon).mock.results[0]
      .value) as Awaited<ReturnType<typeof connectRemoteDaemon>>;

    // The ssh tunnel died (network blip / host reboot) — the daemon keeps
    // running remotely, so the local host entry is released and the tunnel torn
    // down; a later access re-attaches through a fresh tunnel (spec scenario 10).
    h.closedHandlers[0]();
    expect(first.tunnel.kill).toHaveBeenCalledTimes(1);

    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });
    await vi.waitFor(() => {
      expect(vi.mocked(connectRemoteDaemon)).toHaveBeenCalledTimes(2);
    });
    // A fresh client registered its own disconnect handler.
    expect(h.closedHandlers).toHaveLength(2);
  });

  it("a dropped tunnel detaches host agents without destroying them (真后台)", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    h.existingPaths.add("/remote/repo");
    const { host, sent } = await readyHost();

    // A remote session is live in the pool and bound to the pane.
    await host.handleWebviewMessage({
      command: "desktopSelectRemotePath",
      host: "prod",
      path: "/remote/repo",
    });
    await vi.waitFor(() => expect(h.closedHandlers).toHaveLength(1));
    const remoteAgent = lastAgent();
    registerAgentInIndex(remoteAgent);
    remoteAgent.isStreaming = true;
    remoteAgent.callbacks.onLoadingChange(true);
    const sessionId = remoteAgent.sessionId as string;
    expect(
      treeSessions(sent("desktopSessionTree").at(-1)).find(
        (s) => s.sessionId === sessionId,
      )?.running,
    ).toBe(true);

    h.closedHandlers[0]();

    // The session keeps running on the remote daemon — the pool agent is
    // released, never destroyed (destroy would kill the background task).
    expect(remoteAgent.destroy).not.toHaveBeenCalled();
    // The pane falls back to the new-session state on the same host, and the
    // detached session reports no phantom running marker (spec scenario 10):
    // a disconnected host cannot report live state.
    await vi.waitFor(() => {
      const panes = sent("desktopPanes").at(-1) as {
        panes: Array<{ sessionId?: string; host: string }>;
      };
      expect(panes.panes[0].sessionId).toBeUndefined();
      expect(panes.panes[0].host).toBe("prod");
    });
    const sessions = treeSessions(sent("desktopSessionTree").at(-1));
    expect(sessions.find((s) => s.sessionId === sessionId)?.running).toBe(
      false,
    );
  });

  it("a dropped tunnel reconnects and re-attaches the pane's session", async () => {
    DesktopHost.reconnectTimeScale = 0.01;
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    h.existingPaths.add("/remote/repo");
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "desktopSelectRemotePath",
      host: "prod",
      path: "/remote/repo",
    });
    await vi.waitFor(() => expect(h.closedHandlers).toHaveLength(1));
    const first = lastAgent();
    registerAgentInIndex(first);
    const sessionId = first.sessionId as string;

    // The tunnel drops: the pane is unbound first, then the sequence re-dials
    // and re-attaches the same session without any user action
    // (spec 场景 1/11).
    h.closedHandlers[0]();

    await vi.waitFor(() => {
      expect(vi.mocked(connectRemoteDaemon)).toHaveBeenCalledTimes(2);
    });
    await vi.waitFor(() => {
      const panes = sent("desktopPanes").at(-1) as {
        panes: Array<{ sessionId?: string; host: string }>;
      };
      expect(panes.panes[0].sessionId).toBe(sessionId);
      expect(panes.panes[0].host).toBe("prod");
    });
    // Re-attached, not re-created: the fresh agent restored the same session,
    // and the detached agent was never destroyed (its work keeps running).
    expect(lastAgent().restoreSession).toHaveBeenCalledWith(sessionId);
    expect(first.destroy).not.toHaveBeenCalled();
  });

  it("a dropped tunnel with no pane to restore stops after the idle steps", async () => {
    DesktopHost.reconnectTimeScale = 0.01;
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host } = await readyHost();

    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });
    await vi.waitFor(() => expect(h.closedHandlers).toHaveLength(1));

    // Nothing is bound to a session, so the host gets three quick tries and is
    // then left to the lazy path (spec 场景 4). Exactly the three idle steps
    // reject, so the shared mock's default implementation is left intact.
    const refused = () =>
      new Error("ssh: connect to host 10.0.0.1 port 22: Connection refused");
    vi.mocked(connectRemoteDaemon)
      .mockRejectedValueOnce(refused())
      .mockRejectedValueOnce(refused())
      .mockRejectedValueOnce(refused());
    h.closedHandlers[0]();

    await vi.waitFor(
      () => expect(vi.mocked(connectRemoteDaemon)).toHaveBeenCalledTimes(4),
      { timeout: 3000 },
    );
    // The last idle step is the widest one the loop could still take.
    await sleepForTick(Math.max(...IDLE_BACKOFF_MS));
    expect(vi.mocked(connectRemoteDaemon)).toHaveBeenCalledTimes(4);
  });

  it("a session deleted while detached is not resurrected by the reconnect", async () => {
    DesktopHost.reconnectTimeScale = 0.01;
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    h.existingPaths.add("/remote/repo");
    const { host, store, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "desktopSelectRemotePath",
      host: "prod",
      path: "/remote/repo",
    });
    await vi.waitFor(() => expect(h.closedHandlers).toHaveLength(1));
    const first = lastAgent();
    registerAgentInIndex(first);
    const sessionId = first.sessionId as string;

    h.closedHandlers[0]();
    // Deleted elsewhere while this app was detached — the reconnect must not
    // pull it back out of the transcript (spec 场景 16).
    store.removeSession(sessionId);

    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(lastAgent().restoreSession).not.toHaveBeenCalledWith(sessionId);
    const panes = sent("desktopPanes").at(-1) as {
      panes: Array<{ sessionId?: string }>;
    };
    expect(panes.panes[0].sessionId).toBeUndefined();
  });

  it("holds the reconnect while nobody is at the computer", async () => {
    DesktopHost.reconnectTimeScale = 0.01;
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    h.existingPaths.add("/remote/repo");
    const { host, setFocused } = await readyHost();

    await host.handleWebviewMessage({
      command: "desktopSelectRemotePath",
      host: "prod",
      path: "/remote/repo",
    });
    await vi.waitFor(() => expect(h.closedHandlers).toHaveLength(1));
    registerAgentInIndex(lastAgent());

    // Locked screen, app in the background (spec 场景 9).
    setFocused(false);
    powerMock.__setIdleState("locked");
    h.closedHandlers[0]();

    // One full presence poll: if the park were broken, the dial happens
    // within this window instead of never.
    await sleepForTick(PRESENCE_POLL_MS);
    expect(vi.mocked(connectRemoteDaemon)).toHaveBeenCalledTimes(1);

    // Somebody is back — the sequence dials on its own.
    setFocused(true);
    powerMock.__setIdleState("active");
    await vi.waitFor(
      () => expect(vi.mocked(connectRemoteDaemon)).toHaveBeenCalledTimes(2),
      { timeout: 3000 },
    );
  });

  it("an auth failure ends the reconnect and tells the pane", async () => {
    DesktopHost.reconnectTimeScale = 0.01;
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    h.existingPaths.add("/remote/repo");
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "desktopSelectRemotePath",
      host: "prod",
      path: "/remote/repo",
    });
    await vi.waitFor(() => expect(h.closedHandlers).toHaveLength(1));
    registerAgentInIndex(lastAgent());

    // Retrying cannot fix a refused key (spec 场景 13/14).
    vi.mocked(connectRemoteDaemon).mockRejectedValueOnce(
      new Error("Permission denied (publickey)"),
    );
    h.closedHandlers[0]();

    await vi.waitFor(() => {
      const rows = sent("appendMessage").map((m) => JSON.stringify(m));
      expect(rows.some((r) => r.includes("无法自动恢复"))).toBe(true);
    });
    // A retry here would be the next failure backoff after the refused one.
    await sleepForTick(backoffForFailure(1));
    // Initial connect + the one refused attempt: no further dialing.
    expect(vi.mocked(connectRemoteDaemon)).toHaveBeenCalledTimes(2);
  });

  it("re-attaching a session re-surfaces approvals the daemon held while detached", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, store, sent } = await readyHost();
    h.existingPaths.add("/remote/repo");
    store.upsertSession({
      sessionId: "rem-1",
      title: "Remote history",
      host: "prod",
      workdir: "/remote/repo",
      cwd: "/remote/repo",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
    });
    // The daemon held this approval while no client was attached (spec
    // scenarios 4/5) — attach must resurface it as a normal dialog.
    h.pendingPermissionRequests = [
      {
        requestId: "req-9",
        sessionId: "rem-1",
        context: {
          toolName: BASH_TOOL_NAME,
          toolInput: { command: "npm run build" },
        },
      },
    ];

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/remote/repo",
      sessionId: "rem-1",
    });

    // The restore (spawn + transcript replay) runs behind the overlay, then the
    // held approval resurfaced as the same dialog a live session would show.
    await vi.waitFor(() => {
      expect(sent("showConfirmation")).toHaveLength(1);
    });
    expect(sent("showConfirmation")[0]).toMatchObject({
      toolName: BASH_TOOL_NAME,
      confirmationType: "命令执行待确认",
    });
    expect(
      h.clientRequests.some((r) => r.method === "listPendingPermissions"),
    ).toBe(true);

    // Approving the resurfaced dialog resumes the task on the daemon.
    const confirmationId = sent("showConfirmation")[0].confirmationId as string;
    await host.handleWebviewMessage({
      command: "confirmationResponse",
      confirmationId,
      approved: true,
    });
    expect(lastAgent().sendPermissionResponse).toHaveBeenCalledWith("req-9", {
      behavior: "allow",
    });
  });
});

// ---------------------------------------------------------------------------
// Remote preview: SSH port forwarding (spec scenarios 15-18)
// ---------------------------------------------------------------------------

describe("WSL 发行版主机（desktop-wsl.md）", () => {
  it("webviewReady ships the distros as picker options, WSL 1 disabled", async () => {
    wslProbe.distros.push(
      { name: "Ubuntu", version: 2, isDefault: true, running: true },
      { name: "Legacy", version: 1, isDefault: false, running: false },
    );
    const { host, sent } = createHost();
    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({ command: "webviewReady" });

    await vi.waitFor(() => {
      expect(sent("desktopWorkdirState").at(-1)?.hostOptions).toHaveLength(3);
    });
    expect(sent("desktopWorkdirState").at(-1)?.hostOptions).toEqual([
      { id: "local", label: "本地", kind: "local" },
      // 条目只写发行版名（分组标题已经是「WSL」），(WSL) 后缀只出现在脱离
      // 分组上下文的地方（按钮 / 侧栏 / 登录项，场景 17）。
      { id: "wsl:Ubuntu", label: "Ubuntu", kind: "wsl" },
      {
        id: "wsl:Legacy",
        label: "Legacy",
        kind: "wsl",
        disabled: true,
        hint: "WSL 1：不支持",
      },
    ]);
  });

  it("desktopSelectHost refuses a distro that is not installed", async () => {
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "wsl:Gone",
    });

    expect(
      shownToasts().some((t) => t.message.includes("WSL 发行版「Gone」不可用")),
    ).toBe(true);
    // A refused switch never spawns a CLI or inserts a chat message.
    expect(sent("appendMessage")).toHaveLength(0);
    expect(sent("desktopWorkdirState").at(-1)?.host).toBe("local");
    expect(vi.mocked(connectRemoteDaemon)).not.toHaveBeenCalled();
  });

  it("desktopForwardPort passes a WSL pane's URL through without a tunnel", async () => {
    const { host, sent } = await readyHost();
    const fwd = (
      host as unknown as {
        portForwardManager: { acquire: ReturnType<typeof vi.fn> };
      }
    ).portForwardManager;

    await host.handleWebviewMessage({
      command: "desktopForwardPort",
      host: "wsl:Ubuntu",
      requestId: "r1",
      url: "http://localhost:5173/app",
      sessionId: "s1",
    });

    // WSL2 的 localhost 转发让发行版里的端口在本机就是 localhost（场景 11）。
    expect(fwd.acquire).not.toHaveBeenCalled();
    expect(sent("desktopForwardPortResult")).toEqual([
      {
        command: "desktopForwardPortResult",
        paneId: "pane-1",
        requestId: "r1",
        url: "http://localhost:5173/app",
        originalUrl: "http://localhost:5173/app",
      },
    ]);
  });
});

describe("remote preview port forwarding", () => {
  // `portForwardManager` 在 DesktopHost 上是私有的 —— 直接与它求交会把属性类型
  // 塌成 `never`，先 Omit 掉再声明成 mock 形状（实例本身仍按 `as unknown as` 取）。
  type HostWithFwd = Omit<DesktopHost, "portForwardManager"> & {
    portForwardManager: {
      acquire: ReturnType<typeof vi.fn>;
      releaseSession: ReturnType<typeof vi.fn>;
      dispose: ReturnType<typeof vi.fn>;
      forwardAuthCallback: ReturnType<typeof vi.fn>;
      forwardMcpCallback: ReturnType<typeof vi.fn>;
    };
  };

  it("desktopForwardPort acquires on the pane host and posts the rewritten URL", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, sent } = createHost();
    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });
    const fwd = (host as unknown as HostWithFwd).portForwardManager;

    await host.handleWebviewMessage({
      command: "desktopForwardPort",
      host: "prod",
      requestId: "r1",
      url: "http://localhost:5173/app",
      sessionId: "s1",
    });

    expect(fwd.acquire).toHaveBeenCalledWith(
      "prod",
      "http://localhost:5173/app",
      "s1",
    );
    expect(sent("desktopForwardPortResult")).toEqual([
      {
        command: "desktopForwardPortResult",
        paneId: "pane-1",
        requestId: "r1",
        url: "http://127.0.0.1:5173/app",
        originalUrl: "http://localhost:5173/app",
      },
    ]);
  });

  it("desktopForwardPort defaults the host to the pane host when omitted", async () => {
    const { host, sent } = await readyHost();
    const fwd = (host as unknown as HostWithFwd).portForwardManager;

    await host.handleWebviewMessage({
      command: "desktopForwardPort",
      requestId: "r1",
      url: "http://localhost:5173/app",
    });

    expect(fwd.acquire).toHaveBeenCalledWith(
      "local",
      "http://localhost:5173/app",
      undefined,
    );
    expect(sent("desktopForwardPortResult")).toHaveLength(1);
  });

  it("desktopForwardPort failure posts the error instead of the URL", async () => {
    const { host, sent } = createHost();
    const fwd = (host as unknown as HostWithFwd).portForwardManager;
    fwd.acquire.mockRejectedValueOnce(new Error("转发建立超时"));

    await host.handleWebviewMessage({
      command: "desktopForwardPort",
      host: "prod",
      requestId: "r2",
      url: "http://localhost:5173/app",
    });

    expect(sent("desktopForwardPortResult")).toEqual([
      {
        command: "desktopForwardPortResult",
        paneId: "pane-1",
        requestId: "r2",
        error: "转发建立超时",
      },
    ]);
  });

  it("closing a pane keeps its session's tunnel alive", async () => {
    const { host, sent } = await readyHost();
    const fwd = (host as unknown as HostWithFwd).portForwardManager;
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-2",
    });
    await vi.waitFor(() => {
      const panes = sent("desktopPanes").at(-1) as
        | { panes: Array<{ sessionId?: string }> }
        | undefined;
      expect(panes?.panes[1].sessionId).toBe("sess-2");
    });
    const layout = sent("desktopPanes").at(-1) as {
      panes: Array<{ paneId: string }>;
    };

    // A session-bound tunnel exists before the pane closes.
    await host.handleWebviewMessage({
      command: "desktopForwardPort",
      host: "prod",
      requestId: "r1",
      url: "http://localhost:5173/app",
      sessionId: "sess-1",
    });

    await host.handleWebviewMessage({
      command: "desktopClosePane",
      paneId: layout.panes[1].paneId,
    });

    // Pane closed but the session stays in the tree — the tunnel survives
    // (scenario 18); only deleting the session releases it.
    expect(fwd.releaseSession).not.toHaveBeenCalled();
    expect(fwd.acquire).toHaveBeenCalledWith(
      "prod",
      "http://localhost:5173/app",
      "sess-1",
    );
  });

  it("desktopDeleteSession releases the deleted session's tunnels", async () => {
    const { host } = createHost();
    const fwd = (host as unknown as HostWithFwd).portForwardManager;

    await host.handleWebviewMessage({
      command: "desktopDeleteSession",
      sessionId: "s1",
    });

    expect(fwd.releaseSession).toHaveBeenCalledWith("s1");
  });

  it("dispose tears down the port forward manager", async () => {
    const { host } = createHost();
    const fwd = (host as unknown as HostWithFwd).portForwardManager;

    await host.dispose();

    expect(fwd.dispose).toHaveBeenCalled();
  });

  // Remote SSO login (spec scenario 8): the daemon's callback server listens on
  // the remote 127.0.0.1, so the desktop must forward the callback port over
  // SSH and open the REWRITTEN auth URL in the browser — opening the raw URL
  // redirects to an empty local port and the login hangs.
  const remoteAuthUrl =
    "https://sso.example.test/login?client_id=x&callback_url=http%3A%2F%2F127.0.0.1%3A8765";
  const forwardedAuthUrl =
    "https://sso.example.test/login?client_id=x&callback_url=http%3A%2F%2F127.0.0.1%3A3456";
  async function selectRemoteHost(): Promise<DesktopHost> {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host } = createHost();
    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });
    return host;
  }

  it("remote authUrl forwards the callback port and opens the rewritten URL", async () => {
    const host = await selectRemoteHost();
    const fwd = (host as unknown as HostWithFwd).portForwardManager;
    fwd.forwardAuthCallback.mockResolvedValue({
      authUrl: forwardedAuthUrl,
      close: vi.fn(),
    });

    h.authUrlHandler?.({ url: remoteAuthUrl });

    await vi.waitFor(() =>
      expect(fwd.forwardAuthCallback).toHaveBeenCalledWith(
        "prod",
        remoteAuthUrl,
      ),
    );
    expect(shell.openExternal).toHaveBeenCalledWith(forwardedAuthUrl);
  });

  it("handleLogin closes the callback tunnel once the login settles", async () => {
    const host = await selectRemoteHost();
    const fwd = (host as unknown as HostWithFwd).portForwardManager;
    const close = vi.fn();
    fwd.forwardAuthCallback.mockResolvedValue({
      authUrl: forwardedAuthUrl,
      close,
    });
    h.authUrlHandler?.({ url: remoteAuthUrl });
    await vi.waitFor(() => expect(fwd.forwardAuthCallback).toHaveBeenCalled());

    await host.handleWebviewMessage({ command: "login" });

    // No orphan ssh process: the tunnel dies with the login request.
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("authUrl forward failure surfaces an error and does not open the browser", async () => {
    const host = await selectRemoteHost();
    const fwd = (host as unknown as HostWithFwd).portForwardManager;
    fwd.forwardAuthCallback.mockRejectedValue(
      new Error("ssh: command not found"),
    );

    h.authUrlHandler?.({ url: remoteAuthUrl });

    await vi.waitFor(() => expect(fwd.forwardAuthCallback).toHaveBeenCalled());
    await vi.waitFor(() => expect(shell.openExternal).not.toHaveBeenCalled());
  });

  // MCP 授权页（spec ecosystem/mcp.md 场景 37）：回调监听在**远端** 127.0.0.1，
  // 本机浏览器够不到 —— 先把回调端口经 SSH 转出来，再把**原样**的地址交给浏览器
  // （redirect_uri 就是 DCR 注册的那个串，远端回调服务器还按 Host 头校验它）。
  const mcpAuthUrl =
    "https://as.example.com/authorize?client_id=wave&state=abc" +
    "&redirect_uri=http%3A%2F%2F127.0.0.1%3A41234%2Fcallback";

  async function selectRemoteHostForMcp() {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const created = createHost();
    await created.host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });
    return created;
  }

  it("remote MCP authorization forwards the callback port, URL opened unchanged", async () => {
    const { host } = await selectRemoteHostForMcp();
    const fwd = (host as unknown as HostWithFwd).portForwardManager;

    await host.handleWebviewMessage({
      command: "openExternal",
      kind: "mcp-auth",
      serverName: "plane",
      url: mcpAuthUrl,
    });

    expect(fwd.forwardMcpCallback).toHaveBeenCalledWith("prod", mcpAuthUrl);
    expect(shell.openExternal).toHaveBeenCalledWith(mcpAuthUrl);
  });

  it("a callback port that cannot be forwarded is reported to the row, not opened", async () => {
    const { host, sent } = await selectRemoteHostForMcp();
    const fwd = (host as unknown as HostWithFwd).portForwardManager;
    const failure =
      "本机 41234 端口已被占用，无法把授权回调转发到这里；可在这一行改用粘贴回调完成授权";
    fwd.forwardMcpCallback.mockRejectedValueOnce(new Error(failure));

    await host.handleWebviewMessage({
      command: "openExternal",
      kind: "mcp-auth",
      serverName: "plane",
      url: mcpAuthUrl,
    });

    expect(shell.openExternal).not.toHaveBeenCalled();
    // 那一行据此立刻展开粘贴框，不用等满 5 分钟（场景 37 / 31）。
    // `url` 是 webview 侧的过期判据（重新授权换了地址时旧回复要丢掉）：漏发它
    // 会让每一句失败都被当成过期回复丢掉，而两边测试都还是绿的。
    expect(sent("mcpAuthForwardFailed")).toEqual([
      expect.objectContaining({
        command: "mcpAuthForwardFailed",
        serverName: "plane",
        url: mcpAuthUrl,
        error: failure,
      }),
    ]);
  });

  it("a local session opens an MCP authorization URL without a tunnel", async () => {
    const { host } = createHost();
    const fwd = (host as unknown as HostWithFwd).portForwardManager;

    await host.handleWebviewMessage({
      command: "openExternal",
      kind: "mcp-auth",
      serverName: "plane",
      url: mcpAuthUrl,
    });

    expect(fwd.forwardMcpCallback).not.toHaveBeenCalled();
    expect(shell.openExternal).toHaveBeenCalledWith(mcpAuthUrl);
  });

  it("a remote URL with no loopback callback is opened as-is", async () => {
    const { host } = await selectRemoteHostForMcp();
    const fwd = (host as unknown as HostWithFwd).portForwardManager;

    await host.handleWebviewMessage({
      command: "openExternal",
      kind: "mcp-auth",
      serverName: "plane",
      url: "https://as.example.com/authorize?client_id=wave&state=abc",
    });

    expect(fwd.forwardMcpCallback).not.toHaveBeenCalled();
    expect(shell.openExternal).toHaveBeenCalledWith(
      "https://as.example.com/authorize?client_id=wave&state=abc",
    );
  });
});

// ---------------------------------------------------------------------------
// file panel (spec 文件面板 scenarios: local/remote reads, truncation, images)
// ---------------------------------------------------------------------------

describe("file panel", () => {
  function seedLocalFile(p: string, content: string | Buffer) {
    h.files.set(p, content);
    h.existingPaths.add(p);
  }

  // ── 目录树（spec desktop-file-panel.md「文件面板工作区目录树」）──

  it("desktopListDirectory lists one level through the host's client and echoes the path", async () => {
    const { host, sent } = await readyHost();
    h.dirEntriesResults.push({
      resolvedPath: "/work/a",
      entries: [
        { name: "src", type: "dir" },
        { name: "README.md", type: "file" },
      ],
      total: 2,
    });

    await host.handleWebviewMessage({
      command: "desktopListDirectory",
      path: "/work/a",
    });

    // Ordering / junk filtering / the per-level cap all live behind this RPC,
    // so the host is a pass-through — local and remote cannot drift.
    expect(
      h.clientRequests.some(
        (r) =>
          r.method === "listDirectoryEntries" &&
          (r.params as { dir?: string })?.dir === "/work/a",
      ),
    ).toBe(true);
    expect(sent("desktopDirEntries")).toEqual([
      {
        command: "desktopDirEntries",
        paneId: "pane-1",
        path: "/work/a",
        entries: [
          { name: "src", type: "dir" },
          { name: "README.md", type: "file" },
        ],
        total: 2,
      },
    ]);
  });

  it("desktopListDirectory replies a retryable error instead of an empty level", async () => {
    const { host, sent } = await readyHost();
    h.dirEntriesResults.push(new Error("目录不存在或不可读：/gone"));

    await host.handleWebviewMessage({
      command: "desktopListDirectory",
      path: "/gone",
    });

    // No `entries: []` — an empty level would render as 「空目录」, which is a
    // different fact from "we could not read it".
    expect(sent("desktopDirEntries")).toEqual([
      {
        command: "desktopDirEntries",
        paneId: "pane-1",
        path: "/gone",
        error: "目录不存在或不可读：/gone",
      },
    ]);
  });

  it("desktopListDirectory on a remote pane lists through that host's connection", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, sent } = createHost();
    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });
    h.dirEntriesResults.push({
      resolvedPath: "/remote/repo/src",
      entries: [{ name: "main.ts", type: "file" }],
      total: 1,
    });

    await host.handleWebviewMessage({
      command: "desktopListDirectory",
      path: "/remote/repo/src",
    });

    // The remote level comes over the daemon tunnel, not an ssh shell of its own
    // — the same channel the session's own RPCs use (scenario 8).
    expect(
      h.clientRequests.some(
        (r) =>
          r.method === "listDirectoryEntries" &&
          (r.params as { dir?: string })?.dir === "/remote/repo/src",
      ),
    ).toBe(true);
    expect(sent("desktopDirEntries")).toEqual([
      {
        command: "desktopDirEntries",
        paneId: "pane-1",
        path: "/remote/repo/src",
        entries: [{ name: "main.ts", type: "file" }],
        total: 1,
      },
    ]);
  });

  it("openFile reads a local text file and pushes desktopFileContent", async () => {
    const { host, sent } = await readyHost();
    seedLocalFile("/work/a/src.ts", "const x = 1;\nconst y = 2;\n");

    await host.handleWebviewMessage({
      command: "openFile",
      path: "/work/a/src.ts",
      startLine: 2,
      endLine: 2,
    });

    expect(sent("desktopFileContent")).toEqual([
      {
        command: "desktopFileContent",
        paneId: "pane-1",
        fileView: {
          path: "/work/a/src.ts",
          host: "local",
          content: "const x = 1;\nconst y = 2;\n",
          truncated: false,
          totalLines: 2,
          startLine: 2,
          endLine: 2,
          // 整份文件读到 + 路径在会话工作目录内 → 面板内可编辑（保存要用这个
          // hash 做乐观并发校验）。
          contentHash: createHash("sha256")
            .update("const x = 1;\nconst y = 2;\n")
            .digest("hex"),
          editable: true,
        },
      },
    ]);
  });

  it("openFile truncates text files past the line cap and still reports the total", async () => {
    const { host, sent } = await readyHost();
    const content = `${"a\n".repeat(REMOTE_FILE_MAX_LINES)}b`; // 2001 lines
    seedLocalFile("/work/a/big.log", content);

    await host.handleWebviewMessage({
      command: "openFile",
      path: "/work/a/big.log",
    });

    const fv = lastFileView(sent("desktopFileContent"));
    expect(fv).toMatchObject({
      truncated: true,
      totalLines: REMOTE_FILE_MAX_LINES + 1,
    });
    expect(fv.content).toBe(`a\n`.repeat(REMOTE_FILE_MAX_LINES - 1) + "a");
  });

  it("openFile truncates files past the byte cap without a line count", async () => {
    const { host, sent } = await readyHost();
    seedLocalFile("/work/a/huge.txt", "x".repeat(REMOTE_FILE_MAX_BYTES + 5));

    await host.handleWebviewMessage({
      command: "openFile",
      path: "/work/a/huge.txt",
    });

    const fv = lastFileView(sent("desktopFileContent"));
    expect(fv).toMatchObject({ truncated: true });
    expect(fv.totalLines).toBeUndefined();
    expect((fv.content as string).length).toBe(REMOTE_FILE_MAX_BYTES);
  });

  it("openFile inlines a local image as base64", async () => {
    const { host, sent } = await readyHost();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    seedLocalFile("/work/a/icon.png", png);

    await host.handleWebviewMessage({
      command: "openFile",
      path: "/work/a/icon.png",
    });

    const fv = lastFileView(sent("desktopFileContent"));
    expect(fv).toMatchObject({
      path: "/work/a/icon.png",
      host: "local",
      imageBase64: `data:image/png;base64,${png.toString("base64")}`,
    });
  });

  it("openFile reports NUL-containing files as binary without a system message", async () => {
    const { host, sent } = await readyHost();
    seedLocalFile("/work/a/font.bin", "abc\x00def");
    const msgsBefore = sent("appendMessage").length;

    await host.handleWebviewMessage({
      command: "openFile",
      path: "/work/a/font.bin",
    });

    const fv = lastFileView(sent("desktopFileContent"));
    expect(fv).toMatchObject({
      path: "/work/a/font.bin",
      host: "local",
      error: "二进制文件无法在面板中显示",
    });
    expect(sent("appendMessage").length).toBe(msgsBefore);
  });

  it("openFile pushes a panel error for a missing file (no system message)", async () => {
    const { host, sent } = await readyHost();
    const msgsBefore = sent("appendMessage").length;

    await host.handleWebviewMessage({
      command: "openFile",
      path: "/work/a/nope.ts",
    });

    const fv = lastFileView(sent("desktopFileContent"));
    expect(fv).toMatchObject({
      path: "/work/a/nope.ts",
      host: "local",
      error: "文件不存在：/work/a/nope.ts",
      // 「路径已不在」标出来，面板才好把标签标成不可用而不是给一条错误横幅
      // （spec desktop-file-panel.md 场景 13）。
      missing: true,
    });
    expect(sent("appendMessage").length).toBe(msgsBefore);
  });

  it("openFile rejects directories with a panel error", async () => {
    const { host, sent } = await readyHost();
    h.existingPaths.add("/work/a/subdir");
    h.dirPaths.add("/work/a/subdir");

    await host.handleWebviewMessage({
      command: "openFile",
      path: "/work/a/subdir",
    });

    const fv = lastFileView(sent("desktopFileContent"));
    expect(fv).toMatchObject({ error: "无法在面板中显示目录" });
  });

  it("previewImage routes an image through the file panel", async () => {
    const { host, sent } = await readyHost();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    seedLocalFile("/work/a/logo.png", png);

    await host.handleWebviewMessage({
      command: "previewImage",
      path: "/work/a/logo.png",
    });

    const fv = lastFileView(sent("desktopFileContent"));
    expect(fv).toMatchObject({
      path: "/work/a/logo.png",
      imageBase64: `data:image/png;base64,${png.toString("base64")}`,
    });
  });

  it("openFile on a remote pane reads via ssh and maps the result", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, sent } = createHost();
    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });

    await host.handleWebviewMessage({
      command: "openFile",
      path: "/remote/src.ts",
      startLine: 5,
      endLine: 10,
    });

    expect(vi.mocked(readRemoteFile)).toHaveBeenCalledWith(
      "prod",
      "/remote/src.ts",
    );
    const fv = lastFileView(sent("desktopFileContent"));
    expect(fv).toMatchObject({
      path: "/remote/src.ts",
      host: "prod",
      content: "remote content",
      startLine: 5,
      endLine: 10,
    });
  });

  it("openFile on a remote pane maps an image result to base64", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, sent } = createHost();
    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });
    vi.mocked(readRemoteFile).mockResolvedValueOnce({
      type: "image",
      mime: "image/png",
      imageBase64: "data:image/png;base64,aGVsbG8=",
    });

    await host.handleWebviewMessage({
      command: "openFile",
      path: "/remote/pic.png",
    });

    const fv = lastFileView(sent("desktopFileContent"));
    expect(fv).toMatchObject({
      path: "/remote/pic.png",
      host: "prod",
      imageBase64: "data:image/png;base64,aGVsbG8=",
    });
  });

  it("openFile on a remote pane maps ssh read failures to a panel error", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, sent } = createHost();
    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });
    vi.mocked(readRemoteFile).mockRejectedValueOnce(
      new Error("远端文件不存在：/remote/nope.ts"),
    );

    await host.handleWebviewMessage({
      command: "openFile",
      path: "/remote/nope.ts",
    });

    const fv = lastFileView(sent("desktopFileContent"));
    expect(fv).toMatchObject({
      path: "/remote/nope.ts",
      host: "prod",
      error: "远端文件不存在：/remote/nope.ts",
      // 远端 exit 3 也归到「路径已不在」（remoteCli.ts 的措辞）。
      missing: true,
    });
  });

  it("desktopOpenFileExternal opens the path in the OS default app", async () => {
    const { host } = await readyHost();

    await host.handleWebviewMessage({
      command: "desktopOpenFileExternal",
      path: "/work/a/src.ts",
    });

    expect(shell.openPath).toHaveBeenCalledWith("/work/a/src.ts");
  });

  it("desktopOpenFileExternal reports open failures as a system message", async () => {
    const { host, sent } = await readyHost();
    vi.mocked(shell.openPath).mockResolvedValueOnce("no app registered");

    await host.handleWebviewMessage({
      command: "desktopOpenFileExternal",
      path: "/work/a/src.ts",
    });

    expect(
      sent("appendMessage").some((m) =>
        JSON.stringify(m).includes("打开文件失败: no app registered"),
      ),
    ).toBe(true);
  });

  // spec core/send-user-file-tool.md 用户故事「可执行文件不让打开」：消息层不给
  // 入口是一层，宿主这道闸门是另一层 —— 请求真到了这里也必须拒绝。
  it("desktopOpenFileExternal refuses to launch an executable", async () => {
    const { host, sent } = await readyHost();
    vi.mocked(shell.openPath).mockClear();

    await host.handleWebviewMessage({
      command: "desktopOpenFileExternal",
      path: "/work/a/setup.exe",
    });

    expect(shell.openPath).not.toHaveBeenCalled();
    expect(
      sent("appendMessage").some((m) =>
        JSON.stringify(m).includes("出于安全，不打开可执行文件"),
      ),
    ).toBe(true);
  });

  // ---- 面板内编辑与保存（spec desktop-file-panel.md「文件面板内编辑与保存」）----
  // 路径与相邻用例一样用原样字符串：mock 的 key 就是消息里的 path，宿主内部
  // 的 realpath / path.resolve 只用于两端比较，不参与 key 匹配。

  const sha = (text: string | Buffer) =>
    createHash("sha256").update(text).digest("hex");

  const saveFile = (
    host: Awaited<ReturnType<typeof readyHost>>["host"],
    msg: Record<string, unknown>,
  ) =>
    host.handleWebviewMessage({
      command: "desktopSaveFile",
      requestId: "save-1",
      ...msg,
    } as Parameters<typeof host.handleWebviewMessage>[0]);

  it("desktopSaveFile writes the draft atomically and replies with the new hash", async () => {
    const { host, sent } = await readyHost();
    seedLocalFile("/work/a/src.ts", "alpha one");

    await saveFile(host, {
      path: "/work/a/src.ts",
      content: "alpha two",
      contentHash: sha("alpha one"),
    });

    expect(sent("desktopFileSaveResult")).toEqual([
      {
        command: "desktopFileSaveResult",
        paneId: "pane-1",
        requestId: "save-1",
        status: "saved",
        contentHash: sha("alpha two"),
      },
    ]);
    expect(h.files.get("/work/a/src.ts")).toBe("alpha two");
    // 同目录临时文件已经 rename 掉，不留在磁盘上。
    expect([...h.files.keys()].some((p) => p.includes("wave-save"))).toBe(
      false,
    );
  });

  it("desktopSaveFile refuses a panel that has no hash for the file", async () => {
    const { host, sent } = await readyHost();
    seedLocalFile("/work/a/big.log", "alpha");

    await saveFile(host, {
      path: "/work/a/big.log",
      content: "beta",
      contentHash: undefined,
    });

    expect(sent("desktopFileSaveResult")).toEqual([
      {
        command: "desktopFileSaveResult",
        paneId: "pane-1",
        requestId: "save-1",
        status: "denied",
        message: "该文件不支持在面板内编辑",
      },
    ]);
    expect(h.files.get("/work/a/big.log")).toBe("alpha");
  });

  it("desktopSaveFile refuses a remote pane (remote panels stay read-only)", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, sent } = createHost();
    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });

    await saveFile(host, {
      path: "/remote/src.ts",
      content: "beta",
      contentHash: sha("alpha"),
    });

    expect(sent("desktopFileSaveResult")).toEqual([
      {
        command: "desktopFileSaveResult",
        paneId: "pane-1",
        requestId: "save-1",
        status: "denied",
        message: "远端会话的文件不能在面板内保存",
      },
    ]);
  });

  it("desktopSaveFile refuses a path outside the session workdir", async () => {
    const { host, sent } = await readyHost();
    seedLocalFile("/etc/passwd", "alpha");

    await saveFile(host, {
      path: "/etc/passwd",
      content: "beta",
      contentHash: sha("alpha"),
    });

    expect(sent("desktopFileSaveResult")).toEqual([
      {
        command: "desktopFileSaveResult",
        paneId: "pane-1",
        requestId: "save-1",
        status: "denied",
        message: "该文件在会话工作目录之外，不能保存",
      },
    ]);
    expect(h.files.get("/etc/passwd")).toBe("alpha");
  });

  it("a symlink inside the workdir is neither editable nor writable", async () => {
    const { host, sent } = await readyHost();
    // workdir 里放一个指向外部的软链：两端 realpath 一比就露馅。
    seedLocalFile("/work/a/link.ts", "alpha");
    seedLocalFile("/tmp/evil.ts", "alpha");
    h.realpaths.set("/work/a/link.ts", "/tmp/evil.ts");

    await host.handleWebviewMessage({
      command: "openFile",
      path: "/work/a/link.ts",
    });

    expect(lastFileView(sent("desktopFileContent"))).toMatchObject({
      editable: false,
    });

    await saveFile(host, {
      path: "/work/a/link.ts",
      content: "beta",
      contentHash: sha("alpha"),
    });

    expect(sent("desktopFileSaveResult").at(-1)).toMatchObject({
      status: "denied",
      message: "该文件在会话工作目录之外，不能保存",
    });
    expect(h.files.get("/tmp/evil.ts")).toBe("alpha");
  });

  it("desktopSaveFile reports a disappeared file as a conflict", async () => {
    const { host, sent } = await readyHost();

    await saveFile(host, {
      path: "/work/a/gone.ts",
      content: "beta",
      contentHash: sha("alpha"),
    });

    expect(sent("desktopFileSaveResult")).toEqual([
      {
        command: "desktopFileSaveResult",
        paneId: "pane-1",
        requestId: "save-1",
        status: "conflict",
        message: "文件已被删除，无法保存",
      },
    ]);
  });

  it("desktopSaveFile refuses to overwrite a disk copy that moved on", async () => {
    const { host, sent } = await readyHost();
    // 面板读到的是 "alpha one"，磁盘已经是 agent 改过的 "alpha two"。
    seedLocalFile("/work/a/src.ts", "alpha two");

    await saveFile(host, {
      path: "/work/a/src.ts",
      content: "alpha mine",
      contentHash: sha("alpha one"),
    });

    expect(sent("desktopFileSaveResult")).toEqual([
      {
        command: "desktopFileSaveResult",
        paneId: "pane-1",
        requestId: "save-1",
        status: "conflict",
        message: "文件已在磁盘上更新",
        // 冲突时回磁盘上的 hash：webview 拿它当「覆盖」的基底。
        contentHash: sha("alpha two"),
      },
    ]);
    expect(h.files.get("/work/a/src.ts")).toBe("alpha two");
  });

  it("desktopSaveFile surfaces a write failure and leaves no temp file behind", async () => {
    const { host, sent } = await readyHost();
    seedLocalFile("/work/a/src.ts", "alpha one");
    h.writeFileError = Object.assign(new Error("EACCES: permission denied"), {
      code: "EACCES",
    });

    await saveFile(host, {
      path: "/work/a/src.ts",
      content: "alpha two",
      contentHash: sha("alpha one"),
    });

    expect(sent("desktopFileSaveResult")).toEqual([
      {
        command: "desktopFileSaveResult",
        paneId: "pane-1",
        requestId: "save-1",
        status: "error",
        message: "保存失败：没有写入权限",
      },
    ]);
    expect(h.files.get("/work/a/src.ts")).toBe("alpha one");
    expect([...h.files.keys()].some((p) => p.includes("wave-save"))).toBe(
      false,
    );
  });

  it("openFile marks a file outside the workdir as read-only", async () => {
    const { host, sent } = await readyHost();
    seedLocalFile("/tmp/notes.txt", "alpha");

    await host.handleWebviewMessage({
      command: "openFile",
      path: "/tmp/notes.txt",
    });

    expect(lastFileView(sent("desktopFileContent"))).toMatchObject({
      editable: false,
    });
  });

  it("openFile marks a truncated file as read-only (no write-back of a partial read)", async () => {
    const { host, sent } = await readyHost();
    seedLocalFile("/work/a/huge.txt", "x".repeat(REMOTE_FILE_MAX_BYTES + 5));

    await host.handleWebviewMessage({
      command: "openFile",
      path: "/work/a/huge.txt",
    });

    const fv = lastFileView(sent("desktopFileContent"));
    expect(fv).toMatchObject({ truncated: true, editable: false });
    expect(fv.contentHash).toBeUndefined();
  });
});

// spec: docs/specs/desktop/desktop-preview.md「本地 HTML 文件预览」— the host
// re-hosts a .html file on the (mocked) loopback server and replies with its
// URL keyed by requestId; errors reply with `error` so the webview falls back
// to the file panel (scenario 4). Remote sessions get the same
// directory-level re-hosting: the remote parent dir is the serve root and the
// loopback server pulls each requested file over ssh on demand (scenario 3).
describe("html preview (desktopPreviewFile)", () => {
  it("local file: serves the file's own directory and replies with the URL", async () => {
    const { host, sent } = await readyHost();
    h.files.set("/work/a/report.html", "<html>ok</html>");
    h.existingPaths.add("/work/a/report.html");

    await host.handleWebviewMessage({
      command: "desktopPreviewFile",
      path: "/work/a/report.html",
      requestId: "req-1",
    });

    // The root is the file's parent dir (relative css/js/img resolve).
    expect(htmlPreviewMock.acquire).toHaveBeenCalledWith(
      "pane-1",
      "/work/a",
      "/work/a/report.html",
      "/work/a/report.html",
    );
    expect(sent("desktopPreviewFileResult")).toEqual([
      {
        command: "desktopPreviewFileResult",
        paneId: "pane-1",
        requestId: "req-1",
        url: "http://127.0.0.1:45000/report.html",
      },
    ]);
  });

  it("missing local file replies with an error (webview falls back)", async () => {
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "desktopPreviewFile",
      path: "/work/a/nope.html",
      requestId: "req-2",
    });

    expect(htmlPreviewMock.acquire).not.toHaveBeenCalled();
    expect(sent("desktopPreviewFileResult")).toEqual([
      {
        command: "desktopPreviewFileResult",
        paneId: "pane-1",
        requestId: "req-2",
        error: "文件不存在：/work/a/nope.html",
      },
    ]);
  });

  it("a directory path is not previewable (isFile gate)", async () => {
    const { host, sent } = await readyHost();
    h.existingPaths.add("/work/a/site");
    h.dirPaths.add("/work/a/site");

    await host.handleWebviewMessage({
      command: "desktopPreviewFile",
      path: "/work/a/site",
      requestId: "req-dir",
    });

    expect(htmlPreviewMock.acquire).not.toHaveBeenCalled();
    expect(sent("desktopPreviewFileResult").at(-1)).toMatchObject({
      requestId: "req-dir",
      error: "文件不存在：/work/a/site",
    });
  });

  it("remote file: validates via ssh, then serves the remote directory (no local cache)", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, sent } = createHost();
    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });
    vi.mocked(readRemoteFile).mockResolvedValueOnce({
      type: "text",
      mime: "text/html",
      contentBase64: Buffer.from("<html>remote</html>").toString("base64"),
      truncated: false,
    });

    await host.handleWebviewMessage({
      command: "desktopPreviewFile",
      path: "/remote/site/report.html",
      requestId: "req-3",
    });

    expect(vi.mocked(readRemoteFile)).toHaveBeenCalledWith(
      "prod",
      "/remote/site/report.html",
    );
    // Directory-level re-hosting: the serve root is the remote parent dir and
    // the loopback server pulls the html + its relative resources over ssh on
    // demand — nothing is cached under userData (refresh re-reads the latest
    // remote bytes).
    expect(htmlPreviewMock.acquire).not.toHaveBeenCalled();
    expect(htmlPreviewMock.acquireRemote).toHaveBeenCalledWith(
      "pane-1",
      "prod",
      "/remote/site",
      "/remote/site/report.html",
      "/remote/site/report.html",
    );
    expect(
      [...h.files.keys()].filter((p) => p.includes("html-preview-cache")),
    ).toEqual([]);
    expect(sent("desktopPreviewFileResult").at(-1)).toMatchObject({
      requestId: "req-3",
      url: "http://127.0.0.1:45000/report.html",
    });
  });

  it("remote same-basename files in different dirs use distinct serve roots", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host } = createHost();
    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });
    vi.mocked(readRemoteFile).mockResolvedValue({
      type: "text",
      mime: "text/html",
      contentBase64: Buffer.from("x").toString("base64"),
      truncated: false,
    });

    await host.handleWebviewMessage({
      command: "desktopPreviewFile",
      path: "/remote/a/index.html",
      requestId: "r1",
    });
    await host.handleWebviewMessage({
      command: "desktopPreviewFile",
      path: "/remote/b/index.html",
      requestId: "r2",
    });

    const roots = htmlPreviewMock.acquireRemote.mock.calls.map((c) => c[2]);
    expect(roots).toEqual(["/remote/a", "/remote/b"]);
  });

  it("remote binary or oversized files reply with an error", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, sent } = createHost();
    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });
    vi.mocked(readRemoteFile).mockResolvedValueOnce({
      type: "image",
      mime: "image/png",
      imageBase64: "data:image/png;base64,aGVsbG8=",
    });

    await host.handleWebviewMessage({
      command: "desktopPreviewFile",
      path: "/remote/pic.png",
      requestId: "req-4",
    });

    expect(htmlPreviewMock.acquire).not.toHaveBeenCalled();
    expect(sent("desktopPreviewFileResult").at(-1)).toMatchObject({
      requestId: "req-4",
      error: "该文件不是可预览的 HTML 文本",
    });

    vi.mocked(readRemoteFile).mockResolvedValueOnce({
      type: "text",
      mime: "text/html",
      contentBase64: Buffer.from("x").toString("base64"),
      truncated: true,
    });
    await host.handleWebviewMessage({
      command: "desktopPreviewFile",
      path: "/remote/big.html",
      requestId: "req-5",
    });
    expect(sent("desktopPreviewFileResult").at(-1)).toMatchObject({
      requestId: "req-5",
      error: "文件过大，无法预览",
    });
  });

  it("desktopPreviewFileRelease forwards pane + path to the server", async () => {
    const { host } = await readyHost();

    await host.handleWebviewMessage({
      command: "desktopPreviewFileRelease",
      path: "/work/a/report.html",
    });

    expect(htmlPreviewMock.release).toHaveBeenCalledWith(
      "pane-1",
      "/work/a/report.html",
    );
  });

  it("release without a path is ignored (no crash)", async () => {
    const { host } = await readyHost();

    await host.handleWebviewMessage({
      command: "desktopPreviewFileRelease",
    });

    expect(htmlPreviewMock.release).not.toHaveBeenCalled();
  });
});

// spec: docs/specs/desktop/desktop-preview.md「HTML 预览的源码视图」— the pane's
// source view asks the host for the file's text. Deliberately the file panel's
// own read path: a local pane reads fs, a remote pane goes through that session's
// host, and the 2 MB / 2000-line cap is the same one (>truncated) the panel uses,
// so the code next to the rendered page is the code the panel would show.
describe("preview source view (desktopPreviewSource)", () => {
  const seed = (p: string, content: string | Buffer) => {
    h.files.set(p, content);
    h.existingPaths.add(p);
  };

  it("local file: replies with the text and echoes requestId", async () => {
    const { host, sent } = await readyHost();
    seed("/work/a/index.html", "<h1>hi</h1>\n");

    await host.handleWebviewMessage({
      command: "desktopPreviewSource",
      path: "/work/a/index.html",
      requestId: "src-1",
    });

    expect(sent("desktopPreviewSourceResult")).toEqual([
      {
        command: "desktopPreviewSourceResult",
        paneId: "pane-1",
        requestId: "src-1",
        path: "/work/a/index.html",
        content: "<h1>hi</h1>\n",
        truncated: false,
      },
    ]);
  });

  it("over the read cap: content is the head and truncated is the host's verdict", async () => {
    const { host, sent } = await readyHost();
    seed("/work/a/huge.html", "x".repeat(REMOTE_FILE_MAX_BYTES + 5));

    await host.handleWebviewMessage({
      command: "desktopPreviewSource",
      path: "/work/a/huge.html",
      requestId: "src-2",
    });

    const reply = sent("desktopPreviewSourceResult").at(-1);
    expect(reply).toMatchObject({
      requestId: "src-2",
      truncated: true,
    });
    expect(reply?.content).toHaveLength(REMOTE_FILE_MAX_BYTES);
  });

  it("missing file replies with an error (the pane renders it)", async () => {
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "desktopPreviewSource",
      path: "/work/a/gone.html",
      requestId: "src-3",
    });

    expect(sent("desktopPreviewSourceResult").at(-1)).toMatchObject({
      requestId: "src-3",
      error: "文件不存在：/work/a/gone.html",
    });
  });

  it("remote session: reads over that session's host, not the local disk", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, sent } = createHost();
    await host.handleWebviewMessage({
      command: "desktopSelectHost",
      host: "prod",
    });
    vi.mocked(readRemoteFile).mockResolvedValueOnce({
      type: "text",
      mime: "text/html",
      contentBase64: Buffer.from("<p>remote</p>").toString("base64"),
      truncated: false,
      totalLines: 1,
    });

    await host.handleWebviewMessage({
      command: "desktopPreviewSource",
      path: "/remote/site/index.html",
      requestId: "src-4",
    });

    expect(vi.mocked(readRemoteFile)).toHaveBeenCalledWith(
      "prod",
      "/remote/site/index.html",
    );
    expect(sent("desktopPreviewSourceResult").at(-1)).toMatchObject({
      requestId: "src-4",
      content: "<p>remote</p>",
      truncated: false,
    });
  });

  it("a binary file replies with the reader's error instead of empty content", async () => {
    const { host, sent } = await readyHost();
    seed("/work/a/blob.html", Buffer.from([0x3c, 0x00, 0x3e]));

    await host.handleWebviewMessage({
      command: "desktopPreviewSource",
      path: "/work/a/blob.html",
      requestId: "src-5",
    });

    expect(sent("desktopPreviewSourceResult").at(-1)).toMatchObject({
      requestId: "src-5",
      error: "二进制文件无法在面板中显示",
    });
  });
});

describe("desktopGetWorkspaceDiff (diff panel)", () => {
  it("asks the CLI on the pane's host and echoes paneId + requestId", async () => {
    const { host, send } = await readyHost();
    h.workspaceDiffResult = {
      kind: "ok",
      base: {
        label: "origin/main",
        sha: "base123",
        kind: "default-branch",
        ref: "refs/remotes/origin/main",
      },
      scope: {
        kind: "commit",
        sha: "abc",
        shortSha: "abc",
        subject: "one commit",
      },
      commits: [],
      files: [],
    };

    await host.handleWebviewMessage({
      command: "desktopGetWorkspaceDiff",
      commit: "abc",
      requestId: 7,
    });

    // The workdir and the selected commit travel in one request; the diff runs
    // wherever the session's CLI runs, so a remote pane needs no ssh here.
    expect(h.clientRequests).toContainEqual({
      method: "getWorkspaceDiff",
      params: { workdir: "/work/a", commit: "abc" },
    });
    // A reply that lost its requestId can never be dropped as stale, and one
    // without a paneId cannot be routed — both silently freeze the panel.
    const reply = send.mock.calls
      .map(([, msg]) => msg as Record<string, unknown>)
      .find((msg) => msg.command === "desktopWorkspaceDiff");
    expect(reply).toMatchObject({ requestId: 7 });
    expect(typeof reply?.paneId).toBe("string");
    expect(reply?.result).toMatchObject({ scope: { kind: "commit" } });
  });

  it("omits the commit for a whole-range query", async () => {
    const { host } = await readyHost();
    h.workspaceDiffResult = { kind: "ok", base: null, commits: [], files: [] };

    await host.handleWebviewMessage({ command: "desktopGetWorkspaceDiff" });

    expect(h.clientRequests).toContainEqual({
      method: "getWorkspaceDiff",
      params: { workdir: "/work/a" },
    });
  });

  it("keeps measuring the session's workspace after a bash `cd`", async () => {
    const { host } = await readyHost();
    h.workspaceDiffResult = { kind: "ok", base: null, commits: [], files: [] };
    const agent = lastAgent();
    // The shell moved into a subdirectory (and could have moved into a nested
    // repo / worktree); the panel must stay on the session's workspace.
    agent.currentWorkdir = "/work/a/packages/webview";

    await host.handleWebviewMessage({ command: "desktopGetWorkspaceDiff" });

    expect(h.clientRequests).toContainEqual({
      method: "getWorkspaceDiff",
      params: { workdir: "/work/a" },
    });
  });

  it("follows the session into a worktree (EnterWorktree is a real relocation)", async () => {
    const { host } = await readyHost();
    h.workspaceDiffResult = { kind: "ok", base: null, commits: [], files: [] };
    const agent = lastAgent();
    agent.sessionCwd = "/work/a";
    agent.currentWorkdir = "/work/a/.wave/worktrees/feat";
    agent.workspaceRoot = "/work/a/.wave/worktrees/feat";

    await host.handleWebviewMessage({ command: "desktopGetWorkspaceDiff" });

    expect(h.clientRequests).toContainEqual({
      method: "getWorkspaceDiff",
      params: { workdir: "/work/a/.wave/worktrees/feat" },
    });
  });

  it("forwards the uncommitted viewing range to the CLI", async () => {
    const { host } = await readyHost();
    h.workspaceDiffResult = { kind: "ok", base: null, commits: [], files: [] };

    await host.handleWebviewMessage({
      command: "desktopGetWorkspaceDiff",
      scope: "uncommitted",
    });

    expect(h.clientRequests).toContainEqual({
      method: "getWorkspaceDiff",
      params: { workdir: "/work/a", scope: "uncommitted" },
    });
  });

  it("passes a transient git state through to the panel", async () => {
    const { host, send } = await readyHost();
    h.workspaceDiffResult = { kind: "transient", operation: "rebase" };

    await host.handleWebviewMessage({ command: "desktopGetWorkspaceDiff" });

    const reply = send.mock.calls
      .map(([, msg]) => msg as Record<string, unknown>)
      .find((msg) => msg.command === "desktopWorkspaceDiff");
    expect(reply?.result).toEqual({ kind: "transient", operation: "rebase" });
  });

  it("turns a failed diff request into the non-repo placeholder", async () => {
    const { host, send } = await readyHost();
    h.workspaceDiffError = new Error("Host unreachable");

    await host.handleWebviewMessage({ command: "desktopGetWorkspaceDiff" });

    const reply = send.mock.calls
      .map(([, msg]) => msg as Record<string, unknown>)
      .find((msg) => msg.command === "desktopWorkspaceDiff");
    expect(reply?.result).toEqual({ kind: "not-a-repo" });
  });

  /** 同一条 diff 在仓库里是十来个 git 进程（本仓实测 1.3–1.4s，单条 git
   *  ~170ms）。切一次会话、面板重开都会再问一次；同一范围连着问，不该让 git
   *  跑第二遍。 */
  const diffRequests = () =>
    h.clientRequests.filter((r) => r.method === "getWorkspaceDiff");

  it("reuses one reply for the same range across repeat asks", async () => {
    const { host } = await readyHost();
    h.workspaceDiffResult = { kind: "ok", base: null, commits: [], files: [] };

    await host.handleWebviewMessage({
      command: "desktopGetWorkspaceDiff",
      requestId: 1,
    });
    await host.handleWebviewMessage({
      command: "desktopGetWorkspaceDiff",
      requestId: 2,
    });

    expect(diffRequests()).toHaveLength(1);
  });

  it("keeps ranges apart: uncommitted is not the whole-range reply", async () => {
    const { host } = await readyHost();
    h.workspaceDiffResult = { kind: "ok", base: null, commits: [], files: [] };

    await host.handleWebviewMessage({ command: "desktopGetWorkspaceDiff" });
    await host.handleWebviewMessage({
      command: "desktopGetWorkspaceDiff",
      scope: "uncommitted",
    });

    expect(diffRequests()).toHaveLength(2);
  });

  it("a user-pressed refresh bypasses the memo", async () => {
    const { host } = await readyHost();
    h.workspaceDiffResult = { kind: "ok", base: null, commits: [], files: [] };

    await host.handleWebviewMessage({
      command: "desktopGetWorkspaceDiff",
      requestId: 1,
    });
    await host.handleWebviewMessage({
      command: "desktopGetWorkspaceDiff",
      requestId: 2,
      fresh: true,
    });

    // 那颗按钮在窗口内不能等于没点。
    expect(diffRequests()).toHaveLength(2);
  });

  it("drops the memo at a turn edge so the post-turn ask sees the new files", async () => {
    const { host } = await readyHost();
    h.workspaceDiffResult = { kind: "ok", base: null, commits: [], files: [] };
    await host.handleWebviewMessage({ command: "desktopGetWorkspaceDiff" });

    // 一个回合跑了，工作区此刻才真的变脏：回合边界之后面板再问一次，
    // 若还吃旧回包就会画出本回合之前的那份清单。
    const callbacks = lastAgent().callbacks;
    callbacks.onLoadingChange(true);
    callbacks.onLoadingChange(false);
    await host.handleWebviewMessage({ command: "desktopGetWorkspaceDiff" });

    expect(diffRequests()).toHaveLength(2);
  });

  it("does not memoise a failed request", async () => {
    const { host } = await readyHost();
    h.workspaceDiffError = new Error("Host unreachable");
    await host.handleWebviewMessage({
      command: "desktopGetWorkspaceDiff",
      requestId: 1,
    });

    h.workspaceDiffError = null;
    h.workspaceDiffResult = { kind: "ok", base: null, commits: [], files: [] };
    await host.handleWebviewMessage({
      command: "desktopGetWorkspaceDiff",
      requestId: 2,
    });

    // 一次失败不该让这个范围在窗口内一直显示「非 git 仓库」。
    expect(diffRequests()).toHaveLength(2);
  });
});

describe("notifyFullScreen (desktopFullScreen)", () => {
  it("pushes the window fullscreen state to the webview (window-global, no paneId)", async () => {
    const { host, sent } = await readyHost();

    host.notifyFullScreen(true);
    expect(sent("desktopFullScreen").at(-1)).toMatchObject({
      fullScreen: true,
    });

    host.notifyFullScreen(false);
    expect(sent("desktopFullScreen").at(-1)).toMatchObject({
      fullScreen: false,
    });
  });
});

// ---------------------------------------------------------------------------
// session rename (spec session-management.md「会话自定义标题（重命名）」)
// ---------------------------------------------------------------------------

describe("renameSession", () => {
  const entry = (
    sessionId: string,
    workdir: string,
    overrides: Record<string, unknown> = {},
  ) => ({
    sessionId,
    title: "旧标题",
    host: "local",
    workdir,
    cwd: workdir,
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    ...overrides,
  });

  /** readyHost + one live session bound to the sole pane under pool key s1. */
  async function readyWithLiveSession(workdir = "/work/a") {
    const ctx = await readyHost();
    const agent = lastAgent();
    agent.currentWorkdir = workdir;
    fireSessionId(agent, "s1");
    ctx.store.upsertSession(entry("s1", workdir));
    return { ...ctx, agent };
  }

  it("writes through the session's host with its workdir, updates the index and pushes the new title", async () => {
    const { host, store, sent } = await readyWithLiveSession();

    await host.handleWebviewMessage({
      command: "renameSession",
      sessionId: "s1",
      title: "  我的标题  ",
      requestId: "r1",
    });

    // 权威存储是会话文件：写盘经拥有该会话的主机、带上会话所在目录。
    expect(h.clientRequests).toContainEqual({
      method: "renameSession",
      params: { sessionId: "s1", workdir: "/work/a", title: "我的标题" },
    });
    // 索引同步（侧边栏/恢复后的头部都读它）。
    expect(
      store.getSessionIndex().find((e) => e.sessionId === "s1")?.title,
    ).toBe("我的标题");
    // 结果回传：ok + 原样带回顾问的 requestId/sessionId。
    expect(sent("sessionRenamed").at(-1)).toMatchObject({
      requestId: "r1",
      sessionId: "s1",
      title: "我的标题",
      ok: true,
    });
    // 侧边栏的快照刷新也带上新标题。
    const tree = sent("desktopSessionTree").at(-1);
    const titles = (
      tree?.groups as Array<{ sessions: Array<{ title: string }> }>
    )?.flatMap((g) => g.sessions.map((s) => s.title));
    expect(titles).toContain("我的标题");
  });

  it("pushes the new title into every pane showing that session (header contract)", async () => {
    const { host, sent } = await readyWithLiveSession();

    await host.handleWebviewMessage({
      command: "renameSession",
      sessionId: "s1",
      title: "新标题",
      requestId: "r1",
    });

    const pushed = sent("updateCurrentSession").at(-1);
    expect(pushed).toMatchObject({
      session: { id: "s1", customTitle: "新标题" },
    });
    expect(typeof pushed?.paneId).toBe("string");
  });

  it("renames a session that is only in the index (not live) via its recorded workdir", async () => {
    const { host, store, sent } = await readyHost();
    store.upsertSession(entry("index-only", "/work/index", { host: "local" }));

    await host.handleWebviewMessage({
      command: "renameSession",
      sessionId: "index-only",
      title: "仅索引",
      requestId: "r2",
    });

    expect(h.clientRequests).toContainEqual({
      method: "renameSession",
      params: {
        sessionId: "index-only",
        workdir: "/work/index",
        title: "仅索引",
      },
    });
    expect(
      store.getSessionIndex().find((e) => e.sessionId === "index-only")?.title,
    ).toBe("仅索引");
    expect(sent("sessionRenamed").at(-1)).toMatchObject({ ok: true });
  });

  it("replies ok:false for a blank title without touching the disk", async () => {
    const { host, store, sent } = await readyWithLiveSession();
    const before = store
      .getSessionIndex()
      .find((e) => e.sessionId === "s1")?.title;

    await host.handleWebviewMessage({
      command: "renameSession",
      sessionId: "s1",
      title: "   ",
      requestId: "r3",
    });

    expect(h.clientRequests.some((r) => r.method === "renameSession")).toBe(
      false,
    );
    expect(
      store.getSessionIndex().find((e) => e.sessionId === "s1")?.title,
    ).toBe(before);
    expect(sent("sessionRenamed").at(-1)).toMatchObject({
      requestId: "r3",
      ok: false,
    });
  });

  it("replies ok:false and keeps the old index title when the write fails (never index-only success)", async () => {
    const { host, store, sent } = await readyWithLiveSession();
    const restore = failRpc("renameSession", "EACCES: permission denied");
    try {
      await host.handleWebviewMessage({
        command: "renameSession",
        sessionId: "s1",
        title: "写不进去",
        requestId: "r4",
      });
    } finally {
      restore();
    }

    const reply = sent("sessionRenamed").at(-1);
    expect(reply).toMatchObject({ requestId: "r4", ok: false });
    expect(reply?.error).toContain("EACCES");
    // 只写了本地索引会造成两端不一致 —— 失败时索引必须保持旧值。
    expect(
      store.getSessionIndex().find((e) => e.sessionId === "s1")?.title,
    ).toBe("旧标题");
  });

  it("replies ok:false with an actionable error when the session's workdir is unknown", async () => {
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "renameSession",
      sessionId: "ghost",
      title: "无家可归",
      requestId: "r5",
    });

    expect(h.clientRequests.some((r) => r.method === "renameSession")).toBe(
      false,
    );
    const reply = sent("sessionRenamed").at(-1);
    expect(reply).toMatchObject({ requestId: "r5", ok: false });
    expect(reply?.error).toBeTruthy();
  });

  // Regression: a session that ran `cd <subdir>` drifts the agent's
  // currentWorkdir (the CLI broadcasts workdirChange). Re-registering it on
  // rename must keep the sidebar group anchored to the session root, or the
  // renamed conversation "promotes" itself into a new subdir-named group.
  it("keeps the sidebar group when a bash cd drifted the working directory before the rename", async () => {
    const { host, store, sent, agent } = await readyWithLiveSession();
    // The agent ran `cd src` — mirror what the real StdioAgent does on
    // workdirChange: overwrite the field, then fire the notification.
    agent.currentWorkdir = "/work/a/src";
    agent.callbacks.onWorkdirChange("/work/a/src");

    await host.handleWebviewMessage({
      command: "renameSession",
      sessionId: "s1",
      title: "改个名",
      requestId: "r-drift",
    });

    const entry = store.getSessionIndex().find((e) => e.sessionId === "s1");
    expect(entry?.workdir).toBe("/work/a");
    expect(entry?.cwd).toBe("/work/a");
    const tree = sent("desktopSessionTree").at(-1);
    const groups = (tree?.groups as Array<{ workdir: string }>) ?? [];
    expect(groups.map((g) => g.workdir)).toEqual(["/work/a"]);
  });

  // The same drift on a remote (ssh) session: the group key is (host, workdir),
  // so the root must be negotiated per host just like a local one.
  it("keeps the sidebar group for a remote session after a bash cd drift", async () => {
    seedSshConfig("Host prod\n  HostName 10.0.0.1\n");
    const { host, store, sent } = await readyHost();
    store.upsertSession(entry("sess-remote", "/work/a", { host: "prod" }));
    // Open the remote session in a pane: spawns the agent under the 'prod' key
    // (the only way it reaches the re-registration path below).
    await host.handleWebviewMessage({
      command: "desktopOpenPane",
      workdir: "/work/a",
      sessionId: "sess-remote",
    });
    // Wait for the restore to settle — the agent is only re-keyed to the
    // restored sessionId once spawn + restoreSession + getMessages are done.
    const paneId = (
      sent("desktopPanes").at(-1) as { panes: Array<{ paneId: string }> }
    ).panes.at(-1)!.paneId;
    await vi.waitFor(() => {
      expect(
        sent("setInitialState")
          .filter((m) => m.paneId === paneId)
          .at(-1),
      ).toMatchObject({
        isRestoring: false,
        session: { id: "sess-remote" },
      });
    });
    // The agent now live on 'prod' — cd inside the remote session drifts its cwd.
    const agent = lastAgent();
    agent.currentWorkdir = "/work/a/src";
    agent.callbacks.onWorkdirChange("/work/a/src");

    await host.handleWebviewMessage({
      command: "renameSession",
      sessionId: "sess-remote",
      title: "远端改个名",
      requestId: "r-drift-remote",
    });

    expect(sent("sessionRenamed").at(-1)).toMatchObject({ ok: true });
    const entryAfter = store
      .getSessionIndex()
      .find((e) => e.sessionId === "sess-remote");
    expect(entryAfter?.host).toBe("prod");
    expect(entryAfter?.workdir).toBe("/work/a");
    expect(entryAfter?.cwd).toBe("/work/a");
    const tree = sent("desktopSessionTree").at(-1);
    const groups =
      (tree?.groups as Array<{ host: string; workdir: string }>) ?? [];
    expect(groups).toEqual([
      expect.objectContaining({ host: "prod", workdir: "/work/a" }),
    ]);
  });

  // A worktree session's sidebar group is the repo root while its own files
  // live at the worktree path — a cd drift must not disturb either.
  it("keeps the worktree session grouped under the repo root after a bash cd drift", async () => {
    const { host, store, sent } = await readyHost();
    const agent = lastAgent();
    const worktree = {
      path: "/work/wt-1",
      branch: "wave/wt-1",
      baseBranch: "main",
      repoRoot: "/work/a",
    };
    // Register the worktree session the way spawnAgent does: the agent starts
    // at the worktree path and the host maps it to its worktree info.
    agent.currentWorkdir = "/work/wt-1";
    agent.sessionCwd = "/work/wt-1";
    fireSessionId(agent, "s1");
    store.upsertSession(
      entry("s1", "/work/a", { cwd: "/work/wt-1", worktree }),
    );
    // cd inside the worktree drifts the agent's cwd.
    agent.currentWorkdir = "/work/wt-1/src";
    agent.callbacks.onWorkdirChange("/work/wt-1/src");

    await host.handleWebviewMessage({
      command: "renameSession",
      sessionId: "s1",
      title: "worktree 改个名",
      requestId: "r-drift-wt",
    });

    const entryAfter = store
      .getSessionIndex()
      .find((e) => e.sessionId === "s1");
    expect(entryAfter?.workdir).toBe("/work/a");
    expect(entryAfter?.cwd).toBe("/work/wt-1");
    const tree = sent("desktopSessionTree").at(-1);
    const groups = (tree?.groups as Array<{ workdir: string }>) ?? [];
    expect(groups.map((g) => g.workdir)).toEqual(["/work/a"]);
  });
});

// ---------------------------------------------------------------------------
// 目录三口径：工作根（`workspaceRoot`）/ 会漂移的 `currentWorkdir` / 会话稳定根
//
// 判据：**用户眼前的项目**（文件面板目录树 / 差异面板 / `@` 文件搜索）用工作根
// `workspaceRoot` —— 起点是会话目录，EnterWorktree / ExitWorktree 才让它换；**终端
// 这类跟着 shell 走的**用被 bash `cd` 漂移的 `currentWorkdir`；**会话所属的项目**
// （项目级配置、会话元信息）用 initialize 时的 cwd（`sessionCwd`）。会话内 bash `cd`
// 只漂移中间那个——锚错会让项目级设置读写到嵌套子目录，或让用户眼前的面板换项目。
// ---------------------------------------------------------------------------

describe("项目根口径（sessionCwd / workspaceRoot vs 漂移的 currentWorkdir）", () => {
  /** 让分屏的会话「跑过一次 cd」：像真 StdioAgent 那样先覆盖字段、再发通知。 */
  function driftAgentTo(
    agent: ReturnType<typeof lastAgent>,
    dir: string,
  ): void {
    agent.currentWorkdir = dir;
    agent.callbacks.onWorkdirChange(dir);
  }

  /** 某个 RPC 每次调用带上的 workdir，按调用顺序。 */
  function rpcWorkdirs(method: string): unknown[] {
    return h.clientRequests
      .filter((r) => r.method === method)
      .map((r) => (r.params as { workdir?: string }).workdir);
  }

  it("项目级配置 RPC 一律以会话稳定根为项目根", async () => {
    const { host } = await readyHost();
    const agent = lastAgent();
    driftAgentTo(agent, "/work/a/src");
    expect(agent.sessionCwd).toBe("/work/a");

    await host.handleWebviewMessage({ command: "getProjectSettings" });
    await host.handleWebviewMessage({
      command: "getHooksConfig",
      scope: "project",
    });
    await host.handleWebviewMessage({
      command: "getMcpConfig",
      scope: "project",
    });
    await host.handleWebviewMessage({
      command: "setBuiltinPluginEnabled",
      pluginId: "sdd@builtin",
      enabled: true,
      scope: "project",
    });
    await host.handleWebviewMessage({
      command: "getAgentsContent",
      scope: "project",
    });
    await host.handleWebviewMessage({
      command: "setAgentsContent",
      scope: "project",
      content: "# 项目规则",
    });

    // 六条 RPC 都读到项目根，而不是 agent 漂移后的子目录。
    for (const method of [
      "getProjectSettings",
      "getHooksConfig",
      "getMcpConfig",
      "setBuiltinPluginEnabled",
      "getAgentsContent",
      "setAgentsContent",
    ]) {
      expect(rpcWorkdirs(method)).toEqual(["/work/a"]);
    }
  });

  it("会话元信息（updateCurrentSession / setInitialState）以会话稳定根为项目目录", async () => {
    const { host, sent } = await readyHost();
    const agent = lastAgent();
    driftAgentTo(agent, "/work/a/src");

    // sessionId 变更（rekey）后的推送。
    fireSessionId(agent, "s1");
    expect(sent("updateCurrentSession").at(-1)?.session?.workdir).toBe(
      "/work/a",
    );

    // 分屏重新就绪时的整块重推。
    await host.handleWebviewMessage({ command: "webviewReady" });
    expect(sent("setInitialState").at(-1)?.session?.workdir).toBe("/work/a");
  });

  it("重命名后的会话推送同样保持会话稳定根", async () => {
    const { host, sent } = await readyHost();
    const agent = lastAgent();
    fireSessionId(agent, "s1");
    driftAgentTo(agent, "/work/a/src");

    await host.handleWebviewMessage({
      command: "renameSession",
      sessionId: "s1",
      title: "改个名",
      requestId: "r-project-root",
    });

    expect(sent("sessionRenamed").at(-1)).toMatchObject({ ok: true });
    expect(sent("updateCurrentSession").at(-1)?.session?.workdir).toBe(
      "/work/a",
    );
  });
});

// ---------------------------------------------------------------------------
// Deep link (wave://clone) — spec docs/specs/desktop/desktop-deep-link.md
// ---------------------------------------------------------------------------

describe("deep link clone", () => {
  const REPO = "https://git.example.com/team/repo.git";

  function cloneLink(): string {
    const params = [`repo=${encodeURIComponent(REPO)}`];
    params.push(`prompt=${encodeURIComponent("实现 spec")}`);
    return `wave://clone?${params.join("&")}`;
  }

  /**
   * Script both dialogs. `responses` are consumed in call order by
   * showMessageBox (confirm / login / 目录已存在 warnings); showOpenDialog
   * answers `picked` once and reports "cancelled" afterwards.
   */
  function scriptDialogs(responses: number[], picked?: string): void {
    const queue = [...responses];
    type MessageResult = Awaited<ReturnType<typeof dialog.showMessageBox>>;
    type OpenResult = Awaited<ReturnType<typeof dialog.showOpenDialog>>;
    vi.mocked(dialog.showMessageBox).mockImplementation(
      async () =>
        ({ response: queue.shift() ?? 0 }) as unknown as MessageResult,
    );
    vi.mocked(dialog.showOpenDialog).mockImplementation(
      async () =>
        ({
          canceled: picked === undefined,
          filePaths: picked === undefined ? [] : [picked],
        }) as unknown as OpenResult,
    );
  }

  /** Requests only this flow can make (the CLI owns both). */
  function deepLinkRequests(method: string) {
    return h.clientRequests.filter((request) => request.method === method);
  }

  /**
   * 第 `index` 次 `showMessageBox` 的文案。
   *
   * 宿主一律 `showMessageBox(win, options)`（两个实参），但 electron 的类型只把
   * 后一个重载（单参数的 `showMessageBox(options)`）留给 `mock.calls`，所以
   * `calls[i][1]` 在类型上不存在 —— 这里按「第二个实参就是 options」取。
   */
  function messageBoxMessage(index: number): string {
    const call = vi.mocked(dialog.showMessageBox).mock.calls[
      index
    ] as unknown as [unknown, MessageBoxOptions];
    return call[1].message;
  }

  // Restore the electron mock's defaults so no later suite inherits a script.
  afterEach(() => {
    type MessageResult = Awaited<ReturnType<typeof dialog.showMessageBox>>;
    type OpenResult = Awaited<ReturnType<typeof dialog.showOpenDialog>>;
    vi.mocked(dialog.showMessageBox).mockImplementation(
      async () => ({ response: 0 }) as unknown as MessageResult,
    );
    vi.mocked(dialog.showOpenDialog).mockImplementation(
      async () => ({ canceled: true, filePaths: [] }) as unknown as OpenResult,
    );
  });

  it("拒绝不支持的唤起动作：只给可读提示，不弹对话框、不发起任何工作", async () => {
    const { host, sent } = await readyHost();
    h.clientRequests.length = 0;

    await host.handleDeepLink(`wave://open?repo=${encodeURIComponent(REPO)}`);

    expect(sent("showToast").at(-1)?.toast.message).toContain(
      "不支持的唤起动作",
    );
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
    expect(dialog.showOpenDialog).not.toHaveBeenCalled();
    expect(deepLinkRequests("installGitCredentialHelper")).toHaveLength(0);
  });

  it("链接里的未知参数一律不读取：带了 token 也仍要求本机登录", async () => {
    const { host } = await readyHost();
    h.authStatusResults = Array(4).fill(false);
    h.clientRequests.length = 0;
    scriptDialogs([1]); // 登录引导 → 取消

    await host.handleDeepLink(
      `wave://clone?repo=${encodeURIComponent(REPO)}&token=${encodeURIComponent("sso-abc")}`,
    );

    // 凭据不能由一条任何网页都能构造的链接安装（契约见 deepLink.ts），所以
    // 本机没登录时唯一的出路仍是登录引导；`saveAuthToken` 这个 RPC 也随之
    // 从协议里删掉了，这条断言是防止它被重新接回来的回归闸。
    expect(deepLinkRequests("saveAuthToken")).toHaveLength(0);
    expect(messageBoxMessage(0)).toContain("需要先登录");
    expect(h.agentInstances).toHaveLength(1);
  });

  it("本机未登录时先引导登录，用户取消即结束（不弹确认框、不 clone）", async () => {
    const { host } = await readyHost();
    h.authStatusResults = Array(4).fill(false);
    scriptDialogs([1]); // 登录引导 → 取消

    await host.handleDeepLink(cloneLink());

    // 链接不携带凭据 ⇒ 没有第二条认证路径，登录被拒就不该再问「要不要 clone」。
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1);
    expect(messageBoxMessage(0)).toContain("需要先登录");
    expect(dialog.showOpenDialog).not.toHaveBeenCalled();
    expect(deepLinkRequests("installGitCredentialHelper")).toHaveLength(0);
    expect(h.agentInstances).toHaveLength(1);
  });

  it("未登录时登录引导先于确认框；登录完成后继续走确认框", async () => {
    const { host } = await readyHost();
    h.authStatusResults = Array(4).fill(false);
    h.clientRequests.length = 0;
    scriptDialogs([0, 1]); // 登录引导 → 登录；确认框 → 取消

    await host.handleDeepLink(cloneLink());

    expect(deepLinkRequests("login")).toHaveLength(1);
    // 第二个对话框是 clone 确认框（不是又一次登录引导）。
    expect(messageBoxMessage(1)).toContain("是否克隆以下仓库");
    expect(dialog.showOpenDialog).not.toHaveBeenCalled();
  });

  it("目标目录已存在时提示另选，不 clone、不新建会话", async () => {
    const { host } = await readyHost();
    h.authStatusResults = Array(4).fill(true);
    h.existingPaths.add(path.join("/work", "repo"));
    scriptDialogs([0, 1], "/work"); // 确认 → 继续；目录已存在 → 取消

    await host.handleDeepLink(cloneLink());

    expect(dialog.showOpenDialog).toHaveBeenCalledTimes(1);
    // 目录校验发生在准备凭据之前 —— 没有 clone 起手，也没有新会话。
    expect(deepLinkRequests("installGitCredentialHelper")).toHaveLength(0);
    expect(h.agentInstances).toHaveLength(1);
  });

  it("同一条链接被重复触发时只处理一次", async () => {
    const { host } = await readyHost();
    h.authStatusResults = Array(4).fill(true);
    scriptDialogs([1]); // 确认框 → 取消
    const link = cloneLink();

    await host.handleDeepLink(link);
    await host.handleDeepLink(link);

    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1);
    expect(dialog.showOpenDialog).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// /remote-control 弹窗（手机接管本机会话）
// ---------------------------------------------------------------------------

describe("remoteControl（/remote-control 弹窗）", () => {
  it("转发本分屏子进程的快照，并原样带回 requestId", async () => {
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "remoteControl",
      action: "status",
      requestId: "rc1",
    });

    // 目标就是本分屏自己的 `wave --stdio` 子进程（会话在哪个进程里，就由哪个
    // 进程连 relay），所以断言落在这一分屏的 agent 上。
    expect(lastAgent().remoteControlStatus).toHaveBeenCalledTimes(1);
    expect(sent("remoteControlResponse")).toMatchObject([
      {
        requestId: "rc1",
        snapshot: {
          state: "online",
          pageUrl: "https://relay.example/remote/?host=h1",
        },
      },
    ]);
  });

  it("connect/disconnect 打到同一个子进程并把新状态回给弹窗", async () => {
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "remoteControl",
      action: "connect",
      name: "笔记本",
      requestId: "rc2",
    });
    await host.handleWebviewMessage({
      command: "remoteControl",
      action: "disconnect",
      requestId: "rc3",
    });

    expect(lastAgent().remoteControlConnect).toHaveBeenCalledWith("笔记本");
    expect(lastAgent().remoteControlDisconnect).toHaveBeenCalledTimes(1);
    expect(sent("remoteControlResponse")).toMatchObject([
      { requestId: "rc2", snapshot: { state: "connecting" } },
      { requestId: "rc3", snapshot: { state: "off" } },
    ]);
  });

  it("RPC 失败报 error 字段，不伪造 state:error 快照", async () => {
    const { host, sent } = await readyHost();
    lastAgent().remoteControlStatus.mockRejectedValueOnce(
      new Error(
        "Remote control is not enabled on this process (set enableRemoteControl: true).",
      ),
    );

    await host.handleWebviewMessage({
      command: "remoteControl",
      action: "status",
      requestId: "rc4",
    });

    const reply = sent("remoteControlResponse").at(-1);
    expect(reply).toMatchObject({ requestId: "rc4" });
    expect(reply?.snapshot).toBeUndefined();
    expect(reply?.error).toContain("enableRemoteControl");
  });

  it("没有绑定会话的分屏如实回报，而不是抛出去打断宿主", async () => {
    const { host, sent } = createHost();

    await host.handleWebviewMessage({
      command: "remoteControl",
      action: "status",
      requestId: "rc5",
      paneId: "pane-nonexistent",
    });

    const reply = sent("remoteControlResponse").at(-1);
    expect(reply).toMatchObject({ requestId: "rc5" });
    expect(reply?.snapshot).toBeUndefined();
    expect(reply?.error).toBeTruthy();
  });

  it("本分屏的斜杠命令清单里带 /remote-control", async () => {
    const { host, sent } = await readyHost();

    await host.handleWebviewMessage({
      command: "requestSlashCommands",
      filterText: "",
    });

    expect(
      sent("slashCommandsResponse")
        .at(-1)
        ?.commands.find((c) => c.id === "remote-control"),
    ).toMatchObject({ name: "remote-control" });
  });
});

// spec: docs/specs/desktop/desktop-artifacts.md「数据来源单一」「写动作的口径」——
// 创作集的账号级数据由主进程经 stdio RPC 交给 CLI 进程（HTTP 与登录 token 只在
// 那边），宿主只转发结果；分类是本机数据，写 configStore 并按账号隔离。
describe("创作集（desktop-artifacts）", () => {
  it("列表：把 CLI 返回的行原样下发给页面", async () => {
    const { host, sent } = await readyHost();
    h.artifactResponses.set("artifactGalleryList", {
      ok: true,
      data: { rows: [{ slug: "a", title: "页面 A", rel: "mine" }] },
    });

    await host.handleWebviewMessage({
      command: "desktopArtifactsList",
      requestId: "list-1",
    });

    expect(h.clientRequests.at(-1)).toMatchObject({
      method: "artifactGalleryList",
    });
    expect(sent("desktopArtifactsList").at(-1)).toMatchObject({
      requestId: "list-1",
      items: [{ slug: "a", title: "页面 A", rel: "mine" }],
    });
  });

  it("列表鉴权失败 → authRequired（不伪装成空列表）", async () => {
    const { host, sent } = await readyHost();
    h.artifactResponses.set("artifactGalleryList", {
      ok: false,
      error: "authentication failed (HTTP 401)",
      authRequired: true,
    });

    await host.handleWebviewMessage({
      command: "desktopArtifactsList",
      requestId: "list-2",
    });

    const reply = sent("desktopArtifactsList").at(-1);
    expect(reply).toMatchObject({ requestId: "list-2", authRequired: true });
    expect(reply?.items).toBeUndefined();
  });

  it("分享回显与保存：slug 与范围原样过 RPC", async () => {
    const { host, sent } = await readyHost();
    h.artifactResponses.set("artifactShareView", {
      ok: true,
      data: {
        mode: "users",
        pinnedVersion: 2,
        sharedUsers: [{ userId: "u1", email: "x@corp.com" }],
        versions: [{ version: 2 }, { version: 1 }],
      },
    });
    h.artifactResponses.set("artifactShareSave", {
      ok: true,
      data: { userIds: ["u1", "u2"] },
    });

    await host.handleWebviewMessage({
      command: "desktopArtifactShareView",
      requestId: "view-1",
      slug: "a",
    });
    expect(sent("desktopArtifactShareView").at(-1)).toMatchObject({
      requestId: "view-1",
      slug: "a",
      mode: "users",
      pinnedVersion: 2,
      sharedUsers: [{ userId: "u1", email: "x@corp.com" }],
    });

    await host.handleWebviewMessage({
      command: "desktopArtifactShareSave",
      requestId: "save-1",
      slug: "a",
      mode: "users",
      userIds: ["u1", "u2"],
      pinnedVersion: 2,
    });
    expect(h.clientRequests.at(-1)).toMatchObject({
      method: "artifactShareSave",
      params: {
        slug: "a",
        mode: "users",
        userIds: ["u1", "u2"],
        pinnedVersion: 2,
      },
    });
    expect(sent("desktopArtifactShareSave").at(-1)).toMatchObject({
      requestId: "save-1",
      slug: "a",
      userIds: ["u1", "u2"],
    });
  });

  it("成员检索与撤销：失败原因原样下发", async () => {
    const { host, sent } = await readyHost();
    h.artifactResponses.set("artifactMembersSearch", {
      ok: true,
      data: { members: [{ userId: "u1", email: "x@corp.com" }] },
    });
    h.artifactResponses.set("artifactDelete", {
      ok: false,
      error: "not found",
      notFound: true,
    });

    await host.handleWebviewMessage({
      command: "desktopArtifactMembersSearch",
      requestId: "m-1",
      search: "x",
      limit: 20,
    });
    expect(sent("desktopArtifactMembersSearch").at(-1)).toMatchObject({
      requestId: "m-1",
      members: [{ userId: "u1", email: "x@corp.com" }],
    });

    await host.handleWebviewMessage({
      command: "desktopArtifactDelete",
      requestId: "rv-1",
      slug: "a",
    });
    expect(sent("desktopArtifactDelete").at(-1)).toMatchObject({
      requestId: "rv-1",
      slug: "a",
      notFound: true,
    });
  });

  it("模板新建：新开一个对话（目录沿用左侧选中的文件夹）再预填提示词", async () => {
    const { host, sent } = await readyHost();
    const agentsBefore = h.agentInstances.length;

    await host.handleWebviewMessage({
      command: "desktopArtifactsNewFromTemplate",
      prompt: "帮我做一个网页小游戏：玩法是【】",
    });

    // 设计师 2026-11-06：「选择任意类型后，默认都从新对话框开始，不要填充到
    // 当前对话，默认左侧已选的文件夹」⇒ 会 spawn 一个新 agent（目录取 recents
    // 首位，即左侧选中的文件夹），提示词落到这个新对话。
    expect(h.agentInstances.length).toBe(agentsBefore + 1);
    expect(lastAgent().currentWorkdir).toBe("/work/a");
    expect(sent("prefillPrompt").at(-1)).toMatchObject({
      paneId: "pane-1",
      prompt: "帮我做一个网页小游戏：玩法是【】",
    });
  });

  it("本机还没选过文件夹：不建对话、不预填，提示先去左侧选目录", async () => {
    // 不选 workdir（recents 为空）就进页面：`handleNewSession` 会把 pane 退回
    // 空白新会话态，没有「新对话」可以预填。
    const { host, sent } = createHost();
    await host.handleWebviewMessage({ command: "desktopReady" });
    await host.handleWebviewMessage({ command: "webviewReady" });
    expect(h.agentInstances).toHaveLength(0);

    await host.handleWebviewMessage({
      command: "desktopArtifactsNewFromTemplate",
      prompt: "帮我做一个网页小游戏：玩法是【】",
    });

    expect(h.agentInstances).toHaveLength(0);
    // 关键：一个 prompt 都不发 —— 否则它落进当前那个会话的输入框，正是被否掉的
    // 「填充到当前对话」。
    expect(sent("prefillPrompt")).toHaveLength(0);
    expect(shownToasts().map((t) => t.message)).toContain(
      "请先在左侧选择文件夹，再添加作品",
    );
  });

  it("建会话失败：不预填提示词（不落进旧会话），失败原因留在 pane 里", async () => {
    const { host, sent } = await readyHost();
    const agentsBefore = h.agentInstances.length;
    h.initializeError = new Error("CLI 启动失败");

    await host.handleWebviewMessage({
      command: "desktopArtifactsNewFromTemplate",
      prompt: "帮我做一个网页小游戏：玩法是【】",
    });

    // 试过 spawn（实例已构造），但没有激活成功，所以不下发预填。
    expect(h.agentInstances.length).toBe(agentsBefore + 1);
    expect(sent("prefillPrompt")).toHaveLength(0);
    // 原有报错路径不变：pane 里一条系统消息说明失败原因。
    expect(
      sent("appendMessage").some((m) =>
        JSON.stringify(m).includes("新建对话失败"),
      ),
    ).toBe(true);
  });
});

describe("getMessageStats（renderer 内存曲线的消息量）", () => {
  /** 渲染进程节流上报的那一条 desktop 命令（webview 只在桌面端发）。 */
  const reportStats = (
    host: ReturnType<typeof createHost>["host"],
    paneId: string,
    messages: number,
    blocks: number,
  ) =>
    host.handleWebviewMessage({
      command: "desktopReportMessageStats",
      paneId,
      messages,
      blocks,
    });

  it("读渲染进程上报的数量——宿主没有数组可数，所以没有上报就没有数字", async () => {
    const { host } = await readyHost();
    const agent = lastAgent();
    agent.latestTotalTokens = 152000;
    fireSessionId(agent, "sess-1");

    // 绑定着一条真实会话，但渲染进程还没报过：数量未知，不是 0。
    expect(host.getMessageStats()).toEqual([]);

    await reportStats(host, "pane-1", 2, 4);

    expect(host.getMessageStats()).toEqual([
      {
        paneId: "pane-1",
        sessionId: "sess-1",
        messages: 2,
        blocks: 4,
        tokens: 152000,
      },
    ]);
  });

  it("闭合的 pane 的上报值随即丢弃，不留在曲线里", async () => {
    const { host, sent } = await readyHost();
    const first = lastAgent();
    seedConversation(first, "sess-a");
    await host.newSessionInNewPane();
    const second = lastAgent();
    seedConversation(second, "sess-b");
    second.latestTotalTokens = 40000;

    const layout = () =>
      sent("desktopPanes").at(-1)!.panes as Array<{ paneId: string }>;
    const [paneA, paneB] = layout();
    await reportStats(host, paneA.paneId, 7, 11);
    await reportStats(host, paneB.paneId, 2, 1);

    await host.handleWebviewMessage({
      command: "desktopClosePane",
      paneId: paneA.paneId,
    });
    // A real conversation, so closing its pane only unbinds it.
    expect(first.destroy).not.toHaveBeenCalled();

    expect(host.getMessageStats()).toEqual([
      {
        paneId: paneB.paneId,
        sessionId: "sess-b",
        messages: 2,
        blocks: 1,
        tokens: 40000,
      },
    ]);
  });

  it("reports nothing before a pane has an agent", async () => {
    const { host } = createHost();

    expect(host.getMessageStats()).toEqual([]);
  });
});

describe("宿主不保留消息内容，用的时候现取", () => {
  /**
   * 让 CLI 侧长出一条有 `count` 条消息的会话：`daemonMessages` 是 CLI 手里的
   * 那份真列表（`getMessages` 的取数源），宿主编排里除了「收到过消息事件」的
   * 标记一个字段都不留。
   */
  const growConversation = (sessionId: string, count: number) => {
    const agent = lastAgent();
    const list = Array.from({ length: count }, (_, i) => ({
      id: `${sessionId}-m${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      blocks: [{ type: "text", content: `${sessionId}-${i}` }],
    }));
    agent.daemonMessages = list;
    fireSessionId(agent, sessionId);
    // 一条真实的消息事件（CLI 已经把它算进上面那份列表里）——宿主只靠它知道
    // 「这条会话有内容」，测试也照这条链路造数。
    agent.callbacks.onUserMessageAdded(list[0]);
    return agent;
  };

  const ids = (messages: unknown) =>
    (messages as Array<{ id: string }>).map((m) => m.id);

  it("切走再切回的快照来自一次现取，不是宿主残留的副本", async () => {
    const { host, sent } = await readyHost();
    const agent = growConversation("sess-1", 3);
    // 切走：分屏换成新会话，sess-1 退回池里继续跑。
    await host.handleWebviewMessage({ command: "newSession" });
    // 屏外这段时间里 CLI 那边长出了新消息（后台那一轮跑完了）。
    (agent.daemonMessages as unknown[]).push({
      id: "sess-1-late",
      role: "user",
      blocks: [{ type: "text", content: "后台那一轮" }],
    });
    agent.getMessages.mockClear();

    await host.handleWebviewMessage({
      command: "desktopSelectSession",
      workdir: "/work/a",
      sessionId: "sess-1",
    });

    await vi.waitFor(() => {
      expect(agent.getMessages).toHaveBeenCalled();
    });
    // 快照里带着屏外期间新增的那条 —— 只有从 CLI 现取才拿得到它（宿主那份如果
    // 还是切走时的旧副本，这里只会是 3 条）。
    await vi.waitFor(() => {
      expect(ids(sent("setInitialState").at(-1)!.messages)).toEqual([
        "sess-1-m0",
        "sess-1-m1",
        "sess-1-m2",
        "sess-1-late",
      ]);
    });
    // 每次切回都现取一次（没有可复用的缓存），且只取首屏那一页。
    expect(agent.getMessages).toHaveBeenCalledWith({
      limit: MESSAGE_PAGE_SIZE,
    });
  });

  it("收到过消息事件但当前没有消息可数的会话，不会被当空脚手架销毁", async () => {
    const { host } = await readyHost();
    const live = lastAgent();
    // 一条真实的消息事件（侧边栏索引里还没有它：sessionIdChange 带登记是另一
    // 条路，这里只留事件标记），随后 CLI 的列表是空的（刚压缩完 / 宿主还没拉）。
    live.callbacks.onUserMessageAdded({
      id: "u1",
      role: "user",
      blocks: [{ type: "text", content: "hi" }],
    });
    live.daemonMessages = [];

    // 让它真的拉一次，确认「此刻拉到的确实是空列表」——就地按列表长度判断空
    // 脚手架的写法会在这里把活会话删掉。
    await host.handleWebviewMessage({ command: "webviewReady" });
    expect(ids((await live.getMessages()) as unknown)).toEqual([]);

    const before = h.agentInstances.length;
    await host.handleWebviewMessage({ command: "newSession" });

    expect(h.agentInstances).toHaveLength(before + 1);
    expect(live.destroy).not.toHaveBeenCalled();
  });

  it("宿主侧没有任何消息数组可读", async () => {
    const { host, sent } = await readyHost();
    const agent = growConversation("sess-1", 2);
    agent.getMessages.mockClear();

    // 类型层面：`StdioAgent.messages` / `refreshMessages` 与宿主侧的
    // `droppedMessageCopies` / `getOffscreenVolume` 都已删除；运行时它们也不该
    // 存在（存在就说明有人又把副本加了回来）。
    expect("messages" in agent).toBe(false);
    expect("refreshMessages" in agent).toBe(false);
    expect("droppedMessageCopies" in host).toBe(false);
    expect("getOffscreenVolume" in host).toBe(false);

    // 行为层面：推给渲染进程的那份列表来自一次 pull，宿主自己不持有 —— 同一个
    // pane 上再推一次，仍要重新问 CLI 一遍。
    await host.handleWebviewMessage({ command: "webviewReady" });
    await host.handleWebviewMessage({ command: "webviewReady" });
    expect(agent.getMessages.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(ids(sent("setInitialState").at(-1)!.messages)).toEqual([
      "sess-1-m0",
      "sess-1-m1",
    ]);
  });

  it("上翻取更早：把 SDK 那一页原样转给页面（带 requestId 与 hasMore）", async () => {
    const { host, sent } = await readyHost();
    const agent = growConversation("sess-1", 25);
    // 锚点 `m5` 之前还有 5 条更早的（m0–m4）。
    await host.handleWebviewMessage({ command: "webviewReady" });

    await host.handleWebviewMessage({
      command: "loadEarlierMessages",
      before: "sess-1-m5",
      requestId: "r1",
    });

    expect(agent.getMessages).toHaveBeenCalledWith({
      before: "sess-1-m5",
      limit: MESSAGE_PAGE_SIZE,
    });
    const replies = sent("earlierMessages");
    expect(replies).toHaveLength(1);
    expect(replies[0].requestId).toBe("r1");
    expect(ids(replies[0].messages)).toEqual([
      "sess-1-m0",
      "sess-1-m1",
      "sess-1-m2",
      "sess-1-m3",
      "sess-1-m4",
    ]);
    // 到头了：页面不再自动追着要。
    expect(replies[0].hasMore).toBe(false);
    expect(replies[0].anchorLost).toBeUndefined();
  });

  it("上翻时锚点已经不在了：回 anchorLost 让页面重定位，而不是判到底", async () => {
    const { host, sent } = await readyHost();
    growConversation("sess-1", 25);
    await host.handleWebviewMessage({ command: "webviewReady" });

    await host.handleWebviewMessage({
      command: "loadEarlierMessages",
      before: "gone",
      requestId: "r2",
    });

    const replies = sent("earlierMessages");
    expect(replies).toHaveLength(1);
    expect(replies[0].messages).toEqual([]);
    expect(replies[0].hasMore).toBe(false);
    expect(replies[0].anchorLost).toBe(true);
  });

  it("上翻读到截断点：回包带上 truncated，页面才能说明「更早的读不出来」", async () => {
    const { host, sent } = await readyHost();
    const agent = growConversation("sess-1", 25);
    await host.handleWebviewMessage({ command: "webviewReady" });
    // SDK 只读了转录尾部那一段：更早的部分读不出来，这一位随回包上到界面。
    agent.getMessages.mockResolvedValueOnce({
      messages: [],
      hasMore: false,
      truncated: true,
    } as unknown as Awaited<ReturnType<typeof agent.getMessages>>);

    await host.handleWebviewMessage({
      command: "loadEarlierMessages",
      before: "sess-1-m0",
      requestId: "r3",
    });

    const replies = sent("earlierMessages");
    expect(replies).toHaveLength(1);
    expect(replies[0].hasMore).toBe(false);
    expect(replies[0].truncated).toBe(true);
  });

  it("首屏快照也带 truncated：截断不是「上翻之后才知道」的事", async () => {
    const { host, sent } = await readyHost();
    const agent = growConversation("sess-1", 25);
    agent.getMessages.mockResolvedValueOnce({
      messages: [
        {
          id: "sess-1-m24",
          role: "user",
          timestamp: "2026-01-01T00:00:00.000Z",
          blocks: [{ type: "text", content: "tail" }],
        },
      ],
      hasMore: false,
      truncated: true,
    } as unknown as Awaited<ReturnType<typeof agent.getMessages>>);

    await host.handleWebviewMessage({ command: "webviewReady" });

    const snapshots = sent("setInitialState");
    expect(snapshots.at(-1)!.hasEarlier).toBe(false);
    expect(snapshots.at(-1)!.truncated).toBe(true);
  });

  it("上翻取数失败也回一页空的：页面不能被卡在加载态", async () => {
    const { host, sent } = await readyHost();
    const agent = growConversation("sess-1", 25);
    await host.handleWebviewMessage({ command: "webviewReady" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    agent.getMessages.mockRejectedValueOnce(new Error("stdio gone"));

    await host.handleWebviewMessage({
      command: "loadEarlierMessages",
      before: "sess-1-m5",
      requestId: "r3",
    });

    const replies = sent("earlierMessages");
    expect(replies).toHaveLength(1);
    expect(replies[0].messages).toEqual([]);
    expect(replies[0].hasMore).toBe(false);
    warn.mockRestore();
  });

  it("屏外期间到达的消息只打标记、不推给任何 pane", async () => {
    const { host, sent } = await readyHost();
    const first = growConversation("sess-1", 2);
    // 切走：分屏换成新会话，sess-1 成了没有分屏的屏外会话。
    await host.handleWebviewMessage({ command: "newSession" });
    const appendsBefore = sent("appendMessage").length;

    first.callbacks.onUserMessageAdded({
      id: "u-late",
      role: "user",
      blocks: [{ type: "text", content: "后台还在跑" }],
    });

    // 这条会话不在任何 pane 里 —— 没有 appendMessage 可推（推了也没有接收者，
    // 而且宿主手里没有列表可以拿它续写）。
    expect(sent("appendMessage")).toHaveLength(appendsBefore);
  });
});

// ---------------------------------------------------------------------------
// /export — 会话转录归档（spec commands/export-command.md「桌面端」）
// ---------------------------------------------------------------------------

describe("desktopExportSessionTranscript", () => {
  const DESKTOP_DIR = path.resolve("/mock/home/Desktop");
  const TARGET = path.join(DESKTOP_DIR, "chosen.tar.gz");

  async function exportReadyHost(title = "排查导出") {
    const ctx = await readyHost();
    ctx.store.upsertSession({
      sessionId: "sess-1",
      title,
      host: "local",
      workdir: "/work/a",
      cwd: "/work/a",
      createdAt: 1,
      lastActiveAt: 1,
    });
    const agent = seedConversation(lastAgent(), "sess-1");
    vi.mocked(dialog.showSaveDialog).mockResolvedValue({
      canceled: false,
      filePath: TARGET,
    } as unknown as Awaited<ReturnType<typeof dialog.showSaveDialog>>);
    return { ...ctx, agent };
  }

  it("对话框 → RPC 取回内容 → 打包 → 在文件夹里显示 → 成功提示", async () => {
    const { host, sent, agent } = await exportReadyHost();

    await host.handleWebviewMessage({
      command: "desktopExportSessionTranscript",
    });

    const dialogCall = vi.mocked(dialog.showSaveDialog).mock.calls[0]?.[0];
    expect(dialogCall?.title).toBe("导出会话「排查导出」");
    // 文件名规则归 exportSessionArchive，宿主只负责把它交给对话框。
    expect(dialogCall?.defaultPath).toBe(
      sessionArchiveMock.defaultSessionArchivePath(),
    );
    expect(dialogCall?.filters).toEqual([
      { name: "会话归档", extensions: ["tar.gz"] },
    ]);

    // 内容一律经 RPC 从**拥有转录的那台机器**取：远端会话的转录主进程根本
    // 打不开，所以这里连本地路径都没得读。
    expect(agent.exportTranscriptArchive).toHaveBeenCalledWith({
      appVersion: "0.19.7",
      platform: process.platform,
    });
    const contents = sessionArchiveMock.writeSessionArchive.mock.calls[0]?.[1];
    expect(sessionArchiveMock.writeSessionArchive).toHaveBeenCalledWith(
      TARGET,
      expect.anything(),
    );
    // base64 解回去就是 CLI 侧那份原始字节，一个字节都没动。
    expect(contents?.jsonl).toEqual(Buffer.from('{"id":"m1","role":"user"}\n'));
    expect(contents?.markdown).toContain("## 用户");
    expect(shell.showItemInFolder).toHaveBeenCalledWith(TARGET);

    const toasts = sent("showToast").map((m) => m.toast);
    // 两个提示是**同一条**：先挂 spinner 的中间态，再用同一个 id 换成结果
    // （webview 按 id 原地覆盖，不叠两条）。
    expect(toasts).toHaveLength(2);
    expect(toasts[0].id).toBe(toasts[1].id);
    expect(toasts[0].loading).toBe(true);
    expect(toasts[1].loading).toBeUndefined();
    expect(toasts[1].type).toBe("success");
    expect(toasts[1].message).toBe(`会话已导出：${TARGET}`);
  });

  it("转录已被清理：原样展示带 cleanupPeriodDays 的那句话，不自己拼「导出失败」", async () => {
    const { host, sent, agent } = await exportReadyHost();
    const message =
      "Session transcript not found: /mock/a/s1.jsonl. It may have been removed by cleanupPeriodDays (default 30 days).";
    agent.exportTranscriptArchive.mockRejectedValueOnce(new Error(message));

    await host.handleWebviewMessage({
      command: "desktopExportSessionTranscript",
    });

    const toast = sent("showToast").at(-1)?.toast;
    expect(toast?.type).toBe("error");
    expect(toast?.message).toContain("cleanupPeriodDays");
    expect(toast?.message).toContain("default 30 days");
    expect(shell.showItemInFolder).not.toHaveBeenCalled();
    expect(sessionArchiveMock.writeSessionArchive).not.toHaveBeenCalled();
  });

  it("同一个会话连点两次：第二次直接拒掉，不再开一次对话框也不并发写同一个文件", async () => {
    const { host, sent, agent } = await exportReadyHost();
    const payload = {
      markdown: "# 会话记录\n",
      manifestJson: '{ "messages": 1 }\n',
      jsonlBase64: Buffer.from('{"id":"m1","role":"user"}\n').toString(
        "base64",
      ),
      jsonlBytes: 27,
      jsonlTooLarge: false,
    };
    let release!: () => void;
    agent.exportTranscriptArchive.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(payload);
        }),
    );

    const first = host.handleWebviewMessage({
      command: "desktopExportSessionTranscript",
    });
    await vi.waitFor(() => {
      expect(agent.exportTranscriptArchive).toHaveBeenCalledTimes(1);
    });

    await host.handleWebviewMessage({
      command: "desktopExportSessionTranscript",
    });

    expect(dialog.showSaveDialog).toHaveBeenCalledTimes(1);
    expect(sent("showToast").at(-1)?.toast.message).toBe(
      "这个会话正在导出，请稍候",
    );
    expect(sessionArchiveMock.writeSessionArchive).not.toHaveBeenCalled();

    release();
    await first;

    // 导出结束后闸门放开：同一会话可以再导一次。
    expect(sent("showToast").at(-1)?.toast.type).toBe("success");
  });

  it("原始转录超过上限：只打包可读版，并在提示里说明少了什么", async () => {
    const { host, sent, agent } = await exportReadyHost();
    const bytes = 60 * 1024 * 1024;
    agent.exportTranscriptArchive.mockResolvedValueOnce({
      markdown: "# 会话记录\n",
      manifestJson: '{ "messages": 1 }\n',
      jsonlBytes: bytes,
      jsonlTooLarge: true,
    });

    await host.handleWebviewMessage({
      command: "desktopExportSessionTranscript",
    });

    // 归档里没有 transcript.jsonl —— 传 null 而不是截断的半份。
    expect(sessionArchiveMock.writeSessionArchive).toHaveBeenCalledWith(
      TARGET,
      {
        jsonl: null,
        markdown: "# 会话记录\n",
        manifestJson: '{ "messages": 1 }\n',
      },
    );
    expect(sent("showToast").at(-1)?.toast.message).toBe(
      `已只导出可读版（原始转录 60.0 MB，超过导出上限，归档里没有 transcript.jsonl）：${TARGET}`,
    );
  });

  it("用户取消对话框：不取内容、不打包、也不弹提示", async () => {
    const { host, sent, agent } = await exportReadyHost();
    vi.mocked(dialog.showSaveDialog).mockResolvedValue({
      canceled: true,
      filePath: undefined,
    } as unknown as Awaited<ReturnType<typeof dialog.showSaveDialog>>);

    await host.handleWebviewMessage({
      command: "desktopExportSessionTranscript",
    });

    expect(agent.exportTranscriptArchive).not.toHaveBeenCalled();
    expect(sessionArchiveMock.writeSessionArchive).not.toHaveBeenCalled();
    expect(sent("showToast")).toHaveLength(0);
  });

  it("还没有会话时说「没有可导出的会话」，不弹空的保存框", async () => {
    const { host, sent } = createHost();

    await host.handleWebviewMessage({
      command: "desktopExportSessionTranscript",
    });

    expect(dialog.showSaveDialog).not.toHaveBeenCalled();
    expect(sent("showToast").at(-1)?.toast.message).toBe("没有可导出的会话");
  });
});

describe("定时任务运行失败的原因", () => {
  // git 的原文很长：真正有用的 fatal 落在 120 字之后，而它是「该改哪个基线分支」
  // 的唯一线索（规格「让每次运行在自己的 worktree 里」场景 2）。
  const LONG_GIT_ERROR = [
    "Command failed: git worktree add /work/a/.wave/worktrees/calm-silver-fox -b",
    "worktree-calm-silver-fox verify/baseline",
    "Preparing worktree (new branch 'worktree-calm-silver-fox')",
    "fatal: invalid reference: verify/baseline",
  ].join("\n");
  // 模型侧的报错一样会长：尾巴那句 request_id 是排查时要拿的东西。
  const LONG_MODEL_ERROR = [
    "模型返回 400 (invalid request)",
    "messages.0.content: string too long: 6142 > 4096",
    "messages.7.content: string too long: 5120 > 4096",
    "messages: 8214 tokens > 8000 maximum allowed",
    "request_id=req_011CUu2n1XbwTf9mRkQz",
  ].join("\n");

  const TASK = {
    id: "task-1",
    name: "每轮新建树",
    prompt: "跑一遍",
    host: "local",
    workdir: "/work/a",
    enabled: true,
    schedule: { cron: "0 9 * * *" },
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };

  /** 直接调宿主的私有 runScheduledTask —— 这些原因被套 oneLine 的只有这一处。 */
  async function runTask(
    host: Awaited<ReturnType<typeof readyHost>>["host"],
    task: Record<string, unknown>,
  ) {
    return (
      host as unknown as {
        runScheduledTask: (request: unknown) => Promise<{
          sessionId?: string;
          skipReason?: string;
          error?: string;
        }>;
      }
    ).runScheduledTask({ runId: "run-1", trigger: "manual", task });
  }

  it("建 worktree 失败：保留 git 的 fatal 行，不被 oneLine 默认的 120 字切掉", async () => {
    const { host } = await readyHost();
    h.worktreeError = new Error(LONG_GIT_ERROR);

    const result = await runTask(host, {
      ...TASK,
      useWorktree: true,
      sourceBranch: "verify/baseline",
    });

    expect(result.skipReason).toBe("worktree_failed");
    // 尾巴丢了就等于没给原因：用户不知道该把基线分支改成什么。
    expect(result.error).toContain("fatal: invalid reference: verify/baseline");
  });

  it("起会话后这一轮报错：原因同样按长预算给出（request_id 留在尾巴上）", async () => {
    const { host } = await readyHost();
    let releaseInit!: () => void;
    h.initializeGate = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });

    // readyHost 自己起过分屏会话，先记下数目：等的是这次运行新起的那一个。
    const spawnedBefore = h.agentInstances.length;
    const pending = runTask(host, { ...TASK, useWorktree: false });
    // initialize 被按住，趁这时候把 sendMessage 换成会拒绝的（真 RPC 是整轮结束
    // 才 resolve，这里直接抛错就是同一个结果）。
    await vi.waitFor(() => {
      expect(h.agentInstances.length).toBeGreaterThan(spawnedBefore);
    });
    lastAgent().sendMessage = vi.fn(async () => {
      throw new Error(LONG_MODEL_ERROR);
    });
    h.initializeGate = null;
    releaseInit();

    const result = await pending;
    expect(result.sessionId).toBeDefined();
    expect(result.error).toContain("8214 tokens > 8000 maximum allowed");
    expect(result.error).toContain("request_id=req_011CUu2n1XbwTf9mRkQz");
  });
});
