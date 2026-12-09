import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, fireEvent, screen, act } from "@testing-library/react";
import React from "react";
import {
  ArtifactsPage,
  renamePlaceholderSink,
} from "../../src/components/ArtifactsPage";
import type { ArtifactGalleryItem } from "wave-webview-fixtures";

/**
 * 创作集整页（spec desktop/desktop-artifacts.md）。
 *
 * 页面的数据全部经宿主消息往来：列表 `desktopArtifactsList`、永久删除
 * `desktopArtifactDelete`、分享弹层的
 * `desktopArtifactShareView` / `desktopArtifactMemberSearch` /
 * `desktopArtifactShareSave`。测试直接渲染页面并注入这些回包，锚定 testid。
 */

const SERVER_URL = "https://codechat.test";

interface Harness {
  vscode: { postMessage: ReturnType<typeof vi.fn> };
  onNewFromTemplate: ReturnType<typeof vi.fn>;
  sent: () => Array<Record<string, unknown>>;
  reply: (message: Record<string, unknown>) => void;
  /** 卸载页面（重新进入创作集 = 重新挂载）。 */
  unmount: () => void;
}

function renderPage(): Harness {
  const vscode = { postMessage: vi.fn() };
  const onNewFromTemplate = vi.fn();
  const view = render(
    <ArtifactsPage
      onBack={vi.fn()}
      vscode={vscode as never}
      serverUrl={SERVER_URL}
      onNewFromTemplate={onNewFromTemplate}
    />,
  );

  const sent = () =>
    vscode.postMessage.mock.calls.map(
      ([msg]) => msg as Record<string, unknown>,
    );
  const reply = (message: Record<string, unknown>) => {
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data: message }));
    });
  };

  // The page asks for the list on mount; answer it with the requestId it just
  // used (the page discards stale replies).
  const listReq = sent().find((m) => m.command === "desktopArtifactsList");
  reply({
    command: "desktopArtifactsList",
    requestId: listReq?.requestId,
    items: [],
  });

  return { vscode, onNewFromTemplate, sent, reply, unmount: view.unmount };
}

const answerList = (harness: Harness, items: ArtifactGalleryItem[]) => {
  const req = [...harness.sent()]
    .reverse()
    .find((m) => m.command === "desktopArtifactsList");
  harness.reply({
    command: "desktopArtifactsList",
    requestId: req?.requestId,
    items,
  });
};

/** 最后一条匹配的命令负载（测试里的 tests tsconfig 不支持 Array.prototype.at）。 */
const lastSent = (
  harness: Harness,
  command: string,
): Record<string, unknown> | undefined => {
  const matching = harness.sent().filter((m) => m.command === command);
  return matching[matching.length - 1];
};

const mine = (
  slug: string,
  title: string,
  extra: Partial<ArtifactGalleryItem> = {},
): ArtifactGalleryItem => ({ slug, title, rel: "mine", ...extra });

beforeEach(() => {
  vi.unstubAllGlobals();
  // 重命名的原型占位默认成功；个别用例会临时切到「失败 / 挂起」，用完必须复位。
  renamePlaceholderSink.mode = "ok";
});

describe("创作集 · 列表", () => {
  it("默认停在「我发布的」，五列齐全并按最近发布时间倒序", () => {
    const harness = renderPage();
    answerList(harness, [
      mine("old", "旧页面", {
        updatedAt: "2026-10-01T00:00:00Z",
        ownerEmail: "me@corp.com",
        shareMode: "owner",
      }),
      mine("new", "新页面", {
        updatedAt: "2026-10-19T00:00:00Z",
        ownerEmail: "me@corp.com",
        shareMode: "org",
      }),
    ]);

    expect(screen.getByText("文件名称")).toBeInTheDocument();
    expect(screen.getByText("发布人")).toBeInTheDocument();
    expect(screen.getByText("最近发布时间")).toBeInTheDocument();
    expect(screen.getByText("分享给")).toBeInTheDocument();
    expect(screen.getByText("操作")).toBeInTheDocument();

    const rows = screen.getAllByTestId(/^artifacts-row-/);
    expect(rows.map((r) => r.getAttribute("data-testid"))).toEqual([
      "artifacts-row-new",
      "artifacts-row-old",
    ]);
  });

  it("发布人列：自己发布的邮箱后标「（我）」，共享给我的行不标", () => {
    const harness = renderPage();
    answerList(harness, [
      mine("m", "我的页面", { ownerEmail: "me@corp.com" }),
      {
        slug: "s",
        title: "别人的页面",
        rel: "shared",
        ownerEmail: "bob@corp.com",
      },
    ]);

    // 默认视图「我发布的」：自己发布的行带（我）。
    expect(screen.getByTestId("artifacts-row-m")).toHaveTextContent(
      "me@corp.com（我）",
    );

    // 「共享给我的」里发布人是分享者，不带（我）。
    fireEvent.click(screen.getByTestId("artifacts-tab-shared"));
    const sharedRow = screen.getByTestId("artifacts-row-s");
    expect(sharedRow).toHaveTextContent("bob@corp.com");
    expect(sharedRow.textContent).not.toContain("（我）");
  });

  it("「分享给」三档文案：仅自己 / 企业成员（不列人名不带人数）/ 团队成员+最多两位", () => {
    const harness = renderPage();
    answerList(harness, [
      mine("s-owner", "仅自己页面", { shareMode: "owner" }),
      mine("s-org", "企业页面", { shareMode: "org" }),
      mine("s-users", "成员页面", {
        shareMode: "users",
        sharedEmails: ["a@corp.com", "b@corp.com", "c@corp.com"],
      }),
    ]);

    const row = (slug: string) => screen.getByTestId(`artifacts-row-${slug}`);
    expect(row("s-owner").textContent).toContain("仅自己");

    const org = row("s-org").textContent ?? "";
    expect(org).toContain("企业成员");
    expect(org).not.toContain("@corp.com");
    expect(org).not.toContain("3 人");

    const users = row("s-users").textContent ?? "";
    expect(users).toContain("团队成员");
    expect(users).toContain("a@corp.com");
    expect(users).toContain("b@corp.com");
    expect(users).not.toContain("c@corp.com");
    expect(users).toContain("等 3 人");
  });

  it("共享给我的行：「发布人」是分享者、「分享给」是 —、没有「分享」按钮", () => {
    const harness = renderPage();
    answerList(harness, [
      {
        slug: "peer",
        title: "同事的页面",
        rel: "shared",
        ownerEmail: "peer@corp.com",
      },
    ]);
    fireEvent.click(screen.getByTestId("artifacts-tab-shared"));

    const row = screen.getByTestId("artifacts-row-peer");
    expect(row.textContent).toContain("peer@corp.com");
    expect(row.textContent).toContain("—");
    expect(
      screen.queryByTestId("artifacts-share-peer"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("artifacts-browser-peer")).toBeInTheDocument();
  });

  it("空列表给空态文案，不渲染空表格", () => {
    renderPage();
    expect(screen.getByTestId("artifacts-empty")).toBeInTheDocument();
    expect(screen.queryByTestId("artifacts-table")).not.toBeInTheDocument();
  });

  it("401 → 「请先登录」，不当成空列表", () => {
    const harness = renderPage();
    const req = [...harness.sent()]
      .reverse()
      .find((m) => m.command === "desktopArtifactsList");
    harness.reply({
      command: "desktopArtifactsList",
      requestId: req?.requestId,
      authRequired: true,
    });

    expect(screen.getByTestId("artifacts-auth")).toBeInTheDocument();
    expect(screen.queryByTestId("artifacts-empty")).not.toBeInTheDocument();
  });

  it("未登录空态里登录成功后自动重取列表（3500345467492608）", () => {
    const harness = renderPage();
    const req = [...harness.sent()]
      .reverse()
      .find((m) => m.command === "desktopArtifactsList");
    harness.reply({
      command: "desktopArtifactsList",
      requestId: req?.requestId,
      authRequired: true,
    });
    // 先让页面知道「此刻是未登录」——宿主登录成功前会推一次 false。
    harness.reply({ command: "desktopAccountInfo", isAuthenticated: false });
    expect(screen.getByTestId("artifacts-auth")).toBeInTheDocument();

    const before = harness.sent().length;
    harness.reply({ command: "loginResponse", success: true });

    // 登录成功 → 重新要一次列表。
    expect(harness.sent().length).toBeGreaterThan(before);
    expect(lastSent(harness, "desktopArtifactsList")).toBeDefined();

    // 回包后空态消失，列表按新账号渲染。
    answerList(harness, [mine("a", "登录后可见", { shareMode: "owner" })]);
    expect(screen.queryByTestId("artifacts-auth")).not.toBeInTheDocument();
    expect(screen.getByTestId("artifacts-row-a")).toBeInTheDocument();
  });

  it("登录态从窗口级广播翻到已登录也会重取一次（不依赖 loginResponse）", () => {
    const harness = renderPage();
    const req = [...harness.sent()]
      .reverse()
      .find((m) => m.command === "desktopArtifactsList");
    harness.reply({
      command: "desktopArtifactsList",
      requestId: req?.requestId,
      authRequired: true,
    });
    harness.reply({ command: "desktopAccountInfo", isAuthenticated: false });

    const before = harness.sent().length;
    harness.reply({ command: "desktopAccountInfo", isAuthenticated: true });
    expect(harness.sent().length).toBeGreaterThan(before);

    // 同一状态再推一次不重复请求。
    const after = harness.sent().length;
    harness.reply({ command: "desktopAccountInfo", isAuthenticated: true });
    expect(harness.sent().length).toBe(after);
  });

  it("403 → 普通错误提示，不弹登录入口", () => {
    const harness = renderPage();
    const req = [...harness.sent()]
      .reverse()
      .find((m) => m.command === "desktopArtifactsList");
    harness.reply({
      command: "desktopArtifactsList",
      requestId: req?.requestId,
      error: "没有权限执行该操作（HTTP 403）",
    });

    expect(screen.queryByTestId("artifacts-auth")).not.toBeInTheDocument();
    expect(screen.getByTestId("artifacts-error")).toHaveTextContent(
      "没有权限执行该操作（HTTP 403）",
    );
  });

  it("请求失败给错误与重试，点击重试重新拉取", () => {
    const harness = renderPage();
    const req = [...harness.sent()]
      .reverse()
      .find((m) => m.command === "desktopArtifactsList");
    harness.reply({
      command: "desktopArtifactsList",
      requestId: req?.requestId,
      error: "network down",
    });

    expect(screen.getByTestId("artifacts-error")).toBeInTheDocument();
    const before = harness.sent().length;
    fireEvent.click(screen.getByText("重试"));
    expect(harness.sent().length).toBeGreaterThan(before);
  });

  it("手动刷新成功给「刷新成功」提示；首屏加载与失败重试都不提示", () => {
    const harness = renderPage();
    // 首屏那次加载不是刷新，不给轻提示。
    answerList(harness, [mine("a", "首页", { shareMode: "owner" })]);
    expect(screen.queryByTestId("artifacts-toast")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("artifacts-refresh"));
    answerList(harness, [mine("b", "刷新后", { shareMode: "owner" })]);
    expect(screen.getByTestId("artifacts-toast")).toHaveTextContent("刷新成功");

    // 刷新失败不给成功提示（只保留原有错误态）。
    fireEvent.click(screen.getByTestId("artifacts-refresh"));
    const req = lastSent(harness, "desktopArtifactsList");
    harness.reply({
      command: "desktopArtifactsList",
      requestId: req?.requestId,
      error: "network down",
    });
    expect(screen.getByTestId("artifacts-error")).toBeInTheDocument();
  });

  it("文件名搜索按子串过滤（大小写不敏感）", () => {
    const harness = renderPage();
    answerList(harness, [
      mine("a", "Pricing Page", { shareMode: "owner" }),
      mine("b", "报表", { shareMode: "owner" }),
    ]);

    fireEvent.change(screen.getByTestId("artifacts-search"), {
      target: { value: "pricing" },
    });

    expect(screen.getByTestId("artifacts-row-a")).toBeInTheDocument();
    expect(screen.queryByTestId("artifacts-row-b")).not.toBeInTheDocument();
  });

  it("搜索框有内容时出现清除按钮，点击后清空并恢复全量（3500400967563520）", () => {
    const harness = renderPage();
    answerList(harness, [
      mine("a", "Pricing Page", { shareMode: "owner" }),
      mine("b", "报表", { shareMode: "owner" }),
    ]);

    // 空搜索时不渲染清除按钮。
    expect(
      screen.queryByTestId("artifacts-search-clear"),
    ).not.toBeInTheDocument();

    const input = screen.getByTestId("artifacts-search");
    fireEvent.change(input, { target: { value: "pricing" } });
    expect(screen.queryByTestId("artifacts-row-b")).not.toBeInTheDocument();

    const clear = screen.getByTestId("artifacts-search-clear");
    fireEvent.click(clear);

    expect(input).toHaveValue("");
    expect(screen.getByTestId("artifacts-row-a")).toBeInTheDocument();
    expect(screen.getByTestId("artifacts-row-b")).toBeInTheDocument();
    // 清空后清除按钮自身消失，焦点交还输入框。
    expect(
      screen.queryByTestId("artifacts-search-clear"),
    ).not.toBeInTheDocument();
    expect(document.activeElement).toBe(input);
  });

  it("搜索无结果给「没有找到相关文件」", () => {
    const harness = renderPage();
    answerList(harness, [mine("a", "页面 A", { shareMode: "owner" })]);

    fireEvent.change(screen.getByTestId("artifacts-search"), {
      target: { value: "不存在" },
    });

    expect(screen.getByTestId("artifacts-empty")).toHaveTextContent(
      "没有找到相关文件",
    );
  });
});

describe("创作集 · 模板新建与删除", () => {
  it("选模板 → 把提示词交给宿主（宿主负责建会话并预填）", () => {
    const harness = renderPage();
    fireEvent.click(screen.getByTestId("artifacts-new"));
    fireEvent.click(screen.getByTestId("artifacts-template-hifi"));

    expect(harness.onNewFromTemplate).toHaveBeenCalledTimes(1);
    expect(harness.onNewFromTemplate.mock.calls[0][0]).toContain(
      "帮我做一个高保真原型",
    );
    // 末尾固定带发布节奏收尾（spec「模板新建直达对话页」场景 3）：先本地出稿，
    // 之后每轮生成结束都在「继续调整」/「发布为创作（artifact）」之间征求用户意见。
    expect(harness.onNewFromTemplate.mock.calls[0][0]).toContain(
      "都给我「继续调整」和「发布为创作（artifact）」两个选项让我选",
    );
  });

  it("行内删除二次确认后发命令，成功后行消失并提示", () => {
    const harness = renderPage();
    answerList(harness, [mine("a", "页面 A", { shareMode: "owner" })]);

    fireEvent.click(screen.getByTestId("artifacts-delete-a"));
    expect(screen.getByTestId("artifacts-delete-dialog")).toHaveTextContent(
      "页面 A",
    );
    fireEvent.click(screen.getByTestId("artifacts-delete-confirm"));

    const removed = harness
      .sent()
      .find((m) => m.command === "desktopArtifactDelete");
    expect(removed?.slug).toBe("a");

    harness.reply({
      command: "desktopArtifactDelete",
      requestId: removed?.requestId,
      slug: "a",
      ok: true,
    });

    expect(screen.queryByTestId("artifacts-row-a")).not.toBeInTheDocument();
    // 轻提示带标题（spec「永久删除创作」场景 3）。
    expect(screen.getByTestId("artifacts-toast")).toHaveTextContent(
      "已删除「页面 A」",
    );
  });

  it("删除确认弹层说清不可恢复，取消不发命令、行仍在", () => {
    const harness = renderPage();
    answerList(harness, [mine("a", "页面 A", { shareMode: "owner" })]);

    fireEvent.click(screen.getByTestId("artifacts-delete-a"));
    const dialog = screen.getByTestId("artifacts-delete-dialog");
    // 文案必须按服务端实际行为写：整篇硬删除、不可恢复（#3409 的核心）。
    expect(dialog).toHaveTextContent("永久删除");
    expect(dialog).toHaveTextContent("不可恢复");
    expect(dialog).toHaveTextContent("本地文件不受影响");
    // 也不再出现会误导的「撤销」字样。
    expect(dialog).not.toHaveTextContent("撤销发布");

    fireEvent.click(screen.getByText("取消"));
    expect(
      harness.sent().some((m) => m.command === "desktopArtifactDelete"),
    ).toBe(false);
    expect(screen.getByTestId("artifacts-row-a")).toBeInTheDocument();
  });

  it("删除失败时不提前移除行，给错误提示", () => {
    const harness = renderPage();
    answerList(harness, [mine("a", "页面 A", { shareMode: "owner" })]);

    fireEvent.click(screen.getByTestId("artifacts-delete-a"));
    fireEvent.click(screen.getByTestId("artifacts-delete-confirm"));
    const removed = harness
      .sent()
      .find((m) => m.command === "desktopArtifactDelete");
    harness.reply({
      command: "desktopArtifactDelete",
      requestId: removed?.requestId,
      slug: "a",
      error: "服务暂时不可用",
    });

    expect(screen.getByTestId("artifacts-row-a")).toBeInTheDocument();
    expect(screen.getByTestId("artifacts-toast")).toHaveTextContent(
      "服务暂时不可用",
    );
  });

  it("共享给我的行没有删除入口", () => {
    const harness = renderPage();
    answerList(harness, [
      {
        slug: "s",
        title: "别人的页面",
        rel: "shared",
        ownerEmail: "owner@corp.com",
      },
    ]);
    fireEvent.click(screen.getByTestId("artifacts-tab-shared"));

    expect(screen.getByTestId("artifacts-row-s")).toBeInTheDocument();
    expect(screen.queryByTestId("artifacts-delete-s")).toBeNull();
  });

  it("分享弹层页脚不再有「撤销发布」，删除只在行内", () => {
    const harness = renderPage();
    answerList(harness, [mine("a", "页面 A", { shareMode: "owner" })]);

    fireEvent.click(screen.getByTestId("artifacts-share-a"));
    expect(screen.queryByTestId("artifacts-share-revoke")).toBeNull();
    expect(screen.getByTestId("artifacts-share-dialog")).not.toHaveTextContent(
      "撤销发布",
    );
  });
});

describe("创作集 · 分享弹层", () => {
  it("回显服务端范围，勾选成员后保存提交 userIds", () => {
    const harness = renderPage();
    answerList(harness, [mine("a", "页面 A")]);

    fireEvent.click(screen.getByTestId("artifacts-share-a"));
    const view = harness
      .sent()
      .find((m) => m.command === "desktopArtifactShareView");
    expect(view?.slug).toBe("a");
    harness.reply({
      command: "desktopArtifactShareView",
      requestId: view?.requestId,
      slug: "a",
      mode: "org",
      pinnedVersion: null,
      sharedUsers: [],
      versions: [{ version: 2 }, { version: 1 }],
    });

    expect(screen.getByTestId("artifacts-share-mode-org")).toBeChecked();
    expect(screen.getByTestId("artifacts-share-mode-users")).not.toBeChecked();

    fireEvent.click(screen.getByTestId("artifacts-share-mode-users"));
    const search = lastSent(harness, "desktopArtifactMembersSearch");
    harness.reply({
      command: "desktopArtifactMembersSearch",
      requestId: search?.requestId,
      members: [
        { userId: "u1", email: "x@corp.com" },
        { userId: "u2", email: "y@corp.com" },
      ],
    });

    fireEvent.click(screen.getByTestId("artifacts-member-u1"));
    fireEvent.click(screen.getByTestId("artifacts-share-save"));

    const save = lastSent(harness, "desktopArtifactShareSave");
    expect(save).toMatchObject({ slug: "a", mode: "users", userIds: ["u1"] });
  });
});

/**
 * 文件名行内重命名（spec「重命名创作」）。
 *
 * 服务端还没有改标题接口，当前实现是交互原型：只改本页 state，不发命令，
 * 也因此不重新拉列表。用例锚定 testid，不依赖图标类名。
 */
describe("创作集 · 重命名", () => {
  const openRename = (slug: string) =>
    fireEvent.click(screen.getByTestId(`artifacts-rename-${slug}`));

  it("自有行有铅笔入口；共享行没有；点开是带原名的输入框", () => {
    const harness = renderPage();
    answerList(harness, [
      mine("a", "旧名字", { shareMode: "owner" }),
      {
        slug: "s",
        title: "同事的页面",
        rel: "shared",
        ownerEmail: "peer@corp.com",
      },
    ]);

    expect(screen.getByTestId("artifacts-rename-a")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("artifacts-tab-shared"));
    expect(screen.queryByTestId("artifacts-rename-s")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("artifacts-tab-mine"));
    openRename("a");
    const input = screen.getByTestId(
      "artifacts-rename-input-a",
    ) as HTMLInputElement;
    expect(input.value).toBe("旧名字");
    expect(screen.queryByTestId("artifacts-open-a")).not.toBeInTheDocument();
  });

  it("回车保存：文件名就地更新、提示「已重命名」，不重新拉列表", async () => {
    const harness = renderPage();
    answerList(harness, [mine("a", "旧名字", { shareMode: "owner" })]);
    const listCalls = harness
      .sent()
      .filter((m) => m.command === "desktopArtifactsList").length;

    openRename("a");
    const input = screen.getByTestId("artifacts-rename-input-a");
    fireEvent.change(input, { target: { value: "  新名字  " } });
    // 提交是异步的（接接口后要等回执）：包在 async act 里等它落定。
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });

    // 首尾空白被去掉。
    expect(screen.getByTestId("artifacts-open-a")).toHaveTextContent("新名字");
    // 原型期文案带限定语：不能断言成「服务端已生效」（刷新会还原）。
    expect(screen.getByTestId("artifacts-toast")).toHaveTextContent("已重命名");
    expect(screen.getByTestId("artifacts-toast")).toHaveTextContent(
      "接口未接入",
    );
    expect(
      screen.queryByTestId("artifacts-rename-input-a"),
    ).not.toBeInTheDocument();
    expect(
      harness.sent().filter((m) => m.command === "desktopArtifactsList").length,
    ).toBe(listCalls);
  });

  it("空名就地提示「名称不能为空」，输入框留着不退出", () => {
    const harness = renderPage();
    answerList(harness, [mine("a", "旧名字", { shareMode: "owner" })]);

    openRename("a");
    fireEvent.change(screen.getByTestId("artifacts-rename-input-a"), {
      target: { value: "   " },
    });
    fireEvent.keyDown(screen.getByTestId("artifacts-rename-input-a"), {
      key: "Enter",
    });

    expect(screen.getByTestId("artifacts-rename-error")).toHaveTextContent(
      "名称不能为空",
    );
    expect(screen.getByTestId("artifacts-rename-input-a")).toBeInTheDocument();
    expect(screen.queryByTestId("artifacts-toast")).not.toBeInTheDocument();
  });

  it("超过 60 字拦下并提示上限，不写回列表", () => {
    const harness = renderPage();
    answerList(harness, [mine("a", "旧名字", { shareMode: "owner" })]);

    openRename("a");
    fireEvent.change(screen.getByTestId("artifacts-rename-input-a"), {
      target: { value: "长".repeat(61) },
    });
    fireEvent.keyDown(screen.getByTestId("artifacts-rename-input-a"), {
      key: "Enter",
    });

    expect(screen.getByTestId("artifacts-rename-error")).toHaveTextContent(
      "名称最多 60 个字",
    );
    expect(screen.getByTestId("artifacts-rename-input-a")).toBeInTheDocument();
  });

  it("Esc 取消：不保存、不回显改动、不出提示", () => {
    const harness = renderPage();
    answerList(harness, [mine("a", "旧名字", { shareMode: "owner" })]);

    openRename("a");
    const input = screen.getByTestId("artifacts-rename-input-a");
    fireEvent.change(input, { target: { value: "改了一半" } });
    fireEvent.keyDown(input, { key: "Escape" });
    // Esc 关掉输入框会顺带触发一次 blur，不能把它当成「失焦保存」。
    fireEvent.blur(input);

    expect(screen.getByTestId("artifacts-open-a")).toHaveTextContent("旧名字");
    expect(screen.queryByTestId("artifacts-toast")).not.toBeInTheDocument();
  });

  it("原样回车（名字没改）：收起输入框，不写数据也不给提示", () => {
    const harness = renderPage();
    answerList(harness, [mine("a", "旧名字", { shareMode: "owner" })]);

    openRename("a");
    fireEvent.keyDown(screen.getByTestId("artifacts-rename-input-a"), {
      key: "Enter",
    });

    expect(screen.getByTestId("artifacts-open-a")).toHaveTextContent("旧名字");
    expect(
      screen.queryByTestId("artifacts-rename-input-a"),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("artifacts-toast")).not.toBeInTheDocument();
  });

  it("失焦保存（接口未就绪前的本地写）", async () => {
    const harness = renderPage();
    answerList(harness, [mine("a", "旧名字", { shareMode: "owner" })]);

    openRename("a");
    const input = screen.getByTestId("artifacts-rename-input-a");
    fireEvent.change(input, { target: { value: "失焦保存" } });
    await act(async () => {
      fireEvent.blur(input);
    });

    expect(screen.getByTestId("artifacts-open-a")).toHaveTextContent(
      "失焦保存",
    );
    expect(screen.getByTestId("artifacts-toast")).toHaveTextContent("已重命名");
  });

  it("保存中：输入框禁用并显示进行中态，重复回车不会再发一次", async () => {
    const harness = renderPage();
    answerList(harness, [mine("a", "旧名字", { shareMode: "owner" })]);
    // 挂起模式：提交一直不返回，用来观察「进行中」这一帧。
    renamePlaceholderSink.mode = "pending";

    openRename("a");
    const input = screen.getByTestId(
      "artifacts-rename-input-a",
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "新名字" } });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });

    expect(screen.getByTestId("artifacts-rename-saving")).toHaveTextContent(
      "保存中…",
    );
    expect(input).toBeDisabled();
    expect(input).toHaveAttribute("aria-busy", "true");
    // 还停在编辑态（没有收起、名字也还没写回列表），也没有「已重命名」提示。
    expect(screen.getByTestId("artifacts-rename-input-a")).toBeInTheDocument();
    expect(screen.queryByTestId("artifacts-toast")).not.toBeInTheDocument();
    // 进行中再按一次回车：被 saving 挡住，不会有第二份提交。
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(screen.getAllByTestId("artifacts-rename-saving")).toHaveLength(1);
  });

  it("保存失败：输入框留着、输入不被清空、就地给原因，可再次提交重试", async () => {
    const harness = renderPage();
    answerList(harness, [mine("a", "旧名字", { shareMode: "owner" })]);
    renamePlaceholderSink.mode = "fail";

    openRename("a");
    const input = screen.getByTestId(
      "artifacts-rename-input-a",
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "新名字" } });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });

    // spec 场景 9：不收起、不清空、就地报原因。
    expect(screen.getByTestId("artifacts-rename-error")).toHaveTextContent(
      "保存失败：网络错误，请重试",
    );
    expect(input).toHaveValue("新名字");
    expect(input).toBeEnabled();
    expect(screen.queryByTestId("artifacts-toast")).not.toBeInTheDocument();

    // 原型期的重试入口就是再提交一次（此处把占位切回成功，模拟网络恢复）。
    renamePlaceholderSink.mode = "ok";
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(screen.getByTestId("artifacts-open-a")).toHaveTextContent("新名字");
    expect(
      screen.queryByTestId("artifacts-rename-error"),
    ).not.toBeInTheDocument();
  });
});
