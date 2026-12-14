import React, { useState } from "react";
import "../styles/FindingsCard.css";
import { QueueChevronIcon } from "./HeaderIcons";
import {
  applyFindingsPrompt,
  findingBadge,
  findingLocation,
  parseInlineFindingText,
  rerunReviewCommand,
  splitFindingSummary,
  type ReportedFinding,
  type ReportedFindings,
} from "../utils/reportedFindings";

interface FindingsCardProps {
  findings: ReportedFindings;
  /** 点文件：打开右侧面板并定位到那一行。缺席 = 文件只作文字。 */
  onOpenFile?: (path: string, startLine?: number, endLine?: number) => void;
  /**
   * 卡头动作要发一条消息（与「撤销这一轮的改动」同一条链路：`handleSendMessage`）。
   * 缺席 = 两个动作都不渲染（宿主没有输入区可发）。
   */
  onSendMessage?: (text: string) => void;
}

/** 卡头那句结论：复报时给处理结果，首次报告给级别与条数。 */
function headline(findings: ReportedFindings): string {
  const { fixed, skipped, noChangeNeeded } = findings.outcomes;
  const parts: string[] = [];
  if (fixed > 0) parts.push(`${fixed} 处已修`);
  if (skipped > 0) parts.push(`${skipped} 处跳过`);
  if (noChangeNeeded > 0) parts.push(`${noChangeNeeded} 处无需改动`);
  if (parts.length > 0) return parts.join(" · ");
  if (findings.count === 0) return "没有发现问题";
  const scope = findings.level ? `${findings.level} · ` : "";
  return `${scope}${findings.count} 个发现`;
}

/**
 * 一条发现里的文本：反引号片段渲染成行内代码，其余原样（换行靠 CSS 的
 * `white-space: pre-wrap` 保住）。清单卡不做块级 markdown。
 */
const InlineFindingText: React.FC<{ text: string }> = ({ text }) => (
  <>
    {parseInlineFindingText(text).map((segment, index) =>
      segment.code ? (
        <code className="finding-inline-code" key={index}>
          {segment.text}
        </code>
      ) : (
        <React.Fragment key={index}>{segment.text}</React.Fragment>
      ),
    )}
  </>
);

/**
 * `/code-review` 的结构化清单卡（spec ui/findings-card.md）。
 *
 * 三层信息：卡头给结论与动作、文件小节给位置、每条一行给压扁标签；细节（完整
 * 陈述、失效场景、可点的 `file:line`）只在点开那一行之后出现 —— 一份 30 条的
 * 清单不展开时应当是一屏能扫完的目录，而不是 30 段正文。
 */
export const FindingsCard: React.FC<FindingsCardProps> = ({
  findings,
  onOpenFile,
  onSendMessage,
}) => {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const toggle = (key: string) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const openFinding = (finding: ReportedFinding) => {
    onOpenFile?.(finding.file, finding.line, finding.line);
  };
  const all = findings.groups.flatMap((group) => group.findings);
  // 已经带着处理结果复报过的清单不再给「应用修复」：那一轮修复已经跑过了，
  // 再点一次只会把同一批发现重新发一遍（CC 同理，只在 actionable 时给）。
  const alreadyApplied =
    findings.outcomes.fixed +
      findings.outcomes.skipped +
      findings.outcomes.noChangeNeeded >
    0;
  const canApply = !!onSendMessage && all.length > 0 && !alreadyApplied;
  const text = headline(findings);

  return (
    <div className="findings-card">
      <div className="findings-card-head">
        <span className="findings-card-title">代码审查</span>
        <span className="findings-card-summary" title={text}>
          {text}
        </span>
        <span className="findings-card-spacer" />
        <span className="findings-card-actions">
          {canApply && (
            <button
              type="button"
              className="findings-card-action"
              onClick={() => onSendMessage?.(applyFindingsPrompt(all))}
            >
              应用修复
            </button>
          )}
          {onSendMessage && (
            <button
              type="button"
              className="findings-card-action"
              onClick={() =>
                onSendMessage?.(rerunReviewCommand(findings.level))
              }
            >
              重新审查
            </button>
          )}
        </span>
      </div>
      {all.length === 0 ? (
        <div className="findings-card-empty">这次审查没有发现问题。</div>
      ) : (
        findings.groups.map((group, groupIndex) => (
          <div className="findings-group" key={group.file}>
            {onOpenFile ? (
              <button
                type="button"
                className="findings-group-file"
                title={group.file}
                onClick={() => onOpenFile(group.file)}
              >
                {group.file}
              </button>
            ) : (
              <div className="findings-group-file" title={group.file}>
                {group.file}
              </div>
            )}
            {group.findings.map((finding, findingIndex) => {
              const key = `${groupIndex}:${findingIndex}`;
              const isOpen = expanded.has(key);
              const badge = findingBadge(finding);
              const { problem, fix } = splitFindingSummary(finding.summary);
              return (
                <div className="finding-row" key={key}>
                  <button
                    type="button"
                    className="finding-row-head"
                    aria-expanded={isOpen}
                    onClick={() => toggle(key)}
                  >
                    {badge && (
                      <span
                        className={`finding-badge finding-badge-${badge.tone}`}
                      >
                        {badge.label}
                      </span>
                    )}
                    <span className="finding-row-label" title={finding.summary}>
                      <InlineFindingText text={finding.label} />
                    </span>
                    {/* 折叠图标与思考块 / 压缩块 / 聚焦卡同一颗（QueueChevronIcon，
                        16px 盒、展开 rotate(90deg) 朝下），不用文字三角。 */}
                    <QueueChevronIcon
                      className={`finding-row-chevron${isOpen ? " expanded" : ""}`}
                    />
                  </button>
                  {isOpen && (
                    <div className="finding-detail">
                      <div className="finding-detail-summary">
                        <InlineFindingText text={problem} />
                      </div>
                      {finding.failureScenario && (
                        <div className="finding-detail-scenario">
                          <InlineFindingText text={finding.failureScenario} />
                        </div>
                      )}
                      {fix && (
                        <div className="finding-detail-fix">
                          <InlineFindingText text={fix} />
                        </div>
                      )}
                      {onOpenFile ? (
                        <button
                          type="button"
                          className="finding-detail-location"
                          onClick={() => openFinding(finding)}
                        >
                          {findingLocation(finding)}
                        </button>
                      ) : (
                        <span className="finding-detail-location">
                          {findingLocation(finding)}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ))
      )}
    </div>
  );
};
