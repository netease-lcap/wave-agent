import { describe, expect, it, vi } from "vitest";
import React from "react";
import { fireEvent, render, screen, userEvent, waitFor } from "./test-utils";
import {
  DevServersMenu,
  type DevServersMenuProps,
} from "../../src/components/devServers/DevServersMenu";
import type { DevServerEntry } from "../../src/types";

/**
 * 预览面板头部的「服务」下拉（spec desktop/desktop-dev-servers.md 场景 9、14）。
 *
 * 这个下拉是全功能里**唯一**的启动入口（信息栏那张卡只有停止），所以这里钉的是
 * 四件事：每档状态给不给「运行」/「停止」、启动中重复点不出第二个进程、全部停止
 * 的两段式确认、以及「让 AI 识别」只回调不自己发消息。空态与关闭路径一并覆盖。
 */

const WORKDIR = "/repo";

function server(
  over: Partial<DevServerEntry> & {
    id: string;
    name: string;
    status: DevServerEntry["status"];
  },
): DevServerEntry {
  return { workdir: WORKDIR, ...over };
}

/** 三档最要紧的状态各一条：跑着（运行/停止并存）、启动中（运行置灰）、没在跑。 */
const MIXED: DevServerEntry[] = [
  server({ id: "web", name: "web", status: "running", port: 5173 }),
  server({ id: "api", name: "api", status: "starting", port: 3000 }),
  server({ id: "old", name: "old", status: "stopped" }),
];

function renderMenu(over: Partial<DevServersMenuProps> = {}) {
  const props = {
    servers: MIXED,
    logsVisible: false,
    onStart: vi.fn(),
    onStop: vi.fn(),
    onStopAll: vi.fn(),
    onToggleLogs: vi.fn(),
    onAskAi: vi.fn(),
    ...over,
  };
  const view = render(<DevServersMenu {...props} />);
  return { ...props, ...view };
}

const trigger = () => screen.getByTestId("dev-servers-menu-trigger");

/** 打开下拉，并等到浮层真的挂上（锚定位置要量一次触发按钮才渲染）。 */
async function openMenu() {
  await userEvent.click(trigger());
  await waitFor(() =>
    expect(screen.getByTestId("dev-servers-menu")).toBeTruthy(),
  );
}

const rowOf = (name: string) =>
  screen
    .getAllByTestId("dev-servers-menu-row")
    .find((row) => row.dataset.serverName === name)!;

describe("预览面板「服务」下拉", () => {
  it("触发按钮写「服务」，运行中数量 > 0 才有角标，aria-expanded 跟着开合", async () => {
    // 没有任何服务在跑：不画「0 个运行中」的假热闹。
    const idle = renderMenu({
      servers: [server({ id: "old", name: "old", status: "stopped" })],
    });
    expect(trigger().textContent).toBe("服务");
    expect(screen.queryByTestId("dev-servers-menu-badge")).toBeNull();
    expect(trigger().getAttribute("aria-expanded")).toBe("false");

    await openMenu();
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    idle.unmount();

    // 有 1 个运行中（MIXED 里的 web）：角标是实时计数。
    renderMenu();
    expect(screen.getByTestId("dev-servers-menu-badge").textContent).toBe("1");
    await openMenu();
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
  });

  it("列出全部配置条目与实时状态：运行中写 localhost:<端口>", async () => {
    renderMenu({
      servers: [
        ...MIXED,
        server({
          id: "docs",
          name: "docs",
          status: "failed",
          error: "端口 3000 被占用",
        }),
      ],
    });
    await openMenu();

    expect(screen.getAllByTestId("dev-servers-menu-row")).toHaveLength(4);
    const statusOf = (name: string) =>
      rowOf(name).querySelector('[data-testid="dev-servers-menu-status"]')!
        .textContent;
    expect(statusOf("web")).toBe("localhost:5173");
    expect(statusOf("api")).toBe("启动中");
    expect(statusOf("old")).toBe("未运行");
    expect(statusOf("docs")).toBe("启动失败");
    // 失败原因放悬停提示（行里放不下），不放话就只剩一句「启动失败」。
    expect(rowOf("docs").getAttribute("title")).toBe("端口 3000 被占用");
  });

  it("运行中 / 启动中的行：运行置灰且点不动，只给停止", async () => {
    const { onStart, onStop } = renderMenu();
    await openMenu();

    const webRow = rowOf("web");
    const runBtn = webRow.querySelector(
      '[data-testid="dev-servers-menu-run"]',
    ) as HTMLButtonElement;
    expect(runBtn).toBeDisabled();
    // 置灰之外还得挡一道：合成事件仍可能命中 disabled 元素，重复点击绝不能起第二个进程。
    await userEvent.click(runBtn);
    expect(onStart).not.toHaveBeenCalled();

    const stopBtn = webRow.querySelector(
      '[data-testid="dev-servers-menu-stop"]',
    ) as HTMLButtonElement;
    await userEvent.click(stopBtn);
    expect(onStop).toHaveBeenCalledWith("web");

    const startingRow = rowOf("api");
    expect(
      startingRow.querySelector('[data-testid="dev-servers-menu-run"]'),
    ).toBeDisabled();
    expect(
      startingRow.querySelector('[data-testid="dev-servers-menu-stop"]'),
    ).not.toBeNull();
  });

  it("未运行的行只给「运行」，点了把名字交给 onStart", async () => {
    const { onStart, onStop } = renderMenu();
    await openMenu();

    const row = rowOf("old");
    expect(
      row.querySelector('[data-testid="dev-servers-menu-stop"]'),
    ).toBeNull();
    await userEvent.click(
      row.querySelector(
        '[data-testid="dev-servers-menu-run"]',
      ) as HTMLButtonElement,
    );
    expect(onStart).toHaveBeenCalledWith("old");
    expect(onStop).not.toHaveBeenCalled();
  });

  it("「全部停止」只在 2 个以上运行中出现，且必须二次确认", async () => {
    const single = renderMenu({
      servers: [
        server({ id: "web", name: "web", status: "running", port: 5173 }),
      ],
    });
    await openMenu();
    expect(screen.queryByTestId("dev-servers-menu-stop-all")).toBeNull();
    single.unmount();

    const { onStopAll } = renderMenu({
      servers: [
        server({ id: "web", name: "web", status: "running", port: 5173 }),
        server({ id: "api", name: "api", status: "running", port: 3000 }),
      ],
    });
    await openMenu();

    await userEvent.click(screen.getByTestId("dev-servers-menu-stop-all"));
    // 第一下只是把这一行换成确认块，进程一个都还没停。
    expect(onStopAll).not.toHaveBeenCalled();
    expect(
      screen.getByTestId("dev-servers-menu-stop-all-confirm"),
    ).toBeTruthy();

    // 取消回到原样。
    await userEvent.click(
      screen.getByTestId("dev-servers-menu-stop-all-confirm-cancel"),
    );
    expect(onStopAll).not.toHaveBeenCalled();
    expect(screen.getByTestId("dev-servers-menu-stop-all")).toBeTruthy();

    // 再走一遍，这回确认。
    await userEvent.click(screen.getByTestId("dev-servers-menu-stop-all"));
    await userEvent.click(
      screen.getByTestId("dev-servers-menu-stop-all-confirm-yes"),
    );
    expect(onStopAll).toHaveBeenCalledTimes(1);
  });

  it("日志开关那一项的文案跟着 logsVisible 变，点了只回调", async () => {
    const hidden = renderMenu({ logsVisible: false });
    await openMenu();
    const item = screen.getByTestId("dev-servers-menu-toggle-logs");
    expect(item.textContent).toBe("显示服务日志");
    await userEvent.click(item);
    expect(hidden.onToggleLogs).toHaveBeenCalledTimes(1);
    hidden.unmount();

    renderMenu({ logsVisible: true });
    await openMenu();
    expect(screen.getByTestId("dev-servers-menu-toggle-logs").textContent).toBe(
      "隐藏服务日志",
    );
  });

  it("「让 AI 识别」常驻，点了只回调（组件自己不发消息、不写文件）", async () => {
    const { onAskAi, onStart, onStop, onStopAll } = renderMenu();
    await openMenu();
    await userEvent.click(screen.getByTestId("dev-servers-menu-ask-ai"));

    expect(onAskAi).toHaveBeenCalledTimes(1);
    // 只上抛一条回调：组件手里根本没有 host 通道，也没顺手起服务
    //（场景 23「不得直接发送、不得由应用自己写文件」）。
    expect(onStart).not.toHaveBeenCalled();
    expect(onStop).not.toHaveBeenCalled();
    expect(onStopAll).not.toHaveBeenCalled();
  });

  it("没有可用配置时只剩空态与「让 AI 识别」", async () => {
    renderMenu({ servers: [] });
    await openMenu();

    expect(screen.queryAllByTestId("dev-servers-menu-row")).toHaveLength(0);
    expect(screen.getByTestId("dev-servers-menu-empty").textContent).toContain(
      "还没有配置开发服务器",
    );
    expect(screen.getByTestId("dev-servers-menu-ask-ai")).toBeTruthy();
    // 无对象可作用的条目不该出现。
    expect(screen.queryByTestId("dev-servers-menu-toggle-logs")).toBeNull();
    expect(screen.queryByTestId("dev-servers-menu-stop-all")).toBeNull();
  });

  it("Esc 关闭并把焦点还给触发按钮", async () => {
    renderMenu();
    await openMenu();

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByTestId("dev-servers-menu")).toBeNull(),
    );
    expect(document.activeElement).toBe(trigger());
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
  });

  it("点外面关闭，再点触发按钮也能收起", async () => {
    renderMenu();
    await openMenu();

    // 「点外面」的监听是延迟一帧注册的（打开菜单的那次点击不能被自己关掉），
    // 所以这里重放到真的被接住为止，而不是先 sleep 一个固定时长。
    await waitFor(() => {
      fireEvent.mouseDown(document.body);
      expect(screen.queryByTestId("dev-servers-menu")).toBeNull();
    });

    await openMenu();
    await userEvent.click(trigger());
    await waitFor(() =>
      expect(screen.queryByTestId("dev-servers-menu")).toBeNull(),
    );
  });
});
