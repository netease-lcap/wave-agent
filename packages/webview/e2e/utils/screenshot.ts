import type { Page, Locator } from "@playwright/test";
import fs from "fs";
import path from "path";

/**
 * Screenshot helpers that emit WebP directly.
 *
 * Playwright's `page.screenshot()` only supports png/jpeg, so a naive pipeline
 * would need to capture PNG and post-process it into WebP. Chromium's CDP
 * `Page.captureScreenshot` natively supports `format: 'webp'`, which lets the
 * demo pipeline produce WebP directly with no intermediate file and no
 * conversion step. `quality` is honored for WebP (verified empirically).
 */

export interface WebpScreenshotOptions {
  /** Clip region, same shape as Playwright's `clip` option. */
  clip?: { x: number; y: number; width: number; height: number };
}

/**
 * 截图前的稳定化：确认卡刚挂进消息流时，列表还在平滑跟底（spec ui/confirm-ui.md
 * 的跟随判据是 `scrollToEnd("smooth")`），这段时间里截到的是滚到一半的那一帧 ——
 * 卡片上半可见、按钮还在列表折叠线下方（实测 960×640 的代码修改确认：卡底 583、
 * 列表可视底 498，落定后 gap 归零、按钮才全部进画面）。
 *
 * 判据用结构事实（列表已到底 且 卡底进了列表可视区），不看文案也不看值；没有确认
 * 卡 / 没有消息流的页面立刻返回。**超时也算过** —— demo 是用来看的，不该因为等待
 * 失败而变红。
 */
async function settleFlowBeforeShot(page: Page): Promise<void> {
  await page
    .waitForFunction(
      () => {
        const card = document.querySelector(".confirmation-dialog");
        if (!card) return true;
        const el = document.getElementById("messagesContainer");
        if (!el) return true;
        const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
        const cardBottom = card.getBoundingClientRect().bottom;
        return gap <= 2 && cardBottom <= el.getBoundingClientRect().bottom + 1;
      },
      undefined,
      { timeout: 2000 },
    )
    .catch(() => {});
}

/**
 * Viewport-level WebP screenshot (equivalent to `page.screenshot({ path })`
 * without `fullPage`). Relative paths resolve against process.cwd() exactly
 * like Playwright's own `path` option.
 */
export async function screenshotWebp(
  page: Page,
  filePath: string,
  options: WebpScreenshotOptions = {},
): Promise<void> {
  await settleFlowBeforeShot(page);
  const cdp = await page.context().newCDPSession(page);
  const shot = await cdp.send("Page.captureScreenshot", {
    format: "webp",
    quality: 90,
    // Clips can extend beyond the viewport (tall elements like
    // .messages-container), so capture beyond it whenever a clip is given.
    captureBeyondViewport: !!options.clip,
    ...(options.clip ? { clip: { scale: 1, ...options.clip } } : {}),
  });
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.from(shot.data, "base64"));
}

/**
 * Element-level WebP screenshot (equivalent to `locator.screenshot({ path })`).
 * Mirrors Playwright's behavior: scrolls the element into view first, then
 * captures the full element even when it extends beyond the viewport.
 */
export async function elementScreenshotWebp(
  locator: Locator,
  filePath: string,
): Promise<void> {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  if (!box) {
    throw new Error(
      `Element screenshot failed: element not visible for ${filePath}`,
    );
  }
  await screenshotWebp(locator.page(), filePath, {
    clip: { x: box.x, y: box.y, width: box.width, height: box.height },
  });
}
