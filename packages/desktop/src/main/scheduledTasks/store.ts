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

  constructor(filePath?: string) {
    this.filePath =
      filePath ?? path.join(app.getPath("userData"), "scheduled-tasks.json");
    this.load();
  }

  get path(): string {
    return this.filePath;
  }

  read(): ScheduledTasksFile {
    return this.data;
  }

  /** 每次变更都整体落盘 —— 数据量小（任务 ≤ 50，运行记录每条任务 ≤ 50）。 */
  write(next: ScheduledTasksFile): void {
    this.data = next;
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

  private load(): void {
    try {
      const text = fs.readFileSync(this.filePath, "utf-8");
      const parsed = JSON.parse(text) as ScheduledTasksFile;
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.tasks)) {
        throw new Error("unexpected shape");
      }
      this.data = {
        version: 1,
        tasks: parsed.tasks,
        runs: Array.isArray(parsed.runs) ? parsed.runs : [],
        lastSweepAt: parsed.lastSweepAt,
      };
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException)?.code === "ENOENT";
      if (!missing) {
        // 文件被外部改坏 / 格式不认识：从头开始，但**不要**覆盖原文件 —— 用户
        // 还可能手工救回来（规格：「任务文件不可用」时条目保留，别静默消失）。
        console.error("[scheduledTasks] 任务表无法解析，按空表启动:", error);
      }
      this.data = { ...EMPTY_FILE };
    }
  }
}
