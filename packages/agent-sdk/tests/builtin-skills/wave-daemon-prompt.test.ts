import { describe, it, expect } from "vitest";
import { resolve as resolvePath } from "path";
import {
  buildWaveDaemonPrompt,
  waveDaemonSkill,
} from "../../src/builtin/skills/wave-daemon.js";
import { BUILTIN_SKILL_HOOKS } from "../../src/builtin/index.js";
import type { SkillPromptContext } from "../../src/builtin/skillHooks.js";

// 桌面端与 IDE 插件把 CLI 打在安装包里、用自带运行时执行，客户机的 PATH 上没有
// `wave`——正文里那几十条 `wave daemon …` 在那些端上全是 command not found。
// 这三项事实只有在进程里才拿得到，所以覆盖段由代码钩子追加。
const RUNTIME = resolvePath("/fake/runtime/node");
const ENTRY = resolvePath("/fake/home/.wave/cli/desktop/bin/wave-code.js");
// 桌面端 / 插件端 dev 时 `WAVE_CLI_PATH` 指向工作区构建，入口是 bundle 本身
const BUNDLE = resolvePath("/repo/packages/code/dist/bundle/wave.mjs");

function ctx(cli: Partial<SkillPromptContext["cli"]> = {}): SkillPromptContext {
  return {
    toolNames: [],
    availableSkills: [],
    gitRemoteUrl: null,
    cli: { entry: ENTRY, runtime: RUNTIME, electron: false, ...cli },
  };
}

describe("buildWaveDaemonPrompt", () => {
  it("replaces the leading wave with this session own CLI", () => {
    const text = buildWaveDaemonPrompt(ctx());
    expect(text).toContain(`"${RUNTIME}" "${ENTRY}" daemon list`);
    // 非 Electron 运行时不需要那个环境变量，给了反而误导
    expect(text).not.toContain("ELECTRON_RUN_AS_NODE");
    // socket 不变：前缀换的只是可执行文件
    expect(text).toContain("~/.wave/daemon.sock");
  });

  it("gives both shell spellings when the runtime is Electron", () => {
    const text = buildWaveDaemonPrompt(ctx({ electron: true }));
    expect(text).toContain(
      `ELECTRON_RUN_AS_NODE=1 "${RUNTIME}" "${ENTRY}" daemon list`,
    );
    // PowerShell 会话里 `VAR=1 cmd` 不成立
    expect(text).toContain(
      `$env:ELECTRON_RUN_AS_NODE=1; & "${RUNTIME}" "${ENTRY}"`,
    );
  });

  it("stays silent when the entry cannot be re-executed", () => {
    // `pnpm run wave` 用 tsx 直跑源码：照源文件重执行跑不起来
    expect(
      buildWaveDaemonPrompt(
        ctx({ entry: resolvePath("/repo/packages/code/src/index.ts") }),
      ),
    ).toBe("");
    expect(buildWaveDaemonPrompt(ctx({ entry: null }))).toBe("");
  });

  it("stays silent for a PATH shim, where wave itself is the command", () => {
    // npm 全局安装：`process.argv[1]` 是 bin 软链本身，正文里的 `wave` 直接可用
    // 且已被 `Bash(wave daemon *)` 预授权；换成绝对路径只会多要一次确认
    expect(
      buildWaveDaemonPrompt(ctx({ entry: resolvePath("/usr/local/bin/wave") })),
    ).toBe("");
  });

  it("covers the bundle entry the dev hosts run directly", () => {
    // `WAVE_CLI_PATH` 指向 `dist/bundle/wave.mjs` 时注入是对的，但允许规则也得
    // 认这个入口，否则每条命令都要确认
    expect(buildWaveDaemonPrompt(ctx({ entry: BUNDLE }))).toContain(
      `"${BUNDLE}" daemon list`,
    );
    expect(waveDaemonSkill["skills/wave-daemon/SKILL.md"]).toContain(
      "Bash(*/dist/bundle/wave.mjs daemon *)",
    );
  });

  it("is registered as the builtin hook and pre-authorizes the absolute form", () => {
    // 钩子按 `(raw, ctx)` 的位置取 ctx，结果与直接调用一致
    expect(BUILTIN_SKILL_HOOKS["wave-daemon"]?.buildPrompt?.("", ctx())).toBe(
      buildWaveDaemonPrompt(ctx()),
    );
    // 绝对路径形式不在 `Bash(wave daemon *)` 的覆盖范围内，否则每轮都要审批；
    // 规则按「目录 + 文件名」钉住入口，别把任意解释器 + 同名文件一起放开
    const body = waveDaemonSkill["skills/wave-daemon/SKILL.md"];
    expect(body).toContain("Bash(*/bin/wave-code.js daemon *)");
    expect(body).not.toContain("Bash(*wave-code.js daemon *)");
  });
});
