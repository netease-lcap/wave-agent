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
  it("目录行只显示末段、完整路径进 title，摘要给主机与分支", () => {
    const onCopyPath = vi.fn();
    render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        hostKind="ssh"
        hostLabel="build-01"
        repoName="wave-agent"
        branch="feat/rail"
        onCopyPath={onCopyPath}
      />,
    );

    expect(screen.getByTestId("session-rail-card-environment")).toBeTruthy();
    expect(screen.getByText("环境")).toBeTruthy();
    expect(screen.getByText("SSH build-01 · feat/rail")).toBeTruthy();

    const dirPrimary = screen
      .getByTestId("environment-row-directory")
      .querySelector(".session-rail-row-primary");
    expect(dirPrimary?.textContent).toBe("wave-agent");
    expect(dirPrimary?.getAttribute("title")).toBe("/home/dev/wave-agent");

    const repoRow = screen.getByTestId("environment-row-repo");
    expect(
      repoRow.querySelector(".session-rail-row-primary")?.textContent,
    ).toBe("wave-agent");
    expect(
      repoRow.querySelector(".session-rail-row-secondary")?.textContent,
    ).toBe("feat/rail");

    fireEvent.click(screen.getByTestId("environment-copy-path"));
    expect(onCopyPath).toHaveBeenCalledTimes(1);
  });

  it("复制按钮不把目录行撑高：三行同高 24px、热区仍是 22×22", () => {
    // 目录行带复制键、仓库行带分支次要信息、「切换目录」本身就是一颗按钮：
    // 三种行混在一张卡里，盒高必须一致（22px 热区不许外扩行高）。
    render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        repoName="wave-agent"
        branch="feat/rail"
        onCopyPath={vi.fn()}
        onChooseFolder={vi.fn()}
      />,
    );

    const height = (testId: string) =>
      screen.getByTestId(testId).getBoundingClientRect().height;
    expect([
      height("environment-row-directory"),
      height("environment-row-repo"),
      height("environment-row-choose-folder"),
    ]).toEqual([24, 24, 24]);

    // 行高不外扩不能靠缩热区换来：复制键仍是 22×22（真 Chromium 量出来的盒）。
    const copy = screen
      .getByTestId("environment-copy-path")
      .getBoundingClientRect();
    expect([copy.width, copy.height]).toEqual([22, 22]);
  });

  it("Windows 路径同样按末段取 label", () => {
    const workdir = String.raw`C:\Users\dev\wave-agent`;
    render(<EnvironmentCard workdir={workdir} />);

    const dirPrimary = screen
      .getByTestId("environment-row-directory")
      .querySelector(".session-rail-row-primary");
    expect(dirPrimary?.textContent).toBe("wave-agent");
    expect(dirPrimary?.getAttribute("title")).toBe(workdir);
  });

  it("缺字段的行整行不渲染（只剩目录行时没有仓库、切换目录、复制按钮）", () => {
    render(<EnvironmentCard workdir="/home/dev/wave-agent" />);

    expect(screen.queryByTestId("environment-row-repo")).toBeNull();
    expect(screen.queryByTestId("environment-row-choose-folder")).toBeNull();
    expect(screen.queryByTestId("environment-copy-path")).toBeNull();
    // hostKind 省略 = local。
    expect(screen.getByText("本地")).toBeTruthy();
  });

  it("只给分支时仓库行以分支为名，不再重复一列次要信息", () => {
    render(<EnvironmentCard workdir="/home/dev/wave-agent" branch="main" />);

    const repoRow = screen.getByTestId("environment-row-repo");
    expect(
      repoRow.querySelector(".session-rail-row-primary")?.textContent,
    ).toBe("main");
    expect(repoRow.querySelector(".session-rail-row-secondary")).toBeNull();
  });

  it("给了 onChooseFolder 才有「切换目录」行，点了回调一次", () => {
    const onChooseFolder = vi.fn();
    render(
      <EnvironmentCard
        workdir="/home/dev/wave-agent"
        onChooseFolder={onChooseFolder}
      />,
    );

    const row = screen.getByTestId("environment-row-choose-folder");
    expect(row.tagName).toBe("BUTTON");
    expect(row.textContent).toBe("切换目录");
    fireEvent.click(row);
    expect(onChooseFolder).toHaveBeenCalledTimes(1);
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

  it("rows 为空时返回 null", () => {
    const { container } = render(<SettingsCard rows={[]} />);
    expect(container.innerHTML).toBe("");
  });
});
