import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { ChevronIcon } from "./ChevronIcon";
import { MoreIcon } from "./HeaderIcons";
import { Tooltip } from "./Tooltip";
import { useClickOutside } from "../utils/useClickOutside";
import "../styles/SessionRailCard.css";

/**
 * 对话信息栏里的一张卡（spec desktop-session-rail.md「列里的一块内容」）。
 *
 * 对标 Claude 桌面端 rail 的卡片壳（`[data-rail-section]` + 标题 + 摘要 + 可折叠
 * 正文）：每块内容只负责给标题、右侧摘要和正文，壳本身兜住四件事 ——
 *
 * - `data-rail-section`：列的「有没有内容」判据就靠它（空卡不占位）；
 * - 标题行：左边标题、右边摘要（如「3 个文件」），整行是折叠开关；给了 `detail`
 *   时标题行下面还有一条只读的数字行（如上下文卡的 `42% 已用` / `12.3k / 200k`）；
 * - 折叠：默认展开，收起后正文与 `detail` 都不渲染，摘要才显形（长列表不占满整列；
 *   展开态摘要只占位不显示 —— 对齐 CC 桌面端 rail 卡壳的 `invisible`，见下方渲染处注释）；
 * - 卡片动作：给了 `onHide` / `onMoveUp` / `onMoveDown` 任一个，标题行右端出现「⋯」，
 *   浮层里只有隐藏/上移/下移三条，走不通的那条真置灰（disabled）。偏好由列（
 *   `SessionRail`）持有，卡片自己只负责把动作报上去。
 *
 * 卡里没有正文时请调用方自己用条件挡掉（`{hasX && <XCard …/>}`），不要渲染成
 * 空壳 —— `Children.toArray` 会丢掉 `false`，这样整列也会跟着消失。
 */
export interface SessionRailCardProps {
  /** 稳定标识，落到 `data-rail-section`，也是排序/隐藏偏好的键。 */
  id: string;
  title: ReactNode;
  /**
   * 标题行右侧的小字摘要（计数、状态）。**只在折叠态可见**：展开时它占着位置但
   * 不显示（`visibility: hidden`），与 CC 桌面端 rail 卡壳同一口径。
   */
  summary?: ReactNode;
  /**
   * 卡头第二行：标题行之下、正文之上的一整行只读信息，两端对齐摆（给两段时
   * 后一段贴右缘）。与 `summary` 的区别是它自己占一行；**折叠态不渲染** ——
   * 收起时它跟正文一起收掉，卡头只剩标题行。目前只有上下文卡用它放「左百分比、
   * 右已用 / 窗口」（spec desktop-session-rail.md 场景 7）。
   */
  detail?: ReactNode;
  children?: ReactNode;
  /** 折叠态由调用方控制时传（默认是卡内自管）。 */
  collapsed?: boolean;
  defaultCollapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  /** 「⋯ › 隐藏这张卡」；不给则这一条置灰不可点。 */
  onHide?: () => void;
  /** 「⋯ › 上移」；不给（已是第一张卡）则置灰不可点。 */
  onMoveUp?: () => void;
  /** 「⋯ › 下移」；不给（已是最后一张卡）则置灰不可点。 */
  onMoveDown?: () => void;
}

/**
 * 列（`SessionRail`）通过 `cloneElement` 注入给一张卡的动作与键。
 *
 * 包装卡（`sessionRailCards/*`，即 `<XxxCard id="environment" …>`）要把它透传给
 * 自己的根 `<SessionRailCard>`：列认的是**列子元素**上的 `id` 与这三个回调，
 * 包装卡不接就成了一张排不动、藏不掉的卡（「⋯」也不出现）。
 */
export interface SessionRailCardSlots
  extends Pick<SessionRailCardProps, "onHide" | "onMoveUp" | "onMoveDown"> {
  /** 稳定标识；包装卡不给时用自己那张卡的固定 id。 */
  id?: string;
}

/**
 * 列里一行的键盘行为。行是 `div` + `role="button"` + `tabIndex`（行内还要放
 * 「停止」这类按钮，button 套 button 不合法），所以回车 / 空格得自己补上；
 * 光挂 `onClick` 的 div 键盘用户打不开。
 *
 * 只认落点就是行本身的按键：行内按钮上的回车会有它自己的行为（回车在按钮上本来
 * 就等于点击），不能顺带把行也开了。
 */
export const handleRailRowKeyDown = (
  event: React.KeyboardEvent<HTMLElement>,
  openRow: () => void,
): void => {
  if (event.target !== event.currentTarget) return;
  if (event.key !== "Enter" && event.key !== " ") return;
  // 空格默认会滚动整列，回车在 role=button 上没有默认行为，一并挡掉。
  event.preventDefault();
  openRow();
};

export const SessionRailCard: React.FC<SessionRailCardProps> = ({
  id,
  title,
  summary,
  detail,
  children,
  collapsed,
  defaultCollapsed = false,
  onCollapsedChange,
  onHide,
  onMoveUp,
  onMoveDown,
}) => {
  const bodyId = useId();
  const [selfCollapsed, setSelfCollapsed] = useState(defaultCollapsed);
  const isCollapsed = collapsed ?? selfCollapsed;

  // 「⋯」浮层只在有动作时出现；三条动作各自独立置灰 —— 列没接的那条、以及首尾卡
  // 换不动的那条（回调没给 = 不可用，不用另开一个 disabled 参数）。
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const hasActions = Boolean(onHide || onMoveUp || onMoveDown);
  const closeMenu = useCallback(() => setMenuOpen(false), []);

  // 「⋯」浮层挂在 body 上（`position: fixed`）：它下沿一超出列体的滚动盒就被裁掉
  // —— `.session-rail-body` 是 `overflow-y: auto`（1201 评论：「这种状态下，下拉
  // 列表被切断」）。挂在 body 上之后位置按「⋯」的视口坐标算，跟文件标签的
  // 「更多文件」菜单同一套做法。
  //
  // 落位规则：默认贴「⋯」下方 4px、右对齐；下方放不下就翻到上方；四边各留 8px。
  // 菜单高度恒为三条（110，见 `.session-rail-card-menu`），但首帧还没挂载、
  // 量不到，所以先用这个兜底值摆一次，挂载后由 `useLayoutEffect` 用真实尺寸校正
  // （在浏览器绘制前完成，不会看到跳动）。
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(
    null,
  );
  const placeMenu = useCallback(() => {
    const button = moreButtonRef.current;
    if (!button) return;
    const anchor = button.getBoundingClientRect();
    const gap = 4;
    const margin = 8;
    const width = menuRef.current?.offsetWidth || 186;
    const height = menuRef.current?.offsetHeight || 110;
    let top = anchor.bottom + gap;
    if (top + height > window.innerHeight - margin) {
      top = anchor.top - gap - height;
    }
    top = Math.max(margin, Math.min(top, window.innerHeight - height - margin));
    const left = Math.max(
      margin,
      Math.min(anchor.right - width, window.innerWidth - width - margin),
    );
    setMenuPos((prev) =>
      prev && prev.left === left && prev.top === top ? prev : { left, top },
    );
  }, []);

  const toggleMenu = () => {
    if (menuOpen) {
      setMenuOpen(false);
      return;
    }
    placeMenu();
    setMenuOpen(true);
  };

  // 收起时不用把 menuPos 清掉：这个坐标只在 menuOpen 为真时才渲染，下一次打开
  // 会由 toggleMenu / 这份 effect 重新算过（清空反倒要在 effect 里同步 setState）。
  useLayoutEffect(() => {
    if (!menuOpen) return;
    placeMenu();
  }, [menuOpen, placeMenu]);

  // 浮层是视口定位的：容器一滚（列体、摊开卡自己的滚动盒）或窗口一变，锚点就
  // 对不上了，直接收起 —— 比让它飘在原地更省事，也和系统菜单的行为一致。
  useEffect(() => {
    if (!menuOpen) return;
    const close = () => setMenuOpen(false);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [menuOpen]);

  useClickOutside({
    refs: [menuRef, moreButtonRef],
    onClickOutside: closeMenu,
    enabled: menuOpen,
  });

  // ESC 关闭并把焦点交回「⋯」：浮层里全是按钮，键盘用户关掉后不该丢掉落点。
  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setMenuOpen(false);
      moreButtonRef.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [menuOpen]);

  /** 动作执行前先收起浮层；置灰的那条回调为空，点了什么都不发生。 */
  const runAction = (action: (() => void) | undefined) => {
    if (!action) return;
    setMenuOpen(false);
    action();
  };

  const toggle = () => {
    const next = !isCollapsed;
    if (collapsed === undefined) setSelfCollapsed(next);
    onCollapsedChange?.(next);
  };

  const card = (
    <>
      <div className="session-rail-card-header">
        {/* 折叠开关只包「标题 + 折叠指示」：摘要（计数/状态）是只读信息，不该
            跟着变成按钮的一部分 —— 否则整行都成了热区，鼠标划过时还整行浮一层
            底色，读起来像列表行而不是「标题能展开」。 */}
        <button
          type="button"
          className="session-rail-card-toggle"
          aria-expanded={!isCollapsed}
          aria-controls={bodyId}
          onClick={toggle}
        >
          <span className="session-rail-card-heading">
            <span className="session-rail-card-title">{title}</span>
            {/* 折叠指示跟着标题走（对标 Claude 桌面端 rail 的 `Environment ▾`）：
                它标的是「这一段能展开」，不是「这一行能点」，所以不该被推到行末
                挤在摘要后面。 */}
            <ChevronIcon expanded={!isCollapsed} size={14} />
          </span>
        </button>
        {summary !== undefined && summary !== null && (
          // 摘要只在**折叠态**现身（对齐 CC 桌面端 rail 卡壳：展开时那个 span
          // 带 `invisible`、折叠时才显形）。用 visibility 而不是不渲染，是为了让
          // 那份宽度在两种状态下都在 —— 展开 / 收起时标题行不会横向跳一下。
          <span
            className="session-rail-card-summary"
            data-summary-hidden={isCollapsed ? undefined : ""}
            aria-hidden={isCollapsed ? undefined : true}
          >
            {summary}
          </span>
        )}
        {hasActions && (
          <div className="session-rail-card-menu-wrap">
            <Tooltip text="卡片操作" position="bottom" disabled={menuOpen}>
              <button
                type="button"
                ref={moreButtonRef}
                className="session-rail-card-more"
                aria-label="卡片操作"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                data-testid={`session-rail-card-${id}-more`}
                onClick={toggleMenu}
              >
                <MoreIcon className="session-rail-card-more-icon" />
              </button>
            </Tooltip>
            {menuOpen &&
              menuPos &&
              createPortal(
                <div
                  ref={menuRef}
                  className="session-rail-card-menu session-rail-card-menu--fixed"
                  role="menu"
                  data-testid={`session-rail-card-${id}-menu`}
                  style={{ left: menuPos.left, top: menuPos.top }}
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="session-rail-card-menu-item"
                    disabled={!onHide}
                    data-testid={`session-rail-card-${id}-hide`}
                    onClick={() => runAction(onHide)}
                  >
                    隐藏这张卡
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="session-rail-card-menu-item"
                    disabled={!onMoveUp}
                    data-testid={`session-rail-card-${id}-move-up`}
                    onClick={() => runAction(onMoveUp)}
                  >
                    上移
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="session-rail-card-menu-item"
                    disabled={!onMoveDown}
                    data-testid={`session-rail-card-${id}-move-down`}
                    onClick={() => runAction(onMoveDown)}
                  >
                    下移
                  </button>
                </div>,
                document.body,
              )}
          </div>
        )}
      </div>
      {/* 卡头第二行：只读数字行，不是折叠开关的热区（它不进上面那颗按钮）。
          只在展开态渲染 —— 它和正文一样属于「收起要收掉的内容」，折叠后卡头只留
          标题行（对齐 CC 桌面端：它折叠态的卡头文案是从正文 DOM 刮的，正文不渲染
          就刮不到，所以折叠态也没有那个数）。 */}
      {!isCollapsed && detail !== undefined && detail !== null && (
        <div className="session-rail-card-detail">{detail}</div>
      )}
      {!isCollapsed && (
        <div className="session-rail-card-body" id={bodyId}>
          {children}
        </div>
      )}
    </>
  );

  return (
    <section
      className="session-rail-card"
      data-rail-section={id}
      data-testid={`session-rail-card-${id}`}
    >
      {card}
    </section>
  );
};

/**
 * 「还有 N 个」那一行背后的展开状态与开合动作：卡不用各写一份 useState。
 *
 * 折起来的项没了（列表变短、换会话带来另一份数据）就自动回到收起 —— 与 CC rail
 * 那个 `nc` 组件同一口径（`u > 0 && !p && d(0)`）。不收回的话，下次列表再涨过
 * 上限时卡会保持展开、直接把整列顶满，「卡不该被一张列表占满」这条就失效了。
 */
export function useRailExpansion(hiddenCount: number): [boolean, () => void] {
  const [expanded, setExpanded] = useState(false);
  // 入参变了就在渲染期把状态调回来（React 官方「adjusting state when a prop
  // changes」那条路）。不塞进 effect：effect 里同步 setState 会多跑一轮渲染，
  // lint 的 `react(set-state-in-effect)` 也挡。
  const [lastHiddenCount, setLastHiddenCount] = useState(hiddenCount);
  if (lastHiddenCount !== hiddenCount) {
    setLastHiddenCount(hiddenCount);
    if (hiddenCount === 0 && expanded) setExpanded(false);
  }

  const toggle = useCallback(() => setExpanded((prev) => !prev), []);
  return [expanded, toggle];
}

export interface SessionRailExpanderProps {
  /** 当前是否已展开：文案与 `aria-expanded` 都看它。 */
  expanded: boolean;
  /** 折起来的条数（收起态文案里的数字）；展开态不再用它。 */
  hiddenCount: number;
  /** 计数单位：卡里的东西按「个」还是按「项」数。 */
  unit?: string;
  onToggle: () => void;
  testId?: string;
}

/**
 * 卡正文末尾那行「还有 N 个」/「收起」。
 *
 * 这一行必须是按钮：折起来的行在列里没有第二个入口（列只有 280px，也没有悬停
 * 浮层），做成纯文字就等于那几条永远看不到。点一次把折起来的全展开，再点收回
 * —— 界面上说中文，不搬 CC 的 `Show more / Show less`。
 */
export const SessionRailExpander: React.FC<SessionRailExpanderProps> = ({
  expanded,
  hiddenCount,
  unit = "个",
  onToggle,
  testId,
}) => (
  <button
    type="button"
    className="session-rail-expander"
    aria-expanded={expanded}
    data-testid={testId}
    onClick={onToggle}
  >
    {expanded ? "收起" : `还有 ${hiddenCount} ${unit}`}
  </button>
);
