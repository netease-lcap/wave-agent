import React, {
  forwardRef,
  useCallback,
  useImperativeHandle,
  useRef,
} from "react";
import type { PermissionMode } from "../types";
import { useRovingMenu } from "../utils/useRovingMenu";
import { Tooltip } from "./Tooltip";
import {
  PermCaretIcon,
  PermModeAcceptIcon,
  PermModeAskIcon,
  PermModeBypassIcon,
  PermModePlanIcon,
} from "./HeaderIcons";

/**
 * 权限模式选择器（下拉按钮 + listbox）。
 *
 * 两处共用同一份实现：输入框底栏那颗按钮，和对话信息栏「设置」卡里的那一行
 * （spec desktop-session-rail.md 场景 57：两处的清单、当前值高亮、选中行为完全一致）。
 * 复制一份的话，清单或命令迟早只改一处 —— 所以这里只做界面，选中之后发什么命令由
 * 调用方在 `onChange` 里决定（底栏与卡片发的都是 `setPermissionMode`）。
 *
 * 自绘下拉而不用原生 `<select>`：原生弹层默认向下展开，在 JCEF 的 webview 底边会被裁，
 * 而这里要用 CSS 决定往上还是往下展开（底栏向上、卡片里向下）。
 */
export const PERMISSION_MODES: { value: PermissionMode; label: string }[] = [
  { value: "default", label: "修改前询问" },
  { value: "acceptEdits", label: "自动接受修改" },
  { value: "plan", label: "计划模式" },
  { value: "bypassPermissions", label: "跳过权限确认" },
];

export const permissionModeLabel = (m?: PermissionMode): string =>
  PERMISSION_MODES.find((x) => x.value === m)?.label ?? "修改前询问";

const permissionModeIcon = (m?: PermissionMode): React.ReactNode => {
  switch (m) {
    case "acceptEdits":
      return <PermModeAcceptIcon className="permission-mode-icon" />;
    case "bypassPermissions":
      return <PermModeBypassIcon className="permission-mode-icon" />;
    case "plan":
      return <PermModePlanIcon className="permission-mode-icon" />;
    default:
      return <PermModeAskIcon className="permission-mode-icon" />;
  }
};

export interface PermissionModePickerProps {
  permissionMode?: PermissionMode;
  disabled?: boolean;
  /** 选中某一档之后做什么（底栏与卡片都发 `setPermissionMode`）。 */
  onChange: (mode: PermissionMode) => void;
  /**
   * 触发按钮收成图标时（底栏的图标档）按钮上只剩一个盾牌、含义不直观，调用方传一句
   * 气泡文案；不传就不包。
   */
  triggerTooltip?: string;
}

export interface PermissionModePickerHandle {
  /** 打开下拉并把焦点放到当前档上（Cmd/Ctrl+Shift+M 与宿主转发的快捷键走这里）。 */
  openMenu: () => void;
}

export const PermissionModePicker = forwardRef<
  PermissionModePickerHandle,
  PermissionModePickerProps
>(function PermissionModePicker(
  { permissionMode, disabled, onChange, triggerTooltip },
  ref,
) {
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const selectedIndex = Math.max(
    0,
    PERMISSION_MODES.findIndex(
      (m) => m.value === (permissionMode || "default"),
    ),
  );

  const menu = useRovingMenu(menuRef, {
    itemSelector: ".permission-mode-item",
    itemCount: PERMISSION_MODES.length,
    triggerRef,
    closeOnActivate: true,
    onActivate: (i) => onChange(PERMISSION_MODES[i].value),
  });

  const openMenu = useCallback(() => {
    menu.openMenu(selectedIndex);
  }, [menu, selectedIndex]);

  useImperativeHandle(ref, () => ({ openMenu }), [openMenu]);

  const open = menu.open;

  const triggerButton = (
    <button
      type="button"
      ref={triggerRef}
      className={`permission-mode-select mode-${permissionMode || "default"}`}
      aria-label="权限模式"
      aria-haspopup="listbox"
      aria-expanded={open}
      disabled={disabled}
      onClick={() => {
        if (open) {
          menu.closeMenu();
        } else {
          openMenu();
        }
      }}
    >
      {permissionModeIcon(permissionMode)}
      <span className="permission-mode-label">
        {permissionModeLabel(permissionMode)}
      </span>
      <PermCaretIcon className="permission-mode-caret" />
    </button>
  );

  return (
    <div className="permission-mode-container" ref={menuRef}>
      {triggerTooltip ? (
        <Tooltip text={triggerTooltip} position="top" keyboardFocusOnly>
          {triggerButton}
        </Tooltip>
      ) : (
        triggerButton
      )}
      {open && (
        <ul className="permission-mode-menu" role="listbox">
          {PERMISSION_MODES.map((m, i) => (
            <li
              key={m.value}
              role="option"
              data-value={m.value}
              aria-selected={m.value === (permissionMode || "default")}
              className={`permission-mode-item mode-${m.value}${
                m.value === (permissionMode || "default") ? " selected" : ""
              }`}
              {...menu.getItemProps(i)}
            >
              {permissionModeIcon(m.value)}
              {m.label}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});
