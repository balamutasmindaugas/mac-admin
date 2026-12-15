import { buildCaddyfile, type Route } from "./caddyfile";

const ZONE = required("ZONE");
const HOST_IP = required("HOST_IP");
const ADMIN_USER = required("ADMIN_USER");
const ADMIN_PASSWORD = required("ADMIN_PASSWORD");
const CADDY_ADMIN = process.env.CADDY_ADMIN ?? "http://caddy:2019";
const AGENT_URL = process.env.AGENT_URL ?? "http://host.docker.internal:9100";
const AGENT_TOKEN = process.env.AGENT_TOKEN ?? "";
const STATE_DIR = process.env.STATE_DIR ?? "/state";

const ROUTES_FILE = `${STATE_DIR}/routes.json`;
const CADDYFILE = `${STATE_DIR}/Caddyfile`;
const PUBLIC_DIR = `${import.meta.dir}/public`;

const NAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const UPSTREAM_RE = /^[a-zA-Z0-9.-]+:\d{1,5}$/;
const HOST_HEADER_RE = /^[a-zA-Z0-9.-]+(:\d{1,5})?$/;
const RESERVED = new Set(["admin"]);

const SEED_ROUTES: Route[] = [
  { name: "deployer", upstream: "host.docker.internal:8765", hostHeader: "localhost:8765", auth: true, enabled: true },
];

function required(_key: string): string {
  const value = process.env[_key];
  if (!value) throw new Error(`Missing env ${_key}`);
  return value;
}

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const adminHash = await Bun.password.hash(ADMIN_PASSWORD, { algorithm: "bcrypt", cost: 10 });

async function loadRoutes(): Promise<Route[]> {
  const file = Bun.file(ROUTES_FILE);
  if (!(await file.exists())) return SEED_ROUTES;
  return (await file.json()).routes;
}

let routes = await loadRoutes();

function render(_routes: Route[]): string {
  return buildCaddyfile({ zone: ZONE, adminUser: ADMIN_USER, adminHash, routes: _routes });
}

async function pushToCaddy(_caddyfile: string): Promise<void> {
  const res = await fetch(`${CADDY_ADMIN}/load`, {
    method: "POST",
    headers: { "Content-Type": "text/caddyfile" },
    body: _caddyfile,
  });
  if (!res.ok) throw new HttpError(400, `Caddy rejected config: ${await res.text()}`);
}

async function persist(_routes: Route[], _caddyfile: string): Promise<void> {
  await Bun.write(ROUTES_FILE, JSON.stringify({ routes: _routes }, null, 2));
  await Bun.write(CADDYFILE, _caddyfile);
}

// Serialize mutations so two edits cannot interleave between push and persist.
let queue: Promise<unknown> = Promise.resolve();

function mutate(_change: (_current: Route[]) => Route[]): Promise<Route[]> {
  const run = queue.then(async () => {
    const next = _change(structuredClone(routes));
    const caddyfile = render(next);
    await pushToCaddy(caddyfile);
    await persist(next, caddyfile);
    routes = next;
    return routes;
  });
  queue = run.catch(() => {});
  return run;
}

function validate(_input: unknown): Route {
  const body = (_input ?? {}) as Record<string, unknown>;
  const name = String(body.name ?? "").trim().toLowerCase();
  const rawUpstream = String(body.upstream ?? "").trim();
  const upstream = /^\d{1,5}$/.test(rawUpstream) ? `host.docker.internal:${rawUpstream}` : rawUpstream;
  const hostHeader = String(body.hostHeader ?? "").trim();

  if (!NAME_RE.test(name)) throw new HttpError(400, "Name must be a DNS label: a-z, 0-9, '-'");
  if (RESERVED.has(name)) throw new HttpError(400, `'${name}' is reserved`);
  if (!UPSTREAM_RE.test(upstream)) throw new HttpError(400, "Upstream must be host:port");
  if (hostHeader && !HOST_HEADER_RE.test(hostHeader)) throw new HttpError(400, "Host header must be host or host:port");

  return {
    name,
    upstream,
    ...(hostHeader ? { hostHeader } : {}),
    auth: body.auth !== false,
    enabled: body.enabled !== false,
  };
}

async function checkUpstream(_upstream: string): Promise<boolean> {
  try {
    await fetch(`http://${_upstream}/`, { redirect: "manual", signal: AbortSignal.timeout(2000) });
    return true;
  } catch {
    return false;
  }
}

function json(_data: unknown, _status = 200): Response {
  return Response.json(_data, { status: _status });
}

async function proxyToAgent(_req: Request, _url: URL): Promise<Response> {
  const hasBody = _req.method !== "GET" && _req.method !== "HEAD";
  try {
    const res = await fetch(`${AGENT_URL}${_url.pathname.slice("/api".length)}${_url.search}`, {
      method: _req.method,
      headers: { Authorization: `Bearer ${AGENT_TOKEN}`, "Content-Type": "application/json" },
      body: hasBody ? await _req.text() : undefined,
      signal: AbortSignal.timeout(15000),
    });
    return new Response(res.body, { status: res.status, headers: { "Content-Type": "application/json" } });
  } catch {
    throw new HttpError(502, "Host agent unreachable. Is com.mac-admin.agent running? (agent/install.sh)");
  }
}

async function handleApi(_req: Request, _url: URL): Promise<Response> {
  // Panel sits behind basic auth, which browsers attach cross-site; a custom header
  // forces a CORS preflight that is never answered, blocking CSRF from other sites.
  if (_req.method !== "GET" && _req.headers.get("X-Panel") !== "1") throw new HttpError(403, "Forbidden");

  const parts = _url.pathname.split("/").filter(Boolean);

  if (["services", "suggestions", "ports"].includes(parts[1])) return proxyToAgent(_req, _url);

  if (parts[1] === "routes" && parts.length === 2) {
    if (_req.method === "GET") return json({ zone: ZONE, hostIp: HOST_IP, routes });
    if (_req.method === "POST") {
      const route = validate(await _req.json());
      if (routes.some((_r) => _r.name === route.name)) throw new HttpError(409, `'${route.name}' already exists`);
      return json(await mutate((_current) => [..._current, route]), 201);
    }
  }

  if (parts[1] === "routes" && parts.length === 3) {
    const name = decodeURIComponent(parts[2]);
    if (!routes.some((_r) => _r.name === name)) throw new HttpError(404, `No route '${name}'`);

    if (_req.method === "PUT") {
      const route = validate(await _req.json());
      if (route.name !== name && routes.some((_r) => _r.name === route.name)) {
        throw new HttpError(409, `'${route.name}' already exists`);
      }
      return json(await mutate((_current) => _current.map((_r) => (_r.name === name ? route : _r))));
    }
    if (_req.method === "DELETE") {
      return json(await mutate((_current) => _current.filter((_r) => _r.name !== name)));
    }
  }

  if (parts[1] === "status" && _req.method === "GET") {
    const entries = await Promise.all(routes.map(async (_r) => [_r.name, await checkUpstream(_r.upstream)] as const));
    return json(Object.fromEntries(entries));
  }

  throw new HttpError(404, "Not found");
}

async function handle(_req: Request): Promise<Response> {
  const url = new URL(_req.url);

  if (url.pathname === "/healthz") return new Response("ok");

  if (url.pathname.startsWith("/api/")) return handleApi(_req, url);

  const path = url.pathname === "/" ? "/index.html" : url.pathname;
  const file = Bun.file(`${PUBLIC_DIR}${path}`);
  if (path.includes("..") || !(await file.exists())) return new Response("Not found", { status: 404 });
  return new Response(file);
}

// Caddy reads this file on its own start; the push only matters if Caddy is already running.
await persist(routes, render(routes));
pushToCaddy(render(routes)).catch(() => console.log("Caddy not reachable yet; it will load the Caddyfile on start"));

Bun.serve({
  port: 8080,
  async fetch(_req) {
    try {
      return await handle(_req);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: String(e) }, 500);
    }
  },
});

console.log(`Panel on :8080, zone ${ZONE}, ${routes.length} route(s)`);
