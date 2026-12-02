import { useEffect, useState } from "react";

/**
 * 动画帧时钟：挂载后累计的毫秒数，每 `intervalMs` 加一个 interval（`null` 停表）。
 *
 * 用累加而不是每次读 `Date.now()`：动画只关心「第几帧」，累加让测试里
 * `vi.advanceTimersByTime` 就能精确落到某一帧，少一个系统时钟依赖。
 *
 * 传给 `null` 时整条 `setInterval` 不挂（「减少动效」、或有行不该动的时候），
 * 不留空转的定时器 —— 与 CC 的 `useAnimationFrame(reducedMotion ? null : 120)`
 * 同一处理。
 */
export function useAnimationClock(intervalMs: number | null): number {
  const [elapsedMs, setElapsedMs] = useState(0);

  useEffect(() => {
    if (intervalMs === null) return;
    const timer = setInterval(
      () => setElapsedMs((previous) => previous + intervalMs),
      intervalMs,
    );
    return () => clearInterval(timer);
  }, [intervalMs]);

  return elapsedMs;
}
