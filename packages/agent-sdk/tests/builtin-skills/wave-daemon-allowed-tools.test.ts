import path from "node:path";
import { describe, it, expect, vi } from "vitest";
import { PermissionManager } from "../../src/managers/permissionManager.js";
import { Container } from "../../src/utils/container.js";
import {
  buildWaveDaemonPrompt,
  waveDaemonSkill,
} from "../../src/builtin/skills/wave-daemon.js";
import type { ConfigurationService } from "../../src/services/configurationService.js";
import type { PermissionCallback } from "../../src/types/permissions.js";
import { BASH_TOOL_NAME } from "../../src/constants/tools.js";
import type { SkillPromptContext } from "../../src/builtin/skillHooks.js";

vi.mock("../../src/utils/globalLogger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const WORKDIR = path.resolve("/fake/project");
const RUNTIME = path.resolve("/fake/wave/runtime/node");
// 随包分发的入口（桌面端 / IDE 插件把 CLI 拷到 ~/.wave/cli/<端>/）
const ENTRY = path.resolve("/fake/home/.wave/cli/desktop/bin/wave-code.js");
// dev 主机经 `WAVE_CLI_PATH` 直接跑工作区构建
const BUNDLE = path.resolve("/fake/repo/packages/code/dist/bundle/wave.mjs");

/** 技能自己声明的规则，就是这份 SKILL.md 里那一行——断言的正是它真的能放行。 */
function skillRules(): string[] {
  const body = waveDaemonSkill["skills/wave-daemon/SKILL.md"];
  const line = body.split("\n").find((l) => l.startsWith("allowed-tools:"));
  if (!line) throw new Error("allowed-tools line missing");
  return line
    .replace("allowed-tools:", "")
    .split(",")
    .map((rule) => rule.trim())
    .filter(Boolean);
}

function check(command: string) {
  const container = new Container();
  container.register("CurrentWorkdir", WORKDIR);
  container.register("ConfigurationService", {
    getCurrentConfiguration: () => ({ sandbox: {} }),
  } as unknown as ConfigurationService);
  const manager = new PermissionManager(container, {
    allowedRules: skillRules(),
  });
  const ask = vi.fn().mockResolvedValue({ behavior: "allow" });
  const decision = manager.checkPermission(
    manager.createContext(
      BASH_TOOL_NAME,
      "default",
      ask as unknown as PermissionCallback,
      { command, workdir: WORKDIR },
    ),
  );
  return { decision, ask };
}

/**
 * 技能注入给模型的是**带引号的绝对路径前缀**（路径里可能有空格），allowed-tools
 * 写的是 glob。两者能不能对上只有权限层答得了，所以把段落里那条命令原样取出来，
 * 不第二次手写命令串（手写只会测到测试自己的拼法）。
 */
function commandsInSection(cli: SkillPromptContext["cli"]): string[] {
  const text = buildWaveDaemonPrompt({
    toolNames: [],
    availableSkills: [],
    gitRemoteUrl: null,
    cli,
  });
  return [...text.matchAll(/```\n(.+)\n```/g)].map((match) => match[1]);
}

describe("/wave-daemon allowed tools", () => {
  it.each([
    [
      "the shipped shim entry",
      { entry: ENTRY, runtime: RUNTIME, electron: false },
    ],
    [
      "the dev bundle entry",
      { entry: BUNDLE, runtime: RUNTIME, electron: false },
    ],
    ["an Electron runtime", { entry: ENTRY, runtime: RUNTIME, electron: true }],
  ])(
    "pre-authorizes the prefix the section hands out: %s",
    async (_label, cli) => {
      const [command] = commandsInSection(cli);
      expect(command).toContain("daemon list");

      // 引号由叶子级「去掉一层引号再比一次」吃掉，前导 `ELECTRON_RUN_AS_NODE=1`
      // 由 stripEnvVars 剥掉；少了任一条这里就会弹出确认
      const { decision, ask } = check(command);
      await expect(decision).resolves.toMatchObject({ behavior: "allow" });
      expect(ask, command).not.toHaveBeenCalled();
    },
  );

  it("pre-authorizes the Windows spelling in a bash-kind shell", async () => {
    // 反斜杠那两条 pattern 只在「Windows 上由 bash 类 shell 驱动」时有机会命中。
    // PowerShell 会话里工具名是 `PowerShell`，`Bash(…)` 规则一条都不匹配——那是
    // 权限层的现状（见 spec daemon-command 场景 6），这里只钉「反斜杠 pattern ↔
    // 反斜杠命令串」这一对。
    const command =
      '"C:\\wave\\node.exe" "C:\\Users\\me\\.wave\\cli\\desktop\\bin\\wave-code.js" daemon list';
    const { decision, ask } = check(command);
    await expect(decision).resolves.toMatchObject({ behavior: "allow" });
    expect(ask).not.toHaveBeenCalled();
  });

  it("still asks when the command is not this session's own CLI", async () => {
    // 反例里不能出现被钉住的那段路径，否则测的是 pattern 的宽松度而不是归属
    const { decision, ask } = check(`"${RUNTIME}" "/tmp/other.js" daemon list`);
    // 回调被问到 ⇒ 规则没覆盖它；答案允许只是为了看清「问过」这件事
    await expect(decision).resolves.toMatchObject({ behavior: "allow" });
    expect(ask).toHaveBeenCalledTimes(1);
  });
});
