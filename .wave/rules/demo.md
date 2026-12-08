---
paths:
  - "packages/webview/demo/**/*"
---

# demo 是出图管道，不是测试

- `packages/webview/demo/*.demo.ts` 的唯一职责是**生成文档站截图**：`pnpm -F wave-webview test:demo`（playwright `--project=demo`）把图写到 `docs/public/screenshots/`，`pnpm run docs:build` 从那里取图。它跑在文档部署（`pages.yml`）里，**不在 PR 门禁**，所以它挂了不会挡住合并 —— 只会让文档站连续发不出去。
- **demo 里不写断言**。文本、属性、类名、精确数量、checked/focused/value、数值与几何比较一律不写：它们跟着文案和布局过期，一过期就把整条出图管道拖红（2026-12 就是这么连红 4 次）。
- 删掉断言不是「删保护」，是把校验归位：要断言就加到 `packages/webview/e2e/`（真浏览器 / 几何）或 `packages/webview/tests/`（vitest + jsdom）。判断口径见 `.wave/rules/testing.md`。
- 出图需要等画面就绪时，只用**等待语义**：`locator.waitFor({ state: "visible" })`、`page.waitForSelector(...)`、`locator.nth(n - 1).waitFor()`，判据只能是「元素存在/可见」。`waitForTimeout` 那种固定睡眠也别新加。
- 这条等待的代价与边界：它存在只为**不拍到空白/半渲染的图**，不承担「图对不对」的判定。图内容是否正确由**人看图 + 文档评审**负责，demo 自己不声称任何事实。
- 一条 demo test 如果既不产截图、又只剩断言，那它就不该待在 demo 里 —— 整条搬到 e2e/tests，而不是留下一具空壳。
