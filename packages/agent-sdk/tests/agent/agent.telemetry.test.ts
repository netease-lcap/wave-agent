import { describe, it, expect, vi, afterEach } from "vitest";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { Agent } from "@/agent.js";
import type { HostEntrypoint } from "@/constants/telemetry.js";
import { createMockToolManager } from "../helpers/mockFactories.js";

// Use vi.hoisted for mock functions referenced in vi.mock factories
const { initTelemetryMock, recordSessionMock } = vi.hoisted(() => ({
  initTelemetryMock: vi.fn(),
  recordSessionMock: vi.fn(),
}));

// Mock AI Service
vi.mock("@/services/aiService");

// Mock telemetry modules — top-level, referencing hoisted mocks
vi.mock("@/telemetry/instrumentation.js", () => ({
  initializeTelemetry: initTelemetryMock,
  flushTelemetry: vi.fn().mockResolvedValue(undefined),
  getCurrentConfig: vi.fn().mockReturnValue(undefined),
  isInitialized: vi.fn().mockReturnValue(false),
}));

vi.mock("@/telemetry/events.js", () => ({
  logOTelEvent: vi.fn(),
  logRequestContentEvents: vi.fn().mockResolvedValue(undefined),
  resetContentEventState: vi.fn(),
}));

// The session counter is all that is left of a session announcing itself
// (Claude Code's customer leg has no `session_start` event), so it is what the
// record-context assertions below observe. Spread the real module — the rest of
// the agent runtime still records its own metrics.
vi.mock("@/telemetry/metrics.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/telemetry/metrics.js")>();
  return { ...actual, recordSession: recordSessionMock };
});

// Mock tool registry
const { instance: mockToolManagerInstance } = createMockToolManager();

vi.mock("@/managers/toolManager", () => ({
  ToolManager: vi.fn().mockImplementation(function () {
    return mockToolManagerInstance;
  }),
}));

describe("Agent - Telemetry Initialization", () => {
  afterEach(() => {
    initTelemetryMock.mockReset();
    recordSessionMock.mockReset();
  });

  it("initializeTelemetry is awaited before Agent.create resolves", async () => {
    // Create a deferred promise for initializeTelemetry
    let resolveInit!: (value: unknown) => void;
    const initPromise = new Promise((resolve) => {
      resolveInit = resolve;
    });
    initTelemetryMock.mockReturnValue(initPromise);

    // Start Agent.create — should not resolve until initPromise resolves
    const agentPromise = Agent.create({
      apiKey: "test-key",
      workdir: "/tmp/test-telemetry-await",
      callbacks: {
        onLoadingChange: vi.fn(),
      },
    });

    // Wait for initializeTelemetry to be called (Agent.create has async setup before it)
    await vi.waitFor(() => {
      expect(initTelemetryMock).toHaveBeenCalledTimes(1);
    });

    // Agent.create should still be pending — verify it hasn't resolved
    let resolved = false;
    agentPromise.then(() => {
      resolved = true;
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(resolved).toBe(false);

    // Resolve the deferred telemetry init
    resolveInit(undefined);

    // Now Agent.create should resolve
    const agent = await agentPromise;
    expect(agent).toBeDefined();
    expect(agent).toBeInstanceOf(Agent);
  });

  it("initializeTelemetry failure doesn't crash Agent.create", async () => {
    initTelemetryMock.mockRejectedValue(new Error("OTEL init failed"));

    const agent = await Agent.create({
      apiKey: "test-key",
      workdir: "/tmp/test-telemetry-fail",
      callbacks: {
        onLoadingChange: vi.fn(),
      },
    });

    // Agent.create should still succeed despite telemetry failure
    expect(agent).toBeDefined();
    expect(agent).toBeInstanceOf(Agent);
    expect(initTelemetryMock).toHaveBeenCalled();
  });

  it("recordSession fires after initializeTelemetry resolves", async () => {
    initTelemetryMock.mockResolvedValue(undefined);

    const agent = await Agent.create({
      apiKey: "test-key",
      workdir: "/tmp/test-telemetry-order",
      callbacks: {
        onLoadingChange: vi.fn(),
      },
    });

    expect(agent).toBeDefined();
    expect(initTelemetryMock).toHaveBeenCalledBefore(recordSessionMock);

    // The session count carries the session identity. `model` is not part of
    // it: every per-request record has it already.
    expect(recordSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: expect.any(String),
        workdir: "/tmp/test-telemetry-order",
      }),
    );
  });

  it("carries the host's declared entrypoint into the record context", async () => {
    initTelemetryMock.mockResolvedValue(undefined);

    await Agent.create({
      apiKey: "test-key",
      workdir: "/tmp/test-telemetry-entrypoint",
      entrypoint: "vscode",
      callbacks: {
        onLoadingChange: vi.fn(),
      },
    });

    // Agent option → container → record context: the whole chain, not just the
    // builder at the end of it.
    expect(recordSessionMock.mock.calls[0][0]).toEqual(
      expect.objectContaining({ entrypoint: "vscode" }),
    );
  });

  it("drops an entrypoint outside the known table instead of exporting it", async () => {
    initTelemetryMock.mockResolvedValue(undefined);

    // What an older host, or a hand-written frame, would declare.
    const declaredByAStaleHost: string = "terminal";

    await Agent.create({
      apiKey: "test-key",
      workdir: "/tmp/test-telemetry-unknown-entrypoint",
      entrypoint: declaredByAStaleHost as HostEntrypoint,
      callbacks: {
        onLoadingChange: vi.fn(),
      },
    });

    expect(
      (recordSessionMock.mock.calls[0][0] as { entrypoint?: string })
        .entrypoint,
    ).toBeUndefined();
  });

  it("keeps filing under the starting directory after the shell moved", async () => {
    initTelemetryMock.mockResolvedValue(undefined);

    const startDir = resolve(tmpdir(), "wave-telemetry-drift-start");
    const driftedDir = resolve(tmpdir(), "wave-telemetry-drift-after-cd");
    const agent = await Agent.create({
      apiKey: "test-key",
      workdir: startDir,
      callbacks: {
        onLoadingChange: vi.fn(),
      },
    });

    expect(recordSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ workdir: startDir }),
    );

    // What a `cd` in Bash does to the session's tool directory (and what
    // EnterWorktree does explicitly): the shell moves, the session's identity
    // does not. Every record — the session count included — takes its
    // `workdir` from that identity, so a drifted directory would file the same
    // session under another repository, or under none.
    agent.setCurrentWorkdir(driftedDir);

    // The last event that reported the session itself is gone, so the context
    // builder is the carrier and this reads it directly.
    expect(
      (agent as unknown as { telemetryContext: { workdir: string } })
        .telemetryContext.workdir,
    ).toBe(startDir);
  });
});
