import { describe, expect, it, vi } from "vitest";
import React from "react";
import { fireEvent, render, screen } from "./test-utils";
import { ServersCard } from "../../src/components/sessionRailCards/ServersCard";
import type { DevServerEntry } from "../../src/types";

/**
 * 对话信息栏的「服务」卡（spec desktop/desktop-dev-servers.md 场景 1/4/6/8/10-13）。
 *
 * 这张卡只呈现 + 转发，不启动任何东西，所以这里钉的是四件事：空数据整卡不渲染、
 * 每一档状态画什么字（含 `localhost:<实际端口>` 只在运行中出现）、行/行尾按钮各自
 * 的点击落到哪个回调且互不串味、以及排序与折行口径。
 */

const WORKDIR = "/repo";

/** 一条服务实例：只写关心的字段，其余用宿主的默认形状补齐。 */
function server(
  over: Partial<DevServerEntry> & {
    id: string;
    name: string;
    status: DevServerEntry["status"];
  },
): DevServerEntry {
  return { workdir: WORKDIR, ...over };
}

/** 五档状态各一条，覆盖规格场景 1/8/11 里列出的全部文案。 */
const MIXED: DevServerEntry[] = [
  server({
    id: "web",
    name: "web",
    status: "running",
    port: 5173,
    configuredPort: 5173,
  }),
  server({ id: "api", name: "api", status: "starting", port: 3000 }),
  server({
    id: "docs",
    name: "docs",
    status: "failed",
    error: "端口 3000 被占用",
  }),
  server({ id: "worker", name: "worker", status: "exited" }),
  server({ id: "old", name: "old", status: "stopped" }),
];

const rows = () => screen.getAllByTestId("servers-row");
const rowOf = (id: string) =>
  rows().find((row) => row.dataset.serverId === id)!;
const statuses = () =>
  screen.getAllByTestId("servers-status").map((node) => node.textContent);

describe("对话信息栏「服务」卡", () => {
  it("servers 为空时返回 null：列里不占位、也没有任何 rail section", () => {
    const { container } = render(
      <ServersCard servers={[]} onOpenLogs={vi.fn()} onStop={vi.fn()} />,
    );

    expect(container.firstChild).toBeNull();
    // `data-rail-section` 是整列「有没有内容」的判据：空壳会让列白占一格。
    expect(container.querySelectorAll("[data-rail-section]")).toHaveLength(0);
    expect(screen.queryByTestId("session-rail-card-servers")).toBeNull();
  });

  it("五档状态各显示什么：运行中给 localhost:实际端口，失败红字、其余给状态字", () => {
    render(
      <ServersCard
        servers={MIXED}
        maxRows={5}
        onOpenLogs={vi.fn()}
        onStop={vi.fn()}
      />,
    );

    expect(screen.getByText("服务")).toBeInTheDocument();
    expect(rows()).toHaveLength(5);
    expect(statuses()).toEqual([
      "localhost:5173",
      "启动中",
      "启动失败",
      "已退出",
      "未运行",
    ]);
    // 地址只在运行中的那一行出现（其余行写状态字，不写端口）。
    expect(screen.getAllByText("localhost:5173")).toHaveLength(1);
    expect(screen.queryByText("localhost:3000")).toBeNull();

    // 失败态是这一列里唯一需要用户动手的信号：取 errorForeground 的红
    // （servers.css: var(--vscode-errorForeground, #f14c4c)）。
    const failed = screen
      .getAllByTestId("servers-status")
      .find((node) => node.dataset.status === "failed")!;
    expect(getComputedStyle(failed).color).toBe("rgb(241, 76, 76)");
    const running = screen
      .getAllByTestId("servers-status")
      .find((node) => node.dataset.status === "running")!;
    expect(getComputedStyle(running).color).not.toBe("rgb(241, 76, 76)");

    // 失败原因不占行，收进 title（场景 8：不能让用户只看到一句「启动失败」）。
    expect(rowOf("docs").getAttribute("title")).toBe("端口 3000 被占用");
  });

  it("端口被避让时，title 点明配置端口与实际端口；同端口则不多嘴", () => {
    render(
      <ServersCard
        servers={[
          server({
            id: "web",
            name: "web",
            status: "running",
            port: 3001,
            configuredPort: 3000,
          }),
          server({
            id: "api",
            name: "api",
            status: "running",
            port: 5173,
            configuredPort: 5173,
          }),
        ]}
        onOpenLogs={vi.fn()}
        onStop={vi.fn()}
      />,
    );

    expect(rowOf("web").getAttribute("title")).toBe(
      "配置端口 3000，已改用 3001",
    );
    // 卡片显示的是实际端口（能点开的那个），不是配置里写的 3000。
    expect(
      rowOf("web").querySelector(".session-rail-row-secondary")?.textContent,
    ).toBe("localhost:3001");
    expect(rowOf("api").getAttribute("title")).toBeNull();
  });

  it("摘要给「N 个运行中」；0 个运行时整条摘要不出现", () => {
    const { unmount } = render(
      <ServersCard
        servers={[MIXED[0], MIXED[1]]}
        onOpenLogs={vi.fn()}
        onStop={vi.fn()}
      />,
    );
    // 启动中不算运行中：摘要只数 running。
    expect(screen.getByText("1 个运行中")).toBeInTheDocument();
    unmount();

    const idle = render(
      <ServersCard
        servers={[MIXED[2], MIXED[3], MIXED[4]]}
        onOpenLogs={vi.fn()}
        onStop={vi.fn()}
      />,
    );
    expect(
      screen
        .getByTestId("session-rail-card-servers")
        .querySelector(".session-rail-card-summary"),
    ).toBeNull();
    idle.unmount();

    render(
      <ServersCard
        servers={[MIXED[0], MIXED[1]]}
        onOpenLogs={vi.fn()}
        onStop={vi.fn()}
      />,
    );
    expect(screen.getByText("1 个运行中")).toBeInTheDocument();
  });

  it("超过 maxRows（默认 4）只渲染 4 行 + 「还有 N 个」", () => {
    const six = Array.from({ length: 6 }, (_, index) =>
      server({ id: `s${index}`, name: `s${index}`, status: "stopped" }),
    );
    const { unmount } = render(
      <ServersCard servers={six} onOpenLogs={vi.fn()} onStop={vi.fn()} />,
    );

    expect(rows()).toHaveLength(4);
    expect(screen.getByText("还有 2 个")).toBeInTheDocument();

    // 折起来的行得有出路：那一行是按钮，点一次全展开、再点收起。
    const more = screen.getByTestId("servers-more");
    expect(more.tagName).toBe("BUTTON");
    fireEvent.click(more);
    expect(rows()).toHaveLength(6);
    expect(more).toHaveTextContent("收起");
    fireEvent.click(more);
    expect(rows()).toHaveLength(4);
    unmount();

    // maxRows 由调用方给时按它折；刚好放得下就不显示「还有」。
    const exact = render(
      <ServersCard
        servers={six.slice(0, 2)}
        maxRows={2}
        onOpenLogs={vi.fn()}
        onStop={vi.fn()}
      />,
    );
    expect(rows()).toHaveLength(2);
    expect(screen.queryByTestId("servers-more")).toBeNull();
    exact.unmount();
  });

  it("有坏配置时底部报「N 条配置不可用」，能用的条目照常列出", () => {
    // 场景 4/25：一条坏配置不该让整张卡消失 —— 能用的照常列出，坏的只报个数。
    // 改坏这里会红的方式：把 servers-unavailable 的渲染条件写成恒假、或把文案
    // 从「N 条配置不可用」改掉（用户在 launch.json 里找不到该修哪条）。
    render(
      <ServersCard
        servers={[MIXED[0], MIXED[4]]}
        onOpenLogs={vi.fn()}
        onStop={vi.fn()}
        unavailableCount={2}
      />,
    );

    expect(screen.getByTestId("servers-unavailable").textContent).toBe(
      "2 条配置不可用",
    );
    // 坏条目不影响好条目：两行都在，卡也没退化成只有一行灰字。
    expect(rows()).toHaveLength(2);
  });

  it("unavailableCount 缺省或为 0 时整行不渲染", () => {
    // 正常情况下不该有一条「0 条配置不可用」的假提示（与摘要 0 个运行中同口径）。
    // 改坏这里会红的方式：把渲染条件从 `> 0` 放松成恒真（例如 `>= 0`）。
    const omitted = render(
      <ServersCard
        servers={[MIXED[0]]}
        onOpenLogs={vi.fn()}
        onStop={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("servers-unavailable")).toBeNull();
    omitted.unmount();

    render(
      <ServersCard
        servers={[MIXED[0]]}
        onOpenLogs={vi.fn()}
        onStop={vi.fn()}
        unavailableCount={0}
      />,
    );
    expect(screen.queryByTestId("servers-unavailable")).toBeNull();
  });

  it("按 startedAt 倒序；没启动过的整组排在最后，且彼此保持传入顺序", () => {
    render(
      <ServersCard
        servers={[
          server({ id: "idle-a", name: "idle-a", status: "stopped" }),
          server({
            id: "started-200",
            name: "started-200",
            status: "running",
            port: 1,
            startedAt: 200,
          }),
          server({
            id: "started-300",
            name: "started-300",
            status: "failed",
            startedAt: 300,
          }),
          server({ id: "idle-b", name: "idle-b", status: "stopped" }),
          server({
            id: "started-100",
            name: "started-100",
            status: "running",
            port: 2,
            startedAt: 100,
          }),
        ]}
        maxRows={5}
        onOpenLogs={vi.fn()}
        onStop={vi.fn()}
      />,
    );

    expect(rows().map((row) => row.dataset.serverId)).toEqual([
      "started-300",
      "started-200",
      "started-100",
      "idle-a",
      "idle-b",
    ]);
  });

  it("行尾「停止」只在运行中 / 启动中出现，点击只触发 onStop", () => {
    const onStop = vi.fn();
    const onOpenLogs = vi.fn();
    render(
      <ServersCard
        servers={MIXED}
        maxRows={5}
        onOpenLogs={onOpenLogs}
        onStop={onStop}
      />,
    );

    const stops = screen.getAllByTestId("servers-stop");
    expect(stops.map((button) => button.dataset.serverId)).toEqual([
      "web",
      "api",
    ]);
    // 没有进程可停的状态不摆按钮：摆着只会让人以为服务还活着。
    expect(
      rowOf("worker").querySelector("[data-testid='servers-stop']"),
    ).toBeNull();

    fireEvent.click(stops[0]);
    expect(onStop).toHaveBeenCalledWith("web");
    // 停服务与开日志是两件事：行是「打开日志」的热区，一次点击不能串成两件。
    expect(onOpenLogs).not.toHaveBeenCalled();
  });

  it("点任意一行都触发 onOpenLogs（未运行的行也能看日志），且卡上没有启动入口", () => {
    const onOpenLogs = vi.fn();
    render(
      <ServersCard
        servers={MIXED}
        maxRows={5}
        onOpenLogs={onOpenLogs}
        onStop={vi.fn()}
      />,
    );

    fireEvent.click(rowOf("old"));
    expect(onOpenLogs).toHaveBeenCalledWith("old");
    // 点未运行的行只是打开面板：本卡根本没有启动回调，误点也起不了进程。
    expect(onOpenLogs).toHaveBeenCalledTimes(1);

    fireEvent.click(rowOf("docs"));
    expect(onOpenLogs).toHaveBeenLastCalledWith("docs");

    // 卡上不得有任何「启动 / 运行」入口（规格场景 1 末句、非目标：启停只在面板里）。
    // 锚按钮的可访问名（动作）而不是行里那串文字 —— 状态字本来就含「启动中 /
    // 启动失败」，按文字筛会把行本身误判成一个启动入口。
    expect(screen.queryAllByRole("button", { name: /^(启动|运行)/ })).toEqual(
      [],
    );
  });

  it("行可聚焦、回车也能打开日志；焦点在「停止」上时回车不算开日志", () => {
    const onOpenLogs = vi.fn();
    render(
      <ServersCard
        servers={MIXED}
        maxRows={5}
        onOpenLogs={onOpenLogs}
        onStop={vi.fn()}
      />,
    );

    const row = rowOf("old");
    expect(row.getAttribute("role")).toBe("button");
    expect(row.getAttribute("tabindex")).toBe("0");
    fireEvent.keyDown(row, { key: "Enter" });
    expect(onOpenLogs).toHaveBeenCalledWith("old");

    // 行尾按钮自己的回车（真浏览器里等于点它）不能被行顺带当成「打开日志」。
    onOpenLogs.mockClear();
    fireEvent.keyDown(screen.getAllByTestId("servers-stop")[0], {
      key: "Enter",
    });
    expect(onOpenLogs).not.toHaveBeenCalled();
  });

  it("给了 onOpenPane 才有「打开服务」，点它回调一次；不给则连箭头都没有", () => {
    const onOpenPane = vi.fn();
    const { unmount } = render(
      <ServersCard
        servers={MIXED}
        onOpenLogs={vi.fn()}
        onStop={vi.fn()}
        onOpenPane={onOpenPane}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "打开服务" }));
    expect(onOpenPane).toHaveBeenCalledTimes(1);
    unmount();

    render(
      <ServersCard
        servers={MIXED}
        maxRows={5}
        onOpenLogs={vi.fn()}
        onStop={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: "打开服务" })).toBeNull();
  });
});
