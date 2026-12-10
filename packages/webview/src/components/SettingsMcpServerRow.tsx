/**
 * One MCP server row that owns the OAuth authorization interaction.
 *
 * Why the row and not the list: the authorization state machine is per server
 * (a waiting window, a paste box, a confirm dialog), and the status text it
 * shows lives in the row's info column while the buttons it drives live in the
 * row's action column. One component for both halves is the only way they stay
 * in step.
 *
 * The flow is Claude Code's desktop one, adapted to a loopback redirect:
 *   required → 去授权/重新授权 → 等待浏览器… (5 min) → 转粘贴回调 → 连上
 * with 「清除授权」 available whenever the server is one we could have signed in
 * to (spec ecosystem/mcp.md 场景 28).
 */

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { McpServerStatus } from "../types";
import {
  MCP_OAUTH_ACTIONS_SCOPE_TEXT,
  MCP_OAUTH_AUTH_FAILED_TEXT,
  MCP_OAUTH_AUTH_REQUIRED_TEXT,
  MCP_OAUTH_CLEARED_AND_REVOKED_TEXT,
  MCP_OAUTH_OPEN_DOMAIN_DETAIL_TEXT,
  mcpOAuthClearedLocallyText,
  mcpOAuthOpenDomainConfirm,
  mcpOAuthPastePrompt,
  mcpOAuthPasteValidationError,
} from "wave-agent-sdk/constants";
import { useHostMessage } from "../utils/useHostMessage";
import { ConfirmDialog } from "./ConfirmDialog";
import { copyTextToClipboard } from "../utils/clipboard";

/**
 * How long the panel waits for the browser before offering the paste box.
 *
 * Five minutes, the same window Claude Code's desktop app uses: long enough for
 * a password manager, an SSO redirect and a 2FA prompt, short enough that a
 * redirect nobody can receive stops being a silent spinner.
 */
export const MCP_OAUTH_WAIT_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * 从连接器卡点进来时那行描边留多久。够看见、不碍事：不改变任何布局，只是让
 * 「点的是这台」有个落点（spec ecosystem/mcp.md 场景 36）。
 */
const HIGHLIGHT_MS = 2_400;

export interface SettingsMcpServerRowProps {
  server: McpServerStatus;
  configLabel: string;
  vscode?: { postMessage: (msg: unknown) => void };
  connecting: boolean;
  isEditable: boolean;
  /**
   * 从「这台服务器」的入口进来（会话侧栏连接器卡那一行，spec ecosystem/mcp.md
   * 场景 36）：滚进视口并短暂描边，用户不用在整列里自己找这一行。
   */
  focused?: boolean;
  /** Hostnames the user already agreed to open an authorization page on. */
  trustedHosts: string[];
  onTrustHost: (hostname: string) => void;
  onConnect: () => void;
  onDisconnect: () => void;
  onEdit: () => void;
  onRemove: () => void;
}

/**
 * Is `raw` something we can hand to the SDK as "the browser came back"?
 *
 * The rules live in the SDK (`mcpOAuthPasteValidationError`), because the
 * terminal panel has a `URL >` box too and the two must reject the same input
 * for the same reason. Re-exported under this name for the panel's callers.
 */
export const validatePastedAuthorization = mcpOAuthPasteValidationError;

/**
 * What to say under a row whose config still holds `${VAR}`.
 *
 * The host tried to expand it and could not (unset variable, no `:-default`),
 * so the placeholder stayed in place rather than becoming an empty string —
 * which is correct for the dial, but leaves the address line reading like a
 * config error. Naming the variables turns "why is there a template here" into
 * "set these two keys". Claude Code ships the same sentence before its
 * validation warning (`Missing environment variables: X`).
 */
export function missingEnvVarsText(names: string[]): string {
  return `缺少环境变量：${names.join("、")}（占位符未展开，可在 settings.json 的 env 里补上）`;
}

/**
 * May this authorization URL be opened without asking first?
 *
 * `https:` only, with the loopback exception every native OAuth client needs:
 * an authorization server running on this machine (`http://127.0.0.1:9000/…`)
 * is not a downgrade — the connection never leaves the host. Everything else
 * over plain http would put the user's credentials on the wire, and the URL came
 * from a config file that may be a hostile repository's.
 */
export function authorizationUrlRejection(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "授权地址无法解析，已拒绝打开";
  }
  if (parsed.protocol === "https:") return undefined;
  const loopback =
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "localhost" ||
    parsed.hostname === "[::1]" ||
    parsed.hostname === "::1";
  if (parsed.protocol === "http:" && loopback) return undefined;
  return `授权地址不是 https（${parsed.protocol}//${parsed.hostname}），已拒绝打开`;
}

export const SettingsMcpServerRow: React.FC<SettingsMcpServerRowProps> = ({
  server,
  configLabel,
  vscode,
  connecting,
  isEditable,
  focused,
  trustedHosts,
  onTrustHost,
  onConnect,
  onDisconnect,
  onEdit,
  onRemove,
}) => {
  const authState = server.auth?.state;
  const authUrl = authState === "required" ? server.auth?.url : undefined;
  /** No authorization can run on this machine — a different, unsolvable story. */
  const authUnavailable =
    authState === "unavailable"
      ? (server.auth?.error ?? server.error)
      : undefined;
  /**
   * Could this server have been signed in to with OAuth?
   *
   * Only remote servers: a stdio server carries its credentials in `env`, so
   * 「重新授权」/「清除授权」 would be buttons that cannot mean anything (Claude Code
   * says the same thing in a footnote).
   */
  const remoteUrl = useMemo(() => {
    const cfg = server.rawConfig ?? server.config;
    return typeof cfg?.url === "string" ? cfg.url : undefined;
  }, [server.rawConfig, server.config]);
  const remote = remoteUrl !== undefined;

  /** Waiting for the browser (D1). `deadline` drives the 5-minute window. */
  const [waitingUntil, setWaitingUntil] = useState<number | undefined>();
  /** The paste box (D2): open on timeout, on failure, or for a manual retry. */
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteValue, setPasteValue] = useState("");
  const [pasteError, setPasteError] = useState<string | undefined>();
  const [copyState, setCopyState] = useState<"copied" | "failed" | undefined>();
  const [pendingOpen, setPendingOpen] = useState<{
    url: string;
    hostname: string;
  }>();
  /**
   * 浏览器接不住这次授权的原因（本机回调端口转发失败，spec ecosystem/mcp.md
   * 场景 37）。它替换粘贴框上方那句通用提示 —— 用户得知道是**本机端口**的事，
   * 而不是服务器拒了他。
   */
  const [forwardProblem, setForwardProblem] = useState<string>();
  /** 这一行是不是「刚从连接器卡点进来的那一行」（描边两秒后自行消失）。 */
  const [highlighted, setHighlighted] = useState(focused === true);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  /** URLs already handed to the browser, so one flow opens one tab. */
  const openedUrls = useRef<Set<string>>(new Set());

  // A flow ends by itself, and the host is what says so: the row turns 「已连接」,
  // or the server refuses the attempt (`failed`). Both are read off the pushed
  // server status instead of resetting local state from an effect — one fact,
  // one source, and no render pass where the panel still calls itself waiting
  // after the answer already arrived.
  const connected = server.status === "connected";
  const settled = connected || authState === "failed";

  /** Waiting for the browser (D1): only while the flow this panel started is undecided. */
  const waiting = waitingUntil !== undefined && !settled;

  const post = useCallback(
    (message: Record<string, unknown>) => vscode?.postMessage(message),
    [vscode],
  );

  /**
   * 把授权 URL 交给宿主打开。
   *
   * `kind` 是这次打开的**意图**：桌面端据此判断要不要先经 SSH 把回调端口转发到
   * 本机再打开（远端会话的 loopback 够不到，见 spec ecosystem/mcp.md 场景 37）。
   * 插件端忽略这个字段，行为不变。`serverName` 只用于转发失败时把话说回这一行。
   */
  const openAuthorizationUrl = useCallback(
    (url: string) => {
      post({
        command: "openExternal",
        url,
        kind: "mcp-auth",
        serverName: server.name,
      });
    },
    [post, server.name],
  );

  /** Hand a URL to the system browser, asking about unknown hostnames first. */
  const requestOpen = useCallback(
    (url: string) => {
      const rejection = authorizationUrlRejection(url);
      if (rejection) {
        setPasteOpen(true);
        setPasteError(rejection);
        return;
      }
      const hostname = new URL(url).hostname;
      if (trustedHosts.includes(hostname)) {
        openAuthorizationUrl(url);
        return;
      }
      // Not opened yet: the confirm dialog is the gate (D6).
      setPendingOpen({ url, hostname });
    },
    [openAuthorizationUrl, trustedHosts],
  );

  const beginWaiting = useCallback(() => {
    setPasteOpen(false);
    setPasteValue("");
    setPasteError(undefined);
    // 上一次打开失败的理由只属于上一次：新一轮先把它撤掉，免得用户以为这次
    // 打开也失败了。
    setForwardProblem(undefined);
    setWaitingUntil(Date.now() + MCP_OAUTH_WAIT_TIMEOUT_MS);
  }, []);

  /** 「去授权」: a URL is already waiting — open it. */
  const handleAuthorize = useCallback(() => {
    // 一次等待只开一个标签页：宿主在 SSH 主机上要先建隧道，这中间连点两次会把
    // 同一个 URL（同一个 state）交给浏览器两遍，第二个回调必然被拒。等失败转成
    // 粘贴框之后 waiting 归 false，再点仍然会重开（重建隧道那条路留着）。
    if (!authUrl || waiting) return;
    requestOpen(authUrl);
    beginWaiting();
  }, [authUrl, beginWaiting, requestOpen, waiting]);

  /**
   * 「重新授权」: ask for a brand-new flow.
   *
   * Deliberately not a plain redial: the token on disk is what the server is
   * refusing, so the host drops it first — otherwise the SDK refreshes it,
   * answers "authorized" without a browser, and the row comes back to the same
   * 401 with no URL to open.
   */
  const handleReauthorize = useCallback(() => {
    post({ command: "mcpReauthorize", serverName: server.name });
    beginWaiting();
  }, [beginWaiting, post, server.name]);

  const handleSubmitPasted = useCallback(() => {
    const problem = validatePastedAuthorization(pasteValue);
    if (problem) {
      setPasteError(problem);
      return;
    }
    post({
      command: "mcpCompleteAuth",
      serverName: server.name,
      value: pasteValue.trim(),
    });
    setPasteValue("");
    setPasteError(undefined);
    // Keep the box, keep waiting: a wrong paste has to be retryable, and the
    // host answers either through a status push (failure reason) or by the row
    // turning into 「已连接」.
    setWaitingUntil(Date.now() + MCP_OAUTH_WAIT_TIMEOUT_MS);
  }, [pasteValue, post, server.name]);

  const handleClear = useCallback(() => {
    post({ command: "mcpClearAuth", serverName: server.name });
    setConfirmClear(false);
    setWaitingUntil(undefined);
    setPasteOpen(false);
  }, [post, server.name]);

  /** D5: the URL is on screen as text too — copying it is what beats CC here. */
  const handleCopy = useCallback(async () => {
    if (!authUrl) return;
    const ok = await copyTextToClipboard(authUrl);
    setCopyState(ok ? "copied" : "failed");
  }, [authUrl]);

  useEffect(() => {
    if (!copyState) return;
    const timer = setTimeout(() => setCopyState(undefined), 2000);
    return () => clearTimeout(timer);
  }, [copyState]);

  /**
   * Why the attempt was refused, as the host reported it. Read off the status for
   * the same reason: a refusal is a fact about the server, not panel state.
   */
  const failureReason = authState === "failed" ? server.auth?.error : undefined;

  /** What the box says above the input: a refusal first, then what the user just got wrong. */
  const pasteProblem = pasteError ?? failureReason;

  /** The paste box (D2): open on timeout, on refusal, or for a manual retry. */
  const pasteVisible =
    !connected && !waiting && (pasteOpen || authState === "failed");

  // While waiting, a URL that arrives later (「重新授权」 asks for a new flow) is
  // opened once. The gate only has to pass once per URL.
  useEffect(() => {
    if (!waiting || !authUrl) return;
    if (openedUrls.current.has(authUrl)) return;
    openedUrls.current.add(authUrl);
    requestOpen(authUrl);
  }, [authUrl, requestOpen, waiting]);

  // The 5-minute window: after it, the browser is presumed unable to reach this
  // machine's loopback port and the paste box takes over (D1 → D2). `waiting`
  // dropping to false (approved, refused) cleans the timer up on its own.
  useEffect(() => {
    if (!waiting || waitingUntil === undefined) return;
    const remaining = waitingUntil - Date.now();
    const timer = setTimeout(
      () => {
        setWaitingUntil(undefined);
        setPasteOpen(true);
        setPasteError(undefined);
      },
      Math.max(0, remaining),
    );
    return () => clearTimeout(timer);
  }, [waiting, waitingUntil]);

  /**
   * 宿主说这次打开接不住（桌面端在 SSH 主机上转发回调端口失败，spec
   * ecosystem/mcp.md 场景 37）：别让用户对着「等待授权完成…」干等满 5 分钟，
   * 就地收掉等待态、展开粘贴框，并把原因写在框上方。
   *
   * 只看自己那台服务器：这条消息是按 pane 送的，一个面板里可能并排列着好几行。
   */
  useHostMessage((message) => {
    if (message.command !== "mcpAuthForwardFailed") return;
    if (message.serverName !== server.name) return;
    // 过期即弃：这条回复说的是**上一条**授权地址时（重新授权已换了 URL），不许
    // 把那次失败糊到新一次的等待态上。
    if (message.url !== authUrl) return;
    setWaitingUntil(undefined);
    setPasteOpen(true);
    setForwardProblem(
      typeof message.error === "string" && message.error
        ? message.error
        : undefined,
    );
  });

  /**
   * 从连接器卡那一行点进来（场景 36）：滚到这一行、描边一会儿然后自己收掉。
   * jsdom 里没有 `scrollIntoView`，取调用可选即可。
   */
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  useEffect(() => {
    if (!focused) return;
    rootRef.current?.scrollIntoView?.({ block: "nearest" });
    // 描边自己收，计时器不跟着 `focused` 走：落点是**一次性**上下文，行挂上来
    // 之后 `focused` 会被宿主清掉，若那次清理把计时器一起带走，描边就永久留着了。
    clearTimeout(highlightTimer.current);
    highlightTimer.current = setTimeout(
      () => setHighlighted(false),
      HIGHLIGHT_MS,
    );
  }, [focused]);
  useEffect(() => () => clearTimeout(highlightTimer.current), []);

  const tone = authUrl || authUnavailable ? "auth" : server.status;
  const hasCached =
    (server.status === "disconnected" || server.status === "error") &&
    !!server.toolsFromCache;

  const statusIcon = authUrl
    ? "▲"
    : authUnavailable
      ? "!"
      : server.status === "connected"
        ? "●"
        : server.status === "connecting" || server.status === "reconnecting"
          ? "⟳"
          : server.status === "error"
            ? "✗"
            : "○";

  return (
    <div
      className={`mcp-server-item${highlighted ? " mcp-server-item--focused" : ""}`}
      ref={rootRef}
    >
      <div className="mcp-server-info">
        <div className="mcp-server-header">
          <span
            className={`mcp-status-icon mcp-status-${tone}`}
            title={
              authUnavailable
                ? "本机无法完成授权"
                : authUrl
                  ? "需要授权"
                  : server.status
            }
          >
            {statusIcon}
          </span>
          <span className="mcp-server-name">{server.name}</span>
          {server.toolCount !== undefined && server.status === "connected" && (
            <span className="mcp-tool-count">{server.toolCount} tools</span>
          )}
          {hasCached && (
            <span className="mcp-tool-count">
              {server.toolsFromCache?.length} tools
            </span>
          )}
        </div>
        {configLabel && (
          <div className="mcp-server-meta mcp-server-meta--break">
            {configLabel}
          </div>
        )}
        {/* Why the line above may still read `${VAR}`: the host could not
            resolve these, so it kept the placeholder in place rather than
            dialing with an empty string (spec ecosystem/mcp.md 设置页场景 6/7).
            Without this the template looks like a misconfiguration. */}
        {server.missingEnvVars && server.missingEnvVars.length > 0 && (
          <div className="mcp-server-warning">
            {missingEnvVarsText(server.missingEnvVars)}
          </div>
        )}
        {authUrl ? (
          <div className="mcp-server-auth">
            {waiting
              ? "已打开浏览器，等待授权完成…"
              : MCP_OAUTH_AUTH_REQUIRED_TEXT}
          </div>
        ) : authUnavailable ? (
          <div className="mcp-server-auth">{authUnavailable}</div>
        ) : (
          server.error && <div className="mcp-server-error">{server.error}</div>
        )}
        {!authUrl && !authUnavailable && waiting && (
          <div className="mcp-server-auth">
            正在向授权服务器申请新的授权地址…
          </div>
        )}
        {hasCached && (
          <div className="mcp-server-last-connected">
            工具来自缓存
            {server.toolsCachedAt
              ? ` · 上次连接 ${new Date(server.toolsCachedAt).toLocaleTimeString()}`
              : ""}
          </div>
        )}
        {server.lastConnected && (
          <div className="mcp-server-last-connected">
            最近连接: {new Date(server.lastConnected).toLocaleTimeString()}
          </div>
        )}
        {pasteVisible && (
          <div className="mcp-server-paste">
            <div className="mcp-server-paste-hint">
              {authState === "failed" && pasteProblem
                ? `${MCP_OAUTH_AUTH_FAILED_TEXT}：${pasteProblem}`
                : (forwardProblem ?? mcpOAuthPastePrompt(server.name))}
            </div>
            <div className="mcp-server-paste-row">
              <input
                className="mcp-server-paste-input"
                type="text"
                value={pasteValue}
                placeholder="http://127.0.0.1:…/callback?code=…"
                aria-label="粘贴授权回调地址"
                onChange={(event) => {
                  setPasteValue(event.target.value);
                  setPasteError(undefined);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") handleSubmitPasted();
                }}
              />
              <button
                type="button"
                className="mcp-connect-btn"
                onClick={handleSubmitPasted}
                disabled={!pasteValue.trim()}
              >
                完成授权
              </button>
            </div>
            {pasteError && !(authState === "failed" && pasteError) && (
              <div className="mcp-server-error">{pasteError}</div>
            )}
            <div className="mcp-server-paste-hint">
              浏览器不在本机时，把地址栏里那条完整回调地址粘贴到这里。
            </div>
          </div>
        )}
      </div>
      <div className="mcp-server-actions">
        {authUrl && (
          <button className="mcp-connect-btn" onClick={handleAuthorize}>
            去授权
          </button>
        )}
        {authUrl && (
          <button
            className="mcp-connect-btn"
            onClick={() => void handleCopy()}
            title="复制授权链接（浏览器打不开时可以贴到别处打开）"
          >
            {copyState === "copied"
              ? "已复制"
              : copyState === "failed"
                ? "复制失败"
                : "复制链接"}
          </button>
        )}
        {remote && !authUnavailable && (authUrl || authState === "failed") && (
          <button
            className="mcp-connect-btn"
            onClick={handleReauthorize}
            title={MCP_OAUTH_ACTIONS_SCOPE_TEXT}
          >
            重新授权
          </button>
        )}
        {remote &&
          !authUnavailable &&
          (authState || server.status === "connected") && (
            <button
              className="mcp-disconnect-btn"
              onClick={() => setConfirmClear(true)}
              title={MCP_OAUTH_ACTIONS_SCOPE_TEXT}
            >
              清除授权
            </button>
          )}
        {(server.status === "disconnected" || server.status === "error") && (
          <button
            className="mcp-connect-btn"
            onClick={onConnect}
            disabled={connecting}
          >
            {connecting ? "连接中..." : "连接"}
          </button>
        )}
        {server.status === "connected" && (
          <button
            className="mcp-disconnect-btn"
            onClick={onDisconnect}
            disabled={connecting}
          >
            {connecting ? "断开中..." : "断开"}
          </button>
        )}
        {isEditable && (
          <>
            <button type="button" className="settings-row-btn" onClick={onEdit}>
              编辑
            </button>
            <button
              type="button"
              className="settings-row-btn settings-row-btn-danger"
              onClick={onRemove}
            >
              删除
            </button>
          </>
        )}
      </div>

      {pendingOpen && (
        <ConfirmDialog
          title={mcpOAuthOpenDomainConfirm(pendingOpen.hostname, server.name)}
          description={MCP_OAUTH_OPEN_DOMAIN_DETAIL_TEXT}
          confirmText="打开授权页面"
          cancelText="取消"
          onConfirm={() => {
            onTrustHost(pendingOpen.hostname);
            openAuthorizationUrl(pendingOpen.url);
            setPendingOpen(undefined);
          }}
          onCancel={() => setPendingOpen(undefined)}
        />
      )}

      {confirmClear && (
        <ConfirmDialog
          title={`清除 MCP 服务「${server.name}」的授权`}
          description={[
            MCP_OAUTH_ACTIONS_SCOPE_TEXT,
            "清除后本机会删除这份凭据；授权服务器提供撤销端点时会一并撤销，否则服务端授权可能仍然有效。之后可以重新授权。",
          ].join("")}
          destructive
          confirmText="确认清除"
          cancelText="取消"
          onConfirm={handleClear}
          onCancel={() => setConfirmClear(false)}
        />
      )}
    </div>
  );
};

/**
 * Copy for the outcome toast, kept here so the host and this row agree: only a
 * server-confirmed revocation may use the word 撤销.
 */
export function mcpClearOutcomeText(
  serverName: string,
  result: { ok: boolean; revoked: boolean; error?: string },
): string {
  if (!result.ok) return `清除授权失败：${result.error ?? "未知错误"}`;
  return result.revoked
    ? MCP_OAUTH_CLEARED_AND_REVOKED_TEXT
    : mcpOAuthClearedLocallyText(serverName);
}

export default SettingsMcpServerRow;
