import * as fs from "fs";
import * as path from "path";
import { app } from "electron";
import type {
  UserPreferenceKey,
  UserPreferenceSource,
  ViewMode,
} from "wave-agent-sdk/host";
import { LOCAL_HOST, type SshConnection } from "./sshHosts";
import type {
  NotificationChannel,
  NotificationLevel,
} from "./notificationService";

/**
 * 桌面本地存储的键。**只剩服务地址**：用户偏好都不落这里——
 * **对话模型**经底栏模型选择器走宿主 RPC（`getConfiguredModels` / `setModel`），
 * 用户偏好（语言 / 上下文长度 / 自动记忆 / **补全模型与补全开关**）的唯一落点是
 * 用户级 `~/.wave/settings.json`——补全模型虽与模型相关，但它是配置文件里的一
 * 个用户偏好键（顶层 `completionModel`，spec ui/code-completion.md 故事 4），
 * 随本载荷读写。
 * `serverUrl` 由 CLI 的 `getAuthStatus` 解析（宿主只缓存，用于拼更新 feed URL）。
 *
 * 设置页配置回包载荷只承载用户偏好键（见 `ConfigurationData`）。
 */
export interface DesktopConfigData {
  /**
   * 服务端地址。两条路径共用同一字段名：①本地缓存（`wave-desktop.json`，由 CLI 的
   * `getAuthStatus` 解析写入，仅用于拼更新 feed URL）；②设置页载荷里的用户偏好
   * （落会话进程用户级 `~/.wave/settings.json` 的 `env.WAVE_SERVER_URL`，经
   * `updateUserSettings` RPC）。二者是同一概念的不同落点。
   */
  serverUrl?: string;
  /**
   * 用户偏好：AI 回复语言。落点唯一为用户级 `~/.wave/settings.json`（读写经
   * `getUserSettings` / `updateUserSettings` RPC），**不写入**本存储。
   */
  language?: string;
  /** 用户偏好：上下文长度（K 值，16–1000），落 `env.WAVE_CONTEXT_WINDOW`。 */
  contextLength?: number;
  /** 用户偏好：是否开启自动记忆提取。 */
  autoMemoryEnabled?: boolean;
  /** 用户偏好：自动记忆提取轮次频率（1–100）。 */
  autoMemoryFrequency?: number;
  /**
   * 用户偏好：行内补全使用的模型（settings.json 顶层 `completionModel`，未设置时
   * 回退快速模型）。**对话模型**不在本载荷里（那是模型选择器的会话级 RPC），
   * 补全模型是配置文件里的一个用户偏好键（spec ui/code-completion.md 故事 4）。
   */
  completionModel?: string;
  /** 用户偏好：是否启用行内补全（顶层 `completionEnabled`，缺省为开）。 */
  completionEnabled?: boolean;
  /** 用户偏好：是否启用下一步编辑建议（顶层 `nextEditEnabled`，缺省为关）。 */
  nextEditEnabled?: boolean;
  /** 用户偏好：是否启用企业知识库（顶层 `enableKnowledgeBase`，缺省为关）。 */
  enableKnowledgeBase?: boolean;
  /**
   * 用户偏好：是否把七个核心工具收进 REPL（Code Mode）（顶层 `enableReplCoreTools`，
   * 缺省为关；spec core/repl-tool.md 边界说明「设置页只露二级开关」）。
   */
  enableReplCoreTools?: boolean;
  /**
   * 用户偏好：默认视图档位（顶层 `viewMode`，缺省为 `focus`；`verbose` = 完整
   * 转录）。设置页「视图档位」下拉写的就是这一键（spec ui/focus-view.md
   * 场景 1）。
   */
  viewMode?: ViewMode;
  /**
   * 用户偏好每个键的**来源层**（`remote` / `user` / `env` / `default`）：回包
   * 里带上它，设置页才能把被组织配置（Remote）覆盖的键显示为「生效值 + 置灰」
   * 而不是回退成用户文件里的值（spec core/agent-config.md 边界说明
   * 「用户偏好的层与来源」）。与用户偏好同源（`getUserSettings` 回包），
   * **不写入**本存储。
   */
  preferenceSources?: Partial<Record<UserPreferenceKey, UserPreferenceSource>>;
}

/** App appearance preference — 设置页「全局设置」三态选择（仅桌面端 UI）。 */
export type ThemeSource = "system" | "light" | "dark";

/** 桌面端更新通道 — 设置页「全局设置」「接收 Beta 版更新」开关（仅桌面端 UI）。
 *  stable = codechat 正式 feed（`/api/downloads/desktop/{mac|win}/`）；
 *  beta = 测试 feed（`/api/downloads/desktop-beta/{mac|win}/`，codechat #33，v1.2.0 起已上线）。 */
export type UpdateChannel = "stable" | "beta";

/**
 * 通知等级缺省：三类都是「弹窗提醒」（spec desktop-notifications.md 故事 3
 * 场景 1「开箱即生效，无需任何配置」）。类型钉全三档 —— 少写一类是编译错误。
 * 等级与提示音是**桌面端本地偏好**：与主题 / 更新通道同档落本存储，不进用户级
 * `settings.json`、不影响插件端与 CLI（场景 6）。
 */
export const DEFAULT_NOTIFICATION_LEVELS: Record<
  NotificationChannel,
  NotificationLevel
> = {
  permission: "banner",
  question: "banner",
  idle: "banner",
};

/** 三个通知类别，顺序同上 —— 校验 / 迭代都按这份，别再手写一遍。 */
export const NOTIFICATION_CHANNELS = Object.keys(
  DEFAULT_NOTIFICATION_LEVELS,
) as NotificationChannel[];

/**
 * 提示音两档（故事 3 场景 5）：`system` = 系统提示音，`none` = 静音。与 CC 桌面端
 *  `notificationSound` 的取值同形 —— 它也是「System sound / None」两档下拉。
 */
export type NotificationSound = "system" | "none";

/** 提示音缺省：系统提示音（故事 3 场景 5）。 */
export const DEFAULT_NOTIFICATION_SOUND: NotificationSound = "system";

/**
 * 「通知时提醒我」缺省：关（故事 3 场景 6）。开着才在确认类事件上闪任务栏 /
 * 弹 Dock —— 与 CC 桌面端的 dockBounceEnabled 默认关同口径。
 */
export const DEFAULT_NOTIFICATION_DRAW_ATTENTION = false;

/**
 * A recent workdir, tagged with the host it lives on. `host` is the ssh config
 * host name, or LOCAL_HOST ('local') for this machine. (host, path) is the
 * identity — the same path on two hosts are distinct entries.
 */
export interface WorkdirRef {
  host: string;
  path: string;
}

/** Session index entry — one per desktop-created session (FR-024). */
export interface SessionIndexEntry {
  sessionId: string;
  title: string;
  /** Host the session runs on ('local' or an ssh config host name). */
  host: string;
  /** Grouping key for the sidebar tree (original repo dir for worktree sessions). */
  workdir: string;
  /** Actual working directory (worktree path for worktree sessions). */
  cwd: string;
  /** Creation time — the sidebar tree sorts by it, so activity never reorders sessions. */
  createdAt: number;
  lastActiveAt: number;
  worktree?: {
    path: string;
    branch: string;
    /** Absent for a session recovered from disk (the base branch is unknown). */
    baseBranch?: string;
    repoRoot: string;
    hookBased?: boolean;
  };
}

/**
 * A worktree directory the user asked us to delete, but that did not go away
 * (spec desktop-sessions.md「删除 worktree 会话失败后的自动回收」).
 *
 * It lives beside the session index rather than inside it on purpose: the same
 * delete flow removes the index entry, so this record is the only thing left on
 * disk that still names the leftover. `state: "removing"` is the write-ahead
 * intent — written before the attempt, so a record still in that state at
 * startup means the app quit or crashed mid-flight and the outcome is unknown
 * (not "failed", and not "succeeded").
 */
export interface PendingWorktreeRemoval {
  /** Host the directory lives on ('local' or an ssh config host name). */
  host: string;
  path: string;
  branch: string;
  repoRoot: string;
  hookBased?: boolean;
  state: "removing" | "failed";
  /** When the user confirmed the delete — the intent is written at that moment. */
  startedAt: number;
  /** Failed attempts so far (0 while the first one is still in flight). */
  attempts: number;
  lastError?: string;
  /** Backoff: no retry before this instant. Absent = due on the next sweep. */
  nextAttemptAt?: number;
}

/** 保活三开关（spec desktop-keep-awake.md）：一个总开关 + 两个细化项。 */
export interface KeepAwakeSettings {
  /** 总开关：允许应用阻止空闲休眠（默认关）。 */
  enabled: boolean;
  /** 工作时保持（默认开，总开关关着时不生效）。 */
  whileWorking: boolean;
  /** 电池供电时也保持（默认开，总开关关着时不生效）。 */
  onBattery: boolean;
}

interface StoreData {
  configuration: DesktopConfigData;
  /** App appearance preference: follow the OS, or force light/dark. Defaults to "system". */
  theme: ThemeSource;
  /** Desktop update feed channel (设置页「接收 Beta 版更新」). Defaults to "stable". */
  updateChannel: UpdateChannel;
  /** Per-channel notification level (设置页「系统通知」分组，desktop-notifications.md 故事 3). Defaults to all "banner". */
  notificationLevels: Record<NotificationChannel, NotificationLevel>;
  /** Notification sound (故事 3 场景 5): "system" | "none". Defaults to "system". */
  notificationSound: NotificationSound;
  /** 「通知时提醒我」(故事 3 场景 6): 闪烁 / 弹跳的总开关. Defaults to false. */
  notificationDrawAttention: boolean;
  /**
   * 保活总开关（spec desktop-keep-awake.md 故事 1）：默认关。关着时另外两项
   * 不生效、设置页把它们置灰；打开只表示「允许应用阻止空闲休眠」，本身不产生
   * 占用（边界「总开关只放行，不自己占用」）。
   */
  keepAwakeEnabled: boolean;
  /** 「工作时保持电脑唤醒」（故事 2）：默认开，只在总开关打开后生效。 */
  keepAwakeWhileWorking: boolean;
  /** 「电池供电时也保持」（故事 3）：默认开，只在总开关打开后生效。 */
  keepAwakeOnBattery: boolean;
  /** Disk form: WorkdirRef, or legacy plain strings migrated to {host:'local', path} on load. */
  recentWorkdirs: Array<string | WorkdirRef>;
  sessions: SessionIndexEntry[];
  /**
   * Worktree directories a delete asked for but did not get (spec
   * desktop-sessions.md「删除 worktree 会话失败后的自动回收」). Kept beside the
   * session index — see `PendingWorktreeRemoval`.
   */
  pendingWorktreeRemovals: PendingWorktreeRemoval[];
  /**
   * Saved SSH connections — the picker's host list (spec desktop-remote.md
   * 场景 1/5). Entries live here (not in `~/.ssh/config`, which the app never
   * writes); `host` may be a `user@hostname` target or an ssh config alias.
   */
  sshConnections: SshConnection[];
  /** One-time upgrade import of the old `~/.ssh/config` host list (场景 32). */
  sshConnectionsMigrated: boolean;
}

const MAX_RECENT_WORKDIRS = 10;

export class ConfigStore {
  private filePath: string;
  private data: StoreData;

  constructor(filePath?: string) {
    this.filePath =
      filePath ?? path.join(app.getPath("userData"), "wave-desktop.json");
    this.data = this.load();
  }

  private load(): StoreData {
    try {
      const raw = fs.readFileSync(this.filePath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<StoreData>;
      return {
        configuration: parsed.configuration ?? {},
        theme: isThemeSource(parsed.theme) ? parsed.theme : "system",
        updateChannel: isUpdateChannel(parsed.updateChannel)
          ? parsed.updateChannel
          : "stable",
        notificationLevels: normalizeNotificationLevels(
          parsed.notificationLevels,
        ),
        notificationSound: parseNotificationSound(parsed.notificationSound),
        notificationDrawAttention: parsed.notificationDrawAttention === true,
        keepAwakeEnabled: parsed.keepAwakeEnabled === true,
        keepAwakeWhileWorking: parsed.keepAwakeWhileWorking !== false,
        keepAwakeOnBattery: parsed.keepAwakeOnBattery !== false,
        // Legacy plain-string entries (pre-remote) become local-host refs.
        // Deduped on load so older data where one directory was persisted with
        // two slash styles (e.g. `C:\a` and `C:/a`) collapses into one entry.
        recentWorkdirs: Array.isArray(parsed.recentWorkdirs)
          ? dedupeRecentWorkdirs(parsed.recentWorkdirs)
          : [],
        sessions: Array.isArray(parsed.sessions)
          ? parsed.sessions
              .filter(
                (s): s is SessionIndexEntry =>
                  typeof s === "object" &&
                  s !== null &&
                  typeof s.sessionId === "string",
              )
              // Entries persisted before createdAt existed fall back to their
              // last activity time, preserving the previously visible order.
              // Pre-remote entries carry no host — they were all local.
              .map((s) => ({
                ...s,
                host: s.host ?? LOCAL_HOST,
                createdAt:
                  typeof s.createdAt === "number"
                    ? s.createdAt
                    : s.lastActiveAt,
              }))
          : [],
        // 坏条目跳过、其余照常可用（spec 场景 9「单条顽固记录不得拖垮其它记录」）。
        pendingWorktreeRemovals: sanitizePendingWorktreeRemovals(
          parsed.pendingWorktreeRemovals,
        ),
        // 坏条目跳过、其余照常可用（spec 边界「连接库文件损坏」）。
        sshConnections: sanitizeSshConnections(parsed.sshConnections),
        sshConnectionsMigrated: parsed.sshConnectionsMigrated === true,
      };
    } catch {
      // Missing or corrupt file — start fresh (loadWaveConfigFromFile precedent).
      return {
        configuration: {},
        theme: "system",
        updateChannel: "stable",
        notificationLevels: { ...DEFAULT_NOTIFICATION_LEVELS },
        notificationSound: DEFAULT_NOTIFICATION_SOUND,
        notificationDrawAttention: DEFAULT_NOTIFICATION_DRAW_ATTENTION,
        keepAwakeEnabled: false,
        keepAwakeWhileWorking: true,
        keepAwakeOnBattery: true,
        recentWorkdirs: [],
        sessions: [],
        pendingWorktreeRemovals: [],
        sshConnections: [],
        sshConnectionsMigrated: false,
      };
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), "utf-8");
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      console.error("[Wave Desktop] Failed to persist config:", err);
    }
  }

  getConfiguration(): DesktopConfigData {
    // 只承载桌面本地配置（模型/快速模型/服务地址）。用户偏好（language /
    // contextLength / autoMemory*）不在本存储：它们落用户级
    // `~/.wave/settings.json` 并随配置回包合并展示（spec 边界「用户偏好不落
    // 桌面本地配置」），因此这里也不再注入 language 默认值。
    return { ...this.data.configuration };
  }

  /**
   * Merge-update: fields explicitly present in `config` are written; absent
   * (undefined) fields keep their stored value — same semantics as the VSCE
   * ConfigurationService.updateConfiguration.
   */
  setConfiguration(config: DesktopConfigData): void {
    const merged: Record<string, unknown> = { ...this.data.configuration };
    for (const [key, value] of Object.entries(config)) {
      if (value !== undefined) {
        merged[key] = value;
      }
    }
    this.data.configuration = merged as DesktopConfigData;
    this.save();
  }

  /** App appearance preference (defaults to following the OS). */
  getThemeSource(): ThemeSource {
    return this.data.theme;
  }

  /** Persist the appearance preference (desktop host applies it to nativeTheme). */
  setThemeSource(source: ThemeSource): void {
    this.data.theme = source;
    this.save();
  }

  /** Desktop update feed channel (defaults to "stable"). */
  getUpdateChannel(): UpdateChannel {
    return this.data.updateChannel;
  }

  /** Persist the update feed channel (desktop host re-checks against the new feed). */
  setUpdateChannel(channel: UpdateChannel): void {
    this.data.updateChannel = channel;
    this.save();
  }

  // ── Notification settings (desktop-notifications.md 故事 3) ─────

  /** 三类通知各自的等级（缺省全「弹窗」）。返回副本。 */
  getNotificationLevels(): Record<NotificationChannel, NotificationLevel> {
    return { ...this.data.notificationLevels };
  }

  /**
   * 合并写入：只改 `partial` 里在场的类别，其余保持现值 —— 设置页一次只动
   * 一档，不能让它把另外两档的用户选择抹回默认。
   */
  setNotificationLevels(
    partial: Partial<Record<NotificationChannel, NotificationLevel>>,
  ): void {
    this.data.notificationLevels = {
      ...this.data.notificationLevels,
      ...partial,
    };
    this.save();
  }

  /** 通知提示音（缺省「系统提示音」）。 */
  getNotificationSound(): NotificationSound {
    return this.data.notificationSound;
  }

  /** Persist the notification sound (the host reads it per notification). */
  setNotificationSound(sound: NotificationSound): void {
    this.data.notificationSound = sound;
    this.save();
  }

  /** 「通知时提醒我」（缺省关）：闪烁 / 弹跳的总开关。 */
  getNotificationDrawAttention(): boolean {
    return this.data.notificationDrawAttention;
  }

  /** Persist the attention switch (the host reads it per confirmation). */
  setNotificationDrawAttention(on: boolean): void {
    this.data.notificationDrawAttention = on;
    this.save();
  }

  // ── 保活（spec desktop-keep-awake.md）──────────────────────────

  /** 三个保活开关的当前值（缺省：总开关关、两个细化项开）。返回副本。 */
  getKeepAwakeSettings(): KeepAwakeSettings {
    return {
      enabled: this.data.keepAwakeEnabled,
      whileWorking: this.data.keepAwakeWhileWorking,
      onBattery: this.data.keepAwakeOnBattery,
    };
  }

  /**
   * 合并写入：只改载荷里在场的键——设置页一次只动一个开关，不能把另外两个
   * 用户选择抹回默认（与 setNotificationLevels 同一语义）。
   */
  setKeepAwakeSettings(patch: Partial<KeepAwakeSettings>): void {
    if (patch.enabled !== undefined) this.data.keepAwakeEnabled = patch.enabled;
    if (patch.whileWorking !== undefined)
      this.data.keepAwakeWhileWorking = patch.whileWorking;
    if (patch.onBattery !== undefined)
      this.data.keepAwakeOnBattery = patch.onBattery;
    this.save();
  }

  /**
   * Push a directory to the front of its host's recent list (MRU, deduped).
   * The list is per-host: the same path on two hosts are distinct entries.
   * Paths are normalized (slash style) before comparing/storing so the same
   * local directory entered with `\` or `/` never shows up twice.
   */
  addRecentWorkdir(ref: WorkdirRef): void {
    const normalized = normalizeWorkdirRef(ref);
    if (!normalized) return;
    const key = (d: string | WorkdirRef): string => {
      const w = normalizeWorkdirRef(d);
      return w ? `${w.host}\u0000${w.path}` : "";
    };
    this.data.recentWorkdirs = [
      normalized,
      ...this.data.recentWorkdirs.filter(
        (d) => key(d) !== `${normalized.host}\u0000${normalized.path}`,
      ),
    ].slice(0, MAX_RECENT_WORKDIRS);
    this.save();
  }

  getRecentWorkdirs(): WorkdirRef[] {
    return this.data.recentWorkdirs
      .map(normalizeWorkdirRef)
      .filter((d): d is WorkdirRef => d !== null);
  }

  /** Paths (MRU) for one host — the picker list shown while that host is selected. */
  getRecentWorkdirsForHost(host: string): string[] {
    return this.getRecentWorkdirs()
      .filter((d) => d.host === host)
      .map((d) => d.path);
  }

  /**
   * Replace one host's cached paths with what that machine just reported.
   *
   * This is the fallback copy, and the machine's own list is the truth (spec
   * core/recent-workdirs.md): mirroring it keeps the fallback free of entries
   * the machine no longer has, and of the worktree paths the machine's own
   * read maps to repository roots — otherwise a host that goes unreachable
   * would show a stale list that no longer matches what it served a minute ago.
   * Other hosts keep their order.
   */
  setRecentWorkdirsForHost(host: string, paths: string[]): void {
    const others = this.getRecentWorkdirs().filter((d) => d.host !== host);
    const next = [
      ...paths.map((path) => normalizeWorkdirRef({ host, path })),
      ...others,
    ].filter((d): d is WorkdirRef => d !== null);
    this.data.recentWorkdirs = next.slice(0, MAX_RECENT_WORKDIRS);
    this.save();
  }

  removeRecentWorkdir(ref: WorkdirRef): void {
    const key = (d: string | WorkdirRef): string => {
      const w = normalizeWorkdirRef(d);
      return w ? `${w.host}\u0000${w.path}` : "";
    };
    this.data.recentWorkdirs = this.data.recentWorkdirs.filter(
      (d) => key(d) !== `${ref.host}\u0000${ref.path}`,
    );
    this.save();
  }

  // ── SSH connection library (desktop-remote 场景 5/30/31) ─────────

  /** 本机保存的 SSH 连接条目（应用自持，不写用户 `~/.ssh/config`）。 */
  getSshConnections(): SshConnection[] {
    return this.data.sshConnections.map((c) => ({ ...c }));
  }

  /**
   * 整体替换连接库：新增/编辑/删除都走这次写入。`migrated` 传了就同一次落盘
   * 写下迁移标记 —— 标记先落而条目没落，下次启动不会再导入，用户的旧主机
   * 名会永久消失。
   */
  setSshConnections(connections: SshConnection[], migrated?: boolean): void {
    this.data.sshConnections = connections.map((c) => ({ ...c }));
    if (migrated !== undefined) this.data.sshConnectionsMigrated = migrated;
    this.save();
  }

  /** 是否已经做过「从 `~/.ssh/config` 一次性导入」的升级动作。 */
  getSshConnectionsMigrated(): boolean {
    return this.data.sshConnectionsMigrated;
  }

  // ── Session index (FR-024) ──────────────────────────────────────

  getSessionIndex(): SessionIndexEntry[] {
    // Read-side normalization too, not just on write: entries persisted by an
    // older build can still carry either slash style for the same directory
    // (`C:/repo` from a worktree's repoRoot vs `C:\repo` from a plain open),
    // and grouping keys off this string — one directory must stay one group.
    return this.data.sessions.map((s) => normalizeSessionEntry({ ...s }));
  }

  /** Register or update a session in the index. */
  upsertSession(entry: SessionIndexEntry): void {
    // Defensive normalization: any entry without an explicit host is local.
    const normalized = normalizeSessionEntry({
      ...entry,
      host: entry.host ?? LOCAL_HOST,
    });
    const idx = this.data.sessions.findIndex(
      (s) => s.sessionId === entry.sessionId,
    );
    if (idx >= 0) {
      this.data.sessions[idx] = normalized;
    } else {
      this.data.sessions.push(normalized);
    }
    this.save();
  }

  /** Update lastActiveAt for a session (called on agent activity). */
  touchSession(sessionId: string, lastActiveAt: number): void {
    const entry = this.data.sessions.find((s) => s.sessionId === sessionId);
    if (entry) {
      entry.lastActiveAt = lastActiveAt;
      this.save();
    }
  }

  /** Remove a session from the index. Returns the removed entry, if found. */
  removeSession(sessionId: string): SessionIndexEntry | undefined {
    const idx = this.data.sessions.findIndex((s) => s.sessionId === sessionId);
    if (idx < 0) return undefined;
    const [removed] = this.data.sessions.splice(idx, 1);
    this.save();
    return removed;
  }

  // ── Worktree removal ledger (spec desktop-sessions.md「删除 worktree 会话失败后的自动回收」) ──

  listPendingWorktreeRemovals(): PendingWorktreeRemoval[] {
    return this.data.pendingWorktreeRemovals.map((entry) => ({
      ...entry,
    }));
  }

  /**
   * Write-ahead intent: called **before** the removal is attempted, so a quit
   * mid-flight leaves a record instead of a directory nothing names. Re-writing
   * the same target restarts it (a fresh delete of the same path wins over a
   * stale failure).
   */
  beginPendingWorktreeRemoval(entry: {
    host: string;
    path: string;
    branch: string;
    repoRoot: string;
    hookBased?: boolean;
  }): void {
    const next = normalizePendingWorktreeRemoval({
      ...entry,
      state: "removing",
      startedAt: Date.now(),
      attempts: 0,
    });
    this.data.pendingWorktreeRemovals =
      this.data.pendingWorktreeRemovals.filter(
        (existing) => !samePendingRemoval(existing, next),
      );
    this.data.pendingWorktreeRemovals.push(next);
    this.save();
  }

  /** Record one failed attempt and hold the record back until `nextAttemptAt`. */
  failPendingWorktreeRemoval(
    host: string,
    worktreePath: string,
    lastError: string,
    retryAfterMs: number,
  ): void {
    const entry = this.data.pendingWorktreeRemovals.find((existing) =>
      samePendingRemoval(existing, { host, path: worktreePath }),
    );
    if (!entry) return;
    entry.state = "failed";
    entry.attempts += 1;
    entry.lastError = lastError;
    entry.nextAttemptAt = Date.now() + retryAfterMs;
    this.save();
  }

  /** The directory is gone (or the user no longer has that session) — drop the record. */
  dropPendingWorktreeRemoval(host: string, worktreePath: string): void {
    const before = this.data.pendingWorktreeRemovals.length;
    this.data.pendingWorktreeRemovals =
      this.data.pendingWorktreeRemovals.filter(
        (existing) =>
          !samePendingRemoval(existing, { host, path: worktreePath }),
      );
    if (this.data.pendingWorktreeRemovals.length !== before) this.save();
  }
}

/** Accepts either disk form; returns null for malformed entries. */
function normalizeWorkdirRef(
  value: string | WorkdirRef | undefined | null,
): WorkdirRef | null {
  if (typeof value === "string") {
    return value ? { host: LOCAL_HOST, path: normalizeLocalPath(value) } : null;
  }
  if (
    typeof value === "object" &&
    value !== null &&
    typeof value.host === "string" &&
    typeof value.path === "string"
  ) {
    return {
      host: value.host,
      // Remote paths are POSIX and case-sensitive; only local paths on Windows
      // tolerate both slash styles and a trailing separator.
      path:
        value.host === LOCAL_HOST ? normalizeLocalPath(value.path) : value.path,
    };
  }
  return null;
}

/**
 * Dedupe by (host, path) after normalization, keeping the first (MRU-most)
 * occurrence of each directory. Callers pass disk-form arrays; malformed
 * entries are dropped.
 */
function dedupeRecentWorkdirs(
  entries: Array<string | WorkdirRef>,
): WorkdirRef[] {
  const seen = new Set<string>();
  const out: WorkdirRef[] = [];
  for (const raw of entries) {
    const w = normalizeWorkdirRef(raw);
    if (!w) continue;
    const key = `${w.host}\u0000${w.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(w);
  }
  return out;
}

/**
 * Unify the slash style of a session entry's paths for the local host, so the
 * same directory always yields the same sidebar group and title. A worktree
 * session stores its repo root as `git worktree list` printed it (`C:/repo` on
 * Windows) while a plain session stores the OS spelling (`C:\repo`); without
 * this, one repository shows up as two groups. Remote hosts keep POSIX paths
 * untouched (they are case- and separator-sensitive, and normalizeLocalPath is
 * a no-op on them anyway).
 */
function normalizeSessionEntry(entry: SessionIndexEntry): SessionIndexEntry {
  if ((entry.host ?? LOCAL_HOST) !== LOCAL_HOST) return entry;
  return {
    ...entry,
    workdir: normalizeLocalPath(entry.workdir),
    cwd: entry.cwd ? normalizeLocalPath(entry.cwd) : entry.cwd,
    worktree: entry.worktree
      ? {
          ...entry.worktree,
          path: normalizeLocalPath(entry.worktree.path),
          repoRoot: normalizeLocalPath(entry.worktree.repoRoot),
        }
      : entry.worktree,
  };
}

/**
 * Drop malformed ledger entries instead of losing the whole ledger (same rule as
 * the SSH connection list): one corrupt record must not make every other
 * leftover disappear. Entries that name the same (host, path) collapse into the
 * last one — that pair is the identity a record is looked up and dropped by.
 */
function sanitizePendingWorktreeRemovals(
  value: unknown,
): PendingWorktreeRemoval[] {
  if (!Array.isArray(value)) return [];
  const out: PendingWorktreeRemoval[] = [];
  for (const raw of value) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Partial<PendingWorktreeRemoval>;
    if (
      typeof entry.host !== "string" ||
      typeof entry.path !== "string" ||
      typeof entry.branch !== "string" ||
      typeof entry.repoRoot !== "string"
    ) {
      continue;
    }
    const normalized = normalizePendingWorktreeRemoval({
      host: entry.host || LOCAL_HOST,
      path: entry.path,
      branch: entry.branch,
      repoRoot: entry.repoRoot,
      ...(entry.hookBased === true ? { hookBased: true } : {}),
      // Anything but an explicit "failed" is the write-ahead state: unknown
      // outcome is treated as "the previous attempt never reported back".
      state: entry.state === "failed" ? "failed" : "removing",
      startedAt: typeof entry.startedAt === "number" ? entry.startedAt : 0,
      attempts: typeof entry.attempts === "number" ? entry.attempts : 0,
      ...(typeof entry.lastError === "string"
        ? { lastError: entry.lastError }
        : {}),
      ...(typeof entry.nextAttemptAt === "number"
        ? { nextAttemptAt: entry.nextAttemptAt }
        : {}),
    });
    const idx = out.findIndex((existing) =>
      samePendingRemoval(existing, normalized),
    );
    if (idx >= 0) out[idx] = normalized;
    else out.push(normalized);
  }
  return out;
}

/**
 * Same shape as `normalizeSessionEntry`: only the local host's Windows
 * spellings are unified, so the paths the ledger hands back to git are exactly
 * the ones it was given.
 */
function normalizePendingWorktreeRemoval(
  entry: PendingWorktreeRemoval,
): PendingWorktreeRemoval {
  if (entry.host !== LOCAL_HOST) return entry;
  return {
    ...entry,
    path: normalizeLocalPath(entry.path),
    repoRoot: normalizeLocalPath(entry.repoRoot),
  };
}

/** Ledger identity: (host, path). Two records naming one directory are one record. */
function samePendingRemoval(
  a: { host: string; path: string },
  b: { host: string; path: string },
): boolean {
  const host = a.host || LOCAL_HOST;
  if (host !== (b.host || LOCAL_HOST)) return false;
  const pathOf = (p: string) =>
    host === LOCAL_HOST ? normalizeLocalPath(p) : p;
  return pathOf(a.path) === pathOf(b.path);
}

/**
 * Normalize a local Windows path so equivalent spellings of the same directory
 * compare equal: unify separators (`C:/a` → `C:\a`) and drop a redundant
 * trailing separator (`C:\a\` → `C:\a`, but drive roots keep it). POSIX paths
 * (and remote-host paths, which stay POSIX) are returned unchanged — detection
 * is purely by shape, so this is a no-op on non-Windows spellings everywhere.
 */
function normalizeLocalPath(p: string): string {
  const hasDrive = /^[A-Za-z]:[\\/]/.test(p);
  const hasUnc = /^[\\/]{2}[^\\/]/.test(p);
  if (!hasDrive && !hasUnc) return p;
  const normalized = path.win32.normalize(p);
  // `C:\` (drive root) keeps its separator; everything else drops it.
  return normalized.length > 3 && normalized.endsWith("\\")
    ? normalized.slice(0, -1)
    : normalized;
}

/** Type guard for theme preference values loaded from disk. */
function isThemeSource(value: unknown): value is ThemeSource {
  return value === "system" || value === "light" || value === "dark";
}

/**
 * Drop malformed SSH connection entries instead of losing the whole list: one
 * corrupt record must not make every saved host disappear (spec 边界「连接库
 * 文件损坏」). Ids are deduped so a hand-edited file cannot create two rows the
 * picker would render as one host.
 */
function sanitizeSshConnections(value: unknown): SshConnection[] {
  if (!Array.isArray(value)) return [];
  const out: SshConnection[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Record<string, unknown>;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const host = typeof entry.host === "string" ? entry.host.trim() : "";
    if (!id || !host || seen.has(id)) continue;
    const name =
      typeof entry.name === "string" && entry.name.trim()
        ? entry.name.trim()
        : host;
    const port =
      typeof entry.port === "number" &&
      Number.isInteger(entry.port) &&
      entry.port >= 1 &&
      entry.port <= 65535
        ? entry.port
        : undefined;
    const identityFile =
      typeof entry.identityFile === "string" && entry.identityFile.trim()
        ? entry.identityFile.trim()
        : undefined;
    seen.add(id);
    out.push({
      id,
      name,
      host,
      ...(port === undefined ? {} : { port }),
      ...(identityFile === undefined ? {} : { identityFile }),
    });
  }
  return out;
}

/** Type guard for update channel values loaded from disk. */
function isUpdateChannel(value: unknown): value is UpdateChannel {
  return value === "stable" || value === "beta";
}

/**
 * 磁盘上的提示音守卫。旧版本把它存成布尔（true = 有声音）—— 迁移成两档而不是
 * 回缺省：用户刻意关掉的提示音不该在升级后自己响回来。新旧都对不上才回缺省。
 */
function parseNotificationSound(raw: unknown): NotificationSound {
  if (raw === "system" || raw === "none") return raw;
  if (raw === true) return "system";
  if (raw === false) return "none";
  return DEFAULT_NOTIFICATION_SOUND;
}

/**
 * Type guard for notification level values (disk + webview `setNotificationSettings`).
 * 类别相关的那条规则在 `isNotificationLevelFor`。
 */
export function isNotificationLevel(
  value: unknown,
): value is NotificationLevel {
  return value === "banner" || value === "mark" || value === "off";
}

/**
 * 某类别可选的等级：`idle` 没有「仅标记」（spec 故事 3 场景 1）—— 回合完成不
 * 计角标、也不闪不弹（故事 4 场景 2），「仅标记」在它身上与「关闭」表现相同。
 * 落盘与 webview 上送两条路都按这条判：坏值回缺省 / 忽略，不猜用户意图。
 */
export function isNotificationLevelFor(
  channel: NotificationChannel,
  value: unknown,
): value is NotificationLevel {
  if (value === "banner" || value === "off") return true;
  return value === "mark" && channel !== "idle";
}

/**
 * 磁盘上 `notificationLevels` 的守卫（照 isUpdateChannel 的口径：不猜用户意图）。
 * 必须是对象，否则整表回缺省。**按键回退**：坏的那一类不猜、回缺省；好的那
 * 几类不动 —— 任一坏值就整表回缺省会把同表里合法的 `permission: "off"` 一起
 * 抹回 banner，恰恰是把用户想关的通知弹出来。与 patch 路径
 * （`parseNotificationLevelsPatch`：坏项忽略、保留现值）对称。缺的类别补缺省
 * （新加类别时旧文件没有它），未知键丢弃。
 */
function normalizeNotificationLevels(
  raw: unknown,
): Record<NotificationChannel, NotificationLevel> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ...DEFAULT_NOTIFICATION_LEVELS };
  }
  const record = raw as Record<string, unknown>;
  // 先铺缺省：缺的类别落在这里，坏的那一类也落在这里。
  const levels = { ...DEFAULT_NOTIFICATION_LEVELS };
  for (const channel of NOTIFICATION_CHANNELS) {
    const level = record[channel];
    if (isNotificationLevelFor(channel, level)) levels[channel] = level;
  }
  return levels;
}
