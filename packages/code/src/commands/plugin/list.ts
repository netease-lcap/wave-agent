import { PluginCore } from "wave-agent-sdk";

export async function listPluginsCommand() {
  const pluginCore = new PluginCore(process.cwd());

  try {
    const { plugins, mergedEnabled } = await pluginCore.listPlugins();

    if (plugins.length === 0) {
      console.log("No plugins found in registered marketplaces.");
    } else {
      console.log("Plugins:");
      plugins.forEach((p) => {
        const pluginId = `${p.name}@${p.marketplace}`;
        // 与加载器同源（spec plugin A-019）：PluginManager 只在值为 true 时装载，
        // 所以「没有记录」= 没启用。`!== false` 会把没记录的插件印成 [enabled]，
        // 与插件市场里的「已停用」自相矛盾。
        const isEnabled = mergedEnabled[pluginId] === true;
        const status = p.installed
          ? isEnabled
            ? "enabled"
            : "disabled"
          : "not installed";
        const versionStr = p.version ? ` v${p.version}` : "";
        const scopeStr = p.scope ? ` (${p.scope})` : "";
        console.log(`- ${pluginId}${versionStr}${scopeStr} [${status}]`);
      });
    }
    process.exit(0);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Failed to list plugins: ${message}`);
    process.exit(1);
  }
}
