# Network tools page

The **Tools** button under the banner (`?view=tools`) opens a page of hands-on tests. They run on
the lanpulse monitoring machine itself, so they see the network the same way the monitoring does. The devices
page has a **Network tools** button too, and the admin view's Tools card links here.

No sign-in is needed. Anyone who can open the dashboard on the local network can run the tests.
Caddy refuses `/api/*` from addresses outside the private ranges, so it can't be reached from the
internet even if port 8080 is forwarded by mistake.

## Tools

| Tool | What it does | Options |
|---|---|---|
| Ping | Does it answer, and how fast? | count (1 to 50), IPv4 or IPv6 |
| Traceroute | The route (hops) to an address. Uses `tracepath` if `traceroute` isn't installed | hop names on or off, IPv4 or IPv6 |
| MTR | Traceroute that pings every hop, so you can see where loss starts | rounds (3 to 30), hop names, IPv4 or IPv6 |
| nslookup | Look up a name, or an IP address for a reverse lookup | record type, DNS server |
| dig | Detailed DNS lookup | record type, DNS server, short answer, trace from the root servers |
| ARP table | The lanpulse monitoring machine's neighbour table: which address is at which MAC (`ip neigh`) | IPv4 (ARP), IPv6 (neighbours) or both |
| ARP scan | Asks every address on the lanpulse monitoring machine's network who is there (`arp-scan --localnet`) | none |
| Port check | Which TCP ports answer: a common list, or your own (e.g. `22, 80, 8000-8010`, at most 200) | IPv4 or IPv6 |
| nmap | Port scan (top 100 ports) that names the services | identify the software (`-sV`, slower) |
| TLS ciphers | `nmap --script ssl-enum-ciphers`: every TLS version and cipher suite the server accepts, each graded A (strong) to F, plus the overall "least strength". Use the server's name rather than its IP, so it presents the right certificate (SNI) | ports (default 443, up to 10) |
| whois | Who a domain or IP address is registered to: registrar, dates, name servers, network owner | none |
| Web check | Fetches a page: headers, redirects, timings (name lookup, connect, TLS, first byte) | follow redirects, accept bad certificates |
| Machine addresses | The lanpulse monitoring machine's addresses, routes, DNS servers and Wi-Fi connection | none |
| Wake-on-LAN | Sends a magic packet to wake a computer by its MAC | none |

Output appears line by line while a test runs. Each run gets a card with **Stop**, **Run again**,
**Copy** and **✕** buttons, and the last 12 runs stay on the page. The address box suggests the
router, every known device and a few public DNS servers. The ARP table is shown as a table, with each
address matched to the dashboard's device names (yours, the device's own, or "Probably …" guesses)
and a **Ping** button on each row. `?view=tools&tool=dig&target=example.com` opens with a tool and
address filled in.

A tool that isn't installed on the lanpulse monitoring machine is greyed out. `box/setup.sh` installs the optional ones
(nmap, arp-scan, mtr, traceroute, dig, whois).

On the GitHub Pages demo, each tool plays back a made-up sample result for the Example Site, so you
can see how the page works.

## How it works

```
browser ──/api/tools/*──▶ Caddy (private addresses only) ──▶ lanpulse-collector (container)
                                                                 │ Unix socket /tools/tools.sock
                                                                 ▼
                                    lanpulse-tools.service on the host (collector/tools.py)
                                    runs ping, dig, … from the lanpulse monitoring machine's own network connection
```

- `collector/tools.py` runs on the host as `lanpulse-tools.service`, not in a container. That way
  traceroute doesn't gain an extra Docker hop, and the ARP table is the lanpulse monitoring machine's own.
- It listens only on the Unix socket `/opt/monitor/tools-run/tools.sock` (folder mode 700, socket
  mode 600). The collector container mounts that folder at `/tools` and passes the requests through
  (`GET /api/tools`, `POST /api/tools/run`, `/poll`, `/stop`). No new port is opened.
- Only the tools listed above can run. Each command line is built by tools.py as a fixed argument
  list, never through a shell. Targets must be a host name or IP address (no spaces, can't start
  with `-`), URLs must be http or https, and MACs must be MACs.
- Limits: at most 3 tests at once, a time limit per tool (about 2 minutes at most), 256 KB of output
  per run, and finished runs are kept for 15 minutes.
- systemd sandbox: `NoNewPrivileges`, `ProtectSystem=strict` (the only writable path is its socket
  folder), `ProtectHome`, `PrivateTmp`, and only the `CAP_NET_RAW` and `CAP_NET_ADMIN` rights that
  ping, traceroute and arp-scan need. Memory is capped at 256 MB and tasks at 64.

Check it on the lanpulse monitoring machine:

```
systemctl status lanpulse-tools
journalctl -u lanpulse-tools -n 20     # one line per test run
```

If the page says "The tools service isn't running on the lanpulse monitoring machine", run `sudo box/setup.sh` again. It
installs and restarts the service.
