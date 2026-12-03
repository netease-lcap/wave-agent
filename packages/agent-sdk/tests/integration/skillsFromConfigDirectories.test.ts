/**
 * `permissions.additionalDirectories` 里的技能，端到端跑真磁盘。
 *
 * spec ecosystem/agent-skills「按来源限定本次会话加载哪些技能」与
 * core/tool-permission-system「附加目录」：配置键声明的目录与工作目录一样是**项目级
 * 技能来源** —— 那里的 `.wave/skills` / `.claude/skills` / `.agents/skills` 要作为
 * 项目技能加载。这条接线曾经只由一条启动旗标喂（旗标已删），现在只能由配置键
 * 喂：LiveConfigManager 每次 reloadConfiguration 都会把技能重扫一遍。
 *
 * 第二条用例盯的是那次重扫**读哪份配置**：reload 回调必须用它收到的、刚加载的
 * 那份，而不是回读 `configurationService.getCurrentConfiguration()` —— turn 进行中
 * 后者返回的是 turn 起点的快照，回读会把「agent 正跑着、用户顺手改了
 * settings.json」这次改动当成没变，而 reload 只在文件变化时触发一次，那个技能
 * 就永远不加载（要重启才出现；2026-12-03 真机复现）。
 *
 * 这里不 mock fs：要证的正是「真读那个 settings.json、真扫那个目录、真等
 * chokidar 事件」。turn 边界直接用 LiveConfigManager 的 onTurnStart / onTurnEnd
 * （AIManager 起落一轮时调的就是这两个），这样不必为了「有 turn 在跑」去编一份
 * 模型响应。
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { Agent } from "../../src/agent.js";
import type { LiveConfigManager } from "../../src/managers/liveConfigManager.js";
import type { Container } from "../../src/utils/container.js";
import { longFormTempDir } from "../helpers/tempDir.js";

const skillMd = (name: string) => `---
name: ${name}
description: Skill that ships under a permissions.additionalDirectories entry
---

# ${name}
`;

/**
 * 真 watcher 的回调链是 chokidar 事件 → 50ms 延迟 → reloadConfiguration → 技能
 * 重扫，窗口按「CI 上磁盘事件慢」放宽，不是拿来当断言的量级。
 */
const RELOAD_TIMEOUT_MS = 10_000;

describe("permissions.additionalDirectories 里的技能（真磁盘）", () => {
  let root: string | undefined;
  let agent: Agent | undefined;

  afterEach(async () => {
    await agent?.destroy();
    agent = undefined;
    if (root) {
      await fs.rm(root, { recursive: true, force: true });
    }
    root = undefined;
  });

  const writeSkill = async (extra: string, name: string): Promise<void> => {
    const skillDir = path.join(extra, ".wave", "skills", name);
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(path.join(skillDir, "SKILL.md"), skillMd(name), "utf8");
  };

  it("配置键点到的目录，它的 .wave/skills 当场就是项目级技能", async () => {
    root = await fs.mkdtemp(path.join(longFormTempDir(), "wave-config-skill-"));
    const workdir = path.join(root, "project");
    const extra = path.join(root, "extra");

    await fs.mkdir(path.join(workdir, ".wave"), { recursive: true });
    await writeSkill(extra, "config-extra");
    await fs.writeFile(
      path.join(workdir, ".wave", "settings.json"),
      JSON.stringify({ permissions: { additionalDirectories: [extra] } }),
      "utf8",
    );

    agent = await Agent.create({
      apiKey: "test-key",
      workdir,
      // 只看项目级来源：这条用例要证的是「配置目录算项目级」，用户级目录与本条无关。
      skillsSources: ["project"],
    });

    const skill = agent
      .getSkillMetadata()
      .find((candidate) => candidate.name === "config-extra");
    expect(skill).toBeDefined();
    expect(skill?.type).toBe("project");
  });

  it("turn 进行中改配置键，新目录的技能在 turn 结束后就在列表里", async () => {
    root = await fs.mkdtemp(
      path.join(longFormTempDir(), "wave-config-skill-turn-"),
    );
    const workdir = path.join(root, "project");
    const early = path.join(root, "early");
    const late = path.join(root, "late");
    const settingsPath = path.join(workdir, ".wave", "settings.json");

    await fs.mkdir(path.join(workdir, ".wave"), { recursive: true });
    await writeSkill(early, "config-early");
    await writeSkill(late, "config-late");
    const writeSettings = (directories: string[]) =>
      fs.writeFile(
        settingsPath,
        JSON.stringify({ permissions: { additionalDirectories: directories } }),
        "utf8",
      );
    await writeSettings([early]);

    agent = await Agent.create({
      apiKey: "test-key",
      workdir,
      skillsSources: ["project"],
    });

    const skillNames = () =>
      (agent?.getSkillMetadata() ?? []).map((skill) => skill.name);
    expect(skillNames()).toContain("config-early");
    expect(skillNames()).not.toContain("config-late");

    const container = (agent as unknown as { container: Container }).container;
    const liveConfigManager =
      container.get<LiveConfigManager>("LiveConfigManager");
    if (!liveConfigManager) {
      throw new Error("LiveConfigManager 没注册进容器，这条用例的前提不成立");
    }

    // 起一轮：这之后 getCurrentConfiguration() 返回本轮起点的快照。
    liveConfigManager.onTurnStart();
    try {
      await writeSettings([early, late]);
      // 前提守卫：热重载确实跑起来了（权限那份是 live 的，跟着文件立刻变）。
      // 这一步不绿说明不是「回读快照」的问题，别把下一条断言的红算到它头上。
      await vi.waitFor(
        () => expect(agent?.getAdditionalDirectories()).toContain(late),
        { timeout: RELOAD_TIMEOUT_MS },
      );
      // 断言：这次重扫不能读本轮快照里的旧列表。turn 整段开着等 —— 旧实现里
      // 它拿到的是 [early]、与现列表相同、当场空操作，之后没有任何东西再触发
      // 重扫，所以这里一直等到超时（2026-12-03 真机与进程内都复现过）。
      await vi.waitFor(() => expect(skillNames()).toContain("config-late"), {
        timeout: RELOAD_TIMEOUT_MS,
      });
    } finally {
      liveConfigManager.onTurnEnd();
    }

    // turn 结束后仍然是列表成员。
    expect(skillNames()).toContain("config-late");
  }, 30_000);
});
