import React, {
  createContext,
  useCallback,
  useContext,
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
import { SessionRailStripGlyph } from "./SessionRailStripIcons";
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
 * - 标题行：左边标题、右边摘要（如「3 个文件」），整行是折叠开关；
 * - 折叠：默认展开，收起后正文不渲染，标题与摘要仍在（长列表不占满整列）；
 * - 打开面板：给了 `onOpenPane` 才出现右端的箭头，点击把这块的详情开到右侧面板；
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
  /** 标题行右侧的小字摘要（计数、状态）。 */
  summary?: ReactNode;
  children?: ReactNode;
  /** 点标题行右端的箭头：把这块的详情打开到右侧面板。 */
  onOpenPane?: () => void;
  /** 箭头按钮的无障碍名（`onOpenPane` 给定时必填）。 */
  openPaneLabel?: string;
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
 * 列此刻的形态（spec desktop-session-rail.md「窄态三档降级」场景 45/46）。
 *
 * 由列（`SessionRail`）给值，卡片自己只读：**什么时候**降级是列按行宽算的，卡片
 * 不需要知道；它只需要知道「现在是不是图标条档」，好把标题行换成图标条上的一枚
 * 标识。默认 `full` —— 单独渲染一张卡（单测、别处复用）时形态与改造前完全一致。
 */
export const SessionRailCardModeContext = createContext<"full" | "compact">(
  "full",
);

export const SessionRailCard: React.FC<SessionRailCardProps> = ({
  id,
  title,
  summary,
  children,
  onOpenPane,
  openPaneLabel = "在面板中打开",
  collapsed,
  defaultCollapsed = false,
  onCollapsedChange,
  onHide,
  onMoveUp,
  onMoveDown,
}) => {
  const bodyId = useId();
  const stripFlyoutId = useId();
  const [selfCollapsed, setSelfCollapsed] = useState(defaultCollapsed);
  const isCollapsed = collapsed ?? selfCollapsed;

  // 「⋯」浮层只在有动作时出现；三条动作各自独立置灰 —— 列没接的那条、以及首尾卡
  // 换不动的那条（回调没给 = 不可用，不用另开一个 disabled 参数）。
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const hasActions = Boolean(onHide || onMoveUp || onMoveDown);
  const closeMenu = useCallback(() => setMenuOpen(false), []);

  // 「⋯」浮层挂在 body 上（`position: fixed`）：它下沿一超出列体/摊开卡的滚动盒就
  // 被裁掉 —— 宽列档 `.session-rail-body` 是 `overflow-y: auto`，图标条档
  // `.session-rail-strip-flyout` 还是 `overflow-y: auto` + `max-height`，
  // 两处都是裁剪容器（1201 评论：「这种状态下，下拉列表被切断」）。挂在 body 上
  // 之后位置按「⋯」的视口坐标算，跟文件标签的「更多文件」菜单同一套做法。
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

  // ── 图标条档（spec desktop-session-rail.md 场景 45/46）─────────────
  // 61px 里画不出标题行与正文，卡片收成一枚首字标识（标题的第一个字，
  // 「环境 → 环」）：它是这张卡在窄列里唯一的落点，悬停给完整标题，点它摊开
  // 这张卡自己的浮层。标题不是字符串（理论上别的调用方可以传节点）时退到「•」，
  // 宁可少一个可读的字，也不画一个空按钮。
  const compact = useContext(SessionRailCardModeContext) === "compact";
  const [stripOpen, setStripOpen] = useState(false);
  const stripButtonRef = useRef<HTMLButtonElement>(null);
  const flyoutRef = useRef<HTMLDivElement>(null);
  const closeStrip = useCallback(() => setStripOpen(false), []);

  // 与「⋯」同一套关闭口径：点浮层外面、按 ESC 都收起，ESC 关掉后焦点回到那枚
  // 标识上（键盘用户不至于丢掉落点）。
  //
  // ⚠️ 必须把 `menuRef` 也算进来：卡片菜单挂在 body 上（不是浮层的后代），
  // 点菜单项的那次 mousedown 若被当成「点了浮层外面」，浮层会先收起、菜单跟着
  // 卸载，动作就跑不掉了。
  useClickOutside({
    refs: [flyoutRef, stripButtonRef, menuRef],
    onClickOutside: closeStrip,
    enabled: compact && stripOpen,
  });
  useEffect(() => {
    if (!compact || !stripOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // 先关菜单、后关浮层：一次 ESC 只收一层（菜单自己的 ESC 在下面那份 effect 里）。
      if (menuOpen) return;
      setStripOpen(false);
      stripButtonRef.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [compact, stripOpen, menuOpen]);

  const stripLabel = typeof title === "string" ? title : "卡片";

  // 卡片本体：完整档直接画，图标条档摊在浮层里 —— 两种形态是同一份东西（标题行 +
  // 正文 + 「⋯」），只有外层壳不同。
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
          <span className="session-rail-card-summary">{summary}</span>
        )}
        {onOpenPane && (
          <Tooltip
            text={openPaneLabel}
            position="bottom"
            className="session-rail-card-open-tip"
          >
            <button
              type="button"
              className="session-rail-card-open"
              aria-label={openPaneLabel}
              onClick={onOpenPane}
            >
              <ChevronIcon expanded={false} size={14} />
            </button>
          </Tooltip>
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
      {!isCollapsed && (
        <div className="session-rail-card-body" id={bodyId}>
          {children}
        </div>
      )}
    </>
  );

  if (compact) {
    return (
      <section
        className="session-rail-card"
        data-rail-section={id}
        data-compact="true"
        data-testid={`session-rail-card-${id}`}
      >
        <Tooltip text={stripLabel} position="bottom">
          <button
            type="button"
            ref={stripButtonRef}
            className="session-rail-strip-button"
            data-testid={`session-rail-strip-${id}`}
            aria-label={stripLabel}
            aria-expanded={stripOpen}
            aria-controls={stripFlyoutId}
            onClick={() => setStripOpen((open) => !open)}
          >
            <span className="session-rail-strip-glyph" aria-hidden="true">
              <SessionRailStripGlyph id={id} title={title} />
            </span>
          </button>
        </Tooltip>
        {stripOpen && (
          <div
            ref={flyoutRef}
            id={stripFlyoutId}
            className="session-rail-strip-flyout"
            data-testid={`session-rail-strip-flyout-${id}`}
          >
            {card}
          </div>
        )}
      </section>
    );
  }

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
