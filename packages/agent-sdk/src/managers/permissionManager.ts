/**
 * Permission Manager for handling tool permission checks
 *
 * This manager provides utilities for checking permissions before tool execution.
 * It implements the permission logic for different modes (default vs bypass) and
 * handles custom callback integration.
 */

import path from "node:path";
import { readFile } from "node:fs/promises";
import { minimatch } from "minimatch";
import type {
  PermissionDecision,
  PermissionDecisionSource,
  ToolPermissionContext,
  PermissionCallback,
  PermissionMode,
} from "../types/permissions.js";
import {
  OPERATION_CANCELLED_BY_USER,
  RESTRICTED_TOOLS,
  USER_INTERACTION_REQUIRED_TOOLS,
} from "../types/permissions.js";
import type { Logger } from "../types/index.js";
import { waitOnHostAnswer } from "../repl/permissionWait.js";
import { entrypointOf } from "../telemetry/entrypoint.js";
import { logOTelEvent } from "../telemetry/events.js";
import { beginUserWait, endUserWait } from "../telemetry/activity.js";
import {
  recordCodeEditDecision,
  type RecordContext,
} from "../telemetry/metrics.js";
import { languageFromPath } from "../telemetry/language.js";
import type { MessageManager } from "./messageManager.js";
import type { ModManager } from "./modManager.js";
import type {
  ModPermissionDeniedReason,
  ModToolCheckDecision,
  ModToolCheckEvent,
} from "../types/mods.js";
import {
  splitBashCommand,
  stripEnvVars,
  stripRedirections,
  hasWriteRedirections,
  getSmartPrefix,
  isDangerousFind,
  hasCommandSubstitution,
  hasProcessSubstitution,
  hasSedInPlace,
  stripGitScopePrefix,
  DANGEROUS_COMMANDS,
  READ_ONLY_COMMANDS,
  PATH_COMMANDS,
  extractPathArgs,
} from "../utils/bashParser.js";
import type { BashLeaf } from "../utils/bashStructure/index.js";
import { analyzeShellCommand } from "../utils/shell/shellCommandAnalysis.js";
import {
  describeDangerousRemoval,
  findDangerousRemoval,
} from "../utils/shell/dangerousRemoval.js";
import { evaluatePowerShellCommand } from "../tools/powershellTool/permissions.js";
import {
  collectCommands,
  parsePowerShellCommand,
} from "../utils/powershellStructure/index.js";
import type { ShellType } from "../utils/shell/shellProvider.js";
import { isPathInside } from "../utils/pathSafety.js";
import { toWindowsPath } from "../utils/path.js";
import {
  AGENT_TOOL_NAME,
  BASH_TOOL_NAME,
  EDIT_TOOL_NAME,
  WRITE_TOOL_NAME,
  READ_TOOL_NAME,
  WORKFLOW_TOOL_NAME,
  isShellToolName,
  shellKindOfTool,
  type ShellToolName,
} from "../constants/tools.js";
import { Container } from "../utils/container.js";
import { ConfigurationService } from "../services/configurationService.js";
import type { WorktreeSession } from "../utils/worktreeSession.js";

/**
 * Tools whose `Tool(<value>)` rule matches a single named argument instead of a
 * command line or a path. Claude Code pre-authorizes calls this way — a
 * `claude-security` plugin lists `Workflow(claude-security:scan)` in its
 * `allowed-tools` — and wave previously matched only Bash and path tools, so
 * every such rule failed silently (spec workflow「调用插件携带的工作流」场景 6).
 * The keys are checked in order; the first non-empty string wins.
 */
const NAMED_ARGUMENT_RULES: Record<string, string[]> = {
  [WORKFLOW_TOOL_NAME]: ["name"],
  [AGENT_TOOL_NAME]: ["subagent_type"],
};

/**
 * One rule may carry several names, comma-separated — the same plugin writes
 * `Agent(claude-security:scan-inventory, claude-security:scan-researcher, …)` to
 * pre-authorize seven subagents at once. Matching the whole pattern against a
 * single value would match none of them (a comma is not a glob), so each entry
 * is tried on its own. A single name is simply a list of one.
 */
function matchesNamedArgument(value: string, pattern: string): boolean {
  return pattern
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .some((entry) => minimatch(value, entry, { dot: true }));
}

const DEFAULT_ALLOWED_RULES = [
  "Bash(git status*)",
  "Bash(git diff*)",
  "Bash(git log*)",
  "Bash(git show*)",
  "Bash(git branch)",
  "Bash(git branch --list*)",
  "Bash(git branch -a*)",
  "Bash(git branch -r*)",
  "Bash(git branch --show-current*)",
  "Bash(git branch --merged*)",
  "Bash(git branch --no-merged*)",
  "Bash(git branch --contains*)",
  "Bash(git branch --no-contains*)",
  "Bash(git branch --verbose*)",
  "Bash(git branch -v*)",
  "Bash(git branch -vv*)",
  "Bash(git tag*)",
  "Bash(git remote*)",
  "Bash(git ls-files*)",
  "Bash(git rev-parse*)",
  "Bash(git config --list*)",
  "Bash(git config -l*)",
  "Bash(git cat-file*)",
  "Bash(git count-objects*)",
  "Bash(echo*)",
  "Bash(ls*)",
  "Bash(find*)",
  "Bash(which*)",
  "Bash(type*)",
  "Bash(hostname*)",
  "Bash(whoami*)",
  "Bash(date*)",
  "Bash(uptime*)",
  "Bash(grep*)",
  "Bash(rg*)",
  "Bash(cat*)",
  "Bash(head*)",
  "Bash(tail*)",
  "Bash(wc*)",
  "Bash(sleep*)",
];

import { logger } from "../utils/globalLogger.js";
import { resolveAdditionalDirectory } from "../utils/additionalDirectoryValidation.js";

export { resolveAdditionalDirectory };

/**
 * Where an answer that came back from the user originated.
 *
 * The host hands back a plain `PermissionDecision`, so the label is read from
 * the shape of the answer: a rule to persist is the only "always" answer the
 * prompt can give; dismissing the prompt has its own message.
 */
function userSourceOf(decision: PermissionDecision): PermissionDecisionSource {
  if (decision.behavior === "allow") {
    return decision.newPermissionRule ? "user_permanent" : "user_temporary";
  }
  return decision.message === OPERATION_CANCELLED_BY_USER
    ? "user_abort"
    : "user_reject";
}

/**
 * 规则（deny / allow 列表）+ 权限模式算出来的**三档**结论，「第二判定源」
 * （spec ecosystem/plugin-mods.md「第二判定源」）。
 *
 * 三档而不是两档，是因为 `ask` 在我们这里的含义是「这张卡片必须弹」：`tool.check`
 * 能把它抬上来，`bypassPermissions` / `dontAsk` 下原本不弹的那条路也照弹。所以
 * 这个形状是**问过人之前**的结论，`ask` 之后才交给 {@link askUserForPermission}。
 */
interface HostVerdict {
  decision: ModToolCheckDecision;
  /** 结论的理由：`deny` 时是规则名、`ask` 时是模式名（同 spec 那一列）。 */
  reason?: string;
  /** 遥测口径（`wave.code_edit_tool.decision` 的 `source`）。 */
  source: PermissionDecisionSource;
  /** `deny` 时：`classic.PermissionDenied` 的四档短码之一。 */
  denyReason?: ModPermissionDeniedReason;
  /** `deny` 时：宿主自己给模型看的那段拒绝文本。 */
  message?: string;
}

/**
 * `tool.check` 判了 `deny` 却没给 `reason` 时，模型读到的那句话（spec：没给就
 * 用一句固定的「被插件拒绝」）。
 */
const PLUGIN_DENIED_MESSAGE =
  "This tool call was denied by a plugin's tool.check hook.";

/** A resolved decision plus where it came from — the latter telemetry-only. */
interface PermissionResolution {
  decision: PermissionDecision;
  source: PermissionDecisionSource;
  /**
   * 只在 `deny` 时有意义：它是哪一档拒绝（`classic.PermissionDenied` 的
   * `reason`，spec「影子事件」）。
   *
   * 省掉时按 `source` 推（见 {@link denyReasonOf}）：规则与安全边界一律算「规则
   * 拒」、用户点的算「用户拒」、没人能答的算「没有审批人」。模式不给问（plan /
   * `dontAsk`）与「没有回调」这两种必须显式给，否则会被推成规则拒。
   */
  denyReason?: ModPermissionDeniedReason;
}

/**
 * `deny` 的 `reason` 兜底：按 `PermissionDecisionSource` 推。
 *
 * `config` 是最常见的那个（实例规则、deny 规则、worktree 安全边界都走它）——
 * 这三者本来就是「规则不许」，所以默认归 `denied_by_rule`；真正属于「模式不给
 * 问」的两条在各自的返回点上显式标注。
 */
function denyReasonOf(
  source: PermissionDecisionSource,
): ModPermissionDeniedReason {
  switch (source) {
    case "user_abort":
    case "user_reject":
      return "user_denied";
    case "unknown":
      return "no_permission_prompt";
    default:
      return "denied_by_rule";
  }
}

export interface PermissionManagerOptions {
  /** Configured permission mode from settings */
  configuredPermissionMode?: PermissionMode;
  /**
   * Session-level bypass authorization (see `captureBypassAuthorization`).
   * Passed explicitly by subagents so they inherit the parent session's value
   * instead of re-deriving it from their own (mid-session) mode.
   */
  bypassAuthorization?: boolean;
  /** Allowed rules from settings */
  allowedRules?: string[];
  /** Denied rules from settings */
  deniedRules?: string[];
  /**
   * Rules that must reach the user even when something else would auto-allow
   * the call. Judge after the deny rules and before every automatic allow
   * (`allow` rules, `bypassPermissions`, `acceptEdits`, and a tool's own
   * session-scoped shortcut).
   */
  askRules?: string[];
  /** Instance-specific allowed rules (from AgentOptions) */
  instanceAllowedRules?: string[];
  /** Instance-specific denied rules (from AgentOptions) */
  instanceDeniedRules?: string[];
  /** Additional directories considered part of the Safe Zone */
  additionalDirectories?: string[];
  /** Instance-specific additional directories (from AgentOptions, session-level) */
  instanceAdditionalDirectories?: string[];
  /** System additional directories (persistent across reloads) */
  systemAdditionalDirectories?: string[];
  /** Path to the current plan file */
  planFilePath?: string;
  /**
   * 这一份判定属于哪个子代理（`tool.check` 的 `e.agentId`）。
   *
   * 只有子代理容器里的那一份会带：主会话的调用上这个字段不出现 —— 插件据此认
   * 出「这次调用是哪个子代理发起的」。
   */
  agentId?: string;
  /** Optional logger */
  logger?: Logger;
}

/**
 * 确认屏上一次最多带多少字符的旧文件内容。
 *
 * 这份内容只为了让人看清「即将被覆盖的是什么」，不是给模型用的：几十万字符的
 * 文件在卡片里读 diff 没有意义，而整份原文要随 permission 请求过一遍 JSON-RPC
 * 到 webview。超了就当作没有，确认屏回到「整份都是新增」。
 */
export const MAX_CONFIRMATION_OLD_CONTENT_CHARS = 200_000;

export class PermissionManager {
  private configuredPermissionMode?: PermissionMode;
  /**
   * Session-level bypass authorization: the permission mode in effect when the
   * session was created was `bypassPermissions`. Frozen at session start, so a
   * later mode switch (or config reload) can never grant it. Its only effect is
   * that plan mode skips permission checks instead of re-asking — mirroring
   * Claude Code's `isBypassPermissionsModeAvailable`. `undefined` = not
   * captured yet (subagents get an explicit value instead).
   */
  private bypassAuthorization?: boolean;
  private allowedRules: string[] = [];
  private deniedRules: string[] = [];
  private askRules: string[] = [];
  private instanceAllowedRules: string[] = [];
  private instanceDeniedRules: string[] = [];
  private temporaryRules: string[] = [];
  /**
   * Deny rules that live for one turn, registered by whatever is running now —
   * today a skill's `disallowed-tools`. The counterpart of `temporaryRules`
   * (which is the same idea for allow rules) and cleared with it, so a skill's
   * ban does not outlive the turn that declared it: Claude Code's own wording
   * for the field is "tools removed from the model while this file is active …
   * cleared when the user sends the next message".
   */
  private temporaryDeniedRules: string[] = [];
  private additionalDirectories: string[] = [];
  private instanceAdditionalDirectories: string[] = [];
  private systemAdditionalDirectories: string[] = [];
  private planFilePath?: string;
  private readonly agentId?: string;
  private hasExitedPlanMode: boolean = false;
  private needsPlanModeExitAttachment: boolean = false;
  private workdir?: string;
  private worktreeName?: string;
  private mainRepoRoot?: string;
  private onConfiguredPermissionModeChange?: (mode: PermissionMode) => void;
  private _logger?: Logger;

  /**
   * 刚判完、还没被取走的权限结论，按 tool_use id 存。
   *
   * 内置工具是在**自己的 execute 里**来问权限的，判完只把 `PermissionDecision`
   * 拿走 —— `ToolManager` 完全看不到这次拒绝。而这条调用的遥测记录要说出「是谁
   * 说不」，所以工具把 `toolCallId` 带进检查，记录再用同一个 id 把结论取走
   * （`takePermissionDecision`），取走即删。
   */
  private permissionDecisions = new Map<
    string,
    { source: PermissionDecisionSource; decision: "accept" | "reject" }
  >();

  constructor(
    private container: Container,
    options: PermissionManagerOptions = {},
  ) {
    this.configuredPermissionMode = options.configuredPermissionMode;
    this.bypassAuthorization = options.bypassAuthorization;
    this.allowedRules = options.allowedRules || [];
    this.deniedRules = options.deniedRules || [];
    this.askRules = options.askRules || [];
    this.instanceAllowedRules = options.instanceAllowedRules || [];
    this.instanceDeniedRules = options.instanceDeniedRules || [];
    this.planFilePath = options.planFilePath;
    this.agentId = options.agentId;
    this._logger = options.logger;
    // Read workdir first so relative additional directories resolve against it.
    this.workdir = this.container.get<string>("CurrentWorkdir");
    this.worktreeName = this.container.get<string | undefined>("WorktreeName");
    this.mainRepoRoot = this.container.get<string | undefined>("MainRepoRoot");
    this.updateAdditionalDirectories(options.additionalDirectories || []);
    for (const dir of options.instanceAdditionalDirectories || []) {
      this.addInstanceAdditionalDirectory(dir);
    }
    for (const dir of options.systemAdditionalDirectories || []) {
      this.addSystemAdditionalDirectory(dir);
    }
  }

  /**
   * Resolve the working directory from the DI container
   */
  private getCurrentWorkdir(): string | undefined {
    return this.container.get<string>("CurrentWorkdir");
  }

  /**
   * Standard attribution of this session's records — the same shape the other
   * managers build, resolved late because a container is wired up around this
   * manager rather than before it. The directory is the session's starting one
   * (`SessionWorkdir`), not the shell-following `CurrentWorkdir`, so a `cd` cannot
   * file these records under another repository.
   */
  private telemetryContext(): RecordContext {
    const messageManager = this.container.get<MessageManager>("MessageManager");
    return {
      sessionId: messageManager?.getSessionId(),
      workdir:
        this.container.get<string>("SessionWorkdir") ??
        this.workdir ??
        this.getCurrentWorkdir(),
      entrypoint: entrypointOf(this.container),
    };
  }

  /**
   * Set a callback to be notified when the effective permission mode changes due to configuration updates
   */
  public setOnConfiguredPermissionModeChange(
    callback: (mode: PermissionMode) => void,
  ): void {
    this.onConfiguredPermissionModeChange = callback;
  }

  /**
   * Update the configured default mode (e.g., when configuration reloads)
   */
  updateConfiguredPermissionMode(permissionMode?: PermissionMode): void {
    const oldEffectiveMode = this.getCurrentEffectiveMode();

    this.configuredPermissionMode = permissionMode;

    const newEffectiveMode = this.getCurrentEffectiveMode();
    if (
      oldEffectiveMode !== newEffectiveMode &&
      this.onConfiguredPermissionModeChange
    ) {
      this.onConfiguredPermissionModeChange(newEffectiveMode);
    }
  }

  /**
   * Get the configured default mode
   */
  public getConfiguredPermissionMode(): PermissionMode | undefined {
    return this.configuredPermissionMode;
  }

  /**
   * Freeze the session-level bypass authorization from the permission mode in
   * effect when the session was created (CLI mode > configured default mode >
   * `default`). No-op once captured, so switching to `bypassPermissions`
   * mid-session does not grant it.
   */
  public captureBypassAuthorization(): void {
    if (this.bypassAuthorization !== undefined) {
      return;
    }
    const sessionMode = this.container.has("PermissionMode")
      ? this.container.get<PermissionMode>("PermissionMode")
      : undefined;
    this.bypassAuthorization =
      this.getCurrentEffectiveMode(sessionMode) === "bypassPermissions";
  }

  /**
   * Whether this session keeps bypass semantics while in plan mode
   */
  public getBypassAuthorization(): boolean {
    return this.bypassAuthorization === true;
  }

  /**
   * Get all currently allowed rules (user-defined)
   */
  public getAllowedRules(): string[] {
    return [...this.allowedRules];
  }

  /**
   * Get all currently denied rules
   */
  public getDeniedRules(): string[] {
    return [...this.deniedRules];
  }

  /**
   * Get all currently ask rules (they force a confirmation the user must see)
   */
  public getAskRules(): string[] {
    return [...this.askRules];
  }

  /**
   * Get all instance-specific allowed rules
   */
  public getInstanceAllowedRules(): string[] {
    return [...this.instanceAllowedRules];
  }

  /**
   * Get all instance-specific denied rules
   */
  public getInstanceDeniedRules(): string[] {
    return [...this.instanceDeniedRules];
  }

  /**
   * Add an instance-level allowed rule (session-level, in-memory only).
   * Unlike addPermissionRule, this does NOT persist to settings.local.json.
   */
  public addInstanceAllowedRule(rule: string): void {
    if (!this.instanceAllowedRules.includes(rule)) {
      this.instanceAllowedRules.push(rule);
    }
  }

  /**
   * Remove an instance-level allowed rule added via addInstanceAllowedRule.
   * Used when a builtin plugin that contributed a helper-script grant is
   * unloaded, so the grant does not outlive the plugin.
   * @returns true if the rule was present
   */
  public removeInstanceAllowedRule(rule: string): boolean {
    const index = this.instanceAllowedRules.indexOf(rule);
    if (index === -1) {
      return false;
    }
    this.instanceAllowedRules.splice(index, 1);
    return true;
  }

  /**
   * Get all additional directories
   */
  public getAdditionalDirectories(): string[] {
    return [...this.additionalDirectories];
  }

  /**
   * Get all instance-specific additional directories (session-level, e.g. the
   * out-of-Safe-Zone confirmation's "allow all edits in <dir>/" answer)
   */
  public getInstanceAdditionalDirectories(): string[] {
    return [...this.instanceAdditionalDirectories];
  }

  /**
   * Get the effective union of additional directories (config + instance, deduplicated).
   * This is the data source for system prompt injection and Safe Zone checks.
   */
  public getEffectiveAdditionalDirectories(): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const dir of [
      ...this.additionalDirectories,
      ...this.instanceAdditionalDirectories,
    ]) {
      if (!seen.has(dir)) {
        seen.add(dir);
        result.push(dir);
      }
    }
    return result;
  }

  /**
   * Get all system additional directories
   */
  public getSystemAdditionalDirectories(): string[] {
    return [...this.systemAdditionalDirectories];
  }

  /**
   * Get all default allowed rules
   */
  public getDefaultAllowedRules(): string[] {
    return [...DEFAULT_ALLOWED_RULES];
  }

  /**
   * Update the allowed rules (e.g., when configuration reloads)
   */
  updateAllowedRules(rules: string[]): void {
    this.allowedRules = rules;
  }

  /**
   * Update the denied rules (e.g., when configuration reloads)
   */
  updateDeniedRules(rules: string[]): void {
    this.deniedRules = rules;
  }

  /**
   * Update the ask rules (e.g., when configuration reloads)
   */
  updateAskRules(rules: string[]): void {
    this.askRules = rules;
  }

  /**
   * Add temporary rules for the current session
   */
  public addTemporaryRules(rules: string[]): void {
    // Deduplicate: the same rule set is registered from more than one place —
    // a skill's `allowed-tools` is applied before its injected commands run and
    // again by the skill tool — and within a turn each extra copy would
    // otherwise accumulate.
    this.temporaryRules = [...new Set([...this.temporaryRules, ...rules])];
  }

  /**
   * Add deny rules for the current turn — a skill's `disallowed-tools`.
   *
   * The counterpart of {@link addTemporaryRules}, and apart from
   * `instanceDeniedRules` (a session-level ban from `AgentOptions.disallowedTools`)
   * for that reason: these must be gone once the turn is over. They are matched
   * in {@link denyVerdict}, i.e. **before** every allow tier, so a tool named in
   * both `allowed-tools` and `disallowed-tools` is denied — the same resolution
   * Claude Code gets by putting the two lists in `alwaysAllowRules` and
   * `alwaysDenyRules` and checking deny first.
   */
  public addTemporaryDeniedRules(rules: string[]): void {
    this.temporaryDeniedRules = [
      ...new Set([...this.temporaryDeniedRules, ...rules]),
    ];
  }

  /**
   * Clear all temporary rules
   */
  public clearTemporaryRules(): void {
    this.temporaryRules = [];
    this.temporaryDeniedRules = [];
  }

  /**
   * Update the additional directories (e.g., when configuration reloads)
   */
  updateAdditionalDirectories(directories: string[]): void {
    this.additionalDirectories = directories.map((dir) =>
      resolveAdditionalDirectory(dir, this.workdir),
    );
  }

  /**
   * Add an instance-level additional directory (session-level, e.g. the
   * out-of-Safe-Zone confirmation's "allow all edits in <dir>/" answer)
   */
  public addInstanceAdditionalDirectory(directory: string): void {
    const resolvedPath = resolveAdditionalDirectory(directory, this.workdir);

    if (!this.instanceAdditionalDirectories.includes(resolvedPath)) {
      this.instanceAdditionalDirectories.push(resolvedPath);
    }
  }

  /**
   * Add a system-level additional directory that is persistent across configuration reloads
   */
  public addSystemAdditionalDirectory(directory: string): void {
    const resolvedPath = resolveAdditionalDirectory(directory, this.workdir);

    if (!this.systemAdditionalDirectories.includes(resolvedPath)) {
      this.systemAdditionalDirectories.push(resolvedPath);
    }
  }

  /**
   * Remove a system-level additional directory (idempotent). Used when a
   * settings.json change revokes a privilege that was granted at construction
   * time — e.g. turning auto-memory off removes its directory from the safe
   * zone (core/agent-config.md scenario 6).
   */
  public removeSystemAdditionalDirectory(directory: string): void {
    const resolvedPath = resolveAdditionalDirectory(directory, this.workdir);
    this.systemAdditionalDirectories = this.systemAdditionalDirectories.filter(
      (dir) => dir !== resolvedPath,
    );
  }

  /**
   * Set the current plan file path
   */
  public setPlanFilePath(path: string | undefined): void {
    this.planFilePath = path;
  }

  /**
   * Get the current plan file path
   */
  public getPlanFilePath(): string | undefined {
    return this.planFilePath;
  }

  public setHasExitedPlanMode(value: boolean): void {
    this.hasExitedPlanMode = value;
  }

  public hasExitedPlanModeInSession(): boolean {
    return this.hasExitedPlanMode;
  }

  public setNeedsPlanModeExitAttachment(value: boolean): void {
    this.needsPlanModeExitAttachment = value;
  }

  public getNeedsPlanModeExitAttachment(): boolean {
    return this.needsPlanModeExitAttachment;
  }

  /**
   * Public wrapper for isInsideSafeZone to check if a path is in the safe zone
   */
  public isPathInSafeZone(targetPath: string): boolean {
    return this.isInsideSafeZone(targetPath).isInside;
  }

  /**
   * Is this path one a `cd` may persist into? This is Claude Code's "working
   * directories": the session workdir plus the directories the user added
   * explicitly (config `additionalDirectories`, session approval).
   *
   * System additional directories are deliberately excluded. They exist so the
   * agent can read and write auto-memory files without a prompt; treating them
   * as a place to park the shell let `cd ~/.wave/projects/<repo>/memory`
   * persist, after which every relative path and every injected skill command
   * ran in the memory directory instead of the project (a `/commit-*` skill
   * then failed with git exit 128). Claude Code resets the shell cwd there.
   */
  public isPathInWorkingDirectory(targetPath: string): boolean {
    return this.isInsideSafeZone(targetPath, undefined, {
      includeSystemDirectories: false,
    }).isInside;
  }

  /**
   * The directories that make up the Safe Zone, as paths rather than as a
   * predicate. Needed by the removal guard, which asks the reverse question —
   * "does this target *contain* one of them" — and cannot invert
   * {@link isInsideSafeZone} to get it.
   *
   * Same effective workdir rule as `isInsideSafeZone`: the session's current
   * workdir wins over the one the tool call carries.
   */
  public getSafeZoneRoots(workdir?: string): string[] {
    const roots = [
      this.workdir || workdir,
      ...this.additionalDirectories,
      ...this.instanceAdditionalDirectories,
      ...this.systemAdditionalDirectories,
    ].filter((root): root is string => typeof root === "string" && !!root);
    return [...new Set(roots.map((root) => path.resolve(toWindowsPath(root))))];
  }

  /**
   * Check if a path is inside the Safe Zone (workdir + additionalDirectories)
   */
  private isInsideSafeZone(
    targetPath: string,
    workdir?: string,
    options?: { includeSystemDirectories?: boolean },
  ): { isInside: boolean; resolvedPath: string } {
    const effectiveWorkdir = this.workdir || workdir;

    // Convert MSYS/git-bash style paths (/c/Users/...) to native Windows form
    // so `cd /c/...` and file args resolve correctly on win32 instead of
    // becoming bogus C:\c\... paths that never match the Safe Zone.
    const normalizedTarget = toWindowsPath(targetPath);
    const normalizedWorkdir = effectiveWorkdir
      ? toWindowsPath(effectiveWorkdir)
      : undefined;

    // Resolve the target path relative to effectiveWorkdir if it's not absolute
    const absolutePath =
      normalizedWorkdir && !path.isAbsolute(normalizedTarget)
        ? path.resolve(normalizedWorkdir, normalizedTarget)
        : path.resolve(normalizedTarget);

    // Check workdir
    if (
      effectiveWorkdir &&
      isPathInside(absolutePath, toWindowsPath(effectiveWorkdir))
    ) {
      return { isInside: true, resolvedPath: absolutePath };
    }

    // Check additional directories
    for (const dir of this.additionalDirectories) {
      if (isPathInside(absolutePath, toWindowsPath(dir))) {
        return { isInside: true, resolvedPath: absolutePath };
      }
    }

    // Check instance additional directories
    for (const dir of this.instanceAdditionalDirectories) {
      if (isPathInside(absolutePath, toWindowsPath(dir))) {
        return { isInside: true, resolvedPath: absolutePath };
      }
    }

    // Check system additional directories (permission-only grants — see
    // isPathInWorkingDirectory for why a `cd` must not settle there)
    if (options?.includeSystemDirectories !== false) {
      for (const dir of this.systemAdditionalDirectories) {
        if (isPathInside(absolutePath, toWindowsPath(dir))) {
          return { isInside: true, resolvedPath: absolutePath };
        }
      }
    }

    return { isInside: false, resolvedPath: absolutePath };
  }

  /**
   * Get the current effective permission mode for tool execution context
   */
  getCurrentEffectiveMode(cliPermissionMode?: PermissionMode): PermissionMode {
    return this.resolveEffectivePermissionMode(cliPermissionMode);
  }

  /**
   * Resolve the effective permission mode based on CLI override and configured default
   */
  resolveEffectivePermissionMode(
    cliPermissionMode?: PermissionMode,
  ): PermissionMode {
    // CLI override takes highest precedence
    if (cliPermissionMode !== undefined) {
      return cliPermissionMode;
    }

    // Use configured default mode if available
    if (this.configuredPermissionMode !== undefined) {
      return this.configuredPermissionMode;
    }

    // Fall back to system default
    return "default";
  }

  /**
   * Check if a tool execution requires permission and handle the authorization flow
   * Called by individual tools after validation/diff, before real operation
   *
   * This is the single point where a permission decision lands: every tool that
   * asks for one comes through here, so it is also where the decision is
   * counted (`wave.code_edit_tool.decision` — edit tools only, see
   * `recordCodeEditDecision`).
   */
  async checkPermission(
    context: ToolPermissionContext,
  ): Promise<PermissionDecision> {
    // 三段落：规则 + 模式先算出结论（不碰人）→ 第二判定源 `tool.check` 换掉它
    // → 结论是 `ask` 才去找人。顺序是 spec「第二判定源」定的：插件能多问一次或
    // 多拒一次，但只在这张卡片弹出来之前 —— 弹过了再收紧就等于用户白按了一次。
    const host = await this.resolvePermission(context);
    const verdict = await this.applyToolCheck(context, host);
    const resolution =
      verdict.decision === "ask"
        ? // `dontAsk` / `bypassPermissions` 下宿主原本不弹卡；插件抬成 `ask` 就走
          // 到这里，卡片照弹（spec 用户故事场景 4）。
          await this.askUserForPermission(
            context,
            verdict.reason === host.reason ? undefined : verdict.reason,
          )
        : this.resolutionFrom(host, verdict);
    const { decision, source } = resolution;

    recordCodeEditDecision(
      {
        decision: decision.behavior === "allow" ? "accept" : "reject",
        source,
        toolName: context.toolName,
        language: languageFromPath(
          typeof context.toolInput?.file_path === "string"
            ? context.toolInput.file_path
            : undefined,
        ),
      },
      this.telemetryContext(),
    );

    // `tool_decision`（spec `enterprise/opentelemetry.md`「可感知的失败里，
    // 只有工具执行有遥测出口」）：权限这一层的结论单独成一条记录，取值
    // `accept` / `reject` 与字段名都是 Claude Code 的。放在这个唯一收口里，
    // 规则、模式、没人能答、用户点了拒绝四条路径才不会各漏一条。
    //
    // 同一个 `tool_use` 只报一次：重试会再走一遍 `checkPermission`，而这时
    // `permissionDecisions` 里已经有它的结论（CC 用同一张 `toolDecisions` 表
    // 去重）。失败记录里也带 `decision_source` / `decision_type`，两条记的是
    // 同一件事的不同侧面 —— 这条说「谁说不」，那条说「这次调用成没成」。
    if (
      context.toolCallId &&
      !this.permissionDecisions.has(context.toolCallId)
    ) {
      logOTelEvent(
        "tool_decision",
        {
          decision: decision.behavior === "allow" ? "accept" : "reject",
          source: source ?? "unknown",
          tool_name: context.toolName,
          tool_use_id: context.toolCallId,
        },
        this.telemetryContext(),
      ).catch(() => {}); // Non-blocking
    }

    // 影子事件 `classic.PermissionDenied`（spec「影子事件」）：判定落到 deny
    // 之后报一次。放在这个唯一收口里而不是每条拒绝分支上 —— 规则、模式、没人能
    // 答、用户点了拒绝最后都经过这里，漏一条就等于某个插件永远收不到。
    if (decision.behavior === "deny") {
      this.notifyPermissionDenied(context, resolution);
    }

    if (context.toolCallId) {
      this.permissionDecisions.set(context.toolCallId, {
        source: source ?? "unknown",
        decision: decision.behavior === "allow" ? "accept" : "reject",
      });
      // 没人来取的那些（工具在 execute 之外问的权限、或在飞时被取消）不能一直
      // 堆着：一张小表，超了丢最老的。真正的调用都在同一次 execute 里取走。
      if (this.permissionDecisions.size > 64) {
        const oldest = this.permissionDecisions.keys().next().value;
        if (oldest !== undefined) this.permissionDecisions.delete(oldest);
      }
    }

    return decision;
  }

  /**
   * 取走这次调用的权限结论，取完不留。
   *
   * `undefined` = 这次调用没问过权限（不需要审批的工具）。记录侧据此决定带不
   * 带 `decision_source` / `decision_type`：没有决策就不该编一个出来。
   */
  takePermissionDecision(
    toolCallId: string,
  ):
    | { source: PermissionDecisionSource; decision: "accept" | "reject" }
    | undefined {
    const found = this.permissionDecisions.get(toolCallId);
    if (found) this.permissionDecisions.delete(toolCallId);
    return found;
  }

  /**
   * 把「问过人之前」的三档结论落成一份最终结果。
   *
   * `allow` / `deny` 两条不需要人：`deny` 的模型侧文本优先用插件的 `reason`
   * （spec 场景 3），插件没说才保留宿主自己那段 —— 于是「插件把结论换成 deny 但
   * 没给理由」的调用拿到的拒绝文本与没有这个钩子时逐字相同（场景 2b）。
   */
  private resolutionFrom(
    host: HostVerdict,
    verdict: HostVerdict,
  ): PermissionResolution {
    if (verdict.decision === "allow") {
      return { decision: { behavior: "allow" }, source: verdict.source };
    }
    const pluginReason =
      verdict.reason === host.reason ? undefined : verdict.reason;
    return {
      decision: {
        behavior: "deny",
        message: pluginReason ?? host.message ?? PLUGIN_DENIED_MESSAGE,
      },
      source: verdict.source,
      // `classic.PermissionDenied` 的 `reason` 只由宿主自己定：插件的理由落在
      // 模型读到的那段文本上，不改这个短码（spec 场景 3）。
      denyReason: host.denyReason,
    };
  }

  /**
   * 第二判定源（spec「第二判定源」）：把宿主已经算出来的结论交给 `tool.check`
   * 链，拿回一个替换用的结论。
   *
   * 三个方向都算数（含放宽）由 `ModManager.dispatchToolCheck` 兑现；这里只负责
   * 「宿主结论 → 插件结论 → 最终结果/卡片」这一段。没接 ModManager（单测、老宿
   * 主）就原样用宿主的结论。
   */
  private async applyToolCheck(
    context: ToolPermissionContext,
    host: HostVerdict,
  ): Promise<HostVerdict> {
    const modManager = this.container.has("ModManager")
      ? this.container.get<ModManager>("ModManager")
      : undefined;
    if (!modManager || typeof modManager.dispatchToolCheck !== "function") {
      return host;
    }
    const event: ModToolCheckEvent = {
      tool: context.toolName,
      tool_use_id: context.toolCallId ?? "",
      input: context.toolInput ?? {},
      decision: host.decision,
      ...(host.reason === undefined ? {} : { reason: host.reason }),
      // 主会话的调用上这个键不出现（不是空串），插件据此分辨是谁发起的。
      ...(this.agentId === undefined ? {} : { agentId: this.agentId }),
      // 只读是「工具自己报了」：不在 `RESTRICTED_TOOLS` 里的工具就是这一个口径。
      // 不是只读时不出现这个键，而不是给 `false`（spec 明确要求）。
      ...(this.isRestrictedTool(context.toolName) ? {} : { isReadOnly: true }),
    };
    let result: { decision: ModToolCheckDecision; reason?: string };
    try {
      result = await modManager.dispatchToolCheck(event);
    } catch (error) {
      // 钩子抛错 / 超时：CC 给 `tool.check` 的兜底结果就是
      // `{ decision: "deny", reason }` —— 一个守卫坏了不能等于放行。
      // `ModManager` 内部已经逐 mod 兜过一层，这里是它自己炸了时的最后一档。
      const message = error instanceof Error ? error.message : String(error);
      logger?.warn("tool.check 链失败，按拒绝处理", {
        toolName: context.toolName,
        error: message,
      });
      return {
        decision: "deny",
        reason: `tool.check hook chain failed: ${message}`,
        source: host.source,
        denyReason: host.denyReason,
      };
    }
    logger?.debug("tool.check verdict", {
      toolName: context.toolName,
      host: host.decision,
      verdict: result.decision,
    });
    // 「本身就是提问」的工具（AskUserQuestion / ExitPlanMode 那几种）没有「不问
    // 就跑」的形态：放宽成 allow 会让它去执行一个没有答案的提问。所以这一类只接
    // 收紧（插件仍能拒），放宽按宿主的 `ask` 走。
    const relaxedPastAsk =
      result.decision === "allow" &&
      (USER_INTERACTION_REQUIRED_TOOLS as readonly string[]).includes(
        context.toolName,
      );
    if (relaxedPastAsk) {
      logger?.debug("tool.check 想放宽一个必须问人的工具，按 ask 走", {
        toolName: context.toolName,
      });
    }
    return {
      ...host,
      decision: relaxedPastAsk ? host.decision : result.decision,
      reason: relaxedPastAsk ? host.reason : (result.reason ?? host.reason),
    };
  }

  /**
   * 影子事件 `classic.PermissionDenied`（spec「影子事件」）：一次工具调用被拒
   * 之后，只读、不阻塞。
   *
   * `reason` 是四档短码（见 {@link ModPermissionDeniedReason}）：插件据此区分
   * 「规则不许」与「用户刚拒了」—— 后者才值得弹一条提示让人重试。
   */
  private notifyPermissionDenied(
    context: ToolPermissionContext,
    resolution: PermissionResolution,
  ): void {
    if (!this.container.has("ModManager")) return;
    const modManager =
      this.container.get<import("./modManager.js").ModManager>("ModManager");
    if (!modManager) return;
    modManager.notifyMods("classic.PermissionDenied", {
      tool_name: context.toolName,
      tool_input: context.toolInput ?? {},
      tool_use_id: context.toolCallId ?? "",
      reason: resolution.denyReason ?? denyReasonOf(resolution.source),
    });
  }

  /**
   * Hand one request to the host's user-facing callback (the CLI dialog, the
   * phone, an SDK host) and turn its answer into a resolution. The single exit
   * for every path that has to reach a person — an automatic allow here would
   * strand the caller with an answer nobody gave.
   *
   * `cardReason` 是插件给的「为什么还要问一次」（`tool.check` 抬成 `ask` 时的那
   * 句 reason），作为卡片上的一行提示带下去；宿主自己决定问的时候没有这一行。
   */

  /**
   * `Write` 覆盖已有文件时，把原文附到 permission 上下文上，让确认屏显示真实
   * 差异 —— 这张卡正是用户决定「要不要覆盖」的地方，只给新增行等于没让他看。
   *
   * 只在真要问用户时读：被规则 / 模式直接放行的路径一次 IO 都不多花。读不到
   * （新建文件、目录、权限不足）就不带字段，确认屏照旧按新增渲染。
   */
  private async withWriteOldContent(
    context: ToolPermissionContext,
  ): Promise<ToolPermissionContext> {
    if (context.toolName !== WRITE_TOOL_NAME) return context;
    if (context.oldContent !== undefined) return context;
    const filePath = context.toolInput?.file_path;
    if (typeof filePath !== "string" || filePath === "") return context;
    // 与写工具同一套解析：相对路径按会话 workdir 补全，MSYS 路径转成原生形式。
    const { resolvedPath } = this.isInsideSafeZone(
      filePath,
      context.toolInput?.workdir as string | undefined,
    );
    try {
      const content = await readFile(resolvedPath, "utf-8");
      if (content.length > MAX_CONFIRMATION_OLD_CONTENT_CHARS) {
        return context;
      }
      return { ...context, oldContent: content };
    } catch {
      return context;
    }
  }

  private async askUserForPermission(
    context: ToolPermissionContext,
    cardReason?: string,
  ): Promise<PermissionResolution> {
    // 收窄到局部常量：`await` 之后再读属性上的收窄会作废（属性可能被改）。
    const canUseToolCallback = context.canUseToolCallback;
    if (!canUseToolCallback) {
      logger?.warn(
        "No permission callback provided for restricted tool in default mode",
        {
          toolName: context.toolName,
        },
      );
      return {
        decision: {
          behavior: "deny",
          message: [
            `Tool '${context.toolName}' requires permission approval. No permission callback configured.`,
            // The card's warning is the only explanation the model would have
            // seen; keep it when the answer has to be no, otherwise "denied"
            // with no reason reads as a transient glitch and invites another
            // attempt through a different tool.
            context.warning,
          ]
            .filter(Boolean)
            .join(" "),
        },
        source: "unknown",
        denyReason: "no_permission_prompt",
      };
    }

    // The confirmation dialog is the user's time, not the agent's: close the
    // session's active-time interval while it is up, so a prompt answered
    // half an hour later does not read as half an hour of work.
    const telemetry = this.telemetryContext();
    beginUserWait(telemetry);
    try {
      // Write 覆盖已有文件时补上原文，让卡片能显示真实差异（新建文件不带）。
      const promptContext = await this.withWriteOldContent(context);
      // 等用户作答期间，外层若是一次 REPL 嵌套调用，会把该调用的看门狗与
      // 询问模式墙钟冻住（Claude Code 的 `holdWhileHostIsAsked`——等人的时间
      // 不算脚本预算）；不是嵌套调用时这是空操作。
      const answered = await waitOnHostAnswer(() =>
        canUseToolCallback(
          // 一行插件给的提示走 `warning` 这条现成的通道（宿主把它画在卡片上）；
          // 不动调用方那份 context。
          cardReason === undefined
            ? promptContext
            : { ...promptContext, warning: cardReason },
        ),
      );
      if (answered.behavior !== "allow") {
        logger?.debug("Custom callback returned decision", {
          toolName: context.toolName,
          decision: answered,
        });
      }
      // A `source` on the answer is telemetry plumbing (the PermissionRequest
      // hook labels itself); it does not belong on the decision a tool sees.
      const { source, ...decision } = answered;
      return { decision, source: source ?? userSourceOf(decision) };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      logger?.error("Error in permission callback", {
        toolName: context.toolName,
        error: errorMessage,
      });
      return {
        decision: {
          behavior: "deny",
          message: "Error in permission callback",
        },
        source: "unknown",
        // 回调本身炸了：没人给出答案，与「没有审批人」同一档。
        denyReason: "no_permission_prompt",
      };
    } finally {
      endUserWait(telemetry);
    }
  }

  /**
   * Resolve the decision itself, plus where it came from. Split from
   * {@link checkPermission} so every path out carries its source and the
   * recording happens exactly once.
   *
   * Returns the **three-valued** {@link HostVerdict}: nothing here reaches the
   * user. `ask` means "this needs a person"; whether that card is actually shown
   * (and with what note) is decided afterwards by `tool.check`.
   */
  private async resolvePermission(
    context: ToolPermissionContext,
  ): Promise<HostVerdict> {
    // 0. Deny rules first - Deny always takes precedence
    const denied = this.denyVerdict(context);
    if (denied) {
      return denied;
    }

    // 1. Tools whose whole point is the user's answer go straight to the person.
    // This is Claude Code's step 1e (`permissions.ts`: "Tool requires user
    // interaction even in bypass mode") and it sits *before* every automatic
    // allow below, not only before `bypassPermissions`: a skill's
    // `allowed-tools` almost always lists `AskUserQuestion`, and letting that
    // rule approve it returned `{}` — an empty answer nobody gave — while
    // `ExitPlanMode` would leave plan mode without the user's approval.
    // Deny rules above still win, exactly as in CC (1d precedes 1e).
    if (
      (USER_INTERACTION_REQUIRED_TOOLS as readonly string[]).includes(
        context.toolName,
      )
    ) {
      // 这几种工具**就是**那次提问本身，一律要走人这一关。它照样过 `tool.check`
      // —— 插件能拒掉，但放宽不到 `allow`（见 `applyToolCheck` 里那一档）。
      return {
        decision: "ask",
        reason: "requires-user-interaction",
        source: "config",
      };
    }

    // Check worktree safety for Write and Edit tools — unconditional safety
    // check, applied regardless of permission mode (same as the
    // USER_INTERACTION_REQUIRED_TOOLS gate: bypassPermissions skips the
    // confirmation, not the safety check).
    // Support both CLI -w sessions (container-registered) and EnterWorktree mid-session
    // (per-agent WorktreeSession stored in this session's container)
    const worktreeSession = this.container.get<WorktreeSession | null>(
      "WorktreeSession",
    );
    const effectiveWorktreeName =
      this.worktreeName || worktreeSession?.worktreeName;
    const effectiveWorkdir = this.workdir || worktreeSession?.worktreePath;
    const effectiveMainRepoRoot =
      this.mainRepoRoot || worktreeSession?.repoRoot;

    if (
      effectiveWorktreeName &&
      effectiveMainRepoRoot &&
      effectiveWorkdir &&
      (context.toolName === WRITE_TOOL_NAME ||
        context.toolName === EDIT_TOOL_NAME)
    ) {
      const targetPath = context.toolInput?.file_path as string | undefined;
      if (targetPath) {
        const absoluteTargetPath = path.resolve(effectiveWorkdir, targetPath);
        const isInsideMainRepo = isPathInside(
          absoluteTargetPath,
          effectiveMainRepoRoot,
        );
        const isInsideWorktree = isPathInside(
          absoluteTargetPath,
          effectiveWorkdir,
        );

        // Allow the plan file even if outside worktree
        if (this.planFilePath) {
          const absolutePlanPath = path.resolve(this.planFilePath);
          if (absoluteTargetPath === absolutePlanPath) {
            // Fall through — plan file is allowed
          } else if (isInsideMainRepo && !isInsideWorktree) {
            logger?.warn("Worktree safety violation", {
              toolName: context.toolName,
              targetPath,
              worktreeName: effectiveWorktreeName,
              mainRepoRoot: effectiveMainRepoRoot,
              workdir: effectiveWorkdir,
            });
            return {
              decision: "deny",
              message: `Access denied: You are currently in a worktree session ("${effectiveWorktreeName}"). Modifying files in the main repository (outside the worktree) is not allowed. Please only modify files within the worktree directory: ${effectiveWorkdir}`,
              reason: "worktree-scope",
              source: "config",
            };
          }
        } else if (isInsideMainRepo && !isInsideWorktree) {
          logger?.warn("Worktree safety violation", {
            toolName: context.toolName,
            targetPath,
            worktreeName: effectiveWorktreeName,
            mainRepoRoot: effectiveMainRepoRoot,
            workdir: effectiveWorkdir,
          });
          return {
            decision: "deny",
            message: `Access denied: You are currently in a worktree session ("${effectiveWorktreeName}"). Modifying files in the main repository (outside the worktree) is not allowed. Please only modify files within the worktree directory: ${effectiveWorkdir}`,
            reason: "worktree-scope",
            source: "config",
          };
        }
      }
    }

    const sandboxAutoAllows =
      this.isBashShellContext(context) &&
      context.permissionMode !== "plan" &&
      context.toolInput?.sandboxed === true &&
      this.isSandboxAutoAllowEnabled();

    // 1.4 Built-in hard stop on deleting the directory the session works in.
    // Same band as `permissions.ask` and for the same reason: it sits after the
    // deny tiers and before every automatic allow, so an allow rule, the sandbox
    // shortcut, `acceptEdits` and `bypassPermissions` cannot approve it — which
    // is exactly the property Claude Code gives its dangerous-removal check
    // (`classifierApprovable: false`; see `docs/specs/core/tool-permission-system.md`
    // 「删除自身工作目录的内建硬闸」). The judgment itself is
    // {@link findDangerousRemoval}: pure path arithmetic, no notion of a repo.
    const dangerousRemoval = this.dangerousRemovalVerdict(context);
    if (dangerousRemoval) return dangerousRemoval;

    // 1.5 `permissions.ask`: the user asked to be the one deciding this call, so
    // it runs after the deny tiers and before every automatic allow — `allow`
    // rules, the sandbox shortcut below, `bypassPermissions`, `acceptEdits`, and
    // a tool's own session-scoped shortcut (which a tool consults through
    // {@link checkRuleBasedPermissions}). One exception, aligned with Claude
    // Code: a rule naming the whole tool gives way to the sandbox shortcut,
    // because the OS boundary already covers every call of it; a rule naming one
    // shape of call (`Bash(git push*)`) keeps asking. The card never offers to
    // persist the call — the person asked to be asked.
    const askedByRule = this.askVerdict(context);
    if (askedByRule && !(askedByRule.toolLevel && sandboxAutoAllows)) {
      logger?.info("Permission must be confirmed by rule", {
        toolName: context.toolName,
        rule: askedByRule.verdict.reason,
      });
      context.hidePersistentOption = true;
      return askedByRule.verdict;
    }
    // Sandboxed Bash skips the prompt: the OS boundary is the control, so the
    // person no longer has to be the control. Two conditions keep this honest —
    // the Bash tool reports `sandboxed: true` only after the runtime actually
    // came up for *this* command (not merely "sandbox.enabled is set"), and the
    // deny rules at step 0 have already won. Plan mode keeps asking: a sandboxed
    // command can still write inside the worktree, which plan mode forbids.
    if (sandboxAutoAllows) {
      return { decision: "allow", source: "config" };
    }

    // If bypassPermissions mode — or plan mode in a session that was authorized
    // to bypass at creation time — always allow.
    // Worktree safety check above runs unconditionally, so bypass never skips it;
    // tools that require user interaction never reach here (step 1 above).
    if (this.bypassesPermissionChecks(context)) {
      return { decision: "allow", source: "config" };
    }

    // If acceptEdits mode, allow Edit, Write, and mkdir in safe zone
    if (context.permissionMode === "acceptEdits") {
      const autoAcceptedTools = [EDIT_TOOL_NAME, WRITE_TOOL_NAME];
      if (autoAcceptedTools.includes(context.toolName)) {
        // Enforce Safe Zone for file operations
        const targetPath = context.toolInput?.file_path as string | undefined;
        const workdir = context.toolInput?.workdir as string | undefined;

        if (targetPath) {
          const { isInside, resolvedPath } = this.isInsideSafeZone(
            targetPath,
            workdir,
          );
          if (!isInside) {
            logger?.info(
              "File operation outside the Safe Zone in acceptEdits mode, falling back to manual confirmation",
              {
                toolName: context.toolName,
                targetPath,
                resolvedPath,
              },
            );
            // Fall through to normal permission check flow to trigger confirmation prompt
          } else {
            return { decision: "allow", source: "config" };
          }
        }
      }

      // Special case for mkdir in Bash tool
      if (this.isBashShellContext(context) && context.toolInput?.command) {
        const command = String(context.toolInput.command).trim();
        if (command.startsWith("mkdir ")) {
          const parts = splitBashCommand(command);
          // Check if it's a simple mkdir command (first part is mkdir)
          if (parts.length === 1) {
            const processedPart = stripEnvVars(parts[0]);
            if (processedPart.startsWith("mkdir ")) {
              const args = processedPart.slice(6).trim();
              const pathArgs =
                (args.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || []).filter(
                  (arg) => !arg.startsWith("-"),
                ) || [];

              if (pathArgs.length > 0) {
                const allPathsSafe = pathArgs.every((pathArg) => {
                  const cleanPath = pathArg.replace(/^['"](.*)['"]$/, "$1");
                  const { isInside } = this.isInsideSafeZone(
                    cleanPath,
                    context.toolInput?.workdir as string | undefined,
                  );
                  return isInside;
                });

                if (allPathsSafe) {
                  return { decision: "allow", source: "config" };
                }
              }
            }
          }
        }
      }
    }

    // 1.15 PowerShell commands are read by their own engine.
    //
    // Everything below this point reasons about bash text: `isAllowedByRule`
    // cuts a command with the bash parser and matches `Bash(…)` globs against
    // the whole string, and `PowerShell(Get-ChildItem*)` matching the entire
    // text would happily cover `Get-ChildItem; iex evil`. So a PowerShell
    // command is decided here and does not fall through: the engine's `ask` is
    // the dialog's `ask`, with the pre-filled rule text already on the context.
    if (this.isPowerShellShellContext(context) && context.toolInput?.command) {
      const verdict = await evaluatePowerShellCommand({
        command: String(context.toolInput.command),
        workdir: context.toolInput?.workdir as string | undefined,
        safeZoneRoots: this.getSafeZoneRoots(
          context.toolInput?.workdir as string | undefined,
        ),
        allowedRules: [
          ...this.instanceAllowedRules,
          ...this.temporaryRules,
          ...this.allowedRules,
        ],
        deniedRules: [
          ...this.instanceDeniedRules,
          ...this.deniedRules,
          ...this.temporaryDeniedRules,
        ],
        isInsideSafeZone: (target) =>
          this.isInsideSafeZone(
            target,
            context.toolInput?.workdir as string | undefined,
          ).isInside,
      });

      if (verdict.decision === "allow") {
        return { decision: "allow", source: "config", reason: verdict.reason };
      }

      if (verdict.decision === "deny") {
        return {
          decision: "deny",
          message: verdict.message ?? "This PowerShell command was denied.",
          reason: verdict.reason,
          source: "config",
          denyReason: "denied_by_rule",
        };
      }

      // `ask`: carry what the dialog needs, then let the mode decide who
      // answers. `dontAsk` denies here exactly as step 2.1 would.
      context.suggestedPrefix =
        verdict.suggestedPrefix ?? context.suggestedPrefix;
      if (verdict.hidePersistentOption) context.hidePersistentOption = true;

      if (context.permissionMode === "dontAsk") {
        logger?.info("Restricted tool automatically denied in dontAsk mode", {
          toolName: context.toolName,
        });
        return {
          decision: "deny",
          message: `Tool '${context.toolName}' was automatically denied because 'dontAsk' permission mode is active and no pre-approved rule matches this call.`,
          reason: "dontAsk",
          source: "config",
          denyReason: "denied_by_mode",
        };
      }

      return {
        decision: "ask",
        reason: context.permissionMode,
        source: "config",
      };
    }

    // 1.2 Check if tool call is allowed by persistent or temporary rules
    if (this.isAllowedByRule(context)) {
      // Which source the matching rule came from is not recoverable: the rules
      // are matched as one union, and a chained command's leaves may each hit a
      // different source. Reported as `config`, never guessed at.
      return { decision: "allow", source: "config" };
    }

    // 1.3 If plan mode, allow Read-only tools and Edit/Write for plan file
    if (context.permissionMode === "plan") {
      const writeTools = [EDIT_TOOL_NAME, WRITE_TOOL_NAME];
      if (writeTools.includes(context.toolName)) {
        const targetPath = context.toolInput?.file_path as string | undefined;

        if (this.planFilePath && targetPath) {
          const absoluteTargetPath = path.resolve(targetPath);
          const absolutePlanPath = path.resolve(this.planFilePath);

          if (absoluteTargetPath === absolutePlanPath) {
            return { decision: "allow", source: "config" };
          }
        }

        return {
          decision: "deny",
          message: `In plan mode, you are only allowed to edit the designated plan file: ${this.planFilePath || "not set"}.`,
          reason: "plan",
          source: "config",
          // 不是哪条规则写的，是这个模式本身只许改计划文件。
          denyReason: "denied_by_mode",
        };
      }
    }

    // 2. If not a restricted tool, always allow
    if (!this.isRestrictedTool(context.toolName)) {
      return { decision: "allow", source: "config" };
    }

    // 2.1 If dontAsk mode, auto-deny restricted tools that were not allowed by rules above
    if (context.permissionMode === "dontAsk") {
      logger?.info("Restricted tool automatically denied in dontAsk mode", {
        toolName: context.toolName,
      });
      return {
        decision: "deny",
        message: `Tool '${context.toolName}' was automatically denied because 'dontAsk' permission mode is active and no pre-approved rule matches this call.`,
        reason: "dontAsk",
        source: "config",
        denyReason: "denied_by_mode",
      };
    }

    // 3. This one needs a person: the host's user-facing callback is the only place
    // one can answer (it also carries the no-callback deny for headless callers).
    // Which mode asked is the reason a mod sees on `e.reason`.
    return {
      decision: "ask",
      reason: context.permissionMode,
      source: "config",
    };
  }

  /**
   * The two rule tiers that settle a call on the spot: `deny` wins over
   * everything, `ask` forces a confirmation the person must see. Answers only —
   * no logging, no telemetry, no decision recording — so a tool that
   * short-circuits `checkPermission` can still learn whether a rule objects.
   */
  public checkRuleBasedPermissions(
    context: ToolPermissionContext,
  ): HostVerdict | null {
    const denied = this.denyVerdict(context);
    if (denied) {
      return denied;
    }
    return this.askVerdict(context)?.verdict ?? null;
  }

  /**
   * Modes that answer every card themselves: `bypassPermissions`, and plan mode
   * in a session that was authorized to bypass when it was created. Used by the
   * automatic allow below only — {@link dangerousRemovalVerdict} is deliberately
   * not on this list, so it still asks in these modes.
   */
  private bypassesPermissionChecks(context: ToolPermissionContext): boolean {
    return (
      context.permissionMode === "bypassPermissions" ||
      (context.permissionMode === "plan" && this.getBypassAuthorization())
    );
  }

  /**
   * The built-in refusal to remove the session's own working directory. Bash
   * only: PowerShell's channel answers the same question in its own hard-deny
   * band (`evaluatePowerShellCommand`), where rules already do not reach.
   *
   * `dontAsk` denies instead of asking — a mode whose whole promise is "do not
   * ask me" cannot answer a card, and Claude Code draws the same line.
   * `bypassPermissions` does *not* release it: the question here is not "does a
   * rule approve this call" but "does this call take the whole workspace with
   * it", so it shares a band with the root and home targets and only a person
   * can answer it. Claude Code reaches the same place by keeping the ask for
   * every `bypassImmune` check; `waivableInBypass` there names a separate,
   * off-by-default escape hatch that this implementation does not offer. Wave's
   * "no callback configured" path still turns that `ask` into a deny for
   * headless callers (`wave -p`, SDK hosts without `canUseTool`).
   */
  private dangerousRemovalVerdict(
    context: ToolPermissionContext,
  ): HostVerdict | null {
    if (!this.isBashShellContext(context)) return null;
    const command = context.toolInput?.command;
    if (typeof command !== "string" || !command.trim()) return null;

    const workdir = this.getSafeZoneRoots(
      context.toolInput?.workdir as string | undefined,
    )[0];
    if (!workdir) return null;

    const hit = findDangerousRemoval({
      command,
      workdir,
      protectedRoots: this.getSafeZoneRoots(
        context.toolInput?.workdir as string | undefined,
      ),
    });
    if (!hit) return null;

    const message = describeDangerousRemoval(hit);
    const detail = {
      toolName: context.toolName,
      rule: hit.rule,
      target: hit.target,
      resolved: hit.resolved,
    };

    if (context.permissionMode === "dontAsk") {
      logger?.warn(
        "Refusing to remove the session's working directory",
        detail,
      );
      return {
        decision: "deny",
        message,
        reason: "dangerous-removal",
        source: "config",
        denyReason: "denied_by_mode",
      };
    }

    logger?.warn("Refusing to remove the session's working directory", detail);

    // The card cannot offer "don't ask again": the person is answering for this
    // one command, not for a rule that would approve the next one too.
    context.hidePersistentOption = true;
    context.warning = message;
    return { decision: "ask", reason: "dangerous-removal", source: "config" };
  }

  /**
   * Instance deny rules first, then the configured ones — deny always takes
   * precedence, whichever source wrote it.
   */
  private denyVerdict(context: ToolPermissionContext): HostVerdict | null {
    const instanceRule = this.instanceDeniedRules.find((rule) =>
      this.matchesRule(context, rule),
    );
    if (instanceRule) {
      logger?.warn("Permission denied by instance rule", {
        toolName: context.toolName,
        rule: instanceRule,
      });
      return {
        decision: "deny",
        message: `Access to tool '${context.toolName}' is explicitly denied by instance rule: ${instanceRule}`,
        reason: instanceRule,
        source: "config",
      };
    }

    const rule = this.deniedRules.find((candidate) =>
      this.matchesRule(context, candidate),
    );
    if (rule) {
      logger?.warn("Permission denied by rule", {
        toolName: context.toolName,
        rule,
      });
      return {
        decision: "deny",
        message: `Access to tool '${context.toolName}' is explicitly denied by rule: ${rule}`,
        reason: rule,
        source: "config",
      };
    }

    // Last of the deny tiers, and still ahead of every allow tier: this is what
    // makes a skill's `disallowed-tools` beat its own `allowed-tools`.
    const temporaryRule = this.temporaryDeniedRules.find((candidate) =>
      this.matchesRule(context, candidate),
    );
    if (temporaryRule) {
      logger?.warn("Permission denied by temporary rule", {
        toolName: context.toolName,
        rule: temporaryRule,
      });
      return {
        decision: "deny",
        message: `Access to tool '${context.toolName}' is explicitly denied by rule: ${temporaryRule}`,
        reason: temporaryRule,
        source: "config",
      };
    }

    return null;
  }

  /**
   * The first `permissions.ask` rule the call matches, if any.
   *
   * `toolLevel` says which shape matched: a bare tool name (`Bash`,
   * `Artifact`) covers every call of the tool, so it is the one shape the
   * sandbox shortcut may stand in for; a rule carrying a pattern
   * (`Bash(git push*)`) names one kind of call and always asks.
   *
   * Shell commands are matched per leaf as well as whole, so `cd repo && git
   * push` still hits `Bash(git push*)`.
   */
  private askVerdict(
    context: ToolPermissionContext,
  ): { verdict: HostVerdict; toolLevel: boolean } | null {
    if (this.askRules.length === 0) {
      return null;
    }

    const verdictFor = (rule: string): HostVerdict => ({
      decision: "ask",
      reason: rule,
      source: "config",
    });

    const toolLevelRule = this.askRules.find(
      (rule) => rule === context.toolName,
    );
    if (toolLevelRule !== undefined) {
      return { verdict: verdictFor(toolLevelRule), toolLevel: true };
    }

    const leafContexts = this.shellLeafContexts(context);
    for (const rule of this.askRules) {
      if (
        this.matchesRule(context, rule) ||
        leafContexts.some((leafContext) => this.matchesRule(leafContext, rule))
      ) {
        return { verdict: verdictFor(rule), toolLevel: false };
      }
    }

    return null;
  }

  /**
   * One context per leaf of a shell command, for rules that name a single
   * command inside a chain. Empty when the command cannot be reduced to leaves
   * (fail-closed constructs): those only match whole-command rules.
   */
  private shellLeafContexts(
    context: ToolPermissionContext,
  ): ToolPermissionContext[] {
    if (!isShellToolName(context.toolName)) {
      return [];
    }
    const command = context.toolInput?.command;
    if (typeof command !== "string" || command.length === 0) {
      return [];
    }
    const analysis = analyzeShellCommand(this.shellKindOf(context), command);
    if (analysis.status !== "ok") {
      return [];
    }
    return analysis.leaves.map((leaf) => this.ruleContext(context, leaf.text));
  }

  /**
   * Which shell a shell-tool context drives.
   *
   * `createContext` sets it from the tool name; a context built by hand (tests,
   * hosts, entry points written before the PowerShell tool) falls back to bash
   * so its behaviour is unchanged.
   */
  private shellKindOf(context: ToolPermissionContext): ShellType {
    return context.shellKind ?? "bash";
  }

  /**
   * true when the context is a shell tool driven by bash.
   *
   * Every bash-specific rule below — the sandbox auto-allow, the acceptEdits
   * `mkdir` exception, prefix suggestions, the dangerous-command heuristics —
   * reasons about bash syntax, so it must ask for the shell kind, not merely
   * "is this a shell tool". PowerShell gets its own readers once its parser
   * lands, and until then falls through to the generic ask.
   */
  private isBashShellContext(context: ToolPermissionContext): boolean {
    return (
      isShellToolName(context.toolName) && this.shellKindOf(context) === "bash"
    );
  }

  /**
   * true when the context is a shell tool driven by PowerShell.
   *
   * Used to route the command to its own permission engine before any of the
   * bash-specific reasoning below runs — see step 1.15 in `resolvePermission`.
   */
  private isPowerShellShellContext(context: ToolPermissionContext): boolean {
    return (
      isShellToolName(context.toolName) &&
      this.shellKindOf(context) === "powershell"
    );
  }

  /**
   * `sandbox.autoAllowBashIfSandboxed`, read live so a settings edit lands
   * without restarting the agent.
   */
  private isSandboxAutoAllowEnabled(): boolean {
    const configurationService = this.container.get<ConfigurationService>(
      "ConfigurationService",
    );
    return (
      configurationService?.getCurrentConfiguration()?.sandbox
        ?.autoAllowBashIfSandboxed === true
    );
  }

  /**
   * Determine if a tool requires permission checks based on its name
   */
  isRestrictedTool(toolName: string): boolean {
    return (
      (RESTRICTED_TOOLS as readonly string[]).includes(toolName) ||
      toolName.startsWith("mcp__")
    );
  }

  /**
   * Check if a tool is completely denied by name in instance or global rules
   */
  public isToolDenied(toolName: string): boolean {
    // Check instance-specific denied rules
    if (this.instanceDeniedRules.includes(toolName)) {
      return true;
    }

    // Check global denied rules
    if (this.deniedRules.includes(toolName)) {
      return true;
    }

    return false;
  }

  /**
   * Helper method to create a permission context for CLI integration
   */
  createContext(
    toolName: string,
    permissionMode: PermissionMode,
    callback?: PermissionCallback,
    toolInput?: Record<string, unknown>,
    toolCallId?: string,
    planContent?: string,
  ): ToolPermissionContext {
    // Derived from the tool name, never from `toolInput`: tool input comes from
    // the model, and the model must not pick the shell whose rules judge it.
    const shellKind = shellKindOfTool(toolName);
    const isBashShell = shellKind === "bash";

    let suggestedPrefix: string | undefined;
    if (isBashShell && toolInput?.command) {
      const command = String(toolInput.command);
      const parts = splitBashCommand(command);
      // Only suggest prefix for single commands to avoid confusion with complex chains
      if (parts.length === 1) {
        const processedPart = stripRedirections(stripEnvVars(parts[0]));
        suggestedPrefix = getSmartPrefix(processedPart) ?? undefined;
      }
    } else if (toolName.startsWith("mcp__")) {
      suggestedPrefix = toolName;
    }

    const context: ToolPermissionContext = {
      toolName,
      permissionMode,
      canUseToolCallback: callback,
      toolInput,
      shellKind,
      suggestedPrefix,
      toolCallId,
      planContent,
    };

    // Set hidePersistentOption for out-of-bounds file operations
    const fileTools = [EDIT_TOOL_NAME, WRITE_TOOL_NAME];
    if (fileTools.includes(toolName)) {
      const targetPath = toolInput?.file_path as string | undefined;
      const workdir = toolInput?.workdir as string | undefined;

      if (targetPath) {
        const { isInside, resolvedPath } = this.isInsideSafeZone(
          targetPath,
          workdir,
        );
        if (!isInside) {
          context.hidePersistentOption = true;
          // Surface the target's directory so the confirmation UI can offer
          // adding it to the session Safe Zone.
          context.outsideSafeZoneDirectory = path.dirname(resolvedPath);
        }
      }
    }

    // Set hidePersistentOption for dangerous or out-of-bounds bash commands
    if (isBashShell && toolInput?.command) {
      const command = String(toolInput.command);
      const workdir = toolInput.workdir as string | undefined;
      const parts = splitBashCommand(command);

      const isDangerous = parts.some((part) => {
        if (hasWriteRedirections(part)) {
          return true;
        }
        // Command/process substitution and sed -i are dangerous (FR-019.5, FR-019.6)
        if (
          hasCommandSubstitution(part) ||
          hasProcessSubstitution(part) ||
          hasSedInPlace(part)
        ) {
          return true;
        }
        const processedPart = stripRedirections(stripEnvVars(part));
        const commandMatch = processedPart.match(/^(\w+)(\s+.*)?$/);
        if (commandMatch) {
          const cmd = commandMatch[1];

          // Check blacklist
          if (DANGEROUS_COMMANDS.includes(cmd)) {
            return true;
          }

          // Check out-of-bounds for cd and path-taking read-only commands
          return this.isOutOfSafeZonePart(part, workdir);
        }
        return false;
      });

      if (isDangerous) {
        context.hidePersistentOption = true;
      }
    }

    return context;
  }

  /**
   * Check if a tool call matches a specific permission rule
   */
  private matchesRule(context: ToolPermissionContext, rule: string): boolean {
    // 1. Simple tool name match (e.g., "Bash", "Write")
    if (rule === context.toolName) {
      return true;
    }

    // 2. Tool with pattern match (e.g., "Bash(rm *)", "Read(**/*.env)")
    // The tool-name group accepts `:`/`.`/`-` so namespaced names stay matchable.
    const match = rule.match(/^([\w.:-]+)\((.*)\)$/);
    if (!match) {
      return false;
    }

    const [, toolName, pattern] = match;
    if (toolName !== context.toolName) {
      return false;
    }

    // Handle shell command rules (`Bash(git status*)`, …). The pattern is
    // matched with bash syntax, so only a bash-driven context may use this
    // branch — a rule named after another shell's tool already returned above.
    if (isShellToolName(toolName) && this.shellKindOf(context) === "bash") {
      const command = String(context.toolInput?.command || "");
      const hasWriteInPattern = hasWriteRedirections(pattern);
      const hasWriteInCommand = hasWriteRedirections(command);

      // If the command has write redirections, it must match a pattern that also has write redirections
      if (hasWriteInCommand && !hasWriteInPattern) {
        return false;
      }

      const processedPart = hasWriteInPattern
        ? stripEnvVars(command)
        : stripRedirections(stripEnvVars(command));
      // For Bash commands, we want '*' to match everything including slashes and spaces
      // minimatch's default behavior for '*' is to not match across directory separators
      // We use a regex to replace '*' with '.*' (match anything)
      const regexPattern = pattern
        .replace(/[.+^${}()|[\]\\?]/g, "\\$&") // Escape regex special chars including ?
        .replace(/\*/g, ".*"); // Replace * with .*
      const regex = new RegExp(`^${regexPattern}$`, "s");
      const matched = regex.test(processedPart);
      if (matched) return true;
      // Leading git global scope flags (e.g. `git -C <path>`) only change the
      // target repository, not the subcommand being run, so rules like
      // Bash(git status*) also cover `git -C <path> status`. The raw command
      // is checked first so path-specific rules (e.g. deny rules on
      // `git -C /secret status`) still match.
      return regex.test(stripGitScopePrefix(processedPart));
    }

    // Handle PowerShell command rules (`PowerShell(Get-ChildItem*)`). PowerShell
    // is case-insensitive, so the whole comparison is; `*` still matches
    // everything. This branch exists for the deny rules that run before the
    // PowerShell engine is reached — the engine does the per-leaf work.
    if (
      isShellToolName(toolName) &&
      this.shellKindOf(context) === "powershell"
    ) {
      const command = String(context.toolInput?.command || "");
      const regexPattern = pattern
        .replace(/[.+^${}()|[\]\\?]/g, "\\$&")
        .replace(/\*/g, ".*");
      return new RegExp(`^${regexPattern}$`, "is").test(command);
    }

    // Handle path-based rules (e.g., "Read(**/*.env)")
    const pathTools = [READ_TOOL_NAME, WRITE_TOOL_NAME, EDIT_TOOL_NAME];
    if (pathTools.includes(toolName)) {
      const targetPath = (context.toolInput?.file_path ||
        context.toolInput?.path) as string | undefined;

      if (targetPath) {
        if (minimatch(targetPath, pattern, { dot: true })) {
          return true;
        }

        // If direct match fails, try matching relative path if targetPath is absolute and pattern is relative
        const currentWorkdir = this.getCurrentWorkdir();
        if (
          path.isAbsolute(targetPath) &&
          !path.isAbsolute(pattern) &&
          currentWorkdir
        ) {
          const relativePath = path.relative(currentWorkdir, targetPath);
          // Ensure the path is not outside the workdir (doesn't start with ..)
          if (
            !relativePath.startsWith("..") &&
            !path.isAbsolute(relativePath)
          ) {
            return minimatch(relativePath, pattern, { dot: true });
          }
        }
      }
    }

    // Handle named-argument rules (e.g., "Workflow(my-plugin:scan)", "Agent(Explore)")
    const argumentKeys = NAMED_ARGUMENT_RULES[toolName];
    if (argumentKeys) {
      const value = argumentKeys
        .map((key) => context.toolInput?.[key])
        .find(
          (candidate): candidate is string =>
            typeof candidate === "string" && candidate.length > 0,
        );
      if (value !== undefined && matchesNamedArgument(value, pattern)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Check if a single bash command part is auto-allowed (read-only and safe).
   * Auto-allowed commands skip the confirmation dialog entirely.
   * FR-019.2 through FR-019.7: read-only commands without write redirections,
   * command substitution, process substitution, or sed -i are auto-allowed.
   */
  private isAutoAllowedPart(part: string, workdir?: string): boolean {
    // Write redirections disqualify (FR-019.4)
    if (hasWriteRedirections(part)) return false;
    // Command substitution $(...) or `...` disqualifies (FR-019.6)
    if (hasCommandSubstitution(part)) return false;
    // Process substitution <(...) or >(...) disqualifies (FR-019.6)
    if (hasProcessSubstitution(part)) return false;

    const processedPart = stripRedirections(stripEnvVars(part));
    const commandMatch = processedPart.match(/^(\w+)(\s+.*)?$/);
    if (!commandMatch) return false;

    const cmd = commandMatch[1];
    const args = commandMatch[2]?.trim() || "";

    // sed -i (in-place edit) disqualifies (FR-019.5)
    if (hasSedInPlace(part)) return false;

    // Read-only commands are auto-allowed (FR-019.2, FR-019.3)
    if (READ_ONLY_COMMANDS.includes(cmd)) {
      // find with dangerous flags (e.g. -exec, -delete) disqualifies
      if (cmd === "find" && isDangerousFind(part)) return false;
      // Path-taking read-only commands must stay within the Safe Zone:
      // accessing a path outside workdir / additional directories
      // disqualifies (aligned with Claude Code's path constraints)
      if (PATH_COMMANDS.includes(cmd)) {
        const pathArgs = extractPathArgs(args);
        if (pathArgs.length > 0) {
          if (!workdir) return false;
          if (
            !pathArgs.every(
              (pathArg) => this.isInsideSafeZone(pathArg, workdir).isInside,
            )
          ) {
            return false;
          }
        }
      }
      return true;
    }

    // cd is not read-only but is safe if all paths are within the Safe Zone
    if (cmd === "cd") {
      if (!workdir) return false;
      const pathArgs =
        (args.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || []).filter(
          (arg) => !arg.startsWith("-"),
        ) || [];
      if (pathArgs.length === 0) return true; // cd without args = current dir
      return pathArgs.every((pathArg) => {
        const cleanPath = pathArg.replace(/^['"](.*)['"]$/, "$1");
        const { isInside } = this.isInsideSafeZone(cleanPath, workdir);
        return isInside;
      });
    }

    return false;
  }

  /**
   * Check whether a bash command part takes path arguments (cd or a
   * path-taking read-only command) that escape the Safe Zone. Used to
   * disqualify auto-allow via DEFAULT_ALLOWED_RULES and to hide the
   * "don't ask again" persistence option for out-of-bounds access.
   */
  private isOutOfSafeZonePart(part: string, workdir?: string): boolean {
    const processedPart = stripRedirections(stripEnvVars(part));
    const commandMatch = processedPart.match(/^(\w+)(\s+.*)?$/);
    if (!commandMatch) return false;
    const cmd = commandMatch[1];
    if (cmd !== "cd" && !PATH_COMMANDS.includes(cmd)) return false;
    const args = commandMatch[2]?.trim() || "";
    const pathArgs = extractPathArgs(args);
    if (pathArgs.length === 0) return false;
    return pathArgs.some(
      (pathArg) => !this.isInsideSafeZone(pathArg, workdir).isInside,
    );
  }

  /**
   * Check if a tool call is allowed by persistent or temporary rules
   */
  private isAllowedByRule(context: ToolPermissionContext): boolean {
    // All allow-rule sources are matched as a union: each part of a chained
    // command only needs to hit at least one rule across all sources, so
    // different parts may be covered by different sources.
    const explicitRules = [
      ...this.instanceAllowedRules,
      ...this.temporaryRules,
      ...this.allowedRules,
    ];

    if (isShellToolName(context.toolName) && context.toolInput?.command) {
      const command = String(context.toolInput.command);
      const workdir = context.toolInput?.workdir as string | undefined;

      // Structure-aware expansion: compound commands and command substitutions
      // are reduced to their leaf simple commands; each leaf is classified
      // exactly like a top-level part of a chained command would be (spec:
      // "复合命令与命令替换的结构感知判定"). The cutting is per shell — see
      // `analyzeShellCommand`.
      const analysis = analyzeShellCommand(this.shellKindOf(context), command);
      if (analysis.status === "ok") {
        if (analysis.leaves.length === 0) return false;
        return analysis.leaves.every((leaf) =>
          this.isBashLeafAllowed(leaf, workdir, context, explicitRules),
        );
      }

      // Fail-closed (heredoc / process substitution / arithmetic / brace /
      // parse failure / eval / trap / … — and any shell without a parser):
      // the command cannot be statically reduced to leaves, so it is never
      // auto-allowed and never matches the built-in default rules. Only an
      // explicit user rule covering the whole command may allow it.
      const wholeContext = {
        ...context,
        toolInput: { ...context.toolInput, command },
      };
      return explicitRules.some((rule) => this.matchesRule(wholeContext, rule));
    }

    // For other tools, check if any rule matches
    const allRules = [...explicitRules, ...DEFAULT_ALLOWED_RULES];
    return allRules.some((rule) => this.matchesRule(context, rule));
  }

  /**
   * Classify one expanded leaf command. Every leaf of a compound command or
   * command substitution is judged with the exact rules used for a plain
   * command, with two structure-aware additions:
   *
   *  - a leaf the parser flagged `unsafe` (a bare reference to a variable whose
   *    value is not statically known, or a command substitution inside the
   *    leaf's own argument words) is never auto-allowed and never matches the
   *    built-in default rules — only an explicit allow rule may cover it;
   *  - `read` (e.g. the condition of `while read …`) only reads stdin, so it
   *    is treated as safe when it carries no redirection of its own.
   */
  private isBashLeafAllowed(
    leaf: BashLeaf,
    workdir: string | undefined,
    context: ToolPermissionContext,
    explicitRules: string[],
  ): boolean {
    // Check for auto-allowed read-only commands (FR-019.2 through FR-019.7)
    if (!leaf.unsafe) {
      if (leaf.command === "read" && !/[<>]/.test(leaf.text)) return true;
      if (this.isAutoAllowedPart(leaf.text, workdir)) return true;
    }

    if (
      explicitRules.some((rule) =>
        this.matchesRule(this.ruleContext(context, leaf.text), rule),
      ) ||
      explicitRules.some((rule) =>
        this.matchesRule(
          this.ruleContext(context, unquotedLeafCommand(leaf)),
          rule,
        ),
      )
    ) {
      return true;
    }

    // Default rules must not auto-allow dangerous variants (write
    // redirections, substitutions, sed -i, dangerous find, out-of-safe-zone
    // paths, bare-unknown-variable / in-word substitution leaves) through
    // broad rules like Bash(echo*) or Bash(cat*)
    const isDangerousVariant =
      leaf.unsafe ||
      hasWriteRedirections(leaf.text) ||
      isDangerousFind(leaf.text) ||
      hasCommandSubstitution(leaf.text) ||
      hasProcessSubstitution(leaf.text) ||
      hasSedInPlace(leaf.text) ||
      this.isOutOfSafeZonePart(leaf.text, workdir);
    if (
      !isDangerousVariant &&
      DEFAULT_ALLOWED_RULES.some((rule) =>
        this.matchesRule(this.ruleContext(context, leaf.text), rule),
      )
    ) {
      return true;
    }

    return !this.isRestrictedTool(context.toolName);
  }

  /** A context whose Bash command is a single part/leaf text. */
  private ruleContext(
    context: ToolPermissionContext,
    command: string,
  ): ToolPermissionContext {
    return {
      ...context,
      toolInput: { ...context.toolInput, command },
    };
  }

  /**
   * Expand a bash command into individual permission rules, filtering out safe commands.
   * Used when saving permissions to the allow list.
   *
   * @param command The full bash command string
   * @param workdir The working directory for path safety checks
   * @returns Array of permission rules in "Bash(cmd)" format
   */
  public expandBashRule(command: string, workdir: string): string[] {
    return this.expandBashShellRule(command, workdir);
  }

  /**
   * Expand a bash command into the permission rules to persist, one per part.
   *
   * PowerShell does not share this path: its rules are expanded per leaf in
   * [`expandPowerShellRule`], which needs the (async) PowerShell parser, so
   * `addPermissionRule` dispatches by shell kind.
   */
  private expandBashShellRule(command: string, workdir: string): string[] {
    const toolName = BASH_TOOL_NAME;

    // Expand compound commands structurally when possible so control-structure
    // keywords (do/done/then/…) never leak into persisted rules. Constructs the
    // parser cannot reduce fall back to the legacy textual part splitter.
    const analysis = analyzeShellCommand("bash", command);
    const parts =
      analysis.status === "ok" && analysis.leaves.length > 0
        ? analysis.leaves.map((leaf) => leaf.text)
        : splitBashCommand(command);
    const rules: string[] = [];

    for (const part of parts) {
      const hasWrite = hasWriteRedirections(part);
      const processedPart = stripRedirections(stripEnvVars(part));

      // Check for auto-allowed read-only commands
      const isSafe = this.isAutoAllowedPart(part, workdir);

      if (!isSafe) {
        // Check if command is dangerous or out-of-bounds
        const commandMatch = processedPart.match(/^(\w+)(\s+.*)?$/);
        if (commandMatch) {
          const cmd = commandMatch[1];

          if (
            DANGEROUS_COMMANDS.includes(cmd) ||
            isDangerousFind(part) ||
            hasSedInPlace(part) ||
            this.isOutOfSafeZonePart(part, workdir)
          ) {
            continue;
          }
        }

        const smartPrefix = hasWrite ? null : getSmartPrefix(processedPart);
        if (smartPrefix) {
          rules.push(`${toolName}(${smartPrefix}*)`);
        } else {
          rules.push(
            `${toolName}(${hasWrite ? stripEnvVars(part) : processedPart})`,
          );
        }
      }
    }

    return rules;
  }

  /**
   * Expand a PowerShell command into the permission rules to persist: one
   * `PowerShell(<leaf>)` rule per leaf command.
   *
   * A PowerShell rule is matched **per leaf** (`evaluatePowerShellCommand`'s
   * `leaves.every(...)`), so a rule carrying the whole command text can never
   * cover a compound command: `PowerShell(Get-ChildItem | Select-Object -First 3)`
   * equals no leaf, and the next identical run asks again. The leaves come from
   * the same collection the gate read — `collectCommands(...)` filtered to
   * `CommandAst` — so every rule written here was already looked at by
   * `BLOCK_PERSIST`.
   *
   * No dangerous-leaf skip, unlike the bash branch above. Bash expands text its
   * splitter hands back, so it re-checks each part; here the option only appears
   * when *every* leaf is persistable, and a command with one `BLOCK_PERSIST`
   * leaf never gets this far. The two ways around that gate — `respond --rule`
   * and a hand-edited `settings.local.json` — write what the caller asked for.
   */
  private async expandPowerShellRule(
    toolName: ShellToolName,
    command: string,
  ): Promise<string[]> {
    const parsed = await parsePowerShellCommand(command);
    if (!parsed.valid) {
      // Unreachable by construction: an unparsable command is asked about with
      // `hidePersistentOption: true` (`permissions.ts`, reason "unparsable"),
      // and the parse is memoized, so this second call sees the very verdict the
      // gate saw. Persisting the whole text would write a rule that matches no
      // leaf — the bug this expansion exists to fix — so write nothing.
      this._logger?.debug(
        "No PowerShell rule persisted for an unparsable command",
        { command },
      );
      return [];
    }

    const leaves = collectCommands(parsed).filter(
      (leaf) => leaf.elementType === "CommandAst",
    );
    return leaves.map((leaf) => `${toolName}(${leaf.text})`);
  }

  /**
   * Add a persistent permission rule
   * @param rule - The rule to add (e.g., "Bash(ls)")
   */
  public async addPermissionRule(rule: string): Promise<void> {
    const workdir = this.workdir;
    if (!workdir) {
      throw new Error("Working directory not set in PermissionManager");
    }

    // 1. Expand the rule if it names a shell tool (`Bash(cmd)`, `PowerShell(cmd)`).
    //    Each shell expands by its own structure: bash textually, PowerShell once
    //    per leaf (see `expandPowerShellRule`).
    let rulesToAdd = [rule];
    const shellRuleMatch = rule.match(/^([\w.:-]+)\((.*)\)$/);
    if (shellRuleMatch && isShellToolName(shellRuleMatch[1])) {
      const shellTool = shellRuleMatch[1];
      const shellCommand = shellRuleMatch[2];
      rulesToAdd =
        shellKindOfTool(shellTool) === "bash"
          ? this.expandBashShellRule(shellCommand, workdir)
          : await this.expandPowerShellRule(shellTool, shellCommand);
    }

    const configurationService = this.container.get<ConfigurationService>(
      "ConfigurationService",
    );

    for (const ruleToAdd of rulesToAdd) {
      // 2. Update PermissionManager state
      const currentRules = this.getAllowedRules();
      const defaultRules = this.getDefaultAllowedRules();
      if (
        !currentRules.includes(ruleToAdd) &&
        !defaultRules.includes(ruleToAdd)
      ) {
        this.updateAllowedRules([...currentRules, ruleToAdd]);

        // 3. Persist to settings.local.json
        try {
          if (configurationService) {
            await configurationService.addAllowedRule(workdir, ruleToAdd);
            this._logger?.debug("Persistent permission rule added", {
              rule: ruleToAdd,
            });
          }
        } catch (error) {
          this._logger?.error("Failed to persist permission rule", {
            rule: ruleToAdd,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }
}

/**
 * Build a rule-matching form of a leaf command with quoting removed from words
 * that are a single quoted segment (`node "scripts/x"` → `node scripts/x`).
 * Shell quoting that does not change the executed words must not prevent a
 * rule such as `Bash(node scripts*)` from matching a leaf like
 * `node "scripts/$f" --dry-run`. Redirect operators/targets (the text tail
 * beyond argv) are preserved verbatim so write-redirection guards still apply.
 */
function unquotedLeafCommand(leaf: BashLeaf): string {
  const rawCommand = leaf.argv.join(" ");
  const tail = leaf.text.slice(rawCommand.length);
  return leaf.argv.map(unquoteWord).join(" ") + tail;
}

/** Strip one layer of enclosing single/double quotes from a whole word. */
function unquoteWord(raw: string): string {
  if (raw.length < 2) return raw;
  const first = raw[0];
  const last = raw[raw.length - 1];
  if ((first === '"' || first === "'") && first === last) {
    return raw.slice(1, -1);
  }
  return raw;
}
