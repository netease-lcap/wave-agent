import { test, expect } from "./utils/webviewTestHarness.js";
import { MessageInjector } from "./utils/messageInjector.js";
import { initFocus, liveTurn } from "./utils/focusFoldFixtures.js";
import type { Message } from "wave-agent-sdk";

/**
 * 进行态折叠卡头：这次调用有 `description` 就只写它（真 Chromium）。
 *
 * 规格：docs/specs/ui/focus-view.md 场景 3。规则只对**允许集**里的工具生效 ——
 * `Bash` / `PowerShell` / `REPL` / `Agent` / `TaskCreate` / `TaskUpdate`
 * （我们自己声明了「description 就是给人看的一句话」的那批，判据在
 * `utils/toolCallLabel` 的 `DESCRIPTION_AS_HEAD_TOOLS`，2026-12-08 限缩）：这次调用
 * 进了执行阶段（`running` 跑之中 / `end` 跑完之后）又给了非空的 `description` 时，
 * 卡头只显示那段人话描述、工具名一个字都不出现，也不拼成「Bash · 描述」；没有才
 * 退回「工具名 + compactParams」（2026-12-08 定案，同日口径顺延到 `end`：同一次
 * 调用 `running → end` 文案不跳变）。**集外**（MCP 的 `mcp__*`、插件工具）不受
 * 影响：卡头照旧「工具名 + 摘要」，参数里的 `description` 一个字都不显示。
 * 结算态（这一轮结束后卡头换成活动量）一个字都不动。
 *
 * **范围只有卡头**：完整转录里的工具行不跟这条，照旧「工具名 + 参数摘要」
 * （2026-12-16 撤销此前那次顺延），下面 verbose 那两条守的就是这个边界。
 */

test.use({ remotePage: true });

test.describe("focus fold head uses the call's description", () => {
  test("a running Bash with a description shows only the description", async ({
    webviewPage,
  }) => {
    const injector = new MessageInjector(webviewPage);
    await initFocus(injector, [
      {
        type: "tool",
        stage: "running",
        name: "Bash",
        parameters: JSON.stringify({
          command: "pnpm -F wave-webview run test:e2e -- focus-fold",
          description: "跑折叠卡相关的 e2e",
        }),
        compactParams: "跑折叠卡相关的 e2e",
      },
    ] as unknown as Message["blocks"]);

    const head = webviewPage.getByTestId("focus-fold-head").first();
    await expect(head).toContainText("跑折叠卡相关的 e2e");
    // 工具名一个字都不出现 —— 也不拼成「Bash · 描述」那种形式。
    await expect(head).not.toContainText("Bash");
    await expect(head).not.toContainText("pnpm -F wave-webview");
  });

  test("a running PowerShell with a description shows only the description", async ({
    webviewPage,
  }) => {
    const injector = new MessageInjector(webviewPage);
    await initFocus(injector, [
      {
        type: "tool",
        stage: "running",
        name: "PowerShell",
        parameters: JSON.stringify({
          command: "Get-ChildItem -Recurse -Filter *.ts | Measure-Object",
          description: "数一下仓库里的 TS 文件",
        }),
        compactParams: "数一下仓库里的 TS 文件",
      },
    ] as unknown as Message["blocks"]);

    const head = webviewPage.getByTestId("focus-fold-head").first();
    await expect(head).toContainText("数一下仓库里的 TS 文件");
    await expect(head).not.toContainText("PowerShell");
    await expect(head).not.toContainText("Get-ChildItem");
  });

  test("a running call without a description keeps 工具名 + compactParams", async ({
    webviewPage,
  }) => {
    const injector = new MessageInjector(webviewPage);
    await initFocus(injector, [
      {
        type: "tool",
        stage: "running",
        name: "Read",
        parameters: JSON.stringify({
          file_path:
            "/home/liuyiqi/github/wave-agent/packages/webview/src/utils/focusItems.ts",
        }),
        compactParams: "packages/webview/src/utils/focusItems.ts",
      },
    ] as unknown as Message["blocks"]);

    const head = webviewPage.getByTestId("focus-fold-head").first();
    await expect(head).toContainText("Read");
    await expect(head).toContainText(
      "packages/webview/src/utils/focusItems.ts",
    );
  });

  test("a blank description counts as none", async ({ webviewPage }) => {
    const injector = new MessageInjector(webviewPage);
    await initFocus(injector, [
      {
        type: "tool",
        stage: "running",
        name: "Bash",
        parameters: JSON.stringify({
          command: "pnpm test",
          description: "   \n  ",
        }),
        compactParams: "pnpm test",
      },
    ] as unknown as Message["blocks"]);

    const head = webviewPage.getByTestId("focus-fold-head").first();
    await expect(head).toContainText("Bash pnpm test");
  });

  test("a call that already finished keeps the description (2026-12-08 口径顺延)", async ({
    webviewPage,
  }) => {
    // 判据是「已经进入执行阶段」，`end` 与 `running` 同口径：跑完之后工具名不
    // 补回来（2026-12-08 定案，口径顺延到 end）。
    const injector = new MessageInjector(webviewPage);
    await initFocus(injector, [
      {
        type: "tool",
        stage: "end",
        name: "Bash",
        parameters: JSON.stringify({
          command: "pnpm -F wave-webview run test:e2e -- focus-fold",
          description: "跑折叠卡相关的 e2e",
        }),
        compactParams: "跑折叠卡相关的 e2e",
      },
    ] as unknown as Message["blocks"]);

    const head = webviewPage.getByTestId("focus-fold-head").first();
    await expect(head).toContainText("跑折叠卡相关的 e2e");
    await expect(head).not.toContainText("Bash");
  });

  test("running → end: the card head text does not change at all", async ({
    webviewPage,
  }) => {
    // 同一次调用从跑之中走到跑完之后，卡头文案逐字不变（不跳变、不跳宽度）——
    // 这是把判据顺延到 `end` 的全部意义（2026-12-08 定案）。
    const injector = new MessageInjector(webviewPage);
    const block = {
      type: "tool",
      stage: "running",
      name: "Bash",
      parameters: JSON.stringify({
        command: "pnpm -F wave-webview run test:e2e -- focus-fold",
        description: "跑折叠卡相关的 e2e",
      }),
      compactParams: "跑折叠卡相关的 e2e",
    };
    await initFocus(injector, [block] as unknown as Message["blocks"]);

    const head = webviewPage.getByTestId("focus-fold-head").first();
    await expect(head).toContainText("跑折叠卡相关的 e2e");
    // 只比文案那一段：行尾的秒数每帧都在变，不属于「文案」；也不能读
    // `.focus-fold-label` 的 `textContent` —— 进行态的扫光层在同一个 span 里
    // 复制了一份同样的文案（`aria-hidden`），读出来是两份拼在一起。
    const labelText = () =>
      webviewPage
        .locator(".focus-fold-label")
        .first()
        .evaluate((el) => el.firstChild?.textContent?.trim() ?? "");
    const before = await labelText();
    expect(before).toBe("跑折叠卡相关的 e2e");

    // 这一帧的文案按设计逐字不变，所以任何文案断言在「判据只到 running」时也
    // 成立 —— 它等不到 end 这一帧真的提交。`error` 只在 end 帧落进块里、卡随之
    // 挂上 `has-error`，先用这个会重试的断言当闸门，再比文案。
    await injector.updateMessages(
      liveTurn([
        { ...block, stage: "end", error: "END_FRAME_MARKER" },
      ] as unknown as Message["blocks"]),
    );
    await expect(webviewPage.getByTestId("focus-fold").first()).toHaveClass(
      /has-error/,
    );

    await expect(head).toContainText("跑折叠卡相关的 e2e");
    expect(await labelText()).toBe(before);
    await expect(head).not.toContainText("Bash");
  });

  test("verbose: a streaming call still shows the tool name", async ({
    webviewPage,
  }) => {
    // 判据只放到「进入过执行阶段」：参数还在流的那几秒（`start` / `streaming`）
    // 行为一个字都没改 —— 工具行照旧写工具名 + 参数尾巴（2026-12-15 拍板）。
    const injector = new MessageInjector(webviewPage);
    await injector.simulateExtensionMessage("setInitialState", {
      isAuthenticated: true,
      messages: [],
      isStreaming: false,
      sessions: [],
      permissionMode: "default",
      viewMode: "verbose",
    });
    await injector.updateMessages(
      liveTurn([
        {
          type: "tool",
          stage: "streaming",
          name: "Bash",
          // 参数故意给**完整 JSON**（真机这一刻通常是半截）：半截串本来就解不出
          // description，测不出「判据有没有被放宽到 streaming」，只有收齐的参数
          // 才让这条断言真正守住 stage 这一维。
          parameters: JSON.stringify({
            command: "pnpm -F wave-webview run test:e2e -- focus-fold",
            description: "跑折叠卡相关的 e2e",
          }),
        },
      ] as unknown as Message["blocks"]),
    );
    await injector.startStreaming();

    const row = webviewPage.locator(".tool-block-text").first();
    await expect(row).toContainText("Bash");
    // 参数尾巴照旧是**原始 JSON 的后 30 个字符**（`streaming` 那一支的写法），
    // 不是 description 单独上卡头 —— 这一档一个字都没改。
    await expect(
      webviewPage.locator(".tool-block-text .compact-params").first(),
    ).toContainText('"description"');
  });

  test("verbose: the tool row keeps 工具名 + compactParams", async ({
    webviewPage,
  }) => {
    // 描述顶替只发生在聚焦视图折叠卡卡头：完整转录的工具行（components/Message
    // 的 renderToolBlock，verbose 档与展开态各行都是它）照旧写「工具名 +
    // 参数摘要」，工具名不消失（2026-12-16 撤销此前那次顺延）。
    const injector = new MessageInjector(webviewPage);
    await injector.simulateExtensionMessage("setInitialState", {
      isAuthenticated: true,
      messages: [],
      isStreaming: false,
      sessions: [],
      permissionMode: "default",
      viewMode: "verbose",
    });
    await injector.updateMessages(
      liveTurn([
        {
          type: "tool",
          stage: "running",
          name: "Bash",
          parameters: JSON.stringify({
            command: "pnpm -F wave-webview run test:e2e -- focus-fold",
            description: "跑折叠卡相关的 e2e",
          }),
          compactParams: "跑折叠卡相关的 e2e",
        },
      ] as unknown as Message["blocks"]),
    );
    await injector.startStreaming();

    const row = webviewPage.locator(".tool-block-text").first();
    await expect(row).toContainText("Bash");
    await expect(
      webviewPage.locator(".tool-block-text .compact-params").first(),
    ).toContainText("跑折叠卡相关的 e2e");
  });

  test("任务管理这类没有 formatter 的调用：摘要为空时用描述", async ({
    webviewPage,
  }) => {
    // `TaskCreate` 没有 `formatCompactParams`，`compactParams` 恒为空串 —— 卡头
    // 唯一的文案来源就是参数里那段 description（空白压成一行）。这是
    // `executedToolHead` 里「compactParams 为空才回落到 description」那一支；
    // shell 类工具走的是另一条（formatter 本来就把它算成 compactParams）。
    const injector = new MessageInjector(webviewPage);
    await initFocus(injector, [
      {
        type: "tool",
        stage: "running",
        name: "TaskCreate",
        compactParams: "",
        parameters: JSON.stringify({
          subject: "折叠卡卡头",
          description: "把卡头文案改成描述\n第二段说明",
        }),
      },
    ] as unknown as Message["blocks"]);

    const head = webviewPage.getByTestId("focus-fold-head").first();
    await expect(head).toContainText("把卡头文案改成描述 第二段说明");
    await expect(head).not.toContainText("TaskCreate");
  });

  test("verbose: 摘要为空的调用只写工具名、不渲染弱化色那一段", async ({
    webviewPage,
  }) => {
    const injector = new MessageInjector(webviewPage);
    await injector.simulateExtensionMessage("setInitialState", {
      isAuthenticated: true,
      messages: [],
      isStreaming: false,
      sessions: [],
      permissionMode: "default",
      viewMode: "verbose",
    });
    await injector.updateMessages(
      liveTurn([
        {
          type: "tool",
          stage: "running",
          name: "TaskCreate",
          compactParams: "",
          parameters: JSON.stringify({
            subject: "折叠卡卡头",
            description: "把卡头文案改成描述\n第二段说明",
          }),
        },
      ] as unknown as Message["blocks"]),
    );
    await injector.startStreaming();

    const row = webviewPage.locator(".tool-block-text").first();
    await expect(row).toContainText("TaskCreate");
    await expect(row).not.toContainText("把卡头文案改成描述");
    // 摘要为空，行上就只有工具名，没有 `.compact-params` 那一段。
    await expect(
      webviewPage.locator(".tool-block-text .compact-params"),
    ).toHaveCount(0);
  });

  test("expanding the card still shows the real command", async ({
    webviewPage,
  }) => {
    const injector = new MessageInjector(webviewPage);
    await initFocus(injector, [
      {
        type: "tool",
        stage: "running",
        name: "Bash",
        parameters: JSON.stringify({
          command: "pnpm -F wave-webview run test:e2e -- focus-fold",
          description: "跑折叠卡相关的 e2e",
        }),
        compactParams: "跑折叠卡相关的 e2e",
        result: "  3 passed",
      },
    ] as unknown as Message["blocks"]);

    const head = webviewPage.getByTestId("focus-fold-head").first();
    await expect(head).toContainText("跑折叠卡相关的 e2e");
    await head.click();

    // 卡头换成描述，展开后的正文里命令与输出照旧（renderShellIO 一个字没动）。
    const body = webviewPage.locator(".bash-command").first();
    await expect(body).toContainText(
      "pnpm -F wave-webview run test:e2e -- focus-fold",
    );
    await expect(
      webviewPage.locator(".bash-command-output").first(),
    ).toContainText("3 passed");
  });

  test("the settled card still shows the call count", async ({
    webviewPage,
  }) => {
    const injector = new MessageInjector(webviewPage);
    await initFocus(injector, [
      {
        type: "tool",
        stage: "running",
        name: "Bash",
        parameters: JSON.stringify({
          command: "pnpm -F wave-webview run test:e2e -- focus-fold",
          description: "跑折叠卡相关的 e2e",
        }),
        compactParams: "跑折叠卡相关的 e2e",
      },
    ] as unknown as Message["blocks"]);
    await expect(
      webviewPage.getByTestId("focus-fold-head").first(),
    ).toContainText("跑折叠卡相关的 e2e");

    // 轮结束 ⇒ 结算卡：文案换成活动量，description 不再出现。
    await injector.endStreaming();
    const head = webviewPage.getByTestId("focus-fold-head").first();
    await expect(head).toContainText("1 次工具调用");
    await expect(head).not.toContainText("跑折叠卡相关的 e2e");
  });

  test("集外工具（MCP）带 description 也不让位：卡头仍是工具名", async ({
    webviewPage,
  }) => {
    // 2026-12-08 限缩的反向。第三方工具的 description 是它自己 schema 的字段
    // （常常是工单 / 评论正文），工具名才是「哪个连接器、哪个动作」这个唯一稳定
    // 的身份 —— 集外一律「工具名 + 摘要」，描述不参与。
    const injector = new MessageInjector(webviewPage);
    await initFocus(injector, [
      {
        type: "tool",
        stage: "running",
        name: "mcp__github__create_issue",
        parameters: JSON.stringify({ description: "登录接口 500 的工单正文" }),
        compactParams: "",
      },
    ] as unknown as Message["blocks"]);

    const head = webviewPage.getByTestId("focus-fold-head").first();
    await expect(head).toContainText("mcp__github__create_issue");
    await expect(head).not.toContainText("工单正文");
  });
});
