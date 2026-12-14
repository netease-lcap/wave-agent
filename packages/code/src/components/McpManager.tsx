import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Box, Text, useInput, usePaste } from "ink";
import type { Key } from "ink";
import { McpServerStatus, type McpOAuthClearResult } from "wave-agent-sdk";
// The授权文案 comes from the SDK's node-free constants entry: the settings page,
// the session rail badge and this panel must say the same sentence for the same
// state (spec ecosystem/mcp.md 场景 26 / 场景 28).
import {
  MCP_OAUTH_AUTH_FAILED_TEXT,
  MCP_OAUTH_AUTH_REQUIRED_TEXT,
  MCP_OAUTH_CLEARED_AND_REVOKED_TEXT,
  mcpOAuthClearedLocallyText,
  mcpOAuthPastePrompt,
  mcpOAuthPasteValidationError,
} from "wave-agent-sdk/constants";
import {
  focusedMenuItem,
  initialMcpManagerState,
  mcpManagerReducer,
  mcpServerMenu,
  type McpIntent,
  type McpManagerState,
  type McpServerSummary,
} from "../reducers/mcpManagerReducer.js";
import { openBrowser } from "../utils/browser.js";
import { setClipboardText } from "../utils/clipboard.js";

/**
 * How long the panel waits for the browser before telling the user to paste.
 *
 * Five minutes, the same window Claude Code's desktop app uses: long enough for
 * a password manager, an SSO hop and a 2FA prompt; short enough that a callback
 * nobody can receive stops looking like progress. The paste box is always on
 * screen anyway — this only changes the sentence under it.
 */
export const MCP_OAUTH_WAIT_TIMEOUT_MS = 5 * 60 * 1000;

export interface McpManagerProps {
  onCancel: () => void;
  servers: McpServerStatus[];
  onConnectServer: (serverName: string) => Promise<boolean>;
  /** Stop and dial again — the menu's `Reconnect` (not a no-op connect). */
  onReconnectServer: (serverName: string) => Promise<boolean>;
  onDisconnectServer: (serverName: string) => Promise<boolean>;
  /** Switch a server on/off for good, writing `disabled` into its config. */
  onSetServerEnabled: (
    serverName: string,
    enabled: boolean,
  ) => Promise<{ ok: boolean; error?: string }>;
  /** Authenticate / re-authenticate: drop the stored token and start a flow. */
  onAuthorizeServer: (serverName: string) => Promise<boolean>;
  /** Hand a pasted callback URL (or a bare code) to the running flow. */
  onCompleteAuthorization: (
    serverName: string,
    value: string,
  ) => Promise<boolean>;
  /** Revoke where the server allows it, then delete this machine's copy. */
  onClearAuthorization: (serverName: string) => Promise<McpOAuthClearResult>;
  /** What `/mcp enable|disable|reconnect` asked for (Claude Code's arguments). */
  intent?: McpIntent;
}

/**
 * The config as declared: `${VAR}` placeholders intact. `config` is the same
 * config resolved against the session env snapshot, so it can hold a token
 * (and depends on when it was read); the panel shows the declaration.
 */
const declaredConfig = (server: McpServerStatus) =>
  server.rawConfig ?? server.config;

/** The one URL the panel acts on: a flow is running and waiting for a human. */
const authorizationUrl = (server: McpServerStatus): string | undefined =>
  server.auth?.state === "required" ? server.auth.url : undefined;

/**
 * Could this server have been authorized with OAuth at all?
 *
 * Only a remote (HTTP) server: a stdio server carries its credentials in `env`
 * and has no browser in its model, so 「授权」/「清除授权」 would be menu items that
 * cannot mean anything.
 */
const isRemote = (server: McpServerStatus): boolean =>
  typeof declaredConfig(server)?.url === "string";

/** What the server brings, live when connected and from the snapshot when not. */
const toolsOf = (
  server: McpServerStatus,
): Array<{ name: string; description?: string }> =>
  server.tools ?? server.toolsFromCache ?? [];

/** Claude Code's group order for the list (`MCPListPanel.tsx` `SCOPE_ORDER`). */
const SCOPE_ORDER = ["project", "user", "plugin"];
const SCOPE_HEADINGS: Record<string, string> = {
  project: "Project MCPs",
  user: "User MCPs",
  plugin: "Plugin MCPs",
};

/**
 * One server's line: the word and the glyph Claude Code uses
 * (`MCPListPanel.tsx:284-320`), plus 「已禁用」 and 「未连接」 for the two states it
 * does not have.
 */
const statusView = (
  server: McpServerStatus,
): { icon: string; text: string; color: string } => {
  if (server.disabled) return { icon: "○", text: "disabled", color: "gray" };
  switch (server.auth?.state) {
    case "required":
    case "unavailable":
      // Not an error: a browser has to log in. A red ✗ would send the user to
      // debug a server that is fine.
      return { icon: "▲", text: "needs authentication", color: "yellow" };
    case "failed":
      return { icon: "✗", text: "failed", color: "red" };
  }
  switch (server.status) {
    case "connected":
      return { icon: "✓", text: "connected", color: "green" };
    case "connecting":
      return { icon: "⟳", text: "connecting…", color: "yellow" };
    case "reconnecting":
      return { icon: "⟳", text: "reconnecting…", color: "yellow" };
    case "error":
      return { icon: "✗", text: "failed", color: "red" };
    default:
      return { icon: "○", text: "disconnected", color: "gray" };
  }
};

export const McpManager: React.FC<McpManagerProps> = ({
  onCancel,
  servers,
  onConnectServer,
  onReconnectServer,
  onDisconnectServer,
  onSetServerEnabled,
  onAuthorizeServer,
  onCompleteAuthorization,
  onClearAuthorization,
  intent,
}) => {
  const [state, setState] = useState<McpManagerState>(initialMcpManagerState);
  /**
   * What the last key decided.
   *
   * Keys arrive faster than React re-renders (two arrows in one burst), so a
   * decision made against the render's `state` would be computed twice from the
   * same starting point and only move one row. The pending decision is the
   * source of truth between renders; `state` only exists to draw.
   */
  const latestState = useRef<McpManagerState>(initialMcpManagerState);

  /** The panel's own `URL >` line: the paste box Claude Code keeps on screen. */
  const [paste, setPaste] = useState("");
  const [pasteError, setPasteError] = useState<string | undefined>();
  /** Confirmation gate for 「清除授权」 — it deletes credentials, so ask. */
  const [clearTarget, setClearTarget] = useState<string | null>(null);
  /**
   * The URL whose 5 minutes ran out (not a boolean: a new flow carries a new
   * URL, so the timeout of the previous one cannot leak into it).
   */
  const [expiredUrl, setExpiredUrl] = useState<string | undefined>();
  const [copied, setCopied] = useState(false);
  /** One line of "what just happened" under the list (CC's completion line). */
  const [statusLine, setStatusLine] = useState<string | undefined>();
  /** URLs already handed to the browser, so one flow opens one tab. */
  const openedUrls = useRef<Set<string>>(new Set());

  /**
   * Sorted the way the list is drawn, and handed to the reducer as-is: a cursor
   * index means a row on screen, so both have to walk the same order.
   */
  const displayServers = useMemo(
    () =>
      [...servers].sort((a, b) => {
        const ga = SCOPE_ORDER.indexOf(a.scope ?? "");
        const gb = SCOPE_ORDER.indexOf(b.scope ?? "");
        const order =
          (ga === -1 ? SCOPE_ORDER.length : ga) -
          (gb === -1 ? SCOPE_ORDER.length : gb);
        return order !== 0 ? order : a.name.localeCompare(b.name);
      }),
    [servers],
  );

  const selectedServer = displayServers[state.selectedIndex];

  /** What the reducer needs to decide a key: one flat row per server. */
  const serverSummaries: McpServerSummary[] = useMemo(
    () =>
      displayServers.map((server) => ({
        name: server.name,
        status: server.status,
        remote: isRemote(server),
        authState: server.auth?.state,
        authUrl: authorizationUrl(server),
        authUnavailable: server.auth?.state === "unavailable",
        disabled: server.disabled === true,
        // A connected remote server answered without asking for credentials (or
        // after a login), so it is the one state where "authenticated" is
        // observable from here.
        authenticated: server.status === "connected",
        toolCount: toolsOf(server).length,
      })),
    [displayServers],
  );

  const authUrl = selectedServer ? authorizationUrl(selectedServer) : undefined;
  const waitExpired = authUrl !== undefined && expiredUrl === authUrl;

  const setViewMode = useCallback((viewMode: McpManagerState["viewMode"]) => {
    latestState.current = { ...latestState.current, viewMode, menuIndex: 0 };
    setState(latestState.current);
  }, []);

  const submitPaste = useCallback(() => {
    const serverName = selectedServer?.name;
    if (!serverName) return;
    const problem = mcpOAuthPasteValidationError(paste);
    if (problem) {
      setPasteError(problem);
      return;
    }
    const value = paste.trim();
    setPaste("");
    setPasteError(undefined);
    setStatusLine("已提交回调地址，正在完成授权…");
    void onCompleteAuthorization(serverName, value).then((ok) => {
      if (!ok) setStatusLine("这个回调地址没有完成授权，可以再试一次");
    });
  }, [onCompleteAuthorization, paste, selectedServer?.name]);

  const confirmClear = useCallback(() => {
    const serverName = clearTarget;
    setClearTarget(null);
    if (!serverName) return;
    void onClearAuthorization(serverName).then((result) => {
      // Only a revocation the authorization server confirmed may use 撤销:
      // with no revocation endpoint (or a refusal) the honest sentence is that
      // the local copy is gone and the grant may still be live.
      setStatusLine(
        !result.ok
          ? `清除授权失败：${result.error ?? "未知错误"}`
          : result.revoked
            ? MCP_OAUTH_CLEARED_AND_REVOKED_TEXT
            : (result.note ?? mcpOAuthClearedLocallyText(serverName)),
      );
    });
  }, [clearTarget, onClearAuthorization]);

  const startAuthorize = useCallback(
    (serverName: string) => {
      setClearTarget(null);
      setPaste("");
      setPasteError(undefined);
      setStatusLine(`Authenticating with ${serverName}…`);
      void onAuthorizeServer(serverName).then((ok) => {
        if (!ok) setStatusLine("没能发起授权，请稍后重试");
      });
    },
    [onAuthorizeServer],
  );

  const reconnect = useCallback(
    (serverName: string) => {
      setStatusLine(`Reconnecting to ${serverName}…`);
      void onReconnectServer(serverName).then((ok) => {
        if (ok) {
          setStatusLine(`Reconnected to ${serverName}.`);
          return;
        }
        // Claude Code's own wording for a redial that lands back on a login
        // (`utils/reconnectHelpers.tsx:18-48`): the fix is the Authenticate item,
        // not another redial.
        const server = servers.find((item) => item.name === serverName);
        setStatusLine(
          server?.auth?.state === "required"
            ? `${serverName} requires authentication. Use the 'Authenticate' option.`
            : `Failed to reconnect to ${serverName}.`,
        );
      });
    },
    [onReconnectServer, servers],
  );

  const setEnabled = useCallback(
    (serverName: string, enabled: boolean) => {
      void onSetServerEnabled(serverName, enabled).then((result) => {
        setStatusLine(
          result.ok
            ? `MCP server "${serverName}" ${enabled ? "enabled" : "disabled"}`
            : (result.error ??
                `Failed to ${enabled ? "enable" : "disable"} ${serverName}`),
        );
      });
    },
    [onSetServerEnabled],
  );

  // The one place a reducer decision becomes something outside this component.
  // Run from the key press itself, not from a later effect: the reducer answers
  // "what does this key mean", and that answer has to be applied in the same
  // event that asked for it — an effect would turn every key into a second
  // render pass and re-open a box the user already closed.
  const applyKey = useCallback(
    (input: string, key: Key) => {
      const decision = mcpManagerReducer(latestState.current, {
        type: "HANDLE_KEY",
        input,
        key,
        serverCount: displayServers.length,
        servers: serverSummaries,
      });
      if (decision.state !== latestState.current) {
        latestState.current = decision.state;
        setState(decision.state);
      }
      const effect = decision.effect;
      if (!effect) return;
      switch (effect.type) {
        case "CANCEL":
          onCancel();
          break;
        case "CONNECT_SERVER":
          void onConnectServer(effect.serverName);
          break;
        case "RECONNECT_SERVER":
          reconnect(effect.serverName);
          break;
        case "DISCONNECT_SERVER":
          void onDisconnectServer(effect.serverName);
          break;
        case "SET_ENABLED":
          setEnabled(effect.serverName, effect.enabled);
          break;
        case "AUTHORIZE_SERVER":
          startAuthorize(effect.serverName);
          break;
        case "CLEAR_AUTH":
          setClearTarget(effect.serverName);
          break;
        case "COPY_URL":
          // OSC 52: a copy without an external program. A terminal that drops
          // the escape sequence still shows the URL on screen.
          void setClipboardText(effect.url).then((ok) => {
            setCopied(ok);
            if (!ok) setStatusLine("复制失败：终端不支持剪贴板");
          });
          break;
      }
    },
    [
      displayServers.length,
      serverSummaries,
      onCancel,
      onConnectServer,
      onDisconnectServer,
      reconnect,
      setEnabled,
      startAuthorize,
    ],
  );

  // `(Copied!)` is a two-second state, like Claude Code's.
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  // `/mcp disable plane` carries work for the panel to do once, on arrival. A ref
  // keeps a re-render (or the intent staying in the reducer until the panel
  // closes) from running it twice.
  const intentRan = useRef(false);
  useEffect(() => {
    if (!intent || intentRan.current) return;
    intentRan.current = true;
    const names = intent.target
      ? [intent.target]
      : displayServers.map((server) => server.name);
    const enable = intent.action === "enable";
    const verb = enable ? "enabled" : "disabled";
    void (async () => {
      if (
        intent.target &&
        !displayServers.some((s) => s.name === intent.target)
      ) {
        setStatusLine(`MCP server "${intent.target}" not found`);
        return;
      }
      if (intent.action === "reconnect" && intent.target) {
        reconnect(intent.target);
        return;
      }
      let changed = 0;
      for (const name of names) {
        const server = displayServers.find((item) => item.name === name);
        // Already in the requested state: Claude Code reports that as such
        // instead of writing the config again (`mcp.tsx:33-40`).
        if (!server || server.disabled === !enable) continue;
        const result = await onSetServerEnabled(name, enable);
        if (result.ok) changed += 1;
        else
          setStatusLine(
            result.error ??
              `Failed to ${enable ? "enable" : "disable"} ${name}`,
          );
      }
      if (changed === 0) {
        setStatusLine(`All MCP servers are already ${verb}`);
      } else if (intent.target) {
        setStatusLine(`MCP server "${intent.target}" ${verb}`);
      } else {
        setStatusLine(
          `${enable ? "Enabled" : "Disabled"} ${changed} MCP server${
            changed === 1 ? "" : "s"
          }`,
        );
      }
    })();
  }, [intent, displayServers, onSetServerEnabled, reconnect]);

  // Open the browser once the authorization screen has a URL: the terminal
  // cannot show a login form, and opening it is what Authenticate does in
  // Claude Code. One tab per URL — a re-render is not a reason to open another.
  useEffect(() => {
    if (state.viewMode !== "auth" || !authUrl) return;
    if (openedUrls.current.has(authUrl)) return;
    openedUrls.current.add(authUrl);
    openBrowser(authUrl);
  }, [state.viewMode, authUrl]);

  // The 5-minute window: after it the callback is presumed unreachable and the
  // panel says so under the paste box. What it records is the URL it timed out
  // on, so a newer flow starts fresh.
  useEffect(() => {
    if (!authUrl) return;
    const timer = setTimeout(
      () => setExpiredUrl(authUrl),
      MCP_OAUTH_WAIT_TIMEOUT_MS,
    );
    return () => clearTimeout(timer);
  }, [authUrl]);

  // A flow that finished on its own (the browser reached the loopback port):
  // Claude Code prints `Authentication successful. Connected to x.` and leaves
  // the authorization screen; the panel stays open so the new state is visible.
  //
  // The reminder is a *set*, not an edge: `auth` stops being `required` the
  // moment the callback lands, while the server only turns `connected` once the
  // SDK's re-dial behind it lands — the two never arrive on the same render, so
  // an edge detector latched on the first of them and the panel then sat on the
  // authorization screen forever (seen on the real CLI: `/mcp` → Authenticate →
  // browser → still 「正在向授权服务器申请授权链接…」). Remembering the server
  // instead of the transition waits out that gap.
  const authState = selectedServer?.auth?.state;
  const selectedStatus = selectedServer?.status;
  const awaitingAuth = useRef(new Set<string>());
  useEffect(() => {
    if (!selectedServer) return;
    if (authState === "required" || authState === "failed") {
      awaitingAuth.current.add(selectedServer.name);
      return;
    }
    if (state.viewMode !== "auth") return;
    if (!awaitingAuth.current.has(selectedServer.name)) return;
    if (selectedStatus !== "connected") return;
    const name = selectedServer.name;
    awaitingAuth.current.delete(name);
    // One microtask later: this fires off a pushed status that several
    // components are already reacting to, and writing both values in the effect
    // body started a second render pass synchronously. The mark above is what
    // keeps it idempotent, not the nesting.
    queueMicrotask(() => {
      setStatusLine(`Authentication successful. Connected to ${name}.`);
      setViewMode("detail");
    });
  }, [selectedServer, authState, selectedStatus, state.viewMode, setViewMode]);

  useInput((input, key) => {
    // The authorization screen owns the keyboard: it is a text field, so every
    // printable key belongs to it. `c` is Claude Code's copy key there
    // (`MCPRemoteServerMenu.tsx:192-207`) and is answered as a copy rather than
    // typed, so the URL never grows a stray character.
    if (state.viewMode === "auth") {
      if (key.escape) {
        setPaste("");
        setPasteError(undefined);
        applyKey(input, key);
        return;
      }
      if (key.return) {
        submitPaste();
        return;
      }
      if (key.backspace || key.delete) {
        setPaste((prev) => prev.slice(0, -1));
        setPasteError(undefined);
        return;
      }
      if (key.ctrl || key.meta || key.tab) return;
      if (key.upArrow || key.downArrow || key.leftArrow || key.rightArrow) {
        return;
      }
      if (!input) return;
      if (input === "c" && authUrl && !copied) {
        applyKey(input, key);
        return;
      }
      setPaste((prev) => prev + input);
      setPasteError(undefined);
      return;
    }

    // 「清除授权」 asks first: y confirms, anything that reads as no cancels.
    if (clearTarget) {
      if (input === "y" || input === "Y") {
        confirmClear();
        return;
      }
      if (input === "n" || input === "N" || key.escape) {
        setClearTarget(null);
      }
      return;
    }

    applyKey(input, key);
  });

  // Bracketed paste: a callback URL is hundreds of characters, and typing it
  // into the box by hand is not a fallback anyone would use. InputBox hands the
  // paste channel over while an overlay owns the keyboard, so this hook gets the
  // whole chunk.
  usePaste(
    (text) => {
      if (state.viewMode !== "auth") return;
      setPaste((prev) => prev + text.replace(/[\r\n]+/g, ""));
      setPasteError(undefined);
    },
    { isActive: state.viewMode === "auth" },
  );

  if (displayServers.length === 0) {
    return (
      <Box
        flexDirection="column"
        borderStyle="single"
        borderColor="cyan"
        borderBottom={false}
        borderLeft={false}
        borderRight={false}
        paddingTop={1}
      >
        <Text color="cyan" bold>
          Manage MCP servers
        </Text>
        <Text>No MCP servers configured.</Text>
        <Text dimColor>
          Add one to .mcp.json in this project or to ~/.wave/mcp.json, then run
          /mcp again.
        </Text>
        <Text dimColor>Press Escape to close</Text>
      </Box>
    );
  }

  if (!selectedServer) {
    return (
      <Box flexDirection="column" paddingTop={1}>
        <Text color="cyan" bold>
          Manage MCP servers
        </Text>
        <Text dimColor>Press Escape to close</Text>
      </Box>
    );
  }

  const cfg = declaredConfig(selectedServer);
  const status = statusView(selectedServer);
  const tools = toolsOf(selectedServer);
  const menuItems = mcpServerMenu(serverSummaries[state.selectedIndex]);
  const focused = focusedMenuItem(
    serverSummaries[state.selectedIndex],
    state.menuIndex,
  );

  const shell = (children: React.ReactNode) => (
    <Box
      flexDirection="column"
      borderStyle="single"
      borderColor="cyan"
      borderBottom={false}
      borderLeft={false}
      borderRight={false}
      paddingTop={1}
      gap={1}
    >
      {children}
    </Box>
  );

  if (state.viewMode === "auth") {
    return shell(
      <>
        <Text color="cyan" bold>
          Authenticating with {selectedServer.name}…
        </Text>
        <Text dimColor>⟳ A browser window will open for authentication</Text>
        {authUrl ? (
          <Box flexDirection="column">
            <Box>
              <Text dimColor>
                If your browser doesn't open automatically, copy this URL
                manually{" "}
              </Text>
              {copied ? (
                <Text color="green">(Copied!)</Text>
              ) : (
                <Text dimColor>(c)</Text>
              )}
            </Box>
            {/* `wrap="hard"`: an authorization URL has no spaces, so the default
                wrap leaves it as one over-wide line the terminal breaks on its own —
                and Ink then erases one row where the screen used five, leaving the
                previous frame behind. */}
            <Text wrap="hard">{authUrl}</Text>
          </Box>
        ) : (
          <Text dimColor>
            {selectedServer.auth?.state === "failed"
              ? `${MCP_OAUTH_AUTH_FAILED_TEXT}：${selectedServer.auth.error ?? "原因未知"}`
              : "正在向授权服务器申请授权链接…"}
          </Text>
        )}
        <Box flexDirection="column" marginTop={1}>
          <Text dimColor>
            If the redirect page shows a connection error, paste the URL from
            your browser's address bar:
          </Text>
          <Box>
            <Text dimColor>URL {">"} </Text>
            <Text wrap="hard">{paste}</Text>
          </Box>
          {pasteError ? (
            <Text color="red">{pasteError}</Text>
          ) : waitExpired ? (
            <Text color="yellow">
              {mcpOAuthPastePrompt(selectedServer.name)}
            </Text>
          ) : null}
        </Box>
        <Text dimColor>
          Return here after authenticating in your browser. Press Esc to go
          back.
        </Text>
        {statusLine && <Text color="cyan">{statusLine}</Text>}
      </>,
    );
  }

  if (state.viewMode === "tools") {
    return shell(
      <>
        <Box>
          <Text color="cyan" bold>
            {selectedServer.name} · {tools.length} tools
          </Text>
        </Box>
        {tools.length === 0 ? (
          <Text dimColor>This server listed no tools.</Text>
        ) : (
          <Box flexDirection="column">
            {tools.map((tool) => (
              <Box key={tool.name} flexDirection="column">
                <Text>• {tool.name}</Text>
                {tool.description && <Text dimColor> {tool.description}</Text>}
              </Box>
            ))}
          </Box>
        )}
        {selectedServer.status !== "connected" &&
          selectedServer.toolsFromCache && (
            <Text dimColor>
              From the last successful connection on this machine.
            </Text>
          )}
        <Box marginTop={1}>
          <Text dimColor>Esc back</Text>
        </Box>
      </>,
    );
  }

  if (state.viewMode === "detail") {
    return shell(
      <>
        <Box>
          <Text color="cyan" bold>
            {selectedServer.name} MCP Server
          </Text>
        </Box>

        <Box flexDirection="column">
          <Text>
            <Text color="blue">Status:</Text>{" "}
            <Text color={status.color}>
              {status.icon} {status.text}
            </Text>
          </Text>
          {isRemote(selectedServer) && (
            <Text>
              <Text color="blue">Auth:</Text>{" "}
              <Text color={selectedStatus === "connected" ? "green" : "red"}>
                {selectedStatus === "connected"
                  ? "✓ authenticated"
                  : "✗ not authenticated"}
              </Text>
            </Text>
          )}
          {cfg.type && (
            <Text>
              <Text color="blue">Type:</Text> {cfg.type}
            </Text>
          )}
          {cfg.command && (
            <Text wrap="hard">
              <Text color="blue">Command:</Text> {cfg.command}
            </Text>
          )}
          {cfg.args && (
            <Text wrap="hard">
              <Text color="blue">Args:</Text> {cfg.args.join(" ")}
            </Text>
          )}
          {/* The resolved address, not the declaration: this line answers "where
              does this server connect to", and `${WAVE_PM_BASE_URL:-…}/mcp` reads
              as a broken config while the same process is already connected to
              the expanded URL. The host resolved it (`config`); doing it again
              here would drift from what the dial uses. `Command` / `Args` above
              stay declared on purpose — they can carry credentials
              (spec ecosystem/mcp.md 场景 7). */}
          {selectedServer.config.url && (
            <Text wrap="hard">
              <Text color="blue">URL:</Text> {selectedServer.config.url}
            </Text>
          )}
          {/* Unresolvable `${VAR}` keeps its placeholder, so say which one and
              why — Claude Code's wording for the same state. */}
          {selectedServer.missingEnvVars &&
            selectedServer.missingEnvVars.length > 0 && (
              <Text dimColor>
                Missing environment variables:{" "}
                {selectedServer.missingEnvVars.join(", ")}
              </Text>
            )}
          {selectedServer.capabilities && (
            <Text>
              <Text color="blue">Capabilities:</Text>{" "}
              {selectedServer.capabilities.join(", ")}
            </Text>
          )}
          <Text>
            <Text color="blue">Tools:</Text> {tools.length} tools
            {selectedStatus !== "connected" &&
              selectedServer.toolsFromCache && (
                <Text dimColor>
                  {" "}
                  (cached
                  {selectedServer.toolsCachedAt
                    ? ` · last connected ${new Date(
                        selectedServer.toolsCachedAt,
                      ).toLocaleTimeString()}`
                    : ""}
                  )
                </Text>
              )}
          </Text>
          {selectedServer.lastConnected && (
            <Text>
              <Text color="blue">Last connected:</Text>{" "}
              {new Date(selectedServer.lastConnected).toLocaleTimeString()}
            </Text>
          )}
          {selectedServer.disabled && (
            <Text color="gray">
              Switched off in its config file (`"disabled": true`). It is not
              dialed and brings no tools until you enable it.
            </Text>
          )}
          {selectedServer.error &&
            selectedServer.auth?.state !== "required" && (
              <Text>
                <Text color="red">Error:</Text> {selectedServer.error}
              </Text>
            )}
          {authState === "required" && (
            <Text color="yellow">
              {MCP_OAUTH_AUTH_REQUIRED_TEXT}（选择 Authenticate 打开授权链接）
            </Text>
          )}
          {authState === "failed" && (
            <Text color="yellow">
              {MCP_OAUTH_AUTH_FAILED_TEXT}：
              {selectedServer.auth?.error ?? "原因未知"}
            </Text>
          )}
          {authState === "unavailable" && (
            <Text color="yellow">
              {selectedServer.auth?.error ??
                "本机无法启动 OAuth 回调端口，登录完成不了"}
              ；可在 MCP 配置里用 oauth.callbackPort
              指定一个可监听的端口，或改用静态 Authorization 头 / 预签发令牌
            </Text>
          )}
        </Box>

        {cfg.env && Object.keys(cfg.env).length > 0 && (
          <Box flexDirection="column">
            <Text color="blue" bold>
              Environment Variables:
            </Text>
            <Box borderStyle="single" borderColor="blue" padding={1}>
              {Object.entries(cfg.env).map(([name, value]) => (
                <Text key={name} wrap="hard">
                  {name}={value}
                </Text>
              ))}
            </Box>
          </Box>
        )}

        <Box flexDirection="column">
          {menuItems.map((item, index) => (
            <Text
              key={item.id}
              color={index === state.menuIndex ? "cyan" : undefined}
              bold={index === state.menuIndex}
            >
              {index === state.menuIndex ? "▶ " : "  "}
              {index + 1}. {item.label}
            </Text>
          ))}
        </Box>

        {clearTarget && (
          <Box flexDirection="column">
            <Text color="yellow">清除 MCP 服务「{clearTarget}」的授权？</Text>
            <Text dimColor>
              清除后本机会删除这份凭据；授权服务器提供撤销端点时会一并撤销，否则服务端授权可能仍然有效。之后可以重新授权。
            </Text>
            <Text dimColor>y 确认 · n/Esc 取消</Text>
          </Box>
        )}

        {statusLine && <Text color="cyan">{statusLine}</Text>}

        <Box marginTop={1}>
          <Text dimColor>
            ↑/↓ navigate · Enter confirm{focused ? ` (${focused.label})` : ""} ·
            Esc back
          </Text>
        </Box>
      </>,
    );
  }

  // The list.
  let previousHeading: string | undefined;
  const rows = displayServers.map((server) => {
    const heading = SCOPE_HEADINGS[server.scope ?? ""];
    const start = heading !== undefined && heading !== previousHeading;
    previousHeading = heading;
    return { server, heading: start ? heading : undefined };
  });
  const anyFailed = displayServers.some(
    (server) => statusView(server).text === "failed",
  );

  return shell(
    <>
      <Box>
        <Text color="cyan" bold>
          Manage MCP servers
        </Text>
        <Text dimColor>
          {" "}
          · {displayServers.length}{" "}
          {displayServers.length === 1 ? "server" : "servers"}
        </Text>
      </Box>

      <Box flexDirection="column">
        {rows.map(({ server, heading }, index) => {
          const view = statusView(server);
          const selected = index === state.selectedIndex;
          return (
            <Box key={server.name} flexDirection="column">
              {heading && (
                <Text color="gray" dimColor>
                  {heading}
                </Text>
              )}
              <Text
                color={selected ? "black" : "white"}
                backgroundColor={selected ? "cyan" : undefined}
              >
                {selected ? "▶ " : "  "}
                {index + 1}. <Text color={view.color}>{view.icon}</Text>{" "}
                {server.name}
                <Text> · {view.text}</Text>
              </Text>
            </Box>
          );
        })}
      </Box>

      {anyFailed && <Text dimColor>※ Run wave --debug to see error logs</Text>}

      {clearTarget && (
        <Box flexDirection="column">
          <Text color="yellow">清除 MCP 服务「{clearTarget}」的授权？</Text>
          <Text dimColor>
            清除后本机会删除这份凭据；授权服务器提供撤销端点时会一并撤销，否则服务端授权可能仍然有效。之后可以重新授权。
          </Text>
          <Text dimColor>y 确认 · n/Esc 取消</Text>
        </Box>
      )}

      {statusLine && <Text color="cyan">{statusLine}</Text>}

      <Box marginTop={1}>
        <Text dimColor>↑/↓ navigate · Enter confirm · Esc cancel</Text>
      </Box>
    </>,
  );
};
