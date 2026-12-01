import { Page } from "@playwright/test";

type StableOptions = {
  /** 稳定判据生效前至少等这么久（ms）。 */
  minWaitMs?: number;
  /** 连续多少帧布局不变才算稳定。 */
  quietFrames?: number;
  timeout?: number;
};

/**
 * 等对话区布局稳定 —— 替代 `waitForTimeout(1200)` 这类「等它 settle」的固定等待。
 *
 * 判据：`#messagesContainer` 的 scrollTop / scrollHeight / clientHeight、已挂载
 * 的行数、最后一行的底边，这几项连续 `quietFrames` 帧完全一致。
 *
 * `minWaitMs` 是**安全下限**，别设成 0：注入消息或切换视图之后的第一帧通常
 * 「本来就不变」，没有下限就会在渲染真正开始之前放行，后面的测量全部作废（假绿）。
 * 300-400ms 足够盖住 React 提交 + 虚拟列表首次测量，比原来的 1200/1500/2500 省一半以上。
 *
 * 只适用于「等某个可观测状态稳定」的等待。等**异步链路**落地（滚动赋值之后等账本
 * 结算、等惯性衰减）不能用它 —— 那些场景里 scrollTop 赋值完就不再变，会立刻放行。
 */
export async function waitForLayoutStable(
  page: Page,
  { minWaitMs = 300, quietFrames = 3, timeout = 6000 }: StableOptions = {},
): Promise<void> {
  await page.evaluate(() => {
    delete (window as unknown as { __waveSettle?: unknown }).__waveSettle;
  });
  await page.waitForFunction(
    ({
      minWaitMs,
      quietFrames,
    }: {
      minWaitMs: number;
      quietFrames: number;
    }) => {
      const w = window as unknown as {
        __waveSettle?: { start: number; sig: string; quiet: number };
      };
      const c = document.getElementById("messagesContainer");
      const keyed =
        document.querySelectorAll<HTMLElement>("[data-virtual-key]");
      const rows =
        keyed.length > 0
          ? keyed
          : document.querySelectorAll<HTMLElement>(".virtual-row");
      const last = rows[rows.length - 1];
      const sig = [
        c ? Math.round(c.scrollTop) : -1,
        c ? c.scrollHeight : -1,
        c ? c.clientHeight : -1,
        rows.length,
        last ? Math.round(last.getBoundingClientRect().bottom) : -1,
      ].join("|");
      const s = (w.__waveSettle ??= {
        start: performance.now(),
        sig: "",
        quiet: 0,
      });
      s.quiet = s.sig === sig ? s.quiet + 1 : 0;
      s.sig = sig;
      return s.quiet >= quietFrames && performance.now() - s.start >= minWaitMs;
    },
    { minWaitMs, quietFrames },
    { polling: "raf", timeout },
  );
}
