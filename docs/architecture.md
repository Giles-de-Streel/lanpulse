# Architecture

```
┌──────────────────────────── lanpulse machine (/opt/monitor) ────────────────────────────┐
│                                                                                         │
│  Uptime Kuma :3001 ── checks every 60 s, alerts (ntfy), public status page "dashboard"  │
│        │ status-page API (no login)                                                     │
│        ▼                                                                                │
│  lanpulse-collector ── every 30 s: SOURCES → snapshot → PUBLISHERS                      │
│        │ file publisher                          └── http / gist / … (optional, cloud)  │
│        ▼                                                                                │
│  data/snapshot.json ◄── lanpulse-web (Caddy) :80/:8080 (+ :443 HTTPS) serves web/ + data/│
│                                                                                         │
│  NetAlertX :20211 (device discovery)   Speedtest Tracker :8765 (ISP speed history)      │
│  lanpulse-tools.service (host) ◄─Unix socket─ collector /api/tools: Tools page tests    │
└─────────────────────────────────────────────────────────────────────────────────────────┘
          ▲ LAN / tunnel                                    ▲ HTTPS
   wall screen (kiosk), phones, PCs              GitHub Pages copy of web/ reading a cloud snapshot
```

## Design choices

- **Proven tools under a thin layer.** Uptime Kuma does the checking and alerting. lanpulse adds the friendly view, portability and publishing. You can still use each tool directly.
- **One data contract.** Everything goes through `lanpulse.snapshot/1`. The dashboard doesn't know about Kuma, and the collector doesn't know about the dashboard.
- **Local first.** No account, cloud or internet is needed for the lanpulse machine to work. Cloud publishing is opt-in, per publisher.
- **No build steps.** The dashboard is plain ES modules and CSS. The collector is one stdlib-only Python file. Both are easy to read and change.
- **Config as files.** Monitors live in CSVs (`kuma-apply.sh`), settings in `/opt/monitor/lanpulse.env` and `.env`. Secrets never go in git.

## Adding a source (collector)

```python
def source_my_thing():
    return {"groups": [{"name": "My thing", "items": [
        {"id": "x1", "name": "Widget", "kind": "custom", "status": "up"}]}],
            "extras": {"widgets": 1}}
SOURCES["my-thing"] = source_my_thing
```
Then set `LANPULSE_SOURCES=uptime-kuma,my-thing` in `lanpulse.env`.

## Adding a publisher (collector)

```python
def publish_my_cloud(snap, body):   # body = JSON bytes
    http("https://…", method="PUT", data=body, headers={...})
PUBLISHERS["mycloud"] = publish_my_cloud
```
Then set `LANPULSE_PUBLISHERS=mycloud`.

## Adding a dashboard data source

```js
PROVIDERS.mything = {
  label: "My thing", help: "Where it reads from",
  fields: [{ key: "token", label: "Token", secret: true }],
  load: async (cfg) => (await fetch("https://…", { headers: { Authorization: cfg.token } })).json(),
};
```

## lanpulse machine scripts

| Script | Purpose |
|---|---|
| `setup.sh` | install or upgrade the whole lanpulse machine (safe to re-run) |
| `kuma-apply.sh [--prune] site.csv` | CSV → Uptime Kuma monitors (matched by name, history kept) |
| `kuma-export.sh` | Uptime Kuma → CSV |
| `kuma-statuspage.sh "Title"` | public status page from monitor groups (the collector's input) |
| `kuma-ntfy.sh [--test]` | ntfy phone alerts on every monitor |
| `kiosk-setup.sh [user] [url]` | auto-login wall screen |
| `backup.sh` | nightly data tarball (cron) |

## The lanpulse machine API (`/api`, collector)

Caddy passes `/api/*` to the collector and refuses it from outside private addresses. "Admin" means
signed in with the administrator password (an HttpOnly session cookie).

| Endpoint | Who | What |
|---|---|---|
| `GET /api/session` | anyone | is an admin password set, is this browser signed in |
| `GET /api/whoami` | anyone | the viewing device's address, so the clock can name "Your device" from the device list |
| `POST /api/admin/setup`, `/api/login`, `/api/logout`, `/api/admin/password` | anyone / admin | create the password, sign in and out, change it |
| `GET /api/settings`, `POST /api/router` | admin | lanpulse machine settings and the router login (`config/settings.json`, never served) |
| `GET`/`POST /api/network` | admin | this network: rename, device list, forget, confirm/reject, Wi-Fi scan and join |
| `POST /api/device/name` | admin | name a device found on the network |
| `POST /api/device/identify` | anyone on the LAN | "Identify now": queue `{mac}` in `config/identify-now.json` and start a netcheck run (once a minute per device) |
| `POST /api/presence` | anyone on the LAN | "Which one is it?": one ARP sweep by the tools service, `{t, present: [{ip, mac}]}` (shared for 4 s) |
| `GET /api/walk/ping`, `GET /api/walk/down?mb=N`, `POST /api/walk/up` | anyone on the LAN | walk test: latency, download (up to 200 MB of random data, not compressed), upload (read and thrown away, up to 64 MB a request) |
| `GET /api/walk`, `POST /api/walk/result` | anyone on the LAN | walk test results, kept in `config/walk.json` (last 500 per network), each with the tester's IP and MAC so several devices can walk at once |
| `POST /api/walk/turn` | anyone on the LAN | `{token, device}` takes the speed-test turn (45 s lease), `{token, done: true}` gives it back; two tests at once would share the link and each measure about half |
| `POST /api/walk/delete`, `POST /api/walk/edit` | admin | delete `{id}`, `{device: MAC or IP}` or `{all: true}`; edit `{id, spot, device}` |
| `GET /api/logs?days=1\|7\|30` | anyone on the LAN | the Logs page timeline (`collector/logs.py`): Kuma status changes and hourly latency, lanpulse check changes, network-check readings (`config/logs-readings.jsonl`, 31 days), speed tests, first-seen devices, walk tests |
| `POST /api/floorplan/upload?name=` | admin | a floor plan picture as raw bytes (PNG/JPEG/WebP/GIF by content, up to 12 MB), `{id}` |
| `GET /api/floorplan/img/<id>` | anyone on the LAN | the picture |
| `POST /api/floorplan/rename`, `POST /api/floorplan/delete` | admin | `{id, name}` / `{id}` (delete also drops its pins) |
| `POST /api/floorplan/pin` | anyone on the LAN | `{key: "p:<place>" or "n:<node MAC>", plan, x, y}` (0-1), or `{key, remove: true}` |
| `POST /api/device/place` | anyone on the LAN | `{mac, place}`: where a device is ("Laundry room"; "" clears it), kept in settings `device_places`, shown as `extras.device_places`. Only a label, so no sign-in |
| `GET /api/helper/wifi-scan.ps1` | anyone on the LAN | the Windows laptop scan helper (`collector/wifi-scan.ps1`) with this machine's address filled in |
| `POST /api/airspace/report` | anyone on the LAN | a laptop's scan (up to 2 MB), checked field by field, saved as `config/airspace-reports/<network>--<computer>.json`; shown as `extras.airspace_reports`. With `spot`, also kept in `config/spot-scans.json` and shown as `extras.spot_scans` |
| `POST /api/airspace/report/delete` | admin | `{id}`: forget one laptop's scan |
| `GET`/`POST /api/alerts` | admin | the Alerts page: on/off per watched device and check, new-device alerts, watch / stop watching |
| `POST /api/alerts/test` | admin | send a test push to each ntfy topic |
| `GET`/`POST /api/https` | admin | HTTPS on/off: reloads the web server with `box/caddy/http.caddy` or `https.caddy` through its admin socket (`caddy-ctl/admin.sock`), saves the choice as `caddy-ctl/https-on` |
| `GET /api/tools`, `POST /api/tools/run\|poll\|stop` | anyone on the LAN | the Tools page |
| `GET`/`POST /api/os-update` | admin | operating system updates: `{action: check\|install\|restart}` runs `scripts/os-update.sh` as the transient unit `lanpulse-os-update` (Mint: `mintupdate-cli`), progress in `config/os-update.json` and `.log` |
| `POST /api/wifi/live` | anyone on the LAN | Wi-Fi page live placement check: ask the router every minute for 15 minutes (`{stop: true}` ends it) |
| `POST /api/display` | the lanpulse machine's own screen, or admin | sleep the lanpulse machine's display until a key is pressed (backlight to 0; `xset dpms` without one) |

## Changes the host carries out

The collector runs in a container and can't touch Uptime Kuma's database, the network or the screen.
For those it writes a request to `config/requests/<id>.req`; a systemd path unit starts
`netswitch.py` (root, on the host), which writes `<id>.res`, and the collector waits for it.
Request types: `rename`, `monitors` (a network's device list), `alerts` (mute/unmute monitors, `watch`
adds devices, `unwatch` removes them), `forget`, `confirm`, `reject`, `split`, `wifi_scan`, `wifi_join`
`display` (screen off/on), `alert_details` (see below) and `identify` ("Identify now": queues the device, starts netcheck; a request
that arrives mid-run makes netcheck start one more run when it finishes).

Alert switches live in `config/alerts.json`: `muted_monitors` (netswitch: no notification attached, and
the collector leaves them out of the snapshot, so they don't show on the dashboard), `checks_off` and
`new_devices` (collector, read by `alerts.py`).

Phone alerts with details: Uptime Kuma's own ntfy push only carries the monitor's name and "no reply".
Every couple of minutes, when something changed, the collector sends `alert_details` {monitor id: text}
(place, floor plan, connection and last signal, walk test at that place, address, MAC, site, dashboard
link); netswitch keeps it as a `lanpulse-where` tag on each monitor and turns on Kuma's ntfy template
(`ntfyUseTemplate`), which prints the tag under the message. Kuma reads tags and notification settings
when it sends, so this needs no Kuma restart. A template someone wrote themselves is left alone.

The Tools page (`?view=tools`: ping, traceroute, DNS, ARP table and more) is described in
[network-tools.md](network-tools.md).

The `kuma-*` scripts edit Uptime Kuma's SQLite database directly while Kuma is stopped for a few seconds, and they back it up first. Kuma has no supported REST API for this. If a future Kuma version changes its schema, these scripts are the place to update.
