/**
 * Application menu + session-switch + 新对话/并排新对话/关闭分屏
 * (CmdOrCtrl+N / CmdOrCtrl+Shift+N / CmdOrCtrl+W) + panel-toggle shortcuts.
 *
 * The switch keys — Ctrl+Tab / Ctrl+Shift+Tab on every platform, plus
 * Cmd+Shift+] / Cmd+Shift+[ on macOS (aligned with Claude Code Desktop) — and
 * the panel-toggle keys (Shift+Cmd+P / Shift+Cmd+D / Ctrl+` on macOS) are
 * handled via `before-input-event`, NOT registered menu accelerators:
 * Chromium never delivers Ctrl+Tab to the page, and before-input-event is the
 * single interception point that works identically across platforms and
 * covers both the main window and the preview <webview> guest. Menu items
 * therefore carry `registerAccelerator: false` — the displayed shortcut is
 * informational, and clicking the item takes the exact same code path.
 *
 * The preview back/forward keys (Cmd+[ / Cmd+] on macOS, Ctrl+[ / Ctrl+] on
 * Windows/Linux) use the same mechanism but are attached to the preview guest
 * only, and they act on that guest directly via `guest.navigationHistory`
 * instead of going through the webview: the event can only come from the guest
 * that has focus, so that guest *is* the target — no paneId, no IPC, and no way
 * to pick the wrong pane in a split layout (same as Claude Code Desktop).
 *
 * CmdOrCtrl+N / CmdOrCtrl+Shift+N / CmdOrCtrl+W, in contrast, ARE registered
 * accelerators: menu accelerators fire app-wide (even while the preview guest
 * has focus) and — for Cmd+N / Cmd+W — preempt the default Electron behavior
 * (new window / close window), which the single-window app must suppress.
 *
 * For that preemption to work, 关闭分屏 must be the ONLY Cmd+W claimant: the
 * 文件 menu keeps a Close Window item on macOS, and the default 窗口 submenu
 * ends with Close (Cmd+W) off macOS. Both precede the 对话 menu in menu-bar
 * order, so their Cmd+W would win and close the whole window.
 * buildApplicationMenuTemplate therefore keeps those items but strips their
 * Cmd+W accelerator.
 */

import {
  Menu,
  type ContextMenuParams,
  type Input,
  type MenuItemConstructorOptions,
  type WebContents,
} from "electron";

export type PanelKind =
  | "preview"
  | "diff"
  | "terminal"
  | "file"
  | "plan"
  | "tasks";

export interface DesktopMenuActions {
  nextSession: () => void;
  prevSession: () => void;
  newSession: () => void;
  newSessionInPane: () => void;
  closePane: () => void;
  togglePanel: (kind: PanelKind) => void;
  openPermissionModeMenu: () => void;
}

export interface SessionMenuState {
  canNewSession: boolean;
  canClosePane: boolean;
}

type SwitchDirection = "next" | "prev";

export type PreviewHistoryDirection = "back" | "forward";

/**
 * Map a before-input-event Input to a switch direction, or null when the key
 * is unrelated. Modifier sets must match exactly so combos like Ctrl+Alt+Tab
 * (OS window switcher) are left alone. The macOS bracket combos match on
 * `code` rather than `key` because Shift turns ]/[ into }/{ in `key`.
 */
export function matchSessionSwitchInput(
  input: Input,
  isMac: boolean,
): SwitchDirection | null {
  // Non-text key presses arrive as keyDown or rawKeyDown depending on
  // platform/modifiers; a single press never emits both.
  if (input.type !== "keyDown" && input.type !== "rawKeyDown") return null;
  if (input.control && !input.meta && !input.alt && input.key === "Tab") {
    return input.shift ? "prev" : "next";
  }
  if (isMac && input.meta && input.shift && !input.control && !input.alt) {
    if (input.code === "BracketRight") return "next";
    if (input.code === "BracketLeft") return "prev";
  }
  return null;
}

/**
 * Map a before-input-event Input to a panel kind, or null when unrelated.
 * macOS: Shift+Cmd+P (preview) / Shift+Cmd+D (diff) / Shift+Cmd+F (file);
 * Windows/Linux: Ctrl+Shift+P / Ctrl+Shift+D / Ctrl+Shift+F; terminal is Ctrl+`
 * on every platform. The file panel's key is Claude Code Desktop's "Toggle
 * Files" (cmd+shift+f); it is a toggle, not a second "open", so it does not
 * collide with Cmd/Ctrl+F (find inside the open file). On Windows Ctrl+Shift+F
 * is also the Microsoft Pinyin simplified↔traditional toggle, so the IME eats
 * it while it is in Chinese mode — the 面板 → 文件 menu item remains.
 * Letters match on `code` because Shift uppercases them in `key`.
 */
export function matchPanelToggleInput(
  input: Input,
  isMac: boolean,
): PanelKind | null {
  if (input.type !== "keyDown" && input.type !== "rawKeyDown") return null;
  if (
    input.control &&
    !input.meta &&
    !input.alt &&
    !input.shift &&
    input.code === "Backquote"
  ) {
    return "terminal";
  }
  const primary = isMac ? input.meta : input.control;
  const secondary = isMac ? input.control : input.meta;
  if (primary && input.shift && !secondary && !input.alt) {
    if (input.code === "KeyP") return "preview";
    if (input.code === "KeyD") return "diff";
    if (input.code === "KeyF") return "file";
  }
  return null;
}

/**
 * Map a before-input-event Input to the permission-mode-menu request (Cmd+Shift+M
 * on macOS / Ctrl+Shift+M on Windows/Linux, aligned with Claude Code Desktop).
 * Returns true only for an exact modifier match — letters match on `code`
 * because Shift uppercases them in `key`.
 */
export function matchPermissionModeInput(
  input: Input,
  isMac: boolean,
): boolean {
  if (input.type !== "keyDown" && input.type !== "rawKeyDown") return false;
  const primary = isMac ? input.meta : input.control;
  const secondary = isMac ? input.control : input.meta;
  return (
    primary && input.shift && !secondary && !input.alt && input.code === "KeyM"
  );
}

/**
 * Map a before-input-event Input to a preview-history move, or null.
 * macOS: Cmd+[ / Cmd+]; Windows/Linux: Ctrl+[ / Ctrl+] (aligned with Claude
 * Code Desktop, which matches the same pair inside the preview guest).
 * Matches on `code` because `key` is layout-dependent, and requires the exact
 * modifier set: Shift turns these into the session-switch combo above
 * (Cmd+Shift+[ / ]) and Ctrl+Alt+[ belongs to the OS / layout, so both are left
 * alone.
 */
export function matchPreviewHistoryInput(
  input: Input,
  isMac: boolean,
): PreviewHistoryDirection | null {
  if (input.type !== "keyDown" && input.type !== "rawKeyDown") return null;
  const primary = isMac ? input.meta : input.control;
  const secondary = isMac ? input.control : input.meta;
  if (!primary || secondary || input.shift || input.alt) return null;
  if (input.code === "BracketLeft") return "back";
  if (input.code === "BracketRight") return "forward";
  return null;
}

/** Full application menu: platform defaults + 对话/面板 menus. */
export function buildApplicationMenuTemplate(
  actions: DesktopMenuActions,
  isMac: boolean,
  panelChecked: PanelKind[] = [],
): MenuItemConstructorOptions[] {
  return [
    ...(isMac ? [{ role: "appMenu" } as MenuItemConstructorOptions] : []),
    // 全平台显式中文菜单：role 菜单（fileMenu/editMenu/viewMenu）在 Windows/
    // Linux 上硬编码英文标签、macOS 上跟随系统语言，无法保证中文；子项一律
    // 保留 role（原生行为与快捷键）+ 中文 label（Electron 官方最佳实践）。
    {
      label: "文件",
      submenu: [
        // macOS fileMenu = Close Window (Cmd+W) — keep the item so the window
        // can still be closed from the menu, but strip the accelerator (an
        // explicit '' overrides the role default) so 关闭分屏 is the sole
        // Cmd+W claimant. Windows/Linux fileMenu = Quit, and the quit gets an
        // explicit Ctrl+Q: Electron's `quit` role carries no accelerator on
        // Windows (Linux's default happens to be Ctrl+Q), which left Windows
        // users with no keyboard way out once 关闭 = 最小化到托盘 made Alt+F4
        // hide the window instead of quitting. Ctrl+Q matches Claude Code
        // Desktop's 文件 → Quit. Deliberately NOT `CmdOrCtrl+Q`: on macOS the
        // app menu's `quit` role already owns Cmd+Q, and this menu is the
        // macOS Close Window branch anyway.
        ...(isMac
          ? ([
              { role: "close", accelerator: "", label: "关闭窗口" },
            ] as MenuItemConstructorOptions[])
          : ([
              { role: "quit", accelerator: "Ctrl+Q", label: "退出" },
            ] as MenuItemConstructorOptions[])),
      ],
    },
    {
      label: "编辑",
      submenu: [
        { role: "undo", label: "撤销" },
        { role: "redo", label: "重做" },
        { type: "separator" },
        { role: "cut", label: "剪切" },
        { role: "copy", label: "复制" },
        { role: "paste", label: "粘贴" },
        ...(isMac
          ? ([
              { role: "pasteAndMatchStyle", label: "粘贴并匹配样式" },
            ] as MenuItemConstructorOptions[])
          : []),
        { role: "delete", label: "删除" },
        { type: "separator" },
        { role: "selectAll", label: "全选" },
      ],
    },
    {
      label: "对话",
      submenu: [
        {
          id: "new-session",
          label: "新对话",
          accelerator: "CmdOrCtrl+N",
          click: () => actions.newSession(),
        },
        {
          id: "new-session-in-pane",
          label: "并排新对话",
          accelerator: "CmdOrCtrl+Shift+N",
          click: () => actions.newSessionInPane(),
        },
        {
          id: "close-pane",
          label: "关闭分屏",
          accelerator: "CmdOrCtrl+W",
          click: () => actions.closePane(),
        },
        { type: "separator" },
        {
          label: "下一个对话",
          accelerator: isMac ? "Cmd+Shift+]" : "Ctrl+Tab",
          registerAccelerator: false,
          click: () => actions.nextSession(),
        },
        {
          label: "上一个对话",
          accelerator: isMac ? "Cmd+Shift+[" : "Ctrl+Shift+Tab",
          registerAccelerator: false,
          click: () => actions.prevSession(),
        },
        { type: "separator" },
        {
          id: "open-permission-mode",
          label: "权限模式…",
          accelerator: isMac ? "Cmd+Shift+M" : "Ctrl+Shift+M",
          registerAccelerator: false,
          click: () => actions.openPermissionModeMenu(),
        },
      ],
    },
    {
      label: "面板",
      submenu: [
        {
          label: "预览",
          type: "checkbox",
          checked: panelChecked.includes("preview"),
          accelerator: isMac ? "Shift+Cmd+P" : "Ctrl+Shift+P",
          registerAccelerator: false,
          click: () => actions.togglePanel("preview"),
        },
        {
          label: "计划",
          type: "checkbox",
          checked: panelChecked.includes("plan"),
          click: () => actions.togglePanel("plan"),
        },
        {
          label: "差异",
          type: "checkbox",
          checked: panelChecked.includes("diff"),
          accelerator: isMac ? "Shift+Cmd+D" : "Ctrl+Shift+D",
          registerAccelerator: false,
          click: () => actions.togglePanel("diff"),
        },
        {
          label: "终端",
          type: "checkbox",
          checked: panelChecked.includes("terminal"),
          accelerator: "Ctrl+`",
          registerAccelerator: false,
          click: () => actions.togglePanel("terminal"),
        },
        {
          label: "文件",
          type: "checkbox",
          checked: panelChecked.includes("file"),
          accelerator: isMac ? "Shift+Cmd+F" : "Ctrl+Shift+F",
          registerAccelerator: false,
          click: () => actions.togglePanel("file"),
        },
        {
          // 后台任务面板无快捷键（spec desktop-right-panel.md「后台任务面板」：
          // 入口是 `/tasks`、面板「＋」菜单与本项）。
          label: "后台任务",
          type: "checkbox",
          checked: panelChecked.includes("tasks"),
          click: () => actions.togglePanel("tasks"),
        },
      ],
    },
    {
      label: "视图",
      submenu: [
        { role: "reload", label: "重新加载" },
        { role: "forceReload", label: "强制重新加载" },
        { role: "toggleDevTools", label: "开发者工具" },
        { type: "separator" },
        { role: "resetZoom", label: "实际大小" },
        { role: "zoomIn", label: "放大" },
        { role: "zoomOut", label: "缩小" },
        { type: "separator" },
        { role: "togglefullscreen", label: "切换全屏" },
      ],
    },
    // macOS windowMenu has no Close item; off-macOS the default windowMenu
    // ends with Close (Cmd+W) — same conflict, so keep only Minimize / Zoom
    // (plus 全部置于前端 on macOS).
    {
      label: "窗口",
      submenu: [
        { role: "minimize", label: "最小化" },
        { role: "zoom", label: "缩放" },
        ...(isMac
          ? ([
              { role: "front", label: "全部置于前端" },
            ] as MenuItemConstructorOptions[])
          : []),
      ],
    },
  ];
}

export function installApplicationMenu(
  actions: DesktopMenuActions,
  panelChecked: PanelKind[] = [],
): void {
  const template = buildApplicationMenuTemplate(
    actions,
    process.platform === "darwin",
    panelChecked,
  );
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** Reflect host pane/streaming state in the 新对话 / 关闭分屏 menu items. */
export function updateMenuState(state: SessionMenuState): void {
  const menu = Menu.getApplicationMenu();
  const newItem = menu?.getMenuItemById("new-session");
  if (newItem) newItem.enabled = state.canNewSession;
  const newPaneItem = menu?.getMenuItemById("new-session-in-pane");
  if (newPaneItem) newPaneItem.enabled = state.canNewSession;
  const closeItem = menu?.getMenuItemById("close-pane");
  if (closeItem) closeItem.enabled = state.canClosePane;
}

export interface DesktopShortcutOptions {
  /**
   * 预览前进 / 后退的执行器，由**拿到那个 guest 的调用方**构造
   * （`index.ts` 的 did-attach-webview 里闭包住 `guest.navigationHistory`）。
   *
   * 为什么是执行器而不是一条「发命令给渲染端」的动作：`before-input-event`
   * 只发给获焦的 webContents，而这对键只挂在预览 guest 上 —— 事件能从谁身上
   * 冒出来，谁就是用户正在操作的那个 panel。就地操作这个 guest 是最短且唯一
   * 无歧义的路径（对齐 Claude Code Desktop）。绕去渲染端就得回答「哪个 pane
   * 是焦点的」，而渲染端根本收不到 guest 内的点击（事件不冒泡出 guest），
   * 宿主侧的 focusedPaneId 会过期 ⇒ 多分屏下退错 pane 的预览。
   */
  previewHistory?: (direction: PreviewHistoryDirection) => void;
}

/** Wire the switch/toggle keys onto a webContents (main window or preview guest). */
export function attachDesktopShortcutKeys(
  contents: WebContents,
  actions: DesktopMenuActions,
  options: DesktopShortcutOptions = {},
): void {
  contents.on("before-input-event", (event, input) => {
    const isMac = process.platform === "darwin";
    const direction = matchSessionSwitchInput(input, isMac);
    if (direction) {
      event.preventDefault();
      if (direction === "next") actions.nextSession();
      else actions.prevSession();
      return;
    }
    const kind = matchPanelToggleInput(input, isMac);
    if (kind) {
      event.preventDefault();
      actions.togglePanel(kind);
      return;
    }
    if (matchPermissionModeInput(input, isMac)) {
      event.preventDefault();
      actions.openPermissionModeMenu();
      return;
    }
    // Last on purpose: the bare-bracket combos are the narrowest claim here, so
    // they must never preempt the switch/toggle keys above.
    if (options.previewHistory) {
      const move = matchPreviewHistoryInput(input, isMac);
      if (move) {
        event.preventDefault();
        options.previewHistory(move);
      }
    }
  });
}

/** The dictionary popup only ever looks up a word; keep the label to one short line. */
function selectionLabel(selectionText: string): string {
  const text = selectionText.replace(/\s+/g, " ").trim();
  return text.length > 24 ? `${text.slice(0, 24)}…` : text;
}

/**
 * Menu template for one right-click, or `[]` when nothing applies (in which case
 * no menu is shown at all — same as before).
 *
 * Images: 复制图片 (copyImageAt).
 * Text (a selection anywhere, or any position inside an editable field): the
 * macOS 查词 item (showDefinitionForSelection opens the native dictionary panel,
 * i.e. the same thing Chromium's own "Look Up" does — Electron's role list has
 * neither `lookUpSelection` nor `translate`, so the item is hand-built), then
 * copy/cut/paste driven by `params.editFlags`, then 全选, then on macOS the
 * system Services submenu.
 */
function buildContextMenuTemplate(
  contents: WebContents,
  params: ContextMenuParams,
  isMac: boolean,
): MenuItemConstructorOptions[] {
  if (params.mediaType === "image" && params.srcURL) {
    return [
      {
        label: "复制图片",
        click: () => contents.copyImageAt(params.x, params.y),
      },
    ];
  }

  const hasSelection = params.selectionText.trim().length > 0;
  if (!hasSelection && !params.isEditable) return [];

  const template: MenuItemConstructorOptions[] = [];
  if (isMac && hasSelection && !params.linkURL) {
    template.push({
      label: `查词 “${selectionLabel(params.selectionText)}”`,
      click: () => contents.showDefinitionForSelection(),
    });
    template.push({ type: "separator" });
  }
  if (params.isEditable) {
    template.push(
      { role: "cut", label: "剪切", enabled: params.editFlags.canCut },
      { role: "copy", label: "复制", enabled: params.editFlags.canCopy },
      { role: "paste", label: "粘贴", enabled: params.editFlags.canPaste },
    );
  } else {
    template.push({
      role: "copy",
      label: "复制",
      enabled: params.editFlags.canCopy,
    });
  }
  template.push({
    role: "selectAll",
    label: "全选",
    enabled: params.editFlags.canSelectAll,
  });
  if (isMac) {
    template.push({ type: "separator" }, { role: "services" });
  }
  return template;
}

/**
 * Right-click context menu. Electron ships no default context menu, so without
 * this a right-click does nothing at all.
 *
 * `frame: params.frame` is not optional on macOS: Writing Tools / AutoFill /
 * Services stay disabled in an Electron context menu unless the menu is popped
 * up with the WebFrameMain it belongs to.
 *
 * The whole template is built per right-click — nothing runs (and nothing is
 * registered) between right-clicks. Deliberately no spellcheck suggestions:
 * consuming `params.dictionarySuggestions` would turn on the OS spellchecker for
 * the entire page, which is the one part of this that would actually cost.
 */
export function attachContextMenu(
  contents: WebContents,
  isMac = process.platform === "darwin",
): void {
  contents.on("context-menu", (_event, params) => {
    const template = buildContextMenuTemplate(contents, params, isMac);
    if (template.length === 0) return;
    Menu.buildFromTemplate(template).popup({
      frame: params.frame ?? undefined,
    });
  });
}
