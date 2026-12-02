// Opt-in private-network TCP forwarder for a sidecar edge (Railway `*.railway.internal`).
// The server keeps binding 127.0.0.1; this only publishes the same OMB_PORT / OMB_WEBHOOK_PORT on a
// private listen address (IPv6 [::] by default). The paired edge must send X-Forwarded-* so
// request-auth never grants loopback trust, and require X-Edge-Secret on every route except /api/health.
import {
  createConnection,
  createServer,
  isIP,
  type Server,
  type Socket,
} from "node:net";

export const PRIVATE_FORWARD_ENV = "OMB_PRIVATE_FORWARD";
export const PRIVATE_LISTEN_ENV = "OMB_PRIVATE_LISTEN";

const LOOPBACK = "127.0.0.1";
const DEFAULT_LISTEN = "::";
const DEFAULT_PORT = 8799;

export type PrivateForwardConfig = {
  listenHost: string;
  port: number;
  webhookPort: number;
  targetHost: typeof LOOPBACK;
};

export type PrivateForwardDecision =
  | { enabled: false }
  | { enabled: true; config: PrivateForwardConfig }
  | { enabled: "invalid"; reason: string };

export type PrivateForwardHandle = {
  listenHost: string;
  port: number;
  webhookPort: number;
  close(): Promise<void>;
};

function trim(value: string | undefined): string {
  return value?.trim() ?? "";
}

function parsePort(raw: string, label: string): number | { reason: string } {
  if (!/^[0-9]+$/.test(raw)) return { reason: `${label} must be a TCP port number` };
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { reason: `${label} must be a TCP port number` };
  return port;
}

function listenAddressOk(host: string): boolean {
  if (host === "::" || host === "::0") return true;
  if (host.includes("%")) return false;
  return isIP(host) !== 0;
}

function appPort(env: NodeJS.ProcessEnv): number | { reason: string } {
  const raw = trim(env.OMB_PORT) || trim(env.OGB_PORT);
  if (!raw) return DEFAULT_PORT;
  return parsePort(raw, "OMB_PORT");
}

function webhookPort(env: NodeJS.ProcessEnv, port: number): number | { reason: string } {
  const raw = trim(env.OMB_WEBHOOK_PORT);
  if (!raw) return port + 1;
  return parsePort(raw, "OMB_WEBHOOK_PORT");
}

/** Reads OMB_PRIVATE_FORWARD / OMB_PRIVATE_LISTEN. Off unless OMB_PRIVATE_FORWARD=1; any other non-empty value fails closed. */
export function privateForwardFromEnv(env: NodeJS.ProcessEnv = process.env): PrivateForwardDecision {
  const flag = trim(env[PRIVATE_FORWARD_ENV]);
  if (flag === "" || flag === "0") return { enabled: false };
  if (flag !== "1") {
    return { enabled: "invalid", reason: `${PRIVATE_FORWARD_ENV} must be 1 to enable, or unset/0 to leave off` };
  }
  if (trim(env.OMB_LAN) === "1") {
    return { enabled: "invalid", reason: `${PRIVATE_FORWARD_ENV} cannot be combined with OMB_LAN=1` };
  }

  const listenRaw = trim(env[PRIVATE_LISTEN_ENV]);
  const listenHost = listenRaw || DEFAULT_LISTEN;
  if (!listenAddressOk(listenHost)) {
    return { enabled: "invalid", reason: `${PRIVATE_LISTEN_ENV} must be an IP address such as :: or 0.0.0.0` };
  }

  const port = appPort(env);
  if (typeof port !== "number") return { enabled: "invalid", reason: port.reason };
  const hook = webhookPort(env, port);
  if (typeof hook !== "number") return { enabled: "invalid", reason: hook.reason };
  if (hook === port) {
    return { enabled: "invalid", reason: "OMB_WEBHOOK_PORT must differ from OMB_PORT" };
  }

  return {
    enabled: true,
    config: { listenHost, port, webhookPort: hook, targetHost: LOOPBACK },
  };
}

function familyUnsupported(error: NodeJS.ErrnoException): boolean {
  return error.code === "EAFNOSUPPORT" || error.code === "EPROTONOSUPPORT" || error.code === "EINVAL";
}

function pipeSockets(left: Socket, right: Socket): void {
  const endBoth = () => {
    left.destroy();
    right.destroy();
  };
  left.on("error", endBoth);
  right.on("error", endBoth);
  left.on("close", () => right.destroy());
  right.on("close", () => left.destroy());
  left.pipe(right);
  right.pipe(left);
}

function forwardConnection(socket: Socket, targetHost: string, targetPort: number): void {
  const upstream = createConnection({ host: targetHost, port: targetPort });
  upstream.once("connect", () => pipeSockets(socket, upstream));
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
}

function listenCandidates(host: string): string[] {
  if (host === "::" || host === "::0") return ["::", "0.0.0.0"];
  return [host];
}

function listenOptions(host: string, port: number): { host: string; port: number; ipv6Only?: boolean } {
  if (host === "::" || host === "::0") return { host, port, ipv6Only: true };
  return { host, port };
}

function listenOne(
  host: string,
  port: number,
  targetHost: string,
  targetPort: number,
): Promise<{ server: Server; host: string }> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => forwardConnection(socket, targetHost, targetPort));
    const onError = (error: Error) => {
      server.close();
      reject(error);
    };
    server.once("error", onError);
    server.listen(listenOptions(host, port), () => {
      server.off("error", onError);
      resolve({ server, host });
    });
  });
}

/** Bind with IPv6 [::] first (ipv6Only), then IPv4 0.0.0.0 if the stack has no IPv6. Other bind errors fail closed. */
async function listenWithFallback(
  preferredHost: string,
  port: number,
  targetHost: string,
  targetPort: number,
): Promise<{ server: Server; host: string }> {
  const candidates = listenCandidates(preferredHost);
  let last: NodeJS.ErrnoException | undefined;
  for (const host of candidates) {
    try {
      return await listenOne(host, port, targetHost, targetPort);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      last = err;
      if (host === "::" && candidates.length > 1 && familyUnsupported(err)) continue;
      throw err;
    }
  }
  throw last ?? new Error("private forward could not bind");
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

export async function startPrivateForward(config: PrivateForwardConfig): Promise<PrivateForwardHandle> {
  const app = await listenWithFallback(config.listenHost, config.port, config.targetHost, config.port);
  let webhook: { server: Server; host: string };
  try {
    webhook = await listenWithFallback(config.listenHost, config.webhookPort, config.targetHost, config.webhookPort);
  } catch (error) {
    await closeServer(app.server);
    throw error;
  }

  const listenHost = app.host === webhook.host ? app.host : config.listenHost;
  return {
    listenHost,
    port: config.port,
    webhookPort: config.webhookPort,
    async close() {
      await Promise.all([closeServer(app.server), closeServer(webhook.server)]);
    },
  };
}

export function formatPrivateForwardListen(handle: Pick<PrivateForwardHandle, "listenHost" | "port" | "webhookPort">): string {
  const host = handle.listenHost.includes(":") ? `[${handle.listenHost}]` : handle.listenHost;
  return `${host}:${handle.port} and ${host}:${handle.webhookPort} → ${LOOPBACK}`;
}

/** Container boot: off → null; misconfigured or bind failure → throws (caller exits). Never logs secret values. */
export async function bootPrivateForward(
  env: NodeJS.ProcessEnv = process.env,
  log: (line: string) => void = console.log,
): Promise<PrivateForwardHandle | null> {
  const plan = privateForwardFromEnv(env);
  if (plan.enabled === false) return null;
  if (plan.enabled === "invalid") throw new Error(plan.reason);
  const handle = await startPrivateForward(plan.config);
  log(`private forward listening on ${formatPrivateForwardListen(handle)}`);
  return handle;
}
