/**
 * 桌面端 dev server 托管的内部类型与常量（spec: docs/specs/desktop/desktop-dev-servers.md）。
 *
 * 为什么要和契约类型分开：launch.json 里的条目是**用户声明**（可以写错、可以过期），
 * 而 webview 契约里的 DevServerEntry 是**运行态**。中间的 DevServerConfig 是「校验通过的
 * 声明」——manager 只吃这一层，于是「名字合法、端口在范围内、cwd 在项目内」这些前提在类型上
 * 就成立，spawn 前不必再判一遍。
 */

/** 一条校验通过的启动配置（launch.json 的 configurations[i]）。 */
export interface DevServerConfig {
  /** 服务名，同一文件内唯一（不区分大小写）。 */
  name: string;
  /** 可执行文件，直接作为 spawn 的 command，不经 shell。 */
  runtimeExecutable: string;
  /** 参数数组，逐项直传。 */
  runtimeArgs: string[];
  /** 相对项目根的工作目录；缺省项目根。保留用户在文件里写的原文。 */
  cwd?: string;
  /** 期望端口（1-65535）；缺省 3000。 */
  port?: number;
  /** 缺省 true：端口被占时自动向后避让。false 时端口被占即启动失败。 */
  autoPort?: boolean;
  /** 追加环境变量（PATH / PORT 由宿主接管）。 */
  env?: Record<string, string>;
}

/** 一次配置读取的结果：卡片靠 unavailableCount 显示「N 条配置不可用」。 */
export interface DevServersConfigSnapshot {
  configurations: DevServerConfig[];
  /** 被跳过的坏条目数（含重名条目）。 */
  unavailableCount: number;
  /** 实际读的文件；null = 两份都不存在（或都读不到）。 */
  source: ".wave/launch.json" | ".claude/launch.json" | null;
}

/** 服务名规范（配置格式表格）：首字符字母数字，其余允许 : _ . -，最长 64。 */
export const DEV_SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,63}$/;

export const MIN_PORT = 1;
export const MAX_PORT = 65_535;
/** 配置缺省端口（配置格式表格）。 */
export const DEFAULT_PORT = 3000;

/** 端口避让时向后探测的端口个数（场景 12：最多 20 个）。 */
export const MAX_PORT_ATTEMPTS = 20;
/** 就绪等待上限（场景 6）。 */
export const READY_TIMEOUT_MS = 180_000;
/** 就绪探测间隔：没有通用的「已就绪」输出，端口能连上才是唯一稳定信号。 */
export const READY_PROBE_INTERVAL_MS = 250;
/** 端口判定时连接佐证的超时：本机 loopback 上拒绝是毫秒级，这里只兜「不响应」。 */
export const CONNECT_PROBE_TIMEOUT_MS = 500;
/**
 * 连上之后要「站得住」多久才算真有人监听。有连接拦截的机器（对任何空闲端口
 * 都先 connect 成功再 RST）会把 connect 事件骗出来，宽限期就是给它留的窗口：
 * 实测 RST 在 10–15ms 到，给到 120ms 足够，又不至于让就绪探测变迟钝。
 */
export const PROBE_GRACE_MS = 120;
/** SIGTERM 之后等多久补 SIGKILL（场景 7）。 */
export const KILL_GRACE_MS = 3_000;
/** 每个服务保留的日志行数（场景 16）。 */
export const MAX_LOG_LINES = 1000;
/** 单行日志上限：构建进度条会吐出一条几百 KB 的无换行输出（边界情况）。 */
export const MAX_LOG_LINE_LENGTH = 2_000;
