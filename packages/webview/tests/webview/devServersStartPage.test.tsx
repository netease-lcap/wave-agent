import { describe, expect, it, vi } from "vitest";
import React from "react";
import { render, screen, userEvent, within } from "./test-utils";
import {
  DevServersStartPage,
  type DevServersStartPageProps,
} from "../../src/components/devServers/DevServersStartPage";
import type {
  DevServerBlockedReason,
  DevServerCandidate,
  DevServerEntry,
} from "../../src/types";

/**
 * 预览面板空页的「发现区」（spec desktop/desktop-dev-servers.md 场景 19-23）。
 *
 * 这一区只负责发现，所以断言也围绕三件事：候选行画了什么（名字 · 框架 · 端口 +
 * 将执行的命令）、哪些候选有「用这个」、以及没有命中时「让 AI 识别」这个出口。
 * 不可用原因必须是**人话**，不能把原因码直接摆给用户。
 */

function candidate(over: Partial<DevServerCandidate> = {}): DevServerCandidate {
  return {
    name: "web",
    framework: "vite",
    port: 5173,
    runtimeExecutable: "npm",
    runtimeArgs: ["run", "dev"],
    ...over,
  };
}

/** 一条已有配置：只写关心的字段，其余按宿主下发的形状补齐。 */
function server(
  over: Partial<DevServerEntry> & {
    id: string;
    name: string;
    status: DevServerEntry["status"];
  },
): DevServerEntry {
  return { workdir: "/repo/app", ...over };
}

const renderPage = (over: Partial<DevServersStartPageProps> = {}) => {
  const props = {
    candidates: [candidate()],
    servers: [],
    loading: false,
    onUse: vi.fn(),
    onStart: vi.fn(),
    onOpen: vi.fn(),
    onAskAi: vi.fn(),
    ...over,
  };
  const view = render(<DevServersStartPage {...props} />);
  return { ...props, ...view };
};

const rowOf = (name: string) =>
  screen
    .getAllByTestId("dev-servers-start-row")
    .find((row) => row.dataset.candidateName === name)!;

describe("预览面板空页的发现区", () => {
  it("识别中给一行进行态文案，且不当成「没认出」", () => {
    renderPage({ candidates: [], loading: true });

    expect(screen.getByTestId("dev-servers-start-loading").textContent).toBe(
      "正在识别项目里的开发服务器…",
    );
    expect(screen.queryByTestId("dev-servers-start-empty")).toBeNull();
    expect(screen.queryAllByTestId("dev-servers-start-row")).toHaveLength(0);
  });

  it("候选行写「名字 · 框架 · 端口」与将执行的命令，点了把整条候选交回去", async () => {
    const { onUse } = renderPage();
    const row = rowOf("web");

    // 三段连起来读是一句话（分隔点带着空格写在后两段里）。
    expect(row.textContent).toContain("web · Vite · 端口 5173");
    expect(screen.getByTestId("dev-servers-start-framework").textContent).toBe(
      " · Vite",
    );
    expect(screen.getByTestId("dev-servers-start-port").textContent).toBe(
      " · 端口 5173",
    );
    // 将执行的命令 = runtimeExecutable + 参数逐项拼接。
    expect(screen.getByTestId("dev-servers-start-command").textContent).toBe(
      "npm run dev",
    );

    await userEvent.click(screen.getByTestId("dev-servers-start-use"));
    expect(onUse).toHaveBeenCalledTimes(1);
    expect(onUse).toHaveBeenCalledWith(candidate());
  });

  it("认不出框架时写「未知」，命令照旧逐项拼接", () => {
    renderPage({
      candidates: [
        candidate({
          framework: "unknown",
          runtimeExecutable: "pnpm",
          runtimeArgs: ["start", "--port", "3000"],
        }),
      ],
    });

    expect(screen.getByTestId("dev-servers-start-framework").textContent).toBe(
      " · 未知",
    );
    expect(screen.getByTestId("dev-servers-start-command").textContent).toBe(
      "pnpm start --port 3000",
    );
  });

  it("不可用的候选给人类可读原因，且没有「用这个」", () => {
    const reasons: Array<[DevServerBlockedReason, string]> = [
      ["runner-not-allowed", "包管理器不在 npm / pnpm / yarn 之内"],
      ["shell-metachar", "命令包含 shell 操作符"],
      ["port-out-of-range", "端口不在 1–65535"],
      ["cwd-outside-workdir", "工作目录在项目之外"],
      ["name-duplicate", "已存在同名服务"],
    ];

    renderPage({
      candidates: reasons.map(([reason], index) =>
        candidate({ name: "blocked-" + index, blockedReason: reason }),
      ),
    });

    reasons.forEach(([reason, label], index) => {
      const row = rowOf("blocked-" + index);
      expect(row.dataset.blockedReason).toBe(reason);
      expect(
        row.querySelector('[data-testid="dev-servers-start-blocked"]')!
          .textContent,
      ).toBe(label);
      // 用不了的东西不该有入口（场景 22）。
      expect(
        row.querySelector('[data-testid="dev-servers-start-use"]'),
      ).toBeNull();
    });
    expect(screen.queryAllByTestId("dev-servers-start-use")).toHaveLength(0);
  });

  it("没有命中且不在识别中：一句说明 + 「让 AI 识别」只回调", async () => {
    const { onAskAi } = renderPage({ candidates: [] });

    expect(screen.getByTestId("dev-servers-start-empty").textContent).toContain(
      "没认出开发服务器",
    );
    await userEvent.click(screen.getByTestId("dev-servers-start-ask-ai"));
    expect(onAskAi).toHaveBeenCalledTimes(1);
  });

  it("有候选时不再重复给「让 AI 识别」", () => {
    renderPage();
    expect(screen.queryByTestId("dev-servers-start-ask-ai")).toBeNull();
  });

  it("unavailableCount > 0 才给那行灰字", () => {
    const withCount = renderPage({ unavailableCount: 2 });
    expect(
      screen.getByTestId("dev-servers-start-unavailable").textContent,
    ).toBe("2 条配置不可用");
    withCount.unmount();

    renderPage({ unavailableCount: 0 });
    expect(screen.queryByTestId("dev-servers-start-unavailable")).toBeNull();
  });

  it("候选形态只给「用这个」：没有「运行」/「打开」这类入口", () => {
    renderPage();
    const labels = screen
      .getAllByRole("button")
      .map((button) => button.textContent);
    expect(labels).toEqual(["用这个"]);
  });
});

/**
 * 第二种形态（场景 19 后半）：已经有配置但都还没跑。
 *
 * 这时空页必须把配置本身列出来，而不是说「这个项目里没认出开发服务器」—— 那句话
 * 在有配置时是与事实相反的提示（改坏：把空态的闸门退回只看 candidates，下面第一条
 * 就会出现「没认出」那块）。
 */
describe("预览面板空页的已配置列表", () => {
  const configuredRow = (name: string) =>
    screen
      .getAllByTestId("dev-servers-start-configured-row")
      .find((row) => row.dataset.serverName === name)!;

  it("已有配置但都未运行：列出「名字 · 端口」+ 行尾「运行」，不说「没认出」", async () => {
    const { onStart } = renderPage({
      candidates: [],
      servers: [
        server({
          id: "web",
          name: "web",
          status: "stopped",
          configuredPort: 5173,
        }),
      ],
    });

    expect(configuredRow("web").textContent).toContain("web · 端口 5173");
    // 与事实相反的提示一句都不许出现（场景 19）。
    expect(screen.queryByTestId("dev-servers-start-empty")).toBeNull();
    // 这一形态下「让 AI 识别」挪到标题行，入口仍在（场景 19 末句 / 场景 23）。
    expect(screen.getByTestId("dev-servers-start-ask-ai")).toBeTruthy();

    await userEvent.click(screen.getByTestId("dev-servers-start-run"));
    expect(onStart).toHaveBeenCalledWith("web");
  });

  it("运行中的行给「打开」并按实际端口交回，启动中的「运行」置灰", async () => {
    const { onOpen } = renderPage({
      candidates: [],
      servers: [
        server({
          id: "web",
          name: "web",
          status: "running",
          port: 5174,
          configuredPort: 5173,
        }),
        server({
          id: "api",
          name: "api",
          status: "starting",
          configuredPort: 3000,
        }),
      ],
    });

    // 端口给**实际**那个：避让过还画配置端口，用户点开就会指到别人的服务上（场景 12）。
    expect(configuredRow("web").textContent).toContain("端口 5174");
    await userEvent.click(
      within(configuredRow("web")).getByTestId("dev-servers-start-open"),
    );
    expect(onOpen).toHaveBeenCalledWith(5174);
    expect(
      within(configuredRow("web")).queryByTestId("dev-servers-start-run"),
    ).toBeNull();

    // 正在起的条目再点一次就是第二个进程（场景 6）：按钮在但置灰。
    const run = within(configuredRow("api")).getByTestId(
      "dev-servers-start-run",
    ) as HTMLButtonElement;
    expect(run.disabled).toBe(true);
  });

  it("上次启动失败时把原因留在行上，用户能直接看到为什么", () => {
    renderPage({
      candidates: [],
      servers: [
        server({
          id: "web",
          name: "web",
          status: "failed",
          configuredPort: 5173,
          error: "端口 5173 被占用，且该服务关闭了自动避让（autoPort: false）",
        }),
      ],
    });

    expect(
      screen.getByTestId("dev-servers-start-configured-error").textContent,
    ).toBe("端口 5173 被占用，且该服务关闭了自动避让（autoPort: false）");
  });
});
