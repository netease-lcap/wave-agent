/**
 * 端口探测（spec: docs/specs/desktop/desktop-dev-servers.md 场景 6/12）。
 *
 * 两件事必须分开，因为判据不一样：
 *
 * - **能不能拿来启动** ⇒ `isPortAvailable`，以 **bind** 为准。只有绑过才知道这段端口
 *   归不归我；`EADDRINUSE` 是有人占着，`EACCES`/`EPERM` 是系统保留/特权端口，对
 *   「能不能用」是同一个答案。
 * - **起来没有** ⇒ `isPortOpen`，以 **connect** 为准。服务开始 accept 是唯一稳定的
 *   「已就绪」信号。这一步**绝不能**用 bind：每 250ms 去试绑一次，会让正在启动的
 *   子进程自己 listen() 时撞上 EADDRINUSE。
 *
 * connect 有个坑：连上不等于有人服务。
 *
 * - 本机/公司网络里存在连接拦截：对**任何**空闲端口都先 connect 成功，紧接着 RST。
 *   只看 connect 事件就会把所有端口判成「有人在监听」—— 端口避让于是直接失效
 *   （2026-12-01 在这台开发机上实测到：任何端口都是 connect 成功 + ECONNRESET）。
 * - 真监听者不会平白断开。所以在短暂宽限期（`PROBE_GRACE_MS`）里没被 error/close
 *   掀掉，才算「有人监听」。
 */

import net from "node:net";

import { CONNECT_PROBE_TIMEOUT_MS, PROBE_GRACE_MS } from "./types";

/**
 * 在 127.0.0.1 上试绑一次端口，回执是实际绑到的端口（传 0 就是让系统分配）。
 * 绑得上说明空着 —— 端口能不能用只有 bind 说了算。
 */
export function bindOnce(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    let settled = false;
    const settle = (run: () => void) => {
      if (settled) return;
      settled = true;
      run();
    };
    server.once("error", (error) => settle(() => reject(error)));
    server.once("listening", () => {
      const address = server.address();
      const assigned =
        typeof address === "object" && address !== null ? address.port : port;
      server.close(() => settle(() => resolve(assigned)));
    });
    server.listen(port, "127.0.0.1");
  });
}

/** 是不是有人在监听：拒绝 / 超时都算没有；连上了还要站得住才算有（见文件头）。 */
export function connectProbe(
  port: number,
  host: string,
  timeoutMs: number = CONNECT_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      if (graceTimer !== null) clearTimeout(graceTimer);
      socket.destroy();
      resolve(open);
    };
    socket.once("connect", () => {
      // 连上先别下结论：停掉整体超时，改等一小段宽限期。
      socket.setTimeout(0);
      graceTimer = setTimeout(() => finish(true), PROBE_GRACE_MS);
    });
    socket.once("error", () => finish(false));
    socket.once("close", () => finish(false));
    socket.setTimeout(timeoutMs, () => finish(false));
  });
}

const LOOPBACK_HOSTS = ["127.0.0.1", "::1"];

/** 探一次端口是否有人监听：就绪判定（场景 6）用它，语义是「服务开始 accept 了」。 */
export function isPortOpen(port: number): Promise<boolean> {
  return connectProbe(port, "127.0.0.1", 1_000);
}

/**
 * 这个端口现在能不能拿来启动（场景 12）：以 bind 为准，绑不上就是不能用。
 *
 * bind 只覆盖 IPv4 loopback，所以绑成功后再对两个 loopback 各连一次：只监听 ::1
 * 的进程会让 127.0.0.1 绑成功，而服务起来后照样连不上。这一步只认「站得住的
 * 连接」，因此连接拦截不会把空闲端口判成占用。
 */
export async function isPortAvailable(port: number): Promise<boolean> {
  try {
    await bindOnce(port);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EADDRINUSE" || code === "EACCES" || code === "EPERM") {
      return false;
    }
    throw error;
  }
  for (const host of LOOPBACK_HOSTS) {
    if (await connectProbe(port, host)) return false;
  }
  return true;
}

/** 避让窗口用尽时的兜底：交给系统分配（场景 12）。 */
export function allocatePort(): Promise<number> {
  return bindOnce(0);
}
