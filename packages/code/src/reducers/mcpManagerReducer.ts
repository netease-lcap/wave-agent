import { Key } from "ink";

/**
 * What a key asks the panel to do, on top of moving a cursor.
 *
 * The decision is part of the reducer's answer rather than state it stores: a
 * key press is an event, and the panel must react to it in that same event —
 * opening the authorization screen, or switching a server off, from a later
 * effect would turn one key press into a second render pass for no reason.
 */
export type PendingEffect =
  | { type: "CANCEL" }
  | { type: "CONNECT_SERVER"; serverName: string }
  /** Stop and dial again — Claude Code's `Reconnect`, which redials an
   *  already-connected server instead of being a no-op. */
  | { type: "RECONNECT_SERVER"; serverName: string }
  | { type: "DISCONNECT_SERVER"; serverName: string }
  /** Authenticate / re-authenticate: start a fresh OAuth flow for this server. */
  | { type: "AUTHORIZE_SERVER"; serverName: string }
  /** Clear authentication — the component asks for confirmation first. */
  | { type: "CLEAR_AUTH"; serverName: string }
  /** Enable / disable for good, written into the server's config file. */
  | { type: "SET_ENABLED"; serverName: string; enabled: boolean }
  /** Copy the authorization URL to the clipboard (OSC 52). */
  | { type: "COPY_URL"; url: string };

/** The panel's screens, in the order Claude Code's `/mcp` walks them. */
export type McpPanelView = "list" | "detail" | "tools" | "auth";

export interface McpManagerState {
  /** Cursor in the server list. */
  selectedIndex: number;
  viewMode: McpPanelView;
  /** Cursor inside the server's action menu. */
  menuIndex: number;
}

/** A key's answer: where the panel goes, and what it has to run. */
export interface McpManagerDecision {
  state: McpManagerState;
  effect: PendingEffect | null;
}

/** One flat row per server — what a key decision needs, and nothing else. */
export interface McpServerSummary {
  name: string;
  status: string;
  /** True for a server dialed over HTTP; OAuth actions are meaningless for a
   *  stdio server, whose credentials live in its `env`. */
  remote?: boolean;
  authState?: string;
  authUrl?: string;
  /** The machine cannot run an OAuth flow at all — nothing to offer. */
  authUnavailable?: boolean;
  /** Switched off in its config file (spec ecosystem/mcp.md「启用与禁用」). */
  disabled?: boolean;
  /** Has credentials this panel could clear / replace. */
  authenticated?: boolean;
  toolCount?: number;
}

export type McpMenuItemId =
  | "enable"
  | "disable"
  | "view-tools"
  | "authenticate"
  | "reauthenticate"
  | "clear-auth"
  | "reconnect"
  | "disconnect";

export interface McpMenuItem {
  id: McpMenuItemId;
  label: string;
}

/**
 * The action menu for one server, in Claude Code's order
 * (`MCPRemoteServerMenu.tsx:472-533`, `MCPStdioServerMenu.tsx:75-103`).
 *
 * Order carries meaning there and here: the first item is what the state is
 * asking for (a disabled server offers `Enable`, a server that never logged in
 * offers `Authenticate`), and everything destructive sits below it.
 * `Disconnect` is the one item Claude Code does not have: it is this panel's
 * session-scoped stop, kept next to the persistent `Disable` because telling
 * them apart is the user's decision, not ours.
 */
export const mcpServerMenu = (server: McpServerSummary): McpMenuItem[] => {
  const items: McpMenuItem[] = [];

  if (server.disabled) {
    items.push({ id: "enable", label: "Enable" });
  }
  if (!server.disabled && (server.toolCount ?? 0) > 0) {
    items.push({ id: "view-tools", label: "View tools" });
  }
  // Nothing to authenticate while the server is switched off: the flow dials,
  // the dial is skipped for a disabled server, and no URL would ever come out.
  if (!server.disabled && server.remote && !server.authUnavailable) {
    if (server.authenticated) {
      items.push({ id: "reauthenticate", label: "Re-authenticate" });
      items.push({ id: "clear-auth", label: "Clear authentication" });
    } else {
      items.push({ id: "authenticate", label: "Authenticate" });
      // A refused token is the one not-connected case where clearing helps: the
      // next dial then starts from no credentials instead of the same bad one
      // (spec ecosystem/mcp.md 场景 26).
      if (server.authState === "failed") {
        items.push({ id: "clear-auth", label: "Clear authentication" });
      }
    }
  }
  if (!server.disabled) {
    // Claude Code skips Reconnect for a server that is waiting on a login: a
    // redial re-answers 「需要授权」 and changes nothing.
    if (server.authState !== "required") {
      items.push({ id: "reconnect", label: "Reconnect" });
    }
    if (server.status === "connected") {
      items.push({ id: "disconnect", label: "Disconnect" });
    }
    items.push({ id: "disable", label: "Disable" });
  }

  return items;
};

/** Only the cursor moved: nothing for the panel to run. */
const moved = (state: McpManagerState): McpManagerDecision => ({
  state,
  effect: null,
});

const clamp = (value: number, max: number) => Math.max(0, Math.min(max, value));

/** The id of the menu item under the cursor. */
export const focusedMenuItem = (
  server: McpServerSummary,
  menuIndex: number,
): McpMenuItem | undefined => {
  const items = mcpServerMenu(server);
  return items[clamp(menuIndex, items.length - 1)];
};

/** What running one menu item does. */
const runMenuItem = (
  server: McpServerSummary,
  item: McpMenuItem | undefined,
  from: McpManagerState,
): McpManagerDecision => {
  if (!item) return moved(from);
  switch (item.id) {
    case "enable":
      return {
        state: { ...from, viewMode: "list", menuIndex: 0 },
        effect: { type: "SET_ENABLED", serverName: server.name, enabled: true },
      };
    case "disable":
      return {
        state: { ...from, viewMode: "list", menuIndex: 0 },
        effect: {
          type: "SET_ENABLED",
          serverName: server.name,
          enabled: false,
        },
      };
    case "view-tools":
      return moved({ ...from, viewMode: "tools", menuIndex: 0 });
    case "authenticate":
    case "reauthenticate":
      // The authorization screen is where the URL, the copy key and the paste
      // box live (`MCPRemoteServerMenu.tsx:347-385`), so choosing the item both
      // starts the flow and moves to it.
      return {
        state: { ...from, viewMode: "auth", menuIndex: 0 },
        effect: { type: "AUTHORIZE_SERVER", serverName: server.name },
      };
    case "clear-auth":
      return {
        state: from,
        effect: { type: "CLEAR_AUTH", serverName: server.name },
      };
    case "reconnect":
      return {
        state: from,
        effect: { type: "RECONNECT_SERVER", serverName: server.name },
      };
    case "disconnect":
      return {
        state: from,
        effect: { type: "DISCONNECT_SERVER", serverName: server.name },
      };
  }
};

/**
 * What `/mcp <args>` asked for (Claude Code's `[enable|disable [server-name]]`
 * plus `reconnect <name>`, `index.ts:3-10` / `mcp.tsx:63-84`).
 */
export type McpIntent = {
  action: "enable" | "disable" | "reconnect";
  /** The server named on the command line; absent means every server, which
   *  only `enable` / `disable` allow. */
  target?: string;
};

/**
 * Read the panel's intent out of a command line.
 *
 * Anything this does not recognise opens the panel with no intent — Claude Code
 * does the same (`/mcp foo` falls through to `<MCPSettings/>`, `mcp.tsx:63-84`),
 * and a bare `reconnect` has nobody to reconnect, so it lands on the list the
 * user can act from.
 */
export const parseMcpIntent = (
  args: string | undefined,
): McpIntent | undefined => {
  const parts = (args ?? "").trim().split(/\s+/).filter(Boolean);
  const [action, ...rest] = parts;
  if (action !== "enable" && action !== "disable" && action !== "reconnect") {
    return undefined;
  }
  const target = rest.join(" ").trim();
  if (!target && action === "reconnect") return undefined;
  return target ? { action, target } : { action };
};

export type McpManagerAction =
  | {
      type: "HANDLE_KEY";
      input: string;
      key: Key;
      serverCount: number;
      servers: McpServerSummary[];
    }
  /**
   * A digit key on a list: Claude Code's `Select` activates the nth item with
   * the nth digit, and the panel follows so both screens answer the same keys.
   */
  | { type: "RESET_MENU" };

export function mcpManagerReducer(
  state: McpManagerState,
  action: McpManagerAction,
): McpManagerDecision {
  switch (action.type) {
    case "RESET_MENU":
      return moved({ ...state, menuIndex: 0 });
    case "HANDLE_KEY": {
      const { input, key, serverCount, servers } = action;
      const server = servers[state.selectedIndex];
      const digit = /^[1-9]$/.test(input) ? Number(input) - 1 : undefined;

      if (state.viewMode === "list") {
        if (key.escape) return { state, effect: { type: "CANCEL" } };
        if (key.upArrow) {
          return moved({
            ...state,
            selectedIndex: clamp(state.selectedIndex - 1, serverCount - 1),
          });
        }
        if (key.downArrow) {
          return moved({
            ...state,
            selectedIndex: clamp(state.selectedIndex + 1, serverCount - 1),
          });
        }
        if (key.return) {
          return server
            ? moved({ ...state, viewMode: "detail", menuIndex: 0 })
            : moved(state);
        }
        if (digit !== undefined && digit < serverCount) {
          return moved({
            ...state,
            selectedIndex: digit,
            viewMode: "detail",
            menuIndex: 0,
          });
        }
        return moved(state);
      }

      if (state.viewMode === "detail") {
        // Esc goes back one level, exactly like Claude Code's `Select`
        // (`MCPStdioServerMenu.tsx:174-176`), and only the list closes the panel.
        if (key.escape) {
          return moved({ ...state, viewMode: "list", menuIndex: 0 });
        }
        if (!server) return moved({ ...state, viewMode: "list" });
        const items = mcpServerMenu(server);
        if (key.upArrow) {
          return moved({
            ...state,
            menuIndex: clamp(state.menuIndex - 1, items.length - 1),
          });
        }
        if (key.downArrow) {
          return moved({
            ...state,
            menuIndex: clamp(state.menuIndex + 1, items.length - 1),
          });
        }
        if (key.return) {
          return runMenuItem(
            server,
            items[clamp(state.menuIndex, items.length - 1)],
            state,
          );
        }
        if (digit !== undefined && digit < items.length) {
          return runMenuItem(server, items[digit], {
            ...state,
            menuIndex: digit,
          });
        }
        return moved(state);
      }

      if (state.viewMode === "tools") {
        if (key.escape) {
          return moved({ ...state, viewMode: "detail", menuIndex: 0 });
        }
        return moved(state);
      }

      // "auth": the pasted callback box owns the keyboard (the component routes
      // typing to it), so only the keys that mean something here are answered.
      if (key.escape) {
        return moved({ ...state, viewMode: "detail", menuIndex: 0 });
      }
      if (input === "c" && server?.authUrl) {
        return { state, effect: { type: "COPY_URL", url: server.authUrl } };
      }
      return moved(state);
    }
    default:
      return moved(state);
  }
}

export const initialMcpManagerState: McpManagerState = {
  selectedIndex: 0,
  viewMode: "list",
  menuIndex: 0,
};
