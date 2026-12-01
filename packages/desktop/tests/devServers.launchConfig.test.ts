import path from "node:path";
import { promises as fs } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import {
  appendDevServerConfig,
  devServerId,
  readDevServersConfig,
} from "../src/main/devServers/launchConfig";
import { longFormTempDir } from "./helpers/tempDir";

// 这几条用例真的落盘：校验里最要紧的两条（cwd 越界、写文件是否覆盖别人的条目）只有
// 对着真文件才有意义，mock 掉 fs 等于把被测逻辑也 mock 了。

const tempDirs: string[] = [];

async function makeWorkdir(): Promise<string> {
  const dir = await fs.mkdtemp(
    path.join(longFormTempDir(), "wave-devservers-"),
  );
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  const dirs = tempDirs.splice(0);
  await Promise.all(
    dirs.map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

async function writeLaunch(
  workdir: string,
  target: ".wave" | ".claude",
  content: unknown,
): Promise<string> {
  const file = path.join(workdir, target, "launch.json");
  await fs.mkdir(path.dirname(file), { recursive: true });
  const text =
    typeof content === "string" ? content : JSON.stringify(content, null, 2);
  await fs.writeFile(file, text, "utf8");
  return file;
}

const webConfig = {
  name: "web",
  runtimeExecutable: "npm",
  runtimeArgs: ["run", "dev"],
  port: 5173,
};

describe("readDevServersConfig", () => {
  it("两份配置都不存在时给空快照，source 为 null", async () => {
    const workdir = await makeWorkdir();
    const snapshot = await readDevServersConfig(workdir);
    expect(snapshot).toEqual({
      configurations: [],
      unavailableCount: 0,
      source: null,
    });
  });

  it(".wave/launch.json 优先，且不与 .claude/launch.json 合并（场景 2）", async () => {
    const workdir = await makeWorkdir();
    await writeLaunch(workdir, ".wave", { configurations: [webConfig] });
    await writeLaunch(workdir, ".claude", {
      configurations: [{ ...webConfig, name: "from-claude" }],
    });

    const snapshot = await readDevServersConfig(workdir);
    expect(snapshot.source).toBe(".wave/launch.json");
    expect(snapshot.configurations.map((config) => config.name)).toEqual([
      "web",
    ]);
  });

  it(".wave 文件存在但 JSON 坏掉时不回落到 .claude（否则用户以为改的是生效那份）", async () => {
    const workdir = await makeWorkdir();
    await writeLaunch(workdir, ".wave", "{ not json");
    await writeLaunch(workdir, ".claude", { configurations: [webConfig] });

    const snapshot = await readDevServersConfig(workdir);
    expect(snapshot.source).toBe(".wave/launch.json");
    expect(snapshot.configurations).toEqual([]);
  });

  it("只有 .claude/launch.json 时读它并如实标注来源", async () => {
    const workdir = await makeWorkdir();
    await writeLaunch(workdir, ".claude", { configurations: [webConfig] });

    const snapshot = await readDevServersConfig(workdir);
    expect(snapshot.source).toBe(".claude/launch.json");
    expect(snapshot.configurations).toHaveLength(1);
    expect(snapshot.configurations[0].runtimeArgs).toEqual(["run", "dev"]);
  });

  it("空文件 / configurations 不是数组都当没有配置", async () => {
    const workdir = await makeWorkdir();
    await writeLaunch(workdir, ".wave", "");
    expect((await readDevServersConfig(workdir)).configurations).toEqual([]);

    await writeLaunch(workdir, ".wave", { configurations: "nope" });
    const snapshot = await readDevServersConfig(workdir);
    expect(snapshot.configurations).toEqual([]);
    expect(snapshot.unavailableCount).toBe(0);
  });

  it("坏条目跳过并计数，好条目照常返回（场景 4）", async () => {
    const workdir = await makeWorkdir();
    await writeLaunch(workdir, ".wave", {
      configurations: [
        webConfig,
        { name: "no-exec", runtimeArgs: ["run", "dev"] },
        { name: "no-args", runtimeExecutable: "npm" },
        {
          name: "port-high",
          runtimeExecutable: "npm",
          runtimeArgs: [],
          port: 70_000,
        },
        {
          name: "port-zero",
          runtimeExecutable: "npm",
          runtimeArgs: [],
          port: 0,
        },
        {
          name: "port-string",
          runtimeExecutable: "npm",
          runtimeArgs: [],
          port: "5173",
        },
        {
          name: "autoport",
          runtimeExecutable: "npm",
          runtimeArgs: [],
          autoPort: "yes",
        },
        { name: "bad name", runtimeExecutable: "npm", runtimeArgs: [] },
        { name: "-leading-dash", runtimeExecutable: "npm", runtimeArgs: [] },
        { ...webConfig, name: "WEB" },
        "not-an-object",
      ],
    });

    const snapshot = await readDevServersConfig(workdir);
    expect(snapshot.configurations.map((config) => config.name)).toEqual([
      "web",
    ]);
    expect(snapshot.unavailableCount).toBe(10);
  });

  it("cwd 解析后越界被拒，根内相对路径与绝对路径都通过（场景 25）", async () => {
    const workdir = await makeWorkdir();
    await writeLaunch(workdir, ".wave", {
      configurations: [
        {
          name: "outside",
          runtimeExecutable: "npm",
          runtimeArgs: [],
          cwd: "../outside",
        },
        {
          name: "escape",
          runtimeExecutable: "npm",
          runtimeArgs: [],
          cwd: "../../etc",
        },
        { name: "dot", runtimeExecutable: "npm", runtimeArgs: [], cwd: "." },
        {
          name: "nested",
          runtimeExecutable: "npm",
          runtimeArgs: [],
          cwd: "packages/web",
        },
        {
          name: "absolute",
          runtimeExecutable: "npm",
          runtimeArgs: [],
          cwd: path.join(workdir, "packages", "web"),
        },
      ],
    });

    const snapshot = await readDevServersConfig(workdir);
    expect(snapshot.configurations.map((config) => config.name)).toEqual([
      "dot",
      "nested",
      "absolute",
    ]);
    expect(snapshot.unavailableCount).toBe(2);
    // 原样保留用户写的值：manager 启动时再按 workdir 解析
    expect(snapshot.configurations[1].cwd).toBe("packages/web");
  });

  it("env 里非字符串的值被丢弃，整条不判死（场景 4 没把 env 列为致命字段）", async () => {
    const workdir = await makeWorkdir();
    await writeLaunch(workdir, ".wave", {
      configurations: [{ ...webConfig, env: { OK: "1", NUM: 2, FLAG: true } }],
    });

    const snapshot = await readDevServersConfig(workdir);
    expect(snapshot.configurations[0].env).toEqual({ OK: "1" });
    expect(snapshot.unavailableCount).toBe(0);
  });
});

describe("appendDevServerConfig", () => {
  it("新建 .wave/launch.json，再追加一条时保留原条目", async () => {
    const workdir = await makeWorkdir();

    expect(await appendDevServerConfig(workdir, webConfig)).toEqual({
      ok: true,
    });
    const second = {
      name: "api",
      runtimeExecutable: "node",
      runtimeArgs: ["server.js"],
      cwd: "server",
      autoPort: false,
      env: { NODE_ENV: "development" },
    };
    expect(await appendDevServerConfig(workdir, second)).toEqual({ ok: true });

    const file = path.join(workdir, ".wave", "launch.json");
    const parsed = JSON.parse(await fs.readFile(file, "utf8")) as {
      configurations: Array<Record<string, unknown>>;
    };
    expect(parsed.configurations.map((entry) => entry.name)).toEqual([
      "web",
      "api",
    ]);
    expect(parsed.configurations[0]).toEqual(webConfig);
    expect(parsed.configurations[1]).toEqual(second);
  });

  it("永远写 .wave：.claude/launch.json 只读不动（边界情况）", async () => {
    const workdir = await makeWorkdir();
    const claudeFile = await writeLaunch(workdir, ".claude", {
      configurations: [{ ...webConfig, name: "from-claude" }],
    });
    const before = await fs.readFile(claudeFile, "utf8");

    expect(await appendDevServerConfig(workdir, webConfig)).toEqual({
      ok: true,
    });

    expect(await fs.readFile(claudeFile, "utf8")).toBe(before);
    const wave = JSON.parse(
      await fs.readFile(path.join(workdir, ".wave", "launch.json"), "utf8"),
    ) as { configurations: Array<{ name: string }> };
    expect(wave.configurations.map((entry) => entry.name)).toEqual(["web"]);
  });

  it("同名（忽略大小写）时回「已存在同名服务」且不改文件（场景 21）", async () => {
    const workdir = await makeWorkdir();
    const file = await writeLaunch(workdir, ".wave", {
      configurations: [webConfig],
    });
    const before = await fs.readFile(file, "utf8");

    const result = await appendDevServerConfig(workdir, {
      ...webConfig,
      name: "Web",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("已存在同名服务");
    expect(await fs.readFile(file, "utf8")).toBe(before);
  });

  it("原文件 JSON 坏掉时拒绝写入，不覆盖用户手写的配置", async () => {
    const workdir = await makeWorkdir();
    const file = await writeLaunch(workdir, ".wave", "{ broken");

    const result = await appendDevServerConfig(workdir, webConfig);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("不是合法的 JSON 对象");
    expect(await fs.readFile(file, "utf8")).toBe("{ broken");
  });

  it("非法配置（cwd 越界 / 名字含空格）不落盘", async () => {
    const workdir = await makeWorkdir();

    expect(
      (
        await appendDevServerConfig(workdir, {
          ...webConfig,
          cwd: "../outside",
        })
      ).ok,
    ).toBe(false);
    expect(
      (await appendDevServerConfig(workdir, { ...webConfig, name: "bad name" }))
        .ok,
    ).toBe(false);
    await expect(
      fs.readFile(path.join(workdir, ".wave", "launch.json"), "utf8"),
    ).rejects.toThrow();
  });

  it("保留文件里其它顶层字段", async () => {
    const workdir = await makeWorkdir();
    const file = await writeLaunch(workdir, ".wave", {
      version: "0.0.1",
      configurations: [],
    });

    expect(await appendDevServerConfig(workdir, webConfig)).toEqual({
      ok: true,
    });
    const parsed = JSON.parse(await fs.readFile(file, "utf8")) as Record<
      string,
      unknown
    >;
    expect(parsed.version).toBe("0.0.1");
  });
});

describe("devServerId", () => {
  it("同一 (工作根, 名字) 稳定，换工作根或换名字都变", async () => {
    const workdir = await makeWorkdir();
    expect(devServerId(workdir, "web")).toBe(
      devServerId(workdir + path.sep, "web"),
    );
    expect(devServerId(workdir, "web")).not.toBe(devServerId(workdir, "api"));
    expect(devServerId(workdir, "web")).not.toBe(
      devServerId(path.join(workdir, "sub"), "web"),
    );
  });
});
