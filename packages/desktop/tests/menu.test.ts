import { describe, it, expect, vi, beforeEach } from "vitest";
import type {
  ContextMenuParams,
  Input,
  MenuItemConstructorOptions,
  WebContents,
} from "electron";
import { Menu } from "electron";
import {
  attachContextMenu,
  attachDesktopShortcutKeys,
  buildApplicationMenuTemplate,
  installApplicationMenu,
  matchPanelToggleInput,
  matchPermissionModeInput,
  matchPreviewHistoryInput,
  matchSessionSwitchInput,
  updateMenuState,
} from "../src/main/menu";

const keyEvent = (overrides: Partial<Input>): Input =>
  ({
    type: "keyDown",
    key: "",
    code: "",
    isAutoRepeat: false,
    isComposing: false,
    shift: false,
    control: false,
    alt: false,
    meta: false,
    ...overrides,
  }) as Input;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("matchSessionSwitchInput", () => {
  it("maps Ctrl+Tab to next and Ctrl+Shift+Tab to prev", () => {
    expect(
      matchSessionSwitchInput(keyEvent({ key: "Tab", control: true }), false),
    ).toBe("next");
    expect(
      matchSessionSwitchInput(
        keyEvent({ key: "Tab", control: true, shift: true }),
        false,
      ),
    ).toBe("prev");
  });

  it("accepts rawKeyDown (non-text presses arrive as rawKeyDown on some platforms)", () => {
    expect(
      matchSessionSwitchInput(
        keyEvent({ type: "rawKeyDown", key: "Tab", control: true }),
        false,
      ),
    ).toBe("next");
    expect(
      matchSessionSwitchInput(
        keyEvent({
          type: "rawKeyDown",
          key: "Tab",
          control: true,
          shift: true,
        }),
        false,
      ),
    ).toBe("prev");
  });

  it("ignores keyUp and char events", () => {
    expect(
      matchSessionSwitchInput(
        keyEvent({ type: "keyUp", key: "Tab", control: true }),
        false,
      ),
    ).toBeNull();
    expect(
      matchSessionSwitchInput(
        keyEvent({ type: "char", key: "Tab", control: true }),
        false,
      ),
    ).toBeNull();
  });

  it("ignores plain Tab and Tab with extra modifiers", () => {
    expect(matchSessionSwitchInput(keyEvent({ key: "Tab" }), false)).toBeNull();
    expect(
      matchSessionSwitchInput(keyEvent({ key: "Tab", shift: true }), false),
    ).toBeNull();
    // Ctrl+Alt+Tab is the OS window switcher on some platforms — leave it alone.
    expect(
      matchSessionSwitchInput(
        keyEvent({ key: "Tab", control: true, alt: true }),
        false,
      ),
    ).toBeNull();
    expect(
      matchSessionSwitchInput(
        keyEvent({ key: "Tab", control: true, meta: true }),
        true,
      ),
    ).toBeNull();
  });

  it("maps Cmd+Shift+]/[ on macOS, matching on code (Shift turns ] into } in key)", () => {
    expect(
      matchSessionSwitchInput(
        keyEvent({ key: "}", code: "BracketRight", meta: true, shift: true }),
        true,
      ),
    ).toBe("next");
    expect(
      matchSessionSwitchInput(
        keyEvent({ key: "{", code: "BracketLeft", meta: true, shift: true }),
        true,
      ),
    ).toBe("prev");
  });

  it("rejects the bracket combos off macOS or with wrong modifiers", () => {
    // Windows/Linux: Cmd(Win)+Shift+] must not switch sessions.
    expect(
      matchSessionSwitchInput(
        keyEvent({ code: "BracketRight", meta: true, shift: true }),
        false,
      ),
    ).toBeNull();
    // Without Shift, Cmd+] / Cmd+[ are not session-switch keys.
    expect(
      matchSessionSwitchInput(
        keyEvent({ code: "BracketRight", meta: true }),
        true,
      ),
    ).toBeNull();
    expect(
      matchSessionSwitchInput(
        keyEvent({
          code: "BracketRight",
          meta: true,
          shift: true,
          control: true,
        }),
        true,
      ),
    ).toBeNull();
  });
});

describe("matchPanelToggleInput", () => {
  it("maps Shift+Cmd+P/D to preview/diff on macOS, matching on code", () => {
    expect(
      matchPanelToggleInput(
        keyEvent({ key: "P", code: "KeyP", meta: true, shift: true }),
        true,
      ),
    ).toBe("preview");
    expect(
      matchPanelToggleInput(
        keyEvent({ key: "D", code: "KeyD", meta: true, shift: true }),
        true,
      ),
    ).toBe("diff");
  });

  it("maps Ctrl+Shift+P/D to preview/diff on Windows/Linux", () => {
    expect(
      matchPanelToggleInput(
        keyEvent({ key: "P", code: "KeyP", control: true, shift: true }),
        false,
      ),
    ).toBe("preview");
    expect(
      matchPanelToggleInput(
        keyEvent({ key: "D", code: "KeyD", control: true, shift: true }),
        false,
      ),
    ).toBe("diff");
  });

  it("maps Ctrl+` to terminal on every platform", () => {
    expect(
      matchPanelToggleInput(
        keyEvent({ key: "`", code: "Backquote", control: true }),
        true,
      ),
    ).toBe("terminal");
    expect(
      matchPanelToggleInput(
        keyEvent({ key: "`", code: "Backquote", control: true }),
        false,
      ),
    ).toBe("terminal");
  });

  it("accepts rawKeyDown for non-text presses", () => {
    expect(
      matchPanelToggleInput(
        keyEvent({ type: "rawKeyDown", code: "KeyD", meta: true, shift: true }),
        true,
      ),
    ).toBe("diff");
  });

  it("ignores keyUp/char events", () => {
    expect(
      matchPanelToggleInput(
        keyEvent({ type: "keyUp", code: "KeyP", meta: true, shift: true }),
        true,
      ),
    ).toBeNull();
    expect(
      matchPanelToggleInput(
        keyEvent({ type: "char", code: "KeyP", meta: true, shift: true }),
        true,
      ),
    ).toBeNull();
  });

  it("rejects the letter combos without Shift, on the wrong platform, or with extra modifiers", () => {
    // Without Shift: Cmd+D / Cmd+P are not panel toggles.
    expect(
      matchPanelToggleInput(keyEvent({ code: "KeyD", meta: true }), true),
    ).toBeNull();
    // macOS: Ctrl+Shift+D on the wrong primary (control) must not toggle.
    expect(
      matchPanelToggleInput(
        keyEvent({ code: "KeyD", control: true, shift: true }),
        true,
      ),
    ).toBeNull();
    // Windows/Linux: Meta(Win)+Shift+D must not toggle.
    expect(
      matchPanelToggleInput(
        keyEvent({ code: "KeyD", meta: true, shift: true }),
        false,
      ),
    ).toBeNull();
    // Ctrl+Alt+Shift+D (OS-level) must be left alone.
    expect(
      matchPanelToggleInput(
        keyEvent({ code: "KeyD", control: true, shift: true, alt: true }),
        false,
      ),
    ).toBeNull();
    // Non-panel keys (e.g. KeyA) return null.
    expect(
      matchPanelToggleInput(
        keyEvent({ code: "KeyA", meta: true, shift: true }),
        true,
      ),
    ).toBeNull();
  });

  it("maps Shift+Cmd+F / Ctrl+Shift+F to file (Claude Code Desktop Toggle Files)", () => {
    expect(
      matchPanelToggleInput(
        keyEvent({ key: "F", code: "KeyF", meta: true, shift: true }),
        true,
      ),
    ).toBe("file");
    expect(
      matchPanelToggleInput(
        keyEvent({ key: "F", code: "KeyF", control: true, shift: true }),
        false,
      ),
    ).toBe("file");
  });

  it("does not map Cmd/Ctrl+F to file (that is find, and needs Shift)", () => {
    expect(
      matchPanelToggleInput(keyEvent({ code: "KeyF", meta: true }), true),
    ).toBeNull();
    expect(
      matchPanelToggleInput(keyEvent({ code: "KeyF", control: true }), false),
    ).toBeNull();
  });
});

describe("matchPermissionModeInput", () => {
  it("maps Cmd+Shift+M on macOS and Ctrl+Shift+M on Windows/Linux", () => {
    expect(
      matchPermissionModeInput(
        keyEvent({ key: "M", code: "KeyM", meta: true, shift: true }),
        true,
      ),
    ).toBe(true);
    expect(
      matchPermissionModeInput(
        keyEvent({ key: "M", code: "KeyM", control: true, shift: true }),
        false,
      ),
    ).toBe(true);
  });

  it("accepts rawKeyDown for non-text presses", () => {
    expect(
      matchPermissionModeInput(
        keyEvent({ type: "rawKeyDown", code: "KeyM", meta: true, shift: true }),
        true,
      ),
    ).toBe(true);
  });

  it("ignores keyUp/char events", () => {
    expect(
      matchPermissionModeInput(
        keyEvent({ type: "keyUp", code: "KeyM", meta: true, shift: true }),
        true,
      ),
    ).toBe(false);
    expect(
      matchPermissionModeInput(
        keyEvent({ type: "char", code: "KeyM", meta: true, shift: true }),
        true,
      ),
    ).toBe(false);
  });

  it("rejects missing Shift, the wrong platform primary, extra modifiers, and other keys", () => {
    // Without Shift: Cmd+M / Ctrl+M are not the permission-mode menu.
    expect(
      matchPermissionModeInput(keyEvent({ code: "KeyM", meta: true }), true),
    ).toBe(false);
    expect(
      matchPermissionModeInput(
        keyEvent({ code: "KeyM", control: true }),
        false,
      ),
    ).toBe(false);
    // macOS: Ctrl+Shift+M (wrong primary) must not match.
    expect(
      matchPermissionModeInput(
        keyEvent({ code: "KeyM", control: true, shift: true }),
        true,
      ),
    ).toBe(false);
    // Windows/Linux: Meta(Win)+Shift+M must not match.
    expect(
      matchPermissionModeInput(
        keyEvent({ code: "KeyM", meta: true, shift: true }),
        false,
      ),
    ).toBe(false);
    // Cmd+Alt+Shift+M / Cmd+Ctrl+Shift+M must be left alone.
    expect(
      matchPermissionModeInput(
        keyEvent({ code: "KeyM", meta: true, shift: true, alt: true }),
        true,
      ),
    ).toBe(false);
    expect(
      matchPermissionModeInput(
        keyEvent({ code: "KeyM", meta: true, shift: true, control: true }),
        true,
      ),
    ).toBe(false);
    // Non-M keys return false.
    expect(
      matchPermissionModeInput(
        keyEvent({ code: "KeyA", meta: true, shift: true }),
        true,
      ),
    ).toBe(false);
  });
});

describe("matchPreviewHistoryInput", () => {
  it("maps Cmd+[ / Cmd+] on macOS, matching on code", () => {
    expect(
      matchPreviewHistoryInput(
        keyEvent({ key: "[", code: "BracketLeft", meta: true }),
        true,
      ),
    ).toBe("back");
    expect(
      matchPreviewHistoryInput(
        keyEvent({ key: "]", code: "BracketRight", meta: true }),
        true,
      ),
    ).toBe("forward");
  });

  it("maps Ctrl+[ / Ctrl+] on Windows/Linux", () => {
    expect(
      matchPreviewHistoryInput(
        keyEvent({ key: "[", code: "BracketLeft", control: true }),
        false,
      ),
    ).toBe("back");
    expect(
      matchPreviewHistoryInput(
        keyEvent({ key: "]", code: "BracketRight", control: true }),
        false,
      ),
    ).toBe("forward");
  });

  it("accepts rawKeyDown and ignores keyUp/char", () => {
    expect(
      matchPreviewHistoryInput(
        keyEvent({ type: "rawKeyDown", code: "BracketLeft", control: true }),
        false,
      ),
    ).toBe("back");
    expect(
      matchPreviewHistoryInput(
        keyEvent({ type: "keyUp", code: "BracketLeft", control: true }),
        false,
      ),
    ).toBeNull();
    expect(
      matchPreviewHistoryInput(
        keyEvent({ type: "char", code: "BracketLeft", control: true }),
        false,
      ),
    ).toBeNull();
  });

  // 这一条的每个断言都对应一条真实存在的组合：Shift 那对是切换会话、
  // Alt 那对归输入法/系统，跨平台的错配主修饰键必须一个都不认。
  it("requires the exact modifier set so no other combo is stolen", () => {
    // ⌘⇧[ / ⌘⇧] 是切换会话，绝不能当历史用。
    expect(
      matchPreviewHistoryInput(
        keyEvent({ code: "BracketLeft", meta: true, shift: true }),
        true,
      ),
    ).toBeNull();
    expect(
      matchPreviewHistoryInput(
        keyEvent({ code: "BracketRight", meta: true, shift: true }),
        true,
      ),
    ).toBeNull();
    // Ctrl+Alt+[ 留给输入法 / 系统。
    expect(
      matchPreviewHistoryInput(
        keyEvent({ code: "BracketLeft", control: true, alt: true }),
        false,
      ),
    ).toBeNull();
    // 主修饰键按平台走：mac 上 Ctrl+[ 不算，Win/Linux 上 ⌘/Win+[ 也不算。
    expect(
      matchPreviewHistoryInput(
        keyEvent({ code: "BracketLeft", control: true }),
        true,
      ),
    ).toBeNull();
    expect(
      matchPreviewHistoryInput(
        keyEvent({ code: "BracketLeft", meta: true }),
        false,
      ),
    ).toBeNull();
    // 两个主修饰键同时按下不认。
    expect(
      matchPreviewHistoryInput(
        keyEvent({ code: "BracketLeft", control: true, meta: true }),
        true,
      ),
    ).toBeNull();
    // 同样的修饰键 + 别的键不认。
    expect(
      matchPreviewHistoryInput(keyEvent({ code: "KeyP", meta: true }), true),
    ).toBeNull();
  });
});

describe("attachDesktopShortcutKeys", () => {
  const shortcutActions = () => ({
    nextSession: vi.fn(),
    prevSession: vi.fn(),
    newSession: vi.fn(),
    newSessionInPane: vi.fn(),
    closePane: vi.fn(),
    togglePanel: vi.fn(),
    openPermissionModeMenu: vi.fn(),
  });

  const contentsMock = () => ({ on: vi.fn() }) as unknown as WebContents;

  const press = (contents: WebContents, input: Input) => {
    // `contents.on` 是重载方法，`mock.calls` 只按最后一个重载打类型，所以按
    // 真实注册形状（事件名 + 处理器）重新描述实参，才能找到 before-input-event。
    const registrations = vi.mocked(contents.on).mock.calls as unknown as Array<
      [string, (event: { preventDefault: () => void }, input: Input) => void]
    >;
    const [, handler] = registrations.find(
      ([event]) => event === "before-input-event",
    )!;
    const event = { preventDefault: vi.fn() };
    handler(event, input);
    return event;
  };

  // process.platform 是 configurable 的只读属性：换掉再换回来，两条平台的键位
  // 在同一台机器上都能验（本机 linux 上也能按 macOS 的键位跑一遍）。
  const asPlatform = (platform: NodeJS.Platform, run: () => void) => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: platform });
    try {
      run();
    } finally {
      Object.defineProperty(process, "platform", descriptor);
    }
  };

  // 一个假的预览 guest：`navigationHistory` 就是执行器唯一会碰的东西。
  const previewGuest = () => {
    const history = { goBack: vi.fn(), goForward: vi.fn() };
    return { contents: contentsMock(), history };
  };

  // 与 index.ts 的 did-attach-webview 里构造的执行器同形：闭包住**触发事件的
  // 那个 guest**，只动它自己的历史（不经过渲染端，也没有 paneId 可传错）。
  const attachPreview = (
    guest: ReturnType<typeof previewGuest>,
    actions = shortcutActions(),
  ) => {
    attachDesktopShortcutKeys(guest.contents, actions, {
      previewHistory: (direction) => {
        if (direction === "back") guest.history.goBack();
        else guest.history.goForward();
      },
    });
    return actions;
  };

  it("moves the focused guest's history on Cmd+[ / Cmd+]", () => {
    asPlatform("darwin", () => {
      const guest = previewGuest();
      const actions = attachPreview(guest);

      const back = press(
        guest.contents,
        keyEvent({ key: "[", code: "BracketLeft", meta: true }),
      );
      expect(back.preventDefault).toHaveBeenCalled();
      expect(guest.history.goBack).toHaveBeenCalledTimes(1);
      expect(guest.history.goForward).not.toHaveBeenCalled();

      press(
        guest.contents,
        keyEvent({ key: "]", code: "BracketRight", meta: true }),
      );
      expect(guest.history.goForward).toHaveBeenCalledTimes(1);
      expect(guest.history.goBack).toHaveBeenCalledTimes(1);
      expect(actions.nextSession).not.toHaveBeenCalled();
      expect(actions.prevSession).not.toHaveBeenCalled();
    });
  });

  it("moves the focused guest's history on Ctrl+[ / Ctrl+] off macOS", () => {
    asPlatform("win32", () => {
      const guest = previewGuest();
      attachPreview(guest);

      press(
        guest.contents,
        keyEvent({ key: "[", code: "BracketLeft", control: true }),
      );
      expect(guest.history.goBack).toHaveBeenCalledTimes(1);
      press(
        guest.contents,
        keyEvent({ key: "]", code: "BracketRight", control: true }),
      );
      expect(guest.history.goForward).toHaveBeenCalledTimes(1);
    });
  });

  // 多分屏回归（本次修复的要害）：每个预览 guest 各带一个执行器，事件从谁身上
  // 冒出来就只动谁的历史。旧实现把 paneId 交给渲染端路由、依赖宿主侧的
  // focusedPaneId —— 那个值在 guest 内点击时不会更新，于是 B 里按 ⌘[ 会退掉
  // A 的预览。
  it("only touches the guest the event came from (split panes)", () => {
    asPlatform("darwin", () => {
      const paneA = previewGuest();
      const paneB = previewGuest();
      attachPreview(paneA);
      attachPreview(paneB);

      press(
        paneA.contents,
        keyEvent({ key: "[", code: "BracketLeft", meta: true }),
      );
      expect(paneA.history.goBack).toHaveBeenCalledTimes(1);
      expect(paneB.history.goBack).not.toHaveBeenCalled();
      expect(paneB.history.goForward).not.toHaveBeenCalled();

      press(
        paneB.contents,
        keyEvent({ key: "]", code: "BracketRight", meta: true }),
      );
      expect(paneB.history.goForward).toHaveBeenCalledTimes(1);
      expect(paneA.history.goForward).not.toHaveBeenCalled();
      expect(paneA.history.goBack).toHaveBeenCalledTimes(1);
    });
  });

  it("leaves the session-switch combo to the session switcher", () => {
    asPlatform("darwin", () => {
      const guest = previewGuest();
      const actions = attachPreview(guest);

      press(
        guest.contents,
        keyEvent({ key: "{", code: "BracketLeft", meta: true, shift: true }),
      );
      expect(actions.prevSession).toHaveBeenCalledTimes(1);
      expect(guest.history.goBack).not.toHaveBeenCalled();
    });
  });

  // 主窗口（不带 previewHistory）上 ⌘[ / Ctrl+[ 一点反应都没有 —— 这对键只挂在
  // 预览 guest 上，这就是「只有预览获焦时才生效」的实现方式。
  it("ignores the preview keys on the main window", () => {
    asPlatform("darwin", () => {
      const actions = shortcutActions();
      const contents = contentsMock();
      attachDesktopShortcutKeys(contents, actions);

      const event = press(
        contents,
        keyEvent({ key: "[", code: "BracketLeft", meta: true }),
      );
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(actions.prevSession).not.toHaveBeenCalled();
      expect(actions.togglePanel).not.toHaveBeenCalled();
    });
  });
});

describe("buildApplicationMenuTemplate", () => {
  const actions = {
    nextSession: vi.fn(),
    prevSession: vi.fn(),
    newSession: vi.fn(),
    newSessionInPane: vi.fn(),
    closePane: vi.fn(),
    togglePanel: vi.fn(),
    openPermissionModeMenu: vi.fn(),
  };

  function sessionMenuItems(isMac: boolean): MenuItemConstructorOptions[] {
    const template = buildApplicationMenuTemplate(actions, isMac);
    const sessionMenu = template.find((item) => item.label === "对话");
    expect(sessionMenu).toBeDefined();
    return sessionMenu?.submenu as MenuItemConstructorOptions[];
  }

  function itemByLabel(
    isMac: boolean,
    label: string,
  ): MenuItemConstructorOptions {
    const item = sessionMenuItems(isMac).find((i) => i.label === label);
    expect(item).toBeDefined();
    return item as MenuItemConstructorOptions;
  }

  it("shows Ctrl+Tab / Ctrl+Shift+Tab on Windows/Linux", () => {
    expect(itemByLabel(false, "下一个对话")).toMatchObject({
      accelerator: "Ctrl+Tab",
      registerAccelerator: false,
    });
    expect(itemByLabel(false, "上一个对话")).toMatchObject({
      accelerator: "Ctrl+Shift+Tab",
      registerAccelerator: false,
    });
  });

  it("shows Cmd+Shift+] / Cmd+Shift+[ plus the macOS app menu on macOS", () => {
    const template = buildApplicationMenuTemplate(actions, true);
    expect(template[0]).toMatchObject({ role: "appMenu" });
    expect(itemByLabel(true, "下一个对话")).toMatchObject({
      accelerator: "Cmd+Shift+]",
      registerAccelerator: false,
    });
    expect(itemByLabel(true, "上一个对话")).toMatchObject({
      accelerator: "Cmd+Shift+[",
      registerAccelerator: false,
    });
  });

  it("shows 权限模式… with an informational Cmd/Ctrl+Shift+M accelerator", () => {
    // macOS: Cmd+Shift+M; Windows/Linux: Ctrl+Shift+M. Handled via
    // before-input-event like the session-switch / panel-toggle keys, so the
    // accelerator is display-only (registerAccelerator: false).
    expect(itemByLabel(true, "权限模式…")).toMatchObject({
      id: "open-permission-mode",
      accelerator: "Cmd+Shift+M",
      registerAccelerator: false,
    });
    expect(itemByLabel(false, "权限模式…")).toMatchObject({
      id: "open-permission-mode",
      accelerator: "Ctrl+Shift+M",
      registerAccelerator: false,
    });
  });

  it("offers 新对话 / 关闭分屏 as registered accelerators that override the window defaults", () => {
    for (const isMac of [true, false]) {
      // Registered (registerAccelerator undefined): the accelerator fires
      // app-wide and preempts Electron's new-window / close-window defaults.
      expect(itemByLabel(isMac, "新对话")).toMatchObject({
        id: "new-session",
        accelerator: "CmdOrCtrl+N",
      });
      expect(itemByLabel(isMac, "关闭分屏")).toMatchObject({
        id: "close-pane",
        accelerator: "CmdOrCtrl+W",
      });
    }
  });

  it("offers 并排新对话 as a registered CmdOrCtrl+Shift+N accelerator on both platforms", () => {
    for (const isMac of [true, false]) {
      // Registered like Cmd+N: fires app-wide, including while the preview
      // guest or terminal panel has focus.
      expect(itemByLabel(isMac, "并排新对话")).toMatchObject({
        id: "new-session-in-pane",
        accelerator: "CmdOrCtrl+Shift+N",
      });
    }
  });

  it("localizes the platform menus (文件/编辑/视图/窗口) without role menus off macOS", () => {
    for (const isMac of [true, false]) {
      const template = buildApplicationMenuTemplate(actions, isMac);
      // Role menus (fileMenu/editMenu/viewMenu/windowMenu) are replaced by
      // explicit localized menus; macOS keeps only the appMenu role.
      const roles = template.map((item) => item.role);
      expect(roles).not.toEqual(
        expect.arrayContaining([
          "fileMenu",
          "editMenu",
          "viewMenu",
          "windowMenu",
        ]),
      );
      for (const label of ["文件", "编辑", "对话", "面板", "视图", "窗口"]) {
        expect(template.some((item) => item.label === label)).toBe(true);
      }
    }
  });

  it("keeps standard roles inside 编辑/视图 with Chinese labels", () => {
    const submenuRoles = (
      template: MenuItemConstructorOptions[],
      label: string,
    ) =>
      (
        template.find((item) => item.label === label)!
          .submenu as MenuItemConstructorOptions[]
      ).map((item) => item.role);
    for (const isMac of [true, false]) {
      const template = buildApplicationMenuTemplate(actions, isMac);
      expect(submenuRoles(template, "编辑")).toEqual(
        expect.arrayContaining([
          "undo",
          "redo",
          "cut",
          "copy",
          "paste",
          "delete",
          "selectAll",
          ...(isMac ? (["pasteAndMatchStyle"] as string[]) : []),
        ]),
      );
      expect(submenuRoles(template, "视图")).toEqual(
        expect.arrayContaining([
          "reload",
          "forceReload",
          "toggleDevTools",
          "resetZoom",
          "zoomIn",
          "zoomOut",
          "togglefullscreen",
        ]),
      );
    }
  });

  it("offers 退出 on Windows/Linux and Close Window (no Cmd+W) on macOS", () => {
    const winFileMenu = buildApplicationMenuTemplate(actions, false).find(
      (item) => item.label === "文件",
    );
    expect(winFileMenu?.submenu).toMatchObject([
      { role: "quit", label: "退出", accelerator: "Ctrl+Q" },
    ]);
    const macFileMenu = buildApplicationMenuTemplate(actions, true).find(
      (item) => item.label === "文件",
    );
    expect(macFileMenu?.submenu).toMatchObject([
      { role: "close", accelerator: "", label: "关闭窗口" },
    ]);
  });

  it("gives 退出 the Ctrl+Q accelerator off macOS only (a real accelerator, aligned with Claude Code Desktop)", () => {
    // Why it matters: Windows' 关闭 = 最小化到托盘 makes Alt+F4 hide the
    // window, so without Ctrl+Q there is no keyboard way to quit at all.
    const quitItem = (isMac: boolean) =>
      buildApplicationMenuTemplate(actions, isMac)
        .flatMap((item) => (Array.isArray(item.submenu) ? item.submenu : []))
        .find((item) => item.role === "quit");
    expect(quitItem(false)).toMatchObject({ accelerator: "Ctrl+Q" });
    // Informational accelerators (`registerAccelerator: false`) are display-only;
    // this one must actually fire when pressed.
    expect(quitItem(false)?.registerAccelerator).toBeUndefined();
    // macOS quits through the app menu's `quit` role (Cmd+Q) — the template must
    // not claim Ctrl+Q there.
    expect(quitItem(true)).toBeUndefined();
  });

  it("关闭分屏 is the only Cmd+W claimant in the whole menu", () => {
    const collectAccelerators = (
      items: MenuItemConstructorOptions[],
    ): string[] =>
      items.flatMap((item) => [
        ...(typeof item.accelerator === "string" ? [item.accelerator] : []),
        ...(Array.isArray(item.submenu)
          ? collectAccelerators(item.submenu)
          : []),
      ]);
    for (const isMac of [true, false]) {
      const cmdW = collectAccelerators(
        buildApplicationMenuTemplate(actions, isMac),
      ).filter((a) =>
        /^(CmdOrCtrl|CommandOrControl|Cmd|Command|Ctrl|Control)\+W$/i.test(a),
      );
      expect(cmdW).toEqual(["CmdOrCtrl+W"]);
    }
  });

  it("macOS keeps a clickable Close Window item without the Cmd+W accelerator", () => {
    const fileMenu = buildApplicationMenuTemplate(actions, true).find(
      (item) => item.label === "文件",
    );
    expect(fileMenu).toMatchObject({
      submenu: [{ role: "close", accelerator: "" }],
    });
  });

  function panelMenuItems(isMac: boolean): MenuItemConstructorOptions[] {
    const template = buildApplicationMenuTemplate(actions, isMac);
    const panelMenu = template.find((item) => item.label === "面板");
    expect(panelMenu).toBeDefined();
    return panelMenu?.submenu as MenuItemConstructorOptions[];
  }

  function panelItemByLabel(
    isMac: boolean,
    label: string,
  ): MenuItemConstructorOptions {
    const item = panelMenuItems(isMac).find((i) => i.label === label);
    expect(item).toBeDefined();
    return item as MenuItemConstructorOptions;
  }

  it("shows the panel toggles with informational accelerators (registerAccelerator: false)", () => {
    // macOS: Shift+Cmd+P / Shift+Cmd+D / Shift+Cmd+F; terminal is Ctrl+`; 计划 has no shortcut.
    expect(panelItemByLabel(true, "预览")).toMatchObject({
      accelerator: "Shift+Cmd+P",
      registerAccelerator: false,
    });
    expect(panelItemByLabel(true, "差异")).toMatchObject({
      accelerator: "Shift+Cmd+D",
      registerAccelerator: false,
    });
    expect(panelItemByLabel(true, "计划")).not.toHaveProperty("accelerator");
    expect(panelItemByLabel(true, "文件")).toMatchObject({
      accelerator: "Shift+Cmd+F",
      registerAccelerator: false,
    });
    expect(panelItemByLabel(true, "终端")).toMatchObject({
      accelerator: "Ctrl+`",
      registerAccelerator: false,
    });
    // Windows/Linux: Ctrl+Shift+P / Ctrl+Shift+D / Ctrl+Shift+F; terminal still
    // Ctrl+`; 计划 has no shortcut. (Ctrl+Shift+F is also the Microsoft Pinyin
    // simplified↔traditional toggle — the menu item stays as the fallback.)
    expect(panelItemByLabel(false, "预览")).toMatchObject({
      accelerator: "Ctrl+Shift+P",
      registerAccelerator: false,
    });
    expect(panelItemByLabel(false, "差异")).toMatchObject({
      accelerator: "Ctrl+Shift+D",
      registerAccelerator: false,
    });
    expect(panelItemByLabel(false, "计划")).not.toHaveProperty("accelerator");
    expect(panelItemByLabel(false, "文件")).toMatchObject({
      accelerator: "Ctrl+Shift+F",
      registerAccelerator: false,
    });
    expect(panelItemByLabel(false, "终端")).toMatchObject({
      accelerator: "Ctrl+`",
      registerAccelerator: false,
    });
  });

  it("menu item clicks take the same code path as the keys", () => {
    itemByLabel(false, "下一个对话").click?.(
      {} as never,
      {} as never,
      {} as never,
    );
    itemByLabel(false, "上一个对话").click?.(
      {} as never,
      {} as never,
      {} as never,
    );
    itemByLabel(false, "新对话").click?.({} as never, {} as never, {} as never);
    itemByLabel(false, "并排新对话").click?.(
      {} as never,
      {} as never,
      {} as never,
    );
    itemByLabel(false, "关闭分屏").click?.(
      {} as never,
      {} as never,
      {} as never,
    );
    panelItemByLabel(false, "预览").click?.(
      {} as never,
      {} as never,
      {} as never,
    );
    panelItemByLabel(false, "差异").click?.(
      {} as never,
      {} as never,
      {} as never,
    );
    panelItemByLabel(false, "终端").click?.(
      {} as never,
      {} as never,
      {} as never,
    );
    panelItemByLabel(false, "计划").click?.(
      {} as never,
      {} as never,
      {} as never,
    );
    panelItemByLabel(false, "文件").click?.(
      {} as never,
      {} as never,
      {} as never,
    );
    itemByLabel(false, "权限模式…").click?.(
      {} as never,
      {} as never,
      {} as never,
    );
    expect(actions.nextSession).toHaveBeenCalledTimes(1);
    expect(actions.prevSession).toHaveBeenCalledTimes(1);
    expect(actions.newSession).toHaveBeenCalledTimes(1);
    expect(actions.newSessionInPane).toHaveBeenCalledTimes(1);
    expect(actions.closePane).toHaveBeenCalledTimes(1);
    expect(actions.togglePanel).toHaveBeenCalledTimes(5);
    expect(actions.togglePanel).toHaveBeenNthCalledWith(1, "preview");
    expect(actions.togglePanel).toHaveBeenNthCalledWith(2, "diff");
    expect(actions.togglePanel).toHaveBeenNthCalledWith(3, "terminal");
    expect(actions.togglePanel).toHaveBeenNthCalledWith(4, "plan");
    expect(actions.togglePanel).toHaveBeenNthCalledWith(5, "file");
    expect(actions.openPermissionModeMenu).toHaveBeenCalledTimes(1);
  });
});

describe("updateMenuState", () => {
  it("toggles the 新对话 / 并排新对话 / 关闭分屏 items by id", () => {
    const items = (
      Menu as unknown as { __mockMenuItems: Map<string, { enabled: boolean }> }
    ).__mockMenuItems;
    items.set("new-session", { enabled: true });
    items.set("new-session-in-pane", { enabled: true });
    items.set("close-pane", { enabled: true });

    updateMenuState({ canNewSession: false, canClosePane: true });
    expect(items.get("new-session")?.enabled).toBe(false);
    expect(items.get("new-session-in-pane")?.enabled).toBe(false);
    expect(items.get("close-pane")?.enabled).toBe(true);

    updateMenuState({ canNewSession: true, canClosePane: false });
    expect(items.get("new-session")?.enabled).toBe(true);
    expect(items.get("new-session-in-pane")?.enabled).toBe(true);
    expect(items.get("close-pane")?.enabled).toBe(false);
  });
});

describe("installApplicationMenu", () => {
  it("builds and sets the application menu", () => {
    installApplicationMenu({
      nextSession: vi.fn(),
      prevSession: vi.fn(),
      newSession: vi.fn(),
      newSessionInPane: vi.fn(),
      closePane: vi.fn(),
      togglePanel: vi.fn(),
      openPermissionModeMenu: vi.fn(),
    });
    expect(Menu.buildFromTemplate).toHaveBeenCalledTimes(1);
    expect(Menu.setApplicationMenu).toHaveBeenCalledTimes(1);
  });
});

describe("attachContextMenu", () => {
  const editFlags = (overrides: Partial<ContextMenuParams["editFlags"]> = {}) =>
    ({
      canUndo: false,
      canRedo: false,
      canCut: false,
      canCopy: false,
      canPaste: false,
      canDelete: false,
      canSelectAll: true,
      canEditRichly: false,
      ...overrides,
    }) as ContextMenuParams["editFlags"];

  const imageParams = (overrides: Partial<ContextMenuParams> = {}) =>
    ({
      mediaType: "image",
      srcURL: "data:image/png;base64,aGVsbG8=",
      x: 12,
      y: 34,
      ...overrides,
    }) as ContextMenuParams;

  const textParams = (overrides: Partial<ContextMenuParams> = {}) =>
    ({
      mediaType: "none",
      srcURL: "",
      x: 0,
      y: 0,
      linkURL: "",
      selectionText: "",
      isEditable: false,
      editFlags: editFlags(),
      ...overrides,
    }) as ContextMenuParams;

  const contentsMock = () =>
    ({
      on: vi.fn(),
      copyImageAt: vi.fn(),
      showDefinitionForSelection: vi.fn(),
    }) as unknown as WebContents;

  const fire = (contents: WebContents, params: ContextMenuParams) => {
    // `contents.on` 是重载方法，`mock.calls` 只按最后一个重载打类型
    // （`zoom-changed`），所以按真实注册形状（事件名 + 处理器）重新描述实参，
    // 才能找到 `context-menu` 那一条。
    const registrations = vi.mocked(contents.on).mock.calls as unknown as Array<
      [string, (event: unknown, params: ContextMenuParams) => void]
    >;
    const [, handler] = registrations.find(
      ([event]) => event === "context-menu",
    )!;
    handler({}, params);
  };

  const popupOfLastMenu = () =>
    (
      vi.mocked(Menu.buildFromTemplate).mock.results.at(-1)!.value as {
        popup: ReturnType<typeof vi.fn>;
      }
    ).popup;
  const templateOfLastMenu = () =>
    vi
      .mocked(Menu.buildFromTemplate)
      .mock.calls.at(-1)![0] as MenuItemConstructorOptions[];

  it("pops a 复制图片 menu on an image right-click and copies the image at that position", () => {
    const contents = contentsMock();
    attachContextMenu(contents, true);
    const frame = { frameToken: "main" } as never;

    fire(contents, imageParams({ frame }));

    expect(Menu.buildFromTemplate).toHaveBeenCalledTimes(1);
    const template = templateOfLastMenu().flat();
    expect(template).toMatchObject([{ label: "复制图片" }]);
    template[0].click?.({} as never, {} as never, {} as never);
    expect(contents.copyImageAt).toHaveBeenCalledWith(12, 34);
    // The WebFrameMain must ride along: without it macOS keeps Writing Tools /
    // AutoFill / Services disabled in the popup.
    expect(popupOfLastMenu()).toHaveBeenCalledWith({ frame });
  });

  it("pops the macOS 查词 + 复制/全选 menu on a text selection", () => {
    const contents = contentsMock();
    attachContextMenu(contents, true);
    const frame = { frameToken: "main" } as never;

    fire(
      contents,
      textParams({
        selectionText: "heuristic",
        editFlags: editFlags({ canCopy: true }),
        frame,
      }),
    );

    const template = templateOfLastMenu();
    expect(template).toMatchObject([
      { label: "查词 “heuristic”" },
      { type: "separator" },
      { role: "copy", label: "复制", enabled: true },
      { role: "selectAll", label: "全选", enabled: true },
      { type: "separator" },
      { role: "services" },
    ]);
    template[0].click?.({} as never, {} as never, {} as never);
    expect(contents.showDefinitionForSelection).toHaveBeenCalledTimes(1);
    expect(popupOfLastMenu()).toHaveBeenCalledWith({ frame });
  });

  it("truncates a long multi-line selection in the 查词 label", () => {
    const contents = contentsMock();
    attachContextMenu(contents, true);

    fire(
      contents,
      textParams({ selectionText: "alpha\nbeta gamma delta epsilon zeta" }),
    );

    expect(templateOfLastMenu()[0]).toMatchObject({
      label: "查词 “alpha beta gamma delta e…”",
    });
  });

  it("adds 剪切/粘贴 in an editable field and greys out what editFlags forbids", () => {
    const contents = contentsMock();
    attachContextMenu(contents, true);

    fire(
      contents,
      textParams({
        isEditable: true,
        editFlags: editFlags({ canPaste: true, canSelectAll: false }),
      }),
    );

    expect(templateOfLastMenu()).toMatchObject([
      { role: "cut", label: "剪切", enabled: false },
      { role: "copy", label: "复制", enabled: false },
      { role: "paste", label: "粘贴", enabled: true },
      { role: "selectAll", label: "全选", enabled: false },
      { type: "separator" },
      { role: "services" },
    ]);
  });

  it("omits the macOS-only 查词 item on links and on Windows/Linux", () => {
    const contents = contentsMock();
    attachContextMenu(contents, true);
    fire(
      contents,
      textParams({
        selectionText: "wave",
        linkURL: "https://example.com",
        editFlags: editFlags({ canCopy: true }),
      }),
    );
    expect(templateOfLastMenu()).toMatchObject([
      { role: "copy", label: "复制" },
      { role: "selectAll", label: "全选" },
      { type: "separator" },
      { role: "services" },
    ]);
    expect(templateOfLastMenu().map((item) => item.label)).not.toContain(
      "查词 “wave”",
    );

    vi.clearAllMocks();
    const winContents = contentsMock();
    attachContextMenu(winContents, false);
    fire(
      winContents,
      textParams({
        selectionText: "wave",
        editFlags: editFlags({ canCopy: true }),
      }),
    );
    expect(templateOfLastMenu()).toMatchObject([
      { role: "copy", label: "复制", enabled: true },
      { role: "selectAll", label: "全选", enabled: true },
    ]);
    expect(winContents.showDefinitionForSelection).not.toHaveBeenCalled();
  });

  it("stays menu-less on right-clicks with nothing to act on", () => {
    const contents = contentsMock();
    attachContextMenu(contents, true);
    const handlerFires = (params: ContextMenuParams) => fire(contents, params);

    // Whitespace-only selection in a read-only area.
    handlerFires(textParams({ selectionText: "   " }));
    // Non-image media, and an image without a source URL.
    handlerFires(textParams());
    handlerFires(textParams({ mediaType: "image", srcURL: "" }));
    expect(Menu.buildFromTemplate).not.toHaveBeenCalled();
    expect(contents.copyImageAt).not.toHaveBeenCalled();
    expect(contents.showDefinitionForSelection).not.toHaveBeenCalled();
  });
});
