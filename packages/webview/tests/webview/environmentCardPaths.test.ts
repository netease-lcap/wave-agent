import { describe, expect, it } from "vitest";
import { environmentCardPaths } from "../../src/utils/sessionRailData";

/**
 * 环境卡「文件夹」/「工作树」两行的取目录口径（spec
 * desktop/desktop-session-rail.md 场景 35/36）。
 *
 * 关键是「起点目录」不只是会话目录：勾 worktree 新建 / 恢复的会话，CLI 起手就在
 * 工作树里（会话目录 == 工作根），主仓只有宿主随 pane 下发的 `repoRoot` 认得出。
 */
const REPO = "/home/dev/wave-agent";
const WT = "/home/dev/wave-agent/.wave/worktrees/feat-rail";

describe("环境卡的起点目录与工作树", () => {
  it("普通会话：起点就是会话目录，没有工作树行", () => {
    expect(
      environmentCardPaths({
        sessionCwd: REPO,
        workspaceRoot: REPO,
        fallbackWorkdir: REPO,
      }),
    ).toEqual({ folder: REPO, worktree: undefined });
  });

  it("起手就在工作树里（勾 worktree 新建/恢复）：文件夹给主仓，工作树行给工作树", () => {
    // 会话目录本身就是工作树 —— 只有 repoRoot 能说出起点是主仓
    expect(
      environmentCardPaths({
        repoRoot: REPO,
        sessionCwd: WT,
        workspaceRoot: WT,
      }),
    ).toEqual({ folder: REPO, worktree: WT });
  });

  it("会话中途 EnterWorktree：起点仍是会话目录（主仓），工作树行另起一行", () => {
    expect(
      environmentCardPaths({ sessionCwd: REPO, workspaceRoot: WT }),
    ).toEqual({ folder: REPO, worktree: WT });
  });

  it("老宿主没下发 repoRoot：起点退回会话目录，不凭空造一个主仓", () => {
    expect(environmentCardPaths({ sessionCwd: WT, workspaceRoot: WT })).toEqual(
      { folder: WT, worktree: undefined },
    );
  });

  it("宿主什么都没下发：退回调用方的兜底目录，且不回落成「工作树」", () => {
    expect(environmentCardPaths({ fallbackWorkdir: REPO })).toEqual({
      folder: REPO,
      worktree: undefined,
    });
    expect(environmentCardPaths({})).toEqual({
      folder: undefined,
      worktree: undefined,
    });
  });
});
