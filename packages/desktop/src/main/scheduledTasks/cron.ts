/**
 * 5 段 cron（分 时 日 月 周）的解析、下一次触发计算与人话描述。
 *
 * 为什么主进程自己实现一份：宿主只能 import `wave-agent-sdk/host`（引 barrel 会把
 * 整个 agent 运行时拖进主进程 bundle，见 AGENTS.md），而 SDK 的 cron 解析在
 * `CronManager` 里、不对外。这里的语义与 `/loop` 的 `CronCreate` 保持一致：
 * 5 段、按本机时区解释、周字段 0/7 都是周日。
 */

const FIELD_RANGES: Array<[number, number]> = [
  [0, 59], // 分
  [0, 23], // 时
  [1, 31], // 日
  [1, 12], // 月
  [0, 7], // 周（0 与 7 都是周日）
];

export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  /** 原文，落盘与展示都用它，不重新拼装。 */
  source: string;
}

function parseField(
  raw: string,
  index: number,
): { values: Set<number>; wildcard: boolean } | null {
  const [min, max] = FIELD_RANGES[index];
  const values = new Set<number>();
  const parts = raw.split(",");
  let wildcard = false;

  for (const part of parts) {
    if (!part) return null;
    const [rangeText, stepText] = part.split("/");
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText)) return null;
      step = Number(stepText);
      if (step < 1) return null;
    }

    let start: number;
    let end: number;
    if (rangeText === "*") {
      start = min;
      end = max;
      if (stepText === undefined) wildcard = true;
    } else if (rangeText.includes("-")) {
      const [a, b] = rangeText.split("-");
      if (!/^\d+$/.test(a) || !/^\d+$/.test(b)) return null;
      start = Number(a);
      end = Number(b);
    } else {
      if (!/^\d+$/.test(rangeText)) return null;
      start = Number(rangeText);
      // `5/15` 在 cron 里表示「从 5 开始每 15 一次」，终点是字段上限。
      end = stepText === undefined ? start : max;
    }

    if (start < min || end > max || start > end) return null;
    for (let v = start; v <= end; v += step) values.add(v);
  }

  // 周字段：把 7 归一到 0（周日），否则 0 与 7 会被当成两天。
  if (index === 4 && values.has(7)) {
    values.delete(7);
    values.add(0);
  }
  return values.size ? { values, wildcard } : null;
}

/** 解析失败返回 null —— 调用方负责把「时间表写错了」报给用户。 */
export function parseCron(expression: string): ParsedCron | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const parsed = fields.map((field, index) => parseField(field, index));
  if (parsed.some((p) => p === null)) return null;
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parsed as Array<{
    values: Set<number>;
    wildcard: boolean;
  }>;
  return {
    minutes: minute.values,
    hours: hour.values,
    daysOfMonth: dayOfMonth.values,
    months: month.values,
    daysOfWeek: dayOfWeek.values,
    source: expression.trim(),
  };
}

/** cron 里日与周同时被限定时是「或」关系（与标准 cron 一致）。 */
function dayMatches(cron: ParsedCron, date: Date): boolean {
  const domRestricted = cron.daysOfMonth.size < 31;
  const dowRestricted = cron.daysOfWeek.size < 7;
  const domHit = cron.daysOfMonth.has(date.getDate());
  const dowHit = cron.daysOfWeek.has(date.getDay());
  if (domRestricted && dowRestricted) return domHit || dowHit;
  if (domRestricted) return domHit;
  if (dowRestricted) return dowHit;
  return true;
}

/**
 * `from` 之后（严格大于）的下一次触发时刻。搜索上限一年，够覆盖「2 月 30 日」
 * 这类永远不会成立的表达式 —— 那种情况返回 null，由调度器把任务标成「时间表无效」。
 */
export function nextRun(expression: string, from: Date): Date | null {
  const cron = parseCron(expression);
  if (!cron) return null;

  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  const limit = new Date(from.getTime());
  limit.setDate(limit.getDate() + 366);

  while (cursor <= limit) {
    if (!cron.months.has(cursor.getMonth() + 1)) {
      // 整月跳过：直接跳到下个月 1 日 00:00。
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(cron, cursor)) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    if (!cron.hours.has(cursor.getHours())) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!cron.minutes.has(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
      continue;
    }
    return new Date(cursor.getTime());
  }
  return null;
}

const WEEKDAY_NAMES = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * 人话时间表。覆盖用户真会写的几种形态（每 N 分钟 / 每天 / 每周 / 每月），其余
 * 原样显示 cron，别硬翻 —— 翻错比不翻更糟。
 */
export function describeCron(expression: string): string {
  const cron = parseCron(expression);
  if (!cron) return expression;

  const minutes = [...cron.minutes].sort((a, b) => a - b);
  const hours = [...cron.hours].sort((a, b) => a - b);
  const domRestricted = cron.daysOfMonth.size < 31;
  const dowRestricted = cron.daysOfWeek.size < 7;
  const monthRestricted = cron.months.size < 12;

  // 每小时的第 N 分钟。
  if (
    hours.length === 24 &&
    minutes.length === 1 &&
    !domRestricted &&
    !dowRestricted &&
    !monthRestricted
  ) {
    const m = minutes[0];
    return m === 0 ? "每小时整点" : `每小时的第 ${m} 分钟`;
  }

  // 每 N 分钟。
  if (
    hours.length === 24 &&
    minutes.length > 1 &&
    minutes.length < 60 &&
    !domRestricted &&
    !dowRestricted
  ) {
    const step = minutes[1] - minutes[0];
    const even = minutes.every(
      (m, i) => i === 0 || m - minutes[i - 1] === step,
    );
    if (even && 60 % step === 0) return `每 ${step} 分钟`;
  }

  const timeText =
    minutes.length === 1 && hours.length === 1
      ? `${pad(hours[0])}:${pad(minutes[0])}`
      : null;

  if (!timeText) return expression;

  if (dowRestricted && !domRestricted) {
    const days = [...cron.daysOfWeek].sort((a, b) => a - b);
    if (days.length === 5 && days.join(",") === "1,2,3,4,5") {
      return `工作日 ${timeText}`;
    }
    return `每${days.map((d) => WEEKDAY_NAMES[d]).join("、")} ${timeText}`;
  }

  // 日期与星期同时写死：cron 在那里是「任一匹配」，翻成人话只剩一句有歧义的
  // 复合句 —— 原样显示 cron 更诚实。
  if (domRestricted && dowRestricted) return expression;

  const domText = domRestricted
    ? ` ${[...cron.daysOfMonth].sort((a, b) => a - b).join("、")} 日`
    : "";

  if (monthRestricted) {
    // 月份也限定时「每月 N 日」就不成立了（一年只有那几个月里有这一天）。
    const months = [...cron.months].sort((a, b) => a - b);
    return `每年 ${months.join("、")} 月的${domText || "每天"} ${timeText}`;
  }

  if (domRestricted) return `每月${domText} ${timeText}`;

  // 分与时都写死、日月周都不限：就是「每天几点」—— `7 9 * * *` 走的正是这条，
  // 别落回原样显示（验收场景 1 要的「每天 09:07」）。
  return `每天 ${timeText}`;
}
