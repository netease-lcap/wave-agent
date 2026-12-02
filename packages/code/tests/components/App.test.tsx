import React from "react";
import { render } from "../helpers/inkHarness.js";
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type MockInstance,
} from "vitest";
import { App } from "../../src/components/App.js";
import { stripAnsiColors } from "wave-agent-sdk";
import { assessWorktreeSessionChanges } from "../../src/utils/worktree.js";

vi.mock("wave-agent-sdk", async () => {
  const actual = await vi.importActual("wave-agent-sdk");
  return {
    ...actual,
    Agent: {
      create: vi.fn().mockResolvedValue({
        destroy: vi.fn(),
        abortMessage: vi.fn(),
        sessionId: "test-session-id",
        messages: [],
        // 整条展示流现在由 SDK 读转录给出（缓存只剩一页）。
        isLoading: false,
        isCommandRunning: false,
        isCompacting: false,
        currentWorkdir: process.cwd(),
        getPermissionMode: vi.fn().mockReturnValue("default"),
        getModelConfig: vi.fn().mockReturnValue({ model: "test-model" }),
        getConfiguredModels: vi.fn().mockReturnValue(["test-model"]),
        getMcpServers: vi.fn().mockReturnValue([]),
        getSlashCommands: vi.fn().mockReturnValue([]),
        getHooksByScope: vi.fn().mockReturnValue(Promise.resolve({})),
        getContextWindow: vi.fn(() => 128000),
        setWorktreeSession: vi.fn(),
        // 插件 MODS 的终端 surface（spec `ecosystem/plugin-mods.md`「终端形态」）：
        // 没有插件在画时是「没有面板 / 没有带」。
        renderModPanel: vi.fn().mockResolvedValue({
          modId: "",
          paneId: "",
          revision: 0,
          tree: null,
        }),
        renderModBand: vi.fn().mockResolvedValue([]),
        handleModPanelEvent: vi.fn(),
        // 这一端摊开的是哪个面板、键盘在哪个（`$.ui.panes()` 的后两项）。
        setModPaneView: vi.fn(),
      }),
    },
  };
});

// The criterion itself runs real git in
// tests/utils/worktreeSessionChanges.integration.test.ts; here only its answer
// matters, so what the component does with that answer can be asserted alone.
vi.mock("../../src/utils/worktree.js", () => ({
  removeWorktree: vi.fn(),
  assessWorktreeSessionChanges: vi.fn(),
}));

describe("App Component", () => {
  let processOnSpy: MockInstance<typeof process.on>;
  let processOffSpy: MockInstance<typeof process.off>;

  beforeEach(() => {
    vi.clearAllMocks();
    processOnSpy = vi.spyOn(process, "on").mockImplementation(() => process);
    processOffSpy = vi.spyOn(process, "off").mockImplementation(() => process);
  });

  afterEach(() => {
    processOnSpy.mockRestore();
    processOffSpy.mockRestore();
  });

  it("should render the main interface with file count", async () => {
    const { lastFrame } = render(<App onExit={vi.fn()} />);

    // Wait for the component to initialize and render
    await vi.waitFor(() => {
      expect(stripAnsiColors(lastFrame() || "")).toContain("WAVE");
    });
  });

  it("should handle SIGINT and exit directly if no changes in worktree", async () => {
    const onExit = vi.fn();
    const worktreeSession = {
      name: "test-feat",
      path: "/repo/test-feat",
      branch: "worktree-test-feat",
      repoRoot: "/repo",
      hasUncommittedChanges: false,
      hasNewCommits: false,
      isNew: false,
    };

    vi.mocked(assessWorktreeSessionChanges).mockResolvedValue({
      hasUncommittedChanges: false,
      hasNewCommits: false,
    });

    render(<App onExit={onExit} worktreeSession={worktreeSession} />);

    // Simulate SIGINT. ChatWithExitPrompt registers its handler in a useEffect,
    // and signal-exit (loaded by Ink on construction) registers its own internal
    // listener first — so the component handler is always the LAST SIGINT
    // registration. Wait for it instead of racing the effect, and pick the last
    // one to avoid invoking signal-exit's internal no-op listener (which would
    // leave the state mocks uncalled and produce an empty frame on CI).
    const handleSignal = await vi.waitFor(() => {
      const sigintCalls = processOnSpy.mock.calls.filter(
        (call) => call[0] === "SIGINT",
      );
      const handler = sigintCalls[sigintCalls.length - 1]?.[1];
      expect(handler).toBeDefined();
      return handler as () => Promise<void>;
    });
    await handleSignal();

    expect(assessWorktreeSessionChanges).toHaveBeenCalledWith(worktreeSession);
    expect(onExit).toHaveBeenCalledWith(true);
  });

  it("should show exit prompt on SIGINT if there are changes in worktree", async () => {
    const onExit = vi.fn();
    const worktreeSession = {
      name: "test-feat",
      path: "/repo/test-feat",
      branch: "worktree-test-feat",
      repoRoot: "/repo",
      hasUncommittedChanges: false,
      hasNewCommits: false,
      isNew: false,
    };

    vi.mocked(assessWorktreeSessionChanges).mockResolvedValue({
      hasUncommittedChanges: true,
      hasNewCommits: false,
    });

    const { lastFrame } = render(
      <App onExit={onExit} worktreeSession={worktreeSession} />,
    );

    // Simulate SIGINT. Same handler lookup as the previous test: the component's
    // handler is the LAST SIGINT registration (signal-exit registers first).
    const handleSignal = await vi.waitFor(() => {
      const sigintCalls = processOnSpy.mock.calls.filter(
        (call) => call[0] === "SIGINT",
      );
      const handler = sigintCalls[sigintCalls.length - 1]?.[1];
      expect(handler).toBeDefined();
      return handler as () => Promise<void>;
    });
    await handleSignal();

    await vi.waitFor(
      () => {
        expect(stripAnsiColors(lastFrame() || "")).toContain(
          "Exiting worktree session",
        );
        expect(stripAnsiColors(lastFrame() || "")).toContain(
          "You have uncommitted changes",
        );
      },
      // Loaded CI runners can be slow; give the prompt render headroom.
      { timeout: 5000 },
    );

    expect(onExit).not.toHaveBeenCalled();
  });

  it("should show exit prompt when the session committed, even if the worktree is clean", async () => {
    const onExit = vi.fn();
    const worktreeSession = {
      name: "test-feat",
      path: "/repo/test-feat",
      branch: "worktree-test-feat",
      repoRoot: "/repo",
      hasUncommittedChanges: false,
      hasNewCommits: false,
      isNew: false,
    };

    // A clean worktree whose HEAD moved past where the session started: there
    // are commits to lose, so the prompt has to come up (and default to keep).
    vi.mocked(assessWorktreeSessionChanges).mockResolvedValue({
      hasUncommittedChanges: false,
      hasNewCommits: true,
    });

    const { lastFrame } = render(
      <App onExit={onExit} worktreeSession={worktreeSession} />,
    );

    const handleSignal = await vi.waitFor(() => {
      const sigintCalls = processOnSpy.mock.calls.filter(
        (call) => call[0] === "SIGINT",
      );
      const handler = sigintCalls[sigintCalls.length - 1]?.[1];
      expect(handler).toBeDefined();
      return handler as () => Promise<void>;
    });
    await handleSignal();

    await vi.waitFor(
      () => {
        expect(stripAnsiColors(lastFrame() || "")).toContain(
          "You have new commits on worktree-test-feat",
        );
        expect(stripAnsiColors(lastFrame() || "")).toContain(
          "Keep worktree Stays at /repo/test-feat",
        );
      },
      { timeout: 5000 },
    );

    expect(onExit).not.toHaveBeenCalled();
  });
});
