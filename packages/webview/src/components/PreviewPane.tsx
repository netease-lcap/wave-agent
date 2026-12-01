import React, { useCallback, useEffect, useRef, useState } from "react";
import type { VsCodeApi } from "../types";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CodeIcon,
  EyeIcon,
  InspectorCursorIcon,
  OpenBrowserIcon,
  RefreshIcon,
} from "./HeaderIcons";
import { PanelKindIcon } from "./PanelKindIcon";
import { PaneShell } from "./PaneShell";
import { Tooltip } from "./Tooltip";
import { ReadOnlyCodeView } from "./fileEditor/ReadOnlyCodeView";
import { readRootCssVar } from "../utils/cssVars";
import type { PreviewSourceOutcome } from "../utils/previewSourceRequest";

/**
 * Desktop-only preview pane: renders localhost dev servers in a sandboxed
 * <webview> next to the chat, with an element picker whose comments are
 * appended to the chat input so several can be edited and sent together.
 *
 * Single-window preview (设计定稿：去掉预览内浏览器标签条): the pane holds one
 * guest window with no internal tab bar — the parent feeds a URL via the `url`
 * prop (localhost link click / forward established) and the pane navigates its
 * single guest, or the user types into the address bar. The parent's own
 * panel tabs (一级 tab) handle window management, so this pane never
 * accumulates multiple pages.
 *
 * Communication with the picker preload inside the guest:
 *   host → guest : wv.send('wave-picker', { action, palette? })
 *   guest → host : 'ipc-message' DOM event, channel 'wave-picker'
 */

/** The subset of Electron's <webview> DOM API that PreviewPane uses. */
export interface WebviewTagElement extends HTMLElement {
  send(channel: string, ...args: unknown[]): void;
  loadURL(url: string): Promise<void>;
  reload(): void;
  /** Bypass the HTTP cache entirely — the refresh button uses this so a dev
   * server's stale cache headers can't hide the latest build. */
  reloadIgnoringCache(): void;
  getURL(): string;
  setZoomFactor(factor: number): void;
  getZoomFactor(): number;
  executeJavaScript<T>(code: string): Promise<T>;
  /** Guest history (Electron WebviewTag): the DOM API exposes only the two
   *  booleans plus the two moves — no navigationHistory/getActiveIndex, and we
   *  deliberately keep no history stack of our own. Throws before dom-ready. */
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
}

export interface PreviewComment {
  type?: string;
  url?: string;
  selector?: string;
  summary?: string;
  text?: string;
  comment?: string;
}

/** User-visible markdown for a picker comment — appended to the chat input. */
export function formatPreviewComment(msg: PreviewComment): string {
  const location = [
    msg.summary ? `\`${msg.summary}\`` : "",
    msg.text ? `「${msg.text}」` : "",
  ]
    .filter(Boolean)
    .join("");
  const lines = [
    `**预览评论** · ${msg.url ?? ""}`,
    `${location} · \`${msg.selector ?? ""}\``,
    "",
    msg.comment ?? "",
  ];
  return lines.join("\n");
}

/**
 * Rewrite a picker comment's URL from the forwarded address the guest is
 * actually showing back to the original address the user cares about (scenario
 * 17). The guest loads `http://127.0.0.1:<localPort>/path` for a tunnel
 * forwarding `http://localhost:<remotePort>/path`; comments must record the
 * latter so they read naturally in the chat and stay valid after the tunnel
 * dies. Only the origin is remapped — path/search/hash pass through unchanged,
 * and any URL that isn't on the forwarded origin is returned untouched.
 */
export function rewriteCommentUrl(
  commentUrl: string,
  forwardedBase: string,
  originalBase: string,
): string {
  try {
    const fwd = new URL(forwardedBase);
    const orig = new URL(originalBase);
    const comment = new URL(commentUrl);
    if (comment.origin !== fwd.origin) return commentUrl;
    return `${orig.protocol}//${orig.host}${comment.pathname}${comment.search}${comment.hash}`;
  } catch {
    return commentUrl;
  }
}

/**
 * Overflow auto-fit (spec desktop-preview.md「localhost 原型预览」scenario 7, aligned
 * with Claude Desktop's browser pane): when the guest page is wider than the
 * panel and offers no horizontal scroll of its own, scale the whole page down
 * so the overflowing part stays visible and clickable instead of being clipped.
 * Only shrink — a page that already fits is never zoomed above 100%.
 */
const MIN_FIT_ZOOM = 0.3;
// scrollWidth of <html> alone misses pages that clip on <body> itself
// (overflow-x: hidden admin layouts) — the body then becomes the scroll
// container and its own scrollWidth still reports the full content width.
// Only the width is read: the guest's clientWidth can lag behind a resize
// (its layout viewport resizes asynchronously), while the overflowing
// content's natural width is stable at any zoom.
const FIT_MEASURE_JS =
  "(() => Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0))()";
const clampFitZoom = (z: number): number =>
  Math.max(MIN_FIT_ZOOM, Math.min(1, z));

/** Colors the guest picker can't read cross-origin — sampled from the host theme. */
const readPalette = (): Record<string, string> => {
  // 评论卡片的禁用键沿用输入区发送键那套配方：浅色 `--cc-fill` + 禁用字色，
  // 深色 8% 白底 + 45% 白字（`host-desktop.css` 的 `.ai-send-btn` 同源同值）。
  // 深色不能直接用 `--cc-text-disabled`：卡片面是 `--cc-bg-overlay`（#232526），
  // 与 `--cc-fill`（#25292B）几乎同色，禁用键会看不出边界。
  const dark = document.documentElement.dataset.theme === "dark";
  return {
    accent: readRootCssVar("--vscode-button-background", "#0e639c"),
    accentForeground: readRootCssVar("--vscode-button-foreground", "#ffffff"),
    // 元素高亮框用链接蓝：桌面 host 取 --cc-text-link（Figma cc 蓝
    // #2f5edb/#4daafc），插件端回退 --vscode-textLink-foreground。
    // 桌面主按钮已被中性化成炭黑，若沿用 accent（button-background）
    // 选取框会变黑（评论跟进：不用 vscode focusBorder 色、与 link 一致）。
    accentOutline:
      readRootCssVar("--cc-text-link") ||
      readRootCssVar("--vscode-textLink-foreground", "#0069cc"),
    foreground: readRootCssVar("--vscode-foreground", "#cccccc"),
    background:
      readRootCssVar("--vscode-panel-background") ||
      readRootCssVar("--vscode-editor-background", "#1e1e1e"),
    border: readRootCssVar(
      "--vscode-panel-border",
      "rgba(128, 128, 128, 0.35)",
    ),
    inputBackground: readRootCssVar("--vscode-input-background", "#3c3c3c"),
    inputForeground: readRootCssVar("--vscode-input-foreground", "#cccccc"),
    // ── 表单规范那一组（1029 评论「根据表单规范优化这个弹窗」）─────────────
    // 卡片 = 浮层面，字段与按钮各走 skill 的 `--cc-field-*` / 主按钮档；
    // 插件端没有 `--cc-*` 时回落到宿主注入的 `--vscode-*`，行为与改动前一致。
    cardBg:
      readRootCssVar("--cc-bg-overlay") ||
      readRootCssVar("--vscode-editorWidget-background", "#252526"),
    cardBorder:
      readRootCssVar("--cc-border-lighter") ||
      readRootCssVar("--vscode-panel-border", "rgba(128, 128, 128, 0.35)"),
    cardShadow:
      readRootCssVar("--cc-shadow-popover") ||
      readRootCssVar("--vscode-widget-shadow", "0 4px 16px rgba(0, 0, 0, 0.4)"),
    fieldBg:
      readRootCssVar("--cc-field-bg") ||
      readRootCssVar("--vscode-input-background", "#3c3c3c"),
    fieldBorder:
      readRootCssVar("--cc-field-border") ||
      readRootCssVar("--vscode-input-border") ||
      readRootCssVar("--vscode-widget-border", "rgba(128, 128, 128, 0.35)"),
    fieldBorderHover:
      readRootCssVar("--cc-field-border-hover") ||
      readRootCssVar("--vscode-input-border") ||
      readRootCssVar("--vscode-focusBorder", "#007fd4"),
    fieldBorderFocus:
      readRootCssVar("--cc-field-border-focus") ||
      readRootCssVar("--vscode-focusBorder", "#007fd4"),
    fieldText:
      readRootCssVar("--cc-field-text") ||
      readRootCssVar("--vscode-input-foreground", "#cccccc"),
    fieldPlaceholder:
      readRootCssVar("--cc-field-placeholder") ||
      readRootCssVar("--vscode-input-placeholderForeground", "#a6a6a6"),
    tagText:
      readRootCssVar("--cc-text-secondary") ||
      readRootCssVar("--vscode-descriptionForeground", "#8b8b8b"),
    actionBg:
      readRootCssVar("--cc-action-primary") ||
      readRootCssVar("--vscode-button-background", "#0e639c"),
    actionBgHover:
      readRootCssVar("--cc-action-primary-hover") ||
      readRootCssVar("--vscode-button-hoverBackground", "#1177bb"),
    actionBgActive:
      readRootCssVar("--cc-action-primary-active") ||
      readRootCssVar("--vscode-button-background", "#0e639c"),
    actionText:
      readRootCssVar("--cc-action-primary-text") ||
      readRootCssVar("--vscode-button-foreground", "#ffffff"),
    disabledBg: dark
      ? "rgba(255, 255, 255, 0.08)"
      : readRootCssVar("--cc-fill") ||
        readRootCssVar("--vscode-button-secondaryBackground", "transparent"),
    disabledText: dark
      ? "rgba(255, 255, 255, 0.45)"
      : readRootCssVar("--cc-text-disabled") ||
        readRootCssVar("--vscode-disabledForeground", "#8b8b8b"),
    // ── 卡片里多行输入框的滚动条（1123）──
    // 卡片在访客页的 shadow DOM 里，访客页自己的滚动条规则会渗进来（带底、
    // 粗细不对）；宿主把设计层的两档填充值发过去，让卡片按 8px lane / 透明
    // track / 6px 胶囊重画。深色回退白百分比，与 `--cc-fill-scrollbar` 同源。
    scrollbarThumb: readRootCssVar(
      "--cc-fill-scrollbar",
      dark ? "rgba(255, 255, 255, 0.08)" : "rgba(0, 0, 0, 0.08)",
    ),
    scrollbarThumbHover: readRootCssVar(
      "--cc-fill-scrollbar-hover",
      dark ? "rgba(255, 255, 255, 0.5)" : "rgba(0, 0, 0, 0.5)",
    ),
    // 卡片右下角手柄的斜线（1123）：浅色深灰、深色浅灰，两主题反白。
    resizerInk: dark ? "#d9d9d9" : "#666666",
  };
};

/** Address-bar input → loadable URL: bare hostnames get http://. */
const normalizeUrl = (raw: string): string => {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  // "localhost:5173" reads like a scheme to the generic regex — a colon
  // followed by digits is a port, not a scheme, so those stay bare-host.
  if (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) &&
    !/^[a-zA-Z][a-zA-Z0-9+.-]*:\d/.test(trimmed)
  ) {
    return trimmed;
  }
  return `http://${trimmed}`;
};

export interface PreviewPaneProps {
  url: string;
  vscode: VsCodeApi;
  /** Controlled width (px); the parent enforces the conversation-area minimum. */
  width: number;
  /** Receives a formatted picker comment; appended to this pane's chat input. */
  onAddComment?: (text: string) => void;
  /** Remote sessions: the original (pre-forward) URL the pane is showing; picker
   * comments are rewritten back to it (scenario 17). Undefined for local URLs. */
  originalUrl?: string;
  /** Remote sessions: re-establish the port forward on error retry (scenario
   * 16). Undefined for local URLs, where the retry reloads the guest instead. */
  onRetry?: () => void;
  /** The guest page's title (webview page-title-updated) — the parent shows
   * it on the panel tab like a regular browser tab. */
  onTitleChange?: (title: string) => void;
  /** The URL the guest actually shows after a navigation (address-bar commit
   * that succeeded, or in-guest navigation). The parent persists it on the
   * preview tab so a session switch / remount restores the same page instead
   * of falling back to the originally-requested URL. */
  onNavigate?: (url: string) => void;
  /**
   * 停靠态：这个 guest 仍活着（保活），但当前不在槽位里显示——切走的会话、非
   * 激活的一级 tab、折叠的面板（spec desktop-right-panel.md「preview guest 跨会话
   * 保活」场景 5）。
   *
   * 停靠期间必须关掉元素拾取器：它的评论无处可去（会落到别的会话的输入框里），
   * 而且面板不可见时用户也点不到它。地址栏也不许抢焦点（停靠的面板通常被
   * `visibility:hidden` 隐藏，焦点落在隐藏输入框上会把用户的输入框顶掉）。
   */
  parked?: boolean;
  /**
   * 这个预览 tab 是从哪个本地文件打开的（`.html/.htm`）。有它才有「查看源码」
   * ——给宿主要的就是这份文件的文本；地址栏手输网址、localhost 链接点进来的
   * 预览没有文件可读（spec desktop-preview.md「HTML 预览的源码视图」）。
   */
  filePath?: string;
  /** 读源码文本。桌面端由 ChatApp 绑到宿主通道（补 paneId，本地/远程同一套）。 */
  onReadSource?: (path: string) => Promise<PreviewSourceOutcome>;
  /**
   * 工具条右端的额外内容（spec desktop-dev-servers.md 场景 14：桌面端的「服务」
   * 下拉）。做成插槽而不是把服务逻辑搬进预览面板 —— 面板只管「显示一个 URL」，
   * 服务状态归 ChatApp 与宿主，两者之间只走这一句 props。
   */
  toolbarExtra?: React.ReactNode;
  /**
   * body 底部的额外内容（场景 15-18：服务日志区）。它是 body 的**正常流**子元素
   * 而不是浮层：日志区占多少高度，访客页就让出多少，不与页面内容互相遮挡。
   */
  footer?: React.ReactNode;
  /**
   * 空页（还没有地址）里的额外内容（场景 19-23：静态发现区）。有它时它接在原有
   * 提示文案下面，空页整体可滚动 —— 候选多的时候不至于被裁掉。
   */
  emptyContent?: React.ReactNode;
}

/** 源码视图的三态（读盘是一笔异步请求，翻到源码的瞬间还没有内容）。 */
type PreviewSourceState =
  | { status: "loading" }
  | { status: "ready"; content: string; truncated: boolean }
  | { status: "failed"; error: string };

export const PreviewPane: React.FC<PreviewPaneProps> = ({
  url,
  vscode,
  width,
  onAddComment,
  originalUrl,
  onRetry,
  onTitleChange,
  onNavigate,
  parked = false,
  filePath,
  onReadSource,
  toolbarExtra,
  footer,
  emptyContent,
}) => {
  // URL the address bar shows — "" while empty (blank pane awaiting an
  // address); follows in-guest navigation via did-navigate.
  const [displayUrl, setDisplayUrl] = useState(url);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [addressEditing, setAddressEditing] = useState(false);
  const [editingUrl, setEditingUrl] = useState("");
  // 元素拾取器：pickerActive 是**派生值**（用户请求过 && 没停靠），state 只存用户的
  // 拾取请求 —— 停靠时它会被 render 期的复位清掉（见下方 parked 那段），所以抬起
  // 停靠后不会自己亮回来。
  const [pickerRequested, setPickerRequested] = useState(false);
  const [pickerUnsupported, setPickerUnsupported] = useState(false);
  // 前进/后退的可用态：直接取 guest 自己的历史，不另建导航栈。刷新时机只有
  // 五个 webview 事件 + 每次点击后各一次 —— **不轮询**（Claude 桌面端那 1s
  // setInterval 是因为导航状态在主进程、渲染端只能问；guest 就在本组件里，
  // 事件比轮询又快又准）。
  const [navState, setNavState] = useState({
    canGoBack: false,
    canGoForward: false,
  });
  const webviewRef = useRef<WebviewTagElement | null>(null);
  // URL the guest is currently showing — follows in-guest navigation.
  const currentUrlRef = useRef(url);
  // webview.send() before dom-ready is silently dropped, so gate on it.
  const domReadyRef = useRef(false);
  // Guest preload announces { type: 'ready' }; if it never arrives the page
  // can't host the picker (injection failed).
  const pickerReadyRef = useRef(false);
  const pickerActive = pickerRequested && !parked;
  const pickerActiveRef = useRef(pickerActive);
  pickerActiveRef.current = pickerActive;
  const onAddCommentRef = useRef(onAddComment);
  onAddCommentRef.current = onAddComment;
  // Same ref pattern for the tab title callback: the page-title-updated
  // handler runs long after the []-deps wiring effect captured its closures.
  const onTitleChangeRef = useRef(onTitleChange);
  onTitleChangeRef.current = onTitleChange;
  // Same again for the navigate callback (did-navigate / address-bar commits).
  const onNavigateRef = useRef(onNavigate);
  onNavigateRef.current = onNavigate;
  // The last address a did-navigate event actually confirmed the guest on.
  // Null until the first navigation: the [url] effect must still drive the
  // initial load (or a restored one after remount). Once set, an incoming
  // `url` prop equal to it is our own report echoing back through the parent's
  // tab state — reloading the identical page would be a wasteful double load.
  const lastShownUrlRef = useRef<string | null>(null);
  // Prop mirrors for the []-deps wiring effect below: the ipc handler runs
  // long after the effect captured its closures, so it reads current values
  // from refs (same pattern as onAddCommentRef).
  const urlPropRef = useRef(url);
  urlPropRef.current = url;
  const originalUrlRef = useRef(originalUrl);
  originalUrlRef.current = originalUrl;
  const addressInputRef = useRef<HTMLInputElement | null>(null);
  // Overflow auto-fit: guest content width (CSS px) remembered while zoomed
  // out, so a wider panel can zoom back in without re-measuring it.
  const fitContentWidthRef = useRef<number | null>(null);
  // Generation guard: a newer pass (reload / resize) invalidates the in-flight
  // one so two passes can't fight over the zoom factor.
  const fitGenRef = useRef(0);

  // Fallback width for the fit pass when the element reports no size (first
  // paint, a hidden tab) — mirror of the controlled `width` prop.
  const widthRef = useRef(width);
  widthRef.current = width;

  /** Actual host-side panel width for the fit pass. The controlled `width` prop
   * equals the CSS width, EXCEPT when preview fullscreen stretches the pane via
   * CSS (`width: 100% !important`) or a hidden tab is shown again — the prop is
   * unchanged while the pane really is far wider. Measuring the element keeps
   * the fit honest: fullscreen re-fits the page to the full width instead of
   * keeping a zoom computed for the pre-fullscreen narrow panel. Falls back to
   * the prop when the element reports no size. Stable ([] deps) so the wiring /
   * resize effects that read it never re-run on width changes. */
  const measurePanelWidth = useCallback((): number => {
    const el = asideRef.current;
    if (!el) return widthRef.current;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 ? rect.width : widthRef.current;
  }, []);

  /** One auto-fit pass: measure the guest's content width and set the zoom so
   * it fits the panel. The viewport width comes from the HOST's panel width,
   * not the guest's clientWidth — the guest layout viewport resizes
   * asynchronously and can be stale mid-drag, while the overflowing content's
   * natural width is stable at any zoom. */
  const runFitPass = useCallback(
    async (panelWidth: number, initialDelay = 0) => {
      const wv = webviewRef.current;
      if (!wv || !domReadyRef.current || panelWidth <= 0) return;
      const gen = ++fitGenRef.current;
      for (let i = 0; i < 4; i++) {
        // First round waits for the initial paint; later rounds let the layout
        // settle after a zoom change (media queries may change the width need).
        await new Promise((r) => setTimeout(r, i === 0 ? initialDelay : 180));
        if (gen !== fitGenRef.current || !domReadyRef.current) return;
        let sw: number;
        try {
          sw = await wv.executeJavaScript<number>(FIT_MEASURE_JS);
        } catch {
          return; // guest torn down mid-pass
        }
        if (gen !== fitGenRef.current || !domReadyRef.current || sw <= 0)
          return;
        const z = wv.getZoomFactor();
        const viewport = panelWidth / z;
        let next: number;
        if (sw > viewport + 1) {
          // Content needs more width than the viewport: scale down to fit.
          next = clampFitZoom(panelWidth / sw);
          fitContentWidthRef.current = sw;
        } else if (fitContentWidthRef.current !== null) {
          // Content fits: zoom back in toward the remembered natural width.
          next = clampFitZoom(panelWidth / fitContentWidthRef.current);
          if (next >= 1) fitContentWidthRef.current = null;
        } else {
          break; // fluid page already at its natural zoom — nothing to do
        }
        if (Math.abs(next - z) <= 0.004) break; // converged / at the floor
        wv.setZoomFactor(next);
      }
    },
    [],
  );

  // Focus the address bar while editing / on a blank pane. 停靠时不抢焦点（见
  // `parked` 注释）：停靠的 pane 是隐藏的，焦点落到它上面会把用户正在用的输入
  // 框顶掉。
  useEffect(() => {
    if (parked) return;
    if (addressEditing || !displayUrl) addressInputRef.current?.focus();
  }, [addressEditing, displayUrl, parked]);

  const sendPicker = useCallback((action: "activate" | "deactivate") => {
    const wv = webviewRef.current;
    if (!wv || !domReadyRef.current) return;
    wv.send(
      "wave-picker",
      action === "activate" ? { action, palette: readPalette() } : { action },
    );
  }, []);

  const deactivatePicker = useCallback(() => {
    pickerActiveRef.current = false;
    setPickerRequested(false);
    sendPicker("deactivate");
  }, [sendPicker]);

  // 转入停靠 → 关掉拾取器（见 `parked` 注释）。这件事拆成两半：
  // · 「停靠了就不是激活态」由上面的派生值承担 —— 与停靠同帧，不需要任何 effect
  //   去 setState；
  // · effect 里只剩「通知 guest」这个外部动作 + 把用户的拾取请求清掉。清请求是
  //   render 期的带守卫复位（只有真的还请求着才写，至多两轮收敛）：不清的话抬起
  //   停靠时派生值会重新变 true，面板「自己亮着」，而用户的拾取意图在切走那刻
  //   已经结束了。
  if (parked && pickerRequested) setPickerRequested(false);
  useEffect(() => {
    if (parked) sendPicker("deactivate");
  }, [parked, sendPicker]);

  /** 读 guest 的真实历史态。`canGoBack()` 在 guest 未 attach 时会抛，所以门在
   *  dom-ready 上并整段 try/catch；失败就保持上一态。只在事件与点击之后调用。 */
  const refreshNavState = useCallback(() => {
    const wv = webviewRef.current;
    if (!wv || !domReadyRef.current) return;
    try {
      const canGoBack = wv.canGoBack();
      const canGoForward = wv.canGoForward();
      setNavState((prev) =>
        prev.canGoBack === canGoBack && prev.canGoForward === canGoForward
          ? prev
          : { canGoBack, canGoForward },
      );
    } catch {
      /* guest not attached yet / torn down mid-call */
    }
  }, []);

  // Wire the <webview> once. `src` is set imperatively (never from JSX) so
  // React re-renders can't reload the guest; later navigations use loadURL.
  useEffect(() => {
    const wv = webviewRef.current;
    if (!wv) return;

    const onDomReady = () => {
      domReadyRef.current = true;
      refreshNavState();
      // Manual refresh keeps the picker on: the fresh guest preload starts
      // inactive, so re-send. (Real navigations already reset the toggle.)
      if (pickerActiveRef.current) sendPicker("activate");
    };
    const onDidNavigate = (e: Event) => {
      const navUrl = (e as { url?: string }).url;
      if (navUrl) {
        currentUrlRef.current = navUrl;
        lastShownUrlRef.current = navUrl;
        setDisplayUrl(navUrl);
        // The parent records where this session's preview actually is, so a
        // session switch / remount restores the same page.
        onNavigateRef.current?.(navUrl);
      }
      setLoadError(null);
      // Fresh document → guest preload restarts inactive.
      pickerReadyRef.current = false;
      pickerActiveRef.current = false;
      setPickerRequested(false);
      setPickerUnsupported(false);
      // Fresh document → any fit zoom is stale: back to 100% and let the fit
      // pass after did-finish-load re-shrink if the new page overflows.
      fitContentWidthRef.current = null;
      fitGenRef.current++; // invalidate an in-flight pass
      try {
        wv.setZoomFactor(1);
      } catch {
        /* guest not attached yet */
      }
      refreshNavState();
    };
    const onDidFinishLoad = () => {
      // 200ms: give the initial paint a chance before measuring (SPAs render
      // after load; the pass re-measures anyway). The width is measured, not
      // read from the prop — a guest finishing load while fullscreen (CSS
      // stretched) must fit the real width or it comes up shrunk.
      void runFitPass(measurePanelWidth(), 200);
      refreshNavState();
    };
    const onDidStopLoading = () => {
      // 整段加载停稳时的最后一道读取：goBack/goForward 之后可用态在这刻才最终
      // 确定（did-navigate 可能早于历史索引落定）。
      refreshNavState();
    };
    const onDidNavigateInPage = (e: Event) => {
      const navUrl = (e as { url?: string }).url;
      if (navUrl) {
        currentUrlRef.current = navUrl;
        lastShownUrlRef.current = navUrl;
        setDisplayUrl(navUrl);
        onNavigateRef.current?.(navUrl);
      }
      // SPA navigation keeps the SAME preload alive — tell it to stand down.
      deactivatePicker();
      // pushState/replaceState 也写历史：前进/后退的可用态要跟着变。
      refreshNavState();
    };
    const onPageTitleUpdated = (e: Event) => {
      const title = (e as { title?: string }).title;
      if (title) onTitleChangeRef.current?.(title);
    };
    const onDidFailLoad = (e: Event) => {
      const detail = e as {
        errorCode?: number;
        errorDescription?: string;
        isMainFrame?: boolean;
      };
      if (detail.isMainFrame === false) return;
      if (detail.errorCode === -3) return; // ERR_ABORTED: superseded by a newer load
      setLoadError(detail.errorDescription || "ERR_FAILED");
    };
    const onIpcMessage = (e: Event) => {
      const { channel, args } = e as unknown as {
        channel: string;
        args: PreviewComment[];
      };
      if (channel !== "wave-picker") return;
      const msg = args?.[0];
      if (msg?.type === "ready") {
        pickerReadyRef.current = true;
        return;
      }
      if (msg?.type === "submit" && msg.comment) {
        // Append to the chat input instead of sending: the user batches
        // several element comments and sends them together. The picker
        // stays active for the next pick. The guest reports its actual
        // (forwarded) address — rewrite back to the original for remote
        // tunnels so the comment records the URL the user clicked (scenario
        // 17); local previews pass through unchanged.
        const originalBase = originalUrlRef.current;
        const rewritten = originalBase
          ? rewriteCommentUrl(msg.url ?? "", urlPropRef.current, originalBase)
          : (msg.url ?? "");
        onAddCommentRef.current?.(
          formatPreviewComment({ ...msg, url: rewritten }),
        );
      }
    };

    wv.addEventListener("dom-ready", onDomReady);
    wv.addEventListener("did-navigate", onDidNavigate);
    wv.addEventListener("did-navigate-in-page", onDidNavigateInPage);
    wv.addEventListener("did-fail-load", onDidFailLoad);
    wv.addEventListener("did-finish-load", onDidFinishLoad);
    wv.addEventListener("did-stop-loading", onDidStopLoading);
    wv.addEventListener("ipc-message", onIpcMessage);
    wv.addEventListener("page-title-updated", onPageTitleUpdated);
    return () => {
      wv.removeEventListener("dom-ready", onDomReady);
      wv.removeEventListener("did-navigate", onDidNavigate);
      wv.removeEventListener("did-navigate-in-page", onDidNavigateInPage);
      wv.removeEventListener("did-fail-load", onDidFailLoad);
      wv.removeEventListener("did-finish-load", onDidFinishLoad);
      wv.removeEventListener("did-stop-loading", onDidStopLoading);
      wv.removeEventListener("ipc-message", onIpcMessage);
      wv.removeEventListener("page-title-updated", onPageTitleUpdated);
    };
    // deactivatePicker/sendPicker/runFitPass/measurePanelWidth/refreshNavState
    // are stable useCallbacks, so this still only runs once per mount.
  }, [
    deactivatePicker,
    sendPicker,
    runFitPass,
    measurePanelWidth,
    refreshNavState,
  ]);

  // Panel resized → re-fit (debounced; drag resizes fire this continuously).
  // 250ms after the debounce: the guest's layout viewport also updates
  // asynchronously, so give it a beat before the first measurement. Two
  // triggers converge here: the controlled `width` prop (drag resize) and a
  // ResizeObserver on the pane element (next effect), which also catches sizes
  // the prop can't see — fullscreen stretches the pane via CSS (`!important`,
  // prop unchanged) and tab switches restore a hidden stack (display:none →
  // visible). Both must re-fit, or the guest keeps a zoom computed for the
  // pre-change narrow panel and looks shrunk with empty space around it.
  useEffect(() => {
    if (!domReadyRef.current) return;
    const t = window.setTimeout(
      () => void runFitPass(measurePanelWidth(), 250),
      150,
    );
    return () => window.clearTimeout(t);
  }, [width, runFitPass, measurePanelWidth]);

  // Physical size changes the `width` prop can't report: preview fullscreen
  // widens the pane via CSS only, and switching tabs toggles the containing
  // stack between display:none and visible. Observe the pane element so either
  // re-fits the guest to its actual width.
  useEffect(() => {
    const el = asideRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let timer: number | undefined;
    const ro = new ResizeObserver(() => {
      // The RO fires with 0×0 while the pane sits in a hidden tab stack
      // (display:none). Skipping those is essential: fitting a hidden guest
      // would run against the element's reported 0 width and (via the prop
      // fallback) shrink its zoom for a width it no longer has — the page then
      // comes back shrunk. The pass that matters fires when the tab becomes
      // visible again and the element reports its real width.
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || !domReadyRef.current) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(
        () => void runFitPass(el.getBoundingClientRect().width, 250),
        150,
      );
    });
    ro.observe(el);
    return () => {
      window.clearTimeout(timer);
      ro.disconnect();
    };
  }, [runFitPass]);

  // Parent asked for a URL (localhost link click / forward established /
  // session switch restoring a remembered address): navigate the single window
  // — there is no tab bar to accumulate pages into (一级 tab 承载窗口管理).
  // The effect only reruns when `url` changes, so re-feeding the same URL
  // leaves the guest alone. When the changed `url` is exactly what this pane
  // already confirmed via did-navigate (its own report echoed back through the
  // parent's tab state), it is skipped too — reloading the identical page
  // would flash a wasteful double load.
  useEffect(() => {
    if (!url) return;
    if (url === lastShownUrlRef.current) return;
    currentUrlRef.current = url;
    setDisplayUrl(url);
    setLoadError(null);
    const wv = webviewRef.current;
    if (!wv) return;
    if (domReadyRef.current) {
      void wv.loadURL(url);
    } else {
      // Guest hasn't finished its first load yet — retarget the initial src.
      wv.setAttribute("src", url);
    }
  }, [url]);

  /** Commit the address bar into the single window. */
  const navigateTo = useCallback((target: string) => {
    const finalUrl = normalizeUrl(target);
    if (!finalUrl) return;
    currentUrlRef.current = finalUrl;
    setDisplayUrl(finalUrl);
    setLoadError(null);
    const wv = webviewRef.current;
    if (!wv) return;
    if (domReadyRef.current) {
      void wv.loadURL(finalUrl);
    } else {
      wv.setAttribute("src", finalUrl);
    }
  }, []);

  const startEditing = () => {
    setEditingUrl(displayUrl);
    setAddressEditing(true);
  };
  const commitAddress = () => {
    const target = editingUrl;
    setAddressEditing(false);
    navigateTo(target);
  };
  const cancelAddress = () => {
    setAddressEditing(false);
    setEditingUrl(displayUrl);
  };

  const togglePicker = () => {
    const next = !pickerActiveRef.current;
    if (next && (!domReadyRef.current || !pickerReadyRef.current)) {
      // Guest preload never announced itself — injection failed.
      setPickerUnsupported(true);
      return;
    }
    setPickerUnsupported(false);
    pickerActiveRef.current = next;
    setPickerRequested(next);
    sendPicker(next ? "activate" : "deactivate");
  };

  // Transient "picker unsupported" hint.
  useEffect(() => {
    if (!pickerUnsupported) return;
    const timer = setTimeout(() => setPickerUnsupported(false), 3000);
    return () => clearTimeout(timer);
  }, [pickerUnsupported]);

  // 源码视图（spec desktop-preview.md「HTML 预览的源码视图」）：预览态是默认，
  // 工具条那颗按钮翻到源码、再翻回预览。状态是**这个 tab 自己的**（一个
  // PreviewPane 实例 = 一个 tab）：不落 sessionUi 快照，所以切会话、关掉再开都
  // 从预览开始，与 Claude 桌面端一致；不同 tab 之间也互不影响。
  const [sourceMode, setSourceMode] = useState(false);
  const [source, setSource] = useState<PreviewSourceState | null>(null);
  const canShowSource = filePath !== undefined && onReadSource !== undefined;

  const loadSource = useCallback(async () => {
    if (!filePath || !onReadSource) return;
    setSource({ status: "loading" });
    const outcome = await onReadSource(filePath);
    setSource(
      "error" in outcome
        ? { status: "failed", error: outcome.error }
        : {
            status: "ready",
            content: outcome.content,
            truncated: outcome.truncated,
          },
    );
  }, [filePath, onReadSource]);

  const toggleSource = () => {
    if (sourceMode) {
      setSourceMode(false);
      return;
    }
    setSourceMode(true);
    // 已经读过就不再读一遍（翻回去又翻回来还是那份内容）；要看磁盘上的最新
    // 版本点「刷新」。
    if (source?.status !== "ready") void loadSource();
  };

  const handleRefresh = () => {
    // 源码态下「刷新」刷的是看得见的那份东西——重新读一遍文件，而不是去刷被
    // 藏起来的 guest（用户看不到任何变化）。
    if (sourceMode) {
      void loadSource();
      return;
    }
    setLoadError(null);
    // Force-refresh: plain reload() honors the HTTP cache, which can hide a
    // dev server's latest output behind stale cache headers.
    webviewRef.current?.reloadIgnoringCache();
  };

  // 工具条那两颗箭头（前进 / 后退）：**只**让 guest 走它自己的历史 —— 绝不
  // loadURL（那会把历史写坏：用户点「后退」，地址却往前、栈也被截断）。停靠的
  // pane 是隐藏的，一律不碰 webview；源码态这两颗按钮不渲染，守卫只是兜底。
  //
  // 快捷键不走这里，也不经过本组件：宿主在预览 guest 的 before-input-event 上
  // 判键，然后直接对那个 guest 调 navigationHistory.goBack/goForward（见
  // desktop/src/main/index.ts）。
  const handleBack = () => {
    if (parked || sourceMode) return;
    const wv = webviewRef.current;
    if (!wv || !domReadyRef.current) return;
    try {
      wv.goBack();
    } catch {
      return;
    }
    // 不等事件：点击后立刻读一次（did-navigate 的时机不保证早于本帧），
    // 之后 did-navigate / did-stop-loading 再校正。
    refreshNavState();
  };

  const handleForward = () => {
    if (parked || sourceMode) return;
    const wv = webviewRef.current;
    if (!wv || !domReadyRef.current) return;
    try {
      wv.goForward();
    } catch {
      return;
    }
    refreshNavState();
  };

  const handleOpenExternal = () => {
    vscode.postMessage({ command: "openExternal", url: currentUrlRef.current });
  };

  // The pane's own element: the fit pass and the ResizeObserver below measure
  // its real width (the controlled `width` prop misses CSS-only changes such as
  // preview fullscreen / a hidden tab stack coming back).
  const asideRef = useRef<HTMLElement | null>(null);

  return (
    <PaneShell
      dataTestId="preview-pane"
      width={width}
      asideRef={asideRef}
      toolbar={
        <>
          {/* 前进 / 后退（对齐 Claude 桌面端预览面板：工具条最左两颗箭头）。这是
              「原型里点进子页面就出不来」的出口：可用态取自 guest 自己的历史，
              没有历史时灰显。源码视图下藏起来 —— guest 只是被 visibility 藏住，
              让用户在看不见的页面上翻历史没有意义（同「刷新」在源码态改语义）。 */}
          {!sourceMode && (
            <>
              <Tooltip text="后退" position="bottom">
                <button
                  className="preview-pane-button"
                  aria-label="后退"
                  data-testid="preview-back"
                  disabled={!navState.canGoBack}
                  onClick={handleBack}
                >
                  <ArrowLeftIcon className="preview-pane-icon" />
                </button>
              </Tooltip>
              <Tooltip text="前进" position="bottom">
                <button
                  className="preview-pane-button"
                  aria-label="前进"
                  data-testid="preview-forward"
                  disabled={!navState.canGoForward}
                  onClick={handleForward}
                >
                  <ArrowRightIcon className="preview-pane-icon" />
                </button>
              </Tooltip>
            </>
          )}
          {/* 1120 评论（「把刷新按钮放在前进后面」）：刷新从右侧动作组挪到箭头右侧，
              与「后退 / 前进」并成浏览器那一套「← → ⟳ 然后地址栏」的顺序。
              它**不**跟着箭头一起在源码态消失 —— 源码态的刷新语义不同（重读文件），
              这一颗始终在。右侧动作组因此只剩「选择元素并评论 / 在浏览器中打开」。 */}
          <Tooltip text="刷新" position="bottom">
            <button
              className="preview-pane-button"
              aria-label="刷新"
              data-testid="preview-refresh"
              onClick={handleRefresh}
            >
              <RefreshIcon className="preview-pane-icon" />
            </button>
          </Tooltip>
          {addressEditing || !displayUrl ? (
            <input
              ref={addressInputRef}
              className="preview-pane-address"
              value={editingUrl}
              onChange={(e) => setEditingUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitAddress();
                else if (e.key === "Escape") cancelAddress();
              }}
              placeholder="输入网址，例如 localhost:5173"
              data-testid="preview-address-input"
            />
          ) : (
            <span
              className="preview-pane-url"
              title={displayUrl}
              onClick={startEditing}
              data-testid="preview-address-display"
            >
              {/* 显示态 = 编辑态胶囊同款纯文字地址（Figma 13438:7439 Header
                  地址胶囊无前置图标，font 14/26 高），点击进入编辑。 */}
              <span className="preview-pane-url-text">{displayUrl}</span>
            </span>
          )}
          {/* 预览 ↔ 源码（spec desktop-preview.md「HTML 预览的源码视图」）：
              形制照 Claude 桌面端预览面板那颗按钮 —— 预览态给「查看源码 + Code
              图标」，源码态给「预览 + Eye 图标」，同一颗按钮翻来翻去（不做
              分段控件：那是 artifact 页的做法）。只有从本地 .html 文件打开的
              预览才有这个入口。 */}
          {canShowSource && (
            <button
              className="preview-pane-button preview-pane-button--labeled"
              aria-label={sourceMode ? "预览" : "查看源码"}
              aria-pressed={sourceMode}
              data-testid="preview-source-toggle"
              data-mode={sourceMode ? "source" : "preview"}
              onClick={toggleSource}
            >
              {sourceMode ? (
                <EyeIcon className="preview-pane-icon" />
              ) : (
                <CodeIcon className="preview-pane-icon" />
              )}
              <span>{sourceMode ? "预览" : "查看源码"}</span>
            </button>
          )}
          {/* 1009 评论（她点 `button.preview-pane-button`「这边三个功能缺少气泡提示」）：
              三颗图标按钮的气泡文案沿用原来各颗的 `title` 原文，`title` 换成
              `aria-label`（去掉原生 title 以免与气泡叠成两层提示；图标按钮的
              可访问名仍由 aria-label 给）。位置与 ChatHeader 工具条同档 = `bottom`。 */}
          <Tooltip text="选择元素并评论" position="bottom">
            <button
              className={`preview-pane-button${pickerActive ? " active" : ""}`}
              aria-label="选择元素并评论"
              aria-pressed={pickerActive}
              data-testid="preview-picker-toggle"
              onClick={togglePicker}
            >
              <InspectorCursorIcon className="preview-pane-icon" />
            </button>
          </Tooltip>
          <Tooltip text="在浏览器中打开" position="bottom">
            <button
              className="preview-pane-button"
              aria-label="在浏览器中打开"
              data-testid="preview-open-external"
              onClick={handleOpenExternal}
            >
              <OpenBrowserIcon className="preview-pane-icon" />
            </button>
          </Tooltip>
          {toolbarExtra}
        </>
      }
      betweenToolbarAndBody={
        pickerUnsupported && (
          <div
            className="preview-pane-hint"
            data-testid="preview-picker-unsupported"
          >
            该页面暂不支持元素拾取
          </div>
        )
      }
      bodyClassName="preview-pane-body"
    >
      {/* guest 一直挂着：源码态只把它藏起来（visibility），翻回预览时页面不重新
          加载，acquire/release 引用计数与跨会话保活台账一个字都不动。 */}
      <webview
        ref={webviewRef}
        className={`preview-pane-webview${sourceMode ? " is-source-hidden" : ""}`}
        preload={window.wavePickerPreloadPath}
        webpreferences="sandbox=yes, contextIsolation=yes"
      />
      {sourceMode && filePath !== undefined && (
        <div className="preview-pane-source" data-testid="preview-source">
          {source?.status === "ready" ? (
            <>
              {source.truncated && (
                <div
                  className="preview-pane-source-note"
                  data-testid="preview-source-truncated"
                >
                  文件较大，只显示开头部分（与文件面板是同一条读取上限）。
                </div>
              )}
              {/* 文件面板同一条只读代码链：语言按扩展名走 languageFor(path)，
                  所以 .html 就是 html 语法、主题/行高/行号与文件面板一致。 */}
              <ReadOnlyCodeView path={filePath} content={source.content} />
            </>
          ) : source?.status === "failed" ? (
            <div
              className="preview-pane-error"
              data-testid="preview-source-error"
            >
              <span>{source.error}</span>
              <button
                className="preview-pane-button"
                data-testid="preview-source-retry"
                onClick={() => void loadSource()}
              >
                重试
              </button>
            </div>
          ) : (
            <div
              className="file-pane-status file-pane-status--loading"
              data-testid="preview-source-loading"
            >
              <i className="codicon codicon-loading codicon-modifier-spin" />
              <span>正在读取…</span>
            </div>
          )}
        </div>
      )}
      {!displayUrl && !sourceMode && (
        <div className="preview-tab-new" data-testid="preview-tab-new">
          <PanelKindIcon
            kind="preview"
            size={24}
            className="preview-tab-new-icon"
          />
          <span>在上方地址栏输入网址开始预览</span>
          {/* 空页发现区（场景 19）：只有桌面端会把这块递进来；插件端/无服务
              配置时保持原来那一行提示，一个像素都不变。 */}
          {emptyContent}
        </div>
      )}
      {loadError && !sourceMode && (
        <div className="preview-pane-error" data-testid="preview-error">
          <span>页面加载失败：{loadError}</span>
          <button
            className="preview-pane-button"
            data-testid="preview-retry"
            onClick={() => {
              setLoadError(null);
              (onRetry ?? handleRefresh)();
            }}
          >
            重试
          </button>
        </div>
      )}
      {footer}
    </PaneShell>
  );
};

export default PreviewPane;
