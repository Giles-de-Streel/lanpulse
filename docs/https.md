# HTTPS on the lanpulse machine

HTTPS is **off** by default: the dashboard is plain `http://lanpulse.local` (ports 80 and 8080), as before.
Turn it on in the admin view: **Encrypted connection (HTTPS)** > **Turn on HTTPS**. Then the dashboard is
served at `https://lanpulse.local` (or `https://<address>`, port 8443 works too), so the administrator
password, router logins and Wi-Fi passwords typed into it are encrypted on the network. A browser on the
local network that opens any `http://` address of it (`http://lanpulse`, `http://lanpulse.local`,
`http://192.168.1.50:8080`, ...) is sent to `https://` automatically. **Turn off HTTPS** goes back to plain HTTP.

The switch applies at once (the web server reloads its configuration, no restart) and is remembered across
restarts, re-runs of `setup.sh` and backups. It needs no domain name, no DNS records, no internet access and
no open ports, so it keeps working when the lanpulse machine moves to another network.

The lanpulse machine doesn't send HSTS (the header that makes browsers refuse plain HTTP forever): with a
private certificate it would turn the one-time warning into an error that can't be clicked past, and
turning HTTPS off again would lock browsers out.

## How it works

- The web server (Caddy, the `lanpulse-web` container) runs `box/caddy/http.caddy` or `box/caddy/https.caddy`.
  The switch reloads it with the other file through Caddy's admin API, a Unix socket in `/opt/monitor/caddy-ctl`
  shared only with the collector, and saves the choice as `caddy-ctl/https-on`, which the container reads when it starts.
- With HTTPS on, Caddy runs its own private certificate authority. Its root certificate
  is made on first start and kept in `/opt/monitor/caddy-data` (lasts 10 years, included in backups).
- A certificate is made on demand for whatever name or address the dashboard is opened by:
  `lanpulse.local`, `192.168.1.50`, a new address on a new network. Certificates last 12 hours and
  renew by themselves.
- Caddy only makes certificates for local names (a bare name like `lanpulse`, `.local`, `.lan`, `.home`,
  `.home.arpa`, `.internal`) and private addresses (10.x, 172.16-31.x, 192.168.x, 169.254.x). A browser opening the dashboard by IP address sends no name; it gets the
  certificate for `LANPULSE_TLS_NAME` (`<hostname>.local`, set by `setup.sh` in `/opt/monitor/.env`).
- Not redirected to HTTPS: `localhost` (the wall screen), Uptime Kuma's own check of the dashboard, and
  public names reached through a tunnel (Cloudflare Tunnel, `tailscale serve`), which bring their own HTTPS.

## The browser warning

The certificate isn't from a public authority (none will issue one for `.local` names or private
addresses), so each browser warns the first time ("Your connection is not private"). The connection is
still encrypted. Choose *Advanced* then *Proceed*, or remove the warning for good by trusting the
lanpulse certificate on that device:

1. Download `https://lanpulse.local/lanpulse-ca.crt` (accept the warning once to get it).
2. Install it as a trusted certificate authority:
   - **Windows:** open the file, *Install Certificate*, *Local Machine*, *Trusted Root Certification Authorities*.
   - **macOS:** open it in Keychain Access, then set *When using this certificate* to *Always Trust*.
   - **iPhone/iPad:** open the file, install the profile in *Settings*, then turn it on under
     *General > About > Certificate Trust Settings*.
   - **Android:** *Settings > Security > Encryption & credentials > Install a certificate > CA certificate*.
   - **Linux / Firefox:** Firefox keeps its own list: *Settings > Privacy & Security > Certificates > View Certificates > Authorities > Import*.

Only trust it on devices you manage. Its private key stays on the lanpulse machine (`caddy-data`, root-only).

Until a device trusts the certificate, its browser won't install the dashboard as an app (PWA): that needs
a certificate the browser trusts.

## What stays on plain HTTP

Uptime Kuma (3001), NetAlertX (20211) and Speedtest Tracker (8765) are their own web apps and are
still plain HTTP on the local network.

## Without the admin view

To switch from the lanpulse machine's console: `sudo touch /opt/monitor/caddy-ctl/https-on` (on) or
`sudo rm /opt/monitor/caddy-ctl/https-on` (off), then `cd /opt/monitor && sudo docker compose restart lanpulse-web`.

## Starting over

A restored backup brings the same certificate authority back, so devices that trust it keep working.
To make a new one (for example if the lanpulse machine was lost):
`cd /opt/monitor && sudo docker compose stop lanpulse-web && sudo rm -rf caddy-data/caddy/pki && sudo docker compose start lanpulse-web`.
Devices then need the new `lanpulse-ca.crt`.
