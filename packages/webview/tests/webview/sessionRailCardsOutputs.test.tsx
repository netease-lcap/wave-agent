import { describe, expect, it, vi } from "vitest";
import React from "react";
import { fireEvent, render, screen } from "./test-utils";
import { OutputsCard } from "../../src/components/sessionRailCards/OutputsCard";
import { ConnectorsCard } from "../../src/components/sessionRailCards/ConnectorsCard";
import { collectConversationFiles } from "../../src/utils/conversationFiles";
import {
  connectorStatus,
  sessionRailConnectors,
} from "../../src/utils/sessionRailData";
import type { Message, ToolBlock } from "../../src/types";

/**
 * 对话信息栏的「产出」卡与「连接器」卡（spec desktop-session-rail.md「列里首批承载
 * 的卡片」）。两张卡都是纯展示：这里只钉「画出来的字/色对不对」「空数组整卡不渲染」
 * 与「回调给了才可点」三件事，取数不在这一层。连接器卡的行整行是去设置页
 * 「MCP 服务」一节的热区（spec 场景 26），行尾的状态字仍只是文字。
 *
 * 产出卡的行只有一种内容 —— 本会话**写出**过的文件（读过的文件不进这张卡，那条
 * 口径在 `conversationFiles` 的派生里筛，见 conversationFiles.test.ts 与
 * sessionRailDesktop.test.tsx 的装配用例）；行尾是这次会话写它时的 `+N −M`。
 */

/** Windows 路径的反斜杠按码点拼，免得测试源码里出现层层转义。 */
const BS = String.fromCharCode(92);

/** 一条「本会话动过这个文件」的助手消息：产出卡的数据源（产出卡只负责画）。 */
function touched(name: string, filePath: string): Message {
  const block: ToolBlock = {
    type: "tool",
    name,
    stage: "end",
    success: true,
    parameters: JSON.stringify({ file_path: filePath }),
  };
  return {
    id: `m-${name}-${filePath}`,
    role: "assistant",
    blocks: [block],
    timestamp: "2026-11-30T00:00:00.000Z",
  };
}

describe("对话信息栏「产出」卡", () => {
  const ITEMS = [
    { path: "/repo/src/app.ts", lines: { additions: 12, deletions: 3 } },
    // 删 0 行也照画（两个数是一起给的，行与行之间不跳）。
    { path: "/repo/src/util.ts", lines: { additions: 4, deletions: 0 } },
    {
      path: "/repo/pages/index.html",
      lines: { additions: 40, deletions: 12 },
      label: "运营活动原型",
    },
  ];

  it("逐行列出末段文件名：完整路径进 title、名称等宽、行尾给 +N −M", () => {
    render(<OutputsCard items={ITEMS} />);

    // 标题与摘要（摘要给总数，折叠起来也能看到）。
    expect(screen.getByTestId("session-rail-card-outputs")).toBeInTheDocument();
    expect(screen.getByText("产出")).toBeInTheDocument();
    expect(screen.getByText("3 个")).toBeInTheDocument();

    // 行文案只有末段，完整路径放 title。
    const rows = screen.getAllByTestId(/^outputs-row-/);
    expect(rows).toHaveLength(3);
    expect(rows[0].getAttribute("title")).toBe("/repo/src/app.ts");
    expect(rows[0].textContent).toBe("app.ts+12−3");
    expect(screen.queryByText("/repo/src/app.ts")).toBeNull();

    // 文件名等宽（从 CSS 取，路径要能对齐看）。
    const name = rows[0].querySelector(".session-rail-output-name")!;
    expect(getComputedStyle(name).fontFamily).toContain("monospace");

    // 行尾增删数：增绿删红（outputs.css 里与工具块同一组 gitDecoration token）。
    const add = rows[0].querySelector(".session-rail-output-add")!;
    const del = rows[0].querySelector(".session-rail-output-del")!;
    expect(add.textContent).toBe("+12");
    expect(del.textContent).toBe("−3");
    expect(getComputedStyle(add).color).toBe("rgb(115, 201, 145)");
    expect(getComputedStyle(del).color).toBe("rgb(248, 81, 73)");
    // 删 0 行照旧画（少一半也是「不知道」，与缺数不是一回事）。
    expect(rows[1].textContent).toBe("util.ts+4−0");
    // label 落在右侧次要信息位（在增删数之前），行文案仍以文件名为首。
    expect(rows[2].textContent).toBe("index.html运营活动原型+40−12");
  });

  it("行首按扩展名给文件类型图标，认不出的扩展名落通用图标", () => {
    render(
      <OutputsCard
        items={[
          { path: "/repo/src/app.ts" },
          { path: "/repo/pages/index.html" },
          { path: "/repo/notes.unknownext" },
          { path: "/repo/Makefile" },
        ]}
      />,
    );

    const rows = screen.getAllByTestId(/^outputs-row-/);
    // 图标在行内、在文件名之前（行本身可点时，图标也落在可点区域里）。
    expect(rows[0].firstElementChild?.className).toContain(
      "session-rail-output-icon",
    );
    // 断言锚解析出来的图标名（FileTypeIcon 的 data-file-type-icon），与文件树 /
    // 交付清单同一套图标集；认不出的扩展名与没有扩展名的文件落通用文件图标。
    const icons = rows.map((row) => row.querySelector("[data-file-type-icon]"));
    expect(
      icons.map((icon) => icon?.getAttribute("data-file-type-icon")),
    ).toEqual(["typescript", "html", "default", "default"]);
    // 盒 16 与文件树一行同档；纯装饰（文件名本身就是这一行的可访问名）。
    expect(icons[0]!.getAttribute("width")).toBe("16");
    expect(icons[0]!.getAttribute("aria-hidden")).toBe("true");
    // 图标不带文字，行文案与没加图标时逐字相同。
    expect(rows[0].textContent).toBe("app.ts");
  });

  it("没有增删行数时不画（「不知道」不是「0 行」）", () => {
    render(<OutputsCard items={[{ path: "/repo/src/a.ts" }]} />);

    const row = screen.getByTestId("outputs-row-0");
    expect(row.querySelector(".session-rail-output-counts")).toBeNull();
    // 行本身照常显示文件名：写出过、只是不知道改了多少行。
    expect(row.textContent).toBe("a.ts");
  });

  it("拆不出目录段的 label（展示名）整条作为次要信息，不参与路径消歧", () => {
    render(
      <OutputsCard
        items={[
          { path: "/repo/a/index.html", label: "运营活动原型" },
          { path: "/repo/b/index.html", label: "内部工具原型" },
        ]}
      />,
    );

    const secondary = screen
      .getAllByTestId(/^outputs-row-/)
      .map(
        (row) =>
          row.querySelector(".session-rail-row-secondary")?.textContent ?? null,
      );
    // label 的公开语义只是「行右端的次要信息」，调用方有权传一条展示名：拆不出
    // 目录段不等于「没有次要信息」。
    expect(secondary).toEqual(["运营活动原型", "内部工具原型"]);
  });

  it("父目录末段也撞车时继续往上带一级，两行的次要信息仍不同", () => {
    // 真数据的形状：conversationFiles 在同名文件组里把 name 换成相对路径，于是
    // 这两行的 label 分别是 packages/{webview,desktop}/src/utils/index.ts —— 只取
    // 父目录末段（utils）或固定取末两段（src/utils）都一模一样，消歧必须继续往
    // 上带。
    const files = collectConversationFiles(
      [
        touched("Write", "packages/webview/src/utils/index.ts"),
        touched("Read", "packages/desktop/src/utils/index.ts"),
      ],
      "/repo",
    );
    expect(files.map((file) => file.name)).toEqual([
      "packages/desktop/src/utils/index.ts",
      "packages/webview/src/utils/index.ts",
    ]);

    render(
      <OutputsCard
        items={files.map((file) => ({ path: file.path, label: file.name }))}
      />,
    );

    const secondary = screen
      .getAllByTestId(/^outputs-row-/)
      .map(
        (row) =>
          row.querySelector(".session-rail-row-secondary")?.textContent ?? null,
      );
    expect(secondary).toEqual(["desktop/src/utils", "webview/src/utils"]);
  });

  it("Windows 反斜杠路径也取末段", () => {
    render(
      <OutputsCard
        items={[{ path: ["C:", "repo", "src", "a.ts"].join(BS) }]}
      />,
    );

    const row = screen.getByTestId("outputs-row-0");
    expect(row.querySelector(".session-rail-output-name")?.textContent).toBe(
      "a.ts",
    );
  });

  it("items 为空时返回 null（不发空壳）", () => {
    const { container } = render(<OutputsCard items={[]} />);

    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("session-rail-card-outputs")).toBeNull();
  });

  it("超过 maxRows（默认 5）的折成「还有 N 个」", () => {
    const six = Array.from({ length: 6 }, (_, i) => ({
      path: `/repo/f${i}.ts`,
    }));
    render(<OutputsCard items={six} />);

    expect(screen.getAllByTestId(/^outputs-row-/)).toHaveLength(5);
    expect(screen.getByText("还有 1 个")).toBeInTheDocument();
  });

  it("「还有 N 个」是按钮：点一次全展开，再点「收起」收回", () => {
    // 折起来的行不该是死信息 —— 折进「还有 N 个」的那几条在列里没有别的入口，
    // 这一行不可点就等于看不到（对标 CC rail 的 Show more / Show less）。
    const six = Array.from({ length: 6 }, (_, i) => ({
      path: `/repo/f${i}.ts`,
    }));
    render(<OutputsCard items={six} />);

    const more = screen.getByTestId("outputs-more");
    expect(more.tagName).toBe("BUTTON");
    expect(more).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(more);
    expect(screen.getAllByTestId(/^outputs-row-/)).toHaveLength(6);
    expect(more).toHaveTextContent("收起");
    expect(more).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(more);
    expect(screen.getAllByTestId(/^outputs-row-/)).toHaveLength(5);
    expect(more).toHaveTextContent("还有 1 个");
    expect(more).toHaveAttribute("aria-expanded", "false");
  });

  it("折起来的项没了就自动收回，再涨回上限以上仍是收起态", () => {
    // 对齐 CC rail 折叠列表的重置口径（`u > 0 && !p && d(0)`）：不收回的话，卡会
    // 一直保持展开，下次文件数涨过 5 就直接顶满整列。
    const six = Array.from({ length: 6 }, (_, i) => ({
      path: `/repo/f${i}.ts`,
    }));
    const three = six.slice(0, 3);
    const { rerender } = render(<OutputsCard items={six} />);

    fireEvent.click(screen.getByTestId("outputs-more"));
    expect(screen.getAllByTestId(/^outputs-row-/)).toHaveLength(6);

    // 列表缩到放得下：折叠行消失，展开态跟着归零。
    rerender(<OutputsCard items={three} />);
    expect(screen.queryByTestId("outputs-more")).toBeNull();

    // 再涨回去：回到默认的 5 行 + 「还有 N 个」，不会直接全展开。
    rerender(<OutputsCard items={six} />);
    expect(screen.getAllByTestId(/^outputs-row-/)).toHaveLength(5);
    expect(screen.getByTestId("outputs-more")).toHaveTextContent("还有 1 个");
  });

  it("展开态下文件又多了几个：保持展开，只有折项归零才收回", () => {
    // CC 的重置只看「还有没有折项」（`!p`），列表涨长不算：用户点开的是「全部」，
    // agent 再写几个文件也不该把它收回去。
    const six = Array.from({ length: 6 }, (_, i) => ({
      path: `/repo/f${i}.ts`,
    }));
    const eight = Array.from({ length: 8 }, (_, i) => ({
      path: `/repo/f${i}.ts`,
    }));
    const { rerender } = render(<OutputsCard items={six} />);

    fireEvent.click(screen.getByTestId("outputs-more"));
    rerender(<OutputsCard items={eight} />);

    expect(screen.getAllByTestId(/^outputs-row-/)).toHaveLength(8);
    expect(screen.getByTestId("outputs-more")).toHaveTextContent("收起");
  });

  it("maxRows 由调用方给时按它折，且刚好放得下时不显示「还有」", () => {
    const three = Array.from({ length: 3 }, (_, i) => ({
      path: `/repo/f${i}.ts`,
    }));
    const { unmount } = render(<OutputsCard items={three} maxRows={2} />);

    expect(screen.getAllByTestId(/^outputs-row-/)).toHaveLength(2);
    expect(screen.getByText("还有 1 个")).toBeInTheDocument();
    unmount();

    render(<OutputsCard items={three} maxRows={3} />);
    expect(screen.getAllByTestId(/^outputs-row-/)).toHaveLength(3);
    expect(screen.queryByTestId("outputs-more")).toBeNull();
  });

  it("只有给了 onOpen 的行才可点，点回原始 path", () => {
    const onOpen = vi.fn();
    render(<OutputsCard items={ITEMS} onOpen={onOpen} />);

    const rows = screen.getAllByTestId(/^outputs-row-/);
    expect(rows[0].tagName).toBe("BUTTON");
    fireEvent.click(rows[2]);
    expect(onOpen).toHaveBeenCalledWith("/repo/pages/index.html");
  });

  it("没给 onOpen 时行是纯展示（不是按钮）", () => {
    render(<OutputsCard items={ITEMS} />);

    const rows = screen.getAllByTestId(/^outputs-row-/);
    expect(rows[0].tagName).toBe("DIV");
    expect(rows[0].className).toContain("session-rail-row--static");
  });
});

describe("MCP 状态 → 连接器卡状态档", () => {
  const status = (over: Record<string, unknown>) =>
    connectorStatus({
      name: "plane",
      config: { type: "http", url: "https://mcp.plane.so/http/mcp" },
      scope: "user",
      status: "error",
      ...over,
    } as Parameters<typeof connectorStatus>[0]);

  it("授权相关的两种状态落到「待授权」，不是「失败」", () => {
    // 「需要授权」是用户点一下就能好，「本机开不出回调端口」是这台机器的问题：
    // 两条都不是「服务器坏了」，画成红叉会把用户送去查服务器（spec 场景 18/26）。
    expect(status({ auth: { state: "required" } })).toBe("auth");
    expect(status({ auth: { state: "unavailable" } })).toBe("auth");
  });

  it("其余状态档照旧", () => {
    expect(status({ status: "connected" })).toBe("connected");
    expect(status({ status: "reconnecting" })).toBe("connecting");
    expect(status({ status: "error" })).toBe("failed");
    // 授权*失败*（被拒 / 换不到 token）仍是失败：它需要用户回去看服务器说什么。
    expect(status({ status: "error", auth: { state: "failed" } })).toBe(
      "failed",
    );
    expect(status({ status: "disabled" })).toBe("disabled");
  });
});

describe("对话信息栏「连接器」卡", () => {
  const SERVERS = [
    { name: "context7", status: "connected" as const, toolCount: 4 },
    { name: "filesystem", status: "connected" as const, toolCount: 11 },
    { name: "gitlab", status: "failed" as const },
  ];

  it("逐行「名称 + 状态字」，摘要给「已连 N/M」", () => {
    render(<ConnectorsCard servers={SERVERS} />);

    expect(
      screen.getByTestId("session-rail-card-connectors"),
    ).toBeInTheDocument();
    expect(screen.getByText("连接器")).toBeInTheDocument();
    expect(screen.getByText("已连 2/3")).toBeInTheDocument();

    const rows = screen.getAllByTestId(/^connectors-row-/);
    expect(rows.map((r) => r.textContent)).toEqual([
      "context7已连接",
      "filesystem已连接",
      "gitlab失败",
    ]);
  });

  it("失败行状态字用 errorForeground，其余行不是这个色", () => {
    render(<ConnectorsCard servers={SERVERS} />);

    const failed = screen.getByTestId("connectors-status-2");
    const connected = screen.getByTestId("connectors-status-0");
    expect(failed.dataset.status).toBe("failed");
    // 颜色来自 connectors.css：var(--vscode-errorForeground, #f14c4c)。
    expect(getComputedStyle(failed).color).toBe("rgb(241, 76, 76)");
    expect(getComputedStyle(connected).color).not.toBe("rgb(241, 76, 76)");
  });

  it("「待授权」不是失败：状态字与颜色都不同", () => {
    // 状态机里「需要授权」是 error，但对用户不是故障——服务器好好的，差在浏览器
    // 里点一下（spec ecosystem/mcp.md 场景 26）。
    render(
      <ConnectorsCard
        servers={[
          { name: "plane", status: "auth" },
          { name: "gitlab", status: "failed" },
        ]}
      />,
    );

    expect(screen.getByTestId("connectors-status-0").textContent).toBe(
      "待授权",
    );
    expect(screen.getByTestId("connectors-status-1").textContent).toBe("失败");
    // 待授权用提示黄（--vscode-charts-yellow，#e6a23c），失败才是 errorForeground。
    const waiting = getComputedStyle(screen.getByTestId("connectors-status-0"));
    expect(waiting.color).toBe("rgb(230, 162, 60)");
    expect(waiting.color).not.toBe("rgb(241, 76, 76)");
  });

  it("「连接中」「已停用」各有自己的状态字", () => {
    render(
      <ConnectorsCard
        servers={[
          { name: "sentry", status: "connecting" },
          { name: "old-jira", status: "disabled" },
        ]}
      />,
    );

    expect(screen.getByText("已连 0/2")).toBeInTheDocument();
    expect(screen.getByTestId("connectors-status-0").textContent).toBe(
      "连接中",
    );
    expect(screen.getByTestId("connectors-status-1").textContent).toBe(
      "已停用",
    );
  });

  it("servers 为空时返回 null（不发空壳）", () => {
    const { container } = render(<ConnectorsCard servers={[]} />);

    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("session-rail-card-connectors")).toBeNull();
  });

  it("超过 3 个折成「还有 N 个」，点它展开、再点收起", () => {
    // 参考 Claude Code 桌面端：连接器卡 limit: 3。
    const many = Array.from({ length: 5 }, (_, i) => ({
      name: `server-${i}`,
      status: "connected" as const,
    }));
    render(<ConnectorsCard servers={many} />);

    expect(screen.getAllByTestId(/^connectors-row-/)).toHaveLength(3);
    expect(screen.queryByTestId("connectors-row-3")).toBeNull();

    const more = screen.getByTestId("connectors-more");
    expect(more.tagName).toBe("BUTTON");
    expect(more).toHaveTextContent("还有 2 个");
    expect(more).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(more);
    expect(screen.getAllByTestId(/^connectors-row-/)).toHaveLength(5);
    expect(screen.getByTestId("connectors-row-4")).toBeTruthy();
    expect(more).toHaveAttribute("aria-expanded", "true");
    expect(more).toHaveTextContent("收起");

    fireEvent.click(more);
    expect(screen.getAllByTestId(/^connectors-row-/)).toHaveLength(3);
    expect(more).toHaveAttribute("aria-expanded", "false");
  });

  it("点行打开设置页的 MCP 一节；不给回调时行是只读的", () => {
    const onOpenMcpSettings = vi.fn();
    // 被点的那一行原样交出去：设置页靠它的 `scope` 选中来源 Tab（spec
    // ecosystem/mcp.md 场景 36），不带上就一路落在「用户级 MCP」。
    const connector = {
      name: "plane",
      status: "auth" as const,
      scope: "user" as const,
    };
    const { unmount } = render(
      <ConnectorsCard
        servers={[connector]}
        onOpenMcpSettings={onOpenMcpSettings}
      />,
    );

    const row = screen.getByTestId("connectors-row-0");
    expect(row).toHaveAttribute("role", "button");
    expect(row).toHaveAttribute("tabindex", "0");
    // 无障碍名带上名字与状态：读屏用户不看那枚行尾的状态字也知道这台怎么了。
    expect(row).toHaveAttribute("aria-label", "plane 待授权");

    fireEvent.click(row);
    expect(onOpenMcpSettings).toHaveBeenCalledTimes(1);
    expect(onOpenMcpSettings).toHaveBeenCalledWith(connector);
    unmount();

    // 宿主没给入口时退回只读：不留一颗「点下去没有任何变化」的行。
    render(<ConnectorsCard servers={[{ name: "plane", status: "auth" }]} />);
    const staticRow = screen.getByTestId("connectors-row-0");
    expect(staticRow).not.toHaveAttribute("role");
    expect(staticRow).not.toHaveAttribute("tabindex");
    fireEvent.click(staticRow);
    expect(onOpenMcpSettings).toHaveBeenCalledTimes(1);
  });

  it("回车与空格等价于点击，空格不再滚动整列", () => {
    const onOpenMcpSettings = vi.fn();
    render(
      <ConnectorsCard
        servers={[{ name: "gitlab", status: "failed" }]}
        onOpenMcpSettings={onOpenMcpSettings}
      />,
    );

    const row = screen.getByTestId("connectors-row-0");
    // fireEvent 返回 false = 这次按键被 preventDefault 掉了。
    expect(fireEvent.keyDown(row, { key: " " })).toBe(false);
    expect(onOpenMcpSettings).toHaveBeenCalledTimes(1);
    expect(fireEvent.keyDown(row, { key: "Enter" })).toBe(false);
    expect(onOpenMcpSettings).toHaveBeenCalledTimes(2);
  });

  it("五种状态都可点：已连接 / 已停用 也是同一个落点", () => {
    const onOpenMcpSettings = vi.fn();
    render(
      <ConnectorsCard
        servers={[
          { name: "context7", status: "connected" },
          { name: "sentry", status: "connecting" },
          { name: "plane", status: "auth" },
          { name: "gitlab", status: "failed" },
          { name: "old-jira", status: "disabled" },
        ]}
        onOpenMcpSettings={onOpenMcpSettings}
        maxRows={5}
      />,
    );

    for (let i = 0; i < 5; i += 1) {
      fireEvent.click(screen.getByTestId(`connectors-row-${i}`));
    }
    expect(onOpenMcpSettings).toHaveBeenCalledTimes(5);
  });

  it("正好 3 个时不出现折叠行", () => {
    render(<ConnectorsCard servers={SERVERS} />);
    expect(screen.queryByTestId("connectors-more")).toBeNull();
  });
});

describe("连接器行的来源档", () => {
  it("getMcpServers 的 scope 原样透传到行（设置页据此选 Tab）", () => {
    const rows = sessionRailConnectors([
      {
        name: "plugin-tools",
        config: { command: "echo" },
        scope: "plugin",
        status: "connected",
        toolCount: 1,
      },
      {
        name: "no-scope",
        config: { command: "echo" },
        status: "disconnected",
      },
    ]);

    expect(rows).toEqual([
      {
        name: "plugin-tools",
        status: "connected",
        scope: "plugin",
        toolCount: 1,
      },
      // 缺失就不带这个字段：回退到「项目级」是设置页的口径，卡里不自造一个。
      { name: "no-scope", status: "disabled" },
    ]);
  });
});
