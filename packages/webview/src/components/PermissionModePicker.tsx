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
 * 输入框底栏这一处是唯一入口（spec desktop-session-rail.md 场景 61：模型与权限模式
 * 只在底栏改，列里不出现「设置」卡）。设置卡连同卡里那一行已经在 #3310 删掉，这里
 * 只剩一个消费者 —— 选中之后发什么命令由调用方在 `onChange` 里决定（底栏发的是
 * `setPermissionMode`）。
 *
 * 自绘下拉而不用原生 `<select>`：原生弹层默认向下展开，在 JCEF 的 webview 底边会被裁，
 * 而这里要用 CSS 让它在按钮上方展开（`.permission-mode-menu` 的 `bottom: 100%`）。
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
  /** 选中某一档之后做什么（底栏发 `setPermissionMode`）。 */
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
