import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { isPortAvailable, isPortOpen } from "../src/main/devServers/ports";

/**
 * 端口探测（spec desktop/desktop-dev-servers.md 场景 6/12）。
 *
 * 这里用的是**真 socket**，不 mock net：被测对象就是「这台机器上这个端口现在的样子」，
 * 把它 mock 掉等于把要验的东西删掉。三个用例分别钉三件事 —— 有人在监听、端口空着、
 * 以及「连上就被 RST」不算有人在监听（有连接拦截的机器会把 connect 事件骗出来，
 * 只认 connect 的判据会让端口避让整段失效）。
 */

const servers: net.Server[] = [];
/** 服务器侧收到的连接：close() 会等它们自己结束，探测留下的那条会让钩子超时。 */
const sockets: net.Socket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

function listenOnFreePort(): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.on("connection", (socket) => sockets.push(socket));
    servers.push(server);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port =
        typeof address === "object" && address !== null ? address.port : 0;
      resolve({ server, port });
    });
  });
}

/** 绑定 0 拿到一个空闲端口再立刻释放：此刻它上面没有监听者。 */
async function closedPort(): Promise<number> {
  const { server, port } = await listenOnFreePort();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  servers.splice(servers.indexOf(server), 1);
  return port;
}

describe("端口探测", () => {
  it("有人在监听：isPortOpen 为 true，isPortAvailable 为 false（bind 撞 EADDRINUSE）", async () => {
    const { port } = await listenOnFreePort();

    expect(await isPortOpen(port)).toBe(true);
    expect(await isPortAvailable(port)).toBe(false);
  });
});

describe("端口探测：没人监听", () => {
  it("空闲端口 isPortAvailable 为 true、isPortOpen 为 false", async () => {
    const port = await closedPort();

    expect(await isPortAvailable(port)).toBe(true);
    // 关键的一半：有连接拦截的机器会对任何空闲端口先 connect 成功再 RST，
    // 那种「连上」不是有人在服务（否则端口避让会一步都走不出去）。
    expect(await isPortOpen(port)).toBe(false);
  });
});

describe("端口探测：连上立刻被 RST", () => {
  it("连接被重置不算有人监听", async () => {
    const { server, port } = await listenOnFreePort();
    server.on("connection", (socket) => {
      socket.resetAndDestroy();
    });

    expect(await isPortOpen(port)).toBe(false);
  });
});
