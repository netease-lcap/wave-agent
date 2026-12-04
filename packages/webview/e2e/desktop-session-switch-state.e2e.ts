import { test, expect } from "./utils/desktopTestHarness.js";
import type { Page } from "@playwright/test";
import { MessageInjector } from "./utils/messageInjector.js";
import { MockDataGenerator } from "./fixtures/mockData.js";

/**
 * Regression e2e (real browser, desktop mode) — 会话切换时的状态收敛。
 *
 * 出处：
 *  - PR #2140 / #2149（contextUsage 第三轮）：「切会话后上下文用量」必须清空再接
 *    新会话的 replay（同值会话刷新不清空、桌面 host 在 pane 绑定时 replay 缓存的
 *    用量）——usageSessionRef 同步清空修复了「上一会话的百分比泄漏到下一会话」。
 *  - PR #2109：右面板折叠/展开逐会话记忆（面板 tab + 折叠态 + 宽度整体入
 *    SessionUiStore 的 per-session group cache），切走再切回必须恢复原样。
 *  - longchat-switch.e2e.ts（#2142 家族）：切到长对话后必须落在底部，用户上一会话
 *    的滚动位置不得残留。
 */

const DIR_A = "/Users/dev/projects/wave-agent";

const initialState = {
  messages: [],
  isStreaming: false,
  sessions: [],
  isAuthenticated: true,
  permissionMode: "default",
};

function paneMessages(paneId: string, sessionId: string) {
  return [
    MockDataGenerator.createUserMessage("看看这个 bug", `u-${paneId}`),
    MockDataGenerator.createAssistantMessage(
      "我先读一下代码。",
      `a-${sessionId}`,
    ),
  ];
}

async function setupPane(
  webviewPage: Page,
  panes: Array<{ paneId: string; sessionId: string }>,
  extraSessionIds: string[] = [],
) {
  const injector = new MessageInjector(webviewPage);
  await webviewPage.setViewportSize({ width: 1280, height: 800 });
  await injector.simulateExtensionMessage("desktopWorkdirState", {
    workdir: DIR_A,
    recentWorkdirs: [DIR_A],
  });
  await injector.waitForChatAppReady();
  await injector.simulateExtensionMessage("setInitialState", initialState);
  await injector.simulateExtensionMessage("desktopPanes", {
    panes: panes.map((p) => ({ ...p, host: "local", row: 0 })),
    focusedPaneId: panes[0].paneId,
  });
  // Panel groups are pruned against the session tree (DesktopApp.prunePanels):
  // every session we switch between must exist in the tree or its per-session
  // panel memory is dropped on the next desktopPanes push.
  await injector.simulateExtensionMessage("desktopSessionTree", {
    groups: [
      {
        workdir: DIR_A,
        sessions: [...panes.map((p) => p.sessionId), ...extraSessionIds].map(
          (sessionId) => ({
            sessionId,
            title: sessionId,
            lastActiveAt: Date.now(),
            hasWorktree: false,
            running: false,
            waitingConfirmation: false,
          }),
        ),
      },
    ],
  });
  for (const p of panes) {
    await injector.simulateExtensionMessage("setInitialState", {
      ...initialState,
      paneId: p.paneId,
      session: { id: p.sessionId },
    });
    await injector.simulateExtensionMessage("updateMessages", {
      paneId: p.paneId,
      messages: paneMessages(p.paneId, p.sessionId),
    });
  }
  return injector;
}

async function switchPaneSession(
  injector: MessageInjector,
  paneId: string,
  sessionId: string,
) {
  await injector.simulateExtensionMessage("desktopPanes", {
    panes: [{ paneId, sessionId, host: "local", row: 0 }],
    focusedPaneId: paneId,
  });
  await injector.simulateExtensionMessage("setInitialState", {
    ...initialState,
    paneId,
    session: { id: sessionId },
    messages: paneMessages(paneId, sessionId),
  });
}

/**
 * 环的读数锚在**无障碍名**上，不锚环旁那串数字：桌面端 rail 在屏时环只画环、百分比
 * 写在上下文卡的卡头上（spec ui/context-usage-indicator.md 场景 8），而气泡与
 * `aria-label` 始终是「上下文已使用 N%」。这套回归关心的是「哪个数落在哪个 pane
 * 上」，与数字画在环旁还是卡头无关。
 */
function contextRing(webviewPage: Page, paneId: string) {
  return webviewPage
    .getByTestId(`desktop-pane-${paneId}`)
    .locator(".compress-context-button");
}

async function dragHandle(webviewPage: Page, dx: number) {
  const handle = webviewPage.getByTestId("panel-slot-drag-handle");
  const h = await handle.boundingBox();
  if (!h) throw new Error("panel-slot-drag-handle not visible");
  const y = h.y + h.height / 2;
  const x0 = h.x + h.width / 2;
  await webviewPage.mouse.move(x0, y);
  await webviewPage.mouse.down();
  await webviewPage.mouse.move(x0 + dx, y, { steps: 16 });
  await webviewPage.mouse.up();
}

async function slotWidth(webviewPage: Page): Promise<number> {
  const box = await webviewPage.getByTestId("desktop-panel-slot").boundingBox();
  if (!box) throw new Error("desktop-panel-slot not visible");
  return Math.round(box.width);
}

/**
 * 槽位宽度**稳定之后**再返回。
 *
 * 面板宽度不是一次渲染就位：容器一量到宽度，`autoPanelWidth` 的自动分宽、
 * 切会话时从 `SessionUiStore` 恢复的 per-session 宽度，都是 effect 在**下一次
 * 提交**里才落到布局上的。单发一次 `boundingBox()` 会赶在换版之前，量到上一版
 * （切回会话 A 时先按 B 的 611 画一帧、下一帧才改回 451；2026-11 这条 flake
 * 的 `Expected 451 / Received 611` 就是量到了那一帧）。连续三帧读数一致，
 * 说明这一版已经落地。
 */
async function settledSlotWidth(webviewPage: Page): Promise<number> {
  let last = Number.NaN;
  let same = 0;
  for (let i = 0; i < 120 && same < 3; i++) {
    const w = await slotWidth(webviewPage);
    same = w === last ? same + 1 : 0;
    last = w;
    if (same < 3) {
      await webviewPage.evaluate(
        () => new Promise((r) => requestAnimationFrame(() => r(null))),
      );
    }
  }
  return last;
}

test.describe("桌面会话切换状态收敛", () => {
  test("上下文用量：切会话先清空再接新会话 replay，同会话重推保持不变", async ({
    webviewPage,
  }) => {
    const injector = await setupPane(webviewPage, [
      { paneId: "pane-1", sessionId: "sess-a1" },
    ]);

    await injector.simulateExtensionMessage("contextUsage", {
      paneId: "pane-1",
      percent: 45,
    });
    await expect(contextRing(webviewPage, "pane-1")).toHaveAttribute(
      "aria-label",
      "上下文已使用 45%",
    );
    // 轨道是整圈而非半环（Chromium 实测：整圈 getTotalLength ≈ 49.9，原半环
    // 25.1）——进度超过 50% 时弧不再长到没有轨道的位置（设计师 0916：「100% 时
    // 应该是进度沾满，而不是半圈轨道」）。
    const trackLength = await webviewPage
      .getByTestId("desktop-pane-pane-1")
      .locator(".compress-context-ring-track")
      .evaluate((el) => (el as SVGGeometryElement).getTotalLength());
    expect(trackLength).toBeGreaterThan(40);

    // 切到会话 B：host 先推 setInitialState（同步清空用量）再 replay 缓存用量
    await switchPaneSession(injector, "pane-1", "sess-b1");
    // 无用量即整块不渲染（不占位、无 aria-label、无空提示框，spec 场景 4）。
    await expect(contextRing(webviewPage, "pane-1")).toHaveCount(0);
    await expect(
      webviewPage
        .getByTestId("desktop-pane-pane-1")
        .locator(".tooltip-container .compress-context-button"),
    ).toHaveCount(0);

    await injector.simulateExtensionMessage("contextUsage", {
      paneId: "pane-1",
      percent: 12,
    });
    await expect(contextRing(webviewPage, "pane-1")).toHaveAttribute(
      "aria-label",
      "上下文已使用 12%",
    );

    // 同一会话重推 setInitialState（host 刷新）不得把用量清掉
    await switchPaneSession(injector, "pane-1", "sess-b1");
    await expect(contextRing(webviewPage, "pane-1")).toHaveAttribute(
      "aria-label",
      "上下文已使用 12%",
    );
  });

  test("上下文用量：双 pane 各自独立，不互相泄漏", async ({ webviewPage }) => {
    const injector = await setupPane(webviewPage, [
      { paneId: "pane-1", sessionId: "sess-a1" },
      { paneId: "pane-2", sessionId: "sess-b1" },
    ]);

    await injector.simulateExtensionMessage("contextUsage", {
      paneId: "pane-1",
      percent: 30,
    });
    await injector.simulateExtensionMessage("contextUsage", {
      paneId: "pane-2",
      percent: 88,
    });

    await expect(contextRing(webviewPage, "pane-1")).toHaveAttribute(
      "aria-label",
      "上下文已使用 30%",
    );
    await expect(contextRing(webviewPage, "pane-2")).toHaveAttribute(
      "aria-label",
      "上下文已使用 88%",
    );

    // 切换焦点 pane 不改变任一 pane 的用量
    await webviewPage.getByTestId("desktop-pane-pane-2").click();
    await expect(contextRing(webviewPage, "pane-1")).toHaveAttribute(
      "aria-label",
      "上下文已使用 30%",
    );
    await expect(contextRing(webviewPage, "pane-2")).toHaveAttribute(
      "aria-label",
      "上下文已使用 88%",
    );
  });

  test("右面板 tab + 折叠态逐会话记忆：切走再切回恢复", async ({
    webviewPage,
  }) => {
    const injector = await setupPane(webviewPage, [
      { paneId: "pane-1", sessionId: "sess-a1" },
    ]);
    const pane = webviewPage.getByTestId("desktop-pane-pane-1");
    const toggle = pane.getByTestId("panel-toggle-btn");

    // 会话 A 打开 diff 面板再收起
    await toggle.click();
    await pane.getByTestId("panel-empty-item-diff").click();
    await expect(pane.locator(".desktop-panel-tab")).toHaveCount(1);
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(pane.getByTestId("desktop-panel-slot")).toHaveCSS(
      "display",
      "none",
    );

    // 切到会话 B：空会话不继承 A 的面板（槽位不渲染）
    await switchPaneSession(injector, "pane-1", "sess-b1");
    await expect(pane.getByTestId("desktop-panel-slot")).toHaveCount(0);
    await expect(toggle).toHaveAttribute("aria-expanded", "false");

    // 切回会话 A：diff tab 与折叠态一并恢复
    await switchPaneSession(injector, "pane-1", "sess-a1");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(pane.getByTestId("desktop-panel-slot")).toHaveCSS(
      "display",
      "none",
    );
    await expect(pane.locator(".desktop-panel-tab")).toHaveCount(1);
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(pane.locator(".desktop-panel-tab")).toBeVisible();
  });

  test("右面板宽度逐会话记忆：拖动后切走再切回恢复手动宽度", async ({
    webviewPage,
  }) => {
    const injector = await setupPane(webviewPage, [
      { paneId: "pane-1", sessionId: "sess-a1" },
    ]);
    const pane = webviewPage.getByTestId("desktop-pane-pane-1");

    await pane.getByTestId("panel-toggle-btn").click();
    await pane.getByTestId("panel-empty-item-diff").click();
    await expect(pane.locator(".desktop-panel-tab")).toHaveCount(1);

    const initialWidth = await settledSlotWidth(webviewPage);
    // 向右拖 = 变窄（宽度上限受「对话列不小于 360」钳制，变窄方向空间更大）
    await dragHandle(webviewPage, 160);
    const narrowed = await settledSlotWidth(webviewPage);
    expect(narrowed).toBeLessThan(initialWidth - 100);

    // 切到会话 B → 该会话用自己的默认宽度，不继承 A 的手动宽度
    await switchPaneSession(injector, "pane-1", "sess-b1");
    await pane.getByTestId("panel-toggle-btn").click();
    await pane.getByTestId("panel-empty-item-preview").click();
    const sessionBWidth = await settledSlotWidth(webviewPage);
    expect(Math.abs(sessionBWidth - narrowed)).toBeGreaterThan(50);

    // 切回会话 A → 恢复手动宽度（同样等它落版）
    await switchPaneSession(injector, "pane-1", "sess-a1");
    await expect.poll(() => slotWidth(webviewPage)).toBe(narrowed);
  });

  test("长对话切换：短→长→短 每次切换都落在底部", async ({ webviewPage }) => {
    const injector = await setupPane(webviewPage, [
      { paneId: "pane-1", sessionId: "sess-a1" },
    ]);

    const longMessages = [];
    for (let i = 0; i < 60; i++) {
      longMessages.push(
        MockDataGenerator.createUserMessage(`user ${i}`, `u-${i}`),
        MockDataGenerator.createAssistantMessage(`reply ${i}`, `a-${i}`),
      );
    }
    const shortMessages = longMessages.slice(0, 8);

    const bottomGap = () =>
      webviewPage.evaluate(() => {
        const c = document.getElementById("messagesContainer");
        if (!c) return 9999;
        return c.scrollHeight - c.scrollTop - c.clientHeight;
      });

    // 长会话 → 落底
    await injector.simulateExtensionMessage("updateMessages", {
      paneId: "pane-1",
      messages: longMessages,
    });
    await webviewPage.waitForTimeout(500);
    expect(await bottomGap()).toBeLessThan(2);

    // 用户上滚后切到短会话 → 必须落底，不继承上会话滚动位置
    await webviewPage.evaluate(() => {
      const c = document.getElementById("messagesContainer");
      if (c) {
        c.scrollTop = 0;
        c.dispatchEvent(new Event("scroll"));
      }
    });
    await switchPaneSession(injector, "pane-1", "sess-a2");
    await injector.simulateExtensionMessage("updateMessages", {
      paneId: "pane-1",
      messages: shortMessages,
    });
    await webviewPage.waitForTimeout(500);
    expect(await bottomGap()).toBeLessThan(2);

    // 再切回长会话 → 仍落底
    await switchPaneSession(injector, "pane-1", "sess-a1");
    await injector.simulateExtensionMessage("updateMessages", {
      paneId: "pane-1",
      messages: longMessages,
    });
    await webviewPage.waitForTimeout(700);
    expect(await bottomGap()).toBeLessThan(2);
  });

  /**
   * preview guest 跨会话保活（spec desktop-right-panel.md「右侧面板 · preview guest
   * 跨会话保活」）。真实浏览器验三件 jsdom 验不了的事：
   *  ① guest 的 DOM 节点在切会话时**没有被重建**（身份标记还在，等价 Electron 里
   *    guest 存活 —— 页面内部状态因此不丢）；
   *  ② 可见态几何：常驻层严丝合缝盖在面板 body 上（不是标签条、不是整列）；停靠
   *    态真的不可见（visibility:hidden）；
   *  ③ 切回来时 tab（地址栏里的 URL）与 guest 一并原样恢复。
   */
  test("preview guest 跨会话保活：切走停靠不销毁，切回同一个 <webview> 实例", async ({
    webviewPage,
  }) => {
    const injector = await setupPane(
      webviewPage,
      [{ paneId: "pane-1", sessionId: "sess-keep-a" }],
      ["sess-keep-b"],
    );
    const pane = webviewPage.getByTestId("desktop-pane-pane-1");

    // 会话 A：助手消息里带 localhost 链接，点开进预览面板
    await injector.simulateExtensionMessage("updateMessages", {
      paneId: "pane-1",
      messages: [
        MockDataGenerator.createUserMessage("跑起来看看", "u-keep"),
        MockDataGenerator.createAssistantMessage(
          "已启动，点 [http://localhost:5173](http://localhost:5173) 预览。",
          "a-keep",
        ),
      ],
    });
    await webviewPage.locator('a[href="http://localhost:5173"]').click();
    const liveGuest = pane.locator('.preview-guest[data-parked="false"]');
    await expect(liveGuest).toBeVisible();
    const parkedGuest = pane.locator('.preview-guest[data-parked="true"]');
    await expect(parkedGuest).toHaveCount(0);

    // 给 guest 打身份标记：data 属性只属于这个 DOM 节点，React 一旦重建
    // <webview>（= Electron 里 guest 被销毁）标记就没了。
    await webviewPage.evaluate(() => {
      const wv = document.querySelector("webview") as unknown as Record<
        string,
        unknown
      > &
        HTMLElement;
      wv.send = () => {};
      wv.loadURL = async () => {};
      wv.reload = () => {};
      wv.getURL = () => "http://localhost:5173/";
      wv.dataset.keepId = "keep-a";
      wv.dispatchEvent(new Event("dom-ready"));
    });
    const markedGuest = webviewPage.locator('webview[data-keep-id="keep-a"]');
    await expect(markedGuest).toHaveCount(1);

    // ① 可见态几何：常驻层与面板 body 重合
    const geo = async () => ({
      body: await pane.locator(".desktop-panel-body").boundingBox(),
      guest: await liveGuest.boundingBox(),
    });
    const near = (a: number, b: number) => Math.abs(a - b) <= 2;
    const checkGeometry = async () => {
      const { body, guest } = await geo();
      if (!body || !guest) throw new Error("panel body / guest not laid out");
      expect(near(guest.x, body.x)).toBe(true);
      expect(near(guest.width, body.width)).toBe(true);
      expect(near(guest.y, body.y)).toBe(true);
      expect(near(guest.height, body.height)).toBe(true);
    };
    await checkGeometry();

    // ② 切到会话 B：guest 不销毁，转停靠（隐藏但保尺寸）
    await switchPaneSession(injector, "pane-1", "sess-keep-b");
    await expect(parkedGuest).toHaveCount(1);
    await expect(parkedGuest).toBeHidden();
    await expect(markedGuest).toHaveCount(1);

    // ③ 切回会话 A：仍是同一个 guest 节点，tab 的 URL 也原样恢复
    await switchPaneSession(injector, "pane-1", "sess-keep-a");
    await expect(liveGuest).toBeVisible();
    await expect(markedGuest).toHaveCount(1);
    await expect(pane.locator(".desktop-panel-tabs-strip")).toContainText(
      "localhost:5173",
    );
    await checkGeometry();
  });
});
