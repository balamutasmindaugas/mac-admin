# mac-admin

Local services on `*.<ZONE>` (this setup: `macmini.dev` on the Mac mini, `macair.dev` on the MacBook Air) with HTTPS, routed by Caddy and managed from a web panel.

```
browser ─ DNS *.ZONE ───────► dnsmasq :5300 ─► HOST_IP
        ─ HTTPS :443 ──────► Caddy ─┬─► host.docker.internal:PORT   (Mac services, e.g. Deployer)
                                    └─► container:PORT             (containers on the mac-admin network)
panel (admin.ZONE) ────── writes Caddyfile + POST caddy:2019/load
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
| `trust.sh` | Once per Mac, sudo: `/etc/resolver/ZONE` + trust Caddy root CA; removes resolvers of old local zones |
| `connect.sh` | `./connect.sh <zone> <ip>`: use the other Mac's zone (resolver + trust its CA) |

## Setup

```bash
brew install colima oven-sh/bun/bun
colima start --vm-type vz --vz-rosetta --port-forwarder grpc   # first run writes ~/.colima/default/colima.yaml
colima stop && brew services start colima                     # auto-start at login
./setup.sh macair.dev    # zone arg sets/changes ZONE; HOST_IP is re-detected every run
./trust.sh            # run in a real terminal, asks for sudo password
```

Panel: `https://admin.<ZONE>`, user/password in `.env`.

## Two Macs

Each Mac runs its own stack and zone, and points the other zone at the other Mac:

```bash
# on the Mac mini                      # on the MacBook Air
./setup.sh macmini.dev && ./trust.sh      ./setup.sh macair.dev && ./trust.sh
./connect.sh macair.dev <air-ip>          ./connect.sh macmini.dev 192.168.1.92
```

Names only resolve on the LAN while both Macs are awake. The resolver files keep these names local to the two Macs, overriding public DNS (`macmini.dev` is registered by someone else). `.dev` is HSTS-preloaded: browsers require HTTPS and offer no click-through on certificate errors, so run `trust.sh`/`connect.sh` before opening the names. If the Air's IP changes, re-run `./setup.sh` on the Air and `./connect.sh macair.dev <new-ip>` on the mini (reserve the IP in the router to avoid this).

## Restarting and applying changes

| Change | Command |
|---|---|
| Edited `.env` (password, zone, IP) | `docker compose up -d` (or `./setup.sh`) |
| Restart Colima | `brew services stop colima && colima stop && brew services start colima` |
| Restart only the stack | `docker compose restart` (keeps the old `.env`) |

- Containers read `.env` only when created. `docker compose restart` or a Colima restart reuses them with the old values (e.g. the old admin password keeps working, the new one gets 401).
- `brew services restart colima` kills the service but leaves the VM running; the service then loops on "already running, ignoring" and shows as stopped. Use the restart command above.
- While Colima is down, DNS is down too, and macOS/Firefox cache the failed lookups. If names still don't resolve after it's back: `sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder`, then restart the browser.

## Gotchas

- Colima must use `portForwarder: grpc`; the default ssh forwarder is TCP-only and DNS needs UDP.
- Port 53 inside the Colima VM is taken by Colima's own dnsmasq, hence DNS on **5300** (`port 5300` line in `/etc/resolver/*`).
- Caddy sees the VM gateway, not real client IPs, so IP allowlists do not work. Routes default to basic auth.
- `HOST_IP` is the IP dnsmasq answers with. `./setup.sh` re-detects it; reserve IPs in the router DHCP so the other Mac's resolver stays valid.
- Caddy admin API (`:2019`) is reachable by any container on the `mac-admin` network. Only attach trusted containers.
- The panel can run any command as your user. The admin password is effectively shell access; keep it in `.env` only.
- Services get the PATH captured by `agent/install.sh`. After installing new tools (new node/python version), re-run it.
- Apps that check the Host header (Deployer) need the route's Host header set, e.g. `localhost:8765`.
