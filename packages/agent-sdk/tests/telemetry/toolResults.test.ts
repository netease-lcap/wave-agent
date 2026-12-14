import { describe, it, expect, vi, beforeEach } from "vitest";
import { reportToolResult } from "@/telemetry/toolResults.js";

const { mockLogOTelEvent, mockGetCurrentConfig } = vi.hoisted(() => ({
  mockLogOTelEvent: vi.fn(),
  mockGetCurrentConfig: vi.fn(),
}));

vi.mock("@/telemetry/events.js", () => ({
  logOTelEvent: mockLogOTelEvent,
}));

vi.mock("@/telemetry/instrumentation.js", () => ({
  getCurrentConfig: mockGetCurrentConfig,
}));

const BASE = {
  sessionId: "session-1",
  toolName: "Bash",
  toolUseId: "call-1",
  durationMs: 12,
  inputSizeBytes: 7,
};

function emittedAttributes() {
  return mockLogOTelEvent.mock.calls.at(-1)?.[1];
}

beforeEach(() => {
  mockLogOTelEvent.mockReset();
  mockLogOTelEvent.mockResolvedValue(undefined);
  mockGetCurrentConfig.mockReset();
  mockGetCurrentConfig.mockReturnValue({ logToolContent: false });
});

describe("reportToolResult", () => {
  it("emits every attribute as a string", async () => {
    await reportToolResult({ ...BASE, success: true, resultSizeBytes: 3 });

    expect(mockLogOTelEvent).toHaveBeenCalledTimes(1);
    expect(mockLogOTelEvent.mock.calls[0][0]).toBe("tool_result");
    expect(emittedAttributes()).toMatchObject({
      tool_use_id: "call-1",
      tool_name: "Bash",
      success: "true",
      duration_ms: "12",
      tool_input_size_bytes: "7",
      tool_result_size_bytes: "3",
    });
  });

  it("omits the result size for a failed call and files its error type", async () => {
    await reportToolResult({
      ...BASE,
      success: false,
      errorType: "tool_shell_error",
    });

    expect(emittedAttributes()).toMatchObject({
      success: "false",
      error_type: "tool_shell_error",
    });
    expect(emittedAttributes().tool_result_size_bytes).toBeUndefined();
  });

  it("numbers the hops of a script under one tool_use id", async () => {
    await reportToolResult({ ...BASE, success: true, innerCallIndex: 0 });

    expect(emittedAttributes().inner_call_index).toBe("0");
  });

  it("carries the permission verdict and the MCP server scope", async () => {
    await reportToolResult({
      ...BASE,
      success: false,
      errorType: "tool_expected_error",
      mcpServerScope: "github",
      decisionSource: "user_reject",
      decisionType: "reject",
      requestId: "msg-1",
    });

    expect(emittedAttributes()).toMatchObject({
      mcp_server_scope: "github",
      decision_source: "user_reject",
      decision_type: "reject",
      request_id: "msg-1",
    });
  });

  it("leaves the content out unless the content gate is on", async () => {
    await reportToolResult({
      ...BASE,
      success: false,
      toolInput: { command: "rm -rf build" },
      toolParameters: { command: "ls" },
      errorDetail: "nope",
    });

    expect(emittedAttributes().tool_input).toBeUndefined();
    expect(emittedAttributes().tool_parameters).toBeUndefined();
    expect(emittedAttributes().error).toBeUndefined();
  });

  it("bounds the content when the gate is on", async () => {
    mockGetCurrentConfig.mockReturnValue({ logToolContent: true });

    await reportToolResult({
      ...BASE,
      success: false,
      toolInput: { command: "x".repeat(9000) },
      toolParameters: { command: "ls" },
      errorDetail: "e".repeat(9000),
    });

    const attributes = emittedAttributes();
    expect(attributes.tool_input).toHaveLength(4096);
    expect(attributes.tool_parameters).toBe('{"command":"ls"}');
    expect(attributes.error).toHaveLength(4096);
  });

  it("reads a failure that arrived as an exception", async () => {
    mockGetCurrentConfig.mockReturnValue({ logToolContent: true });

    await reportToolResult({
      ...BASE,
      success: false,
      errorDetail: new Error("boom") as unknown as string,
    });

    expect(emittedAttributes().error).toBe("boom");
  });

  it("files every call — there is no session ceiling", async () => {
    for (let i = 0; i < 600; i += 1) {
      await reportToolResult({ ...BASE, success: true });
    }

    expect(mockLogOTelEvent).toHaveBeenCalledTimes(600);
  });

  it("swallows a failing exporter", async () => {
    mockLogOTelEvent.mockRejectedValue(new Error("collector down"));

    await expect(
      reportToolResult({ ...BASE, success: true }),
    ).resolves.toBeUndefined();
  });
});
