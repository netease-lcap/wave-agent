import React from "react";
import type { ContextBreakdown } from "wave-agent-sdk/types";
import { SessionRailCard, type SessionRailCardSlots } from "../SessionRailCard";
import { ContextUsage } from "../ContextUsage";
import {
  CONTEXT_COMPACT_VISIBLE_PERCENT,
  describeContextUsage,
} from "../../utils/contextUsage";
import "../../styles/sessionRailCards/context.css";

/**
 * 对话信息栏「上下文」卡（spec desktop-session-rail.md「列里的一张卡」与「上下文
 * 卡里直接看构成、就地压缩」场景 77–82、90–92）。
 *
 * 这张卡只负责**壳**：标题行、折叠开关、隐藏 / 上移 / 下移，以及「用量还不知道」
 * 那一档（卡留着、正文换一行灰字）。正文是 `ContextUsage` 的
 * `presentation="inline"` —— 与输入框底栏那枚环是**同一个组件**的另一种摆放（照
 * CC 桌面端的 `presentation: "ring" | "inline"`），百分比取整、tokens 写法、75/90
 * 分档都读 `utils/contextUsage` 的同一份视图。卡头数字行那两段也从同一处取词，所以
 * 卡头与正文永远说同一个数。
 *
 * 卡头是**两行**（spec 场景 7）：第一行只有标题、折叠开关与右端的「⋯」；第二行左端
 * 写百分比（`42% 已用`）、右端写 `12.3k / 200k`，两端对齐。这条数字行是只读信息、
 * 不属于折叠开关的热区，**只在展开态渲染**：折叠后它跟正文一起收掉。
 * 折叠态的读数走卡头第一行右端那截摘要（`summary`）：只写百分比，不写 tokens ——
 * 对齐 CC 桌面端 rail 的 rollup（18.57950.2.0 的 `ion-dist.asar`：折叠后才显形，
 * 读的是正文那枚 `[data-rail-context-pct]`，有数就只画百分比）。
 * 卡头**不**另配迷你用量指示器 —— 同一个百分比正文那条已经画了；tokens 也只在这条
 * 数字行出现一处，正文不再重复一行「已用 / 窗口」。
 * 构成明细只到「分类一行」—— 逐条清单在 `/context` 浮层，280 宽里摊开清单会把这张
 * 卡变成一张吃满整列的清单卡（见规格「非目标」）。分类的名字与颜色都取自
 * `utils/contextCategories`，与浮层同一套。
 *
 * 卡头只留折叠开关（spec 场景 84）：卡头**只有一颗箭头**，就是标题旁那颗折叠开关 ——
 * 不再挂「打开面板」那颗箭头。上下文卡也不是一个右侧面板的入口：那颗箭头按下去打开
 * 的是输入框上方的「上下文窗口」浮层，与折叠箭头同族并排、落点却不同，用户照着折叠
 * 去点就被一个浮层挡住（2026-12-01 现场反馈）。卡里也不另放「完整明细」：逐条清单从
 * 用量环 / `/context` 进 —— CC 桌面端的 rail 卡底也只有「压缩对话」，没有第二个通往
 * 明细的箭头（同日裁定「CC 没有我们也不要有」）。
 *
 * 卡片自己不取数，只画调用方给的数：用量来自宿主推送的那一份（百分比、条、tokens
 * 同一来源），构成报告由调用方另取（缺了就退回单色条，见场景 79）。卡里**没有**
 * 「离自动压缩还有 N」这一行（场景 14）：CC 的 rail 卡里也没有它，那句话属于输入框
 * 区域的提示；「离压缩还有多远」要看绝对 token 数时走 `/context` 浮层。
 *
 * 用量还不知道时（宿主一次都没推过，或推来的就是 0 —— 压缩刚收尾就是这一档），
 * 卡片**不消失**，只把正文换成一行灰字（spec 场景 46/88）：卡头不写百分比（第二行
 * 那条数字行整行不渲染，右端的 tokens 一起走），不画条、不画图例，也不挂「压缩对话」。落成「卡消失几秒再回来」时，列里
 * 下面那几张卡会跟着上下跳一次（2026-12-02 现场反馈）；而 0 照数字画又是一张
 * 「0% 已用」的假卡 —— 两头都不对，只有换文案这一条路。空会话看不到这张卡是因为
 * 整列在新对话页不出现（场景 55），不是这张卡自己躲起来。
 *
 * 卡里**不**出现「最后更新 {time}／本轮结束后自动刷新」这类尾行（场景 87）：百分比
 * 是实时推的（每完成一次模型请求就一份），构成报告才是这一轮结束或发下一条消息时
 * 取一次，两种节奏写在同一行里就成了自相矛盾的话。
 *
 * 卡底那颗「压缩对话」是**条件出现**的（场景 25）：用量不到半个窗口时整行不渲染
 * （`CONTEXT_COMPACT_VISIBLE_PERCENT`）——它回答的是「快满了、要不要就地腾一下」，
 * 离窗口还有大半时只是一颗常驻而没事可做的按钮。这一轮还在回复 / 压缩时按钮留在
 * 屏上但置灰（场景 6），判据与「用量还不知道」那行文案用的是同一个 idle 状态。
 */
export interface ContextCardProps extends SessionRailCardSlots {
  usedPercent?: number; // 0–100
  usedTokens?: number;
  windowTokens?: number;
  /** 宿主算好的构成报告；缺省 = 只画单色用量条（tokens 仍在卡头数字行，场景 79）。 */
  breakdown?: ContextBreakdown;
  /**
   * 这一轮还在进行（生成 / 压缩中）：用量未知时那行灰字改说「下一次响应后显示新的
   * 用量。」，空闲时说「发送一条消息后显示用量。」—— 百分比是实时推的，压缩收尾后
   * 缺的只是「下一次请求的用量」，不是要等这一轮结束（场景 46）。
   */
  turnRunning?: boolean;
  /** 「压缩对话」：与敲 `/compact`（不带附加指令）发的是同一条请求（场景 80）。 */
  onCompact?: () => void;
}

export const ContextCard: React.FC<ContextCardProps> = ({
  id = "context",
  usedPercent,
  usedTokens,
  windowTokens,
  breakdown,
  turnRunning,
  onCompact,
  onHide,
  onMoveUp,
  onMoveDown,
}) => {
  // 用量还不知道：0 / NaN 与缺省同义（都还没有一个能画的数），不能照数字画，但也
  // **不**把整卡撤掉 —— 只把正文换成一行灰字（场景 46/88）。这一档不写卡头摘要、
  // 不挂「压缩对话」：还没有一个数能说明为什么要压缩，而压缩往往刚刚发生过。
  const view = describeContextUsage({
    percent: usedPercent,
    tokens: usedTokens,
    window: windowTokens,
  });
  if (!view) {
    return (
      <SessionRailCard
        id={id}
        onHide={onHide}
        onMoveUp={onMoveUp}
        onMoveDown={onMoveDown}
        title="上下文"
      >
        <div
          className="session-rail-context-hint"
          data-testid="session-rail-context-hint"
        >
          {turnRunning
            ? "下一次响应后显示新的用量。"
            : "发送一条消息后显示用量。"}
        </div>
      </SessionRailCard>
    );
  }
  return (
    <SessionRailCard
      id={id}
      onHide={onHide}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
      title="上下文"
      // 折叠态读数（spec 场景 6 的整列口径）：卡收起后正文与第二行数字都收掉，右上角
      // 那截摘要就是这张卡唯一还看得见的数。只写百分比 —— tokens（`12.3k / 200k`）
      // 只在展开态的第二行出现，280 宽里两截挤在一起也读不下去。
      summary={
        <span className={`session-rail-context-summary is-${view.level}`}>
          {view.summaryLabel}
        </span>
      }
      // 卡头第二行（spec 场景 7）：左百分比、右「已用 / 窗口」，两段同一行两端对齐。
      // 整行只在展开态渲染（`detail` 跟正文一起收），所以 tokens 只在这里出现一处、
      // 正文不再重复一行 tokens。文字色按 75/90 分档（与环上那颗数字同一套阈值）。
      detail={
        <>
          <span className={`session-rail-context-summary is-${view.level}`}>
            {view.summaryLabel}
          </span>
          {view.tokensLabel !== null && (
            <span
              className="session-rail-context-tokens"
              data-testid="session-rail-context-tokens"
            >
              {view.tokensLabel}
            </span>
          )}
        </>
      }
    >
      <ContextUsage
        presentation="inline"
        percent={usedPercent}
        tokens={usedTokens}
        window={windowTokens}
        breakdown={breakdown}
        // 用量不到半个窗口就不给这颗按钮，连卡底那一行都不出现（场景 25）。
        onCompact={
          view.percent >= CONTEXT_COMPACT_VISIBLE_PERCENT
            ? onCompact
            : undefined
        }
        // 这一轮还在回复 / 压缩：按钮留着但点不动，悬停说原因（场景 6）。
        compactDisabledReason={turnRunning ? "这一轮结束后可用" : undefined}
      />
    </SessionRailCard>
  );
};
