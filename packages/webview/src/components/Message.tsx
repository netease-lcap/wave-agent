import React, { useState } from "react";
import { ContextTag } from "./ContextTag";
import { IdeContextPreview } from "./IdeContextPreview";
import { ideContextProviderInfo } from "../utils/ideContext";
import {
  parseMentions,
  toAbsoluteFilePath,
  toRelativePath,
} from "../utils/messageUtils";
import { isLocalhostUrl } from "../utils/isLocalhostUrl";
import {
  linkifyPlainText,
  stripTrailingUrlPunct,
} from "../utils/linkifyPlainText";
import { linkifyAnsiText } from "../utils/ansiText";
import {
  decodeHtmlEntities,
  detectFilePathToken,
  escapeHtml,
  fileLinkHtml,
  imagePathLinkHtml,
  isMarkdownPath,
  isPageLoadableImageSrc,
  linkifyFilePathText,
  MARKDOWN_IMAGE_LINK_CLASS,
  resolveFilePathMatch,
  stripFilePathLinks,
  windowsPathInlineExtension,
  type FilePathLinkMode,
} from "../utils/filePathLinks";
import { attachBrokenImageFallback } from "../utils/brokenImageFallback";
import {
  readDeliveredFiles,
  type DeliveredFile,
} from "../utils/deliveredFiles";
import { readReportedFindings } from "../utils/reportedFindings";
import { highlightCode } from "../utils/highlight";
import { copyTextToClipboard } from "../utils/clipboard";
import { COPY_PATH_ICON_PATHS } from "./FilePaneToolbarIcons";
import { marked } from "marked";

// ... (existing imports)
import DOMPurify from "dompurify";
import {
  BASH_TOOL_NAME,
  REPL_TOOL_NAME,
  SHELL_TOOL_NAMES,
  AGENT_TOOL_NAME,
  LSP_TOOL_NAME,
  WRITE_TOOL_NAME,
  EDIT_TOOL_NAME,
  READ_TOOL_NAME,
  ARTIFACT_TOOL_NAME,
  ASK_USER_QUESTION_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  SEND_USER_FILE_TOOL_NAME,
  REPORT_FINDINGS_TOOL_NAME,
  isImageFileExtension,
  isShellToolName,
} from "wave-agent-sdk/constants";
import type {
  Message as MessageType,
  MessageProps,
  ToolBlock,
  ImageBlock,
  ReasoningBlock,
  CompactBlock,
  MessageBlock,
} from "../types";
import { DiffViewer } from "./DiffViewer";
import { FindingsCard } from "./FindingsCard";
import { MermaidRenderer } from "./MermaidRenderer";
import { ReasoningBlockView } from "./ReasoningBlockView";
import { CompactBlockView } from "./CompactBlockView";
import { WriteToolPreview } from "./WriteToolPreview";
import { ArtifactCard } from "./ArtifactCard";
import { FileToolHeader } from "./FileToolHeader";
import { MessageActionButton } from "./MessageActionButton";
import {
  JumpToBackgroundIcon,
  QueueChevronIcon,
  RewindIcon,
} from "./HeaderIcons";
import { getStageColor, getToolStatusColor } from "../utils/statusColors";
import { timelineBlockBounds } from "../utils/timelineBlocks";
import { FileTypeIcon } from "./FileTypeIcon";
import { isDesktopHost, isRemotePageHost } from "../utils/platform";
import { requestImagePreview } from "../utils/imagePreviewRequest";
import {
  requestTextPreview,
  type TextPreviewPayload,
} from "../utils/textPreviewRequest";
import "../styles/Message.css";
import "../styles/liveSweep.css";
// 语法高亮调色板与文件面板共用一份（见该文件的说明）。
import "../styles/code-highlight.css";
import "../styles/plugin-typography.css";

// Configure marked for VS Code webview context
const renderTaskListitem = (text: string, task: boolean, checked: boolean) => {
  if (task) {
    return `<li class="task-list-item${checked ? " checked" : ""}">${text}</li>`;
  }
  return `<li>${text}</li>`;
};

marked.use({
  gfm: true,
  breaks: true,
  renderer: {
    listitem: renderTaskListitem,
  },
});

// 在默认 url tokenizer 之上截断 URL 候选里的正文尾巴（尾部中文标点，以及全角
// 标点及其后的正文，如 "…/pull/2217（commit 说明"）；返回 false 时 marked.use 会
// 回退到默认实现（url tokenizer 被 marked.use 包装，实例共享默认 rules）。
// ASCII 标点已由默认实现的 _backpedal 剔除，剥离函数对 ASCII 是 no-op。
const baseUrlTokenizer = new marked.Tokenizer();

marked.use({
  tokenizer: {
    url(src: string) {
      const token = baseUrlTokenizer.url.call(this, src);
      if (!token) return false;
      const raw = stripTrailingUrlPunct(token.raw);
      if (raw === token.raw) return token;
      // href 可能是 raw 加前缀的形式（www. → "http://" + raw）；token.text
      // 是 raw 的转义形式（默认实现 escape(cap[0])），全角标点在转义中
      // 保持不变，同样截断即可（截断点按同一函数重算，不受转义影响）。
      const prefix = token.href.endsWith(token.raw)
        ? token.href.slice(0, -token.raw.length)
        : "";
      token.raw = raw;
      token.href = prefix + raw;
      token.text = stripTrailingUrlPunct(token.text);
      token.tokens = [{ type: "text", raw: token.text, text: token.text }];
      return token;
    },
  },
});

// Windows 盘符路径的转义保护（缘起见 utils/filePathLinks.ts 的注释）：扩展必须注册
// 在全局 marked 上——本文件的 parse 只传局部 renderer，扩展走 defaults.extensions。
marked.use({ extensions: [windowsPathInlineExtension] });

// 行内代码（反引号）中的裸 http(s) URL 提升为可点击链接：仅当剥离首尾
// 常见标点后整个内容是一个无空白的 URL 时才提升；多 URL、markdown 链接
// 语法原文、非 http(s) 协议一律保持代码原文（见 specs/ui/markdown-links.md）。
const extractClickableUrl = (codeText: string): string | null => {
  const trimmed = codeText.trim();
  if (!trimmed) return null;
  const punct = /[\s.,;:!?()[\]{}'"<>，。、；：！？（）「」『』【】]/;
  let start = 0;
  let end = trimmed.length;
  while (start < end && punct.test(trimmed[start]!)) start++;
  while (end > start && punct.test(trimmed[end - 1]!)) end--;
  const url = trimmed.slice(start, end);
  return /^https?:\/\/\S+$/i.test(url) ? url : null;
};

// 局部 renderer 工厂：marked 9 的 parse 传 renderer 会整体替换全局 use 的配置，
// 因此从完整 Renderer 派生并带上任务列表渲染，避免影响其它 marked 使用点。
// codespan/text 收到的内容已被 marked 的 lexer 转义（escape(text, true)），
// URL/文件路径提升前先解码，产物再按原样（已转义/或重新转义）拼回。
//
// 文件路径点击识别（specs/ui/file-path-links.md）四条通道都在这里接入：
//   - codespan（行内代码整串）：绝对路径 + 点扩展名，支持 :N / :N-M 行号后缀；
//   - text（正文纯文本）：绝对路径 + 点扩展名，不解析行号后缀；
//   - code（围栏代码块）与 bash 输出走 linkifyPlainText（与 URL 共存）。
// 四条通道一视同仁：相对路径与无扩展名路径都不识别。
// 点击解析在 handleContentClick 中再做一次。
// 与 marked 默认 Renderer.link 的 cleanUrl 保持一致（encodeURI + 还原 %25）。
// 覆盖 renderer.link 只为剥掉链接 label 内生成的路径锚点，输出必须逐字节
// 对齐默认实现，避免既有链接行为回归。
const markedCleanHref = (href: string): string | null => {
  try {
    return encodeURI(href).replace(/%25/g, "%");
  } catch {
    return null;
  }
};

// 表格列宽按内容分配（V-01）：单元格文本判定 —— 短 token 保持单行、超长不可断
// token 放开断行，其余自然折行。阈值只与「文字本身能否自然断行」有关，与业务
// 语义、列序、表结构无关，故可复用到任意表格。
// 长 token 的判据取「长度 ≥20 的连续串」或「含 / 或 @ 且 ≥12 的连续串」（后者
// 覆盖短一点的 URL / 邮箱 / 路径）；CJK 文本本身可在字间断行，无论哪条规则其
// 视觉折行结果一致，只是会参与列宽弹性分配。
const TABLE_CELL_SHORT_TOKEN_MAX = 12;
const TABLE_CELL_LONG_TOKEN_MIN = 20;
const TABLE_CELL_ADDRESS_MIN = 12;
const TABLE_CELL_ADDRESS_RE = /[/@]/;
const HTML_ENTITY_MAP: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&nbsp;": " ",
};
const tableCellClass = (cellHtml: string): string | null => {
  const text = cellHtml
    .replace(/<[^>]*>/g, "")
    .replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (m) => HTML_ENTITY_MAP[m] ?? m)
    .trim();
  if (!text) return null;
  const tokens = text.split(/\s+/);
  const hasLongToken = tokens.some(
    (token) =>
      token.length >= TABLE_CELL_LONG_TOKEN_MIN ||
      (token.length >= TABLE_CELL_ADDRESS_MIN &&
        TABLE_CELL_ADDRESS_RE.test(token)),
  );
  if (hasLongToken) return "md-cell-long-token";
  if (tokens.length === 1 && text.length <= TABLE_CELL_SHORT_TOKEN_MAX) {
    return "md-cell-token";
  }
  return null;
};

// 表格对齐（用户 2026-09-10 规则）。base Message.css 没有给 th 设 text-align，
// 浏览器 UA 的 `th { text-align: center }` 生效，于是「表头居中、正文左对齐」，
// 同一列两种对齐。桌面端统一为：未声明对齐时表头与正文一致左对齐；Markdown 显式
// 声明的左/中/右原样保留（marked 输出 align 属性，本层不覆盖）。
// 列级分类只解决「该不该右对齐」：数值比较列右对齐，判据必须是「列头表明这是一个
// 可比较的量」且「整列单元格都是数值」——不看单个单元格、不按列序猜、没有明确列类型
// 时保持左对齐（避免编号 / 版本 / 电话 / 日期因为含数字被误判）。
const TABLE_ALIGN_RIGHT_KEYWORDS = [
  "数量",
  "个数",
  "次数",
  "条数",
  "笔数",
  "件数",
  "人数",
  "行数",
  "字数",
  "用例数",
  "问题数",
  "报错数",
  "请求数",
  "命中数",
  "耗时",
  "时长",
  "用时",
  "响应时间",
  "平均时间",
  "内存",
  "体积",
  "大小",
  "字节",
  "金额",
  "价格",
  "单价",
  "总价",
  "成本",
  "费用",
  "预算",
  "收入",
  "占比",
  "比例",
  "百分比",
  "百分率",
  "覆盖率",
  "通过率",
  "失败率",
  "成功率",
  "增长率",
  "降幅",
  "增幅",
];
// 标识类列头：单元格全是数字也只作字符对待（编号 / 版本 / 电话 / 日期 / 时间戳…）
const TABLE_ALIGN_ID_KEYWORDS = [
  "编号",
  "序号",
  "号",
  "ID",
  "id",
  "版本",
  "ver",
  "电话",
  "手机",
  "传真",
  "日期",
  "时间",
  "date",
  "time",
  "邮箱",
  "mail",
  "端口",
  "卡号",
  "邮编",
  "身份证",
];
const TABLE_ALIGN_ACTION_HEADER_RE = /^(操作|动作|actions?)$/i;
const TABLE_ALIGN_ACTION_CELL_MAX = 6;
// 可比较数值：允许千分位、小数、正负号、比较符、货币前缀与常见单位后缀
const TABLE_ALIGN_NUMERIC_RE =
  /^[+-]?\s*[~≈≤≥<>]?\s*[¥$€£]?\s*\d+(?:[,\s]\d{3})*(?:\.\d+)?\s*(?:%|‰|px|ms|s|min|h|d|kb|mb|gb|tb|b|k|w|次|个|条|件|人|行|字|元|万元|天|小时|分钟|秒|毫秒|倍)?$/i;
const TABLE_ALIGN_MISSING_RE = /^(|-|–|—|n\/a|na|待定|暂无|未知|\?)$/i;
const TABLE_ALIGN_ICON_RE =
  /^[\p{Extended_Pictographic}\p{Emoji_Component}\p{Emoji_Modifier}\uFE0F\u200D]+$/u;
const TABLE_ROW_HTML_RE = /<tr>[\s\S]*?<\/tr>/g;
const TABLE_CELL_HTML_RE = /<(th|td)([^>]*)>([\s\S]*?)<\/\1>/g;

const stripCellHtml = (cellHtml: string): string =>
  cellHtml
    .replace(/<[^>]*>/g, "")
    .replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (m) => HTML_ENTITY_MAP[m] ?? m)
    .trim();

// 表头是否「全空」（用户 2026-11-12 反馈）：markdown 写成 `| | |` 的键值对表格
// （两列、不要列名）是合法 GFM，marked 照样输出 `<thead><tr><th></th><th></th>`。
// 桌面端 th 带 `--cc-fill` 底色 + 8/12 内衬，于是表格顶部多出一条空的高亮带
// （实测浅色 #F0F2F5 / 深色 #25292B，高 17px = 上下 8px 内衬 + 1px 描边，空单元格
// 没有行盒；整表因此比无表头版本高 17px）。这类表头没有任何可读内容，保留它只会
// 多一条脏底色和几个空列头（读屏念「表头」后无名称）。
// 判据：单元格纯文本为空 **且** 不含可见元素。后者不能省 —— 列头写成
// `![](badge.svg)` 的表格去标签后文本也是空的，但那个列头是有内容的，删掉 thead
// 等于把图片列头一起丢掉。与列数、列序、内容语义无关；没有 th 的异常输入按空处理。
// 解实体要**两轮**：marked 会把单元格里的 `&` 再转义一次，作者写的 `&nbsp;` 到
// 这里已经是 `&amp;nbsp;`，只解一轮剩下字面 `&nbsp;`，既非空、又会被当成列名原样
// 显示出来（「想留白却看到 6 个字符」）。两轮解完就是空白 ⇒ 与 `| | |` 同等对待。
const EMPTY_HEADER_VISIBLE_TAG_RE =
  /<(?:img|svg|picture|video|canvas|input|button|select|iframe)\b/i;
const decodeCellEntities = (text: string): string =>
  text.replace(
    /&(?:amp|lt|gt|quot|#39|nbsp);/g,
    (m) => HTML_ENTITY_MAP[m] ?? m,
  );
const isEmptyTableHeader = (headerHtml: string): boolean =>
  [...headerHtml.matchAll(TABLE_CELL_HTML_RE)].every(
    (m) =>
      // stripCellHtml 已去标签并解过一轮实体，这里再解一轮收掉 `&amp;nbsp;`
      decodeCellEntities(stripCellHtml(m[3])).trim() === "" &&
      !EMPTY_HEADER_VISIBLE_TAG_RE.test(m[3]),
  );

const isIconCell = (text: string): boolean =>
  [...text].length <= 4 && TABLE_ALIGN_ICON_RE.test(text);

// 列级判定：返回需要应用的桌面端对齐类，null = 保持默认左对齐
const tableColumnAlignClass = (
  headerText: string,
  bodyTexts: string[],
): string | null => {
  const header = headerText.replace(/\s+/g, "");
  const values = bodyTexts.filter((v) => !TABLE_ALIGN_MISSING_RE.test(v));
  if (!values.length) return null;
  if (
    TABLE_ALIGN_RIGHT_KEYWORDS.some((k) => header.includes(k)) &&
    values.every((v) => TABLE_ALIGN_NUMERIC_RE.test(v))
  ) {
    return "md-cell-right";
  }
  if (TABLE_ALIGN_ID_KEYWORDS.some((k) => header.includes(k))) return null;
  // 纯图标列（✅ / ⚠️ / ❌ …）居中；文字状态列不居中
  if (values.every(isIconCell)) return "md-cell-center";
  // 独立操作列（列头就是「操作」且整列都是短动作词）居中
  if (
    TABLE_ALIGN_ACTION_HEADER_RE.test(header) &&
    values.every(
      (v) => !/\s/.test(v) && v.length <= TABLE_ALIGN_ACTION_CELL_MAX,
    )
  ) {
    return "md-cell-center";
  }
  return null;
};

// 把列级对齐类按列序注入每个单元格标签；单元格已有 align 属性（Markdown 显式声明）
// 时跳过，交由 CSS 的 `[align=…]` 规则处理，实现层不覆盖内容层。
const applyTableColumnAlign = (tableHtml: string): string => {
  const rows = tableHtml.match(TABLE_ROW_HTML_RE);
  if (!rows || rows.length < 2) return tableHtml;
  const parsed = rows.map((rowHtml) =>
    [...rowHtml.matchAll(TABLE_CELL_HTML_RE)].map((m) => ({
      attrs: m[2],
      text: stripCellHtml(m[3]),
    })),
  );
  const header = parsed[0];
  if (!header.length) return tableHtml;
  const bodyRows = parsed.slice(1);
  const colClasses = header.map((cell, i) =>
    tableColumnAlignClass(
      cell.text,
      bodyRows.map((row) => row[i]?.text ?? ""),
    ),
  );
  if (!colClasses.some(Boolean)) return tableHtml;
  return tableHtml.replace(TABLE_ROW_HTML_RE, (rowHtml) => {
    let colIndex = 0;
    return rowHtml.replace(
      /<(th|td)([^>]*)>/g,
      (tagHtml: string, tag: string, attrs: string) => {
        const cls = colClasses[colIndex++] ?? null;
        if (!cls || attrs.includes("align=")) return tagHtml;
        return attrs.includes('class="')
          ? `<${tag}${attrs.replace(/class="([^"]*)"/, `class="$1 ${cls}"`)}>`
          : `<${tag} class="${cls}"${attrs}>`;
      },
    );
  });
};

// Error payloads from the host are free-form strings (a `notice` at
// level "error" — see NoticeBlock in the SDK).
// R1-F3 / H-4 (2026-10-27): preserve the source order and only assign a
// rendering role; never move a later explanation in front of the stack.
//   · no raw/stack line anywhere  -> the whole payload is reading text;
//   · raw line block              -> code role;
//   · non-raw paragraph           -> reading role, in place;
//   · hint/建议/提示 line         -> reading role, in place (label stripped
//                                    exactly as before, but not reordered).
// R1 closeout (2026-10-27): keep the original stack text (indentation, blank
// lines and caret alignment) instead of re-paragraphing it. Plain "Error:" is
// a raw prefix; a blank line does not end a stack when the next line is still
// a frame / source / locator line. This is still a host-text compatibility
// layer, not a language parser; structured summary/detail at the host boundary
// remains the long-term fix.
const RAW_ERROR_PREFIX =
  /^\s*(?:APIError|(?:[A-Za-z_][\w.]*)?(?:Error|Exception):|E[A-Z0-9]+:|Traceback\b|at\s|Caused by:|During handling|Unhandled|FetchError|HTTP\s*\d{3}\b)/;
const ERROR_HINT_LINE =
  /^\s*(?:hint|建议|提示|说明|suggestion)\s*[:：]\s*(.+)$/i;

type ErrorPart = {
  role: "explain" | "stack";
  text: string;
};

const hasRawErrorLine = (text: string) =>
  text.split("\n").some((line) => RAW_ERROR_PREFIX.test(line));

/** Remove blank edges only; keep leading spaces on the first real line. */
const stripBlankEdges = (value: string): string => {
  const lines = value.split("\n");
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === "") start++;
  while (end > start && lines[end - 1].trim() === "") end--;
  return lines.slice(start, end).join("\n");
};

/** A blank line inside a Python traceback is still stack text when the next
 * line is indented, a frame, or a caret/locator line. */
const isStackContinuationLine = (line: string): boolean =>
  /^[ \t]+\S/.test(line) ||
  /^[ \t]*[\^~]+\s*$/.test(line) ||
  /^[ \t]*(?:File\s+["']|at\s|Caused by:|During handling|Traceback\b)/.test(
    line,
  );

const splitErrorContent = (content: string): ErrorPart[] => {
  const text = stripBlankEdges(String(content || "").replace(/\r\n?/g, "\n"));
  if (!text) return [];

  // Pure reading text: no stack/log line at all. This is language-agnostic
  // (English explanations were previously forced into the code role because
  // the old heuristic required a CJK character).
  if (!hasRawErrorLine(text)) {
    return [{ role: "explain", text }];
  }

  const parts: ErrorPart[] = [];
  let currentRole: ErrorPart["role"] | null = null;
  let currentLines: string[] = [];
  let pendingBlank = 0;

  const flush = () => {
    if (!currentRole || currentLines.length === 0) {
      currentLines = [];
      return;
    }
    const joined = currentLines.join("\n");
    const cleaned =
      currentRole === "stack"
        ? stripBlankEdges(joined)
        : stripBlankEdges(joined).trim();
    if (cleaned) parts.push({ role: currentRole, text: cleaned });
    currentLines = [];
  };

  const start = (role: ErrorPart["role"]) => {
    flush();
    currentRole = role;
  };

  for (const line of text.split("\n")) {
    if (line.trim() === "") {
      pendingBlank += 1;
      continue;
    }

    const hint = line.match(ERROR_HINT_LINE);
    if (hint) {
      // A hint line is reading text; it ends a stack and keeps its source order.
      flush();
      pendingBlank = 0;
      const hintText = (hint[1] || "").trim();
      if (hintText) parts.push({ role: "explain", text: hintText });
      currentRole = null;
      continue;
    }

    const raw = RAW_ERROR_PREFIX.test(line);
    const continuation: boolean =
      currentRole === "stack" && isStackContinuationLine(line);
    const role: ErrorPart["role"] = raw || continuation ? "stack" : "explain";

    if (role !== currentRole) {
      // Blank lines separate roles; they are not carried into the next role.
      pendingBlank = 0;
      start(role);
    }

    if (pendingBlank > 0 && currentLines.length > 0) {
      for (let i = 0; i < pendingBlank; i++) currentLines.push("");
    }
    pendingBlank = 0;
    currentLines.push(line);
  }

  flush();
  return parts;
};

/**
 * 围栏代码块的正文：先按语言着色，再在着色结果上做 URL / 文件路径链接化。
 *
 * 顺序不能反——链接化产出的是 `<a>`，交给 hljs 再扫一遍会把这些标签当代码切碎；
 * 也不能省掉链接化：代码块里的服务地址与产物路径是既有能力（specs/ui/
 * markdown-links.md、specs/ui/file-path-links.md），着色不得把它们吞掉。语言
 * 未注册或没写语言标记时整段退回纯文本（`highlightCode` 返回 null），链接化照常。
 */
const highlightCodeBody = (
  source: string,
  lang: string,
  mode: FilePathLinkMode,
): string => {
  const highlighted = highlightCode(source, lang);
  if (highlighted === null) return linkifyPlainText(source, mode);
  // 按标签把高亮结果切开，只有标签之间那几段是代码文本。文本里的 `<` 已被 hljs
  // 转义成 `&lt;`，所以这个切分不会被正文干扰；每段先解回原文再链接化，否则
  // 链接化内部的转义会把 `&amp;` 变成 `&amp;amp;`（屏幕上直接露出实体）。
  return highlighted
    .split(/(<[^>]+>)/)
    .map((part) =>
      part.startsWith("<")
        ? part
        : linkifyPlainText(decodeHtmlEntities(part), mode),
    )
    .join("");
};

/**
 * 一段要进 `dangerouslySetInnerHTML` 的代码：按语言着色后净化。
 *
 * 与围栏代码块共用 `highlightCode`（同一份 hljs 注册表与调色板），但出口不同：
 * 命令与脚本是**工具块**里的正文，链接化留给输出区（那边的地址是给人点的），
 * 命令行/脚本里的地址常常是语法的一部分（引号、管道、重定向目标），链接化既会
 * 切碎高亮结构，也会把「点了没反应」变成意外跳转。
 *
 * 内容来自模型，等价于不可信输入，净化只放行 `span` 与 `class`；语言不可用或
 * 高亮抛错时 `highlightCode` 返回 null，退回转义后的原文。
 */
const highlightToolSourceBody = (source: string, language: string): string => {
  const html = highlightCode(source, language) ?? escapeHtml(source);
  const clean = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: ["span"],
    ALLOWED_ATTR: ["class"],
    ALLOW_DATA_ATTR: false,
    FORBID_ATTR: [],
    FORBID_TAGS: [],
  });
  return typeof clean === "string" ? clean : String(clean);
};

/**
 * Bash 命令行的正文：按 shell 语法着色，**不做链接化**
 * （specs/ui/message-rendering-system.md「Bash 工具命令行的语法高亮」场景 5）。
 */
const highlightBashCommandBody = (command: string): string =>
  highlightToolSourceBody(command, "bash");

/**
 * REPL 脚本的正文：按 JavaScript 语法着色，**不做链接化**
 * （specs/ui/message-rendering-system.md「REPL 工具块的脚本与输出」场景 2）。
 */
const highlightReplCodeBody = (code: string): string =>
  highlightToolSourceBody(code, "javascript");

/** 代码块复制成功后图标与文案停留多久（spec: 代码块复制按钮场景 5）。 */
export const CODE_COPY_FEEDBACK_MS = 1500;

/** 桌面端图标的描边档：与文件面板工具条那套官方矢量逐值相同（1.4 / 圆头圆角）。 */
const MD_COPY_ICON_STROKE =
  'fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"';

/** 「已复制」对勾：与模型选择器那条折线同一形状，线宽按图标族收到 1.4。 */
const MD_CHECK_ICON_PATH = "M3 8.5l3.2 3L13 4.5";

/**
 * 代码块复制键的图标（设计师 2026-11-10：「就是图标要改掉，统一一下复制图标，
 * 不光是交互样式」）。
 *
 * 桌面端改成官方矢量，不再用 codicon 字体字形：直接用官方「复制.svg」那枚两张纸
 * （`COPY_PATH_ICON_PATHS` —— 与 `FilePaneToolbarIcons.tsx` 的 `CopyPathIcon` 是
 * 同一份 path 数据，逐像素同源），16×16 / 线宽 1.4 / `currentColor`：颜色由按钮
 * 继承，hover、深色档、按下都自动跟随，不会再出现字体字形自带 `#606060` 那种比
 * 同排图标浅一档的问题。
 *
 * 之所以不用文件面板「复制文件内容」那枚剪贴板：那边把「两张纸 = 复制路径 / 剪贴板
 * = 复制文件内容」当成同排两颗按钮的区分手段，而复制代码在另一处、有自己的悬停
 * 提示，按「复制」这件事本身统一成官方那一枚更顺。若设计师点名要剪贴板，把
 * `COPY_PATH_ICON_PATHS` 换成 `COPY_CONTENT_ICON_PATHS` 即可（同一套描边档）。
 *
 * 复制与对勾两枚同时输出，靠按钮上的 `is-copied` 换显隐（纯 CSS）——所以
 * `copyCodeBlockText` 那套「改 DOM 换图标类」在桌面端什么都不用做。
 * 插件端没有这套矢量资产，保留 codicon 字形（仍是 `codicon-copy` / `codicon-check`），
 * 视觉与改动前一致。
 */
const mdCodeCopyIcon = (kind: "copy" | "check"): string => {
  const paths: readonly string[] =
    kind === "copy" ? COPY_PATH_ICON_PATHS : [MD_CHECK_ICON_PATH];
  return (
    `<svg class="md-code-copy-icon md-code-copy-icon--${kind}" width="16" height="16"` +
    ` viewBox="0 0 16 16" ${MD_COPY_ICON_STROKE} aria-hidden="true">` +
    paths.map((d) => `<path d="${d}"></path>`).join("") +
    `</svg>`
  );
};

/**
 * 代码块右上角复制按钮的点击落地（spec: ui/message-rendering-system.md「助手
 * 消息代码块的复制按钮」场景 4-6）。
 *
 * 这块 DOM 是净化后的 HTML 字符串、不是 React 树，所以反馈直接改 DOM：桌面端
 * 靠按钮上的 `is-copied` 换掉那一对矢量图标（见 `mdCodeCopyIcon`），插件端在
 * `codicon-copy` / `codicon-check` 之间换；可访问名与悬停提示（桌面端 `data-tip`、
 * 插件端 `title`）换成「已复制」，1.5s 后自己回来。块被虚拟列表卸载后不再回写
 * （`isConnected` 兜底）。
 *
 * 复制的是 `pre` 的 textContent，去掉末尾那一个换行——围栏末尾的换行不属于
 * 代码本身，粘进编辑器会多出一个空行。高亮与链接化都不改变可见文本，因此
 * 这里拿到的就是代码原文（含缩进、内部空行与行尾空格）。
 */
async function copyCodeBlockText(button: Element): Promise<void> {
  const text = (
    button.closest(".md-code-block")?.querySelector("pre")?.textContent ?? ""
  ).replace(/\n$/, "");
  if (!text) return;
  const ok = await copyTextToClipboard(text);
  if (!ok) return;
  const icon = button.querySelector(".codicon");
  const paint = (copied: boolean) => {
    button.classList.toggle("is-copied", copied);
    const label = copied ? "已复制" : "复制代码";
    button.setAttribute("aria-label", label);
    // 提示文案跟着反馈一起换：桌面端走 `data-tip`（自绘气泡），插件端仍是原生
    // `title`。只写当前宿主那一条，另一条留着就会变成第二层提示。
    if (isDesktopHost()) {
      button.setAttribute("data-tip", label);
    } else {
      button.setAttribute("title", label);
    }
    icon?.classList.toggle("codicon-copy", !copied);
    icon?.classList.toggle("codicon-check", copied);
  };
  paint(true);
  window.setTimeout(() => {
    if (button.isConnected) paint(false);
  }, CODE_COPY_FEEDBACK_MS);
}

// 导出供测试直接按档位渲染（`off` / `images` 这两档没有组件侧的入口）。
export const createMessageMarkdownRenderer = (
  // 四条路径通道的档位（见 `FilePathLinkMode`）。默认 `"all"`：远控页也是全开
  // ——路径在那里不是「打不开」，而是「点了就地看内容」（spec
  // remote/remote-web.md「点消息里的文件路径看内容」），图片 / 文本的分流在
  // `handleContentClick`。URL 与其余 markdown 渲染不受影响。
  pathLinkMode: FilePathLinkMode = "all",
) => {
  const renderer = new marked.Renderer();
  renderer.listitem = renderTaskListitem;
  // 表格包一层滚动容器（specs 走查 F-06 / message-rendering-system.md「表格展示
  // 与滚动」）：宽表需在自身区域内横向滚动，而不是被对话列 .messages-column 的
  // overflow-x:clip 静默裁切。包装 div 本身无内联样式：横向滚动写在共用层
  // （Message.css 的 .md-table-scroll，四个 GUI 宿主同吃——远控 Web 页与插件端
  // 同样需要，桌面层此前是唯一给它的地方，见 2026-10-21 远控页 iOS 宽表不可滚的
  // 修复），间距等观感仍由宿主样式控制，故插件端结构变化但外观不变。
  // marked 9 的 renderer.table 签名是 (headerHtml, bodyHtml)，默认实现不使用
  // this，转调默认实现可保证 thead/tbody/对齐渲染逐字节一致。
  // tabindex（V-01 验收 4 / WCAG 2.1.1）：横向滚动是宽表的兜底路径，键盘用户
  // 需能聚焦该区域后用方向键滚看被裁掉的列；与 F-10 给 code pre 的处理同源。
  // 仅桌面端注入（见下方 renderer.code 的说明：插件端没有对应焦点环样式）。
  // 默认渲染结果再过一遍列级对齐（见 applyTableColumnAlign）。
  // 空表头（见 isEmptyTableHeader）：整段 thead 丢掉，表格直接从第一行数据开始，
  // 不再渲染那条空底色带。**顺序要求**：先 applyTableColumnAlign 再删 thead ——
  // 对齐判定以「首行 = 列头」为前提，先删 thead 会让第一行数据被当成列头。
  const defaultTable = marked.Renderer.prototype.table;
  renderer.table = (header: string, body: string) => {
    const aligned = applyTableColumnAlign(
      defaultTable.call(renderer, header, body),
    );
    return `<div class="md-table-scroll"${
      isDesktopHost() ? ' tabindex="0"' : ""
    }>${
      isEmptyTableHeader(header)
        ? aligned.replace(/<thead>[\s\S]*?<\/thead>/, "")
        : aligned
    }</div>`;
  };
  // 单元格列宽判定（V-01，用户 2026-09-10「按内容分配列宽，优先自然换行，横向
  // 滚动只作兜底」）：只依据单元格纯文本判定，不看列序/表结构/具体内容，故对任意
  // 表格可复用，不会变成按某张表硬编码。
  //  · 短 token（无空白且 ≤12 字符：分类 / 状态 / 序号 / 数值 / 日期 / 短词）
  //    → md-cell-token：保持单行，避免「代码 / 路径 / 项目」被挤成逐字竖排；
  //  · 含超长不可断 token（≥20 字符的连续串，覆盖 URL / 邮箱 / 路径 / 长英文串）
  //    → md-cell-long-token：放开任意点断行，避免长地址挤压其他列；
  //  · 其余（自然语言说明）不分类，按词自然折行，行宽由表格布局分配。
  const defaultTablecell = marked.Renderer.prototype.tablecell;
  renderer.tablecell = (content, flags) => {
    const html = defaultTablecell.call(renderer, content, flags);
    const cls = tableCellClass(content);
    // 与 code renderer 同一手法：只往开标签注入 class，其余逐字节沿用默认实现
    // （含 markdown 对齐产生的 align 属性）。
    return cls ? html.replace(/^<(th|td)/, `<$1 class="${cls}"`) : html;
  };
  // 任务列表复选框可访问名称（F-09 / WCAG 4.1.2；axe label critical，两模式各
  // 6 节点）：GFM 清单由 marked 默认 checkbox renderer 输出
  // `<input checked disabled type="checkbox">`，无 label / aria-label，读屏只
  // 报「复选框」而丢掉完成状态。此处保留控件本体（checked 是完成状态的唯一
  // 载体，不接受 aria-hidden / role="img" 之类「隐藏控件」写法），只补名称；
  // li 结构与条目文本不变，读屏顺序仍是「条目文本 → 已完成/未完成」。
  // 输出逐字节对齐 marked 9 默认实现（`<input ` + checked 前缀 +
  // `disabled="" type="checkbox">`），仅追加 aria-label。
  renderer.checkbox = (checked: boolean) =>
    `<input ${
      checked ? 'checked="" ' : ""
    }disabled="" type="checkbox" aria-label="${checked ? "已完成" : "未完成"}">`;
  // 可滚动代码块可键盘聚焦（F-10 / WCAG 2.1.1；axe
  // scrollable-region-focusable serious，两模式各 5 节点）：.markdown-content
  // pre 是 overflow-x:auto 的局部滚动区，键盘用户无法聚焦 → 看不到也滚不动被
  // 裁掉的宽内容。默认 code renderer 输出 `<pre><code …>`，此处只在 pre 开标签
  // 补 tabindex="0"，其余（语言类名、转义状态、<code> 子节点）逐字节沿用默认
  // 实现，不引入高亮或结构变化；焦点样式见 host-desktop.css 桌面层。
  // **tabindex 只在桌面端注入**：聚焦环样式（`pre:focus-visible` 等）只写在
  // `[data-host="desktop"]` 层，插件端注入后拿不到可见焦点，只会凭白多出
  // Tab 停靠点（WCAG 2.4.3 噪声）。aria-label / aria-expanded / button 化这类
  // 真正的无障碍改进不受此 gate 影响，两端都保留。
  const defaultCode = marked.Renderer.prototype.code;
  renderer.code = (
    code: string,
    infostring: string | undefined,
    escaped: boolean,
  ) => {
    // 围栏代码块通道（specs/ui/markdown-links.md「围栏代码块中的 URL 可点击」/
    // specs/ui/file-path-links.md）：代码块内的裸 http(s) URL 与文件路径都可点击，
    // 复用 bash 输出通道的链接化函数——按空白分词，逐 token 切出 URL 后，token 内
    // 其余片段再按路径规则识别（引号/标点留在链接外），两类互不吞并。包装与
    // marked 9 默认实现逐字节一致（语言类名 + 去尾换行后补一个换行），只替换
    // <code> 正文；escaped=true 表示正文已是 HTML 原文（当前 marked 不会置位），
    // 保持默认实现。
    // 语法高亮（specs/ui/message-rendering-system.md「助手消息代码块的语法高亮」）：
    // 语言标记命中 webview 已注册的那份语言子集时先着色、再在高亮结果上做链接化
    // （见 highlightCodeBody）；未注册/没写语言标记不猜语言，退回纯文本（与高亮
    // 上线前完全一致）。着色只加 <span>，代码原文、换行与缩进逐字节不变，`hljs`
    // 类名与语言类名同在——文件面板那套调色板认的就是这两个类名。
    if (escaped) return defaultCode.call(renderer, code, infostring, true);
    const lang = (infostring || "").match(/^\S*/)?.[0] ?? "";
    const body = highlightCodeBody(
      code.replace(/\n$/, "") + "\n",
      lang,
      pathLinkMode,
    );
    const pre = `<pre${
      isDesktopHost() ? ' tabindex="0"' : ""
    }><code class="hljs${
      lang ? ` language-${escapeHtml(lang)}` : ""
    }">${body}</code></pre>`;
    // 代码块右上角的复制按钮（specs/ui/message-rendering-system.md「助手消息
    // 代码块的复制按钮」）：注入的是原生 button，点击由容器上的事件委托接住
    // （见 handleContentClick）——这块 DOM 是 dangerouslySetInnerHTML 生成的，
    // 挂不了 React 事件。空块（去掉围栏后没有可见字符）不给入口。
    // 复制的内容从 DOM 取（`pre` 的 textContent）：高亮只加行内 <span>、链接化
    // 只把 URL / 路径包进 <a>，两者的可见文本都与原文逐字节一致，所以不必把原文
    // 再写进属性（那会让 HTML 体积翻倍，还要为 data-* 放宽净化白名单）。
    // 外层 div 是定位用的：按钮绝对定位在它右上角，不随 pre 的横向滚动移动。
    // 悬停提示（设计师 1109 评论：「图标的操作hover上去都应该有个提示」）：这块
    // DOM 挂不上 React，统一气泡走 `<DelegatedTooltip>`（见该文件），这里只写
    // `data-tip` 给它认。插件端的原生宿主本来就有原生 title 提示 —— 桌面端 webview
    // 里那层系统提示看不到（1029 同一条判据，见 CodeCommentEntry），所以两个宿主
    // 各写各的属性，互不影响。
    const copyButton = code.trim()
      ? `<button class="md-code-copy" type="button" ${
          isDesktopHost() ? 'data-tip="复制代码"' : 'title="复制代码"'
        } aria-label="复制代码">${
          isDesktopHost()
            ? mdCodeCopyIcon("copy") + mdCodeCopyIcon("check")
            : '<span class="codicon codicon-copy" aria-hidden="true"></span>'
        }</button>`
      : "";
    return `<div class="md-code-block">${copyButton}${pre}</div>\n`;
  };
  renderer.codespan = (text: string) => {
    const url = extractClickableUrl(text);
    if (url) {
      return `<code><a href="${url}">${url}</a></code>`;
    }
    // 行内代码通道：整串是文件路径（含可选 :N / :N-M）→ 代码样式的可点击元素
    const matched =
      pathLinkMode === "off"
        ? null
        : detectFilePathToken(decodeHtmlEntities(text), {
            imagesOnly: pathLinkMode === "images",
          });
    if (matched) {
      return `<code>${fileLinkHtml(matched.display)}</code>`;
    }
    return `<code>${text}</code>`;
  };
  renderer.text = (text: string) =>
    // 正文纯文本通道：绝对路径 → 链接；其余文本按原转义形式原样保留
    linkifyFilePathText(decodeHtmlEntities(text), pathLinkMode);
  // markdown 图片语法（spec ui/markdown-images.md）：只有页面自己取得到的地址
  // （`data:` / `blob:` / `http(s):`）继续走 marked 默认实现产出 `<img>`；其余
  // 一律是本地路径，页面加载不了——桌面端页面自己是 `file://…/webview/`、插件端
  // 是 `vscode-webview://`、远控页是站点根，三种 origin 都不可能解析出会话工作
  // 目录里的文件，DOMPurify 还会把 `file:` 与盘符写法的 src 整条剥掉。原样塞进
  // `<img src>` 的结局就是「破图标 + alt 文本」：图看不到，文件在哪也不知道。
  // 因此降级成**路径链接**（与其它路径通道同一个元素，点击路由完全复用，
  // 相对路径由 handleContentClick 按 workdir 拼绝对），alt 落到 `title`。
  const defaultImage = marked.Renderer.prototype.image;
  renderer.image = (href: string, title: string | null, text: string) => {
    if (isPageLoadableImageSrc(href)) {
      return defaultImage.call(renderer, href, title, text);
    }
    const path = decodeHtmlEntities(href).trim();
    const alt = decodeHtmlEntities(text);
    // src 为空（`![]()` 一类写法）时没有可点的目标：保留 alt 纯文本，不造死链接。
    if (!path) return escapeHtml(alt);
    if (pathLinkMode === "off") return escapeHtml(path);
    return imagePathLinkHtml(path, alt);
  };
  // 链接角色（用户 2026-09-10 规则）：按「显示文本本身的含义」区分两种链接——
  //   ① 描述性链接（查看预览、参考文档、发送邮件、联系我们…）与所在正文同为
  //      UI 角色，不加类；
  //   ② 直接展示地址的链接为代码角色（等宽 13px，样式在 host-desktop.css 的
  //      a.address-link）：scheme 地址（http(s)://…、ftp://…、file:///…、
  //      协议相对 //…）、显式 mailto:/tel: 串，以及可见文字本身就是邮箱或
  //      电话号码的链接（判据是可见文字，不看 href）。
  // `<code>` 内的链接（行内代码地址、文件路径）由代码样式承接等宽，不在此列。
  const EMAIL_LABEL = /^[\w.!#$%&'*+/=?^`{|}~-]+@[\w-]+(?:\.[\w-]+)+$/;
  // 电话：纯数字 + 分隔符（+ - ( ) 空格 .），至少 7 位数字（含国家码写法）
  const PHONE_LABEL = /^\+?[\d(][\d\s().-]{5,}\d$/;
  // 日期样 label（2026-09-10 / 2026.9.10）不算电话
  const DATE_LABEL = /^\d{4}[./-]\d{1,2}[./-]\d{1,2}$/;
  const isAddressLabel = (label: string) => {
    const t = label.replace(/<[^>]*>/g, "").trim();
    if (/^(?:[a-z][a-z0-9+.-]*:\/\/|\/\/)/i.test(t)) return true; // scheme 地址
    if (/^(?:mailto|tel):/i.test(t)) return true; // 显式 mailto:/tel: 串
    if (EMAIL_LABEL.test(t)) return true; // 直接显示邮箱
    // 直接显示电话：≥7 位数字且不是日期
    return (
      PHONE_LABEL.test(t) &&
      !DATE_LABEL.test(t) &&
      (t.match(/\d/g) || []).length >= 7
    );
  };
  // markdown 链接 label 内的路径不得生成嵌套 <a>（无效 HTML）；剥掉 label
  // 内已生成的路径锚点，仅保留普通链接。
  renderer.link = (
    href: string,
    title: string | null | undefined,
    text: string,
  ) => {
    const cleanHref = markedCleanHref(href);
    if (cleanHref === null) return stripFilePathLinks(text);
    const label = stripFilePathLinks(text);
    const cls = isAddressLabel(label) ? ` class="address-link"` : "";
    let out = `<a href="${cleanHref}"${cls}`;
    if (title) out += ` title="${title}"`;
    return `${out}>${label}</a>`;
  };
  return renderer;
};

// Interface for parsed markdown content that may contain mermaid diagrams
interface ParsedMarkdownContent {
  elements: Array<{
    type: "html" | "mermaid";
    content: string;
    id?: string;
  }>;
}

// Parse markdown content and extract mermaid blocks
const parseMarkdownWithMermaid = (content: string): ParsedMarkdownContent => {
  if (!content || content.trim() === "") {
    return { elements: [] };
  }

  // 路径入口在远控页与其余宿主一样全开（spec remote/remote-web.md「点消息里的
  // 文件路径看内容」）：文本路径点了按需读、图片路径点了按需取图，两条都不落进
  // `openFile`，所以「页面上没有编辑器」不再是「不该给入口」的理由。分流见
  // `handleContentClick`；档位定义见 `FilePathLinkMode`。

  const elements: Array<{
    type: "html" | "mermaid";
    content: string;
    id?: string;
  }> = [];

  // Split content by mermaid blocks
  const parts = content.split(/(```mermaid\n[\s\S]*?\n```)/g);

  let mermaidIndex = 0;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];

    if (part.match(/^```mermaid\n[\s\S]*?\n```$/)) {
      // This is a mermaid block
      const mermaidContent = part
        .replace(/^```mermaid\n/, "")
        .replace(/\n```$/, "")
        .trim();
      elements.push({
        type: "mermaid",
        content: mermaidContent,
        id: `mermaid-${mermaidIndex++}`,
      });
    } else if (part.trim()) {
      // This is regular markdown content
      const html = marked.parse(part, {
        renderer: createMessageMarkdownRenderer(),
      });
      const sanitizedHtml = DOMPurify.sanitize(html, {
        ALLOWED_TAGS: [
          // div 仅为表格滚动容器（renderer.table 的 .md-table-scroll）放行：
          // 不在白名单时 DOMPurify 会剥掉包装层、只留子节点，导致宽表退回
          // 被 .messages-column 静默裁切。div 本身无脚本语义，属性仍受
          // ALLOWED_ATTR / 默认 URL 校验约束。
          "div",
          "p",
          "br",
          "strong",
          "b",
          "em",
          "i",
          "code",
          "pre",
          "h1",
          "h2",
          "h3",
          "h4",
          "h5",
          "h6",
          "ul",
          "ol",
          "li",
          "a",
          "blockquote",
          "hr",
          "img",
          "table",
          "thead",
          "tbody",
          "tr",
          "th",
          "td",
          "del",
          "input",
          // span 只承载语法高亮的 token（renderer.code 的高亮输出）：不在白名单
          // 时 DOMPurify 会把它们剥掉，屏幕上退回单色代码而单测与走查看不出差异。
          // 元素本身无脚本语义，属性仍受 ALLOWED_ATTR（class）约束。
          "span",
          // button 只承载代码块右上角的复制按钮（renderer.code 注入，点击由
          // 容器上的事件委托接管）：不在白名单时 DOMPurify 会把按钮整个剥掉，
          // 屏幕上没有入口而单测与走查看不出差异（同上面 span / div 的陷阱）。
          // 属性仍受 ALLOWED_ATTR 约束，无脚本语义。
          "button",
          // svg / path 同样只为这颗复制按钮（桌面端图标改成官方矢量，见
          // `mdCodeCopyIcon`）：不在白名单时 DOMPurify 会连 `<svg>` 一起剥掉，
          // 屏幕上只剩一颗空按钮。只放行这两层形状元素，`use` / `image` /
          // `foreignObject` 一律不放——模型正文里塞进来的 `<svg>` 也只是图形，
          // 默认净化规则仍会摘掉脚本与事件属性。
          "svg",
          "path",
        ],
        ALLOWED_ATTR: [
          "href",
          "title",
          "align",
          "type",
          "checked",
          "disabled",
          "class",
          "src",
          "alt",
          // F-09 / F-10：可访问名称与可聚焦滚动区。二者都只由本文件的
          // renderer 生成（aria-label 仅在任务列表 checkbox 上、tabindex 仅在
          // code pre 上），不在白名单时 DOMPurify 会静默剥掉 → 修复到不了
          // DOM（同 F-06 的 div / ALLOWED_TAGS 陷阱）。属性本身无脚本语义，
          // 仍受默认 URL 校验约束。
          "aria-label",
          "tabindex",
          // 悬停提示的文案载体（1109 评论「图标的操作hover上去都应该有个提示」）：
          // 代码块右上角那颗复制按钮在桌面端写 `data-tip`、交给
          // `<DelegatedTooltip>` 画气泡。`ALLOW_DATA_ATTR` 是整体开关（关着是为了
          // 不让模型在正文里塞任意 data-*），所以按老规矩往里点名单条，不整批放开。
          // 属性本身无脚本语义，仍受默认 URL 校验约束。
          "data-tip",
          // 桌面端复制图标的矢量属性（`mdCodeCopyIcon` 拼的 `<svg>` / `<path>`）：
          // 几何四件套 + 描边四件套 + path 的 `d`。少任何一条都会被静默摘掉，
          // 结果是「图标看不见」而不是保存不了。注意 `d` 必须显式列出——
          // DOMPurify 会把未列出的属性一起剥掉，实测 path 会变成空标签。
          "width",
          "height",
          "viewBox",
          "d",
          "fill",
          "stroke",
          "stroke-width",
          "stroke-linecap",
          "stroke-linejoin",
          "aria-hidden",
        ],
        ALLOW_DATA_ATTR: false,
        FORBID_ATTR: [],
        FORBID_TAGS: [],
      });

      if (typeof sanitizedHtml === "string" && sanitizedHtml.trim()) {
        elements.push({
          type: "html",
          content: sanitizedHtml,
        });
      }
    }
  }

  return { elements };
};

// 与 CLI /rewind 检查点判定（isUserCheckpointMessage）保持一致：后台任务
// 通知与 hook 注入的系统生成消息（meta）不作为回滚目标。bash 模式命令消息
// （`!ls`）是用户真实输入，与 fork skill 命令一致，可显示回滚按钮。
const isRewindTargetMessage = (message: MessageType): boolean =>
  message.role === "user" &&
  !message.isMeta &&
  !!message.id &&
  !message.blocks.some((b) => b.type === "task_notification");

// 与前台的 `ForegroundTask` 注册点一一对应（`bashTool` / `powershellTool` 与
// `agentTool` 各一处）：能「转到后台」的只有这两个工具族——别把判据放宽到所有
// 工具，那会让按钮在一个点了什么都不会发生的回合里出现（spec:
// task-background-execution.md 场景 4）。shell 一族取常量表，PS 工具进后台时
// 不需要再改这里。
//
// 名字之外还有一条「块自己承认」的通道 `ToolBlock.backgroundable`：REPL 脚本里的
// `$` 用的就是这两个族里的 Bash，也确实登记了前台任务，但它没有自己的块 ——
// 判据只认块名时，命令跑着的时候按钮反而不出现（远控页还没有 Ctrl+B 这条后路）。
// 标记由 REPL 运行时在嵌套调用进出时打在 REPL 块上，宿主只读、不猜。
const BACKGROUNDABLE_TOOL_NAMES = new Set<string>([
  ...SHELL_TOOL_NAMES,
  AGENT_TOOL_NAME,
]);

/**
 * 这条助手消息里还有正在跑、且能转到后台的工具块吗？
 *
 * `stage !== "end"` 即「未收尾」（start / streaming / running）——与
 * `collectConversationFiles` 用同一个判据的镜像。只看助手消息：用户消息不可能
 * 挂着工具块，而陈旧块由 SDK 的 `finalizeAbortedToolBlocks` 收尾。
 */
const hasRunningBackgroundableTool = (message: MessageType): boolean =>
  message.role === "assistant" &&
  message.blocks.some(
    (b) =>
      b.type === "tool" &&
      !!b.name &&
      b.stage !== "end" &&
      (BACKGROUNDABLE_TOOL_NAMES.has(b.name) || b.backgroundable === true),
  );

/**
 * 远控页读来一份内容后的两条说明：标题栏那句短的（截断）与正文上方那行长的
 * （编码）。分开是手机档逼出来的——390px 的标题栏右侧只放得下二十来个字符，
 * 两句话挤在一起时后一句只剩「可能有编…」。
 */
function describeTextPreview(payload: TextPreviewPayload): {
  note?: string;
  notice?: string;
} {
  return {
    note: payload.truncated
      ? `前 ${formatBytes(payload.returnedBytes)} / 共 ${formatBytes(payload.bytes)}`
      : undefined,
    notice: payload.encodingIssue
      ? "这份文件里有解不成 UTF-8 的字节，下面的内容可能显示成乱码。"
      : undefined,
  };
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/**
 * 这张消息里各工具块当前挂着的 notice（`$.ui.notice`），拼成一个可比较的串。
 *
 * `React.memo` 的比较函数用它，而不是比较整份 map：notice 是按 tool_use id 存的，
 * 一条新 notice 不该让列表里每个消息行都重渲一次 markdown。
 */
function noticeSignature(
  modNotices: Record<string, string> | undefined,
  blocks: readonly MessageBlock[],
): string {
  if (!modNotices) return "";
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type !== "tool") continue;
    const id = (block as ToolBlock).id;
    if (!id) continue;
    const text = modNotices[id];
    if (text !== undefined) parts.push(`${id}\u0000${text}`);
  }
  return parts.join("\u0001");
}

/** 历史回显里的一条问答：题面、用户选的答案、预览题上填的备注。 */
type AskUserResultItem = {
  question: string;
  answer: unknown;
  notes?: string;
};

/**
 * 结果载荷 → 问答对。
 *
 * 形状是 `{ answers, annotations? }`（选项预览落地后 SDK 的形态）；旧宿主 / CLI
 * 只发 `answers` 整张表，两种都要认。判据是「有 `answers` 这个键」，而**不是**
 * 「整个对象只有这一个键」——后者一加 `annotations` 就把整份载荷当成答案表，
 * 历史里会多出两条题面叫 `answers` / `annotations`、答案为 JSON 的假问答。
 */
const parseAskUserAnswerMap = (
  payload: unknown,
): AskUserResultItem[] | null => {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const record = payload as Record<string, unknown>;
  const answerMap =
    record.answers &&
    typeof record.answers === "object" &&
    !Array.isArray(record.answers)
      ? (record.answers as Record<string, unknown>)
      : record;
  const annotations =
    record.annotations &&
    typeof record.annotations === "object" &&
    !Array.isArray(record.annotations)
      ? (record.annotations as Record<string, { notes?: unknown }>)
      : {};
  return Object.entries(answerMap).map(([question, answer]) => {
    const notes = annotations[question]?.notes;
    return {
      question,
      answer,
      ...(typeof notes === "string" && notes.trim() ? { notes } : {}),
    };
  });
};

/**
 * 解析 AskUserQuestion 的结果：宿主给的可能是 JSON 串（可能前后带杂字符），
 * 也可能是已解析对象。解析不出来返回 null，调用方回退成原始文本。
 */
const parseAskUserResult = (result: unknown): AskUserResultItem[] | null => {
  if (typeof result === "object" && result !== null) {
    return parseAskUserAnswerMap(result);
  }
  if (typeof result !== "string") return null;
  const trimmed = result.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    return parseAskUserAnswerMap(JSON.parse(trimmed));
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    try {
      return parseAskUserAnswerMap(JSON.parse(trimmed.slice(start, end + 1)));
    } catch {
      return null;
    }
  }
};

/**
 * 紧凑档里默认折叠的四类工具（spec ui/compact-transcript.md 场景 4）：它们的
 * 详情都是一大块内容（命令与输出 / 脚本与日志 / diff / 写入预览）。
 */
function isCompactFoldTool(name: string | undefined): boolean {
  if (!name) return false;
  return (
    isShellToolName(name) ||
    name === REPL_TOOL_NAME ||
    name === EDIT_TOOL_NAME ||
    name === WRITE_TOOL_NAME
  );
}

/**
 * 紧凑档里的行首标识改用**动词短语**（四类重工具 + 子代理），只有「在跑 / 跑完了」两种词形
 * （spec ui/compact-transcript.md 场景 10）。动词比工具名更贴近「它到底在干什么」，
 * 参数摘要照旧跟在后面。失败**不改词形** —— 它由行尾那个红色「失败」表达，与没有
 * 动词表的工具同一条规则。其余工具继续用工具名。
 */
export function compactToolVerb(
  name: string | undefined,
  state: "running" | "done",
): string | null {
  const forms = !name
    ? null
    : isShellToolName(name)
      ? { running: "正在运行命令", done: "运行了命令" }
      : name === REPL_TOOL_NAME
        ? { running: "正在执行脚本", done: "执行了脚本" }
        : name === EDIT_TOOL_NAME
          ? { running: "正在编辑文件", done: "编辑了文件" }
          : name === WRITE_TOOL_NAME
            ? { running: "正在写入文件", done: "写入了文件" }
            : name === AGENT_TOOL_NAME
              ? { running: "正在派生子代理", done: "派生了子代理" }
              : null;
  return forms ? forms[state] : null;
}

/**
 * 这次调用有没有模型写的 `description`。有的话它就是完整的一句话（「列出项目根目录的
 * 文件」），行首不再补动词短语、整行就显示这句摘要 —— 对齐 CC 桌面端：它的行标签在
 * `description` 存在时直接用那句话，动词与参数摘要都让位（spec ui/compact-transcript.md
 * 场景 10）。
 *
 * 摘要字符串本身看不出这件事，只能回读一次原始入参。流式期那边是半截 JSON，读不出来
 * 就当没有 —— 那时行首还是动词短语，参数到齐后换成那句话。
 */
function toolCallHasDescription(parameters: string | undefined): boolean {
  if (!parameters || !parameters.includes('"description"')) return false;
  try {
    const args: unknown = JSON.parse(parameters);
    if (!args || typeof args !== "object") return false;
    const value = (args as Record<string, unknown>).description;
    return typeof value === "string" && value.trim() !== "";
  } catch {
    return false;
  }
}
export const Message: React.FC<MessageProps> = React.memo(
  (props: MessageProps) => {
    const {
      message,
      isQueued = false,
      onRewindToMessage,
      onBackgroundCurrentTask,
      onOpenBackgroundTask,
      hasBackgroundTask,
      isLastMessage = false,
      workdir,
    } = props;

    // 紧凑档（spec ui/compact-transcript.md）：纯显示层的实验开关，值由宿主从
    // env 解析后随 configurationData 下发。关着时下面每一处分支都退回现有渲染。
    const compactTranscript = props.compactTranscript === true;
    // 四类重工具的展开态按块记：key 优先取 tool_use id（虚拟列表把行卸载再挂回
    // 时同一条消息的 id 不变；老转录没有 id 时退化为本轮 index）。没在这里点过
    // 的块按默认值渲染（折叠；失败时默认展开，见下面的 hasError）。
    const [compactFolds, setCompactFolds] = useState<Record<string, boolean>>(
      {},
    );

    // Desktop routes file opens to its file panel (the host resolves the path,
    // pushing content back); plugin hosts keep the plain openFile RPC. The message
    // chain reaches here via onOpenFile so the outbound message carries the
    // originating paneId (postToHost in ChatApp) — a direct vscode.postMessage
    // from a split-view pane would broadcast without it and misroute.
    const openFile = (path: string, startLine?: number, endLine?: number) => {
      // Chips and tool headers carry the path as the host wrote it: a picked
      // file becomes [@file:<relativePath>] (specs/ui/file-selector.md 场景 6),
      // and a Read/Edit header shows the tool's own file_path. The host resolves
      // openFile against its own cwd, so a relative path would open nothing —
      // join it to the session workdir and normalize it here, the same
      // resolution the text links get (specs/ui/file-path-links.md 场景 6).
      // No workdir → keep the raw string (host keeps its previous behavior).
      const resolved = toAbsoluteFilePath(path, props.workdir) ?? path;
      if (props.onOpenFile) {
        props.onOpenFile(resolved, startLine, endLine);
      } else {
        props.vscode.postMessage({
          command: "openFile",
          path: resolved,
          startLine,
          endLine,
        });
      }
    };

    // 远控 Web 页没有编辑器、也没有文件面板，所以「打开」这件事在那里不成立
    // ——但「就地看内容」成立（spec remote/remote-web.md「点消息里的图片路径看
    // 原图」与「点消息里的文件路径看内容」）。这个常量因此只管**本机宿主那条
    // openFile 链路**：远控页的路径入口改走 previewInsteadOfOpen。
    const canOpenFile = !isRemotePageHost();

    // 全屏只读弹层（一次只显示一个，与图片预览同语义）：用户消息里 @终端 /
    // @问题 标签的全文（内容来自消息正文本身，不重新读插件端），以及远控页按需
    // 读来的文件内容（`markdown` / `note` 只在后一条用得上）。
    const [idePreview, setIdePreview] = useState<{
      title: string;
      content: string;
      /** 按 markdown 渲染正文（只有远控页读来的 Markdown 文档走这一档）。 */
      markdown?: boolean;
      /** 标题栏右侧那句短说明（截断）。 */
      note?: string;
      /** 正文上方那行提示（编码问题）。 */
      notice?: string;
      /** 代码档的原文件路径（按扩展名选高亮语言）。 */
      codePath?: string;
      /** 被预览文件的路径：markdown 正文里相对链接的解析基准，也是「点链接就地
       * 换一份」的起点（见 `IdeContextPreview` 的 `filePath`）。 */
      filePath?: string;
    } | null>(null);

    const getMessageClassName = () => {
      const classes = ["message"];

      if (message.role === "user") {
        classes.push("user");
        if (isQueued) {
          classes.push("queued");
        }
      } else if (message.role === "assistant") {
        classes.push("assistant");
      }

      return classes.join(" ");
    };

    const handleImagePreview = (url: string, name: string) => {
      const modal = document.createElement("div");
      modal.className = "image-preview-modal";
      modal.onclick = () => document.body.removeChild(modal);

      const img = document.createElement("img");
      img.src = url;
      img.alt = name;
      img.onclick = (e) => e.stopPropagation();

      const closeBtn = document.createElement("div");
      closeBtn.className = "image-preview-close";
      closeBtn.innerHTML =
        '<svg width="24" height="24" viewBox="0 0 17 17" fill="none"><path d="M8.51 2.5 L9.19 3.17 V7.84 H13.84 L14.51 8.51 H13.84 V9.19 H9.19 V13.83 L8.51 14.5 V13.83 H7.84 V9.19 H3.17 L2.5 8.51 H3.17 V7.84 H7.84 V3.17 Z" fill="currentColor" transform="rotate(45 8.5 8.5)"/></svg>';

      modal.appendChild(img);
      modal.appendChild(closeBtn);
      document.body.appendChild(modal);
    };

    /**
     * 已发送图片的标签点开时该找谁要字节（spec ui/image-pasting.md「已发送图片的
     * 标签点开就能看」）。判据是**值里有没有字节**：
     *
     * - `data:` / `blob:` / `http(s):` → 就地弹层，不打扰宿主。webview 粘贴图就是
     *   这一类：字节留在消息块里（`imageUrls`），CLI 只是另把同一份字节落盘、把路径
     *   记在 `imagePaths` 里喂模型，所以桌面端 / 插件端 表现一致；
     * - 值本身是路径（前台 CLI 粘贴、以及改造前写下的老消息）→ 交给宿主打开：桌面端
     *   走文件面板（宿主按该 pane 所在主机读，SSH 会话经 ssh 读回，
     *   `desktop-file-panel.md` 场景 15 要求面板内联显示图片）；插件端走
     *   `previewImage`（VS Code 打开内置图片预览、JetBrains 用内置图片编辑器打开
     *   ——随 IDE 捆绑的 Images 插件）。
     *
     * 用户用 `@` 选进输入框的图片**不在这里**：那是普通文件引用，与其它文件一样
     * 不可点击（spec ui/file-selector.md 场景 1/6），根本没有 onClick。
     *
     * **不能**把路径直接塞进 `<img src>`：本地会话靠页面自己是 `file://` 侥幸能
     * 开，SSH 会话等于拿本机路径去加载远端路径 ⇒ 点开就是裂图（2026-10-30 报的
     * 现象）。没能力打开本地文件的宿主（远控 Web 页，`canOpenFile`）干脆不给点击
     * 入口，不留「看着能点、点了没反应」（`remote/remote-web.md` 场景 20/21；那边
     * 的粘贴图字节本来就被剥掉了，见场景 10）。
     */
    const imageTagOnClick = (
      imageData: string | undefined,
      name: string,
    ): (() => void) | undefined => {
      if (!imageData) return undefined;
      if (/^(data|blob|https?):/i.test(imageData)) {
        return () => handleImagePreview(imageData, name || "image");
      }
      if (!canOpenFile) return undefined;
      return isDesktopHost()
        ? () => openFile(imageData)
        : () =>
            props.vscode.postMessage({
              command: "previewImage",
              path: imageData,
            });
    };

    /**
     * 远控 Web 页点图片路径（spec `remote/remote-web.md`「点消息里的图片路径看
     * 原图」）：页面上没有文件、也没有文件面板，字节只能向宿主要——发
     * `getImagePreview`，宿主读盘、按解码出的真实容器判型、压进单帧预算后回图。
     * 图到手就交给 `handleImagePreview`，与粘贴图共用同一个全屏覆盖层。
     *
     * 失败必须看得见（同规格场景 8）：宿主明确拒绝的原因（不是图片 / 太大 /
     * 这台机器没装图像处理库）原样显示，链路没回音则由请求侧的 20 秒兜底给出
     * 说明。两种都走已有的全屏文本弹层，不新增一层 UI。
     */
    const showRemoteImagePreview = (filePath: string) => {
      const name = filePath.split(/[\\/]/).pop() || filePath;
      void requestImagePreview(props.vscode, filePath).then((result) => {
        if ("error" in result) {
          setIdePreview({ title: "看不了这张图", content: result.error });
          return;
        }
        handleImagePreview(result.dataUrl, name);
      });
    };

    /**
     * 远控 Web 页点文本路径（spec `remote/remote-web.md`「点消息里的文件路径看
     * 内容」）：同一条按需读取通道，宿主按**内容**判「这是不是文本」、只回开头
     * 256 KiB。到手就交给同一个全屏文本弹层——它是本页唯一能滚、能选中复制的
     * 容器，不新增一层 UI。怎么排版只看扩展名（见 `isMarkdownPath`）：文档
     * 走 markdown，代码与日志留在等宽原样。
     */
    const showRemoteTextPreview = (filePath: string) => {
      const name = filePath.split(/[\\/]/).pop() || filePath;
      // 解析成绝对路径再发：弹层里的 markdown 相对链接要以它为基准往下走
      // （`IdeContextPreview` 的 `filePath`），相对路径当初被拒绝也会让链条断在
      // 第二次点击上。
      const absolute = toAbsoluteFilePath(filePath, workdir) ?? filePath;
      void requestTextPreview(props.vscode, absolute).then((result) => {
        if ("error" in result) {
          setIdePreview({ title: "看不了这份文件", content: result.error });
          return;
        }
        const markdown = isMarkdownPath(absolute);
        setIdePreview({
          title: name,
          content: result.content,
          markdown,
          // 文档走排版、其余走等宽 + 高亮；判据只决定**怎么显示**，不影响
          // 「能不能读」（那是宿主按内容判的）。
          codePath: markdown ? undefined : absolute,
          filePath: absolute,
          ...describeTextPreview(result),
        });
      });
    };

    /**
     * 远控 Web 页点任意一个路径：图片走取图、其余走取文本。分流只看扩展名——
     * 那是「该请求哪条通道」的呈现判断，真正的判型在宿主侧各自做（图片按解码
     * 出的容器、文本按字节是不是文本），页面不替宿主下结论。
     */
    const showRemoteFilePreview = (filePath: string) => {
      // `isImageFileExtension` 收的是**不带点**的扩展名（宿主侧那份字典），不是
      // 整个路径——传路径进去永远 false，图片会被错送进文本通道。
      const ext = filePath.slice(filePath.lastIndexOf(".") + 1).toLowerCase();
      if (isImageFileExtension(ext)) {
        showRemoteImagePreview(filePath);
        return;
      }
      showRemoteTextPreview(filePath);
    };

    /**
     * 工具块头 / Write 块预览在远控页的去处：解析成绝对路径后走同一条读取通道。
     * 相对路径用**页面手里的 workdir** 拼——它与工具块头相对化的基准是同一个值
     * （`toRelativePath(x, workdir)`），所以拼回去一定还是宿主写的那一份；换成
     * 别的锚点反而会在 AI `cd` 过之后指错文件。
     */
    const previewInsteadOfOpen = (path: string) => {
      if (!path) return;
      showRemoteFilePreview(toAbsoluteFilePath(path, workdir) ?? path);
    };

    /**
     * 交付路径（`SendUserFile` 结果）的点击分流，三档都与消息正文里的同名路径同源
     * （spec core/send-user-file-tool.md「用户故事：点击…」）：
     *
     * - 文本：`openFile`（桌面端文件面板 / 插件端 `openFile` RPC）；
     * - 图片：桌面端走面板内联图，插件端走 `previewImage`；
     * - 其余：只有「文件就在这台机器上」时交给系统默认程序 —— `onOpenFileExternal`
     *   由 ChatApp 按 host 类型下发（本机 / WSL 才有）；SSH 会话的文件在另一台
     *   机器上，远控页更没有，两种情况都不给入口，免得点了落进空处；
     * - 可执行：任何情况下都不发打开请求，点击只把原因摊开（宿主侧另有闸门）。
     */
    const deliveredFileClick = (
      file: DeliveredFile,
    ): (() => void) | undefined => {
      if (!canOpenFile) {
        // 远控页：没有编辑器也没有文件面板，只有按需读取（文本 / 图片）。
        return file.kind === "other"
          ? undefined
          : () => showRemoteFilePreview(file.path);
      }
      if (file.kind === "other") {
        if (props.onOpenFileExternal) {
          return () => props.onOpenFileExternal?.(file.path);
        }
        // 桌面端 SSH 会话：系统 opener 打开的是本机路径，那上面没有这个文件。
        if (isDesktopHost()) return undefined;
        // 插件端：openFile 的降级链（showTextDocument → vscode.open）本来就叫
        // VS Code 自己决定怎么开，远端扩展宿主同样成立。
        return () => openFile(file.path);
      }
      if (file.kind === "image" && !isDesktopHost()) {
        return () =>
          props.vscode.postMessage({
            command: "previewImage",
            path: file.path,
          });
      }
      return () => openFile(file.path);
    };

    const getAttachedImages = () => {
      const images: Array<{ data: string; filename?: string }> = [];
      message.blocks?.forEach((block) => {
        if (block.type === "image" && block.imageUrls) {
          block.imageUrls.forEach((url) => {
            images.push({ data: url, filename: `图片 ${images.length + 1}` });
          });
        } else if (block.type === "tool" && block.images) {
          block.images.forEach((img) => {
            images.push({
              data: img.data,
              filename: `图片 ${images.length + 1}`,
            });
          });
        }
      });
      return images;
    };

    // Link routing is a desktop-host feature: localhost links open in
    // the preview pane, everything else goes to the system browser. plugin hosts
    // keep their native link handling, so bail BEFORE any preventDefault.
    // File-path links (specs/ui/file-path-links.md) are routed on ALL hosts:
    // desktop opens the file panel (via onOpenFile), plugin hosts open the file
    // natively via the openFile RPC — same channel as Read/Write tool headers.
    const handleContentClick = (e: React.MouseEvent) => {
      const target = e.target as Element | null;
      // 代码块右上角的复制按钮（spec ui/message-rendering-system.md「助手消息
      // 代码块的复制按钮」）：注入的按钮不是 React 节点，点击靠这里的事件委托
      // 接住。先于链接判定——按钮不在链接里，但代码块里的 URL 链接是它的兄弟。
      const copyButton = target?.closest?.("button.md-code-copy");
      if (copyButton) {
        e.preventDefault();
        void copyCodeBlockText(copyButton);
        return;
      }
      const fileLink = target?.closest?.("a.file-path-link");
      if (fileLink) {
        e.preventDefault();
        const text = fileLink.textContent || "";
        const parsed = detectFilePathToken(text);
        // 其它通道生成的链接文案必然是绝对路径，识别不出就什么都不做是它们的
        // 既有语义。**图片语法降级链**（spec ui/markdown-images.md 场景 1）是唯一
        // 的例外：模型写的相对路径（`screenshots/before.png`）本身就该按会话
        // workdir 拼绝对。没有 workdir 时按原样交给宿主（宿主按自己的 cwd 解析）。
        const resolved = parsed
          ? resolveFilePathMatch(parsed)
          : fileLink.classList.contains(MARKDOWN_IMAGE_LINK_CLASS)
            ? (toAbsoluteFilePath(text, workdir) ?? text)
            : null;
        if (resolved) {
          // 远控 Web 页没有编辑器也没有文件面板，但它有两条按需读取通道：
          // 图片走取图、其余走取文本（见 showRemoteFilePreview）。分流只按
          // 扩展名，判型在宿主侧。
          if (isRemotePageHost()) {
            showRemoteFilePreview(resolved);
          } else {
            openFile(resolved, parsed?.startLine, parsed?.endLine);
          }
        }
        return;
      }
      if (window.waveHostType !== "desktop") return;
      const anchor = target?.closest?.("a");
      const href = anchor?.getAttribute("href");
      if (!href) return;
      e.preventDefault();
      if (isLocalhostUrl(href) && props.onOpenPreview) {
        props.onOpenPreview(href);
      } else {
        props.vscode.postMessage({ command: "openExternal", url: href });
      }
    };

    const renderMarkdownContent = (content: string, index: number) => {
      const parsed = parseMarkdownWithMermaid(content);
      return (
        <div
          key={index}
          className="message-content-container"
          onClick={handleContentClick}
          // 破图兜底（spec ui/markdown-images.md 场景 12-14）：正文是
          // dangerouslySetInnerHTML，只能靠容器上的捕获阶段监听接住 <img> 的
          // error（error 不冒泡）。
          ref={attachBrokenImageFallback}
        >
          {parsed.elements.map((element, elIndex) =>
            element.type === "mermaid" ? (
              <MermaidRenderer
                key={element.id || `mermaid-${index}-${elIndex}`}
                content={element.content}
              />
            ) : (
              <div
                key={`html-${index}-${elIndex}`}
                className="message-content markdown-content"
                dangerouslySetInnerHTML={{
                  __html: element.content,
                }}
              />
            ),
          )}
        </div>
      );
    };

    const renderShellIO = (toolBlock: ToolBlock) => {
      const stage = toolBlock.stage;

      // Parse the command from parameters. AI-invoked bash calls carry JSON
      // (`{"command": "..."}`); bash-mode blocks carry the bare command string.
      let command = "";
      let hasValidCommand = false;
      try {
        if (toolBlock.parameters) {
          const params = JSON.parse(toolBlock.parameters);
          if (params && typeof params === "object") {
            command = params.command || "";
            hasValidCommand = !!command;
          }
        }
      } catch {
        // Not JSON — fall through to the raw parameters below.
      }
      if (!hasValidCommand) {
        command = toolBlock.compactParams || toolBlock.parameters || "";
        hasValidCommand = !!command;
      }

      // Only render shell-specific content if we have a valid command and appropriate stage
      if ((stage === "running" || stage === "end") && hasValidCommand) {
        // 输出首尾的空行是终端回显的残留，不该变成输出区里多出来的空行；
        // 但首行缩进要留住（缩进是排版的语义），所以用 stripBlankEdges 而不是 trim。
        // 先归一 `\r\n`：输出里带 CR 时行尾的 \r 会留成看不见的字符。
        const result = stripBlankEdges(
          (toolBlock.result || toolBlock.shortResult || "").replace(
            /\r\n?/g,
            "\n",
          ),
        );
        // 命令按 shell 语法着色（specs/ui/message-rendering-system.md「Bash 工具
        // 命令行的语法高亮」）：所有 shell 工具（Bash / PowerShell）与 bash 模式的
        // `!` 命令都落在这里，含输出与只有命令两种形态共用这一份 HTML。
        // PowerShell 先按纯文本转义——hljs 没有 powershell 语法，"用 bash 着色器
        // 硬染" 会把 `-Param`、`$var:` 染成错的颜色，不如不着色。
        const commandHtml =
          toolBlock.name === BASH_TOOL_NAME
            ? highlightBashCommandBody(command)
            : escapeHtml(command);

        if (result) {
          // Show both input and output if result is present (even if running)
          return (
            <div className="bash-command-unified" onClick={handleContentClick}>
              <div className="bash-command-input">
                <span
                  className="bash-command"
                  dangerouslySetInnerHTML={{ __html: commandHtml }}
                />
              </div>
              {/* 输出中的裸 http(s) URL 与文件路径链接化（见
                  specs/ui/markdown-links.md 与 specs/ui/file-path-links.md），
                  点击路由复用 handleContentClick：desktop 上 localhost → 预览
                  面板、其余 → 系统浏览器；插件端保持原生链接处理；路径走 openFile，
                  远控页则按需读取内容（specs/remote/remote-web.md「点消息里的文件
                  路径看内容」）。 */}
              {/* tabIndex（F-10 / WCAG 2.1.1）：max-height 120 + overflow-y:auto
                  是可滚动区域，键盘用户需能聚焦后用方向键翻看完整输出。
                  仅桌面端注入——焦点环样式只存在于 `[data-host="desktop"]` 层。 */}
              <div
                className="bash-command-output"
                tabIndex={isDesktopHost() ? 0 : undefined}
                // 命令输出不剥 ANSI（specs/core/bash-tools.md「ANSI 颜色
                // 代码」）：颜色在这里渲染成 ansi-* 样式，其余终端控制序列
                // 丢弃，链接化仍在可见文本上做。
                dangerouslySetInnerHTML={{ __html: linkifyAnsiText(result) }}
              />
            </div>
          );
        } else {
          // 输出还没到：同一张卡片，只是缺下半截。外壳必须留着——桌面端的卡片
          // 配色（气泡面 / 内边距 / 12px 圆角）挂在 `.bash-command-unified` 上，
          // 裸输入行会落回代码面，于是同一张卡在输出到达那一刻换一次底色。
          return (
            <div className="bash-command-unified">
              <div className="bash-command-input">
                <span
                  className="bash-command"
                  dangerouslySetInnerHTML={{ __html: commandHtml }}
                />
              </div>
            </div>
          );
        }
      }

      // For all other cases, return null (no additional content)
      return null;
    };

    /**
     * `REPL` 的结果骨架，读 `ToolBlock.data`（形状由 SDK 的
     * `tools/resultData/repl.ts` 声明，对齐 CC EvalTool 的 outputSchema）。
     *
     * 这里**不**解析 `result` 文本：那份文本是给模型读的 `<repl-output>` 标记，
     * 元素里装的是任意脚本文本（脚本可以 `self.log("<log>")`），按它反解会把
     * 「日志」与「结果」切错，而且错得无声——用户不会知道看到的那段是哪一段。
     * 渲染要的每一段都从 `data` 直接取。
     */
    const renderReplIO = (toolBlock: ToolBlock) => {
      // 脚本来自入参；streaming 阶段参数是半截 JSON，读不出来就落回通用渲染。
      let code = "";
      try {
        const params = toolBlock.parameters
          ? (JSON.parse(toolBlock.parameters) as Record<string, unknown>)
          : null;
        if (params && typeof params === "object") {
          const raw = params.code;
          if (typeof raw === "string") code = raw;
        }
      } catch {
        code = "";
      }
      // 脚本首尾的空行与输出同一条规则：模型给的 `code` 常以 `\n` 开头（真实转录里
      // 3.4% 的调用带前导换行、43% 带尾换行），`pre-wrap` 下脚本区顶上/底下就是
      // 实打实一整行空白（specs/ui/message-rendering-system.md 场景 18）。只剥首尾
      // 空行，内部换行与首行缩进逐字节保留；数据侧不改，转录里仍是模型原文。
      code = stripBlankEdges(code);
      if (!code) return null;

      const data =
        toolBlock.data && typeof toolBlock.data === "object"
          ? (toolBlock.data as Record<string, unknown>)
          : null;
      // 没有 `data` 只可能是 #3062 之前的转录、或没同步产物的宿主。那时结果正文
      // 里还是 `<repl-output>` 原文，接管就等于把标签打到屏幕上——留给通用渲染。
      if (!data && toolBlock.stage !== "running") return null;

      const logs = Array.isArray(data?.stdout)
        ? data.stdout.filter((line): line is string => typeof line === "string")
        : [];
      // 一股流一段（`self.log` 的每一条），与 SDK 渲染器同一取法。
      //
      // 首尾空行只在这一层剥：流里的 `\n` 是真实数据（`repl.ts` 的 stdout 就是
      // 流的原文），但元素边缘那一行在 `pre-wrap` 下会渲染成实打实的空行。判据
      // 仍是 `logs.length`——纯空行流剥完归零也照样画输出区，它确实产出了一段空的流。
      const logText = stripBlankEdges(logs.join("\n"));
      const rawResult = typeof data?.result === "string" ? data.result : "";
      // `undefined` 是没有 `return` 的脚本序列化出来的样子，读作「没有返回值」。
      const resultText =
        rawResult && rawResult !== "undefined"
          ? stripBlankEdges(rawResult)
          : "";
      // 宿主注记（不是控制台 stderr）。SDK 的渲染器给每条加 `[stderr] ` 前缀
      // （`repl.ts` 的 logParts），这里跟着加，用户与模型看到的是同一份文本。
      const stderr = Array.isArray(data?.stderr)
        ? data.stderr.filter((line): line is string => typeof line === "string")
        : [];
      const stderrText = stripBlankEdges(
        stderr.map((line) => `[stderr] ${line}`).join("\n"),
      );
      const dispatched = data?.asyncDispatched === true;
      const evalId = typeof data?.evalId === "number" ? data.evalId : undefined;
      const contextReset = data?.contextReset === true;

      const notice = dispatched
        ? evalId === undefined
          ? "脚本没有启动"
          : `已派发 #${evalId}，脚本在后台运行`
        : contextReset
          ? "这是一个新的 REPL 上下文，之前脚本的变量与定时器已不在"
          : "";

      const codeHtml = highlightReplCodeBody(code);
      const input = (
        <div className="bash-command-input">
          <span
            className="bash-command"
            dangerouslySetInnerHTML={{ __html: codeHtml }}
          />
        </div>
      );

      // 还没有输出时只画脚本（场景 10）：外壳照留，理由与 Bash 那份相同。
      // 判据用 `logs.length` 而不是 `logText`：剥完首尾空行后归零的空流仍然是
      // 「脚本产出了一段空的流」，与「什么也没产出」不是同一件事。
      if (logs.length === 0 && !stderrText && !resultText && !notice) {
        return <div className="bash-command-unified repl-block">{input}</div>;
      }

      return (
        <div
          className="bash-command-unified repl-block"
          onClick={handleContentClick}
        >
          {input}
          {/* 输出区的链接化与终端配色沿用 Bash 那条通道：`$` 命令模板的输出真的
              带 ANSI（specs/core/bash-tools.md「ANSI 颜色代码」），而地址与文件
              路径是给人点的。 */}
          <div
            className="bash-command-output"
            tabIndex={isDesktopHost() ? 0 : undefined}
          >
            {logs.length > 0 && (
              <div
                dangerouslySetInnerHTML={{ __html: linkifyAnsiText(logText) }}
              />
            )}
            {stderrText && (
              <div
                dangerouslySetInnerHTML={{
                  __html: linkifyAnsiText(stderrText),
                }}
              />
            )}
            {resultText && (
              <div className="repl-result">
                <span className="repl-result-arrow">=&gt;</span>{" "}
                <span
                  dangerouslySetInnerHTML={{
                    __html: linkifyAnsiText(resultText),
                  }}
                />
              </div>
            )}
            {notice && <div className="repl-notice">{notice}</div>}
          </div>
        </div>
      );
    };

    const renderToolBlock = (toolBlock: ToolBlock, index: number) => {
      // Default tool rendering for all tools (including Bash)
      const compactInfo =
        toolBlock.stage === "streaming"
          ? toolBlock.parameters
            ? String(toolBlock.parameters).slice(-30)
            : ""
          : toolBlock.compactParams || "";
      const toolStatusColor = getToolStatusColor(toolBlock);
      // 已后台化的工具行是本轮任务在消息流里唯一还看得见的东西，所以行尾就是
      // 进后台任务面的入口（spec task-background-execution.md「从工具行进入
      // 后台任务详情」）。只在任务仍在本会话列表里时给：重开会话后的历史消息
      // 留着 `backgroundTaskId`，但那个任务已经不在了，点了只会落到空处。
      const backgroundTaskId = toolBlock.backgroundTaskId;
      const backgroundTaskEntry =
        backgroundTaskId && onOpenBackgroundTask && hasBackgroundTask
          ? hasBackgroundTask(backgroundTaskId)
            ? backgroundTaskId
            : null
          : null;
      // ── 紧凑档（spec ui/compact-transcript.md）──
      // foldable：只有四类重工具折叠；其它工具只是不再把结果铺在工具行下方。
      const compact = compactTranscript;
      const foldKey = toolBlock.id ?? `index-${index}`;
      const foldable = compact && isCompactFoldTool(toolBlock.name);
      const hasError = !!(toolBlock as unknown as Record<string, unknown>)
        .error;
      // 默认折叠，失败也不例外（场景 7）：失败与否由工具行上的状态词表达，
      // 错误块与 Bash 输出、diff 一样属于「点开才看」的详情。
      const expanded = compactFolds[foldKey] ?? false;
      // 状态标记（场景 10）。进行中 = 参数在流 / 工具在执行，与圆点那套档位同源；
      // 紧凑档里进行中只是一颗**不带颜色**的转圈、成功什么都不加，颜色只留给失败
      // 那一个词（对齐 CC 桌面端：它也只有失败态上色，进行态靠 -ing 动词区分）。
      const running =
        toolBlock.stage === "start" ||
        toolBlock.stage === "streaming" ||
        toolBlock.stage === "running";
      const failed = !running && (hasError || toolBlock.success === false);
      // 四类重工具的行首标识是动词短语，只有「在跑 / 跑完了」两种词形（场景 10）。
      const verbForm = compact
        ? compactToolVerb(toolBlock.name, running ? "running" : "done")
        : null;
      // 例外：模型写了 description 时那句话已经是完整的句子，动词让位，行首就是摘要
      // 那一句（场景 10）。只对动词表里的工具有效 —— 没有动词的工具，行首的工具名是
      // 它唯一的身份，不能被摘要顶掉。
      const descriptionLabel =
        verbForm !== null && toolCallHasDescription(toolBlock.parameters);
      const compactVerb = descriptionLabel ? null : verbForm;
      // 扫光（见下）要照抄这一行读出来的那句话：下面几支 JSX 拼出来的可见文字等价于
      // 这几个字符串，这里算一份同样的给替身用（替身只能是纯文本 —— 照抄一份带
      // `.tool-compact-verb` 的节点会让按类名取元素的地方看到两个）。
      const compactHead = compactVerb ?? (toolBlock.name || "Tool");
      // 参数还在流（`stage: "streaming"`）时行首什么都不写 —— 那时工具**还没开始
      // 跑**，写「正在运行命令」是在说它没做的事（用户 2026-12-04：「那个动词显示的
      // 却是运行，感觉很奇怪」）；行尾那截入参自己在长，这本身就是进度。参数一个
      // 字都还没到的极端帧才退回原样，不然这一行会是空的。
      const streamingStage = compact && toolBlock.stage === "streaming";
      const streamingRow = streamingStage && compactInfo !== "";
      const compactLabel = streamingRow
        ? compactInfo
        : descriptionLabel
          ? toolBlock.compactParams || compactInfo
          : compactInfo
            ? `${compactHead} ${compactInfo}`
            : compactHead;
      // 折叠态把工具行以下的内容整体按住 —— 含错误块：收起就是收起。
      const foldDetails = (content: React.ReactNode) =>
        foldable && !expanded ? null : content;
      const toolHeader = (
        <div
          key={index}
          className={compact ? "tool-block tool-block--compact" : "tool-block"}
          // 进行中的视觉信号只有那道扫光（纯装饰、aria-hidden），对读屏就只剩
          // 这一处状态；与 TranscriptOutline / ArtifactsPage 同一个用法。
          aria-busy={compact && running ? "true" : undefined}
        >
          {/* 紧凑档里标识与参数摘要同色：状态不靠染色表达，颜色只留给失败那个词
              （场景 10）。 */}
          <span className="tool-block-text">
            {compact ? null : (
              <>
                <span
                  className="tool-status-dot"
                  style={{ color: toolStatusColor }}
                >
                  ●
                </span>{" "}
              </>
            )}
            {streamingRow ? (
              // 参数还在流：行首不写动词、也不写工具名，整行就是入参那截尾巴
              // （工具这时还没开始跑，写「正在运行命令」是在说它没做的事）。
              <span className="compact-params">{compactInfo}</span>
            ) : descriptionLabel ? (
              // 摘要本身就是那句话：不再补动词/工具名，也不必跟在别的东西后面。
              // 取 `compactParams` 而不是 `compactInfo`：入参还在流的那一帧
              // `compactInfo` 是半截 JSON（"…","description":"跑一次 lint"}），
              // 拿它当整行就成了一行碎片；摘要从 start 阶段起就是 SDK 算好的。
              <span className="tool-compact-verb">{compactLabel}</span>
            ) : (
              <>
                {compactVerb ? (
                  <span className="tool-compact-verb">{compactVerb}</span>
                ) : (
                  toolBlock.name || "Tool"
                )}
                {compactInfo ? (
                  <span className="compact-params"> {compactInfo}</span>
                ) : (
                  ""
                )}
              </>
            )}
            {compact && running && (
              // 进行中：文字上扫一道光（与 Focus 视图那一行同一套画法，见
              // styles/liveSweep.css）。这里**不放**转圈 —— 参数还在流时行尾那几
              // 个字自己在长，参数到齐、工具还在跑时这一道光就是全部信号。
              // 替身是纯视觉的：aria-hidden，读屏只把上面那份正文读一遍。
              <span
                className="live-sweep tool-compact-sweep"
                aria-hidden="true"
              >
                {compactLabel}
              </span>
            )}
          </span>
          {compact && failed && (
            // 失败：唯一带颜色的东西，压在折叠箭头左侧（所有工具同一条规则）。
            <span
              className="tool-compact-status"
              style={{ color: toolStatusColor }}
              data-testid={`tool-compact-failed-${foldKey}`}
            >
              失败
            </span>
          )}
          {/* 折叠箭头紧跟参数摘要（spec 场景 3）：只在紧凑档、只给四类重工具。
              与思考块 / 压缩块 / Focus 折叠卡同一颗图标（QueueChevronIcon）。 */}
          {foldable && !streamingStage && (
            // 参数还在流时这颗箭头没有可展开的东西（详情要等工具跑起来才有），
            // 摆在一截 JSON 尾巴后面只会让人以为点得开。
            <button
              type="button"
              className="tool-fold-toggle"
              aria-expanded={expanded}
              aria-label={expanded ? "收起工具详情" : "展开工具详情"}
              data-testid={`tool-fold-toggle-${foldKey}`}
              onClick={(event) => {
                // 行本身不是可点区域，但这颗按钮在工具容器里：别让点击冒泡到
                // 任何上层手势（复制、折叠）。
                event.stopPropagation();
                setCompactFolds((prev) => ({ ...prev, [foldKey]: !expanded }));
              }}
            >
              <QueueChevronIcon
                className={`tool-fold-chevron${expanded ? " expanded" : ""}`}
              />
            </button>
          )}
          {backgroundTaskEntry && (
            // 行尾这颗入口照 CC 桌面端的样子做成一枚**文本链接**（它那边是
            // 「View live output」），而不是带边框的 chip：同一个位置上，标签感
            // 来自边框和底色，去掉之后它读起来就是这行文字的一部分。
            <button
              type="button"
              className="tool-background-task-link"
              data-testid={`tool-background-task-${backgroundTaskEntry}`}
              aria-label={`查看后台任务 ${backgroundTaskEntry} 的实时输出`}
              onClick={(e) => {
                // 行本身不是可点区域，但这颗按钮在工具容器里：别让点击冒泡到
                // 任何上层手势（复制、折叠）。
                e.stopPropagation();
                onOpenBackgroundTask?.(backgroundTaskEntry);
              }}
            >
              查看实时输出
            </button>
          )}
        </div>
      );

      // Render tool error if it exists (with same style as error blocks)
      const errorContent = (toolBlock as unknown as Record<string, unknown>)
        .error ? (
        <div className="tool-error">
          <pre>
            {String((toolBlock as unknown as Record<string, unknown>).error)}
          </pre>
        </div>
      ) : null;

      // For shell tools, add the command/output block below the header
      if (toolBlock.name && isShellToolName(toolBlock.name)) {
        const shellContent = renderShellIO(toolBlock);
        if (shellContent || errorContent) {
          return (
            <div key={index} className="tool-container">
              {toolHeader}
              {foldDetails(shellContent)}
              {foldDetails(errorContent)}
            </div>
          );
        }
      }

      // `REPL`：脚本与输出挂成与 Bash 相同的卡片（specs/ui/
      // message-rendering-system.md「REPL 工具块的脚本与输出」）。工具行照常保留，
      // 卡片只顶掉原来那行参数摘要。**不**并进上面的 `isShellToolName` ——
      // 那个名单还决定审批弹窗的形态（ConfirmationDialog），而且 `renderShellIO`
      // 只认 `params.command`，脚本的入参是 `code`。
      if (toolBlock.name === REPL_TOOL_NAME) {
        const replContent = renderReplIO(toolBlock);
        if (replContent) {
          return (
            <div key={index} className="tool-container">
              {toolHeader}
              {foldDetails(replContent)}
              {foldDetails(errorContent)}
            </div>
          );
        }
      }

      // For LSP tools, show output with max height and no scrolling
      if (toolBlock.name === LSP_TOOL_NAME) {
        return (
          <div key={index} className="tool-container">
            {toolHeader}
            {!compact && !errorContent && (
              <div className="lsp-output">
                {(toolBlock.shortResult || toolBlock.result || "").trim()}
              </div>
            )}
            {errorContent}
          </div>
        );
      }

      // For file editing tools, show diff below the header only when stage is 'end'
      if (toolBlock.name === WRITE_TOOL_NAME) {
        // During streaming the parameters JSON is incomplete; fall back to the
        // default header which shows the last 30 chars of the raw parameters.
        if (toolBlock.stage === "streaming") {
          return toolHeader;
        }
        const writePreview = !errorContent ? (
          <WriteToolPreview
            toolBlock={toolBlock}
            vscode={props.vscode}
            workdir={workdir}
            onOpenFile={canOpenFile ? openFile : previewInsteadOfOpen}
          />
        ) : null;
        if (compact) {
          // 折叠态只有工具行；展开态显示现有的写入预览（spec 场景 5）。
          return (
            <div key={index} className="tool-container">
              {toolHeader}
              {expanded && writePreview}
              {expanded && errorContent}
            </div>
          );
        }
        return (
          <div key={index} className="tool-container">
            {writePreview}
            {errorContent && toolHeader}
            {errorContent}
          </div>
        );
      }
      if (toolBlock.name === EDIT_TOOL_NAME) {
        if (toolBlock.stage === "streaming") {
          return toolHeader;
        }
        let editFilePath = "";
        try {
          if (toolBlock.parameters) {
            editFilePath = JSON.parse(toolBlock.parameters).file_path || "";
          }
        } catch {
          editFilePath = "";
        }
        const openEditFile = () => {
          if (editFilePath) {
            openFile(editFilePath);
          }
        };
        const editDetails = (
          <>
            <FileToolHeader
              toolBlock={toolBlock}
              filePath={toRelativePath(editFilePath, workdir)}
              onOpenFile={
                canOpenFile
                  ? openEditFile
                  : () => previewInsteadOfOpen(editFilePath)
              }
            />
            {!errorContent && <DiffViewer toolBlock={toolBlock} />}
          </>
        );
        if (compact) {
          // 折叠态只有工具行；展开态显示现有的 diff（spec 场景 5）。
          return (
            <div key={index} className="tool-container">
              {toolHeader}
              {expanded && editDetails}
              {expanded && errorContent}
            </div>
          );
        }
        return (
          <div key={index} className="tool-container">
            {editDetails}
            {errorContent}
          </div>
        );
      }

      // For Read tools, show clickable path with offset/limit suffix (aligned with Write header style)
      if (toolBlock.name === READ_TOOL_NAME) {
        if (toolBlock.stage === "streaming") {
          return toolHeader;
        }
        let filePath = "";
        let displayPath = "";
        let offset: number | undefined;
        let limit: number | undefined;
        try {
          if (toolBlock.parameters) {
            const params = JSON.parse(toolBlock.parameters);
            filePath = params.file_path || "";
            offset =
              typeof params.offset === "number" ? params.offset : undefined;
            limit = typeof params.limit === "number" ? params.limit : undefined;
            const relPath = toRelativePath(filePath, workdir);
            displayPath =
              relPath && (offset !== undefined || limit !== undefined)
                ? `${relPath}:${offset !== undefined ? offset : 1}:${limit !== undefined ? limit : 2000}`
                : relPath;
          }
        } catch {
          filePath = "";
        }
        const openReadFile = () => {
          if (filePath) {
            // offset/limit describe the read slice (1-based); jump to it so the
            // panel lands on the same lines the tool actually read.
            openFile(
              filePath,
              offset,
              offset && limit ? offset + limit - 1 : undefined,
            );
          }
        };
        return (
          <div key={index} className="tool-container">
            <FileToolHeader
              toolBlock={toolBlock}
              filePath={displayPath}
              onOpenFile={
                canOpenFile
                  ? openReadFile
                  : () => previewInsteadOfOpen(filePath)
              }
            />
            {!compact && !errorContent && toolBlock.shortResult && (
              <div className="write-tool-stats">{toolBlock.shortResult}</div>
            )}
            {errorContent}
          </div>
        );
      }

      // ReportFindings：/code-review 的结构化清单（spec ui/findings-card.md）。
      // 只有「成功且真拿到了清单」才画卡：卡本身就是全部内容，不再画工具行 ——
      // 工具名被卡头的「代码审查」替代，与 CC 桌面端同形态。运行中、失败、以及
      // `data` 里没有清单数组（老版本转录、只写了文本结果）时落到下面的通用工具
      // 渲染：那时画一张空卡会说成「没有发现问题」，而真实情况是「清单没送到这里」。
      if (toolBlock.name === REPORT_FINDINGS_TOOL_NAME) {
        const reported = readReportedFindings(toolBlock);
        const failed = !!errorContent || toolBlock.success === false;
        if (toolBlock.stage === "end" && !failed && reported.structured) {
          return (
            <div key={index} className="tool-container">
              <FindingsCard
                findings={reported}
                onOpenFile={canOpenFile ? openFile : undefined}
                onSendMessage={props.onSendMessage}
              />
            </div>
          );
        }
      }

      // SendUserFile：把交付的每个文件渲染成一张卡片（spec
      // core/send-user-file-tool.md）。卡片本身就是点击目标，所以高度按手指给
      // （远控页 44px），而不是一行 16px 文本；图标复用文件树那套（FileTypeIcon），
      // 文字只留文件名，绝对路径在 tooltip 里 —— 桌面端 CC 的交付卡片同形态。
      if (toolBlock.name === SEND_USER_FILE_TOOL_NAME) {
        if (toolBlock.stage === "streaming") {
          return toolHeader;
        }
        const delivered = readDeliveredFiles(toolBlock);
        if (errorContent || delivered.files.length === 0) {
          return (
            <div key={index} className="tool-container">
              {toolHeader}
              {errorContent}
            </div>
          );
        }
        return (
          <div key={index} className="tool-container">
            {toolHeader}
            <div className="delivered-files">
              {delivered.caption && (
                <div className="delivered-files-caption">
                  {delivered.caption}
                </div>
              )}
              {delivered.files.map((file) => {
                const onClick = deliveredFileClick(file);
                return (
                  <div
                    key={file.path}
                    className={
                      onClick
                        ? "delivered-file"
                        : "delivered-file delivered-file--plain"
                    }
                    title={file.path}
                    role={onClick ? "button" : undefined}
                    tabIndex={onClick ? 0 : undefined}
                    onClick={onClick}
                    onKeyDown={
                      onClick
                        ? (event) => {
                            if (event.key === "Enter" || event.key === " ") {
                              event.preventDefault();
                              onClick();
                            }
                          }
                        : undefined
                    }
                  >
                    <FileTypeIcon fileName={file.name} size={16} />
                    <span className="delivered-file-name">{file.name}</span>
                    {/* 「打开」提示：只有能点开的那档才有。桌面上常驻占位、hover /
                        键盘焦点才显形（`.delivered-file-hint` 在 Message.css 与
                        host-desktop.css 里两段）；读屏不必念出来，整行已经是
                        role="button"，名字就是它自己的可访问名。 */}
                    {onClick ? (
                      <span className="delivered-file-hint" aria-hidden="true">
                        打开
                      </span>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        );
      }

      // Artifact 工具（发布到创作集）：发布成功后把结果换成一张卡片，卡片上
      // 只有「在浏览器中打开」——artifact 是服务端的 URL，本机没有对应文件。
      // 形态与 Bash 相同：工具行（工具名 + 参数摘要）照常保留，卡片挂在下面；
      // 只顶掉原始结果文本。其余 action（list / read / asset / 评论）与非发布
      // 结果落回下面的通用渲染。
      if (toolBlock.name === ARTIFACT_TOOL_NAME) {
        // 卡片要的键在 `data` 里（issue #3055 阶段 2 起工具只写 `data`）：正文同级
        // 的 `url` / `version`，加上卡片标题 `artifactTitle`。读不到就落回下面的
        // 通用渲染。
        const data = toolBlock.data as Record<string, unknown> | undefined;
        const text = (value: unknown): string =>
          typeof value === "string" && value ? value : "";
        const artifactUrl = text(data?.url);
        if (artifactUrl && toolBlock.stage !== "streaming" && !errorContent) {
          const artifactTitle = text(data?.artifactTitle) || artifactUrl;
          const artifactVersion = text(data?.version);
          const version = artifactVersion
            ? `已发布 · v${artifactVersion}`
            : "已发布";
          return (
            <div key={index} className="tool-container">
              {toolHeader}
              <ArtifactCard
                title={artifactTitle}
                subtitle={version}
                onOpenInBrowser={() =>
                  props.vscode?.postMessage({
                    command: "openExternal",
                    url: artifactUrl,
                  })
                }
              />
            </div>
          );
        }
      }

      // For AskUserQuestion tools, show the user's answers
      if (toolBlock.name === ASK_USER_QUESTION_TOOL_NAME) {
        const result = toolBlock.shortResult || toolBlock.result;
        const qa = parseAskUserResult(result);
        return (
          <div key={index} className="tool-container">
            {toolHeader}
            {!errorContent && result && (
              <div className="tool-result-block">
                {qa ? (
                  qa.map((item, aIndex) => (
                    <div key={aIndex} className="ask-user-result-item">
                      <span
                        className="ask-user-result-q"
                        style={{ whiteSpace: "pre-wrap" }}
                      >
                        {item.question}
                      </span>
                      <span
                        className="ask-user-result-a"
                        style={{ whiteSpace: "pre-wrap" }}
                      >
                        {Array.isArray(item.answer)
                          ? item.answer.join(", ")
                          : typeof item.answer === "object" &&
                              item.answer !== null
                            ? JSON.stringify(item.answer)
                            : String(item.answer)}
                      </span>
                      {item.notes && (
                        <span className="ask-user-result-notes">
                          备注：{item.notes}
                        </span>
                      )}
                    </div>
                  ))
                ) : (
                  <div className="result-raw">{String(result)}</div>
                )}
              </div>
            )}
            {errorContent}
          </div>
        );
      }

      // For ExitPlanMode tools, show the decision
      if (toolBlock.name === EXIT_PLAN_MODE_TOOL_NAME) {
        const result = toolBlock.shortResult || toolBlock.result;
        const resultText =
          typeof result === "string"
            ? result
            : result
              ? JSON.stringify(result)
              : "";

        return (
          <div key={index} className="tool-container">
            {toolHeader}
            {!errorContent && resultText && (
              <div className="tool-result-block">
                <div className="result-item">
                  <div className="result-answer">{resultText}</div>
                </div>
              </div>
            )}
            {errorContent}
          </div>
        );
      }

      // For other tools, show result or shortResult if present.
      // 紧凑档（spec ui/compact-transcript.md 场景 8）：结果正文不再铺开，
      // 只留工具行 —— 工具名与参数摘要足够认出「它做了什么」。
      if (
        !compact &&
        (toolBlock.result || toolBlock.shortResult) &&
        !errorContent
      ) {
        const rawText = (
          toolBlock.shortResult ||
          toolBlock.result ||
          ""
        ).trim();
        const lines = rawText.split("\n");
        return (
          <div key={index} className="tool-container">
            {toolHeader}
            <div className="tool-result-block">
              <div className="result-raw">
                {lines.map((line, i) => (
                  <div key={i} className="result-raw-line">
                    {line}
                  </div>
                ))}
              </div>
            </div>
          </div>
        );
      }

      // For other tools, show error if present
      if (errorContent) {
        return (
          <div key={index} className="tool-container">
            {toolHeader}
            {errorContent}
          </div>
        );
      }

      // For other tools without special content, just return the header
      return toolHeader;
    };

    const renderImageBlock = (imageBlock: ImageBlock, index: number) => {
      if (
        !imageBlock.imageUrls ||
        imageBlock.imageUrls.length === 0 ||
        message.role === "user"
      ) {
        return null;
      }

      const getImageTypeFromUrl = (url: string): string => {
        // Try to determine type from URL extension or default to IMG
        const extension = url.split(".").pop()?.toLowerCase();
        switch (extension) {
          case "png":
            return "PNG";
          case "jpg":
          case "jpeg":
            return "JPG";
          case "gif":
            return "GIF";
          case "webp":
            return "WEBP";
          case "svg":
            return "SVG";
          default:
            return "IMG";
        }
      };

      return (
        <div key={`image-${index}`} className="image-block">
          {imageBlock.imageUrls.map((imageUrl, imgIndex) => (
            <div
              key={`img-${index}-${imgIndex}`}
              className="image-item-message"
            >
              <div className="image-icon">
                <span className="image-type">
                  {getImageTypeFromUrl(imageUrl)}
                </span>
              </div>
              <div className="image-info">
                <span className="image-name">{`Image ${imgIndex + 1}`}</span>
              </div>
            </div>
          ))}
        </div>
      );
    };

    const renderReasoningBlock = (
      reasoningBlock: ReasoningBlock,
      index: number,
    ) => {
      return (
        <ReasoningBlockView
          key={`reasoning-${index}`}
          block={reasoningBlock}
          renderContent={(content) => renderMarkdownContent(content, index)}
        />
      );
    };

    const renderCompactBlock = (compactBlock: CompactBlock, index: number) => (
      <CompactBlockView
        block={compactBlock}
        renderContent={(content) => renderMarkdownContent(content, index)}
      />
    );

    // 右上角动作组两个成员各自的显隐条件（容器在下面统一渲染）。
    const showRewindAction =
      !!onRewindToMessage && isRewindTargetMessage(message) && !isQueued;
    const showBackgroundAction =
      !!onBackgroundCurrentTask &&
      isLastMessage &&
      !isQueued &&
      hasRunningBackgroundableTool(message);

    // 带圆点的块里第一个 / 最后一个是哪个（见 utils/timelineBlocks）。行上据此
    // 打 `timeline-row--first/--last`，替代样式里原先的 `:first-child` /
    // `:last-child`：消息末尾的 `.message-actions` 动作组（回滚 / 转后台，
    // 悬停时才有内容）也是 `.message` 的子元素，会顶掉 `:last-child`，让竖线丢掉
    // 收尾规则、画满整行。
    const timelineBounds = timelineBlockBounds(message.blocks ?? []);

    const renderBlock = (block: MessageBlock, index: number) => {
      let rendered: React.ReactNode = null;
      let wrap = false;
      let dotColor: string | undefined;
      let toolNotice: string | null = null;

      switch (block.type) {
        case "compact":
          // Same color as .compact-dot so the timeline dot matches the in-block dot.
          rendered = renderCompactBlock(block, index);
          wrap = true;
          dotColor =
            "var(--vscode-textLink-foreground, var(--vscode-descriptionForeground))";
          break;
        case "text": {
          const content = block.content || "";
          if (!content.trim()) return null;

          if (message.role === "user") {
            const attachedImages = getAttachedImages();
            const parts = parseMentions(content, attachedImages);

            return (
              <div key={index} className="user-text-block">
                <div className="message-content user-content">
                  {parts.map((part, pIndex) => {
                    if (part.type === "mention") {
                      // 只有 `[imageN]`（粘贴的图片）带 isImage、可点开；`[@file:…]`
                      // 是普通文件引用，图片文件也一样不可点（spec
                      // ui/file-selector.md 场景 1/6）。
                      const onClick = part.isImage
                        ? imageTagOnClick(part.imageData, part.path || "")
                        : undefined;

                      return (
                        <ContextTag
                          key={pIndex}
                          name={
                            part.path
                              ?.replace(/[/\\]$/, "")
                              .split(/[/\\]/)
                              .pop() || ""
                          }
                          path={part.path || ""}
                          isImage={part.isImage}
                          onClick={onClick}
                        />
                      );
                    } else if (part.type === "agent" && part.agentName) {
                      // 子代理点名：气泡里只留标签，点不开（它不是文件）。实际
                      // 委派由 SDK 按正文标记注入提醒完成（spec
                      // multi-agent/subagent.md「显式子代理调用」）。
                      return (
                        <ContextTag
                          key={pIndex}
                          name={part.agentName}
                          path={`agent:${part.agentName}`}
                        />
                      );
                    } else if (part.type === "ide-context" && part.ideContext) {
                      const info = ideContextProviderInfo(part.ideContext);
                      // 弹窗标题用英文名，不用块标题：块标题（「终端输出」）
                      // 是正文首行，两者同名会让弹窗里同一个词出现两次。
                      const title = info?.label ?? part.ideContext;
                      return (
                        <ContextTag
                          key={pIndex}
                          name={info?.label ?? part.ideContext}
                          path={`ide:${part.ideContext}`}
                          onClick={() =>
                            setIdePreview({ title, content: part.content })
                          }
                        />
                      );
                    } else if (part.type === "selection") {
                      const displayName = `${part.fileName}#${part.startLine}-${part.endLine}`;
                      const filePath = part.path || part.fileName || "";
                      return (
                        <ContextTag
                          key={pIndex}
                          name={displayName}
                          path={filePath}
                          onClick={() => {
                            openFile(
                              filePath,
                              part.startLine
                                ? parseInt(part.startLine)
                                : undefined,
                              part.endLine ? parseInt(part.endLine) : undefined,
                            );
                          }}
                        />
                      );
                    } else {
                      return <span key={pIndex}>{part.content}</span>;
                    }
                  })}
                </div>
              </div>
            );
          }

          rendered = renderMarkdownContent(content, index);
          wrap = true;
          dotColor = getStageColor(block.stage);
          break;
        }
        case "notice": {
          // A hook's status line (Claude Code's "warning message"): one muted
          // line for the human, never sent to the model — no markdown, no dot.
          if (block.level !== "error") {
            return (
              <div
                key={index}
                className={`message-content system-message${
                  block.level === "warning" ? " warning" : ""
                }`}
              >
                {block.content}
              </div>
            );
          }
          // R1-F2 (2026-10-27): D-04's split is approved for the plugin host
          // only. Desktop keeps its pre-R1 single <pre>; remote Web keeps the
          // same legacy DOM so the shared renderer doesn't change its layout.
          if (isDesktopHost() || isRemotePageHost()) {
            return (
              <div key={index} className="message-content error">
                <pre>{block.content || ""}</pre>
              </div>
            );
          }
          const parts = splitErrorContent(block.content || "");
          if (parts.length === 0) return null;
          return (
            <div key={index} className="message-content error">
              {parts.map((part, partIndex) =>
                part.role === "explain" ? (
                  <p key={partIndex} className="error-explain">
                    {part.text}
                  </p>
                ) : (
                  <pre key={partIndex} className="error-stack">
                    {part.text}
                  </pre>
                ),
              )}
            </div>
          );
        }
        case "tool": {
          const toolBlock = block as ToolBlock;
          rendered = renderToolBlock(toolBlock, index);
          wrap = true;
          dotColor = getToolStatusColor(block as ToolBlock);
          // 插件在这个工具调用下面贴的一行（`$.ui.notice`，spec「工具行下面的
          // 一行」）：挂在时间线行内部、工具块之后，与工具块同生共死。
          toolNotice = toolBlock.id
            ? (props.modNotices?.[toolBlock.id] ?? null)
            : null;
          break;
        }
        case "image":
          return renderImageBlock(block as ImageBlock, index);
        case "reasoning": {
          // 网关有时把 reasoning_content 下发成一个孤零零的 "\n"（模型声明了
          // reasoning_tokens 却不给真实文本，见 docs/specs/core/stream-content-updates.md
          // 「思考用时展示」的空块回归）——与 text 分支同口径：trim 后为空就不渲染，
          // 不留一个没有内容的折叠壳。
          const reasoningContent = block.content || "";
          if (!reasoningContent.trim()) return null;
          rendered = renderReasoningBlock(block, index);
          wrap = true;
          dotColor = getStageColor(block.stage);
          break;
        }
        default:
          return null;
      }

      if (!wrap || rendered === null) return rendered;

      // The running pulse animation (prototype .design-activity.is-running)
      // only applies while a block is actively streaming/running; outcome
      // states keep the static dot.
      const isRunning =
        block.type === "tool"
          ? block.stage === "running" || block.stage === "streaming"
          : (block.type === "reasoning" || block.type === "text") &&
            block.stage === "streaming";

      return (
        <div
          key={index}
          className={`timeline-row${
            isRunning ? " timeline-row--running" : ""
          }${index === timelineBounds.first ? " timeline-row--first" : ""}${
            index === timelineBounds.last ? " timeline-row--last" : ""
          }`}
          style={
            dotColor
              ? ({ ["--dot-color"]: dotColor } as React.CSSProperties)
              : undefined
          }
        >
          {rendered}
          {toolNotice && (
            <div className="tool-notice" data-testid="tool-notice">
              {toolNotice}
            </div>
          )}
        </div>
      );
    };

    return (
      <div
        className={getMessageClassName()}
        data-message-id={message.id}
        data-role={message.role}
      >
        {message.blocks?.map((block, index) => renderBlock(block, index))}
        {idePreview && (
          <IdeContextPreview
            title={idePreview.title}
            content={idePreview.content}
            markdown={idePreview.markdown}
            note={idePreview.note}
            notice={idePreview.notice}
            codePath={idePreview.codePath}
            filePath={idePreview.filePath}
            // 正文里点到另一个本地文件：留在同一个弹层里换一份（重新走按需读取，
            // 图片再按扩展名分流去取图）。缺这条接管时，一次点击会把整页导航到
            // 静态站点上一个不存在的对象（2026-11-02 报的 NoSuchKey）。
            onOpenFile={showRemoteFilePreview}
            onClose={() => setIdePreview(null)}
          />
        )}
        {/* 右上角动作组：回滚（用户消息）与「把本轮转到后台」（助手消息）共用
            同一个容器——`MessageActionButton` 只出按钮，容器负责钉在右上角与
            悬停显隐（`Message.css` 的 `.message-actions`）。两颗是同一类动作，
            位置、形状、显隐时机完全一致。

            回滚入口只在宿主给了处理器时才渲染。远控页也有处理器了（第二批解禁：
            宿主侧就是桌面端那条「截断对话 + 还原电脑侧工作区文件」的链路），所以
            这里不再区分端 —— 手机上的那次确认由 ChatApp 的对话框负责。

            「把本轮转到后台」只在真的有可后台的工具在跑时出现，且落在最后一条
            消息上：前台任务只可能挂在正在生成的那一轮里——历史消息里即便残留
            未收尾的块，也不该给出一个作用对象已经变了的入口。 */}
        {(showRewindAction || showBackgroundAction) && (
          <div className="message-actions">
            {showRewindAction && (
              <MessageActionButton
                icon="history"
                // 官方矢量（设计师 1110 第 22 轮：「回滚的那个按钮图标用这个 回滚.svg」
                // → 第 23 轮裁定「只换图标、盒不动」）：三端（桌面端 / 插件端 / 远控页）
                // 统一用这颗逆时针回转箭头；盒仍各随自己的 CSS —— 桌面端 24×24·r8、
                // 插件端保持 base 的 26×22·r4。字形 16×16 与 codicon 的内容盒同尺寸，
                // 换它不改变插件端的按钮几何。
                iconSvg={<RewindIcon className="message-action-icon" />}
                label="回滚到此消息"
                testId="rewind-to-message"
                onClick={() => onRewindToMessage?.(message.id!)}
              />
            )}
            {showBackgroundAction && (
              <MessageActionButton
                icon="tasklist"
                // 官方矢量（设计师 1110 第 19 轮：「这个图标用 跳转.svg」）：监视器 +
                // 右向箭头，与面板「后台任务」那颗同一套外形。第 23 轮同样放开到三端
                // （「只换图标、盒不动」）。
                iconSvg={
                  <JumpToBackgroundIcon className="message-action-icon" />
                }
                label="把本轮转到后台"
                testId="background-current-task"
                onClick={onBackgroundCurrentTask!}
              />
            )}
          </div>
        )}
      </div>
    );
  },
  (prev, next) => {
    // Custom comparison for React.memo
    return (
      prev.message === next.message &&
      // 紧凑档（spec ui/compact-transcript.md）决定整条消息怎么渲染：宿主在挂载
      // 之后才下发 configurationData / 快照时，漏比它这几行就停在旧档上不动
      // （实测：开关打开后圆点与结果区照旧）。
      prev.compactTranscript === next.compactTranscript &&
      prev.isQueued === next.isQueued &&
      prev.isLastMessage === next.isLastMessage &&
      prev.onRewindToMessage === next.onRewindToMessage &&
      prev.onBackgroundCurrentTask === next.onBackgroundCurrentTask &&
      // 这两个决定工具行尾那颗「后台任务」入口的显隐：任务被清掉时列表要跟着
      // 收回去，所以不能漏比（两者都是稳定引用，只在任务 id 集合变化时变）。
      prev.onOpenBackgroundTask === next.onOpenBackgroundTask &&
      prev.hasBackgroundTask === next.hasBackgroundTask &&
      // 工具块下面的 notice 只按本消息那些 id 比较：整份 map 一变就重渲全部行太贵。
      (prev.modNotices === next.modNotices ||
        noticeSignature(prev.modNotices, prev.message.blocks) ===
          noticeSignature(next.modNotices, next.message.blocks))
    );
  },
);
Message.displayName = "Message";
