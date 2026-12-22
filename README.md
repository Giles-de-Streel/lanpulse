# lanpulse

**At-a-glance network status for small sites: home, office, church, club or classroom.** Green means working, red means not responding. Anyone can read it, and it alerts your phone when something drops.

lanpulse turns a spare laptop or mini-PC into a lanpulse machine. It wraps proven open-source tools ([Uptime Kuma](https://github.com/louislam/uptime-kuma), [NetAlertX](https://github.com/jokob-sk/NetAlertX), [Speedtest Tracker](https://github.com/alexjustesen/speedtest-tracker)) with a friendly dashboard. Data stays on your network by default, and you can publish it to the cloud when you need to.

**[Live demo](https://giles-de-streel.github.io/lanpulse/)** (uses sample data)

## How it works

```
 checks            collector                 publishers              dashboard (this repo's web/)
 Uptime Kuma ──►  builds a snapshot  ──►  file (local, default)  ──►  served by the lanpulse machine :8080
 (more later)     lanpulse.snapshot/1      http PUT / Gist / …   ──►  GitHub Pages or any host,
                                                                       reading a snapshot URL
```

- **Snapshot:** one small JSON document describing every check. See [docs/snapshot-schema.md](docs/snapshot-schema.md). Anything that can read or write this format can join in.
- **Data sources** (dashboard side, [`web/providers.js`](web/providers.js)): *local lanpulse machine*, *snapshot URL* (any cloud), *demo*.
- **Publishers** (lanpulse machine side, [`collector/collector.py`](collector/collector.py)): *file* (always on), *http* (WebDAV, Nextcloud, S3/R2 presigned URL, webhook), *gist* (GitHub Gist).
- **Sources** (lanpulse machine side): *uptime-kuma*. The collector is designed for more: NetAlertX devices, speed tests, SNMP, Home Assistant.

Local-only is the default. Nothing leaves the lanpulse machine unless you turn on a publisher. See [docs/cloud-options.md](docs/cloud-options.md).

**Take it anywhere.** Plug the lanpulse machine into another network and it notices: it recognises each network by its router, points device discovery at it, and switches to that network's own device list, router login, baselines and history (a starter list the first time). Find it at `http://lanpulse.local` whatever address it gets. See [docs/moving-networks.md](docs/moving-networks.md).

**Runs in containers.** The lanpulse machine runs Uptime Kuma, NetAlertX, Speedtest Tracker, the collector and the Caddy web server as Docker containers. Each brings its own runtime (Node.js, PHP, Python), so the only thing the computer needs is Docker. The same setup works on Mint, Ubuntu, Fedora, openSUSE and Arch, and every image is pinned to an exact version in [`box/docker-compose.yml`](box/docker-compose.yml), so every lanpulse machine runs identical software. Each app keeps its data in its own folder under `/opt/monitor`, which is what the backups copy. The parts that need the network hardware or the operating system run directly on the host: Wi-Fi scans, the DHCP listener, moving between networks, and the scheduled checks.

**Network health, not just device pings.** The lanpulse machine also checks for rogue DHCP servers, double NAT, ports opened to the internet by UPnP, packet loss, DNS, public IP changes, the Wi-Fi airspace and new devices, with no router password needed. Optional router adapters (ASUS/AiMesh, OpenWrt, UniFi) add wired / 2.4 / 5 / 6 GHz, access point and backhaul details. See [docs/network-checks.md](docs/network-checks.md).

## Quick start (on the lanpulse machine)

Tested on Linux Mint 22.3 Xfce on a Dell Latitude 7380 (4 GB RAM). The setup scripts are written for any systemd-based Linux with apt, dnf, zypper or pacman: Debian, Ubuntu and Mint, Fedora and RHEL-like distros, openSUSE, and Arch. They pick the right package names and use whatever firewall (ufw or firewalld) and login manager (LightDM, GDM or SDDM) the distro has. Only Mint has been tested on real hardware so far; the package names are checked on all five families.

```bash
git clone https://github.com/Giles-de-Streel/lanpulse.git
sudo lanpulse/box/setup.sh
```

1. Open `http://<machine>:3001` and create the Uptime Kuma admin account. Until you do, anyone on the LAN can claim it.
2. List your devices in a CSV file (see [examples/monitors/example.csv](examples/monitors/example.csv)), then load it:
   `sudo /opt/monitor/scripts/kuma-apply.sh my-site.csv`
3. Name the site: `sudo /opt/monitor/scripts/kuma-statuspage.sh "My Site network status"`
4. Open the dashboard at `http://<machine>` (or `:8080`). To encrypt the passwords typed into it, turn on HTTPS in the admin view (**Encrypted connection**), see [docs/https.md](docs/https.md).

Optional steps:

| Command | What it does |
|---|---|
| `sudo /opt/monitor/scripts/kuma-ntfy.sh` | Phone push alerts through [ntfy](https://ntfy.sh). Subscribe to the topic it prints |
| `sudo /opt/monitor/scripts/kiosk-setup.sh` | Wall screen: a non-admin user logs in automatically and shows the dashboard full screen |
| `sudo /opt/monitor/scripts/kuma-export.sh > my-site.csv` | Save monitors edited in the web UI back to CSV |
| `sudo /opt/monitor/scripts/kuma-apply.sh --prune other-site.csv` | Replace the current network's device list from a CSV (the admin view can do this too) |

Keep your site CSVs somewhere private (your own repo or the lanpulse machine). They describe your network.

## What `setup.sh` does

- installs Docker from the distro's own packages, keeping an existing Docker (for example docker-ce) if there is one, plus CLI tools: nmap, arp-scan, mtr, iperf3, wavemon, speedtest-cli, snmp, smartctl, whois. A tool the distro doesn't package is skipped
- runs the stack in `/opt/monitor`

  | Service | Port |
  |---|---|
  | Uptime Kuma | 3001 |
  | lanpulse dashboard | 80 and 8080 (443 and 8443 when HTTPS is on) |
  | NetAlertX | 20211 |
  | Speedtest Tracker | 8765 |
  | collector | none |

- disables sleep, suspend and the lid switch. On Debian-style GRUB setups it also makes the boot menu always visible, so an older kernel is one keypress away
- opens the dashboard ports in ufw or firewalld, if either is running
- adds a nightly data backup to `/opt/monitor/backups` (keeps 14)
- installs OS updates nightly (kiosk setup) and reboots at 04:15 only when an update needs it
- pins every container image to a tested version and caps container and system logs
- runs a heartbeat every 5 minutes when `LANPULSE_HEARTBEAT_URL` is set (see below)
- gives the admin view an **Alerts** page (`?view=alerts`) with an on/off switch for every watched device (off also hides it from the dashboard), each network health check and new-device alerts, plus **Stop watching** and a way to start watching other devices (see [docs/network-checks.md](docs/network-checks.md#alerts-page-admin-view))
- gives the admin view an **Operating system updates** card: check for updates, install them (Linux Mint through `mintupdate-cli`, other distros through their package manager, keeping locally changed config files) and restart when an update needs it. Updates also install by themselves nightly
- puts a **☾ Sleep** button on the main page: on the lanpulse machine's own screen it turns the laptop panel's backlight off until a key is pressed; elsewhere it just blanks that browser (see [docs/network-checks.md](docs/network-checks.md#sleep-button))
- shows one **Admin** button on every page (solid teal with a tick once signed in); the admin view holds the lanpulse machine's settings, including the dashboard's data source
- runs `lanpulse-tools.service` for the dashboard's **Network tools** page (`?view=tools`, the Tools button on the main page). It offers ping, traceroute, MTR, nslookup, dig, the ARP/neighbour table, ARP scan, port check, nmap, TLS ciphers (nmap ssl-enum-ciphers), whois, web check, the lanpulse machine's addresses and routes, and Wake-on-LAN. The tests run from the lanpulse machine's own connection. Anyone on the local network can use it, with no sign-in needed (`/api` is refused from outside private addresses). See [docs/network-tools.md](docs/network-tools.md). The service listens only on a Unix socket shared with the collector, builds fixed command lines (no shell), checks every target, and is sandboxed by systemd

It is safe to re-run, for example after a `git pull`.

## Staying up, and recovering

- **Power and disk:** on a laptop, the lanpulse machine group shows a Power tile. Losing mains power means the site's power is out, and the battery keeps the lanpulse machine going. A Disk space tile sits next to it. Both send phone alerts. An alert that can't be sent during an outage is delivered once the internet is back. In the laptop's BIOS, turn on *wake/power on when AC is connected*, so the lanpulse machine starts again by itself after a long cut drains the battery.
- **lanpulse machine gone quiet:** make a free check at [healthchecks.io](https://healthchecks.io) with a 5 minute period and 10 minute grace, and connect it to the ntfy app or email. Put its ping URL in `LANPULSE_HEARTBEAT_URL` in `/opt/monitor/lanpulse.env`. The lanpulse machine pings it while its data is fresh, so a dead, frozen or offline box, or a stopped collector, gets reported from outside.
- **Off-site backups:** run `sudo /opt/monitor/scripts/offsite-setup.sh git@github.com:you/lanpulse-backups.git` to set them up. Use a **private** repo, add the deploy key it prints with write access, and move the age private key it creates off the lanpulse machine. After that, each nightly backup is encrypted and the newest 7 are pushed.
- **Restore on a new lanpulse machine:** clone the repo and run `sudo box/setup.sh`. Then run `sudo /opt/monitor/scripts/restore.sh monitor-data-....tgz.age key.txt`.

| First visit | Default |
|---|---|
| Speedtest Tracker | `admin@example.com` / `password`. Change it |
| NetAlertX | No login |

## Dashboard anywhere

The dashboard is static files: `web/` runs from the lanpulse machine, from GitHub Pages, or from any web host.

- **On the lanpulse machine:** `http://<machine>` reads the live local snapshot. HTTPS can be switched on in the admin view: it uses the lanpulse machine's own certificate authority, needs no domain or DNS and works on any network (see [docs/https.md](docs/https.md)).
- **GitHub Pages / elsewhere:** open settings (⚙), choose *Snapshot URL*, and paste an HTTPS URL that a publisher writes to. (On a lanpulse machine there is no ⚙: the data source is a card in the admin view.)
- **Network diagram:** the button under the banner (`?view=diagram`) draws how the internet, router, switches, access points and devices connect.
- **Jump links:** a row under the buttons lists each group with its state and number of checks, stays in view while scrolling and highlights the section being read. Tiles and the device column always show their full text (the wall screen shortens them only when it needs to, to fit one screen). The jump links don't apply to the wall screen.
- **URL parameters:** `?source=url&url=https://…/snapshot.json`. Add `&kiosk` for a wall screen (bigger text, no settings button). `?theme=dark`, `?size=l` and `?contrast=high` set the display options, and `?view=devices|wifi|history|tools|alerts` opens a detail page (see [docs/network-checks.md](docs/network-checks.md)).
- **Install as an app:** it's a PWA, so use "Install" or "Add to Home Screen".

## Repo layout

```
web/                 dashboard (static, no build step), also deployed to GitHub Pages
collector/           snapshot builder: sources -> snapshot -> publishers (Python stdlib)
box/                 docker-compose, Caddyfile, setup.sh, lanpulse.env.example
box/scripts/         kuma-apply / export / statuspage / ntfy, kiosk-setup, backup
examples/monitors/   example site CSV
docs/                architecture, snapshot schema, cloud options, network checks, network tools, HTTPS
tools/publish-pages.sh  push web/ to the gh-pages branch (the live demo)
```

## Extending

- **New dashboard data source:** add an entry to `PROVIDERS` in `web/providers.js`.
- **New publisher or source:** add a function to `PUBLISHERS` or `SOURCES` in `collector/collector.py`.
- **New check types:** anything Uptime Kuma supports (HTTP keyword, DNS, TCP port, SNMP, MQTT, Docker…). `kuma-apply.sh` handles ping, http, port and dns today.

See [docs/architecture.md](docs/architecture.md). Issues and pull requests are welcome.

## License

lanpulse is MIT licensed (see [LICENSE](LICENSE)).

lanpulse doesn't include or redistribute any of the software below. `setup.sh` installs Docker from your distro's packages and downloads each image from its own publisher. Each keeps its own license:

| Component | What it does here | License |
|---|---|---|
| [Docker Engine](https://github.com/moby/moby), CLI and Compose | runs the containers | Apache 2.0 |
| [Uptime Kuma](https://github.com/louislam/uptime-kuma) | device and service checks, history | MIT |
| [NetAlertX](https://github.com/jokob-sk/NetAlertX) | finds every device on the network | GPL-3.0 |
| [Speedtest Tracker](https://github.com/alexjustesen/speedtest-tracker) ([linuxserver.io image](https://github.com/linuxserver/docker-speedtest-tracker)) | internet speed tests | MIT (image packaging GPL-3.0) |
| [Caddy](https://github.com/caddyserver/caddy) | serves the dashboard | Apache 2.0 |
| [Python](https://www.python.org/) (collector) | builds the snapshot | PSF License |

Running these unmodified places no obligations on lanpulse or on you. The GPL terms would only matter if you changed NetAlertX itself and distributed your changed version. lanpulse only uses the free, open-source Docker Engine on Linux, not Docker Desktop, which has its own paid-subscription terms for larger businesses.
