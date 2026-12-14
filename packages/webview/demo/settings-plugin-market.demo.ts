import { test } from "../e2e/utils/webviewTestHarness.js";
import {
  openSettings,
  simulateHostMessage,
} from "../e2e/utils/settingsHarness.js";
import { screenshotWebp } from "../e2e/utils/screenshot.js";

/**
 * 设置页「插件市场」截图（spec ecosystem/plugin「插件市场」）。
 *
 * 插件市场从聊天区的弹窗迁入设置页（`/plugin` 与设置页导航项同一入口），因此
 * 截图走 settings.js 独立 bundle（settingsHarness），不再是 chat bundle 的
 * showDialog(plugin)。
 *
 * 市场命名与来源管理（场景 5 / 15–18）：市场 tab 直接显示市场自身名称，顺序即宿主
 * 下发顺序；tab 行右侧两个纯图标入口（加号 = 添加市场、齿轮 = 管理市场）。
 */

const MARKETPLACES = [
  { name: "wave-plugins-official", isBuiltin: true },
  { name: "wave-community" },
];

/** 锚点工程（spec A-018）：宿主下发 listPluginsResponse 时回带的「当前工程」——
 *  桌面端即当前选中对话所属工程。弹窗的 project / local 两档与气泡都相对它讲。 */
const ANCHOR_WORKDIR = "/Users/me/code-wave";

const PLUGINS = [
  {
    id: "git-workflow@wave-plugins-official",
    name: "Git Workflow",
    description: "集成 Git 工作流，支持智能提交信息生成、PR 审查和冲突解决",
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
    id: "chrome-devtools@wave-plugins-official",
    name: "Chrome DevTools",
    description: "浏览器自动化与性能分析：抓取网络请求、截图和 Lighthouse 报告",
    marketplace: "wave-plugins-official",
    installed: true,
    enabled: true,
    version: "2.1.0",
    latestVersion: "2.1.0",
    scope: "project",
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
  {
    id: "api-docs-generator@wave-community",
    name: "API Docs Generator",
    description: "从代码自动生成 OpenAPI 文档，支持实时预览和交互式测试",
    marketplace: "wave-community",
    installed: false,
    latestVersion: "1.4.0",
  },
];

/** 打开设置页并直达「插件市场」，回发市场与插件列表。 */
async function openPluginMarket(page: Parameters<typeof openSettings>[0]) {
  await openSettings(page, {
    width: 1000,
    height: 760,
    settingsState: { nav: "plugins" },
  });
  await simulateHostMessage(page, {
    command: "listMarketplacesResponse",
    marketplaces: MARKETPLACES,
  });
  await simulateHostMessage(page, {
    command: "listPluginsResponse",
    anchorWorkdir: ANCHOR_WORKDIR,
    plugins: PLUGINS,
  });
  // 打开视图触发的后台清单刷新在宿主侧已完成（只拉检出、不升级插件）：
  // 截图不带瞬态的「检查更新中」，模型 = 宿主带 refreshed 标记的补发
  // （宿主每次 listPluginsResponse 都回带 anchorWorkdir，补发不例外）
  await simulateHostMessage(page, {
    command: "listPluginsResponse",
    plugins: PLUGINS,
    anchorWorkdir: ANCHOR_WORKDIR,
    refreshed: true,
  });
  await page.locator(".settings-plugin-list").waitFor({ state: "visible" });
}

test.describe("设置页插件市场截图", () => {
  test("市场列表 / 版本三态 / 作用域弹窗 / 管理市场 / 添加插件市场 / 搜索过滤", async ({
    webviewPage,
  }) => {
    await openPluginMarket(webviewPage);

    /* 市场命名（场景 5 / A-011）：tab 文案即市场自身名称，顺序即宿主下发顺序；
       视图不再做「插件市场 / 自定义市场N」这层显示名映射。 */

    /* 市场来源入口（场景 16/18）：与市场 tab 同处工具栏一行、紧跟在 tab 条右侧
       （工具条不换行，宽度不足时由 tab 条自身横向滚动消化 —— 见 SettingsPage.css）；
       只有加号 → 齿轮两个图标入口（「更新」不在这行），图标按钮内无可见文字，
       文案由 aria-label 与悬浮提示承载，页头不设「添加插件市场」。 */
    // 悬浮提示（场景 16）：气泡在按钮下方，不用原生 title；鼠标移开后消失
    await webviewPage.getByTestId("plugins-add-market").hover();
    await webviewPage.getByTestId("plugins-manage-markets").hover();
    await webviewPage.mouse.move(0, 0);

    /* 当前市场「更新」（场景 15）：在筛选行里、筛选分段器右侧、搜索框之前，带该市场
       的可更新数量；筛选行 = 分段器 → 「更新 N」→（弹性空白）→ 贴右端的搜索框。 */
    // 版本三态：未安装=单个可安装版本、有新版=一个升级胶囊「v旧 → v新」+「可更新」、
    // 最新=单个版本。两个版本号同在一个胶囊里（左灰=已安装、右橙=最新、中间箭头）
    const upgrade = webviewPage
      .locator(".settings-plugin-row", { hasText: "Code Reviewer" })
      .locator(".settings-plugin-upgrade");
    await upgrade
      .locator(".settings-plugin-upgrade-arrow")
      .waitFor({ state: "visible" });
    // 已安装且已是最新那一行（Chrome DevTools）没有状态按钮，只有作用域下拉

    /* 行内提示与作用域下拉同款（场景 8/10 + A-020）：升级胶囊、可更新行的「更新」都在
       元素下方出气泡（编辑器气泡配色），而不是系统原生 title（原生提示是系统配色、
       与视图其余提示不同源）；「安装」按钮不给气泡——文字已把动作说清，气泡只会重复
       一遍（A-020）。整行都没有原生 title。 */
    const reviewerRow = webviewPage.locator(".settings-plugin-row", {
      hasText: "Code Reviewer",
    });
    await upgrade.hover();
    await webviewPage.mouse.move(0, 0);

    await reviewerRow
      .getByRole("button", { name: "更新", exact: true })
      .hover();
    await webviewPage.mouse.move(0, 0);

    // 未安装行的「安装」：悬浮不出任何气泡
    const installBtn = webviewPage
      .locator(".settings-plugin-row", { hasText: "Git Workflow" })
      .getByRole("button", { name: "安装", exact: true });
    await installBtn.hover();
    await webviewPage.waitForTimeout(300);
    await webviewPage.mouse.move(0, 0);

    /* 作用域胶囊的悬浮提示（场景 22）：行内文案维持现状，气泡只说明该插件在当前锚点
       工程的归属——一行「工程名（工程根目录）」，不加「所属项目」这类行首标签、也不列出
       别的工程里的启用记录；只以用户作用域安装的插件不属于任何工程 → 说明「所有项目
       可用」。文案虽只有一行，长工程路径仍必须按宽度折行（默认 nowrap + ellipsis 会
       截成 `.../code-wave`），故气泡仍带 tooltip-multiline；原生 title 已去掉（与图标
       按钮同一套做法，避免系统提示与自定义气泡并弹）。 */
    const devtoolsRow = webviewPage.locator(".settings-plugin-row", {
      hasText: "Chrome DevTools",
    });
    await devtoolsRow.locator(".settings-plugin-scope").hover();
    await webviewPage.mouse.move(0, 0);

    // 只以用户作用域安装：气泡说明「所有项目可用」
    await webviewPage
      .locator(".settings-plugin-row", { hasText: "Code Reviewer" })
      .locator(".settings-plugin-scope")
      .hover();
    await webviewPage.mouse.move(0, 0);

    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/spec-plugin-market.webp",
    );

    /* 当前市场「更新」的确认弹窗（场景 21）：点「更新」先弹确认、不直接下发；正文
       注明作用范围「<市场名> 市场下」，清单只列**该市场**里可更新插件的名称、版本
       变化（v旧 → v新）与安装作用域。先看官方市场那份，再切到社区市场看那份（社区
       那条临时补成可更新且缺作用域 → 覆盖「未知」），截图取后者。 */
    await simulateHostMessage(webviewPage, {
      command: "listPluginsResponse",
      anchorWorkdir: ANCHOR_WORKDIR,
      plugins: PLUGINS.map((p) =>
        p.id === "database-explorer@wave-community"
          ? { ...p, installed: true, version: "0.9.0", latestVersion: "0.9.5" }
          : p,
      ),
    });
    await webviewPage.getByTestId("plugins-update-market").click();
    let updateDialog = webviewPage.getByRole("alertdialog");
    await updateDialog.waitFor({ state: "visible" });
    await webviewPage.getByTestId("confirm-dialog-cancel").click();

    await webviewPage.getByRole("tab", { name: /wave-community/ }).click();
    await webviewPage.getByTestId("plugins-update-market").click();
    updateDialog = webviewPage.getByRole("alertdialog");
    await updateDialog.waitFor({ state: "visible" });
    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/spec-plugin-update-confirm.webp",
    );
    // 取消：关弹窗、不下发更新；宿主数据复原到基线并切回官方市场
    await webviewPage.getByTestId("confirm-dialog-cancel").click();
    await simulateHostMessage(webviewPage, {
      command: "listPluginsResponse",
      anchorWorkdir: ANCHOR_WORKDIR,
      plugins: PLUGINS,
    });
    await webviewPage
      .getByRole("tab", { name: /wave-plugins-official/ })
      .click();

    /* 切换市场时分段器复位为「全部」（场景 6）：先在官方市场选「已安装」，再切到社区
       市场，分段器应回到「全部」——不继承上一个市场选的分组。 */
    await webviewPage
      .locator(".settings-plugin-chip", { hasText: "已安装" })
      .click();
    await webviewPage.getByRole("tab", { name: /wave-community/ }).click();
    await webviewPage
      .getByRole("tab", { name: /wave-plugins-official/ })
      .click();

    // 安装：行内「安装」→ 作用域弹窗（默认 user）；exact 避开筛选行的「已安装/未安装」
    await webviewPage
      .getByRole("button", { name: "安装", exact: true })
      .click();
    /* project / local 两档都标明写进哪个工程（场景 12/13）：**一行**「当前项目：工程名
       （工程根目录）」——只写「项目配置」「本地仓库」用户无法确认是哪个仓库，重名时靠路
       径区分（名字加粗先被读到，路径紧跟其后）；user 档不带工程名（它不属于任何工程）。 */
    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/spec-plugin-scope.webp",
    );
    await webviewPage.keyboard.press("Escape");

    /* 管理插件市场（场景 16）：列出全部市场（行文案即市场自身名称）—— 官方市场
       行标「官方」且不可移除，自定义市场可移除；底部是「添加插件市场」。 */
    await webviewPage.getByTestId("plugins-manage-markets").click();
    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/spec-plugin-manage-markets.webp",
    );

    /* 市场多到超出弹窗高度（场景 16）：滚动只发生在市场列表这一块，标题行与底部
       「添加插件市场」位置固定。临时把市场堆到 18 个把列表撑到溢出。 */
    await simulateHostMessage(webviewPage, {
      command: "listMarketplacesResponse",
      marketplaces: [
        ...MARKETPLACES,
        { name: "team-toolkit" },
        { name: "data-tools" },
        { name: "design-system" },
        { name: "infra-ops" },
        { name: "mobile-platform" },
        ...Array.from({ length: 11 }, (_, i) => ({
          name: `team-market-${i + 1}`,
        })),
      ],
    });
    const manageDialog = webviewPage.getByRole("dialog", {
      name: "管理插件市场",
    });
    const manageList = manageDialog.locator(".settings-market-manage-list");
    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/spec-plugin-manage-markets-scroll.webp",
    );
    await manageList.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    // 复原到 2 个市场，后续「添加新市场」链路仍按基线数据走
    await simulateHostMessage(webviewPage, {
      command: "listMarketplacesResponse",
      marketplaces: MARKETPLACES,
    });

    // 弹窗内入口与 tab 行的加号入口等价（场景 18）：先验证弹窗内那条路径，
    // 再关掉用加号图标走一遍：填远程仓库地址 → 添加 → 宿主刷新列表 → 自动切到新市场。
    // 两个入口打开的弹窗标题都叫「添加插件市场」（标题与入口同名）
    await webviewPage.getByTestId("plugins-manage-add").click();
    await webviewPage.keyboard.press("Escape");
    await webviewPage.getByTestId("plugins-add-market").click();
    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/spec-plugin-new-market.webp",
    );
    await webviewPage.getByRole("tab", { name: "远程仓库" }).click();
    await webviewPage.getByLabel("市场地址").fill("netease/team-plugins");
    // exact：tab 行的加号图标按钮 aria-label「添加插件市场」也含「添加」
    await webviewPage
      .getByRole("button", { name: "添加", exact: true })
      .click();

    // 宿主添加成功后刷新两份列表：多出来的 team-plugins 成为当前市场
    await simulateHostMessage(webviewPage, {
      command: "listMarketplacesResponse",
      marketplaces: [...MARKETPLACES, { name: "team-plugins" }],
    });
    await simulateHostMessage(webviewPage, {
      command: "listPluginsResponse",
      anchorWorkdir: ANCHOR_WORKDIR,
      plugins: [
        ...PLUGINS,
        {
          id: "team-lint@team-plugins",
          name: "Team Lint",
          description: "团队自定义规范检查",
          marketplace: "team-plugins",
          installed: false,
          latestVersion: "1.0.0",
        },
      ],
    });

    // 切回官方市场
    await webviewPage
      .getByRole("tab", { name: /wave-plugins-official/ })
      .click();

    // 唯一可更新的插件也变成最新版 → 「更新」按钮整体消失（无更新则不显示）
    await simulateHostMessage(webviewPage, {
      command: "listPluginsResponse",
      anchorWorkdir: ANCHOR_WORKDIR,
      plugins: PLUGINS.map((p) =>
        p.latestVersion === "3.2.0" ? { ...p, latestVersion: "3.1.2" } : p,
      ),
    });
    // 复原，搜索过滤仍按原数据走
    await simulateHostMessage(webviewPage, {
      command: "listPluginsResponse",
      anchorWorkdir: ANCHOR_WORKDIR,
      plugins: PLUGINS,
    });

    // 搜索：限定在当前市场内按名称 / 描述过滤
    await webviewPage.getByLabel("搜索插件").fill("git");
    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/plugin-search-filtered.webp",
    );

    /* 市场切换条放不下时两端的渐隐提示（场景 5）：条上隐藏了滚动条（设计师 0915
       要求），没有提示用户就无从知道一侧还有市场。这里补足到 6 个市场把条撑到溢出。 */
    await simulateHostMessage(webviewPage, {
      command: "listMarketplacesResponse",
      marketplaces: [
        ...MARKETPLACES,
        { name: "team-toolkit" },
        { name: "data-tools" },
        { name: "design-system" },
        { name: "infra-ops" },
        { name: "mobile-platform" },
      ],
    });
    const strip = webviewPage.locator(".settings-tabs");

    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/spec-plugin-market-tabs-fade.webp",
    );

    // 滚到最右端：右端渐隐消失、左端出现
    await strip.evaluate((el) => {
      el.scrollLeft = el.scrollWidth;
    });

    /* 添加市场后自动选中的新切换项若落在可视区外，切换条自动滚过去（场景 18）：
       此刻条已滚到最右，新市场会追加在最右端之外 —— 不滚的话用户看到的是
       「选中项不见了」。加完验证：新 tab 处于选中态、且四边都在切换条可视区内
       （而不是被裁在条外）；右侧入口的位置不因此移动。 */
    await webviewPage.getByTestId("plugins-add-market").click();
    await webviewPage.getByRole("tab", { name: "远程仓库" }).click();
    await webviewPage.getByLabel("市场地址").fill("netease/platform-team");
    await webviewPage
      .getByRole("button", { name: "添加", exact: true })
      .click();
    await simulateHostMessage(webviewPage, {
      command: "listMarketplacesResponse",
      marketplaces: [
        ...MARKETPLACES,
        { name: "team-toolkit" },
        { name: "data-tools" },
        { name: "design-system" },
        { name: "infra-ops" },
        { name: "mobile-platform" },
        { name: "platform-team" },
      ],
    });
    // 等新市场那一项挂出来再取景（等待语义：只等元素出现，不校验选中态/位置/数量）
    await webviewPage
      .getByRole("tab", { name: "platform-team" })
      .waitFor({ state: "visible" });
    await screenshotWebp(
      webviewPage,
      "../../docs/public/screenshots/spec-plugin-market-tab-autoscroll.webp",
    );
  });
});
