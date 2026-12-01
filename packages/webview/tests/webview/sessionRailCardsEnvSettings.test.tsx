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
 * 环境卡的附加目录段（spec desktop-session-rail.md「环境卡的各行」场景 66–72）。
 *
 * 数据只有一种来源：宿主推来的那份列表（消息 `desktopAdditionalDirectories`）。
 * 这一组钉卡自己的行为 —— 一个目录一行、超过 5 个折叠、没有列表就整段不出现，
 * 以及行尾那颗「+」只把**意图**交出去：点完卡里一行都不许多出来。
 */
describe("对话信息栏 · 环境卡的附加目录", () => {
  /** 行主文案（末段名）与它的 `title`（完整路径）。 */
  const primaryOf = (testid: string) => {
    const primary = document.querySelector(
      `[data-testid="${testid}"] .session-rail-row-primary`,
    );
    return {
      text: primary?.textContent?.trim(),
      title: primary?.getAttribute("title"),
    };
  };

  it("一个目录一行：末段做文案、完整路径进 title、label 位留空但照样占宽", () => {
    const dirs = [
      "/home/dev/notes",
      "/home/dev/datasets/covid",
      String.raw`D:\work\shared`,
    ];
    render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        additionalDirectories={dirs}
      />,
    );

    expect(primaryOf("environment-row-extra-folder-0")).toEqual({
      text: "notes",
      title: "/home/dev/notes",
    });
    expect(primaryOf("environment-row-extra-folder-1")).toEqual({
      text: "covid",
      title: "/home/dev/datasets/covid",
    });
    // Windows 路径同样只取末段（桌面端在 Windows 上给的就是反斜杠）。
    expect(primaryOf("environment-row-extra-folder-2")).toEqual({
      text: "shared",
      title: String.raw`D:\work\shared`,
    });

    // label 位只留空壳、不写类别字：值那一列的左缘才与主机 / 文件夹 / 分支行齐平。
    const label = document.querySelector(
      '[data-testid="environment-row-extra-folder-0"] .session-rail-env-row-label',
    );
    expect(label?.textContent).toBe("");
  });

  it("附加目录行与其它行同高（24px），图标按钮不撑破行盒", () => {
    render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        branch="main"
        additionalDirectories={["/home/dev/notes"]}
        onCopyPath={vi.fn()}
        onAddDirectory={vi.fn()}
      />,
    );

    const height = (testid: string) =>
      screen.getByTestId(testid).getBoundingClientRect().height;
    expect([
      height("environment-row-directory"),
      height("environment-row-extra-folder-0"),
      height("environment-row-branch"),
    ]).toEqual([24, 24, 24]);
  });

  it("附加目录不论多少个都全部列出，不折行", () => {
    const dirs = Array.from({ length: 8 }, (_, i) => `/home/dev/dir-${i}`);
    render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        additionalDirectories={dirs}
      />,
    );

    // 参考 Claude Code 桌面端：附加目录是 r.map 全列，没有上限，也就没有
    // 「还有 N 个」这类折叠出口。
    for (let i = 0; i < dirs.length; i++) {
      expect(primaryOf(`environment-row-extra-folder-${i}`).text).toBe(
        `dir-${i}`,
      );
    }
    expect(primaryOf("environment-row-extra-folder-7").text).toBe("dir-7");
    expect(screen.queryByTestId("environment-extra-folders-more")).toBeNull();
  });

  it("没有附加目录就整段不出现（也不留「0 个」这种占位）", () => {
    render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        additionalDirectories={[]}
      />,
    );

    expect(screen.queryByTestId("environment-row-extra-folder-0")).toBeNull();
    expect(screen.queryByTestId("environment-extra-folders-more")).toBeNull();
    // 卡本身照旧：文件夹行还在。
    expect(screen.getByTestId("environment-row-directory")).toBeTruthy();
  });

  it("空白目录名按「没给」处理，不占一行", () => {
    render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        additionalDirectories={["", "   ", "/home/dev/notes"]}
      />,
    );

    expect(primaryOf("environment-row-extra-folder-0").text).toBe("notes");
    expect(screen.queryByTestId("environment-row-extra-folder-1")).toBeNull();
  });

  it("复制键跟着目录名走（不钉在行尾）：它在值那一格里，「+」在值格之外", () => {
    // 照 CC 的槽位分工：复制键在名字之后的 `after` 槽、行尾 `trailing` 槽只放
    // 「+」。两颗键都塞进行尾时（`.session-rail-row-primary` 的 `flex: 1 1 auto`
    // 把剩余空间全吃掉），文件夹行多一颗「+」，它的复制键就要偏离工作树行一整颗键
    // 的位置 —— 这条用例钉住「谁在哪一格」，几何由 e2e / 真机截图看。
    render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        worktree="/home/dev/wave-agent/.wave/worktrees/feat-rail"
        onCopyPath={vi.fn()}
        onCopyWorktreePath={vi.fn()}
        onAddDirectory={vi.fn()}
      />,
    );

    const dirRow = screen.getByTestId("environment-row-directory");
    const dirValue = dirRow.querySelector(".session-rail-env-row-value");
    expect(
      dirValue?.querySelector(".session-rail-env-row-text")?.textContent,
    ).toBe("wave-agent");
    expect(
      dirValue?.querySelector('[data-testid="environment-copy-path"]'),
    ).not.toBeNull();
    // 「+」不进值那一格：它是行尾的 trailing 槽。
    expect(
      dirValue?.querySelector('[data-testid="environment-add-directory"]'),
    ).toBeNull();
    expect(dirRow.querySelector(".session-rail-env-trailing")).not.toBeNull();

    const worktreeValue = screen
      .getByTestId("environment-row-worktree")
      .querySelector(".session-rail-env-row-value");
    expect(
      worktreeValue?.querySelector(".session-rail-env-row-text")?.textContent,
    ).toBe("feat-rail");
    expect(
      worktreeValue?.querySelector('[data-testid="environment-copy-worktree"]'),
    ).not.toBeNull();
  });

  it("「+」只在给了 onAddDirectory 时渲染，点了只把意图交出去、不多出行", () => {
    const onAddDirectory = vi.fn();
    render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        onAddDirectory={onAddDirectory}
      />,
    );

    const button = screen.getByTestId("environment-add-directory");
    expect(button.getAttribute("aria-label")).toBe("添加目录");
    fireEvent.click(button);
    expect(onAddDirectory).toHaveBeenCalledTimes(1);
    // 点完卡里不多出任何一行：加成功的唯一凭据是宿主回推的那份列表。
    expect(screen.queryByTestId("environment-row-extra-folder-0")).toBeNull();
  });

  it("没给 onAddDirectory 就没有「+」（插件端 / 远控页与无会话是这条路）", () => {
    render(<EnvironmentCard workdir="/home/dev/wave-agent" />);

    expect(screen.queryByTestId("environment-add-directory")).toBeNull();
    // 复制键不受影响：两颗键各自按自己的入参决定。
    expect(screen.queryByTestId("environment-copy-path")).toBeNull();
  });
});
