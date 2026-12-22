#!/usr/bin/env python3
"""lanpulse: hands-on network tools (ping, traceroute, DNS lookups, neighbour/ARP table, port checks…)
for the dashboard's Tools page (?view=tools).

Runs on the lanpulse machine itself (systemd lanpulse-tools.service), so every test is made from the lanpulse machine's own
network connection, the same one the monitoring uses, not from inside a container. It listens ONLY
on a Unix socket ($APP/tools-run/tools.sock, mode 600, root). The collector container reaches it
through that socket (anyone on the local network may use the Tools page); nothing is opened on the network.

Safety rules:
  - only the tools listed in TOOLS can run, each with fixed arguments built here (never a shell)
  - targets must look like a host name or IP address (no spaces, can't start with "-"); URLs must
    be http(s); MAC addresses must be MAC addresses
  - each run has a time limit, output is capped, and at most MAX_RUNNING run at once
Protocol: one JSON request line in, one JSON reply line out:
  {"op":"list"}                                   -> {"tools":[{id, available}]}
  {"op":"run","tool":"ping","target":"…",…}      -> {"id": "…"}  (or {"error": "…"})
  {"op":"poll","id":"…","from":0}                 -> {"output": "…", "next": n, "done": bool, "code": n, "rows": […]}
  {"op":"stop","id":"…"}                          -> {"ok": true}
  {"op":"presence"}                               -> {"t": …, "present": [{ip, mac}]}  one quick ARP sweep of the
                                                     local network, for the Devices page's "Which one is it?"
"""
import ipaddress, json, os, re, secrets, shutil, signal, socket, socketserver, subprocess, threading, time

APP = os.environ.get("APP", "/opt/monitor")
SOCK = os.environ.get("LANPULSE_TOOLS_SOCK", os.path.join(APP, "tools-run", "tools.sock"))
MAX_RUNNING = 3
MAX_OUTPUT = 256 * 1024
KEEP_DONE = 15 * 60          # finished runs stay readable this long

HOST_RE = re.compile(r"^(?!-)[A-Za-z0-9._:%-]{1,253}$")
MAC_RE = re.compile(r"^([0-9A-Fa-f]{2})([:-]?)([0-9A-Fa-f]{2})(\2[0-9A-Fa-f]{2}){4}$")
URL_RE = re.compile(r"^https?://[^\s\"'<>\\]{1,2000}$")
DNS_TYPES = ["A", "AAAA", "MX", "TXT", "NS", "CNAME", "SOA", "PTR", "SRV", "CAA", "ANY"]
COMMON_PORTS = [21, 22, 23, 25, 53, 80, 110, 139, 143, 443, 445, 554, 631, 993, 995, 1883, 3389,
                5000, 5353, 8000, 8080, 8443, 8883, 9100]
PORT_NAMES = {21: "FTP", 22: "SSH", 23: "Telnet", 25: "SMTP", 53: "DNS", 80: "HTTP", 110: "POP3", 139: "NetBIOS",
              143: "IMAP", 443: "HTTPS", 445: "Windows file sharing", 554: "RTSP (cameras)", 631: "IPP (printers)",
              993: "IMAPS", 995: "POP3S", 1883: "MQTT", 3389: "Remote Desktop", 5000: "UPnP / Synology",
              5353: "mDNS", 8000: "HTTP alt", 8080: "HTTP alt", 8443: "HTTPS alt", 8883: "MQTT TLS",
              9100: "Printer (raw)"}


def log(m):
    print(f"[tools] {m}", flush=True)


def which(*names):
    for n in names:
        p = shutil.which(n, path=os.environ.get("PATH", "") + ":/usr/sbin:/sbin:/usr/bin:/bin")
        if p:
            return p
    return None


class Bad(Exception):
    pass


def host(v, what="address"):
    v = (v or "").strip()
    if not HOST_RE.match(v):
        raise Bad(f"That doesn't look like a host name or IP {what}.")
    return v


def is_ip(v):
    try:
        ipaddress.ip_address(v.split("%")[0])
        return True
    except ValueError:
        return False


def num(v, lo, hi, default):
    try:
        return max(lo, min(hi, int(v)))
    except (TypeError, ValueError):
        return default


def family(req):
    f = str(req.get("family") or "")
    return ["-4"] if f == "4" else ["-6"] if f == "6" else []


# ------------------------------------------------------------------ tools that are external commands
# each returns (argv, timeout seconds)
def t_ping(r):
    n = num(r.get("count"), 1, 50, 4)
    return [which("ping"), *family(r), "-c", str(n), "-W", "2", host(r.get("target"))], n * 3 + 10


def t_traceroute(r):
    t = host(r.get("target"))
    names = [] if r.get("names", True) else ["-n"]
    tr = which("traceroute")
    if tr:
        return [tr, *family(r), *names, "-w", "2", "-q", "2", "-m", "30", t], 120
    return [which("tracepath"), *family(r), *names, "-m", "30", t], 120


def t_mtr(r):
    n = num(r.get("count"), 3, 30, 10)
    names = [] if r.get("names", True) else ["-n"]
    return [which("mtr"), *family(r), *names, "-r", "-w", "-b", "-c", str(n), host(r.get("target"))], n * 4 + 40


def t_nslookup(r):
    a = [which("nslookup")]
    q = str(r.get("type") or "").upper()
    if q in DNS_TYPES and q != "A":
        a.append(f"-type={q}")
    a.append(host(r.get("target"), "name"))
    if r.get("server"):
        a.append(host(r.get("server"), "server address"))
    return a, 20


def t_dig(r):
    t = host(r.get("target"), "name")
    a = [which("dig"), *family(r)]
    if r.get("server"):
        a.append("@" + host(r.get("server"), "server address"))
    q = str(r.get("type") or "A").upper()
    if is_ip(t):
        a += ["-x", t]
    else:
        a += [t, q if q in DNS_TYPES else "A"]
    if r.get("short"):
        a.append("+short")
    if r.get("trace"):
        a.append("+trace")
    return a, 40


def t_http(r):
    u = (r.get("target") or "").strip()
    if not URL_RE.match(u):
        if HOST_RE.match(u):
            u = "http://" + u
        else:
            raise Bad("Enter a web address, like http://192.168.1.1 or https://example.com")
    a = [which("curl"), "-sS", "-o", "/dev/null", "-D", "-", "--max-time", "15", "--max-redirs", "5",
         "-A", "lanpulse-tools", "-w",
         "\n-- result --\nstatus %{http_code}   final address %{url_effective}\n"
         "name lookup %{time_namelookup}s   connect %{time_connect}s   secure setup %{time_appconnect}s\n"
         "first byte %{time_starttransfer}s   total %{time_total}s   address %{remote_ip}:%{remote_port}\n"]
    if r.get("follow", True):
        a.append("-L")
    if r.get("insecure"):
        a.append("-k")
    a.append(u)
    return a, 25


def t_nmap(r):
    t = host(r.get("target"))
    a = [which("nmap"), *family(r)]
    a += ["-sV", "--top-ports", "100"] if r.get("versions") else ["-F"]
    return [*a, "-T4", "--host-timeout", "90s", t], 120


def t_tls(r):
    """nmap ssl-enum-ciphers: TLS versions and cipher suites a server accepts, each graded A-F.
    Give the name (not only the IP) so the server is asked for the right certificate (SNI)."""
    t = host(r.get("target"))
    spec = str(r.get("ports") or "443").strip()
    ports = []
    for part in re.split(r"[,\s]+", spec):
        if not part:
            continue
        if not re.match(r"^\d{1,5}$", part) or not 1 <= int(part) <= 65535:
            raise Bad(f"'{part}' isn't a port number (use e.g. 443 or 443, 8443).")
        ports.append(part)
    if not ports or len(ports) > 10:
        raise Bad("Give 1 to 10 ports, e.g. 443 or 443, 8443.")
    return [which("nmap"), *family(r), "-Pn", "-p", ",".join(ports), "--script", "ssl-enum-ciphers",
            "--host-timeout", "150s", t], 180


def t_whois(r):
    """Who a domain or IP address is registered to (registrar, dates, network owner)."""
    t = host(r.get("target"), "name")
    return [which("whois"), t], 40


def t_arpscan(r):
    a = [which("arp-scan"), "--localnet", "--retry=2", "--quiet"]
    if r.get("iface"):
        i = str(r["iface"])
        if not re.match(r"^[A-Za-z0-9._-]{1,15}$", i):
            raise Bad("Unknown network interface.")
        a.append(f"--interface={i}")
    return a, 90


def t_addresses(r):
    return ["/bin/sh", "-c",
            "echo '== Addresses'; ip -br addr | grep -v -E '^(veth|br-|docker)'; "
            "echo; echo '== Routes (IPv4)'; ip -4 route; "
            "echo; echo '== Routes (IPv6)'; ip -6 route | grep -v -E '(veth|br-|docker)' ; "
            "echo; echo '== DNS servers'; (resolvectl dns 2>/dev/null || grep -E '^nameserver' /etc/resolv.conf); "
            "echo; echo '== Wi-Fi'; (iw dev 2>/dev/null | grep -E 'Interface|ssid|channel|txpower' || echo 'no Wi-Fi')"], 15


# ------------------------------------------------------------------ tools done in Python
def py_neighbours(r, out):
    """The lanpulse machine's neighbour table (ARP for IPv4, NDP for IPv6): which address is at which MAC."""
    fam = [] if r.get("family") == "all" else (family(r) or ["-4"])
    p = subprocess.run([which("ip"), *fam, "-j", "neigh", "show"], capture_output=True, text=True, timeout=10)
    try:
        rows = json.loads(p.stdout or "[]")
    except ValueError:
        rows = []
    keep = []
    for n in rows:
        dev = n.get("dev") or ""
        if re.match(r"^(veth|br-|docker)", dev):
            continue
        st = n.get("state") or []
        keep.append({"ip": n.get("dst"), "mac": (n.get("lladdr") or "").lower() or None, "iface": dev,
                     "state": ",".join(st) if isinstance(st, list) else str(st), "router": "router" in n})
    order = {"REACHABLE": 0, "STALE": 1, "DELAY": 1, "PROBE": 1, "PERMANENT": 0, "FAILED": 3, "INCOMPLETE": 3}

    def key(n):
        try:
            a = ipaddress.ip_address(n["ip"].split("%")[0])
            return (a.version, order.get(n["state"].split(",")[0], 2) > 2, int(a))
        except (ValueError, AttributeError):
            return (9, True, 0)
    keep.sort(key=key)
    out.rows = keep
    out.write(f"{'Address':<40} {'MAC':<18} {'Interface':<12} State\n")
    for n in keep:
        out.write(f"{n['ip'] or '':<40} {n['mac'] or '(none)':<18} {n['iface']:<12} {n['state'].lower()}\n")
    out.write(f"\n{len(keep)} entries. 'reachable' = answered just now; 'stale' = known, not checked lately; "
              "'failed'/'incomplete' = asked for, no answer.\n")
    return 0


def py_ports(r, out):
    t = host(r.get("target"))
    spec = str(r.get("ports") or "").strip()
    ports = []
    if not spec or spec.lower() == "common":
        ports = COMMON_PORTS
    else:
        for part in re.split(r"[,\s]+", spec):
            if not part:
                continue
            m = re.match(r"^(\d{1,5})(?:-(\d{1,5}))?$", part)
            if not m:
                raise Bad(f"'{part}' isn't a port number (use e.g. 22, 80, 443 or 8000-8010).")
            a, b = int(m[1]), int(m[2] or m[1])
            if not (1 <= a <= b <= 65535):
                raise Bad(f"'{part}' is outside 1-65535.")
            ports += range(a, b + 1)
        ports = sorted(set(ports))
    if len(ports) > 200:
        raise Bad("Check at most 200 ports at a time.")
    fams = {"4": socket.AF_INET, "6": socket.AF_INET6}.get(str(r.get("family") or ""), socket.AF_UNSPEC)
    try:
        info = socket.getaddrinfo(t, None, fams, socket.SOCK_STREAM)
    except socket.gaierror as e:
        out.write(f"Couldn't find {t}: {e.strerror}\n")
        return 1
    fam, _, _, _, sa = info[0]
    addr = sa[0]
    out.write(f"Checking {len(ports)} TCP port(s) on {t} ({addr})…\n\n")
    res = {}

    def one(p):
        s = socket.socket(fam, socket.SOCK_STREAM)
        s.settimeout(2)
        t0 = time.monotonic()
        try:
            s.connect((addr, p) if fam == socket.AF_INET else (addr, p, 0, 0))
            res[p] = ("open", (time.monotonic() - t0) * 1000)
        except socket.timeout:
            res[p] = ("no answer", None)
        except ConnectionRefusedError:
            res[p] = ("closed", None)
        except OSError as e:
            res[p] = (e.strerror or "error", None)
        finally:
            s.close()
    for i in range(0, len(ports), 25):
        if out.stopped:
            return 130
        th = [threading.Thread(target=one, args=(p,)) for p in ports[i:i + 25]]
        for x in th:
            x.start()
        for x in th:
            x.join()
    opened = [p for p in ports if res[p][0] == "open"]
    for p in ports:
        st, ms = res[p]
        if st == "open" or len(ports) <= 30:
            out.write(f"{p:>5}/tcp  {st:<10} {f'{ms:.0f} ms' if ms is not None else '':<8} {PORT_NAMES.get(p, '')}\n")
    out.write(f"\n{len(opened)} open of {len(ports)} checked." +
              ("" if len(ports) <= 30 else " (only open ports are listed)") +
              " 'closed' = the device answered but nothing listens there; 'no answer' = filtered or the device is off.\n")
    return 0


def py_wake(r, out):
    m = (r.get("target") or "").strip()
    if not MAC_RE.match(m):
        raise Bad("Enter the device's MAC address, like 3c:22:fb:12:34:56.")
    mac = bytes.fromhex(re.sub(r"[^0-9A-Fa-f]", "", m))
    pkt = b"\xff" * 6 + mac * 16
    sent = []
    p = subprocess.run([which("ip"), "-4", "-j", "addr", "show"], capture_output=True, text=True, timeout=10)
    for i in json.loads(p.stdout or "[]"):
        if re.match(r"^(lo|veth|br-|docker)", i.get("ifname", "")):
            continue
        for a in i.get("addr_info", []):
            if a.get("broadcast"):
                with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                    s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
                    for port in (9, 7):
                        s.sendto(pkt, (a["broadcast"], port))
                sent.append(f"{a['broadcast']} ({i['ifname']})")
    if not sent:
        out.write("No network with a broadcast address found; nothing sent.\n")
        return 1
    out.write(f"Wake-on-LAN packet for {m.lower()} sent to {', '.join(sent)} (UDP ports 9 and 7).\n"
              "The device must have Wake-on-LAN turned on (BIOS/firmware and network adapter) and be on a cable.\n"
              "Give it a minute, then ping it.\n")
    return 0


# id: (label, builder, needs) ; builder is an argv function or a python function (py=True)
TOOLS = {
    "ping":       (t_ping, False, ["ping"]),
    "traceroute": (t_traceroute, False, ["traceroute", "tracepath"]),
    "mtr":        (t_mtr, False, ["mtr"]),
    "nslookup":   (t_nslookup, False, ["nslookup"]),
    "dig":        (t_dig, False, ["dig"]),
    "neighbours": (py_neighbours, True, ["ip"]),
    "arpscan":    (t_arpscan, False, ["arp-scan"]),
    "ports":      (py_ports, True, []),
    "nmap":       (t_nmap, False, ["nmap"]),
    "tls":        (t_tls, False, ["nmap"]),
    "whois":      (t_whois, False, ["whois"]),
    "http":       (t_http, False, ["curl"]),
    "addresses":  (t_addresses, False, ["ip"]),
    "wake":       (py_wake, True, ["ip"]),
}


def available(tid):
    needs = TOOLS[tid][2]
    return not needs or any(which(n) for n in needs)


# ------------------------------------------------------------------ runs
class Run:
    def __init__(self, tool, label):
        self.id = secrets.token_hex(8)
        self.tool, self.label = tool, label
        self.buf, self.lock = [], threading.Lock()
        self.size = 0
        self.done, self.code, self.rows = False, None, None
        self.proc, self.stopped = None, False
        self.started, self.ended = time.time(), None

    def write(self, s):
        with self.lock:
            if self.size >= MAX_OUTPUT:
                return
            s = s[: MAX_OUTPUT - self.size]
            self.buf.append(s)
            self.size += len(s)
            if self.size >= MAX_OUTPUT:
                self.buf.append("\n[output cut off: too long]\n")

    def text(self):
        with self.lock:
            return "".join(self.buf)

    def finish(self, code):
        self.code, self.done, self.ended = code, True, time.time()


RUNS, RUNS_LOCK = {}, threading.Lock()


def running():
    return sum(1 for r in RUNS.values() if not r.done)


def prune():
    now = time.time()
    with RUNS_LOCK:
        for k in [k for k, r in RUNS.items() if r.done and now - r.ended > KEEP_DONE]:
            del RUNS[k]


def _exec(run, argv, limit):
    env = {"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8"}
    try:
        p = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                             env=env, start_new_session=True)
    except OSError as e:
        run.write(f"Couldn't start {os.path.basename(argv[0])}: {e.strerror}\n")
        return run.finish(127)
    run.proc = p
    timer = threading.Timer(limit, lambda: _kill(run, f"\n[stopped: still running after {limit} s]\n"))
    timer.start()
    try:
        for line in iter(p.stdout.readline, b""):
            run.write(line.decode("utf-8", "replace"))
    finally:
        timer.cancel()
        run.finish(p.wait())


def _kill(run, note):
    p = run.proc
    if p and p.poll() is None:
        run.write(note)
        try:
            os.killpg(p.pid, signal.SIGTERM)
            time.sleep(1)
            if p.poll() is None:
                os.killpg(p.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def start(req):
    tid = str(req.get("tool") or "")
    if tid not in TOOLS:
        raise Bad("Unknown tool.")
    if not available(tid):
        raise Bad("That tool isn't installed on the lanpulse machine (box/setup.sh installs it).")
    prune()
    with RUNS_LOCK:
        if running() >= MAX_RUNNING:
            raise Bad(f"{MAX_RUNNING} tests are already running. Wait for one to finish or stop one.")
        fn, py, _ = TOOLS[tid]
        run = Run(tid, req.get("target") or "")
        if py:
            def go():
                try:
                    run.finish(fn(req, run))
                except Bad as e:
                    run.write(f"{e}\n"); run.finish(2)
                except Exception as e:                     # never take the service down
                    run.write(f"Failed: {e}\n"); run.finish(1)
            # validate the obvious input before answering, so the page can show the problem at once
            if tid in ("ports",):
                host(req.get("target"))
            if tid == "wake" and not MAC_RE.match((req.get("target") or "").strip()):
                raise Bad("Enter the device's MAC address, like 3c:22:fb:12:34:56.")
            threading.Thread(target=go, daemon=True).start()
        else:
            argv, limit = fn(req)                          # raises Bad on bad input
            # show the command that ran (the long curl timing format is shortened)
            shown = [os.path.basename(a) if i == 0 else "'…'" if a.startswith("\n-- result") else a
                     for i, a in enumerate(argv)]
            if tid != "addresses":
                run.write("$ " + " ".join(shown) + "\n\n")
            threading.Thread(target=_exec, args=(run, argv, limit), daemon=True).start()
        RUNS[run.id] = run
    log(f"run {tid} {req.get('target') or ''}")
    return {"id": run.id}


def poll(req):
    run = RUNS.get(str(req.get("id") or ""))
    if not run:
        return {"error": "That test has expired. Run it again."}
    text = run.text()
    frm = num(req.get("from"), 0, len(text), 0)
    out = {"output": text[frm:], "next": len(text), "done": run.done, "code": run.code}
    if run.done and run.rows is not None:
        out["rows"] = run.rows
    return out


def stop(req):
    run = RUNS.get(str(req.get("id") or ""))
    if run and not run.done:
        run.stopped = True
        _kill(run, "\n[stopped]\n")
    return {"ok": True}


# ------------------------------------------------------------------ presence ("Which one is it?")
# Every device on the local network must answer ARP, even ones that ignore ping, so one arp-scan sweep
# (a few seconds) shows what is connected right now. Results are shared for a few seconds, so several
# open pages don't each start a sweep.
_presence = {"t": 0, "res": None}
_presence_lock = threading.Lock()


def default_iface():
    """The interface of the default route with the lowest metric (the cable when both cable and Wi-Fi are up)."""
    best = None
    try:
        for line in open("/proc/net/route").read().splitlines()[1:]:
            f = line.split()
            if len(f) > 6 and f[1] == "00000000" and (best is None or int(f[6]) < best[0]):
                best = (int(f[6]), f[0])
    except (OSError, ValueError):
        pass
    return best and best[1]


def presence():
    with _presence_lock:
        if _presence["res"] and time.time() - _presence["t"] < 4:
            return _presence["res"]
        exe, dev = which("arp-scan"), default_iface()
        if not exe or not dev:
            raise Bad("arp-scan isn't installed on the lanpulse machine (run box/setup.sh)." if not exe
                      else "The lanpulse machine has no network connection.")
        p = subprocess.run([exe, "--localnet", f"--interface={dev}", "--retry=2", "--quiet"],
                           capture_output=True, text=True, timeout=30)
        seen = {}
        for line in p.stdout.splitlines():
            m = re.match(r"^(\d{1,3}(?:\.\d{1,3}){3})\s+([0-9A-Fa-f:]{17})\b", line)
            if m:
                seen.setdefault(m.group(2).lower(), m.group(1))
        res = {"t": int(time.time()), "present": [{"ip": ip, "mac": mac} for mac, ip in seen.items()]}
        _presence.update(t=time.time(), res=res)
        return res


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        try:
            req = json.loads(self.rfile.readline(65536) or b"{}")
            op = req.get("op")
            if op == "list":
                res = {"tools": [{"id": k, "available": available(k)} for k in TOOLS],
                       "dns_types": DNS_TYPES}
            elif op == "run":
                res = start(req)
            elif op == "poll":
                res = poll(req)
            elif op == "stop":
                res = stop(req)
            elif op == "presence":
                res = presence()
            else:
                res = {"error": "unknown request"}
        except Bad as e:
            res = {"error": str(e)}
        except Exception as e:
            log(f"request failed: {e}")
            res = {"error": "The tools service had a problem with that request."}
        self.wfile.write((json.dumps(res) + "\n").encode())


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


def main():
    os.makedirs(os.path.dirname(SOCK), mode=0o700, exist_ok=True)
    try:
        os.unlink(SOCK)
    except FileNotFoundError:
        pass
    old = os.umask(0o177)
    srv = Server(SOCK, Handler)
    os.umask(old)
    os.chmod(SOCK, 0o600)
    log(f"listening on {SOCK}")
    srv.serve_forever()


if __name__ == "__main__":
    main()
