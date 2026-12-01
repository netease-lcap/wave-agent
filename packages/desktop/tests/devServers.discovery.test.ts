import path from "node:path";
import { promises as fs } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import type { DevServerCandidate } from "wave-webview-fixtures";

import {
  discoverDevServers,
  validateDevServerCandidate,
} from "../src/main/devServers/discovery";
import { longFormTempDir } from "./helpers/tempDir";

const tempDirs: string[] = [];

async function makeWorkdir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(longFormTempDir(), "wave-discover-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  const dirs = tempDirs.splice(0);
  await Promise.all(
    dirs.map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

async function writeFile(
  root: string,
  name: string,
  content = "",
): Promise<void> {
  const file = path.join(root, name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, "utf8");
}

async function writePackageJson(
  root: string,
  scripts: Record<string, string>,
): Promise<void> {
  await writeFile(
    root,
    "package.json",
    JSON.stringify({ name: "demo", scripts }, null, 2),
  );
}

describe("discoverDevServers", () => {
  it("脚本名优先级 dev > start > serve > develop", async () => {
    const workdir = await makeWorkdir();
    await writePackageJson(workdir, {
      develop: "x",
      serve: "x",
      start: "x",
      dev: "x",
    });
    expect(
      (await discoverDevServers(workdir)).map((candidate) => candidate.name),
    ).toEqual(["dev"]);

    await writePackageJson(workdir, { develop: "x", serve: "x", start: "x" });
    expect((await discoverDevServers(workdir))[0].name).toBe("start");

    await writePackageJson(workdir, { develop: "x", serve: "x" });
    expect((await discoverDevServers(workdir))[0].name).toBe("serve");

    await writePackageJson(workdir, { develop: "x" });
    expect((await discoverDevServers(workdir))[0].name).toBe("develop");
  });

  it("只返回一条候选，参数是 [run, 脚本名]", async () => {
    const workdir = await makeWorkdir();
    await writePackageJson(workdir, { dev: "vite", build: "vite build" });

    const candidates = await discoverDevServers(workdir);
    expect(candidates).toHaveLength(1);
    expect(candidates[0].runtimeArgs).toEqual(["run", "dev"]);
    expect(candidates[0].blockedReason).toBeUndefined();
  });

  it("没有 dev 系脚本 / 没有 package.json / JSON 坏掉都给空结果", async () => {
    const noScripts = await makeWorkdir();
    await writePackageJson(noScripts, { build: "vite build" });
    expect(await discoverDevServers(noScripts)).toEqual([]);

    const noPackageJson = await makeWorkdir();
    expect(await discoverDevServers(noPackageJson)).toEqual([]);

    const broken = await makeWorkdir();
    await writeFile(broken, "package.json", "{ nope");
    expect(await discoverDevServers(broken)).toEqual([]);
  });

  it("包管理器由锁文件推断，缺省 npm", async () => {
    const cases: Array<{ lockfiles: string[]; runner: string }> = [
      { lockfiles: [], runner: "npm" },
      { lockfiles: ["package-lock.json"], runner: "npm" },
      { lockfiles: ["yarn.lock"], runner: "yarn" },
      { lockfiles: ["bun.lockb"], runner: "bun" },
      { lockfiles: ["bun.lock"], runner: "bun" },
      { lockfiles: ["pnpm-lock.yaml"], runner: "pnpm" },
    ];

    for (const testCase of cases) {
      const workdir = await makeWorkdir();
      await writePackageJson(workdir, { dev: "x" });
      for (const lockfile of testCase.lockfiles)
        await writeFile(workdir, lockfile);
      expect((await discoverDevServers(workdir))[0].runtimeExecutable).toBe(
        testCase.runner,
      );
    }
  });

  it("多份锁文件同时存在时按 pnpm > yarn > bun > npm 取第一个", async () => {
    const workdir = await makeWorkdir();
    await writePackageJson(workdir, { dev: "x" });
    await writeFile(workdir, "package-lock.json", "{}");
    await writeFile(workdir, "bun.lockb");
    await writeFile(workdir, "yarn.lock");
    expect((await discoverDevServers(workdir))[0].runtimeExecutable).toBe(
      "yarn",
    );

    await writeFile(workdir, "pnpm-lock.yaml");
    expect((await discoverDevServers(workdir))[0].runtimeExecutable).toBe(
      "pnpm",
    );
  });

  it("框架与端口按配置文件推断，认不出兜底 3000 + unknown", async () => {
    const cases: Array<{ file: string; framework: string; port: number }> = [
      { file: "next.config.mjs", framework: "next", port: 3000 },
      { file: "vite.config.ts", framework: "vite", port: 5173 },
      { file: "nuxt.config.ts", framework: "nuxt", port: 3000 },
      { file: "astro.config.mjs", framework: "astro", port: 4321 },
      { file: "svelte.config.js", framework: "svelte", port: 5173 },
      { file: "angular.json", framework: "angular", port: 4200 },
      { file: "remix.config.js", framework: "remix", port: 3000 },
      { file: "gatsby-config.js", framework: "gatsby", port: 8000 },
    ];

    for (const expectation of cases) {
      const workdir = await makeWorkdir();
      await writePackageJson(workdir, { dev: "x" });
      await writeFile(workdir, expectation.file);
      const candidate = (await discoverDevServers(workdir))[0];
      expect([candidate.framework, candidate.port]).toEqual([
        expectation.framework,
        expectation.port,
      ]);
    }

    const unknown = await makeWorkdir();
    await writePackageJson(unknown, { dev: "x" });
    const fallback = (await discoverDevServers(unknown))[0];
    expect([fallback.framework, fallback.port]).toEqual(["unknown", 3000]);
  });

  it("只看顶层 package.json，不递归子包（monorepo 边界情况）", async () => {
    const workdir = await makeWorkdir();
    await writePackageJson(workdir, { build: "x" });
    await writeFile(
      workdir,
      path.join("packages", "web", "package.json"),
      JSON.stringify({ name: "web", scripts: { dev: "vite" } }),
    );

    expect(await discoverDevServers(workdir)).toEqual([]);
  });

  it("不缓存：磁盘变了，下一次调用就能看到", async () => {
    const workdir = await makeWorkdir();
    expect(await discoverDevServers(workdir)).toEqual([]);

    await writePackageJson(workdir, { dev: "x" });
    expect(await discoverDevServers(workdir)).toHaveLength(1);
  });
});

describe("validateDevServerCandidate", () => {
  const base: DevServerCandidate = {
    name: "dev",
    framework: "vite",
    port: 5173,
    runtimeExecutable: "pnpm",
    runtimeArgs: ["run", "dev"],
  };

  it("合规候选不带 blockedReason", () => {
    expect(validateDevServerCandidate(base).blockedReason).toBeUndefined();
  });

  it("白名单外的可执行文件 → runner-not-allowed", () => {
    expect(
      validateDevServerCandidate({ ...base, runtimeExecutable: "cargo" })
        .blockedReason,
    ).toBe("runner-not-allowed");
  });

  it("端口越界 → port-out-of-range", () => {
    expect(
      validateDevServerCandidate({ ...base, port: 70_000 }).blockedReason,
    ).toBe("port-out-of-range");
    expect(validateDevServerCandidate({ ...base, port: 0 }).blockedReason).toBe(
      "port-out-of-range",
    );
  });

  it("名字或参数里带 shell 元字符 → shell-metachar（场景 22/29）", () => {
    expect(
      validateDevServerCandidate({ ...base, name: "dev; rm -rf /" })
        .blockedReason,
    ).toBe("shell-metachar");
    expect(
      validateDevServerCandidate({
        ...base,
        runtimeArgs: ["run", "dev && echo pwned"],
      }).blockedReason,
    ).toBe("shell-metachar");
    // 只超长、没有元字符也按不可用处理（同一套名字规范）
    expect(
      validateDevServerCandidate({ ...base, name: "a".repeat(65) })
        .blockedReason,
    ).toBe("shell-metachar");
  });

  it("返回副本，改候选不会回头污染输入", () => {
    const copy = validateDevServerCandidate(base);
    copy.runtimeArgs.push("--port");
    expect(base.runtimeArgs).toEqual(["run", "dev"]);
  });
});
