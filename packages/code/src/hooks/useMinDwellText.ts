import { useEffect, useRef, useState } from "react";

/**
 * 进行态文案摆上屏幕后至少挂多久才允许回落到兜底那一句（毫秒）。
 *
 * 与 webview 折叠卡卡头同一个值、同一条判据 —— 那边是「本卡最后一个工具 ↔ 兜底
 * 那句」，这边是 `Bash` ↔ `Thinking`（spec ui/focus-view.md 场景 5）。段落刚
 * 打印完、工具名该换回兜底那句时，用户不该看到这条文案闪一下，两边都要压住。
 */
const MIN_DWELL_MS = 650;

/**
 * 让进行态文案在兜底那一侧停留足够久。
 *
 * `target` 是这一帧应该显示的文案（`undefined` = 这一轮已结束、整行消失）；
 * `atRest` 表示这个目标就是兜底文案（这一段里还没有工具开始执行）。语义三条，与 webview 卡头
 * 同一条：进入新的进行态立即换；回落到兜底至少等 `MIN_DWELL_MS`（这期间目标再
 * 变也不换）；这一轮结束立即返回 `undefined`，不等。
 *
 * 入参变了就在渲染期把状态调回来（React 官方「adjusting state when a prop
 * changes」那条路）：不塞进 effect —— effect 里同步 setState 会多跑一轮渲染，
 * lint 的 `react(set-state-in-effect)` 也挡。
 */
export function useMinDwellText(
  target: string | undefined,
  atRest: boolean,
): string | undefined {
  const [shown, setShown] = useState(target);
  /** `shown` 变成当前值的时刻：最小时长从它算起（挂载那一帧就算起点）。 */
  const shownAtRef = useRef(Date.now());
  // 这一轮在不在跑：整行消失 / 重新出现都走这条，不等最小时长。
  const live = target !== undefined;
  const [lastLive, setLastLive] = useState(live);
  if (lastLive !== live) {
    setLastLive(live);
    setShown(target);
    shownAtRef.current = Date.now();
  }
  // 进入新的进行态（目标不是兜底文案）立即跟上，不等最小时长。
  if (target !== undefined && !atRest && target !== shown) {
    setShown(target);
    shownAtRef.current = Date.now();
  }
  useEffect(() => {
    if (target === undefined || !atRest || target === shown) return;
    // 已经挂够就立刻提交；没挂够就等剩下的那一段。
    const remaining = Math.max(
      0,
      MIN_DWELL_MS - (Date.now() - shownAtRef.current),
    );
    const timer = setTimeout(() => {
      shownAtRef.current = Date.now();
      setShown(target);
    }, remaining);
    return () => clearTimeout(timer);
  }, [target, shown, atRest]);
  return live ? shown : target;
}
