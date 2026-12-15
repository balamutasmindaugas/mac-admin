import { timingSafeEqual } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import * as launchd from "./launchd";
import type { Service } from "./launchd";

const REPO_DIR = `${import.meta.dir}/..`;
const SERVICES_FILE = `${launchd.DATA_DIR}/services.json`;
const SERVICE_PATH = process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin";
const LOG_TAIL_BYTES = 64 * 1024;

const NAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED = new Set(["agent"]);
const SUGGEST_PORT_START = 9100;

async function readEnvFile(): Promise<Record<string, string>> {
  const text = await Bun.file(`${REPO_DIR}/.env`).text();
  return Object.fromEntries(
    text
      .split("\n")
      .map((_line) => _line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/))
      .filter((_m): _m is RegExpMatchArray => _m !== null)
      .map((_m) => [_m[1], _m[2].trim()]),
  );
}

const dotenv = await readEnvFile();
const TOKEN = Buffer.from(dotenv.AGENT_TOKEN ?? "");
const PORT = Number(dotenv.AGENT_PORT ?? 9100);
if (TOKEN.length < 16) throw new Error("AGENT_TOKEN missing or too short in .env");

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function loadServices(): Promise<Service[]> {
  const file = Bun.file(SERVICES_FILE);
  return (await file.exists()) ? (await file.json()).services : [];
}

async function saveServices(_services: Service[]): Promise<void> {
  await mkdir(launchd.DATA_DIR, { recursive: true });
  await Bun.write(SERVICES_FILE, JSON.stringify({ services: _services }, null, 2));
}

let services = await loadServices();

let queue: Promise<unknown> = Promise.resolve();

function serialized<T>(_task: () => Promise<T>): Promise<T> {
  const run = queue.then(_task);
  queue = run.catch(() => {});
  return run;
}

function find(_name: string): Service {
  const service = services.find((_s) => _s.name === _name);
  if (!service) throw new HttpError(404, `No service '${_name}'`);
  return service;
}

async function validate(_input: unknown): Promise<Service> {
  const body = (_input ?? {}) as Record<string, unknown>;
  const name = String(body.name ?? "").trim().toLowerCase();
  const command = String(body.command ?? "").trim();
  const cwd = String(body.cwd ?? "").trim().replace(/^~(?=\/|$)/, homedir());
  const env = (body.env ?? {}) as Record<string, unknown>;

  if (!NAME_RE.test(name)) throw new HttpError(400, "Name must be a DNS label: a-z, 0-9, '-'");
  if (RESERVED.has(name)) throw new HttpError(400, `'${name}' is reserved`);
  if (!command || command.length > 4096 || command.includes("\0")) throw new HttpError(400, "Command is required");
  if (!cwd.startsWith("/")) throw new HttpError(400, "Working directory must be an absolute path");
  const info = await stat(cwd).catch(() => null);
  if (!info?.isDirectory()) throw new HttpError(400, `Working directory not found: ${cwd}`);
  if (typeof env !== "object" || Array.isArray(env)) throw new HttpError(400, "env must be an object");
  for (const [key, value] of Object.entries(env)) {
    if (!ENV_KEY_RE.test(key)) throw new HttpError(400, `Invalid env key '${key}'`);
    if (typeof value !== "string") throw new HttpError(400, `env ${key} must be a string`);
  }

  const service: Service = {
    name,
    command,
    cwd,
    env: env as Record<string, string>,
    keepAlive: body.keepAlive !== false,
    autostart: body.autostart !== false,
  };
  const port = servicePort(service);
  if (service.env.PORT !== undefined && port === null) throw new HttpError(400, "PORT must be a number 1-65535");
  const clash = port && services.find((_s) => _s.name !== name && servicePort(_s) === port);
  if (clash) throw new HttpError(409, `Port ${port} is already set on '${clash.name}'`);
  return service;
}

function servicePort(_service: Service): number | null {
  const port = Number(_service.env.PORT);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

async function serviceStatuses() {
  return Promise.all(services.map(async (_s) => ({ service: _s, status: await launchd.status(_s.name) })));
}

async function withStatus(_service: Service) {
  return { ..._service, status: await launchd.status(_service.name) };
}

async function listServices() {
  const rows = await serviceStatuses();
  const owners = rows.some((_r) => servicePort(_r.service)) ? await portOwners(rows) : new Map<number, PortOwner>();
  return rows.map(({ service, status }) => {
    const port = servicePort(service);
    const owner = port ? owners.get(port) : undefined;
    return { ...service, status, port, portBusy: owner && owner.service !== service.name ? owner.label : null };
  });
}

async function readLog(_name: string, _offset: number | null) {
  const file = Bun.file(launchd.logPath(_name));
  if (!(await file.exists())) return { text: "", offset: 0, reset: true };

  const size = file.size;
  const reset = _offset === null || _offset > size;
  const begin = reset ? Math.max(0, size - LOG_TAIL_BYTES) : _offset!;
  return { text: await file.slice(begin, size).text(), offset: size, reset };
}

interface Suggestion {
  upstream: string;
  source: string;
  detail: string;
  kind: "network" | "published" | "service" | "host";
}

// Colima forwards (already listed as containers), AirPlay/Continuity, this agent and the dynamic range are noise.
const HOST_PORT_SKIP_COMMANDS = new Set(["limactl", "ssh", "ControlCenter", "rapportd"]);
const DYNAMIC_PORT_START = 49152;

async function run(_cmd: string[]): Promise<string> {
  const proc = Bun.spawn(_cmd, { stdout: "pipe", stderr: "ignore" });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return code === 0 ? out : "";
}

async function containerSuggestions(): Promise<Suggestion[]> {
  const ids = (await run(["docker", "ps", "-q"])).split("\n").filter(Boolean);
  if (!ids.length) return [];
  const containers = JSON.parse((await run(["docker", "inspect", ...ids])) || "[]");
  const result: Suggestion[] = [];

  for (const c of containers) {
    if (c.Config?.Labels?.["com.docker.compose.project"] === "mac-admin") continue;
    const name = String(c.Name).replace(/^\//, "");
    const image = String(c.Config?.Image ?? "");
    const onNetwork = "mac-admin" in (c.NetworkSettings?.Networks ?? {});
    const ports = Object.entries((c.NetworkSettings?.Ports ?? {}) as Record<string, { HostPort: string }[] | null>)
      .filter(([_key]) => _key.endsWith("/tcp"));

    for (const [key, bindings] of ports) {
      const port = key.split("/")[0];
      if (onNetwork) result.push({ upstream: `${name}:${port}`, source: name, detail: image, kind: "network" });
      for (const hostPort of new Set((bindings ?? []).map((_b) => _b.HostPort))) {
        result.push({ upstream: `host.docker.internal:${hostPort}`, source: name, detail: `${image}, port ${port}`, kind: "published" });
      }
    }
  }
  return result;
}

async function serviceSuggestions(): Promise<Suggestion[]> {
  const result: Suggestion[] = [];
  for (const service of services) {
    const { pid } = await launchd.status(service.name);
    if (!pid) continue;
    // Process group, so ports opened by children of `bash -c` count too.
    const out = await run(["lsof", "-nP", "-a", "-g", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"]);
    const ports = new Set([...out.matchAll(/^n.*:(\d+)$/gm)].map((_m) => _m[1]));
    for (const port of ports) {
      result.push({ upstream: `host.docker.internal:${port}`, source: service.name, detail: "Mac service", kind: "service" });
    }
  }
  return result;
}

async function hostSuggestions(_known: Set<string>): Promise<Suggestion[]> {
  const out = await run(["lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-Fcn"]);
  const byPort = new Map<number, string>();
  let command = "";

  for (const line of out.split("\n")) {
    if (line.startsWith("c")) command = line.slice(1).replace(/\\x20/g, " ");
    if (!line.startsWith("n")) continue;
    const match = line.match(/^n(.*):(\d+)$/);
    if (!match || match[1] === "[::1]") continue;
    const port = Number(match[2]);
    if (port >= DYNAMIC_PORT_START || port === PORT || HOST_PORT_SKIP_COMMANDS.has(command)) continue;
    byPort.set(port, command);
  }

  return [...byPort]
    .sort(([_a], [_b]) => _a - _b)
    .map(([_port, _command]) => ({ upstream: `host.docker.internal:${_port}`, source: _command, detail: `port ${_port}`, kind: "host" as const }))
    .filter((_s) => !_known.has(_s.upstream));
}

interface PortOwner {
  label: string;
  service?: string;
}

// Services run as process-group leaders, so a port opened by any child maps back to its service by PGID.
async function portOwners(_rows: Awaited<ReturnType<typeof serviceStatuses>>): Promise<Map<number, PortOwner>> {
  const groups = new Map(_rows.filter((_r) => _r.status.pid).map((_r) => [_r.status.pid!, _r.service.name]));
  const out = await run(["lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-Fpgcn"]);
  const owners = new Map<number, PortOwner>();
  let pid = 0;
  let pgid = 0;
  let command = "";

  for (const line of out.split("\n")) {
    const value = line.slice(1);
    if (line[0] === "p") pid = Number(value);
    else if (line[0] === "g") pgid = Number(value);
    else if (line[0] === "c") command = value.replace(/\\x20/g, " ");
    else if (line[0] === "n") {
      const port = Number(value.match(/:(\d+)$/)?.[1]);
      if (!port || owners.has(port)) continue;
      const service = groups.get(pgid);
      if (service) owners.set(port, { label: `service ${service}`, service });
      else owners.set(port, { label: pid === process.pid ? "mac-admin agent" : command });
    }
  }
  return owners;
}

async function portReport(_port: number | null, _service: string) {
  const rows = await serviceStatuses();
  const [owners, containers] = await Promise.all([portOwners(rows), containerSuggestions()]);
  for (const c of containers) {
    if (c.kind === "published") owners.set(Number(c.upstream.split(":").pop()), { label: `container ${c.source}` });
  }
  for (const { service } of rows) {
    const port = servicePort(service);
    if (port && !owners.has(port)) owners.set(port, { label: `service ${service.name} (stopped)`, service: service.name });
  }

  const takenBy = (_p: number) => {
    const owner = owners.get(_p);
    return owner && owner.service !== _service ? owner.label : null;
  };
  const usedBy = _port ? takenBy(_port) : null;
  let suggestion = _port && usedBy && _port >= SUGGEST_PORT_START ? _port + 1 : SUGGEST_PORT_START;
  while (suggestion < 65536 && takenBy(suggestion)) suggestion++;

  return { port: _port, usedBy, own: Boolean(_port && owners.get(_port)?.service === _service), suggestion };
}

function json(_data: unknown, _status = 200): Response {
  return Response.json(_data, { status: _status });
}

function authorized(_req: Request): boolean {
  const given = Buffer.from(_req.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "");
  return given.length === TOKEN.length && timingSafeEqual(given, TOKEN);
}

async function handle(_req: Request): Promise<Response> {
  if (!authorized(_req)) throw new HttpError(401, "Unauthorized");

  const url = new URL(_req.url);
  const parts = url.pathname.split("/").filter(Boolean);
  const method = _req.method;

  if (parts[0] === "suggestions" && method === "GET") {
    const [containers, mac] = await Promise.all([containerSuggestions(), serviceSuggestions()]);
    const known = new Set([...containers, ...mac].map((_s) => _s.upstream));
    return json([...containers, ...mac, ...(await hostSuggestions(known))]);
  }

  if (parts[0] === "ports" && parts.length === 1 && method === "GET") {
    const raw = url.searchParams.get("port");
    const port = raw ? Number(raw) : null;
    if (port !== null && !(Number.isInteger(port) && port > 0 && port < 65536)) throw new HttpError(400, "Port must be a number 1-65535");
    return json(await portReport(port, url.searchParams.get("service") ?? ""));
  }

  if (parts[0] !== "services") throw new HttpError(404, "Not found");

  if (parts.length === 1) {
    if (method === "GET") return json(await listServices());
    if (method === "POST") {
      const service = await validate(await _req.json());
      return serialized(async () => {
        if (services.some((_s) => _s.name === service.name)) throw new HttpError(409, `'${service.name}' already exists`);
        await launchd.writePlist(service, SERVICE_PATH);
        services = [...services, service];
        await saveServices(services);
        if (service.autostart) await launchd.start(service.name);
        return json(await withStatus(service), 201);
      });
    }
  }

  const name = decodeURIComponent(parts[1] ?? "");
  const action = parts[2];

  if (parts.length === 2) {
    if (method === "GET") return json(await withStatus(find(name)));
    if (method === "PUT") {
      const service = await validate({ ...(await _req.json()), name });
      return serialized(async () => {
        find(name);
        await launchd.writePlist(service, SERVICE_PATH);
        services = services.map((_s) => (_s.name === name ? service : _s));
        await saveServices(services);
        if ((await launchd.status(name)).loaded) await launchd.reload(name);
        return json(await withStatus(service));
      });
    }
    if (method === "DELETE") {
      return serialized(async () => {
        find(name);
        await launchd.stop(name);
        await launchd.removePlist(name);
        services = services.filter((_s) => _s.name !== name);
        await saveServices(services);
        return json({ ok: true });
      });
    }
  }

  if (parts.length === 3 && method === "POST" && ["start", "stop", "restart"].includes(action)) {
    const service = find(name);
    await serialized(() => launchd[action as "start" | "stop" | "restart"](name));
    return json(await withStatus(service));
  }

  if (action === "logs" && parts.length === 3 && method === "GET") {
    find(name);
    const offset = url.searchParams.get("offset");
    return json(await readLog(name, offset === null ? null : Number(offset)));
  }

  if (action === "logs" && parts[3] === "clear" && method === "POST") {
    find(name);
    await Bun.write(launchd.logPath(name), "");
    return json({ ok: true });
  }

  throw new HttpError(404, "Not found");
}

// Plists may be missing after a fresh checkout or a changed PATH; regenerate, then boot autostart ones.
for (const service of services) {
  try {
    await launchd.writePlist(service, SERVICE_PATH);
    if (service.autostart && !(await launchd.status(service.name)).loaded) await launchd.start(service.name);
  } catch (e) {
    console.error(`Autostart ${service.name} failed:`, e);
  }
}

// Loopback only: the Colima VM reaches this through host.docker.internal, the LAN cannot.
Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  async fetch(_req) {
    try {
      return await handle(_req);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  },
});

console.log(`mac-admin agent on 127.0.0.1:${PORT}, ${services.length} service(s)`);
