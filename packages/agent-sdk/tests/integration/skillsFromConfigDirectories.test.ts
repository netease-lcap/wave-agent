/**
 * `permissions.additionalDirectories` 里的技能，端到端跑真磁盘。
 *
 * spec ecosystem/agent-skills「按来源限定本次会话加载哪些技能」与
 * core/tool-permission-system「附加目录」：配置键声明的目录与工作目录一样是**项目级
 * 技能来源** —— 那里的 `.wave/skills` / `.claude/skills` / `.agents/skills` 要作为
 * 项目技能加载。这条接线曾经只由一条启动旗标喂（旗标已删），现在只能由配置键
 * 喂（`containerSetup` 构造时读一次、每次配置热重载再同步一次）。
 *
 * 这里不 mock fs：要证的正是「真读那个 settings.json、真扫那个目录」。
 */

import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { Agent } from "../../src/agent.js";
import { longFormTempDir } from "../helpers/tempDir.js";

const SKILL_MD = `---
name: config-extra
description: Skill that ships under a permissions.additionalDirectories entry
---

# config-extra
`;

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

  it("配置键点到的目录，它的 .wave/skills 当场就是项目级技能", async () => {
    root = await fs.mkdtemp(path.join(longFormTempDir(), "wave-config-skill-"));
    const workdir = path.join(root, "project");
    const extra = path.join(root, "extra");
    const skillDir = path.join(extra, ".wave", "skills", "config-extra");

    await fs.mkdir(path.join(workdir, ".wave"), { recursive: true });
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(path.join(skillDir, "SKILL.md"), SKILL_MD, "utf8");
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
});
