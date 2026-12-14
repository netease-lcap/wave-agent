/**
 * 面板两条焦点跳转的落点（spec desktop/desktop-search-palette.md 故事 4）。
 *
 * 这一层的判据就是「焦点最终落在哪个元素上」，所以每个用例都断言
 * `document.activeElement`：只调 `focus()` 而不看结果的话，落点选錯元素（比如
 * 落到一个被盖住的输入框）也照样绿。
 */

import { describe, it, expect, afterEach } from "vitest";
import {
  focusPaneComposer,
  focusSidebarSessionRow,
} from "../../src/utils/desktopFocusTargets";

/** 造一个挂在文档里的元素 —— 不在文档里的元素 `focus()` 不会真的拿到焦点。 */
function append(html: string): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = html;
  document.body.appendChild(host);
  return host;
}

afterEach(() => {
  document.body.innerHTML = "";
});

const sessionRow = (id: string, current = false) =>
  `<button type="button" data-session-main ${
    current ? 'aria-current="true"' : ""
  } data-testid="desktop-session-main-${id}">${id}</button>`;

describe("focusSidebarSessionRow", () => {
  it("优先落在当前对话那一行", () => {
    append(
      `<div>${sessionRow("a")}${sessionRow("b", true)}${sessionRow("c")}</div>`,
    );
    expect(focusSidebarSessionRow()).toBe(true);
    expect(document.activeElement?.getAttribute("data-testid")).toBe(
      "desktop-session-main-b",
    );
  });

  it("没有当前对话那一行（如所在分组被折叠）时落在第一条可见的对话行", () => {
    append(`<div>${sessionRow("a")}${sessionRow("b")}</div>`);
    expect(focusSidebarSessionRow()).toBe(true);
    expect(document.activeElement?.getAttribute("data-testid")).toBe(
      "desktop-session-main-a",
    );
  });

  it("左栏一条对话都没有时落在「新建对话」入口", () => {
    append(
      '<button type="button" data-testid="desktop-new-session">新建</button>',
    );
    expect(focusSidebarSessionRow()).toBe(true);
    expect(document.activeElement?.getAttribute("data-testid")).toBe(
      "desktop-new-session",
    );
  });

  it("左栏整块不在屏上时什么都不做", () => {
    append("<div>没有会话行也没有新建入口</div>");
    expect(focusSidebarSessionRow()).toBe(false);
    expect(document.activeElement).toBe(document.body);
  });
});

describe("focusPaneComposer", () => {
  const pane = (inner: string) =>
    append(`<div data-testid="desktop-pane-pane-1">${inner}</div>`);

  it("落在该分屏的输入框上", () => {
    pane('<div contenteditable="true" data-testid="message-input"></div>');
    expect(focusPaneComposer("pane-1")).toBe(true);
    expect(document.activeElement?.getAttribute("data-testid")).toBe(
      "message-input",
    );
  });

  it("等待确认时输入框是隐藏的，焦点改落确认弹窗的主按钮", () => {
    pane(
      '<div contenteditable="true" data-testid="message-input"></div>' +
        '<button type="button" class="confirmation-btn-apply">允许</button>',
    );
    expect(focusPaneComposer("pane-1")).toBe(true);
    expect(document.activeElement?.className).toBe("confirmation-btn-apply");
  });

  it("禁用态的主按钮不算落点，回落到输入框", () => {
    pane(
      '<div contenteditable="true" data-testid="message-input"></div>' +
        '<button type="button" class="confirmation-btn-apply" disabled>允许</button>',
    );
    expect(focusPaneComposer("pane-1")).toBe(true);
    expect(document.activeElement?.getAttribute("data-testid")).toBe(
      "message-input",
    );
  });

  it("分屏不在屏上 / 没有 paneId 时什么都不做", () => {
    append('<div data-testid="desktop-pane-other"></div>');
    expect(focusPaneComposer("pane-1")).toBe(false);
    expect(focusPaneComposer(null)).toBe(false);
    expect(document.activeElement).toBe(document.body);
  });
});
