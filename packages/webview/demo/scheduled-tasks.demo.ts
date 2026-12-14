import { test } from "../e2e/utils/desktopTestHarness.js";
import type { Page } from "@playwright/test";
import { MessageInjector } from "../e2e/utils/messageInjector.js";
import { screenshotWebp } from "../e2e/utils/screenshot.js";
import { seedSidebarSessions } from "./sidebarSeed.js";

// 定时任务整页（spec automation/scheduled-tasks.md）：侧栏「定时任务」进入的
// 列表 + 详情 + 表单。宿主消息一律照主进程真实下发的 command 与字段注入
// （desktopWorkdirState / setInitialState / desktopScheduledTasks /
// desktopListGitBranches → desktopGitBranches），没有替身页面。
const REPO = "/Users/dev/projects/wave-agent";
/** 不是 git 仓库的工作目录：宿主的分支探测回 `result: null`。 */
const NO_GIT = "/Users/dev/notes";
/** 任务文件读不出来时，面板上显示的那个路径（真机在 userData 下）。 */
const TASKS_FILE =
  "/Users/dev/Library/Application Support/wave-desktop/scheduled-tasks.json";

const HOSTS = [{ id: "local", label: "本机" }];

const initialState = {
  messages: [],
  isStreaming: false,
  sessions: [],
  isAuthenticated: true,
  permissionMode: "default",
};

/** 整页 + 侧栏的桌面端形态（与 desktop-plugin-market-sidebar 同视口）。 */
const VIEWPORT = { width: 1280, height: 800 };

/** 本地钟点的 ISO —— 页面上显示的是本地时间，别写死 UTC 偏移。 */
function localStampIso(
  dayOffset: number,
  hour: number,
  minute: number,
): string {
  const date = new Date();
  date.setDate(date.getDate() + dayOffset);
  date.setHours(hour, minute, 0, 0);
  return date.toISOString();
}

const taskDeps = {
  id: "t-deps",
  name: "每日依赖巡检",
  prompt: "看一下今天的依赖更新，把值得升的列出来并说明风险。",
  host: "local",
  workdir: REPO,
  schedule: { cron: "7 9 * * *" },
  scheduleText: "每天 09:07",
  enabled: true,
  status: "active",
  createdAt: "2026-12-02T01:00:00.000Z",
  updatedAt: "2026-12-12T01:00:00.000Z",
  nextRunAt: localStampIso(1, 9, 7),
};

/** 开着「每次运行新建 worktree」的一条：列表与运行历史都用它。 */
const taskBuild = {
  id: "t-build",
  name: "构建基线冒烟",
  prompt: "在隔离副本里跑一遍 pnpm build 和单测，把失败的用例贴出来。",
  host: "local",
  workdir: REPO,
  schedule: { cron: "0 4 * * *" },
  scheduleText: "每天 04:00",
  enabled: true,
  status: "didNotRun",
  useWorktree: true,
  sourceBranch: "verify/baseline",
  createdAt: "2026-12-05T01:00:00.000Z",
  updatedAt: "2026-12-12T01:00:00.000Z",
  nextRunAt: localStampIso(1, 4, 0),
};

/** 暂停的一条：没有「下次」，用来证明那一行不是硬凑出来的。 */
const taskLogs = {
  id: "t-logs",
  name: "周末清理日志",
  prompt: "把超过 30 天的日志归档掉。",
  host: "local",
  workdir: REPO,
  schedule: { cron: "0 3 * * 6" },
  scheduleText: "每周六 03:00",
  enabled: false,
  status: "paused",
  createdAt: "2026-11-20T01:00:00.000Z",
  updatedAt: "2026-12-10T01:00:00.000Z",
};

/**
 * 建 worktree 失败时宿主存下来的那句原因：git 的输出被压成一行，长度预算按
 * RUN_FAILURE_REASON_MAX（500）—— 尾巴那句 fatal: invalid reference:
 * verify/baseline 才是「该改哪个基线分支」的唯一线索，不能像默认 120 字那样被切掉。
 */
const WORKTREE_ERROR = [
  "新建 worktree 失败：Command failed: git worktree add",
  "/Users/dev/projects/wave-agent/.wave/worktrees/calm-silver-fox -b",
  "worktree-calm-silver-fox verify/baseline",
  "fatal: invalid reference: verify/baseline",
].join(" ");

const runs = [
  {
    id: "r-build-1",
    taskId: "t-build",
    trigger: "schedule",
    dueAt: localStampIso(0, 4, 0),
    startedAt: localStampIso(0, 4, 0),
    endedAt: localStampIso(0, 4, 0),
    status: "skipped",
    skipReason: "worktree_failed",
    error: WORKTREE_ERROR,
  },
  {
    id: "r-build-0",
    taskId: "t-build",
    trigger: "catch_up",
    dueAt: localStampIso(-1, 4, 0),
    startedAt: localStampIso(-1, 9, 12),
    endedAt: localStampIso(-1, 9, 14),
    status: "failed",
    sessionId: "s-build-0",
    error:
      "起会话后这一轮报错：模型返回 400（invalid request: messages 超出上下文）",
  },
  {
    id: "r-deps-1",
    taskId: "t-deps",
    trigger: "schedule",
    dueAt: localStampIso(-1, 9, 7),
    startedAt: localStampIso(-1, 9, 8),
    endedAt: localStampIso(-1, 9, 10),
    status: "succeeded",
    sessionId: "s-deps-1",
  },
];

/** 桌面端布局：空会话状态 + 侧栏会话列表（截图里侧栏不该是空的）。 */
async function bootShell(injector: MessageInjector): Promise<void> {
  await injector.simulateExtensionMessage("desktopWorkdirState", {
    workdir: REPO,
    recentWorkdirs: [REPO],
    host: "local",
    hosts: ["local"],
  });
  await injector.waitForChatAppReady();
  await seedSidebarSessions(injector, REPO, [
    { sessionId: "s-deps-1", title: "抽取登录接口调用到 utils/auth" },
    { sessionId: "s-build-0", title: "订单列表页分页修复" },
  ]);
  await injector.simulateExtensionMessage("setInitialState", initialState);
}

/** 从侧栏进整页（真入口），再把一份任务表快照推给它。 */
async function openTasksPage(
  webviewPage: Page,
  injector: MessageInjector,
  snapshot: Record<string, unknown>,
): Promise<void> {
  await webviewPage.getByTestId("desktop-scheduled-tasks").click();
  await webviewPage.getByTestId("scheduled-tasks-page").waitFor();
  await injector.simulateExtensionMessage("desktopScheduledTasks", snapshot);
}

/**
 * 回答表单那次「这个目录是不是 git 仓库」的探测。
 *
 * 表单按**任务主机**问（`desktopListGitBranches` 带 host，与分屏选择器那份
 * 不带 host 的区别就在这里），所以回执要把主机与目录原样带回；不是仓库时
 * `result` 为 null。
 */
async function answerGitProbe(
  webviewPage: Page,
  injector: MessageInjector,
  workdir: string,
  result: Record<string, unknown> | null,
): Promise<void> {
  const handle = await webviewPage.waitForFunction(
    (expected) => {
      const messages = window.getTestMessages ? window.getTestMessages() : [];
      for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (
          message.command === "desktopListGitBranches" &&
          message.host !== undefined &&
          message.workdir === expected
        ) {
          return message;
        }
      }
      return null;
    },
    workdir,
    { timeout: 5000 },
  );
  const probe = await handle.jsonValue();
  if (!probe) throw new Error("表单没有发出分支探测：" + workdir);
  await injector.simulateExtensionMessage("desktopGitBranches", {
    workdir: probe.workdir,
    host: probe.host,
    result,
  });
}

/** 截图前把鼠标移开、焦点收掉：侧栏入口的 hover 底色与行的聚焦框别进图。 */
async function settle(webviewPage: Page): Promise<void> {
  await webviewPage.mouse.move(1180, 780);
  await webviewPage.evaluate(() =>
    (document.activeElement as HTMLElement | null)?.blur(),
  );
}

test.describe("Desktop scheduled tasks screenshots", () => {
  test("列表：下次运行时间 + 暂停的一条", async ({ webviewPage }) => {
    await webviewPage.setViewportSize(VIEWPORT);
    const injector = new MessageInjector(webviewPage);
    await bootShell(injector);
    await openTasksPage(webviewPage, injector, {
      tasks: [taskDeps, taskBuild, taskLogs],
      runs,
      hosts: HOSTS,
    });

    // 只等结构在屏：两条排着下一次的、一条暂停的都在行里；「暂停的那条没有
    // 下次时间」靠出图看，不在这里断言（demo 只负责出图）。
    await webviewPage.getByTestId("scheduled-task-next-t-deps").waitFor();
    await webviewPage.getByTestId("scheduled-task-t-logs").waitFor();

    await webviewPage.getByTestId("scheduled-task-t-deps").click();
    await webviewPage.getByTestId("scheduled-tasks-detail").waitFor();
    await settle(webviewPage);

    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/desktop-scheduled-tasks-list.webp",
    );
  });

  test("新建表单 · git 仓库目录：worktree 开关 + 基线分支", async ({
    webviewPage,
  }) => {
    await webviewPage.setViewportSize(VIEWPORT);
    const injector = new MessageInjector(webviewPage);
    await bootShell(injector);
    await openTasksPage(webviewPage, injector, {
      tasks: [taskDeps, taskBuild, taskLogs],
      runs,
      hosts: HOSTS,
    });

    await webviewPage.getByTestId("scheduled-tasks-new").click();
    await webviewPage.getByTestId("scheduled-task-form").waitFor();
    await webviewPage
      .getByTestId("scheduled-task-form-name")
      .fill("每周基线与冒烟");
    await webviewPage
      .getByTestId("scheduled-task-form-prompt")
      .fill("在工作树里跑一遍完整构建和单测，把失败用例和日志贴出来。");
    await webviewPage.getByTestId("scheduled-task-form-workdir").fill(REPO);
    await answerGitProbe(webviewPage, injector, REPO, {
      branches: ["main", "verify/baseline", "feature/login-fix"],
      current: "main",
    });

    // 是 git 仓库 → worktree 那一行在，勾上之后基线分支才出现。
    await webviewPage.getByTestId("scheduled-task-form-worktree").waitFor();
    await webviewPage.getByTestId("scheduled-task-form-worktree").check();
    await webviewPage
      .getByTestId("scheduled-task-form-branch")
      .fill("verify/baseline");
    await settle(webviewPage);

    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/desktop-scheduled-tasks-form-worktree.webp",
    );
  });

  test("新建表单 · 非 git 目录：worktree 那一行整行消失", async ({
    webviewPage,
  }) => {
    await webviewPage.setViewportSize(VIEWPORT);
    const injector = new MessageInjector(webviewPage);
    await bootShell(injector);
    await openTasksPage(webviewPage, injector, {
      tasks: [taskDeps, taskBuild, taskLogs],
      runs,
      hosts: HOSTS,
    });

    await webviewPage.getByTestId("scheduled-tasks-new").click();
    await webviewPage.getByTestId("scheduled-task-form").waitFor();
    await webviewPage
      .getByTestId("scheduled-task-form-name")
      .fill("落盘目录巡检");
    await webviewPage
      .getByTestId("scheduled-task-form-prompt")
      .fill("把这个目录里超过 30 天没改过的 markdown 列出来。");
    await webviewPage.getByTestId("scheduled-task-form-workdir").fill(NO_GIT);
    await answerGitProbe(webviewPage, injector, NO_GIT, null);

    // 不是 git 仓库 → 开关与基线分支整行都不出现，原位换一句人话。
    await webviewPage.getByTestId("scheduled-task-form-not-git").waitFor();
    await settle(webviewPage);

    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/desktop-scheduled-tasks-form-not-git.webp",
    );
  });

  test("运行历史：建不出 worktree 的原因 + 立即运行", async ({
    webviewPage,
  }) => {
    await webviewPage.setViewportSize(VIEWPORT);
    const injector = new MessageInjector(webviewPage);
    await bootShell(injector);
    await openTasksPage(webviewPage, injector, {
      tasks: [taskDeps, taskBuild, taskLogs],
      runs,
      hosts: HOSTS,
    });

    await webviewPage.getByTestId("scheduled-task-t-build").click();
    // 建 worktree 失败那一档：原因一块 + 「立即运行」；指令失败那次也各有一份。
    await webviewPage.getByTestId("scheduled-run-error-r-build-1").waitFor();
    await webviewPage.getByTestId("scheduled-run-retry-r-build-1").waitFor();
    await webviewPage.getByTestId("scheduled-run-error-r-build-0").waitFor();
    await settle(webviewPage);

    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/desktop-scheduled-tasks-run-history.webp",
    );
  });

  test("任务文件读不出来：报错面板 + 重新读取，新建置灰", async ({
    webviewPage,
  }) => {
    await webviewPage.setViewportSize(VIEWPORT);
    const injector = new MessageInjector(webviewPage);
    await bootShell(injector);
    // 宿主读不出文件时按空表起步，并把 unavailable 现场带在快照里。
    await openTasksPage(webviewPage, injector, {
      tasks: [],
      runs: [],
      hosts: HOSTS,
      unavailable: {
        path: TASKS_FILE,
        error:
          "Unexpected token '/', \"  // 手写坏掉的一份任务表\" is not valid JSON",
      },
    });

    await webviewPage.getByTestId("scheduled-tasks-unavailable").waitFor();
    await webviewPage.getByTestId("scheduled-tasks-reload").waitFor();
    await settle(webviewPage);

    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/desktop-scheduled-tasks-unavailable.webp",
    );
  });
});
