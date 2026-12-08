import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  foldLabel,
  type FocusFoldEndItem,
  type FocusFoldItem,
} from "../utils/focusItems";
import { QueueChevronIcon } from "./HeaderIcons";
import "../styles/FocusFoldRow.css";

export interface FocusFoldRowProps {
  item: FocusFoldItem;
  expanded: boolean;
  onToggle: () => void;
}

/**
 * 运行时长按量级换单位：`42s` / `3m 42s` / `1h 3m 42s`。
 *
 * 与 CC 桌面端同一条格式化（claude.ai 前端 `c579ebf88-DxrivcwK.js` 里那个
 * `function w(e)`、对外导出名 `n`；`Lb` 只是调用方 chunk 的本地别名，压缩后的
 * 短名跨 chunk 会撞名，别拿它当锚点）：`${h}h ${m}m ${s}s` / `${m}m ${s}s` /
 * `${s}s`。这一轮的起点是挂钟上的整轮时间，隔了后台子代理等待也照实累计，
 * 所以秒数能上万 —— 直接写 `${n}s` 会变成 `3820s` 这种四位数、位数还随轮次
 * 时长一直长（2026-12-07 用户问「折叠卡里有时能看到几千秒，CC 桌面端也会这样
 * 吗」）。秒位始终保留，整分钟是 `1m 0s` 而不是 `1m`。
 *
 * 换来的是可读性、不是宽度：`3820s` → `1h 3m 40s` 反而更宽。卡头宽度由
 * `.focus-fold-head` 的 `width: 100%` 定死，多出来的宽度只从
 * `.focus-fold-label`（`flex: 0 1 auto` + `overflow: hidden`）里扣，卡头不会被撑宽。
 */
function formatElapsedSeconds(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${rest}s`;
  if (minutes > 0) return `${minutes}m ${rest}s`;
  return `${rest}s`;
}

/**
 * 进行态卡头行尾那一段：`12s`（spec ui/focus-view.md 场景 3）。
 *
 * 只剩运行时长 —— token 估算 2026-12-14 撤掉（参考实现那一行也不显示它）。
 * 老转录没有 `timestamp` 就没有起点，整段不显示（不写 `0s`）。
 */
function liveMeta(elapsedSeconds: number | undefined): string | null {
  return elapsedSeconds === undefined
    ? null
    : formatElapsedSeconds(elapsedSeconds);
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
 * （见 `FocusFoldItem.liveStartedAt`），所以中间隔着叙述被切成几张卡之后，每张卡
 * 读到的都是同一个整轮起点；切走再切回来那一轮还在跑时，秒数接着累计、不归零
 * （spec ui/focus-view.md 场景 3）。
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
 * 进行态文案的最小时长（spec ui/focus-view.md 场景 3）。
 *
 * 与参考实现同一条判据：Claude 桌面端 18.35363.2.0 的组行状态走
 * `bL(当前步 ?? "settled", 650, { restKey: "settled", fallHoldMs: 650 })`
 * （ion-dist.asar 内 `assets/v1/c1c1ec7b9-DXukr_oT.js`，常量在同包
 * `assets/v1/cb6930dae-Bjzlel4h.js`；6.28899.6 对应 `cac57de41.pretty.js:52205`
 * 的 `QV(p, 650, m, g)`）。工具执行得快的时候卡头文案会「闪一下又回去」
 * （2026-12-13 报障），这条给它一个下限。
 */
const LIVE_LABEL_MIN_DWELL_MS = 650;

/**
 * 进行态卡头文案：换成兜底（「正在思考」/「正在压缩」）前至少挂 650ms，进入新的
 * 进行态立即跟。
 *
 * 只有「换成兜底」这一侧要等 —— 工具一开始跑就显示它的名字，两个工具之间直接从前
 * 一个名字跳到后一个，都不延迟（与参考实现的 `isAdvance` 同向；那边另有
 * `isRetreat` 按步序列判回退，这边没有步序列这个维度 —— 卡头只有「最后一个开始
 * 执行的工具」）。工具摘要一旦出现就不再回落（2026-12-15 拍板），所以这条兜底路径
 * 实际只剩「这张卡还没有工具」那一段（压缩开始 / 结束会在这两句之间切）。切结算态
 * 不走这条：卡片身份变了，那一帧立即换。
 */
function useMinDwellLabel(target: string, live: boolean, atRest: boolean) {
  const [shown, setShown] = useState(target);
  /** `shown` 变成当前值的时刻：最小时长从它算起（挂载那一帧就算起点）。 */
  const shownAtRef = useRef(Date.now());
  const [lastLive, setLastLive] = useState(live);
  // 入参变了就在渲染期把状态调回来（React 官方「adjusting state when a prop
  // changes」那条路，库内同款见 SessionRailCard 的 useRailExpansion）：不塞进
  // effect —— effect 里同步 setState 会多跑一轮渲染，lint 的
  // `react(set-state-in-effect)` 也挡。
  if (lastLive !== live) {
    setLastLive(live);
    setShown(target);
    shownAtRef.current = Date.now();
  }
  // 进入新的进行态（目标不是兜底文案）立即跟上，不等最小时长。
  if (live && !atRest && target !== shown) {
    setShown(target);
    shownAtRef.current = Date.now();
  }
  useEffect(() => {
    if (!live || !atRest || target === shown) return;
    // 已经挂够就立刻提交；没挂够就等剩下的那一段。
    const remaining = Math.max(
      0,
      LIVE_LABEL_MIN_DWELL_MS - (Date.now() - shownAtRef.current),
    );
    const timer = setTimeout(() => {
      shownAtRef.current = Date.now();
      setShown(target);
    }, remaining);
    return () => clearTimeout(timer);
  }, [target, shown, live, atRest]);
  return live ? shown : target;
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
  // 进行态：行尾只有这一轮跑了多久（spec ui/focus-view.md 场景 3）；结算态：
  // 走计数文案（失败数）。两者不会同时出现。
  const elapsedSeconds = useLiveElapsedSeconds(
    item.live ? item.liveStartedAt : undefined,
  );
  const meta = item.live ? liveMeta(elapsedSeconds) : foldMeta(item);
  // 只剩兜底文案（「正在思考」/「正在压缩」）要挂满最低时长：工具摘要一旦出现就
  // 不回落，工具跑多久都不影响卡头（spec ui/focus-view.md 场景 3）。
  const targetLabel = foldLabel(item);
  const label = useMinDwellLabel(
    targetLabel,
    item.live,
    item.lastToolLabel === undefined,
  );

  // 卡头文案在轮内会换（兜底「正在思考」→ 某个工具的摘要，或换到下一个工具的
  // 摘要），一换宽度就跳一格，
  // 右边那一段（秒数、折叠箭头）跟着瞬移。2026-12-04 用户点名「左边的文字数量
  // 变化时计时会左右移动，能搞个过渡动画吗」。这里只给文案的宽度补过渡：宽度
  // 自己从旧值插值到新值，右侧沿用原来的 flex 排布自然跟着滑过去 —— 不去动它们
  // 自己的 transform，免得和每秒重绘的秒数打架。
  //
  // 记住的是「上一次的目标宽度」而不是某个中间值：文案两次变化之间隔着一整次
  // 工具调用，远长于这 160ms。
  //
  // 也别改成「文案立即换长、只让行尾 FLIP 平移」：文字变长后行尾的旧位置落在
  // 文字中间，秒数与箭头会从字上滑过去（重叠 160ms），比省略号更难看。宽度
  // 插值让行尾**跟着排版**一起走，是唯一不重叠的做法。
  const labelRef = useRef<HTMLSpanElement | null>(null);
  const labelWidthRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = labelRef.current;
    if (!el) return;
    // 上一次过渡还在跑就先收掉：否则 offsetWidth 读到的是它中间帧的宽度，下一次
    // 过渡会从一个错的宽度起跳（实测 96 → 82 → 松手跳回真实的 128.5）。
    el.getAnimations?.().forEach((animation) => animation.cancel());
    const width = el.offsetWidth;
    const previous = labelWidthRef.current;
    labelWidthRef.current = width;
    if (previous === null || previous === width) return;
    // 纯观感：jsdom 没有布局（宽度恒 0）也没有 Element.animate，缺了照常渲染。
    if (typeof el.animate !== "function") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches)
      return;
    el.animate([{ width: previous + "px" }, { width: width + "px" }], {
      duration: 160,
      easing: "ease",
    });
  }, [label]);

  // 文案溢出时右端渐隐（CSS 的 `.is-truncated`，不吐省略号）。卡头宽度会随面板
  // 缩放变、文案也会随轮内切换换长短，所以跟 ResizeObserver 走而不是只跟
  // label 走。
  //
  // 宽度过渡那 160ms 不量：那些帧的 clientWidth 是插值出来的、比最终文案窄，
  // 量出来的「溢出」不是真的。不跳的话渐隐全程挂着、动画落点又整条摘掉，尾部
  // 14px 到那一帧就从渐隐变全亮（每次文案换长都闪一下）。跳过的那几帧由下面
  // 的 finish/cancel 在落点补一次。
  useLayoutEffect(() => {
    const el = labelRef.current;
    if (!el) return;
    const inTransition = () =>
      (el.getAnimations?.() ?? []).some((a) => a.playState === "running");
    const update = () => {
      if (inTransition()) return;
      // scrollWidth / clientWidth 都是取整的：浮点宽度下差 1px 不该算溢出。
      el.classList.toggle("is-truncated", el.scrollWidth > el.clientWidth + 1);
    };
    update();
    // jsdom 没有布局也没有 ResizeObserver，缺了照常渲染（那里没有「溢出」这回事）。
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    const animations = el.getAnimations?.() ?? [];
    animations.forEach((animation) => {
      animation.addEventListener("finish", update);
      animation.addEventListener("cancel", update);
    });
    return () => {
      observer.disconnect();
      animations.forEach((animation) => {
        animation.removeEventListener("finish", update);
        animation.removeEventListener("cancel", update);
      });
    };
  }, [label]);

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
        data-fold-key={item.key}
        onClick={onToggle}
      >
        {/* 进行态的扫光要在按钮里再画一份同样的文案。那一份是纯视觉替身：
            `aria-hidden` 让读屏只读一遍摘要 —— `::after { content: attr(…) }`
            做不到这一点，伪元素的内容会计入按钮的 accessible name（摘要会被
            读两遍）。文案仍只在这里算一次、两处共用。 */}
        <span className="focus-fold-label" ref={labelRef}>
          {label}
          {item.live && (
            <span className="focus-fold-sweep" aria-hidden="true">
              {label}
            </span>
          )}
        </span>
        {/* 进行态那枚秒数是纯视觉计时（每秒跳），不进按钮的可访问名——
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
            文案在轮内换（兜底 → 工具摘要、或换到下一个工具的摘要）时箭头会跟着
            挪一点 ——
            与 CC 同样接受这点，不为它另加钉死规则。挪动不是瞬移：上面那段给
            文案宽度的过渡把行尾这两段一起带着平移过去。 */}
        <QueueChevronIcon
          className={`focus-fold-chevron${expanded ? " expanded" : ""}`}
        />
      </button>
    </div>
  );
};

export interface FocusFoldEndRowProps {
  item: FocusFoldEndItem;
  onCollapse: () => void;
}

/**
 * 展开的卡末尾那一行「收起」。
 *
 * 长卡展开后卡内片段能铺好几屏，卡头早被滚出视口；没有这一行就只能滚回顶部
 * 再点一次。参考实现 Claude Code VS Code 扩展 2.1.333 的 focus-fold-end-row
 * 同款：与卡头是同一套皮肤与折叠图标（hover 只降透明度、没有按钮底板），只有
 * 箭头朝上、文案换成「收起」，读屏读「收起 <卡头文案>」。
 *
 * 顺序与卡头一致：文案在前、箭头在后（参考实现那边同样如此），箭头与卡头
 * 是同一颗折叠图标，只翻成朝上。
 *
 * 它不在卡内内容里 —— 它是列表里独立的一行，跟着内容一起滚动、一起被窗口化
 * （见 focusItems 的 FocusFoldEndItem）。所以排版与卡头完全同一套，别另开样式。
 */
export const FocusFoldEndRow: React.FC<FocusFoldEndRowProps> = ({
  item,
  onCollapse,
}) => (
  <div
    className="focus-fold focus-fold-end"
    data-testid="focus-fold-end"
    data-fold-key={item.foldKey}
  >
    <button
      type="button"
      className="focus-fold-head"
      aria-label={"收起 " + item.label}
      data-testid="focus-fold-end-head"
      onClick={onCollapse}
    >
      <span className="focus-fold-label">收起</span>
      <QueueChevronIcon className="focus-fold-chevron focus-fold-chevron--up" />
    </button>
  </div>
);
