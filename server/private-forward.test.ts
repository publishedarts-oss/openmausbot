import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createConnection, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import {
  bootPrivateForward,
  formatPrivateForwardListen,
  privateForwardFromEnv,
  startPrivateForward,
  type PrivateForwardHandle,
} from "./private-forward.ts";

const handles: PrivateForwardHandle[] = [];
const httpServers: HttpServer[] = [];

afterEach(async () => {
  while (handles.length) await handles.pop()!.close();
  await Promise.all(httpServers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function freePort(): Promise<number> {
  const server = createHttpServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function listenHttp(host: string, port: number, body: string): Promise<HttpServer> {
  const server = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(body);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

async function fetchVia(host: string, port: number): Promise<string> {
  const urlHost = host.includes(":") ? `[${host}]` : host;
  const response = await fetch(`http://${urlHost}:${port}/`);
  return response.text();
}

describe("privateForwardFromEnv", () => {
  it("is off by default", async () => {
    expect(privateForwardFromEnv({})).toEqual({ enabled: false });
    expect(privateForwardFromEnv({ OMB_PRIVATE_FORWARD: "" })).toEqual({ enabled: false });
    expect(privateForwardFromEnv({ OMB_PRIVATE_FORWARD: "0" })).toEqual({ enabled: false });
    expect(await bootPrivateForward({})).toBeNull();
  });

  it("enables with OMB_PRIVATE_FORWARD=1 and defaults the listen address to ::", () => {
    expect(privateForwardFromEnv({ OMB_PRIVATE_FORWARD: "1" })).toEqual({
      enabled: true,
      config: { listenHost: "::", port: 8799, webhookPort: 8800, targetHost: "127.0.0.1" },
    });
  });

  it("reads OMB_PRIVATE_LISTEN, OMB_PORT and OMB_WEBHOOK_PORT", () => {
    expect(privateForwardFromEnv({
      OMB_PRIVATE_FORWARD: "1",
      OMB_PRIVATE_LISTEN: "0.0.0.0",
      OMB_PORT: "19001",
      OMB_WEBHOOK_PORT: "19002",
    })).toEqual({
      enabled: true,
      config: { listenHost: "0.0.0.0", port: 19001, webhookPort: 19002, targetHost: "127.0.0.1" },
    });
  });

  it("fails closed on a bad flag, listen address, ports, or OMB_LAN", async () => {
    expect(privateForwardFromEnv({ OMB_PRIVATE_FORWARD: "yes" })).toMatchObject({ enabled: "invalid" });
    expect(privateForwardFromEnv({ OMB_PRIVATE_FORWARD: "1", OMB_PRIVATE_LISTEN: "not an address" })).toMatchObject({
      enabled: "invalid",
    });
    expect(privateForwardFromEnv({ OMB_PRIVATE_FORWARD: "1", OMB_PORT: "0" })).toMatchObject({ enabled: "invalid" });
    expect(privateForwardFromEnv({ OMB_PRIVATE_FORWARD: "1", OMB_PORT: "9", OMB_WEBHOOK_PORT: "9" })).toMatchObject({
      enabled: "invalid",
    });
    expect(privateForwardFromEnv({ OMB_PRIVATE_FORWARD: "1", OMB_LAN: "1" })).toMatchObject({ enabled: "invalid" });
    await expect(bootPrivateForward({ OMB_PRIVATE_FORWARD: "yes" })).rejects.toThrow(/OMB_PRIVATE_FORWARD/);
    await expect(bootPrivateForward({ OMB_PRIVATE_FORWARD: "1", OMB_LAN: "1" })).rejects.toThrow(/OMB_LAN/);
  });
});

describe("startPrivateForward", () => {
  it("forwards when on, for both the app and webhook ports over an IPv6 bind", async () => {
    const port = await freePort();
    const webhookPort = await freePort();
    httpServers.push(await listenHttp("127.0.0.1", port, "app-ok"));
    httpServers.push(await listenHttp("127.0.0.1", webhookPort, "hooks-ok"));

    const forward = await startPrivateForward({
      listenHost: "::1",
      port,
      webhookPort,
      targetHost: "127.0.0.1",
    });
    handles.push(forward);

    expect(await fetchVia("::1", port)).toBe("app-ok");
    expect(await fetchVia("::1", webhookPort)).toBe("hooks-ok");
    expect(formatPrivateForwardListen(forward)).toBe(`[::1]:${port} and [::1]:${webhookPort} → 127.0.0.1`);
  });

  it("binds IPv6 [::] with ipv6Only alongside loopback", async () => {
    const port = await freePort();
    const webhookPort = await freePort();
    httpServers.push(await listenHttp("127.0.0.1", port, "v6"));
    httpServers.push(await listenHttp("127.0.0.1", webhookPort, "v6-hooks"));

    const forward = await startPrivateForward({
      listenHost: "::",
      port,
      webhookPort,
      targetHost: "127.0.0.1",
    });
    handles.push(forward);

    expect(forward.listenHost).toBe("::");
    expect(await fetchVia("::1", port)).toBe("v6");
    expect(await fetchVia("::1", webhookPort)).toBe("v6-hooks");
  });

  it("fails closed when the private listen address cannot bind", async () => {
    await expect(startPrivateForward({
      listenHost: "127.0.0.1",
      port: 1,
      webhookPort: 2,
      targetHost: "127.0.0.1",
    })).rejects.toMatchObject({ code: expect.stringMatching(/^E/) });
  });

  it("closes the client when loopback refuses the upstream", async () => {
    const port = await freePort();
    const webhookPort = await freePort();
    const forward = await startPrivateForward({
      listenHost: "::1",
      port,
      webhookPort,
      targetHost: "127.0.0.1",
    });
    handles.push(forward);

    await expect(new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: "::1", port }, () => {
        socket.write("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
      });
      socket.setTimeout(1_000);
      socket.on("timeout", () => reject(new Error("timed out")));
      socket.on("error", () => resolve());
      socket.on("close", () => resolve());
    })).resolves.toBeUndefined();
  });
});
