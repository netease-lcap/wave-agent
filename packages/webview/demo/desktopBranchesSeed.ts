import type { Page } from "@playwright/test";
import type { MessageInjector } from "../e2e/utils/messageInjector.js";

/**
 * 桌面 pane 挂载时会向宿主要一份「这个目录有哪些 git 分支」。mock 宿主原本不回，
 * 300ms 后输入框下面就会点亮一行「分支加载中…」：那是等待态的占位，不该进文档图；
 * 更麻烦的是它到点才出现 —— 同一张图时而带、时而不带（同一次提交两跑能出两种图）。
 *
 * 截图前把最后一条请求取出来，按宿主的回执形状答一次（一对 branches / current）。
 * 答完分支胶囊与 worktree 勾选框会出现在输入框下方，那是目录确实是 git 仓库时的
 * 真实形态；不答则连这两个控件都不显示。
 */
export async function seedDesktopBranches(
  page: Page,
  injector: MessageInjector,
): Promise<void> {
  const request = await page.evaluate(() =>
    window
      .getTestMessages()
      .filter((message) => message.command === "desktopListGitBranches")
      .pop(),
  );
  const workdir = (request as { workdir?: string } | undefined)?.workdir;
  if (!workdir) return;
  await injector.simulateExtensionMessage("desktopGitBranches", {
    workdir,
    result: { branches: ["main"], current: "main" },
  });
  await page
    .getByTestId("desktop-branch-selector")
    .waitFor({ state: "visible" });
}
