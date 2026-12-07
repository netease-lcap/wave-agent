/**
 * 面板里两条「焦点跳转」的落点（spec desktop/desktop-search-palette.md 故事 4）。
 *
 * 落点一律按「用户此刻能看见、能接着操作」挑：找不到就返回 false，调用方什么
 * 都不做 —— 不许把焦点交给一个被盖住的元素（用户会以为快捷键坏了）。
 *
 * 这里的查询都走 DOM 而不是组件 ref：落点分布在两个组件里（`DesktopSidebar` 的
 * 会话行、`ChatApp` 里每个分屏的输入框），而面板是 `DesktopShell` 的兄弟节点，
 * 中间不经过任何一条已有的 props 通道。宿主切分屏时下发的 `focusInput` 消息也是
 * 按同一套选择器找落点的，两边判据保持一致。
 */

/** 左栏：当前对话那一行 → 第一条可见的对话行 → 顶栏「新建对话」入口。 */
export function focusSidebarSessionRow(): boolean {
  const current = document.querySelector<HTMLElement>(
    "[data-session-main][aria-current]",
  );
  const first = document.querySelector<HTMLElement>("[data-session-main]");
  const newSession = document.querySelector<HTMLElement>(
    '[data-testid="desktop-new-session"]',
  );
  const target = current ?? first ?? newSession;
  if (!target) return false;
  target.focus();
  return true;
}

/**
 * 当前分屏的输入框。
 *
 * 会话里停在等待确认的弹窗上时输入框是隐藏的（`display: none` 在输入区容器上），
 * 对它 `focus()` 会静默失败 —— 那时把焦点交给弹窗的主按钮，与宿主切分屏时
 * 下发 `focusInput` 的落点规则一致（见 `ChatApp` 的 `focusInput` 分支）。
 */
export function focusPaneComposer(paneId: string | null): boolean {
  if (!paneId) return false;
  const pane = document.querySelector<HTMLElement>(
    `[data-testid="desktop-pane-${paneId}"]`,
  );
  if (!pane) return false;
  const confirmButton =
    pane.querySelector<HTMLElement>(
      ".confirm-dialog-btn-confirm:not([disabled])",
    ) ??
    pane.querySelector<HTMLElement>(".confirmation-btn-apply:not([disabled])");
  const target =
    confirmButton ??
    pane.querySelector<HTMLElement>('[data-testid="message-input"]');
  if (!target) return false;
  target.focus();
  return true;
}
