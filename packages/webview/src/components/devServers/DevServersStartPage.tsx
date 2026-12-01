import React from "react";
import type {
  DevServerBlockedReason,
  DevServerCandidate,
  DevServerEntry,
} from "../../types";
import "../../styles/DevServersStartPage.css";

/**
 * 预览面板空页里的「发现区」（spec desktop/desktop-dev-servers.md 场景 19-23）。
 *
 * 这一区只做**发现**：没有配置时把项目里认出来的开发服务器摆出来，用户点「用这个」
 * 才写配置；**已经有配置但都还没跑**时，直接把配置列出来（每行「名字 · 端口」+
 * 「运行」）—— 空页在这种情况下绝不能说「没认出开发服务器」，那是与事实相反的提示
 * （场景 19）。它不发起任何模型调用 —— 静态发现是纯本地读文件（场景 19），
 * 「让 AI 识别」只是把提示词追加到输入框（场景 23，由用户自己按发送）。
 *
 * 布局上它是**局部**区域：不铺全屏遮罩，识别中只是标题旁边多一行字（场景 19
 * 「发现过程不得阻塞预览面板的其他操作」）。
 */

/**
 * 框架标识 → 展示名。宿主的静态发现下发的是 id（next / vite / …，认不出是
 * "unknown"，见规格「静态发现规则」第 3 条）。这里只做大小写与品牌写法，没登记
 * 的原样显示 —— 多认出一个框架时不该需要动这个组件。
 */
const FRAMEWORK_LABELS: Record<string, string> = {
  next: "Next.js",
  vite: "Vite",
  nuxt: "Nuxt",
  astro: "Astro",
  svelte: "Svelte",
  angular: "Angular",
  remix: "Remix",
  gatsby: "Gatsby",
  unknown: "未知",
};

const frameworkLabel = (framework: string): string =>
  FRAMEWORK_LABELS[framework] ?? framework;

/**
 * 不可用原因码 → 人话（场景 22 要求「给出原因」，用户看到的不该是
 * runner-not-allowed 这种码）。表里五档与 DevServerBlockedReason 一一对应，
 * 少一档会 TS 报错，不会静默掉一句提示。
 */
const BLOCKED_REASON_LABEL: Record<DevServerBlockedReason, string> = {
  "runner-not-allowed": "包管理器不在 npm / pnpm / yarn 之内",
  "shell-metachar": "命令包含 shell 操作符",
  "port-out-of-range": "端口不在 1–65535",
  "cwd-outside-workdir": "工作目录在项目之外",
  "name-duplicate": "已存在同名服务",
};

/**
 * 将要执行的命令：runtimeExecutable + 参数逐项拼接（规格场景 20 的原文口径）。
 * 宿主不经 shell 直接 spawn，所以这里展示的也不是「一行能粘进终端跑」的东西，
 * 而是给用户核对「它到底会执行什么」。
 */
const commandText = (candidate: DevServerCandidate): string =>
  [candidate.runtimeExecutable, ...candidate.runtimeArgs].join(" ");

/**
 * 已配置条目的端口：运行中优先给**实际**端口（被避让过也指得对，与下拉同口径），
 * 没跑过就退回配置声明的那个。两个都没有时不给这一段 —— 宁可少一段，也不画
 * 「端口 undefined」。
 */
const configuredPortText = (entry: DevServerEntry): string | undefined => {
  const port =
    entry.status === "running"
      ? (entry.port ?? entry.configuredPort)
      : (entry.configuredPort ?? entry.port);
  return port === undefined ? undefined : `端口 ${port}`;
};

/** 正在起 / 已经在跑：这两种状态下再点「运行」就是第二个进程（场景 6）。 */
const canStart = (entry: DevServerEntry): boolean =>
  entry.status !== "starting" && entry.status !== "running";

export interface DevServersStartPageProps {
  candidates: DevServerCandidate[];
  /**
   * 当前会话工作根里已有的配置条目（场景 19 后半）。非空时这些行是本区的**主
   * 内容** —— 有配置却什么都不列、反过来说「没认出开发服务器」是与事实相反的提示。
   */
  servers: DevServerEntry[];
  /** 静态发现进行中（本地读文件，通常几十毫秒，但仍要给进行态）。 */
  loading: boolean;
  /** launch.json 里被跳过的坏条目数（可选灰字提示）。 */
  unavailableCount?: number;
  onUse: (candidate: DevServerCandidate) => void;
  /** 行尾「运行」：按名字交给宿主，由它 spawn（与下拉同一口径）。 */
  onStart: (name: string) => void;
  /** 行尾「打开」：运行中的条目按**实际端口**把预览指向它。 */
  onOpen: (port: number) => void;
  onAskAi: () => void;
}

export const DevServersStartPage: React.FC<DevServersStartPageProps> = ({
  candidates,
  servers,
  loading,
  unavailableCount = 0,
  onUse,
  onStart,
  onOpen,
  onAskAi,
}) => {
  const hasCandidates = candidates.length > 0;
  const hasConfigured = servers.length > 0;
  const hasList = hasCandidates || hasConfigured;

  return (
    <section
      className="dev-servers-start"
      aria-label="开发服务器"
      data-testid="dev-servers-start"
      data-loading={loading ? "true" : "false"}
    >
      <div className="dev-servers-start-head">
        <span className="dev-servers-start-title">开发服务器</span>
        {/* 进行态是一行字而不是遮罩：识别只读本地文件，几十毫秒就完；为这么短的
            时间把整块区域罩灰，用户连地址栏都点不了（场景 19）。 */}
        {loading && (
          <span
            className="dev-servers-start-loading"
            role="status"
            data-testid="dev-servers-start-loading"
          >
            正在识别项目里的开发服务器…
          </span>
        )}
        {/* 有配置的形态没有下面那块空态，所以「让 AI 识别」挪到标题行右侧
            —— 两种形态都要给这个入口（场景 19 末句 / 场景 23）。 */}
        {hasConfigured && (
          <button
            type="button"
            className="dev-servers-start-ask-ai dev-servers-start-ask-ai--head"
            data-testid="dev-servers-start-ask-ai"
            onClick={onAskAi}
          >
            让 AI 识别
          </button>
        )}
      </div>

      {/* 有配置但都还没跑（场景 19 后半）：直接把配置列出来，每行「名字 · 端口」
          + 行尾「运行」。这一档**不跑**静态发现（配置已经有了，再认一遍只是噪音），
          也绝不显示下面那句「没认出开发服务器」—— 那是与事实相反的提示。 */}
      {hasConfigured && (
        <div className="dev-servers-start-list">
          {servers.map((entry) => {
            const port = configuredPortText(entry);
            // 运行中且知道端口 ⇒ 行尾是「打开」（把预览指向实际端口）；否则是「运行」。
            // 正在起的条目「运行」置灰：再点一次就是第二个进程（场景 6）。
            const openedPort =
              entry.status === "running" ? entry.port : undefined;
            const startable = canStart(entry);
            return (
              <div
                key={entry.id}
                className="dev-servers-start-row"
                data-testid="dev-servers-start-configured-row"
                data-server-name={entry.name}
                data-status={entry.status}
                title={entry.status === "failed" ? entry.error : undefined}
              >
                <div className="dev-servers-start-row-main">
                  <div className="dev-servers-start-row-head">
                    <span className="dev-servers-start-row-name">
                      {entry.name}
                    </span>
                    {port !== undefined && (
                      <span
                        className="dev-servers-start-row-meta"
                        data-testid="dev-servers-start-configured-port"
                      >
                        {` · ${port}`}
                      </span>
                    )}
                  </div>
                  {/* 上次启动失败的原因留在这里：用户回到空页多半就是为了重试，
                      看不到为什么失败就只能再点一次盲试。 */}
                  {entry.status === "failed" && entry.error !== undefined && (
                    <div
                      className="dev-servers-start-row-blocked"
                      data-testid="dev-servers-start-configured-error"
                    >
                      {entry.error}
                    </div>
                  )}
                </div>
                {openedPort !== undefined ? (
                  <button
                    type="button"
                    className="dev-servers-start-open"
                    data-testid="dev-servers-start-open"
                    data-server-name={entry.name}
                    aria-label={`打开 ${entry.name}`}
                    onClick={() => onOpen(openedPort)}
                  >
                    打开
                  </button>
                ) : (
                  <button
                    type="button"
                    className="dev-servers-start-run"
                    data-testid="dev-servers-start-run"
                    data-server-name={entry.name}
                    aria-label={`运行 ${entry.name}`}
                    disabled={!startable}
                    onClick={() => onStart(entry.name)}
                  >
                    运行
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {hasCandidates && (
        <div className="dev-servers-start-list">
          {candidates.map((candidate) => {
            const blocked = candidate.blockedReason !== undefined;
            return (
              <div
                key={candidate.name}
                className="dev-servers-start-row"
                data-testid="dev-servers-start-row"
                data-candidate-name={candidate.name}
                data-blocked={blocked ? "true" : "false"}
                data-blocked-reason={candidate.blockedReason}
              >
                <div className="dev-servers-start-row-main">
                  {/* 「名字 · 框架 · 端口」三段，中间的分隔点带着空格一起写在
                      后两段里 —— 这样 textContent 读出来就是一句
                      「web · Vite · 端口 5173」，屏幕阅读器与断言都不用再拼。 */}
                  <div className="dev-servers-start-row-head">
                    <span className="dev-servers-start-row-name">
                      {candidate.name}
                    </span>
                    <span
                      className="dev-servers-start-row-meta"
                      data-testid="dev-servers-start-framework"
                    >
                      {` · ${frameworkLabel(candidate.framework)}`}
                    </span>
                    <span
                      className="dev-servers-start-row-meta"
                      data-testid="dev-servers-start-port"
                    >
                      {` · 端口 ${candidate.port}`}
                    </span>
                  </div>
                  <div
                    className="dev-servers-start-row-command"
                    title={commandText(candidate)}
                    data-testid="dev-servers-start-command"
                  >
                    {commandText(candidate)}
                  </div>
                  {blocked && candidate.blockedReason !== undefined && (
                    <div
                      className="dev-servers-start-row-blocked"
                      data-testid="dev-servers-start-blocked"
                    >
                      {BLOCKED_REASON_LABEL[candidate.blockedReason]}
                    </div>
                  )}
                </div>
                {/* 不可用的候选**不给**「用这个」（场景 22）：按钮在，用户就会点，
                    点了又只能报错。用不了的东西不该有入口。 */}
                {!blocked && (
                  <button
                    type="button"
                    className="dev-servers-start-use"
                    data-testid="dev-servers-start-use"
                    data-candidate-name={candidate.name}
                    aria-label={`使用 ${candidate.name}`}
                    onClick={() => onUse(candidate)}
                  >
                    用这个
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* 既没有配置、也没有候选（且不在识别中）：这才是「让 AI 识别」的出场时机
          （场景 23）。有东西可列时不重复给 —— 用户手上已经有能点的东西了。 */}
      {!loading && !hasList && (
        <div
          className="dev-servers-start-empty"
          data-testid="dev-servers-start-empty"
        >
          <span className="dev-servers-start-empty-text">
            这个项目里没认出开发服务器
          </span>
          <button
            type="button"
            className="dev-servers-start-ask-ai"
            data-testid="dev-servers-start-ask-ai"
            onClick={onAskAi}
          >
            让 AI 识别
          </button>
        </div>
      )}

      {/* 坏条目计数（信息栏那张卡底部同一条灰字，场景 4 的口径）：只报数、不列
          原因 —— 坏条目连名字都可能没有，列不出可操作的东西。 */}
      {unavailableCount > 0 && (
        <div
          className="dev-servers-start-unavailable"
          data-testid="dev-servers-start-unavailable"
        >
          {unavailableCount} 条配置不可用
        </div>
      )}
    </section>
  );
};

export default DevServersStartPage;
