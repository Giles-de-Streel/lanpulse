"""Wi-Fi link quality over time, for placing cameras, sensors and access points (snapshot extras.wifi_quality).

The router reports each Wi-Fi device's signal (RSSI, dBm) every ROUTER_INTERVAL seconds. One reading
says little: signal bounces around as people move, doors open and the router adapts its rates. This
keeps the last 48 hours of readings per device (and per mesh node's Wi-Fi backhaul) and turns them into
what matters when deciding where something goes:

  typical     median signal over 24 h, after removing one-off spikes
  dips to     10th percentile: how weak it regularly gets
  swing       how much it wanders around its own slowly moving level (dB, RMS)
  gaps        times it disappeared from the router's list for a while (dropped off)
  verdict     good spot / OK / poor spot, with the reason

The spike filter (Hampel) and the drift-removed RMS come from RavenScope's dsp.py
(https://github.com/tmanish/raven-scope, MIT), tuned here for readings minutes apart instead of
fractions of a second. Routers report RSSI only, not channel state information (CSI), so this measures
link quality, not motion. Standard library only.
"""
import json, math, os, time

CONFIG_DIR = os.environ.get("LANPULSE_CONFIG_DIR", "/config")
STORE = os.path.join(CONFIG_DIR, "wifi-quality.json")      # never served: /config isn't published
KEEP_S = 48 * 3600
MAX_SAMPLES = 2000          # ~33 h at one-minute live checks, 7 days at the 5-minute default
FORGET_S = 7 * 86400        # drop devices not seen for a week
WINDOW_S = 24 * 3600
SPARK_POINTS = 48

_state = {"loaded": False, "series": {}, "names": {}}


# ---------------------------------------------------------------- signal processing (after RavenScope dsp.py)

def _median(v):
    s = sorted(v)
    n = len(s)
    if not n:
        return None
    return float(s[n // 2]) if n % 2 else (s[n // 2 - 1] + s[n // 2]) / 2.0


def _pct(v, p):
    s = sorted(v)
    return float(s[min(len(s) - 1, int(p * len(s)))]) if s else None


def hampel(values, window=7, k=3.0):
    """Replace readings more than k MADs from the local median with that median: a single bad
    reading (a rate change, a scan, a missed beacon) shouldn't count as the device's signal."""
    half = window // 2
    out = []
    for i, x in enumerate(values):
        w = values[max(0, i - half):i + half + 1]
        if len(w) < 3:
            out.append(x)
            continue
        med = _median(w)
        mad = _median([abs(v - med) for v in w]) * 1.4826 + 1e-9
        out.append(med if abs(x - med) > k * mad else x)
    return out


def swing(values, alpha=0.15):
    """RMS of the signal around its own slowly moving level (an EMA). Moving the device or the router
    shifts the level, which the EMA follows; what's left is how unsteady the link is from minute to minute."""
    if len(values) < 4:
        return None
    base = values[0]
    sq = []
    for x in values:
        base = (1 - alpha) * base + alpha * x
        sq.append((x - base) ** 2)
    return math.sqrt(sum(sq) / len(sq))


# ---------------------------------------------------------------- storage

def _load():
    if _state["loaded"]:
        return
    _state["loaded"] = True
    try:
        d = json.load(open(STORE))
        _state["series"] = {k: [tuple(p) for p in v] for k, v in d.get("series", {}).items()}
        _state["names"] = d.get("names", {})
    except (OSError, ValueError):
        pass


def _save():
    tmp = STORE + ".tmp"
    try:
        with open(tmp, "w") as f:
            json.dump({"series": _state["series"], "names": _state["names"]}, f, separators=(",", ":"))
        os.replace(tmp, STORE)
    except OSError:
        pass


def record(data, ts=None):
    """Add one fresh router reading (fetch_router's {"clients", "nodes"}). Call only when the router was
    actually asked again, not for a cached copy, or the same reading would count twice."""
    _load()
    ts = int(ts or time.time())
    ser, names = _state["series"], _state["names"]
    for c in data.get("clients") or []:
        l = c.get("link") or {}
        if l.get("type") != "wifi" or l.get("rssi") is None or not c.get("mac") or c.get("online") is False:
            continue
        k = c["mac"].upper()
        ser.setdefault(k, []).append((ts, round(float(l["rssi"]), 1)))
        names[k] = c.get("name") or c.get("ip") or k
    for n in data.get("nodes") or []:
        bh = n.get("backhaul") or {}
        if bh.get("type") != "wifi" or bh.get("rssi") is None or not n.get("mac"):
            continue
        k = "node:" + n["mac"].upper()
        ser.setdefault(k, []).append((ts, round(float(bh["rssi"]), 1)))
        names[k] = n.get("name") or n["mac"]
    for k in list(ser):
        pts = [p for p in ser[k] if ts - p[0] <= KEEP_S][-MAX_SAMPLES:]
        if not pts or ts - pts[-1][0] > FORGET_S:
            ser.pop(k, None)
            names.pop(k, None)
        else:
            ser[k] = pts
    _save()


# ---------------------------------------------------------------- summaries

def assess(points, now, interval):
    """Quality figures for one device from its (ts, rssi) readings."""
    pts = [p for p in points if now - p[0] <= WINDOW_S]
    if not pts:
        return None
    clean = hampel([p[1] for p in pts])
    gap_s = max(2.5 * interval, 600)
    gaps = sum(1 for a, b in zip(pts, pts[1:]) if b[0] - a[0] > gap_s)
    typ, low, sw = _median(clean), _pct(clean, 0.10), swing(clean)
    out = {"typical": round(typ), "low": round(low), "swing": round(sw, 1) if sw is not None else None,
           "gaps": gaps, "n": len(pts), "since": pts[0][0], "last": pts[-1][0]}
    # sparkline: the cleaned signal over the 24 h window, averaged into SPARK_POINTS buckets (None = no reading)
    t0 = now - WINDOW_S
    buckets = [[] for _ in range(SPARK_POINTS)]
    for (t, _), v in zip(pts, clean):
        buckets[min(SPARK_POINTS - 1, int((t - t0) * SPARK_POINTS / WINDOW_S))].append(v)
    out["spark"] = [round(sum(b) / len(b)) if b else None for b in buckets]
    if len(pts) < 6:
        out["verdict"], out["reason"] = "learning", f"{len(pts)} readings so far, needs 6"
        return out
    why = []
    if low < -75:
        why.append(f"dips to {round(low)} dBm")
    elif low < -67:
        why.append(f"dips to {round(low)} dBm at times")
    if sw is not None and sw >= 5:
        why.append(f"signal swings ±{sw:.0f} dB")
    elif sw is not None and sw >= 3:
        why.append(f"signal wanders ±{sw:.0f} dB")
    if gaps:
        why.append(f"dropped off {gaps} time{'s' if gaps > 1 else ''}")
    if low < -75 or (sw is not None and sw >= 5) or gaps >= 2:
        out["verdict"] = "poor"
    elif low < -67 or (sw is not None and sw >= 3) or gaps:
        out["verdict"] = "ok"
    else:
        out["verdict"] = "good"
        why = [f"steady around {round(typ)} dBm"]
    out["reason"] = "; ".join(why)
    return out


def summary(interval):
    """extras.wifi_quality: {MAC or "node:MAC": figures}, from what has been recorded so far."""
    _load()
    now = time.time()
    out = {}
    for k, pts in _state["series"].items():
        a = assess(pts, now, interval)
        if a:
            a["name"] = _state["names"].get(k)
            out[k] = a
    return out
