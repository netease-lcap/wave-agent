import { render } from "../helpers/inkHarness.js";
import React, { useEffect } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { usePluginManager } from "../../src/hooks/usePluginManager.js";
import { PluginManagerContextType } from "../../src/components/PluginManagerTypes.js";

// Mock wave-agent-sdk
const mockPluginCore = {
  listMarketplaces: vi.fn(),
  getInstalledPlugins: vi.fn(),
  getMergedEnabledPlugins: vi.fn(),
  getManagedPluginPreferences: vi.fn(),
  findPluginScope: vi.fn(),
  loadMarketplaceManifest: vi.fn(),
  getMarketplacePath: vi.fn(),
  addMarketplace: vi.fn(),
  removeMarketplace: vi.fn(),
  updateMarketplace: vi.fn(),
  refreshMarketplaces: vi.fn(),
  installPlugin: vi.fn(),
  uninstallPlugin: vi.fn(),
  updatePlugin: vi.fn(),
  enablePlugin: vi.fn(),
  disablePlugin: vi.fn(),
};

vi.mock("wave-agent-sdk", () => {
  return {
    PluginCore: vi.fn().mockImplementation(function () {
      return mockPluginCore;
    }),
  };
});

describe("usePluginManager", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mockPluginCore.listMarketplaces.mockResolvedValue([]);
    mockPluginCore.getInstalledPlugins.mockResolvedValue({
      plugins: [],
    });
    mockPluginCore.getMergedEnabledPlugins.mockReturnValue({});
    mockPluginCore.getManagedPluginPreferences.mockReturnValue(null);
    mockPluginCore.refreshMarketplaces.mockResolvedValue(undefined);
  });

  // Helper component to test the hook
  function TestComponent({
    onHookValue,
  }: {
    onHookValue: (value: PluginManagerContextType) => void;
  }) {
    const hookValue = usePluginManager();
    useEffect(() => {
      onHookValue(hookValue);
    }, [hookValue, onHookValue]);
    return null;
  }

  it("should initialize with default state and load data on mount", async () => {
    let lastValue: PluginManagerContextType | undefined;
    const onHookValue = (val: PluginManagerContextType) => {
      lastValue = val;
    };

    render(<TestComponent onHookValue={onHookValue} />);

    // Wait for hook to be called at least once
    await vi.waitFor(() => {
      expect(lastValue).toBeDefined();
    });

    // Initial state
    expect(lastValue?.state.currentView).toBe("DISCOVER");

    // Wait for data load to complete
    await vi.waitFor(() => {
      expect(lastValue?.state.isLoading).toBe(false);
    });

    expect(mockPluginCore.listMarketplaces).toHaveBeenCalled();
    expect(mockPluginCore.getInstalledPlugins).toHaveBeenCalled();
  });

  it("should refresh marketplace checkouts in the background on mount", async () => {
    let lastValue: PluginManagerContextType | undefined;
    const onHookValue = (val: PluginManagerContextType) => {
      lastValue = val;
    };

    let finishRefresh: (() => void) | undefined;
    mockPluginCore.refreshMarketplaces.mockReturnValue(
      new Promise<void>((resolve) => {
        finishRefresh = resolve;
      }),
    );

    render(<TestComponent onHookValue={onHookValue} />);

    await vi.waitFor(() => {
      expect(mockPluginCore.refreshMarketplaces).toHaveBeenCalled();
      expect(lastValue?.checkingForUpdates).toBe(true);
    });

    // 刷新期间不阻塞界面，列表已可读
    await vi.waitFor(() => {
      expect(lastValue?.state.isLoading).toBe(false);
    });
    const readsBeforeRefresh =
      mockPluginCore.listMarketplaces.mock.calls.length;

    finishRefresh?.();

    // 刷新完成后收起提示并重读列表
    await vi.waitFor(() => {
      expect(lastValue?.checkingForUpdates).toBe(false);
      expect(mockPluginCore.listMarketplaces.mock.calls.length).toBeGreaterThan(
        readsBeforeRefresh,
      );
    });
  });

  it("should keep the current lists when the background refresh fails", async () => {
    let lastValue: PluginManagerContextType | undefined;
    const onHookValue = (val: PluginManagerContextType) => {
      lastValue = val;
    };

    mockPluginCore.refreshMarketplaces.mockRejectedValue(new Error("nope"));
    mockPluginCore.listMarketplaces.mockResolvedValue([
      { name: "mp1", source: { source: "directory", path: "/p1" } },
    ]);

    render(<TestComponent onHookValue={onHookValue} />);

    await vi.waitFor(() => {
      expect(lastValue?.checkingForUpdates).toBe(false);
      expect(lastValue?.marketplaces).toHaveLength(1);
      expect(lastValue?.state.error).toBeNull();
    });
  });

  it("should drop every scope of a not_available plugin from the installed list", async () => {
    let lastValue: PluginManagerContextType | undefined;
    const onHookValue = (val: PluginManagerContextType) => {
      lastValue = val;
    };

    // 组织禁止使用的插件（托管 not_available）：TUI 这边自己拼清单，不经过
    // PluginCore.listPlugins，所以必须同样滤掉——否则界面上会留一个只能卸载、
    // 卸载还会被拒的行。
    mockPluginCore.getInstalledPlugins.mockResolvedValue({
      plugins: [
        { name: "blocked", marketplace: "mp1", scope: "user" },
        { name: "kept", marketplace: "mp1", scope: "user" },
      ],
    });
    mockPluginCore.getMergedEnabledPlugins.mockReturnValue({
      "blocked@mp1": true,
      "kept@mp1": true,
    });
    mockPluginCore.getManagedPluginPreferences.mockReturnValue({
      "blocked@mp1": "not_available",
    });

    render(<TestComponent onHookValue={onHookValue} />);

    await vi.waitFor(() => {
      expect(lastValue?.installedPlugins.map((p) => p.name)).toEqual(["kept"]);
    });
  });

  it("should handle errors during initial data load", async () => {
    const errorMessage = "Failed to load marketplaces";
    mockPluginCore.listMarketplaces.mockRejectedValue(new Error(errorMessage));

    let lastValue: PluginManagerContextType | undefined;
    const onHookValue = (val: PluginManagerContextType) => {
      lastValue = val;
    };

    render(<TestComponent onHookValue={onHookValue} />);

    await vi.waitFor(() => {
      expect(lastValue?.state.isLoading).toBe(false);
      expect(lastValue?.state.error).toBe(errorMessage);
    });
  });

  it("should set the current view", async () => {
    let lastValue: PluginManagerContextType | undefined;
    const onHookValue = (val: PluginManagerContextType) => {
      lastValue = val;
    };

    render(<TestComponent onHookValue={onHookValue} />);

    await vi.waitFor(() => {
      expect(lastValue?.state.isLoading).toBe(false);
    });

    lastValue?.actions.setView("INSTALLED");

    await vi.waitFor(() => {
      expect(lastValue?.state.currentView).toBe("INSTALLED");
    });
  });

  it("should set the selected ID", async () => {
    let lastValue: PluginManagerContextType | undefined;
    const onHookValue = (val: PluginManagerContextType) => {
      lastValue = val;
    };

    render(<TestComponent onHookValue={onHookValue} />);

    await vi.waitFor(() => {
      expect(lastValue?.state.isLoading).toBe(false);
    });

    lastValue?.actions.setSelectedId("my-plugin");

    await vi.waitFor(() => {
      expect(lastValue?.state.selectedId).toBe("my-plugin");
    });
  });

  describe("marketplace actions", () => {
    it("should add a marketplace and refresh", async () => {
      let lastValue: PluginManagerContextType | undefined;
      const onHookValue = (val: PluginManagerContextType) => {
        lastValue = val;
      };

      render(<TestComponent onHookValue={onHookValue} />);

      await vi.waitFor(() => {
        expect(lastValue?.state.isLoading).toBe(false);
      });
      // 打开插件管理器的后台刷新也会重读列表（spec「市场清单自动刷新与插件升级
      // 解耦」场景 11）：等它落定，后面的调用次数断言才是确定的
      await vi.waitFor(() => {
        expect(mockPluginCore.listMarketplaces).toHaveBeenCalledTimes(2);
      });

      // 返回值里的市场名（由市场自身清单决定）成为列表选中项，供市场视图把焦点
      // 落到新加的市场（spec plugin「管理市场」场景 5）
      mockPluginCore.addMarketplace.mockResolvedValue({ name: "wave-team" });
      lastValue?.actions.addMarketplace("test/repo");

      await vi.waitFor(() => {
        expect(mockPluginCore.addMarketplace).toHaveBeenCalledWith(
          "test/repo",
          "user",
        );
        expect(mockPluginCore.listMarketplaces).toHaveBeenCalledTimes(3);
        expect(lastValue?.state.selectedId).toBe("wave-team");
        expect(lastValue?.state.currentView).toBe("MARKETPLACES");
      });
    });

    it("should handle error when adding a marketplace", async () => {
      const errorMessage = "Add failed";
      mockPluginCore.addMarketplace.mockRejectedValue(new Error(errorMessage));

      let lastValue: PluginManagerContextType | undefined;
      const onHookValue = (val: PluginManagerContextType) => {
        lastValue = val;
      };

      render(<TestComponent onHookValue={onHookValue} />);

      await vi.waitFor(() => {
        expect(lastValue?.state.isLoading).toBe(false);
      });

      lastValue?.actions.addMarketplace("test/repo");

      await vi.waitFor(() => {
        expect(lastValue?.state.error).toBe(errorMessage);
        expect(lastValue?.state.isLoading).toBe(false);
      });
    });
  });

  describe("plugin actions", () => {
    it("should install a plugin and refresh", async () => {
      let lastValue: PluginManagerContextType | undefined;
      const onHookValue = (val: PluginManagerContextType) => {
        lastValue = val;
      };

      render(<TestComponent onHookValue={onHookValue} />);

      await vi.waitFor(() => {
        expect(lastValue?.state.isLoading).toBe(false);
      });
      // 打开插件管理器的后台刷新也会重读列表（spec「市场清单自动刷新与插件升级
      // 解耦」场景 11）。先等挂载期那两次落定：否则下面那个 `=== 2` 只是「此刻
      // 恰好数到 2」的取样巧合，删掉安装后的 `refresh()` 它照样绿。
      await vi.waitFor(() => {
        expect(mockPluginCore.listMarketplaces).toHaveBeenCalledTimes(2);
      });

      mockPluginCore.installPlugin.mockResolvedValue(undefined);

      lastValue?.actions.installPlugin("my-plugin", "my-marketplace", "user");

      await vi.waitFor(() => {
        expect(mockPluginCore.installPlugin).toHaveBeenCalledWith(
          "my-plugin@my-marketplace",
          "user",
        );
        // 安装动作**额外**重读一次（挂载期那两次上面已经等过了）。
        expect(mockPluginCore.listMarketplaces).toHaveBeenCalledTimes(3);
      });
    });
  });

  describe("plugin uninstall", () => {
    it("should uninstall a plugin and refresh", async () => {
      let lastValue: PluginManagerContextType | undefined;
      const onHookValue = (val: PluginManagerContextType) => {
        lastValue = val;
      };

      render(<TestComponent onHookValue={onHookValue} />);

      await vi.waitFor(() => {
        expect(lastValue?.state.isLoading).toBe(false);
      });
      // 同上：先等挂载期（含后台刷新）那两次重读落定。
      await vi.waitFor(() => {
        expect(mockPluginCore.listMarketplaces).toHaveBeenCalledTimes(2);
      });

      mockPluginCore.uninstallPlugin.mockResolvedValue(undefined);

      lastValue?.actions.uninstallPlugin("my-plugin", "my-marketplace");

      await vi.waitFor(() => {
        expect(mockPluginCore.uninstallPlugin).toHaveBeenCalledWith(
          "my-plugin@my-marketplace",
        );
        // 卸载动作**额外**重读一次（挂载期那两次上面已经等过了）。
        expect(mockPluginCore.listMarketplaces).toHaveBeenCalledTimes(3);
      });
    });
  });
});
