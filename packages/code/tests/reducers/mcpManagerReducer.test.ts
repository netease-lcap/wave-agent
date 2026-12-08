import { describe, it, expect } from "vitest";
import {
  mcpManagerReducer,
  McpManagerState,
  McpManagerAction,
} from "../../src/reducers/mcpManagerReducer.js";
import { Key } from "ink";

describe("mcpManagerReducer", () => {
  const initialState: McpManagerState = {
    selectedIndex: 0,
    viewMode: "list",
  };

  it("should handle MOVE_UP", () => {
    const state: McpManagerState = { ...initialState, selectedIndex: 1 };
    const result = mcpManagerReducer(state, {
      type: "MOVE_UP",
      serverCount: 2,
    });
    expect(result.state.selectedIndex).toBe(0);
  });

  it("should handle MOVE_DOWN", () => {
    const result = mcpManagerReducer(initialState, {
      type: "MOVE_DOWN",
      serverCount: 2,
    });
    expect(result.state.selectedIndex).toBe(1);
  });

  it("should handle SET_VIEW_MODE", () => {
    const result = mcpManagerReducer(initialState, {
      type: "SET_VIEW_MODE",
      viewMode: "detail",
    });
    expect(result.state.viewMode).toBe("detail");
  });

  describe("HANDLE_KEY", () => {
    const servers = [
      { name: "server1", status: "connected" },
      { name: "server2", status: "disconnected" },
    ];

    it("should handle return in list mode", () => {
      const result = mcpManagerReducer(initialState, {
        type: "HANDLE_KEY",
        input: "",
        key: { return: true } as unknown as Key,
        serverCount: 2,
        servers,
      });
      expect(result.state.viewMode).toBe("detail");
    });

    it("should handle escape in list mode", () => {
      const result = mcpManagerReducer(initialState, {
        type: "HANDLE_KEY",
        input: "",
        key: { escape: true } as unknown as Key,
        serverCount: 2,
        servers,
      });
      expect(result.effect).toEqual({ type: "CANCEL" });
    });

    it("should handle escape in detail mode", () => {
      const state: McpManagerState = { ...initialState, viewMode: "detail" };
      const result = mcpManagerReducer(state, {
        type: "HANDLE_KEY",
        input: "",
        key: { escape: true } as unknown as Key,
        serverCount: 2,
        servers,
      });
      expect(result.state.viewMode).toBe("list");
    });

    it("should handle upArrow", () => {
      const state: McpManagerState = { ...initialState, selectedIndex: 1 };
      const result = mcpManagerReducer(state, {
        type: "HANDLE_KEY",
        input: "",
        key: { upArrow: true } as unknown as Key,
        serverCount: 2,
        servers,
      });
      expect(result.state.selectedIndex).toBe(0);
    });

    it("should handle downArrow", () => {
      const result = mcpManagerReducer(initialState, {
        type: "HANDLE_KEY",
        input: "",
        key: { downArrow: true } as unknown as Key,
        serverCount: 2,
        servers,
      });
      expect(result.state.selectedIndex).toBe(1);
    });

    it("should handle 'c' for connect", () => {
      const state: McpManagerState = { ...initialState, selectedIndex: 1 }; // server2 is disconnected
      const result = mcpManagerReducer(state, {
        type: "HANDLE_KEY",
        input: "c",
        key: {} as unknown as Key,
        serverCount: 2,
        servers,
      });
      expect(result.effect).toEqual({
        type: "CONNECT_SERVER",
        serverName: "server2",
      });
    });

    it("should handle 'd' for disconnect", () => {
      const result = mcpManagerReducer(initialState, {
        type: "HANDLE_KEY",
        input: "d",
        key: {} as unknown as Key,
        serverCount: 2,
        servers,
      });
      expect(result.effect).toEqual({
        type: "DISCONNECT_SERVER",
        serverName: "server1",
      });
    });
  });

  // The panel's OAuth keys (spec ecosystem/mcp.md 场景 28). Claude Code's MCP
  // menu is Authenticate / Re-authenticate / Clear authentication, and its
  // authorization screen binds `c` to "copy URL"; the keys below are that set,
  // mapped onto a list panel that already uses `c` for connect.
  describe("HANDLE_KEY — OAuth actions", () => {
    const servers = [
      {
        name: "vault",
        status: "error",
        remote: true,
        authState: "required",
        authUrl: "https://auth.example.com/authorize?state=a",
      },
      { name: "shell", status: "error", remote: false },
      {
        name: "broken",
        status: "error",
        remote: true,
        authState: "unavailable",
        authUnavailable: true,
      },
      { name: "idle", status: "disconnected", remote: true },
    ];

    const key = (input: string, selectedIndex: number) =>
      mcpManagerReducer(
        { ...initialState, selectedIndex },
        {
          type: "HANDLE_KEY",
          input,
          key: {} as unknown as Key,
          serverCount: servers.length,
          servers,
        },
      );

    it("starts a flow for a server that needs authorization", () => {
      expect(key("a", 0).effect).toEqual({
        type: "AUTHORIZE_SERVER",
        serverName: "vault",
      });
    });

    it("offers no OAuth action for a stdio server", () => {
      expect(key("a", 1).effect).toBe(null);
      expect(key("p", 1).effect).toBe(null);
      expect(key("x", 1).effect).toBe(null);
    });

    it("offers no OAuth action when the machine cannot run a flow at all", () => {
      // `unavailable` means the loopback listener could not start: a button here
      // would promise something this machine cannot do. `wave mcp login` on
      // another host is the documented way out, and the hint says so.
      expect(key("a", 2).effect).toBe(null);
      expect(key("x", 2).effect).toBe(null);
    });

    it("opens the paste box for a server waiting on, or refused, a login", () => {
      expect(key("p", 0).effect).toEqual({
        type: "PASTE_AUTH",
        serverName: "vault",
      });
    });

    it("asks to clear authentication", () => {
      expect(key("x", 0).effect).toEqual({
        type: "CLEAR_AUTH",
        serverName: "vault",
      });
    });

    it("copies the pending authorization URL instead of redialing", () => {
      // `c` is connect everywhere else; while a URL is waiting, connecting is
      // the one thing that cannot help (it re-emits the same 「需要授权」), so the
      // key takes Claude Code's meaning: copy the link.
      expect(key("c", 0).effect).toEqual({
        type: "COPY_URL",
        url: "https://auth.example.com/authorize?state=a",
      });
    });

    it("still connects a remote server that has no pending URL", () => {
      expect(key("c", 3).effect).toEqual({
        type: "CONNECT_SERVER",
        serverName: "idle",
      });
    });
  });

  it("should return state for unknown action", () => {
    const result = mcpManagerReducer(initialState, {
      type: "UNKNOWN",
    } as unknown as McpManagerAction);
    // Same object on purpose: the panel applies the decision only when it
    // changed, so "nothing happened" must not look like a new state.
    expect(result.state).toBe(initialState);
    expect(result.effect).toBe(null);
  });
});
