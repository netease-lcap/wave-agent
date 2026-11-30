import React, { Children, type ReactNode } from "react";
import {
  SessionRailCardModeContext,
  type SessionRailCardSlots,
} from "./SessionRailCard";
import {
  collectSessionRailIds,
  countHiddenSessionRailChildren,
  filterHiddenSessionRailChildren,
  sessionRailChildId,
  sortSessionRailChildren,
  useSessionRailLayout,
} from "../utils/sessionRailLayout";
import "../styles/SessionRail.css";

/**
 * 完整档的列宽。对标 Claude 桌面端 session rail 的 17.5rem（280）。`17.5rem`
 * 那条是它自己的 CSS 变量默认值，这里按 px 写死：本列不参与用户拖宽
 * （spec desktop-session-rail.md「非目标」）。
 */
export const SESSION_RAIL_WIDTH = 280;

/**
 * 图标条档的列宽（spec desktop-session-rail.md 场景 45）。对标 CC 桌面端同一根
 * 列的 compact 宽度 `SG = 61`（`shared-m-2-DuJpUFkW.js:4900`）：一枚首字标识一行，
 * 装不下任何正文，但足够让「这一列还在、里面有哪几张卡」被看见。
 */
export const SESSION_RAIL_COMPACT_WIDTH = 61;

/**
 * 完整档（280 的完整卡片）要的剩余行宽（spec 场景 44）。
 *
 * 完整卡不只是「放得下 280」——它旁边那段正文还得有阅读宽度，否则两列挤在一起
 * 读起来都像被压过。所以门槛是「对话列的舒适宽 620 + 列 280 = 900」，比对话列的
 * 硬下界（360 + 280 = 640）多出一档：640–900 之间降成 61 的图标条，再到 640 以下
 * 整列让位（场景 45/47）。这与 #3229 的验收口径一致（<640 不渲染、640–900 图标条、
 * >900 完整卡）。
 */
export const SESSION_RAIL_FULL_MIN_WIDTH = 900;

/**
 * 判定用的下限（spec desktop-session-rail.md 场景 1–3）：正文列放下之后还剩多少。
 * 由 ChatApp 的布局常量推出，改 `CHAT_MAIN_MIN_WIDTH` 时要跟着改：
 *
 * `SESSION_RAIL_ALONE_MIN_WIDTH` = `CHAT_MAIN_MIN_WIDTH`(360) + 列宽 280。
 *
 * 面板开着时同样比这个数，但比的是**扣掉面板之后**剩下的宽度 —— 面板宽度是用户
 * 拖出来的，不因为列在屏上就把面板压窄（那会把面板压到 380，它的文件树按自己的
 * 宽度规则收起，用户拖好的宽度白丢）。面板取最小宽 202 时，行宽要到
 * 202 + 640 = 842 才两列并存，这与 spec 里那个数一致。
 *
 * 判据用的是**行宽**（`.chat-container` 的实测宽度，ChatApp 的 `chatRowWidth`）而不是
 * 窗口宽度：分屏时一个 pane 只有半窗宽，窗口够宽并不代表这个 pane 放得下。
 */
export const SESSION_RAIL_ALONE_MIN_WIDTH = 640;

export type SessionRailPlacement = "beside-panel" | "alone" | "none";

/**
 * 这一列此刻能拿到多少行宽（已经扣掉面板）：面板按用户拖出的宽度占位，列在剩下的
 * 宽度里再要自己的位置。行宽还没量到（首帧 / 非桌面端实例）时返回 `null`。
 */
function sessionRailRoom(options: {
  rowWidth: number | null;
  panelOpen: boolean;
  panelWidth: number;
}): number | null {
  const { rowWidth, panelOpen, panelWidth } = options;
  if (rowWidth === null) return null;
  return rowWidth - (panelOpen ? panelWidth : 0);
}

/**
 * 这一列此刻的宽度档（spec desktop-session-rail.md 场景 44–47）：
 *
 * - `full`：完整卡，280（剩余行宽 ≥ 900）；
 * - `compact`：图标条，61（640–900）；
 * - `hidden`：整列不渲染（< 640，连图标条也放不下）。
 *
 * 判据与 `sessionRailPlacement` 同源（同一个 remaining 行宽），两者分开只因它们回答
 * 两个问题：placement 决定「站在面板旁边还是独占右缘」，这里决定「画成什么样」。
 * 行宽还没量到时按完整档算 —— 与 placement 那句「首帧先画出来再收敛」同一取舍。
 */
export type SessionRailWidthMode = "full" | "compact" | "hidden";

export function sessionRailWidthMode(options: {
  rowWidth: number | null;
  panelOpen: boolean;
  panelWidth: number;
}): SessionRailWidthMode {
  const room = sessionRailRoom(options);
  if (room === null) return "full";
  if (room < SESSION_RAIL_ALONE_MIN_WIDTH) return "hidden";
  return room >= SESSION_RAIL_FULL_MIN_WIDTH ? "full" : "compact";
}

/**
 * 这一列此刻该处于哪种形态：面板开着且行宽够两个槽位 → `beside-panel`；面板关着
 * 且放得下列 → `alone`；放不下 → `none`（自动收起）。
 *
 * 行宽还没量到时返回 `alone`：首帧先画出来再收敛，比「先空一格再冒出来」稳
 * （与面板有效宽度「未量到就退回记忆宽度」同一个取舍）。
 */
export function sessionRailPlacement(options: {
  rowWidth: number | null;
  panelOpen: boolean;
  /** 面板此刻的实际宽度（ChatApp 的 `effectivePanelWidth`，面板关着时传 0）。 */
  panelWidth: number;
}): SessionRailPlacement {
  // 面板优先：它按用户拖出的宽度占位，列在剩下的宽度里再要自己的 640。
  const room = sessionRailRoom(options);
  if (room === null) return "alone";
  if (room < SESSION_RAIL_ALONE_MIN_WIDTH) return "none";
  return options.panelOpen ? "beside-panel" : "alone";
}

/**
 * 列此刻是否显示 = 用户偏好开着 **且** 放得下。
 *
 * 空间不够只影响「这一刻显示不显示」，**不改用户偏好**：面板关掉、窗口拉宽后
 * 自己回来，不需要用户再点一次开关（spec 场景 3/4 的分界就在这里——手动收起
 * 会改偏好，所以面板关闭后不会自己回来）。
 */
export function isSessionRailVisible(options: {
  enabled: boolean;
  rowWidth: number | null;
  panelOpen: boolean;
  panelWidth: number;
}): boolean {
  if (!options.enabled) return false;
  return (
    sessionRailWidthMode({
      rowWidth: options.rowWidth,
      panelOpen: options.panelOpen,
      panelWidth: options.panelWidth,
    }) !== "hidden"
  );
}

/**
 * 列里的一块内容。接入新能力的唯一姿势就是往 `SessionRail` 里加一个它：
 *
 * ```tsx
 * {hasChanges && <SessionRailSection id="changes">…</SessionRailSection>}
 * ```
 *
 * 条件不成立时那一位是 `false`，`Children.toArray` 会把它丢掉——所以「空块不占位」
 * 不用每块自己判断，只要条件包在元素外面（别让组件内部渲染成空盒子）。
 */
export function SessionRailSection({
  id,
  children,
}: {
  /** 锚点与测试用，只影响 `data-rail-section`，不显示给用户。 */
  id: string;
  children: ReactNode;
}) {
  return (
    <div className="session-rail-section" data-rail-section={id}>
      {children}
    </div>
  );
}

/**
 * 列里到底有没有内容。`ChatApp` 要在**渲染之前**就知道答案：没有内容时这一列不出现，
 * 那 280 就不该从面板宽度里扣掉（否则会出现「列是空的、面板却窄了 280」）。判据与
 * 组件自己用的是同一条 —— `Children.toArray` 会丢掉条件不成立的 `false`/`null`。
 */
export function hasSessionRailBlocks(children: ReactNode): boolean {
  return Children.toArray(children).length > 0;
}

export interface SessionRailProps {
  children?: ReactNode;
  /**
   * 图标条档（spec desktop-session-rail.md 场景 45/46）：由 `ChatApp` 按行宽算好
   * （`sessionRailWidthMode`）再下传。为什么不在列内部算：判据要的是「行宽 − 面板
   * 宽度」，而面板宽度是另一个元素拖出来的，CSS 容器查询看不到它；行宽本身
   * `ChatApp` 已经量过（`chatRowWidth`），这一层只负责把档位画出来，不再新增
   * 观测器。默认 `false`：单独渲染一根列（单测）时就是完整档，与改造前一致。
   */
  compact?: boolean;
}

/**
 * 列能注入给一张卡的三个动作。卡片（`SessionRailCard`）本身就用这三个 prop；接了包的
 * 卡（比如 `sessionRailCards/*` 那些 `<XxxCard id …>` wrapper）需要把它们原样转发给
 * 自己的根 `<SessionRailCard>`，否则「⋯」不会出现在那张卡上。
 */
type SessionRailCardActions = Pick<
  SessionRailCardSlots,
  "onHide" | "onMoveUp" | "onMoveDown"
>;

/**
 * 聊天区右侧的常驻信息列（spec desktop-session-rail.md）。
 *
 * 只在桌面端渲染：插件端与远控页的布局分支里根本没有这一列。列本身不滚动整页
 * ——高度撑满行高，内容超长时只有 body 自己滚。
 *
 * 列自己的开/关**不在这里**：入口是对话顶栏那颗 ⓘ toggle（spec 故事 3）。列里
 * 放按钮的话，列一收起来按钮就跟着消失 —— 那就只能单向隐藏、恢复得跑去设置页。
 *
 * 列里先按「隐藏」偏好滤一遍、再按「顺序」偏好排（spec 场景 19–22）。卡片「⋯」里的
 * 隐藏/上移/下移也在这里统一接上：接入方只管把卡画出来，不用自己管偏好，也不必给每
 * 张卡传回调（`SessionRailCard` 那三个 prop 就是留给这一层的）。`id` 是唯一的接入
 * 要求 —— 排序、隐藏、「⋯」都从元素上的 `id` 认卡。
 */
export function SessionRail({ children, compact = false }: SessionRailProps) {
  // 换位要认相邻卡，所以把此刻的 id 一并交给 hook（含被隐藏的卡：它们在顺序里的
  // 槽位要留着，否则恢复后掉到尾部）。
  const layout = useSessionRailLayout(collectSessionRailIds(children));
  const hiddenCount = countHiddenSessionRailChildren(children, layout.hidden);
  const blocks = sortSessionRailChildren(
    filterHiddenSessionRailChildren(children, layout.hidden),
    layout.order,
  );
  // 一块内容都没有（全被条件挡掉、或注册方还没给出数据）时，整列不显示，不留一条
  // 只有标题的空列（spec 场景 7/9）。全部被用户隐藏时不算「没有内容」—— 底部那行
  // 「已隐藏 N 张 · 恢复」是唯一的恢复入口，列消失等于这条路死掉。
  if (blocks.length === 0 && hiddenCount === 0) return null;
  // 图标条档没有「栏标题」与「已隐藏 N 张 · 恢复」的位置（61px 只装得下一列标识）。
  // 一张可画的卡都没有时整列不渲染：否则会留下一条 61px 的空条，比完整档那条
  // 「只有恢复入口的空列」更没意义（恢复入口在图标条里也画不出来）。
  if (compact && blocks.length === 0) return null;

  // 有 id 的每一位都能排、能藏，也就都能拿到这三个动作；卡里接不接由它自己决定。
  // 传进来的是「包的卡」（`<XxxCard id="environment">`）时，动作跟着元素走，由 wrapper
  // 转发给它自己的根 `SessionRailCard`。
  const blockIds = blocks.flatMap((block) => {
    const id = sessionRailChildId(block);
    return id === undefined ? [] : [id];
  });
  const rendered = blocks.map((block) => {
    const id = sessionRailChildId(block);
    if (id === undefined) return block;
    // 首尾两位各有一条换不动的动作，给不出回调的那一条由卡片自己置灰（spec 19）。
    const index = blockIds.indexOf(id);
    return React.cloneElement(
      block as React.ReactElement<SessionRailCardActions>,
      {
        onHide: () => layout.hide(id),
        onMoveUp: index > 0 ? () => layout.move(id, -1) : undefined,
        onMoveDown:
          index >= 0 && index < blockIds.length - 1
            ? () => layout.move(id, 1)
            : undefined,
      },
    );
  });

  return (
    // 卡片（`SessionRailCard`）从这一层读自己该画哪种形态：列知道档位，卡知道
    // 自己的标题与正文 —— 往列里加一张新卡时不用再到列这边登记第二份元数据。
    <SessionRailCardModeContext.Provider value={compact ? "compact" : "full"}>
      <aside
        className={`session-rail${compact ? " session-rail--compact" : ""}`}
        data-testid="session-rail"
        data-compact={compact ? "true" : undefined}
        style={{
          width: compact ? SESSION_RAIL_COMPACT_WIDTH : SESSION_RAIL_WIDTH,
        }}
      >
        {/* 栏标题只在完整档有位置：61px 里连「对话信息」四个字都放不下，留着也是
            一条被裁掉的空行。 */}
        {!compact && (
          <div className="session-rail-header">
            <span className="session-rail-title">对话信息</span>
          </div>
        )}
        <div className="session-rail-body" data-testid="session-rail-body">
          {rendered}
        </div>
        {!compact && hiddenCount > 0 && (
          <div
            className="session-rail-hidden-note"
            data-testid="session-rail-hidden-note"
          >
            <span>已隐藏 {hiddenCount} 张</span>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              className="session-rail-hidden-restore"
              onClick={layout.showAll}
            >
              恢复
            </button>
          </div>
        )}
      </aside>
    </SessionRailCardModeContext.Provider>
  );
}
