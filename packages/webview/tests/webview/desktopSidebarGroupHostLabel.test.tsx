/**
 * 分组头里的主机标识（spec `docs/specs/desktop/desktop-wsl.md` 场景 16/17：
 * 分组标签必须能区分主机类型，形如「Ubuntu (WSL)」）。
 *
 * 形态对齐 CC 桌面端的组头（`codechat · matrix [>_] ˅`）：主机名是跟在目录名
 * 后面的普通次级文字（前缀「· 」），紧随一颗终端图标，折叠箭头排在最后 ——
 * 不再是钉在行右缘的蓝色胶囊（行尾多出「新建对话」按钮后，胶囊与加号贴成
 * 一串，这是本轮用户反馈的起点）。
 *
 * 截断方式也对齐 CC：**不画省略号**，文字放不下时由外层 `.desktop-session-group-label`
 * 用 mask-image 在末 24px 渐变淡出（卷 A `shared-18-B81GVIH5.js` 的
 * `dframe-fade-label` / `pE`）。淡出只挂在实际溢出的那一段上（`[data-overflowing]`），
 * 否则刚好放得下的尾巴也会被弄虚 —— 所以本套件同时钉「溢出的段有面具」与
 * 「放得下的段没有面具」。
 *
 * `scrollWidth` / `clientWidth` 只有真布局才有值，所以本套件跑在真 Chromium 里。
 */

import { describe, it, expect, afterEach } from "vitest";
import { page } from "vitest/browser";
import { sendCommand } from "./test-utils";
import {
  renderDesktopApp,
  resetHostTier,
  resetPanelState,
} from "./desktopHarness";

const DIR = "/home/liuyiqi02/github/wave-agent";
const WSL_LABEL = "Ubuntu-24.04 (WSL)";

const treeSession = (sessionId: string, title: string) => ({
  sessionId,
  title,
  lastActiveAt: Date.now(),
  hasWorktree: false,
  running: false,
  waitingConfirmation: false,
});

const initialState = {
  messages: [],
  isStreaming: false,
  sessions: [],
  isAuthenticated: true,
  permissionMode: "default",
};

/** 屏上的分组头（DOM 顺序 = 视觉顺序）。 */
const groupHeaders = () =>
  Array.from(
    document.querySelectorAll<HTMLElement>(".desktop-session-group-header"),
  );

afterEach(() => {
  resetHostTier();
  resetPanelState();
});

describe("Sidebar group header host label", () => {
  it("renders the host as text right after the name, then a terminal icon, then the chevron", async () => {
    await page.viewport(1180, 760);

    renderDesktopApp();
    sendCommand("desktopWorkdirState", {
      workdir: DIR,
      recentWorkdirs: [DIR],
    });
    sendCommand("desktopSessionTree", {
      groups: [
        {
          host: "wsl:Ubuntu-24.04",
          // spec 场景 16/17：分组标签显示「Ubuntu (WSL)」而不是内部主机标识。
          hostLabel: WSL_LABEL,
          workdir: DIR,
          sessions: [
            treeSession("s1", "clone lewis617 的 claude-code 仓库"),
            // 刻意超长：侧栏 260 宽下一定放不下，用来验「淡出而不是省略号」。
            treeSession(
              "s6",
              "把侧栏会话标题的超长文案也换成淡出效果而不是省略号验证用例",
            ),
          ],
        },
        {
          host: "ssh:matrix",
          hostLabel: "matrix",
          workdir: "/srv/app",
          sessions: [treeSession("s3", "Casual greeting")],
        },
        {
          host: "local",
          workdir: "/home/liuyiqi02/github/wave-agent-docs",
          sessions: [treeSession("s2", "本地分组")],
        },
      ],
    });
    sendCommand("setInitialState", initialState);

    await expect.poll(() => groupHeaders().length).toBe(3);
    const remote = groupHeaders()[0];

    // 1. DOM 顺序 = 文件夹图标 → 「目录名 · 主机名」这一段 → 终端图标 → chevron：
    //    前两者同属一段文字（一起收缩、一起淡出）；终端图标与箭头是图形，不参与
    //    淡出，所以留在这段之外。
    expect(
      Array.from(remote.children).map((el) => el.getAttribute("class")),
    ).toEqual([
      "desktop-session-group-label",
      "desktop-session-group-host-icon",
      "desktop-session-group-chevron",
    ]);
    const label = remote.querySelector<HTMLElement>(
      ".desktop-session-group-label",
    )!;
    expect(
      Array.from(label.children).map((el) => el.getAttribute("class")),
    ).toEqual(["desktop-session-group-name", "desktop-session-group-host"]);

    // 2. 主机名是「· 标签」这段普通文字，全文在 title 上。
    const host = remote.querySelector<HTMLElement>(
      ".desktop-session-group-host",
    )!;
    expect((host.textContent ?? "").trim()).toBe("· " + WSL_LABEL);
    expect(host.getAttribute("title")).toBe(WSL_LABEL);

    // 3. 终端图标用 PanelKindIcon 的 terminal 那颗（svg + aria-hidden，纯装饰）。
    const icon = remote.querySelector(".desktop-session-group-host-icon");
    expect(icon?.tagName.toLowerCase()).toBe("svg");
    expect(icon?.getAttribute("aria-hidden")).not.toBeNull();

    // 4. 「跟着名字走」：主机名紧贴目录名右侧，而不是被推到组头右缘。
    const name = remote.querySelector<HTMLElement>(
      ".desktop-session-group-name",
    )!;
    const nameRect = name.getBoundingClientRect();
    const hostRect = host.getBoundingClientRect();
    expect(hostRect.left - nameRect.right).toBeLessThan(20);

    // 5. 组头没有类别图标（CC 的组头只有一段文字 + hover 才出的 caret），
    //    字号/字重走 CC 的 --df-group-font（comfortable = 13px）+ 400，比同级
    //    会话标题（14px）低一档。
    expect(remote.querySelector(".desktop-session-group-folder")).toBeNull();
    const titlebar = remote.parentElement as HTMLElement;
    expect(getComputedStyle(titlebar).fontSize).toBe("13px");
    expect(getComputedStyle(titlebar).fontWeight).toBe("400");

    // 5b. 会话行不缩进：标题与组头文字的墨迹落在同一条竖线（CC 的
    //     --df-row-indent 是 0，组头与会话行左缘齐平）。
    const title = remote.parentElement?.nextElementSibling?.querySelector(
      ".desktop-session-title",
    ) as HTMLElement;
    expect(
      Math.abs(title.getBoundingClientRect().left - nameRect.left),
    ).toBeLessThan(1);

    // 5c. 会话标题同一套截断：放不下就淡出（CC 里过长的会话标题也不是省略号）。
    const titles = Array.from(
      document.querySelectorAll<HTMLElement>(".desktop-session-title"),
    );
    const longTitle = titles.find((el) =>
      (el.textContent ?? "").includes("超长文案"),
    )!;
    await expect
      .poll(() => longTitle.hasAttribute("data-overflowing"))
      .toBe(true);
    expect(getComputedStyle(longTitle).maskImage).toContain("linear-gradient");
    expect(getComputedStyle(longTitle).textOverflow).not.toBe("ellipsis");

    // 放得下的短标题不挂面具（同组头口径：常开会把尾巴弄虚）。
    const shortTitle = titles.find(
      (el) => (el.textContent ?? "").trim() === "本地分组",
    )!;
    expect(shortTitle.hasAttribute("data-overflowing")).toBe(false);
    expect(getComputedStyle(shortTitle).maskImage).toBe("none");

    // 5. 挤掉的是主机名、不是目录名（用户 2026-11-05 反馈「WSL 标签把项目名
    //    称挤没了」）：名字完整、主机名的盒子缩到装不下它的文字。
    expect((name.textContent ?? "").trim()).toBe("wave-agent");
    expect(name.scrollWidth).toBeLessThanOrEqual(name.clientWidth);
    expect(host.scrollWidth).toBeGreaterThan(host.clientWidth);

    // 6. 截断靠 mask 淡出，不靠省略号：两段文字自己都不画「…」。
    for (const el of [name, host]) {
      const cs = getComputedStyle(el);
      expect(cs.textOverflow).not.toBe("ellipsis");
      expect(cs.overflowX).not.toBe("hidden");
    }

    // 7. 溢出这一段挂面具（末尾 24px 渐隐），且是 GroupFadeLabel 量出来才挂的。
    await expect.poll(() => label.hasAttribute("data-overflowing")).toBe(true);
    expect(getComputedStyle(label).maskImage).toContain("linear-gradient");

    // 8. 放得下的那么一段不挂面具（常开会把刚好放得下的尾巴也弄虚）。
    const shortLabel = groupHeaders()[1].querySelector<HTMLElement>(
      ".desktop-session-group-label",
    )!;
    // 分隔点两侧各一个空格（对齐 CC 的 "SSH · {host}"）：前导那个是 NBSP ——
    // flex item 行首的普通空格会被折叠掉，只剩右侧一半间距（2026-12-15 定案，
    // 原先两段之间靠 flex gap 8px，左右实测 8.00 / 3.89 不对称）。
    expect((shortLabel.textContent ?? "").trim()).toBe("app\u00a0· matrix");
    expect(shortLabel.hasAttribute("data-overflowing")).toBe(false);
    expect(getComputedStyle(shortLabel).maskImage).toBe("none");

    // 9. 本地分组不带主机标识（也没有那颗终端图标）。
    const local = groupHeaders()[2];
    expect(local.querySelectorAll(".desktop-session-group-host").length).toBe(
      0,
    );
    expect(
      local.querySelectorAll(".desktop-session-group-host-icon").length,
    ).toBe(0);
  });
});
