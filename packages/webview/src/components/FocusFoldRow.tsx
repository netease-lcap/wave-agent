import React, { useEffect, useState } from "react";
import type { FocusFoldItem } from "../utils/focusItems";
import { QueueChevronIcon } from "./HeaderIcons";
import "../styles/FocusFoldRow.css";
import "../styles/liveSweep.css";

export interface FocusFoldRowProps {
  item: FocusFoldItem;
  expanded: boolean;
  onToggle: () => void;
}

function foldLabel(item: FocusFoldItem): string {
  // 进行态只有两种文案：在跑具体工具，或者「没有工具在跑」（模型推理、两次
  // 工具之间）的兜底 —— 后者就是桌面端 focus 行的 Thinking… 口径。兜底只有
  // 一条，避免再出一种「进行中…」让同一轮多跳一次文案。
  if (item.live) {
    return item.runningToolName
      ? "正在执行 " + item.runningToolName + "…"
      : "正在思考…";
  }
  if (item.callCount > 0) return item.callCount + " 次工具调用";
  if (item.hasReasoning) return "思考过程";
  return "过程";
}

function foldMeta(item: FocusFoldItem): string | null {
  // 进行态不出任何计数：轮内每多一次调用、每多一个失败，数字就变一次，
  // 文案跟着跳（spec 场景 3）。计数只在轮结束后的结算文案里出现；进行态行尾
  // 那一段是运行时长（见 useLiveElapsedSeconds）。
  if (item.live) return null;
  if (item.errorCount > 0) return item.errorCount + " 个失败";
  return null;
}

/**
 * 进行态卡头的运行时长（整秒）。起点是这一轮第一条助手消息的 `timestamp`
 * （见 `FocusFoldItem.liveStartedAt`），所以切走再切回来那一轮还在跑时，秒数
 * 接着累计、不归零（spec ui/focus-view.md 场景 3）。
 *
 * 只在进行态活着：结算后不调用它，卡头也就不带时长。没有起点（老转录缺
 * `timestamp`）时返回 `undefined`，界面上什么都不显示，不写 0s。
 */
function useLiveElapsedSeconds(
  startedAt: number | undefined,
): number | undefined {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (startedAt === undefined) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);

  if (startedAt === undefined) return undefined;
  return Math.max(0, Math.floor((now - startedAt) / 1000));
}

/**
 * Focus 视图里「一段过程」折叠成的那一行。
 *
 * 只有卡头。展开后这段过程由虚拟列表各自成行（`FocusMessageItem.foldKey`），
 * 卡本身不渲染任何消息 —— 把整段塞进一行会把上百条活动一次性挂到 DOM 上，正好
 * 抵消虚拟列表的窗口化（对齐 CC 桌面端：它的行粒度是 step，展开就是把收起的
 * step 放回列表，见 `utils/focusItems` 顶部的说明）。
 */
export const FocusFoldRow: React.FC<FocusFoldRowProps> = ({
  item,
  expanded,
  onToggle,
}) => {
  // 进行态：行尾显示这一轮已跑多久（spec ui/focus-view.md 场景 3）；结算态：
  // 走计数文案（失败数）。两者不会同时出现。
  const elapsedSeconds = useLiveElapsedSeconds(
    item.live ? item.liveStartedAt : undefined,
  );
  const meta =
    item.live && elapsedSeconds !== undefined
      ? `${elapsedSeconds}s`
      : foldMeta(item);
  const label = foldLabel(item);
  return (
    <div
      className={
        "focus-fold" +
        (item.live ? " is-live" : "") +
        (item.errorCount > 0 ? " has-error" : "")
      }
      data-testid="focus-fold"
      data-fold-key={item.key}
    >
      <button
        type="button"
        className="focus-fold-head"
        aria-expanded={expanded}
        data-testid="focus-fold-head"
        onClick={onToggle}
      >
        {/* 进行态的扫光要在按钮里再画一份同样的文案。那一份是纯视觉替身：
            `aria-hidden` 让读屏只读一遍摘要 —— `::after { content: attr(…) }`
            做不到这一点，伪元素的内容会计入按钮的 accessible name（摘要会被
            读两遍）。文案仍只在这里算一次、两处共用。 */}
        <span className="focus-fold-label">
          {label}
          {item.live && (
            <span className="live-sweep focus-fold-sweep" aria-hidden="true">
              {label}
            </span>
          )}
        </span>
        {/* 进行态那颗秒数是纯视觉计时（每秒跳），不进按钮的可访问名——
            读屏只读一次摘要文案，不跟着秒数每秒念一遍。 */}
        {meta && (
          <span
            className="focus-fold-meta"
            aria-hidden={item.live ? "true" : undefined}
          >
            {meta}
          </span>
        )}
        {/* 与思考块 / 压缩块同一颗折叠图标（QueueChevronIcon，16px 盒）。
            排在文案之后，与 CC 桌面端一致：它的折叠箭头是内容之后的一个
            独立 shrink-0 小按钮（desktop 6.28899.6 ion-dist.asar
            assets/v1/shared-9-BGHwpAny.js 的 mF / gF），不做行尾对齐。所以
            文案在轮内换（正在思考… ↔ 正在执行 Bash…）时箭头会跟着挪一点 ——
            与 CC 同样接受这点，不为它另加钉死规则。 */}
        <QueueChevronIcon
          className={`focus-fold-chevron${expanded ? " expanded" : ""}`}
        />
      </button>
    </div>
  );
};
