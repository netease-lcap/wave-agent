import { describe, it, expect } from "vitest";
import type { Key } from "ink";
import {
  mcpManagerReducer,
  mcpServerMenu,
  parseMcpIntent,
  type McpManagerAction,
  type McpManagerState,
  type McpServerSummary,
} from "../../src/reducers/mcpManagerReducer.js";

const initial: McpManagerState = {
  selectedIndex: 0,
  viewMode: "list",
  menuIndex: 0,
};

const KEY = {
  return: { return: true } as unknown as Key,
  escape: { escape: true } as unknown as Key,
  up: { upArrow: true } as unknown as Key,
  down: { downArrow: true } as unknown as Key,
  none: {} as unknown as Key,
};

const press = (
  state: McpManagerState,
  input: string,
  key: Key,
  servers: McpServerSummary[],
) =>
  mcpManagerReducer(state, {
    type: "HANDLE_KEY",
    input,
    key,
    serverCount: servers.length,
    servers,
  });

/** A connected remote server: the state with the most menu items. */
const connected: McpServerSummary = {
  name: "vault",
  status: "connected",
  remote: true,
  authenticated: true,
  toolCount: 3,
};

const needsAuth: McpServerSummary = {
  name: "vault",
  status: "error",
  remote: true,
  authState: "required",
  authUrl: "https://auth.example.com/authorize?state=a",
  toolCount: 0,
};

const disabled: McpServerSummary = {
  name: "vault",
  status: "disconnected",
  remote: true,
  disabled: true,
};

const stdio: McpServerSummary = {
  name: "shell",
  status: "connected",
  remote: false,
  toolCount: 1,
};

describe("mcpServerMenu", () => {
  // Order is the contract: Claude Code puts the action the state asks for
  // first (`MCPRemoteServerMenu.tsx:472-533`).
  it("offers a connected remote server the CC menu", () => {
    expect(mcpServerMenu(connected).map((item) => item.id)).toEqual([
      "view-tools",
      "reauthenticate",
      "clear-auth",
      "reconnect",
      "disconnect",
      "disable",
    ]);
  });

  it("offers a server that never logged in Authenticate, not Re-authenticate", () => {
    expect(mcpServerMenu(needsAuth).map((item) => item.id)).toEqual([
      "authenticate",
      // No Reconnect while it waits on a login: a redial brings back the same
      // 「需要授权」 and changes nothing.
      "disable",
    ]);
  });

  it("offers a refused token Authenticate plus Clear authentication", () => {
    expect(
      mcpServerMenu({ ...needsAuth, authState: "failed" }).map(
        (item) => item.id,
      ),
    ).toEqual(["authenticate", "clear-auth", "reconnect", "disable"]);
  });

  it("offers a disabled server only Enable", () => {
    expect(mcpServerMenu(disabled).map((item) => item.id)).toEqual(["enable"]);
  });

  it("keeps OAuth actions off a stdio server", () => {
    expect(mcpServerMenu(stdio).map((item) => item.id)).toEqual([
      "view-tools",
      "reconnect",
      "disconnect",
      "disable",
    ]);
  });

  it("always offers at least the persistent switch", () => {
    // A plain idle server still gets Reconnect / Disable, so no state can leave
    // the user with an empty menu and no way forward.
    expect(
      mcpServerMenu({ name: "x", status: "disconnected", remote: true }),
    ).not.toHaveLength(0);
  });

  it("uses Claude Code's labels", () => {
    expect(mcpServerMenu(connected).map((item) => item.label)).toEqual([
      "View tools",
      "Re-authenticate",
      "Clear authentication",
      "Reconnect",
      "Disconnect",
      "Disable",
    ]);
  });
});

describe("mcpManagerReducer — list", () => {
  const servers = [connected, stdio];

  it("moves the cursor without an effect", () => {
    const down = press(initial, "", KEY.down, servers);
    expect(down.state.selectedIndex).toBe(1);
    expect(down.effect).toBe(null);
    expect(press(down.state, "", KEY.up, servers).state.selectedIndex).toBe(0);
  });

  it("clamps at both ends", () => {
    expect(press(initial, "", KEY.up, servers).state.selectedIndex).toBe(0);
    const last = { ...initial, selectedIndex: 1 };
    expect(press(last, "", KEY.down, servers).state.selectedIndex).toBe(1);
  });

  it("opens the detail menu on Enter", () => {
    const result = press(initial, "", KEY.return, servers);
    expect(result.state).toEqual({
      selectedIndex: 0,
      viewMode: "detail",
      menuIndex: 0,
    });
  });

  it("selects and opens the nth row with the nth digit", () => {
    const result = press(initial, "2", KEY.none, servers);
    expect(result.state.selectedIndex).toBe(1);
    expect(result.state.viewMode).toBe("detail");
  });

  it("closes the panel on Esc", () => {
    expect(press(initial, "", KEY.escape, servers).effect).toEqual({
      type: "CANCEL",
    });
  });
});

describe("mcpManagerReducer — detail menu", () => {
  const servers = [connected, stdio];
  const detail: McpManagerState = { ...initial, viewMode: "detail" };

  it("goes back to the list on Esc, not out of the panel", () => {
    const result = press(detail, "", KEY.escape, servers);
    expect(result.state.viewMode).toBe("list");
    expect(result.effect).toBe(null);
  });

  it("moves the menu cursor", () => {
    const result = press(detail, "", KEY.down, servers);
    expect(result.state.menuIndex).toBe(1);
    expect(result.effect).toBe(null);
  });

  it("runs the focused item on Enter", () => {
    // Item 1 = View tools.
    expect(press(detail, "", KEY.return, servers).state.viewMode).toBe("tools");
    // Item 4 = Reconnect.
    const reconnect = press(
      { ...detail, menuIndex: 3 },
      "",
      KEY.return,
      servers,
    );
    expect(reconnect.effect).toEqual({
      type: "RECONNECT_SERVER",
      serverName: "vault",
    });
  });

  it("runs the nth item on the nth digit", () => {
    // 6 = Disable.
    expect(press(detail, "6", KEY.none, servers).effect).toEqual({
      type: "SET_ENABLED",
      serverName: "vault",
      enabled: false,
    });
  });

  it("opens the authorization screen and starts the flow for Authenticate", () => {
    const authServers = [needsAuth];
    const result = press(detail, "", KEY.return, authServers);
    expect(result.state.viewMode).toBe("auth");
    expect(result.effect).toEqual({
      type: "AUTHORIZE_SERVER",
      serverName: "vault",
    });
  });

  it("returns to the list after switching a server off", () => {
    const result = press({ ...detail, menuIndex: 5 }, "", KEY.return, servers);
    expect(result.state.viewMode).toBe("list");
  });

  it("re-enables a disabled server", () => {
    const result = press(detail, "1", KEY.none, [disabled]);
    expect(result.effect).toEqual({
      type: "SET_ENABLED",
      serverName: "vault",
      enabled: true,
    });
  });

  it("asks before clearing authentication", () => {
    // Item 3 = Clear authentication.
    expect(
      press({ ...detail, menuIndex: 2 }, "", KEY.return, servers).effect,
    ).toEqual({ type: "CLEAR_AUTH", serverName: "vault" });
  });
});

describe("mcpManagerReducer — tools and auth screens", () => {
  const servers = [needsAuth];

  it("returns from the tool list to the detail menu", () => {
    const result = press(
      { ...initial, viewMode: "tools" },
      "",
      KEY.escape,
      servers,
    );
    expect(result.state.viewMode).toBe("detail");
  });

  it("returns from the authorization screen to the detail menu", () => {
    const result = press(
      { ...initial, viewMode: "auth" },
      "",
      KEY.escape,
      servers,
    );
    expect(result.state.viewMode).toBe("detail");
  });

  it("copies the pending URL on 'c'", () => {
    const result = press(
      { ...initial, viewMode: "auth" },
      "c",
      KEY.none,
      servers,
    );
    expect(result.effect).toEqual({
      type: "COPY_URL",
      url: "https://auth.example.com/authorize?state=a",
    });
  });

  it("leaves every other key on the authorization screen to the paste box", () => {
    expect(
      press({ ...initial, viewMode: "auth" }, "h", KEY.none, servers).effect,
    ).toBe(null);
  });
});

describe("parseMcpIntent", () => {
  it("reads the arguments Claude Code accepts", () => {
    expect(parseMcpIntent("enable")).toEqual({ action: "enable" });
    expect(parseMcpIntent("disable plane")).toEqual({
      action: "disable",
      target: "plane",
    });
    expect(parseMcpIntent("reconnect plane")).toEqual({
      action: "reconnect",
      target: "plane",
    });
    // A name with spaces survives, the same way `parts.slice(1).join(' ')` does.
    expect(parseMcpIntent("reconnect  my server ")).toEqual({
      action: "reconnect",
      target: "my server",
    });
  });

  it("opens the panel with no intent for anything it cannot read", () => {
    expect(parseMcpIntent(undefined)).toBeUndefined();
    expect(parseMcpIntent("")).toBeUndefined();
    // Unrecognised subcommand: Claude Code falls through to the list too.
    expect(parseMcpIntent("foo")).toBeUndefined();
    // Nobody to reconnect.
    expect(parseMcpIntent("reconnect")).toBeUndefined();
  });
});

it("returns the same state for an unknown action", () => {
  const result = mcpManagerReducer(initial, {
    type: "UNKNOWN",
  } as unknown as McpManagerAction);
  // Same object on purpose: the panel applies the decision only when it
  // changed, so "nothing happened" must not look like a new state.
  expect(result.state).toBe(initial);
  expect(result.effect).toBe(null);
});
