import { Container } from "../utils/container.js";
import path from "node:path";
import fs from "node:fs/promises";
import { PluginManager } from "../managers/pluginManager.js";
import { PluginScopeManager } from "../managers/pluginScopeManager.js";
import { MarketplaceService } from "../services/MarketplaceService.js";
import { ConfigurationService } from "../services/configurationService.js";
import {
  Scope,
  InstalledPlugin,
  KnownMarketplace,
  MarketplaceManifest,
  MarketplacePluginEntry,
  InstalledPluginsRegistry,
  MarketplacePluginStatus,
  ManagedPluginPreferences,
} from "../types/index.js";
import { remoteSettingsService } from "../services/remoteSettingsService.js";
import { parsePluginSource } from "../utils/pluginSource.js";
import { logger } from "../utils/globalLogger.js";

/**
 * PluginCore
 *
 * Encapsulates plugin management logic, providing a high-level API for
 * installing, uninstalling, enabling, and disabling plugins.
 */
export class PluginCore {
  private container: Container;
  private pluginManager: PluginManager;
  private pluginScopeManager: PluginScopeManager;
  private marketplaceService: MarketplaceService;
  private configurationService: ConfigurationService;
  private workdir: string;

  constructor(workdir: string = process.cwd()) {
    this.workdir = workdir;
    // 托管层（spec plugin A-024）读的是远端设置的磁盘缓存，而 `wave plugin
    // uninstall` 这类独立命令不经过 Agent 初始化，没人调过 initialize() ⇒
    // 缓存为空、托管限制在这些入口上形同虚设。这里补上：initialize() 只是
    // 同步读一次 `~/.wave/remote-settings.json`（幂等），已加载过的进程不受影响。
    remoteSettingsService.initialize();
    this.container = new Container();
    this.configurationService = new ConfigurationService();
    this.marketplaceService = new MarketplaceService(
      this.workdir,
      this.configurationService,
    );

    // Wire up ConfigurationService in the container for PluginManager to use
    this.container.register("ConfigurationService", this.configurationService);

    this.pluginManager = new PluginManager(this.container, {
      workdir: this.workdir,
    });

    this.pluginScopeManager = new PluginScopeManager({
      workdir: this.workdir,
      configurationService: this.configurationService,
      pluginManager: this.pluginManager,
    });
  }

  /**
   * Installs a plugin from a marketplace and, when a scope is given, enables it
   * there — the install record is filed under that same scope (spec plugin A-015).
   */
  async installPlugin(
    pluginId: string,
    scope?: Scope,
  ): Promise<InstalledPlugin> {
    // 闸门必须在写盘之前：installPlugin 会先落产物与安装记录，之后才轮到 enable
    // 拒绝，那条记录会既看不到（列表摘掉了 not_available）也删不掉（uninstall 同样被拒）。
    this.assertManagedAllows(pluginId, "install");
    const installedPlugin = await this.marketplaceService.installPlugin(
      pluginId,
      scope ? this.pluginScopeManager.getInstallLocation(scope) : undefined,
    );
    if (scope) {
      await this.enablePlugin(pluginId, scope);
    }
    return installedPlugin;
  }

  /**
   * 托管插件的动作闸门（spec plugin A-024 / enterprise server-managed-config）。
   * 判据只看托管层下发的两样东西，本机不落任何标记——管理员撤掉条目即刻恢复：
   *
   * - `enabledPlugins`（布尔，与本机同值域）：组织把这个插件提过名，成员就不给卸载
   *   （它会随登录被重新装回，卸载只是让人以为生效了）；
   * - `pluginInstallPreferences`（四档）：`required` 钉死启用状态（不能停用），
   *   `not_available` 连装都不许，`auto_install` / `available` 不拦。
   *
   * 也就是说：只有布尔、没有策略的插件**可以被成员停用**——这正是「让用户能关掉企业
   * 下发的插件」的出口，也是旧下发数据（只有布尔）落到新客户端上的默认行为。
   */
  private assertManagedAllows(
    pluginId: string,
    action: "uninstall" | "disable" | "enable" | "install",
  ): void {
    const preferences = this.configurationService.getManagedPluginPreferences();
    const managedEnabled = this.configurationService.getManagedEnabledPlugins();
    // 必须用 hasOwnProperty 取：插件 id 允许写成不含 `@` 的裸名（只是 warning），
    // 而 `prefs["constructor"]` 会取到 Object.prototype 上的构造函数，把一个组织
    // 从未提及的插件误报成「由组织管理」。
    const hasPreference =
      preferences != null &&
      Object.prototype.hasOwnProperty.call(preferences, pluginId);
    const hasBoolean =
      managedEnabled != null &&
      Object.prototype.hasOwnProperty.call(managedEnabled, pluginId);
    if (!hasPreference && !hasBoolean) return;
    const preference = hasPreference ? preferences[pluginId] : undefined;
    // `available` 只是「组织标了可选」，等同于没被管——除非它同时用布尔提了名。
    if (preference === "available" && !hasBoolean) return;
    // 布尔通道按**旧语义**钉死开关（这正是它与旧客户端行为一致的地方）：
    // `true` 不许停用、`false` 不许启用；策略通道的 `required` / `not_available`
    // 是同一件事的显式写法。想让成员能自己关，管理员写 `auto_install`。
    const managedBoolean = hasBoolean ? managedEnabled[pluginId] : undefined;
    const pinnedOn = managedBoolean === true || preference === "required";
    const pinnedOff =
      managedBoolean === false || preference === "not_available";
    const blocked =
      action === "uninstall"
        ? true
        : action === "disable"
          ? pinnedOn
          : pinnedOff;
    if (!blocked) return;
    const verb =
      action === "uninstall"
        ? "uninstalled"
        : action === "disable"
          ? "disabled"
          : action === "install"
            ? "installed"
            : "enabled";
    throw new Error(
      `Plugin ${pluginId} is managed by your organization and cannot be ${verb}. Contact your admin to change the managed plugin configuration.`,
    );
  }

  /**
   * Uninstalls a plugin from a single scope (spec plugin A-015)：只清除该作用域的
   * 启用记录与该作用域的安装记录，其它作用域（含其它项目的项目/本地作用域）不受
   * 影响；本机产物仅在该插件再无安装记录时删除。未指定作用域时按
   * `local` > `project` > `user` 探测当前生效作用域（与 enable/disable 一致）。
   */
  async uninstallPlugin(pluginId: string, scope?: Scope): Promise<Scope> {
    this.assertManagedAllows(pluginId, "uninstall");
    const targetScope = scope ?? this.findPluginScope(pluginId);
    if (!targetScope) {
      throw new Error(
        `Plugin ${pluginId} is not enabled in any scope for ${this.workdir}. Use --scope to pick the scope to uninstall from.`,
      );
    }
    await this.marketplaceService.uninstallPlugin(
      pluginId,
      this.pluginScopeManager.getInstallLocation(targetScope),
    );
    await this.pluginScopeManager.removePluginFromScope(targetScope, pluginId);
    return targetScope;
  }

  /**
   * Enables a plugin in the specified scope. If no scope is provided, it tries to find
   * the scope where the plugin is already configured, or defaults to "user".
   */
  async enablePlugin(pluginId: string, scope?: Scope): Promise<Scope> {
    // 组织把插件标成 not_available 时，写本机 true 不会被装载（托管层恒为 false），
    // 与其静默成功、让人以为改好了，不如当场拒绝（A-026）。
    this.assertManagedAllows(pluginId, "enable");
    const targetScope = scope || this.findPluginScope(pluginId) || "user";
    await this.pluginScopeManager.enablePlugin(targetScope, pluginId);
    return targetScope;
  }

  /**
   * Disables a plugin in the specified scope. If no scope is provided, it tries to find
   * the scope where the plugin is already configured, or defaults to "user".
   */
  async disablePlugin(pluginId: string, scope?: Scope): Promise<Scope> {
    this.assertManagedAllows(pluginId, "disable");
    const targetScope = scope || this.findPluginScope(pluginId) || "user";
    await this.pluginScopeManager.disablePlugin(targetScope, pluginId);
    return targetScope;
  }

  /**
   * Updates an installed plugin to the latest version from its marketplace
   */
  async updatePlugin(pluginId: string): Promise<InstalledPlugin> {
    return await this.marketplaceService.updatePlugin(pluginId);
  }

  /**
   * Lists all plugins from all registered marketplaces with their installation and enabled status.
   */
  async listPlugins(): Promise<{
    plugins: MarketplacePluginStatus[];
    mergedEnabled: Record<string, boolean>;
  }> {
    const installedPlugins =
      await this.marketplaceService.getInstalledPlugins();
    const marketplaces = await this.marketplaceService.listMarketplaces();
    const mergedEnabled = this.configurationService.getMergedEnabledPlugins(
      this.workdir,
    );
    const managedPreferences =
      this.configurationService.getManagedPluginPreferences() ?? {};
    // 托管层的另一条通道：布尔开关（与本机同值域）。提过名 = 组织在管它（不给卸载），
    // 但是否可停用只看策略，不看这条。
    const managedEnabled =
      this.configurationService.getManagedEnabledPlugins() ?? {};

    const allMarketplacePlugins: MarketplacePluginStatus[] = [];

    for (const m of marketplaces) {
      try {
        const marketplacePath = this.marketplaceService.getMarketplacePath(
          m.source,
        );
        const manifest =
          await this.marketplaceService.loadMarketplaceManifest(
            marketplacePath,
          );
        for (const p of manifest.plugins) {
          const pluginId = `${p.name}@${m.name}`;
          const scope =
            this.pluginScopeManager.findPluginScope(pluginId) ?? undefined;
          const installedEntry = installedPlugins.plugins.find(
            (ip) => ip.name === p.name && ip.marketplace === m.name,
          );
          // 安装状态以当前工作目录为准（spec plugin A-012）：配置链里有启用记录、
          // 且本机已有安装产物，才视为「已安装」。安装产物单独存在只说明该插件曾被
          // 下载过（例如以项目/本地作用域装在别的项目里），若据此判为已安装，会在
          // 当前目录渲染出「已安装 + 作用域未知」。作用域标签与安装态同源，未安装时
          // 不回传作用域。
          // 托管层两条通道（spec plugin A-024 / enterprise server-managed-config）：
          // - 布尔 `enabledPlugins`：组织把这个开关定死了（旧下发的唯一通道）；
          // - 四档 `pluginInstallPreferences`：`available` 只是「标了可选」，不算托管，
          //   一切照本机来；`not_available` 是「组织禁止使用」——不自动装、不装载，
          //   也不出现在列表里（CC 同样跳过）——留着只会让人反复点安装；
          //   `required` / `auto_install` 在任何工程算已安装，成员本机没有可卸载的
          //   记录，界面据此把卸载入口判为不可用。
          const hasBoolean = Object.prototype.hasOwnProperty.call(
            managedEnabled,
            pluginId,
          );
          const preference = Object.prototype.hasOwnProperty.call(
            managedPreferences,
            pluginId,
          )
            ? managedPreferences[pluginId]
            : undefined;
          if (preference === "not_available") continue;
          const managed =
            hasBoolean ||
            (preference !== undefined && preference !== "available");
          const installed = managed || scope ? installedEntry : undefined;
          allMarketplacePlugins.push({
            ...p,
            marketplace: m.name,
            installed: managed || !!installed,
            version: installed?.version,
            latestVersion: await this.readLatestVersion(
              marketplacePath,
              p.source,
            ),
            cachePath: installed?.cachePath,
            projectPath: installed?.projectPath,
            scope: installed ? scope : undefined,
            managed: managed || undefined,
            // 启停按钮是否置灰：策略 `required`（钉开）或布尔通道提过名（旧语义：
            // 布尔把开关钉成它给的值）都锁。auto_install 装好之后成员可以自己停用，
            // 这正是「让用户能关掉企业下发的插件」。
            locked: preference === "required" || hasBoolean || undefined,
          });
        }
      } catch (error) {
        // A marketplace that fails to load must be diagnosable: swallowing this
        // silently is what made an unparsable entry look like an empty market
        // (spec plugin「兼容 Claude Code 生态的市场清单与插件」场景 5).
        logger.warn(
          `Failed to load marketplace ${m.name}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    return {
      plugins: allMarketplacePlugins,
      mergedEnabled,
    };
  }

  /**
   * Reads the version declared by a marketplace plugin's own manifest inside the
   * marketplace checkout — the version a fresh install would get. Sources that
   * live outside the checkout (Git URLs and both object shapes, which always point
   * at an external repository) have no local copy until install, so they yield
   * undefined (spec plugin A-010 / A-021).
   */
  private async readLatestVersion(
    marketplacePath: string,
    source: MarketplacePluginEntry["source"],
  ): Promise<string | undefined> {
    const parsed = parsePluginSource(source);
    if (!parsed || parsed.kind !== "local") return undefined;

    const pluginPath = path.resolve(marketplacePath, parsed.path);
    for (const dir of [".wave-plugin", ".claude-plugin"]) {
      try {
        const raw = await fs.readFile(
          path.join(pluginPath, dir, "plugin.json"),
          "utf-8",
        );
        const version = (JSON.parse(raw) as { version?: string }).version;
        if (version) return version;
      } catch {
        // Try the next manifest location
      }
    }
    return undefined;
  }

  /**
   * Adds a new marketplace
   */
  async addMarketplace(
    input: string,
    scope: Scope = "user",
  ): Promise<KnownMarketplace> {
    return await this.marketplaceService.addMarketplace(input, scope);
  }

  /**
   * Removes a marketplace by name
   */
  async removeMarketplace(name: string, scope?: Scope): Promise<void> {
    await this.marketplaceService.removeMarketplace(name, scope);
  }

  /**
   * Updates a specific marketplace or all marketplaces: refreshes the checkout
   * from its upstream and reinstalls any plugins that are already installed from
   * it (mirrors Claude Code's refresh-and-bump).
   *
   * 无界面可依赖的入口（非交互命令 `wave plugin marketplace update`）走这里；
   * 交互界面的「批量更新插件」走 [updateMarketplacePlugins]（不拉检出）。
   *
   * @returns 实际发生版本变化的插件数量（0 = 全部已是最新），供 GUI 宿主区分提示。
   */
  async updateMarketplace(name?: string): Promise<number> {
    return await this.marketplaceService.updateMarketplace(name, {
      updatePlugins: true,
    });
  }

  /**
   * 批量升级某市场内已安装的插件，且不拉取检出——交互界面的「批量更新插件」
   * （GUI 三端按钮与 CLI 插件管理器的同名项）。清单的新鲜度由打开这些界面时的
   * 后台刷新保证（spec 插件市场 A-013、场景 14）。
   *
   * @returns 实际发生版本变化的插件数量（0 = 该市场已是最新），供宿主区分提示。
   */
  async updateMarketplacePlugins(name?: string): Promise<number> {
    return await this.marketplaceService.updateMarketplacePlugins(name);
  }

  /**
   * Refreshes the checkout of every registered marketplace, without touching
   * installed plugins. Called by hosts when the user opens a plugin
   * marketplace surface (spec 插件市场 A-013 场景 5/13).
   */
  async refreshMarketplaces(): Promise<void> {
    await this.marketplaceService.refreshMarketplaces();
  }

  /**
   * Lists all registered marketplaces
   */
  async listMarketplaces(): Promise<KnownMarketplace[]> {
    return await this.marketplaceService.listMarketplaces();
  }

  /**
   * Gets the registry of all installed plugins
   */
  async getInstalledPlugins(): Promise<InstalledPluginsRegistry> {
    return await this.marketplaceService.getInstalledPlugins();
  }

  /**
   * Gets the merged enabled state of all plugins across all scopes
   */
  /**
   * 托管层对插件的四档偏好（\`null\` = 托管层没声明插件）。给需要自己拼插件清单的
   * 调用方用（TUI 插件管理器直接从市场清单遍历，不经过 listPlugins）：\`not_available\`
   * 的行必须同样不进可选清单，否则界面上会冒出一个「安装」按钮，点下去只会被拒绝。
   */
  getManagedPluginPreferences(): ManagedPluginPreferences | null {
    return this.configurationService.getManagedPluginPreferences();
  }

  getMergedEnabledPlugins(): Record<string, boolean> {
    return this.configurationService.getMergedEnabledPlugins(this.workdir);
  }

  /**
   * Loads a marketplace manifest from a local path
   */
  async loadMarketplaceManifest(
    marketplacePath: string,
  ): Promise<MarketplaceManifest> {
    return await this.marketplaceService.loadMarketplaceManifest(
      marketplacePath,
    );
  }

  /**
   * Resolves the local path for a marketplace
   */
  getMarketplacePath(marketplace: KnownMarketplace): string {
    return this.marketplaceService.getMarketplacePath(marketplace.source);
  }

  /**
   * Finds the scope where a plugin is currently enabled/disabled
   */
  findPluginScope(pluginId: string): Scope | null {
    return this.pluginScopeManager.findPluginScope(pluginId);
  }

  /**
   * Removes a plugin from the enabled plugins in the specified scope
   */
  async removeEnabledPlugin(scope: Scope, pluginId: string): Promise<void> {
    await this.configurationService.removeEnabledPlugin(
      this.workdir,
      scope,
      pluginId,
    );
  }
}
