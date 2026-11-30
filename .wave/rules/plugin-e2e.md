---
paths:
  - "packages/vscode/tests-e2e/**/*"
  - "packages/vscode/scripts/run*E2E.mjs"
  - "packages/jetbrains/src/integrationTest/**/*"
  - "packages/jetbrains/build.gradle.kts"
---

# 插件端真机套件

- 「套件没起来」不等于「代码有缺陷」：IDE exit 3、连不上 X、浏览器挂起、端口不通都是环境问题，先按下面两条前置核一遍，别急着报缺陷。
- 两条最容易踩空的前置：JetBrains 在 Linux 上必须自起免鉴权 X（`Xvfb :<n> -ac` 再 `DISPLAY=:<n> pnpm jb:test:ui`），用 `xvfb-run` 会让 IDE 以 `Can't connect to X11 window server` exit 3；VS Code 版本要满足 `engines.vscode`，否则扩展被静默拒载（表现是 spec 报 `extension … is not loaded`）。
