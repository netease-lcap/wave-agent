import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";

import { authService, createAuthAwareFetch } from "./authService.js";
import { emitHostNotice } from "./hostNotice.js";
import type {
  ManagedPluginPreferences,
  PluginInstallPreference,
  RemoteManagedSettings,
  RemoteSettingsCache,
  RemoteSettingsFetchResult,
  RemoteSettingsResponse,
} from "../types/configuration.js";
import type { WaveConfiguration } from "../types/configuration.js";
import type { HookEvent, HookEventConfig } from "../types/hooks.js";
import { logger } from "../utils/globalLogger.js";
import { serializeError } from "../utils/errorUtils.js";

const CACHE_FILE = path.join(homedir(), ".wave", "remote-settings.json");
const POLLING_INTERVAL_MS = 60 * 60 * 1000; // 60 minutes
const FETCH_TIMEOUT_MS = 10_000;

/**
 * 私有化 license 拦截的响应码（codechat spec `private-deployment-license.md`
 * 验收场景 1）：产品未授权时服务端用 403 拦住客户端面，body 里带着可以直接
 * 展示的中文 `error`。**只认这三个码**——其余 403（普通权限、服务端先于客户端
 * 新增的码）仍按普通失败静默回退，不能被当成授权问题。
 */
const LICENSE_BLOCK_CODES = new Set([
  "LICENSE_MISSING",
  "LICENSE_NOT_STARTED",
  "LICENSE_EXPIRED",
]);

let _cachedSettings: RemoteSettingsCache | null = null;
let _pollingTimer: ReturnType<typeof setInterval> | null = null;
let _onSettingsUpdateCallbacks: Array<() => void | Promise<void>> = [];

/**
 * 已经提示过的 code（进程级）。同一个码只提示一次——后台轮询一小时一次，不设这
 * 道闸就是每小时弹一遍；换成别的码（MISSING → EXPIRED）算新情况，再提示一次。
 * 拿到一次成功响应就清空，授权修好后又失效时能重新提示。
 */
let _notifiedLicenseCode: string | null = null;

/**
 * Register a callback invoked when remote settings change (checksum differs).
 * Returns an unsubscribe function.
 */
export function onSettingsUpdate(
  callback: () => void | Promise<void>,
): () => void {
  _onSettingsUpdateCallbacks.push(callback);
  return () => {
    _onSettingsUpdateCallbacks = _onSettingsUpdateCallbacks.filter(
      (cb) => cb !== callback,
    );
  };
}

async function notifySettingsUpdate(): Promise<void> {
  for (const cb of _onSettingsUpdateCallbacks) {
    try {
      await cb();
    } catch {
      // Don't let callback errors break the fetch flow
    }
  }
}

/**
 * 403 里如果是 license 拦截就通知一次（同码去重）。返回不改变调用方的控制流：
 * 无论提示与否，fetch 仍按 `success: false` + 缓存兜底返回——提示只是让用户看见
 * 原因，不是新的失败分支。去重在本模块做；通道本身（`hostNotice`）不做状态。
 */
function reportLicenseBlock(status: number, body: string): void {
  if (status !== 403) return;
  let parsed: { code?: unknown; error?: unknown } | null = null;
  try {
    parsed = JSON.parse(body) as { code?: unknown; error?: unknown };
  } catch {
    return;
  }
  const code = typeof parsed?.code === "string" ? parsed.code : "";
  if (!LICENSE_BLOCK_CODES.has(code)) return;
  if (_notifiedLicenseCode === code) return;
  // 文案只取服务端原文：缺了就什么都不提示，不自己编一句。
  const message = typeof parsed?.error === "string" ? parsed.error.trim() : "";
  if (!message) return;
  _notifiedLicenseCode = code;
  emitHostNotice({ kind: "licenseBlocked", message });
}

function loadCacheFromDisk(): void {
  try {
    if (!fs.existsSync(CACHE_FILE)) {
      return;
    }
    const raw = fs.readFileSync(CACHE_FILE, "utf-8");
    const parsed: RemoteSettingsCache = JSON.parse(raw);
    _cachedSettings = parsed;
    logger.debug("remoteSettings: loaded cache from disk", {
      checksum: parsed.checksum,
    });
  } catch (err) {
    logger.debug("remoteSettings: failed to load cache from disk", { err });
  }
}

function writeCacheToDisk(): void {
  if (!_cachedSettings) {
    return;
  }
  try {
    const dir = path.dirname(CACHE_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(CACHE_FILE, JSON.stringify(_cachedSettings, null, 2), {
      mode: 0o600,
    });
    logger.debug("remoteSettings: wrote cache to disk", {
      checksum: _cachedSettings.checksum,
    });
  } catch (err) {
    logger.debug("remoteSettings: failed to write cache to disk", { err });
  }
}

function removeCacheFromDisk(): void {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      fs.unlinkSync(CACHE_FILE);
    }
  } catch (err) {
    logger.debug("remoteSettings: failed to remove cache file", { err });
  }
}

async function fetchRemoteSettings(): Promise<RemoteSettingsFetchResult> {
  if (!authService.isSSOAuthenticated()) {
    logger.debug("remoteSettings: skipping fetch — not SSO authenticated");
    return { success: false, error: "Not SSO authenticated" };
  }

  const token = authService.getSSOToken();
  const serverUrl = authService.getServerUrl();
  if (!token || !serverUrl) {
    return { success: false, error: "Missing SSO token or server URL" };
  }

  const oldChecksum = _cachedSettings?.checksum;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  if (_cachedSettings?.checksum) {
    headers["If-None-Match"] = _cachedSettings.checksum;
  }

  try {
    const authFetch = createAuthAwareFetch(globalThis.fetch);
    const response = await authFetch(`${serverUrl}/api/wave/settings`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (response.status === 304) {
      logger.debug("remoteSettings: 304 unchanged", {
        checksum: _cachedSettings?.checksum,
      });
      _notifiedLicenseCode = null;
      return {
        success: true,
        settings: _cachedSettings!.settings,
        checksum: _cachedSettings!.checksum,
      };
    }

    if (response.status === 404) {
      logger.debug("remoteSettings: 404 not configured — clearing stale cache");
      _cachedSettings = null;
      _notifiedLicenseCode = null;
      removeCacheFromDisk();
      if (oldChecksum) {
        await notifySettingsUpdate();
      }
      return { success: true, notConfigured: true, settings: null };
    }

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      logger.debug("remoteSettings: fetch failed", {
        status: response.status,
        body: body.slice(0, 200),
      });
      reportLicenseBlock(response.status, body);
      return {
        success: false,
        error: `HTTP ${response.status}`,
        settings: _cachedSettings?.settings ?? null,
      };
    }

    const data = (await response.json()) as RemoteSettingsResponse;
    _notifiedLicenseCode = null;
    _cachedSettings = {
      uuid: data.uuid,
      checksum: data.checksum,
      settings: data.settings,
      fetchedAt: new Date().toISOString(),
    };
    writeCacheToDisk();
    logger.debug("remoteSettings: fetched new settings", {
      checksum: data.checksum,
    });
    if (data.checksum !== oldChecksum) {
      await notifySettingsUpdate();
    }
    return {
      success: true,
      settings: data.settings,
      checksum: data.checksum,
    };
  } catch (err) {
    logger.debug("remoteSettings: network error, using cache", {
      err: serializeError(err),
    });
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
      settings: _cachedSettings?.settings ?? null,
    };
  }
}

function startPolling(): void {
  if (_pollingTimer) {
    return;
  }
  _pollingTimer = setInterval(async () => {
    try {
      await fetchRemoteSettings();
    } catch (err) {
      logger.debug("remoteSettings: polling fetch error", {
        err: serializeError(err),
      });
    }
  }, POLLING_INTERVAL_MS);
  _pollingTimer.unref();
}

export function initialize(): void {
  // Load disk cache synchronously so getRemoteSettingsSync() returns cached
  // managed settings during loadMergedConfiguration() (must run BEFORE it).
  loadCacheFromDisk();
}

/**
 * Start the fire-and-forget initial network fetch + background polling.
 *
 * Must be called AFTER loadMergedConfiguration() so disk-cached managed
 * settings are merged before the fetch, and so settings `env` WAVE_SERVER_URL
 * is mirrored to process.env (by setEnvironmentVars) before the fetch. The
 * fetch uses authService.getServerUrl(), which reads process.env.WAVE_SERVER_URL
 * — the settings value is visible there, so there is no init-ordering race
 * that would fall back to DEFAULT_SERVER_URL (prod) and hit a test endpoint (401).
 */
export function startBackgroundFetch(): void {
  fetchRemoteSettings()
    .then(() => startPolling())
    .catch((err) => {
      logger.debug("remoteSettings: initial fetch failed", { err });
      startPolling();
    });
}

export function getRemoteSettingsSync(): RemoteManagedSettings | null {
  return _cachedSettings?.settings ?? null;
}

/** 托管层安装策略（`pluginInstallPreferences`）的合法取值（spec enterprise
 *  server-managed-config「托管配置下发插件市场与插件安装策略」）。四档枚举对齐
 *  Claude Code 的 `installation_preference`：只有 `required` 才是「组织钉死」，
 *  `auto_install` 装好之后成员可以自己停用。 */
let _sanitizedEnabled: { raw: unknown; value: Record<string, boolean> } | null =
  null;

let _sanitizedSignedPreferences: {
  raw: unknown;
  value: ManagedPluginPreferences;
} | null = null;

const PLUGIN_PREFERENCES: readonly PluginInstallPreference[] = [
  "required",
  "auto_install",
  "available",
  "not_available",
];

function isPluginPreference(value: unknown): value is PluginInstallPreference {
  return (
    typeof value === "string" &&
    (PLUGIN_PREFERENCES as readonly string[]).includes(value)
  );
}

/**
 * 把托管层 `pluginInstallPreferences` 归一成四档：认不出的值逐条丢弃并告警，**不牵
 * 连整份托管配置**（一个写错的键不该把管理员下发的 env / models / permissions 也拖
 * 下水，这也是 Claude Code 的做法：invalid entry 被忽略、其余照常生效）。
 */
export function sanitizeManagedPluginPreferences(
  raw: unknown,
): ManagedPluginPreferences {
  // 结果按**原始对象引用**记忆：这个函数被「列插件 / 每次启停 / 每次插件重载」反复
  // 调用，不记的话一个写错的键会在一次设置页浏览里刷几十条同样的 warning。每次拉取
  // 都会换一份新对象，缓存自然失效。
  if (_sanitizedSignedPreferences && _sanitizedSignedPreferences.raw === raw) {
    return _sanitizedSignedPreferences.value;
  }
  const out: ManagedPluginPreferences = {};
  // 数组也是 object：不单挡掉的话会凭下标造出 `"0"` / `"1"` 这种幽灵策略
  // （控制台把该键渲染成列表时就是这个形状），比整份丢弃更容易被误当成生效。
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    if (Array.isArray(raw)) {
      logger.warn(
        "managed pluginInstallPreferences: expected an object of pluginId → preference, got an array; ignoring it",
      );
    }
    _sanitizedSignedPreferences = { raw, value: out };
    return out;
  }
  for (const [pluginId, value] of Object.entries(
    raw as Record<string, unknown>,
  )) {
    if (isPluginPreference(value)) {
      out[pluginId] = value;
      continue;
    }
    logger.warn(
      `managed pluginInstallPreferences: ignoring invalid preference for '${pluginId}' (${JSON.stringify(value)}); expected one of ${PLUGIN_PREFERENCES.join(" / ")}`,
    );
  }
  _sanitizedSignedPreferences = { raw, value: out };
  return out;
}

/**
 * 托管层 `enabledPlugins` 归一：只认布尔值，其余逐条丢弃并告警。
 *
 * **值域与本机层完全一致**（这是兼容的关键：旧客户端、旧缓存、管理员照抄本机
 * settings.json 的布尔都读得懂）。丢弃而不是让非法值流进合并结果，是因为那份合并
 * 结果随后要过 `validateConfigurationObject`——一条非法值会把**整份**托管配置判成
 * 非法（env / models / permissions 一起失效）。
 */
export function sanitizeManagedEnabledPlugins(
  raw: unknown,
): Record<string, boolean> {
  if (_sanitizedEnabled && _sanitizedEnabled.raw === raw) {
    return _sanitizedEnabled.value;
  }
  const out: Record<string, boolean> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    _sanitizedEnabled = { raw, value: out };
    return out;
  }
  for (const [pluginId, value] of Object.entries(
    raw as Record<string, unknown>,
  )) {
    if (typeof value === "boolean") {
      out[pluginId] = value;
      continue;
    }
    logger.warn(
      `managed enabledPlugins: ignoring non-boolean entry for '${pluginId}' (${JSON.stringify(value)}); expected true or false`,
    );
  }
  _sanitizedEnabled = { raw, value: out };
  return out;
}

/**
 * 托管层声明的插件开关（布尔；`null` = 托管层没声明任何插件）。两层同值域，所以
 * 它是「组织把这个开关定成了什么」的直接答案；「组织允不允许你动它」看
 * {@link getManagedPluginPreferences}。
 */
export function getManagedEnabledPlugins(): Record<string, boolean> | null {
  const raw = getRemoteSettingsSync()?.enabledPlugins;
  if (!raw) return null;
  return sanitizeManagedEnabledPlugins(raw);
}

/**
 * 托管层对某个插件的安装策略（`null` = 托管层没声明任何策略）。这是「组织钉死了它吗」
 * 的唯一判据（spec plugin A-024/A-026）：本机不落任何标记，管理员撤掉条目即刻恢复。
 */
export function getManagedPluginPreferences(): ManagedPluginPreferences | null {
  // 走 getRemoteSettingsSync() 而不是直接读 _cachedSettings：托管正文只有一个出口，
  // 测试与将来的覆盖实现都从这一个函数注入（读模块内状态会让那条缝失效）。
  const raw = getRemoteSettingsSync()?.pluginInstallPreferences;
  if (!raw) return null;
  return sanitizeManagedPluginPreferences(raw);
}
/**
 * 把四档偏好叠加到本地启用记录上，得到**实际生效**的布尔图（加载器只认 true）。
 *
 * 叠加规则（spec enterprise server-managed-config 场景 5 / 71-73）：
 * - `required`：托管赢，恒为 true；
 * - `auto_install`：作为默认值——本机显式 `false`（用户自己停用过）优先，其余为 true；
 * - `available`：不表态，保持本地值（没有记录就是未启用、不自动安装）；
 * - `not_available`：托管赢，恒为 false（本机曾经启用过也不装载）。
 */
export function applyManagedPluginPreferences(
  local: Record<string, boolean> | undefined,
  managed: ManagedPluginPreferences | null | undefined,
): Record<string, boolean> {
  const merged: Record<string, boolean> = { ...(local ?? {}) };
  for (const [pluginId, preference] of Object.entries(managed ?? {})) {
    switch (preference) {
      case "required":
        merged[pluginId] = true;
        break;
      case "auto_install":
        if (merged[pluginId] !== false) merged[pluginId] = true;
        break;
      case "not_available":
        merged[pluginId] = false;
        break;
      case "available":
        break;
    }
  }
  return merged;
}

export async function refresh(): Promise<RemoteSettingsFetchResult> {
  // `_cachedSettings` 故意留着：它的 checksum 是条件请求的 If-None-Match，服务端
  // 配置没变就回 304。清掉它等于自己放弃协商 —— 每次都变成全量下发，而「拿到新
  // 配置」随后会广播给每个 agent（一次登录 = 会话数² 次配置重载）。
  // 磁盘缓存照旧删掉：它可能属于上一个账号 / 上一次部署，不能让进程重启后先读到。
  removeCacheFromDisk();
  return fetchRemoteSettings();
}

let _authRefreshUnsubscribe: (() => void) | null = null;

/**
 * 进程级订阅一次登录/登出：登录后拉一次托管配置，登出后清掉。
 *
 * 托管配置是**进程单例**（`_cachedSettings` 只有一份），这件事只能做一次。早期
 * 版本把它写在每个 Agent 的 auth 回调里，于是 N 个会话 = N 次串行全量拉取，而
 * 每次拉取又把新配置广播给全部 N 个 agent ⇒ 一次登录 O(N²)。2026-11-12 实测
 * （假服务端固定 400ms 延迟）：16 个会话 57.8s，改成只刷一次后 8.1s。
 */
export function ensureAuthChangeRefresh(): void {
  if (_authRefreshUnsubscribe) return;
  _authRefreshUnsubscribe = authService.onAuthChange(async (event) => {
    if (event === "login") await refresh();
    else clear();
  });
}

/** 仅测试用：撤掉进程级订阅，允许重新安装（生产路径从不注销）。 */
export function resetAuthChangeRefresh(): void {
  _authRefreshUnsubscribe?.();
  _authRefreshUnsubscribe = null;
}

export function clear(): void {
  _cachedSettings = null;
  _notifiedLicenseCode = null;
  removeCacheFromDisk();
  if (_pollingTimer) {
    clearInterval(_pollingTimer);
    _pollingTimer = null;
  }
}

export function shutdown(): void {
  if (_pollingTimer) {
    clearInterval(_pollingTimer);
    _pollingTimer = null;
  }
}

function dedupe(arr: string[]): string[] {
  return [...new Set(arr)];
}

function mergeHooks(
  local: Partial<Record<HookEvent, HookEventConfig[]>> | undefined,
  remote: Partial<Record<HookEvent, HookEventConfig[]>> | undefined,
): Partial<Record<HookEvent, HookEventConfig[]>> | undefined {
  if (!remote && !local) {
    return undefined;
  }
  if (!remote) {
    return local;
  }
  if (!local) {
    return remote;
  }
  const merged: Partial<Record<HookEvent, HookEventConfig[]>> = { ...local };
  for (const [event, remoteHooks] of Object.entries(remote)) {
    const localHooks = merged[event as HookEvent] ?? [];
    // Concatenate + dedupe by JSON serialization
    const combined = [...localHooks, ...(remoteHooks ?? [])];
    const seen = new Set<string>();
    merged[event as HookEvent] = combined.filter((h) => {
      const key = JSON.stringify(h);
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  }
  return merged;
}

export function mergeRemoteSettings(
  localMerged: WaveConfiguration,
  remote: RemoteManagedSettings,
): WaveConfiguration {
  const result: WaveConfiguration = { ...localMerged };

  // env: merge by key, remote wins per-key
  if (remote.env || localMerged.env) {
    result.env = { ...localMerged.env, ...remote.env };
  }

  // permissions
  if (remote.permissions || localMerged.permissions) {
    const lp = localMerged.permissions ?? {};
    const rp = remote.permissions ?? {};
    result.permissions = {
      // allow: concatenate + dedupe
      allow:
        lp.allow || rp.allow
          ? dedupe([...(lp.allow ?? []), ...(rp.allow ?? [])])
          : undefined,
      // deny: concatenate + dedupe
      deny:
        lp.deny || rp.deny
          ? dedupe([...(lp.deny ?? []), ...(rp.deny ?? [])])
          : undefined,
      // ask: concatenate + dedupe
      ask:
        lp.ask || rp.ask
          ? dedupe([...(lp.ask ?? []), ...(rp.ask ?? [])])
          : undefined,
      // defaultMode: remote wins (scalar)
      defaultMode: rp.defaultMode ?? lp.defaultMode,
      // additionalDirectories: concatenate + dedupe
      additionalDirectories:
        lp.additionalDirectories || rp.additionalDirectories
          ? dedupe([
              ...(lp.additionalDirectories ?? []),
              ...(rp.additionalDirectories ?? []),
            ])
          : undefined,
    };
    // Clean up undefined keys
    if (!result.permissions.allow) delete result.permissions.allow;
    if (!result.permissions.deny) delete result.permissions.deny;
    if (!result.permissions.ask) delete result.permissions.ask;
    if (!result.permissions.defaultMode) delete result.permissions.defaultMode;
    if (!result.permissions.additionalDirectories)
      delete result.permissions.additionalDirectories;
  }

  // hooks: concatenate per-event
  result.hooks = mergeHooks(localMerged.hooks, remote.hooks);

  // Scalar / last-write-wins fields: remote wins
  if (remote.language !== undefined) result.language = remote.language;
  if (remote.model !== undefined) result.model = remote.model;
  if (remote.autoMemoryEnabled !== undefined)
    result.autoMemoryEnabled = remote.autoMemoryEnabled;
  if (remote.autoMemoryFrequency !== undefined)
    result.autoMemoryFrequency = remote.autoMemoryFrequency;
  if (remote.worktree !== undefined) result.worktree = remote.worktree;
  if (remote.models !== undefined) result.models = remote.models;
  // Plugin / marketplace maps merge per key (remote wins per key), like `env`
  // above: the managed layer's keys override same-named local ones while every
  // key the admin did not mention stays as the user configured it. A wholesale
  // replace would silently drop all of a user's own plugins the moment an admin
  // pushes a single managed one (spec enterprise server-managed-config
  // 「托管配置下发插件市场与启用列表」场景 5, matching Claude Code's policy layer).
  if (remote.marketplaces !== undefined)
    result.marketplaces = {
      ...localMerged.marketplaces,
      ...remote.marketplaces,
    };
  // 托管层的 `enabledPlugins` 与本机层**同值域**（布尔），所以照旧按 key 覆盖——
  // 旧客户端、旧缓存、管理员照抄本机 settings.json 的布尔都走这一条。非法值在这里
  // 逐条剔掉：它们一旦进合并结果，`validateConfigurationObject` 会把整份托管配置判
  // 成非法（env / models / permissions 一起失效）。
  // 四档策略（pluginInstallPreferences）不参与这次合并——它在
  // `ConfigurationService.getMergedEnabledPlugins` 里叠加，因为那是加载器真正读的图。
  if (remote.enabledPlugins !== undefined) {
    result.enabledPlugins = {
      ...localMerged.enabledPlugins,
      ...sanitizeManagedEnabledPlugins(remote.enabledPlugins),
    };
  }
  if (remote.enableArtifact !== undefined)
    result.enableArtifact = remote.enableArtifact;
  // The REPL switches, both spellings: the managed layer is the authority here
  // (spec core/repl-tool.md「启用开关与回退」场景 3), and it names whichever key
  // its version knows — `replAvailability` applies the same per-layer precedence
  // to the keys as they arrive.
  if (remote.enableRepl !== undefined) result.enableRepl = remote.enableRepl;
  if (remote.enableReplCoreTools !== undefined)
    result.enableReplCoreTools = remote.enableReplCoreTools;
  if (remote.enableExec !== undefined) result.enableExec = remote.enableExec;
  if (remote.enableKnowledgeBase !== undefined)
    result.enableKnowledgeBase = remote.enableKnowledgeBase;
  if (remote.enableRemoteControl !== undefined)
    result.enableRemoteControl = remote.enableRemoteControl;
  if (remote.nonDeferrableBuiltins !== undefined)
    result.nonDeferrableBuiltins = remote.nonDeferrableBuiltins;
  // `otelHeadersHelper`: remote wins when set — the managed layer is one of the
  // two layers allowed to name a command that runs on this machine (the user's
  // own file is the other); the project layer is stripped in
  // loadMergedWaveConfig. Every other telemetry knob travels through `env` and
  // merges with the rest of the environment above.
  if (remote.otelHeadersHelper !== undefined) {
    result.otelHeadersHelper = remote.otelHeadersHelper;
  }

  return result;
}

/**
 * Singleton object for consumers that prefer a namespace-style import.
 * Usage: import { remoteSettingsService } from "./remoteSettingsService.js"
 */
export const remoteSettingsService = {
  initialize,
  startBackgroundFetch,
  getRemoteSettingsSync,
  refresh,
  clear,
  shutdown,
  mergeRemoteSettings,
  onSettingsUpdate,
  ensureAuthChangeRefresh,
} as const;
