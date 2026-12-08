import { Key } from "ink";

/**
 * What a key asks the panel to do, on top of moving its cursor.
 *
 * The decision is part of the reducer's answer rather than state it stores: a
 * key press is an event, and the panel must react to it in that same event —
 * opening the paste box, or starting a flow, from a later effect would turn one
 * key press into a second render pass for no reason.
 */
export type PendingEffect =
  | { type: "CANCEL" }
  | { type: "CONNECT_SERVER"; serverName: string }
  | { type: "DISCONNECT_SERVER"; serverName: string }
  /** Authenticate / re-authenticate: start a fresh OAuth flow for this server. */
  | { type: "AUTHORIZE_SERVER"; serverName: string }
  /** Paste-the-callback: open the panel's own `URL >` line for this server. */
  | { type: "PASTE_AUTH"; serverName: string }
  /** Clear authentication — the component asks for confirmation first. */
  | { type: "CLEAR_AUTH"; serverName: string }
  /** Copy the authorization URL to the clipboard (OSC 52). */
  | { type: "COPY_URL"; url: string };

export interface McpManagerState {
  selectedIndex: number;
  viewMode: "list" | "detail";
}

/** A key's answer: where the panel goes, and what it has to run. */
export interface McpManagerDecision {
  state: McpManagerState;
  effect: PendingEffect | null;
}

export type McpManagerAction =
  | { type: "MOVE_UP"; serverCount: number }
  | { type: "MOVE_DOWN"; serverCount: number }
  | { type: "SET_VIEW_MODE"; viewMode: "list" | "detail" }
  | {
      type: "HANDLE_KEY";
      input: string;
      key: Key;
      serverCount: number;
      servers: Array<{
        name: string;
        status: string;
        /** True for a server dialed over HTTP; OAuth actions are meaningless
         *  for a stdio server, whose credentials live in its `env`. */
        remote?: boolean;
        authState?: string;
        authUrl?: string;
        /** The machine cannot run an OAuth flow at all — nothing to offer. */
        authUnavailable?: boolean;
      }>;
    };

/** Only the cursor moved: nothing for the panel to run. */
const moved = (state: McpManagerState): McpManagerDecision => ({
  state,
  effect: null,
});

export function mcpManagerReducer(
  state: McpManagerState,
  action: McpManagerAction,
): McpManagerDecision {
  switch (action.type) {
    case "MOVE_UP":
      return moved({
        ...state,
        selectedIndex: Math.max(0, state.selectedIndex - 1),
      });
    case "MOVE_DOWN":
      return moved({
        ...state,
        selectedIndex: Math.min(
          action.serverCount - 1,
          state.selectedIndex + 1,
        ),
      });
    case "SET_VIEW_MODE":
      return moved({ ...state, viewMode: action.viewMode });
    case "HANDLE_KEY": {
      const { input, key, serverCount, servers } = action;

      if (key.return) {
        if (state.viewMode === "list") {
          return moved({ ...state, viewMode: "detail" });
        }
        return moved(state);
      }

      if (key.escape) {
        if (state.viewMode === "detail") {
          return moved({ ...state, viewMode: "list" });
        }
        return { state, effect: { type: "CANCEL" } };
      }

      if (key.upArrow) {
        return moved({
          ...state,
          selectedIndex: Math.max(0, state.selectedIndex - 1),
        });
      }

      if (key.downArrow) {
        return moved({
          ...state,
          selectedIndex: Math.min(serverCount - 1, state.selectedIndex + 1),
        });
      }

      // Hotkeys for server actions
      const server = servers[state.selectedIndex];

      // `a` — Authenticate / Re-authenticate.
      //
      // The one key that has to work in *both* 「需要授权」 and 「授权失败」: those
      // two states are exactly where the stored token is what the server is
      // refusing, so a plain redial (`c`) comes back with the same 401 and no
      // way forward. Asking for a fresh flow is the only action that helps, and
      // it is what Claude Code calls Authenticate / Re-authenticate.
      if (input === "a") {
        if (server?.remote && !server.authUnavailable) {
          return {
            state,
            effect: { type: "AUTHORIZE_SERVER", serverName: server.name },
          };
        }
        return moved(state);
      }

      // `p` — paste the callback URL. The browser may be on another machine, or
      // simply unable to reach this host's loopback port; the code it carries is
      // still good. Claude Code's `URL >` box, moved into the panel.
      if (input === "p") {
        if (
          server?.remote &&
          (server.authState === "required" || server.authState === "failed")
        ) {
          return {
            state,
            effect: { type: "PASTE_AUTH", serverName: server.name },
          };
        }
        return moved(state);
      }

      // `x` — clear authentication (confirmed by the component before it runs).
      if (input === "x") {
        if (server?.remote && !server.authUnavailable) {
          return {
            state,
            effect: { type: "CLEAR_AUTH", serverName: server.name },
          };
        }
        return moved(state);
      }

      if (input === "c") {
        // Copying the authorization link owns `c` while one is pending — the
        // same key Claude Code's authorization screen uses. Connecting is the
        // other meaning of `c` and cannot do anything in that state anyway: a
        // redial re-emits 「需要授权」 with the same URL.
        if (server?.authUrl) {
          return {
            state,
            effect: { type: "COPY_URL", url: server.authUrl },
          };
        }
        if (
          server &&
          (server.status === "disconnected" ||
            server.status === "error" ||
            server.status === "reconnecting")
        ) {
          return {
            state,
            effect: { type: "CONNECT_SERVER", serverName: server.name },
          };
        }
        return moved(state);
      }

      if (input === "d") {
        if (server && server.status === "connected") {
          return {
            state,
            effect: {
              type: "DISCONNECT_SERVER",
              serverName: server.name,
            },
          };
        }
        return moved(state);
      }

      return moved(state);
    }
    default:
      return moved(state);
  }
}
