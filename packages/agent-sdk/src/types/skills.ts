/**
 * Skill system types and constants
 * Dependencies: Core (Logger)
 */

import type { PartialHookConfiguration } from "./configuration.js";

export interface SkillMetadata {
  name: string;
  description: string;
  /**
   * Other names `/…` also accepts for this skill (frontmatter `aliases`).
   *
   * Only the slash command answers to them — the menu keeps one row, under
   * `name`, and the model may only pass `name` to the `Skill` tool (the same
   * split Claude Code has: aliases live on the command, not on the skill).
   */
  aliases?: string[];
  type: "personal" | "project" | "builtin";
  /**
   * Path to the skill **directory** (the folder containing SKILL.md), never
   * to SKILL.md itself. Directory-level contract — all consumers rely on it:
   * - `SkillManager.prepareSkillContent` injects this value for
   *   `${WAVE_SKILL_DIR}` / `${CLAUDE_SKILL_DIR}` substitutions and reports it
   *   as the "Base directory for this skill";
   * - `SkillManager.deleteSkill` removes this path with `rm(recursive)`.
   * Callers that need the file itself must `join(skillPath, "SKILL.md")`
   * (misreading this as the file path broke the desktop "Edit" action,
   * bug 3466438649392128).
   */
  skillPath: string;
  allowedTools?: string[];
  /**
   * Tools this skill must **not** use while it runs (frontmatter
   * `disallowed-tools`), in the same rule syntax as `allowedTools`.
   *
   * Registered as temporary **deny** rules for the turn, so it beats
   * `allowedTools` when both name the same tool — deny is checked first, as in
   * Claude Code, where `allowed-tools` goes to `alwaysAllowRules` and
   * `disallowed-tools` to `alwaysDenyRules` (two buckets, deny resolved first).
   */
  disallowedTools?: string[];
  /**
   * Hooks that come with this skill (frontmatter `hooks`), registered when the
   * skill is invoked. **Exactly the same shape** as `settings.json`'s `hooks` —
   * a table may be moved between the two files unchanged (spec
   * `automation/skill-hooks`).
   *
   * Parsing has already resolved the directory placeholders inside every
   * `command` (the same rules `allowedTools` follows): `${WAVE_SKILL_DIR}` /
   * `${CLAUDE_SKILL_DIR}` became this skill's directory and
   * `${WAVE_PLUGIN_ROOT}` / `${CLAUDE_PLUGIN_ROOT}` its plugin root. Entries
   * that could not be read were dropped at parse time and reported as warnings;
   * they never invalidate the skill itself.
   */
  hooks?: PartialHookConfiguration;
  context?: "fork";
  agent?: string;
  model?: string;
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  /** frontmatter `argument-hint`：`/技能名` 插进输入框后显示灰字参数提示。 */
  argumentHint?: string;
  /**
   * frontmatter `arguments`：位置参数的名字，按声明顺序对应第 1、2… 个参数，
   * 技能正文用 `$名字` 引用。与自定义命令同一个键、同一个替换实现。
   */
  arguments?: string[];
  pluginName?: string;
  pluginRoot?: string;
}

export interface Skill extends SkillMetadata {
  content: string;
  frontmatter: SkillFrontmatter;
  isValid: boolean;
  errors: string[];
  /**
   * Non-fatal problems worth telling the author about — a declared
   * `allowed-tools` rule whose placeholder could not be resolved, say. The
   * skill still runs; the warning is surfaced when it is invoked.
   */
  warnings?: string[];
}

export interface SkillFrontmatter {
  name: string;
  description: string;
  "allowed-tools"?: string | string[];
  /** Same shape as `allowed-tools`; wins over it when both name a tool. */
  "disallowed-tools"?: string | string[];
  /** Camel-case alias of `disallowed-tools`, as in Claude Code's schema. */
  disallowedTools?: string | string[];
  /**
   * Extra `/…` names for the skill's slash command — a string or a YAML list.
   * An entry must be a valid skill name (`isValidSkillName`); the invalid ones
   * are dropped with a warning instead of invalidating the skill, because one
   * mistyped shorthand should not cost the author their skill.
   */
  aliases?: string | string[];
  context?: "fork";
  agent?: string;
  model?: string;
  "disable-model-invocation"?: boolean | string;
  "user-invocable"?: boolean | string;
  "argument-hint"?: string;
  arguments?: string | string[];
  /**
   * The skill's own hooks, same shape as `settings.json`'s `hooks`.
   *
   * Whatever the block held: the shared frontmatter reader keeps nested
   * containers but stringifies every scalar, so `timeout` / `async` arrive as
   * text here. The validated, placeholder-resolved table is
   * `SkillMetadata.hooks` (see `parseSkillHooks` in `skillParser.ts`) — read
   * that one, not this.
   */
  hooks?: unknown;
  [key: string]: unknown;
}

export interface SkillCollection {
  type: "personal" | "project" | "builtin";
  basePath: string;
  skills: Map<string, SkillMetadata>;
  errors: SkillError[];
}

export interface SkillError {
  skillPath: string;
  message: string;
}

export interface SkillValidationResult {
  isValid: boolean;
  skill?: Skill;
  errors: string[];
}

export interface SkillDiscoveryResult {
  personalSkills: Map<string, SkillMetadata>;
  projectSkills: Map<string, SkillMetadata>;
  builtinSkills: Map<string, SkillMetadata>;
  errors: SkillError[];
}

export interface SkillInvocationContext {
  skillName: string;
}

export interface SkillToolArgs {
  skill_name: string;
  args?: string;
}

/**
 * 可以被会话开关限定的技能来源（`--skills-sources`），值域沿用 Claude Code
 * 内部的来源归类（User / Project），不造新词汇。
 *
 * 只有这两档能被限定：builtin 技能恒加载，plugin 技能由 `--plugin-dir` 控制。
 *
 * 别与 `SkillSourceTag`（`types/commands.ts`）混用：那个是「技能来自哪里」的
 * 完整四档归类（含 builtin / plugin），用在斜杠命令弹窗与 `/skills` 的分组标签上。
 */
export type SkillSource = "user" | "project";

export interface SkillManagerOptions {
  personalSkillsPath?: string;
  personalClaudeSkillsPath?: string;
  personalAgentsSkillsPath?: string;
  scanTimeout?: number;
  workdir?: string;
  watch?: boolean;
  /**
   * 本次会话允许加载哪些来源的技能。
   * - `undefined`：不限定，user 与 project 都开（默认）。
   * - `[]`：两档都关，只剩 builtin 与 plugin 技能。
   */
  skillsSources?: SkillSource[];
  /**
   * `permissions.additionalDirectories` 给出的额外目录。project 档开启时，除
   * `workdir` 外还会扫每个目录下的 `.agents/skills` / `.claude/skills` /
   * `.wave/skills`，加载到的技能按项目级归类。
   */
  additionalDirectories?: string[];
  /**
   * 只保留这些技能（名字取自清单，插件技能带 `plugin:name` 前缀）。
   * `undefined` = 不限定；`[]` = 一个都不留。过滤作用在读取层
   * （`getAvailableSkills` / `getSkillMetadata` / `loadSkill`），所以清单、
   * 「技能不存在」的报错体与真正的调用一起收窄。
   */
  skillsAllowlist?: string[];
}

export interface ParsedSkillFile {
  frontmatter: SkillFrontmatter;
  content: string;
  skillMetadata: SkillMetadata;
  validationErrors: string[];
  warnings: string[];
  isValid: boolean;
}

export interface SkillParseOptions {
  validateMetadata?: boolean;
  basePath?: string;
  /**
   * Plugin root, when parsing a skill that came from a plugin. Substituted for
   * `${WAVE_PLUGIN_ROOT}` / `${CLAUDE_PLUGIN_ROOT}` in `allowed-tools`.
   */
  pluginRoot?: string;
}

/**
 * A skill invocation recorded for context restoration (post-compaction
 * re-injection, spec core/message-compact 场景 4).
 */
export interface InvokedSkillRecord {
  skillName: string;
  timestamp: number;
  /**
   * The arguments the skill was invoked with (`args` of the `Skill` tool call).
   * Builtin skills are re-rendered at post-compaction re-injection instead of
   * replaying the recorded body — their prompt sections carry `process` facts
   * (this session's own CLI path among them), and a body frozen at invocation
   * would name a path that a different front no longer has. Re-rendering needs
   * the same arguments to land on the same sections.
   */
  args?: string;
  /**
   * The content the model actually saw when the skill was invoked — directory
   * placeholders already substituted, prefixed with
   * `Base directory for this skill: <path>`. Re-injecting the raw SKILL.md
   * instead would hand the model a literal `${WAVE_SKILL_DIR}`.
   */
  content?: string;
}

export const SKILL_DEFAULTS = {
  PERSONAL_SKILLS_DIR: ".wave/skills",
  PROJECT_SKILLS_DIR: ".wave/skills",
  SKILL_FILE_NAME: "SKILL.md",
  MAX_NAME_LENGTH: 64,
  MIN_DESCRIPTION_LENGTH: 1,
  NAME_PATTERN: /^[a-z0-9-]+$/,
  MAX_METADATA_CACHE: 1000,
  MAX_CONTENT_CACHE: 100,
  SCAN_TIMEOUT: 5000,
  LOAD_TIMEOUT: 2000,
} as const;
