import { app } from "electron";
import * as fs from "fs";
import * as path from "path";
import { EMPTY_FILE, type ScheduledTasksFile } from "./types.js";

/**
 * 定时任务的落盘：`<userData>/scheduled-tasks.json`。
 *
 * 放 userData 而不是工作目录里的 `.wave/`：任务跨越工作位置（本机 / WSL / SSH），
 * 而一台远端主机上可能有多个工作目录；把任务表挂在某一个目录里会让「这台机器上
 * 有哪些定时任务」取决于你先打开了哪个项目。用户的**工作区**（目录、分支、worktree）
 * 仍然是任务字段，跟任务表本身分开。写入沿用 configStore 的原子做法：先写临时文件
 * 再 rename，避免半截 JSON 让所有任务消失。
 */
export class ScheduledTasksStore {
  private readonly filePath: string;
  private data: ScheduledTasksFile = { ...EMPTY_FILE };
  /**
   * 文件存在、但读不出任务列表时的现场。非空期间**一个字节都不写回**：那个
   * 文件里可能还有用户手写的内容，覆盖掉就等于替他删了（规格边界情况「任务
   * 由文件承载」）。
   */
  private unavailableError: { path: string; error: string } | null = null;

  constructor(filePath?: string) {
    this.filePath =
      filePath ?? path.join(app.getPath("userData"), "scheduled-tasks.json");
    this.load();
  }

  get path(): string {
    return this.filePath;
  }

  /** 任务文件不可用的现场；null = 文件正常（或本来就没有）。 */
  get unavailable(): { path: string; error: string } | null {
    return this.unavailableError;
  }

  read(): ScheduledTasksFile {
    return this.data;
  }

  /** 每次变更都整体落盘 —— 数据量小（任务 ≤ 50，运行记录每条任务 ≤ 50）。 */
  write(next: ScheduledTasksFile): void {
    this.data = next;
    // 读不出来的那份文件先留着：用户还可能手工救回来，覆盖掉就没了。
    if (this.unavailableError) {
      console.error(
        "[scheduledTasks] 任务文件不可用，本次不写回:",
        this.unavailableError.error,
      );
      return;
    }
    const dir = path.dirname(this.filePath);
    try {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2), "utf-8");
      fs.renameSync(tmp, this.filePath);
    } catch (error) {
      // 落盘失败不能连带把内存里的任务清空：用户还能在界面上看见、还能跑，
      // 只是重启后回到上一次成功落盘的状态。
      console.error("[scheduledTasks] 保存任务表失败:", error);
    }
  }

  /** 「重新读取」：文件被改好 / 移走之后手动再试一次（界面上的重试入口）。 */
  reload(): void {
    this.load();
  }

  private load(): void {
    try {
      const text = fs.readFileSync(this.filePath, "utf-8");
      const parsed = JSON.parse(text) as ScheduledTasksFile;
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.tasks)) {
        throw new Error("文件内容不是一份任务表（版本或结构认不出来）");
      }
      this.data = {
        version: 1,
        tasks: parsed.tasks,
        runs: Array.isArray(parsed.runs) ? parsed.runs : [],
        lastSweepAt: parsed.lastSweepAt,
      };
      this.unavailableError = null;
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException)?.code === "ENOENT";
      this.data = { ...EMPTY_FILE };
      if (missing) {
        // 还没用过：没有文件就是「没有任务」，不是「文件坏了」。
        this.unavailableError = null;
        return;
      }
      // 文件在、但读不出来：按空表起步，**但记住这件事**并且不覆盖原文件 ——
      // 静默清空会让人以为任务被删了（规格边界情况「任务由文件承载」）。
      this.unavailableError = {
        path: this.filePath,
        error: error instanceof Error ? error.message : String(error),
      };
      console.error(
        "[scheduledTasks] 任务表无法解析，按空表启动（不改动原文件）:",
        error,
      );
    }
  }
}
