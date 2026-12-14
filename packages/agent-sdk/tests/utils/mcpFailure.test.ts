import { describe, it, expect } from "vitest";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import {
  McpConfigError,
  classifyMcpFailure,
} from "../../src/utils/mcpFailure.js";

/** Shaped like the errors the MCP SDK and `cross-spawn` actually throw. */
function errorWithCode(message: string, code: unknown): Error {
  const error = new Error(message) as Error & { code?: unknown };
  error.code = code;
  return error;
}

describe("classifyMcpFailure", () => {
  it("buckets a command that could not be started as spawn", () => {
    expect(
      classifyMcpFailure(errorWithCode("spawn npx ENOENT", "ENOENT")),
    ).toBe("spawn");
    expect(
      classifyMcpFailure(errorWithCode("spawn uvx EACCES", "EACCES")),
    ).toBe("spawn");
    // A wrapped error can lose `code` and keep only the message.
    expect(classifyMcpFailure(new Error("spawn npx ENOENT"))).toBe("spawn");
  });

  it("buckets a refusal by the server as auth", () => {
    expect(
      classifyMcpFailure(errorWithCode("Streamable HTTP error: …", 401)),
    ).toBe("auth");
    expect(
      classifyMcpFailure(errorWithCode("Streamable HTTP error: …", 403)),
    ).toBe("auth");
    expect(
      classifyMcpFailure(new Error("Error POSTing to endpoint (HTTP 401): no")),
    ).toBe("auth");
    // The SDK's own class, as thrown by the streamable transport's 401 path.
    // It carries neither `name` nor `code`, so only the class identity (or
    // `instanceof`) can recognise it — a hand-built error with `name` set would
    // pass this test while the real dial fell through to `other`.
    expect(classifyMcpFailure(new UnauthorizedError())).toBe("auth");
    expect(
      classifyMcpFailure(new UnauthorizedError("Failed to authorize")),
    ).toBe("auth");
  });

  it("buckets an existing SDK timer as timeout", () => {
    expect(classifyMcpFailure(errorWithCode("Request timed out", -32001))).toBe(
      "timeout",
    );
    expect(
      classifyMcpFailure(errorWithCode("connect ETIMEDOUT", "ETIMEDOUT")),
    ).toBe("timeout");
    expect(classifyMcpFailure(new Error("Body Timeout Error"))).toBe("timeout");
  });

  it("buckets a handshake-level protocol problem as protocol", () => {
    expect(
      classifyMcpFailure(
        new Error("Server's protocol version is not supported: 2024-01-01"),
      ),
    ).toBe("protocol");
    // `McpError` carries a JSON-RPC code (-32700…-32600).
    expect(classifyMcpFailure(errorWithCode("Invalid params", -32602))).toBe(
      "protocol",
    );
  });

  it("buckets our own config validation as config", () => {
    expect(
      classifyMcpFailure(
        new McpConfigError(
          'MCP server x has unknown type "websocket". Must be "stdio", "sse", or "http"',
        ),
      ),
    ).toBe("config");
    // `new URL(bad)` throws a TypeError; that is a config problem.
    expect(classifyMcpFailure(new TypeError("Invalid URL"))).toBe("config");
  });

  it("buckets a `listTools()` failure by the stage, not by the error", () => {
    // The handshake already succeeded here, so even an error that would
    // otherwise read as a spawn problem is "connected but unusable".
    expect(
      classifyMcpFailure(
        errorWithCode("spawn npx ENOENT", "ENOENT"),
        "list_tools",
      ),
    ).toBe("list_tools");
  });

  it("still says auth when the refusal arrives during `listTools()`", () => {
    // Answering the stage first (as this did) hid every structured reason behind
    // it: a 401 while listing tools was reported as "list_tools", so the panel
    // could not tell an account that needs a login from a server that broke while
    // listing its tools (spec ecosystem/mcp.md 场景 18).
    expect(
      classifyMcpFailure(errorWithCode("unauthorized", 401), "list_tools"),
    ).toBe("auth");
  });

  it("buckets a channel closed before the handshake as closed", () => {
    // What a server that exits right after being spawned really produces.
    expect(
      classifyMcpFailure(
        errorWithCode("MCP error -32000: Connection closed", -32000),
      ),
    ).toBe("closed");
  });

  it("falls back to other for anything unrecognised", () => {
    expect(classifyMcpFailure(new Error("something odd"))).toBe("other");
    expect(classifyMcpFailure(undefined)).toBe("other");
  });
});
