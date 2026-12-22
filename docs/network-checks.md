# Network checks and router adapters

lanpulse looks at the network itself as well as individual devices. Nothing here assumes a particular brand of router or mesh.

## netcheck (built in, needs no passwords)

`collector/netcheck.py` runs on the lanpulse machine every 10 minutes (systemd `lanpulse-netcheck.timer`) and writes `data/netcheck.json`. The collector's `netcheck` source shows the results in a **Network health** group.

| Check | Looks for | Tool |
|---|---|---|
| DHCP servers | a second router or mesh unit in router mode handing out addresses | `nmap broadcast-dhcp-discover` |
| Router layout (NAT) | double NAT (two routers in a row on site) and carrier-grade NAT (100.64/10, 192.0.0/24 464XLAT) | `traceroute`, plus the router's UPnP WAN address |
| Ports open to the internet | ports opened automatically by cameras, consoles, NAS boxes | `upnpc -l` |
| Connection to router / internet | packet loss and jitter | `ping` |
| Name lookups | DNS failures and slow answers; the DNS servers in use are shown under the Name lookups pie in the banner | `dig`, `resolvectl` |
| Public IP | the current address and when it changes | api.ipify.org (the only outside call) |
| Wi-Fi airspace | each visible network name (bands, channels, security), channel congestion per band (measured airtime when access points report it, otherwise estimated from neighbours, with 2.4 GHz partial overlap), only flags channel problems when neighbours are actually heard, old/open security, look-alike and new access points, 6 GHz when the adapter supports it | `iw scan` with the lanpulse machine's Wi-Fi adapter |
| Internet speed | latest Speedtest Tracker result vs this site's 14-day normal; warns on two slow tests in a row or failing tests | Speedtest Tracker database (read-only) |
| Devices | online, new (last 24 h) and unidentified devices | NetAlertX database (read-only) |
| Internet uplink | cellular signal (band, bars, RSRP, SINR) and gateway restarts, for 5G/LTE home internet gateways that publish it without a login (T-Mobile so far; add probes to `UPLINKS`) | gateway local API |

Statuses: `up`, `warn` (needs a look: the dashboard stays usable, amber), `down`, `unknown`.
Each check can be turned off with `NETCHECK_<NAME>=0` in `lanpulse.env`, where the tuning settings also live.

For trustworthy results, plug the lanpulse machine into the main router with a cable. A Wi-Fi-connected lanpulse machine can still do everything except it measures its own Wi-Fi link too, so the dashboard says so.

## router adapters (optional, need a router login)

**Easiest:** open the dashboard on the local network, sign in as administrator (the **Admin** button at the top of every page, or the small Admin link on the wall screen, which turn solid teal with a tick once you are signed in; the first visit creates the password) and use **Connect your router** (choose the type, enter the password, Test, Save). It is saved in `/opt/monitor/config/settings.json` (root-only, never served or shown again) and takes priority over `lanpulse.env`. The form only works from private addresses and is hidden on the wall-screen (kiosk) view and on GitHub Pages.

Alternatively set `ROUTER_TYPE`, `ROUTER_URL`, `ROUTER_USER` and `ROUTER_PASS` in `lanpulse.env` (root-only file). The adapter adds:

- a **Network equipment** group: each router, mesh node, AP or switch, with its backhaul or uplink (wired, or Wi-Fi band and signal), flagged when the signal is weak;
- `link` on each dashboard tile whose monitor target matches a router client: `Wired`, or `5 GHz · Hall node · -61 dBm · 433 Mbps`;
- a **Wi-Fi signal of devices** check in Network health: devices below -80 dBm (poor) are flagged with names and advice, -70 to -80 dBm counts as weak but usable;
- detail panels listing every client by connection type, weakest signal first.

| `ROUTER_TYPE` | Covers | Status |
|---|---|---|
| `asus` | ASUS stock firmware, AiMesh, ZenWiFi | experimental, endpoints follow the open-source asusrouter project |
| `openwrt` | OpenWrt / LuCI (ubus JSON-RPC); list several AP URLs | |
| `unifi` | UniFi OS consoles and the classic controller | |
| `tmobile` | T-Mobile Home Internet gateways (Arcadyan, Sagemcom, Nokia), local /TMI/v1 API, admin password from the T-Mobile app | tested on Arcadyan TMO-G5AR 1.00.06: wired vs Wi-Fi and signal; this firmware does not report the band per device. Only the client list is read, never the Wi-Fi password, GPS or SIM details the API also exposes |

Adding another: write `router_<name>(url, user, pw)` in `collector.py` that returns the normal form documented above `ROUTERS`, and add it to `ROUTERS`. Good candidates: TP-Link Omada, eero (cloud API), MikroTik (REST), Netgear Orbi, pfSense/OPNsense, and SNMP for managed switches (LLDP neighbours, port speed).

## Administrator sign-in

Settings changes (such as the router connection) need an administrator sign-in. The first time anyone signs in on a lanpulse machine, the dashboard asks them to create the administrator password (at least 8 characters). Only a salted PBKDF2 hash is stored, in `/opt/monitor/config/settings.json`. Sessions last 12 hours; sign-ins started from the wall screen return to it after 10 minutes without use. After 5 wrong passwords, sign-in pauses for a minute.

Forgot the password? On the lanpulse machine: `sudo rm /opt/monitor/config/settings.json && cd /opt/monitor && sudo docker compose restart lanpulse-collector`. This also removes the saved router login, so you'd reconnect the router afterwards.

## Detail pages

The **Devices**, **Wi-Fi signal**, **History**, **Tools** and **Network diagram** buttons under the banner open full pages.
Devices and Wi-Fi signal are
not shown as tiles or counted as issues on the dashboard, because both change constantly; the snapshot
still carries them as low-priority items for other consumers. The pages are
(`?view=devices`, `?view=wifi`). In a normal browser they open in a new tab; on the wall screen
they open in place with a Back button and return by themselves after 5 minutes.

- **Devices**: every device the device finder has seen, joined (by MAC, else IP) with the router's
  client list for connection type, access point and signal. Search, filters (online, new, offline,
  wired, Wi-Fi, weak signal, unnamed) and sortable columns. It opens on the devices online now;
  `?show=all` (the "All devices, including offline" link under the device column) opens on everything.
  A **Network tools** button opens the Tools page.
  - **Group alike devices** (on by default, saved per browser) folds devices that look the same into
    one row with a count, e.g. five *“Blink-Device”* or three *Probably smart-home gadget (Espressif)*.
    Click the row to list them. Rows match on the name without an ID-like ending ("echoshow-bf0c…")
    and the same maker, or on the same guess and maker. Names you gave yourself are never folded,
    and searching shows every row.
  - **Identify now** (end of the clues line, on the lanpulse machine) asks that device again straight
    away instead of waiting for its weekly re-check: open telltale ports, certificate, web page, SNMP,
    NetBIOS and the nmap fingerprint. The answer arrives in about a minute; the tooltip says when it
    was last asked. Telltale ports: 62078 iPhone/iPad/Apple TV, 8060 Roku, 1400 Sonos, 8008+8009
    Chromecast/Google TV, 55442/55443 Amazon Echo (Yeelight on other makers), 8123 Home Assistant,
    6668 Tuya, 6053 ESPHome, 9999 Kasa, 9100/631/515 printer, 32400 Plex, 554 camera, 548 Mac,
    3389 Remote Desktop, 445 file sharing; 7000, 1883/8883, 22 and 23 are listed as clues only.
  - **Which one is it?** (on the lanpulse machine) sweeps the network every 5 seconds (one ARP sweep, which every
    connected device answers, even ones that ignore ping) for up to 20 minutes. A device you unplug
    shows under **Gone** after two missed sweeps (about 10 s); one you switch on shows under **Just
    connected**. Battery cameras also appear when they wake. On a lanpulse machine without the sweep
    it falls back to the device finder's scans (minutes).
- **Wi-Fi signal**: every Wi-Fi client ranked weakest first, rated Excellent (≥ −50 dBm), Good (to −67),
  Fair (to −70), Weak (to −80) or Poor, with a per-access-point summary when there is more than one.
  Columns: device, IP address, MAC address, access point, signal and rating, all sortable; search matches
  the MAC too. Band and link-speed columns appear only when the router reports them.
  **Placement** columns judge the last 24 hours rather than one reading, for deciding where a camera,
  sensor or access point goes: a sparkline of the signal (dashed line = −70 dBm), its typical level,
  how weak it regularly gets (*dips to*, the 10th percentile), and a verdict (*Good spot*, *OK*,
  *Poor spot*) with the reason: dips below −75 dBm, a swing of ±5 dB or more around its own level, or
  dropping off the router's list twice. One-off spikes are filtered out first (a Hampel filter; the
  filter and the drift-removed swing measure come from [RavenScope](https://github.com/tmanish/raven-scope)'s
  `dsp.py`, MIT). Mesh points with a Wi-Fi backhaul get the same treatment in a **Mesh backhaul** table.
  The readings (48 h per device) are kept in `config/wifi-quality.json` by `collector/wifiquality.py`.
  **Live placement check** asks the router every minute instead of every `ROUTER_INTERVAL` for
  15 minutes, so a camera can be tried in a few spots (give each about 5 minutes). Routers report signal
  strength (RSSI) only, not channel state information (CSI), so this measures the link, not movement.

**Wi-Fi walk test** (`?view=walk`; the main page has a **Walk test** button, **Walk test results** once there are some, also on the wall screen): open it on a phone or laptop,
carry it to each spot, name the spot and press **Test here**. About 15 seconds: latency (12 tiny requests, median
and jitter), download and upload (two streams, 5 s each) between that device and the lanpulse machine, plus the
router's signal reading for that device. Each test asks the router for a fresh reading as it starts and waits
for it (up to 75 s) before saving, so a spot never gets the previous spot's reading; if none comes, the result
says "earlier reading" and the signal isn't counted. Rating: good = 100 Mbps or more and −67 dBm or better,
poor = under 25 Mbps or below −75 dBm; latency only counts above 150 ms, since phones add 20–40 ms to save power.
This measures the device's own Wi-Fi link, so a newer phone or laptop shows what the Wi-Fi can do at that spot,
not what the lanpulse machine's older adapter can. Results are kept for everyone in `config/walk.json` (last 500);
removing them needs the administrator sign-in. Nothing to install.

**Places**: say where each device is ("Laundry room", "Garage"). 📍 next to a device's name (main page device
list, Devices page, device details on the network diagram) opens *Where is it?*: tap a place you already have,
or type a new one. On the walk test page (now *Places and Wi-Fi walk test*, button **Places & walk test** on
the main page once there are any, wall screen included) each place has a card with its latest walk test and the
devices there, with their signal now; **+ Add a device here** opens a searchable list to tap devices in or out,
and every finished test offers *Which devices are in …?*. Walk-test spots and device places share one list
(matched ignoring capitals). Places are kept in settings `device_places`; anyone on the network can set them
(they're only labels). The Devices page has a sortable Place column, and search finds devices by place.
Each device on a place card also shows its band, access point and the last 24 hours of signal (with the
Wi-Fi signal page's placement verdict).

Walk-test results, places and laptop scans belong to the network the lanpulse machine is on (`config/network.json`
id), so taking it to another site starts with empty lists and coming back brings yours back.

**Floor plan** (`?view=floorplan`; **Floor plan** button on the main page once there is one, wall screen
included): add a picture of the building per floor or area (a phone photo of the fire-exit plan, a drawing, a
map screenshot for outside; big photos are shrunk to 2400 px in the browser first; PNG, JPEG, WebP or GIF, checked
by content, up to 8 pictures, administrator sign-in). No plan to hand: **✏️ Sketch the rooms** draws one
in the page (drag a box per room, snapped to a grid, tap to name or remove, street side written along the
bottom; each named room becomes a pinned place when saved), or **📷 Take a photo** opens the phone camera
for a paper sketch or the fire-exit plan on a wall. **Arrange pins**: pick a place or a router / mesh node
(from the router login), tap the picture where it is, drag pins to move them. Pins are coloured by the worst
of the place's walk test, the best 2.4 GHz signal a laptop heard there and its devices' signal now (nodes: online,
wired or Wi-Fi backhaul strength); grey means nothing measured yet. Tap a pin for its place card, or for a node,
how many devices it serves and which are weak. Pins need no sign-in. Kept per network in settings
`floorplans`, pictures in `config/floorplans/`.

**Laptop walk mode**: `wifi-scan.ps1 -Walk` (command on the walk-test page) asks for each spot's name, scans,
shows your own access points there in green / yellow / red, and sends the scan with the spot (`-Spot "name"`
does one). The place card then says *Heard here by <laptop>* with the strongest signal from each router /
mesh node per band (BSSIDs matched to the router's node MACs). Kept in `config/spot-scans.json` (last 600).
Useful for outdoor cameras: their small 2.4 GHz radios need roughly −67 dBm or better from some node.

**Scans from a Windows laptop**: the lanpulse machine's own adapter hears 2.4 and 5 GHz only. On the Wi-Fi
airspace page, *Scan from a Windows laptop* gives a one-line PowerShell command
(`irm http://<lanpulse>:8080/api/helper/wifi-scan.ps1 | iex`) that asks the laptop's adapter to scan
(6 GHz, Wi-Fi 6/7, channel width, load and security from the beacons) and sends the result to the lanpulse
machine. The page then has a **Heard by** switch, and marks access points the lanpulse machine doesn't hear.
`-Every 30` repeats it from a per-user scheduled task, `-Remove` stops that, `-Show` only lists what it hears.
Reports are kept per computer in `config/airspace-reports/` and shown for 14 days. No administrator rights
needed; Windows 11 needs *Let desktop apps access your location* turned on. Phones can't do this: Apple and
Android don't let web pages scan.

**⬇ CSV** on the Devices, Wi-Fi signal and History pages downloads what is shown, after search, filter
and sort, as a spreadsheet file. The button is hidden on the wall screen.

The device column on the main page has its own search box (name, IP, MAC, maker, access point). The lanpulse machine
keeps what you type across the 30-second refreshes.

## Network tools page

The **Tools** button under the banner (`?view=tools`) runs ping, traceroute, MTR, nslookup, dig, the
ARP table, ARP scan, port checks, nmap, TLS cipher checks, whois, web checks and Wake-on-LAN from the lanpulse machine. No sign-in is needed.
See [network-tools.md](network-tools.md).

## Network diagram page

The **Network diagram** button under the banner (`?view=diagram`) draws internet, router, switches and access
points, and the devices on each, with a short description in words. Solid lines are cables, dashed lines are Wi-Fi, dotted lines
are connections the router doesn't report. Click the internet, a box or a device for its details and links to it on
the Wi-Fi signal, Devices, History and Tools pages; the **By Wi-Fi** and **By cable** headings open those lists.
`?view=devices`, `?view=wifi` and `?view=history` accept `&q=…` to open with a search filled in.
It uses the router adapter's equipment and connection types (`extras.topology`, `extras.clients`); without one, every
device is drawn on the router. A device behind a switch the router can't identify is drawn on the router too.

## History page

The **History** button under the banner (`?view=history`) shows the last 24 hours, 7 days or 30 days:

- Summary: number of outages, total downtime, longest outage, and the share of all checks that succeeded.
- Uptime by check, worst first, with a strip of hourly (24 h) or daily squares. Amber squares mean some
  checks failed but recovered on retry before counting as an outage.
- What happened: every outage and recovery (with how long it lasted) from Uptime Kuma, plus changes
  in lanpulse's own network checks. Devices and Wi-Fi signal are left out because they change constantly.
- Speed tests and devices first seen in that period.

The collector reads Uptime Kuma's summary tables (`stat_daily`, `stat_hourly`) and status-change
heartbeats every 10 minutes (`HISTORY_EVERY`, seconds) from a temporary copy of `kuma.db` and its WAL,
and keeps its own change log in `data/history-changes.json` (90 days). Everything goes into the
snapshot as `extras.history`. Kuma's daily buckets start at midnight UTC.

## Alerts page (admin view)

**Choose what sends alerts** in the admin view opens `?view=alerts` (administrator sign-in needed).
It lists everything that can send a phone alert, each with an on/off switch that takes effect at once:

- **Watched devices and checks**: every Uptime Kuma monitor on this network's list, plus the lanpulse machine's own
  services, grouped as on the dashboard. On = shown on the dashboard, with Kuma's default
  notifications attached. Off = no notification attached (no phone alert) and left out of the
  dashboard and its banner; Kuma keeps checking it quietly, so switching it back on brings it straight
  back with its history.
  **Stop watching** (click twice to confirm) removes the check from this network's list, so its tile
  leaves the dashboard, and the device moves back to the list below. The lanpulse machine's own checks can't be
  removed. Kuma restarts for a few seconds.
- **Network health and new devices**: lanpulse's own alerts: each network health check, the lanpulse machine's
  disk and power, and **New devices joining the network** (one message listing first-time devices).
  Off here only stops the phone alert; the tile stays on the dashboard.
- **Other devices on this network**: devices the device finder has seen that aren't watched yet.
  Switching one on adds it to this network's watch list (ping every minute) with alerts on. Kuma
  restarts for a few seconds to add it.

Each section has **All on** and **All off** buttons (they act on what the search box shows).

How it is stored: `config/alerts.json` keeps `muted_monitors` (Kuma monitor ids, written by
`netswitch.py` on the host), and `checks_off` and `new_devices` (written by the collector, read by
`alerts.py`). Switching a Kuma monitor edits its `monitor_notification` rows while Kuma keeps running:
Kuma looks notifications up when it sends one. Rebuilding a device list, `kuma-apply.sh` and
`kuma-ntfy.sh` all leave muted monitors without notifications. `LANPULSE_ALERTS=0` in lanpulse.env
still turns off all of lanpulse's own alerts at once.

## Phone alerts (admin view)

The admin view has a **Phone alerts** card with links to the free ntfy app (Google Play, F-Droid,
App Store), the topic and server to subscribe to (read from Uptime Kuma's ntfy notification), a Copy
button, and **Send a test alert**. The topic is shown only to a signed-in administrator, because on a
public ntfy server anyone who knows the topic can read the alerts.

### lanpulse machine restarts

The lanpulse machine can't check anything while it is off or restarting, so a reboot, crash or power cut would
otherwise leave only a silent gap. On start-up the collector compares the machine's boot time
(`/proc/stat`, shared with the host) with the one it saved last time; if it changed, the History
timeline gets a "lanpulse machine restarted" entry saying how long monitoring was paused (time since the
last snapshot before the reboot). Gaps over 15 minutes are flagged as a possible power cut or switch-off.
Restarting only the collector (updates) is not logged.

## Facts under the pies

Under Router: its address and model (model needs a router adapter). Under Internet: the public address and the
provider (from the uplink check, otherwise the last speed test). Under Name lookups: the DNS servers in use.
Anything not known is left out.

## Clock

An analogue clock sits to the right of the Router / Internet / Name lookups pies. The status banner shows the date and time of the device viewing the page (ticking) and whether that
clock matches internet time. Below it is the lanpulse machine's own time and whether *its* clock matches
internet time. Browsers can't use NTP, so every network check the lanpulse machine queries public NTP servers
(`NETCHECK_NTP_SERVERS`, default time.cloudflare.com, time.google.com, pool.ntp.org, time.nist.gov,
time.windows.com; `NETCHECK_NTP=0` turns it off) and records its own offset in `extras.time`. The page
compares the PC with the server through the HTTP `Date` header (1-second resolution), so a PC within
about 2 s counts as matching. Hover a server name for its answer time and offset.

## Display options

These are in the header and remembered per browser (in localStorage), so the wall screen keeps its own
choices. A URL parameter overrides the saved choice, which is handy for the kiosk URL:

| Switch | Choices | URL parameter | Saved as |
|---|---|---|---|
| Light / Dark | light, dark | `?theme=light` or `?theme=dark` | `lp-theme` |
| Text size (A A A) | small, normal, large | `?size=s`, `m` or `l` (an old saved `xl` becomes large) | `lp-size` |
| ◐ Contrast | black and white with deeper status colours, in either theme | `?contrast=high` or `?contrast=normal` | `lp-contrast` |

## Wall screen fits the screen

The wall screen never scrolls. When everything doesn't fit, it steps down until it does: smaller
(compact) tiles, then mini tiles with every group still shown, then healthy groups folded into one-line
summaries ("Network health: all 11 working"), then all healthy groups merged into one line. Groups
with a problem always stay full size and come first; if even they don't fit, they rotate in pages.

## Wall screen pause

On the wall screen a **⏸ Pause** button stops refreshing, paging between groups, and reloading after a
deploy, so someone can read the screen or use a detail page. It shows how many minutes are left and
resumes by itself after 10 minutes, so a forgotten pause can't leave the screen frozen.

## Sleep button

**☾ Sleep** on the main page turns the screen off until a key is pressed (a click or tap also wakes it).
On the lanpulse machine's own screen (the wall screen, which opens `localhost`) the lanpulse machine also turns its built-in
panel's backlight down to 0, and back to the level it had when a key or click wakes the page.
`POST /api/display` only accepts that from the lanpulse machine itself or a signed-in administrator. On any other
computer the button only turns that browser window black; it never touches the lanpulse machine's screen.
The backlight is used rather than `xset dpms force off` because switching the display off froze the
Intel test laptop (HD 620) now and then. Only a lanpulse machine without a backlight (an external monitor) uses
DPMS, which needs an X display (not Wayland); there moving the mouse also wakes the display.

## Wall screen updates itself

The wall screen checks the page files' version tags (ETag) every minute and reloads itself when they
change on two checks in a row, so deploying new page files needs no browser restart (about 2 minutes).
Only the wall screen does this; normal browser tabs and the admin view are left alone.
