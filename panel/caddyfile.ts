export interface Route {
  name: string;
  upstream: string;
  hostHeader?: string;
  auth: boolean;
  enabled: boolean;
}

export interface CaddyfileOptions {
  zone: string;
  adminUser: string;
  adminHash: string;
  routes: Route[];
}

const PANEL_UPSTREAM = "panel:8080";

function indent(_text: string, _depth: number): string {
  const pad = "\t".repeat(_depth);
  return _text
    .split("\n")
    .map((_line) => (_line ? pad + _line : _line))
    .join("\n");
}

function basicAuth(_user: string, _hash: string): string {
  return `basic_auth {\n\t${_user} ${_hash}\n}`;
}

function routeBlock(_route: Route, _options: CaddyfileOptions): string {
  const matcher = `@r_${_route.name.replace(/-/g, "_")}`;
  const proxy = _route.hostHeader
    ? `reverse_proxy ${_route.upstream} {\n\theader_up Host ${_route.hostHeader}\n}`
    : `reverse_proxy ${_route.upstream}`;
  const body = _route.auth ? `${basicAuth(_options.adminUser, _options.adminHash)}\n${proxy}` : proxy;
  return `${matcher} host ${_route.name}.${_options.zone}\nhandle ${matcher} {\n${indent(body, 1)}\n}`;
}

export function buildCaddyfile(_options: CaddyfileOptions): string {
  const { zone } = _options;
  const routes = _options.routes.filter((_route) => _route.enabled).map((_route) => routeBlock(_route, _options));

  const admin = [
    `@admin host admin.${zone} ${zone}`,
    "handle @admin {",
    indent(
      [
        "handle /ca.crt {",
        "\troot * /data/caddy/pki/authorities/local",
        "\trewrite * /root.crt",
        "\theader Content-Type application/x-x509-ca-cert",
        "\tfile_server",
        "}",
        "handle {",
        indent(basicAuth(_options.adminUser, _options.adminHash), 1),
        `\treverse_proxy ${PANEL_UPSTREAM}`,
        "}",
      ].join("\n"),
      1,
    ),
    "}",
  ].join("\n");

  const site = [admin, ...routes, 'handle {\n\trespond "No route for {host}" 404\n}'].join("\n\n");

  return [
    "{",
    "\tadmin 0.0.0.0:2019 {",
    "\t\torigins caddy:2019",
    "\t}",
    "\tservers {",
    "\t\tprotocols h1 h2",
    "\t}",
    "}",
    "",
    `*.${zone}, ${zone} {`,
    "\ttls internal",
    "",
    indent(site, 1),
    "}",
    "",
  ].join("\n");
}
