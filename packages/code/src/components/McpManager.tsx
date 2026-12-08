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
  MCP_OAUTH_AUTH_REQUIRED_BADGE_TEXT,
  MCP_OAUTH_AUTH_REQUIRED_TEXT,
  MCP_OAUTH_CLEARED_AND_REVOKED_TEXT,
  mcpOAuthClearedLocallyText,
  mcpOAuthPastePrompt,
  mcpOAuthPasteValidationError,
} from "wave-agent-sdk/constants";
import {
  mcpManagerReducer,
  type McpManagerState,
} from "../reducers/mcpManagerReducer.js";
import { openBrowser } from "../commands/mcp.js";
import { setClipboardText } from "../utils/clipboard.js";

/**
 * How long the panel waits for the browser before telling the user to paste.
 *
 * Five minutes, the same window Claude Code's desktop app uses: long enough for
 * a password manager, an SSO hop and a 2FA prompt; short enough that a callback
 * nobody can receive stops looking like progress.
 */
export const MCP_OAUTH_WAIT_TIMEOUT_MS = 5 * 60 * 1000;

export interface McpManagerProps {
  onCancel: () => void;
  servers: McpServerStatus[];
  onConnectServer: (serverName: string) => Promise<boolean>;
  onDisconnectServer: (serverName: string) => Promise<boolean>;
  /** Authenticate / re-authenticate: drop the stored token and start a flow. */
  onAuthorizeServer: (serverName: string) => Promise<boolean>;
  /** Hand a pasted callback URL (or a bare code) to the running flow. */
  onCompleteAuthorization: (
    serverName: string,
    value: string,
  ) => Promise<boolean>;
  /** Revoke where the server allows it, then delete this machine's copy. */
  onClearAuthorization: (serverName: string) => Promise<McpOAuthClearResult>;
}

const initialState: McpManagerState = {
  selectedIndex: 0,
  viewMode: "list",
};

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
 * and has no browser in its model, so 「授权」/「清除授权」 would be buttons that
 * cannot mean anything.
 */
const isRemote = (server: McpServerStatus): boolean =>
  typeof declaredConfig(server)?.url === "string";

export const McpManager: React.FC<McpManagerProps> = ({
  onCancel,
  servers,
  onConnectServer,
  onDisconnectServer,
  onAuthorizeServer,
  onCompleteAuthorization,
  onClearAuthorization,
}) => {
  const [state, setState] = useState<McpManagerState>(initialState);
  /**
   * What the last key decided.
   *
   * Keys arrive faster than React re-renders (two arrows in one burst), so a
   * decision made against the render's `state` would be computed twice from the
   * same starting point and only move one row. The pending decision is the
   * source of truth between renders; `state` only exists to draw.
   */
  const latestState = useRef<McpManagerState>(initialState);

  /** The panel's own `URL >` line (D2): the paste box Claude Code opens. */
  const [paste, setPaste] = useState<{
    serverName: string;
    value: string;
    error?: string;
  } | null>(null);
  /** Confirmation gate for 「清除授权」 — it deletes credentials, so ask. */
  const [clearTarget, setClearTarget] = useState<string | null>(null);
  /**
   * The URL whose 5 minutes ran out (not a boolean: a new flow carries a new
   * URL, so the timeout of the previous one cannot leak into it).
   */
  const [expiredUrl, setExpiredUrl] = useState<string | undefined>();
  const [copyState, setCopyState] = useState<"copied" | "failed" | undefined>();
  /** One line of "what just happened" under the list (copy / clear outcomes). */
  const [statusLine, setStatusLine] = useState<string | undefined>();
  /** URLs already handed to the browser, so one flow opens one tab. */
  const openedUrls = useRef<Set<string>>(new Set());

  const selectedServer =
    servers.length > 0 && state.selectedIndex < servers.length
      ? servers[state.selectedIndex]
      : undefined;

  /**
   * The URL waiting for a human, and the server it belongs to.
   *
   * Derived from the server's own state, not remembered here: "a flow is
   * waiting" is exactly `auth.state === "required"`, and keeping a second copy
   * meant clearing it in an effect every time the server connected.
   */
  const awaitingUrl = selectedServer
    ? authorizationUrl(selectedServer)
    : undefined;
  const awaitingServer = awaitingUrl ? selectedServer?.name : undefined;
  /** The browser is presumed unreachable once this flow's window has passed. */
  const waitExpired = awaitingUrl !== undefined && expiredUrl === awaitingUrl;

  /** What the reducer needs to decide a key: one flat row per server. */
  const serverSummaries = useMemo(
    () =>
      servers.map((server) => ({
        name: server.name,
        status: server.status,
        remote: isRemote(server),
        authState: server.auth?.state,
        authUrl: authorizationUrl(server),
        authUnavailable: server.auth?.state === "unavailable",
      })),
    [servers],
  );

  const submitPaste = useCallback(() => {
    if (!paste) return;
    const problem = mcpOAuthPasteValidationError(paste.value);
    if (problem) {
      setPaste((prev) => (prev ? { ...prev, error: problem } : prev));
      return;
    }
    const { serverName } = paste;
    const value = paste.value.trim();
    setPaste(null);
    setStatusLine("已提交回调地址，正在完成授权…");
    void onCompleteAuthorization(serverName, value).then((ok) => {
      if (!ok) {
        setStatusLine("这个回调地址没有完成授权，可以再按 p 粘贴一次");
      }
    });
  }, [onCompleteAuthorization, paste]);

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
      setPaste(null);
      setClearTarget(null);
      setStatusLine("正在向授权服务器申请授权链接…");
      void onAuthorizeServer(serverName).then((ok) => {
        if (!ok) {
          setStatusLine(
            `没能发起授权：可在终端执行 wave mcp login ${serverName} 完成登录`,
          );
        }
      });
    },
    [onAuthorizeServer],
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
        serverCount: servers.length,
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
        case "DISCONNECT_SERVER":
          void onDisconnectServer(effect.serverName);
          break;
        case "AUTHORIZE_SERVER":
          startAuthorize(effect.serverName);
          break;
        case "PASTE_AUTH":
          setClearTarget(null);
          setPaste({ serverName: effect.serverName, value: "" });
          break;
        case "CLEAR_AUTH":
          setPaste(null);
          setClearTarget(effect.serverName);
          break;
        case "COPY_URL":
          // OSC 52: the same channel `wave mcp login` leaves the URL on. A
          // terminal that drops it still shows the URL on screen.
          void setClipboardText(effect.url).then((ok) =>
            setCopyState(ok ? "copied" : "failed"),
          );
          break;
      }
    },
    [
      servers.length,
      serverSummaries,
      onCancel,
      onConnectServer,
      onDisconnectServer,
      startAuthorize,
    ],
  );

  useEffect(() => {
    if (!copyState) return;
    const timer = setTimeout(() => setCopyState(undefined), 2000);
    return () => clearTimeout(timer);
  }, [copyState]);

  // Open the browser the moment a flow has a URL: the terminal cannot show a
  // login form, and opening it is what Claude Code's Authenticate does. One tab
  // per URL — a re-render is not a reason to open another.
  useEffect(() => {
    if (!awaitingUrl || openedUrls.current.has(awaitingUrl)) return;
    openedUrls.current.add(awaitingUrl);
    openBrowser(awaitingUrl);
  }, [awaitingUrl]);

  // The 5-minute window: after it the callback is presumed unreachable and the
  // panel points at what to do instead (paste the address the browser ended on).
  // What it records is the URL it timed out on, so a newer flow starts fresh.
  useEffect(() => {
    if (!awaitingUrl) return;
    const timer = setTimeout(
      () => setExpiredUrl(awaitingUrl),
      MCP_OAUTH_WAIT_TIMEOUT_MS,
    );
    return () => clearTimeout(timer);
  }, [awaitingUrl]);

  const formatTime = (timestamp: number): string => {
    return new Date(timestamp).toLocaleTimeString();
  };

  const getStatusColor = (status: string): string => {
    switch (status) {
      case "connected":
        return "green";
      case "connecting":
        return "yellow";
      case "error":
        return "red";
      default:
        return "gray";
    }
  };

  const getStatusIcon = (status: string): string => {
    switch (status) {
      case "connected":
        return "✓";
      case "connecting":
        return "⟳";
      case "error":
        return "✗";
      default:
        return "○";
    }
  };

  /**
   * 「需要授权」在终端里的呈现。
   *
   * The status is `error` under the hood, but nothing is broken: a browser has
   * to log in. Drawing it as a red ✗ would tell the user to go debug a server
   * that is fine, and — worse — the panel would offer only "c to connect", which
   * redials into the same 401 forever. The actions that actually work are in the
   * panel now (a = 授权/重新授权, p = 粘贴回调, c = 复制链接), and the hint names
   * them; `wave mcp login` stays as the fallback for the one state that cannot be
   * solved here (`unavailable` — no loopback port on this machine).
   */
  const authBadge = (
    server: McpServerStatus,
  ):
    | { color: string; icon: string; hint: string; label: string }
    | undefined => {
    const url = authorizationUrl(server);
    if (url) {
      return {
        color: "yellow",
        icon: "▲",
        label: MCP_OAUTH_AUTH_REQUIRED_BADGE_TEXT,
        hint: waitExpired
          ? mcpOAuthPastePrompt(server.name) + "（p 粘贴回调地址）"
          : `需要授权：在浏览器打开下面的授权链接完成登录（c 复制链接 · p 粘贴回调地址 · x 清除授权）`,
      };
    }
    if (server.auth?.state === "required") {
      return {
        color: "yellow",
        icon: "▲",
        label: MCP_OAUTH_AUTH_REQUIRED_BADGE_TEXT,
        hint: `${MCP_OAUTH_AUTH_REQUIRED_TEXT}（a 发起授权）`,
      };
    }
    if (server.auth?.state === "unavailable") {
      return {
        color: "yellow",
        icon: "!",
        label: MCP_OAUTH_AUTH_REQUIRED_BADGE_TEXT,
        hint: `${
          server.auth.error ??
          server.error ??
          "本机无法启动 OAuth 回调端口，登录完成不了"
        }；可在一台能开浏览器的机器上执行 wave mcp login ${server.name}`,
      };
    }
    if (server.auth?.state === "failed") {
      return {
        color: "yellow",
        icon: "▲",
        label: MCP_OAUTH_AUTH_FAILED_TEXT,
        hint: `${MCP_OAUTH_AUTH_FAILED_TEXT}：${
          server.auth.error ?? "原因未知"
        }；按 a 重新授权，或按 p 粘贴回调地址`,
      };
    }
    return undefined;
  };

  useInput((input, key) => {
    // The paste box owns the keyboard while it is open — it is a text field, so
    // every printable key belongs to it, not to the list's hotkeys.
    if (paste) {
      if (key.escape) {
        setPaste(null);
        return;
      }
      if (key.return) {
        submitPaste();
        return;
      }
      if (key.backspace || key.delete) {
        setPaste((prev) =>
          prev
            ? { ...prev, value: prev.value.slice(0, -1), error: undefined }
            : prev,
        );
        return;
      }
      if (key.ctrl || key.meta || key.tab) return;
      if (key.upArrow || key.downArrow || key.leftArrow || key.rightArrow) {
        return;
      }
      if (input) {
        setPaste((prev) =>
          prev
            ? { ...prev, value: prev.value + input, error: undefined }
            : prev,
        );
      }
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
      if (!paste) return;
      const cleaned = text.replace(/[\r\n]+/g, "");
      setPaste((prev) =>
        prev
          ? { ...prev, value: prev.value + cleaned, error: undefined }
          : prev,
      );
    },
    { isActive: paste !== null },
  );

  const renderWaiting = (server: McpServerStatus) => {
    const waiting = awaitingServer === server.name;
    return (
      <Box flexDirection="column">
        <Text dimColor>
          {waiting
            ? "等待浏览器完成登录…（5 分钟内没回来就按 p 粘贴回调地址）"
            : ""}
        </Text>
      </Box>
    );
  };

  if (state.viewMode === "detail" && selectedServer) {
    const cfg = declaredConfig(selectedServer);
    const badge = authBadge(selectedServer);
    return (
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
        <Box>
          <Text color="cyan" bold>
            MCP Server Details: {selectedServer.name}
          </Text>
        </Box>

        <Box flexDirection="column" gap={1}>
          <Box>
            <Text>
              <Text color="blue">Status:</Text>{" "}
              <Text
                color={badge?.color ?? getStatusColor(selectedServer.status)}
              >
                {badge?.icon ?? getStatusIcon(selectedServer.status)}{" "}
                {badge ? badge.label : selectedServer.status}
              </Text>
            </Text>
          </Box>
          {selectedServer.config.type && (
            <Box>
              <Text>
                <Text color="blue">Type:</Text> {selectedServer.config.type}
              </Text>
            </Box>
          )}
          <Box>
            <Text>
              <Text color="blue">Command:</Text> {cfg.command}
            </Text>
          </Box>
          {selectedServer.originalUrl && (
            <Box>
              <Text>
                <Text color="blue">URL:</Text> {selectedServer.originalUrl}
              </Text>
            </Box>
          )}
          {cfg.args && (
            <Box>
              <Text>
                <Text color="blue">Args:</Text> {cfg.args.join(" ")}
              </Text>
            </Box>
          )}
          {selectedServer.toolCount !== undefined && (
            <Box>
              <Text>
                <Text color="blue">Tools:</Text> {selectedServer.toolCount}{" "}
                tools
              </Text>
            </Box>
          )}
          {/* Not connected yet (the automatic dial may still be running): the
              tool list comes from the local snapshot of the last successful
              connection, and says so. */}
          {selectedServer.status !== "connected" &&
            selectedServer.toolsFromCache && (
              <Box>
                <Text>
                  <Text color="blue">Tools:</Text>{" "}
                  {selectedServer.toolsFromCache.length} tools{" "}
                  <Text color="gray" dimColor>
                    (cached
                    {selectedServer.toolsCachedAt
                      ? ` · last connected ${formatTime(selectedServer.toolsCachedAt)}`
                      : ""}
                    )
                  </Text>
                </Text>
              </Box>
            )}
          {selectedServer.capabilities && (
            <Box>
              <Text>
                <Text color="blue">Capabilities:</Text>{" "}
                {selectedServer.capabilities.join(", ")}
              </Text>
            </Box>
          )}
          {selectedServer.lastConnected && (
            <Box>
              <Text>
                <Text color="blue">Last Connected:</Text>{" "}
                {formatTime(selectedServer.lastConnected)}
              </Text>
            </Box>
          )}
          {badge ? (
            <Box>
              <Text color="yellow">{badge.hint}</Text>
            </Box>
          ) : (
            selectedServer.error && (
              <Box>
                <Text>
                  <Text color="red">Error:</Text> {selectedServer.error}
                </Text>
              </Box>
            )
          )}
          {authorizationUrl(selectedServer) && (
            <Box flexDirection="column">
              <Text color="blue">Authorize URL:</Text>
              <Text>{authorizationUrl(selectedServer)}</Text>
            </Box>
          )}
        </Box>

        {selectedServer.config.env &&
          Object.keys(selectedServer.config.env).length > 0 && (
            <Box flexDirection="column" marginTop={1}>
              <Text color="blue" bold>
                Environment Variables:
              </Text>
              <Box borderStyle="single" borderColor="blue" padding={1}>
                {Object.entries(selectedServer.config.env).map(
                  ([key, value]) => (
                    <Text key={key}>
                      {key}={value}
                    </Text>
                  ),
                )}
              </Box>
            </Box>
          )}

        {renderWaiting(selectedServer)}
        {statusLine && <Text color="cyan">{statusLine}</Text>}
        {copyState && (
          <Text color={copyState === "copied" ? "green" : "red"}>
            {copyState === "copied"
              ? "授权链接已复制"
              : "复制失败：终端不支持剪贴板"}
          </Text>
        )}

        <Box marginTop={1}>
          <Text dimColor>
            {isRemote(selectedServer) &&
            selectedServer.auth?.state !== "unavailable"
              ? "a to authorize · "
              : ""}
            {authorizationUrl(selectedServer) ? "c to copy link · " : ""}
            {isRemote(selectedServer) &&
            (selectedServer.auth?.state === "required" ||
              selectedServer.auth?.state === "failed")
              ? "p to paste callback · "
              : ""}
            {isRemote(selectedServer) &&
            selectedServer.auth?.state !== "unavailable"
              ? "x to clear auth · "
              : ""}
            {selectedServer.status === "disconnected" ||
            selectedServer.status === "error"
              ? "c to connect · "
              : ""}
            {selectedServer.status === "connected" ? "d to disconnect · " : ""}
            Esc to go back
          </Text>
        </Box>
      </Box>
    );
  }

  if (servers.length === 0) {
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
        <Text>No MCP servers configured</Text>
        <Text dimColor>
          Create a .mcp.json file in your project root to add servers
        </Text>
        <Text dimColor>Press Escape to close</Text>
      </Box>
    );
  }

  const selectedBadge = selectedServer ? authBadge(selectedServer) : undefined;

  return (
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
      <Box>
        <Text color="cyan" bold>
          Manage MCP servers
        </Text>
      </Box>
      <Text dimColor>Select a server to view details</Text>

      {servers.map((server, index) => {
        const cfg = declaredConfig(server);
        const badge = authBadge(server);
        return (
          <Box key={server.name} flexDirection="column">
            <Text
              color={index === state.selectedIndex ? "black" : "white"}
              backgroundColor={
                index === state.selectedIndex ? "cyan" : undefined
              }
            >
              {index === state.selectedIndex ? "▶ " : "  "}
              {index + 1}.{" "}
              <Text color={badge?.color ?? getStatusColor(server.status)}>
                {badge?.icon ?? getStatusIcon(server.status)}
              </Text>{" "}
              {server.name}
              {badge && <Text> {badge.label}</Text>}
              {server.status === "connected" && server.toolCount && (
                <Text color="green"> · {server.toolCount} tools</Text>
              )}
              {server.status !== "connected" && server.toolsFromCache && (
                <Text color="gray" dimColor>
                  {" "}
                  · {server.toolsFromCache.length} tools (cached)
                </Text>
              )}
            </Text>
            {index === state.selectedIndex && (
              <Box marginLeft={4} flexDirection="column">
                {cfg.command ? (
                  <Text color="gray" dimColor>
                    {cfg.command}
                    {cfg.args ? ` ${cfg.args.join(" ")}` : ""}
                  </Text>
                ) : server.originalUrl ? (
                  <Text color="gray" dimColor>
                    {server.originalUrl}
                  </Text>
                ) : null}
                {server.lastConnected && (
                  <Text color="gray" dimColor>
                    Last connected: {formatTime(server.lastConnected)}
                  </Text>
                )}
              </Box>
            )}
          </Box>
        );
      })}

      {selectedBadge && <Text color="yellow">{selectedBadge.hint}</Text>}

      {selectedServer && authorizationUrl(selectedServer) && (
        <Box flexDirection="column">
          <Text color="blue">
            {"Authorize URL: "}
            <Text>{authorizationUrl(selectedServer)}</Text>
          </Text>
          {copyState && (
            <Text color={copyState === "copied" ? "green" : "red"}>
              {copyState === "copied"
                ? "授权链接已复制"
                : "复制失败：终端不支持剪贴板"}
            </Text>
          )}
        </Box>
      )}

      {awaitingServer && !paste && (
        <Text dimColor>
          等待 {awaitingServer} 的浏览器回调…
          {waitExpired ? "（超时：按 p 粘贴地址栏里的回调地址）" : ""}
        </Text>
      )}

      {paste && (
        <Box flexDirection="column">
          <Text color="cyan">
            {"URL > "}
            <Text>{paste.value}</Text>
          </Text>
          {paste.error ? (
            <Text color="red">{paste.error}</Text>
          ) : (
            <Text dimColor>
              粘贴浏览器最后停在的那条完整地址，Enter 提交 · Esc 取消
            </Text>
          )}
        </Box>
      )}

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
          ↑/↓ to select · Enter to view ·{" "}
          {selectedServer &&
          isRemote(selectedServer) &&
          selectedServer.auth?.state !== "unavailable"
            ? "a to authorize · "
            : ""}
          {selectedServer && authorizationUrl(selectedServer)
            ? "c to copy link · "
            : ""}
          {selectedServer &&
          isRemote(selectedServer) &&
          (selectedServer.auth?.state === "required" ||
            selectedServer.auth?.state === "failed")
            ? "p to paste callback · "
            : ""}
          {selectedServer &&
          isRemote(selectedServer) &&
          selectedServer.auth?.state !== "unavailable"
            ? "x to clear auth · "
            : ""}
          {selectedServer &&
          !authorizationUrl(selectedServer) &&
          (selectedServer.status === "disconnected" ||
            selectedServer.status === "error")
            ? "c to connect · "
            : ""}
          {selectedServer?.status === "connected" ? "d to disconnect · " : ""}
          Esc to close
        </Text>
      </Box>
    </Box>
  );
};
