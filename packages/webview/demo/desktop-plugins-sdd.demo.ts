import { test, expect } from "../e2e/utils/desktopTestHarness.js";
import { MessageInjector } from "../e2e/utils/messageInjector.js";
import { WRITE_TOOL_NAME, type Message } from "wave-agent-sdk";
import {
  screenshotWebp,
  elementScreenshotWebp,
} from "../e2e/utils/screenshot.js";
import { openPluginMarketFromSidebar } from "./desktopPluginMarket.js";

// Desktop 4.1 SDD / 5.2 插件 screenshots — captured inside the desktop layout.
const DIR_A = "/Users/dev/projects/wave-agent";

const baseConfig = {
  messages: [],
  isStreaming: false,
  sessions: [],
  isAuthenticated: true,
  permissionMode: "default",
};

/** Single-pane desktop layout; optionally seeds messages via setInitialState. */
async function setup(
  webviewPage: Parameters<typeof screenshotWebp>[0],
  injector: MessageInjector,
  messages: unknown[] = [],
) {
  await injector.simulateExtensionMessage("desktopWorkdirState", {
    workdir: DIR_A,
    recentWorkdirs: [DIR_A],
    host: "local",
    hosts: ["local"],
  });
  await injector.waitForChatAppReady();
  await injector.simulateExtensionMessage("setInitialState", {
    ...baseConfig,
    messages,
  });
  await webviewPage.waitForSelector('[data-testid="message-input"]', {
    state: "visible",
  });
}

test.describe("Desktop SDD / 插件 screenshots", () => {
  test("4.1 SDD 规格编写流程", async ({ webviewPage }) => {
    const injector = new MessageInjector(webviewPage);
    await webviewPage.setViewportSize({ width: 960, height: 640 });
    const messages: Message[] = [
      {
        id: "msg_sdd_user",
        role: "user",
        timestamp: "2025-07-10T09:00:00.000Z",
        blocks: [
          {
            type: "text",
            content:
              "我们想做一个客户管理系统（CRM），核心是客户档案、跟进记录、合同管理和数据看板，帮我按规格优先的流程来推进。",
          },
        ],
      },
      {
        id: "msg_sdd_spec",
        role: "assistant",
        timestamp: "2025-07-10T09:00:02.000Z",
        blocks: [
          {
            type: "text",
            content:
              "好的，我先编写功能规格说明 `docs/specs/crm/customer-management.md`。\n\n**核心模块：**\n- 客户档案：分级管理、联系人、标签\n- 跟进记录：时间线、下次跟进提醒\n- 合同管理：合同关联、到期提醒\n- 数据看板：销售漏斗、转化统计\n\n规格共 4 个用户故事、12 个验收场景，稍后请你确认。",
          },
        ],
      },
      {
        id: "msg_sdd_write",
        role: "assistant",
        timestamp: "2025-07-10T09:00:03.000Z",
        blocks: [
          {
            type: "tool",
            name: WRITE_TOOL_NAME,
            stage: "end",
            compactParams:
              "docs/specs/crm/customer-management.md 19 lines, 380 chars",
            parameters: JSON.stringify({
              file_path: "docs/specs/crm/customer-management.md",
              content: `---
name: 客户管理系统
description: 客户档案、跟进记录、合同管理与数据看板的统一规格说明
order: 1
---

# 客户管理系统功能规格

## 用户场景与测试

- P1 客户档案管理：作为销售，我希望维护客户档案，以便集中管理客户信息
- P1 跟进记录：作为销售，我希望记录跟进时间线，以便掌握客户沟通进展
- P2 合同管理：作为销售，我希望管理合同信息，以便跟踪合同状态
- P2 数据看板：作为管理者，我希望查看销售漏斗，以便了解转化情况`,
            }),
            result: "File created (19 lines, 380 characters)",
            shortResult: "File created (19 lines, 380 characters)",
          },
        ],
      },
    ];
    await setup(webviewPage, injector, messages);
    await webviewPage.waitForSelector(".write-preview-box");
    await elementScreenshotWebp(
      webviewPage.locator(".messages-container"),
      "../../docs/public/screenshots/desktop-sdd-workflow.webp",
    );
  });

  test("5.2 1) 安装插件（插件市场整页）", async ({ webviewPage }) => {
    const injector = new MessageInjector(webviewPage);
    await webviewPage.setViewportSize({ width: 960, height: 720 });
    await setup(webviewPage, injector);

    await openPluginMarketFromSidebar(webviewPage, injector, {
      anchorWorkdir: DIR_A,
      marketplaces: [
        { name: "wave-plugins-official", isBuiltin: true },
        { name: "wave-community" },
      ],
      plugins: [
        {
          id: "git-workflow@wave-plugins-official",
          name: "Git Workflow",
          description:
            "集成 Git 工作流，支持智能提交信息生成、PR 审查和冲突解决",
          marketplace: "wave-plugins-official",
          installed: false,
          latestVersion: "2.3.1",
        },
        {
          id: "kubernetes-helper@wave-plugins-official",
          name: "Kubernetes Helper",
          description: "简化 K8s 集群管理，提供 Pod 诊断、日志查询和资源监控",
          marketplace: "wave-plugins-official",
          installed: false,
          latestVersion: "1.8.0",
        },
        {
          id: "database-explorer@wave-community",
          name: "Database Explorer",
          description:
            "连接多种数据库（PostgreSQL、MySQL、MongoDB），支持智能查询和 schema 可视化",
          marketplace: "wave-community",
          installed: false,
          latestVersion: "0.9.5",
        },
      ],
    });

    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/desktop-plugin-market.webp",
    );

    // 行内「安装」→ 作用域选择弹窗（提示走同款气泡，按钮无原生 title）
    await webviewPage
      .locator(".settings-plugin-row", { hasText: "Git Workflow" })
      .getByRole("button", { name: "安装", exact: true })
      .click();
    await expect(
      webviewPage.getByRole("dialog", { name: "选择安装作用域" }),
    ).toBeVisible();
    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/desktop-plugin-scope.webp",
    );
  });

  test("5.2 2) 查看已安装插件与安装作用域", async ({ webviewPage }) => {
    const injector = new MessageInjector(webviewPage);
    await webviewPage.setViewportSize({ width: 960, height: 720 });
    await setup(webviewPage, injector);

    await openPluginMarketFromSidebar(webviewPage, injector, {
      anchorWorkdir: DIR_A,
      marketplaces: [{ name: "wave-plugins-official", isBuiltin: true }],
      plugins: [
        {
          id: "code-reviewer@wave-plugins-official",
          name: "Code Reviewer",
          description:
            "AI 驱动的代码审查工具，自动检测安全漏洞、性能问题和最佳实践违规",
          marketplace: "wave-plugins-official",
          installed: true,
          enabled: true,
          version: "3.1.2",
          latestVersion: "3.2.0",
          scope: "user",
        },
        {
          id: "document-skills@wave-plugins-official",
          name: "Document Skills",
          description:
            "专业的文档处理技能包：DOCX 创建与修订、PDF 处理、演示文稿与表格分析",
          marketplace: "wave-plugins-official",
          installed: true,
          enabled: true,
          version: "2.1.0",
          latestVersion: "2.1.0",
          scope: "project",
        },
        {
          id: "api-docs-generator@wave-plugins-official",
          name: "API Docs Generator",
          description: "从代码自动生成 OpenAPI 文档，支持实时预览和交互式测试",
          marketplace: "wave-plugins-official",
          installed: false,
          latestVersion: "1.4.0",
        },
      ],
    });

    // 筛选出已安装插件的状态与作用域（作用域下拉即更换入口；「已安装」态不再有按钮）
    await webviewPage.getByRole("button", { name: /^已安装/ }).click();
    await expect(webviewPage.getByText("Code Reviewer")).toBeVisible();
    await expect(webviewPage.getByText("API Docs Generator")).toHaveCount(0);
    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/desktop-plugin-installed.webp",
    );
  });

  test("5.2 3) 侧边栏入口打开插件市场整页", async ({ webviewPage }) => {
    const injector = new MessageInjector(webviewPage);
    await webviewPage.setViewportSize({ width: 1280, height: 800 });
    await setup(webviewPage, injector);

    await openPluginMarketFromSidebar(webviewPage, injector, {
      anchorWorkdir: DIR_A,
      marketplaces: [
        { name: "wave-plugins-official", isBuiltin: true },
        { name: "wave-community" },
      ],
      plugins: [
        {
          id: "git-workflow@wave-plugins-official",
          name: "Git Workflow",
          description:
            "集成 Git 工作流，支持智能提交信息生成、PR 审查和冲突解决",
          marketplace: "wave-plugins-official",
          installed: false,
          latestVersion: "2.3.1",
        },
        {
          id: "code-reviewer@wave-plugins-official",
          name: "Code Reviewer",
          description:
            "AI 驱动的代码审查工具，自动检测安全漏洞、性能问题和最佳实践违规",
          marketplace: "wave-plugins-official",
          installed: true,
          enabled: true,
          version: "3.1.2",
          latestVersion: "3.2.0",
          scope: "user",
        },
        {
          id: "database-explorer@wave-community",
          name: "Database Explorer",
          description: "连接多种数据库（PostgreSQL、MySQL、MongoDB）",
          marketplace: "wave-community",
          installed: false,
          latestVersion: "0.9.5",
        },
      ],
    });

    // 鼠标移开入口 + 收起入口 Tooltip，截图只留页面本身
    await webviewPage.mouse.move(900, 400);
    await webviewPage.evaluate(() =>
      (document.activeElement as HTMLElement | null)?.blur(),
    );
    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/desktop-plugin-market-sidebar.webp",
    );

    // 返回当前会话：整页退出、会话视图回归（spec 场景 2）
    await webviewPage.getByTestId("plugin-market-back").click();
    await expect(webviewPage.getByTestId("plugin-market-page")).toHaveCount(0);
    await expect(webviewPage.getByTestId("chat-container")).toBeVisible();
  });

  test("5.2 3) 插件画的面板：code-modernization 现代化进度", async ({
    webviewPage,
  }) => {
    const injector = new MessageInjector(webviewPage);
    await webviewPage.setViewportSize({ width: 1200, height: 940 });

    const messages: Message[] = [
      {
        id: "msg_cm_user",
        role: "user",
        timestamp: "2025-07-10T10:00:00.000Z",
        blocks: [
          {
            type: "text",
            content:
              "/code-modernization:modernize-preflight crm-core --source ./legacy/crm\n\n这个系统是 Java 8 + Spring 3 的老客户管理系统，没人敢动。先带我看清它现在跑什么，再规划怎么升到当前的 LTS。",
          },
        ],
      },
      {
        id: "msg_cm_assistant",
        role: "assistant",
        timestamp: "2025-07-10T10:00:06.000Z",
        blocks: [
          {
            type: "text",
            content:
              "预检过了：**142 个文件、11 个模块**，`mvn -o test` 能在这台机器上跑通，有 3 处源码指向已下线的内部仓库。评估建议 **uplift**（同栈升级），不建议重写。\n\n进度面板已经开在右侧，下面每一步都会自己刷新。",
          },
        ],
      },
    ];
    await setup(webviewPage, injector, messages);

    // 插件跑在 CLI 进程里，面板只把**元信息**推给宿主；树由 surface 拉、宿主回包
    // （spec `ecosystem/plugin-mods.md`「架构约束」）。这里两份都由测试直接注入。
    const modId = "code-modernization:modernize";
    const paneId = "progress";
    await injector.simulateExtensionMessage("desktopModPanelUpdate", {
      payload: {
        sessionId: "demo",
        modId,
        paneId,
        title: "现代化进度",
        revision: 1,
        stale: true,
      },
    });
    // 一步一行：左侧状态字形 + 中间「第几步 · 命令」与这步产出 + 右侧状态。
    const step = (
      mark: string,
      markColor: string,
      title: string,
      detail: string,
      state: string,
      stateColor: string,
    ) => ({
      type: "Box",
      props: { flexDirection: "row", gap: "sm", alignItems: "flex-start" },
      children: [
        {
          type: "Text",
          props: { size: "footnote", color: markColor },
          children: [mark],
        },
        {
          type: "Box",
          props: { flexDirection: "column", flexGrow: 1, gap: 2 },
          children: [
            {
              type: "Text",
              props: { size: "body", weight: "medium" },
              children: [title],
            },
            {
              type: "Text",
              props: { size: "caption", color: "subtle" },
              children: [detail],
            },
          ],
        },
        {
          type: "Text",
          props: { size: "caption", color: stateColor },
          children: [state],
        },
      ],
    });
    const done = (title: string, detail: string) =>
      step("✓", "success", title, detail, "已完成", "success");
    const next = (title: string, detail: string) =>
      step("○", "inactive", title, detail, "待运行", "inactive");

    await injector.simulateExtensionMessage("desktopModPanelRender", {
      tabId: `mod:${modId}:${paneId}`,
      revision: 1,
      tree: {
        type: "Box",
        props: { flexDirection: "column", gap: "lg", padding: "lg" },
        children: [
          {
            type: "Box",
            props: { flexDirection: "column", gap: 4 },
            children: [
              {
                type: "Text",
                props: { size: "title", weight: "semibold" },
                children: ["CRM 核心 · 现代化"],
              },
              {
                type: "Text",
                props: { size: "footnote", color: "subtle" },
                children: ["第 4 步 / 共 9 步 · uplift 同栈升级"],
              },
            ],
          },
          {
            type: "Progress",
            props: { label: "整体进度", value: 32, max: 100 },
            children: [],
          },
          {
            type: "Box",
            props: { flexDirection: "column", gap: "md" },
            children: [
              done("1 意图 · modernize", "uplift（同栈升级）· 写进 INTENT.md"),
              done("2 预检 · preflight", "构建可复现 · 3 处缺失源已找到"),
              done("3 评估 · assess", "142 个文件 · 9 处高风险依赖"),
              step(
                "●",
                "claude",
                "4 结构图 · map",
                "依赖、数据流、入口点与业务流",
                "进行中",
                "claude",
              ),
              next("5 业务规则 · extract-rules", "给定/当/则 卡片 + 代码位置"),
              next("6 规则复核 · review", "人确认或纠正判错的规则"),
              next("7 方案 · brief", "分阶段计划，批准后才动代码"),
              next("8 迁移 · uplift", "按阶段改代码，一次一单元"),
              next("9 验证 · prove", "新旧行为比对 · 金丝雀"),
            ],
          },
          {
            type: "Box",
            props: { flexDirection: "column", gap: 4 },
            children: [
              {
                type: "Text",
                props: { size: "footnote", color: "subtle" },
                children: ["下一步"],
              },
              {
                type: "Text",
                props: { size: "body" },
                children: [
                  "modernize-extract-rules —— 把业务规则抽成带 file:line 的卡片，每条再由另一个 agent 复核一遍",
                ],
              },
            ],
          },
          {
            type: "Box",
            props: { flexDirection: "row", gap: "sm" },
            children: [
              {
                type: "Button",
                props: {
                  key: "report",
                  variant: "primary",
                  label: "打开 REPORT.html",
                },
                children: [],
              },
              {
                type: "Button",
                props: {
                  key: "next",
                  variant: "secondary",
                  label: "运行下一步",
                },
                children: [],
              },
            ],
          },
        ],
      },
    });

    await webviewPage.waitForSelector('[data-testid="mod-panel"]', {
      state: "visible",
    });
    await expect(webviewPage.getByText("CRM 核心 · 现代化")).toBeVisible();
    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/desktop-code-modernization.webp",
    );
  });
});
