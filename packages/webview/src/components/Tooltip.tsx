import React, {
  useState,
  useId,
  useEffect,
  ReactElement,
  RefObject,
  useRef,
  useCallback,
} from "react";
import { createPortal } from "react-dom";
import "../styles/Tooltip.css";
import { isDesktopHost } from "../utils/platform";

interface TooltipProps {
  text: string;
  children: ReactElement;
  position?:
    | "top"
    | "bottom"
    | "left"
    | "right"
    | "bottom-left"
    | "bottom-right"
    | "top-left"
    | "top-right";
  /** 不传则按宿主取默认值：桌面端 4px、IDE 8px（见组件内 `gap` 注释）。 */
  offset?: number;
  disabled?: boolean;
  className?: string;
  /**
   * 长内容折行：`text` 里的 `\n` 原样换行，超宽内容按宽度折行（默认 `false` = 单行
   * `nowrap` + 超宽省略号）。含长路径 / 多个换行段落的文案要开，否则会被截成省略号
   * （如插件作用域气泡里的工程根目录——路径正是工程重名时唯一的区分依据）。
   */
  multiline?: boolean;
  /**
   * 只在「键盘聚焦」时用 focus 显示气泡（判定 `:focus-visible`）；鼠标点击、
   * 或程序化 `element.focus()` 引起的焦点不算。
   *
   * 给「激活后把焦点交还触发按钮」的复合控件用（1030 面板页签条「＋」）：
   * 菜单项一激活，`useRovingMenu` 就把焦点送回按钮，鼠标用户于是看到一个悬在
   * 空中、指针从未进入过的气泡——没有 `mouseleave` 能把它收掉，只有再点别处
   * 失焦才消失，读起来就是「点过新建之后一直挂着一个气泡」。键盘用户走
   * Enter/Esc 时仍是 `:focus-visible`，提示照旧保留。
   *
   * 默认 `false` = 任何 focus 都显示（其余调用点行为不变）。
   */
  keyboardFocusOnly?: boolean;
  /**
   * Optional external anchor: the tooltip positions against this element
   * instead of the wrapper span (e.g. a row's hover-highlight container, so
   * the hint starts at the row's visual edge rather than the content's).
   */
  anchorRef?: RefObject<HTMLElement>;
  /**
   * 只在「放不下」时才弹：这个元素承担溢出判据（`scrollWidth > clientWidth`），
   * 量下来完整显示就直接不弹。给「气泡补的就是触发元素自己那行被省略的文字」的
   * 调用点用 —— 口径照 CC 桌面端的会话标题气泡（卷 A shared-18-B81GVIH5.js:1636
   * 的 `CE`）：那里溢出判定为假时 `content` 直接是 `undefined`，气泡不挂。
   *
   * 这类气泡**不挂 `aria-describedby`**：内容与触发元素已可读的文本重合，关联上去
   * 等于让读屏把同一个标题念两遍（CC 的 tooltip 也没有 id、触发元素无 `aria-*`）。
   */
  truncatedRef?: RefObject<HTMLElement | null>;
  /**
   * 只借这个元素的**右缘**当水平锚点，垂直方向仍按触发元素居中（`position="right"`
   * 专用）。
   *
   * 给「气泡要贴着某个面板的右边界」的调用点：气泡按触发元素定位时，落点是**行内容**
   * 的右缘，行被面板内衬 + 滚动条推离面板边框，气泡于是压在面板上。斜杠指令弹层就是
   * 这种 —— 设计师 2026-11-16 评论要求描述气泡「显示在距离下拉面板 4px 的右侧」，
   * 演示前实测气泡左缘 870.5 / 面板右缘 883.5，压进面板 13px。
   */
  rightEdgeRef?: RefObject<HTMLElement>;
  /**
   * 受控显示：`true` 时无视 hover 状态直接显示气泡（只在与 hover 自动显示取「或」
   * 的方向上生效，传 `false` 不会压下 hover）。给**键盘导航**的列表用 —— 焦点在
   * 输入框、指针没动，`mouseenter` 永远不会来，但用户按上下键时仍要能看到当前项
   * 的说明（斜杠命令弹层：描述已不在选项里，全靠这颗气泡）。
   *
   * 仍然受 `hover: hover` 门控：触屏宿主上 hover 本身是 tap 的副产物，气泡出来
   * 就收不掉（见 `canHover` 注释），选中项跟随也一样。
   */
  forceVisible?: boolean;
  /**
   * 把气泡挂到 `document.body`（默认 `false` = 留在原地）。
   *
   * 触发元素落在带 `transform` / `overflow` 的容器里时必须开：`transform` 会给
   * `position: fixed` 的后代**换一个包含块**（气泡被压进那个容器的坐标系，宽度按
   * 容器余量收缩、`left/top` 也按容器算），容器自己的 `overflow: auto/hidden` 还会
   * 把气泡裁掉。斜杠命令弹窗（`.slash-commands-popup`：`transform: translateY(-100%)`
   * + `overflow-y: auto`）正是这种情况——实测不开 portal 时气泡会塌成 38px 宽、
   * 1450px 高并跑到视口外。
   */
  portal?: boolean;
}

export const Tooltip: React.FC<TooltipProps> = ({
  text,
  children,
  position = "top",
  offset,
  disabled = false,
  className = "",
  multiline = false,
  keyboardFocusOnly = false,
  anchorRef,
  rightEdgeRef,
  truncatedRef,
  portal = false,
  forceVisible = false,
}) => {
  // 气泡↔触发的间距：桌面端按 skill 的下拉契约收成 4px（design-system.md:142
  // 「poppers carry no arrow、trigger-to-panel gap 4px」，桌面档角标已在
  // host-desktop.css 里去掉）；插件端档保留 base 的 8px（角标还在，逐值不变）。
  // 显式传 offset 的调用方仍以后者为准。
  const gap = offset ?? (isDesktopHost() ? 4 : 8);
  const [isVisible, setIsVisible] = useState(false);
  const [tooltipStyle, setTooltipStyle] = useState<React.CSSProperties>({});
  const id = useId();
  const containerRef = useRef<HTMLSpanElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);

  // 没有真实悬停能力的设备（触控为主，`hover: none` —— 手机上的远控页、平板）不显示
  // tooltip：那里的 `:hover` 只是 tap 的副产物，气泡被点出来之后不会自己走，会一直压在
  // 内容上（消息操作按钮那颗尤其明显，见 spec multi-agent/task-background-execution.md
  // 场景 6）。口径与 React Aria 一致（「tooltips are not shown on touchscreen
  // interactions，保证没有 tooltip 也可用」），CC 前端也是按 `pointerType === "touch"`
  // 直接不启动气泡。信息不丢：触发元素都有 `aria-label`。
  //
  // 判据取 `hover: hover`（只有确实能悬停才显示）而不是 `hover: none` —— 环境不报这两
  // 个特性时（老浏览器、没有 matchMedia 的嵌入环境）按「能显示」处理，保持既有行为。能力
  // 变化（触屏笔记本接上鼠标）也跟着重新判定。
  const [canHover, setCanHover] = useState(
    () =>
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function" ||
      window.matchMedia("(hover: hover)").matches,
  );
  useEffect(() => {
    const query = window.matchMedia?.("(hover: hover)");
    if (!query) return;
    const onChange = () => setCanHover(query.matches);
    onChange();
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);

  const calculatePosition = useCallback(() => {
    const anchor = anchorRef?.current ?? containerRef.current;
    if (!anchor || !tooltipRef.current) return;

    const containerRect = anchor.getBoundingClientRect();
    const tooltipRect = tooltipRef.current.getBoundingClientRect();

    let left = 0;
    let top = 0;

    switch (position) {
      case "top":
        left =
          containerRect.left + containerRect.width / 2 - tooltipRect.width / 2;
        top = containerRect.top - tooltipRect.height - gap;
        break;
      case "bottom":
        left =
          containerRect.left + containerRect.width / 2 - tooltipRect.width / 2;
        top = containerRect.bottom + gap;
        break;
      case "left":
        left = containerRect.left - tooltipRect.width - gap;
        top =
          containerRect.top + containerRect.height / 2 - tooltipRect.height / 2;
        break;
      case "right":
        // 水平锚点可以让给 `rightEdgeRef`（贴面板右缘），垂直仍取触发元素中心
        left =
          (rightEdgeRef?.current?.getBoundingClientRect().right ??
            containerRect.right) + gap;
        top =
          containerRect.top + containerRect.height / 2 - tooltipRect.height / 2;
        break;
      case "top-left":
        left = containerRect.right - tooltipRect.width;
        top = containerRect.top - tooltipRect.height - gap;
        break;
      case "top-right":
        left = containerRect.left;
        top = containerRect.top - tooltipRect.height - gap;
        break;
      case "bottom-left":
        left = containerRect.right - tooltipRect.width;
        top = containerRect.bottom + gap;
        break;
      case "bottom-right":
        left = containerRect.left;
        top = containerRect.bottom + gap;
        break;
    }

    // Keep the tooltip inside the viewport (webview bounds); if it would
    // overflow an edge, shift it inward so it never gets clipped.
    const margin = 4;
    const maxLeft = Math.max(
      window.innerWidth - tooltipRect.width - margin,
      margin,
    );
    const maxTop = Math.max(
      window.innerHeight - tooltipRect.height - margin,
      margin,
    );
    left = Math.min(Math.max(left, margin), maxLeft);
    top = Math.min(Math.max(top, margin), maxTop);

    setTooltipStyle({ left, top });
  }, [position, gap, anchorRef, rightEdgeRef]);

  // disabled 期间 wrapper 整个不渲染，气泡也就收不到 mouseleave：若不复位，
  // 「hover 出气泡 → 打开某个浮层（触发方把 disabled 置 true）→ 关掉浮层」之后，
  // 气泡会带着旧的 isVisible=true 重新挂回来——此时指针早已离开，再没有 mouseleave
  // 能收掉它，就成了一条挂在空中、点哪都不消失的提示（账户卡片用量按钮踩过）。
  //
  // 翻转的这一次渲染里直接按「显示作废」出图，不等 setState 落地：渲染期派发的更新在
  // 并发渲染下会被更急的更新打断重来，光靠派发就会偶发回归（实测 15 次里红 4 次）。
  // 派发那份只负责把 state 归一（供下一次翻转比较），判定取同一帧派生的
  // `disabledToggled`。
  const [wasDisabled, setWasDisabled] = useState(disabled);
  const disabledToggled = wasDisabled !== disabled;
  if (disabledToggled) {
    setWasDisabled(disabled);
    setIsVisible(false);
  }

  // 气泡的显示条件：hover 自动显示，或受控（`forceVisible`）显示；两者都受 `hover:
  // hover` 门控（触屏上气泡出来就收不掉）。
  const shown = canHover && !disabledToggled && (isVisible || forceVisible);

  // 受控显示（`forceVisible`）翻转时的定位：hover 那条路径在 handleShow 里量，受控
  // 翻转发生在组件之外，这里补一次。气泡是常驻渲染的（隐藏态只是 opacity 0 +
  // visibility hidden，仍占布局），所以此刻量得到真实尺寸。
  useEffect(() => {
    if (!forceVisible || !canHover) return;
    const raf = requestAnimationFrame(calculatePosition);
    return () => cancelAnimationFrame(raf);
  }, [forceVisible, canHover, calculatePosition]);

  // 显示期间跟随滚动重新定位：`position: fixed` 的气泡不会跟着触发元素走，而滚动
  // 容器不一定是 window。capture 阶段收得到任意祖先的 scroll（scroll 不冒泡），rAF
  // 把同一帧内的多次滚动合并成一次测量。斜杠命令弹窗正是要滚的容器——键盘上下键会
  // `scrollIntoView`，选中项的气泡若原地不动就挂到别的选项上了。
  useEffect(() => {
    if (!shown || disabled) return;
    let raf = 0;
    const reposition = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(calculatePosition);
    };
    window.addEventListener("scroll", reposition, true);
    window.addEventListener("resize", reposition);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("scroll", reposition, true);
      window.removeEventListener("resize", reposition);
    };
  }, [shown, disabled, calculatePosition]);

  // 气泡尺寸变化时重新定位（对齐 CC 的 floating-ui `autoUpdate`：它用
  // ResizeObserver 同时观测参考元素与浮层，任一尺寸变动就重算）。会撞上的场景：
  // 气泡里长标题折成两三行、字体加载完宽度变化、触发元素被容器挤窄 —— 只量一次的
  // 落点会停在旧位置。
  useEffect(() => {
    if (!shown || disabled) return;
    if (typeof ResizeObserver === "undefined") return;
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(calculatePosition);
    });
    if (tooltipRef.current) ro.observe(tooltipRef.current);
    const anchor = anchorRef?.current ?? containerRef.current;
    if (anchor) ro.observe(anchor);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [shown, disabled, calculatePosition, anchorRef]);

  // When disabled, render children without tooltip wrapper
  if (disabled) {
    return children;
  }

  const handleShow = () => {
    if (!canHover) return;
    // 放不下才弹：完整显示、或元素还没挂 / 还没布局（量出 0 宽）时都不显示。
    const fitEl = truncatedRef?.current;
    if (fitEl && fitEl.scrollWidth <= fitEl.clientWidth + 1) return;
    setIsVisible(true);
    // Calculate position after tooltip is rendered
    requestAnimationFrame(calculatePosition);
  };
  const handleHide = () => setIsVisible(false);

  // focus 走同一个 handleShow，`keyboardFocusOnly` 时先过一道 `:focus-visible`：
  // 鼠标点击 / 程序化 focus()（例如菜单关闭后把焦点交还 trigger）不算键盘聚焦，
  // 不该弹气泡。`matches` 不可用的环境（极老的宿主）按「非键盘」处理，宁可少弹
  // 一次，也不要留下一个收不掉的气泡。
  const handleFocus = (event: React.FocusEvent<HTMLSpanElement>) => {
    if (keyboardFocusOnly) {
      const target = event.target as HTMLElement | null;
      if (!target?.matches?.(":focus-visible")) return;
    }
    handleShow();
  };

  const tooltipBox = (
    <div
      id={id}
      role="tooltip"
      ref={tooltipRef}
      className={`tooltip-box tooltip-${position} ${shown ? "visible" : ""} ${multiline ? "tooltip-multiline" : ""}`}
      style={tooltipStyle}
    >
      {text}
    </div>
  );

  return (
    <span
      className={`tooltip-container ${className}`}
      onMouseEnter={handleShow}
      onMouseLeave={handleHide}
      onFocus={handleFocus}
      onBlur={handleHide}
      ref={containerRef}
    >
      {/* 溢出气泡的内容与触发元素自己的可见文本重合（truncatedRef），挂描述只会
          被读屏念两遍 ⇒ 这类气泡不关联；CC 的溢出气泡同样不进无障碍树。 */}
      {truncatedRef
        ? children
        : React.cloneElement(children, {
            "aria-describedby": id,
          })}
      {portal ? createPortal(tooltipBox, document.body) : tooltipBox}
    </span>
  );
};
