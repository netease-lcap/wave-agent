import { describe, expect, it } from "vitest";
import React from "react";
import { render, screen } from "./test-utils";
import { EnvironmentCard } from "../../src/components/sessionRailCards/EnvironmentCard";

/**
 * 对话信息栏的环境卡（spec desktop-session-rail.md「环境卡的各行」）。
 *
 * 形态照 CC 桌面端的 Session info 卡：三行（主机 / 文件夹 / 分支），每行行首一颗
 * 类型图标、左侧没有小字 label；文件夹行写「目录名 · 父路径」（home 缩成 `~`、
 * 过长中间省略）；工作树不占行，
 * 只在分支行尾当一枚标注出现，完整路径待在 title 里。
 *
 * 这里钉四件事：关键文本落在哪一行、工作树只作为标注出现、缺字段时那一行整个不
 * 出现（而不是留一条空行）、一行正文都没有时组件返回 null。
 */

/** 行里那条主文案（复制键包着 Tooltip，气泡文案常驻 DOM，读整格会把它算进来）。 */
const primaryOf = (testId: string) =>
  screen.getByTestId(testId).querySelector(".session-rail-row-primary");

/** 文件夹行那截父路径灰字。 */
const parentOf = () =>
  screen
    .getByTestId("environment-row-directory")
    .querySelector(".session-rail-env-parent")?.textContent;

describe("对话信息栏 · 环境卡", () => {
  it("三行齐活：主机行、文件夹行「末段 · 父路径」、分支行，卡头摘要写机器名", () => {
    render(
      <EnvironmentCard
        workdir="/home/dev/work/wave-agent"
        hostKind="ssh"
        hostLabel="build-01"
        branch="feat/rail"
      />,
    );

    const card = screen.getByTestId("session-rail-card-environment");
    expect(card).toBeTruthy();
    expect(screen.getByText("环境")).toBeTruthy();

    // 主机行用宿主给的显示名，不拼 "SSH " 前缀。
    expect(primaryOf("environment-row-place")?.textContent).toBe("build-01");
    // 卡头右端写这台机器（与正文主机行同一句）；展开态由卡片壳藏字，折叠态才显形。
    expect(card.querySelector(".session-rail-card-summary")?.textContent).toBe(
      "build-01",
    );

    // 文件夹行两段：目录名（主文案）+ 父路径（灰字，home 缩成 `~`），完整路径进 title。
    const dirRow = screen.getByTestId("environment-row-directory");
    expect(
      dirRow.querySelector(".session-rail-env-row-text")?.textContent,
    ).toBe("wave-agent");
    // 父路径而不是父目录名：`~/work` 是坐标，`work` 只是名字。
    expect(parentOf()).toBe("· ~/work");
    expect(primaryOf("environment-row-directory")?.getAttribute("title")).toBe(
      "/home/dev/work/wave-agent",
    );

    // 分支行只说分支名 —— 工作树那枚标注不在这一档出现。
    expect(primaryOf("environment-row-branch")?.textContent).toBe("feat/rail");
    expect(screen.queryByTestId("environment-worktree-badge")).toBeNull();

    // 行内没有按钮：复制路径那颗 2026-12-13 下线（完整路径走 title）。
    expect(dirRow.querySelector("button")).toBeNull();
  });

  it("每行行首一颗类型图标、左侧没有小字 label", () => {
    render(<EnvironmentCard workdir="/home/dev/wave-agent" branch="main" />);

    // 三行都有图标（一个 16px 宽的图标列），图标列宽一致 ⇒ 值左缘齐平。
    const icons = ["place", "directory", "branch"].map(
      (name) =>
        screen
          .getByTestId("environment-row-" + name)
          .querySelector(".session-rail-env-icon svg") as SVGSVGElement | null,
    );
    expect(icons.every((icon) => icon !== null)).toBe(true);
    expect(
      icons.map((icon) => Math.round(icon!.getBoundingClientRect().width)),
    ).toEqual([16, 16, 16]);

    // 旧形态那枚 12px 小字 label 整批下线：行首只剩图标。
    expect(
      screen
        .getByTestId("session-rail-card-environment")
        .querySelectorAll(".session-rail-env-row-label").length,
    ).toBe(0);
  });

  it("行首的 16px 图标不撑高行：三行同高 24px", () => {
    // 图标比行盒里的文字高，塞进来必须仍落在 24px 里（行盒 20 + 上下内衬 2）。
    render(
      <EnvironmentCard workdir="/home/dev/wave-agent" branch="feat/rail" />,
    );

    const height = (testId: string) =>
      screen.getByTestId(testId).getBoundingClientRect().height;
    expect([
      height("environment-row-place"),
      height("environment-row-directory"),
      height("environment-row-branch"),
    ]).toEqual([24, 24, 24]);
  });

  it("Windows 路径按末段取名字，父路径原样显示、不缩成 ~", () => {
    const workdir = "C:\\Users\\dev\\wave-agent";
    render(<EnvironmentCard workdir={workdir} />);

    const dirRow = screen.getByTestId("environment-row-directory");
    expect(
      dirRow.querySelector(".session-rail-env-row-text")?.textContent,
    ).toBe("wave-agent");
    // 父路径是 home 本身（C:\Users\dev），原样显示 —— Windows 上不缩成 ~。
    expect(parentOf()).toBe("· C:\\Users\\dev");
    expect(primaryOf("environment-row-directory")?.getAttribute("title")).toBe(
      workdir,
    );
  });

  it("父路径按真实宽度省略：前缀可缩、最后一级恒完整", () => {
    // 够深：整行内容在 280 宽里放不下（浅一点的路径其实装得下，那就该完整显示）。
    const workdir =
      "/Users/ail/projects/big-monorepo/packages/deeply/nested/wave-agent";
    // 侧栏就是 280 宽（spec desktop-session-rail.md 场景 1），按这个宽度量真实布局。
    render(
      <div style={{ width: 280 }}>
        <EnvironmentCard workdir={workdir} />
      </div>,
    );

    const parent = screen
      .getByTestId("environment-row-directory")
      .querySelector(".session-rail-env-parent");
    const lead = parent?.querySelector(
      ".session-rail-env-parent-lead",
    ) as HTMLElement;
    const tail = parent?.querySelector(
      ".session-rail-env-parent-tail",
    ) as HTMLElement;

    // 组件不按字符数预切（那会在右边还空一大截时就打省略号）：文本是完整的，
    // 省多少由 CSS 按可用宽度决定。
    expect(parent?.textContent).toBe(
      "· ~/projects/big-monorepo/packages/deeply/nested",
    );
    // 最后一级单独一个盒、不参与收缩 —— 它回答「这个项目挂在哪儿」。
    // 分隔符留在前缀里（完整显示时拼回去仍是 `…/nested`），所以省略态是
    // `…deeply…nested` 而不是 `…deeply…/nested`，与本机 CC 桌面端的 `C:\\Us…github` 同形。
    expect(tail.textContent).toBe("nested");
    // 280 宽放不下 ⇒ 前缀真的被压掉一截；尾部一个字符都没少。
    expect(lead.scrollWidth).toBeGreaterThan(lead.clientWidth);
    expect(tail.scrollWidth).toBe(tail.clientWidth);
    // 省略只发生在灰字上，悬停读到的仍是完整起点目录。
    expect(primaryOf("environment-row-directory")?.getAttribute("title")).toBe(
      workdir,
    );
  });

  it("根目录下没有父目录：那截灰字整段不出现", () => {
    render(<EnvironmentCard workdir="/home" />);
    expect(
      screen
        .getByTestId("environment-row-directory")
        .querySelector(".session-rail-env-row-text")?.textContent,
    ).toBe("home");
    expect(parentOf()).toBeUndefined();
  });

  it("缺字段的行整行不渲染（只剩主机行与文件夹行时没有分支）", () => {
    render(<EnvironmentCard workdir="/home/dev/wave-agent" />);

    expect(screen.queryByTestId("environment-row-branch")).toBeNull();
    // hostKind 省略 = local。锚 primary 而不锚整行：整行还带着行首那颗图标。
    expect(primaryOf("environment-row-place")?.textContent).toBe("本地");
  });

  it("分支行：图标 + 分支名，不再单开仓库那一行", () => {
    render(<EnvironmentCard workdir="/home/dev/wave-agent" branch="main" />);

    const branchRow = screen.getByTestId("environment-row-branch");
    expect(
      branchRow.querySelector(".session-rail-row-primary")?.textContent,
    ).toBe("main");
    // 仓库名就是文件夹行的末段，不再重复一行。
    expect(screen.queryByTestId("environment-row-repo")).toBeNull();
  });

  it("主机行：本地 / ssh / wsl 用宿主给的显示名，目录名不进主机行", () => {
    const place = () => primaryOf("environment-row-place")?.textContent;

    const local = render(<EnvironmentCard workdir="/home/dev/wave-agent" />);
    expect(place()).toBe("本地");
    local.unmount();

    // 远端只用宿主给的名字（Ubuntu (WSL) / SSH 主机名），不拼 "SSH " 前缀。
    const ssh = render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        hostKind="ssh"
        hostLabel="build-01"
      />,
    );
    expect(place()).toBe("build-01");
    ssh.unmount();

    const wsl = render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        hostKind="wsl"
        hostLabel="Ubuntu (WSL)"
      />,
    );
    expect(place()).toBe("Ubuntu (WSL)");
    wsl.unmount();

    // 工作树会话：主机行仍然只回答「在哪台机器上」。
    render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        worktree="/home/dev/.wave/worktrees/feat-rail"
      />,
    );
    expect(place()).toBe("本地");
  });

  it("工作树会话不长新行：分支行尾多一枚 Worktree，路径进 title", () => {
    const worktree = "/home/dev/.wave/worktrees/feat-rail";
    render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        worktree={worktree}
        branch="worktree-feat-rail"
      />,
    );

    // 卡仍是三行：没有独立的「工作树」行。
    expect(screen.queryByTestId("environment-row-worktree")).toBeNull();
    // 文件夹行给会话起点。
    expect(
      screen
        .getByTestId("environment-row-directory")
        .querySelector(".session-rail-env-row-text")?.textContent,
    ).toBe("wave-agent");

    const branchPrimary = primaryOf("environment-row-branch");
    expect(branchPrimary?.textContent).toBe("worktree-feat-rail");
    // 两格的 title 各说各的：分支名那格给完整分支名（省了还能核全名），工作树
    // 路径挂在那枚标注上。
    expect(branchPrimary?.getAttribute("title")).toBe("worktree-feat-rail");
    const badge = screen.getByTestId("environment-worktree-badge");
    expect(badge.textContent).toBe("Worktree");
    expect(badge.getAttribute("title")).toBe(worktree);
    // 这枚标注是固定短语，**不参与收缩**：通用 `.session-rail-row-secondary` 是
    // `flex: 0 3 auto`，空间不够时先省它、截成 `Worktr…`；环境卡用专属类把它钉成
    // `0 0 auto`，让位的是分支名（有中间省略 + title 兜底）。几何在真机上验，
    // 单测只守住这个类不丢。
    expect(badge.classList.contains("session-rail-env-worktree-badge")).toBe(
      true,
    );
  });

  it("分支还没取到时，分支行退回工作树目录名 + 同一枚标注", () => {
    render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        worktree="/home/dev/.wave/worktrees/feat-rail"
      />,
    );

    // 这一行不消失，也不留一条空行：它照样回答「在哪个工作树里跑」。
    expect(primaryOf("environment-row-branch")?.textContent).toBe("feat-rail");
    expect(screen.getByTestId("environment-worktree-badge").textContent).toBe(
      "Worktree",
    );
  });

  it("长分支名做中间省略：两头都留得住，完整名进 title", () => {
    const branch = "claude/casual-something-long-a04873";
    render(<EnvironmentCard workdir="/home/dev/wave-agent" branch={branch} />);

    const primary = primaryOf("environment-row-branch");
    // 尾部那截哈希正是分辨同名分支的东西 —— 尾部省略会把它切掉。
    expect(primary?.textContent).toBe("claude/casual...ong-a04873");
    expect(primary?.getAttribute("title")).toBe(branch);
  });

  it("远端会话照样出现 Worktree 标注：title 是那台机器上的绝对路径", () => {
    const worktree = "/home/build/.wave/worktrees/feat-rail";
    render(
      <EnvironmentCard
        workdir="/home/build/wave-agent"
        hostKind="ssh"
        hostLabel="build-01"
        worktree={worktree}
        branch="feat-rail"
      />,
    );

    // 主机行不变：只回答在哪台机器上，不拼工作树名。
    expect(primaryOf("environment-row-place")?.textContent).toBe("build-01");
    // 远端与本机同一档（spec 场景 7）：分支行尾照样有这枚标注。
    const badge = screen.getByTestId("environment-worktree-badge");
    expect(badge.textContent).toBe("Worktree");
    expect(badge.getAttribute("title")).toBe(worktree);
    expect(primaryOf("environment-row-branch")?.textContent).toBe("feat-rail");
    // 文件夹行仍是**起点目录**，不是工作树。
    expect(
      screen
        .getByTestId("environment-row-directory")
        .querySelector(".session-rail-env-row-text")?.textContent,
    ).toBe("wave-agent");
  });

  it("目录为空且没有任何其它字段时整卡不渲染", () => {
    const { container } = render(<EnvironmentCard workdir="   " />);
    expect(container.innerHTML).toBe("");
  });

  it("只给了工作树、没给目录时卡片仍在屏上", () => {
    render(<EnvironmentCard workdir="" worktree="/home/dev/wt/feat-rail" />);
    expect(screen.getByTestId("environment-row-place")).toBeTruthy();
    expect(screen.queryByTestId("environment-row-directory")).toBeNull();
    expect(primaryOf("environment-row-branch")?.textContent).toBe("feat-rail");
  });
});

/**
 * 环境卡不列附加目录、也没有「+」（spec desktop-session-rail.md 场景 70–72）。
 *
 * 2026-12-11 起这两样跟着附加目录行一起下线：配置里写着的附加目录仍是授权依据，
 * 但卡里一行都不画、卡上也不给添加入口 —— 零附加目录时那一整段本来就不渲染，
 * 留着「+」等于让想加第一个目录的人去找一张不存在的行。
 */
describe("对话信息栏 · 环境卡不列附加目录", () => {
  it("卡只画主机 / 文件夹 / 分支，没有附加目录行与添加入口", () => {
    render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        worktree="/home/dev/wave-agent/.wave/worktrees/feat-rail"
        branch="feat-rail"
      />,
    );

    expect(screen.getByTestId("environment-row-place")).toBeTruthy();
    expect(screen.getByTestId("environment-row-directory")).toBeTruthy();
    expect(screen.getByTestId("environment-row-branch")).toBeTruthy();
    expect(screen.queryByTestId("environment-row-worktree")).toBeNull();
    // 这两条查不到：对应的属性已经不在了，谁也画不出这些行 / 这颗键。
    expect(screen.queryByTestId("environment-row-extra-folder-0")).toBeNull();
    expect(screen.queryByTestId("environment-add-directory")).toBeNull();

    // 行高仍是 24px：行尾那枚标注不改变行盒。
    const height = (testid: string) =>
      screen.getByTestId(testid).getBoundingClientRect().height;
    expect([
      height("environment-row-directory"),
      height("environment-row-branch"),
    ]).toEqual([24, 24]);
  });
});
