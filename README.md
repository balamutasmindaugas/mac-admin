# mac-admin

Local services on `*.<ZONE>` (default `mini.test`) with HTTPS, routed by Caddy and managed from a web panel.

```
browser ─ DNS *.mini.test ─► dnsmasq :5300 ─► HOST_IP
        ─ HTTPS :443 ──────► Caddy ─┬─► host.docker.internal:PORT   (Mac services, e.g. Deployer)
                                    └─► container:PORT             (containers on the mac-admin network)
panel (admin.mini.test) ── writes Caddyfile + POST caddy:2019/load
                        └─ /api/services/* ─► host agent (Mac, 127.0.0.1:9100, bearer token) ─► launchctl
```

Services are commands run on the Mac by launchd (`bash -c "<command>"`, your shell PATH). Keep alive on = server, off = one-shot script. The agent keeps their plists in `~/Library/Application Support/mac-admin/` (not `LaunchAgents`, so autostart is truly opt-in) and starts autostart ones when it boots at login. Logs: `~/Library/Logs/mac-admin/<name>.log`.

## Pieces

| Path | What |
|---|---|
| `compose.yaml` | `panel` (Bun), `caddy`, `dns` (dnsmasq) |
| `panel/` | Route CRUD UI/API; routes live in the `state` volume (`/state/routes.json`, `/state/Caddyfile`) |
| `dnsmasq/` | Answers `*.ZONE → HOST_IP`, refuses everything else |
| `agent/` | Host agent (Bun) managing launchd services; `agent/install.sh` installs it as a LaunchAgent |
| `setup.sh` | Creates `.env` on first run, installs the agent, `docker compose up -d --build` |
| `trust.sh` | Once per Mac, sudo: `/etc/resolver/ZONE` + trust Caddy root CA |

## Setup

```bash
brew install colima oven-sh/bun/bun
colima start --vm-type vz --vz-rosetta --port-forwarder grpc   # first run writes ~/.colima/default/colima.yaml
colima stop && brew services start colima                     # auto-start at login
./setup.sh            # optional arg: zone
./trust.sh            # run in a real terminal, asks for sudo password
```

Panel: `https://admin.mini.test`, user/password in `.env`.

Other Mac: the panel's "Connect another Mac" box has the commands.

## Gotchas

- Colima must use `portForwarder: grpc`; the default ssh forwarder is TCP-only and DNS needs UDP.
- Port 53 inside the Colima VM is taken by Colima's own dnsmasq, hence DNS on **5300** (`port 5300` line in `/etc/resolver/*`).
- Caddy sees the VM gateway, not real client IPs, so IP allowlists do not work. Routes default to basic auth.
- `HOST_IP` is baked into `.env`. Reserve the Mac's IP in the router DHCP; if it changes, edit `.env` and `docker compose up -d`.
- Caddy admin API (`:2019`) is reachable by any container on the `mac-admin` network. Only attach trusted containers.
- The panel can run any command as your user. The admin password is effectively shell access; keep it in `.env` only.
- Services get the PATH captured by `agent/install.sh`. After installing new tools (new node/python version), re-run it.
- Apps that check the Host header (Deployer) need the route's Host header set, e.g. `localhost:8765`.
