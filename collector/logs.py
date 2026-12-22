"""lanpulse: the Logs page (?view=logs): one searchable timeline of what happened and what was measured.

Most of it already exists elsewhere, so the history goes back as far as each source does:
  - Uptime Kuma: every status change of its monitors (router, internet, name lookups, watched devices,
    the lanpulse machine's own services), and their hourly latency (average, lowest, highest, failed checks)
  - history-changes.json: status changes of lanpulse's own checks, restarts, moves to another network
  - Speedtest Tracker's results, walk tests, and when each device was first seen
  - readings kept here (config/logs-readings.jsonl): each network-check run's internet signal, loss,
    jitter and name-lookup time, which no other source keeps
Rows: {"t": epoch seconds, "cat": internet|network|wifi|devices|box, "lvl": bad|warn|ok|info,
       "kind": change|reading|event, "item", "msg", "src"}. Standard library only.
"""
import datetime, json, os, shutil, sqlite3, tempfile, time

CONF = os.environ.get("LANPULSE_CONFIG_DIR", "/config")
DATA = os.environ.get("PUBLISH_FILE_DIR", "/data")
KUMA_DB = os.environ.get("KUMA_DB", "/kuma/kuma.db")
READINGS = os.path.join(CONF, "logs-readings.jsonl")
KEEP_DAYS = 31
MAX_ROWS = 20000
READ_IDS = ("uplink", "loss-net", "loss-gw", "dns", "publicip", "utilization")   # speed: Speedtest Tracker's own rows
_state = {"gen": None, "trim": 0.0}
_cache = {}


def _ts(s):
    """'2026-12-22 18:12:33.562' (UTC unless it says otherwise) or ISO -> epoch seconds."""
    if s is None:
        return None
    if isinstance(s, (int, float)):
        return float(s)
    s = str(s).strip().replace(" ", "T")
    if not any(c in s[10:] for c in "Z+") and "-" not in s[10:]:
        s += "Z"
    try:
        return datetime.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def category(item_id, name=""):
    i = item_id or ""
    if i.startswith("box-"):
        return "box"
    if i.startswith("node-") or i in ("router-signin", "net-dhcp", "net-upnp", "net-loss-gw"):
        return "network"
    if i in ("net-airspace", "net-utilization", "net-weak-wifi"):
        return "wifi"
    if i == "net-devices":
        return "devices"
    if i.startswith("net-"):
        return "internet"
    return "network"


# ------------------------------------------------------------------ readings (written every cycle, cheap)
def record(log=print):
    """After each network-check run, keep its measurements (one line per check)."""
    path = os.path.join(DATA, "netcheck.json")
    try:
        rep = json.load(open(path))
    except (OSError, ValueError):
        return
    gen = rep.get("generated")
    if not gen or gen == _state["gen"]:
        return
    if _state["gen"] is None:                        # after a restart: don't write the same run twice
        try:
            with open(READINGS, "rb") as f:
                f.seek(max(0, os.path.getsize(READINGS) - 4096))
                last = f.read().decode("utf-8", "ignore").strip().splitlines()[-1:]
            if last and json.loads(last[0]).get("gen") == gen:
                _state["gen"] = gen
                return
        except (OSError, ValueError, IndexError):
            pass
    _state["gen"] = gen
    t = _ts(gen) or time.time()
    lines = [json.dumps({"t": t, "id": f"net-{c['id']}", "name": c.get("name"), "status": c.get("status"),
                         "msg": (c.get("summary") or "")[:300], "gen": gen}, separators=(",", ":"))
             for c in rep.get("checks", []) if c.get("id") in READ_IDS]
    if not lines:
        return
    os.makedirs(CONF, exist_ok=True)
    fd = os.open(READINGS, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    with os.fdopen(fd, "a") as f:
        f.write("\n".join(lines) + "\n")
    if time.time() - _state["trim"] > 86400:         # once a day: drop what's older than KEEP_DAYS
        _state["trim"] = time.time()
        try:
            cut = time.time() - KEEP_DAYS * 86400
            keep = [l for l in open(READINGS) if l.strip() and json.loads(l).get("t", 0) >= cut]
            tmp = READINGS + ".tmp"
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w") as f:
                f.writelines(keep)
            os.replace(tmp, READINGS)
        except (OSError, ValueError) as e:
            log(f"logs: trim failed: {e}")


# ------------------------------------------------------------------ the timeline
def _kuma(since, nid):
    """Status changes and hourly latency of this network's (and the lanpulse machine's) Kuma monitors."""
    if not os.path.exists(KUMA_DB):
        return []
    tmp = tempfile.mkdtemp(prefix="lp-logs-")
    try:
        db = os.path.join(tmp, "kuma.db")
        shutil.copyfile(KUMA_DB, db)
        if os.path.exists(KUMA_DB + "-wal"):
            shutil.copyfile(KUMA_DB + "-wal", db + "-wal")
        con = sqlite3.connect(db, timeout=5)
        try:
            mons = con.execute(
                "SELECT m.id, m.name, m.type, coalesce(m.hostname, m.url, ''), coalesce(g.name, ''), "
                "(SELECT mt.value FROM monitor_tag mt JOIN tag t ON t.id = mt.tag_id AND t.name = 'lanpulse-network' "
                " WHERE mt.monitor_id = m.id) FROM monitor m LEFT JOIN monitor g ON g.id = m.parent "
                "WHERE m.type <> 'group'").fetchall()
            mon = {}
            for mid, name, typ, tgt, grp, owner in mons:
                if owner not in (nid, "box", None) and nid:
                    continue
                if owner == "box" or grp == "lanpulse machine":
                    cat = "box"
                elif grp == "Network":
                    priv = tgt.startswith(("10.", "192.168.", "172.")) or tgt.endswith(".local")
                    cat = "network" if priv else "internet"
                else:
                    cat = "devices"
                mon[mid] = (name, typ, cat)
            if not mon:
                return []
            ids = ",".join(str(m) for m in mon)
            since_s = datetime.datetime.fromtimestamp(since, datetime.timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
            beats = con.execute(f"SELECT monitor_id, status, time, msg, ping FROM heartbeat WHERE important = 1 "
                                f"AND monitor_id IN ({ids}) AND time >= ?", (since_s,)).fetchall()
            hours = con.execute(f"SELECT monitor_id, timestamp, ping, ping_min, ping_max, up, down FROM stat_hourly "
                                f"WHERE monitor_id IN ({ids}) AND timestamp >= ?", (int(since),)).fetchall()
        finally:
            con.close()
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    rows = []

    def short(m):                                    # Kuma keeps ping's whole printout
        m = " ".join(str(m or "").split())
        if "100% packet loss" in m or "Unreachable" in m:
            return "no reply" + (" (host unreachable)" if "Unreachable" in m else "")
        return m[:160]
    word = {0: ("bad", "down"), 1: ("ok", "up"), 2: ("warn", "not sure (retrying)"), 3: ("info", "maintenance")}
    for mid, st, t, msg, ping in beats:
        name, typ, cat = mon[mid]
        lvl, w = word.get(st, ("info", str(st)))
        rows.append({"t": _ts(t), "cat": cat, "lvl": lvl, "kind": "change", "item": name, "src": "Uptime Kuma",
                     "msg": f"{w}" + (f": {short(msg)}" if msg and msg not in ("OK", "N/A") else "")
                            + (f" ({round(ping)} ms)" if st == 1 and ping else "")})
    for mid, ts, ping, pmin, pmax, up, down in hours:
        name, typ, cat = mon[mid]
        n = (up or 0) + (down or 0)
        if not n:
            continue
        what = "response" if typ == "http" else "lookup" if typ == "dns" else "latency"
        m = f"{what} avg {round(ping)} ms (lowest {round(pmin or 0)}, highest {round(pmax or 0)})" if ping else "no timing"
        m += f" · {n} checks" + (f", {down} failed" if down else ", all answered")
        rows.append({"t": float(ts), "cat": cat, "lvl": "warn" if down else "info", "kind": "reading", "item": name,
                     "src": "Uptime Kuma, hourly", "msg": m, "ms": round(ping, 1) if ping else None})
    return rows


def _changes(since):
    try:
        st = json.load(open(os.path.join(DATA, "history-changes.json")))
    except (OSError, ValueError):
        return []
    lvl = {"down": "bad", "warn": "warn", "up": "ok", "restart": "warn", "moved": "info"}
    word = {"down": "problem", "warn": "warning", "up": "back to normal", "unknown": "unknown"}
    rows = []
    for e in st.get("events", []):
        t = _ts(e.get("t"))
        if not t or t < since:
            continue
        kind = e.get("kind")
        if kind == "boot":
            m = f"restarted: {e.get('msg') or ''}"
        elif kind == "network":
            m = f"moved: {e.get('msg') or ''}"
        else:
            m = f"{word.get(e.get('s'), e.get('s'))}" + (f": {e['msg']}" if e.get("msg") else "")
        rows.append({"t": t, "cat": category(e.get("id"), e.get("name")), "lvl": lvl.get(e.get("s"), "info"),
                     "kind": "change", "item": e.get("name") or e.get("id"), "src": "lanpulse checks", "msg": m})
    return rows


def _readings(since):
    rows = []
    try:
        for l in open(READINGS):
            try:
                r = json.loads(l)
            except ValueError:
                continue
            if r.get("t", 0) < since:
                continue
            s = r.get("status")
            rows.append({"t": r["t"], "cat": category(r.get("id")), "lvl": "bad" if s == "down" else "warn" if s == "warn" else "info",
                         "kind": "reading", "item": r.get("name") or r.get("id"), "src": "network check", "msg": r.get("msg") or ""})
    except OSError:
        pass
    return rows


def _snapshot_rows(snap, since, walk):
    ex = (snap or {}).get("extras") or {}
    rows = []
    for r in (ex.get("speed") or {}).get("history") or []:
        t = _ts(r.get("at"))
        if not t or t < since:
            continue
        if r.get("ok"):
            m = (f"{round(r.get('down_mbps') or 0)} down / {round(r.get('up_mbps') or 0, 1):g} up Mbps, "
                 f"ping {round(r.get('ping_ms') or 0)} ms" + (f", jitter {round(r['jitter_ms'])} ms" if r.get("jitter_ms") is not None else "")
                 + (f", loss {round(r['loss_pct'], 1):g}%" if r.get("loss_pct") else "") + (f" · {r['server']}" if r.get("server") else ""))
        else:
            m = "failed"
        rows.append({"t": t, "cat": "internet", "lvl": "info" if r.get("ok") else "warn", "kind": "reading",
                     "item": "Speed test", "src": "Speedtest Tracker", "msg": m})
    for d in ex.get("devices") or []:
        t = _ts(d.get("first_seen"))
        if not t or t < since or d.get("this_box"):
            continue
        who = d.get("name") or (f"probably {d['hint']}" if d.get("hint") else None) or d.get("vendor") or "unknown device"
        rows.append({"t": t, "cat": "devices", "lvl": "info", "kind": "event", "item": who, "src": "device finder",
                     "msg": f"first seen on the network · {d.get('ip') or '?'} · {(d.get('mac') or '').upper()}"
                            + (f" · made by {d['vendor']}" if d.get("vendor") and d.get("vendor") != who else "")})
    for r in walk or []:
        t = r.get("t")
        if not t or t < since:
            continue
        mb = lambda v: "?" if v is None else f"{round(v)}" if v >= 100 else f"{v:g}"
        rows.append({"t": float(t), "cat": "wifi", "lvl": "info", "kind": "event", "item": f"Walk test: {r.get('spot')}",
                     "src": r.get("device") or r.get("ip") or "walk test",
                     "msg": f"{mb(r.get('down_mbps'))} down / {mb(r.get('up_mbps'))} up Mbps, ping {r.get('ping_ms')} ms"
                            + (f", signal {r['rssi']} dBm" if r.get("rssi") is not None else "")
                            + (f" to {r['node']}" if r.get("node") else "")})
    return rows


def query(snap, days, nid, walk=None, log=print):
    """Every row of the last `days` days, newest first (cached for a minute: the page asks on each refresh)."""
    days = max(1, min(KEEP_DAYS, int(days)))
    key = (days, nid)
    c = _cache.get(key)
    if c and time.time() - c[0] < 60:
        return c[1]
    since = time.time() - days * 86400
    rows = []
    for name, f in (("kuma", lambda: _kuma(since, nid)), ("changes", lambda: _changes(since)),
                    ("readings", lambda: _readings(since)), ("snapshot", lambda: _snapshot_rows(snap, since, walk))):
        try:
            rows += f()
        except Exception as e:
            log(f"logs: {name} failed: {e}")
    rows = [r for r in rows if r.get("t")]
    rows.sort(key=lambda r: r["t"], reverse=True)
    out = {"days": days, "rows": rows[:MAX_ROWS], "more": len(rows) > MAX_ROWS, "generated": time.time()}
    _cache.clear()
    _cache[key] = (time.time(), out)
    return out
