#!/usr/bin/env python3
"""
lanpulse collector: turns monitoring data into a standard snapshot and publishes it.

    sources  ->  snapshot (lanpulse.snapshot/1)  ->  publishers

Sources and publishers are small plug-ins registered below, so new ones (another
monitoring tool, Google Drive, S3, MQTT...) can be added without touching the rest.
Standard library only, so it runs in a stock python:3 image.

Configuration is all environment variables (see box/lanpulse.env.example).
"""
import json, os, re, sys, time, urllib.request, urllib.error, urllib.parse, datetime, traceback

SCHEMA = "lanpulse.snapshot/1"
INTERVAL = int(os.environ.get("LANPULSE_INTERVAL", "30"))
SITE_NAME = os.environ.get("LANPULSE_SITE_NAME", "")
SITE_DESC = os.environ.get("LANPULSE_SITE_DESC", "")


def log(*a):
    print(datetime.datetime.now().strftime("%H:%M:%S"), *a, flush=True)


def http(url, method="GET", data=None, headers=None, timeout=15):
    req = urllib.request.Request(url, data=data, method=method, headers=headers or {})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.status, r.read()


def now_iso():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")


# --------------------------------------------------------------------------- sources
# A source returns a partial snapshot: {"site": {...}, "groups": [...], "extras": {...}}

STATUS = {0: "down", 1: "up", 2: "pending", 3: "maintenance"}


class KumaSetup(RuntimeError):
    """Uptime Kuma is running but nobody has created its admin account yet (a new lanpulse machine)."""


def source_uptime_kuma():
    """Reads an Uptime Kuma status page through its public (no-login) API."""
    base = os.environ.get("KUMA_URL", "http://uptime-kuma:3001").rstrip("/")
    slug = os.environ.get("KUMA_STATUS_SLUG", "dashboard")
    _, page = http(f"{base}/api/status-page/{slug}")
    _, beats = http(f"{base}/api/status-page/heartbeat/{slug}")
    try:
        page, beats = json.loads(page), json.loads(beats)
    except ValueError:
        # a fresh Kuma answers every address with its web app (HTML) until the admin account exists
        raise KumaSetup("Uptime Kuma isn't set up yet: open it on port 3001 and create the admin account")
    hb, up = beats.get("heartbeatList", {}), beats.get("uptimeList", {})
    hidden = {str(i) for i in load_alert_switches().get("muted_monitors", [])}   # switched off on the Alerts page
    groups = []
    for g in page.get("publicGroupList", []):
        items = []
        for m in g.get("monitorList", []):
            mid = str(m["id"])
            if mid in hidden:                   # off: no alert and not on the dashboard (Kuma still keeps its history)
                continue
            hist = hb.get(mid, [])[-30:]
            last = hist[-1] if hist else {}
            change = None
            for b in reversed(hist):            # when did it enter its current state?
                if b.get("status") != last.get("status"):
                    break
                change = b.get("time")
            items.append({
                "id": f"kuma-{mid}",
                "name": m.get("name"),
                "kind": m.get("type", "check"),
                "status": STATUS.get(last.get("status"), "unknown"),
                "latency_ms": last.get("ping"),
                "uptime_24h": up.get(f"{mid}_24"),
                "since": change,
                "message": (last.get("msg") or "")[:200],
                "history": [{"t": b.get("time"), "s": STATUS.get(b.get("status"), "unknown"),
                             "ms": b.get("ping")} for b in hist],
            })
        if items:
            groups.append({"name": g.get("name"), "items": items})
    cfg = page.get("config", {})
    return {"site": {"name": cfg.get("title"), "description": cfg.get("description")},
            "groups": groups}


def kuma_targets():
    """Map Kuma monitor id -> host/IP it checks, read from Kuma's database (mounted read-only).
    Used to attach router link info (band, node, signal) to dashboard tiles."""
    import sqlite3, urllib.parse
    db = os.environ.get("KUMA_DB", "/kuma/kuma.db")
    if not os.path.exists(db):
        return {}
    try:
        con = sqlite3.connect(f"file:{db}?immutable=1", uri=True)
        rows = con.execute("SELECT id, hostname, url FROM monitor").fetchall()
        con.close()
    except Exception:
        return {}
    out = {}
    for mid, host, url in rows:
        h = host or (urllib.parse.urlparse(url).hostname if url else None)
        if h:
            out[f"kuma-{mid}"] = h
    return out


def fresh_speed(rep):
    """Put the newest speed test into the netcheck report. netcheck.py only runs every 10 minutes; reading
    Speedtest Tracker's results here shows a finished test on the next snapshot instead. Any problem
    leaves the report as netcheck.py wrote it."""
    db = os.environ.get("SPEED_DB", "/speedtest/database.sqlite")
    if not os.path.exists(db):
        return
    try:
        import netcheck
        if not netcheck.enabled("speed"):
            return
        nets = json.load(open(os.path.join(CONFIG_DIR, "networks.json")))
        nid = nets.get("current")
        if nid != (rep.get("network") or {}).get("id"):
            return                                 # just moved: wait for netcheck.py to report on the new network
        n = nets["networks"][nid]
        if n.get("periods"):
            n["periods"][-1][1] = time.time()      # this visit is still going on
        netcheck.NETWORK = n
        os.environ["NETCHECK_SPEED_DB"] = db
        c, x = netcheck.check_speed()
        if not c or x is None:
            return
        if c["status"] in ("warn", "down") and c["id"] in netcheck.HINTS:
            c["hint"] = netcheck.HINTS[c["id"]]
        checks = rep["checks"]
        at = next((i for i, o in enumerate(checks) if o["id"] == "speed"), None)
        if at is None:
            checks.insert(1 if checks and checks[0]["id"] == "uplink" else 0, c)
        else:
            checks[at] = c
        rep.setdefault("extras", {})["speed"] = x
    except Exception as e:
        log(f"speed results: {e}")


def source_netcheck():
    """Network health checks written by netcheck.py on the host (data/netcheck.json)."""
    path = os.path.join(os.environ.get("PUBLISH_FILE_DIR", "/data"), "netcheck.json")
    if not os.path.exists(path):
        return {}
    rep = json.load(open(path))
    age = time.time() - datetime.datetime.fromisoformat(rep["generated"]).timestamp()
    stale = age > 30 * 60
    if not stale:
        fresh_speed(rep)
    items = [{"id": f"net-{c['id']}", "name": c["name"], "kind": "netcheck",
              "status": "unknown" if stale else c["status"],
              "note": ("(out of date) " if stale else "") + c["summary"], "message": c["summary"],
              "hint": c.get("hint"), "priority": c.get("priority")}
             for c in rep.get("checks", [])]
    extras = dict(rep.get("extras", {}))
    extras["netcheck"] = {"generated": rep["generated"], "interface": rep.get("interface"),
                          "interface_kind": rep.get("interface_kind"), "gateway": rep.get("gateway"),
                          "note": rep.get("note")}
    return {"groups": [{"name": "Network health", "items": items}], "extras": extras}


# ------------------------------------------------------------------- router adapters
# Each adapter returns {"vendor", "nodes": [...], "clients": [...]} in this normal form:
#   node:   {name, mac, ip, model, role: router|node|ap|switch, online, firmware, clients,
#            backhaul: {type: wired|wifi, band, rssi, rate_mbps, parent} | None}
#   client: {mac, ip, name, online, link: {type: wired|wifi, band: "2.4"|"5"|"6", node, rssi, rate_mbps}}
# Configure with ROUTER_TYPE, ROUTER_URL (comma-separated for several units), ROUTER_USER,
# ROUTER_PASS, ROUTER_SITE (UniFi), ROUTER_VERIFY_TLS=0 for self-signed certificates.

import ssl, base64
from http.cookiejar import CookieJar


def _opener():
    ctx = ssl.create_default_context()
    if os.environ.get("ROUTER_VERIFY_TLS", "0") in ("0", "false", "no"):
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    jar = CookieJar()
    return urllib.request.build_opener(urllib.request.HTTPSHandler(context=ctx),
                                       urllib.request.HTTPCookieProcessor(jar)), jar


def _req(opener, url, data=None, headers=None, method=None, timeout=20):
    if isinstance(data, (dict, list)):
        data = json.dumps(data).encode()
        headers = {"Content-Type": "application/json", **(headers or {})}
    elif isinstance(data, str):
        data = data.encode()
    r = opener.open(urllib.request.Request(url, data=data, headers=headers or {}, method=method), timeout=timeout)
    body = r.read()
    try:
        return json.loads(body)
    except ValueError:
        return body.decode(errors="replace")


def _band_from_mhz(mhz):
    mhz = float(mhz or 0)
    return None if not mhz else "2.4" if mhz < 3000 else "5" if mhz < 5925 else "6"


def router_asus(url, user, pw):
    """ASUS stock firmware (incl. AiMesh / ZenWiFi). EXPERIMENTAL: endpoints and field names
    follow the open-source asusrouter project; verify on your hardware. Uses the router's web
    login, so keep ROUTER_INTERVAL high (default 300 s) to avoid crowding out the web UI."""
    op, _ = _opener()
    ua = {"User-Agent": "asusrouter-Android-DUTUtil-1.0.0.245"}
    auth = base64.b64encode(f"{user}:{pw}".encode()).decode()
    tok = _req(op, f"{url}/login.cgi", data=f"login_authorization={auth}", headers=ua)
    if not isinstance(tok, dict) or "asus_token" not in tok:
        raise RuntimeError("ASUS login failed (check ROUTER_USER/ROUTER_PASS)")
    hdr = {**ua, "Cookie": f"asus_token={tok['asus_token']}"}
    def hook(h):
        r = _req(op, f"{url}/appGet.cgi?hook={h}", headers=hdr)
        return r if isinstance(r, dict) else {}
    try:
        cl = hook("get_clientlist()").get("get_clientlist", {})
        nodes_raw = hook("get_cfg_clientlist()").get("get_cfg_clientlist", [])
        allcl = hook("get_allclientlist()").get("get_allclientlist", {})
    finally:
        try:
            _req(op, f"{url}/Logout.asp", headers=hdr)
        except Exception:
            pass
    nodes, node_name = [], {}
    for i, n in enumerate(nodes_raw if isinstance(nodes_raw, list) else []):
        mac = (n.get("mac") or "").upper()
        name = n.get("alias") or n.get("ui_model_name") or n.get("model_name") or mac
        node_name[mac] = name
        bh = None
        if i > 0:                                   # first entry is the main router
            if n.get("pap5g") or n.get("rssi5g"):
                bh = {"type": "wifi", "band": "5", "rssi": _num(n.get("rssi5g")), "parent": n.get("pap5g")}
            elif n.get("pap2g") or n.get("rssi2g"):
                bh = {"type": "wifi", "band": "2.4", "rssi": _num(n.get("rssi2g")), "parent": n.get("pap2g")}
            else:
                bh = {"type": "wired"}
        nodes.append({"name": name, "mac": mac, "ip": n.get("ip"), "model": n.get("model_name"),
                      "role": "router" if i == 0 else "node", "online": str(n.get("online", "1")) == "1",
                      "firmware": n.get("fwver"), "backhaul": bh, "clients": 0})
    # per-node, per-band membership (most precise source)
    where = {}
    for nmac, bands in (allcl.items() if isinstance(allcl, dict) else []):
        for bkey, members in (bands.items() if isinstance(bands, dict) else []):
            band = {"2G": "2.4", "5G": "5", "5G1": "5", "5G2": "5", "6G": "6"}.get(bkey)
            typ = "wired" if "wired" in bkey.lower() else "wifi"
            for cmac, info in (members.items() if isinstance(members, dict) else []):
                where[cmac.upper()] = {"type": typ, "band": band if typ == "wifi" else None,
                                       "node": node_name.get(nmac.upper(), nmac),
                                       "rssi": _num((info or {}).get("rssi"))}
    clients = []
    for mac in cl.get("maclist", []) if isinstance(cl, dict) else []:
        c = cl.get(mac, {})
        w = c.get("isWL", "0")
        link = where.get(mac.upper()) or {
            "type": "wired" if w == "0" else "wifi", "band": {"1": "2.4", "2": "5", "3": "5", "4": "6"}.get(w),
            "node": node_name.get((c.get("amesh_papMac") or "").upper()), "rssi": _num(c.get("rssi"))}
        link["rate_mbps"] = _num(c.get("curTx"))
        cl_entry = {"mac": mac.upper(), "ip": c.get("ip"), "name": c.get("nickName") or c.get("name"),
                    "online": str(c.get("isOnline", "1")) == "1", "link": link}
        # traffic counters: totalTx/totalRx (newer firmware, filled when Traffic Analyzer / AiProtection
        # statistics are on). Units and direction aren't documented, so only their combined growth between
        # polls is used, as a busier/quieter ranking. EXPERIMENTAL until checked on real hardware.
        tx, rx = _num(c.get("totalTx")), _num(c.get("totalRx"))
        if tx is not None or rx is not None:
            cl_entry["usage"] = {"total": (tx or 0) + (rx or 0), "units": "asus"}
        clients.append(cl_entry)
    if nodes:   # field names only (no values): shows what this firmware reports, for checking the above
        sample = next((cl[m] for m in cl.get("maclist", []) if isinstance(cl.get(m), dict)), {}) if isinstance(cl, dict) else {}
        nodes[0]["client_fields"] = sorted(sample)
    return {"vendor": "asus", "nodes": nodes, "clients": clients}


def router_openwrt(url, user, pw):
    """OpenWrt via ubus JSON-RPC (LuCI's rpcd). Works per access point: list several URLs to
    cover a multi-AP setup. Wireless clients come from iwinfo; everything else known to the
    router's DHCP/host hints is reported as wired (or connected elsewhere)."""
    op, _ = _opener()
    def call(sid, obj, meth, args=None):
        r = _req(op, f"{url}/ubus", data={"jsonrpc": "2.0", "id": 1, "method": "call",
                                          "params": [sid, obj, meth, args or {}]})
        res = r.get("result") if isinstance(r, dict) else None
        if not res or res[0] != 0:
            raise RuntimeError(f"ubus {obj}.{meth} failed: {r.get('error') if isinstance(r, dict) else r}")
        return res[1] if len(res) > 1 else {}
    sid = call("0" * 32, "session", "login", {"username": user or "root", "password": pw})["ubus_rpc_session"]
    board = call(sid, "system", "board")
    name = board.get("hostname") or url
    wifi = {}
    for dev in call(sid, "iwinfo", "devices").get("devices", []):
        info = call(sid, "iwinfo", "info", {"device": dev})
        band = _band_from_mhz(info.get("frequency"))
        for s in call(sid, "iwinfo", "assoclist", {"device": dev}).get("results", []):
            wifi[s["mac"].upper()] = {"type": "wifi", "band": band, "node": name, "rssi": s.get("signal"),
                                      "rate_mbps": round((s.get("tx") or {}).get("rate", 0) / 1000) or None,
                                      "ssid": info.get("ssid")}
    hosts = {}
    try:
        for mac, h in call(sid, "luci-rpc", "getHostHints").items():
            hosts[mac.upper()] = {"ip": (h.get("ipaddrs") or [None])[0], "name": h.get("name")}
    except Exception:
        pass
    clients = []
    for mac in sorted(set(hosts) | set(wifi)):
        h = hosts.get(mac, {})
        clients.append({"mac": mac, "ip": h.get("ip"), "name": h.get("name"), "online": True,
                        "link": wifi.get(mac) or {"type": "wired", "node": name}})
    node = {"name": name, "mac": None, "ip": urllib.parse.urlparse(url).hostname, "model": board.get("model"),
            "role": "ap", "online": True, "firmware": (board.get("release") or {}).get("description"),
            "backhaul": None, "clients": len(wifi)}
    return {"vendor": "openwrt", "nodes": [node], "clients": clients}


def router_unifi(url, user, pw):
    """UniFi Network (UniFi OS consoles: UDM/UCG/Cloud Key Gen2+, or the classic self-hosted
    controller). Use a local admin account; ROUTER_SITE defaults to 'default'."""
    op, _ = _opener()
    site = os.environ.get("ROUTER_SITE", "default")
    try:                                                    # UniFi OS
        _req(op, f"{url}/api/auth/login", data={"username": user, "password": pw})
        base = f"{url}/proxy/network/api/s/{site}"
    except urllib.error.HTTPError:                          # classic controller
        _req(op, f"{url}/api/login", data={"username": user, "password": pw})
        base = f"{url}/api/s/{site}"
    devs = _req(op, f"{base}/stat/device").get("data", [])
    stas = _req(op, f"{base}/stat/sta").get("data", [])
    by_mac = {d["mac"].upper(): d.get("name") or d.get("model") for d in devs}
    radio = {"ng": "2.4", "na": "5", "6e": "6"}
    nodes = []
    for d in devs:
        up = d.get("uplink") or {}
        bh = None
        if up:
            wl = up.get("type") == "wireless"
            bh = {"type": "wifi" if wl else "wired", "band": radio.get(up.get("radio")) if wl else None,
                  "rssi": up.get("rssi") or up.get("signal"), "rate_mbps": _num(up.get("speed")) or (
                      round(up["tx_rate"] / 1000) if up.get("tx_rate") else None),
                  "parent": by_mac.get((up.get("uplink_mac") or "").upper(), up.get("uplink_mac"))}
        nodes.append({"name": d.get("name") or d.get("model"), "mac": d["mac"].upper(), "ip": d.get("ip"),
                      "model": d.get("model"), "online": d.get("state") == 1, "firmware": d.get("version"),
                      "role": {"uap": "ap", "usw": "switch", "ugw": "router", "udm": "router", "uxg": "router"}.get(d.get("type"), "node"),
                      "backhaul": bh, "clients": d.get("num_sta")})
    clients = []
    for s in stas:
        wired = s.get("is_wired", False)
        # live usage, from the access point's / switch's side: what it transmits is the device's download.
        # "-r" fields are bytes per second right now; the plain ones are totals since the device connected.
        p = "wired-" if wired else ""
        down_r, up_r = _num(s.get(f"{p}tx_bytes-r")), _num(s.get(f"{p}rx_bytes-r"))
        usage = None
        if down_r is not None or up_r is not None:
            usage = {"down_bps": round((down_r or 0) * 8), "up_bps": round((up_r or 0) * 8),
                     "rate_bps": round(((down_r or 0) + (up_r or 0)) * 8), "basis": "live, from UniFi"}
            tot = (_num(s.get(f"{p}tx_bytes")) or 0) + (_num(s.get(f"{p}rx_bytes")) or 0)
            if tot:
                usage["session_bytes"] = tot
        clients.append({"mac": s["mac"].upper(), "ip": s.get("ip"), "name": s.get("name") or s.get("hostname"),
                        "online": True, "usage": usage, "link": {
                            "type": "wired" if wired else "wifi", "band": None if wired else radio.get(s.get("radio")),
                            "node": by_mac.get((s.get("sw_mac") if wired else s.get("ap_mac") or "").upper()),
                            "rssi": None if wired else s.get("signal"),
                            "rate_mbps": round(s["tx_rate"] / 1000) if s.get("tx_rate") else None,
                            "ssid": s.get("essid")}})
    return {"vendor": "unifi", "nodes": nodes, "clients": clients}


def router_tmobile(url, user, pw):
    """T-Mobile Home Internet gateways (Arcadyan, Sagemcom, Nokia) via the local /TMI/v1 API.
    Needs the gateway admin password (the one used in the T-Life / T-Mobile Internet app);
    ROUTER_USER defaults to admin. Reports each client as wired, 2.4, 5 or 6 GHz with signal."""
    op, _ = _opener()
    tok = _req(op, f"{url}/TMI/v1/auth/login", data={"username": user or "admin", "password": pw})
    token = (tok.get("auth") or {}).get("token") if isinstance(tok, dict) else None
    if not token:
        raise RuntimeError("T-Mobile gateway login failed (check ROUTER_PASS)")
    hdr = {"Authorization": f"Bearer {token}"}
    tel = _req(op, f"{url}/TMI/v1/network/telemetry?get=clients", headers=hdr)
    gw = _req(op, f"{url}/TMI/v1/gateway?get=all") or {}
    dev = gw.get("device", {}) if isinstance(gw, dict) else {}
    name = f"{dev.get('manufacturer', '')} {dev.get('model', 'T-Mobile gateway')}".strip()
    clients = []
    groups = (tel or {}).get("clients", {}) if isinstance(tel, dict) else {}
    shape = {}                                   # group name -> field names (no values), for diagnosing firmware variants
    for key, members in groups.items():
        k = key.lower()
        wired = "eth" in k or "lan" in k
        band = None if wired else "2.4" if k.startswith("2") else "6" if k.startswith("6") else "5" if k.startswith("5") else None
        shape[key] = sorted({f for c in (members or []) if isinstance(c, dict) for f in c})
        for c in members or []:
            rssi = _num(c.get("signal"))
            if rssi is not None and (rssi >= 0 or rssi <= -120):   # 0 / -200 = not reported
                rssi = None
            clients.append({"mac": (c.get("mac") or "").upper(), "ip": c.get("ipv4"), "name": c.get("name"),
                            "online": c.get("connected", True),
                            "link": {"type": "wired" if wired else "wifi", "band": band, "node": name,
                                     "rssi": rssi, "group": key}})
    node = {"name": name, "mac": (dev.get("macId") or "").upper() or None, "ip": urllib.parse.urlparse(url).hostname,
            "model": dev.get("model"), "role": "router", "online": True, "firmware": dev.get("softwareVersion"),
            "backhaul": None, "clients": len(clients), "client_groups": shape}
    return {"vendor": "tmobile", "nodes": [node], "clients": clients}


def _num(v):
    try:
        return float(v) if v not in (None, "") else None
    except (TypeError, ValueError):
        return None


ROUTERS = {"asus": router_asus, "openwrt": router_openwrt, "unifi": router_unifi, "tmobile": router_tmobile}

# What the dashboard's "Router connection" form shows for each type: plain-language help on
# where the login comes from, and sensible defaults.
ROUTER_INFO = {
    "tmobile": {"label": "T-Mobile Home Internet gateway", "user": "admin", "url": "http://{gw}",
                "help": "The gateway's admin password: the one the T-Mobile Internet / T-Life app uses. "
                        "Unless it was changed, it's on the sticker on the gateway (not the Wi-Fi password)."},
    "asus": {"label": "ASUS router / AiMesh / ZenWiFi", "user": "admin", "url": "http://{gw}",
             "help": "The router's web login (the one for router.asus.com or the ASUS Router app). "
                     "Use the main router's address; mesh nodes are found automatically. Experimental."},
    "openwrt": {"label": "OpenWrt", "user": "root", "url": "http://{gw}",
                "help": "The LuCI login. For several access points, list each address separated by commas."},
    "unifi": {"label": "UniFi (UDM, Cloud Gateway, Cloud Key or controller)", "user": "", "url": "https://{gw}",
              "help": "A local admin account on the UniFi console (not a ui.com cloud account). "
                      "A read-only 'View only' local user is enough."},
}
_router_cache = {"t": 0, "data": None, "error": None, "key": None}

CONFIG_DIR = os.environ.get("LANPULSE_CONFIG_DIR", "/config")
SETTINGS = os.path.join(CONFIG_DIR, "settings.json")


# ---------------------------------------------------------------------- Alerts page (?view=alerts)
# One list of everything that can send a phone alert, each with an on/off switch:
#   - Uptime Kuma monitors (watched devices, the starter checks, the lanpulse machine's own services): switched
#     on the host by netswitch.py (it attaches or removes Kuma's notifications; list in alerts.json)
#   - lanpulse's own alerts (network health checks, the lanpulse machine's disk/power, new devices): alerts.py
#     reads the switches from alerts.json
#   - devices on the network that aren't watched yet: switching one on starts watching it (ping)
ALERTS_FILE = os.path.join(CONFIG_DIR, "alerts.json")
LATEST = {"snap": None}


def load_alert_switches():
    try:
        return json.load(open(ALERTS_FILE))
    except (OSError, ValueError):
        return {}


def save_alert_switches(changes):
    a = load_alert_switches()                 # re-read: netswitch.py writes muted_monitors to the same file
    a.update(changes)
    tmp = ALERTS_FILE + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(a, f, indent=1)
    os.replace(tmp, ALERTS_FILE)


def alerts_overview():
    from history import kuma_query, ntfy_targets
    import alerts as _al
    sw = load_alert_switches()
    muted = {int(m) for m in sw.get("muted_monitors", []) if str(m).isdigit()}
    checks_off = set(sw.get("checks_off", []))
    net = current_network() or {}
    nid = net.get("id")
    rows = kuma_query(
        "SELECT m.id, m.name, coalesce(g.name, 'Other'), m.type, CASE m.type WHEN 'ping' THEN m.hostname "
        "WHEN 'http' THEN m.url WHEN 'port' THEN m.hostname || ':' || m.port "
        "WHEN 'dns' THEN m.hostname || '@' || m.dns_resolve_server ELSE coalesce(m.hostname, m.url) END, m.active, "
        "(SELECT mt.value FROM monitor_tag mt JOIN tag t ON t.id = mt.tag_id AND t.name = 'lanpulse-network' "
        " WHERE mt.monitor_id = m.id), "
        "(SELECT count(*) FROM monitor_notification mn WHERE mn.monitor_id = m.id) "
        "FROM monitor m LEFT JOIN monitor g ON g.id = m.parent WHERE m.type <> 'group' "
        "ORDER BY coalesce(g.weight, 99999), m.weight, m.id")
    monitors, watched_ips = [], set()
    for mid, name, grp, typ, tgt, active, owner, nnot in rows:
        if owner not in (nid, "box", None):  # other networks' lists are paused; not this page's business
            continue
        if typ == "ping" and tgt:
            watched_ips.add(tgt)
        monitors.append({"id": mid, "name": name, "group": grp, "type": typ, "target": tgt or "",
                         "on": mid not in muted, "attached": nnot > 0, "box": owner == "box"})
    snap = LATEST["snap"] or {}
    checks = [{"id": i["id"], "name": i["name"], "group": g.get("name"), "status": i.get("status"),
               "message": i.get("message") or "", "on": i["id"] not in checks_off}
              for g in snap.get("groups", []) for i in g.get("items", [])
              if i.get("kind") in _al.KINDS and i["id"] not in _al.SKIP]
    devs = [{"ip": d.get("ip"), "mac": d.get("mac"), "name": d.get("name"), "named": bool(d.get("named")),
             "hint": d.get("hint"), "vendor": d.get("vendor"), "online": bool(d.get("online")), "new": bool(d.get("new"))}
            for d in ((snap.get("extras") or {}).get("devices") or [])
            if d.get("ip") and d.get("ip") not in watched_ips and not d.get("this_box")]
    try:
        targets = [t for t in ntfy_targets() if t.get("active")]
    except Exception:
        targets = []
    return {"monitors": monitors, "checks": checks, "devices": devs, "new_devices": sw.get("new_devices", True),
            "phone": len(targets), "silenced": _al.SILENCE, "network": net.get("name")}


def load_settings():
    try:
        return json.load(open(SETTINGS))
    except (OSError, ValueError):
        return {}


def save_settings(s):
    os.makedirs(CONFIG_DIR, exist_ok=True)
    tmp = SETTINGS + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(s, f, indent=1)
    os.replace(tmp, SETTINGS)


def current_network():
    """The network the lanpulse machine is on now, from data/network.json (written by netswitch.py on the host)."""
    try:
        n = json.load(open(os.path.join(os.environ.get("PUBLISH_FILE_DIR", "/data"), "network.json")))
        return n if n.get("id") else None
    except (OSError, ValueError):
        return None


def current_network_file():
    try:
        return json.load(open(os.path.join(os.environ.get("PUBLISH_FILE_DIR", "/data"), "network.json")))
    except (OSError, ValueError):
        return {}


def _in_subnet(url, subnet):
    """Does this router address belong to the given subnet? (Names rather than IPs are accepted.)"""
    import ipaddress
    host = urllib.parse.urlparse(url if "://" in url else f"http://{url}").hostname or ""
    try:
        return ipaddress.ip_address(host) in ipaddress.ip_network(subnet)
    except ValueError:
        return True


def router_config():
    """Router settings for the network the lanpulse machine is on now. Each network keeps its own login
    (config/settings.json "routers", saved from the dashboard), so a login saved at one site is
    never tried against another site's router. lanpulse.env's ROUTER_* is a fallback, used only
    while the lanpulse machine is on the subnet that address belongs to."""
    s = load_settings()
    net = current_network()
    nid = net["id"] if net else None
    old = s.get("router")
    meta = {}
    try:
        meta = json.load(open(os.path.join(CONFIG_DIR, "networks.json")))
    except (OSError, ValueError):
        pass
    routers, dirty = s.setdefault("routers", {}), False
    if old and meta.get("legacy_id"):
        # older lanpulse machines kept one login: it belongs to the previous setup's network (netswitch.py), which
        # is used only if the evidence says the lanpulse machine is on it, never just because it was there first
        routers.setdefault(meta["legacy_id"], old)
        s.pop("router")
        old, dirty = None, True
    for src, dst in (meta.get("merged") or {}).items():
        if src in routers:                       # two networks turned out to be one
            routers.setdefault(dst, routers[src])
            del routers[src]
            dirty = True
    if "networks" in meta:                       # forgotten networks: drop their logins too
        for gone in [k for k in routers if k not in meta["networks"]]:
            del routers[gone]
            dirty = True
    if dirty:
        save_settings(s)
    cfg = {"type": "", "url": "", "user": "", "password": "", "source": None, "network": nid,
           "network_name": net and net.get("name")}
    env = {"type": os.environ.get("ROUTER_TYPE", ""), "url": os.environ.get("ROUTER_URL", ""),
           "user": os.environ.get("ROUTER_USER", ""), "password": os.environ.get("ROUTER_PASS", "")}
    r = (s.get("routers") or {}).get(nid) if nid else old
    if r:
        cfg.update({k: r.get(k, "") for k in ("type", "url", "user", "password")}, source="dashboard")
    elif env["type"] and (not net or not net.get("subnet") or
                          all(_in_subnet(u.strip(), net["subnet"]) for u in env["url"].split(",") if u.strip())):
        cfg.update(env, source="lanpulse.env")
    cfg["type"] = (cfg["type"] or "").strip().lower()
    return cfg


def fetch_router(cfg):
    kind = cfg["type"]
    if kind not in ROUTERS:
        raise RuntimeError(f"unknown router type '{kind}'")
    urls = [u.strip().rstrip("/") for u in (cfg["url"] or "").split(",") if u.strip()]
    if not urls:
        raise RuntimeError("no router address set")
    if not cfg["password"]:
        raise RuntimeError("no password saved yet")
    data = {"vendor": kind, "nodes": [], "clients": []}
    for url in urls:
        part = ROUTERS[kind](url, cfg["user"], cfg["password"])
        data["nodes"] += part["nodes"]
        data["clients"] += part["clients"]
    usage_rates(data["clients"])
    return data


_usage_prev = {}   # mac -> (time, running total) from the previous router poll


def usage_rates(clients):
    """Routers that only give running traffic totals (ASUS): turn the growth since the previous poll into
    a rate, so devices can be ranked by how busy they are. Live rates (UniFi) are left as they are."""
    now = time.time()
    for c in clients:
        u = c.get("usage")
        if not u or "total" not in u:
            continue
        prev = _usage_prev.get(c["mac"])
        _usage_prev[c["mac"]] = (now, u["total"])
        if prev and now > prev[0] and u["total"] >= prev[1]:
            u["rate"] = (u["total"] - prev[1]) / (now - prev[0])        # router units per second
            u["basis"] = f"average over the last {round((now - prev[0]) / 60)} min (relative)"
        del u["total"]
        if "rate" not in u:
            c["usage"] = None                                          # first poll: nothing to compare yet


def router_status():
    cfg = router_config()
    return {"type": cfg["type"] or None, "url": cfg["url"] or None, "user": cfg["user"] or None,
            "has_password": bool(cfg["password"]), "source": cfg["source"],
            "network": cfg["network"], "network_name": cfg["network_name"],
            "ok": _router_cache["data"] is not None and not _router_cache["error"],
            "error": _router_cache["error"], "checked": _router_cache["t"] or None}


def _router_signin():
    """Not signed in to the router (never set up on this network, no password, or the login fails):
    a tile saying so, so it's clear why per-device connection and Wi-Fi signal are missing.
    No tile when an administrator chose "no router" (type none)."""
    st = router_status()
    where = "Sign in from the admin view (Router connection) to see how every device connects and its Wi-Fi signal."
    if st["type"] and st["has_password"]:
        status, note = "warn", f"Can't sign in to the router: {st['error'] or 'no answer'}. Check the login in the admin view."
    else:
        status, note = "note", "Not signed in to the router. " + where.replace("Sign in from the admin view (Router connection)", "Sign in")
    item = {"id": "router-signin", "name": "Router sign-in", "kind": "netcheck", "status": status, "priority": "low",
            "note": note, "message": note}
    return {"groups": [{"name": "Network health", "items": [item]}], "extras": {"router": st}}


def source_router():
    """Connection type / node / signal for every client, and mesh/AP topology with backhaul."""
    cfg = router_config()
    kind = cfg["type"]
    if kind == "none":
        _router_cache.update(data=None, error=None)
        return {"extras": {"router": router_status()}}
    if not kind or not cfg["password"]:
        _router_cache.update(data=None, error=None)
        return _router_signin()
    key = (kind, cfg["url"], cfg["user"], cfg["password"])
    interval = int(os.environ.get("ROUTER_INTERVAL", "300"))
    if time.time() < _wifi_live["until"]:              # live placement check: ask the router every minute
        interval = min(interval, WIFI_LIVE_EVERY)
    fresh = False
    if key == _router_cache["key"] and time.time() - _router_cache["t"] < interval:
        if _router_cache["error"]:                       # back off after a failed login, don't hammer
            return _router_signin()
        data = _router_cache["data"]
    else:
        try:
            data = fetch_router(cfg)
            _router_cache.update(t=time.time(), data=data, error=None, key=key)
            fresh = True
        except Exception as e:
            _router_cache.update(t=time.time(), data=None, error=str(e)[:200], key=key)
            log(f"router: {e}")
            return _router_signin()
    weak = int(os.environ.get("ROUTER_WEAK_RSSI", "-70"))
    items = []
    for n in data["nodes"]:
        bh = n.get("backhaul")
        if n["role"] == "router":
            note = "Main router"
        elif not bh:
            note = n["role"].capitalize()
        elif bh["type"] == "wired":
            note = "Wired backhaul"
        else:
            note = f"Wi-Fi backhaul {bh.get('band') or ''} GHz".replace("  ", " ") + \
                   (f", {bh['rssi']:.0f} dBm" if bh.get("rssi") is not None else "") + \
                   (f", {bh['rate_mbps']:.0f} Mbps" if bh.get("rate_mbps") else "")
        weak_bh = bool(bh and bh["type"] == "wifi" and bh.get("rssi") is not None and bh["rssi"] < weak)
        if n.get("clients") is not None:
            note += f" · {n['clients']:.0f} clients"
        items.append({"id": f"node-{n.get('mac') or n.get('ip')}", "name": n["name"], "kind": n["role"],
                      "status": "down" if not n["online"] else "warn" if weak_bh else "up",
                      "note": note + (" (weak backhaul)" if weak_bh else ""),
                      "link": bh})
    bands = {}
    for c in data["clients"]:
        k = "wired" if c["link"]["type"] == "wired" else (f"{c['link']['band']} GHz" if c['link'].get('band') else "Wi-Fi (band not reported)")
        bands[k] = bands.get(k, 0) + 1
    groups = [{"name": "Network equipment", "items": items}] if items else []
    weak_item, weak_list = weak_wifi(data["clients"])
    if weak_item:
        groups.append({"name": "Network health", "items": [weak_item]})
    quality = {}
    try:
        import wifiquality
        if fresh:
            wifiquality.record(data)
        quality = wifiquality.summary(int(os.environ.get("ROUTER_INTERVAL", "300")))
    except Exception as e:                             # never lose the router tiles over the quality figures
        log(f"wifi quality: {e}")
    return {"groups": groups,
            "extras": {"topology": {"vendor": data["vendor"], "nodes": data["nodes"]},
                       "clients": data["clients"], "client_bands": bands, "weak_wifi": weak_list,
                       "wifi_quality": quality, "wifi_live": wifi_live_status(),
                       "router": router_status()}}


# Live placement check (Wi-Fi signal page): while someone moves a camera or access point, ask the router
# every minute instead of every ROUTER_INTERVAL, for WIFI_LIVE_MINUTES. Anyone on the local network can
# start it, like the Tools page; it only makes the router answer more often for a while.
WIFI_LIVE_EVERY = 60
WIFI_LIVE_MINUTES = 15
_wifi_live = {"until": 0}


def wifi_live_status():
    left = _wifi_live["until"] - time.time()
    return {"until": int(_wifi_live["until"]) if left > 0 else None, "every_s": WIFI_LIVE_EVERY}


def weak_wifi(clients):
    """Devices whose Wi-Fi signal (as the router hears them) is poor. Signal guide:
    -50 or better excellent, to -67 good, to -70 fair (video calls OK), to -80 weak, below -80 poor."""
    poor_at = int(os.environ.get("ROUTER_POOR_RSSI", "-80"))
    weak_at = int(os.environ.get("ROUTER_WEAK_RSSI", "-70"))
    wifi = [c for c in clients if c["link"]["type"] == "wifi" and c.get("online", True)
            and c["link"].get("rssi") is not None]
    if not wifi:
        return None, []
    def label(c):
        return c.get("name") or c.get("ip") or c.get("mac")
    poor = sorted([c for c in wifi if c["link"]["rssi"] < poor_at], key=lambda c: c["link"]["rssi"])
    weak = sorted([c for c in wifi if poor_at <= c["link"]["rssi"] < weak_at], key=lambda c: c["link"]["rssi"])
    listed = [{"name": label(c), "ip": c.get("ip"), "mac": c.get("mac"), "rssi": c["link"]["rssi"],
               "band": c["link"].get("band"), "node": c["link"].get("node"),
               "level": "poor" if c in poor else "weak"} for c in poor + weak]
    def names(cs, n=6):
        s = ", ".join(f"{label(c)} ({c['link']['rssi']:.0f} dBm)" for c in cs[:n])
        return s + (f" and {len(cs) - n} more" if len(cs) > n else "")
    if poor:
        summary = f"{len(poor)} of {len(wifi)} Wi-Fi devices have a poor signal: {names(poor)}"
        if weak:
            summary += f". {len(weak)} more are weak but usable"
        status = "warn"
    elif weak:
        summary = f"All {len(wifi)} Wi-Fi devices connect; {len(weak)} have a weak signal: {names(weak)}"
        status = "up"
    else:
        summary = f"All {len(wifi)} Wi-Fi devices have a good signal"
        status = "up"
    hint = ("Devices far from the router or behind walls drop out and slow down. Try moving the router more "
            "centrally and up high, away from metal and thick walls; add a mesh point or access point near "
            "the weak devices; and use a cable for things that never move (TVs, PCs, game consoles). "
            "Phones and cars that are leaving or just outside can show up here briefly.")
    item = {"id": "net-weak-wifi", "name": "Wi-Fi signal of devices", "kind": "netcheck", "status": status, "priority": "low",
            "note": summary, "message": summary, "hint": hint if status != "up" else None}
    return item, listed


SOURCES = {"uptime-kuma": source_uptime_kuma, "netcheck": source_netcheck, "router": source_router}


# ------------------------------------------------------------------------ publishers
# A publisher receives the finished snapshot (dict) and its JSON bytes.

def publish_file(snap, body):
    """Always on: writes data/snapshot.json for the dashboard served by the lanpulse machine."""
    d = os.environ.get("PUBLISH_FILE_DIR", "/data")
    os.makedirs(d, exist_ok=True)
    tmp = os.path.join(d, ".snapshot.json.tmp")
    with open(tmp, "wb") as f:
        f.write(body)
    os.replace(tmp, os.path.join(d, "snapshot.json"))


def publish_http_put(snap, body):
    """PUT the snapshot to any URL: WebDAV/Nextcloud, an S3/R2 presigned URL, a webhook...
    PUBLISH_HTTP_URL, optional PUBLISH_HTTP_METHOD (PUT), PUBLISH_HTTP_AUTH (header value)."""
    url = os.environ["PUBLISH_HTTP_URL"]
    hdr = {"Content-Type": "application/json"}
    if os.environ.get("PUBLISH_HTTP_AUTH"):
        hdr["Authorization"] = os.environ["PUBLISH_HTTP_AUTH"]
    http(url, method=os.environ.get("PUBLISH_HTTP_METHOD", "PUT"), data=body, headers=hdr)


def publish_github_gist(snap, body):
    """Update snapshot.json in a GitHub Gist (free, no server). GIST_ID + GIST_TOKEN (gist scope).
    Read it back from https://gist.githubusercontent.com/<user>/<GIST_ID>/raw/snapshot.json
    Note: a secret gist is unlisted, not private. Anyone with the URL can read it."""
    gid, tok = os.environ["GIST_ID"], os.environ["GIST_TOKEN"]
    payload = json.dumps({"files": {"snapshot.json": {"content": body.decode()}}}).encode()
    http(f"https://api.github.com/gists/{gid}", method="PATCH", data=payload,
         headers={"Authorization": f"Bearer {tok}", "Accept": "application/vnd.github+json",
                  "User-Agent": "lanpulse-collector"})


PUBLISHERS = {"file": publish_file, "http": publish_http_put, "gist": publish_github_gist}


# ---------------------------------------------------------------------------- main

_last_good = {}      # source name -> (time, part): bridges short outages such as Uptime Kuma restarting
STALE_OK = 300
STARTED = time.time()
STARTUP_GRACE = 180  # after a reboot or restart, sources (Uptime Kuma) take a minute to answer: not a fault yet
CHECK_WINDOW = 15 * 60  # "still checking" is only ever said this long after a boot or a move to another network
SOURCE_LABELS = {"uptime-kuma": "device and service checks", "netcheck": "network health checks",
                 "router": "router details"}


def boot_time():
    """When the lanpulse machine last started (/proc/stat is the host kernel's, also inside this container)."""
    try:
        for line in open("/proc/stat"):
            if line.startswith("btime "):
                return int(line.split()[1])
    except (OSError, ValueError):
        pass
    return 0


def utilization_item(snap):
    """'Wi-Fi network utilization' tile: how much of each of your channels' airtime is in use, as your own
    access points report it (QBSS channel utilisation). With no neighbours sharing the channel this is your
    own devices' traffic plus non-Wi-Fi interference; weak-signal devices use the most, because they talk
    slowly and retry. Details list them so the cause is visible."""
    air = snap["extras"].get("airspace") or {}
    mine = [c for c in air.get("channels") or [] if c.get("yours") and c.get("utilisation_pct") is not None]
    if not mine:
        return None
    busiest = max(mine, key=lambda c: c["utilisation_pct"])
    u = busiest["utilisation_pct"]
    status = "warn" if u >= 50 else "up"
    per = [f"{c['band']} GHz ch {c['channel']}: {c['utilisation_pct']}%" for c in mine]
    shared = [c for c in mine if c["networks"] > c["yours"] or c.get("overlapping")]
    wifi = [c for c in snap["extras"].get("clients") or [] if c.get("online") and (c.get("link") or {}).get("type") == "wifi"]
    weak = sorted([c for c in wifi if (c["link"].get("rssi") is not None and c["link"]["rssi"] < -80)],
                  key=lambda c: c["link"]["rssi"])
    label = lambda c: f"{c.get('name') or c.get('ip') or c.get('mac')} ({round(c['link']['rssi'])} dBm)"
    note = f"{u}% of airtime in use on {busiest['band']} GHz channel {busiest['channel']}"
    if len(mine) > 1:
        note += " · " + ", ".join(p for p in per if not p.startswith(f"{busiest['band']} GHz ch {busiest['channel']}:"))
    if status == "warn":
        why = ("shared with neighbouring networks" if shared else
               "no neighbouring networks use it, so this is your own devices' traffic"
               + (f"; {len(weak)} weak-signal devices use the most airtime" if weak else ""))
        note += f". Busy: {why}"
    details = [{"label": "Airtime in use", "value": "; ".join(per)},
               {"label": "Measured by", "value": "your own access points (channel utilisation they broadcast)"},
               {"label": "Neighbouring networks on it", "value": ", ".join(f"{c['band']} GHz ch {c['channel']}: {c['networks'] - c['yours']}"
                                                                     + (f" (+{c['overlapping']} overlapping)" if c.get("overlapping") else "") for c in mine)},
               {"label": "Wi-Fi devices online", "value": str(len(wifi)) if wifi else "connect the router to see"}]
    if weak:
        details.append({"label": "Weak signal (slow, uses most airtime)", "value": ", ".join(label(c) for c in weak)})
    hint = None
    if status == "warn":
        hint = ("Move the weak-signal devices closer to an access point, or onto 5 GHz if they support it; keep phones "
                "and laptops on 5 GHz. Microwaves, Bluetooth and wireless cameras also use 2.4 GHz airtime.")
        if not shared:
            hint += " Changing channel won't help: nobody else is on it."
    return {"id": "net-utilization", "name": "Wi-Fi network utilization", "kind": "netcheck", "status": status,
            "note": note, "message": note, "hint": hint, "details": details}


def still_checking(snap):
    """What's still being checked for the first time since the lanpulse machine started or moved to this network.
    Until those first scans finish the dashboard says 'loading', not 'everything is working'.
    Network health results from before then are shown as being re-checked."""
    net_since = (snap["extras"].get("network") or {}).get("since")
    since = max(boot_time(), net_since if isinstance(net_since, (int, float)) else 0)
    if not since or time.time() - since > CHECK_WINDOW:
        return []
    what = [SOURCE_LABELS.get(s["name"], s["name"]) for s in snap["sources"] if s.get("starting")]
    nc = (snap["extras"].get("netcheck") or {}).get("generated")
    try:
        nc_old = nc is None or datetime.datetime.fromisoformat(nc).timestamp() < since
    except ValueError:
        nc_old = True
    names = [s.strip() for s in os.environ.get("LANPULSE_SOURCES", "uptime-kuma,netcheck,router").split(",")]
    if "netcheck" in names and nc_old:
        if SOURCE_LABELS["netcheck"] not in what:
            what.append(SOURCE_LABELS["netcheck"])
        for g in snap["groups"]:
            for i in g["items"]:
                if i.get("kind") == "netcheck":
                    i["status"] = "pending"
                    i["note"] = "Checking again… last result: " + (i.get("message") or "")
    return what


def build_snapshot():
    snap = {"schema": SCHEMA, "generated": now_iso(), "sources": [], "site": {},
            "groups": [], "extras": {}}
    for name in os.environ.get("LANPULSE_SOURCES", "uptime-kuma,netcheck,router").split(","):
        name = name.strip()
        if not name:
            continue
        try:
            try:
                part = SOURCES[name]()
                _last_good[name] = (time.time(), part)
                snap["sources"].append({"name": name, "ok": True})
            except Exception as e:
                t, last = _last_good.get(name, (0, None))
                if last is None or time.time() - t > STALE_OK:
                    raise
                # keep showing the last result for a few minutes (Uptime Kuma restarts when a device
                # list changes) instead of tiles disappearing and coming back
                part = last
                snap["sources"].append({"name": name, "ok": True, "stale_s": int(time.time() - t)})
                log(f"source {name} failed, showing its result from {int(time.time() - t)} s ago: {e}")
            for k, v in (part.get("site") or {}).items():
                snap["site"].setdefault(k, v)
            for g in part.get("groups", []):           # sources can add to the same group
                same = next((x for x in snap["groups"] if x["name"] == g["name"]), None)
                if same:
                    same["items"] += g["items"]
                else:
                    snap["groups"].append(g)
            snap["extras"].update(part.get("extras", {}))
        except Exception as e:
            src = {"name": name, "ok": False, "error": str(e)[:200]}
            if isinstance(e, KumaSetup):
                src["setup"] = True                    # a one-time step for a person, not a fault or a delay
            elif time.time() - STARTED < STARTUP_GRACE:
                src["starting"] = True                 # the dashboard doesn't warn about these
            snap["sources"].append(src)
            log(f"source {name} failed{' (still starting up)' if src.get('starting') else ''}: {e}")
    net = current_network()
    if net:
        snap["extras"]["network"] = {k: net.get(k) for k in
                                     ("id", "name", "subnet", "gateway", "interface", "kind", "ssid", "since", "setup", "visits")}
        # the header shows the network's own name: a rename in the admin view lands here at once, while
        # the Kuma status page title (the source's site name) catches up later
        if net.get("name"):
            snap["site"]["name"] = net["name"]
    if SITE_NAME:
        snap["site"]["name"] = SITE_NAME
    if SITE_DESC:
        snap["site"]["description"] = SITE_DESC
    apply_names(snap)
    attach_links(snap)
    try:
        attach_airspace_reports(snap)
    except Exception as e:
        log(f"airspace reports: {e}")
    walk = walk_summary()
    if walk:
        snap["extras"]["walk"] = walk
    places = places_here()
    if places:
        snap["extras"]["device_places"] = places
    fp = (load_settings().get("floorplans") or {}).get(net_id())
    if fp and fp.get("plans"):
        snap["extras"]["floorplans"] = {"plans": [{k: p.get(k) for k in ("id", "name", "t")} for p in fp["plans"]],
                                        "pins": fp.get("pins") or {}}
    util = utilization_item(snap)
    if util:
        health = next((g for g in snap["groups"] if g["name"] == "Network health"), None)
        if health is None:
            health = {"name": "Network health", "items": []}
            snap["groups"].append(health)
        health["items"].append(util)
    try:                                           # the lanpulse machine's own power (laptop battery) and disk space
        import boxhealth
        bh = boxhealth.items()
        if bh:
            grp = next((g for g in snap["groups"] if g["name"] in ("lanpulse machine", "lanpulse monitoring machine", "Monitoring box")), None)
            if grp is None:
                grp = {"name": "lanpulse machine", "items": []}
                snap["groups"].insert(0, grp)
            grp["items"] += bh
    except Exception as e:
        log(f"lanpulse machine health: {e}")
    snap["checking"] = still_checking(snap)
    counts = {}
    for g in snap["groups"]:
        # lower-priority findings (new devices, weak Wi-Fi) go to the end of their group
        g["items"].sort(key=lambda i: i.get("priority") == "low")
        for i in g["items"]:
            # a "warn" marked low priority is a note: shown amber, but not headline news
            s = "note" if i["status"] == "warn" and i.get("priority") == "low" else i["status"]
            counts[s] = counts.get(s, 0) + 1
    snap["summary"] = {"total": sum(counts.values()), **{s: counts.get(s, 0) for s in
                       ("up", "down", "warn", "note", "pending", "maintenance", "unknown")}}
    try:
        from history import history as build_history
        snap["extras"]["history"] = build_history(snap, log)
    except Exception as e:
        log(f"history failed: {e}")
    # keep Network health above the router's equipment list, and lower-priority groups last
    order = {"Network health": 1, "Network equipment": 2}
    snap["groups"].sort(key=lambda g: order.get(g["name"], 0))
    return snap


def apply_names(snap):
    """Names typed on the dashboard (settings "device_names", by MAC) win over NetAlertX and the router.
    netcheck.py on the host also writes them into NetAlertX, marked as set by a person."""
    names = load_settings().get("device_names") or {}
    if not names:
        return
    for key in ("devices", "clients"):
        for d in (snap["extras"].get(key) or []):
            n = names.get((d.get("mac") or "").upper())
            if n:
                d["name"], d["named"] = n, True          # confirmed: a person gave this name


def attach_links(snap):
    """Give each monitored device its connection details (wired / band / node / signal) when a
    router adapter knows them, matching the monitor's target IP or hostname to the router's
    client list. Also uses NetAlertX names when the router has none."""
    clients = snap["extras"].get("clients") or []
    if not clients:
        return
    by_ip = {c["ip"]: c for c in clients if c.get("ip")}
    by_name = {(c.get("name") or "").lower(): c for c in clients if c.get("name")}
    targets = kuma_targets()
    for g in snap["groups"]:
        for i in g["items"]:
            host = targets.get(i["id"])
            c = by_ip.get(host) or by_name.get((host or "").lower())
            if c and not i.get("link"):
                i["link"] = c["link"]


# ---------------------------------------------------------------------- settings API
# A tiny local API the dashboard uses to set up things like the router login, so nobody needs a
# console. Served only on the lanpulse machine (Caddy forwards /api/* to it, from private addresses only).
# Rules: every change needs an administrator sign-in (the password is created in the dashboard on
# first use and stored only as a salted PBKDF2 hash); saved router passwords are write-only (never
# sent back); changing the router type or address clears the saved password unless a new one is
# given, so a stored login can't be redirected to another device.
# Forgotten administrator password: delete the "admin" entry from /opt/monitor/config/settings.json
# (or the whole file) and restart lanpulse-collector; the dashboard then offers to create a new one.

import threading, hashlib, hmac, secrets
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from http.cookies import SimpleCookie

WAKE = threading.Event()
_last_test = {"t": 0.0}
class _Sessions:
    """Admin sign-in sessions, kept in /config/sessions.json (mode 600) so restarting the collector
    (updates, reboots) doesn't sign everyone out. Only a SHA-256 of each token is stored."""
    def __init__(self):
        self.path = os.path.join(os.environ.get("LANPULSE_CONFIG_DIR", "/config"), "sessions.json")
        self.lock = threading.Lock()
        try:
            self.d = {k: float(v) for k, v in json.load(open(self.path)).items()}
        except (OSError, ValueError, AttributeError):
            self.d = {}

    @staticmethod
    def _h(t):
        return hashlib.sha256(t.encode()).hexdigest()

    def _save(self):
        try:
            os.makedirs(os.path.dirname(self.path), exist_ok=True)
            tmp = self.path + ".tmp"
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w") as f:
                json.dump(self.d, f)
            os.replace(tmp, self.path)
        except OSError as e:
            log(f"could not save sessions: {e}")

    def valid(self, t):
        with self.lock:
            now = time.time()
            old = [k for k, exp in self.d.items() if exp < now]
            for k in old:
                del self.d[k]
            if old:
                self._save()
            return bool(t) and self._h(t) in self.d

    def add(self, t, seconds):
        with self.lock:
            self.d[self._h(t)] = time.time() + seconds
            self._save()

    def remove(self, t):
        with self.lock:
            if t and self.d.pop(self._h(t), None) is not None:
                self._save()

    def clear(self):
        with self.lock:
            self.d = {}
            self._save()


SESSIONS = _Sessions()
SESSION_HOURS = 12
_login_fail = {"n": 0, "t": 0.0}


def hash_password(pw, salt=None):
    salt = salt or secrets.token_hex(16)
    h = hashlib.pbkdf2_hmac("sha256", pw.encode(), bytes.fromhex(salt), 200_000).hex()
    return {"salt": salt, "hash": h, "algo": "pbkdf2-sha256-200k"}


def check_password(pw, rec):
    if not rec:
        return False
    return hmac.compare_digest(hash_password(pw, rec["salt"])["hash"], rec["hash"])


def gateway_ip():
    try:
        return json.load(open(os.path.join(os.environ.get("PUBLISH_FILE_DIR", "/data"), "netcheck.json"))).get("gateway")
    except (OSError, ValueError):
        return None


def router_error(e, cfg):
    """A router login failure in plain words, and which field in the prompt to look at."""
    text = str(e)
    low = text.lower()
    if isinstance(e, urllib.error.HTTPError):
        if e.code in (401, 403):
            return ("Wrong username or password: the router refused the login. Check the password "
                    "(it's the router's admin password, not the Wi-Fi password)."), "password"
        if e.code == 429:
            return "The router has paused logins after too many tries. Wait a few minutes and try again.", "password"
        if e.code == 404:
            return ("The router answered, but not like this router type would. Check the router type "
                    "and address."), "type"
        return f"The router answered with an error (HTTP {e.code}). Try again in a minute.", None
    if any(w in low for w in ("password", "credential", "unauthori", "login fail", "invalid user", "auth")):
        return "Wrong username or password: the router refused the login.", "password"
    if "timed out" in low or "timeout" in low:
        return f"No answer from {cfg['url']}. Check the address, and that the lanpulse machine is on the router's network.", "url"
    if "refused" in low:
        return f"Nothing is answering at {cfg['url']}. Check the address (http or https?).", "url"
    if "name or service" in low or "nodename" in low or "getaddrinfo" in low:
        return f"Couldn't find {cfg['url']}. Use the router's IP address.", "url"
    if "ssl" in low or "certificate" in low:
        return f"Secure connection to {cfg['url']} failed. Try http:// instead of https:// (or the other way).", "url"
    return f"Couldn't sign in to the router: {text[:200]}", None


_detect_cache = {}


def detect_router(gw):
    """Which kind of router answers at the gateway, so the sign-in prompt can be pre-filled.
    Looks only at pages that need no login. Returns a ROUTER_INFO key or None; cached per gateway."""
    if not gw:
        return None
    hit = _detect_cache.get(gw)
    if hit and time.time() - hit[1] < 3600:
        return hit[0]
    op, kind = _opener()[0], None

    def get(url):
        try:
            r = op.open(urllib.request.Request(url, headers={"User-Agent": "lanpulse"}), timeout=3)
            return r.status, r.read(65536).decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            return e.code, ""
        except Exception:
            return None, ""

    st, body = get(f"http://{gw}/TMI/v1/gateway?get=all")
    if st == 200 and '"device"' in body:
        kind = "tmobile"
    if not kind:
        st, body = get(f"http://{gw}/")
        low = body.lower()
        if "asus" in low and ("login" in low or "main_login" in low):
            kind = "asus"
        elif "luci" in low or get(f"http://{gw}/cgi-bin/luci")[0] in (200, 403):
            kind = "openwrt"
        else:
            st, body = get(f"https://{gw}/")
            if "unifi" in body.lower():
                kind = "unifi"
    _detect_cache[gw] = (kind, time.time())
    return kind


# Hands-on network tools (ping, traceroute, DNS, ARP table…) run on the lanpulse machine itself by
# collector/tools.py (lanpulse-tools.service). It listens only on a Unix socket shared with this
# container; this API passes requests through. No sign-in: anyone on the local network may run the
# tests (Caddy refuses /api/* from outside private addresses); the service limits what can run.
TOOLS_SOCK = os.environ.get("LANPULSE_TOOLS_SOCK", "/tools/tools.sock")


def tools_call(req):
    import socket as _s
    c = _s.socket(_s.AF_UNIX, _s.SOCK_STREAM)
    c.settimeout(10)
    try:
        c.connect(TOOLS_SOCK)
        c.sendall((json.dumps(req) + "\n").encode())
        buf = b""
        while not buf.endswith(b"\n"):
            chunk = c.recv(65536)
            if not chunk:
                break
            buf += chunk
        return json.loads(buf or b"{}")
    except (OSError, ValueError):
        return {"error": "The tools service isn't running on the lanpulse machine. Run box/setup.sh on the lanpulse machine to install it.",
                "missing": True}
    finally:
        c.close()


# HTTPS on/off (admin view, "Encrypted connection"). The web server (Caddy) runs /caddy/http.caddy or
# /caddy/https.caddy; the saved choice is the file /ctl/https-on, which the web container reads when it
# starts. Switching loads the other file through Caddy's admin API, a Unix socket shared only with this
# container, so it applies at once and needs no restart.
CADDY_CTL = os.environ.get("LANPULSE_CADDY_CTL", "/ctl")
CADDY_CONF = os.environ.get("LANPULSE_CADDY_CONF", "/caddy")


def _caddy_admin(method, path, body=None, ctype=None, timeout=20):
    import http.client
    import socket as _s

    class _Unix(http.client.HTTPConnection):
        def connect(self):
            self.sock = _s.socket(_s.AF_UNIX, _s.SOCK_STREAM)
            self.sock.settimeout(timeout)
            self.sock.connect(os.path.join(CADDY_CTL, "admin.sock"))

    c = _Unix("localhost", timeout=timeout)
    try:
        c.request(method, path, body=body, headers={"Content-Type": ctype} if ctype else {})
        r = c.getresponse()
        return r.status, r.read().decode("utf-8", "replace")
    finally:
        c.close()


def https_status():
    """enabled: the saved choice; active: what the web server is really doing (None if it can't be asked)."""
    enabled = os.path.exists(os.path.join(CADDY_CTL, "https-on"))
    try:
        code, body = _caddy_admin("GET", "/config/apps/http/servers", timeout=5)
        servers = json.loads(body) if code == 200 and body.strip() not in ("", "null") else {}
        active = any(str(a).endswith(":443") for srv in servers.values() for a in srv.get("listen", []))
    except (OSError, ValueError) as e:
        log(f"https status: {e}")
        return {"enabled": enabled, "active": None,
                "error": "Can't reach the web server's control socket. Run box/setup.sh on the lanpulse machine."}
    return {"enabled": enabled, "active": active}


def https_set(enable):
    """Load the matching config into the running web server, then save the choice (only if it loaded)."""
    mode = "https" if enable else "http"
    with open(os.path.join(CADDY_CONF, f"{mode}.caddy"), encoding="utf-8") as f:
        conf = f.read().encode()
    result = {}

    def load():                    # the reload runs beside this request, which itself passes through Caddy
        try:
            result["code"], result["body"] = _caddy_admin("POST", "/load", conf, "text/caddyfile", timeout=30)
        except OSError as e:
            result["error"] = str(e)
    t = threading.Thread(target=load, daemon=True)
    t.start()
    t.join(25)
    if t.is_alive():
        raise RuntimeError("The web server is taking long to switch. Reload the page in a minute.")
    if "error" in result:
        raise RuntimeError(f"Can't reach the web server's control socket ({result['error']}). Run box/setup.sh on the lanpulse machine.")
    if result["code"] != 200:
        raise RuntimeError(f"The web server refused the change: {result['body'][:300]}")
    marker = os.path.join(CADDY_CTL, "https-on")
    if enable:
        open(marker, "w").write(time.strftime("%Y-%m-%d %H:%M:%S\n"))
    elif os.path.exists(marker):
        os.remove(marker)
    log(f"HTTPS turned {'on' if enable else 'off'}")
    return https_status()


class SettingsAPI(BaseHTTPRequestHandler):
    server_version = "lanpulse"

    def log_message(self, fmt, *a):
        pass

    def _send(self, code, obj, cookie=None):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        if cookie is not None:
            self.send_header("Set-Cookie", cookie)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    # ---- sessions
    def _token(self):
        try:
            c = SimpleCookie(self.headers.get("Cookie") or "")
            return c["lp_session"].value if "lp_session" in c else None
        except Exception:
            return None

    def _drain(self, n, cap=64 << 20):
        """Read and drop an upload we won't use (up to cap), so the answer reaches the browser."""
        left = min(max(n, 0), cap)
        while left > 0:
            chunk = self.rfile.read(min(1 << 20, left))
            if not chunk:
                break
            left -= len(chunk)

    def _signed_in(self):
        t = self._token()
        return SESSIONS.valid(t)

    def _new_session(self):
        t = secrets.token_urlsafe(32)
        SESSIONS.add(t, SESSION_HOURS * 3600)
        # Secure over HTTPS (Caddy sets X-Forwarded-Proto; the collector is only reachable through Caddy)
        sec = "; Secure" if self.headers.get("X-Forwarded-Proto") == "https" else ""
        return f"lp_session={t}; Path=/api; HttpOnly; SameSite=Strict{sec}; Max-Age={SESSION_HOURS * 3600}"

    def _session_info(self):
        return {"admin_set": bool(load_settings().get("admin")), "signed_in": self._signed_in()}

    def _info(self):
        # pre-fills the router address; no guess when the gateway isn't known
        gw = gateway_ip() or (current_network() or {}).get("gateway") or ""
        types = [{"id": k, **{**v, "url": v["url"].format(gw=gw) if gw else ""}} for k, v in ROUTER_INFO.items()]
        try:
            from history import ntfy_targets
            alerts = ntfy_targets()
        except Exception as e:
            log(f"ntfy lookup failed: {e}")
            alerts = []
        return {"router": router_status(), "router_types": types, "gateway": gw, "alerts": alerts,
                "router_detected": detect_router(gw)}

    def _body(self):
        try:
            n = int(self.headers.get("Content-Length") or 0)
            return json.loads(self.rfile.read(min(n, 65536)) or b"{}")
        except ValueError:
            return None

    def _network(self):
        """Everything the admin view's "This network" card needs."""
        net = current_network()
        known = (net or {}).get("known") or []
        try:
            lists = network_lists()
        except Exception as e:
            log(f"network lists: {e}")
            lists = {}
        try:
            devs = json.load(open(os.path.join(os.environ.get("PUBLISH_FILE_DIR", "/data"), "netcheck.json")))
            devs = (devs.get("extras") or {}).get("devices") or []
        except (OSError, ValueError):
            devs = []
        return {"network": net and {k: v for k, v in net.items() if k != "known"},
                "hostname": (net or {}).get("hostname") or (current_network_file().get("hostname")),
                "online": current_network_file().get("online"),
                "networks": [{**k, "monitors": len(lists.get(k["id"], [])), "rows": lists.get(k["id"], [])} for k in known],
                "discovered": [{k: d.get(k) for k in ("ip", "name", "vendor", "mac", "online", "this_box")}
                               for d in devs if d.get("ip")][:300],
                "wifi": any(os.path.isdir(f"/sys/class/net/{d}/wireless") for d in os.listdir("/sys/class/net"))
                        if os.path.isdir("/sys/class/net") else False}

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/api/session":
            return self._send(200, self._session_info())
        if path.startswith("/api/floorplan/img/"):   # a floor plan picture
            fid = path.rsplit("/", 1)[1]
            plan = next((p for f in (load_settings().get("floorplans") or {}).values() for p in f.get("plans") or []
                         if p.get("id") == fid), None) if re.fullmatch(r"[0-9a-f]{16}", fid) else None
            try:
                body = open(os.path.join(FLOOR_DIR, f"{fid}.{plan['ext']}"), "rb").read() if plan else None
            except OSError:
                body = None
            if not body:
                return self._send(404, {"error": "No such floor plan"})
            self.send_response(200)
            self.send_header("Content-Type", IMG_TYPES[plan["ext"]])
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if path == "/api/walk/ping":                 # walk test: latency (tiny answer)
            return self._send(200, {"t": time.time()})
        if path == "/api/walk/down":                 # walk test: download speed (MB of incompressible data)
            q = urllib.parse.parse_qs(self.path.partition("?")[2])
            try:
                mb = max(1, min(WALK_MAX_MB, int((q.get("mb") or ["50"])[0])))
            except ValueError:
                mb = 50
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Encoding", "identity")       # the web server must not try to compress it
            self.send_header("Content-Length", str(mb << 20))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            try:
                for _ in range(mb):
                    self.wfile.write(_WALK_BUF)
            except (BrokenPipeError, ConnectionResetError):
                pass                                 # the page stops reading after a few seconds: expected
            return
        if path == "/api/logs":                      # the Logs page: everything that happened, newest first
            import logs
            q = urllib.parse.parse_qs(self.path.partition("?")[2])
            try:
                days = int((q.get("days") or ["7"])[0])
            except ValueError:
                days = 7
            return self._send(200, logs.query(LATEST.get("snap"), days, net_id(), walk_results(), log))
        if path == "/api/walk":                      # walk test results so far
            return self._send(200, {"results": walk_results(), "rev": walk_rev()})
        if path == "/api/helper/wifi-scan.ps1":      # the Windows laptop scan helper, with this machine's address in it
            try:
                body = helper_script(self.headers.get("X-Forwarded-Host") or self.headers.get("Host"),
                                     (self.headers.get("X-Forwarded-Proto") or "http").lower()).encode("utf-8")
            except OSError:
                return self._send(404, {"error": "helper not installed"})
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Disposition", 'attachment; filename="lanpulse-wifi-scan.ps1"')
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if path == "/api/whoami":                    # the viewing device's address, so the page can name it from the device list
            ip = (self.headers.get("X-Forwarded-For") or "").split(",")[0].strip() or self.client_address[0]
            return self._send(200, {"ip": ip})
        if path == "/api/network":
            if not self._signed_in():
                return self._send(401, {"error": "Sign in as administrator first", **self._session_info()})
            return self._send(200, self._network())
        if path == "/api/tools":                     # open to the local network, like the dashboard
            return self._send(200, tools_call({"op": "list"}))
        if path == "/api/alerts":
            if not self._signed_in():
                return self._send(401, {"error": "Sign in as administrator first", **self._session_info()})
            return self._send(200, alerts_overview())
        if path == "/api/https":
            if not self._signed_in():
                return self._send(401, {"error": "Sign in as administrator first", **self._session_info()})
            return self._send(200, https_status())
        if path == "/api/settings":
            if not self._signed_in():
                return self._send(401, {"error": "Sign in as administrator first", **self._session_info()})
            return self._send(200, {**self._info(), **self._session_info()})
        if path == "/api/os-update":
            if not self._signed_in():
                return self._send(401, {"error": "Sign in as administrator first", **self._session_info()})
            return self._send(200, os_update_status())
        self._send(404, {"error": "not found"})

    def do_POST(self):
        path = self.path.split("?")[0]
        if path == "/api/walk/up":                   # walk test: upload speed; the data is read and thrown away
            try:
                n = min(int(self.headers.get("Content-Length") or 0), 64 << 20)
            except ValueError:
                n = 0
            got = 0
            while got < n:
                chunk = self.rfile.read(min(1 << 20, n - got))
                if not chunk:
                    break
                got += len(chunk)
            return self._send(200, {"bytes": got})
        if path == "/api/floorplan/upload":          # a floor plan picture (signed in), raw bytes, ?name=
            # read the whole upload before answering, even a refusal: answering half-way through makes
            # browsers report "Failed to fetch" instead of showing the answer
            try:
                n = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                n = 0
            if not 0 < n <= FLOOR_MAX:
                self._drain(n)
                return self._send(400, {"error": f"The picture must be under {FLOOR_MAX >> 20} MB"})
            data = self.rfile.read(n)
            if not self._signed_in():
                return self._send(401, {"error": "Sign in as administrator first"})
            kind = img_kind(data)
            if not kind:
                return self._send(400, {"error": "That isn't a PNG, JPEG, WebP or GIF picture"})
            q = urllib.parse.parse_qs(self.path.partition("?")[2])
            name = " ".join(str((q.get("name") or [""])[0]).split())[:40] or "Floor plan"
            s = load_settings()
            f = floor_here(s)
            if len(f["plans"]) >= FLOOR_PLANS:
                return self._send(400, {"error": f"Up to {FLOOR_PLANS} floor plans; remove one first"})
            fid = secrets.token_hex(8)
            os.makedirs(FLOOR_DIR, exist_ok=True)
            fd = os.open(os.path.join(FLOOR_DIR, f"{fid}.{kind}"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "wb") as fh:
                fh.write(data)
            f["plans"].append({"id": fid, "name": name, "ext": kind, "t": int(time.time())})
            save_settings(s)
            log(f"floor plan '{name}' added ({len(data) >> 10} KB)")
            WAKE.set()
            return self._send(200, {"ok": True, "id": fid})
        if path == "/api/airspace/report":           # a laptop's Wi-Fi scan (wifi-scan.ps1); up to 2 MB
            try:
                n = int(self.headers.get("Content-Length") or 0)
                req = json.loads(self.rfile.read(n) or b"{}") if n <= (2 << 20) else self._drain(n)
            except ValueError:
                req = None
            if not isinstance(req, dict):
                return self._send(400, {"error": "bad report"})
            ip = (self.headers.get("X-Forwarded-For") or "").split(",")[0].strip() or self.client_address[0]
            r = clean_report(req, ip)
            if not r["networks"]:
                return self._send(400, {"error": "The report has no access points in it"})
            _write_private(report_path(r["id"]), r)
            if r["spot"]:
                spot_scan_add(r)
            log(f"airspace report from {r['host']}{' at ' + r['spot'] if r['spot'] else ''}: {len(r['networks'])} access points")
            WAKE.set()
            return self._send(200, {"ok": True, "networks": len(r["networks"])})
        req = self._body()
        if req is None:
            return self._send(400, {"error": "bad request"})
        if path == "/api/admin/setup":                       # first-time: create the admin password
            s = load_settings()
            if s.get("admin"):
                return self._send(409, {"error": "An administrator password already exists. Sign in instead."})
            pw = str(req.get("password") or "")
            if len(pw) < 8:
                return self._send(400, {"error": "Use at least 8 characters"})
            s["admin"] = hash_password(pw)
            save_settings(s)
            log("administrator password created from the dashboard")
            return self._send(200, {"ok": True, "admin_set": True, "signed_in": True}, cookie=self._new_session())
        if path == "/api/login":
            if _login_fail["n"] >= 5 and time.time() - _login_fail["t"] < 60:
                return self._send(429, {"error": "Too many wrong tries. Wait a minute and try again."})
            if check_password(str(req.get("password") or ""), load_settings().get("admin")):
                _login_fail["n"] = 0
                return self._send(200, {"ok": True, "admin_set": True, "signed_in": True}, cookie=self._new_session())
            _login_fail.update(n=_login_fail["n"] + 1, t=time.time())
            time.sleep(1)
            return self._send(403, {"error": "That password isn't right"})
        if path == "/api/logout":
            SESSIONS.remove(self._token())
            return self._send(200, {"ok": True, "signed_in": False},
                              cookie="lp_session=; Path=/api; HttpOnly; SameSite=Strict; Max-Age=0")
        if path == "/api/admin/password":                    # change the admin password (signed in)
            if not self._signed_in():
                return self._send(401, {"error": "Sign in as administrator first"})
            if not check_password(str(req.get("current") or ""), load_settings().get("admin")):
                time.sleep(1)
                return self._send(403, {"error": "The current password isn't right"})
            pw = str(req.get("password") or "")
            if len(pw) < 8:
                return self._send(400, {"error": "Use at least 8 characters"})
            s = load_settings()
            s["admin"] = hash_password(pw)
            save_settings(s)
            SESSIONS.clear()
            return self._send(200, {"ok": True}, cookie=self._new_session())
        if path == "/api/https":                             # turn HTTPS on or off (signed in)
            if not self._signed_in():
                return self._send(401, {"error": "Sign in as administrator first"})
            if not isinstance(req, dict) or not isinstance(req.get("enabled"), bool):
                return self._send(400, {"error": "enabled must be true or false"})
            try:
                return self._send(200, {"ok": True, **https_set(req["enabled"])})
            except (OSError, RuntimeError) as e:
                log(f"https switch: {e}")
                return self._send(500, {"error": str(e)})
        if path == "/api/alerts/test":                       # send a test push to each ntfy topic (signed in)
            if not self._signed_in():
                return self._send(401, {"error": "Sign in as administrator first"})
            if time.time() - _last_test["t"] < 10:
                return self._send(429, {"error": "One moment: wait a few seconds between tests"})
            _last_test["t"] = time.time()
            from history import ntfy_targets
            sent, skipped = [], []
            for t in ntfy_targets():
                if not t["active"] or t["login"]:
                    skipped.append(t["topic"])
                    continue
                try:
                    http(f"{t['server']}/{urllib.parse.quote(t['topic'])}", method="POST",
                         data="Test alert from the network monitor. If you see this, phone alerts work.".encode(),
                         headers={"Title": "lanpulse test", "Tags": "white_check_mark"})
                    sent.append(t["topic"])
                except Exception as e:
                    return self._send(502, {"error": f"Couldn't send: {str(e)[:120]}"})
            if not sent:
                return self._send(400, {"error": "No phone-alert topic to test" + (" (it needs a login: send a test from Uptime Kuma)" if skipped else "")})
            return self._send(200, {"ok": True, "sent": len(sent)})
        if path == "/api/device/name":                       # rename a device (signed in); "" clears it
            if not self._signed_in():
                return self._send(401, {"error": "Sign in as administrator first"})
            mac = str(req.get("mac") or "").strip().upper()
            name = " ".join(str(req.get("name") or "").split())[:60]
            if not re.fullmatch(r"([0-9A-F]{2}:){5}[0-9A-F]{2}", mac):
                return self._send(400, {"error": "That isn't a MAC address"})
            s = load_settings()
            names = s.setdefault("device_names", {})
            names[mac] = name                    # "" is kept so netcheck can clear the name in NetAlertX too
            save_settings(s)
            log(f"device {mac} renamed from the dashboard")
            WAKE.set()
            return self._send(200, {"ok": True, "mac": mac, "name": name})
        if path == "/api/network":                           # changes the host carries out (signed in)
            if not self._signed_in():
                return self._send(401, {"error": "Sign in as administrator first"})
            kind = str(req.get("type") or "")
            allowed = {"rename": ("network", "name"), "monitors": ("network", "rows"), "forget": ("network",),
                       "wifi_scan": (), "wifi_join": ("ssid", "password"), "confirm": ("candidate",),
                       "reject": ("candidate",), "split": ()}
            if kind not in allowed:
                return self._send(400, {"error": "unknown request"})
            res = host_request({"type": kind, **{k: req.get(k) for k in allowed[kind]}},
                               wait=90 if kind in ("monitors", "wifi_join", "forget", "confirm", "split") else 45)
            if res is None:
                return self._send(202, {"ok": None, "pending": True,
                                        "error": "Still working on it. Check again in a minute."})
            WAKE.set()
            return self._send(200, {**res, **({} if kind == "wifi_scan" else {"state": self._network()})})
        if path == "/api/alerts":                            # alert switches (signed in)
            if not self._signed_in():
                return self._send(401, {"error": "Sign in as administrator first", **self._session_info()})
            changes = {}
            if isinstance(req.get("checks"), dict):
                off = set(load_alert_switches().get("checks_off", []))
                for k, on in req["checks"].items():
                    (off.discard if on else off.add)(str(k)[:80])
                changes["checks_off"] = sorted(off)
            if isinstance(req.get("new_devices"), bool):
                changes["new_devices"] = req["new_devices"]
            if changes:
                save_alert_switches(changes)
            mon, watch, unwatch = req.get("monitors"), req.get("watch"), req.get("unwatch")
            if mon or watch or unwatch:
                res = host_request({"type": "alerts", "monitors": mon if isinstance(mon, dict) else {},
                                    "watch": watch if isinstance(watch, list) else [],
                                    "unwatch": unwatch if isinstance(unwatch, list) else []},
                                   wait=120 if watch or unwatch else 30)
                if res is None:
                    return self._send(202, {"ok": None, "pending": True,
                                            "error": "Still working on it. Check again in a minute.", **alerts_overview()})
                if not res.get("ok"):
                    return self._send(400, {"error": res.get("error") or "Couldn't change that", **alerts_overview()})
                WAKE.set()                           # rebuild the snapshot so the dashboard follows the switches
            return self._send(200, {"ok": True, **alerts_overview()})
        if path == "/api/display":                           # the lanpulse machine's own screen: sleep until a key is pressed
            # only from the wall screen on the lanpulse machine itself (it reaches Caddy through Docker's gateway or
            # loopback), or by a signed-in administrator; another computer's Sleep button just blanks that browser
            ip = (self.headers.get("X-Forwarded-For") or "").split(",")[0].strip()
            from_box = ip.startswith("127.") or ip == "::1" or bool(re.fullmatch(r"172\.(1[6-9]|2\d|3[01])\.\d+\.1", ip))
            if not (from_box or self._signed_in()):
                return self._send(403, {"error": "Only the lanpulse machine's own screen can be put to sleep from here"})
            res = host_request({"type": "display", "on": bool(req.get("on"))}, wait=15)
            if res is None:
                return self._send(504, {"error": "The lanpulse machine didn't answer in time"})
            return self._send(200 if res.get("ok") else 400, res)
        if path == "/api/os-update":                         # check / install OS updates, restart (signed in)
            if not self._signed_in():
                return self._send(401, {"error": "Sign in as administrator first"})
            action = req.get("action")
            if action not in ("check", "install", "restart"):
                return self._send(400, {"error": "action must be check, install or restart"})
            res = host_request({"type": "os_update", "action": action}, wait=30)
            if res is None:
                return self._send(504, {"error": "The lanpulse machine didn't answer in time", **os_update_status()})
            if not res.get("ok"):
                return self._send(409, {"error": res.get("error") or "Couldn't do that", **os_update_status()})
            if action != "restart":
                time.sleep(1.5)                              # let the script write its first state
            return self._send(200, {"ok": True, **os_update_status()})
        if path == "/api/wifi/live":                         # Wi-Fi signal page: live placement check, no sign-in
            if req.get("stop"):
                _wifi_live["until"] = 0
            else:
                _wifi_live["until"] = time.time() + WIFI_LIVE_MINUTES * 60
                if time.time() - _router_cache["t"] > 15:    # ask the router now (not more than every 15 s)
                    _router_cache["t"] = 0
            WAKE.set()
            return self._send(200, {"ok": True, **wifi_live_status()})
        if path in ("/api/floorplan/delete", "/api/floorplan/rename"):   # (signed in)
            if not self._signed_in():
                return self._send(401, {"error": "Sign in as administrator first"})
            s = load_settings()
            f = floor_here(s)
            plan = next((p for p in f["plans"] if p["id"] == req.get("id")), None)
            if not plan:
                return self._send(404, {"error": "No such floor plan"})
            if path.endswith("rename"):
                plan["name"] = " ".join(str(req.get("name") or "").split())[:40] or plan["name"]
            else:
                f["plans"].remove(plan)
                f["pins"] = {k: v for k, v in f["pins"].items() if v.get("plan") != plan["id"]}
                try:
                    os.remove(os.path.join(FLOOR_DIR, f"{plan['id']}.{plan['ext']}"))
                except OSError:
                    pass
            save_settings(s)
            WAKE.set()
            return self._send(200, {"ok": True})
        if path == "/api/floorplan/pin":                     # put a place or node on a plan, move it, or take it off
            key = str(req.get("key") or "")
            if not re.fullmatch(r"p:\S(?:.{0,58}\S)?|n:([0-9A-F]{2}:){5}[0-9A-F]{2}", key):
                return self._send(400, {"error": "Bad pin"})
            s = load_settings()
            f = floor_here(s)
            if req.get("remove"):
                f["pins"].pop(key, None)
            else:
                x, y = _clamp(req.get("x"), 0, 1, 4), _clamp(req.get("y"), 0, 1, 4)
                if x is None or y is None or not any(p["id"] == req.get("plan") for p in f["plans"]):
                    return self._send(400, {"error": "Bad pin position"})
                if key not in f["pins"] and len(f["pins"]) >= 400:
                    return self._send(400, {"error": "Too many pins"})
                f["pins"][key] = {"plan": req["plan"], "x": x, "y": y}
            save_settings(s)
            WAKE.set()
            return self._send(200, {"ok": True})
        if path == "/api/device/place":                      # where a device is ("Laundry room"); "" clears it.
            # No sign-in: a place is only a label, and it is set from a phone while walking around.
            mac = str(req.get("mac") or "").strip().upper()
            place = " ".join(str(req.get("place") or "").split())[:60]
            if not re.fullmatch(r"([0-9A-F]{2}:){5}[0-9A-F]{2}", mac):
                return self._send(400, {"error": "That isn't a MAC address"})
            s = load_settings()
            places = places_here(s)
            if place:
                if mac not in places and len(places) >= 1000:
                    return self._send(400, {"error": "Too many devices have places"})
                places[mac] = place
            else:
                places.pop(mac, None)
            save_settings(s)
            WAKE.set()
            return self._send(200, {"ok": True, "mac": mac, "place": place})
        if path == "/api/walk/result":                       # walk test: keep one result
            ip = (self.headers.get("X-Forwarded-For") or "").split(",")[0].strip() or self.client_address[0]
            rows = walk_add(req, ip)
            WAKE.set()                                       # other walkers' pages see it at the next refresh
            return self._send(200, {"ok": True, "results": rows})
        if path == "/api/walk/turn":                         # walk test: take or give back the speed-test turn
            tok = str(req.get("token") or "")[:40]
            if not tok:
                return self._send(400, {"error": "no token"})
            return self._send(200, walk_turn(tok, " ".join(str(req.get("device") or "another device").split())[:60],
                                             bool(req.get("done"))))
        if path == "/api/walk/delete":                       # walk test: remove one result, one device's or all (signed in)
            if not self._signed_in():
                return self._send(401, {"error": "Sign in as administrator first"})
            rows = walk_drop(req.get("id"), bool(req.get("all")), str(req.get("device") or "")[:40] or None)
            WAKE.set()
            return self._send(200, {"ok": True, "results": rows})
        if path == "/api/walk/edit":                         # walk test: rename a result's spot or device (signed in)
            if not self._signed_in():
                return self._send(401, {"error": "Sign in as administrator first"})
            rows = walk_edit(req)
            if rows is None:
                return self._send(404, {"error": "That result is gone (someone removed it)"})
            WAKE.set()
            return self._send(200, {"ok": True, "results": rows})
        if path == "/api/airspace/report/delete":            # forget a laptop's scan (signed in)
            if not self._signed_in():
                return self._send(401, {"error": "Sign in as administrator first"})
            rid = re.sub(r"[^a-z0-9._-]", "", str(req.get("id") or "").lower())
            try:
                os.remove(report_path(rid))
            except OSError:
                pass
            WAKE.set()
            return self._send(200, {"ok": True})
        if path == "/api/presence":                          # "Which one is it?": who is connected right now
            res = tools_call({"op": "presence"})
            return self._send(200 if "error" not in res else (503 if res.get("missing") else 400), res)
        if path == "/api/device/identify":                   # "Identify now": check one device again, no sign-in
            mac = str(req.get("mac") or "").strip().lower()
            if not re.fullmatch(r"([0-9a-f]{2}:){5}[0-9a-f]{2}", mac):
                return self._send(400, {"error": "That isn't a MAC address"})
            last = _identify_asked.get(mac, 0)
            if time.time() - last < 60:
                return self._send(200, {"ok": True, "asked": int(last), "again": True})
            res = host_request({"type": "identify", "macs": [mac]}, wait=20)
            if res is None:
                return self._send(504, {"error": "The lanpulse machine didn't answer in time"})
            if res.get("ok"):
                _identify_asked[mac] = res.get("asked") or time.time()
            return self._send(200 if res.get("ok") else 400, res)
        if path in ("/api/tools/run", "/api/tools/poll", "/api/tools/stop"):   # no sign-in needed
            res = tools_call({**req, "op": path.rsplit("/", 1)[1]})
            return self._send(200 if "error" not in res else (503 if res.get("missing") else 400), res)
        if path != "/api/router":
            return self._send(404, {"error": "not found"})
        if not self._signed_in():
            return self._send(401, {"error": "Sign in as administrator first"})
        action = req.get("action", "save")
        nid = (current_network() or {}).get("id")
        if not nid:
            return self._send(409, {"error": "The lanpulse machine hasn't worked out which network it is on yet. Try again in a minute."})
        if action == "remove":
            s = load_settings()
            s.setdefault("routers", {})[nid] = {"type": "none"}
            s.pop("router", None)
            save_settings(s)
            _router_cache.update(t=0, data=None, error=None, key=None)
            WAKE.set()
            return self._send(200, {"ok": True, **self._info()})
        kind = str(req.get("type", "")).strip().lower()
        if kind not in ROUTERS:
            return self._send(400, {"error": "Choose a router type"})
        cur = router_config()
        url = str(req.get("url", "")).strip()
        user = str(req.get("user", "")).strip()
        password = req.get("password") or ""
        if not password and kind == cur["type"] and url == cur["url"]:
            password = cur["password"]           # keep the saved one when only re-testing / renaming
        cfg = {"type": kind, "url": url, "user": user, "password": password}
        if time.time() - _last_test["t"] < 3:
            return self._send(429, {"error": "One moment, still busy with the last try"})
        _last_test["t"] = time.time()
        try:
            data = fetch_router(cfg)
        except Exception as e:
            msg, field = router_error(e, cfg)
            return self._send(200, {"ok": False, "error": msg, "field": field})
        bands = {}
        for c in data["clients"]:
            k = "wired" if c["link"]["type"] == "wired" else (f"{c['link']['band']} GHz" if c['link'].get('band') else "Wi-Fi (band not reported)")
            bands[k] = bands.get(k, 0) + 1
        out = {"ok": True, "nodes": len(data["nodes"]), "clients": len(data["clients"]), "client_bands": bands}
        if action == "save":
            s = load_settings()
            s.setdefault("routers", {})[nid] = cfg
            s.pop("router", None)
            save_settings(s)
            _router_cache.update(t=time.time(), data=data, error=None, key=(kind, url, user, password))
            WAKE.set()
            out["saved"] = True
        self._send(200, out)


REQUESTS = os.path.join(CONFIG_DIR, "requests")


def os_update_status():
    """Admin view, Operating system updates: what os-update.sh last wrote, plus the end of its log."""
    try:
        st = json.load(open(os.path.join(CONFIG_DIR, "os-update.json")))
    except (OSError, ValueError):
        st = {"state": None}
    try:
        with open(os.path.join(CONFIG_DIR, "os-update.log"), errors="replace") as f:
            st["log"] = "".join(f.readlines()[-60:])[-8000:]
    except OSError:
        st["log"] = ""
    if st.get("state") in ("checking", "installing") and time.time() - (st.get("started") or 0) > 3 * 3600:
        st["state"] = "failed"                               # cut off (a power cut or restart mid-update)
    return st


_identify_asked = {}          # mac -> when "Identify now" was last asked (one request a minute per device)

# ------------------------------------------------------------------- walk test + laptop Wi-Fi scans
# Walk test (?view=walk): a phone or laptop measures its own connection to the lanpulse machine (latency,
# download, upload) from where it stands; results are kept in config/walk.json for everyone to see.
# Laptop scans: box/helpers/wifi-scan.ps1 on a Windows laptop sends what its (newer) Wi-Fi adapter hears;
# kept per computer in config/airspace-reports/, shown on the Wi-Fi airspace page under "Heard by".
WALK_FILE = os.path.join(CONFIG_DIR, "walk.json")
WALK_KEEP = 500
WALK_MAX_MB = 200
_WALK_BUF = os.urandom(1 << 20)           # incompressible test data, sent over and over
REPORTS_DIR = os.path.join(CONFIG_DIR, "airspace-reports")
REPORT_DAYS = 14                          # older laptop scans are dropped from the page
HELPER_PS1 = os.path.join(os.path.dirname(os.path.abspath(__file__)), "wifi-scan.ps1")


def _write_private(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(data, f)
    os.replace(tmp, path)


def net_id():
    """The network the lanpulse machine is on now: walk results, places and laptop scans belong to it,
    so a visit to another site starts with an empty list and coming home brings yours back."""
    return (current_network() or {}).get("id") or "default"


def _walk_all():
    try:
        rows = json.load(open(WALK_FILE))
    except (OSError, ValueError):
        return []
    if not isinstance(rows, list):
        return []
    if any("net" not in r for r in rows):          # results from before networks were kept apart
        nid = net_id()
        for r in rows:
            r.setdefault("net", nid)
        _write_private(WALK_FILE, rows)
    return rows


def walk_results():
    """This network's walk-test results."""
    nid = net_id()
    return [r for r in _walk_all() if r.get("net") == nid]


def walk_keep(rows_here):
    """Save this network's results (last WALK_KEEP), keeping other networks' as they are."""
    nid = net_id()
    _write_private(WALK_FILE, [r for r in _walk_all() if r.get("net") != nid] + rows_here[-WALK_KEEP:])
    return rows_here[-WALK_KEEP:]


# ------------------------------------------------------------------- floor plans
# Pictures of the building (a phone photo of the fire-exit plan is fine) with pins: places ("p:<place>") and
# router / mesh nodes ("n:<MAC>") at x, y (0-1 across and down the picture). Per network, in settings
# "floorplans" {network: {"plans": [{id, name, ext, t}], "pins": {key: {plan, x, y}}}}; pictures in
# config/floorplans/<id>.<ext>. Adding or removing a picture needs the sign-in; pins don't (they're labels).
FLOOR_DIR = os.path.join(CONFIG_DIR, "floorplans")
FLOOR_MAX = 12 << 20
FLOOR_PLANS = 8
IMG_TYPES = {"png": "image/png", "jpg": "image/jpeg", "webp": "image/webp", "gif": "image/gif"}


def img_kind(b):
    """The picture's type from its first bytes (never trust the name or the sender): PNG, JPEG, WebP, GIF."""
    if b[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if b[:3] == b"\xff\xd8\xff":
        return "jpg"
    if b[:4] == b"RIFF" and b[8:12] == b"WEBP":
        return "webp"
    if b[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    return None


def floor_here(s):
    f = s.setdefault("floorplans", {}).setdefault(net_id(), {})
    f.setdefault("plans", [])
    f.setdefault("pins", {})
    return f


def places_here(s=None):
    """This network's device places {MAC: place} from settings "places" {network: {...}}. The first
    version kept one list ("device_places"); it moves to the network the machine is on when first read."""
    s = s if s is not None else load_settings()
    nid = net_id()
    if "device_places" in s:
        s.setdefault("places", {}).setdefault(nid, {}).update(s.pop("device_places") or {})
        save_settings(s)
    return s.setdefault("places", {}).setdefault(nid, {})


def _clamp(v, lo, hi, nd=1):
    try:
        v = float(v)
    except (TypeError, ValueError):
        return None
    return round(min(hi, max(lo, v)), nd) if v == v else None


# Several phones and laptops can walk at once: each result is kept with its own device (IP and MAC), the
# results file is only changed under WALK_LOCK, and the speed part takes turns (WALK_TURN) because two
# tests at the same moment share the lanpulse machine's link and would each measure about half.
WALK_LOCK = threading.Lock()
WALK_TURN = {"token": None, "by": None, "until": 0.0}
WALK_TURN_SECS = 45                        # one speed test takes about 15 s; a page that vanishes frees it after this


def walk_turn(token, device, done=False):
    """Take (or give back) the speed-test turn. {"ok": true} or {"ok": false, "by", "wait"} while another runs."""
    now = time.time()
    with WALK_LOCK:
        t = WALK_TURN
        if done:
            if t["token"] == token:
                t.update(token=None, by=None, until=0.0)
            return {"ok": True}
        if t["token"] in (None, token) or now > t["until"]:
            t.update(token=token, by=device, until=now + WALK_TURN_SECS)
            return {"ok": True}
        return {"ok": False, "by": t["by"], "wait": max(1, round(t["until"] - now))}


def _mac_for(ip):
    snap = LATEST.get("snap") or {}
    ex = snap.get("extras") or {}
    for d in (ex.get("clients") or []) + (ex.get("devices") or []):
        if d.get("ip") == ip and d.get("mac"):
            return d["mac"].upper()
    return None


def walk_rev():
    try:
        return os.stat(WALK_FILE).st_mtime_ns // 1000000
    except OSError:
        return 0


def walk_edit(req):
    """Admin: change a result's spot or device name. Returns the list, or None if there's no such result."""
    txt = lambda k, n: " ".join(str(req.get(k) or "").split())[:n]
    with WALK_LOCK:
        rows = walk_results()
        r = next((r for r in rows if r.get("id") == req.get("id")), None)
        if r is None:
            return None
        if txt("spot", 60):
            r["spot"] = txt("spot", 60)
        if "device" in req:
            r["device"] = txt("device", 60) or None
        r["edited"] = int(time.time())
        return walk_keep(rows)


def walk_drop(rid=None, everything=False, device=None):
    with WALK_LOCK:
        rows = walk_results()
        if everything:
            rows = []
        elif device:
            rows = [r for r in rows if (r.get("mac") or r.get("ip")) != device]
        else:
            rows = [r for r in rows if r.get("id") != rid]
        return walk_keep(rows)


def walk_add(req, ip):
    """Store one walk-test result (numbers only, short texts) and return the list."""
    txt = lambda k, n: " ".join(str(req.get(k) or "").split())[:n] or None
    row = {"id": secrets.token_hex(6), "t": int(time.time()), "ip": ip, "mac": _mac_for(ip),
           "spot": txt("spot", 60) or "(no name)", "device": txt("device", 60),
           "down_mbps": _clamp(req.get("down_mbps"), 0, 100000), "up_mbps": _clamp(req.get("up_mbps"), 0, 100000),
           "ping_ms": _clamp(req.get("ping_ms"), 0, 60000), "jitter_ms": _clamp(req.get("jitter_ms"), 0, 60000),
           "rssi": _clamp(req.get("rssi"), -120, 0, 0), "band": txt("band", 8), "node": txt("node", 60),
           "link": txt("link", 12), "signal_old": bool(req.get("signal_old")), "net": net_id()}
    with WALK_LOCK:
        return walk_keep(walk_results() + [row])


def walk_summary():
    """extras.walk for the dashboard button: the latest result for each spot (most recent first, up to 30)."""
    rows = walk_results()
    if not rows:
        return None
    latest = {}
    for r in rows:
        latest[r.get("spot")] = r
    spots = sorted(latest.values(), key=lambda r: r.get("t") or 0, reverse=True)[:30]
    keep = ("spot", "t", "down_mbps", "up_mbps", "ping_ms", "rssi", "signal_old", "device")
    return {"count": len(rows), "last_t": rows[-1].get("t"), "rev": walk_rev(),
            "devices": len({r.get("mac") or r.get("ip") for r in rows}),
            "spots": [{k: r.get(k) for k in keep} for r in spots]}


def _freq_band(f):
    if f < 3000:
        return "2.4", int(round((f - 2407) / 5)) if f != 2484 else 14
    if f < 5925:
        return "5", int(round((f - 5000) / 5))
    return "6", int(round((f - 5950) / 5))


def clean_report(req, ip):
    """A laptop's scan, checked field by field (it comes from any computer on the local network)."""
    host = re.sub(r"[^A-Za-z0-9._-]", "", str(req.get("host") or ""))[:40] or ip.replace(":", "-")
    mac = re.compile(r"([0-9a-f]{2}:){5}[0-9a-f]{2}")
    txt = lambda v, n: " ".join(str(v or "").split())[:n] or None
    nets, seen = [], set()
    for n in (req.get("networks") or [])[:600]:
        if not isinstance(n, dict):
            continue
        bssid = str(n.get("bssid") or "").lower()
        f = _clamp(n.get("freq_mhz"), 0, 8000)
        if not mac.fullmatch(bssid) or bssid in seen or not f or not 2400 <= f <= 7200:
            continue
        seen.add(bssid)
        band, chan = _freq_band(f)
        sec = txt(n.get("security"), 20) or "?"
        nets.append({"bssid": bssid, "ssid": txt(n.get("ssid"), 32), "band": band, "channel": chan,
                     "signal_dbm": _clamp(n.get("signal_dbm"), -120, 0, 0), "secure": sec != "Open", "security": sec,
                     "width_mhz": int(_clamp(n.get("width_mhz"), 20, 320, 0) or 0) or None,
                     "utilisation_pct": _clamp(n.get("utilisation_pct"), 0, 100, 0),
                     "stations": int(_clamp(n.get("stations"), 0, 9999, 0) or 0) if n.get("stations") is not None else None,
                     "phy": txt(n.get("phy"), 24)})
    c = req.get("connected") if isinstance(req.get("connected"), dict) else None
    conn = None
    if c and mac.fullmatch(str(c.get("bssid") or "").lower()):
        f = _clamp(c.get("freq_mhz"), 0, 8000)
        conn = {"ssid": txt(c.get("ssid"), 32), "bssid": str(c["bssid"]).lower(), "phy": txt(c.get("phy"), 24),
                "band": _freq_band(f)[0] if f and f >= 2400 else None, "channel": _freq_band(f)[1] if f and f >= 2400 else None,
                "signal_dbm": _clamp(c.get("signal_dbm"), -120, 0, 0), "rx_mbps": _clamp(c.get("rx_mbps"), 0, 100000, 0),
                "tx_mbps": _clamp(c.get("tx_mbps"), 0, 100000, 0)}
    return {"id": host.lower(), "host": host, "ip": ip, "adapter": txt(req.get("adapter"), 80), "os": txt(req.get("os"), 60),
            "generated": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
            "connected": conn, "networks": nets, "spot": txt(req.get("spot"), 60), "net": net_id()}


SPOTS_FILE = os.path.join(CONFIG_DIR, "spot-scans.json")
SPOTS_KEEP = 600


def spot_scan_add(r):
    """A laptop scan taken at a named spot (wifi-scan.ps1 -Spot / -Walk): kept, the 40 strongest access
    points only, so each place can show which of your access points (mesh nodes) are heard there and how well."""
    try:
        rows = json.load(open(SPOTS_FILE))
    except (OSError, ValueError):
        rows = []
    nets = sorted(r["networks"], key=lambda n: -(n["signal_dbm"] or -120))[:40]
    rows.append({"net": r["net"], "spot": r["spot"], "host": r["host"], "t": int(time.time()), "connected": r["connected"],
                 "heard": [{k: n.get(k) for k in ("bssid", "ssid", "band", "channel", "signal_dbm", "width_mhz", "utilisation_pct")}
                           for n in nets]})
    _write_private(SPOTS_FILE, rows[-SPOTS_KEEP:])


def report_path(rid):
    return os.path.join(REPORTS_DIR, f"{re.sub(r'[^A-Za-z0-9_-]', '', net_id())}--{rid}.json")


def attach_airspace_reports(snap):
    """extras.airspace_reports: each laptop's latest scan, worked out like the lanpulse machine's own
    (your networks starred, channels and congestion, network names), plus which access points only it heard."""
    try:
        files = [f for f in os.listdir(REPORTS_DIR) if f.endswith(".json")]
    except OSError:
        return
    box = snap["extras"].get("airspace") or {}
    own_ssids = set(box.get("own_ssids") or [])
    box_bssids = {n.get("bssid") for n in box.get("networks") or []}
    own_box = [n["bssid"] for n in box.get("networks") or [] if n.get("own") and n.get("bssid")]
    tails, heads = {b[-5:] for b in own_box}, {b[:14] for b in own_box}
    import netcheck as _nc                    # same folder: the lanpulse machine's own airspace maths
    out, cut, nid = [], time.time() - REPORT_DAYS * 86400, net_id()
    is_own = lambda n, extra=(): bool(n.get("ssid") and (n["ssid"] in own_ssids or n["ssid"] in extra)) \
        or n["bssid"][-5:] in tails or n["bssid"][:14] in heads
    # spot scans: the latest one at each spot on this network, only your own access points
    try:
        spots = [s for s in json.load(open(SPOTS_FILE)) if s.get("net") == nid]
    except (OSError, ValueError):
        spots = []
    latest = {}
    for s in spots:
        latest[s["spot"].lower()] = s
    if latest:
        snap["extras"]["spot_scans"] = [
            {"spot": s["spot"], "host": s["host"], "t": s["t"], "connected": s.get("connected"),
             "heard": [n for n in s["heard"] if is_own(n, {(s.get("connected") or {}).get("ssid")})]}
            for s in sorted(latest.values(), key=lambda s: -s["t"])]
    for f in files:
        try:
            r = json.load(open(os.path.join(REPORTS_DIR, f)))
            if r.get("net") != nid or datetime.datetime.fromisoformat(r["generated"]).timestamp() < cut:
                continue
            nets = r.get("networks") or []
            for n in nets:
                n["own"] = bool(n.get("ssid") and n["ssid"] in own_ssids) or n["bssid"][-5:] in tails or n["bssid"][:14] in heads
                n["only_here"] = bool(box_bssids) and n["bssid"] not in box_bssids
            ssids, hidden = _nc.ssid_summary(nets)
            out.append({**r, "networks": sorted(nets, key=lambda n: (not n["own"], float(n["band"]), -(n["signal_dbm"] or -100))),
                        "channels": _nc.congestion(nets, {n["bssid"] for n in nets if n["own"]}),
                        "ssids": ssids, "hidden_count": hidden, "own_ssids": sorted(own_ssids),
                        "adapter_bands": sorted({n["band"] for n in nets}, key=float),
                        "only_here": sum(1 for n in nets if n["only_here"])})
        except Exception as e:
            log(f"airspace report {f}: {e}")
    if out:
        snap["extras"]["airspace_reports"] = sorted(out, key=lambda r: r["generated"], reverse=True)


def helper_script(host, proto):
    """The Windows scan helper with this lanpulse machine's address filled in."""
    if not re.fullmatch(r"[A-Za-z0-9.:\[\]-]{1,100}", host or ""):
        host = ""
    proto = proto if proto in ("http", "https") else "http"
    text = open(HELPER_PS1, encoding="utf-8").read()
    return text.replace("__LANPULSE_BOX__", f"{proto}://{host}" if host else "__LANPULSE_BOX__")


def host_request(req, wait=45):
    """Hand a change to the host (netswitch.py --requests, started by a systemd path unit) and wait
    for its answer. The collector container can't use NetworkManager or restart Uptime Kuma itself."""
    os.makedirs(REQUESTS, mode=0o700, exist_ok=True)
    rid = secrets.token_hex(12)
    tmp = os.path.join(REQUESTS, f"{rid}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(req, f)
    os.replace(tmp, os.path.join(REQUESTS, f"{rid}.req"))
    res_path = os.path.join(REQUESTS, f"{rid}.res")
    end = time.time() + wait
    while time.time() < end:
        if os.path.exists(res_path):
            try:
                res = json.load(open(res_path))
            except ValueError:
                time.sleep(0.3)
                continue
            os.remove(res_path)
            return res
        time.sleep(0.5)
    return None


def network_lists():
    """network id -> its device list (Uptime Kuma monitors tagged lanpulse-network=<id>)."""
    from history import kuma_query
    rows = kuma_query(
        "SELECT mt.value, coalesce(g.name, 'Other'), m.name, m.type, CASE m.type WHEN 'ping' THEN m.hostname "
        "WHEN 'http' THEN m.url WHEN 'port' THEN m.hostname || ':' || m.port "
        "WHEN 'dns' THEN m.hostname || '@' || m.dns_resolve_server ELSE coalesce(m.hostname, m.url) END, "
        "coalesce(m.description, '') FROM monitor m JOIN monitor_tag mt ON mt.monitor_id = m.id "
        "JOIN tag t ON t.id = mt.tag_id AND t.name = 'lanpulse-network' LEFT JOIN monitor g ON g.id = m.parent "
        "WHERE m.type <> 'group' ORDER BY coalesce(g.weight, 99999), m.weight, m.id")
    out = {}
    for nid, g, name, typ, tgt, desc in rows:
        out.setdefault(nid, []).append({"group": g, "name": name, "type": typ, "target": tgt or "", "description": desc})
    return out


def start_api():
    port = int(os.environ.get("LANPULSE_API_PORT", "8081"))
    srv = ThreadingHTTPServer(("0.0.0.0", port), SettingsAPI)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    log(f"settings API on :{port}")


# ---------------------------------------------------------------------- details for phone alerts
# Each Uptime Kuma monitor's push gets where the device is and how it connects (netswitch.py keeps it as a
# tag Kuma's ntfy template prints). Signals are rounded to 5 dBm so the text doesn't change every minute.
ALERT_DETAILS = {"sent": None, "t": 0.0, "busy": False}
DETAILS_EVERY = 120


def _signal_word(r):
    return "excellent" if r >= -50 else "good" if r >= -67 else "fair" if r >= -70 else "weak" if r >= -80 else "poor"


def _mbps(v):
    return "?" if v is None else f"{round(v)}" if v >= 100 else f"{v:g}"


def alert_details(snap):
    """{monitor id: text} for every Kuma monitor on the dashboard."""
    ex = snap.get("extras") or {}
    targets = kuma_targets()
    clients, devs = ex.get("clients") or [], ex.get("devices") or []
    ip_c = {c["ip"]: c for c in clients if c.get("ip")}
    ip_d = {d["ip"]: d for d in devs if d.get("ip")}
    name_c = {(c.get("name") or "").lower(): c for c in clients if c.get("name")}
    name_d = {(d.get("name") or "").lower(): d for d in devs if d.get("name")}
    places = {k.upper(): v for k, v in (ex.get("device_places") or {}).items()}
    fp = ex.get("floorplans") or {}
    plans = {p.get("id"): p.get("name") for p in fp.get("plans") or []}
    pins = fp.get("pins") or {}
    walk = {(s.get("spot") or "").lower(): s for s in (ex.get("walk") or {}).get("spots") or []}
    site = SITE_NAME or (ex.get("network") or {}).get("name") or ""
    box = next((a.get("ip") for a in (ex.get("box") or {}).get("ips") or [] if a.get("main")), None)
    out = {}
    for g in snap.get("groups", []):
        for i in g.get("items", []):
            if not str(i.get("id", "")).startswith("kuma-") or not str(i["id"])[5:].isdigit():
                continue
            host = targets.get(i["id"]) or ""
            c = ip_c.get(host) or name_c.get(host.lower()) or {}
            d = ip_d.get(host) or name_d.get(host.lower()) or {}
            mac = (c.get("mac") or d.get("mac") or "").upper()
            lines = []
            place = places.get(mac) if mac else None
            if place:
                pin = pins.get(f"p:{place}") or pins.get(f"n:{mac}")
                lines.append(f"📍 {place}" + (f" (on the {plans[pin['plan']]} floor plan)" if pin and plans.get(pin.get("plan")) else ""))
                w = walk.get(place.lower())
                if w:
                    lines.append(f"Walk test there: {_mbps(w.get('down_mbps'))} Mbps down, {_mbps(w.get('up_mbps'))} up"
                                 + (f", signal {w['rssi']} dBm" if w.get("rssi") is not None else ""))
            link = c.get("link") or i.get("link") or {}
            if link.get("type") == "wifi":
                r = link.get("rssi")
                lines.append("Wi-Fi" + (f" {link['band']} GHz" if link.get("band") else "") +
                             (f" to {link['node']}" if link.get("node") else "") +
                             (f" · last signal about {int(5 * round(r / 5))} dBm ({_signal_word(r)})" if r is not None else ""))
            elif link.get("type") == "wired":
                lines.append("Cable" + (f" to {link['node']}" if link.get("node") else ""))
            who = [x for x in (d.get("hint") and f"probably {d['hint']}", d.get("vendor")) if x]
            shown = host if host and host != "host.docker.internal" else None       # the lanpulse machine's own services
            lines.append(" · ".join([x for x in (g.get("name"), shown, mac) if x] + who[:1]))
            if site:
                lines.append(f"Site: {site}")
            if box:
                lines.append(f"http://{box}/" + (f"?view=devices&q={mac.lower()}" if mac else ""))
            out[str(i["id"])[5:]] = "\n".join(lines)
    return out


def push_alert_details(snap):
    """Hand changed details to netswitch.py (in the background; at most every DETAILS_EVERY seconds)."""
    try:
        d = alert_details(snap)
    except Exception as e:
        log(f"alert details: {e}")
        return
    a = ALERT_DETAILS
    if not d or d == a["sent"] or a["busy"] or (a["sent"] is not None and time.time() - a["t"] < DETAILS_EVERY):
        return
    a.update(busy=True, t=time.time())

    def go():
        try:
            res = host_request({"type": "alert_details", "details": d}, wait=60)
            if res and res.get("ok"):
                a["sent"] = d
            else:
                log(f"alert details not saved: {(res or {}).get('error') or 'no answer'}")
        finally:
            a["busy"] = False
    threading.Thread(target=go, daemon=True).start()


def run_once():
    snap = build_snapshot()
    LATEST["snap"] = snap
    push_alert_details(snap)
    try:                                           # the Logs page's own readings (internet signal, loss, jitter…)
        import logs
        logs.record(log)
    except Exception as e:
        log(f"logs: {e}")
    try:                                           # phone alerts for network checks and new devices
        import alerts
        from history import ntfy_targets
        alerts.check(snap, ntfy_targets(), SITE_NAME or ((snap["extras"].get("network") or {}).get("name") or ""))
    except Exception as e:
        log(f"alerts: {e}")
    body = json.dumps(snap, separators=(",", ":")).encode()
    names = ["file"] + [p.strip() for p in os.environ.get("LANPULSE_PUBLISHERS", "").split(",")
                        if p.strip() and p.strip() != "file"]
    for p in names:
        try:
            PUBLISHERS[p](snap, body)
        except Exception as e:
            log(f"publisher {p} failed: {e}")
    return snap


if __name__ == "__main__":
    once = "--once" in sys.argv
    log(f"lanpulse collector: sources={os.environ.get('LANPULSE_SOURCES', 'uptime-kuma')} "
        f"publishers=file{','+os.environ['LANPULSE_PUBLISHERS'] if os.environ.get('LANPULSE_PUBLISHERS') else ''} "
        f"every {INTERVAL}s")
    if not once and os.environ.get("LANPULSE_API", "1") != "0":
        start_api()
    while True:
        try:
            s = run_once()
            if once:
                print(json.dumps(s["summary"]))
                break
        except Exception:
            traceback.print_exc()
            if once:
                sys.exit(1)
        WAKE.wait(INTERVAL)
        WAKE.clear()
