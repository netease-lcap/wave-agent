import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  act,
  pinScrollBoxHeight,
} from "./test-utils";
import { BtwPanel } from "../../src/components/BtwPanel";
import type { BtwTurn } from "../../src/utils/sessionUiStore";

/**
 * 面板**完全不动滚动位置**：视口归用户。判据读真实几何（scrollTop / scrollHeight
 * / clientHeight 与元素相对位置），所以列表被钉成真的 400px 滚动视口、答案用真的
 * 溢出正文撑开，滚动位置由浏览器自己夹紧。
 *
 * 覆盖 spec「Webview 端继续提问」场景 6：一轮问答从头到尾视口都不动，答案落地后
 * 用户还停在问题（用户消息）那一屏，长答案自己往下读。两种抢视口的写法都是回归点：
 * 「跟到底」把用户甩到答案末尾，「对齐答案开头」也会把正在看的那条问题顶出视口。
 */

const VIEWPORT = 400;
/** 内容要比视口高出这么多，才谈得上「滚没滚」。 */
const MIN_OVERFLOW = 600;
const ANSWER_LINES = 40;
/** 面板自己的上内边距（与 BtwPanel.css 的 `.btw-panel-turns` 一致）。 */
const PADDING_TOP = 8;

const tallAnswer = (lines = ANSWER_LINES) =>
  Array.from(
    { length: lines },
    (_, i) => `第 ${i + 1} 行：一段用来撑出真实溢出的答案正文。`,
  ).join("\n\n");

const turn = (requestId: string, over: Partial<BtwTurn> = {}): BtwTurn => ({
  requestId,
  question: `问题 ${requestId}`,
  answer: tallAnswer(),
  loading: false,
  contentStarted: true,
  failed: false,
  ...over,
});

const loadingTurn = (requestId: string): BtwTurn =>
  turn(requestId, { loading: true, contentStarted: false, answer: "" });

const noop = () => {};

let restoreLayout: () => void;
let restorePadding: () => void;

beforeEach(() => {
  // 列表高度来自面板外面的对话流外壳，单测里没有那一层：钉一个真的 400px 视口。
  restoreLayout = pinScrollBoxHeight(".btw-panel-turns", VIEWPORT);
  // 单测不加载 CSS 文件，把面板的上内边距补进来
  const style = document.createElement("style");
  style.textContent = `.btw-panel-turns { padding-top: ${PADDING_TOP}px; }`;
  document.head.appendChild(style);
  restorePadding = () => style.remove();
});

afterEach(() => {
  restoreLayout();
  restorePadding();
});

function panel(turns: BtwTurn[]) {
  return (
    <BtwPanel
      turns={turns}
      draft=""
      onDraftChange={noop}
      onSubmit={noop}
      onClose={noop}
    />
  );
}

const list = () => screen.getByTestId("btw-turns");

const lastAnswer = () => {
  const answers = screen.getAllByTestId("btw-panel-answer");
  return answers[answers.length - 1];
};

/** 第 n 条问题（用户消息）的顶部与列表顶部之间的距离（真实 px）。 */
function questionOffset(index = 0) {
  const el = list();
  const questions = screen.getAllByTestId("btw-turn-question");
  return (
    questions[index].getBoundingClientRect().top -
    el.getBoundingClientRect().top
  );
}

/** 最后一条答案的顶部与列表顶部之间的距离（真实 px）。 */
function answerOffset() {
  const el = list();
  return (
    lastAnswer().getBoundingClientRect().top - el.getBoundingClientRect().top
  );
}

/** 内容真的超出视口（否则「没滚」是个空断言）。 */
function expectOverflowing() {
  const el = list();
  expect(el.scrollHeight - el.clientHeight).toBeGreaterThan(MIN_OVERFLOW);
}

/** 问题（用户消息）还在面板可见区域内——用户还停在那一屏。 */
function expectQuestionInSight(index = 0) {
  const offset = questionOffset(index);
  expect(offset).toBeGreaterThanOrEqual(0);
  expect(offset).toBeLessThan(VIEWPORT);
}

describe("/btw 面板只在「新问题出现」时动视口", () => {
  it("答案落地时视口原地不动，用户还停在问题那一屏", () => {
    const { rerender } = render(panel([loadingTurn("r1")]));
    const el = list();
    expect(el.scrollTop).toBe(0);
    // 加载期只有单行「正在回答 + 流式尾部」，撑不满视口
    expect(el.scrollHeight - el.clientHeight).toBeLessThanOrEqual(1);

    rerender(panel([turn("r1")]));

    // 回归点一：这一条以前贴底，用户得自己往上翻到答案第一句
    expect(el.scrollTop).toBe(0);
    // 回归点二：改成「对齐答案开头」后，问题会被顶出视口，只剩答案
    expectQuestionInSight();
    expect(Math.abs(questionOffset() - PADDING_TOP)).toBeLessThanOrEqual(2);
    // 答案确实在问题下方、并且真的超出视口（得自己往下读）
    expectOverflowing();
    expect(answerOffset()).toBeLessThan(VIEWPORT);
  });

  it("首问：问题出现时顶到面板顶部（内容撑不满视口，等于没动）", () => {
    const { rerender } = render(panel([]));
    rerender(panel([loadingTurn("r1")]));

    expect(list().scrollTop).toBe(0);
    expect(Math.abs(questionOffset() - PADDING_TOP)).toBeLessThanOrEqual(2);
  });

  it("追问：视口被带到新问题上，答案落地后不再动", () => {
    const { rerender } = render(panel([turn("r1")]));
    const el = list();
    // 用户正读到第 1 轮答案中间
    act(() => {
      el.scrollTop = 300;
      fireEvent.scroll(el);
    });

    // 按 Enter 提交追问：视口被带到新问题上，用户看得见自己刚问的那句。
    // 它下面只有一行「正在回答」，所以滚不过去、被浏览器夹在视口底部——这是夹紧，
    // 不是没滚（断言只要求「进了可见区域」）。
    rerender(panel([turn("r1"), loadingTurn("r2")]));
    expect(el.scrollTop).toBeGreaterThan(300);
    expect(screen.getByTestId("btw-panel-loading")).toBeInTheDocument();
    expectQuestionInSight(1);
    const atSubmit = el.scrollTop;

    // 答案落地：一下都不动，新问题还在眼前，答案从它下面展开
    rerender(panel([turn("r1"), turn("r2")]));
    expect(el.scrollTop).toBe(atSubmit);
    expectQuestionInSight(1);
    expectOverflowing();
    expect(screen.getByTestId("btw-panel-question")).toHaveTextContent(
      "问题 r2",
    );
  });

  it("用户自己往下读时，答案落地不把视口抢走", () => {
    const { rerender } = render(panel([turn("r1"), loadingTurn("r2")]));
    const el = list();
    act(() => {
      el.scrollTop = 300;
      // 真浏览器对程序滚动也会补 scroll 事件，这里补上同一份信号
      fireEvent.scroll(el);
    });

    rerender(panel([turn("r1"), turn("r2")]));

    expect(el.scrollTop).toBe(300);
  });

  it("切回会话重新挂载也不跳到答案末尾", () => {
    render(panel([turn("r1")]));

    expect(list().scrollTop).toBe(0);
    expectQuestionInSight();
    expectOverflowing();
  });
});
