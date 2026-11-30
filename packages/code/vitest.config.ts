import { defineConfig, type ViteUserConfig } from "vitest/config";
import { resolve } from "path";

// Annotated because the callback form widens `silent` to `string`, which
// type-check rejects.
export default defineConfig((): ViteUserConfig => {
  return {
    test: {
      globals: true,
      environment: "node",
      setupFiles: ["./tests/setup.ts"],
      include: ["tests/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}"],
      exclude: ["node_modules", "dist"],
      // CI 上允许重跑一次；本地仍然只跑一次，抖动立刻能看见。
      //
      // 起因是 Windows runner 上的尾延迟，不是用例里的时序断言：两次红都落在
      // 同一对「本进程第一个踩到一次性初始化」的用例上 —— `usageSummary.test.ts`
      // 里第一个调 `toLocaleString()` 的（ICU 首次初始化），
      // `BackgroundTaskManager.test.tsx` 的第一个（首次 Ink 渲染）。它们本地
      // 20ms / 120ms、同文件其余用例 0–72ms；Windows CI 绿跑同一条 583ms，红的
      // 两次同一批用例花掉 5.5s / 6.3s（run 46373977341）与 11.2s / 11.3s
      // （run 46030840813）——同一份一次性成本被页面换入 / 扫描式的停顿放大了
      // 10–20 倍。
      //
      // 放宽 `testTimeout` 只是把阈值往上挪（下次 25s 照样红）并拖慢真挂死；
      // 重跑一次则保留 5s 预算（挂死两次都红），只让这种环境尾延迟不卡住合并。
      // 与 `packages/webview/playwright.config.ts` 的 `retries` 同一口径。
      retry: process.env.CI ? 1 : 0,
      // 通过的用例不打印 console 输出；失败的用例照打（vitest 会把它的日志重放出来）。
      silent: "passed-only",
      // Test environment variables: disable logger I/O operations by default to improve performance
      env: {
        DISABLE_LOGGER_IO: "true",
        // Set shorter debounce time to accelerate tests
        FILE_SELECTOR_DEBOUNCE_MS: "0",
        WAVE_API_KEY: "test-token",
        WAVE_BASE_URL: "http://localhost:8080",
        WAVE_MODEL: "test-model",
        WAVE_FAST_MODEL: "test-fast-model",
      },
    },
    resolve: {
      alias: {
        "@": resolve(__dirname, "src"),
      },
    },
  };
});
