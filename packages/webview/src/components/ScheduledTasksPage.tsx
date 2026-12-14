import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { SidebarExpandIcon } from "./HeaderIcons";
import { Tooltip } from "./Tooltip";
import { useHostMessage } from "../utils/useHostMessage";
import "../styles/DesktopPage.css";
import "../styles/ScheduledTasksPage.css";

/**
 * 定时任务整页（desktop 独有，spec automation/scheduled-tasks.md）。
 *
 * 与插件市场 / 创作集同为「替换 pane 行、保留侧栏」的整页视图，所以顶栏直接用
 * 那套整页壳类（.desktop-page-*），不另起一套让位机制。
 *
 * 数据是**推**的：宿主在任务表变化时整份下发 desktopScheduledTasks（任务 + 运行
 * 记录 + 主机名表），页面不轮询、不乐观更新 —— 任务状态是「启用 / 时间表 / 最近
 * 一次运行」推导出来的，页面自己算一份就会和宿主不一致。
 */

export type ScheduledTaskStatus =
  | "active"
  | "paused"
  | "completed"
  | "didNotRun"
  | "needsInput"
  | "running";

export interface ScheduledTaskView {
  id: string;
  name: string;
  prompt: string;
  host: string;
  workdir: string;
  schedule: { cron?: string; fireAt?: string };
  enabled: boolean;
  model?: string;
  permissionMode?: string;
  useWorktree?: boolean;
  sourceBranch?: string;
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
  nextRunAt?: string;
  status: ScheduledTaskStatus;
  scheduleText: string;
}

export interface ScheduledTaskRunView {
  id: string;
  taskId: string;
  trigger: "schedule" | "catch_up" | "manual";
  dueAt?: string;
  startedAt: string;
  endedAt?: string;
  status: "running" | "succeeded" | "failed" | "skipped";
  sessionId?: string;
  skipReason?: string;
  error?: string;
  needsInput?: boolean;
  worktreePath?: string;
  branch?: string;
}

export interface ScheduledTaskHostOption {
  id: string;
  label: string;
}

export interface ScheduledTasksPageProps {
  /** 返回当前会话（顶栏返回钮；与再次点击侧栏入口等价）。 */
  onBack: () => void;
  /** 侧边栏已收起：顶栏补「展开侧边栏」入口与分割线（整页壳同款）。 */
  collapsed?: boolean;
  onExpandSidebar?: () => void;
  /** macOS 隐藏标题栏 + 侧边栏收起 + 非全屏：顶栏最左端让出红绿灯区。 */
  macTrafficSpacer?: boolean;
  vscode?: { postMessage: (msg: unknown) => void };
  /** 新建表单的默认工作位置：当前会话所在的主机与目录（规格「入口与创建」）。 */
  defaultHost?: string;
  defaultWorkdir?: string;
  /** 已配置的模型名，供表单选择；留空表示沿用新会话的默认模型。 */
  models?: string[];
}

/** 状态徽标：任务本身那五种（规格「两种状态别混」）。 */
const STATUS_LABEL: Record<ScheduledTaskStatus, string> = {
  active: "已启用",
  paused: "已暂停",
  completed: "已跑完",
  didNotRun: "未运行",
  needsInput: "等你处理",
  running: "运行中",
};

const RUN_STATUS_LABEL: Record<ScheduledTaskRunView["status"], string> = {
  running: "运行中",
  succeeded: "成功",
  failed: "失败",
  skipped: "跳过",
};

const TRIGGER_LABEL: Record<ScheduledTaskRunView["trigger"], string> = {
  schedule: "到点",
  catch_up: "补跑",
  manual: "手动",
};

/** 跳过原因的人话（规格「没跑的时候」那一串）。 */
const SKIP_LABEL: Record<string, string> = {
  per_task_limit: "上次运行还没结束",
  global_limit: "别的任务正在跑",
  sign_in_required: "需要重新登录",
  host_unavailable: "主机连不上",
  host_not_allowed: "组织策略禁止这台主机",
  folder_not_trusted: "目录不受信任",
  folder_missing: "目录不存在",
  start_failed: "启动失败",
  worktree_failed: "没能建出 worktree",
  not_available: "当前不可用",
  app_closed: "应用没在运行",
  too_late: "错过了，已过期太久",
};

const PERMISSION_MODES = [
  { id: "", label: "跟随会话默认" },
  { id: "default", label: "每次确认" },
  { id: "acceptEdits", label: "自动接受编辑" },
  { id: "plan", label: "计划模式" },
  { id: "dontAsk", label: "不问，直接做" },
  { id: "bypassPermissions", label: "跳过所有确认" },
];

/** 时间表预设（自定义 cron 之外的那几档），value 为空表示走自定义。 */
const SCHEDULE_PRESETS = [
  { label: "每天 09:07", cron: "7 9 * * *" },
  { label: "每天 18:00", cron: "0 18 * * *" },
  { label: "每小时整点", cron: "0 * * * *" },
  { label: "工作日 09:00", cron: "0 9 * * 1-5" },
  { label: "每周一 09:00", cron: "0 9 * * 1" },
  { label: "每月 1 日 09:00", cron: "0 9 1 * *" },
];

/** 表单目录停手多久之后去问「是不是 git 仓库」（目录是自由文本，别逐字发）。 */
const GIT_PROBE_DELAY_MS = 400;

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** "2026-12-03T01:07:00.000Z" → "12-03 09:07"（本机时区）。 */
function formatStamp(iso?: string): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return (
    pad(date.getMonth() + 1) +
    "-" +
    pad(date.getDate()) +
    " " +
    pad(date.getHours()) +
    ":" +
    pad(date.getMinutes())
  );
}

/** datetime-local 输入框要的本地时间串（不是 UTC）。 */
function toLocalInputValue(iso?: string): string {
  const date = iso ? new Date(iso) : new Date(Date.now() + 3600_000);
  if (Number.isNaN(date.getTime())) return "";
  return (
    date.getFullYear() +
    "-" +
    pad(date.getMonth() + 1) +
    "-" +
    pad(date.getDate()) +
    "T" +
    pad(date.getHours()) +
    ":" +
    pad(date.getMinutes())
  );
}

function dirName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/**
 * 这次没跑成、而且没有会话可以点进去看的那几种：详情里给原因全文和「立即运行」
 * 重试入口（对齐 Claude Code 那张「建不出 worktree」的卡给 Run now）。
 */
function retryableRun(run: ScheduledTaskRunView): boolean {
  return (
    run.status === "failed" ||
    (run.status === "skipped" && run.skipReason === "worktree_failed")
  );
}

/** 表单里那句「这个目录是不是 git 仓库」的回答（按主机 + 目录键控）。 */
interface GitProbe {
  key: string;
  isRepo: boolean;
}

interface TaskFormState {
  mode: "create" | "edit";
  id?: string;
  name: string;
  prompt: string;
  host: string;
  workdir: string;
  /** "cron" = 循环，"once" = 一次性。 */
  kind: "cron" | "once";
  cron: string;
  fireAt: string;
  model: string;
  permissionMode: string;
  useWorktree: boolean;
  sourceBranch: string;
}

/**
 * 表单当场能挡住的那几种错。宿主也判（重名只有它知道），但那时表单已经关了、
 * 用户敲的东西跟着没了 —— 所以能在这里判的一律在这里判，表单留着让人改。
 */
function validateForm(form: TaskFormState): string | null {
  if (!form.name.trim()) return "给这条任务起个名字。";
  if (!form.prompt.trim()) return "写一段到点要发出去的指令。";
  if (!form.workdir.trim()) return "填上工作目录。";
  if (form.kind === "once") {
    const at = new Date(form.fireAt);
    if (Number.isNaN(at.getTime())) return "选一个有效的时间点。";
    if (at.getTime() <= Date.now()) return "时间点要在将来。";
    return null;
  }
  const cron = form.cron.trim();
  if (cron.split(/\s+/).length !== 5) return "时间表要 5 段：分 时 日 月 周。";
  return null;
}

function emptyForm(host: string, workdir: string): TaskFormState {
  return {
    mode: "create",
    name: "",
    prompt: "",
    host,
    workdir,
    kind: "cron",
    cron: SCHEDULE_PRESETS[0].cron,
    fireAt: toLocalInputValue(),
    model: "",
    permissionMode: "",
    useWorktree: false,
    sourceBranch: "",
  };
}

export const ScheduledTasksPage: React.FC<ScheduledTasksPageProps> = ({
  onBack,
  collapsed = false,
  onExpandSidebar,
  macTrafficSpacer = false,
  vscode,
  defaultHost = "local",
  defaultWorkdir = "",
  models = [],
}) => {
  const [tasks, setTasks] = useState<ScheduledTaskView[]>([]);
  const [runs, setRuns] = useState<ScheduledTaskRunView[]>([]);
  const [hosts, setHosts] = useState<ScheduledTaskHostOption[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filterHost, setFilterHost] = useState<string | null>(null);
  const [form, setForm] = useState<TaskFormState | null>(null);
  /** 表单里当场报的错（不关表单，改完再提交）。 */
  const [formError, setFormError] = useState<string | null>(null);
  /** 任务文件读不出来时的现场（路径 + 原因）；null = 文件正常。 */
  const [unavailable, setUnavailable] = useState<{
    path: string;
    error: string;
  } | null>(null);
  /** 表单那次「这个目录是不是 git 仓库」的探测结果，按主机 + 目录键控。 */
  const [gitProbe, setGitProbe] = useState<GitProbe | null>(null);
  /** 上一份快照里有哪些任务（`null` = 还没收到过，用于认出「刚新建的那条」）。 */
  const knownTaskIds = useRef<Set<string> | null>(null);

  // 页面刚打开：要一份快照（之后的更新都是宿主推过来的）。
  useEffect(() => {
    vscode?.postMessage({ command: "desktopScheduledTasksList" });
  }, [vscode]);

  useHostMessage((message) => {
    // 表单的「是不是 git 仓库」探测回执。带 host 的只属于这里（分屏选择器那份
    // 不带），宿主按任务那台主机问，所以判据是主机 + 目录一起对上。
    if (message?.command === "desktopGitBranches") {
      if (message.host === undefined) return;
      setGitProbe({
        key: message.host + "\n" + message.workdir,
        isRepo: message.result !== null && message.result !== undefined,
      });
      return;
    }
    if (message?.command !== "desktopScheduledTasks") return;
    setUnavailable(
      (message.unavailable as { path: string; error: string } | undefined) ??
        null,
    );
    const nextTasks = (message.tasks ?? []) as ScheduledTaskView[];
    const known = knownTaskIds.current;
    knownTaskIds.current = new Set(nextTasks.map((task) => task.id));
    setTasks(nextTasks);
    setRuns((message.runs ?? []) as ScheduledTaskRunView[]);
    setHosts((message.hosts ?? []) as ScheduledTaskHostOption[]);
    setSelectedId((prev) => {
      // 选中的那条还在（或已经选中一条）：不动。被删掉了就退回列表，别让详情区
      // 留着一份幽灵数据。
      if (prev && nextTasks.some((task) => task.id === prev)) return prev;
      // 刚新建的那条自动选中：不然存完详情区还是空的，「立即运行」「编辑」这些
      // 动作还得再点一下列表才知道能点。首次快照不自动选（页面打开时不该自己
      // 跳进某一条）。
      const fresh = known
        ? nextTasks.find((task) => !known.has(task.id))
        : undefined;
      return fresh ? fresh.id : null;
    });
  });

  const hostLabel = useCallback(
    (id: string) => hosts.find((host) => host.id === id)?.label ?? id,
    [hosts],
  );

  const visibleTasks = useMemo(
    () =>
      filterHost ? tasks.filter((task) => task.host === filterHost) : tasks,
    [tasks, filterHost],
  );

  const selected = tasks.find((task) => task.id === selectedId) ?? null;
  const selectedRuns = useMemo(
    () =>
      selected
        ? runs
            .filter((run) => run.taskId === selected.id)
            .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
        : [],
    [runs, selected],
  );

  // 表单里「这个目录是不是 git 仓库」：走宿主已有的分支探测（`desktopListGitBranches`
  // 非 git 时回 result: null），按**任务**绑的那台主机问。目录是自由文本，每敲一个
  // 字都问一次的话远端主机上会被一路拉起 client —— 停手一会儿再问。
  const formHost = form?.host ?? "";
  const formWorkdir = form?.workdir.trim() ?? "";
  const formGitKey =
    formHost && formWorkdir ? formHost + "\n" + formWorkdir : "";
  useEffect(() => {
    if (!vscode || !formGitKey) return;
    if (gitProbe?.key === formGitKey) return;
    const timer = setTimeout(() => {
      vscode.postMessage({
        command: "desktopListGitBranches",
        workdir: formWorkdir,
        host: formHost,
      });
    }, GIT_PROBE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [vscode, formGitKey, formHost, formWorkdir, gitProbe]);

  /** 目录是不是 git 仓库：null = 还不知道（探测没回来），false = 整行不出现。 */
  const formIsRepo: boolean | null =
    gitProbe && gitProbe.key === formGitKey ? gitProbe.isRepo : null;

  const openCreateForm = useCallback(() => {
    setFormError(null);
    setForm(emptyForm(defaultHost, defaultWorkdir));
  }, [defaultHost, defaultWorkdir]);

  const openEditForm = useCallback((task: ScheduledTaskView) => {
    setFormError(null);
    setForm({
      mode: "edit",
      id: task.id,
      name: task.name,
      prompt: task.prompt,
      host: task.host,
      workdir: task.workdir,
      kind: task.schedule.fireAt ? "once" : "cron",
      cron: task.schedule.cron ?? SCHEDULE_PRESETS[0].cron,
      fireAt: toLocalInputValue(task.schedule.fireAt),
      model: task.model ?? "",
      permissionMode: task.permissionMode ?? "",
      useWorktree: task.useWorktree === true,
      sourceBranch: task.sourceBranch ?? "",
    });
  }, []);

  const submitForm = useCallback(() => {
    if (!form || !vscode) return;
    // 先判本地能判的：不通过就把表单留着（关掉等于把用户敲的内容扔掉）。
    const invalid = validateForm(form);
    if (invalid) {
      setFormError(invalid);
      return;
    }
    // 不是 git 仓库时那一行整行不出现（规格边界情况「非 git 仓库」）：表单里
    // 可能还留着编辑时带进来的勾，这里一并落成 false，别把一个界面上没法选的
    // 开关偷偷发出去。
    const useWorktree = formIsRepo === false ? false : form.useWorktree;
    const input: Record<string, unknown> = {
      name: form.name,
      prompt: form.prompt,
      host: form.host,
      workdir: form.workdir,
      model: form.model || undefined,
      permissionMode: form.permissionMode || undefined,
      useWorktree,
      sourceBranch: useWorktree
        ? form.sourceBranch.trim() || undefined
        : undefined,
    };
    if (form.kind === "once") {
      const at = new Date(form.fireAt);
      if (!Number.isNaN(at.getTime())) input.fireAt = at.toISOString();
    } else {
      input.cron = form.cron.trim();
    }
    vscode.postMessage(
      form.mode === "create"
        ? { command: "desktopScheduledTasksCreate", input }
        : { command: "desktopScheduledTasksUpdate", id: form.id, input },
    );
    setForm(null);
    setFormError(null);
  }, [form, formIsRepo, vscode]);

  const runNow = useCallback(
    (id: string) => {
      vscode?.postMessage({ command: "desktopScheduledTasksRunNow", id });
    },
    [vscode],
  );

  const toggleEnabled = useCallback(
    (task: ScheduledTaskView) => {
      vscode?.postMessage({
        command: "desktopScheduledTasksSetEnabled",
        id: task.id,
        enabled: !task.enabled,
      });
    },
    [vscode],
  );

  const removeTask = useCallback(
    (task: ScheduledTaskView) => {
      vscode?.postMessage({
        command: "desktopScheduledTasksDelete",
        id: task.id,
      });
    },
    [vscode],
  );

  const openRun = useCallback(
    (run: ScheduledTaskRunView, host: string) => {
      if (!run.sessionId) return;
      vscode?.postMessage({
        command: "desktopScheduledTasksOpenRun",
        host,
        sessionId: run.sessionId,
      });
      // 收起整页：它盖在 pane 行上面，不收起的话宿主把会话切到背后用户也看不见
      // （与创作集「用模板新建」先关页再发命令同一条）。
      onBack();
    },
    [onBack, vscode],
  );

  return (
    <div className="scheduled-tasks-page" data-testid="scheduled-tasks-page">
      <div className="desktop-page-toolbar">
        {macTrafficSpacer && (
          <div
            className="desktop-page-mac-traffic"
            aria-hidden="true"
            data-testid="scheduled-tasks-mac-traffic"
          />
        )}
        {collapsed && (
          <>
            {onExpandSidebar && (
              <Tooltip text="展开侧边栏" position="bottom">
                <button
                  type="button"
                  className="desktop-page-icon-btn"
                  onClick={onExpandSidebar}
                  data-testid="scheduled-tasks-expand-sidebar"
                  aria-label="展开侧边栏"
                >
                  <SidebarExpandIcon />
                </button>
              </Tooltip>
            )}
            <span className="desktop-page-toolbar-divider" />
          </>
        )}
        <button
          type="button"
          className="desktop-page-back"
          onClick={onBack}
          title="返回当前会话"
          data-testid="scheduled-tasks-back"
        >
          <span className="codicon codicon-arrow-left" aria-hidden="true" />
          返回当前会话
        </button>
        <span className="scheduled-tasks-title">定时任务</span>
        <div className="scheduled-tasks-toolbar-actions">
          <button
            type="button"
            className="scheduled-tasks-primary"
            onClick={openCreateForm}
            // 任务文件读不出来时建了也落不了盘（宿主不会覆盖那个文件），
            // 关掉入口比让人存完再消失诚实。
            disabled={unavailable !== null}
            data-testid="scheduled-tasks-new"
          >
            新建任务
          </button>
        </div>
      </div>

      <div className="scheduled-tasks-body">
        <div className="scheduled-tasks-column">
          <div className="scheduled-tasks-filters" role="tablist">
            <button
              type="button"
              className={
                "scheduled-tasks-filter" +
                (filterHost === null ? " is-active" : "")
              }
              onClick={() => setFilterHost(null)}
              data-testid="scheduled-tasks-filter-all"
            >
              全部
            </button>
            {hosts.map((host) => (
              <button
                key={host.id}
                type="button"
                className={
                  "scheduled-tasks-filter" +
                  (filterHost === host.id ? " is-active" : "")
                }
                onClick={() => setFilterHost(host.id)}
                data-testid={"scheduled-tasks-filter-" + host.id}
              >
                {host.label}
              </button>
            ))}
          </div>

          {unavailable ? (
            // 「文件读不出来」和「没有任务」必须分开说：同一句「还没有定时任务」
            // 会让人以为任务被删了（规格边界情况「任务由文件承载」）。
            <div
              className="scheduled-tasks-unavailable"
              role="alert"
              data-testid="scheduled-tasks-unavailable"
            >
              <p className="scheduled-tasks-unavailable-title">
                任务文件读不出来，任务列表暂时不可用。
              </p>
              <p className="scheduled-tasks-unavailable-path">
                {unavailable.path}
              </p>
              <p className="scheduled-tasks-unavailable-hint">
                原文件没有被改动。修好或移走它，再重新读取一次。
              </p>
              <button
                type="button"
                className="scheduled-tasks-action"
                onClick={() =>
                  vscode?.postMessage({
                    command: "desktopScheduledTasksReload",
                  })
                }
                data-testid="scheduled-tasks-reload"
              >
                重新读取
              </button>
            </div>
          ) : visibleTasks.length === 0 ? (
            <div
              className="scheduled-tasks-empty"
              data-testid="scheduled-tasks-empty"
            >
              {tasks.length === 0
                ? "还没有定时任务。新建一条，让它到点在某个目录里自己跑。"
                : "这台主机上还没有定时任务。"}
            </div>
          ) : (
            <ul className="scheduled-tasks-list">
              {visibleTasks.map((task) => (
                <li key={task.id}>
                  <button
                    type="button"
                    className={
                      "scheduled-task-row" +
                      (task.id === selectedId ? " is-selected" : "")
                    }
                    onClick={() => setSelectedId(task.id)}
                    data-testid={"scheduled-task-" + task.id}
                  >
                    <span className="scheduled-task-row-main">
                      <span className="scheduled-task-name">{task.name}</span>
                      <span className="scheduled-task-meta">
                        {task.scheduleText} · {hostLabel(task.host)} ·{" "}
                        {dirName(task.workdir)}
                      </span>
                    </span>
                    {/* 下次运行（规格故事「创建并看到一条定时任务」场景 1）。只有
                        真的排着下一次的才写时间：暂停 / 一次性已跑完 / 从没排上过
                        的那几种没有下一次，状态徽标已经说了它们是什么情况，这里
                        不编一个时间出来。 */}
                    {task.enabled && task.nextRunAt ? (
                      <span
                        className="scheduled-task-next"
                        data-testid={"scheduled-task-next-" + task.id}
                      >
                        下次 {formatStamp(task.nextRunAt)}
                      </span>
                    ) : null}
                    <span
                      className={"scheduled-task-status is-" + task.status}
                      data-testid={"scheduled-task-status-" + task.id}
                    >
                      {STATUS_LABEL[task.status]}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <p className="scheduled-tasks-hint">
            循环任务到点会带几分钟随机延迟，避免同一时刻挤在一起；应用没在运行的那段时间不会触发。
          </p>
        </div>

        <div
          className="scheduled-tasks-detail"
          data-testid="scheduled-tasks-detail"
        >
          {!selected ? (
            <div className="scheduled-tasks-detail-empty">
              选一条任务看它的指令、工作位置与运行历史。
            </div>
          ) : (
            <>
              <div className="scheduled-tasks-detail-head">
                <h2 className="scheduled-tasks-detail-title">
                  {selected.name}
                </h2>
                <div className="scheduled-tasks-detail-actions">
                  <button
                    type="button"
                    className="scheduled-tasks-action"
                    onClick={() => runNow(selected.id)}
                    data-testid="scheduled-task-run-now"
                  >
                    立即运行
                  </button>
                  <button
                    type="button"
                    className="scheduled-tasks-action"
                    onClick={() => openEditForm(selected)}
                    data-testid="scheduled-task-edit"
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className="scheduled-tasks-action"
                    onClick={() => toggleEnabled(selected)}
                    data-testid="scheduled-task-toggle"
                  >
                    {selected.enabled ? "暂停" : "恢复"}
                  </button>
                  <button
                    type="button"
                    className="scheduled-tasks-action is-danger"
                    onClick={() => removeTask(selected)}
                    data-testid="scheduled-task-delete"
                  >
                    删除
                  </button>
                </div>
              </div>

              <dl className="scheduled-tasks-facts">
                <dt>时间表</dt>
                <dd>
                  {selected.scheduleText}
                  {selected.nextRunAt && selected.enabled ? (
                    <span className="scheduled-tasks-next">
                      {" "}
                      · 下次 {formatStamp(selected.nextRunAt)}
                    </span>
                  ) : null}
                </dd>
                <dt>工作位置</dt>
                <dd>
                  {hostLabel(selected.host)} · {selected.workdir}
                </dd>
                <dt>指令</dt>
                <dd className="scheduled-tasks-prompt">{selected.prompt}</dd>
                <dt>模型 / 权限</dt>
                <dd>
                  {selected.model ?? "沿用默认模型"} ·{" "}
                  {PERMISSION_MODES.find(
                    (mode) => mode.id === (selected.permissionMode ?? ""),
                  )?.label ?? selected.permissionMode}
                </dd>
                <dt>worktree</dt>
                <dd>
                  {selected.useWorktree
                    ? "每次运行新建 worktree" +
                      (selected.sourceBranch
                        ? "（基线 " + selected.sourceBranch + "）"
                        : "（基线按工作树设置）")
                    : "在任务目录里直接跑（多轮共享同一份工作副本）"}
                </dd>
              </dl>

              <h3 className="scheduled-tasks-history-title">运行历史</h3>
              {selectedRuns.length === 0 ? (
                <div className="scheduled-tasks-history-empty">
                  还没有跑过。
                </div>
              ) : (
                <ul className="scheduled-tasks-history">
                  {selectedRuns.map((run) => (
                    <li key={run.id} className="scheduled-run-row">
                      <button
                        type="button"
                        className="scheduled-run-main"
                        onClick={() => openRun(run, selected.host)}
                        disabled={!run.sessionId}
                        data-testid={"scheduled-run-" + run.id}
                      >
                        <span
                          className={"scheduled-run-status is-" + run.status}
                        >
                          {RUN_STATUS_LABEL[run.status]}
                        </span>
                        <span className="scheduled-run-time">
                          {formatStamp(run.startedAt)}
                        </span>
                        <span className="scheduled-run-trigger">
                          {TRIGGER_LABEL[run.trigger]}
                        </span>
                        <span className="scheduled-run-note">
                          {run.status === "skipped"
                            ? run.skipReason === "worktree_failed"
                              ? // 完整原因在下面那块单独显示（会换行，不是一行
                                // 省略号），这里只写分类，别同一句话写两遍。
                                SKIP_LABEL.worktree_failed
                              : [
                                  SKIP_LABEL[run.skipReason ?? ""] ?? "跳过",
                                  // 具体到「连不上这台主机：Connection refused」
                                  // 的那一句：跳过原因只是分类，用户要看的是这条。
                                  run.error,
                                ]
                                  .filter(Boolean)
                                  .join(" · ")
                            : run.status === "failed"
                              ? // 同上：全文在下面那块。
                                "失败"
                              : run.needsInput
                                ? "等你处理"
                                : run.branch
                                  ? "worktree " + run.branch
                                  : ""}
                        </span>
                      </button>
                      {(run.trigger === "catch_up" &&
                        run.status === "running") ||
                      run.needsInput ? (
                        <span className="scheduled-run-alert">
                          {run.needsInput
                            ? "这次运行在等你处理权限或问题"
                            : "错过了 " + formatStamp(run.dueAt) + "，正在运行"}
                        </span>
                      ) : null}
                      {/* 没跑成、又没有会话可以点进去的那种：原因全文 + 重试
                          （对齐 Claude Code 那张「建不出 worktree」的卡给 Run now）。 */}
                      {retryableRun(run) ? (
                        <div className="scheduled-run-detail">
                          <p
                            className="scheduled-run-error"
                            data-testid={"scheduled-run-error-" + run.id}
                          >
                            {run.error ?? "没有留下原因。"}
                          </p>
                          <button
                            type="button"
                            className="scheduled-tasks-action"
                            onClick={() => runNow(selected.id)}
                            data-testid={"scheduled-run-retry-" + run.id}
                          >
                            立即运行
                          </button>
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      </div>

      {form && (
        <div
          className="scheduled-tasks-modal-backdrop"
          data-testid="scheduled-task-form"
        >
          <div
            className="scheduled-tasks-modal"
            role="dialog"
            aria-modal="true"
          >
            <h2 className="scheduled-tasks-modal-title">
              {form.mode === "create" ? "新建定时任务" : "编辑定时任务"}
            </h2>
            <label className="scheduled-tasks-field">
              <span>名称</span>
              <input
                value={form.name}
                onChange={(event) =>
                  setForm({ ...form, name: event.target.value })
                }
                placeholder="比如：每天检查依赖更新"
                data-testid="scheduled-task-form-name"
              />
            </label>
            <label className="scheduled-tasks-field">
              <span>指令</span>
              <textarea
                value={form.prompt}
                onChange={(event) =>
                  setForm({ ...form, prompt: event.target.value })
                }
                rows={3}
                placeholder="到点后在这个会话里发出去的那段话"
                data-testid="scheduled-task-form-prompt"
              />
            </label>
            <div className="scheduled-tasks-field-row">
              <label className="scheduled-tasks-field">
                <span>主机</span>
                <select
                  value={form.host}
                  onChange={(event) =>
                    setForm({ ...form, host: event.target.value })
                  }
                  data-testid="scheduled-task-form-host"
                >
                  {hosts.map((host) => (
                    <option key={host.id} value={host.id}>
                      {host.label}
                    </option>
                  ))}
                  {hosts.every((host) => host.id !== form.host) && (
                    <option value={form.host}>{form.host}</option>
                  )}
                </select>
              </label>
              <label className="scheduled-tasks-field">
                <span>目录</span>
                <input
                  value={form.workdir}
                  onChange={(event) =>
                    setForm({ ...form, workdir: event.target.value })
                  }
                  placeholder="/path/to/repo"
                  data-testid="scheduled-task-form-workdir"
                />
              </label>
            </div>
            <div className="scheduled-tasks-field-row">
              <label className="scheduled-tasks-field">
                <span>类型</span>
                <select
                  value={form.kind}
                  onChange={(event) =>
                    setForm({
                      ...form,
                      kind: event.target.value === "once" ? "once" : "cron",
                    })
                  }
                  data-testid="scheduled-task-form-kind"
                >
                  <option value="cron">循环</option>
                  <option value="once">只跑一次</option>
                </select>
              </label>
              {form.kind === "cron" ? (
                <label className="scheduled-tasks-field">
                  <span>时间表</span>
                  <input
                    value={form.cron}
                    onChange={(event) =>
                      setForm({ ...form, cron: event.target.value })
                    }
                    placeholder="7 9 * * *"
                    data-testid="scheduled-task-form-cron"
                  />
                </label>
              ) : (
                <label className="scheduled-tasks-field">
                  <span>时间点</span>
                  <input
                    type="datetime-local"
                    value={form.fireAt}
                    onChange={(event) =>
                      setForm({ ...form, fireAt: event.target.value })
                    }
                    data-testid="scheduled-task-form-fireat"
                  />
                </label>
              )}
            </div>
            {form.kind === "cron" && (
              <div className="scheduled-tasks-presets">
                {SCHEDULE_PRESETS.map((preset) => (
                  <button
                    key={preset.cron}
                    type="button"
                    className={
                      "scheduled-tasks-preset" +
                      (form.cron === preset.cron ? " is-active" : "")
                    }
                    onClick={() => setForm({ ...form, cron: preset.cron })}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            )}
            <div className="scheduled-tasks-field-row">
              <label className="scheduled-tasks-field">
                <span>模型</span>
                <select
                  value={form.model}
                  onChange={(event) =>
                    setForm({ ...form, model: event.target.value })
                  }
                  data-testid="scheduled-task-form-model"
                >
                  <option value="">沿用默认模型</option>
                  {models.map((model) => (
                    <option key={model} value={model}>
                      {model}
                    </option>
                  ))}
                </select>
              </label>
              <label className="scheduled-tasks-field">
                <span>权限模式</span>
                <select
                  value={form.permissionMode}
                  onChange={(event) =>
                    setForm({ ...form, permissionMode: event.target.value })
                  }
                  data-testid="scheduled-task-form-permission"
                >
                  {PERMISSION_MODES.map((mode) => (
                    <option key={mode.id} value={mode.id}>
                      {mode.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {/* 非 git 目录整行不出现（规格边界情况「非 git 仓库」）：置灰的开关会
                让人以为改个设置就能开，其实这个目录根本没有分支可切。 */}
            {formIsRepo === false ? (
              <p
                className="scheduled-tasks-form-note"
                data-testid="scheduled-task-form-not-git"
              >
                这个目录不是 git 仓库，会在原目录里直接跑。
              </p>
            ) : (
              <>
                <label className="scheduled-tasks-check">
                  <input
                    type="checkbox"
                    checked={form.useWorktree}
                    onChange={(event) =>
                      setForm({ ...form, useWorktree: event.target.checked })
                    }
                    data-testid="scheduled-task-form-worktree"
                  />
                  <span>
                    每次运行新建 worktree（每轮都在干净的隔离副本里跑）
                  </span>
                </label>
                {form.useWorktree && (
                  <label className="scheduled-tasks-field">
                    <span>基线分支</span>
                    <input
                      value={form.sourceBranch}
                      onChange={(event) =>
                        setForm({ ...form, sourceBranch: event.target.value })
                      }
                      placeholder="留空按工作树设置（默认 origin 的默认分支）"
                      data-testid="scheduled-task-form-branch"
                    />
                  </label>
                )}
              </>
            )}
            {formError && (
              <p
                className="scheduled-tasks-form-error"
                role="alert"
                data-testid="scheduled-task-form-error"
              >
                {formError}
              </p>
            )}
            <div className="scheduled-tasks-modal-actions">
              <button
                type="button"
                className="scheduled-tasks-action"
                onClick={() => {
                  setForm(null);
                  setFormError(null);
                }}
                data-testid="scheduled-task-form-cancel"
              >
                取消
              </button>
              <button
                type="button"
                className="scheduled-tasks-primary"
                onClick={submitForm}
                data-testid="scheduled-task-form-submit"
              >
                {form.mode === "create" ? "创建" : "保存"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ScheduledTasksPage;
