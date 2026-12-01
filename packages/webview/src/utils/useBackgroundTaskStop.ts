/**
 * 「停止这条后台任务」的唯一一处实现：右侧面板的「后台任务」视图与对话信息栏
 * 「后台任务」卡（spec desktop-session-rail.md 场景 53–56）都调这一份 —— 宿主命令、
 * 「停止中...」的置位口径、解除时机必须一致，否则会出现「卡里还写着停止中，面板里
 * 已经恢复了」。
 *
 * 解除有两个来源：宿主回 `backgroundTaskStopped`，或者任务快照里那条已经不再是
 * `running`（在别处停掉、进程自己退出）。后者不靠 effect 去清 state，而是在渲染期
 * 派生 —— 快照落定的那一刻 `stoppingId` 自然就空了。
 */

import { useCallback, useRef, useState } from "react";
import type { BackgroundTaskSummary } from "../types";
import { useHostMessage } from "./useHostMessage";

export interface UseBackgroundTaskStopOptions {
  /** 当前这份任务快照（`backgroundTasksChange` 推来的同一份）。 */
  tasks: BackgroundTaskSummary[];
  /**
   * 发宿主命令的通道：对话信息栏里是带 `paneId` 的 `postToHost`，右侧面板里是裸
   * `postMessage`。命令名与参数由本 hook 固定，调用方只管通道。
   */
  post: (message: { command: "stopBackgroundTask"; taskId: string }) => void;
}

export interface BackgroundTaskStopState {
  /** 正在停的那条（已发命令、还没被宿主确认）。同一时刻只有一条。 */
  stoppingId: string | null;
  handleStop: (taskId: string) => void;
}

export function useBackgroundTaskStop({
  tasks,
  post,
}: UseBackgroundTaskStopOptions): BackgroundTaskStopState {
  // 记的是「用户要求停哪一条」，不是「哪一条正在停下来」：后者是它与当前快照的
  // 交集，在渲染期算。这样任务一落定（不再 running）按钮就自己回正常态，不需要一条
  // 在 effect 里改 state 的清理逻辑。
  const [requestedStopId, setRequestedStopId] = useState<string | null>(null);
  // 通道只用于发命令：不该因为调用方每渲染换一个内联箭头函数就换掉 `handleStop`
  // 的身份（换了会让下游的 memo 全部失效）。
  const postRef = useRef(post);
  postRef.current = post;

  useHostMessage((message) => {
    if (message.command === "backgroundTaskStopped") setRequestedStopId(null);
  });

  const stoppingId =
    requestedStopId !== null &&
    tasks.some(
      (task) => task.id === requestedStopId && task.status === "running",
    )
      ? requestedStopId
      : null;

  // 名字必须叫 postToHost：`scripts/audit-webview-commands.mjs` 认「这个文件真的会
  // 发命令」只看有没有 `postToHost(` / `postMessage(`，收到 channel 参数再自己调
  // 在这里等于把发送点藏了起来 —— 审计会反过来把 `stopBackgroundTask` 判成宿主侧
  // 死注册（check-extras 红）。
  const postToHost = useCallback((taskId: string) => {
    postRef.current({ command: "stopBackgroundTask", taskId });
  }, []);

  const handleStop = useCallback(
    (taskId: string) => {
      setRequestedStopId(taskId);
      postToHost(taskId);
    },
    [postToHost],
  );

  return { stoppingId, handleStop };
}
