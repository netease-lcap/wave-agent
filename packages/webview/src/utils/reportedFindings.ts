import type { ToolBlock } from "wave-agent-sdk/types";

/** `/code-review` 的五档努力级别（与 SDK 的 `REVIEW_LEVELS` 同值）。 */
const REVIEW_LEVELS: readonly string[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/**
 * 一条发现，已按界面需要拍平。
 */
export interface ReportedFinding {
  /** 仓库相对路径，原样交回 `onOpenFile`（调用方按会话目录补绝对）。 */
  file: string;
  /** 1 起算的行号；锚不到具体行时不带。 */
  line?: number;
  /** 缺陷陈述（展开后的第一行）。 */
  summary: string;
  /** 紧凑 UI 的压扁标签：有 `short_summary` 就用它，否则从 `summary` 派生。 */
  label: string;
  /** 具体的输入/状态 → 错误输出；空字符串与 `-` 都没意义，这里已经丢掉了。 */
  failureScenario?: string;
  category?: string;
  severity?: "important" | "pre_existing" | "nit";
  verdict?: "CONFIRMED" | "PLAUSIBLE";
  outcome?: "fixed" | "skipped" | "no_change_needed";
}

/** 一次审查的整份清单，已按文件分好组。 */
export interface ReportedFindings {
  level?: string;
  groups: { file: string; findings: ReportedFinding[] }[];
  /** 清单条数（按实际能渲染的条目数，不是 `data.count`：后者可能被写坏）。 */
  count: number;
  /** `--fix` 之后复报时的三种处理结果计数。 */
  outcomes: { fixed: number; skipped: number; noChangeNeeded: number };
  /**
   * `data` 里真的带了一份清单数组。`false` 时「空的」与「根本没拿到」是同一份
   * 空清单，但界面上含义相反（后者要退回工具行，不能让老转录装成「没有发现问题」）。
   */
  structured: boolean;
}

const SEVERITIES: readonly string[] = ["important", "pre_existing", "nit"];
const VERDICTS: readonly string[] = ["CONFIRMED", "PLAUSIBLE"];
const OUTCOMES: readonly string[] = ["fixed", "skipped", "no_change_needed"];

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

const asText = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

const asEnum = <T extends string>(
  value: unknown,
  allowed: readonly string[],
): T | undefined =>
  typeof value === "string" && allowed.includes(value)
    ? (value as T)
    : undefined;

/** 去掉尾部的句读与换行（CC 的 `B1`）。 */
function trimTrailing(text: string, chars: string): string {
  let end = text.length;
  while (end > 0 && chars.includes(text[end - 1] ?? "")) end--;
  return text.slice(0, end);
}

/**
 * 一行能放下的压扁标签：`short_summary` 优先，否则拿 `summary` 的首句截到 72
 * 字（CC 的 `qMe`：按词回退、去掉尾标点再加省略号，避免把单词切一半）。
 */
export function squashFindingLabel(finding: {
  summary: string;
  shortSummary?: string;
}): string {
  if (finding.shortSummary) return finding.shortSummary;
  const sentence = trimTrailing(finding.summary.trim(), ".!?\n\r。！？；");
  if (sentence.length <= 72) return sentence;
  const head = sentence.slice(0, 72);
  const space = head.lastIndexOf(" ");
  const cut = space > 0 ? head.slice(0, space) : head;
  return trimTrailing(cut, "\n\r.,;:!?。，；：！？") + "…";
}

/** 一段文本里的行内片段：`code` 为反引号包住的片段，已去掉反引号。 */
export interface InlineFindingSegment {
  text: string;
  code: boolean;
}

/** 一对反引号包住、且不跨行的片段。 */
const CODE_SPAN = /`[^`\n]+`/g;

/** `Fix:` 前面能算句末的标点：英文那套 + 中文全角（模型写中文摘要用 。！？）。 */
const SENTENCE_END = ".!?)。！？）";

/**
 * 把模型写的一段文本切成「行内代码 / 原文」。
 *
 * 只认反引号，不解析块级 markdown：展开区是一条发现的散文，摊成段落、列表或
 * 标题会把「一屏能扫完的目录」重新撑开。文本里连续出现两个反引号时整段原样
 * 输出，让作者能关掉着色（与 CC 桌面端清单卡同一口径）。
 */
export function parseInlineFindingText(text: string): InlineFindingSegment[] {
  if (text.includes("``")) return [{ text, code: false }];
  const segments: InlineFindingSegment[] = [];
  let end = 0;
  for (const match of text.matchAll(CODE_SPAN)) {
    const start = match.index ?? 0;
    if (start > end)
      segments.push({ text: text.slice(end, start), code: false });
    segments.push({ text: match[0].slice(1, -1), code: true });
    end = start + match[0].length;
  }
  if (end < text.length) segments.push({ text: text.slice(end), code: false });
  return segments;
}

/**
 * `summary` 里能当作分段点的那处 `Fix:`：前面必须是句末标点加空格、或紧跟
 * 在换行之后，且不能落在反引号片段内部（`Fix: ` 可能是代码里的字符串）。
 */
function fixMarkerIndex(text: string): number | undefined {
  const spans = Array.from(text.matchAll(CODE_SPAN), (match) => {
    const start = match.index ?? 0;
    return { start, end: start + match[0].length };
  });
  for (const match of text.matchAll(/Fix:\s/g)) {
    const index = match.index ?? 0;
    if (index < 2) continue;
    const after = text[index - 1];
    const before = text[index - 2] ?? "";
    // 中文摘要用全角句读，所以除了 CC 用的 .!?) 还认 。！？）
    const atBoundary =
      (after === " " && SENTENCE_END.includes(before)) ||
      (after === "\n" && !/\s/.test(before));
    if (!atBoundary) continue;
    if (spans.some((span) => span.start < index && index < span.end)) continue;
    return index;
  }
  return undefined;
}

/**
 * 把 `summary` 拆成「问题」与「修复」两段（`Fix:` 归在修复段），两段在界面上
 * 分别着色。没有 `Fix:` 时就只有问题段 —— 模型不一定按「问题… Fix: 改法」写。
 */
export function splitFindingSummary(summary: string): {
  problem: string;
  fix?: string;
} {
  // 连着两个反引号是「整段原样显示」的开关，此时连分段也不做。
  const index = summary.includes("``") ? undefined : fixMarkerIndex(summary);
  if (index === undefined) return { problem: summary };
  const fix = summary.slice(index).trim();
  return {
    problem: summary.slice(0, index).trim(),
    fix: fix === "" ? undefined : fix,
  };
}

function readFinding(entry: unknown): ReportedFinding | undefined {
  const item = asRecord(entry);
  const file = asText(item.file);
  const summary = asText(item.summary);
  const shortSummary = asText(item.short_summary) || undefined;
  if (!file) return undefined;
  if (!summary && !shortSummary) return undefined;
  const line =
    typeof item.line === "number" && Number.isFinite(item.line)
      ? item.line
      : undefined;
  const failureScenario = asText(item.failure_scenario);
  const category = asText(item.category) || undefined;
  return {
    file,
    line,
    summary: summary || shortSummary || "",
    label: squashFindingLabel({ summary, shortSummary }),
    failureScenario:
      failureScenario === "" || failureScenario === "-"
        ? undefined
        : failureScenario,
    category,
    severity: asEnum(item.severity, SEVERITIES),
    verdict: asEnum(item.verdict, VERDICTS),
    outcome: asEnum(item.outcome, OUTCOMES),
  };
}

/**
 * 按文件分组，组与组内的顺序都按清单原本的顺序（CC 的 `KMe`：首次出现即定位）。
 */
function groupByFile(
  findings: readonly ReportedFinding[],
): { file: string; findings: ReportedFinding[] }[] {
  const groups = new Map<string, ReportedFinding[]>();
  for (const finding of findings) {
    const bucket = groups.get(finding.file);
    if (bucket) bucket.push(finding);
    else groups.set(finding.file, [finding]);
  }
  return Array.from(groups, ([file, items]) => ({ file, findings: items }));
}

/**
 * 读 `ReportFindings` 结果里的结构化清单（spec ui/findings-card.md）。
 *
 * 每个字段都重新防御一遍：老版本 SDK、手改过的转录、工具改形状，最坏也要退成
 * 「能渲染多少渲染多少」，而不是把整条消息渲染成错误。
 */
export function readReportedFindings(toolBlock: ToolBlock): ReportedFindings {
  const data = asRecord(toolBlock.data);
  const raw = data.findings;
  const findings = Array.isArray(raw)
    ? raw
        .map(readFinding)
        .filter((finding): finding is ReportedFinding => !!finding)
    : [];
  const outcomes = { fixed: 0, skipped: 0, noChangeNeeded: 0 };
  for (const finding of findings) {
    if (finding.outcome === "fixed") outcomes.fixed++;
    else if (finding.outcome === "skipped") outcomes.skipped++;
    else if (finding.outcome === "no_change_needed") outcomes.noChangeNeeded++;
  }
  return {
    level: asEnum(data.level, REVIEW_LEVELS),
    groups: groupByFile(findings),
    count: findings.length,
    outcomes,
    structured: Array.isArray(raw),
  };
}

/** 这一行的状态徽章：处理结果 > 核实结论 > 严重程度 > 类别，都没有就不画。 */
export function findingBadge(finding: ReportedFinding):
  | {
      label: string;
      tone: "success" | "danger" | "warning" | "muted";
    }
  | undefined {
  switch (finding.outcome) {
    case "fixed":
      return { label: "已修", tone: "success" };
    case "skipped":
      return { label: "跳过", tone: "muted" };
    case "no_change_needed":
      return { label: "无需改动", tone: "muted" };
  }
  switch (finding.verdict) {
    case "CONFIRMED":
      return { label: "已确认", tone: "danger" };
    case "PLAUSIBLE":
      return { label: "待确认", tone: "warning" };
  }
  switch (finding.severity) {
    case "important":
      return { label: "重要", tone: "danger" };
    case "pre_existing":
      return { label: "既有问题", tone: "warning" };
    case "nit":
      return { label: "小问题", tone: "muted" };
  }
  return finding.category
    ? { label: finding.category, tone: "muted" }
    : undefined;
}

/** `path:line`（没有行号就只有路径）。 */
export function findingLocation(finding: ReportedFinding): string {
  return finding.line === undefined
    ? finding.file
    : finding.file + ":" + finding.line;
}

/**
 * 点「应用修复」时发给模型的那条消息（不新增宿主能力：把清单序列化成一条普通
 * 消息，让模型自己改）。
 */
export function applyFindingsPrompt(
  findings: readonly ReportedFinding[],
): string {
  const lines = findings.map((finding) => {
    const detail = finding.failureScenario
      ? "：" + finding.failureScenario
      : "";
    return (
      "- " +
      "`" +
      findingLocation(finding) +
      "`" +
      " — " +
      finding.summary +
      detail
    );
  });
  return [
    "修复这次代码审查报出的以下 " +
      findings.length +
      " 条发现，每条改完说明是否已修：",
    ...lines,
  ].join("\n");
}

/** 点「重新审查」发的命令：沿用本次审查的级别。 */
export function rerunReviewCommand(level?: string): string {
  return level ? "/code-review " + level : "/code-review";
}
