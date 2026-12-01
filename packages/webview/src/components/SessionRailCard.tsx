import React, {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ChevronIcon } from "./ChevronIcon";
import { MoreIcon } from "./HeaderIcons";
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
  const [selfCollapsed, setSelfCollapsed] = useState(defaultCollapsed);
  const isCollapsed = collapsed ?? selfCollapsed;

  // 「⋯」浮层只在有动作时出现；三条动作各自独立置灰 —— 列没接的那条、以及首尾卡
  // 换不动的那条（回调没给 = 不可用，不用另开一个 disabled 参数）。
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const hasActions = Boolean(onHide || onMoveUp || onMoveDown);
  const closeMenu = useCallback(() => setMenuOpen(false), []);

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
          <span className="session-rail-card-summary">{summary}</span>
        )}
        {onOpenPane && (
          <button
            type="button"
            className="session-rail-card-open"
            aria-label={openPaneLabel}
            title={openPaneLabel}
            onClick={onOpenPane}
          >
            <ChevronIcon expanded={false} size={14} />
          </button>
        )}
        {hasActions && (
          <div className="session-rail-card-menu-wrap">
            <button
              type="button"
              ref={moreButtonRef}
              className="session-rail-card-more"
              aria-label="卡片操作"
              title="卡片操作"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              data-testid={`session-rail-card-${id}-more`}
              onClick={() => setMenuOpen((open) => !open)}
            >
              <MoreIcon className="session-rail-card-more-icon" />
            </button>
            {menuOpen && (
              <div
                ref={menuRef}
                className="session-rail-card-menu"
                role="menu"
                data-testid={`session-rail-card-${id}-menu`}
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
              </div>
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
 * —— 与对话流改动条（`turn-changes-more`）同一套口径与文案，界面上说中文，
 * 不搬 CC 的 `Show more / Show less`。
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
