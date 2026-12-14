import { expect, test } from "./utils/webviewTestHarness.js";
import { MessageInjector } from "./utils/messageInjector.js";
import type { Message } from "wave-agent-sdk";

/**
 * Focus 视图折叠卡头与正文本同档（三档：插件 13 / 桌面 14 / 远控手机档 15）。
 *
 * 报障（2026-12-04）：桌面端折叠卡的字号已经跟正文一样大，远控页与插件端没有
 * ——「尤其是跟压缩时的 loading 文字对比，明显小了一号」。根因是共享样式
 * `FocusFoldRow.css` 给卡头写死了组件基线的 12px，只有 `host-desktop.css` 覆写到
 * 14，另两端落在 12：插件端正文 13（`--r1-ui-size`）、远控手机档正文 15。
 *
 * 三档的量法：同一张卡头、同一份 DOM，只切 `<html>` 上的宿主标记（远端页
 * `data-remote-page` / `data-host`）—— 三条档位规则本来就是按这两个属性生效的
 * （`plugin-typography.css` 的 `[data-host="editor"]:not([data-remote-page])`、
 * `host-desktop.css` 的 `[data-host="desktop"]`、`remote-page.css` 的
 * `[data-remote-page]` 触控档），所以不必起三套 harness 也能逐档验。
 *
 * 为什么用真浏览器量 computed：jsdom 不解析样式表，单测读不到字号。
 *
 * ⚠️ 加载的是 dist 产物 CSS：改过样式先跑 `pnpm -F wave-webview build`。
 */

const PARA =
  "这里是一段用于撑高行高的中文正文，长度接近真实回答里的一段话，它会折成好几行。";

function buildTurns(turns: number): Message[] {
  const out: Message[] = [];
  for (let t = 0; t < turns; t++) {
    out.push({
      id: "u" + t,
      role: "user",
      timestamp: new Date(Date.UTC(2026, 0, 1) + t * 60000).toISOString(),
      blocks: [{ type: "text", content: "第 " + t + " 个问题：看下这个文件" }],
    } as unknown as Message);
    // 过程与轮尾答复拆成两条消息：折叠卡只收「过程」，答复留在卡外（卡内没有
    // 正文，卡头就没有可比的同档参照）。
    out.push({
      id: "a" + t + "-tool",
      role: "assistant",
      timestamp: new Date(
        Date.UTC(2026, 0, 1) + t * 60000 + 1000,
      ).toISOString(),
      blocks: [
        {
          type: "tool",
          stage: "end",
          name: "Read",
          parameters: JSON.stringify({ file_path: "/tmp/a" + t + ".ts" }),
          shortResult: "30 lines",
          success: true,
        },
        // 一条失败的工具：卡头的行尾计数（「N 个失败」）只在有过失败时出现，
        // 没有它 .focus-fold-meta 根本不渲染，那一段的字号就验不到。
        {
          type: "tool",
          stage: "end",
          name: "Bash",
          parameters: JSON.stringify({ command: "false" }),
          error: "exit code 1",
          success: false,
        },
      ],
    } as unknown as Message);
    out.push({
      id: "a" + t + "-text",
      role: "assistant",
      timestamp: new Date(
        Date.UTC(2026, 0, 1) + t * 60000 + 2000,
      ).toISOString(),
      blocks: [{ type: "text", content: "回答 " + t + "：\n\n" + PARA }],
    } as unknown as Message);
  }
  return out;
}

test.use({
  remotePage: true,
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  deviceScaleFactor: 3,
  userAgent:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
});

test("折叠卡头在三档里都跟正文一样大", async ({ webviewPage }) => {
  const injector = new MessageInjector(webviewPage);
  await injector.simulateExtensionMessage("setInitialState", {
    isAuthenticated: true,
    messages: [],
    isStreaming: false,
    sessions: [],
    permissionMode: "default",
    viewMode: "focus",
  });
  await injector.updateMessages(buildTurns(2));
  await injector.endStreaming();

  await expect(
    webviewPage.getByTestId("focus-fold-head").first(),
  ).toBeVisible();

  const sizes = () =>
    webviewPage.evaluate(() => {
      const read = (selector: string) => {
        const el = document.querySelector(selector) as HTMLElement | null;
        if (!el) return null;
        const cs = getComputedStyle(el);
        return {
          fontSize: parseFloat(cs.fontSize),
          lineHeight: parseFloat(cs.lineHeight),
        };
      };
      return {
        head: read('[data-testid="focus-fold-head"]'),
        meta: read(".focus-fold-meta"),
        prose: read(".markdown-content p"),
        body: read("body"),
      };
    });

  // ① 远控页手机档：正文 15/22，卡头跟它同档；行尾那一段（秒数 / 失败数）
  //    也同档 —— 它和左边的文案是同一行里的同一档字，只是颜色浅一档分层。
  //    原先写死 11px，远控档靠辅助档那条覆写兜到 13，两端都比文案小一号
  //    （2026-12-04 用户点名「计时字号期望跟左边的字号一样大」）。
  const remote = await sizes();
  console.log("远控档实测：", JSON.stringify(remote, null, 2));
  expect(remote.prose, "轮尾答复没渲染出来").not.toBeNull();
  expect(remote.head, "折叠卡头没渲染出来").not.toBeNull();
  expect(remote.prose!.fontSize).toBe(15);
  expect(remote.head!.fontSize).toBe(remote.prose!.fontSize);
  // 行高只比本档的卡头值：正文段落的 1.5 倍是它自己的节奏（22.5），不是卡头的。
  expect(remote.head!.lineHeight).toBe(22);
  expect(remote.meta!.fontSize).toBe(remote.head!.fontSize);

  // ② 插件端：去掉远控页标记就回到 `[data-host="editor"]` 那一档，正文 13。
  await webviewPage.evaluate(() =>
    document.documentElement.removeAttribute("data-remote-page"),
  );
  const editor = await sizes();
  console.log("插件档实测：", JSON.stringify(editor, null, 2));
  expect(editor.prose!.fontSize).toBe(13);
  expect(editor.head!.fontSize).toBe(editor.prose!.fontSize);
  expect(editor.head!.lineHeight).toBe(20);
  // 行尾那一段跟着卡头（= 文案）走，不再有自己的一档字号。
  expect(editor.meta!.fontSize).toBe(editor.head!.fontSize);

  // ③ 插件端的宿主字号是可配的：把 UI 字号调到 15，卡头必须跟着走 —— 硬编码
  //    一个 13 在用户改过字号的环境里就又小一号了（这才是上面那条 var 的意义）。
  await webviewPage.evaluate(() => {
    document.documentElement.style.setProperty("--vscode-font-size", "15px");
  });
  const editorLarge = await sizes();
  console.log(
    "插件档（宿主字号 15）实测：",
    JSON.stringify(editorLarge, null, 2),
  );
  expect(editorLarge.prose!.fontSize).toBe(15);
  expect(editorLarge.head!.fontSize).toBe(editorLarge.prose!.fontSize);
  await webviewPage.evaluate(() => {
    document.documentElement.style.removeProperty("--vscode-font-size");
  });

  // ④ 桌面端：设计师已定稿的 14 不能因为这次改动掉档。
  await webviewPage.evaluate(() => {
    const root = document.documentElement;
    root.dataset.host = "desktop";
    // 桌面端的正文 14px 挂在 `:root[data-host="desktop"][data-theme="…"]` 的 token
    // 上（--vscode-font-size），测试页默认没有 data-theme，不补就量不到同档参照。
    root.dataset.theme = "dark";
  });
  const desktop = await sizes();
  console.log("桌面档实测：", JSON.stringify(desktop, null, 2));
  expect(desktop.prose!.fontSize).toBe(14);
  expect(desktop.head!.fontSize).toBe(desktop.prose!.fontSize);
  expect(desktop.head!.lineHeight).toBe(22);
  expect(desktop.meta!.fontSize).toBe(desktop.head!.fontSize);
});
