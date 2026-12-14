import { test, expect } from "./utils/webviewTestHarness.js";
import { MessageInjector } from "./utils/messageInjector.js";

/**
 * 有序列表的序号（`list-style-position: outside` 的 marker）必须整颗留在正文
 * 左边界之内。
 *
 * Regression: `.markdown-content ol` 的 padding-left 曾经是 20px，而 marker 是
 * 右对齐到列表文字左边界、宽度超出的部分往左长——13px 系统 sans 下「10.」盒宽
 * 22.2px、远控页的等宽字体下 31.2px，十位序号就长到正文左边界外面（远控页
 * 「10.」左缘到 −1.2px，整颗被切掉）。jsdom 没有布局，这条只能在这里量。
 *
 * 三档都量：marker 宽度随字体变（sans / monospace），桌面档还会叠自己的
 * 字号与 token，只测一档会漏掉最宽的那种。
 */
const MD = [
  "正文基准行：下面是一个十二项的列表。",
  "",
  "1. 有序项1",
  "2. 有序项2",
  "3. 有序项3",
  "4. 有序项4",
  "5. 有序项5",
  "6. 有序项6",
  "7. 有序项7",
  "8. 有序项8",
  "9. 有序项9",
  "10. 有序项10",
  "11. 有序项11",
  "12. 有序项12",
].join("\n");

/** marker 是伪元素，只能经 CDP 拿盒（`getBoxModel` 对 ::marker 有效）。 */
async function measureMarkers(page: import("@playwright/test").Page) {
  const client = await page.context().newCDPSession(page);
  await client.send("DOM.enable");
  const { root } = await client.send("DOM.getDocument", { depth: -1 });
  const { nodeIds } = await client.send("DOM.querySelectorAll", {
    nodeId: root.nodeId,
    selector: ".markdown-content li",
  });
  const markers: Array<{ left: number; right: number }> = [];
  for (const nodeId of nodeIds || []) {
    const desc = await client.send("DOM.describeNode", { nodeId });
    const marker = (desc.node.pseudoElements || []).find(
      (el: { pseudoType?: string }) => el.pseudoType === "marker",
    );
    if (!marker) continue;
    const model = await client.send("DOM.getBoxModel", {
      nodeId: marker.nodeId,
    });
    markers.push({ left: model.model.border[0], right: model.model.border[2] });
  }
  const contentLeft = await page.evaluate(() => {
    const root = document.querySelector(".markdown-content") as HTMLElement;
    const p = root.querySelector("p") as HTMLElement;
    const range = document.createRange();
    range.selectNodeContents(p);
    return range.getBoundingClientRect().left;
  });
  await client.detach();
  return { markers, contentLeft };
}

test.describe("markdown 列表缩进", () => {
  test("有序列表的序号留在正文左边界之内（三端档位）", async ({
    webviewPage,
  }) => {
    await webviewPage.setViewportSize({ width: 560, height: 1100 });
    const injector = new MessageInjector(webviewPage);
    await injector.simulateExtensionMessage("setInitialState", {
      isAuthenticated: true,
      messages: [],
      isStreaming: false,
      sessions: [],
      permissionMode: "default",
    });
    await injector.updateMessages([
      {
        id: "a1",
        role: "assistant",
        timestamp: new Date(Date.UTC(2026, 0, 1)).toISOString(),
        blocks: [{ type: "text", content: MD }],
      },
    ] as never);
    await injector.endStreaming();
    await webviewPage.waitForSelector(".markdown-content ol li");

    const setHost = (host: string | null, remote: boolean) =>
      webviewPage.evaluate(
        ({ host, remote }: { host: string | null; remote: boolean }) => {
          const html = document.documentElement;
          if (host) html.setAttribute("data-host", host);
          else html.removeAttribute("data-host");
          if (remote) html.setAttribute("data-remote-page", "1");
          else html.removeAttribute("data-remote-page");
        },
        { host, remote },
      );

    for (const host of ["plugin", "desktop", "remote"] as const) {
      await setHost(host === "desktop" ? "desktop" : null, host === "remote");
      const { markers, contentLeft } = await measureMarkers(webviewPage);
      // 十二项全在（第 10 项起是两位数，最宽的那种）；少一项就说明这段
      // markdown 没按预期渲染，「没有越界」也就没被测到。
      expect(markers.length, host).toBe(12);
      const worst = Math.min(...markers.map((m) => m.left));
      expect(
        worst,
        host + " 的序号左缘 " + worst + " 越过了正文左边界 " + contentLeft,
      ).toBeGreaterThanOrEqual(contentLeft - 0.5);
    }
  });
});
