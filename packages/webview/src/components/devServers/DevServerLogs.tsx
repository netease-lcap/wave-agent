import React, { useEffect, useRef, useState } from "react";
import { ConversationCloseIcon } from "../HeaderIcons";
import type { DevServerEntry, DevServerLogLine } from "../../types";
import "../../styles/DevServerLogs.css";

/**
 * 预览面板底部的日志区（spec desktop/desktop-dev-servers.md 场景 15-18）。
 *
 * 组件只负责**自己**的高度与内容，位置由父容器给（它是面板 body 里贴在底部的一条
 * 横带）。头部右侧只有「关闭日志区」一颗 —— 启停统一走面板头部的「服务」下拉
 * （场景 15 的原文），这一条是刻意的：日志区属于「看」，不属于「管」。
 */

/** 默认高度（场景 15 的原文数字）。 */
const DEFAULT_HEIGHT_PX = 200;
/** 拖拽下限：再矮就只剩头部，日志等于没显示。 */
const MIN_HEIGHT_PX = 80;
/** 拖拽上限 = 父容器高度的 60%（场景 15）。留在 40% 给上面的预览页，
 *  否则拖到顶时日志区会盖住用户正在看的页面。 */
const MAX_HEIGHT_RATIO = 0.6;
/** 量不到父容器时（未挂载完 / 父容器无高度）按 60vh 兜底，与上面的比例同义。 */
const FALLBACK_VIEWPORT_RATIO = 0.6;
/**
 * 「停在底部」的容差（场景 16 的 8px）。小于一行行高，因此不会把「读最后一行时
 * 微调到不了底」误判成上翻；再大就会把用户刚上翻的那一两行又拽回去。
 */
const FOLLOW_BOTTOM_THRESHOLD_PX = 8;
/** 渲染上限：场景 16 说每行最多保留 1000 行。宿主已经在裁剪，这里再防一道 ——
 *  webview 不能因为宿主某条路径没裁干净就把几万行 DOM 挂上去。 */
const MAX_RENDERED_LINES = 1000;

/**
 * 一行的档位：stderr 只是「哪个出口」，error/warn 是「内容像不像出错」。
 * 规格原文是大小写敏感的，所以不做 toLowerCase（`error` 小写的普通日志不该染红）。
 * 顺序即优先级：一行同时含 WARN 与 ERROR 时按 error 算（红的更该被看见）。
 */
const ERROR_MARKERS = ["ERROR", "ERR!", "FATAL", "FAIL"];
const WARN_MARKER = "WARN";

type LineLevel = "error" | "warn";

const lineLevel = (line: string): LineLevel | undefined => {
  if (ERROR_MARKERS.some((marker) => line.includes(marker))) return "error";
  if (line.includes(WARN_MARKER)) return "warn";
  return undefined;
};

/** 头部标题：有端口才写 `<服务名> · localhost:<端口>`，没有就只写服务名
 *  （端口还没上报时画一个 `localhost:undefined` 比不画更糟）。 */
const headerText = (
  server: Pick<DevServerEntry, "id" | "name" | "port">,
): string =>
  server.port === undefined
    ? server.name
    : `${server.name} · localhost:${server.port}`;

export interface DevServerLogsProps {
  server: Pick<DevServerEntry, "id" | "name" | "port">;
  lines: DevServerLogLine[];
  onClose: () => void;
}

export const DevServerLogs: React.FC<DevServerLogsProps> = ({
  server,
  lines,
  onClose,
}) => {
  const [height, setHeight] = useState(DEFAULT_HEIGHT_PX);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  /**
   * 「用户此刻停在底部吗」。
   *
   * 判定必须在**新行进 DOM 之前**记录（场景 16）：行一追加，scrollHeight 就变大，
   * 此时再算 `scrollHeight - scrollTop - clientHeight` 必然超过阈值，会把「一直
   * 老老实实停在底部」误判成「用户上翻了」，自动跟随从此断掉。所以这里只在
   * scroll 事件里更新（那是用户/浏览器真正移动视口时唯一可靠的信号），effect 里
   * 只读它、不重算。
   *
   * 初值 true：刚打开日志区就该看到最新的几行。
   */
  const followBottomRef = useRef(true);
  /** 拖拽期间的收尾函数（卸载时兜底调用，避免 pointermove/pointerup 监听泄漏）。 */
  const cleanupDragRef = useRef<(() => void) | null>(null);

  // 只渲染最近 1000 行（防御性截取，保留最新的）。
  const visible =
    lines.length > MAX_RENDERED_LINES
      ? lines.slice(lines.length - MAX_RENDERED_LINES)
      : lines;

  /**
   * 跟随新行。依赖 `lines`（数组引用）：宿主每次追加都会给一个新数组，长度不变
   * 的重排不触发跟随也不需要触发。
   *
   * 这里**不重算**是否在底部 —— 见 followBottomRef 的注释：进到这里时 DOM 已经
   * 高了一截，现场量出来的永远是「不在底部」。
   */
  useEffect(() => {
    const el = bodyRef.current;
    if (!el || !followBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [lines]);

  useEffect(() => () => cleanupDragRef.current?.(), []);

  const handleScroll = () => {
    const el = bodyRef.current;
    if (!el) return;
    followBottomRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight <=
      FOLLOW_BOTTOM_THRESHOLD_PX;
  };

  /**
   * 顶部分隔条拖拽。日志区贴在面板底部，所以高度 = 起始高度 + 指针上移的距离；
   * 上限取**父容器**（面板 body）高度的 60% —— 用 getBoundingClientRect 量的是
   * 父元素的真实高度，拿不到就按 60vh 兜底。
   *
   * 拖拽期间把 body 的文字选中关掉：指针划过日志正文时浏览器会开始选字，松手后
   * 满屏蓝色高亮，用户会以为日志被选中了。pointer capture 让指针离开这条 8px 的
   * 细线后仍然收到 move 事件；window 上的监听再兜一层（合成事件 / 无捕获时也能走）。
   */
  const handleResizeStart = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();

    const parentHeight =
      containerRef.current?.parentElement?.getBoundingClientRect().height ?? 0;
    const maxHeight =
      parentHeight > 0
        ? parentHeight * MAX_HEIGHT_RATIO
        : window.innerHeight * FALLBACK_VIEWPORT_RATIO;

    const startY = event.clientY;
    const startHeight = height;
    const clamp = (clientY: number) =>
      Math.min(
        maxHeight,
        Math.max(MIN_HEIGHT_PX, startHeight + (startY - clientY)),
      );

    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 合成事件 / 没有活动指针时捕获会抛 —— window 监听是等价通路，不必失败。
    }

    const previousUserSelect = document.body.style.userSelect;
    document.body.style.userSelect = "none";
    document.body.classList.add("is-dev-server-logs-resizing");

    function handleMove(moveEvent: PointerEvent) {
      setHeight(clamp(moveEvent.clientY));
    }
    function cleanup() {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      document.body.style.userSelect = previousUserSelect;
      document.body.classList.remove("is-dev-server-logs-resizing");
      cleanupDragRef.current = null;
    }

    cleanupDragRef.current = cleanup;
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
  };

  return (
    <div
      ref={containerRef}
      className="dev-server-logs"
      style={{ height }}
      data-testid="dev-server-logs"
      data-server-id={server.id}
    >
      {/* 顶部 8px 分隔条：命中区 8px，可见的只有中间那条 1px 细线（hover /
          拖拽时显形）—— 与面板左缘拖拽把手同一套做法：命中区与可见线分开。 */}
      <div
        className="dev-server-logs-resizer"
        role="separator"
        aria-orientation="horizontal"
        aria-label="调整日志区高度"
        data-testid="dev-server-logs-resizer"
        onPointerDown={handleResizeStart}
      />

      <div className="dev-server-logs-header">
        <span
          className="dev-server-logs-title"
          title={headerText(server)}
          data-testid="dev-server-logs-title"
        >
          {headerText(server)}
        </span>
        {/* 只有这一颗（场景 15）：关的是日志区，不是服务。 */}
        <button
          type="button"
          className="dev-server-logs-close"
          aria-label="关闭日志区"
          title="关闭日志区"
          data-testid="dev-server-logs-close"
          onClick={onClose}
        >
          <ConversationCloseIcon className="dev-server-logs-close-icon" />
        </button>
      </div>

      <div
        ref={bodyRef}
        className="dev-server-logs-body"
        role="log"
        aria-label={headerText(server)}
        data-testid="dev-server-logs-body"
        onScroll={handleScroll}
      >
        {visible.length === 0 ? (
          /* 空态（场景 17）：不留一块空白区域 —— 用户会以为日志坏了。 */
          <div
            className="dev-server-logs-empty"
            data-testid="dev-server-logs-empty"
          >
            等待输出…
          </div>
        ) : (
          visible.map((entry, index) => {
            const level = lineLevel(entry.line);
            return (
              <div
                key={index}
                className={`dev-server-logs-line dev-server-logs-line--${entry.stream}${
                  level ? ` dev-server-logs-line--${level}` : ""
                }`}
                data-testid="dev-server-logs-line"
                data-stream={entry.stream}
                data-level={level}
              >
                {entry.line}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};

export default DevServerLogs;
