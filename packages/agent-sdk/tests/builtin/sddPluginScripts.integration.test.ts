/**
 * 内置 sdd 插件两个脚本的真实执行测试。
 *
 * 它们是字符串随 SDK 分发、落盘后再由宿主与 agent 真跑（`node <path>`），所以
 * 这里也真跑：解包目录就是脚本的真实位置，脚本按 `import.meta.url` 推出的插件根
 * 必须与注入 `WAVE_PLUGIN_ROOT` 时一致，并且指到**真实存在**的 spec-count.mjs。
 *
 * 对应 spec commands/builtin-sdd-plugin.md「会话开始时获得规格优先工作流引导」
 * 场景 2（指引给出可用的校验命令）与场景 5（宿主未注入 WAVE_PLUGIN_ROOT 时同样成立）。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { BUILTIN_CONTENT } from "../../src/builtin/index.js";
import { getBuiltinPluginsDir } from "../../src/utils/configPaths.js";
import { longFormTempDir } from "../helpers/tempDir.js";

const SESSION_START_KEY = "plugins/sdd/scripts/session-start.mjs";

/** 解包目录里 sdd 插件的真实根（= 脚本所在目录的父目录）。 */
const sddRoot = path.join(getBuiltinPluginsDir(), "sdd");
const sessionStart = path.join(sddRoot, "scripts", "session-start.mjs");

/** 跑一次 session-start，返回它写进指引的那条校验命令（原样，未做路径规范化）。 */
function advertisedSpecCount(
  scriptPath: string,
  env: NodeJS.ProcessEnv,
): string {
  const stdout = execFileSync(process.execPath, [scriptPath], {
    encoding: "utf8",
    env,
  });
  const additionalContext: string =
    JSON.parse(stdout).hookSpecificOutput.additionalContext;
  const match = /node "([^"]+)"/.exec(additionalContext);
  if (!match) {
    throw new Error(`指引里没有校验命令：${additionalContext}`);
  }
  return match[1];
}

/** 指引里的路径经 JSON.stringify 拼进 shell 命令，Windows 上会写字面双反斜杠。 */
function asPath(advertised: string): string {
  return path.normalize(advertised);
}

function envWithoutPluginRoot(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.WAVE_PLUGIN_ROOT;
  return env;
}

/** 把内置的 sdd 脚本按原结构落到 `<pluginRoot>` 下（只落 scripts/）。 */
function writeScripts(pluginRoot: string): void {
  for (const [rel, body] of Object.entries(BUILTIN_CONTENT)) {
    if (!rel.startsWith("plugins/sdd/scripts/")) continue;
    const target = path.join(pluginRoot, ...rel.split("/").slice(2));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, body);
  }
}

describe("内置 sdd 插件脚本（真实执行）", () => {
  // 一个没有 docs/specs 的目录：校验脚本在这里只打印一行「未找到规格目录」并 exit 0。
  let scratch: string;

  beforeEach(() => {
    scratch = mkdtempSync(path.join(longFormTempDir(), "wave-sdd-scripts-"));
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it("未注入 WAVE_PLUGIN_ROOT 时，指引里的校验命令指到真实存在的脚本", () => {
    const advertised = advertisedSpecCount(
      sessionStart,
      envWithoutPluginRoot(),
    );
    const validator = asPath(advertised);

    // 具体到这个文件，而不是"某个字符串"——脚本根目录少一层就会落到 plugins/scripts/。
    expect(validator).toBe(path.join(sddRoot, "scripts", "spec-count.mjs"));
    expect(path.isAbsolute(validator)).toBe(true);
    expect(existsSync(validator)).toBe(true);

    // 抠出来的命令真能跑（这里是它最弱的一种输入：cwd 没有规格目录 → 优雅跳过）。
    const run = spawnSync(process.execPath, [validator], {
      cwd: scratch,
      encoding: "utf8",
    });
    expect(run.status).toBe(0);
    expect(run.stderr).toBe("");
    expect(run.stdout).toContain("未找到规格目录");
  });

  it("注入 WAVE_PLUGIN_ROOT 时给出同一条命令", () => {
    const fallback = advertisedSpecCount(sessionStart, envWithoutPluginRoot());
    const injected = advertisedSpecCount(sessionStart, {
      ...process.env,
      WAVE_PLUGIN_ROOT: sddRoot,
    });

    expect(injected).toBe(fallback);
  });

  it("插件目录含空格与中文时仍推出真实路径（不靠 URL#pathname）", () => {
    // 目录名同时踩两个坑：空格/中文会被 URL 百分号转义，Windows 的 pathname 还带 /C:/ 前导斜杠。
    const pluginRoot = path.join(scratch, "sdd plugin 测试", "plugins", "sdd");
    writeScripts(pluginRoot);
    const copied = path.join(pluginRoot, "scripts", "session-start.mjs");

    const advertised = advertisedSpecCount(copied, envWithoutPluginRoot());
    const validator = asPath(advertised);

    expect(validator).toBe(path.join(pluginRoot, "scripts", "spec-count.mjs"));
    expect(advertised).not.toContain("%");
    expect(existsSync(validator)).toBe(true);
  });

  it("用 fileURLToPath 推导根目录：拒绝 URL#pathname", () => {
    // 上面三条在本机只能实跑当前平台那种 URL 形状；这条把那段推导钉在跨平台写法上
    // （pathname 在 Windows 给 /C:/…、还会保留 %20）。
    const source = BUILTIN_CONTENT[SESSION_START_KEY];
    expect(source).toContain("fileURLToPath(import.meta.url)");
    expect(source).not.toContain(".pathname");
  });

  it("执行阶段规则在独立技能里，规格技能只做交接", () => {
    const specify = BUILTIN_CONTENT["plugins/sdd/skills/specify/SKILL.md"];
    const execute = BUILTIN_CONTENT["plugins/sdd/skills/execute/SKILL.md"];

    // 收尾评审这类末段动作必须随执行技能进上下文，不留在会话引导里。
    expect(execute).toContain("code-review");
    expect(execute).toContain("整体评审");
    expect(specify).toContain("加载 `sdd:execute`");
    expect(specify).not.toContain("code-review");

    const guidance: string = JSON.parse(
      execFileSync(process.execPath, [sessionStart], { encoding: "utf8" }),
    ).hookSpecificOutput.additionalContext;
    expect(guidance).toContain("sdd:specify");
    expect(guidance).toContain("sdd:execute");
    expect(guidance).not.toContain("code-review");
    expect(guidance).not.toContain("普通执行");
  });
});
