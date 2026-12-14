import { test, expect, vi, beforeEach, afterEach } from "vitest";
import {
  Agent,
  AuthService,
  PluginCore,
  PromptHistoryManager,
  listSessions,
  listAllSessions,
  setSessionCustomTitle,
  readSessionWorkdir,
  relocateSessionTranscript,
  type RelocateSessionResult,
  searchFiles,
  generateRandomName,
  getDefaultRemoteBranch,
  getMessageContent,
  validateWorktreeRemovalPath,
  loadUserConfigEnv,
  readUserPreferenceView,
  updateUserPreferenceSettings,
  normalizeEntrypoint,
  getAutoCompactThreshold,
  execFileAsyncHidden,
  isGitMissingError,
  readRecentWorkdirs,
  rememberRecentWorkdir,
  forgetRecentWorkdir,
  onHostNotice,
  exportTranscriptArchive,
  describeTranscriptUnavailable,
  TranscriptUnavailableError,
  type ClientNotificationMethod,
  type RequestMethod,
} from "wave-agent-sdk";
import path from "node:path";
import {
  createWorktree,
  deriveWorktreeInfo,
  getWorktreeChanges,
  removeWorktree,
} from "../../src/utils/worktree.js";
import { getWorkspaceDiff } from "../../src/utils/workspaceDiff.js";
import type { WorkspaceDiffResult } from "../../src/utils/workspaceDiff.js";
import { installGitCredentialHelper } from "../../src/utils/gitCredentialHelper.js";
import { logger } from "../../src/utils/logger.js";

// Mock the Agent SDK
vi.mock("wave-agent-sdk");

vi.mock("../../src/utils/worktree.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/utils/worktree.js")>();
  return {
    // `worktreeCreationBranch` (which branch a worktree at a given path was
    // created on) stays real: it is pure, and it is the fallback the bridge
    // falls back to when no snapshot exists — stubbing it would let the
    // regression tests pass without ever naming a branch.
    ...actual,
    createWorktree: vi.fn(),
    deriveWorktreeInfo: vi.fn(),
    getWorktreeChanges: vi.fn(),
    removeWorktree: vi.fn(),
  };
});

// The diff service shells out to real git; the bridge only has to pass the
// workdir/commit through, so the service itself is stubbed here and covered by
// tests/utils/workspaceDiff.test.ts + its real-git integration suite.
vi.mock("../../src/utils/workspaceDiff.js", () => ({
  getWorkspaceDiff: vi.fn(),
}));

// The deep-link clone's credential helper writes a real script next to
// auth.json; the bridge's job is only to expose it over RPC, and the script
// itself is covered by tests/utils/gitCredentialHelper.test.ts plus its
// real-git integration suite.
vi.mock("../../src/utils/gitCredentialHelper.js", () => ({
  installGitCredentialHelper: vi.fn(),
}));

// writeArtifactFile writes into the artifacts dir on the machine where the
// agent runs (the remote daemon). Stub fs/os so the path and bytes are
// observable without touching disk; the real functions are only used by
// writeArtifactFile, so the rest of the file is unaffected.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    mkdirSync: vi.fn(() => undefined),
    existsSync: vi.fn(() => false),
    writeFileSync: vi.fn(() => undefined),
    readdirSync: vi.fn(),
    realpathSync: vi.fn(),
    statSync: vi.fn(),
  };
});

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return {
    ...actual,
    tmpdir: vi.fn(() => "/tmp"),
    // Delegates to the real home by default: only the user-tier memory cases
    // point `~` somewhere disposable (they write files there).
    homedir: vi.fn(() => actual.homedir()),
  };
});

import { AgentBridge, RpcError } from "../../src/stdio/agentBridge.js";
import { INVALID_PARAMS } from "../../src/stdio/protocol.js";
import {
  mkdirSync,
  existsSync,
  writeFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentCallbacks,
  McpServerStatus,
  Message,
  QueuedMessage,
  Task,
  ToolPermissionContext,
} from "wave-agent-sdk";

// ── Helpers ──────────────────────────────────────────────────────

/** A fake repository root; sub-paths are derived with `path.join` so the
 *  session-root vs drifted-cwd assertions hold on Windows too. */
const REPO_ROOT = path.resolve("/fake/repo");

/** The real home, captured before any case points `~` at a temp dir. */
const REAL_HOME = homedir();

function createMockAgent(overrides: Record<string, unknown> = {}) {
  const messages: Message[] = [];
  const agent = {
    sessionId: "test-session-id",
    currentWorkdir: "/test/workdir",
    // 会话起点（不随 `cd` 漂移）：设置页三档记忆文件锚在它上面。
    sessionWorkdir: "/test/workdir",
    latestTotalTokens: 100,
    getContextWindow: vi.fn().mockReturnValue(200000),
    getMaxOutputTokens: vi.fn().mockReturnValue(32_000),
    messages,
    destroy: vi.fn(),
    restoreSession: vi.fn(),
    sendMessage: vi.fn(),
    bang: vi.fn(),
    abortMessage: vi.fn(),
    clearMessages: vi.fn(),
    truncateHistory: vi.fn(),
    removeQueuedMessage: vi.fn(),
    // `/rewind` 的两条路：列检查点、按 id 定位目标。两者都由 SDK 扫转录投影，
    // 这一层只被要求「把回包递出去」。
    getRewindCheckpoints: vi.fn().mockResolvedValue([]),
    findRewindTarget: vi.fn().mockResolvedValue(undefined),
    // 分页在 SDK 里对着内存列表切片：这一层只被要求「窗口传下去、回包原样答回来」。
    getMessagePage: vi.fn(async () => ({ messages: [], hasMore: false })),
    getThreadSummary: vi.fn(function (this: { messages?: Message[] }) {
      return { messageCount: (this.messages ?? []).length };
    }),
    compact: vi.fn().mockResolvedValue(undefined),
    getPermissionMode: vi.fn().mockReturnValue("default"),
    setPermissionMode: vi.fn(),
    // 本会话的附加目录（权限闸门的授权依据读它）：桥只负责把方法递出去 ——
    // 去重与「哪些目录算数」都在 SDK 里。
    getAdditionalDirectories: vi.fn().mockReturnValue([]),
    getMcpServers: vi.fn().mockReturnValue([]),
    connectMcpServer: vi.fn().mockResolvedValue(true),
    disconnectMcpServer: vi.fn().mockResolvedValue(true),
    getSlashCommands: vi.fn().mockReturnValue([]),
    getAvailableToolNames: vi.fn().mockReturnValue(["Bash", "Read", "Write"]),
    reloadConfiguration: vi.fn().mockResolvedValue(undefined),
    // The session-state family `getSessionInfo` reads (scenario 26).
    getTasks: vi.fn().mockResolvedValue([]),
    isCompacting: false,
    isCommandRunning: false,
    queuedMessages: [],
    getBackgroundTasks: vi.fn().mockReturnValue([]),
    // 设置页三档记忆文件（用户级 / 项目级 / 个人级）：读取由桥直读磁盘
    // （要区分「不存在」与「读不了」），写入仍归 SDK。
    writeUserMemoryContent: vi.fn().mockResolvedValue(undefined),
    writeProjectMemoryContent: vi.fn().mockResolvedValue(undefined),
    writeLocalMemoryContent: vi.fn().mockResolvedValue(undefined),
    // 凭据形态（spec desktop-account「认证方式」）：没有凭据的默认形态。
    getGatewayConfig: vi.fn().mockReturnValue({}),
    ...overrides,
  };
  return agent as unknown as Agent;
}

function createBridge() {
  const notifications: Array<{
    method: string;
    params: unknown;
    sessionId?: string;
  }> = [];
  const bridge = new AgentBridge({
    emit: (method, params, sessionId) =>
      notifications.push({ method, params, sessionId }),
  });
  return { bridge, notifications };
}

// ── Tests ────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAutoCompactThreshold).mockImplementation(
    (contextWindow, maxOutputTokens) =>
      Math.max(0, contextWindow - Math.min(maxOutputTokens, 20_000) - 13_000),
  );
  // The constructor applies the user-level settings env to process.env —
  // default the mock to an empty env so unrelated tests are unaffected.
  vi.mocked(loadUserConfigEnv).mockReturnValue({});
});

afterEach(() => {
  // 用户级记忆用例把 `~` 指到临时目录（那里会真的落盘），这里复位。
  vi.mocked(homedir).mockReturnValue(REAL_HOME);
  delete process.env.WAVE_SERVER_URL;
  // 凭据形态会读 OS 环境里的网关凭据（settings.json `env` 的下一层），
  // 逐条删干净，避免用例之间互相污染。
  delete process.env.WAVE_API_KEY;
  delete process.env.WAVE_BASE_URL;
});

// ── 进程级一次性提示 ─────────────────────────────────────────────

test("forwards a private-deployment license block as a global notification", () => {
  const { notifications } = createBridge();
  // 构造时订阅了 SDK 的进程级事件；这里手动触发它，验证桥把它变成不带
  // sessionId 的通知（spec enterprise/server-managed-config「私有化未授权时给出
  // 一次性提示」：拉配置早于任何会话，只能走全局通道）。
  const notify = vi.mocked(onHostNotice).mock.calls[0]?.[0];
  expect(notify).toBeTypeOf("function");

  notify?.({
    kind: "licenseBlocked",
    message: "产品尚未授权，请联系企业管理员上传 license",
  });

  expect(notifications).toEqual([
    {
      method: "hostNotice",
      params: {
        kind: "licenseBlocked",
        message: "产品尚未授权，请联系企业管理员上传 license",
      },
      sessionId: undefined,
    },
  ]);
});

test("forwards every notice kind unchanged", () => {
  const { notifications } = createBridge();
  const notify = vi.mocked(onHostNotice).mock.calls[0]?.[0];

  // 这条通道不只服务 license：登录过期等其它 kind 同样原样转发，桥不挑 kind、
  // 不加字段、不改文案，展示口径全交给宿主。
  notify?.({ kind: "authExpired", message: "登录已过期，请重新登录" });

  expect(notifications).toEqual([
    {
      method: "hostNotice",
      params: { kind: "authExpired", message: "登录已过期，请重新登录" },
      sessionId: undefined,
    },
  ]);
});

// ── initialize ───────────────────────────────────────────────────

test("initialize creates Agent with correct options and returns session info", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {
    workdir: "/test/workdir",
    model: "gpt-4",
    permissionMode: "acceptEdits",
  });

  expect(result).toEqual({
    sessionId: "test-session-id",
    currentWorkdir: "/test/workdir",
    // The session root travels as its own field, even when it currently equals
    // the live cwd (a fresh session has not had the chance to drift yet).
    sessionCwd: "/test/workdir",
    permissionMode: "default",
    latestTotalTokens: 100,
  });
  expect(Agent.create).toHaveBeenCalledTimes(1);

  // Verify callbacks and canUseTool were passed
  const options = vi.mocked(Agent.create).mock.calls[0][0];
  expect(options.workdir).toBe("/test/workdir");
  expect(options.model).toBe("gpt-4");
  expect(options.permissionMode).toBe("acceptEdits");
  expect(options.callbacks).toBeDefined();
  expect(options.canUseTool).toBeDefined();
});

test("initialize reports the session root separately from the live cwd (re-attach)", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent({
    sessionId: "live-1",
    currentWorkdir: path.join(REPO_ROOT, "packages", "code"),
  });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  // First initialize creates the session at the repo root.
  await bridge.handleRequest("initialize", { workdir: REPO_ROOT });

  // The session then bash-cd'd into a subdirectory: only the current cwd moved.
  const again = (await bridge.handleRequest("initialize", {
    workdir: REPO_ROOT,
    restoreSessionId: "live-1",
  })) as {
    currentWorkdir: string;
    sessionCwd: string;
  };

  // Re-attach reuses the live agent (no second Agent.create) and reports both
  // facts: where it is now, and the root it was created in. Hosts key the
  // sidebar group / project config off sessionCwd — deriving those from the
  // drifted cwd is what moved a resumed conversation into a subdirectory group.
  expect(Agent.create).toHaveBeenCalledTimes(1);
  expect(again.currentWorkdir).toBe(path.join(REPO_ROOT, "packages", "code"));
  expect(again.sessionCwd).toBe(REPO_ROOT);
});

test("initialize reports the repo root for a session created in a linked worktree", async () => {
  const { bridge } = createBridge();
  const worktreePath = path.join(REPO_ROOT, ".wave", "worktrees", "feat");
  vi.mocked(deriveWorktreeInfo).mockReturnValueOnce({
    path: worktreePath,
    branch: "wave-worktree-feat",
    repoRoot: REPO_ROOT,
    hookBased: false,
  });
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({ currentWorkdir: worktreePath }),
  );

  const result = (await bridge.handleRequest("initialize", {
    workdir: worktreePath,
  })) as {
    sessionCwd: string;
    repoRoot?: string;
    worktree?: {
      path: string;
      branch?: string;
      repoRoot: string;
      hookBased?: boolean;
    };
  };

  // A worktree conversation belongs to the repo it was forked from; the CLI
  // derives it from the session root so a host without an index entry (a
  // session picked off disk via /resume) can still group it correctly.
  expect(deriveWorktreeInfo).toHaveBeenCalledWith(worktreePath);
  expect(result.sessionCwd).toBe(worktreePath);
  expect(result.repoRoot).toBe(REPO_ROOT);
  // The full record travels too: that host has no creation record of its own,
  // and deleting the conversation must still remove the checkout and the branch
  // it was created on (not the worktree's current HEAD).
  expect(result.worktree).toEqual({
    path: worktreePath,
    branch: "worktree-feat",
    repoRoot: REPO_ROOT,
    hookBased: false,
  });
});

test("initialize omits the branch of a hook-based worktree", async () => {
  const { bridge } = createBridge();
  const worktreePath = path.join(REPO_ROOT, ".wave", "worktrees", "feat");
  vi.mocked(deriveWorktreeInfo).mockReturnValueOnce({
    path: worktreePath,
    branch: "wave-worktree-feat",
    repoRoot: REPO_ROOT,
    hookBased: true,
  });
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({ currentWorkdir: worktreePath }),
  );

  const result = (await bridge.handleRequest("initialize", {
    workdir: worktreePath,
  })) as { worktree?: { branch?: string; hookBased?: boolean } };

  // Removal of a hook-based worktree belongs to the WorktreeRemove hook, so
  // there is no branch for the host to delete — it must not be handed one.
  expect(result.worktree?.hookBased).toBe(true);
  expect(result.worktree?.branch).toBeUndefined();
});

test("initialize omits the repo root when the session root is not a worktree", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({ currentWorkdir: REPO_ROOT }),
  );

  const result = (await bridge.handleRequest("initialize", {
    workdir: REPO_ROOT,
  })) as Record<string, unknown>;

  expect("repoRoot" in result).toBe(false);
});

test("initialize passes pluginDirs as PluginConfig[]", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {
    pluginDirs: ["/path/to/plugin1", "/path/to/plugin2"],
  });

  const options = vi.mocked(Agent.create).mock.calls[0][0];
  expect(options.plugins).toEqual([
    { type: "local", path: "/path/to/plugin1" },
    { type: "local", path: "/path/to/plugin2" },
  ]);
});

test("initialize forwards worktreeName and isNewWorktree to Agent options", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {
    workdir: "/repo/.wave/worktrees/feat",
    worktreeName: "feat",
    isNewWorktree: true,
  });

  const options = vi.mocked(Agent.create).mock.calls[0][0];
  expect(options.worktreeName).toBe("feat");
  expect(options.isNewWorktree).toBe(true);
});

test("initialize forwards the declared entrypoint to Agent options", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
  vi.mocked(normalizeEntrypoint).mockReturnValue("jetbrains");

  await bridge.handleRequest("initialize", {
    workdir: "/repo",
    entrypoint: "jetbrains",
  });

  // The wire value is narrowed before it reaches the SDK; the table itself is
  // covered by tests/constants/telemetry.test.ts.
  expect(normalizeEntrypoint).toHaveBeenCalledWith("jetbrains");
  expect(vi.mocked(Agent.create).mock.calls[0][0].entrypoint).toBe("jetbrains");
});

test("initialize drops an unrecognised entrypoint instead of passing it on", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
  vi.mocked(normalizeEntrypoint).mockReturnValue(undefined);

  await bridge.handleRequest("initialize", {
    workdir: "/repo",
    entrypoint: "terminal",
  });

  // Nothing to record: an unknown value must not mint a series of its own.
  expect(vi.mocked(Agent.create).mock.calls[0][0].entrypoint).toBeUndefined();
});

test("updateConfig keeps the entrypoint across the agent recreation", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
  vi.mocked(normalizeEntrypoint).mockReturnValue("vscode");

  const init = (await bridge.handleRequest("initialize", {
    workdir: "/repo",
    entrypoint: "vscode",
  })) as { sessionId: string };
  vi.mocked(Agent.create).mockClear();

  await bridge.handleRequest(
    "updateConfig",
    { model: "gpt-4" },
    init.sessionId,
  );

  // The host declaration outlives the rebuild — an updateConfig replaces the
  // agent, not the host that asked for the session.
  expect(vi.mocked(Agent.create).mock.calls[0][0].entrypoint).toBe("vscode");
});

// ── Callbacks → Notifications ────────────────────────────────────

test("onAssistantContentUpdated emits assistantContentUpdated notification", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  const params = {
    messageId: "msg-1",
    chunk: "Hello",
    stage: "streaming" as const,
  };
  callbacks.onAssistantContentUpdated!(params);

  // The wire carries only the delta (accumulated is stripped) — spec: 流式通知纯增量负载
  expect(notifications).toContainEqual({
    method: "assistantContentUpdated",
    params: { messageId: "msg-1", chunk: "Hello", stage: "streaming" },
    sessionId: "test-session-id",
  });
});

test("onToolBlockUpdated strips parameters only at streaming stage", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  // streaming: only the delta (parametersChunk) crosses the wire
  callbacks.onToolBlockUpdated!({
    messageId: "msg-1",
    id: "tool-1",
    name: "Bash",
    parameters: '{"command":"echo hi"}',
    parametersChunk: '{"command":"e',
    stage: "streaming",
  });
  expect(notifications).toContainEqual({
    method: "toolBlockUpdated",
    params: {
      messageId: "msg-1",
      id: "tool-1",
      name: "Bash",
      parametersChunk: '{"command":"e',
      stage: "streaming",
    },
    sessionId: "test-session-id",
  });

  // running (forked-skill snapshot): full parameters must be kept — stripping
  // here would permanently lose the parameters in hosts (no end update carries them)
  callbacks.onToolBlockUpdated!({
    messageId: "msg-2",
    id: "tool-2",
    name: "Skill",
    parameters: "prepared content",
    stage: "running",
  });
  expect(notifications).toContainEqual({
    method: "toolBlockUpdated",
    params: {
      messageId: "msg-2",
      id: "tool-2",
      name: "Skill",
      parameters: "prepared content",
      stage: "running",
    },
    sessionId: "test-session-id",
  });

  // end: authoritative full value, kept verbatim
  callbacks.onToolBlockUpdated!({
    messageId: "msg-1",
    id: "tool-1",
    parameters: '{"command":"echo hi"}',
    result: "hi",
    success: true,
    stage: "end",
  });
  expect(notifications).toContainEqual({
    method: "toolBlockUpdated",
    params: {
      messageId: "msg-1",
      id: "tool-1",
      parameters: '{"command":"echo hi"}',
      result: "hi",
      success: true,
      stage: "end",
    },
    sessionId: "test-session-id",
  });
});

test("onCompactBlockAdded emits compactBlockAdded notification", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  const compactMessage: Message = {
    id: "c1",
    role: "assistant",
    timestamp: new Date().toISOString(),
    blocks: [{ type: "compact" as const, content: "summary content" }],
  };
  callbacks.onCompactBlockAdded!("summary content", compactMessage);

  expect(notifications).toContainEqual({
    method: "compactBlockAdded",
    params: { content: "summary content", message: compactMessage },
    sessionId: "test-session-id",
  });
});

test("onCompactionStateChange emits compactionStateChange notification", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  callbacks.onCompactionStateChange!(true);

  expect(notifications).toContainEqual({
    method: "compactionStateChange",
    params: { isCompacting: true },
    sessionId: "test-session-id",
  });
});

// ── compact request ───────────────────────────────────────────────

test("compact request with customInstructions calls agent.compact and returns null", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest(
    "compact",
    { customInstructions: "focus on tests" },
    sessionId,
  );

  expect(mockAgent.compact).toHaveBeenCalledWith("focus on tests");
  expect(r).toBeNull();
});

test("compact request without customInstructions calls agent.compact with undefined", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest("compact", {}, sessionId);

  expect(mockAgent.compact).toHaveBeenCalledWith(undefined);
  expect(r).toBeNull();
});

// ── backgroundCurrentTask request ─────────────────────────────────

test("backgroundCurrentTask request calls agent.backgroundCurrentTask and returns null", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent({
    backgroundCurrentTask: vi.fn().mockResolvedValue(undefined),
  });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest("backgroundCurrentTask", {}, sessionId);

  expect(mockAgent.backgroundCurrentTask).toHaveBeenCalledTimes(1);
  expect(r).toBeNull();
});

test("onUserMessageAdded finds last user message and emits notification", async () => {
  const { bridge, notifications } = createBridge();
  const userMessage = {
    id: "msg-1",
    role: "user",
    blocks: [{ type: "text", content: "hello" }],
  } as unknown as Message;
  const mockAgent = createMockAgent({ messages: [userMessage] });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  callbacks.onUserMessageAdded!({} as never);

  expect(notifications).toContainEqual({
    method: "userMessageAdded",
    params: { message: userMessage },
    sessionId: "test-session-id",
  });
});

test("onAssistantMessageAdded finds message by id and emits notification", async () => {
  const { bridge, notifications } = createBridge();
  const assistantMessage = {
    id: "msg-2",
    role: "assistant",
    blocks: [{ type: "text", content: "hi" }],
  } as unknown as Message;
  const mockAgent = createMockAgent({ messages: [assistantMessage] });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  callbacks.onAssistantMessageAdded!("msg-2");

  expect(notifications).toContainEqual({
    method: "assistantMessageAdded",
    params: { message: assistantMessage },
    sessionId: "test-session-id",
  });
});

test("onLoadingChange emits loadingChange notification", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  callbacks.onLoadingChange!(true);

  expect(notifications).toContainEqual({
    method: "loadingChange",
    params: { loading: true, latestTotalTokens: 100 },
    sessionId: "test-session-id",
  });
  // Context usage is pushed via onLatestTotalTokensChange, not piggybacked on
  // loading transitions (aligned with the CLI's own token-tracking callback).
  expect(notifications).not.toContainEqual(
    expect.objectContaining({ method: "contextUsage" }),
  );
});

test("onLatestTotalTokensChange emits contextUsage notification", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  callbacks.onLatestTotalTokensChange!(50000);

  // 环的百分比是窗口分母（50000 / 200000），与 /context 面板同一个数 —— CLI 那行
  // `N% until auto-compact` 才用压缩阈值分母（见 remoteNotifications 的
  // remainingPercentOf，方向是剩余）。
  // 推送带的是整份快照：百分比加上算它用的两个原料（tokens / 窗口）。界面上的
  // 「已用 / 窗口」那一行读同一份数据，不去另一条 RPC 借数。
  expect(notifications).toContainEqual({
    method: "contextUsage",
    params: { percent: 25, tokens: 50_000, window: 200_000 },
    sessionId: "test-session-id",
  });
});

test("onNoticeAdded emits noticeAdded notification", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  callbacks.onNoticeAdded!({ level: "error", content: "something went wrong" });

  expect(notifications).toContainEqual({
    method: "noticeAdded",
    params: { level: "error", content: "something went wrong" },
    sessionId: "test-session-id",
  });
});

test("onNoticeAdded carries scope on the wire, and adds no key when there is none", async () => {
  // The desktop host tells "the error that ended the turn" (`scope: "turn"`)
  // from a non-blocking one by this key alone (desktop-notifications.md 故事 2
  // 场景 3), so the wire must neither drop it nor add it as `undefined`.
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  callbacks.onNoticeAdded!({
    level: "error",
    content: "stopped",
    scope: "turn",
  });
  callbacks.onNoticeAdded!({
    level: "error",
    content: "hook failed",
    scope: "event",
  });
  callbacks.onNoticeAdded!({ level: "error", content: "no scope" });

  expect(notifications).toContainEqual({
    method: "noticeAdded",
    params: { level: "error", content: "stopped", scope: "turn" },
    sessionId: "test-session-id",
  });
  expect(notifications).toContainEqual({
    method: "noticeAdded",
    params: { level: "error", content: "hook failed", scope: "event" },
    sessionId: "test-session-id",
  });
  const plain = notifications.find(
    (n) =>
      n.method === "noticeAdded" &&
      (n.params as { content: string }).content === "no scope",
  )!;
  expect("scope" in (plain.params as object)).toBe(false);
});

test("onPermissionModeChange emits permissionModeChange notification", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  callbacks.onPermissionModeChange!("plan");

  expect(notifications).toContainEqual({
    method: "permissionModeChange",
    params: { mode: "plan" },
    sessionId: "test-session-id",
  });
});

test("onCommandRunningChange emits commandRunningChange notification", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  callbacks.onCommandRunningChange!(true);

  expect(notifications).toContainEqual({
    method: "commandRunningChange",
    params: { running: true },
    sessionId: "test-session-id",
  });
});

test("onQueuedMessagesChange emits queuedMessagesChange notification", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  const queued = [{ id: "q1", content: "hello" }] as QueuedMessage[];
  callbacks.onQueuedMessagesChange!(queued);

  expect(notifications).toContainEqual({
    method: "queuedMessagesChange",
    params: { messages: queued },
    sessionId: "test-session-id",
  });
});

test("onTasksChange emits tasksChange notification", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  const tasks = [{ id: "t1", subject: "Task 1", status: "pending" }] as Task[];
  callbacks.onTasksChange!(tasks);

  expect(notifications).toContainEqual({
    method: "tasksChange",
    params: { tasks },
    sessionId: "test-session-id",
  });
});

test("onSessionIdChange emits sessionIdChange notification", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  callbacks.onSessionIdChange!("session-new");

  expect(notifications).toContainEqual({
    method: "sessionIdChange",
    params: { sessionId: "session-new" },
    sessionId: "test-session-id",
  });
});

test("onSessionIdChange with unchanged session id skips re-key", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  // oldSessionId === newSessionId → the re-key condition is skipped
  callbacks.onSessionIdChange!("test-session-id");

  expect(notifications).toContainEqual({
    method: "sessionIdChange",
    params: { sessionId: "test-session-id" },
    sessionId: "test-session-id",
  });
});

test("onSessionIdChange after destroy handles missing sessions entry", async () => {
  const { bridge, notifications } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  // destroy removes the sessions map entry while registeredSessionId stays set
  await bridge.handleRequest("destroy", {}, sessionId);

  callbacks.onSessionIdChange!("session-after-destroy");

  expect(notifications).toContainEqual({
    method: "sessionIdChange",
    params: { sessionId: "session-after-destroy" },
    sessionId,
  });
});

test("onMcpServersChange emits mcpServersChange notification", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  const servers = [
    { name: "server1", status: "connected" },
  ] as McpServerStatus[];
  callbacks.onMcpServersChange!(servers);

  expect(notifications).toContainEqual({
    method: "mcpServersChange",
    params: { servers },
    sessionId: "test-session-id",
  });
});

test("onQuotaHeaders relays the raw header map as a quotaHeaders notification", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  const headers = {
    "x-codechat-quota-status": "allowed_warning",
    "x-codechat-quota-weekly-utilization": "82",
  };
  callbacks.onQuotaHeaders!(headers);

  expect(notifications).toContainEqual({
    method: "quotaHeaders",
    params: { headers },
    sessionId: "test-session-id",
  });
});

// ── canUseTool permission flow ───────────────────────────────────

test("canUseTool emits permissionRequest and resolves when permissionResponse received", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});
  const options = vi.mocked(Agent.create).mock.calls[0][0];
  const canUseTool = options.canUseTool!;

  const context: ToolPermissionContext = {
    toolName: "Bash",
    permissionMode: "default",
    toolInput: { command: "ls" },
  };

  const permissionPromise = canUseTool(context);

  // Wait for notification to be emitted
  await vi.waitFor(() => {
    expect(notifications.some((n) => n.method === "permissionRequest")).toBe(
      true,
    );
  });

  const permNotification = notifications.find(
    (n) => n.method === "permissionRequest",
  )!;
  expect(permNotification.sessionId).toBe("test-session-id");
  const requestId = (permNotification.params as { requestId: string })
    .requestId;

  // Client responds with allow (permissionResponse uses requestId, no sessionId needed)
  bridge.handleNotification("permissionResponse", {
    requestId,
    decision: { behavior: "allow" },
  });

  const decision = await permissionPromise;
  expect(decision.behavior).toBe("allow");
});

// 审批卡是每个客户端各挂一份的，请求只有一份：谁答掉的，别处那张卡就得靠这条
// 通知撤（spec ui/confirm-ui.md「同一条审批只有一份，谁答都算数」）。没有它，
// 用户从手机上答完几条回到桌面端，桌面端压着一排已经答过的卡。
test("permissionResponse emits permissionResolved for every client", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});
  const canUseTool = vi.mocked(Agent.create).mock.calls[0][0].canUseTool!;
  const permissionPromise = canUseTool({
    toolName: "Bash",
    permissionMode: "default",
    toolInput: { command: "ls" },
  });

  await vi.waitFor(() => {
    expect(notifications.some((n) => n.method === "permissionRequest")).toBe(
      true,
    );
  });
  const requestId = (
    notifications.find((n) => n.method === "permissionRequest")!.params as {
      requestId: string;
    }
  ).requestId;

  bridge.handleNotification("permissionResponse", {
    requestId,
    decision: { behavior: "allow" },
  });

  await permissionPromise;
  await vi.waitFor(() => {
    expect(notifications.some((n) => n.method === "permissionResolved")).toBe(
      true,
    );
  });
  const resolved = notifications.find(
    (n) => n.method === "permissionResolved",
  )!;
  expect(resolved.params).toEqual({ requestId });
  // 会话归属照旧：宿主按 sessionId 路由，撤卡才能落到正确的会话上。
  expect(resolved.sessionId).toBe("test-session-id");

  // 同一条 requestId 再答一次是未知 id，什么都不发。
  bridge.handleNotification("permissionResponse", {
    requestId,
    decision: { behavior: "deny" },
  });
  expect(
    notifications.filter((n) => n.method === "permissionResolved"),
  ).toHaveLength(1);
});

// 关掉确认卡（关闭键 / Esc）在线上是一条**不带 message** 的 deny，它在用户这边
// 就结束这一轮：桌面端 / VS Code / JetBrains 都是 denied → abortMessage，远控
// 链路少了这一步，手机上关掉提问弹窗后模型会拿着「用户拒绝了」继续往下做
// （spec ui/confirm-ui.md 场景 2 / 5、remote/remote-web.md 场景 24）。
test("permissionResponse deny without feedback aborts the session's turn", async () => {
  const { bridge, notifications } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  await bridge.handleRequest("initialize", {});
  const canUseTool = vi.mocked(Agent.create).mock.calls[0][0].canUseTool!;
  const permissionPromise = canUseTool({
    toolName: "AskUserQuestion",
    permissionMode: "default",
  });

  await vi.waitFor(() => {
    expect(notifications.some((n) => n.method === "permissionRequest")).toBe(
      true,
    );
  });
  const requestId = (
    notifications.find((n) => n.method === "permissionRequest")!.params as {
      requestId: string;
    }
  ).requestId;

  bridge.handleNotification("permissionResponse", {
    requestId,
    decision: { behavior: "deny" },
  });

  await expect(permissionPromise).resolves.toEqual({ behavior: "deny" });
  expect(mockAgent.abortMessage).toHaveBeenCalledTimes(1);
});

test("permissionResponse deny with feedback only rejects the tool", async () => {
  const { bridge, notifications } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  await bridge.handleRequest("initialize", {});
  const canUseTool = vi.mocked(Agent.create).mock.calls[0][0].canUseTool!;
  const permissionPromise = canUseTool({
    toolName: "Bash",
    permissionMode: "default",
    toolInput: { command: "rm -rf build" },
  });

  await vi.waitFor(() => {
    expect(notifications.some((n) => n.method === "permissionRequest")).toBe(
      true,
    );
  });
  const requestId = (
    notifications.find((n) => n.method === "permissionRequest")!.params as {
      requestId: string;
    }
  ).requestId;

  bridge.handleNotification("permissionResponse", {
    requestId,
    decision: { behavior: "deny", message: "先换成 rm -rf build/out" },
  });

  await expect(permissionPromise).resolves.toEqual({
    behavior: "deny",
    message: "先换成 rm -rf build/out",
  });
  expect(mockAgent.abortMessage).not.toHaveBeenCalled();
});

test("an approval never aborts the session's turn", async () => {
  const { bridge, notifications } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  await bridge.handleRequest("initialize", {});
  const canUseTool = vi.mocked(Agent.create).mock.calls[0][0].canUseTool!;
  const permissionPromise = canUseTool({
    toolName: "Bash",
    permissionMode: "default",
  });

  await vi.waitFor(() => {
    expect(notifications.some((n) => n.method === "permissionRequest")).toBe(
      true,
    );
  });
  const requestId = (
    notifications.find((n) => n.method === "permissionRequest")!.params as {
      requestId: string;
    }
  ).requestId;

  bridge.handleNotification("permissionResponse", {
    requestId,
    decision: { behavior: "allow" },
  });

  await expect(permissionPromise).resolves.toEqual({ behavior: "allow" });
  expect(mockAgent.abortMessage).not.toHaveBeenCalled();
});

test("canUseTool stays pending without auto-deny (no timeout)", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});
  const options = vi.mocked(Agent.create).mock.calls[0][0];
  const canUseTool = options.canUseTool!;

  const context: ToolPermissionContext = {
    toolName: "Write",
    permissionMode: "default",
  };

  vi.useFakeTimers();
  const permissionPromise = canUseTool(context);

  // Advance well past any former timeout — promise must NOT resolve
  let resolved = false;
  permissionPromise.then(() => {
    resolved = true;
  });
  vi.advanceTimersByTime(10 * 60 * 1000);
  expect(resolved).toBe(false);

  // Cleanup: resolve via permissionResponse so the promise doesn't hang
  vi.useRealTimers();
});

// ── Request routing ──────────────────────────────────────────────

test("sendMessage calls agent.sendMessage with text and images", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  await bridge.handleRequest(
    "sendMessage",
    {
      text: "hello world",
      images: [{ path: "/img.png", mimeType: "image/png" }],
    },
    sessionId,
  );

  expect(mockAgent.sendMessage).toHaveBeenCalledWith("hello world", [
    { path: "/img.png", mimeType: "image/png" },
  ]);
});

test("sendMessage keeps the dataURL image bytes and records the temp file path", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  await bridge.handleRequest(
    "sendMessage",
    {
      text: "hello world",
      images: [
        { path: "data:image/png;base64,aGVsbG8=", mimeType: "image/png" },
      ],
    },
    sessionId,
  );

  const forwarded = vi.mocked(mockAgent.sendMessage).mock.calls[0][1];
  expect(forwarded).toHaveLength(1);
  // The bytes stay in the block (every GUI previews them in place); the temp
  // file only exists to give the model a `[Image source: <path>]`.
  expect(forwarded![0].path).toBe("data:image/png;base64,aGVsbG8=");
  expect(forwarded![0].mimeType).toBe("image/png");
  // tmpdir is mocked to "/tmp"; path.join renders platform-native separators,
  // so assert via path helpers instead of a hardcoded POSIX regex.
  expect(path.dirname(forwarded![0].filePath!)).toBe(
    path.dirname(path.join(tmpdir(), "x")),
  );
  expect(path.basename(forwarded![0].filePath!)).toMatch(
    /^wave-image-.*\.png$/,
  );
  // "aGVsbG8=" base64-decodes to "hello"
  expect(writeFileSync).toHaveBeenCalledWith(
    forwarded![0].filePath,
    Buffer.from("hello"),
  );
});

test("updateQueuedMessage keeps the dataURL image bytes and records the temp file path", async () => {
  const { bridge } = createBridge();
  const updateQueuedMessageById = vi.fn<
    (
      id: string,
      update: {
        content: string;
        images?: Array<{ path: string; mimeType: string; filePath?: string }>;
      },
    ) => boolean
  >(() => true);
  const mockAgent = createMockAgent({ updateQueuedMessageById });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  await bridge.handleRequest(
    "updateQueuedMessage",
    {
      id: "queued-1",
      text: "updated",
      images: [
        { path: "data:image/jpeg;base64,aGVsbG8=", mimeType: "image/jpeg" },
      ],
    },
    sessionId,
  );

  const forwarded = updateQueuedMessageById.mock.calls[0][1];
  expect(forwarded.content).toBe("updated");
  expect(forwarded.images).toHaveLength(1);
  const image = forwarded.images![0];
  expect(image.path).toBe("data:image/jpeg;base64,aGVsbG8=");
  expect(image.mimeType).toBe("image/jpeg");
  expect(path.dirname(image.filePath!)).toBe(
    path.dirname(path.join(tmpdir(), "x")),
  );
  expect(path.basename(image.filePath!)).toMatch(/^wave-image-.*\.jpg$/);
  expect(writeFileSync).toHaveBeenCalledWith(
    image.filePath,
    Buffer.from("hello"),
  );
});

test("bang calls agent.bang with command", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  await bridge.handleRequest("bang", { command: "git status" }, sessionId);

  expect(mockAgent.bang).toHaveBeenCalledWith("git status");
});

test("abortMessage calls agent.abortMessage", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  await bridge.handleRequest("abortMessage", {}, sessionId);

  expect(mockAgent.abortMessage).toHaveBeenCalled();
});

test("abortMessage forwards the queue options a host sends", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  // "This conversation is being replaced" (VS Code clearChat / restoreSession /
  // updateConfig, desktop config rebuild) — see
  // core/agent-lifecycle.md 中断只中止当前轮, 边界情况.
  await bridge.handleRequest(
    "abortMessage",
    { clearQueue: true, resumeQueue: false },
    sessionId,
  );

  expect(mockAgent.abortMessage).toHaveBeenCalledWith({
    clearQueue: true,
    resumeQueue: false,
  });
});

// 中断 = 这一轮作废，挂在它身上的待审批也一起作废（spec ui/confirm-ui.md 边界
// 「中断本轮之后那张卡会残留吗」）。只从表里删是不够的：`toolManager.execute`
// 正 await 那个 promise，没人答就等于这次工具调用永远停在「跑着」，而回合的
// 收尾（上下文落盘、turn 结束、队列续跑）全排在它后面。答案按「用户中止」给
// （deny + 那句取消文案），与点掉卡片同一语义。
test("abortMessage answers the turn's pending permission", async () => {
  const { bridge, notifications } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const canUseTool = vi.mocked(Agent.create).mock.calls[0][0].canUseTool!;
  const permissionPromise = canUseTool({
    toolName: "Bash",
    permissionMode: "default",
    toolInput: { command: "pnpm install" },
  });

  await vi.waitFor(() => {
    expect(notifications.some((n) => n.method === "permissionRequest")).toBe(
      true,
    );
  });

  await bridge.handleRequest("abortMessage", {}, sessionId);

  await expect(permissionPromise).resolves.toEqual({
    behavior: "deny",
    message: "Operation cancelled by user",
  });
  // 撤卡走的是「别处答完」那条广播，远控页 / 桌面端据此把卡收掉。
  expect(
    notifications.filter((n) => n.method === "permissionResolved"),
  ).toHaveLength(1);
});

test("clearMessages calls agent.clearMessages", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  await bridge.handleRequest("clearMessages", {}, sessionId);

  expect(mockAgent.clearMessages).toHaveBeenCalled();
});

test("getMessages returns agent messages", async () => {
  const { bridge } = createBridge();
  const testMessages = [
    { id: "1", role: "user", blocks: [] },
  ] as unknown as Message[];
  const mockAgent = createMockAgent({ messages: testMessages });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest("getMessages", {}, sessionId);

  expect(r).toMatchObject({ messages: testMessages });
});

// A host webview that gets re-created (window reload with no
// retainContextWhenHidden for the view, panel reopened) asks for the message
// list on webviewReady but receives no contextUsage notification at all — the
// push only fires on a token change. Carrying the percentage in the pull
// response lets every host restore the ring without a per-host cache.
test("getMessages carries the session's context-usage percentage", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent({ latestTotalTokens: 50000 });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest("getMessages", {}, sessionId);

  expect(r).toMatchObject({ contextUsagePercent: 25 }); // 50000 / 200000
});

test("getMessages omits contextUsagePercent when the session has no tokens yet", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent({ latestTotalTokens: 0 });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = (await bridge.handleRequest("getMessages", {}, sessionId)) as {
    contextUsagePercent?: number;
  };

  expect(r.contextUsagePercent).toBeUndefined();
});

// ── getMessages: the optional window (remote clients) ────────────
//
// 窗口本身由 SDK 对着内存列表切片（翻页算术的用例在 `agent-sdk` 的
// `messageManager.paging`）。这里只钉住这一层的契约：窗口原样传下去、没有窗口时
// 答 agent 手上那份列表、非法窗口直接拒绝、以及会话列表要的两个总数随回包一起
// 下发。

function windowedMessages(count: number): Message[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `m${i}`,
    role: i % 2 === 0 ? "user" : "assistant",
    blocks: [],
  })) as unknown as Message[];
}

async function bridgeWithMessages(count: number) {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent({ messages: windowedMessages(count) });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);
  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  return { bridge, sessionId, mockAgent };
}

type MessageWindowResult = {
  messages: Message[];
  reset?: boolean;
  hasMore?: boolean;
  anchorLost?: boolean;
};

test("getMessages hands the parameters to the SDK unchanged", async () => {
  const { bridge, sessionId, mockAgent } = await bridgeWithMessages(10);
  vi.mocked(mockAgent.getMessagePage).mockResolvedValue({
    messages: windowedMessages(3),
  });

  const r = (await bridge.handleRequest(
    "getMessages",
    { since: undefined, limit: 3 },
    sessionId,
  )) as MessageWindowResult;

  expect(mockAgent.getMessagePage).toHaveBeenCalledWith({ limit: 3 });
  expect(r.messages).toHaveLength(3);
});

test("getMessages forwards the before anchor the earlier-page request carries", async () => {
  // 上翻取更早的锚点就在这一个参数上：漏传时 SDK 退回「首屏」分支，每次都答
  // 同一份内存尾部，页面永远接不上更早的页（真机上表现为上翻到底反复要同一页、
  // 压缩之前的历史一条都翻不出来）。
  const { bridge, sessionId, mockAgent } = await bridgeWithMessages(10);
  vi.mocked(mockAgent.getMessagePage).mockResolvedValue({
    messages: windowedMessages(2),
    hasMore: true,
  });

  const r = (await bridge.handleRequest(
    "getMessages",
    { before: "m7", limit: 2 },
    sessionId,
  )) as MessageWindowResult;

  expect(mockAgent.getMessagePage).toHaveBeenCalledWith({
    before: "m7",
    limit: 2,
  });
  expect(r.hasMore).toBe(true);
});

test("getMessages without parameters answers the agent's own list", async () => {
  const { bridge, sessionId, mockAgent } = await bridgeWithMessages(10);

  const r = (await bridge.handleRequest(
    "getMessages",
    {},
    sessionId,
  )) as MessageWindowResult;

  expect(mockAgent.getMessagePage).not.toHaveBeenCalled();
  expect(r.messages).toHaveLength(10);
});

test("getMessages carries the thread totals the session list needs", async () => {
  // 宿主缓存只剩一页，条数与标题兜底已经数不出来了：这份回包是它们唯一的来源。
  const { bridge, sessionId } = await bridgeWithMessages(10);

  const r = (await bridge.handleRequest("getMessages", {}, sessionId)) as {
    threadSummary?: { messageCount: number };
  };

  expect(r.threadSummary?.messageCount).toBe(10);
});

test("getMessages rejects a non-positive limit instead of silently widening", async () => {
  // A caller that asked for a bound and got the whole thread back has no way to
  // notice — refuse loudly rather than hand a phone the 13 MB page it was
  // trying to avoid.
  const { bridge, sessionId } = await bridgeWithMessages(4);

  await expect(
    bridge.handleRequest("getMessages", { limit: 0 }, sessionId),
  ).rejects.toThrow(/limit must be a positive integer/);
});

test("listDaemonSessions labels live sessions for the remote page's list", async () => {
  const { bridge } = createBridge();
  // The SDK module is auto-mocked; give getMessageContent a real-ish implementation.
  vi.mocked(getMessageContent).mockImplementation((m) => {
    const block = m.blocks.find((b) => b.type === "text");
    return block && "content" in block ? (block.content as string) : "";
  });
  const displayMessages = [
    // A meta user message is UI scaffolding, not something the user typed, so it
    // must not become the session's label.
    {
      id: "m1",
      role: "user",
      isMeta: true,
      blocks: [{ type: "text", content: "system reminder" }],
      timestamp: "2026-10-14T10:00:00.000Z",
    },
    {
      id: "m2",
      role: "user",
      blocks: [{ type: "text", content: "  修一下登录页的报错  " }],
      timestamp: "2026-10-14T10:00:01.000Z",
    },
    {
      id: "m3",
      role: "assistant",
      blocks: [{ type: "text", content: "好" }],
      timestamp: "2026-10-14T10:00:09.000Z",
    },
  ] as Message[];
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({
      displayMessages,
      customTitle: "登录页",
      // 宿主缓存只剩一页，条数与首条正文由 SDK 的计数器给出。
      getThreadSummary: () => ({
        messageCount: 3,
        firstUserText: "修一下登录页的报错",
        lastActiveAt: "2026-10-14T10:00:09.000Z",
      }),
    }),
  );

  await bridge.handleRequest("initialize", {});
  const result = (await bridge.handleRequest("listDaemonSessions", {})) as {
    sessions: Array<Record<string, unknown>>;
  };

  expect(result.sessions).toHaveLength(1);
  expect(result.sessions[0]).toMatchObject({
    sessionId: "test-session-id",
    sessionCwd: "/test/workdir",
    customTitle: "登录页",
    firstMessage: "修一下登录页的报错",
    // The ordering key is the *last* display message, so a running session sorts
    // above an idle one that was started later.
    lastActiveAt: "2026-10-14T10:00:09.000Z",
    messageCount: 3,
  });
});

test("listDaemonSessions omits the label fields it has no material for", async () => {
  const { bridge } = createBridge();
  vi.mocked(getMessageContent).mockImplementation(() => "");
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});
  const result = (await bridge.handleRequest("listDaemonSessions", {})) as {
    sessions: Array<Record<string, unknown>>;
  };

  // Absent rather than empty: the page's list falls back to its own placeholder
  // and its sort key, and an older CLI that never heard of these fields stays
  // wire-compatible either way.
  expect(result.sessions[0]).not.toHaveProperty("customTitle");
  expect(result.sessions[0]).not.toHaveProperty("firstMessage");
  expect(result.sessions[0]).not.toHaveProperty("lastActiveAt");
});

test("listRewindCheckpoints passes the SDK's table through, flattening the text", async () => {
  const { bridge } = createBridge();
  // 「哪些算检查点」「同 id 怎么去重」已经在 SDK 那侧（扫转录时投影），这里只剩
  // 页面要的形状：`{id, content}`，空白压成单空格，`index` 摘掉（页码回滚是另
  // 一次 `rewindToMessage` 调用，不需要位置）。
  const mockAgent = createMockAgent({
    getRewindCheckpoints: vi.fn().mockResolvedValue([
      { id: "u1", content: "first\n  message", index: 0 },
      { id: "u3", content: "second", index: 4 },
    ]),
  });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest("listRewindCheckpoints", {}, sessionId);

  expect(r).toEqual({
    checkpoints: [
      { id: "u1", content: "first message" },
      { id: "u3", content: "second" },
    ],
  });
});

test("listRewindCheckpoints keeps the order the SDK projected", async () => {
  const { bridge } = createBridge();
  // 顺序（= 转录里的先后）由 SDK 决定，这一层不许再排一遍或再合并一遍：
  // 压缩 append-only 的同 id 折叠也归 SDK（见 session.rewindCheckpoints 测试）。
  const mockAgent = createMockAgent({
    getRewindCheckpoints: vi.fn().mockResolvedValue([
      { id: "u1", content: "one", index: 0 },
      { id: "u2", content: "two", index: 2 },
      { id: "u3", content: "three", index: 4 },
    ]),
  });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest("listRewindCheckpoints", {}, sessionId);

  expect(r).toEqual({
    checkpoints: [
      { id: "u1", content: "one" },
      { id: "u2", content: "two" },
      { id: "u3", content: "three" },
    ],
  });
});

test("listRewindCheckpoints returns empty list when no user messages", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest("listRewindCheckpoints", {}, sessionId);

  expect(r).toEqual({ checkpoints: [] });
});

test("exportTranscript 在**会话所在的机器**上读转录，回包原样过线", async () => {
  const { bridge } = createBridge();
  // 远端会话的转录在远端磁盘上：路径必须取自这个 agent 自己，宿主（桌面主进程）
  // 连拼都拼不出来。渲染与清单组装都在 SDK 里（tests/services/transcriptArchive），
  // 这一层只被要求「把会话事实交下去、把三样东西递回来」。
  const archive = {
    markdown: "# 会话记录\n",
    manifestJson: '{ "messages": 1 }\n',
    jsonlBase64: "eyJpZCI6Im0xIn0K",
    jsonlBytes: 13,
    jsonlTooLarge: false,
  };
  vi.mocked(exportTranscriptArchive).mockResolvedValue(archive);
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({
      sessionFilePath: path.join("/fake/sessions", "s1.jsonl"),
      getModelConfig: vi.fn().mockReturnValue({ model: "gpt-4" }),
    }),
  );

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest(
    "exportTranscript",
    { appVersion: "1.2.3", platform: "win32" },
    sessionId,
  );

  expect(r).toEqual(archive);
  expect(exportTranscriptArchive).toHaveBeenCalledWith({
    transcriptPath: path.join("/fake/sessions", "s1.jsonl"),
    // 会话起点，不是 `currentWorkdir`：清单要回答「这个会话是在哪儿开的」。
    workdir: "/test/workdir",
    model: "gpt-4",
    appVersion: "1.2.3",
    platform: "win32",
  });
});

test("exportTranscript 只带字符串形态的宿主事实，缺了就不带这个键", async () => {
  const { bridge } = createBridge();
  vi.mocked(exportTranscriptArchive).mockResolvedValue({
    markdown: "",
    manifestJson: "{}",
    jsonlBytes: 0,
    jsonlTooLarge: false,
  });
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({
      sessionFilePath: path.join("/fake/sessions", "s1.jsonl"),
      getModelConfig: vi.fn().mockReturnValue({ model: "" }),
    }),
  );

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  await bridge.handleRequest(
    "exportTranscript",
    // 老宿主 / 手写请求可能塞进来非字符串，不能当成事实写进清单。
    { appVersion: 42, platform: "" },
    sessionId,
  );

  expect(exportTranscriptArchive).toHaveBeenCalledWith({
    transcriptPath: path.join("/fake/sessions", "s1.jsonl"),
    workdir: "/test/workdir",
  });
});

test("转录读不到时把 SDK 那句原话过线：RPC 只带 message，「没了」与「读不了」不能混", async () => {
  const { bridge } = createBridge();
  const error = new TranscriptUnavailableError(
    "missing",
    "Session transcript not found: /fake/sessions/s1.jsonl",
  );
  const wording =
    "Session transcript not found: /fake/sessions/s1.jsonl. It may have been removed by cleanupPeriodDays (default 30 days).";
  vi.mocked(describeTranscriptUnavailable).mockReturnValue(wording);
  vi.mocked(exportTranscriptArchive).mockRejectedValue(error);
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({
      sessionFilePath: path.join("/fake/sessions", "s1.jsonl"),
      getModelConfig: vi.fn().mockReturnValue({ model: "gpt-4" }),
    }),
  );

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;

  await expect(
    bridge.handleRequest("exportTranscript", {}, sessionId),
  ).rejects.toThrow(wording);
  // 文案在 SDK 里定死一次，桌面端与 CLI 说的才是同一句话。
  expect(describeTranscriptUnavailable).toHaveBeenCalledWith(error);
});

test("getSessionInfo returns session info", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest("getSessionInfo", {}, sessionId);

  expect(r).toEqual({
    sessionId: "test-session-id",
    sessionCwd: "/test/workdir",
    latestTotalTokens: 100,
    permissionMode: "default",
    availableTools: ["Bash", "Read", "Write"],
    // The session-state family the remote page re-reads (scenario 26).
    tasks: [],
    isCompacting: false,
    isCommandRunning: false,
    queuedMessages: [],
    // 后台任务也在这族里：`/tasks` 弹窗打开时读的是当前值，不是等下一次变化。
    backgroundTasks: [],
  });
});

test("getSessionInfo reports the creation workdir even after the agent's live working directory drifted", async () => {
  const { bridge } = createBridge();
  // initialize is told the session was CREATED in the worktree; the mock agent
  // then drifts into the main repo (bash `cd` → agent.setWorkdir).
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);
  const initResult = await bridge.handleRequest("initialize", {
    workdir: "/repo/main/.wave/worktrees/feature-x",
  });
  const sessionId = (initResult as { sessionId: string }).sessionId;

  // Drift the live working directory (as an in-session `cd` would)
  (mockAgent as unknown as { currentWorkdir: string }).currentWorkdir =
    "/repo/main";

  const r = await bridge.handleRequest("getSessionInfo", {}, sessionId);
  // The recorded creation workdir is exposed, not the drifted live one — so
  // destroy --remove-worktree still resolves the session's own worktree.
  expect(r).toEqual({
    sessionId: "test-session-id",
    sessionCwd: "/repo/main/.wave/worktrees/feature-x",
    latestTotalTokens: 100,
    permissionMode: "default",
    availableTools: ["Bash", "Read", "Write"],
    tasks: [],
    isCompacting: false,
    isCommandRunning: false,
    queuedMessages: [],
    backgroundTasks: [],
  });
});

test("setPermissionMode calls agent.setPermissionMode", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  await bridge.handleRequest("setPermissionMode", { mode: "plan" }, sessionId);

  expect(mockAgent.setPermissionMode).toHaveBeenCalledWith("plan");
});

test("getPermissionMode returns current mode", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest("getPermissionMode", {}, sessionId);

  expect(r).toEqual({ mode: "default" });
});

test("getAdditionalDirectories returns the session list", async () => {
  const { bridge } = createBridge();
  const directories = ["/work/a", "/work/shared"];
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({
      getAdditionalDirectories: vi.fn().mockReturnValue(directories),
    }),
  );

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest(
    "getAdditionalDirectories",
    {},
    sessionId,
  );

  expect(r).toEqual({ directories });
});

test("getMcpServers returns server list", async () => {
  const { bridge } = createBridge();
  const servers = [{ name: "test-server", status: "connected" }];
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({ getMcpServers: vi.fn().mockReturnValue(servers) }),
  );

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest("getMcpServers", {}, sessionId);

  expect(r).toEqual({ servers });
});

test("connectMcpServer calls agent.connectMcpServer", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest(
    "connectMcpServer",
    { serverName: "my-server" },
    sessionId,
  );

  expect(mockAgent.connectMcpServer).toHaveBeenCalledWith("my-server");
  expect(r).toEqual({ success: true });
});

test("disconnectMcpServer calls agent.disconnectMcpServer", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest(
    "disconnectMcpServer",
    { serverName: "my-server" },
    sessionId,
  );

  expect(mockAgent.disconnectMcpServer).toHaveBeenCalledWith("my-server");
  expect(r).toEqual({ success: true });
});

test("getSlashCommands returns the agent's own commands without a surface", async () => {
  const { bridge } = createBridge();
  const commands = [
    {
      id: "help",
      name: "help",
      description: "Show help",
      handler: () => {},
    },
  ];
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({ getSlashCommands: vi.fn().mockReturnValue(commands) }),
  );

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest("getSlashCommands", {}, sessionId);

  // 不带 `surface` ⇒ 与引入 surface 之前一样：只有 SDK 那一半，`handler` 过不了线。
  expect(r).toEqual({
    commands: [{ id: "help", name: "help", description: "Show help" }],
  });
});

test("getSlashCommands appends the host-local table of the asking surface", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({
      getSlashCommands: vi.fn().mockReturnValue([
        {
          id: "review",
          name: "review",
          description: "技能：代码评审",
          skillSource: "user",
          handler: () => {},
        },
      ]),
    }),
  );

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;

  const desktop = (await bridge.handleRequest(
    "getSlashCommands",
    { surface: "desktop" },
    sessionId,
  )) as { commands: { id: string }[] };
  const page = (await bridge.handleRequest(
    "getSlashCommands",
    { surface: "remote-page" },
    sessionId,
  )) as { commands: { id: string }[] };

  // SDK 那半在前、本入口的那批在后（排序由服务端决定，客户端按原样渲染）。
  expect(desktop.commands[0]).toEqual({
    id: "review",
    name: "review",
    description: "技能：代码评审",
    skillSource: "user",
  });
  expect(desktop.commands.map((command) => command.id)).toContain("config");
  expect(desktop.commands.map((command) => command.id)).not.toContain("clear");
  // 同一个进程同时服务会话区与手机：过滤是**按请求**的，两次答案不同。
  expect(page.commands.map((command) => command.id)).not.toContain("config");
  expect(page.commands.map((command) => command.id)).toContain("btw");
});

test("getSlashCommands 让宿主本地命令胜出，同名的 agent 侧命令被丢掉", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({
      // mod 注册的命令与宿主自己实现的 `/config` 撞名（SDK 侧查不到宿主表）。
      getSlashCommands: vi.fn().mockReturnValue([
        {
          id: "config",
          name: "config",
          description: "插件注册的 config",
          handler: () => {},
        },
      ]),
    }),
  );

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = (await bridge.handleRequest(
    "getSlashCommands",
    { surface: "desktop" },
    sessionId,
  )) as { commands: { id: string; description: string }[] };

  const configs = r.commands.filter((command) => command.id === "config");
  expect(configs).toHaveLength(1);
  // 留下的是宿主那份（插件那行字被丢掉了）。
  expect(configs[0].description).not.toBe("插件注册的 config");
});

test("getSlashCommands ignores an unknown surface instead of guessing", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({ getSlashCommands: vi.fn().mockReturnValue([]) }),
  );

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest(
    "getSlashCommands",
    { surface: "cli" },
    sessionId,
  );

  expect(r).toEqual({ commands: [] });
});

test("getSkillMetadata returns skill metadata", async () => {
  const { bridge } = createBridge();
  const skills = [
    { name: "deep-research", description: "Deep research", type: "builtin" },
  ];
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({ getSkillMetadata: vi.fn().mockReturnValue(skills) }),
  );

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest("getSkillMetadata", {}, sessionId);

  expect(r).toEqual({ skills });
});

test("getHooksByScope returns hooks plus the resolved absolute configPath", async () => {
  // 宿主 GUI（桌面右侧文件面板 / IDE 编辑器）按 OS 绝对路径打开配置文件——
  // `~` 无法展开，路径必须由 CLI 侧解析后随 hooks 一并回带。
  const { bridge } = createBridge();
  const hooks = { PreToolUse: [{ matcher: "Bash", hooks: [] }] };
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({
      getHooksByScope: vi.fn().mockResolvedValue(hooks),
      getHookConfigPath: vi.fn().mockReturnValue("/home/u/.wave/settings.json"),
    }),
  );

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest(
    "getHooksByScope",
    { scope: "user" },
    sessionId,
  );

  expect(r).toEqual({ hooks, configPath: "/home/u/.wave/settings.json" });
});

test("getHooksByScope reports no configPath for plugin hooks", async () => {
  // 插件钩子来自代码内注册、不对应任何 settings.json。
  const { bridge } = createBridge();
  const getHookConfigPath = vi.fn();
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({
      getHooksByScope: vi.fn().mockResolvedValue({}),
      getHookConfigPath,
    }),
  );

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest(
    "getHooksByScope",
    { scope: "plugin" },
    sessionId,
  );

  expect(r).toEqual({ hooks: {}, configPath: null });
  expect(getHookConfigPath).not.toHaveBeenCalled();
});

test("getConfiguredModels returns configured models and current model", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({
      getConfiguredModels: vi.fn().mockReturnValue(["gpt-4", "claude"]),
      getModelConfig: vi.fn().mockReturnValue({ model: "gpt-4" }),
    }),
  );

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest("getConfiguredModels", {}, sessionId);

  expect(r).toEqual({ models: ["gpt-4", "claude"], currentModel: "gpt-4" });
});

test("setModel calls agent.setModel and survives a later updateConfig recreation", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent({ setModel: vi.fn() });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", { model: "gpt-4" });
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest(
    "setModel",
    { model: "claude" },
    sessionId,
  );

  expect(mockAgent.setModel).toHaveBeenCalledWith("claude");
  expect(r).toBeNull();

  // updateConfig recreates the agent from storedConfig — the model chosen via
  // setModel must not be reverted by a later config save
  await bridge.handleRequest("updateConfig", { language: "zh-CN" }, sessionId);
  const secondCall = vi.mocked(Agent.create).mock.calls[1][0];
  expect(secondCall.model).toBe("claude");
});

test("askBtw returns the side-question answer", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent({
    askBtw: vi.fn().mockResolvedValue("side answer"),
  });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest(
    "askBtw",
    { question: "what is 2+2?" },
    sessionId,
  );

  // askBtw now also receives streaming callbacks (content/reasoning)
  expect(vi.mocked(mockAgent.askBtw).mock.calls[0][0]).toBe("what is 2+2?");
  expect(vi.mocked(mockAgent.askBtw).mock.calls[0][1]).toBeUndefined();
  expect(r).toBe("side answer");
});

test("askBtw forwards the segment id to the agent", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent({
    askBtw: vi.fn().mockResolvedValue("side answer"),
  });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  await bridge.handleRequest(
    "askBtw",
    { question: "what is 2+2?", segmentId: "btwseg-1" },
    sessionId,
  );

  // (question, signal, onContent, onReasoning, history, segmentId)
  expect(vi.mocked(mockAgent.askBtw).mock.calls[0][5]).toBe("btwseg-1");
});

test("closeBtw drops the segment on the agent and answers null", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent({ closeBtw: vi.fn() });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest(
    "closeBtw",
    { segmentId: "btwseg-1" },
    sessionId,
  );

  expect(vi.mocked(mockAgent.closeBtw)).toHaveBeenCalledWith("btwseg-1");
  expect(r).toBeNull();
});

test("askBtw emits btwContent notifications for thinking and content chunks", async () => {
  const { bridge, notifications } = createBridge();
  const mockAgent = createMockAgent({
    askBtw: vi
      .fn()
      .mockImplementation(
        async (
          _question: string,
          _signal: AbortSignal | undefined,
          onContent?: (content: string) => void,
          onReasoning?: (content: string) => void,
        ) => {
          onReasoning?.("thinking chunk");
          onContent?.("answer chunk");
          return "side answer";
        },
      ),
  });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  await bridge.handleRequest("askBtw", { question: "what is 2+2?" }, sessionId);

  expect(notifications).toContainEqual({
    method: "btwContent",
    params: {
      question: "what is 2+2?",
      content: "thinking chunk",
      type: "thinking",
    },
    sessionId,
  });
  expect(notifications).toContainEqual({
    method: "btwContent",
    params: {
      question: "what is 2+2?",
      content: "answer chunk",
      type: "content",
    },
    sessionId,
  });
});

test("askBtw forwards the follow-up history and stamps the requestId on every notification", async () => {
  const { bridge, notifications } = createBridge();
  const history = [{ question: "what is 2+2?", answer: "4" }];
  const mockAgent = createMockAgent({
    askBtw: vi
      .fn()
      .mockImplementation(
        async (
          _question: string,
          _signal: AbortSignal | undefined,
          onContent?: (content: string) => void,
        ) => {
          onContent?.("answer chunk");
          return "side answer";
        },
      ),
  });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest(
    "askBtw",
    { question: "and 3+3?", history, requestId: "btw-2" },
    sessionId,
  );

  // 历史走第 5 个参数（第 2 个是 abortSignal，桥这一层不给）
  expect(vi.mocked(mockAgent.askBtw).mock.calls[0][0]).toBe("and 3+3?");
  expect(vi.mocked(mockAgent.askBtw).mock.calls[0][4]).toEqual(history);
  // 流式增量带上 requestId，多轮之后面板才分得清是哪一轮的
  expect(notifications).toContainEqual({
    method: "btwContent",
    params: {
      question: "and 3+3?",
      content: "answer chunk",
      type: "content",
      requestId: "btw-2",
    },
    sessionId,
  });
  expect(r).toBe("side answer");
});

test("rewindToMessage truncates at the position the SDK found and returns its text", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent({
    findRewindTarget: vi.fn().mockResolvedValue({ index: 0, content: "hello" }),
  });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest(
    "rewindToMessage",
    { messageId: "msg-1" },
    sessionId,
  );

  expect(mockAgent.findRewindTarget).toHaveBeenCalledWith("msg-1");
  expect(mockAgent.truncateHistory).toHaveBeenCalledWith(0);
  expect(r).toEqual({ inputContent: "hello" });
});

test("rewindToMessage truncates at whatever position the SDK located", async () => {
  const { bridge } = createBridge();
  // 同 id 在压缩后出现两次时取最后一次，这条语义现在归 SDK
  // （`findRewindTarget`，见 session.rewindCheckpoints 测试）；这一层只负责拿那个
  // 位置去截断 —— 拿错位置会连压缩摘要一起回滚掉。
  const mockAgent = createMockAgent({
    findRewindTarget: vi.fn().mockResolvedValue({ index: 9, content: "three" }),
  });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  await bridge.handleRequest("rewindToMessage", { messageId: "u3" }, sessionId);

  expect(mockAgent.truncateHistory).toHaveBeenCalledWith(9);
});

test("deleteQueuedMessage calls removeQueuedMessage", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  await bridge.handleRequest("deleteQueuedMessage", { index: 2 }, sessionId);

  expect(mockAgent.removeQueuedMessage).toHaveBeenCalledWith(2);
});

test("destroy destroys the agent", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const reply = await bridge.handleRequest("destroy", {}, sessionId);

  expect(mockAgent.destroy).toHaveBeenCalled();
  // `destroy` answers with an object now (see the worktree cases below); a call
  // that asks for no worktree removal is otherwise exactly the call it was.
  expect(reply).toEqual({ worktreeRemoved: false, worktreeRemoval: "none" });
  expect(removeWorktree).not.toHaveBeenCalled();
});

test("destroy with unknown sessionId is a no-op", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});

  const result = await bridge.handleRequest("destroy", {}, "unknown-session");

  expect(result).toEqual({ worktreeRemoved: false, worktreeRemoval: "none" });
  expect(removeWorktree).not.toHaveBeenCalled();
});

// ── destroy --remove-worktree (remote page deletion) ──────────────

/** A wave-created worktree: `<repoRoot>/.wave/worktrees/<name>`, on `worktree-<name>`. */
const DERIVED_WORKTREE = {
  path: path.join(REPO_ROOT, ".wave", "worktrees", "login"),
  // `deriveWorktreeInfo` reads the worktree's HEAD, so this is whatever it has
  // checked out now — not the branch it was created on.
  branch: "wave/login",
  repoRoot: REPO_ROOT,
  hookBased: false,
};

/** Removal runs in the background by design (it is minute-scale on Windows:
 *  `git worktree remove` cannot delete pnpm's junctions, so it falls back to a
 *  recursive `fs.rmSync`). Tests wait for the removal itself, never for the
 *  reply — the reply deliberately does not wait for it. */
const settleWorktreeRemoval = (): Promise<unknown> =>
  vi.waitFor(() => expect(removeWorktree).toHaveBeenCalled());

test("destroy removes the session's worktree, after the agent is destroyed", async () => {
  const { bridge } = createBridge();
  const order: string[] = [];
  const mockAgent = createMockAgent({
    destroy: vi.fn(async () => {
      order.push("agent.destroy");
    }),
  });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);
  // The worktree is derived from the creation workdir — the caller sends no path.
  vi.mocked(deriveWorktreeInfo).mockReturnValue(DERIVED_WORKTREE);
  // `removeWorktree` is best-effort; the reply reports the directory, not intent.
  vi.mocked(existsSync).mockReturnValue(false);
  vi.mocked(removeWorktree).mockImplementation(async () => {
    order.push("removeWorktree");
    return true;
  });

  const init = await bridge.handleRequest("initialize", {
    workdir: DERIVED_WORKTREE.path,
  });
  const sessionId = (init as { sessionId: string }).sessionId;
  const reply = await bridge.handleRequest(
    "destroy",
    { removeWorktree: true },
    sessionId,
  );

  expect(deriveWorktreeInfo).toHaveBeenCalledWith(DERIVED_WORKTREE.path);
  // `worktree-login`, not `DERIVED_WORKTREE.branch`: the latter is the
  // worktree's HEAD, and the branch wave created for this path is the one
  // removal deletes (see the "which branch gets deleted" cases below).
  expect(removeWorktree).toHaveBeenCalledWith(
    expect.objectContaining({
      path: DERIVED_WORKTREE.path,
      branch: "worktree-login",
      repoRoot: DERIVED_WORKTREE.repoRoot,
      hookBased: false,
    }),
  );
  // The reply goes out before the removal finishes and says so; the caller must
  // read `pending` as "still running", never as "failed".
  expect(reply).toEqual({ worktreeRemoved: false, worktreeRemoval: "pending" });
  await settleWorktreeRemoval();
  // The ordering is the point: the agent's cwd is the worktree, and destroying
  // it flushes the transcript through that path. Removing the directory first
  // makes that save fail ENOENT and drops the trailing messages.
  expect(order).toEqual(["agent.destroy", "removeWorktree"]);
});

test("destroy replies without waiting for the worktree removal to finish", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
  vi.mocked(deriveWorktreeInfo).mockReturnValue(DERIVED_WORKTREE);
  // Never settles: a real removal takes minutes on Windows (node_modules is a
  // pnpm junction tree `.git worktree remove` cannot delete). Holding the reply
  // hostage to it is exactly what made every phone-side delete report the remote
  // page's 20s timeout while the session was already gone.
  let finishRemoval: ((removed: boolean) => void) | undefined;
  vi.mocked(removeWorktree).mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        finishRemoval = resolve;
      }),
  );

  const init = await bridge.handleRequest("initialize", {
    workdir: DERIVED_WORKTREE.path,
  });
  const sessionId = (init as { sessionId: string }).sessionId;
  const reply = await bridge.handleRequest(
    "destroy",
    { removeWorktree: true },
    sessionId,
  );

  expect(reply).toEqual({ worktreeRemoved: false, worktreeRemoval: "pending" });
  await vi.waitFor(() => expect(removeWorktree).toHaveBeenCalled());
  // Let the background removal settle so it cannot leak into the next test.
  finishRemoval?.(true);
  await Promise.resolve();
});

test("destroy still destroys the session when no worktree can be located", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);
  // Plain session (or a worktree the derivation cannot resolve).
  vi.mocked(deriveWorktreeInfo).mockReturnValue(undefined);

  const init = await bridge.handleRequest("initialize", { workdir: "/repo" });
  const sessionId = (init as { sessionId: string }).sessionId;
  const reply = await bridge.handleRequest(
    "destroy",
    { removeWorktree: true },
    sessionId,
  );

  expect(mockAgent.destroy).toHaveBeenCalled();
  expect(removeWorktree).not.toHaveBeenCalled();
  // Not an error: the session is gone, the reply just says the directory stayed.
  expect(reply).toEqual({ worktreeRemoved: false, worktreeRemoval: "none" });
});

test("destroy logs a surviving worktree without failing the delete", async () => {
  const { bridge } = createBridge();
  const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
  try {
    vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
    vi.mocked(deriveWorktreeInfo).mockReturnValue(DERIVED_WORKTREE);
    // removeWorktree is best-effort: a surviving directory (git + fs fallback
    // both failed, or a hook-based worktree with no WorktreeRemove hook) must
    // not be reported as removed — but the reply has already gone out by then,
    // so the fact is logged instead of returned.
    vi.mocked(existsSync).mockReturnValue(true);

    const init = await bridge.handleRequest("initialize", {
      workdir: DERIVED_WORKTREE.path,
    });
    const sessionId = (init as { sessionId: string }).sessionId;
    const reply = await bridge.handleRequest(
      "destroy",
      { removeWorktree: true },
      sessionId,
    );

    expect(reply).toEqual({
      worktreeRemoved: false,
      worktreeRemoval: "pending",
    });
    await vi.waitFor(() =>
      expect(warnSpy.mock.calls.map((c) => c[0]).join(" ")).toContain(
        "survived removal",
      ),
    );
    expect(removeWorktree).toHaveBeenCalled();
  } finally {
    warnSpy.mockRestore();
  }
});

test("destroy accounts for every worktree removal it did not start", async () => {
  const { bridge } = createBridge();
  const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});
  try {
    vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
    // A plain session: the caller asked for removal, but the directory is not a
    // linked worktree. On disk this decision leaves no trace at all — no git
    // call, no removal, no failure — so it is the one case where 「远端删了会话
    // 却没清工作树」 is indistinguishable from a clean delete without this line.
    vi.mocked(deriveWorktreeInfo).mockReturnValue(undefined);

    const init = await bridge.handleRequest("initialize", { workdir: "/repo" });
    const sessionId = (init as { sessionId: string }).sessionId;
    await bridge.handleRequest("destroy", { removeWorktree: true }, sessionId);
    // A session the registry no longer holds (daemon restarted, client kept a
    // stale id): the idempotent no-op that also removes nothing.
    await bridge.handleRequest(
      "destroy",
      { removeWorktree: true },
      "unknown-session",
    );

    const accounting = infoSpy.mock.calls.map((c) => c[0]).join("\n");
    expect(accounting).toContain(
      `destroy: session ${sessionId} removeWorktree=true entryFound=true`,
    );
    expect(accounting).toContain(
      "isWorktree=false removal=none skipped=not-a-worktree",
    );
    expect(accounting).toContain(
      "destroy: session unknown-session removeWorktree=true entryFound=false " +
        "createdWorkdir=(none) isWorktree=false removal=none skipped=unknown-session",
    );
  } finally {
    infoSpy.mockRestore();
  }
});

// ── which branch destroy deletes ─────────────────────────────────
//
// The worktree stops being a record of its own branch the moment the agent runs
// `git checkout` inside it: `deriveWorktreeInfo` reads the worktree's HEAD, so
// it then names a branch the user owns. Deleting that one is unrecoverable and
// leaves `worktree-<name>` behind as the orphan — the opposite of the intent.

test("destroy deletes the branch the worktree was created on, not one checked out inside it", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
  // An in-session `git checkout some-other-branch` moved the worktree's HEAD.
  vi.mocked(deriveWorktreeInfo).mockReturnValue({
    ...DERIVED_WORKTREE,
    branch: "some-other-branch",
  });
  vi.mocked(existsSync).mockReturnValue(false);

  const init = await bridge.handleRequest("initialize", {
    workdir: DERIVED_WORKTREE.path,
  });
  const sessionId = (init as { sessionId: string }).sessionId;
  await bridge.handleRequest("destroy", { removeWorktree: true }, sessionId);

  await settleWorktreeRemoval();
  expect(removeWorktree).toHaveBeenCalledWith(
    expect.objectContaining({ branch: "worktree-login" }),
  );
  // The checked-out branch survives: its commits may be reachable from nowhere
  // else (aligned with Claude Code).
  expect(removeWorktree).not.toHaveBeenCalledWith(
    expect.objectContaining({ branch: "some-other-branch" }),
  );
});

test("destroy deletes no branch when neither a snapshot nor the path layout can name one", async () => {
  // A hand-made worktree (`git worktree add ../linked feat`): no
  // `.wave/worktrees/<name>` layout to derive `worktree-<name>` from, and the
  // session is re-attached from a legacy transcript whose header carries no
  // `gitBranch`. Nothing records the creation branch, so nothing is deleted —
  // least of all the branch that happens to be checked out.
  const worktreePath = path.join(REPO_ROOT, "linked", "feat");
  const transcript = path.join(
    process.cwd(),
    `wave-agentbridge-legacy-${process.pid}-${Math.random().toString(36).slice(2)}.jsonl`,
  );
  await writeFile(
    transcript,
    `${JSON.stringify({ type: "metadata", workdir: worktreePath })}\n`,
  );
  const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
  try {
    const { bridge } = createBridge();
    vi.mocked(Agent.create).mockResolvedValue(
      createMockAgent({ sessionFilePath: transcript }),
    );
    vi.mocked(deriveWorktreeInfo).mockReturnValue({
      path: worktreePath,
      branch: "release-1.6",
      repoRoot: REPO_ROOT,
      hookBased: false,
    });
    vi.mocked(existsSync).mockReturnValue(false);

    const init = await bridge.handleRequest("initialize", {
      workdir: REPO_ROOT,
      restoreSessionId: "old-session-id",
    });
    const sessionId = (init as { sessionId: string }).sessionId;
    await bridge.handleRequest("destroy", { removeWorktree: true }, sessionId);

    await settleWorktreeRemoval();
    expect(removeWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ path: worktreePath, branch: "" }),
    );
    expect(warnSpy.mock.calls.map((c) => c[0]).join(" ")).toContain(
      "keeping every branch",
    );
  } finally {
    warnSpy.mockRestore();
    await rm(transcript, { force: true });
  }
});

test("destroy uses the branch recorded at creation when the session is re-attached from disk", async () => {
  // Same hand-made worktree, but the transcript header recorded the branch it
  // was created on (`gitBranch`) — the only surviving record of it after a
  // daemon restart, since HEAD has since moved to the user's branch.
  const worktreePath = path.join(REPO_ROOT, "linked", "feat");
  const transcript = path.join(
    process.cwd(),
    `wave-agentbridge-branch-${process.pid}-${Math.random().toString(36).slice(2)}.jsonl`,
  );
  await writeFile(
    transcript,
    `${JSON.stringify({
      type: "metadata",
      workdir: worktreePath,
      createdAt: "2026-09-01T00:00:00.000Z",
      gitBranch: "feat",
    })}\n`,
  );
  try {
    const { bridge } = createBridge();
    vi.mocked(Agent.create).mockResolvedValue(
      createMockAgent({ sessionFilePath: transcript }),
    );
    vi.mocked(deriveWorktreeInfo).mockReturnValue({
      path: worktreePath,
      branch: "release-1.6",
      repoRoot: REPO_ROOT,
      hookBased: false,
    });
    vi.mocked(existsSync).mockReturnValue(false);

    const init = await bridge.handleRequest("initialize", {
      workdir: REPO_ROOT,
      restoreSessionId: "old-session-id",
    });
    const sessionId = (init as { sessionId: string }).sessionId;
    // The snapshot is part of the session's identity, like createdWorkdir — the
    // CLI's own `destroy --remove-worktree` reads it from here.
    const info = (await bridge.handleRequest(
      "getSessionInfo",
      {},
      sessionId,
    )) as {
      sessionCwd: string;
      worktreeBranch?: string;
    };
    expect(info.sessionCwd).toBe(worktreePath);
    expect(info.worktreeBranch).toBe("feat");

    await bridge.handleRequest("destroy", { removeWorktree: true }, sessionId);

    await settleWorktreeRemoval();
    expect(removeWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ branch: "feat" }),
    );
    expect(removeWorktree).not.toHaveBeenCalledWith(
      expect.objectContaining({ branch: "release-1.6" }),
    );
  } finally {
    await rm(transcript, { force: true });
  }
});

test("destroy uses the worktree's own branch for a fresh session created inside it", async () => {
  // The snapshot is taken at initialize, so for a fresh session HEAD has not had
  // the chance to move yet and is a legitimate record of the creation branch.
  const worktreePath = path.join(REPO_ROOT, "linked", "feat");
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
  vi.mocked(deriveWorktreeInfo).mockReturnValue({
    path: worktreePath,
    branch: "feat",
    repoRoot: REPO_ROOT,
    hookBased: false,
  });
  vi.mocked(existsSync).mockReturnValue(false);

  const init = await bridge.handleRequest("initialize", {
    workdir: worktreePath,
  });
  const sessionId = (init as { sessionId: string }).sessionId;
  await bridge.handleRequest("destroy", { removeWorktree: true }, sessionId);

  await settleWorktreeRemoval();
  expect(removeWorktree).toHaveBeenCalledWith(
    expect.objectContaining({ branch: "feat" }),
  );
});

test("getSessionWorktreeChanges counts the session's own worktree", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
  vi.mocked(deriveWorktreeInfo).mockReturnValue(DERIVED_WORKTREE);
  vi.mocked(getWorktreeChanges).mockResolvedValue({ files: 2, commits: 1 });

  const init = await bridge.handleRequest("initialize", {
    workdir: DERIVED_WORKTREE.path,
  });
  const sessionId = (init as { sessionId: string }).sessionId;
  const reply = await bridge.handleRequest(
    "getSessionWorktreeChanges",
    {},
    sessionId,
  );

  // The path comes from the session, never from the request — the whole reason
  // this method exists next to the path-taking getWorktreeChanges.
  expect(deriveWorktreeInfo).toHaveBeenCalledWith(DERIVED_WORKTREE.path);
  expect(getWorktreeChanges).toHaveBeenCalledWith(DERIVED_WORKTREE.path);
  expect(reply).toEqual({ files: 2, commits: 1 });
});

test("getSessionWorktreeChanges answers null for a session with no worktree", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
  vi.mocked(deriveWorktreeInfo).mockReturnValue(undefined);

  const init = await bridge.handleRequest("initialize", { workdir: "/repo" });
  const sessionId = (init as { sessionId: string }).sessionId;
  const reply = await bridge.handleRequest(
    "getSessionWorktreeChanges",
    {},
    sessionId,
  );

  expect(getWorktreeChanges).not.toHaveBeenCalled();
  expect(reply).toBeNull();
});

test("listDaemonSessions reports a worktree only for worktree sessions", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create)
    .mockResolvedValueOnce(createMockAgent({ sessionId: "s-worktree" }))
    .mockResolvedValueOnce(createMockAgent({ sessionId: "s-plain" }));
  vi.mocked(deriveWorktreeInfo).mockImplementation((dir) =>
    dir === DERIVED_WORKTREE.path ? DERIVED_WORKTREE : undefined,
  );

  await bridge.handleRequest("initialize", {
    workdir: DERIVED_WORKTREE.path,
  });
  await bridge.handleRequest("initialize", { workdir: REPO_ROOT });

  const reply = (await bridge.handleRequest("listDaemonSessions", {})) as {
    sessions: Array<{ sessionCwd: string; worktree?: unknown }>;
  };
  const worktreeRow = reply.sessions.find(
    (row) => row.sessionCwd === DERIVED_WORKTREE.path,
  );
  const plainRow = reply.sessions.find((row) => row.sessionCwd === REPO_ROOT);

  expect(worktreeRow?.worktree).toEqual(DERIVED_WORKTREE);
  // Absent, not `null`/"false": an older page ignores it, and "not a worktree"
  // must read as "deleting this session touches no worktree".
  expect(plainRow && "worktree" in plainRow).toBe(false);
});

test("listDaemonSessions degrades to no worktree field when derivation fails", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
  // deriveWorktreeInfo swallows its own errors and returns undefined; a throw
  // leaking out of it must still not take the whole list down.
  vi.mocked(deriveWorktreeInfo).mockReturnValue(undefined);

  await bridge.handleRequest("initialize", {
    workdir: "/repo/.wave/worktrees/gone",
  });
  const reply = (await bridge.handleRequest("listDaemonSessions", {})) as {
    sessions: Array<Record<string, unknown>>;
  };

  expect(reply.sessions).toHaveLength(1);
  expect(reply.sessions[0].sessionCwd).toBe("/repo/.wave/worktrees/gone");
  expect("worktree" in reply.sessions[0]).toBe(false);
});

// ── Error handling ───────────────────────────────────────────────

test("unknown method throws METHOD_NOT_FOUND", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});

  // The transport hands `method` over as an untrusted string; that is exactly
  // what the connection layer casts, so the bridge must still answer -32601
  // rather than trusting the type.
  await expect(
    bridge.handleRequest("nonexistentMethod" as unknown as RequestMethod, {}),
  ).rejects.toThrow("Method not found: nonexistentMethod");
});

test("calling method before initialize throws INTERNAL_ERROR", async () => {
  const { bridge } = createBridge();

  await expect(
    bridge.handleRequest("sendMessage", { text: "hi" }),
  ).rejects.toThrow("sessionId is required for this request");
});

test("calling method with an unknown sessionId throws Session not found", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});

  await expect(
    bridge.handleRequest("sendMessage", { text: "hi" }, "unknown-session"),
  ).rejects.toThrow("Session not found: unknown-session");
});

test("RpcError has correct code and toJsonRpcError", () => {
  const err = new RpcError(-32601, "test error");
  expect(err.code).toBe(-32601);
  expect(err.message).toBe("test error");
  expect(err.toJsonRpcError()).toEqual({ code: -32601, message: "test error" });
});

// ── sendMessage prompt history ──────────────────────────────────

test("sendMessage saves prompt to history before sending", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  await bridge.handleRequest("sendMessage", { text: "hello world" }, sessionId);

  expect(PromptHistoryManager.addEntry).toHaveBeenCalledWith(
    "hello world",
    "test-session-id",
    {},
    "/test/workdir",
  );
  expect(mockAgent.sendMessage).toHaveBeenCalledWith("hello world", undefined);
});

// ── searchFiles with workdir ─────────────────────────────────────

test("searchFiles uses workdir param when provided", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;

  await bridge.handleRequest(
    "searchFiles",
    {
      query: "test",
      maxResults: 10,
      workdir: "/custom/workdir",
    },
    sessionId,
  );

  expect(searchFiles).toHaveBeenCalledWith("test", {
    maxResults: 10,
    workingDirectory: "/custom/workdir",
  });
});

test("searchFiles falls back to agent currentWorkdir", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;

  await bridge.handleRequest("searchFiles", { query: "test" }, sessionId);

  expect(searchFiles).toHaveBeenCalledWith("test", {
    maxResults: undefined,
    workingDirectory: "/test/workdir",
  });
});

// ── writeArtifactFile (remote uploads) ──────────────────────────

test("writeArtifactFile writes bytes into the artifacts dir and returns the path", async () => {
  const { bridge } = createBridge();
  vi.mocked(tmpdir).mockReturnValue("/remote/tmp");
  vi.mocked(existsSync).mockReturnValue(false);

  const result = await bridge.handleRequest("writeArtifactFile", {
    name: "note.txt",
    contentBase64: Buffer.from("hello").toString("base64"),
  });

  expect(result).toEqual({
    path: path.join("/remote/tmp", "wave-artifacts", "note.txt"),
  });
  expect(mkdirSync).toHaveBeenCalledWith(
    path.join("/remote/tmp", "wave-artifacts"),
    {
      recursive: true,
    },
  );
  expect(writeFileSync).toHaveBeenCalledWith(
    path.join("/remote/tmp", "wave-artifacts", "note.txt"),
    Buffer.from("hello"),
  );
});

test("writeArtifactFile renames on collision with a numeric suffix", async () => {
  const { bridge } = createBridge();
  vi.mocked(tmpdir).mockReturnValue("/remote/tmp");
  vi.mocked(existsSync)
    .mockReturnValueOnce(true) // note.txt taken
    .mockReturnValueOnce(false); // note_1.txt free

  const result = await bridge.handleRequest("writeArtifactFile", {
    name: "note.txt",
    contentBase64: "aGVsbG8=",
  });

  expect(result).toEqual({
    path: path.join("/remote/tmp", "wave-artifacts", "note_1.txt"),
  });
  expect(writeFileSync).toHaveBeenCalledWith(
    path.join("/remote/tmp", "wave-artifacts", "note_1.txt"),
    expect.any(Buffer),
  );
});

test("writeArtifactFile strips path traversal via basename", async () => {
  const { bridge } = createBridge();
  vi.mocked(tmpdir).mockReturnValue("/remote/tmp");
  vi.mocked(existsSync).mockReturnValue(false);

  const result = await bridge.handleRequest("writeArtifactFile", {
    name: "../../etc/evil.txt",
    contentBase64: "aGVsbG8=",
  });

  expect(result).toEqual({
    path: path.join("/remote/tmp", "wave-artifacts", "evil.txt"),
  });
});

test("writeArtifactFile rejects empty or dot names", async () => {
  const { bridge } = createBridge();

  for (const name of ["", ".", ".."]) {
    await expect(
      bridge.handleRequest("writeArtifactFile", {
        name,
        contentBase64: "aGVsbG8=",
      }),
    ).rejects.toMatchObject({ code: INVALID_PARAMS });
  }
  expect(writeFileSync).not.toHaveBeenCalled();
});

// ── Auth handlers ────────────────────────────────────────────────

test("constructor mirrors user settings WAVE_SERVER_URL into process.env", () => {
  // getAuthStatus can run before any agent initializes (webviewReady →
  // pushInitialState). AuthService reads process.env.WAVE_SERVER_URL, which
  // settings.json `env` only mirrors at agent initialization — without an
  // early mirror the daemon falls back to the default URL and refreshes a
  // custom-domain token against the wrong host (401 → logged out).
  vi.mocked(loadUserConfigEnv).mockReturnValue({
    WAVE_SERVER_URL: "https://codechat.codewave-test.163yun.com",
  });

  createBridge();

  expect(process.env.WAVE_SERVER_URL).toBe(
    "https://codechat.codewave-test.163yun.com",
  );
});

test("constructor does not set WAVE_SERVER_URL when user settings omit it", () => {
  vi.mocked(loadUserConfigEnv).mockReturnValue({});

  createBridge();

  expect(process.env.WAVE_SERVER_URL).toBeUndefined();
});

test("getAuthStatus returns auth state", async () => {
  const { bridge } = createBridge();
  vi.mocked(AuthService.getInstance).mockReturnValue({
    isSSOAuthenticated: vi.fn().mockReturnValue(true),
    getAuthUser: vi
      .fn()
      .mockReturnValue({ id: "user-1", email: "test@test.com" }),
    getServerUrl: vi.fn().mockReturnValue("https://codechat.codewave.163.com"),
    checkAndRefreshTokenIfNeeded: vi.fn().mockResolvedValue(true),
  } as unknown as AuthService);

  const result = await bridge.handleRequest("getAuthStatus", {});

  expect(result).toEqual({
    isAuthenticated: true,
    // 企业账号形态；本机没有配置网关凭据 ⇒ 不带 gateway。
    credential: { kind: "sso" },
    user: { id: "user-1", email: "test@test.com" },
    serverUrl: "https://codechat.codewave.163.com",
  });
});

test("getAuthStatus refreshes a stale-but-refreshable token before reporting", async () => {
  // A remote daemon started with an expired access token (hourly expiry) must
  // still report the user as logged in once the refresh succeeds. Without the
  // proactive refresh, getAuthStatus returns false right after daemon start —
  // the desktop welcome page then keeps showing the login button although the
  // user is authenticated (refresh token valid).
  const { bridge } = createBridge();
  let authenticated = false; // stale token on disk when the daemon starts
  const isSSOAuthenticated = vi.fn(() => authenticated);
  const checkAndRefreshTokenIfNeeded = vi.fn().mockImplementation(async () => {
    authenticated = true; // the refresh writes a fresh token
    return true;
  });
  vi.mocked(AuthService.getInstance).mockReturnValue({
    isSSOAuthenticated,
    getAuthUser: vi
      .fn()
      .mockReturnValue({ id: "user-1", email: "test@test.com" }),
    getServerUrl: vi.fn().mockReturnValue("https://codechat.codewave.163.com"),
    checkAndRefreshTokenIfNeeded,
  } as unknown as AuthService);

  const result = await bridge.handleRequest("getAuthStatus", {});

  expect(checkAndRefreshTokenIfNeeded).toHaveBeenCalled();
  expect(result).toEqual({
    isAuthenticated: true,
    credential: { kind: "sso" },
    user: { id: "user-1", email: "test@test.com" },
    serverUrl: "https://codechat.codewave.163.com",
  });
});

/** 未登录企业账号（= 只看网关凭据的那条分支）。 */
function mockLoggedOutAuth() {
  vi.mocked(AuthService.getInstance).mockReturnValue({
    isSSOAuthenticated: vi.fn().mockReturnValue(false),
    getAuthUser: vi.fn().mockReturnValue(undefined),
    getServerUrl: vi.fn().mockReturnValue("https://codechat.codewave.163.com"),
    checkAndRefreshTokenIfNeeded: vi.fn().mockResolvedValue(false),
  } as unknown as AuthService);
}

test("getAuthStatus reports a gateway credential from settings.json env", async () => {
  // 没登录企业账号但配了 WAVE_API_KEY：这个人能正常干活，宿主不能把他判成
  // 「无凭据」（spec desktop/desktop-account.md「认证方式」）。
  const { bridge } = createBridge();
  mockLoggedOutAuth();
  vi.mocked(loadUserConfigEnv).mockReturnValue({
    WAVE_API_KEY: "sk-test",
    WAVE_BASE_URL: "https://api.example.com/v1",
  });

  const result = await bridge.handleRequest("getAuthStatus", {});

  expect(result).toEqual({
    isAuthenticated: false,
    credential: { kind: "gateway", gateway: { host: "api.example.com" } },
    serverUrl: "https://codechat.codewave.163.com",
  });
});

test("getAuthStatus reads the gateway credential from the OS environment when settings.json has none", async () => {
  const { bridge } = createBridge();
  mockLoggedOutAuth();
  process.env.WAVE_API_KEY = "sk-os";
  process.env.WAVE_BASE_URL = "https://os-gateway.example.com";

  const result = await bridge.handleRequest("getAuthStatus", {});

  expect(result).toEqual({
    isAuthenticated: false,
    credential: {
      kind: "gateway",
      gateway: { host: "os-gateway.example.com" },
    },
    serverUrl: "https://codechat.codewave.163.com",
  });
});

test("getAuthStatus reports host null when only the key is configured (默认端点)", async () => {
  const { bridge } = createBridge();
  mockLoggedOutAuth();
  vi.mocked(loadUserConfigEnv).mockReturnValue({ WAVE_API_KEY: "sk-test" });

  const result = await bridge.handleRequest("getAuthStatus", {});

  expect(result).toEqual({
    isAuthenticated: false,
    credential: { kind: "gateway", gateway: { host: null } },
    serverUrl: "https://codechat.codewave.163.com",
  });
});

test("getAuthStatus reports no credential when neither SSO nor a gateway key exists", async () => {
  const { bridge } = createBridge();
  mockLoggedOutAuth();

  const result = await bridge.handleRequest("getAuthStatus", {});

  expect(result).toEqual({
    isAuthenticated: false,
    credential: { kind: "none" },
    serverUrl: "https://codechat.codewave.163.com",
  });
});

test("getAuthStatus keeps the configured gateway as the post-logout fallback under SSO", async () => {
  // 双凭据：卡片仍是企业账号形态，但「退出登录」项要靠这份 gateway 说明退出后
  // 会落到哪里（不经过「无凭据」中间态）。
  const { bridge } = createBridge();
  vi.mocked(AuthService.getInstance).mockReturnValue({
    isSSOAuthenticated: vi.fn().mockReturnValue(true),
    getAuthUser: vi
      .fn()
      .mockReturnValue({ id: "user-1", email: "test@test.com" }),
    getServerUrl: vi.fn().mockReturnValue("https://codechat.codewave.163.com"),
    checkAndRefreshTokenIfNeeded: vi.fn().mockResolvedValue(true),
  } as unknown as AuthService);
  vi.mocked(loadUserConfigEnv).mockReturnValue({
    WAVE_API_KEY: "sk-test",
    WAVE_BASE_URL: "https://api.example.com/v1",
  });

  const result = await bridge.handleRequest("getAuthStatus", {});

  expect(result).toMatchObject({
    isAuthenticated: true,
    credential: { kind: "sso", gateway: { host: "api.example.com" } },
  });
});

test("getAuthStatus prefers the live session's gateway config over the settings layer", async () => {
  // 会话进程解析出来的那份与真实请求同源（已合并用户 / 项目 / 远端三层 env），
  // 只用 settings.json 判会把「配置在下发层」的人判错。
  const { bridge } = createBridge();
  mockLoggedOutAuth();
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({
      getGatewayConfig: vi.fn().mockReturnValue({
        apiKey: "sk-session",
        baseURL: "https://session-gateway.example.com/v1",
      }),
    }),
  );
  await bridge.handleRequest("initialize", { workdir: REPO_ROOT });

  const result = await bridge.handleRequest("getAuthStatus", {});

  expect(result).toEqual({
    isAuthenticated: false,
    credential: {
      kind: "gateway",
      gateway: { host: "session-gateway.example.com" },
    },
    serverUrl: "https://codechat.codewave.163.com",
  });
});

test("login emits authUrl notification and returns user", async () => {
  const { bridge, notifications } = createBridge();
  let capturedOnAuthUrl: ((url: string) => void) | undefined;
  vi.mocked(AuthService.getInstance).mockReturnValue({
    login: vi.fn().mockImplementation(async (opts) => {
      capturedOnAuthUrl = opts?.onAuthUrl;
      capturedOnAuthUrl?.("https://example.com/login");
    }),
    getAuthUser: vi
      .fn()
      .mockReturnValue({ id: "user-1", email: "test@test.com" }),
  } as unknown as AuthService);

  const result = await bridge.handleRequest("login", {});

  expect(notifications).toContainEqual({
    method: "authUrl",
    params: { url: "https://example.com/login" },
  });
  expect(result).toEqual({
    user: { id: "user-1", email: "test@test.com" },
  });
});

test("logout clears auth", async () => {
  const { bridge } = createBridge();
  const clearAuth = vi.fn().mockResolvedValue(undefined);
  vi.mocked(AuthService.getInstance).mockReturnValue({
    clearAuth,
  } as unknown as AuthService);

  await bridge.handleRequest("logout", {});

  expect(clearAuth).toHaveBeenCalled();
});

test("installGitCredentialHelper 回带 credential.helper 取值（深链 clone）", async () => {
  const { bridge } = createBridge();
  const helper = {
    path: "/home/u/.wave/git-credential-wave",
    command: "!exec '/home/u/.wave/git-credential-wave'",
  };
  vi.mocked(installGitCredentialHelper).mockReturnValue(helper);

  const result = await bridge.handleRequest("installGitCredentialHelper", {});

  expect(result).toEqual(helper);
});

// ── User preference handlers（设置页保存路径，会话无关） ──────────

test("getUserSettings 回包 = 生效值 + 每键来源层", async () => {
  vi.mocked(readUserPreferenceView).mockReturnValue({
    values: {
      language: "English",
      contextLength: 200,
      autoMemoryEnabled: false,
      autoMemoryFrequency: 5,
    },
    sources: {
      // 组织下发的 language 盖过用户文件：设置页据此置灰该行
      language: "remote",
      contextLength: "user",
      autoMemoryEnabled: "default",
      autoMemoryFrequency: "user",
      completionModel: "default",
      completionEnabled: "default",
      nextEditEnabled: "default",
      enableKnowledgeBase: "default",
      enableReplCoreTools: "default",
      viewMode: "default",
      prefersReducedMotion: "default",
    },
  });
  const { bridge } = createBridge();

  const result = await bridge.handleRequest("getUserSettings", {});

  expect(result).toEqual({
    language: "English",
    contextLength: 200,
    autoMemoryEnabled: false,
    autoMemoryFrequency: 5,
    preferenceSources: {
      language: "remote",
      contextLength: "user",
      autoMemoryEnabled: "default",
      autoMemoryFrequency: "user",
      completionModel: "default",
      completionEnabled: "default",
      nextEditEnabled: "default",
      enableKnowledgeBase: "default",
      enableReplCoreTools: "default",
      viewMode: "default",
      prefersReducedMotion: "default",
    },
  });
});

test("updateUserSettings writes the patch and returns the read-back values", async () => {
  vi.mocked(updateUserPreferenceSettings).mockResolvedValue({
    language: "English",
    contextLength: 128,
  });
  vi.mocked(readUserPreferenceView).mockReturnValue({
    values: {
      language: "English",
      contextLength: 128,
    },
    sources: {
      language: "user",
      contextLength: "user",
      autoMemoryEnabled: "default",
      autoMemoryFrequency: "default",
      completionModel: "default",
      completionEnabled: "default",
      nextEditEnabled: "default",
      enableKnowledgeBase: "default",
      enableReplCoreTools: "default",
      viewMode: "default",
      prefersReducedMotion: "default",
    },
  });
  const { bridge } = createBridge();

  const patch = {
    language: "English",
    contextLength: 128,
  };
  const result = await bridge.handleRequest("updateUserSettings", patch);

  expect(vi.mocked(updateUserPreferenceSettings).mock.calls[0][0]).toEqual(
    patch,
  );
  // 回包与 getUserSettings 同形（生效值 + 来源层）：保存后设置页仍要看到被组织
  // 配置覆盖的键的生效值，不能回退成刚写进用户文件的值。
  expect(result).toEqual({
    language: "English",
    contextLength: 128,
    preferenceSources: {
      language: "user",
      contextLength: "user",
      autoMemoryEnabled: "default",
      autoMemoryFrequency: "default",
      completionModel: "default",
      completionEnabled: "default",
      nextEditEnabled: "default",
      enableKnowledgeBase: "default",
      enableReplCoreTools: "default",
      viewMode: "default",
      prefersReducedMotion: "default",
    },
  });
});

test("updateUserSettings 写完后显式重载本进程内全部会话（不依赖文件监视）", async () => {
  vi.mocked(updateUserPreferenceSettings).mockResolvedValue({
    language: "English",
  });
  vi.mocked(readUserPreferenceView).mockReturnValue({
    values: { language: "English" },
    sources: {
      language: "user",
      contextLength: "default",
      autoMemoryEnabled: "default",
      autoMemoryFrequency: "default",
      completionModel: "default",
      completionEnabled: "default",
      nextEditEnabled: "default",
      enableKnowledgeBase: "default",
      enableReplCoreTools: "default",
      viewMode: "default",
      prefersReducedMotion: "default",
    },
  });
  const { bridge } = createBridge();
  const firstAgent = createMockAgent({ sessionId: "session-1" });
  const secondAgent = createMockAgent({ sessionId: "session-2" });
  vi.mocked(Agent.create)
    .mockResolvedValueOnce(firstAgent)
    .mockResolvedValueOnce(secondAgent);
  await bridge.handleRequest("initialize", {});
  await bridge.handleRequest("initialize", {});

  await bridge.handleRequest("updateUserSettings", { language: "English" });

  // 两个会话都必须重载：设置页的保存是全局的，而文件可能是这次保存才创建的
  // （会话启动时监视的路径还不存在）。
  expect(firstAgent.reloadConfiguration).toHaveBeenCalledTimes(1);
  expect(secondAgent.reloadConfiguration).toHaveBeenCalledTimes(1);
});

test("空载荷（无差异保存）既不落盘也不重载", async () => {
  vi.mocked(updateUserPreferenceSettings).mockResolvedValue({});
  vi.mocked(readUserPreferenceView).mockReturnValue({
    values: {},
    sources: {
      language: "default",
      contextLength: "default",
      autoMemoryEnabled: "default",
      autoMemoryFrequency: "default",
      completionModel: "default",
      completionEnabled: "default",
      nextEditEnabled: "default",
      enableKnowledgeBase: "default",
      enableReplCoreTools: "default",
      viewMode: "default",
      prefersReducedMotion: "default",
    },
  });
  const { bridge } = createBridge();
  const agent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(agent);
  await bridge.handleRequest("initialize", {});

  await bridge.handleRequest("updateUserSettings", {});

  expect(vi.mocked(updateUserPreferenceSettings)).toHaveBeenCalledWith({});
  expect(agent.reloadConfiguration).not.toHaveBeenCalled();
});

test("并发写入串行执行：后一笔等前一笔落盘完成（读-改-写不互相覆盖）", async () => {
  // stdio 请求是并发处理的（jsonRpcConnection 不 await handleLine），而
  // updateUserPreferenceSettings 是「同步读 → await 异步写」的读-改-写：两笔并发
  // 写会各自基于同一份旧文件内容落盘，后写的那笔把前一键覆盖掉。CLI 侧据此排队
  // （spec core/agent-config.md「设置页控件的保存时机」场景 9）。
  const events: string[] = [];
  vi.mocked(updateUserPreferenceSettings).mockImplementation(async (patch) => {
    const key = Object.keys(patch)[0];
    events.push(`start:${key}`);
    await new Promise((resolve) =>
      setTimeout(resolve, key === "language" ? 20 : 0),
    );
    events.push(`end:${key}`);
    return patch;
  });
  vi.mocked(readUserPreferenceView).mockReturnValue({
    values: {},
    sources: {
      language: "default",
      contextLength: "default",
      autoMemoryEnabled: "default",
      autoMemoryFrequency: "default",
      completionModel: "default",
      completionEnabled: "default",
      nextEditEnabled: "default",
      enableKnowledgeBase: "default",
      enableReplCoreTools: "default",
      viewMode: "default",
      prefersReducedMotion: "default",
    },
  });
  const { bridge } = createBridge();

  await Promise.all([
    bridge.handleRequest("updateUserSettings", { language: "English" }),
    bridge.handleRequest("updateUserSettings", { contextLength: 128 }),
  ]);

  // 慢的那笔（language，20ms）必须先整笔完成，第二笔才开始。
  expect(events).toEqual([
    "start:language",
    "end:language",
    "start:contextLength",
    "end:contextLength",
  ]);
});

test("某一笔写盘失败不会让后续写入永久挂住（队列不断链）", async () => {
  vi.mocked(updateUserPreferenceSettings)
    .mockRejectedValueOnce(new Error("disk is read-only"))
    .mockResolvedValueOnce({ language: "English" });
  vi.mocked(readUserPreferenceView).mockReturnValue({
    values: { language: "English" },
    sources: {
      language: "user",
      contextLength: "default",
      autoMemoryEnabled: "default",
      autoMemoryFrequency: "default",
      completionModel: "default",
      completionEnabled: "default",
      nextEditEnabled: "default",
      enableKnowledgeBase: "default",
      enableReplCoreTools: "default",
      viewMode: "default",
      prefersReducedMotion: "default",
    },
  });
  const { bridge } = createBridge();

  await expect(
    bridge.handleRequest("updateUserSettings", { contextLength: 128 }),
  ).rejects.toThrow("disk is read-only");
  // 失败的那笔把错误交给调用方，队列本身继续可用。
  await expect(
    bridge.handleRequest("updateUserSettings", { language: "English" }),
  ).resolves.toMatchObject({ language: "English" });
});

// ── Plugin handlers ──────────────────────────────────────────────

function mockPluginCore(instance: Record<string, unknown>) {
  vi.mocked(PluginCore).mockImplementation(function () {
    return instance;
  } as unknown as typeof PluginCore);
}

test("listPlugins returns mapped plugin list", async () => {
  const { bridge } = createBridge();
  const listPlugins = vi.fn().mockResolvedValue({
    plugins: [
      {
        name: "my-plugin",
        marketplace: "official",
        description: "A test plugin",
        installed: true,
        version: "1.0.0",
        scope: "user",
        source: "github",
      },
    ],
    mergedEnabled: { "my-plugin@official": true },
  });
  mockPluginCore({ listPlugins });

  const result = (await bridge.handleRequest("listPlugins", {})) as {
    plugins: Array<Record<string, unknown>>;
  };

  expect(listPlugins).toHaveBeenCalledWith();
  expect(result.plugins).toHaveLength(1);
  expect(result.plugins[0]).toEqual({
    id: "my-plugin@official",
    name: "my-plugin",
    description: "A test plugin",
    marketplace: "official",
    installed: true,
    version: "1.0.0",
    enabled: true,
    scope: "user",
  });
});

test("listPlugins fills in the fields a sparse plugin entry omits", async () => {
  const { bridge } = createBridge();
  const listPlugins = vi.fn().mockResolvedValue({
    plugins: [
      {
        name: "my-plugin",
        marketplace: "official",
        installed: false,
        source: "github",
      },
    ],
    mergedEnabled: {},
  });
  mockPluginCore({ listPlugins });

  const result = (await bridge.handleRequest("listPlugins", {})) as {
    plugins: Array<Record<string, unknown>>;
  };

  // mergedEnabled 里没有这个插件的记录 → 与加载器同源的口径就是「没启用」
  // （spec ecosystem/plugin A-019：加载器只在值为 true 时装载，列表不能更宽松）
  expect(result.plugins[0]).toEqual({
    id: "my-plugin@official",
    name: "my-plugin",
    description: undefined,
    marketplace: "official",
    installed: false,
    version: undefined,
    latestVersion: undefined,
    enabled: false,
    scope: undefined,
    managed: undefined,
    locked: undefined,
  });
});

test("installPlugin delegates to PluginCore", async () => {
  const { bridge } = createBridge();
  const installPlugin = vi.fn().mockResolvedValue({
    name: "test",
    marketplace: "official",
    version: "1.0.0",
    cachePath: "/cache",
  });
  mockPluginCore({ installPlugin });

  await bridge.handleRequest("installPlugin", {
    pluginId: "test@official",
    scope: "user",
  });

  expect(installPlugin).toHaveBeenCalledWith("test@official", "user");
});

test("uninstallPlugin delegates to PluginCore", async () => {
  const { bridge } = createBridge();
  const uninstallPlugin = vi.fn().mockResolvedValue(undefined);
  mockPluginCore({ uninstallPlugin });

  await bridge.handleRequest("uninstallPlugin", { pluginId: "test@official" });

  expect(uninstallPlugin).toHaveBeenCalledWith("test@official", undefined);
});

test("uninstallPlugin forwards the requested scope", async () => {
  const { bridge } = createBridge();
  const uninstallPlugin = vi.fn().mockResolvedValue(undefined);
  mockPluginCore({ uninstallPlugin });

  // 作用域必须透传到 SDK，卸载只作用于该作用域（spec plugin A-015）
  await bridge.handleRequest("uninstallPlugin", {
    pluginId: "test@official",
    scope: "project",
  });

  expect(uninstallPlugin).toHaveBeenCalledWith("test@official", "project");
});

test("enablePlugin delegates to PluginCore", async () => {
  const { bridge } = createBridge();
  const enablePlugin = vi.fn().mockResolvedValue("user");
  mockPluginCore({ enablePlugin });

  await bridge.handleRequest("enablePlugin", { pluginId: "test@official" });

  expect(enablePlugin).toHaveBeenCalledWith("test@official", undefined);
});

test("disablePlugin delegates to PluginCore", async () => {
  const { bridge } = createBridge();
  const disablePlugin = vi.fn().mockResolvedValue("user");
  mockPluginCore({ disablePlugin });

  await bridge.handleRequest("disablePlugin", {
    pluginId: "test@official",
    scope: "project",
  });

  expect(disablePlugin).toHaveBeenCalledWith("test@official", "project");
});

test("getProjectSettings returns merged enabledPlugins from PluginCore", async () => {
  const { bridge } = createBridge();
  const getMergedEnabledPlugins = vi.fn().mockReturnValue({
    "sdd@builtin": true,
    "other@official": false,
  });
  mockPluginCore({ getMergedEnabledPlugins });

  const result = (await bridge.handleRequest("getProjectSettings", {
    workdir: "/repo",
  })) as { enabledPlugins: Record<string, boolean> };

  expect(getMergedEnabledPlugins).toHaveBeenCalled();
  expect(result).toEqual({
    enabledPlugins: { "sdd@builtin": true, "other@official": false },
  });
});

test("setBuiltinPluginEnabled enables plugin with project scope when enabled", async () => {
  const { bridge } = createBridge();
  const enablePlugin = vi.fn().mockResolvedValue("project");
  const getMergedEnabledPlugins = vi.fn().mockReturnValue({
    "sdd@builtin": true,
  });
  mockPluginCore({ enablePlugin, getMergedEnabledPlugins });

  const result = (await bridge.handleRequest("setBuiltinPluginEnabled", {
    pluginId: "sdd@builtin",
    enabled: true,
  })) as { enabledPlugins: Record<string, boolean> };

  expect(enablePlugin).toHaveBeenCalledWith("sdd@builtin", "project");
  expect(result).toEqual({ enabledPlugins: { "sdd@builtin": true } });
});

test("setBuiltinPluginEnabled disables plugin with project scope when disabled", async () => {
  const { bridge } = createBridge();
  const disablePlugin = vi.fn().mockResolvedValue("project");
  const getMergedEnabledPlugins = vi.fn().mockReturnValue({
    "sdd@builtin": false,
  });
  mockPluginCore({ disablePlugin, getMergedEnabledPlugins });

  const result = (await bridge.handleRequest("setBuiltinPluginEnabled", {
    pluginId: "sdd@builtin",
    enabled: false,
    scope: "project",
  })) as { enabledPlugins: Record<string, boolean> };

  expect(disablePlugin).toHaveBeenCalledWith("sdd@builtin", "project");
  expect(result).toEqual({ enabledPlugins: { "sdd@builtin": false } });
});

test("setBuiltinPluginEnabled forwards explicit scope", async () => {
  const { bridge } = createBridge();
  const enablePlugin = vi.fn().mockResolvedValue("user");
  const getMergedEnabledPlugins = vi.fn().mockReturnValue({
    "sdd@builtin": true,
  });
  mockPluginCore({ enablePlugin, getMergedEnabledPlugins });

  await bridge.handleRequest("setBuiltinPluginEnabled", {
    pluginId: "sdd@builtin",
    enabled: true,
    scope: "user",
  });

  expect(enablePlugin).toHaveBeenCalledWith("sdd@builtin", "user");
});

test("listMarketplaces delegates to PluginCore", async () => {
  const { bridge } = createBridge();
  const listMarketplaces = vi
    .fn()
    .mockResolvedValue([
      { name: "official", source: { source: "directory", path: "/path" } },
    ]);
  mockPluginCore({ listMarketplaces });

  const result = await bridge.handleRequest("listMarketplaces", {});

  expect(listMarketplaces).toHaveBeenCalled();
  expect(result).toEqual([
    { name: "official", source: { source: "directory", path: "/path" } },
  ]);
});

test("refreshMarketplaces delegates to PluginCore and returns null", async () => {
  const { bridge } = createBridge();
  const refreshMarketplaces = vi.fn().mockResolvedValue(undefined);
  mockPluginCore({ refreshMarketplaces });

  const result = await bridge.handleRequest("refreshMarketplaces", {});

  expect(refreshMarketplaces).toHaveBeenCalled();
  expect(result).toBeNull();
});

test("addMarketplace delegates to PluginCore", async () => {
  const { bridge } = createBridge();
  const addMarketplace = vi.fn().mockResolvedValue({ name: "new-market" });
  mockPluginCore({ addMarketplace });

  await bridge.handleRequest("addMarketplace", { input: "owner/repo" });

  expect(addMarketplace).toHaveBeenCalledWith("owner/repo", undefined);
});

test("removeMarketplace delegates to PluginCore", async () => {
  const { bridge } = createBridge();
  const removeMarketplace = vi.fn().mockResolvedValue(undefined);
  mockPluginCore({ removeMarketplace });

  await bridge.handleRequest("removeMarketplace", { name: "official" });

  expect(removeMarketplace).toHaveBeenCalledWith("official", undefined);
});

test("updateMarketplace delegates to PluginCore", async () => {
  const { bridge } = createBridge();
  const updateMarketplacePlugins = vi.fn().mockResolvedValue(undefined);
  mockPluginCore({ updateMarketplacePlugins });

  await bridge.handleRequest("updateMarketplace", { name: "official" });

  // GUI 的批量更新按钮只按当前清单升级、不拉检出（spec 插件市场 A-013/场景 14）
  expect(updateMarketplacePlugins).toHaveBeenCalledWith("official");
});

// ── reloadPlugins（插件变更的就地重载）────────────────────────────

test("reloadPlugins swaps every live session in place and returns the result", async () => {
  // spec ecosystem/plugin.md「插件变更的就地重载」场景 2 / 8：一次重载覆盖本进程
  // 内全部 live 会话，且不重建（sessionId 不变）。
  const { bridge } = createBridge();
  const firstReload = vi.fn().mockResolvedValue({
    plugins: ["p1"],
    failures: [],
  });
  const secondReload = vi.fn().mockResolvedValue({
    plugins: ["p1"],
    failures: [],
  });
  vi.mocked(Agent.create)
    .mockResolvedValueOnce(
      createMockAgent({ sessionId: "s1", reloadPlugins: firstReload }),
    )
    .mockResolvedValueOnce(
      createMockAgent({ sessionId: "s2", reloadPlugins: secondReload }),
    );
  await bridge.handleRequest("initialize", {});
  await bridge.handleRequest("initialize", {});

  const result = await bridge.handleRequest("reloadPlugins", {});

  expect(firstReload).toHaveBeenCalledTimes(1);
  expect(secondReload).toHaveBeenCalledTimes(1);
  expect(result).toEqual({ plugins: ["p1"], failures: [] });
});

test("reloadPlugins with no live session still succeeds", async () => {
  // 新会话创建时本来就会按磁盘状态装载，因此无 live 会话不是错误。
  const { bridge } = createBridge();

  const result = await bridge.handleRequest("reloadPlugins", {});

  expect(result).toEqual({ plugins: [], failures: [] });
});

test("reloadPlugins surfaces load failures without throwing", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValueOnce(
    createMockAgent({
      reloadPlugins: vi.fn().mockResolvedValue({
        plugins: [],
        failures: [{ path: "/p/bad", error: "boom" }],
      }),
    }),
  );
  await bridge.handleRequest("initialize", {});

  const result = await bridge.handleRequest("reloadPlugins", {});

  expect(result).toEqual({
    plugins: [],
    failures: [{ path: "/p/bad", error: "boom" }],
  });
});

// ── notificationMessageAdded with full message ──────────────────

test("onNotificationMessageAdded emits with full message", async () => {
  const { bridge, notifications } = createBridge();
  const notificationMessage: Message = {
    id: "notif-1",
    role: "user",
    isMeta: true,
    timestamp: new Date().toISOString(),
    blocks: [{ type: "task_notification", taskId: "task-1" } as never],
  };
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({ messages: [notificationMessage] }),
  );

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  callbacks.onNotificationMessageAdded!({
    taskId: "task-1",
    taskType: "shell",
    status: "completed",
    summary: "Done",
  });

  expect(notifications).toContainEqual({
    method: "notificationMessageAdded",
    params: {
      taskId: "task-1",
      taskType: "shell",
      status: "completed",
      summary: "Done",
      message: notificationMessage,
    },
    sessionId: "test-session-id",
  });
  // Notification message is meta: hidden from UI message flow, visible to model
  expect(notificationMessage.isMeta).toBe(true);
});

test("onNotificationMessageAdded forwards the newest message of a task, not the first", async () => {
  // One task can notify more than once under the same task id: a workflow warns
  // about its size mid-run (still "running") and then notifies again when it
  // finishes. Picking the first match would hand the host the stale warning on
  // completion — and the completion notification would never be shown.
  const { bridge, notifications } = createBridge();
  const warningMessage: Message = {
    id: "notif-warning",
    role: "user",
    isMeta: true,
    timestamp: new Date().toISOString(),
    blocks: [
      {
        type: "task_notification",
        taskId: "wf_1",
        status: "running",
      } as never,
    ],
  };
  const completionMessage: Message = {
    id: "notif-completed",
    role: "user",
    isMeta: true,
    timestamp: new Date().toISOString(),
    blocks: [
      {
        type: "task_notification",
        taskId: "wf_1",
        status: "completed",
      } as never,
    ],
  };
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({ messages: [warningMessage, completionMessage] }),
  );

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  callbacks.onNotificationMessageAdded!({
    taskId: "wf_1",
    taskType: "workflow",
    status: "completed",
    summary: 'Dynamic workflow "big" completed',
  });

  expect(notifications).toContainEqual({
    method: "notificationMessageAdded",
    params: {
      taskId: "wf_1",
      taskType: "workflow",
      status: "completed",
      summary: 'Dynamic workflow "big" completed',
      message: completionMessage,
    },
    sessionId: "test-session-id",
  });
});

// ── Branch coverage: null params, untested switch cases ──────────

test("handleRequest with null params defaults to empty object", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const initResult = await bridge.handleRequest("initialize", {});
  const sessionId = (initResult as { sessionId: string }).sessionId;
  // getSessionInfo uses p but doesn't read any field, so null params should work
  const result = await bridge.handleRequest("getSessionInfo", null, sessionId);
  expect(result).toEqual({
    sessionId: "test-session-id",
    sessionCwd: "/test/workdir",
    latestTotalTokens: 100,
    permissionMode: "default",
    availableTools: ["Bash", "Read", "Write"],
    tasks: [],
    isCompacting: false,
    isCommandRunning: false,
    queuedMessages: [],
    backgroundTasks: [],
  });
});

test("restoreSession delegates to agent.restoreSession", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  await bridge.handleRequest(
    "restoreSession",
    { sessionId: "old-session" },
    sessionId,
  );

  expect(mockAgent.restoreSession).toHaveBeenCalledWith("old-session");
});

test("initialize with restoreSessionId reuses a live session instead of creating a second agent", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  const first = await bridge.handleRequest("initialize", {
    workdir: "/test/workdir",
  });
  const sessionId = (first as { sessionId: string }).sessionId;

  const second = await bridge.handleRequest("initialize", {
    workdir: "/test/workdir",
    restoreSessionId: sessionId,
  });

  expect(vi.mocked(Agent.create)).toHaveBeenCalledTimes(1);
  expect(second).toEqual({
    sessionId,
    currentWorkdir: "/test/workdir",
    sessionCwd: "/test/workdir",
    permissionMode: "default",
    latestTotalTokens: 100,
  });
});

test("initialize with an unknown restoreSessionId creates a new agent", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  const result = await bridge.handleRequest("initialize", {
    workdir: "/test/workdir",
    restoreSessionId: "ghost-session",
  });

  // No live session matches → falls through to a fresh Agent.create
  expect(vi.mocked(Agent.create)).toHaveBeenCalledTimes(1);
  expect(result).toEqual({
    sessionId: "test-session-id",
    currentWorkdir: "/test/workdir",
    sessionCwd: "/test/workdir",
    permissionMode: "default",
    latestTotalTokens: 100,
  });
});

// ── branchSession: 按 mode 分两档 ────────────────────────────────

test("branchSession without a mode detaches: the new conversation goes live and the original keeps running", async () => {
  const { bridge } = createBridge();
  const original = createMockAgent({
    branchSession: vi.fn(async () => ({
      sessionId: "forked-1",
      title: "Forked",
    })),
  });
  const forked = createMockAgent({ sessionId: "forked-1" });
  vi.mocked(Agent.create).mockImplementation(async (options) =>
    options?.restoreSessionId === "forked-1" ? forked : original,
  );

  const init = (await bridge.handleRequest("initialize", {
    workdir: "/test/workdir",
  })) as { sessionId: string };

  const created = await bridge.handleRequest(
    "branchSession",
    { upToMessageId: "a2" },
    init.sessionId,
  );

  expect(created).toEqual({ sessionId: "forked-1", title: "Forked" });
  // 桌面端 / daemon 是多槽位宿主：默认 detach，把「停不停」交回 SDK 的
  // 「复制但不切换」那一档（spec ui/message-actions.md 故事 3 场景 8）。
  expect(vi.mocked(original.branchSession)).toHaveBeenCalledWith(undefined, {
    upToMessageId: "a2",
    mode: "detach",
  });
  // 原 entry 一字不动：还在途的那一轮照旧跑完。
  expect(original.abortMessage).not.toHaveBeenCalled();
  expect(original.destroy).not.toHaveBeenCalled();

  // 派生会话被挂成注册表里的一等公民（按 id 重挂一条已有会话），桌面端
  // 随后带同一个 id 进来会命中它，不会重复创建。
  expect(vi.mocked(Agent.create)).toHaveBeenCalledTimes(2);
  expect(vi.mocked(Agent.create).mock.calls[1][0].restoreSessionId).toBe(
    "forked-1",
  );
  await bridge.handleRequest("abortMessage", {}, "forked-1");
  expect(forked.abortMessage).toHaveBeenCalled();
  expect(original.abortMessage).not.toHaveBeenCalled();
});

test("branchSession with mode interrupt leaves the switch to the SDK (single-slot hosts)", async () => {
  const { bridge } = createBridge();
  const original = createMockAgent({
    branchSession: vi.fn(async () => ({
      sessionId: "forked-2",
      title: "Forked",
    })),
  });
  vi.mocked(Agent.create).mockResolvedValue(original);

  const init = (await bridge.handleRequest("initialize", {
    workdir: "/test/workdir",
  })) as { sessionId: string };

  const created = await bridge.handleRequest(
    "branchSession",
    { upToMessageId: "a2", mode: "interrupt" },
    init.sessionId,
  );

  expect(created).toEqual({ sessionId: "forked-2", title: "Forked" });
  expect(vi.mocked(original.branchSession)).toHaveBeenCalledWith(undefined, {
    upToMessageId: "a2",
    mode: "interrupt",
  });
  // 单槽位宿主由 SDK 自己「先中断再切」：桥不再为它另开一个 agent。
  expect(vi.mocked(Agent.create)).toHaveBeenCalledTimes(1);
});

test("branchSession passes the SDK's null straight through (empty conversation)", async () => {
  const { bridge } = createBridge();
  const original = createMockAgent({
    branchSession: vi.fn(async () => null),
  });
  vi.mocked(Agent.create).mockResolvedValue(original);

  const init = (await bridge.handleRequest("initialize", {
    workdir: "/test/workdir",
  })) as { sessionId: string };

  const created = await bridge.handleRequest(
    "branchSession",
    { upToMessageId: "a2" },
    init.sessionId,
  );

  expect(created).toBeNull();
  expect(vi.mocked(Agent.create)).toHaveBeenCalledTimes(1);
});

test("initialize from-disk re-attach recovers the creation workdir from the transcript header", async () => {
  // Daemon idle-exited and restarted; the client re-hosts the session by
  // calling initialize with restoreSessionId and its OWN cwd (/repo/main).
  // The recorded creation workdir must be recovered from the transcript's
  // creation-time metadata header, not the client's (possibly drifted) cwd.
  const transcript = path.join(
    process.cwd(),
    `wave-agentbridge-header-${process.pid}-${Math.random().toString(36).slice(2)}.jsonl`,
  );
  const header =
    '{"type":"metadata","workdir":"/repo/main/.wave/worktrees/feature-x","createdAt":"2026-09-01T00:00:00.000Z","gitBranch":"feature-x"}\n';
  await writeFile(transcript, header);
  try {
    const { bridge } = createBridge();
    const mockAgent = createMockAgent({ sessionFilePath: transcript });
    vi.mocked(Agent.create).mockResolvedValue(mockAgent);

    const initResult = await bridge.handleRequest("initialize", {
      workdir: "/repo/main", // re-attaching client's cwd — drifted vs creation dir
      restoreSessionId: "old-session-id",
    });
    const sessionId = (initResult as { sessionId: string }).sessionId;

    // Agent.create got the restore request (fresh host for a from-disk session)
    expect(vi.mocked(Agent.create)).toHaveBeenCalledTimes(1);

    const r = await bridge.handleRequest("getSessionInfo", {}, sessionId);
    // sessionCwd = creation workdir from the transcript header, not the client
    // cwd passed on re-attach.
    expect(r).toEqual({
      sessionId: "test-session-id",
      sessionCwd: "/repo/main/.wave/worktrees/feature-x",
      latestTotalTokens: 100,
      permissionMode: "default",
      availableTools: ["Bash", "Read", "Write"],
      tasks: [],
      isCompacting: false,
      isCommandRunning: false,
      queuedMessages: [],
      backgroundTasks: [],
    });
  } finally {
    await rm(transcript, { force: true });
  }
});

// ── initialize: from-disk re-attach re-anchors on the session's own workdir ──

test("initialize with restoreSessionId anchors a from-disk session on its recorded workdir", async () => {
  // The daemon was restarted and this client (whatever cwd it runs in) is the
  // first to touch the session again. `initialize` carries the CLIENT's cwd,
  // which must not become the session's directory: a `create --worktree`
  // session would then run its next turn in the host repo and
  // `destroy --remove-worktree` would resolve the wrong tree.
  const base = join(process.cwd(), ".tmp-agentbridge-recorded");
  const recorded = join(base, "worktree-cwdcheck");
  await mkdir(recorded, { recursive: true });
  try {
    vi.mocked(readSessionWorkdir).mockResolvedValue(recorded);
    const { bridge } = createBridge();
    const mockAgent = createMockAgent({ currentWorkdir: recorded });
    vi.mocked(Agent.create).mockResolvedValue(mockAgent);

    const initResult = (await bridge.handleRequest("initialize", {
      workdir: path.join(REPO_ROOT, "unrelated"),
      restoreSessionId: "worktree-session",
    })) as { currentWorkdir: string; sessionCwd: string };

    expect(vi.mocked(readSessionWorkdir)).toHaveBeenCalledWith(
      "worktree-session",
      path.join(REPO_ROOT, "unrelated"),
    );
    // The agent is CREATED in the recorded dir, so the transcript it resolves,
    // the tools it runs and the tree `destroy` removes all point at it.
    expect(vi.mocked(Agent.create).mock.calls[0][0].workdir).toBe(recorded);
    expect(initResult.currentWorkdir).toBe(recorded);
    expect(initResult.sessionCwd).toBe(recorded);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("initialize with restoreSessionId falls back to the client cwd when the recorded workdir is gone", async () => {
  const base = join(process.cwd(), ".tmp-agentbridge-gone");
  const recorded = join(base, "deleted-worktree");
  const warn = vi.spyOn(logger, "warn").mockReturnValue();
  try {
    vi.mocked(readSessionWorkdir).mockResolvedValue(recorded);
    const { bridge } = createBridge();
    vi.mocked(Agent.create).mockResolvedValue(
      createMockAgent({ currentWorkdir: "/test/workdir" }),
    );

    const initResult = (await bridge.handleRequest("initialize", {
      workdir: "/test/workdir",
      restoreSessionId: "worktree-session",
    })) as { currentWorkdir: string };

    // A worktree deleted by hand must not abort the attach: the caller's dir is
    // the only anchor left, and the fallback is reported.
    expect(vi.mocked(Agent.create).mock.calls[0][0].workdir).toBe(
      "/test/workdir",
    );
    expect(initResult.currentWorkdir).toBe("/test/workdir");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(recorded));
  } finally {
    warn.mockRestore();
    await rm(base, { recursive: true, force: true });
  }
});

test("initialize without restoreSessionId reads no transcript", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });

  expect(vi.mocked(readSessionWorkdir)).not.toHaveBeenCalled();
});

test("restoreSession to a live streaming session emits the current loading state so re-attached clients restore the running indicator", async () => {
  const { bridge, notifications } = createBridge();
  // The live agent is mid-generation on the daemon; a freshly attached client
  // missed the loadingChange(true) that fired before its router registered.
  const mockAgent = createMockAgent({ isLoading: true });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;

  await bridge.handleRequest("restoreSession", { sessionId }, sessionId);

  expect(mockAgent.restoreSession).not.toHaveBeenCalled();
  expect(notifications).toContainEqual({
    method: "loadingChange",
    params: { loading: true, latestTotalTokens: 100 },
    sessionId,
  });
});

test("restoreSession to the live session emits a content-free messagesChange signal without replaying", async () => {
  const { bridge, notifications } = createBridge();
  const mockAgent = createMockAgent({
    messages: [
      {
        id: "msg-1",
        role: "user",
        blocks: [{ type: "text", content: "hello" }],
      },
    ],
  });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;

  await bridge.handleRequest("restoreSession", { sessionId }, sessionId);

  expect(mockAgent.restoreSession).not.toHaveBeenCalled();
  // The signal, not a snapshot: the re-attached client pulls `getMessages`
  // itself, so building a multi-MB list here would be pure cost. The absence of
  // `messages` is the point of this assertion, not an incidental detail.
  expect(notifications).toContainEqual({
    method: "messagesChange",
    params: {},
    sessionId,
  });
  const messagesChange = notifications.filter(
    (n) => n.method === "messagesChange",
  );
  expect(messagesChange).toHaveLength(1);
  expect(messagesChange[0].params).not.toHaveProperty("messages");
});

test("restoreSession to the live session replays the current contextUsage so the re-attached client shows this session's usage", async () => {
  const { bridge, notifications } = createBridge();
  const mockAgent = createMockAgent({ latestTotalTokens: 50000 });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;

  await bridge.handleRequest("restoreSession", { sessionId }, sessionId);

  expect(mockAgent.restoreSession).not.toHaveBeenCalled();
  expect(notifications).toContainEqual({
    method: "contextUsage",
    params: { percent: 25, tokens: 50_000, window: 200_000 }, // 50000 / 200000 (window denominator)
    sessionId,
  });
});

test("restoreSession to a DIFFERENT session re-emits contextUsage even when the token count is unchanged (no SDK change-push)", async () => {
  const { bridge, notifications } = createBridge();
  const mockAgent = createMockAgent({ latestTotalTokens: 50000 });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;

  // Real restore (target != current). The SDK fires setlatestTotalTokens only
  // on a VALUE CHANGE, so restoring a conversation whose persisted total
  // equals the agent's current one (e.g. both 0, or the same count) suppresses
  // the change-push — the webview cleared the old number on the session
  // switch and keeps a blank ring until the next turn. The bridge must
  // re-emit unconditionally instead of depending on the SDK callback (the
  // re-attach branch below already does; this pins the real-restore branch).
  await bridge.handleRequest(
    "restoreSession",
    { sessionId: "other-session" },
    sessionId,
  );

  expect(mockAgent.restoreSession).toHaveBeenCalledWith("other-session");
  expect(notifications).toContainEqual({
    method: "contextUsage",
    params: { percent: 25, tokens: 50_000, window: 200_000 }, // 50000 / 200000 (window denominator)
    sessionId,
  });
});

test("restoreSession replay skips contextUsage when the live session has no tokens yet", async () => {
  const { bridge, notifications } = createBridge();
  const mockAgent = createMockAgent({ latestTotalTokens: 0 });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;

  await bridge.handleRequest("restoreSession", { sessionId }, sessionId);

  expect(mockAgent.restoreSession).not.toHaveBeenCalled();
  expect(notifications.filter((n) => n.method === "contextUsage")).toHaveLength(
    0,
  );
});

test("listSessions with workdir delegates to listSessions SDK", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;

  await bridge.handleRequest(
    "listSessions",
    { workdir: "/custom/workdir" },
    sessionId,
  );

  expect(listSessions).toHaveBeenCalledWith("/custom/workdir");
});

test("listSessions without agent or workdir falls back to process.cwd()", async () => {
  const { bridge } = createBridge();
  // Don't initialize — agent is undefined

  await bridge.handleRequest("listSessions", {});

  expect(listSessions).toHaveBeenCalledWith(process.cwd());
});

test("listAllSessions returns every project's sessions with no workdir or agent", async () => {
  const { bridge } = createBridge();
  const sessions = [
    {
      id: "cli-1",
      workdir: "/other/project",
      firstMessage: "hi",
      createdAt: 1,
      lastActiveAt: 2,
    },
  ];
  vi.mocked(listAllSessions).mockResolvedValue(
    sessions as unknown as Awaited<ReturnType<typeof listAllSessions>>,
  );

  // The desktop's /resume picker lists sessions across projects, including ones
  // this client never created — so the call deliberately takes no scope args.
  const result = await bridge.handleRequest("listAllSessions", {});

  expect(listAllSessions).toHaveBeenCalledWith();
  expect(result).toEqual({ sessions });
});

test("renameSession writes the title for a session owned by any project", async () => {
  const { bridge } = createBridge();
  // No initialize: the desktop renames sessions straight from its sidebar, so
  // the target has no live agent — the id/workdir come from the caller.
  vi.mocked(setSessionCustomTitle).mockResolvedValue("My title");

  const result = await bridge.handleRequest("renameSession", {
    sessionId: "11111111-1111-1111-1111-111111111111",
    workdir: "/other/project",
    title: "My title",
  });

  expect(setSessionCustomTitle).toHaveBeenCalledWith(
    "11111111-1111-1111-1111-111111111111",
    "/other/project",
    "My title",
  );
  expect(result).toBeUndefined();
});

test("renameSession routes a live session through its agent", async () => {
  const { bridge } = createBridge();
  const renameSession = vi.fn().mockResolvedValue(undefined);
  const mockAgent = createMockAgent({ renameSession });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });

  // The bound agent holds the title in memory and writes it back at its own
  // flush points, so a file-only write here would be overwritten by the stale
  // in-memory value on exit.
  await bridge.handleRequest("renameSession", {
    sessionId: "test-session-id",
    workdir: "/test/workdir",
    title: "My title",
  });

  expect(renameSession).toHaveBeenCalledWith("My title");
  expect(setSessionCustomTitle).not.toHaveBeenCalled();
});

// ── relocateSessionTranscript（换文件夹继续，spec desktop-sessions.md）──
//
// The move itself (file placement, header rewrite, atomicity) belongs to the SDK
// and is covered by its own suite; here the bridge is only asked to gate it —
// is the destination a directory, is the session still live here, was there a
// transcript at all — and to forward the result untouched.

/**
 * A throwaway directory that really exists, for the target of a move.
 *
 * Anchored on `process.cwd()` rather than `tmpdir()` on purpose: `tmpdir` is
 * mocked in this file and other suites repoint it (`/remote/...`), so a real
 * mkdir through it would depend on which test ran first.
 */
function tempDirPath(label: string): string {
  return join(process.cwd(), `.tmp-agentbridge-${label}-${process.pid}`);
}

async function makeTempDir(label: string): Promise<string> {
  const dir = tempDirPath(label);
  await mkdir(dir, { recursive: true });
  return dir;
}

test("relocateSessionTranscript forwards the move and returns the SDK result verbatim", async () => {
  const { bridge } = createBridge();
  const target = await makeTempDir("relocate-ok");
  const result: RelocateSessionResult = {
    relocated: true,
    copiedFiles: 2,
    from: "/old/project/enc/abc.jsonl",
    to: join(target, "enc", "abc.jsonl"),
    headerUpdated: true,
  };
  vi.mocked(relocateSessionTranscript).mockResolvedValue(result);
  try {
    const reply = await bridge.handleRequest("relocateSessionTranscript", {
      sessionId: "abc",
      fromWorkdir: "/old/project",
      toWorkdir: target,
    });

    expect(relocateSessionTranscript).toHaveBeenCalledWith(
      "abc",
      "/old/project",
      target,
    );
    // Fields are not normalised or filtered: `headerUpdated:false` is how the
    // SDK says "moved, but an old transcript had no header to rewrite", and the
    // host has to be able to see it to warn.
    expect(reply).toEqual(result);
  } finally {
    await rm(target, { recursive: true, force: true });
  }
});

test("relocateSessionTranscript refuses a destination that is not an existing directory", async () => {
  const { bridge } = createBridge();
  const target = tempDirPath("relocate-gone");

  // Nothing is moved and nothing is even looked up: a destination that vanished
  // between the folder picker and the call must leave the session untouched.
  await expect(
    bridge.handleRequest("relocateSessionTranscript", {
      sessionId: "abc",
      fromWorkdir: "/old/project",
      toWorkdir: target,
    }),
  ).resolves.toEqual({ ok: false, reason: "target_missing" });
  expect(relocateSessionTranscript).not.toHaveBeenCalled();
});

test("relocateSessionTranscript expands ~ in the destination before checking it", async () => {
  const fakeHome = await makeTempDir("relocate-home");
  const target = join(fakeHome, "next");
  await mkdir(target, { recursive: true });
  vi.mocked(homedir).mockReturnValue(fakeHome);
  const { bridge } = createBridge();
  vi.mocked(relocateSessionTranscript).mockResolvedValue({
    relocated: true,
    copiedFiles: 1,
    from: "/old/project/enc/abc.jsonl",
    to: join(target, "enc", "abc.jsonl"),
    headerUpdated: true,
  });
  try {
    await bridge.handleRequest("relocateSessionTranscript", {
      sessionId: "abc",
      fromWorkdir: "/old/project",
      toWorkdir: "~/next",
    });

    // The SDK encodes the path it is given into the project directory, so it must
    // receive the expanded path — a literal `~` would land the transcript under
    // a project dir nobody would ever look up again.
    expect(relocateSessionTranscript).toHaveBeenCalledWith(
      "abc",
      "/old/project",
      target,
    );
  } finally {
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test("relocateSessionTranscript reports not_found when no transcript exists anywhere", async () => {
  const { bridge } = createBridge();
  const target = await makeTempDir("relocate-missing");
  // SDK contract for "source not found": relocated:false, copiedFiles:0 and NO
  // `from` (the field is only set once a source transcript was located).
  vi.mocked(relocateSessionTranscript).mockResolvedValue({
    relocated: false,
    copiedFiles: 0,
    to: join(target, "enc", "abc.jsonl"),
    headerUpdated: false,
  });
  try {
    const reply = await bridge.handleRequest("relocateSessionTranscript", {
      sessionId: "abc",
      fromWorkdir: "/old/project",
      toWorkdir: target,
    });

    expect(reply).toEqual({ ok: false, reason: "not_found" });
  } finally {
    await rm(target, { recursive: true, force: true });
  }
});

test("relocateSessionTranscript does not mistake an in-place header rewrite for not_found", async () => {
  const { bridge } = createBridge();
  const target = await makeTempDir("relocate-inplace");
  // Two different workdirs can encode to the same project directory; the SDK then
  // rewrites the header where the file already is. Same relocated/copiedFiles as
  // the not_found answer above — `from` is what tells them apart.
  const inPlace: RelocateSessionResult = {
    relocated: false,
    copiedFiles: 0,
    from: "/old/project/enc/abc.jsonl",
    to: "/old/project/enc/abc.jsonl",
    headerUpdated: true,
  };
  vi.mocked(relocateSessionTranscript).mockResolvedValue(inPlace);
  try {
    const reply = await bridge.handleRequest("relocateSessionTranscript", {
      sessionId: "abc",
      fromWorkdir: "/old/project",
      toWorkdir: target,
    });

    expect(reply).toEqual(inPlace);
  } finally {
    await rm(target, { recursive: true, force: true });
  }
});

test("relocateSessionTranscript refuses a session this process is still hosting", async () => {
  const { bridge } = createBridge();
  const target = await makeTempDir("relocate-busy");
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({ sessionId: "live-1" }),
  );
  await bridge.handleRequest("initialize", { workdir: "/old/project" });
  try {
    // A live agent keeps appending to the OLD transcript path (it is fixed at
    // creation), so moving the file under it would split one conversation into
    // two transcripts. The desktop destroys the session first; this gate is what
    // makes a skipped destroy step fail loudly instead of corrupting history.
    const reply = await bridge.handleRequest("relocateSessionTranscript", {
      sessionId: "live-1",
      fromWorkdir: "/old/project",
      toWorkdir: target,
    });

    expect(reply).toEqual({ ok: false, reason: "busy" });
    expect(relocateSessionTranscript).not.toHaveBeenCalled();
  } finally {
    await rm(target, { recursive: true, force: true });
  }
});

test("relocateSessionTranscript rejects non-string params", async () => {
  const { bridge } = createBridge();

  await expect(
    bridge.handleRequest("relocateSessionTranscript", {
      sessionId: "abc",
      fromWorkdir: "/old/project",
      // A missing toWorkdir must not reach path handling as `undefined`.
    }),
  ).rejects.toThrow("relocateSessionTranscript requires sessionId");
  await expect(
    bridge.handleRequest("relocateSessionTranscript", {
      sessionId: 42,
      fromWorkdir: "/old/project",
      toWorkdir: "/new/project",
    }),
  ).rejects.toMatchObject({ code: INVALID_PARAMS });
  expect(relocateSessionTranscript).not.toHaveBeenCalled();
});

test("updateConfig destroys and recreates agent with merged config", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", { model: "gpt-4" });
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest(
    "updateConfig",
    { permissionMode: "plan" },
    sessionId,
  );

  expect(mockAgent.destroy).toHaveBeenCalled();
  expect(r).toEqual({ sessionId: "test-session-id" });
  // Second Agent.create call should have merged config
  const secondCall = vi.mocked(Agent.create).mock.calls[1][0];
  expect(secondCall.model).toBe("gpt-4");
  expect(secondCall.permissionMode).toBe("plan");
});

test("updateConfig preserves worktreeName but never re-marks the worktree as new", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  const result = await bridge.handleRequest("initialize", {
    workdir: "/repo/.wave/worktrees/feat",
    worktreeName: "feat",
    isNewWorktree: true,
  });
  const sessionId = (result as { sessionId: string }).sessionId;
  await bridge.handleRequest("updateConfig", { model: "gpt-4" }, sessionId);

  const secondCall = vi.mocked(Agent.create).mock.calls[1][0];
  expect(secondCall.worktreeName).toBe("feat");
  expect(secondCall.isNewWorktree).toBeUndefined();
});

test("updateConfig falls back to a fresh session when the session file is missing", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create)
    .mockResolvedValueOnce(createMockAgent())
    // Recreate with restoreSessionId fails: session file is gone
    .mockRejectedValueOnce(
      new Error("Session test-session-id not found on disk"),
    )
    // Fallback without restoreSessionId succeeds with a new session id
    .mockResolvedValueOnce(createMockAgent({ sessionId: "fresh-session-id" }));

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest(
    "updateConfig",
    { model: "gpt-4" },
    sessionId,
  );

  // Downgraded to a fresh session — the session slot must survive so the
  // client keeps working instead of hitting "Session not found" forever
  expect(r).toEqual({ sessionId: "fresh-session-id" });
  const fallbackCall = vi.mocked(Agent.create).mock.calls[2][0];
  expect(fallbackCall.restoreSessionId).toBeUndefined();
  // The fresh session is live under the new id
  const info = await bridge.handleRequest(
    "getSessionInfo",
    {},
    "fresh-session-id",
  );
  expect(info).toBeDefined();
  // The old id no longer resolves (entry was re-keyed)
  await expect(
    bridge.handleRequest("getSessionInfo", {}, sessionId),
  ).rejects.toThrow(`Session not found: ${sessionId}`);
});

test("updateConfig rethrows non-session errors without fallback", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create)
    .mockResolvedValueOnce(createMockAgent())
    .mockRejectedValueOnce(
      new Error("Base URL must be a valid URL format. Received: not-a-url"),
    );

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  await expect(
    bridge.handleRequest("updateConfig", { model: "gpt-4" }, sessionId),
  ).rejects.toThrow("Base URL must be a valid URL format");
  // No fallback attempt was made
  expect(vi.mocked(Agent.create).mock.calls.length).toBe(2);
});

test("destroy without agent is a no-op", async () => {
  const { bridge } = createBridge();
  // Don't initialize — agent is undefined
  const result = await bridge.handleRequest("destroy", {});
  expect(result).toEqual({ worktreeRemoved: false, worktreeRemoval: "none" });
  expect(removeWorktree).not.toHaveBeenCalled();
});

test("getPromptHistory delegates to PromptHistoryManager", async () => {
  const { bridge } = createBridge();
  vi.mocked(PromptHistoryManager.getHistory).mockResolvedValue([]);

  await bridge.handleRequest("getPromptHistory", { workdir: "/test/workdir" });

  expect(PromptHistoryManager.getHistory).toHaveBeenCalledWith({
    workdir: "/test/workdir",
  });
});

test("searchPromptHistory delegates to PromptHistoryManager", async () => {
  const { bridge } = createBridge();
  vi.mocked(PromptHistoryManager.searchHistory).mockResolvedValue([]);

  await bridge.handleRequest("searchPromptHistory", {
    query: "hello",
    workdir: "/test/workdir",
  });

  expect(PromptHistoryManager.searchHistory).toHaveBeenCalledWith("hello", {
    workdir: "/test/workdir",
  });
});

test("updatePlugin delegates to PluginCore", async () => {
  const { bridge } = createBridge();
  const updatePlugin = vi.fn().mockResolvedValue(undefined);
  mockPluginCore({ updatePlugin });

  await bridge.handleRequest("updatePlugin", { pluginId: "test@official" });

  expect(updatePlugin).toHaveBeenCalledWith("test@official");
});

// ── 未登记的输入：静默丢弃，不抛错也不对外发事件 ─────────────────

test("handleNotification drops an unknown method and an unknown requestId", () => {
  const { bridge, notifications } = createBridge();

  bridge.handleNotification(
    "unknownMethod" as unknown as ClientNotificationMethod,
    {},
  );
  bridge.handleNotification("permissionResponse", {
    requestId: "unknown-id",
    decision: { behavior: "allow" },
  });

  expect(notifications).toEqual([]);
});

// ── Branch coverage: sendMessage force ───────────────────────────

test("sendMessage with force aborts before sending", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  await bridge.handleRequest(
    "sendMessage",
    { text: "hello", force: true },
    sessionId,
  );

  // "Send now" interrupts the running turn but must not clear the queue: the
  // rest of the queued messages belong to the user and go out afterwards. It
  // also must not resume the queue here — this call is the sender, so a resume
  // would let the queue's next item start a turn ahead of "hello".
  expect(mockAgent.abortMessage).toHaveBeenCalledWith({ resumeQueue: false });
  expect(mockAgent.sendMessage).toHaveBeenCalledWith("hello", undefined);
});

// ── Branch coverage: rewindToMessage edge cases ──────────────────

test("rewindToMessage throws when the id is not in the transcript", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent({
    findRewindTarget: vi.fn().mockResolvedValue(undefined),
  });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;

  await expect(
    bridge.handleRequest(
      "rewindToMessage",
      { messageId: "nonexistent" },
      sessionId,
    ),
  ).rejects.toThrow("Message not found: nonexistent");
  expect(mockAgent.truncateHistory).not.toHaveBeenCalled();
});

test("rewindToMessage puts back an empty string when the message has no text", async () => {
  const { bridge } = createBridge();
  // 文本取自 SDK 的投影（`getMessageContent`，没有文本块时是空串）。
  const mockAgent = createMockAgent({
    findRewindTarget: vi.fn().mockResolvedValue({ index: 0, content: "" }),
  });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const r = await bridge.handleRequest(
    "rewindToMessage",
    { messageId: "msg-1" },
    sessionId,
  );

  expect(r).toEqual({ inputContent: "" });
});

// ── Branch coverage: searchFiles / history without agent ─────────

test("searchFiles without agent or workdir falls back to process.cwd()", async () => {
  const { bridge } = createBridge();
  // Don't initialize — agent is undefined

  await bridge.handleRequest("searchFiles", { query: "test" });

  expect(searchFiles).toHaveBeenCalledWith("test", {
    maxResults: undefined,
    workingDirectory: process.cwd(),
  });
});

test("getPromptHistory without agent falls back to undefined workdir", async () => {
  const { bridge } = createBridge();
  vi.mocked(PromptHistoryManager.getHistory).mockResolvedValue([]);

  await bridge.handleRequest("getPromptHistory", {});

  expect(PromptHistoryManager.getHistory).toHaveBeenCalledWith({
    workdir: undefined,
  });
});

test("searchPromptHistory without agent falls back to undefined workdir", async () => {
  const { bridge } = createBridge();
  vi.mocked(PromptHistoryManager.searchHistory).mockResolvedValue([]);

  await bridge.handleRequest("searchPromptHistory", { query: "test" });

  expect(PromptHistoryManager.searchHistory).toHaveBeenCalledWith("test", {
    workdir: undefined,
  });
});

// ── Branch coverage: PluginCore cache hit ────────────────────────

test("PluginCore is cached for same workdir", async () => {
  const { bridge } = createBridge();
  const listPlugins = vi
    .fn()
    .mockResolvedValue({ plugins: [], mergedEnabled: {} });
  mockPluginCore({ listPlugins });

  // First call creates PluginCore, second uses cache
  await bridge.handleRequest("listPlugins", { workdir: "/same/workdir" });
  await bridge.handleRequest("listPlugins", { workdir: "/same/workdir" });

  // PluginCore constructor should only be called once
  expect(PluginCore).toHaveBeenCalledTimes(1);
});

test("PluginCore uses agent sessionCwd when no workdir provided", async () => {
  const { bridge } = createBridge();
  const listPlugins = vi
    .fn()
    .mockResolvedValue({ plugins: [], mergedEnabled: {} });
  mockPluginCore({ listPlugins });

  // Initialize agent first, then call listPlugins without workdir
  const result = await bridge.handleRequest("initialize", {
    workdir: "/test/workdir",
  });
  const sessionId = (result as { sessionId: string }).sessionId;
  await bridge.handleRequest("listPlugins", {}, sessionId);

  // PluginCore should be constructed with agent's currentWorkdir
  expect(PluginCore).toHaveBeenCalledWith("/test/workdir");
});

// ── Branch coverage: callback edge cases ─────────────────────────

test("onUserMessageAdded with no user messages does not emit", async () => {
  const { bridge, notifications } = createBridge();
  // Agent with no messages
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent({ messages: [] }));

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  callbacks.onUserMessageAdded!({} as never);

  // Should not emit userMessageAdded
  expect(
    notifications.filter((n) => n.method === "userMessageAdded"),
  ).toHaveLength(0);
});

test("onAssistantMessageAdded with unknown messageId does not emit", async () => {
  const { bridge, notifications } = createBridge();
  const messages = [
    { id: "msg-1", role: "assistant", blocks: [] },
  ] as unknown as Message[];
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent({ messages }));

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  callbacks.onAssistantMessageAdded!("nonexistent-id");

  expect(
    notifications.filter((n) => n.method === "assistantMessageAdded"),
  ).toHaveLength(0);
});

test("onUserMessageAdded before initialize does not crash", async () => {
  const { bridge, notifications } = createBridge();
  // Initialize with an agent that has no messages, then destroy agent to test undefined path
  // Actually, we need to capture callbacks before agent is created.
  // The findLastUserMessage uses this.agent?.messages which is undefined before init.
  // We can't easily get callbacks without calling initialize, but we can test
  // by creating a bridge and calling the callback after destroying the agent.

  const mockAgent = createMockAgent({ messages: [] });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const result = await bridge.handleRequest("initialize", {});
  const sessionId = (result as { sessionId: string }).sessionId;
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  // Destroy agent so this.agent becomes undefined
  await bridge.handleRequest("destroy", {}, sessionId);

  // Now onUserMessageAdded should handle undefined agent gracefully
  callbacks.onUserMessageAdded!({} as never);

  expect(
    notifications.filter((n) => n.method === "userMessageAdded"),
  ).toHaveLength(0);
});

test("onUserMessageAdded with no agent (pre-create) does not crash", async () => {
  const { bridge, notifications } = createBridge();
  const mockAgent = createMockAgent();
  let resolveCreate!: (agent: Agent) => void;
  vi.mocked(Agent.create).mockReturnValue(
    new Promise<Agent>((resolve) => {
      resolveCreate = resolve;
    }),
  );

  // Kick off initialize without awaiting — ctx.agent is still undefined here
  const initPromise = bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  callbacks.onUserMessageAdded!({} as never);

  expect(
    notifications.filter((n) => n.method === "userMessageAdded"),
  ).toHaveLength(0);

  resolveCreate(mockAgent);
  await initPromise;
});

// ── Multi-session (multi-tenant) ─────────────────────────────────

test("two sessions are independent and route notifications by sessionId", async () => {
  const { bridge } = createBridge();
  const agentA = createMockAgent({ sessionId: "sess-A" });
  const agentB = createMockAgent({ sessionId: "sess-B" });
  vi.mocked(Agent.create)
    .mockResolvedValueOnce(agentA)
    .mockResolvedValueOnce(agentB);

  const initA = await bridge.handleRequest("initialize", {});
  const initB = await bridge.handleRequest("initialize", {});
  const sessionA = (initA as { sessionId: string }).sessionId;
  const sessionB = (initB as { sessionId: string }).sessionId;
  expect(sessionA).toBe("sess-A");
  expect(sessionB).toBe("sess-B");

  // Send message on each; verify each agent's sendMessage is called exactly once
  await bridge.handleRequest("sendMessage", { text: "hi-A" }, sessionA);
  await bridge.handleRequest("sendMessage", { text: "hi-B" }, sessionB);

  expect(agentA.sendMessage).toHaveBeenCalledTimes(1);
  expect(agentA.sendMessage).toHaveBeenCalledWith("hi-A", undefined);
  expect(agentB.sendMessage).toHaveBeenCalledTimes(1);
  expect(agentB.sendMessage).toHaveBeenCalledWith("hi-B", undefined);

  // Verify getMessages routes to the correct session's agent
  const msgsA = await bridge.handleRequest("getMessages", {}, sessionA);
  const msgsB = await bridge.handleRequest("getMessages", {}, sessionB);
  expect(agentA.messages).toBe((msgsA as { messages: Message[] }).messages);
  expect(agentB.messages).toBe((msgsB as { messages: Message[] }).messages);
});

test("destroying one session leaves the other intact", async () => {
  const { bridge } = createBridge();
  const agentA = createMockAgent({ sessionId: "sess-A" });
  const agentB = createMockAgent({ sessionId: "sess-B" });
  vi.mocked(Agent.create)
    .mockResolvedValueOnce(agentA)
    .mockResolvedValueOnce(agentB);

  const initA = await bridge.handleRequest("initialize", {});
  const initB = await bridge.handleRequest("initialize", {});
  const sessionA = (initA as { sessionId: string }).sessionId;
  const sessionB = (initB as { sessionId: string }).sessionId;

  // Destroy session A
  await bridge.handleRequest("destroy", {}, sessionA);
  expect(agentA.destroy).toHaveBeenCalledTimes(1);

  // Session B should still work
  const result = await bridge.handleRequest("getMessages", {}, sessionB);
  expect(result).toMatchObject({ messages: [] });
  expect(agentB.destroy).not.toHaveBeenCalled();
});

test("notifications route by sessionId when callbacks fire", async () => {
  const { bridge, notifications } = createBridge();
  const agentA = createMockAgent({ sessionId: "sess-A" });
  const agentB = createMockAgent({ sessionId: "sess-B" });
  vi.mocked(Agent.create)
    .mockResolvedValueOnce(agentA)
    .mockResolvedValueOnce(agentB);

  await bridge.handleRequest("initialize", {});
  await bridge.handleRequest("initialize", {});

  // Grab callbacks for each Agent.create call
  const callbacksA = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;
  const callbacksB = vi.mocked(Agent.create).mock.calls[1][0]
    .callbacks as AgentCallbacks;

  const paramsA = {
    messageId: "a-1",
    chunk: "A",
    stage: "streaming" as const,
  };
  const paramsB = {
    messageId: "b-1",
    chunk: "B",
    stage: "streaming" as const,
  };

  // Fire onAssistantContentUpdated for session A's callbacks
  callbacksA.onAssistantContentUpdated!(paramsA);

  // The notification emitted via session A's callbacks should carry sessionId "sess-A"
  expect(notifications).toContainEqual({
    method: "assistantContentUpdated",
    params: { messageId: "a-1", chunk: "A", stage: "streaming" },
    sessionId: "sess-A",
  });

  // Fire for session B → should carry "sess-B"
  callbacksB.onAssistantContentUpdated!(paramsB);
  expect(notifications).toContainEqual({
    method: "assistantContentUpdated",
    params: { messageId: "b-1", chunk: "B", stage: "streaming" },
    sessionId: "sess-B",
  });
});

// ── listGitBranches ────────────────────────────────────────────

test("listGitBranches returns branches and current branch", async () => {
  const { bridge } = createBridge();

  vi.mocked(execFileAsyncHidden)
    // git for-each-ref
    .mockResolvedValueOnce({ stdout: "main\ndev\nfeature-x\n", stderr: "" })
    // git rev-parse --abbrev-ref HEAD
    .mockResolvedValueOnce({ stdout: "dev\n", stderr: "" });

  const result = (await bridge.handleRequest("listGitBranches", {
    workdir: "/repo",
  })) as { branches: string[]; current: string | null };

  expect(result.branches).toEqual(["main", "dev", "feature-x"]);
  expect(result.current).toBe("dev");

  expect(execFileAsyncHidden).toHaveBeenCalledWith(
    "git",
    ["for-each-ref", "--format=%(refname:short)", "refs/heads"],
    expect.objectContaining({ cwd: "/repo" }),
  );
  expect(execFileAsyncHidden).toHaveBeenCalledWith(
    "git",
    ["rev-parse", "--abbrev-ref", "HEAD"],
    expect.objectContaining({ cwd: "/repo" }),
  );
});

test("listGitBranches throws when workdir is missing", async () => {
  const { bridge } = createBridge();
  await expect(bridge.handleRequest("listGitBranches", {})).rejects.toThrow(
    "workdir is required",
  );
});

test("listGitBranches throws when not a git repo", async () => {
  const { bridge } = createBridge();
  vi.mocked(execFileAsyncHidden).mockRejectedValue(
    new Error("not a git repository"),
  );

  await expect(
    bridge.handleRequest("listGitBranches", { workdir: "/not-a-repo" }),
  ).rejects.toThrow("Not a git repository");
});

test("listGitBranches answers git-unavailable instead of throwing when git is missing", async () => {
  const { bridge } = createBridge();
  // This file automocks the whole SDK (`vi.mock("wave-agent-sdk")`), which turns
  // every exported function into a bare `vi.fn()` — including the predicate the
  // bridge branches on. Take the real pair from the actual module so the test
  // exercises the production wiring rather than a stub of it.
  const actualSdk =
    await vi.importActual<typeof import("wave-agent-sdk")>("wave-agent-sdk");
  vi.mocked(isGitMissingError).mockImplementation(actualSdk.isGitMissingError);

  // 宿主把「git 根本没起来」与「这个目录不是仓库」分开答：前者让控件留在原位但
  // 不可操作并说明原因，后者整行隐藏（spec desktop/desktop-sessions.md 场景 4）。
  vi.mocked(execFileAsyncHidden).mockRejectedValue(
    actualSdk.createGitMissingError("linux"),
  );

  const result = (await bridge.handleRequest("listGitBranches", {
    workdir: "/repo",
  })) as {
    branches: string[];
    current: string | null;
    reason?: string;
    platform?: string;
  };

  expect(result).toEqual({
    branches: [],
    current: null,
    reason: "git-unavailable",
    // 真正跑 git 的是这个进程，所以装法按它的系统说（桌面 pane 可能连的是远端
    // 主机，窗口那台机器的系统不一定是缺 git 的那台）。
    platform: process.platform,
  });
});

test("listGitBranches returns null current on detached HEAD", async () => {
  const { bridge } = createBridge();
  vi.mocked(execFileAsyncHidden)
    .mockResolvedValueOnce({ stdout: "main\n", stderr: "" })
    .mockResolvedValueOnce({ stdout: "HEAD\n", stderr: "" });

  const result = (await bridge.handleRequest("listGitBranches", {
    workdir: "/repo",
  })) as { branches: string[]; current: string | null };

  expect(result.current).toBeNull();
});

test("listGitBranches returns null current when rev-parse fails", async () => {
  const { bridge } = createBridge();
  vi.mocked(execFileAsyncHidden)
    .mockResolvedValueOnce({ stdout: "main\n", stderr: "" })
    .mockRejectedValueOnce(new Error("rev-parse failed"));

  const result = (await bridge.handleRequest("listGitBranches", {
    workdir: "/repo",
  })) as { branches: string[]; current: string | null };

  expect(result.branches).toEqual(["main"]);
  expect(result.current).toBeNull();
});

test("listGitBranches returns an empty list when the repo has no refs", async () => {
  const { bridge } = createBridge();
  vi.mocked(execFileAsyncHidden)
    .mockResolvedValueOnce({ stdout: "", stderr: "" })
    .mockResolvedValueOnce({ stdout: "main\n", stderr: "" });

  const result = (await bridge.handleRequest("listGitBranches", {
    workdir: "/repo",
  })) as { branches: string[]; current: string | null };

  expect(result.branches).toEqual([]);
  expect(result.current).toBe("main");
});

// ── listDirectories ────────────────────────────────────────────

test("listDirectories lists immediate subdirectories sorted, excluding files and symlinks", async () => {
  const { bridge } = createBridge();

  vi.mocked(realpathSync).mockReturnValueOnce("/home/u/repos");
  vi.mocked(readdirSync).mockReturnValueOnce([
    { name: "zeta", isDirectory: () => true },
    { name: "alpha", isDirectory: () => true },
    { name: "README.md", isDirectory: () => false },
    { name: "link", isDirectory: () => false, isSymbolicLink: () => true },
  ] as unknown as ReturnType<typeof readdirSync>);

  const result = (await bridge.handleRequest("listDirectories", {
    dir: "/home/u/repos",
  })) as { resolvedPath: string; dirs: string[] };

  expect(result).toEqual({
    resolvedPath: "/home/u/repos",
    dirs: ["alpha", "zeta"],
  });
  expect(realpathSync).toHaveBeenCalledWith("/home/u/repos");
  expect(readdirSync).toHaveBeenCalledWith("/home/u/repos", {
    withFileTypes: true,
  });
});

test("listDirectories expands ~ against the process user's home", async () => {
  const { bridge } = createBridge();

  vi.mocked(realpathSync).mockReturnValueOnce("/home/u/repos");
  vi.mocked(readdirSync).mockReturnValueOnce(
    [] as unknown as ReturnType<typeof readdirSync>,
  );

  await bridge.handleRequest("listDirectories", { dir: "~/repos" });

  expect(realpathSync).toHaveBeenCalledWith(join(homedir(), "/repos"));
});

test("listDirectories expands a bare ~ to the home directory itself", async () => {
  const { bridge } = createBridge();

  vi.mocked(realpathSync).mockReturnValueOnce("/home/u");
  vi.mocked(readdirSync).mockReturnValueOnce(
    [] as unknown as ReturnType<typeof readdirSync>,
  );

  await bridge.handleRequest("listDirectories", { dir: "~" });

  expect(realpathSync).toHaveBeenCalledWith(homedir());
});

test("listDirectories throws a picker-facing verdict when the path is missing", async () => {
  const { bridge } = createBridge();
  vi.mocked(realpathSync).mockImplementationOnce(() => {
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  });

  await expect(
    bridge.handleRequest("listDirectories", { dir: "/nope" }),
  ).rejects.toThrow("目录不存在或不可读");
});

test("listDirectories throws the same verdict when the path exists but is unreadable", async () => {
  const { bridge } = createBridge();
  vi.mocked(realpathSync).mockReturnValueOnce("/locked");
  vi.mocked(readdirSync).mockImplementationOnce(() => {
    throw Object.assign(new Error("EACCES"), { code: "EACCES" });
  });

  await expect(
    bridge.handleRequest("listDirectories", { dir: "/locked" }),
  ).rejects.toThrow("目录不存在或不可读");
});

test("listDirectories throws when dir is missing", async () => {
  const { bridge } = createBridge();
  await expect(bridge.handleRequest("listDirectories", {})).rejects.toThrow(
    "dir is required",
  );
});

// ── listDirectoryEntries（文件面板目录树，spec
//    desktop-file-panel.md「文件面板工作区目录树」scenario 3）─────────

/** Minimal Dirent stand-ins: only the predicates the listing reads. */
function dirent(
  name: string,
  kind: "dir" | "file" | "link",
): Record<string, unknown> {
  return {
    name,
    isDirectory: () => kind === "dir",
    isFile: () => kind === "file",
    isSymbolicLink: () => kind === "link",
  };
}

const TREE_DIR = path.resolve("/fake/tree");

test("listDirectoryEntries puts directories first, then files, each by name, and drops junk", async () => {
  const { bridge } = createBridge();
  vi.mocked(realpathSync).mockReturnValueOnce(TREE_DIR);
  vi.mocked(readdirSync).mockReturnValueOnce([
    dirent("zeta.ts", "file"),
    dirent("src", "dir"),
    dirent("Alpha.ts", "file"),
    dirent(".git", "dir"),
    dirent(".DS_Store", "file"),
    dirent("docs", "dir"),
  ] as unknown as ReturnType<typeof readdirSync>);

  const result = (await bridge.handleRequest("listDirectoryEntries", {
    dir: TREE_DIR,
  })) as { entries: Array<{ name: string; type: string }>; total: number };

  expect(result.entries.map((e) => `${e.type}:${e.name}`)).toEqual([
    "dir:docs",
    "dir:src",
    "file:Alpha.ts",
    "file:zeta.ts",
  ]);
  expect(result.total).toBe(4);
  expect(readdirSync).toHaveBeenCalledWith(TREE_DIR, { withFileTypes: true });
});

test("listDirectoryEntries keeps dotfiles that are real content", async () => {
  const { bridge } = createBridge();
  vi.mocked(realpathSync).mockReturnValueOnce(TREE_DIR);
  vi.mocked(readdirSync).mockReturnValueOnce([
    dirent(".env", "file"),
    dirent(".github", "dir"),
    dirent(".svn", "dir"),
  ] as unknown as ReturnType<typeof readdirSync>);

  const result = (await bridge.handleRequest("listDirectoryEntries", {
    dir: TREE_DIR,
  })) as { entries: Array<{ name: string }> };

  // Deny-list, not "hide dotfiles": only known junk goes.
  expect(result.entries.map((e) => e.name)).toEqual([".github", ".env"]);
});

test("listDirectoryEntries follows a symlink to decide dir vs file, and drops a dangling one", async () => {
  const { bridge } = createBridge();
  vi.mocked(realpathSync).mockReturnValueOnce(TREE_DIR);
  vi.mocked(readdirSync).mockReturnValueOnce([
    dirent("linked-dir", "link"),
    dirent("linked-file", "link"),
    dirent("dangling", "link"),
  ] as unknown as ReturnType<typeof readdirSync>);
  vi.mocked(statSync).mockImplementation((p) => {
    if (p === path.join(TREE_DIR, "dangling")) throw new Error("ENOENT");
    return {
      isDirectory: () => p === path.join(TREE_DIR, "linked-dir"),
    } as unknown as ReturnType<typeof statSync>;
  });

  const result = (await bridge.handleRequest("listDirectoryEntries", {
    dir: TREE_DIR,
  })) as { entries: Array<{ name: string; type: string }>; total: number };

  expect(result.entries.map((e) => `${e.type}:${e.name}`)).toEqual([
    "dir:linked-dir",
    "file:linked-file",
  ]);
  expect(result.total).toBe(2);
});

test("listDirectoryEntries caps a level at 200 rows but reports the real total", async () => {
  const { bridge } = createBridge();
  vi.mocked(realpathSync).mockReturnValueOnce(TREE_DIR);
  vi.mocked(readdirSync).mockReturnValueOnce(
    Array.from({ length: 250 }, (_, i) =>
      dirent(`f${String(i).padStart(3, "0")}.ts`, "file"),
    ) as unknown as ReturnType<typeof readdirSync>,
  );

  const result = (await bridge.handleRequest("listDirectoryEntries", {
    dir: TREE_DIR,
  })) as { entries: unknown[]; total: number };

  expect(result.entries).toHaveLength(200);
  expect(result.total).toBe(250);
});

test("listDirectoryEntries expands ~ against the process user's home", async () => {
  const { bridge } = createBridge();
  vi.mocked(realpathSync).mockReturnValueOnce(TREE_DIR);
  vi.mocked(readdirSync).mockReturnValueOnce(
    [] as unknown as ReturnType<typeof readdirSync>,
  );

  await bridge.handleRequest("listDirectoryEntries", { dir: "~/tree" });

  expect(realpathSync).toHaveBeenCalledWith(join(homedir(), "tree"));
});

test("listDirectoryEntries refuses missing and unreadable directories the same way", async () => {
  const { bridge } = createBridge();
  vi.mocked(realpathSync).mockImplementationOnce(() => {
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  });
  await expect(
    bridge.handleRequest("listDirectoryEntries", { dir: "/nope" }),
  ).rejects.toThrow("目录不存在或不可读");

  vi.mocked(realpathSync).mockReturnValueOnce(TREE_DIR);
  vi.mocked(readdirSync).mockImplementationOnce(() => {
    throw Object.assign(new Error("EACCES"), { code: "EACCES" });
  });
  // An empty list would read as 「空目录」, which is a different fact.
  await expect(
    bridge.handleRequest("listDirectoryEntries", { dir: TREE_DIR }),
  ).rejects.toThrow("目录不存在或不可读");
});

test("listDirectoryEntries throws when dir is missing", async () => {
  const { bridge } = createBridge();
  await expect(
    bridge.handleRequest("listDirectoryEntries", {}),
  ).rejects.toThrow("dir is required");
});

// ── 最近打开的工作目录（spec core/recent-workdirs.md）────────────

test("getRecentWorkdirs answers with this machine's list, no session needed", async () => {
  vi.mocked(readRecentWorkdirs).mockReturnValue(["/a", "/b"]);
  const { bridge } = createBridge();

  await expect(bridge.handleRequest("getRecentWorkdirs", {})).resolves.toEqual({
    dirs: ["/a", "/b"],
  });
});

test("rememberRecentWorkdir records the directory the user picked", async () => {
  const { bridge } = createBridge();

  await bridge.handleRequest("rememberRecentWorkdir", { workdir: "/repo" });

  expect(rememberRecentWorkdir).toHaveBeenCalledWith("/repo");
});

test("forgetRecentWorkdir removes it on this machine", async () => {
  const { bridge } = createBridge();

  await bridge.handleRequest("forgetRecentWorkdir", { workdir: "/repo" });

  expect(forgetRecentWorkdir).toHaveBeenCalledWith("/repo");
});

// ── getWorkspaceDiff ───────────────────────────────────────────

test("getWorkspaceDiff computes the diff in this CLI's process", async () => {
  const { bridge } = createBridge();
  const payload = {
    kind: "ok",
    base: {
      label: "origin/main",
      sha: "base123",
      kind: "default-branch",
      ref: "refs/remotes/origin/main",
    },
    scope: { kind: "all" },
    commits: [],
    files: [],
  };
  vi.mocked(getWorkspaceDiff).mockResolvedValue(
    payload as unknown as WorkspaceDiffResult,
  );

  const result = await bridge.handleRequest("getWorkspaceDiff", {
    workdir: "/repo",
  });

  expect(result).toEqual(payload);
  // The CLI does the work itself — for a remote session that is the remote
  // daemon, so the desktop never shells out to ssh for the panel.
  expect(getWorkspaceDiff).toHaveBeenCalledWith("/repo", {});
});

test("getWorkspaceDiff passes the selected commit through", async () => {
  const { bridge } = createBridge();
  vi.mocked(getWorkspaceDiff).mockResolvedValue({ kind: "not-a-repo" });

  await bridge.handleRequest("getWorkspaceDiff", {
    workdir: "/repo",
    commit: "abc",
  });

  expect(getWorkspaceDiff).toHaveBeenCalledWith("/repo", { commit: "abc" });
});

test("getWorkspaceDiff maps the uncommitted scope onto the HEAD range", async () => {
  const { bridge } = createBridge();
  vi.mocked(getWorkspaceDiff).mockResolvedValue({ kind: "not-a-repo" });

  await bridge.handleRequest("getWorkspaceDiff", {
    workdir: "/repo",
    scope: "uncommitted",
  });

  expect(getWorkspaceDiff).toHaveBeenCalledWith("/repo", { uncommitted: true });
});

test("getWorkspaceDiff throws when workdir is missing", async () => {
  const { bridge } = createBridge();
  await expect(bridge.handleRequest("getWorkspaceDiff", {})).rejects.toThrow(
    "workdir is required",
  );
  expect(getWorkspaceDiff).not.toHaveBeenCalled();
});

// ── createWorktree ─────────────────────────────────────────────

test("createWorktree creates worktree with default name", async () => {
  const { bridge } = createBridge();

  vi.mocked(generateRandomName).mockReturnValue("random-name");
  vi.mocked(createWorktree).mockResolvedValue({
    name: "random-name",
    path: "/repo/.wave/worktrees/random-name",
    branch: "worktree-random-name",
    repoRoot: "/repo",
    hasUncommittedChanges: false,
    hasNewCommits: false,
    isNew: true,
    hookBased: true,
  });
  vi.mocked(getDefaultRemoteBranch).mockReturnValue("origin/main");

  const result = (await bridge.handleRequest("createWorktree", {
    workdir: "/repo",
    baseBranch: "origin/main",
  })) as {
    name: string;
    path: string;
    branch: string;
    repoRoot: string;
    baseBranch: string;
    isNew: boolean;
    hookBased: boolean;
  };

  expect(result.name).toBe("random-name");
  expect(result.path).toBe("/repo/.wave/worktrees/random-name");
  expect(result.branch).toBe("worktree-random-name");
  expect(result.repoRoot).toBe("/repo");
  expect(result.baseBranch).toBe("origin/main");
  expect(result.isNew).toBe(true);
  expect(result.hookBased).toBe(true);

  expect(createWorktree).toHaveBeenCalledWith("random-name", "/repo", {
    baseBranch: "origin/main",
  });
});

test("createWorktree uses caller-provided name", async () => {
  const { bridge } = createBridge();

  vi.mocked(createWorktree).mockResolvedValue({
    name: "custom",
    path: "/repo/.wave/worktrees/custom",
    branch: "worktree-custom",
    repoRoot: "/repo",
    hasUncommittedChanges: false,
    hasNewCommits: false,
    isNew: true,
  });

  const result = (await bridge.handleRequest("createWorktree", {
    workdir: "/repo",
    name: "custom",
  })) as { name: string };

  expect(result.name).toBe("custom");
  expect(createWorktree).toHaveBeenCalledWith("custom", "/repo", {
    baseBranch: undefined,
  });
});

test("createWorktree trims whitespace from name", async () => {
  const { bridge } = createBridge();

  vi.mocked(createWorktree).mockResolvedValue({
    name: "trimmed",
    path: "/repo/.wave/worktrees/trimmed",
    branch: "worktree-trimmed",
    repoRoot: "/repo",
    hasUncommittedChanges: false,
    hasNewCommits: false,
    isNew: true,
  });

  await bridge.handleRequest("createWorktree", {
    workdir: "/repo",
    name: "  trimmed  ",
  });

  expect(createWorktree).toHaveBeenCalledWith("trimmed", "/repo", {
    baseBranch: undefined,
  });
});

test("createWorktree falls back to generateRandomName on empty name", async () => {
  const { bridge } = createBridge();

  vi.mocked(generateRandomName).mockReturnValue("fallback-name");
  vi.mocked(createWorktree).mockResolvedValue({
    name: "fallback-name",
    path: "/repo/.wave/worktrees/fallback-name",
    branch: "worktree-fallback-name",
    repoRoot: "/repo",
    hasUncommittedChanges: false,
    hasNewCommits: false,
    isNew: true,
  });

  await bridge.handleRequest("createWorktree", {
    workdir: "/repo",
    name: "   ",
  });

  expect(generateRandomName).toHaveBeenCalled();
});

test("createWorktree throws when workdir is missing", async () => {
  const { bridge } = createBridge();
  await expect(bridge.handleRequest("createWorktree", {})).rejects.toThrow(
    "workdir is required",
  );
});

test("createWorktree wraps createWorktree errors in RpcError", async () => {
  const { bridge } = createBridge();

  vi.mocked(generateRandomName).mockReturnValue("fail-name");
  vi.mocked(createWorktree).mockRejectedValue(
    new Error("git worktree add failed"),
  );

  await expect(
    bridge.handleRequest("createWorktree", { workdir: "/repo" }),
  ).rejects.toThrow("git worktree add failed");
});

// ── getWorktreeChanges ─────────────────────────────────────────

test("getWorktreeChanges passes the path and base branch through", async () => {
  const { bridge } = createBridge();
  vi.mocked(getWorktreeChanges).mockResolvedValue({ files: 2, commits: 1 });

  const result = await bridge.handleRequest("getWorktreeChanges", {
    path: "/repo/.wave/worktrees/feat",
    baseBranch: "origin/main",
  });

  expect(result).toEqual({ files: 2, commits: 1 });
  expect(getWorktreeChanges).toHaveBeenCalledWith(
    "/repo/.wave/worktrees/feat",
    "origin/main",
  );
});

test("getWorktreeChanges propagates an uninspectable worktree as null", async () => {
  const { bridge } = createBridge();
  vi.mocked(getWorktreeChanges).mockResolvedValue(null);

  // The caller falls back to a generic warning rather than blocking deletion.
  expect(
    await bridge.handleRequest("getWorktreeChanges", { path: "/gone" }),
  ).toBeNull();
});

test("getWorktreeChanges rejects a missing path", async () => {
  const { bridge } = createBridge();

  await expect(bridge.handleRequest("getWorktreeChanges", {})).rejects.toThrow(
    "path is required",
  );
  expect(getWorktreeChanges).not.toHaveBeenCalled();
});

// ── removeWorktree ─────────────────────────────────────────────

test("removeWorktree calls removeWorktree with correct session", async () => {
  const { bridge } = createBridge();
  vi.mocked(removeWorktree).mockResolvedValueOnce(true);

  const result = (await bridge.handleRequest("removeWorktree", {
    path: "/repo/.wave/worktrees/feat",
    branch: "worktree-feat",
    repoRoot: "/repo",
  })) as { ok: true; removed: boolean };

  expect(result.ok).toBe(true);
  // `removed` is the "is the directory gone" answer, passed straight through:
  // a caller that prints an outcome must not have to assume success.
  expect(result.removed).toBe(true);
  expect(removeWorktree).toHaveBeenCalledWith({
    name: "",
    path: "/repo/.wave/worktrees/feat",
    branch: "worktree-feat",
    repoRoot: "/repo",
    hasUncommittedChanges: false,
    hasNewCommits: false,
    isNew: false,
  });
});

test("removeWorktree reports a surviving directory as not removed", async () => {
  const { bridge } = createBridge();
  // What the real removeWorktree answers when git and the fs fallback both
  // fail: the directory is still there and its branch was kept.
  vi.mocked(removeWorktree).mockResolvedValueOnce(false);

  const result = (await bridge.handleRequest("removeWorktree", {
    path: "/repo/.wave/worktrees/feat",
    branch: "worktree-feat",
    repoRoot: "/repo",
  })) as { ok: true; removed: boolean };

  // Removal is still best-effort and never throws — only the verdict changes.
  expect(result).toEqual({ ok: true, removed: false });
});

test("removeWorktree delegates to removeWorktree (best-effort)", async () => {
  const { bridge } = createBridge();

  // removeWorktree is mocked as a no-op (success). The real implementation
  // catches its own errors internally and never throws.
  const result = (await bridge.handleRequest("removeWorktree", {
    path: "/nonexistent",
    branch: "gone",
    repoRoot: "/repo",
  })) as { ok: true };

  expect(result.ok).toBe(true);
  expect(removeWorktree).toHaveBeenCalledTimes(1);
});

test("removeWorktree rejects paths that fail validation", async () => {
  const { bridge } = createBridge();
  vi.mocked(validateWorktreeRemovalPath).mockImplementationOnce(() => {
    throw new Error(
      "Refusing to remove worktree outside repo root: /etc/passwd",
    );
  });

  await expect(
    bridge.handleRequest("removeWorktree", {
      path: "/etc/passwd",
      branch: "worktree-feat",
      repoRoot: "/repo",
    }),
  ).rejects.toThrow("Refusing to remove worktree outside repo root");
  expect(removeWorktree).not.toHaveBeenCalled();
});

test("removeWorktree skips path validation and passes hookBased through for hook-based worktrees", async () => {
  const { bridge } = createBridge();

  const result = (await bridge.handleRequest("removeWorktree", {
    path: "/custom/vcs/feat",
    branch: "",
    repoRoot: "/repo",
    hookBased: true,
  })) as { ok: true };

  expect(result.ok).toBe(true);
  // Hook-based worktrees are owned by the WorktreeRemove hook; the git-root
  // containment check does not apply.
  expect(validateWorktreeRemovalPath).not.toHaveBeenCalled();
  expect(removeWorktree).toHaveBeenCalledWith(
    expect.objectContaining({
      path: "/custom/vcs/feat",
      branch: "",
      repoRoot: "/repo",
      hookBased: true,
    }),
  );
});

test("removeWorktree keeps hookBased false/undefined for git-based worktrees", async () => {
  const { bridge } = createBridge();

  const result = (await bridge.handleRequest("removeWorktree", {
    path: "/repo/.wave/worktrees/feat",
    branch: "worktree-feat",
    repoRoot: "/repo",
  })) as { ok: true };

  expect(result.ok).toBe(true);
  expect(validateWorktreeRemovalPath).toHaveBeenCalledWith(
    "/repo/.wave/worktrees/feat",
    "/repo",
  );
  expect(removeWorktree).toHaveBeenCalledWith(
    expect.objectContaining({
      path: "/repo/.wave/worktrees/feat",
      hookBased: undefined,
    }),
  );
});

// ── getCompletion ──────────────────────────────────────────────

test("getCompletion forwards the cursor context to the session's agent", async () => {
  const { bridge } = createBridge();
  const getCompletion = vi
    .fn()
    .mockResolvedValue({ text: "42", model: "fast-model" });
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent({ getCompletion }));
  const init = (await bridge.handleRequest("initialize", {})) as {
    sessionId: string;
  };

  const result = await bridge.handleRequest(
    "getCompletion",
    {
      prefix: "const answer = ",
      suffix: ";",
      language: "typescript",
      filePath: "/repo/src/index.ts",
    },
    init.sessionId,
  );

  expect(result).toEqual({ text: "42", model: "fast-model" });
  expect(getCompletion).toHaveBeenCalledWith({
    prefix: "const answer = ",
    suffix: ";",
    language: "typescript",
    filePath: "/repo/src/index.ts",
    abortSignal: expect.any(AbortSignal),
  });
});

test("getCompletion forwards the host's definition snippets", async () => {
  const { bridge } = createBridge();
  const getCompletion = vi
    .fn()
    .mockResolvedValue({ text: "42", model: "fast-model" });
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent({ getCompletion }));
  const init = (await bridge.handleRequest("initialize", {})) as {
    sessionId: string;
  };
  const snippets = [
    { path: "/repo/src/utils/format.ts", text: "export function format() {}" },
  ];

  await bridge.handleRequest(
    "getCompletion",
    { prefix: "const a = ", suffix: ";", snippets },
    init.sessionId,
  );

  expect(getCompletion).toHaveBeenCalledWith(
    expect.objectContaining({ snippets }),
  );
});

test("getCompletion passes an empty snippet list through unchanged", async () => {
  const { bridge } = createBridge();
  const getCompletion = vi
    .fn()
    .mockResolvedValue({ text: "", model: "fast-model" });
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent({ getCompletion }));
  const init = (await bridge.handleRequest("initialize", {})) as {
    sessionId: string;
  };

  // `[]` means "the host tried and found nothing"; it is not the same as a
  // host that cannot collect at all, which omits the field.
  await bridge.handleRequest(
    "getCompletion",
    { prefix: "", suffix: "", snippets: [] },
    init.sessionId,
  );

  expect(getCompletion).toHaveBeenCalledWith(
    expect.objectContaining({ snippets: [] }),
  );
});

test("getCompletion omits the snippets key when the host has no capability", async () => {
  const { bridge } = createBridge();
  const getCompletion = vi
    .fn()
    .mockResolvedValue({ text: "", model: "fast-model" });
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent({ getCompletion }));
  const init = (await bridge.handleRequest("initialize", {})) as {
    sessionId: string;
  };

  await bridge.handleRequest("getCompletion", {}, init.sessionId);

  const forwarded = getCompletion.mock.calls[0][0] as Record<string, unknown>;
  expect("snippets" in forwarded).toBe(false);
});

test("getCompletion defaults a missing prefix/suffix to an empty string", async () => {
  const { bridge } = createBridge();
  const getCompletion = vi
    .fn()
    .mockResolvedValue({ text: "", model: "fast-model" });
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent({ getCompletion }));
  const init = (await bridge.handleRequest("initialize", {})) as {
    sessionId: string;
  };

  await bridge.handleRequest("getCompletion", {}, init.sessionId);

  expect(getCompletion).toHaveBeenCalledWith({
    prefix: "",
    suffix: "",
    abortSignal: expect.any(AbortSignal),
  });
});

test("getCompletion requires a session", async () => {
  const { bridge } = createBridge();

  await expect(
    bridge.handleRequest("getCompletion", { prefix: "", suffix: "" }),
  ).rejects.toThrow("sessionId is required for this request");
});

test("getCompletion rejects an unknown session", async () => {
  const { bridge } = createBridge();

  await expect(
    bridge.handleRequest("getCompletion", { prefix: "", suffix: "" }, "nope"),
  ).rejects.toThrow("Session not found: nope");
});

test("getCompletion supersedes the session's in-flight request", async () => {
  const { bridge } = createBridge();
  const signals: AbortSignal[] = [];
  let releaseFirst:
    | ((value: { text: string; model: string }) => void)
    | undefined;
  const first = new Promise<{ text: string; model: string }>((resolve) => {
    releaseFirst = resolve;
  });
  const getCompletion = vi
    .fn()
    .mockImplementationOnce((params: { abortSignal: AbortSignal }) => {
      signals.push(params.abortSignal);
      return first;
    })
    .mockImplementationOnce((params: { abortSignal: AbortSignal }) => {
      signals.push(params.abortSignal);
      return Promise.resolve({ text: "second", model: "fast-model" });
    });
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent({ getCompletion }));
  const init = (await bridge.handleRequest("initialize", {})) as {
    sessionId: string;
  };

  const superseded = bridge.handleRequest(
    "getCompletion",
    { prefix: "a", suffix: "b" },
    init.sessionId,
  );
  const winner = bridge.handleRequest(
    "getCompletion",
    { prefix: "a", suffix: "bc" },
    init.sessionId,
  );

  // The keystroke that triggered the second request invalidated the first one:
  // its answer would land at a cursor position that no longer exists.
  expect(signals[0].aborted).toBe(true);
  expect(signals[1].aborted).toBe(false);
  await expect(winner).resolves.toEqual({
    text: "second",
    model: "fast-model",
  });

  releaseFirst?.({ text: "first", model: "fast-model" });
  await expect(superseded).resolves.toEqual({
    text: "first",
    model: "fast-model",
  });
});

test("getCompletion lets concurrent sessions run independently", async () => {
  const { bridge } = createBridge();
  const signals: AbortSignal[] = [];
  const getCompletion = vi
    .fn()
    .mockImplementation((params: { abortSignal: AbortSignal }) => {
      signals.push(params.abortSignal);
      return Promise.resolve({ text: "42", model: "fast-model" });
    });
  vi.mocked(Agent.create)
    .mockResolvedValueOnce(createMockAgent({ sessionId: "s1", getCompletion }))
    .mockResolvedValueOnce(createMockAgent({ sessionId: "s2", getCompletion }));
  const first = (await bridge.handleRequest("initialize", {})) as {
    sessionId: string;
  };
  const second = (await bridge.handleRequest("initialize", {})) as {
    sessionId: string;
  };

  await Promise.all([
    bridge.handleRequest("getCompletion", {}, first.sessionId),
    bridge.handleRequest("getCompletion", {}, second.sessionId),
  ]);

  expect(signals).toHaveLength(2);
  expect(signals[0].aborted).toBe(false);
  expect(signals[1].aborted).toBe(false);
});

test("getCompletion surfaces a model failure to the caller", async () => {
  const { bridge } = createBridge();
  const getCompletion = vi
    .fn()
    .mockRejectedValue(new Error("Failed to get code completion"));
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent({ getCompletion }));
  const init = (await bridge.handleRequest("initialize", {})) as {
    sessionId: string;
  };

  await expect(
    bridge.handleRequest("getCompletion", {}, init.sessionId),
  ).rejects.toThrow("Failed to get code completion");
});

// ── getNextEdit ────────────────────────────────────────────────

const NEXT_EDIT_REGION = { startLine: 3, endLine: 3, text: "  return id;" };
const NEXT_EDIT_EXCERPT = {
  startLine: 1,
  text: "const a = 1;\nfunction f(id) {\n  return id;\n}",
};

test("getNextEdit forwards the trajectory and window to the session's agent", async () => {
  const { bridge } = createBridge();
  const getNextEdit = vi.fn().mockResolvedValue({
    suggestion: { startLine: 3, endLine: 3, text: "  return userId;" },
    model: "fast-model",
  });
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent({ getNextEdit }));
  const init = (await bridge.handleRequest("initialize", {})) as {
    sessionId: string;
  };
  const edits = [{ oldText: "id", newText: "userId" }];

  const result = await bridge.handleRequest(
    "getNextEdit",
    {
      edits,
      region: NEXT_EDIT_REGION,
      excerpt: NEXT_EDIT_EXCERPT,
      language: "typescript",
      filePath: "/repo/src/index.ts",
    },
    init.sessionId,
  );

  expect(result).toEqual({
    suggestion: { startLine: 3, endLine: 3, text: "  return userId;" },
    model: "fast-model",
  });
  expect(getNextEdit).toHaveBeenCalledWith({
    edits,
    region: NEXT_EDIT_REGION,
    excerpt: NEXT_EDIT_EXCERPT,
    language: "typescript",
    filePath: "/repo/src/index.ts",
    abortSignal: expect.any(AbortSignal),
  });
});

test("getNextEdit answers 'no suggestion' when the host sends no window", async () => {
  const { bridge } = createBridge();
  const getNextEdit = vi.fn();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent({ getNextEdit }));
  const init = (await bridge.handleRequest("initialize", {})) as {
    sessionId: string;
  };

  const result = await bridge.handleRequest("getNextEdit", {}, init.sessionId);

  // Nothing to predict into — an empty answer rather than an error, so the
  // editor simply falls back to completion.
  expect(result).toEqual({ suggestion: null, model: "" });
  expect(getNextEdit).not.toHaveBeenCalled();
});

test("getNextEdit defaults a missing trajectory to an empty one", async () => {
  const { bridge } = createBridge();
  const getNextEdit = vi.fn().mockResolvedValue({
    suggestion: null,
    model: "fast-model",
  });
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent({ getNextEdit }));
  const init = (await bridge.handleRequest("initialize", {})) as {
    sessionId: string;
  };

  await bridge.handleRequest(
    "getNextEdit",
    { region: NEXT_EDIT_REGION, excerpt: NEXT_EDIT_EXCERPT },
    init.sessionId,
  );

  expect(getNextEdit).toHaveBeenCalledWith(
    expect.objectContaining({ edits: [] }),
  );
});

test("getNextEdit and getCompletion never hold an in-flight request at once", async () => {
  const { bridge } = createBridge();
  const signals: { kind: string; signal: AbortSignal }[] = [];
  const getCompletion = vi
    .fn()
    .mockImplementation((params: { abortSignal: AbortSignal }) => {
      signals.push({ kind: "completion", signal: params.abortSignal });
      return new Promise(() => {});
    });
  const getNextEdit = vi
    .fn()
    .mockImplementation((params: { abortSignal: AbortSignal }) => {
      signals.push({ kind: "nextEdit", signal: params.abortSignal });
      return Promise.resolve({ suggestion: null, model: "fast-model" });
    });
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({ getCompletion, getNextEdit }),
  );
  const init = (await bridge.handleRequest("initialize", {})) as {
    sessionId: string;
  };

  void bridge.handleRequest(
    "getCompletion",
    { prefix: "a", suffix: "b" },
    init.sessionId,
  );
  await bridge.handleRequest(
    "getNextEdit",
    { region: NEXT_EDIT_REGION, excerpt: NEXT_EDIT_EXCERPT },
    init.sessionId,
  );

  // Spec ui/next-edit-suggestion.md 边界情况: both rewrite the same buffer, so
  // the later request cancels the earlier one instead of running beside it.
  expect(signals.map((entry) => entry.kind)).toEqual([
    "completion",
    "nextEdit",
  ]);
  expect(signals[0].signal.aborted).toBe(true);
  expect(signals[1].signal.aborted).toBe(false);
});

test("getNextEdit requires a session", async () => {
  const { bridge } = createBridge();

  await expect(bridge.handleRequest("getNextEdit", {})).rejects.toThrow(
    "sessionId is required for this request",
  );
});

// ── reportCompletionOutcome ────────────────────────────────────

test("reportCompletionOutcome forwards the outcome to the session's agent", async () => {
  const { bridge } = createBridge();
  const reportCompletionOutcome = vi.fn();
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({ reportCompletionOutcome }),
  );
  const init = (await bridge.handleRequest("initialize", {})) as {
    sessionId: string;
  };

  const result = await bridge.handleRequest(
    "reportCompletionOutcome",
    { outcome: "accepted" },
    init.sessionId,
  );

  expect(result).toEqual({ ok: true });
  expect(reportCompletionOutcome).toHaveBeenCalledWith("accepted");
});

test("reportCompletionOutcome requires a session", async () => {
  const { bridge } = createBridge();

  await expect(
    bridge.handleRequest("reportCompletionOutcome", { outcome: "displayed" }),
  ).rejects.toThrow(/sessionId is required/);
});

test("reportCompletionOutcome rejects an outcome outside the enum", async () => {
  const { bridge } = createBridge();
  const reportCompletionOutcome = vi.fn();
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({ reportCompletionOutcome }),
  );
  const init = (await bridge.handleRequest("initialize", {})) as {
    sessionId: string;
  };

  await expect(
    bridge.handleRequest(
      "reportCompletionOutcome",
      { outcome: "clicked" },
      init.sessionId,
    ),
  ).rejects.toThrow(/outcome/);
  expect(reportCompletionOutcome).not.toHaveBeenCalled();
});

// ── reportNextEditOutcome ──────────────────────────────────────

test("reportNextEditOutcome forwards the outcome to the session's agent", async () => {
  const { bridge } = createBridge();
  const reportNextEditOutcome = vi.fn();
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({ reportNextEditOutcome }),
  );
  const init = (await bridge.handleRequest("initialize", {})) as {
    sessionId: string;
  };

  const result = await bridge.handleRequest(
    "reportNextEditOutcome",
    { outcome: "displayed" },
    init.sessionId,
  );

  expect(result).toEqual({ ok: true });
  expect(reportNextEditOutcome).toHaveBeenCalledWith("displayed");
});

test("reportNextEditOutcome requires a session", async () => {
  const { bridge } = createBridge();

  await expect(
    bridge.handleRequest("reportNextEditOutcome", { outcome: "accepted" }),
  ).rejects.toThrow(/sessionId is required/);
});

test("reportNextEditOutcome rejects an outcome outside the enum", async () => {
  const { bridge } = createBridge();
  const reportNextEditOutcome = vi.fn();
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({ reportNextEditOutcome }),
  );
  const init = (await bridge.handleRequest("initialize", {})) as {
    sessionId: string;
  };

  await expect(
    bridge.handleRequest(
      "reportNextEditOutcome",
      { outcome: "clicked" },
      init.sessionId,
    ),
  ).rejects.toThrow(/outcome/);
  expect(reportNextEditOutcome).not.toHaveBeenCalled();
});

// ── 工具图片的字节不下发 UI（specs/ui/stdio-transport.md）───────

test("onToolBlockUpdated keeps tool image bytes off the wire", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", {});
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0]
    .callbacks as AgentCallbacks;

  callbacks.onToolBlockUpdated!({
    messageId: "msg-1",
    id: "tool-1",
    name: "Read",
    stage: "end",
    result: "Image file processed: a.png",
    shortResult: "Image processed (image/png)",
    success: true,
    images: [{ data: "aGVsbG8=", mediaType: "image/png" }],
  });

  const frame = notifications.find((n) => n.method === "toolBlockUpdated");
  expect(frame?.params).not.toHaveProperty("images");
  expect(frame?.params).toMatchObject({
    id: "tool-1",
    shortResult: "Image processed (image/png)",
    result: "Image file processed: a.png",
  });
});

test("getMessages keeps tool image bytes off the wire", async () => {
  const { bridge } = createBridge();
  const toolMessage = {
    id: "msg-1",
    role: "assistant",
    blocks: [
      { type: "text", content: "look" },
      {
        type: "tool",
        id: "tool-1",
        name: "Read",
        stage: "end",
        shortResult: "Image processed (image/png)",
        images: [{ data: "aGVsbG8=", mediaType: "image/png" }],
      },
    ],
  } as unknown as Message;
  const mockAgent = createMockAgent({ messages: [toolMessage] });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);

  const init = (await bridge.handleRequest("initialize", {})) as {
    sessionId: string;
  };
  const r = (await bridge.handleRequest("getMessages", {}, init.sessionId)) as {
    messages: Message[];
  };

  const block = r.messages[0].blocks[1];
  expect(block).not.toHaveProperty("images");
  // The authoritative copy stays with the agent: the next request still has to
  // send those bytes to the model.
  const kept = mockAgent.messages[0].blocks[1];
  expect((kept as { images?: unknown[] }).images).toHaveLength(1);
});

// ── Memory files: user / project / personal tiers (settings UI) ──

/** A throwaway workdir for the memory-file RPCs — same unique /tmp path style
 *  the transcript fixtures above use (no `mkdtemp`), removed by the test. */
function memoryWorkdir(): string {
  // The artifacts cases point `tmpdir` at the remote host's /remote/tmp and
  // `clearAllMocks` does not restore `mockReturnValue`, so pin it back to the
  // writable default before deriving the path.
  vi.mocked(tmpdir).mockReturnValue("/tmp");
  return join(
    tmpdir(),
    `wave-agentbridge-memory-${process.pid}-${Math.random().toString(36).slice(2)}`,
  );
}

/** The hash the bridge is contracted to answer for a piece of editor text:
 *  sha256, first 16 hex chars. Derived here independently of the bridge so the
 *  formula itself is pinned, not just "two hashes differ". */
function memoryHash(content: string): string {
  return createHash("sha256")
    .update(content, "utf8")
    .digest("hex")
    .slice(0, 16);
}

/** A throwaway `~` (the user tier really reads and writes under it). */
function fakeUserHome(): string {
  return join(
    tmpdir(),
    `wave-agentbridge-home-${process.pid}-${Math.random().toString(36).slice(2)}`,
  );
}

test("getAgentsContent reads each tier off its own file and reports exists, readable and hash", async () => {
  // 三档各自的文件；回包必须带上编辑器要的三项状态（内容 hash / 是否存在 /
  // 本次读取是否成功），以及档位与实际读到的路径。
  const workdir = memoryWorkdir();
  const home = fakeUserHome();
  vi.mocked(homedir).mockReturnValue(home);
  await mkdir(join(home, ".wave"), { recursive: true });
  await mkdir(workdir, { recursive: true });
  try {
    await writeFile(join(home, ".wave", "AGENTS.md"), "user tier", "utf-8");
    await writeFile(join(workdir, "AGENTS.md"), "project tier", "utf-8");
    await writeFile(join(workdir, "AGENTS.local.md"), "personal tier", "utf-8");
    const { bridge } = createBridge();

    // 无会话：三档都直读文件（桌面端在建会话前就打开了设置页）。
    const user = await bridge.handleRequest("getAgentsContent", {
      scope: "user",
      workdir,
    });
    const project = await bridge.handleRequest("getAgentsContent", {
      scope: "project",
      workdir,
    });
    // 个人档复用同一对 RPC，只靠 scope 分流（没有独立的 local 方法）。
    const local = await bridge.handleRequest("getAgentsContent", {
      scope: "local",
      workdir,
    });

    expect(user).toEqual({
      scope: "user",
      content: "user tier",
      path: join(home, ".wave", "AGENTS.md"),
      exists: true,
      readable: true,
      hash: memoryHash("user tier"),
    });
    expect(project).toEqual({
      scope: "project",
      content: "project tier",
      path: join(workdir, "AGENTS.md"),
      exists: true,
      readable: true,
      hash: memoryHash("project tier"),
    });
    expect(local).toEqual({
      scope: "local",
      content: "personal tier",
      path: join(workdir, "AGENTS.local.md"),
      exists: true,
      readable: true,
      hash: memoryHash("personal tier"),
    });
  } finally {
    await rm(workdir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test("the read hash tracks exactly the text handed to the editor", async () => {
  const workdir = memoryWorkdir();
  await mkdir(workdir, { recursive: true });
  try {
    const { bridge } = createBridge();
    const filePath = join(workdir, "AGENTS.md");
    await writeFile(filePath, "team", "utf-8");

    const first = (await bridge.handleRequest("getAgentsContent", {
      scope: "project",
      workdir,
    })) as { hash: string | null };
    // 同一份内容再读一次：hash 必须一样（保存时才对得上）。
    const second = (await bridge.handleRequest("getAgentsContent", {
      scope: "project",
      workdir,
    })) as { hash: string | null };
    expect(first.hash).toBe(memoryHash("team"));
    expect(second.hash).toBe(first.hash);

    // 改一个字符就变（过期的 hash 必须能识别出来）。
    await writeFile(filePath, "tean", "utf-8");
    const changed = (await bridge.handleRequest("getAgentsContent", {
      scope: "project",
      workdir,
    })) as { hash: string | null };
    expect(changed.hash).toBe(memoryHash("tean"));
    expect(changed.hash).not.toBe(first.hash);
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("a memory tier that cannot be read is reported as unreadable, not as an empty file", async () => {
  // 目录顶在文件位上：open() 报 EISDIR，形状与 EACCES 一致，又不用 chmod
  // （Windows 不支持、root 下也无效）。
  const workdir = memoryWorkdir();
  await mkdir(join(workdir, "AGENTS.local.md"), { recursive: true });
  try {
    const { bridge } = createBridge();
    const result = (await bridge.handleRequest("getAgentsContent", {
      scope: "local",
      workdir,
    })) as {
      content: string;
      hash: string | null;
      exists: boolean;
      readable: boolean;
      error?: string;
    };

    // 「读失败」不得被表达成「文件为空」——否则一次保存就把磁盘上的文件清空。
    expect(result).toMatchObject({
      scope: "local",
      content: "",
      path: join(workdir, "AGENTS.local.md"),
      exists: true,
      readable: false,
      hash: null,
    });
    expect(result.error).toMatch(/EISDIR|EACCES|EPERM/);
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("the memory tiers anchor to the session start, not to a drifted currentWorkdir", async () => {
  // 会话里 `cd` 到子目录后打开设置页：项目级配置仍属于会话起点那个仓库，
  // 否则编辑器会读到（并写回）另一个项目的 AGENTS.md。
  const { bridge } = createBridge();
  const mockAgent = createMockAgent({ currentWorkdir: "/drifted/subdir" });
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);
  const init = (await bridge.handleRequest("initialize", {
    workdir: REPO_ROOT,
  })) as {
    sessionId: string;
  };

  const project = (await bridge.handleRequest(
    "getAgentsContent",
    { scope: "project" },
    init.sessionId,
  )) as { path: string };
  const local = (await bridge.handleRequest(
    "getAgentsContent",
    { scope: "local" },
    init.sessionId,
  )) as { path: string };
  expect(project.path).toBe(join("/test/workdir", "AGENTS.md"));
  expect(local.path).toBe(join("/test/workdir", "AGENTS.local.md"));
  await bridge.handleRequest(
    "setAgentsContent",
    { scope: "project", content: "p" },
    init.sessionId,
  );
  await bridge.handleRequest(
    "setAgentsContent",
    { scope: "local", content: "me" },
    init.sessionId,
  );

  expect(mockAgent.writeProjectMemoryContent).toHaveBeenCalledWith(
    "/test/workdir",
    "p",
  );
  expect(mockAgent.writeLocalMemoryContent).toHaveBeenCalledWith(
    "/test/workdir",
    "me",
  );
});

test("getAgentsContent hands the editor the file as written, with @include left unexpanded", async () => {
  // 编辑器必须看到**原文**：如果这里返回展开后的正文，用户点一次保存就会把被
  // 引用文件的内容物理写进 AGENTS.md（数据损坏）。桥直读磁盘，所以这条是结构
  // 性的，但它是那个 bug 唯一的防线，钉住它。
  const workdir = memoryWorkdir();
  const source = "# Project\n\nread @./docs/x.md";
  try {
    await mkdir(join(workdir, "docs"), { recursive: true });
    await writeFile(join(workdir, "AGENTS.md"), source, "utf-8");
    await writeFile(join(workdir, "docs", "x.md"), "REFERENCED BODY", "utf-8");
    const { bridge } = createBridge();

    const project = (await bridge.handleRequest("getAgentsContent", {
      scope: "project",
      workdir,
    })) as { content: string; hash: string };

    expect(project.content).toBe(source);
    expect(project.content).not.toContain("REFERENCED BODY");
    // hash 也必须算在原文上，否则「原样保存」会被自己判成外部改动。
    expect(project.hash).toBe(memoryHash(source));
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("getAgentsContent reads the personal tier from the workdir, preferring AGENTS.local.md over CLAUDE.local.md", async () => {
  const workdir = memoryWorkdir();
  await mkdir(workdir, { recursive: true });
  try {
    const { bridge } = createBridge();

    // Legacy-only checkout: CLAUDE.local.md still answers (spec 场景 2 的回退)。
    await writeFile(
      join(workdir, "CLAUDE.local.md"),
      "legacy personal",
      "utf-8",
    );
    const fallback = (await bridge.handleRequest("getAgentsContent", {
      scope: "local",
      workdir,
    })) as { content: string; path?: string };
    expect(fallback).toEqual({
      scope: "local",
      content: "legacy personal",
      path: join(workdir, "CLAUDE.local.md"),
      exists: true,
      readable: true,
      hash: memoryHash("legacy personal"),
    });

    // AGENTS.local.md 一出现就压过它（与项目档 AGENTS.md → CLAUDE.md 同规则）。
    await writeFile(join(workdir, "AGENTS.local.md"), "personal", "utf-8");
    const preferred = (await bridge.handleRequest("getAgentsContent", {
      scope: "local",
      workdir,
    })) as { content: string; path?: string };
    expect(preferred).toEqual({
      scope: "local",
      content: "personal",
      path: join(workdir, "AGENTS.local.md"),
      exists: true,
      readable: true,
      hash: memoryHash("personal"),
    });
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("getAgentsContent reads the project tier from the workdir, preferring AGENTS.md over CLAUDE.md when no session is bound", async () => {
  // 无会话兜底（桌面端刚打开就开设置页）：与个人档同形的双文件名循环，
  // 老仓库只有 CLAUDE.md 时不能显示成空编辑器。
  const workdir = memoryWorkdir();
  await mkdir(workdir, { recursive: true });
  try {
    const { bridge } = createBridge();

    // 两档都不存在：空内容 + 规范路径（读不得建文件）。exists 为 false、hash 为
    // null —— 「还没有可编辑的版本」，与「存在但为空」区分开。
    const missing = (await bridge.handleRequest("getAgentsContent", {
      scope: "project",
      workdir,
    })) as { content: string; path?: string };
    expect(missing).toEqual({
      scope: "project",
      content: "",
      path: join(workdir, "AGENTS.md"),
      exists: false,
      readable: true,
      hash: null,
    });
    await expect(stat(join(workdir, "AGENTS.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    // 只有 legacy 文件：仍要读到。
    await writeFile(join(workdir, "CLAUDE.md"), "legacy team", "utf-8");
    const fallback = (await bridge.handleRequest("getAgentsContent", {
      scope: "project",
      workdir,
    })) as { content: string; path?: string };
    expect(fallback).toEqual({
      scope: "project",
      content: "legacy team",
      path: join(workdir, "CLAUDE.md"),
      exists: true,
      readable: true,
      hash: memoryHash("legacy team"),
    });

    // AGENTS.md 一出现就压过它（与 SDK 侧 readProjectMemorySource 同优先级）。
    await writeFile(join(workdir, "AGENTS.md"), "team", "utf-8");
    const preferred = (await bridge.handleRequest("getAgentsContent", {
      scope: "project",
      workdir,
    })) as { content: string; path?: string };
    expect(preferred).toEqual({
      scope: "project",
      content: "team",
      path: join(workdir, "AGENTS.md"),
      exists: true,
      readable: true,
      hash: memoryHash("team"),
    });
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("getAgentsContent shows an empty personal tier without creating the file", async () => {
  // 桌面端 / VS Code 在建会话之前就打开了设置页：没有会话可问，直读文件。
  const { bridge } = createBridge();
  const workdir = memoryWorkdir();
  try {
    const result = (await bridge.handleRequest("getAgentsContent", {
      scope: "local",
      workdir,
    })) as { content: string; path?: string };

    // 两档都不存在时显示空内容，并且仍报出规范路径（编辑器绑定的是它）。
    expect(result).toEqual({
      scope: "local",
      content: "",
      path: join(workdir, "AGENTS.local.md"),
      exists: false,
      readable: true,
      hash: null,
    });
    // 读不得顺手建文件：打开设置页不该在仓库里留下未跟踪文件。
    await expect(stat(join(workdir, "AGENTS.local.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(stat(join(workdir, "CLAUDE.local.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("setAgentsContent dispatches user, project and personal scopes to their own agent methods", async () => {
  const { bridge } = createBridge();
  const mockAgent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(mockAgent);
  const init = (await bridge.handleRequest("initialize", {
    workdir: REPO_ROOT,
  })) as {
    sessionId: string;
  };

  await bridge.handleRequest(
    "setAgentsContent",
    { scope: "user", content: "u" },
    init.sessionId,
  );
  await bridge.handleRequest(
    "setAgentsContent",
    { scope: "project", content: "p" },
    init.sessionId,
  );
  await bridge.handleRequest(
    "setAgentsContent",
    { scope: "local", content: "me", workdir: REPO_ROOT },
    init.sessionId,
  );

  expect(mockAgent.writeUserMemoryContent).toHaveBeenCalledWith("u");
  expect(mockAgent.writeProjectMemoryContent).toHaveBeenCalledWith(
    "/test/workdir",
    "p",
  );
  // 个人档带 workdir 时按它落盘，不能借用项目档的方法。
  expect(mockAgent.writeLocalMemoryContent).toHaveBeenCalledWith(
    REPO_ROOT,
    "me",
  );
  expect(mockAgent.writeProjectMemoryContent).toHaveBeenCalledTimes(1);
});

test("setAgentsContent writes the personal tier to AGENTS.local.md, never to the shared AGENTS.md", async () => {
  // 父目录不存在 → 顺带验证父目录按需创建。
  const base = memoryWorkdir();
  const workdir = join(base, "personal", "project");
  try {
    const { bridge } = createBridge();

    const saved = await bridge.handleRequest("setAgentsContent", {
      scope: "local",
      workdir,
      content: "my personal notes",
    });
    // 回包带上档位与实际落盘路径（宿主据此复位编辑器的绑定）。
    expect(saved).toEqual({
      ok: true,
      scope: "local",
      path: join(workdir, "AGENTS.local.md"),
    });
    expect(await readFile(join(workdir, "AGENTS.local.md"), "utf-8")).toBe(
      "my personal notes",
    );
    // 个人档绝不写团队共用的 AGENTS.md，也不写回退文件名。
    await expect(stat(join(workdir, "AGENTS.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(stat(join(workdir, "CLAUDE.local.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    // 同一个 workdir 的项目档仍是 AGENTS.md —— 两档不互相顶替。
    await bridge.handleRequest("setAgentsContent", {
      scope: "project",
      workdir,
      content: "team notes",
    });
    expect(await readFile(join(workdir, "AGENTS.md"), "utf-8")).toBe(
      "team notes",
    );
    expect(await readFile(join(workdir, "AGENTS.local.md"), "utf-8")).toBe(
      "my personal notes",
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("the personal tier requires a workdir just like the project tier", async () => {
  const { bridge } = createBridge();

  // 无会话、入参也没带 workdir：没有可解析的目录，只能报错（文案沿用英文风格）。
  await expect(
    bridge.handleRequest("getAgentsContent", { scope: "local" }),
  ).rejects.toMatchObject({
    code: INVALID_PARAMS,
    message: "Local-scope AGENTS.local.md requires a workdir",
  });
  await expect(
    bridge.handleRequest("setAgentsContent", { scope: "local", content: "x" }),
  ).rejects.toMatchObject({
    code: INVALID_PARAMS,
    message: "Local-scope AGENTS.local.md requires a workdir",
  });
  // 项目档那条文案保持不变：新增档位不改既有报错。
  await expect(
    bridge.handleRequest("getAgentsContent", { scope: "project" }),
  ).rejects.toMatchObject({
    code: INVALID_PARAMS,
    message: "Project-scope AGENTS.md requires a workdir",
  });
});

// ── Memory files: 保存的并发校验（expectedHash） ──

test("setAgentsContent saves when expectedHash still matches the disk", async () => {
  const workdir = memoryWorkdir();
  await mkdir(workdir, { recursive: true });
  try {
    const { bridge } = createBridge();
    await writeFile(join(workdir, "AGENTS.local.md"), "as opened", "utf-8");
    const loaded = (await bridge.handleRequest("getAgentsContent", {
      scope: "local",
      workdir,
    })) as { hash: string | null };
    expect(loaded.hash).toBe(memoryHash("as opened"));

    const saved = await bridge.handleRequest("setAgentsContent", {
      scope: "local",
      workdir,
      content: "edited",
      expectedHash: loaded.hash,
    });
    expect(saved).toEqual({
      ok: true,
      scope: "local",
      path: join(workdir, "AGENTS.local.md"),
    });
    expect(await readFile(join(workdir, "AGENTS.local.md"), "utf-8")).toBe(
      "edited",
    );
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("setAgentsContent refuses a stale expectedHash and never touches the disk file", async () => {
  // 编辑器打开期间文件被外部改过：保存必须被拒绝，磁盘保持外部那一版。
  const workdir = memoryWorkdir();
  await mkdir(workdir, { recursive: true });
  try {
    const { bridge } = createBridge();
    const filePath = join(workdir, "AGENTS.local.md");
    await writeFile(filePath, "as opened", "utf-8");
    const loaded = (await bridge.handleRequest("getAgentsContent", {
      scope: "local",
      workdir,
    })) as { hash: string | null };

    await writeFile(filePath, "edited elsewhere", "utf-8");

    const saved = (await bridge.handleRequest("setAgentsContent", {
      scope: "local",
      workdir,
      content: "my edit",
      expectedHash: loaded.hash,
    })) as { ok: boolean; conflict?: boolean; error?: string };
    expect(saved.ok).toBe(false);
    expect(saved.conflict).toBe(true);
    expect(saved.error).toContain("AGENTS.local.md");
    expect(saved.error).toContain("modified on disk");
    // 最要紧的一条：没写盘。
    expect(await readFile(filePath, "utf-8")).toBe("edited elsewhere");
    await expect(stat(join(workdir, "AGENTS.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("a save whose current state cannot be read fails without claiming a conflict", async () => {
  // 「读不了 ⇒ 无法校验」与「文件被外部改过」是两件事：报后者会让用户去找谁
  // 改了文件，而真实原因是根本读不到。所以它不是 conflict。
  const workdir = memoryWorkdir();
  const filePath = join(workdir, "AGENTS.local.md");
  try {
    await mkdir(workdir, { recursive: true });
    const { bridge } = createBridge();
    await writeFile(filePath, "as opened", "utf-8");
    const loaded = (await bridge.handleRequest("getAgentsContent", {
      scope: "local",
      workdir,
    })) as { hash: string | null };

    // 编辑器打开期间文件被换成了同名目录：保存前的复读会 EISDIR（存在但读不了）。
    await rm(filePath);
    await mkdir(filePath);

    const saved = (await bridge.handleRequest("setAgentsContent", {
      scope: "local",
      workdir,
      content: "my edit",
      expectedHash: loaded.hash,
    })) as { ok: boolean; conflict?: boolean; error?: string };
    expect(saved.ok).toBe(false);
    expect(saved.conflict).toBeUndefined();
    expect(saved.error).toContain("could not be read");
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("a save that claims the file did not exist is refused once it does", async () => {
  // 编辑器打开时这一档是空的（hash 为 null = 「当时文件不存在」）；
  // 期间别人建了这个文件，保存就不能把它盖掉。
  const workdir = memoryWorkdir();
  await mkdir(workdir, { recursive: true });
  try {
    const { bridge } = createBridge();
    const loaded = (await bridge.handleRequest("getAgentsContent", {
      scope: "local",
      workdir,
    })) as { hash: string | null; exists: boolean };
    expect(loaded.exists).toBe(false);
    expect(loaded.hash).toBeNull();

    const filePath = join(workdir, "AGENTS.local.md");
    await writeFile(filePath, "created elsewhere", "utf-8");

    const saved = (await bridge.handleRequest("setAgentsContent", {
      scope: "local",
      workdir,
      content: "my edit",
      expectedHash: null,
    })) as { ok: boolean; conflict?: boolean; error?: string };
    expect(saved.ok).toBe(false);
    expect(saved.conflict).toBe(true);
    expect(saved.error).toContain("created on disk");
    expect(await readFile(filePath, "utf-8")).toBe("created elsewhere");
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("a save is refused once the file it was editing disappeared", async () => {
  const workdir = memoryWorkdir();
  await mkdir(workdir, { recursive: true });
  try {
    const { bridge } = createBridge();
    const filePath = join(workdir, "AGENTS.md");
    await writeFile(filePath, "as opened", "utf-8");
    const loaded = (await bridge.handleRequest("getAgentsContent", {
      scope: "project",
      workdir,
    })) as { hash: string | null };

    await rm(filePath);

    const saved = (await bridge.handleRequest("setAgentsContent", {
      scope: "project",
      workdir,
      content: "my edit",
      expectedHash: loaded.hash,
    })) as { ok: boolean; conflict?: boolean; error?: string };
    expect(saved.ok).toBe(false);
    expect(saved.conflict).toBe(true);
    expect(saved.error).toContain("removed on disk");
    // 冲突就是「什么都没发生」：文件不会被这次保存重新造出来。
    await expect(stat(filePath)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("a save without expectedHash keeps the old unguarded behaviour", async () => {
  // 未升级的宿主不传 hash：不做并发校验，保存照旧成功（spec 场景 13）。
  const workdir = memoryWorkdir();
  await mkdir(workdir, { recursive: true });
  try {
    const { bridge } = createBridge();
    const filePath = join(workdir, "AGENTS.md");
    await writeFile(filePath, "older content", "utf-8");

    const saved = await bridge.handleRequest("setAgentsContent", {
      scope: "project",
      workdir,
      content: "new content",
    });
    expect(saved).toEqual({
      ok: true,
      scope: "project",
      path: filePath,
    });
    expect(await readFile(filePath, "utf-8")).toBe("new content");
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("a save that followed a legacy-file read is accepted and lands in the canonical file", async () => {
  // 读走的是 CLAUDE.local.md（AGENTS.local.md 不存在），校验必须比同一份文件，
  // 否则刚从 legacy 文件读来的编辑器一保存就被当成「被外部改过」。
  const workdir = memoryWorkdir();
  await mkdir(workdir, { recursive: true });
  try {
    const { bridge } = createBridge();
    await writeFile(join(workdir, "CLAUDE.local.md"), "legacy", "utf-8");
    const loaded = (await bridge.handleRequest("getAgentsContent", {
      scope: "local",
      workdir,
    })) as { hash: string | null; path: string };
    expect(loaded.path).toBe(join(workdir, "CLAUDE.local.md"));

    const saved = await bridge.handleRequest("setAgentsContent", {
      scope: "local",
      workdir,
      content: "legacy curated",
      expectedHash: loaded.hash,
    });
    expect(saved).toEqual({
      ok: true,
      scope: "local",
      path: join(workdir, "AGENTS.local.md"),
    });
    expect(await readFile(join(workdir, "AGENTS.local.md"), "utf-8")).toBe(
      "legacy curated",
    );
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test("the user tier is guarded by the same expectedHash check", async () => {
  const home = fakeUserHome();
  vi.mocked(homedir).mockReturnValue(home);
  try {
    const filePath = join(home, ".wave", "AGENTS.md");
    await mkdir(join(home, ".wave"), { recursive: true });
    await writeFile(filePath, "user memory", "utf-8");
    const { bridge } = createBridge();

    const stale = (await bridge.handleRequest("getAgentsContent", {
      scope: "user",
    })) as { hash: string | null };
    // 外部改动（如代理自己写了一条记忆）之后，编辑器的 hash 已过期。
    await writeFile(filePath, "user memory + one more", "utf-8");
    const refused = (await bridge.handleRequest("setAgentsContent", {
      scope: "user",
      content: "my edit",
      expectedHash: stale.hash,
    })) as { ok: boolean; conflict?: boolean };
    expect(refused.ok).toBe(false);
    expect(refused.conflict).toBe(true);
    expect(await readFile(filePath, "utf-8")).toBe("user memory + one more");

    // 重新加载后（拿到新 hash）同一个保存请求通过。
    const fresh = (await bridge.handleRequest("getAgentsContent", {
      scope: "user",
    })) as { hash: string | null };
    const saved = await bridge.handleRequest("setAgentsContent", {
      scope: "user",
      content: "my edit",
      expectedHash: fresh.hash,
    });
    expect(saved).toEqual({ ok: true, scope: "user", path: filePath });
    expect(await readFile(filePath, "utf-8")).toBe("my edit");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

// ── 谁在看（spec core/session-consumers.md）───────────────────────

test("a page that asked about a session becomes its viewer", async () => {
  const { bridge } = createBridge();
  const setAttachedConsumers = vi.fn();
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({ sessionId: "live-1", setAttachedConsumers }),
  );
  await bridge.handleRequest("initialize", { workdir: REPO_ROOT });

  bridge.onPageAttached("live-1");
  expect(setAttachedConsumers).toHaveBeenCalledWith(["remote-page"]);

  // A page racing a session that has already been destroyed is nothing to
  // record — and must not throw into the frame loop.
  expect(() => bridge.onPageAttached("gone")).not.toThrow();
});

test("a lost link clears the viewer on every session", async () => {
  const { bridge } = createBridge();
  const first = vi.fn();
  const second = vi.fn();
  vi.mocked(Agent.create)
    .mockResolvedValueOnce(
      createMockAgent({ sessionId: "live-1", setAttachedConsumers: first }),
    )
    .mockResolvedValueOnce(
      createMockAgent({ sessionId: "live-2", setAttachedConsumers: second }),
    );
  await bridge.handleRequest("initialize", { workdir: REPO_ROOT });
  await bridge.handleRequest("initialize", {
    workdir: REPO_ROOT,
    restoreSessionId: "live-2",
  });

  bridge.onPageDetached();

  // Both, because the relay's frames carry no page identity: with the link down
  // no session can be watching through it any more.
  expect(first).toHaveBeenCalledWith([]);
  expect(second).toHaveBeenCalledWith([]);
});
