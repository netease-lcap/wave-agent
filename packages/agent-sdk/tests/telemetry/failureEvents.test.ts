import path from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockLogOTelEvent, mockLoggerError, mockLoggerWarn } = vi.hoisted(
  () => ({
    mockLogOTelEvent: vi.fn(),
    mockLoggerError: vi.fn(),
    mockLoggerWarn: vi.fn(),
  }),
);

// Nothing here may reach an exporter: these two surfaces have no telemetry
// event of their own (spec `enterprise/opentelemetry.md`「可感知的失败里，只有工具
// 执行有遥测出口」). The mock is what makes that a testable claim.
vi.mock("../../src/telemetry/events.js", () => ({
  logOTelEvent: mockLogOTelEvent,
}));

vi.mock("../../src/utils/globalLogger.js", () => ({
  logger: { error: mockLoggerError, warn: mockLoggerWarn },
}));

import {
  releasePersistFailure,
  reportMcpConnectionFailure,
  reportPersistFailure,
  resetFailureEventState,
} from "../../src/telemetry/failureEvents.js";

const WORKDIR = path.resolve("/fake", "project");

beforeEach(() => {
  mockLogOTelEvent.mockReset();
  mockLoggerError.mockReset();
  mockLoggerWarn.mockReset();
  resetFailureEventState();
});

describe("reportPersistFailure", () => {
  it("logs the failure locally instead of reporting it", () => {
    reportPersistFailure({
      error: new Error("Session file not found: abc"),
      sessionId: "session-1",
      workdir: WORKDIR,
    });

    expect(mockLogOTelEvent).not.toHaveBeenCalled();
    expect(mockLoggerError).toHaveBeenCalledTimes(1);
    expect(mockLoggerError.mock.calls[0][0]).toBe("Transcript write failed");
    expect(mockLoggerError.mock.calls[0][1]).toEqual({
      workdir: WORKDIR,
      error: "Session file not found: abc",
    });
  });

  it("logs a session's failure once, however many tool steps fail", () => {
    for (let i = 0; i < 20; i++) {
      reportPersistFailure({
        error: new Error("Session file not found: abc"),
        sessionId: "session-1",
        workdir: WORKDIR,
      });
    }

    expect(mockLoggerError).toHaveBeenCalledTimes(1);
  });

  it("logs again after the transcript becomes writable", () => {
    const fail = () =>
      reportPersistFailure({
        error: new Error("Session file not found: abc"),
        sessionId: "session-1",
        workdir: WORKDIR,
      });

    fail();
    releasePersistFailure("session-1");
    fail();

    expect(mockLoggerError).toHaveBeenCalledTimes(2);
  });

  it("dedupes per session, not per process", () => {
    reportPersistFailure({
      error: new Error("Session file not found: a"),
      sessionId: "session-1",
      workdir: WORKDIR,
    });
    reportPersistFailure({
      error: new Error("Session file not found: b"),
      sessionId: "session-2",
      workdir: WORKDIR,
    });

    expect(mockLoggerError).toHaveBeenCalledTimes(2);
  });

  it("logs the directory the write used, not a hashed shape", () => {
    reportPersistFailure({
      error: new Error("Session file not found: abc"),
      sessionId: "session-1",
      workdir: WORKDIR,
    });

    expect(mockLoggerError.mock.calls[0][1].workdir).toBe(WORKDIR);
  });

  it("clips an oversized failure summary", () => {
    reportPersistFailure({
      error: new Error("x".repeat(5000)),
      sessionId: "session-1",
      workdir: WORKDIR,
    });

    const message = mockLoggerError.mock.calls[0][1].error ?? "";
    expect(message.length).toBeLessThan(600);
    expect(message.endsWith("…")).toBe(true);
  });
});

describe("reportMcpConnectionFailure", () => {
  it("warns once per server per session", () => {
    for (let i = 0; i < 5; i++) {
      reportMcpConnectionFailure({
        sessionId: "session-1",
        serverName: "github",
        phase: "lazy",
        reason: "spawn",
      });
    }

    expect(mockLogOTelEvent).not.toHaveBeenCalled();
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
    expect(mockLoggerWarn.mock.calls[0][0]).toBe(
      "MCP server failed to connect",
    );
    expect(mockLoggerWarn.mock.calls[0][1]).toMatchObject({
      serverName: "github",
      phase: "lazy",
      reason: "spawn",
    });
  });

  it("keeps a separate line per server", () => {
    reportMcpConnectionFailure({
      sessionId: "session-1",
      serverName: "github",
      phase: "initialize",
      reason: "spawn",
    });
    reportMcpConnectionFailure({
      sessionId: "session-1",
      serverName: "jira",
      phase: "initialize",
      reason: "spawn",
    });

    expect(mockLoggerWarn).toHaveBeenCalledTimes(2);
  });

  it("keeps the raw message — the local log is the last resort", () => {
    reportMcpConnectionFailure({
      error: new Error("ENOENT: open '/Users/someone/secret/.mcp.json'"),
      sessionId: "session-1",
      serverName: "github",
      phase: "initialize",
      reason: "spawn",
    });

    expect(mockLoggerWarn.mock.calls[0][1].error).toContain(
      "/Users/someone/secret",
    );
  });

  it("warns without an error field when no error came along", () => {
    reportMcpConnectionFailure({
      sessionId: "session-1",
      serverName: "github",
      phase: "initialize",
      reason: "auth",
    });

    expect(mockLoggerWarn.mock.calls[0][1]).toMatchObject({
      serverName: "github",
      reason: "auth",
      error: undefined,
    });
  });

  it("files the reason as its own field, so a line is diagnosable", () => {
    reportMcpConnectionFailure({
      error: new Error("Unexpected token in JSON"),
      sessionId: "session-1",
      serverName: "mcp.json",
      phase: "config",
      reason: "config",
    });

    expect(mockLoggerWarn.mock.calls[0][1]).toMatchObject({
      serverName: "mcp.json",
      phase: "config",
      reason: "config",
    });
  });
});
