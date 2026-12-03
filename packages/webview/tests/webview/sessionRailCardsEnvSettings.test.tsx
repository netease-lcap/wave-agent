import { describe, expect, it, vi } from "vitest";
import React from "react";
import { fireEvent, render, screen } from "./test-utils";
import { EnvironmentCard } from "../../src/components/sessionRailCards/EnvironmentCard";
import { SettingsCard } from "../../src/components/sessionRailCards/SettingsCard";

/**
 * 对话信息栏的两张纯展示卡（spec desktop-session-rail.md「列里的一块内容」）。
 *
 * 这里钉三件事：正常数据下关键文本落在哪一行、缺字段时那一行整个不出现（而不是
 * 留一条空行）、一行正文都没有时组件返回 null（卡片壳的注释明确要求调用方别发空
 * 壳 —— `Children.toArray` 丢掉 null，整列才会跟着消失）。
 */

describe("对话信息栏 · 环境卡", () => {
  it("三行齐活：地点行充当摘要，文件夹行只留末段 + 弱化父目录，分支行带图标", () => {
    const onCopyPath = vi.fn();
    render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        hostKind="ssh"
        hostLabel="build-01"
        branch="feat/rail"
        onCopyPath={onCopyPath}
      />,
    );

    const card = screen.getByTestId("session-rail-card-environment");
    expect(card).toBeTruthy();
    expect(screen.getByText("环境")).toBeTruthy();

    // 地点行同时是摘要：远端主机用宿主给的显示名，不再拼 "SSH " 前缀、也不再
    // 把分支塞进摘要（分支有自己的行）。
    expect(
      screen
        .getByTestId("environment-row-place")
        .querySelector(".session-rail-row-primary")?.textContent,
    ).toBe("build-01");
    expect(card.querySelector(".session-rail-card-summary")?.textContent).toBe(
      "build-01",
    );

    const dirRow = screen.getByTestId("environment-row-directory");
    const dirPrimary = dirRow.querySelector(".session-rail-row-primary");
    // 名字取 `.session-rail-env-row-text` 那一段：复制键包着 Tooltip，气泡文案
    // （「复制路径」）常驻 DOM，读整格 textContent 会把它一起算进来。
    expect(
      dirRow.querySelector(".session-rail-env-row-text")?.textContent,
    ).toBe("wave-agent");
    expect(dirPrimary?.getAttribute("title")).toBe("/home/dev/wave-agent");
    // 文件夹行只有末段 + 完整路径进 title：父目录不另占一段。
    expect(dirRow.querySelector(".session-rail-row-secondary")).toBeNull();

    fireEvent.click(screen.getByTestId("environment-copy-path"));
    expect(onCopyPath).toHaveBeenCalledTimes(1);
  });

  it("复制按钮与图标都不撑高行：三行同高 24px、热区仍是 22×22", () => {
    // 文件夹行带复制键、其余行带 12px 小字 label：这几种行混在一张卡里，盒高
    // 必须一致（22px 热区不许外扩行高）。
    render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        branch="feat/rail"
        onCopyPath={vi.fn()}
      />,
    );

    const height = (testId: string) =>
      screen.getByTestId(testId).getBoundingClientRect().height;
    expect([
      height("environment-row-place"),
      height("environment-row-directory"),
      height("environment-row-branch"),
    ]).toEqual([24, 24, 24]);

    // 行高不外扩不能靠缩热区换来：复制键仍是 22×22（真 Chromium 量出来的盒）。
    const copy = screen
      .getByTestId("environment-copy-path")
      .getBoundingClientRect();
    expect([copy.width, copy.height]).toEqual([22, 22]);
  });

  it("Windows 路径同样按末段取 label，完整路径进 title", () => {
    const workdir = String.raw`C:\Users\dev\wave-agent`;
    render(<EnvironmentCard workdir={workdir} />);

    const dirRow = screen.getByTestId("environment-row-directory");
    const dirPrimary = dirRow.querySelector(".session-rail-row-primary");
    expect(dirPrimary?.textContent).toBe("wave-agent");
    expect(dirPrimary?.getAttribute("title")).toBe(workdir);
  });

  it("缺字段的行整行不渲染（只剩地点行与文件夹行时没有分支、复制按钮）", () => {
    render(<EnvironmentCard workdir="/home/dev/wave-agent" />);

    expect(screen.queryByTestId("environment-row-branch")).toBeNull();
    expect(screen.queryByTestId("environment-copy-path")).toBeNull();
    // hostKind 省略 = local。摘要与地点行的**值**同文字（摘要 = 地点行），
    // 所以锚 primary 而不锚整行：整行还带着左端那枚「主机」label。
    expect(
      screen
        .getByTestId("environment-row-place")
        .querySelector(".session-rail-row-primary")?.textContent,
    ).toBe("本地");
  });

  it("分支行：小字 label「分支」+ 分支名，不再单开仓库那一行", () => {
    render(<EnvironmentCard workdir="/home/dev/wave-agent" branch="main" />);

    const branchRow = screen.getByTestId("environment-row-branch");
    expect(
      branchRow.querySelector(".session-rail-env-row-label")?.textContent,
    ).toBe("分支");
    expect(
      branchRow.querySelector(".session-rail-row-primary")?.textContent,
    ).toBe("main");
    // 仓库名就是文件夹行的末段，不再重复一行。
    expect(screen.queryByTestId("environment-row-repo")).toBeNull();
  });

  it("地点行：本地 / ssh / wsl 用宿主给的显示名，目录名不进地点行", () => {
    const place = () =>
      screen
        .getByTestId("environment-row-place")
        .querySelector(".session-rail-row-primary")?.textContent;
    const summary = () =>
      screen
        .getByTestId("session-rail-card-environment")
        .querySelector(".session-rail-card-summary")?.textContent;

    const local = render(<EnvironmentCard workdir="/home/dev/wave-agent" />);
    expect(place()).toBe("本地");
    expect(summary()).toBe("本地");
    local.unmount();

    // 远端只用宿主给的名字（`Ubuntu (WSL)` / SSH 主机名），不再拼 "SSH " 前缀。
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

    // 工作树会话：地点行仍然只回答「在哪台机器上」，工作树另占一行（不再往地点行
    // 塞目录名——那会和文件夹行同名）。
    render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        worktree="/home/dev/.wave/worktrees/feat-rail"
      />,
    );
    expect(place()).toBe("本地");
    expect(summary()).toBe("本地");
  });

  it("工作树会话多出一行工作树：末段 + 完整路径进 title + 复制整条", () => {
    const onCopyWorktreePath = vi.fn();
    const worktree = "/home/dev/.wave/worktrees/feat-rail";
    render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        worktree={worktree}
        branch="worktree-feat-rail"
        onCopyWorktreePath={onCopyWorktreePath}
      />,
    );

    // 文件夹行给会话起点、工作树行给工作树：两行各答一件事，不同名。
    expect(
      screen
        .getByTestId("environment-row-directory")
        .querySelector(".session-rail-env-row-text")?.textContent,
    ).toBe("wave-agent");
    const row = screen.getByTestId("environment-row-worktree");
    const primary = row.querySelector(".session-rail-row-primary");
    expect(row.querySelector(".session-rail-env-row-text")?.textContent).toBe(
      "feat-rail",
    );
    expect(primary?.getAttribute("title")).toBe(worktree);

    fireEvent.click(screen.getByTestId("environment-copy-worktree"));
    expect(onCopyWorktreePath).toHaveBeenCalledTimes(1);
  });

  it("没有工作树就没有工作树行，也没有那枚复制键", () => {
    render(<EnvironmentCard workdir="/home/dev/wave-agent" />);
    expect(screen.queryByTestId("environment-row-worktree")).toBeNull();
    expect(screen.queryByTestId("environment-copy-worktree")).toBeNull();
  });

  it("远端会话不出现工作树行：工作树在远端，不在这张卡的口径里", () => {
    render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        hostKind="ssh"
        hostLabel="build-01"
        worktree="/home/dev/.wave/worktrees/feat-rail"
      />,
    );

    expect(
      screen
        .getByTestId("environment-row-place")
        .querySelector(".session-rail-row-primary")?.textContent,
    ).toBe("build-01");
    expect(screen.queryByTestId("environment-row-worktree")).toBeNull();
  });

  it("四行都是「小字 label + 值」：label 文本各就各位、值不跟着 label 走", () => {
    render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        hostLabel="build-01"
        worktree="/home/dev/worktrees/wave-agent/feat-rail"
        branch="main"
      />,
    );

    const labelOf = (id: string) =>
      screen.getByTestId(id).querySelector(".session-rail-env-row-label")
        ?.textContent;
    expect(labelOf("environment-row-place")).toBe("主机");
    expect(labelOf("environment-row-directory")).toBe("文件夹");
    expect(labelOf("environment-row-worktree")).toBe("工作树");
    expect(labelOf("environment-row-branch")).toBe("分支");

    // label 只是分类记号：地点行的值仍是那句话（本地会话 = 本地）。
    expect(
      screen
        .getByTestId("environment-row-place")
        .querySelector(".session-rail-row-primary")?.textContent,
    ).toBe("本地");
  });

  it("目录为空且没有任何其它字段时整卡不渲染", () => {
    const { container } = render(<EnvironmentCard workdir="   " />);
    expect(container.innerHTML).toBe("");
  });
});

describe("对话信息栏 · 设置卡", () => {
  it("按 rows 逐行渲染名称与值，摘要给行数", () => {
    render(
      <SettingsCard
        rows={[
          { label: "模型", value: "sonnet" },
          { label: "权限模式", value: "default" },
        ]}
      />,
    );

    expect(screen.getByTestId("session-rail-card-settings")).toBeTruthy();
    expect(screen.getByText("设置")).toBeTruthy();
    expect(screen.getByText("2 项")).toBeTruthy();
    expect(screen.getByText("模型")).toBeTruthy();
    expect(screen.getByText("sonnet")).toBeTruthy();
    expect(screen.getByText("权限模式")).toBeTruthy();
    expect(screen.getByText("default")).toBeTruthy();
  });

  it("有 onSelect 的行是可点的按钮，没有的是静态行", () => {
    const onSelect = vi.fn();
    render(
      <SettingsCard
        rows={[
          { label: "模型", value: "sonnet" },
          { label: "权限模式", value: "default", onSelect },
        ]}
      />,
    );

    const clickable = screen.getByTestId("settings-row-1");
    expect(clickable.tagName).toBe("BUTTON");
    fireEvent.click(clickable);
    expect(onSelect).toHaveBeenCalledTimes(1);

    const staticRow = screen.getByTestId("settings-row-0");
    expect(staticRow.tagName).toBe("DIV");
    expect(staticRow.classList.contains("session-rail-row--static")).toBe(true);
  });

  it("同名行各自渲染，不会互相吞掉", () => {
    render(
      <SettingsCard
        rows={[
          { label: "模型", value: "sonnet" },
          { label: "模型", value: "opus" },
        ]}
      />,
    );

    expect(screen.getAllByText("模型")).toHaveLength(2);
    expect(screen.getByText("sonnet")).toBeTruthy();
    expect(screen.getByText("opus")).toBeTruthy();
  });

  it("给了 control 的行渲染控件、值那一列让位，且整行不是按钮", () => {
    render(
      <SettingsCard
        rows={[
          {
            label: "模型",
            value: "sonnet",
            control: <button type="button">切换模型</button>,
          },
        ]}
      />,
    );

    const row = screen.getByTestId("settings-row-0");
    // 行里有控件时不能把整行包成 button：按下去要有意义的是控件本身。
    expect(row.tagName).toBe("DIV");
    expect(screen.getByRole("button", { name: "切换模型" })).toBeTruthy();
    // 值那一列让位给控件，不再重复一份文本（否则同一行里模型名会出现两次）。
    expect(row.querySelector(".session-rail-setting-value")).toBeNull();
    expect(row.querySelector(".session-rail-setting-control")).toBeTruthy();
  });

  it("rows 为空时返回 null", () => {
    const { container } = render(<SettingsCard rows={[]} />);
    expect(container.innerHTML).toBe("");
  });
});

/**
 * 环境卡不列附加目录、也没有「+」（spec desktop-session-rail.md 场景 68–70）。
 *
 * 2026-12-11 起这两样跟着「加目录只有 `/add-dir` 一个入口」一起下线：宿主推来的列表
 * 仍然到位（改动条的根目录集合要用它，场景 34），但卡里一行都不画、卡上也不给添加
 * 入口 —— 零附加目录时那一整段本来就不渲染，留着「+」等于让想加第一个目录的人去
 * 找一张不存在的行。
 */
describe("对话信息栏 · 环境卡不列附加目录", () => {
  it("卡只画主机 / 文件夹 / 工作树 / 分支，没有附加目录行与添加入口", () => {
    render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        worktree="/home/dev/wave-agent/.wave/worktrees/feat-rail"
        branch="feat-rail"
        onCopyPath={vi.fn()}
        onCopyWorktreePath={vi.fn()}
      />,
    );

    expect(screen.getByTestId("environment-row-directory")).toBeTruthy();
    expect(screen.getByTestId("environment-row-worktree")).toBeTruthy();
    expect(screen.getByTestId("environment-row-branch")).toBeTruthy();
    // 这两条查不到：对应的属性已经不在了，谁也画不出这些行 / 这颗键。
    expect(screen.queryByTestId("environment-row-extra-folder-0")).toBeNull();
    expect(screen.queryByTestId("environment-add-directory")).toBeNull();

    // 行高仍是 24px：行尾少一颗键不改变行盒（复制键在值那一格里，不占行尾）。
    const height = (testid: string) =>
      screen.getByTestId(testid).getBoundingClientRect().height;
    expect([
      height("environment-row-directory"),
      height("environment-row-branch"),
    ]).toEqual([24, 24]);
  });
});
