import { PROVIDERS } from "./providers.js";

const $ = (s, el = document) => el.querySelector(s);
const params = new URLSearchParams(location.search);
const KIOSK = params.has("kiosk");
const VIEW = params.get("view");          // "devices" | "wifi": full-page detail views
const FROM_KIOSK_VIEW = VIEW && params.get("from") === "kiosk";
// tiles that open a detail page
const TILE_VIEWS = { "net-devices": ["devices", "See every device"], "net-weak-wifi": ["wifi", "See every device's signal"] };
function viewHref(view) {
  const p = new URLSearchParams(location.search);
  ["kiosk", "admin", "from", "r", "view", "show", "q", "tool", "target", "back"].forEach((k) => p.delete(k));
  p.set("view", view);
  if (KIOSK) p.set("from", "kiosk");
  return `./?${p}`;
}
const REFRESH_MS = 30_000;
// Wall screen pause: no refreshing, paging or self-updating while someone is looking. Resumes by
// itself after PAUSE_MS so a forgotten pause can't leave the screen frozen.
const PAUSE_MS = 10 * 60_000;
const PAUSE = { until: 0, timer: null };
const paused = () => Date.now() < PAUSE.until;
const STALE_MS = 3 * 60_000;

// ---------------------------------------------------------------- settings
// Precedence: URL parameters > saved settings > default (local when served by a lanpulse machine, else demo)
const onPages = location.hostname.endsWith("github.io");
const SCHEME = location.protocol === "https:" ? "https:" : "http:";   // how this page was opened (HTTPS is switched in the admin view)
function loadSettings() {
  let s = {};
  try { s = JSON.parse(localStorage.getItem("lanpulse") || "{}"); } catch {}
  if (params.get("source")) s.source = params.get("source");
  if (params.get("url")) s.url = params.get("url");
  s.source = s.source && PROVIDERS[s.source] ? s.source : (onPages ? "demo" : "local");
  return s;
}
let settings = loadSettings();
const saveSettings = () => localStorage.setItem("lanpulse", JSON.stringify(settings));

// ---------------------------------------------------------------- render
const LABEL = { up: "Working", down: "Not responding", warn: "Needs a look", pending: "Checking…",
                maintenance: "Maintenance", unknown: "No data" };
const WEAK_RSSI = -70;

// "5 GHz · Hall node · −58 dBm · 866 Mbps" / "Wired · Office switch"
function linkText(l) {
  if (!l) return "";
  const parts = [l.type === "wired" ? "Wired" : l.band ? `${l.band} GHz` : "Wi-Fi"];
  if (l.node || l.parent) parts.push(esc(l.node || l.parent));
  if (l.rssi != null) parts.push(`<span class="${l.rssi < WEAK_RSSI ? "weak" : ""}">${Math.round(l.rssi)} dBm</span>`);
  if (l.rate_mbps) parts.push(`${Math.round(l.rate_mbps)} Mbps`);
  return parts.join(" · ");
}

function ago(iso) {
  if (!iso) return "";
  const s = Math.max(0, (Date.now() - new Date(iso.replace(" ", "T") + (iso.includes("Z") || iso.includes("+") ? "" : "Z")).getTime()) / 1000);
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
const esc = (t) => String(t ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const pct = (u) => (u == null ? "" : `${(u * 100).toFixed(u >= 0.9995 ? 0 : 1)}%`);

// ------------------------------------------------------------- details pop-up for any tile or alert
const ITEMS = new Map();   // tile id -> item (with its group), refreshed on every render
const hasDetails = (i) => i.status === "down" || i.status === "warn" || (i.details && i.details.length);
function openItem(id) {
  const i = ITEMS.get(id);
  if (!i) return;
  const gen = LAST_SNAP?.generated;
  const rows = [
    ["Status", `<span class="chip ${i.status === "down" ? "bad" : i.status === "warn" ? "warn" : ""}">${esc(LABEL[i.status] || i.status)}</span>${i.status === "down" && i.since ? ` since ${esc(ago(i.since))}` : ""}`],
    ["Group", esc(i.group || "")],
    ...(i.latency_ms != null ? [["Response time", `${Math.round(i.latency_ms)} ms`]] : []),
    ...(i.uptime_24h != null ? [["Uptime, last 24 h", pct(i.uptime_24h)]] : []),
    ...(i.target ? [["Checks", esc(i.target)]] : []),
    ...(i.link ? [["Connection", linkText(i.link)]] : []),
    ...(i.details || []).map((d) => [esc(d.label), esc(d.value)]),
    ...(gen ? [["Last updated", esc(ago(gen))]] : []),
  ];
  const bars = (i.history || []).slice(-60).map((h) => `<i class="${h.s}" title="${esc(h.t || "")}"></i>`).join("");
  $("#item-body").innerHTML = `<h2>${esc(i.name)}</h2>
    ${i.message || i.note ? `<p class="item-msg">${esc(i.message || i.note)}</p>` : ""}
    ${i.hint ? `<p class="item-hint"><b>What to do:</b> ${esc(i.hint)}</p>` : ""}
    <table class="item-table"><tbody>${rows.map(([k, v]) => `<tr><th>${k}</th><td>${v}</td></tr>`).join("")}</tbody></table>
    ${bars ? `<p class="help">Recent checks, oldest first</p><div class="bars item-bars">${bars}</div>` : ""}
    ${TILE_VIEWS[i.id] ? `<p><a href="${viewHref(TILE_VIEWS[i.id][0])}"${KIOSK ? "" : ` target="_blank" rel="noopener"`}>${TILE_VIEWS[i.id][1]} ↗</a></p>` : ""}`;
  const d = $("#item-dialog");
  if (!d.open) d.showModal();
  clearTimeout(openItem.t);
  if (KIOSK) openItem.t = setTimeout(() => d.open && d.close(), 120_000);   // wall screen: don't stay open
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-item]");
  if (b) { e.preventDefault(); openItem(b.dataset.item); }
});

function recount(groups) {
  const s = { total: 0, up: 0, down: 0, warn: 0, note: 0, pending: 0, maintenance: 0, unknown: 0 };
  for (const g of groups) for (const i of g.items) {
    s.total++;
    const k = i.status === "warn" && i.priority === "low" ? "note" : i.status;
    s[k] = (s[k] || 0) + 1;
  }
  return s;
}

// ---------------------------------------------------------------- clock (in the status banner)
// In the status banner, on the right. // Shows this PC's own date and time, ticking, and whether it agrees with internet time.
// Browsers can't use NTP (UDP), so the lanpulse machine queries public NTP servers (extras.time) and the page
// compares the PC with the lanpulse machine using the server's Date header (1-second resolution, so differences
// under ~2 s count as "matches").
const CLOCK = { pcVsServer: null, measuredAt: 0, timer: null, el: null, boxVsPc: null };
async function measurePcOffset() {
  if (Date.now() - CLOCK.measuredAt < 5 * 60_000 && CLOCK.pcVsServer != null) return;
  try {
    const t0 = Date.now();
    const r = await fetch(`./?clock=${t0}`, { method: "HEAD", cache: "no-store" });
    const t1 = Date.now(), d = Date.parse(r.headers.get("date"));
    if (!isNaN(d)) { CLOCK.pcVsServer = d + 500 - (t0 + t1) / 2; CLOCK.measuredAt = t1; }   // server time - PC time, ms
  } catch { /* offline: just show the PC clock */ }
}
const fmtTime = (n) => n.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });
// "matches internet time" / "3 s behind internet time"; off in seconds, + means behind
function vsInternet(off) {
  const a = Math.abs(off);
  return { cls: a < 2 ? "ok" : a < 30 ? "warn" : "bad",
           text: a < 2 ? "matches internet time" : `${a < 90 ? `${Math.round(a)} s` : fmtDur(a)} ${off > 0 ? "behind" : "ahead of"} internet time` };
}
// The lanpulse machine's name for labels: its hostname, unless that is just "lanpulse" (which would read "lanpulse machine lanpulse")
const boxName = (box) => {
  const h = (box?.hostname || "").trim();
  return h && h.toLowerCase() !== "lanpulse" ? `“${esc(h)}”` : "";
};
// Three clocks in one small table so they are easy to compare: the device you're viewing on, the lanpulse
// machine and internet time. Each row says how far it is from internet time. Offsets under 2 s are shown as
// identical times, because the comparison can only measure to about a second.
function renderClock(x) {
  let el = CLOCK.el;   // one element and one timer
  if (!el) {
    el = CLOCK.el = document.createElement("div");
    el.id = "clock";
    el.className = "clock";
    el.innerHTML = `<div class="cdate" id="c-date"></div>
      <div class="cgrid">
        <div class="crow" id="c-dev"><span class="clabel" id="c-dev-label">Your device</span><b class="ct" id="c-time"></b><span class="cstate"></span></div>
        <div class="crow" id="c-box" hidden><span class="clabel" id="c-box-label">lanpulse machine</span><b class="ct" id="c-box-time"></b><span class="cstate"></span></div>
        <div class="crow" id="c-net" hidden><span class="clabel">Internet time</span><b class="ct" id="c-net-time"></b><span class="cstate"></span></div>
      </div><div id="c-ntp" class="cntp"></div>`;
    $("#banner").append(el);
    const shown = (ms) => (ms != null && Math.abs(ms) < 2000 ? 0 : ms);
    const tick = () => {
      const n = new Date();
      el.querySelector("#c-time").textContent = fmtTime(n);
      el.querySelector("#c-date").textContent = n.toLocaleDateString(undefined, { weekday: "short", year: "numeric", month: "short", day: "numeric" });
      // all three relative to internet time: internet = PC + pcToNet, lanpulse machine = internet - its offset
      const net = CLOCK.pcToNet, box = CLOCK.boxToNet;
      if (net != null) el.querySelector("#c-net-time").textContent = fmtTime(new Date(n.getTime() + shown(net)));
      if (CLOCK.boxVsPc != null) {
        const ms = net != null && box != null ? shown(net) - shown(box) : CLOCK.boxVsPc;
        el.querySelector("#c-box-time").textContent = fmtTime(new Date(n.getTime() + ms));
      }
    };
    CLOCK.tick = tick;
    tick();
    CLOCK.timer = setInterval(tick, 1000);
  }
  if (el.parentElement !== $("#banner")) $("#banner").append(el);
  const t = x.time;
  measurePcOffset().then(() => {
    const box = t?.box_offset_ms;                       // + means the lanpulse machine is behind internet time
    const fromBox = ["8080", "8443"].includes(location.port) || !onPages;
    // the wall screen: the viewing device IS the lanpulse machine, so one row covers both
    const onBox = fromBox && /^(localhost|127\.|\[?::1\]?$)/.test(location.hostname);
    const name = boxName(x.box);
    // internet time - PC time (ms): via the server's clock, corrected by the lanpulse machine's own NTP check when the server is the lanpulse machine
    const pcToNet = CLOCK.pcVsServer == null ? null : CLOCK.pcVsServer + (fromBox && box != null ? box : 0);
    CLOCK.pcToNet = pcToNet;
    CLOCK.boxToNet = box ?? null;
    // the lanpulse machine's own clock: the server's clock when the page comes from the lanpulse machine, else internet time minus its NTP offset
    CLOCK.boxVsPc = onBox ? null : fromBox && CLOCK.pcVsServer != null ? CLOCK.pcVsServer
      : pcToNet != null && box != null ? pcToNet - box : null;
    const setRow = (id, off) => {   // off: seconds behind internet time, or null when unknown
      const row = $(id), v = off == null ? null : vsInternet(off);
      row.className = "crow" + (v ? " " + v.cls : "");
      row.querySelector(".cstate").textContent = v ? v.text.replace(" internet time", "") : "";
    };
    // name the viewing device: the lanpulse machine sees its address (api/whoami) and has a name for most devices
    const me = !onBox && CLOCK.myIp ? mergedDevices(x).find((d) => d.ip === CLOCK.myIp) : null;
    const meName = me && (me.name || me.hint) ? devLabel(me) : CLOCK.myIp ? `<span class="mono">${esc(CLOCK.myIp)}</span>` : "";
    $("#c-dev-label").innerHTML = onBox ? `lanpulse machine${name ? ` <span class="cname">${name}</span>` : ""}` : `Your device${meName ? ` <span class="cname">${meName}</span>` : ""}`;
    $("#c-dev").title = onBox ? "This screen is the lanpulse machine's own screen"
      : `The device you're viewing this page on${CLOCK.myIp ? ` (${CLOCK.myIp})` : ""}`;
    if (fromBox && !onBox && CLOCK.myIp === undefined) {   // ask once; the next refresh shows the name
      CLOCK.myIp = null;
      api("api/whoami").then(([r, j]) => { if (r.ok && j.ip) { CLOCK.myIp = j.ip.replace(/^::ffff:/, ""); renderClock(x); } }).catch(() => {});
    }
    setRow("#c-dev", pcToNet == null ? null : pcToNet / 1000);
    $("#c-box").hidden = CLOCK.boxVsPc == null;
    $("#c-box-label").innerHTML = `lanpulse machine${name ? ` <span class="cname">${name}</span>` : ""}`;
    setRow("#c-box", box == null ? null : box / 1000);
    $("#c-net").hidden = pcToNet == null;
    setRow("#c-net", null);
    $("#c-net .cstate").textContent = "reference";
    CLOCK.tick();
    const ntp = $("#c-ntp");
    if (!t?.servers?.length) { ntp.innerHTML = ""; return; }
    const okN = t.servers.filter((s) => s.ok).length;
    // just the server names; one that didn't answer is red with ✗
    ntp.innerHTML = `<span title="Internet time servers the lanpulse machine checks its clock against (checked ${esc(ago(t.at))}${okN < t.servers.length ? `; ${t.servers.length - okN} not answering` : ""})">Internet time from:</span> ` + t.servers.map((s) =>
      `<span class="${s.ok ? "ok" : "bad"}" title="${esc(s.ok ? `answered in ${Math.round(s.rtt_ms)} ms; lanpulse machine clock ${s.offset_ms >= 0 ? "behind" : "ahead"} by ${Math.abs(s.offset_ms)} ms; stratum ${s.stratum}` : `no answer: ${s.error || ""}`)}">${esc(s.host)}${s.ok ? "" : " ✗"}</span>`).join(" · ");
  });
}

function renderQuick(items, x) {
  const el = $("#quick");
  const label = (i) => {
    if (i.id === "net-devices" && x.devices) {
      const all = mergedDevices(x), on = all.filter((d) => d.online).length, nw = all.filter((d) => d.new).length;
      return `${on} online${nw ? ` · ${nw} new` : ""}`;
    }
    if (i.id === "net-weak-wifi" && i.missing) return "sign in to the router to see";
    if (i.id === "net-weak-wifi" && x.clients) {
      const s = x.clients.filter((c) => c.online && c.link?.type === "wifi" && c.link.rssi != null).map((c) => c.link.rssi);   // connected now
      const poor = s.filter((r) => r < -80).length, weak = s.filter((r) => r >= -80 && r < -70).length;
      return poor || weak ? [poor && `${poor} poor`, weak && `${weak} weak`].filter(Boolean).join(" · ") : `${s.length} devices, all fine`;
    }
    return "";
  };
  const names = { "net-devices": "Devices", "net-weak-wifi": "Wi-Fi signal" };
  el.innerHTML = items.map((i) => {
    const sub = label(i);
    return `<a class="qbtn${i.missing ? " needs" : ""}" href="${viewHref(TILE_VIEWS[i.id][0])}"${KIOSK ? "" : ` target="_blank" rel="noopener"`} title="${esc(i.id === "net-devices" ? "" : i.note || i.message || "")}">
      <b>${esc(names[i.id] || i.name)}</b>${sub ? `<span>${esc(sub)}</span>` : ""}<i aria-hidden="true">↗</i></a>`;
  }).join("");
  el.querySelectorAll(".qbtn.needs").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); startRouterSignin(); }));
  if (x.airspace) {
    const a = x.airspace, nets = a.networks || [], nb = nets.filter((n) => !n.own).length, probs = (a.problems || []).length;
    el.insertAdjacentHTML("beforeend", `<a class="qbtn" href="${viewHref("airspace")}"${KIOSK ? "" : ` target="_blank" rel="noopener"`}>
      <b>Wi-Fi airspace</b><span>${probs ? `${probs} to look at · ` : ""}${nb} neighbouring network${nb === 1 ? "" : "s"}</span><i aria-hidden="true">↗</i></a>`);
  }
  if (x.history) {
    const n = historyCount(x, 1);
    el.insertAdjacentHTML("beforeend", `<a class="qbtn" href="${viewHref("history")}"${KIOSK ? "" : ` target="_blank" rel="noopener"`}>
      <b>History</b><span>${n ? `${n} outage${n === 1 ? "" : "s"} in 24 h` : "no outages in 24 h"}</span><i aria-hidden="true">↗</i></a>`);
  }
  // hands-on tests run from the lanpulse machine (anyone on the local network)
  el.insertAdjacentHTML("beforeend", `<a class="qbtn" href="${viewHref("tools")}"${KIOSK ? "" : ` target="_blank" rel="noopener"`}>
    <b>Tools</b><span>ping, traceroute, DNS, ARP</span><i aria-hidden="true">↗</i></a>`);
  // Places and the Wi-Fi walk test: what lives where and how good each spot tested (wall screen too, once there
  // are some); otherwise a way in to the walk test (not on the wall screen)
  const walk = x.walk, placed = Object.keys(x.device_places || {}).length;
  if (walk?.spots?.length || placed) {
    const v = (walk?.spots || []).map((s) => wkVerdict(s)[0]), poor = v.filter((k) => k === "poor").length;
    const nPlaces = new Set([...Object.values(x.device_places || {}), ...(walk?.spots || []).map((s) => s.spot)].map((p) => p.toLowerCase())).size;
    const sum = `${nPlaces} place${nPlaces === 1 ? "" : "s"}${placed ? ` · ${placed} device${placed === 1 ? "" : "s"}` : ""}${poor ? ` · ${poor} poor spot${poor === 1 ? "" : "s"}` : ""}`;
    el.insertAdjacentHTML("beforeend", `<a class="qbtn" href="${viewHref("walk")}"${KIOSK ? "" : ` target="_blank" rel="noopener"`}>
      <b>Places &amp; walk test</b><span>${sum}</span><i aria-hidden="true">↗</i></a>`);
  } else if (!KIOSK) {
    el.insertAdjacentHTML("beforeend", `<a class="qbtn" href="${viewHref("walk")}" target="_blank" rel="noopener">
      <b>Walk test</b><span>Wi-Fi speed spot by spot</span><i aria-hidden="true">↗</i></a>`);
  }
  const plans = x.floorplans?.plans || [];
  if (plans.length || !KIOSK) {
    const n = Object.keys(x.floorplans?.pins || {}).length;
    el.insertAdjacentHTML("beforeend", `<a class="qbtn" href="${viewHref("floorplan")}"${KIOSK ? "" : ` target="_blank" rel="noopener"`}>
      <b>Floor plan</b><span>${plans.length ? `${plans.length} picture${plans.length === 1 ? "" : "s"} · ${n} pin${n === 1 ? "" : "s"}` : "add a picture of the building, pin places on it"}</span><i aria-hidden="true">↗</i></a>`);
  }
  if (!KIOSK) {
    const probs = (x.history?.changes || []).filter((c) => (c.s === "down" || c.s === "warn") && Date.now() - tsOf(c.t) < 86400_000).length;
    el.insertAdjacentHTML("beforeend", `<a class="qbtn" href="${viewHref("logs")}" target="_blank" rel="noopener">
      <b>Logs</b><span>${probs ? `${probs} warning${probs === 1 ? "" : "s"} in 24 h · ` : ""}internet latency, changes, readings · searchable</span><i aria-hidden="true">↗</i></a>`);
  }
  if (x.netcheck || x.clients || x.devices || x.speed || x.uplink) {
    const on = (x.devices || x.clients) ? mergedDevices(x).filter((d) => d.online).length : 0;
    el.insertAdjacentHTML("beforeend", `<a class="qbtn" href="${viewHref("details")}"${KIOSK ? "" : ` target="_blank" rel="noopener"`}>
      <b>Details</b><span>${on ? `${on} connected now · ` : ""}Wi-Fi airspace, internet</span><i aria-hidden="true">↗</i></a>`);
  }
  if (x.devices || x.clients || x.topology) el.insertAdjacentHTML("beforeend", `<a class="qbtn" href="${viewHref("diagram")}"${KIOSK ? "" : ` target="_blank" rel="noopener"`}>
    <b>Network diagram</b><span>how it all connects</span><i aria-hidden="true">↗</i></a>`);

  // buttons show just their name (all of them fit on one row, also on the wall screen); the short status
  // that used to sit beside the name becomes the hover tooltip
  el.querySelectorAll(".qbtn > span").forEach((sp) => {
    const a = sp.parentElement, t = sp.textContent.trim();
    if (t) a.title = a.title ? `${t} · ${a.title}` : t;
    sp.remove();
  });
  el.hidden = !el.children.length;
}

// Group placement: equipment at the top, the lanpulse machine itself at the bottom, the rest in between.
const gOrder = (g) => (g.name === "Network equipment" ? 0 : ["lanpulse machine", "lanpulse monitoring machine", "Monitoring box"].includes(g.name) ? 2 : 1);   // older names of the same group
// The basic connection group (the lanpulse machine's starter list calls it "Network"; the demo calls it "Internet")
// is shown as a row of small status chips inside the banner instead of as tiles.
const CORE_GROUPS = ["Network", "Internet"];
// Short facts under each connection check in the banner: [label for the tooltip, values]. Unknown ones are left out.
function coreFacts(i, x) {
  if (i.kind === "dns" || /^name lookups/i.test(i.name)) return ["DNS servers", x.dns_servers || []];
  if (/^router$/i.test(i.name)) {
    const gw = x.netcheck?.gateway || x.network?.gateway;
    const node = (x.topology?.nodes || []).find((n) => n.role === "router" && (!gw || n.ip === gw));
    return ["Router", [gw, node && (node.model || node.name)].filter(Boolean)];
  }
  if (/^internet( connection)?$/i.test(i.name)) {
    const isp = x.uplink?.provider || (x.speed?.history || []).filter((s) => s.ok && s.isp).pop()?.isp;
    return ["Public address and provider", [x.exposure?.public_ip, isp].filter(Boolean)];
  }
  return ["", []];
}

function renderBannerNet(core, x = {}) {
  let el = $("#banner-net");
  if (!core) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement("div");
    el.id = "banner-net";
    el.className = "bnet";
    el.setAttribute("aria-label", "Connection checks");
  }
  // centred in the banner: between the status text and the clock
  const banner = $("#banner"), clock = $("#clock");
  const before = clock && clock.parentElement === banner ? clock : null;
  if (el.parentElement !== banner || el.nextElementSibling !== before) banner.insertBefore(el, before);
  el.innerHTML = core.items.map((i) => {
    // the pie fills by the share of the last 24 h it was working; the gap is the time it wasn't
    const up = i.uptime_24h != null ? Math.max(0, Math.min(1, i.uptime_24h)) : i.status === "up" ? 1 : 0;
    const mid = i.status === "up" ? (i.latency_ms != null ? `${Math.round(i.latency_ms)}<small>ms</small>` : "✓")
      : i.status === "down" ? "✕" : "…";
    const [label, facts] = coreFacts(i, x);
    const tip = `${i.name}: ${LABEL[i.status] || i.status}${i.uptime_24h != null ? ` · ${pct(i.uptime_24h)} of the last 24 h` : ""}${i.message ? ` · ${i.message}` : ""}`
      + (facts.length ? ` · ${label}: ${facts.join(", ")}` : "");
    return `<button type="button" class="bnet-item ${esc(i.status)}" data-item="${esc(i.id)}" title="${esc(tip)}" style="--share:${up.toFixed(4)}">
      <span class="pie" aria-hidden="true"><span>${mid}</span></span><b>${esc(i.name)}</b>${facts.slice(0, 3).map((s) => `<small class="bnet-fact${/^[\da-f:.]+$/i.test(s) ? " mono" : ""}">${esc(s)}</small>`).join("")}</button>`;
  }).join("");
  el.append(analogClock());        // analogue clock to the right of the pies
}

// Analogue clock: one SVG face and one timer, kept across re-renders. Shows this PC's time, like the digital clock.
const ANALOG = { el: null };
function analogClock() {
  if (ANALOG.el) return ANALOG.el;
  // drawn like a watch face (no crown, so it reads as a clock): steel case, a dark bezel with a mark every 5 minutes, then the dial
  const around = (count, draw) => Array.from({ length: count }, (_, k) => `<g transform="rotate(${k * (360 / count)} 50 50)">${draw(k)}</g>`).join("");
  const bezel = around(12, (k) => (k ? `<line class="bz" x1="50" y1="${k % 3 ? 5.6 : 4.9}" x2="50" y2="8.6"/>` : `<path class="bz12" d="M46.9 4.6h6.2L50 9z"/>`));
  const ticks = around(60, (k) => (k % 5 ? `<line class="mn" x1="50" y1="12.6" x2="50" y2="14.6"/>` : ""))
    + around(12, (k) => (k ? `<rect class="hr" x="${k % 3 ? 49.1 : 48.7}" y="12.8" width="${k % 3 ? 1.8 : 2.6}" height="${k % 3 ? 5.5 : 7.5}" rx=".5"/>`
      : `<rect class="hr" x="46.9" y="12.8" width="2.4" height="7.5" rx=".5"/><rect class="hr" x="50.7" y="12.8" width="2.4" height="7.5" rx=".5"/>`));
  const el = ANALOG.el = document.createElement("div");
  el.className = "aclock";
  el.setAttribute("role", "img");
  el.innerHTML = `<svg viewBox="0 0 100 100" aria-hidden="true">
    <defs><linearGradient id="aw-case" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fafbfc"/><stop offset=".35" stop-color="#b4bbc2"/><stop offset=".65" stop-color="#78818a"/><stop offset="1" stop-color="#d5dade"/></linearGradient>
      <linearGradient id="aw-lip" x1="1" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#f3f5f7"/><stop offset="1" stop-color="#6b747d"/></linearGradient>
      <linearGradient id="aw-ring" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1c6a64"/><stop offset="1" stop-color="#0a2f2c"/></linearGradient></defs>
    <circle class="case" cx="50" cy="50" r="48.6"/><circle class="ring" cx="50" cy="50" r="46.2"/>${bezel}
    <circle class="lip" cx="50" cy="50" r="40"/><circle class="face" cx="50" cy="50" r="38.6"/>${ticks}
    <path class="h" d="M48.1 55L47.6 34 50 29l2.4 5-.5 21z"/><path class="m" d="M48.7 56.5L48.4 20 50 15.5 51.6 20l-.3 36.5z"/>
    <path class="s" d="M50 61V14.5"/><circle class="hub" cx="50" cy="50" r="2.6"/><circle class="pin" cx="50" cy="50" r=".9"/>
    <path class="glass" d="M17.5 41A34 34 0 0 1 59 17.2 46 46 0 0 0 17.5 41z"/></svg>`;
  const [h, m, s] = ["h", "m", "s"].map((c) => el.querySelector("." + c));
  const tick = () => {
    const n = new Date(), sec = n.getSeconds(), min = n.getMinutes() + sec / 60, hr = (n.getHours() % 12) + min / 60;
    h.setAttribute("transform", `rotate(${hr * 30} 50 50)`);
    m.setAttribute("transform", `rotate(${min * 6} 50 50)`);
    s.setAttribute("transform", `rotate(${sec * 6} 50 50)`);
    el.setAttribute("aria-label", n.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }));
  };
  tick();
  // line up with the start of each second so the second hand moves together with the digital clock
  setTimeout(() => { tick(); setInterval(tick, 1000); }, 1000 - (Date.now() % 1000));
  return el;
}

// One rule for "online" on every page: the router and the device finder (NetAlertX) each see some devices the
// other misses (a sleeping phone skips the scan; the router forgets a device slowly), so a device is online
// when either says so. Applied to the snapshot once, before anything counts or lists devices.
function unifyOnline(snap) {
  const x = snap?.extras;
  if (!x || x._unified) return;
  x._unified = true;
  const key = (d) => (d.mac || "").toUpperCase();
  const on = new Set([...(x.devices || []), ...(x.clients || [])].filter((d) => d.online && d.mac).map(key));
  for (const d of [...(x.devices || []), ...(x.clients || [])]) if (d.mac && on.has(key(d))) d.online = true;
}
// Network equipment (router, mesh points, access points) is shown as equipment, not counted as a device.
function equipmentIds(x) {
  return new Set((x.topology?.nodes || []).flatMap((n) => [n.mac, n.ip]).filter(Boolean).map((v) => String(v).toUpperCase()));
}

function render(snap) {
  unifyOnline(snap);
  if (VIEW) { LAST_SNAP = snap; renderView(snap); document.documentElement.dataset.booted = "1"; return; }
  LAST_SNAP = snap;
  ITEMS.clear();
  // Devices and Wi-Fi signal change constantly, so they aren't shown as issues: they become quick-link
  // buttons under the banner and are left out of the tiles and the counts.
  const quick = [];
  snap = { ...snap, groups: (snap.groups || []).map((g) => ({ ...g, items: g.items.filter((i) => {
    if (TILE_VIEWS[i.id]) { quick.push(i); return false; }
    return true;
  }) })).filter((g) => g.items.length) };
  snap.summary = recount(snap.groups);
  // the Wi-Fi signal button is always there; without router data its page says how to get it
  if (!quick.some((i) => i.id === "net-weak-wifi"))
    quick.push({ id: "net-weak-wifi", name: "Wi-Fi signal of devices", note: "Sign in to the router in the admin view to see each device's signal", missing: true });
  // the device list is a column on the right of the main page; its full-page view is also a button up top
  renderSide(snap.extras || {});
  renderQuick(quick, snap.extras || {});          // Devices button stays too: a quick link without scrolling
  renderClock(snap.extras || {});
  window.lpBooted = true;          // tells the wall screen watchdog in index.html the page came up
  document.documentElement.dataset.booted = "1";   // and tools/check.sh
  const site = snap.site || {};
  document.title = site.name || "lanpulse";
  $("#site-name").textContent = site.name || "Network status";
  $("#site-desc").textContent = site.description || "";
  renderBoxIps((snap.extras || {}).box);

  const sum = snap.summary || {};
  const isNote = (i) => i.status === "warn" && i.priority === "low";
  const bad = (sum.down || 0);
  const look = (sum.warn || 0);
  const notes = (snap.groups || []).flatMap((g) => g.items.filter(isNote));
  const warn = (sum.pending || 0) + (sum.unknown || 0);
  // first scans after a boot or a move to another network: say so instead of "everything is working"
  const checking = snap.checking || [];
  const banner = $("#banner");
  // out-of-date data must never look like "everything is working"
  const genT = snap.generated ? new Date(snap.generated).getTime() : 0;
  const old = !genT || Date.now() - genT > STALE_MS;
  banner.className = "banner " + (old ? "pending" : bad ? "down" : checking.length ? "checking" : look || warn ? "pending" : "up");
  $("#banner-title").textContent = old
    ? (genT ? `Out of date: last update ${ago(snap.generated)}` : "No up-to-date information")
    : bad
    ? `${bad} ${bad === 1 ? "thing needs" : "things need"} attention`
    : checking.length ? "Loading – checking the network…"
    : look ? `Working: ${look} ${look === 1 ? "thing" : "things"} to look at when convenient`
    : warn ? "Checking a few things…" : "Everything is working";
  $("#banner-sub").innerHTML = old
    ? `<div>The dashboard isn't getting fresh information, so what's shown below may be wrong.
       If this lasts more than a few minutes, restart the lanpulse machine.</div>`
    : checking.length && !bad
    ? esc(`Still running: ${checking.join(", ")}. Usually done within a few minutes of starting up.`)
    : esc(`${(sum.up || 0) + notes.length} of ${sum.total || 0} working` + (look && bad ? ` · ${look} to look at` : "")) +
    (notes.length ? ` · <a href="#tile-${esc(notes[0].id)}">${notes.length} ${notes.length === 1 ? "note" : "notes"} further down</a> <span class="help">(${esc(notes.map((n) => n.name).join(", "))})</span>` : "");
  // name each real problem in the banner (not the lower-priority notes), with details and a link to its tile
  const flagged = (snap.groups || []).flatMap((g) => g.items.filter((i) => (i.status === "down" || i.status === "warn") && !isNote(i))
    .map((i) => ({ ...i, group: g.name })));
  const list = $("#banner-list");
  // the basic connection checks (Router, Internet, Name lookups) sit inside the banner, not as a group of tiles
  const core = (snap.groups || []).find((g) => CORE_GROUPS.includes(g.name) && g.items.length <= 4);
  const coreIds = new Set(core ? core.items.map((i) => i.id) : []);
  renderBannerNet(core, snap.extras || {});
  // only what's not responding is listed here; the amber "worth a look" items already stand out as
  // tiles further down the page (the banner still counts them: "3 to look at")
  const down = flagged.filter((i) => i.status === "down");
  list.innerHTML = down.slice(0, 8).map((i) =>
    `<li class="${i.status}"><a href="${coreIds.has(i.id) ? "#banner" : `#tile-${esc(i.id)}`}"><b>${esc(i.name)}</b></a>${i.note || i.message ? `: ${esc(i.note || i.message)}` : ` (${esc(i.group)})`} <button type="button" class="ghost small more-btn" data-item="${esc(i.id)}">Details…</button>${i.hint ? `<br><span class="hint">${esc(i.hint)}</span>` : ""}</li>`).join("");
  list.hidden = !down.length;

  const groups = $("#groups");
  groups.innerHTML = "";
  // wall screen: groups with problems move to the top (down first, then things to look at)
  const gRank = (g) => (g.items.some((i) => i.status === "down") ? 0
    : g.items.some((i) => i.status === "warn" && !isNote(i)) ? 1 : 2);
  // network equipment first, the lanpulse machine's own checks last; wall screen: problems first of all
  const ordered = (snap.groups || []).filter((g) => g !== core).map((g, n) => [g, n])
    .sort((a, b) => (KIOSK ? gRank(a[0]) - gRank(b[0]) : 0) || gOrder(a[0]) - gOrder(b[0]) || a[1] - b[1]).map((x) => x[0]);
  // A small, all-working equipment group would take a whole row for a tile or two: outside the wall screen it
  // sits beside the lanpulse machine's own checks instead (.group-pair). With a problem it stays at the top.
  const equip = ordered.find((g) => gOrder(g) === 0), last = ordered[ordered.length - 1];
  const pair = !KIOSK && equip && last && gOrder(last) === 2 && ordered.length > 2 && equip.items.length <= 2
    && equip.items.every((i) => i.status === "up") ? document.createElement("div") : null;
  if (pair) { pair.className = "group-pair"; ordered.splice(ordered.indexOf(equip), 1); ordered.splice(-1, 0, equip); }
  if (core) core.items.forEach((i) => ITEMS.set(i.id, { ...i, group: core.name }));   // their Details pop-ups
  for (const g of ordered) {
    const sec = document.createElement("section");
    const gBad = g.items.filter((i) => i.status === "down").length;
    const gLook = g.items.filter((i) => i.status === "warn" && !isNote(i)).length;
    const gNote = g.items.filter(isNote).length;
    sec.className = "group";
    sec.id = `group-${ordered.indexOf(g)}`;
    sec.dataset.name = g.name;
    sec.dataset.state = gBad ? "down" : gLook ? "pending" : g.items.some((i) => i.status === "pending" || i.status === "unknown") ? "unknown" : "up";
    // "healthy" groups can collapse to one line on the wall screen; notes don't stop that
    const okCount = g.items.filter((i) => i.status === "up" || i.status === "maintenance" || isNote(i)).length;
    sec.dataset.healthy = !gBad && !gLook && okCount === g.items.length ? "1" : "";
    sec.dataset.summary = `${g.name}: ${g.items.length === 1 ? "working" : `all ${g.items.length} working`}${gNote ? ` · ${gNote} ${gNote === 1 ? "note" : "notes"}` : ""}`;
    const firstFlag = g.items.find((i) => i.status === "down") || g.items.find((i) => i.status === "warn" && !isNote(i)) || g.items.find(isNote);
    const pills = `${gBad ? `<span class="pill down">${gBad} down</span>` : ""}${gLook ? `<span class="pill warn">${gLook} to look at</span>` : ""}${gNote ? `<span class="pill note">${gNote} ${gNote === 1 ? "note" : "notes"}</span>` : ""}`;
    sec.innerHTML = `<h2>${esc(g.name)} ${firstFlag && pills ? `<a class="pill-link" href="#tile-${esc(firstFlag.id)}">${pills}</a>` : ""}</h2><div class="tiles${g.items.length === 3 ? " n3" : ""}"></div>`;
    const tiles = $(".tiles", sec);
    // problems first, then things to look at, then working, then lower-priority notes
    const rank = (i) => (i.status === "down" ? 0 : isNote(i) ? 3 : i.status === "warn" ? 1 : 2);
    const items = [...g.items].sort((a, b) => rank(a) - rank(b));
    for (const i of items) {
      const t = document.createElement("article");
      t.className = `tile ${i.status}${i.note ? " has-note" : ""}${isNote(i) ? " low" : ""}`;
      t.id = `tile-${i.id}`;
      t.title = i.message || "";
      ITEMS.set(i.id, { ...i, group: g.name });
      const bars = (i.history || []).slice(-30).map((h) => `<i class="${h.s}"></i>`).join("");
      const meta = `${LABEL[i.status] || i.status}${i.status === "down" && i.since ? ` · since ${ago(i.since)}` : ""}${i.latency_ms != null && i.status === "up" ? ` · ${Math.round(i.latency_ms)} ms` : ""}`;
      t.innerHTML = `
        <div class="dot"></div>
        <div class="body">
          <div class="name">${esc(i.name)}</div>
          <div class="meta">${i.note ? esc(i.note) : meta}</div>
          ${i.hint && i.status !== "up" ? `<div class="hint">What to do: ${esc(i.hint)}</div>` : ""}
          ${TILE_VIEWS[i.id] ? `<a class="more" href="${viewHref(TILE_VIEWS[i.id][0])}"${KIOSK ? "" : ` target="_blank" rel="noopener"`}>${TILE_VIEWS[i.id][1]} ↗</a>` : ""}
          ${i.id === "router-signin" ? `<button type="button" class="small tile-action" data-router-signin>Sign in to the router</button>` : ""}
          ${i.link && !i.note ? `<div class="link">${linkText(i.link)}</div>` : ""}
          ${bars ? `<div class="bars">${bars}</div>` : ""}
          ${hasDetails(i) ? `<button type="button" class="ghost small more-btn" data-item="${esc(i.id)}">Details…</button>` : ""}
        </div>
        <div class="uptime">${pct(i.uptime_24h)}<small>${i.uptime_24h != null ? "24 h" : ""}</small></div>`;
      tiles.append(t);
    }
    if (pair && (g === equip || g === last)) { pair.append(sec); groups.append(pair); }
    else groups.append(sec);
  }
  document.querySelectorAll("[data-router-signin]").forEach((b) => (b.onclick = startRouterSignin));
  renderDetails(snap.extras || {});
  renderJump();
  const net = (snap.extras || {}).network;
  $("#net-info").textContent = net ? `On ${net.name}${net.kind ? ` · ${net.kind === "Wi-Fi" ? `Wi-Fi${net.ssid ? ` ${net.ssid}` : ""}` : "cable"}` : ""}` : "";
  if (KIOSK) requestAnimationFrame(fitKiosk);

  const gen = snap.generated ? new Date(snap.generated) : null;
  const stale = !gen || Date.now() - gen.getTime() > STALE_MS;
  // sources still starting after a reboot (collector sets "starting" for its first 3 minutes) aren't faults
  const failed = (snap.sources || []).filter((s) => !s.ok && !s.starting);
  const starting = (snap.sources || []).some((s) => !s.ok && s.starting);
  $("#updated").dataset.s = starting ? " · starting up" : "";
  $("#updated").textContent = gen ? `Updated ${ago(snap.generated)}${$("#updated").dataset.s}` : "";
  $("#updated").dataset.t = snap.generated || "";
  $("#updated").className = stale ? "stale" : "";
  const setup = failed.find((s) => s.setup);         // new lanpulse machine: Uptime Kuma needs its admin account first
  const rest = failed.filter((s) => !s.setup);
  $("#warning").hidden = !(stale || failed.length);
  if (stale) $("#warning").textContent = "This information is out of date. The lanpulse machine may be off or disconnected.";
  else if (setup) $("#warning").innerHTML = `<b>One step left:</b> open <a href="http://${esc(location.hostname)}:3001/" target="_blank" rel="noopener" data-popup>Uptime Kuma</a>
    and create its admin account. The device and service checks appear here by themselves within a few minutes.` +
    (rest.length ? ` Also couldn't read: ${esc(rest.map((f) => f.name).join(", "))}.` : "");
  else $("#warning").textContent = failed.length ? `Some data couldn't be read: ${failed.map((f) => f.name).join(", ")}` : "";
}

// ---------------------------------------------------------------- jump links (not the wall screen)
// A row of section links that stays in view: each group with its state and number of checks, the device
// list (only where it sits below the groups) and Details. The section being read is highlighted.

function renderJump() {
  const nav = $("#jump-nav");
  if (KIOSK) return;
  const link = (id, name, n, state, cls = "") =>
    `<button type="button" class="jump ${cls}" data-jump="${id}">${state ? `<i class="${state}"></i>` : ""}${esc(name)}<span>${n}</span></button>`;
  const html = [...document.querySelectorAll("#groups .group")].map((s) =>
    link(s.id, s.dataset.name, s.querySelectorAll(".tile").length, s.dataset.state)).join("")
    + ($("#side").hidden ? "" : link("side", "Devices", document.querySelectorAll("#side .sd-row").length, "", "jump-side"))
    + ($("#details").hidden ? "" : link("details", "Details", document.querySelectorAll("#details > details").length, ""));
  if (nav.dataset.html !== html) { nav.innerHTML = html; nav.dataset.html = html; }   // unchanged: keep keyboard focus
  nav.hidden = nav.children.length < 2;
  markJump();
}

let jumped = null;     // the section just jumped to: stays highlighted until the page is scrolled, even where
                       // it is too near the bottom of the page to reach the top
const jumpLine = () => $("#jump-nav").offsetHeight + 8;
function markJump() {
  const nav = $("#jump-nav");
  if (nav.hidden) return;
  const all = [...nav.children].filter((b) => b.offsetParent)
    .map((b) => ({ b, top: document.getElementById(b.dataset.jump)?.getBoundingClientRect().top ?? Infinity }));
  let at = 0;
  all.forEach((j, i) => { if (j.top <= jumpLine() + 12) at = i; });
  if (scrollY > 0 && scrollY + innerHeight >= document.documentElement.scrollHeight - 2) at = all.length - 1;
  if (jumped && Math.abs(scrollY - jumped.y) > 2) jumped = null;
  if (jumped) at = Math.max(0, all.findIndex((j) => j.b.dataset.jump === jumped.id));
  all.forEach((j) => {
    if (Math.abs(j.top - all[at].top) < 2) j.b.setAttribute("aria-current", "true");   // side by side: both
    else j.b.removeAttribute("aria-current");
  });
}

document.addEventListener("click", (e) => {
  const b = e.target.closest("#jump-nav [data-jump]"), sec = b && document.getElementById(b.dataset.jump);
  if (!sec) return;
  scrollTo({ top: scrollY + sec.getBoundingClientRect().top - jumpLine() });
  jumped = { id: sec.id, y: scrollY };
  markJump();
  const h = $("h2", sec);
  if (h) { h.tabIndex = -1; h.focus({ preventScroll: true }); }
});

if (!KIOSK) {
  let frame = 0;
  const queue = () => { frame ||= requestAnimationFrame(() => { frame = 0; markJump(); }); };
  addEventListener("scroll", queue, { passive: true });
  addEventListener("resize", queue);
}

// ---------------------------------------------------------------- detail panels (extras)
// Technical views for whoever looks after the network. Hidden in kiosk mode.
const openPanels = new Set(JSON.parse(localStorage.getItem("lanpulse-open") || "[]"));
const table = (heads, rows) => rows.length
  ? `<div class="scroll"><table><thead><tr>${heads.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${
      rows.map((r) => `<tr>${r.map((c) => `<td>${c ?? ""}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`
  : `<p class="help">Nothing to show.</p>`;
const yes = (b) => (b ? "✓" : "");

// ---------------------------------------------------------------- wall screen: fit to one screen
// The wall screen can't be scrolled by anyone, so everything must fit. Try progressively denser
// layouts and stop at the first that fits: full tiles → compact tiles → healthy groups collapsed
// to one line → mini tiles. If even that overflows, split the groups into pages and rotate.
const KIOSK_PAGE_MS = 15_000;
const kioskState = { page: 0, timer: null, pages: [] };

// Per-device traffic, where the router reports it. UniFi: live bits per second each way. ASUS: only how
// fast its running totals grew since the last poll, in unknown units, so it's shown as a share of the busiest.
const usageVal = (d) => (d.usage ? (d.usage.rate_bps ?? d.usage.rate ?? 0) : null);
const maxUsage = (list) => Math.max(0, ...list.map((d) => usageVal(d) || 0));
const fmtBps = (b) => (b >= 1e6 ? `${(b / 1e6).toFixed(b >= 1e7 ? 0 : 1)} Mbps` : b >= 1e3 ? `${Math.round(b / 1e3)} kbps` : `${Math.round(b)} bps`);
function usageHtml(u, top) {
  if (!u) return "";
  const v = u.rate_bps ?? u.rate ?? 0, w = top ? Math.max(2, Math.round((100 * v) / top)) : 0;
  const text = u.rate_bps != null ? (u.rate_bps < 1000 ? "idle" : `↓ ${fmtBps(u.down_bps)} · ↑ ${fmtBps(u.up_bps)}`)
    : v ? `${Math.round((100 * v) / (top || v))}% of the busiest` : "idle";
  return `<span class="ubar" title="${esc(u.basis || "")}"><i style="width:${v ? w : 0}%"></i></span> <span class="utext">${esc(text)}</span>`;
}

// Unnamed devices: the lanpulse machine's best guess (identify.py) in italics; the full MAC is on the row's
// second line so alike devices can be told apart. Hover shows the clues.
const clueText = (d) => [d.name && !d.named && d.hint ? `probably ${d.hint}` : "", d.vendor, d.mac, ...(d.clues || [])].filter(Boolean).join("\n");
// rename (on the lanpulse machine, not the wall screen): signed-in administrators; others are asked to sign in first
const canRename = () => !!SESSION && !KIOSK;
const renameBtn = (d) => (canRename() && d.mac
  ? ` <button type="button" class="rn-btn" data-rename="${esc(d.mac.toUpperCase())}" title="Rename this device" aria-label="Rename">✎</button>` : "");
// Three kinds of label, kept visibly apart:
//   Name you gave it (✎)   plain: confirmed by a person
//   “name it reports”       in quotes: what the device or router calls it, not checked (could be a joke)
//   Probably …              italics: the lanpulse machine's guess from the clues
const REPORTED_TIP = "The name this device (or the router) reports. Not confirmed: rename it to confirm what it is.";
function devLabel(d) {
  if (d.name && d.named) return esc(d.name);
  if (d.name) return `<span class="reported" title="${REPORTED_TIP}">“${esc(d.name)}”</span>`;
  if (d.hint) return `<span class="guess">Probably ${esc(d.hint)}</span>`;
  return esc(d.vendor && d.vendor !== "Private" ? d.vendor : "Unknown device");
}

// Header line: the lanpulse machine's own name and addresses (main connection first)
function renderBoxIps(box) {
  const el = $("#box-ips");
  const ips = (box && box.ips) || [];
  el.hidden = !ips.length;
  if (!ips.length) return;
  // middle of the header: a small label line, then the addresses large enough to read across a room
  const name = boxName(box);
  el.innerHTML = `<div class="bi-label">lanpulse machine ${name ? `<b>${name}</b> ` : ""}addresses</div><div class="bi-list">` + ips.map((x) =>
    `<span class="bi-ip${x.main ? " main" : ""}" title="${esc(x.dev)}${x.main ? " · main connection" : " · backup"}"><span class="mono">${esc(x.ip)}</span> ` +
    `<small>${esc(x.kind)}${ips.length > 1 && !x.main ? ", backup" : ""}</small></span>`).join("") + `</div>`;
}

// Devices column (right of the tiles): only devices online now, new ones first, then by address.
// Offline devices stay on the full devices page.
// sort order for the devices column: auto (new first, then busiest or by IP), name, ip, mac; remembered
let sideSort = (() => { try { return localStorage.getItem("lp-side-sort") || "auto"; } catch { return "auto"; } })();
let sideX = null;
let sideQ = "";                                                  // devices column search (not on the wall screen)
const sideHay = (d) => [d.name, d.hint, d.vendor, d.ip, d.mac, d.link?.node, placeOf(d)].filter(Boolean).join(" ").toLowerCase();
function filterSide() {
  const list = $("#side .sd-list");
  if (!list) return;
  const q = sideQ.trim().toLowerCase();
  let n = 0;
  for (const li of list.querySelectorAll(".sd-row")) { const ok = !q || li.dataset.q.includes(q); li.hidden = !ok; n += ok; }
  const none = $("#sd-none");
  if (none) none.hidden = !q || n > 0;
  const c = $("#sd-count");
  if (c) c.textContent = q ? `${n} match${n === 1 ? "" : "es"}` : "";
}
const sortTier = (d) => (d.name ? 0 : d.hint ? 1 : 2);          // named, then guessed, then unknown
const sortName = (d) => d.name || d.hint || d.vendor || "";
function renderSide(x) {
  sideX = x;
  const side = $("#side");
  // the panel is rebuilt every refresh: keep the search box focused, with the cursor where it was
  const qEl = $("#sd-q"), focused = qEl && document.activeElement === qEl, caret = focused ? qEl.selectionStart : 0;
  const all = (x.devices || x.clients) ? mergedDevices(x) : [];
  document.body.classList.toggle("has-side", all.length > 0);
  side.hidden = !all.length;
  if (!all.length) return false;
  const ip = (s) => (s || "").split(".").reduce((a, n) => a * 256 + (+n || 0), 0);
  const live = all.filter((d) => d.online);
  const byUsage = live.some((d) => d.usage);     // the router reports traffic (UniFi, ASUS): busiest first
  const mode = sideSort === "busy" && !byUsage ? "auto" : sideSort;
  const cmp = {
    name: (a, b) => sortTier(a) - sortTier(b) || sortName(a).localeCompare(sortName(b), undefined, { numeric: true, sensitivity: "base" }) || (ip(a.ip) - ip(b.ip)),
    ip: (a, b) => ip(a.ip) - ip(b.ip),
    mac: (a, b) => (a.mac || "").toUpperCase().localeCompare((b.mac || "").toUpperCase()),
    busy: (a, b) => (usageVal(b) ?? -1) - (usageVal(a) ?? -1) || (ip(a.ip) - ip(b.ip)),
    auto: (a, b) => ((b.new ? 1 : 0) - (a.new ? 1 : 0))
      || (byUsage ? (usageVal(b) ?? -1) - (usageVal(a) ?? -1) : 0) || (ip(a.ip) - ip(b.ip)),
  }[mode] || ((a, b) => ip(a.ip) - ip(b.ip));
  live.sort(cmp);
  const sorts = [["auto", byUsage ? "New · busiest" : "New first"], ["name", "Name"], ["ip", "IP"], ["mac", "MAC"]];
  const sortBar = `<div class="sd-sort" role="group" aria-label="Sort devices">Sort: ${sorts.map(([k, l]) =>
    `<button type="button" data-sort="${k}" aria-pressed="${mode === k}">${l}</button>`).join("")}</div>`;
  const top = maxUsage(live);
  const nw = live.filter((d) => d.new).length;
  const href = viewHref("devices"), hrefAll = href + "&show=all", tgt = KIOSK ? "" : ` target="_blank" rel="noopener"`;
  side.innerHTML = `<h2><a href="${href}"${tgt}>Devices</a><span class="help">${live.length} online now${nw ? ` · ${nw} new` : ""}${byUsage && mode === "auto" ? " · busiest first" : ""}</span></h2>${sortBar}
    ${KIOSK ? "" : `<div class="sd-search"><input id="sd-q" type="search" placeholder="Search name, IP, MAC, maker…" autocomplete="off" aria-label="Search devices" value="${esc(sideQ)}"><span id="sd-count" class="help"></span></div>`}
    <ul class="sd-list">${live.length ? "" : `<li class="help">No devices online right now</li>`}${KIOSK ? "" : `<li id="sd-none" class="help" hidden>No online device matches. <a href="${hrefAll}"${tgt}>Search all devices ↗</a></li>`}${live.map((d) => `<li class="sd-row${d.online ? "" : " off"}" data-q="${esc(sideHay(d))}" data-tip="${esc(clueText(d))}">
      <span class="sdot ${d.online ? "up" : ""}"></span>
      <span class="sd-name">${devLabel(d)}${renameBtn(d)}${placeBtn(d)}${d.new ? ` <span class="chip warn">new</span>` : ""}${d.this_box ? ` <span class="chip">the lanpulse machine</span>` : ""}</span>
      <span class="sd-ip">${esc(d.ip || "")}</span>${d.link || d.mac ? `<span class="sd-link"><span>${[d.link ? linkText(d.link) : "", placeTag(d)].filter(Boolean).join(" · ")}</span><span class="sd-mac mono">${esc((d.mac || "").toUpperCase())}</span></span>` : ""}${byUsage ? `<span class="sd-use">${usageHtml(d.usage, top)}</span>` : ""}</li>`).join("")}</ul>
    <a class="sd-more" href="${hrefAll}"${tgt}>All devices, including offline ↗</a>`;
  filterSide();
  if (focused) { const n = $("#sd-q"); n.focus(); n.setSelectionRange(caret, caret); }
  return true;
}

document.addEventListener("input", (e) => { if (e.target.id === "sd-q") { sideQ = e.target.value; filterSide(); } });
document.addEventListener("click", (e) => {
  const b = e.target.closest("#side [data-sort]");
  if (!b || !sideX) return;
  sideSort = b.dataset.sort;
  try { localStorage.setItem("lp-side-sort", sideSort); } catch {}
  renderSide(sideX);                       // the list is rebuilt, so the new order starts at the top
});

// wall screen: the devices column fills the height left on screen and shows as many rows as fit
function sizeSide() {
  const side = $("#side");
  if (!KIOSK || !side || side.hidden) return;
  const list = $(".sd-list", side), more = $(".sd-more", side), rows = [...list.children];
  rows.forEach((r) => (r.hidden = false));
  side.style.height = "0px";
  const top = side.getBoundingClientRect().top + scrollY;
  const footH = document.querySelector("footer")?.offsetHeight || 0;
  side.style.height = Math.max(180, innerHeight - top - footH - 16) + "px";
  // rows that don't fit scroll (the list has an always-visible scrollbar); the link says how many are below
  const lb = list.getBoundingClientRect().bottom;
  const below = rows.filter((r) => r.getBoundingClientRect().bottom > lb + 1).length;
  more.textContent = below ? `${below} more below: scroll the list, or see all ↗` : "All devices, including offline ↗";
}

function fitsScreen() {
  sizeSide();
  return document.documentElement.scrollHeight <= window.innerHeight + 2;
}

function fitKiosk() {
  const body = document.body, groupsEl = $("#groups");
  const secs = [...document.querySelectorAll("#groups > section.group:not(#k-merged)")];
  const levels = [
    { density: "", collapse: false },
    { density: "compact", collapse: false },
    { density: "mini", collapse: false },              // small tiles, but every group still shown
    { density: "mini", collapse: true },
    { density: "mini", collapse: true, merge: true },   // all healthy groups become one chip
  ];
  $("#k-merged")?.remove();
  const apply = (lv) => {
    body.classList.toggle("k-compact", lv.density === "compact");
    body.classList.toggle("k-mini", lv.density === "mini");
    $("#k-merged")?.remove();
    for (const s of secs) {
      const c = lv.collapse && s.dataset.healthy === "1";
      s.classList.toggle("collapsed", c);
      s.hidden = !!(lv.merge && c);
      const h = $("h2", s);
      if (c && !h.dataset.full) {
        h.dataset.full = h.innerHTML;
        // keep detail-page links (e.g. Devices, Wi-Fi signal) reachable when the group is a chip
        const links = [...s.querySelectorAll(".tile .more")].map((a) => `<a class="more" href="${a.getAttribute("href")}">${esc($(".name", a.closest(".tile"))?.textContent || "details")} ↗</a>`);
        h.innerHTML = esc(s.dataset.summary) + (links.length ? ` · ${links.join(" · ")}` : "");
      }
      if (!c && h.dataset.full) { h.innerHTML = h.dataset.full; delete h.dataset.full; }
    }
    if (lv.merge) {
      const healthy = secs.filter((s) => s.dataset.healthy === "1");
      if (healthy.length) {
        const total = healthy.reduce((a, s) => a + s.querySelectorAll(".tile").length, 0);
        const notes = healthy.reduce((a, s) => a + s.querySelectorAll(".tile.low").length, 0);
        const m = document.createElement("section");
        m.id = "k-merged";
        m.className = "group collapsed";
        m.innerHTML = `<h2>${secs.length > healthy.length ? "Everything else" : "Everything"}: all ${total} working in ${healthy.length} groups${notes ? ` · ${notes} ${notes === 1 ? "note" : "notes"}` : ""}</h2>`;
        groupsEl.append(m);
      }
    }
  };
  $("#k-pager")?.remove();
  clearInterval(kioskState.timer);
  for (const lv of levels) {
    apply(lv);
    if (fitsScreen()) return;
  }
  // Still too much: only groups with problems are left as full sections. Keep as many as fit,
  // most serious first (they are already ordered that way), and rotate the rest in pages.
  const rest = secs.filter((s) => !s.hidden);
  const pages = [];
  let cur = [];
  for (const s of rest) s.hidden = true;
  for (const s of rest) {
    s.hidden = false;
    if (!fitsScreen() && cur.length) {
      for (const x of cur) x.hidden = true;
      pages.push(cur);
      cur = [];
    }
    cur.push(s);
  }
  if (cur.length) pages.push(cur);
  if (kioskState.page >= pages.length) kioskState.page = 0;
  const show = () => {
    for (const s of rest) s.hidden = true;
    for (const s of pages[kioskState.page]) s.hidden = false;
    let p = $("#k-pager");
    if (!p) { p = document.createElement("div"); p.id = "k-pager"; document.body.append(p); }
    p.textContent = `Problems page ${kioskState.page + 1} of ${pages.length}`;
  };
  show();
  if (pages.length > 1) kioskState.timer = setInterval(() => { if (paused()) return; kioskState.page = (kioskState.page + 1) % pages.length; show(); }, KIOSK_PAGE_MS);
}

if (KIOSK) addEventListener("resize", () => requestAnimationFrame(fitKiosk));

// Details panels: inline at the bottom of the dashboard, and as their own page (?view=details), which is
// how the wall screen reaches them (it has no room for them).
function renderDetails(x, target) {
  const box = target || $("#details");
  if (KIOSK && !target) { box.hidden = true; return; }
  const panels = [];

  // Internet uplink (cellular / fixed-wireless gateways that publish link quality)
  if (x.uplink) {
    const u = x.uplink;
    const rows = (u.cells || []).map((c) => [c.tech, esc((c.bands || []).join(", ")), c.bars ?? "",
      c.rsrp ?? "", c.rsrq ?? "", c.sinr ?? "", c.quality === "weak" ? `<span class="weak">weak</span>` : esc(c.quality || "")]);
    const days = u.uptime_s != null ? `${(u.uptime_s / 86400).toFixed(1)} days` : "?";
    panels.push(["uplink", `Internet uplink (${esc(u.provider || u.kind)})`,
      `<ul class="facts"><li><b>Gateway:</b> ${esc(u.model || "?")}, firmware ${esc(u.firmware || "?")}, up ${days}</li></ul>
       ${table(["Tech", "Band", "Bars", "RSRP (dBm)", "RSRQ (dB)", "SINR (dB)", "Quality"], rows)}
       <p class="help">RSRP is signal strength (above −100 good, below −115 weak). SINR is signal over noise (above 10 good, below 0 weak).</p>`]);
  }

  // Exposure: what the internet can see
  if (x.exposure) {
    const e = x.exposure, u = e.upnp || {};
    const maps = (u.mappings || []).map((m) => [m.proto, m.external_port, esc(m.internal), esc(m.description)]);
    panels.push(["exposure", "Exposure to the internet",
      `<ul class="facts">
         <li><b>Public IP:</b> ${esc(e.public_ip || "unknown")}</li>
         <li><b>Router layout:</b> ${esc(e.nat || "unknown")}</li>
         <li><b>UPnP:</b> ${u.available === false ? "off or not answering" : u.available ? `on, router's internet side ${esc(u.wan_ip || "?")}` : esc(u.error || "unknown")}</li>
       </ul>
       ${u.available ? `<h4>Ports opened by devices (UPnP)</h4>${table(["Protocol", "Port", "Forwarded to", "Opened by"], maps)}` : ""}`]);
  }

  // Network equipment / topology from a router adapter
  if (x.topology && (x.topology.nodes || []).length) {
    const rows = x.topology.nodes.map((n) => [esc(n.name), esc(n.role), esc(n.ip), esc(n.model),
      n.online ? "online" : `<span class="weak">offline</span>`, n.backhaul ? linkText(n.backhaul) : n.role === "router" ? "(internet)" : "", n.clients ?? "", esc(n.firmware)]);
    const bands = Object.entries(x.client_bands || {}).map(([k, v]) => `<span class="chip">${esc(k)}: ${v}</span>`).join(" ");
    panels.push(["topology", `Network equipment (${esc(x.topology.vendor)})`,
      `${bands ? `<p>Clients by connection: ${bands}</p>` : ""}${table(["Name", "Role", "IP", "Model", "State", "Backhaul / uplink", "Clients", "Firmware"], rows)}`]);
  }

  // Clients with connection type (router) or devices (NetAlertX)
  if ((x.clients || []).length) {
    // the router also lists devices it remembers but that aren't connected now: keep them in their own list
    const bySig = (a, b) => (a.link?.rssi ?? 0) - (b.link?.rssi ?? 0);
    const now = x.clients.filter((c) => c.online).sort(bySig), gone = x.clients.filter((c) => !c.online).sort(bySig);
    const nowRows = now.map((c) => [`<span class="sdot up" title="connected now"></span>`, esc(c.name || ""), esc(c.ip || ""), esc(c.mac || ""), linkText(c.link)]);
    const goneRows = gone.map((c) => [`<span class="sdot" title="not connected now"></span>`, `<span class="help">${esc(c.name || "")}</span>`,
      `<span class="help">${esc(c.ip || "")}</span>`, `<span class="help">${esc(c.mac || "")}</span>`, `<span class="help">last seen on ${linkText(c.link)}</span>`]);
    panels.push(["clients", `Connected devices (${now.length} online now)`,
      `<h4><span class="sdot up"></span> Online now: ${now.length}</h4>
       <p class="help">Connected to the router at this moment, weakest signal first.</p>
       ${table(["", "Name", "IP", "MAC", "Connection"], nowRows)}
       ${gone.length ? `<h4><span class="sdot"></span> Not connected now: ${gone.length}</h4>
       <p class="help">The router remembers these from earlier, but they aren't on the network right now (switched off, asleep, away or unplugged).</p>
       ${table(["", "Name", "IP", "MAC", "Last connection"], goneRows)}` : ""}`]);
  } else if ((x.devices || []).length) {
    const rows = x.devices.map((d) => [d.online ? "●" : "", esc(d.name || ""), esc(d.vendor || ""), esc(d.ip || ""), esc(d.mac),
      d.new ? `<span class="chip warn">new</span>` : "", d.random_mac ? "private MAC" : "", esc(ago(d.last_seen ? d.last_seen : ""))]);
    panels.push(["devices", `Devices seen on the network (${x.devices.filter((d) => d.online).length} online)`,
      `<p class="help">From NetAlertX. Connect a router adapter to see wired / 2.4 / 5 GHz and which access point each device uses.</p>
       ${table(["", "Name", "Maker", "IP", "MAC", "", "", "Last seen"], rows)}`]);
  }

  // Wi-Fi airspace survey
  if (x.airspace) {
    const a = x.airspace;
    const dbm = (v) => (v != null ? `<span class="${v < WEAK_RSSI ? "weak" : ""}">${Math.round(v)} dBm</span>` : "");
    const sec = (s) => (/Open|old/.test(s || "") ? `<span class="weak">${esc(s)}</span>` : esc(s || ""));
    const ssidRows = (a.ssids || []).map((s) => [s.own ? "★" : "", esc(s.ssid), s.access_points,
      s.bands.map((b) => `${b} GHz`).join(", "), esc(s.channels.join("  ")), dbm(s.strongest_dbm), s.security.map(sec).join(", ")]);
    const lvl = { clear: "clear", light: "light", moderate: `<span class="chip warn">moderate</span>`, heavy: `<span class="weak">heavy</span>` };
    const chanRows = (a.channels || []).map((c) => [`${c.band} GHz`, c.channel, c.yours ? "★" : "", c.networks,
      c.band === "2.4" ? c.overlapping : "–", dbm(c.strongest_dbm), c.utilisation_pct != null ? `${c.utilisation_pct}%` : "", lvl[c.congestion] || c.congestion]);
    const apRows = (a.networks || []).map((n) => [n.own ? "★" : "", esc(n.ssid || (n.own_hidden ? "(hidden, yours)" : "(hidden)")) + (n.own_extra && n.ssid ? " (guest/extra, yours)" : ""), esc(n.bssid),
      `${n.band} GHz`, n.channel, n.width_mhz ? `${n.width_mhz} MHz` : "", dbm(n.signal_dbm),
      n.utilisation_pct != null ? `${n.utilisation_pct}%` : "", n.stations ?? "", sec(n.security)]);
    const can6 = (a.adapter_bands || []).includes("6");
    const msgs = [...(a.problems || []).map((p) => `<li class="weak">${esc(p)}</li>`), ...(a.notes || []).map((p) => `<li>${esc(p)}</li>`)].join("");
    panels.push(["airspace", `Wi-Fi airspace (${(a.ssids || []).length} network names, ${(a.networks || []).length} access points heard)`,
      `<p><a class="button ghost" href="${viewHref("airspace")}">Open the Wi-Fi airspace page: channel chart, search, CSV</a></p>
       <p class="help">Heard by the lanpulse machine's Wi-Fi adapter (${esc(a.interface)}, ${esc((a.adapter_bands || []).join(" / "))} GHz${can6 ? "" : "; it can't hear 6 GHz"}).
         ★ = your network${a.own_ssids?.length ? ` (${esc(a.own_ssids.join(", "))})` : ""}.${a.hidden_count ? ` ${a.hidden_count} hidden network(s) not listed by name.` : ""}</p>
       ${msgs ? `<ul class="facts">${msgs}</ul>` : ""}
       <h4>Network names</h4>${table(["", "Name", "Access points", "Bands", "Channels", "Strongest", "Security"], ssidRows)}
       <h4>Channel congestion</h4>
       <p class="help">2.4 GHz channels overlap their neighbours up to 4 channels away; only 1, 6 and 11 don't overlap each other. Airtime % is reported by some access points; otherwise congestion is estimated from the networks heard.</p>
       ${table(["Band", "Channel", "Yours", "Networks", "Overlapping", "Strongest", "Airtime used", "Congestion"], chanRows)}
       <h4>Every access point</h4>${table(["", "Network", "Access point", "Band", "Ch", "Width", "Signal", "Airtime", "Clients", "Security"], apRows)}`]);
  }

  // Internet speed history (Speedtest Tracker)
  if (x.speed && (x.speed.history || []).length) {
    const h = x.speed.history.filter((r) => r.ok && r.down_mbps);
    const max = Math.max(1, ...h.map((r) => r.down_mbps), x.speed.median_down_mbps || 0);
    const w = 600, ht = 120, bw = h.length ? w / h.length : w;
    const bars = h.map((r, i) => {
      const y = ht - (r.down_mbps / max) * (ht - 4);
      return `<rect x="${(i * bw + 1).toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(1, bw - 2).toFixed(1)}" height="${(ht - y).toFixed(1)}" rx="2"><title>${esc(r.at)}: ${r.down_mbps} down / ${r.up_mbps ?? "?"} up Mbps, ${Math.round(r.ping_ms ?? 0)} ms</title></rect>`;
    }).join("");
    const med = x.speed.median_down_mbps;
    const line = med ? `<line x1="0" x2="${w}" y1="${(ht - (med / max) * (ht - 4)).toFixed(1)}" y2="${(ht - (med / max) * (ht - 4)).toFixed(1)}" class="median"/>` : "";
    const rows = [...x.speed.history].reverse().slice(0, 10).map((r) => [esc(ago(r.at)), r.ok ? r.down_mbps : `<span class="weak">failed</span>`,
      r.up_mbps ?? "", r.ping_ms != null ? Math.round(r.ping_ms) : "", r.jitter_ms != null ? Math.round(r.jitter_ms) : "", esc(r.server || "")]);
    panels.push(["speed", "Internet speed (last 14 days)",
      `<svg class="speedchart" viewBox="0 0 ${w} ${ht}" preserveAspectRatio="none" role="img" aria-label="Download speed history">${bars}${line}</svg>
       <p class="help">Download speed per test${med ? `; the line is this site's normal (${Math.round(med)} Mbps)` : ""}. Hover a bar for details.</p>
       ${table(["When", "Down (Mbps)", "Up (Mbps)", "Ping (ms)", "Jitter (ms)", "Server"], rows)}`]);
  }

  const nc = x.netcheck;
  box.hidden = !panels.length && !target;
  if (!panels.length && target) { box.innerHTML = `<p class="help">No details yet: they appear once the network checks and router have reported.</p>`; return; }
  box.innerHTML = panels.length ? `${target ? "" : "<h2>Details</h2>"}${nc?.note ? `<p class="warning">${esc(nc.note)}</p>` : ""}` +
    panels.map(([id, title, html]) => `<details data-id="${id}" ${openPanels.has(id) ? "open" : ""}><summary>${title}</summary><div class="panel">${html}</div></details>`).join("") +
    (nc ? `<p class="help">Network checks run every 10 minutes from ${esc(nc.interface || "?")} (${esc(nc.interface_kind || "")}), last ${esc(ago(nc.generated))}.</p>` : "") : "";
  box.querySelectorAll("details").forEach((d) => d.addEventListener("toggle", () => {
    d.open ? openPanels.add(d.dataset.id) : openPanels.delete(d.dataset.id);
    localStorage.setItem("lanpulse-open", JSON.stringify([...openPanels]));
  }));
}

function renderError(err) {
  $("#banner").className = "banner pending";
  $("#banner-title").textContent = "Can't load status";
  $("#banner-sub").textContent = String(err.message || err);
  $("#warning").hidden = false;
  $("#warning").textContent = `Data source: ${PROVIDERS[settings.source].label}. ${KIOSK ? "" : SESSION ? "Change it under Data source in the admin view." : "Open settings (⚙) to change it."}`;
}

async function refresh() {
  if (paused()) return;
  try { render(await PROVIDERS[settings.source].load(settings)); }
  catch (e) { renderError(e); }
}

// ---------------------------------------------------------------- settings dialog
function openSettings() {
  const dlg = $("#settings");
  const sel = $("#source", dlg);
  sel.innerHTML = Object.entries(PROVIDERS).map(([k, p]) => `<option value="${k}">${esc(p.label)}</option>`).join("");
  sel.value = settings.source;
  const draw = () => {
    const p = PROVIDERS[sel.value];
    $("#source-help", dlg).textContent = p.help;
    $("#fields", dlg).innerHTML = p.fields.map((f) =>
      `<label>${esc(f.label)}<input name="${f.key}" type="${f.secret ? "password" : "text"}" placeholder="${esc(f.placeholder || "")}" value="${esc(settings[f.key] || "")}"></label>`).join("");
  };
  sel.onchange = draw; draw();
  dlg.showModal();
}
$("#settings form").addEventListener("submit", (e) => {
  if (e.submitter?.value !== "save") return;
  const fd = new FormData(e.target);
  settings = { source: fd.get("source") };
  for (const f of PROVIDERS[settings.source].fields) settings[f.key] = fd.get(f.key) || "";
  saveSettings(); refresh();
  const now = $("#ap-source-now");
  if (now) now.textContent = PROVIDERS[settings.source].label;
});

if (KIOSK) document.body.classList.add("kiosk");
if (VIEW) document.body.classList.add("detail");   // detail pages: the dashboard's blue on their header and links
$("#open-settings").addEventListener("click", openSettings);

// Sleep: blank the screen until a key is pressed. On the lanpulse machine's own screen (the wall screen opens
// localhost) the lanpulse machine also switches the display off; anywhere else only this browser goes black.
const ON_BOX = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
const SLEEP = { el: null, at: 0 };
// The wall screen reloads itself after every deploy (and Firefox may restart). The backlight stays off across
// that, so the asleep state is remembered in this browser and the cover comes back; otherwise nothing on the
// fresh page would turn the screen back on when a key is pressed.
const SLEEP_KEY = "lp-asleep";
function sleepScreen(restored) {
  if (SLEEP.el) return;
  const el = SLEEP.el = document.createElement("div");
  el.id = "sleep-cover";
  el.innerHTML = `<p>Screen asleep. Press any key to wake it.</p>`;
  document.body.append(el);
  SLEEP.at = Date.now();
  if (ON_BOX) try { localStorage.setItem(SLEEP_KEY, "1"); } catch { /* private mode */ }
  // wait a moment so the click that pressed Sleep doesn't wake the screen straight away
  if (ON_BOX && !restored) setTimeout(() => { if (SLEEP.el) api("api/display", { method: "POST", body: JSON.stringify({ on: false }) }).catch(() => {}); }, 1200);
}
function wakeScreen() {
  if (!SLEEP.el || Date.now() - SLEEP.at < 1500) return;
  SLEEP.el.remove(); SLEEP.el = null;
  try { localStorage.removeItem(SLEEP_KEY); } catch { /* private mode */ }
  if (ON_BOX) api("api/display", { method: "POST", body: JSON.stringify({ on: true }) }).catch(() => {});
  refresh();
}
if (ON_BOX) { try { if (localStorage.getItem(SLEEP_KEY)) sleepScreen(true); } catch { /* private mode */ } }
addEventListener("keydown", (e) => { if (SLEEP.el) { e.preventDefault(); e.stopPropagation(); wakeScreen(); } }, true);
for (const ev of ["mousedown", "touchstart"]) addEventListener(ev, (e) => { if (SLEEP.el) { e.preventDefault(); wakeScreen(); } }, { capture: true, passive: false });
addEventListener("mousemove", (e) => { if (SLEEP.el && (Math.abs(e.movementX) + Math.abs(e.movementY)) > 3) wakeScreen(); }, { passive: true });
{
  const b = $("#sleep-btn");
  b.hidden = !!VIEW;                                   // main page only
  b.addEventListener("click", sleepScreen);
}

// Light / Dark switch: remembered in this browser (the wall screen keeps its own choice)
for (const r of document.querySelectorAll("#theme-switch input")) {
  r.checked = r.value === document.documentElement.dataset.theme;
  r.addEventListener("change", () => {
    document.documentElement.dataset.theme = r.value;
    try { localStorage.setItem("lp-theme", r.value); } catch { /* private mode */ }
    if (KIOSK) requestAnimationFrame(fitKiosk);
  });
}
// Text size switch: also remembered in this browser
for (const r of document.querySelectorAll("#size-switch input")) {
  r.checked = r.value === document.documentElement.dataset.size;
  r.addEventListener("change", () => {
    document.documentElement.dataset.size = r.value;
    try { localStorage.setItem("lp-size", r.value); } catch { /* private mode */ }
    if (KIOSK) requestAnimationFrame(fitKiosk);
  });
}
// High contrast on/off: remembered in this browser
const contrastBtn = $("#contrast-btn");
const showContrast = () => contrastBtn.setAttribute("aria-pressed", String(document.documentElement.dataset.contrast === "high"));
showContrast();
contrastBtn.addEventListener("click", () => {
  const on = document.documentElement.dataset.contrast !== "high";
  if (on) document.documentElement.dataset.contrast = "high"; else delete document.documentElement.dataset.contrast;
  try { localStorage.setItem("lp-contrast", on ? "high" : "normal"); } catch { /* private mode */ }
  showContrast();
});

// Pause button (wall screen only)
const pauseBtn = $("#pause-btn");
function showPause() {
  const on = paused();
  pauseBtn.classList.toggle("on", on);
  document.body.classList.toggle("paused", on);
  pauseBtn.setAttribute("aria-pressed", String(on));
  pauseBtn.textContent = on ? `▶ Resume (paused, ${Math.max(1, Math.ceil((PAUSE.until - Date.now()) / 60_000))} min left)` : "⏸ Pause";
}
function setPaused(on) {
  clearInterval(PAUSE.timer);
  PAUSE.until = on ? Date.now() + PAUSE_MS : 0;
  if (on) PAUSE.timer = setInterval(() => { if (paused()) showPause(); else setPaused(false); }, 15_000);
  else refresh();                          // catch up straight away
  showPause();
}
if (KIOSK && !VIEW) {
  pauseBtn.hidden = false;
  pauseBtn.addEventListener("click", () => setPaused(!paused()));
}

refresh();
setInterval(refresh, REFRESH_MS);
setInterval(() => { const u = $("#updated"); if (u.dataset.t) u.textContent = `Updated ${ago(u.dataset.t)}${u.dataset.s || ""}`; }, 15_000);
if ("serviceWorker" in navigator && !KIOSK) navigator.serviceWorker.register("sw.js").catch(() => {});

// ---------------------------------------------------------------- router setup (lanpulse machine only)
// The lanpulse machine serves a small settings API at /api. On GitHub Pages or any other host there is none,
// so this section simply stays hidden.
let BOX = null;
let SESSION = null;                  // {admin_set, signed_in} when this page is served by a lanpulse machine
const FROM_KIOSK = params.get("from") === "kiosk";

async function api(path, opts = {}) {
  const r = await fetch(path, { cache: "no-store", credentials: "same-origin", ...opts,
    headers: opts.body ? { "Content-Type": "application/json" } : undefined });
  if (!(r.headers.get("content-type") || "").includes("json")) throw new Error("no settings API here");
  return [r, await r.json()];
}

async function loadBoxSettings() {
  try {
    const [, s] = await api("api/session");
    SESSION = s;
  } catch { SESSION = null; }               // GitHub Pages or another host: no admin features
  // wall screen: only a quiet sign-in link
  $("#open-settings").hidden = !!SESSION;     // on a lanpulse machine, the data source lives in the admin view
  const al = $("#admin-link");
  al.hidden = !(KIOSK && SESSION);
  if (SESSION) {
    al.classList.toggle("on", !!SESSION.signed_in);
    al.textContent = SESSION.signed_in ? "Admin ✓" : "Admin";
    al.title = SESSION.signed_in ? "Signed in as administrator: open the admin view" : "Administrator sign-in";
  }
  if (KIOSK || !SESSION) { $("#setup").hidden = true; $("#admin-bar").hidden = true; return; }
  renderAdminBar();
  if (SESSION.signed_in) {
    try {
      const [r, j] = await api("api/settings");
      if (r.ok) {
        BOX = j; renderSetup();
        const need = BOX.router && BOX.router.type !== "none" && !BOX.router.ok;
        // ask once: ?router=1 (from the wall screen) is used up straight away, so the prompt
        // doesn't come back when the page reloads its settings after connecting
        const asked = params.has("router");
        if (asked) {
          params.delete("router");
          history.replaceState(null, "", `${location.pathname}${params.toString() ? `?${params}` : ""}${location.hash}`);
        }
        if ((asked && need) || (need && params.has("admin") && !sessionStorage.getItem("lp-router-asked"))) {
          sessionStorage.setItem("lp-router-asked", "1");
          if (!$("#router-dialog").open) openRouterDialog();
        }
      }
    } catch { /* ignore */ }
    if (params.has("admin")) renderAdminPanel();
  } else {
    $("#admin-panel").hidden = true;
    document.body.classList.remove("admin-view");
    BOX = null;
    $("#setup").hidden = true;
    if (params.has("admin") && !$("#signin-dialog").open && !loadBoxSettings.asked) {
      loadBoxSettings.asked = true;
      openSignIn();
    }
  }
}

function renderAdminBar() {
  const bar = $("#admin-bar");
  const back = FROM_KIOSK ? `<a class="button ghost" href="./?kiosk">Back to wall screen</a>` : "";
  // one "Admin" button everywhere: outlined when signed out (opens sign-in), solid teal with a tick when signed in (opens the admin view)
  bar.innerHTML = SESSION.signed_in
    ? `<a class="button admin-btn on" href="./?admin" title="Signed in as administrator: open the admin view">Admin ✓</a> <button id="signout" class="ghost">Sign out</button> ${back}`
    : `<button id="signin" class="ghost admin-btn" title="Administrator sign-in">Admin</button> ${back}`;
  bar.hidden = false;
  $("#signout")?.addEventListener("click", async () => {
    await api("api/logout", { method: "POST", body: "{}" });
    if (FROM_KIOSK) location.href = "./?kiosk"; else loadBoxSettings();
  });
  $("#signin")?.addEventListener("click", () => openSignIn());
}

var AFTER_SIGNIN = null;              // what to do once signed in (instead of opening the admin view)
function openSignIn(why) {
  if (typeof why !== "string") why = "";
  if (!why) AFTER_SIGNIN = null;
  const first = !SESSION.admin_set;
  $("#si-title").textContent = first ? "Create the administrator password" : "Administrator sign-in";
  $("#si-help").textContent = first
    ? "No administrator password has been set on the lanpulse machine yet. Choose one (at least 8 characters). It is needed to change settings such as the router connection. Only a scrambled (hashed) copy is stored on the lanpulse machine."
    : "Sign in to change settings such as the router connection.";
  if (why) $("#si-help").textContent = first ? `${why} ${$("#si-help").textContent}` : why;
  $("#si-confirm-wrap").hidden = !first;
  $("#si-go").textContent = first ? "Create and sign in" : "Sign in";
  $("#si-pass").value = $("#si-confirm").value = "";
  $("#si-pass").autocomplete = first ? "new-password" : "current-password";
  $("#si-result").hidden = true;
  $("#signin-dialog").showModal();
  $("#si-pass").focus();
}

$("#signin-form").addEventListener("submit", async (e) => {
  if (e.submitter && e.submitter.value === "cancel") return;
  e.preventDefault();
  const first = !SESSION.admin_set, pw = $("#si-pass").value, out = $("#si-result");
  const say = (m) => { out.hidden = false; out.className = "result bad"; out.textContent = m; };
  if (first && pw !== $("#si-confirm").value) return say("The two passwords don't match.");
  if (first && pw.length < 8) return say("Use at least 8 characters.");
  try {
    const [r, j] = await api(first ? "api/admin/setup" : "api/login", { method: "POST", body: JSON.stringify({ password: pw }) });
    if (!r.ok) return say(j.error || `Failed (HTTP ${r.status})`);
    $("#signin-dialog").close();
    if (AFTER_SIGNIN) { const next = AFTER_SIGNIN; AFTER_SIGNIN = null; await loadBoxSettings(); next(); return; }
    if (!params.has("admin")) { location.href = `./?admin${FROM_KIOSK ? "&from=kiosk" : ""}`; return; }
    await loadBoxSettings();
  } catch (err) { say(`Couldn't reach the lanpulse machine: ${err.message}`); }
});

// ---------------------------------------------------------------- admin view (?admin, signed in)
var LAST_SNAP = null;

function adminHealth() {
  const src = (LAST_SNAP?.sources || []).map((s) => `<li>${s.ok ? "✓" : `<span class="weak">✗</span>`} ${esc(s.name)}${s.error ? `: <span class="weak">${esc(s.error)}</span>` : ""}</li>`).join("");
  const nc = LAST_SNAP?.extras?.netcheck;
  return `<ul class="facts">${src || "<li>Loading…</li>"}</ul>` +
    (nc ? `<p class="help">Network checks last ran ${esc(ago(nc.generated))} from ${esc(nc.interface || "?")} (${esc(nc.interface_kind || "")}), gateway ${esc(nc.gateway || "?")}.</p>` : "");
}

// Phone alerts come from Uptime Kuma through ntfy. The topic is shown only here (signed in):
// on a public ntfy server, anyone who knows the topic can read the alerts.
const NTFY_APPS = [
  ["Android (Google Play)", "https://play.google.com/store/apps/details?id=io.heckel.ntfy"],
  ["Android (F-Droid)", "https://f-droid.org/packages/io.heckel.ntfy/"],
  ["iPhone / iPad (App Store)", "https://apps.apple.com/app/ntfy/id1625396347"],
];
function alertsCard() {
  const t = (BOX?.alerts || []).filter((a) => a.active);
  const apps = `<div class="applinks">${NTFY_APPS.map(([n, u]) => `<a class="button ghost" href="${u}" target="_blank" rel="noopener">${n}</a>`).join("")}</div>`;
  if (!t.length) return `<p>Alerts are sent to phones with the free <b>ntfy</b> app.</p>${apps}
    <p class="help">No phone-alert topic is set up yet. On the lanpulse machine run <code>sudo /opt/monitor/scripts/kuma-ntfy.sh</code>, or add an ntfy notification in Uptime Kuma.</p>`;
  return `<p>Get a notification when something stops responding: install the free <b>ntfy</b> app, then subscribe to this topic.</p>
    ${apps}
    ${t.map((a) => `<div class="topic">
      <div><span class="help">Topic</span><code class="sel">${esc(a.topic)}</code><button class="ghost small" data-copy="${esc(a.topic)}">Copy</button></div>
      <div><span class="help">Server</span><code class="sel">${esc(a.server)}</code>${a.server === "https://ntfy.sh" ? ` <span class="help">(the app's default)</span>` : ` <span class="help">(in the app: “Use another server”)</span>`}</div>
      <a href="${esc(a.server)}/${encodeURIComponent(a.topic)}" target="_blank" rel="noopener">Open this topic in a web browser ↗</a>
    </div>`).join("")}
    <p class="help">In the app: tap <b>+</b>, enter the topic, tap Subscribe. Keep the topic private: anyone who has it can read these alerts.</p>
    <button id="ap-ntfy-test" class="ghost">Send a test alert</button> <span id="ap-ntfy-result" class="result" hidden></span>`;
}
function wireAlertsCard() {
  const box = $("#ap-alerts");
  if (!box) return;
  box.onclick = async (e) => {
    const c = e.target.closest("[data-copy]");
    if (c) {
      try { await navigator.clipboard.writeText(c.dataset.copy); c.textContent = "Copied"; }
      catch { const sel = c.previousElementSibling; getSelection().selectAllChildren(sel); c.textContent = "Selected: press Ctrl+C"; }
      setTimeout(() => (c.textContent = "Copy"), 2500);
      return;
    }
    if (e.target.id === "ap-ntfy-test") {
      const out = $("#ap-ntfy-result");
      const say = (m, ok) => { out.hidden = false; out.className = `result ${ok ? "good" : "bad"}`; out.textContent = m; };
      try {
        const [r, j] = await api("api/alerts/test", { method: "POST", body: "{}" });
        say(r.ok ? "Sent: check your phone." : j.error || `Failed (HTTP ${r.status})`, r.ok);
      } catch (err) { say(`Couldn't reach the lanpulse machine: ${err.message}`); }
    }
  };
}

const REPO_URL = "https://github.com/Giles-de-Streel/lanpulse";

function renderAdminPanel() {
  const p = $("#admin-panel");
  document.body.classList.add("admin-view");
  if (p.dataset.done) {   // keep forms intact; refresh only the live parts
    $("#ap-health").innerHTML = adminHealth();
    const nid = LAST_SNAP?.extras?.network?.id;
    if (nid && NET && NET.network && NET.network.id !== nid) loadNetwork();   // the lanpulse machine moved
    const a = $("#ap-alerts"), n = String((BOX?.alerts || []).length);
    if (a && a.dataset.n !== n) { a.innerHTML = alertsCard(); a.dataset.n = n; }
    return;
  }
  p.dataset.done = "1";
  const host = location.hostname;
  const tool = (port, name, what) => `<a class="toolcard" href="http://${host}:${port}/" target="_blank" rel="noopener" data-popup="lp-${port}"><b>${name}</b><span>${what}</span></a>`;
  p.innerHTML = `
    <div class="admin-head">
      <h2>Administration</h2>
      <div class="admin-actions">
        ${FROM_KIOSK ? `<a class="button" href="./?kiosk">Back to wall screen</a>` : `<a class="button ghost" href="./">Leave admin view</a>`}
        <button id="ap-signout" class="ghost">Sign out</button>
      </div>
    </div>
    ${FROM_KIOSK ? `<p class="help">Returns to the wall screen by itself after 10 minutes without use.</p>` : ""}
    <div class="admin-grid">
      <div class="admin-card net-card" id="ap-net"><h3>This network</h3><div id="ap-net-body"><p class="help">Loading…</p></div></div>
      <div class="admin-card"><h3>Router connection</h3><div id="ap-router"></div></div>
      <div class="admin-card"><h3>Tools</h3>
        <div class="tools">
          ${tool(3001, "Uptime Kuma", "Add or change monitored devices, alerts and notifications")}
          ${tool(20211, "NetAlertX", "Every device on the network, names, new-device alerts")}
          ${tool(8765, "Speedtest Tracker", "Internet speed history and test schedule")}
          <a class="toolcard" href="./?view=tools${FROM_KIOSK ? "&from=kiosk" : ""}"${FROM_KIOSK ? "" : ` target="_blank" rel="noopener"`}><b>Network tools</b><span>Ping, traceroute, DNS lookups (nslookup, dig), ARP table, port check, Wake-on-LAN, run from the lanpulse machine</span></a>
          <a class="toolcard" href="./?view=walk${FROM_KIOSK ? "&from=kiosk" : ""}"${FROM_KIOSK ? "" : ` target="_blank" rel="noopener"`}><b>Wi-Fi walk test</b><span>Carry a phone or laptop around and test speed and signal at each spot</span></a>
          <a id="ap-repo" class="toolcard" href="${REPO_URL}" target="_blank" rel="noopener" data-popup="lanpulse-repo"><b>lanpulse on GitHub</b><span>Source code, setup guide and updates.</span></a>
        </div>
      </div>
      <div class="admin-card"><h3>Alerts</h3>
        <p>Choose what sends a phone alert: every watched device, the lanpulse machine's network checks and new devices, each with an on/off switch. You can also start watching other devices from there.</p>
        <a class="button" href="./?view=alerts&back=admin${FROM_KIOSK ? "&from=kiosk" : ""}">Choose what sends alerts</a>
      </div>
      <div class="admin-card"><h3>Phone alerts</h3><div id="ap-alerts">${alertsCard()}</div></div>
      <div class="admin-card"><h3>lanpulse machine health</h3><div id="ap-health">${adminHealth()}</div></div>
      <div class="admin-card"><h3>Data source</h3>
        <p>Where this browser reads the status from: <b id="ap-source-now">${esc(PROVIDERS[settings.source]?.label || settings.source)}</b>. On the lanpulse machine this is normally <i>${esc(PROVIDERS.local?.label || "Local lanpulse machine")}</i>. The choice is saved in this browser only.</p>
        <button type="button" id="ap-source" class="ghost">Change data source</button>
      </div>
      <div class="admin-card"><h3>Administrator password</h3>
        <form id="ap-pw" autocomplete="off">
          <label>Current password <input id="ap-cur" type="password" autocomplete="current-password"></label>
          <label>New password <input id="ap-new" type="password" autocomplete="new-password"></label>
          <label>New password again <input id="ap-new2" type="password" autocomplete="new-password"></label>
          <p id="ap-pw-result" class="result" hidden></p>
          <button type="submit">Change password</button>
        </form>
      </div>
      <div class="admin-card"><h3>Encrypted connection (HTTPS)</h3><div id="ap-https"><p class="help">Loading…</p></div></div>
      <div class="admin-card"><h3>Operating system updates</h3><div id="ap-os"><p class="help">Loading…</p></div></div>
    </div>
    <h2 class="live-head">Live status</h2>`;
  p.hidden = false;
  // router card: reuse the setup card, placed inside the admin view
  const setup = $("#setup");
  $("#ap-router").append(setup);
  setup.hidden = !BOX;
  wireAlertsCard();
  loadNetwork();
  loadHttps();
  loadOsUpdate();
  $("#ap-source").onclick = openSettings;

  $("#ap-signout").onclick = async () => {
    try { await api("api/logout", { method: "POST", body: "{}" }); } catch {}
    location.href = FROM_KIOSK ? "./?kiosk" : "./";
  };
  $("#ap-pw").onsubmit = async (e) => {
    e.preventDefault();
    const out = $("#ap-pw-result");
    const say = (m, ok) => { out.hidden = false; out.className = `result ${ok ? "good" : "bad"}`; out.textContent = m; };
    if ($("#ap-new").value !== $("#ap-new2").value) return say("The new passwords don't match.");
    if ($("#ap-new").value.length < 8) return say("Use at least 8 characters.");
    try {
      const [r, j] = await api("api/admin/password", { method: "POST", body: JSON.stringify({ current: $("#ap-cur").value, password: $("#ap-new").value }) });
      if (!r.ok) return say(j.error || `Failed (HTTP ${r.status})`);
      $("#ap-pw").reset();
      say("Password changed.", true);
    } catch (err) { say(`Couldn't reach the lanpulse machine: ${err.message}`); }
  };
}

// ---- HTTPS on/off (admin view). The lanpulse machine switches its web server between plain HTTP and
// HTTPS with its own certificate authority (box/caddy/http.caddy and https.caddy, docs/https.md).
async function loadHttps(msg) {
  const box = $("#ap-https");
  if (!box) return;
  let st;
  try { const [r, j] = await api("api/https"); st = r.ok ? j : { error: j.error || `HTTP ${r.status}` }; }
  catch (err) { st = { error: err.message }; }
  const guide = `<a href="${REPO_URL}/blob/main/docs/https.md" target="_blank" rel="noopener">how it works</a>`;
  if (st.error && st.active == null) {
    box.innerHTML = `<p class="result bad">${esc(st.error)}</p>`;
    return;
  }
  const on = !!st.active;
  box.innerHTML = on
    ? `<p><b>On.</b> The dashboard uses <b>https://</b>, so passwords and settings typed into it are encrypted. Browsers on the local network that open an http:// address are sent there.</p>
       <p class="help">Each device's browser warns once ("not private") until it trusts the lanpulse certificate: <a href="lanpulse-ca.crt">download it</a> and install it as a trusted authority (${guide}). Turning HTTPS off signs you out here.</p>
       <p id="ap-https-result" class="result" hidden></p>
       <button type="button" id="ap-https-btn" class="ghost">Turn off HTTPS</button>`
    : `<p><b>Off.</b> The dashboard uses plain <b>http://</b>, so passwords typed into it (this sign-in, router logins, Wi-Fi) cross the network unencrypted.</p>
       <p class="help">Turning it on serves the dashboard on https:// with the lanpulse machine's own certificate. It needs no domain name or internet and works on any network. Each device's browser warns once until it trusts the certificate (${guide}).</p>
       <p id="ap-https-result" class="result" hidden></p>
       <button type="button" id="ap-https-btn">Turn on HTTPS</button>`;
  const out = $("#ap-https-result");
  const say = (m, ok) => { out.hidden = false; out.className = `result ${ok ? "good" : "bad"}`; out.textContent = m; };
  if (msg) say(msg, true);
  $("#ap-https-btn").onclick = async (e) => {
    e.target.disabled = true;
    say(on ? "Turning HTTPS off…" : "Turning HTTPS on…", true);
    try {
      const [r, j] = await api("api/https", { method: "POST", body: JSON.stringify({ enabled: !on }) });
      if (!r.ok) { e.target.disabled = false; return say(j.error || `Failed (HTTP ${r.status})`); }
      if (ON_BOX) return loadHttps(on ? "HTTPS is off." : "HTTPS is on. This screen stays on http://localhost, which never leaves the lanpulse machine.");
      // move this page to the new address: https://<name>/ or http://<name>/, same view
      const target = `${on ? "http:" : "https:"}//${location.hostname}${location.pathname}${location.search}`;
      say(on ? "HTTPS is off. Opening the http:// address…" : "HTTPS is on. Opening the https:// address: your browser may warn once, choose Advanced and continue.", true);
      setTimeout(() => { location.href = target; }, 1500);
    } catch (err) { e.target.disabled = false; say(`Couldn't reach the lanpulse machine: ${err.message}`); }
  };
}

// ---- Operating system updates (admin view). The lanpulse machine runs box/scripts/os-update.sh as its own
// systemd unit (Linux Mint: mintupdate-cli), so it carries on if an update restarts Docker and with it this
// API for a minute; the card keeps asking until the API answers again.
let osTimer = null;
async function loadOsUpdate(msg, bad) {
  const box = $("#ap-os");
  clearTimeout(osTimer);
  if (!box) return;
  let st, lost = false;
  try { const [r, j] = await api("api/os-update"); st = j; if (!r.ok && !j.state) st = { error: j.error || `HTTP ${r.status}` }; }
  catch (err) { st = { state: box.dataset.state || null }; lost = true; }
  if (st.error && st.state === undefined) { box.innerHTML = `<p class="result bad">${esc(st.error)}</p>`; return; }
  const busy = st.state === "checking" || st.state === "installing";
  box.dataset.state = st.state || "";
  const when = (t) => (t ? new Date(t * 1000).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" }) : "");
  const n = st.pending;
  let line;
  if (busy) line = `<b>${st.state === "installing" ? "Installing updates…" : "Checking for updates…"}</b> started ${esc(when(st.started))}.`
    + (st.state === "installing" ? " This can take several minutes. If Docker is updated the dashboard pauses for a minute; that's expected." : "");
  else if (!st.state) line = "Not checked from here yet.";
  else if (st.state === "failed") line = `<b>The last ${st.action === "install" ? "install" : "check"} didn't finish</b> (${esc(when(st.finished || st.started))}). The log below says why.`;
  else line = n === 0 ? `<b>Up to date.</b> Checked ${esc(when(st.finished))}.`
    : n > 0 ? `<b>${n} update${n === 1 ? "" : "s"} waiting.</b> Checked ${esc(when(st.finished))}.` : `Checked ${esc(when(st.finished))}.`;
  box.innerHTML = `
    <p>${st.os ? `${esc(st.os)}. ` : ""}${line}</p>
    ${st.reboot_required ? `<p class="result bad">A restart is needed to finish installing updates. The lanpulse machine also restarts by itself at 04:15 when one is needed.</p>` : ""}
    ${lost ? `<p class="help">Waiting for the lanpulse machine to answer again…</p>` : ""}
    <p class="help">Updates also install by themselves every night. Settings files you changed by hand are kept.</p>
    <p id="ap-os-result" class="result" hidden></p>
    <div class="btn-row">
      <button type="button" class="ghost" data-a="check" ${busy ? "disabled" : ""}>Check for updates</button>
      <button type="button" data-a="install" ${busy || n === 0 ? "disabled" : ""}>Install updates</button>
      ${st.reboot_required ? `<button type="button" class="ghost" data-a="restart" ${busy ? "disabled" : ""}>Restart now</button>` : ""}
    </div>
    ${st.log ? `<details ${busy || st.state === "failed" ? "open" : ""}><summary>Log</summary><pre class="tool-out" id="ap-os-log">${esc(st.log)}</pre></details>` : ""}`;
  const log = $("#ap-os-log");
  if (log) log.scrollTop = log.scrollHeight;
  const out = $("#ap-os-result");
  const say = (m, ok) => { out.hidden = false; out.className = `result ${ok ? "good" : "bad"}`; out.textContent = m; };
  if (msg) say(msg, !bad);
  box.querySelectorAll("button[data-a]").forEach((b) => b.onclick = async () => {
    const a = b.dataset.a;
    if (a === "restart" && !confirmRestart(b)) return;
    box.querySelectorAll("button").forEach((x) => (x.disabled = true));
    say(a === "check" ? "Checking…" : a === "install" ? "Starting the install…" : "Restarting…", true);
    try {
      const [r, j] = await api("api/os-update", { method: "POST", body: JSON.stringify({ action: a }) });
      if (!r.ok) return loadOsUpdate(j.error || `Failed (HTTP ${r.status})`, true);
      if (a === "restart") return say("The lanpulse machine restarts in 10 seconds. The dashboard is back about 2 minutes later.", true);
      loadOsUpdate();
    } catch (err) { loadOsUpdate(`Couldn't reach the lanpulse machine: ${err.message}`, true); }
  });
  if (busy || lost) osTimer = setTimeout(loadOsUpdate, 3000);
}
// a second press confirms (no browser dialogs: they freeze the wall screen)
function confirmRestart(b) {
  if (b.dataset.sure) return true;
  b.dataset.sure = "1";
  b.textContent = "Press again to restart";
  setTimeout(() => { if (b.isConnected) { delete b.dataset.sure; b.textContent = "Restart now"; } }, 5000);
  return false;
}

// Opened from the wall screen: go back there after 10 minutes without use, so it's never left signed in.
if (FROM_KIOSK) {
  let idle;
  const arm = () => { clearTimeout(idle); idle = setTimeout(async () => {
    try { await api("api/logout", { method: "POST", body: "{}" }); } catch {}
    location.href = "./?kiosk";
  }, 10 * 60_000); };
  ["pointerdown", "keydown", "scroll"].forEach((ev) => addEventListener(ev, arm, { passive: true }));
  arm();
}

function renderSetup() {
  const box = $("#setup");
  const st = BOX?.router;
  if (!BOX || VIEW) { box.hidden = true; return; }   // detail pages (devices, tools…) don't show the router bar
  const label = (id) => (BOX.router_types.find((t) => t.id === id) || {}).label || id;
  let cls, html;
  if (!st.type || st.type === "none") {
    cls = "invite";
    html = `<div><b>See how every device is connected</b><br><span class="help">Connect ${st.network_name ? `this network's (${esc(st.network_name)})` : "your"} router to show which devices use a cable, 2.4 GHz or 5 GHz, which access point they use and how strong their signal is. Each network keeps its own router login.</span></div>
            <button id="setup-open">Connect your router</button>`;
  } else if (!st.has_password || st.error) {
    cls = "problem";
    html = `<div><b>Router connection needs attention</b><br><span class="help">${esc(label(st.type))}: ${esc(st.has_password ? st.error : "the password hasn't been entered yet")}</span></div>
            <button id="setup-open">Fix the connection</button>`;
  } else {
    cls = "ok";
    html = `<div><b>Router connected</b> <span class="help">${esc(label(st.type))} at ${esc(st.url)}${st.network_name ? `, on ${esc(st.network_name)}` : ""}</span></div>
            <button id="setup-open" class="ghost">Change</button>`;
  }
  box.className = `setup ${cls}`;
  box.innerHTML = html;
  box.hidden = false;
  $("#setup-open").onclick = openRouterDialog;
}

function openRouterDialog() {
  const d = $("#router-dialog"), st = BOX.router, types = BOX.router_types;
  const sel = $("#r-type");
  sel.innerHTML = `<option value="">Choose…</option>` + types.map((t) => `<option value="${t.id}">${esc(t.label)}</option>`).join("");
  const fill = (keepUser) => {
    const t = types.find((x) => x.id === sel.value);
    $("#r-help").textContent = t ? t.help : "Pick your router's brand or type. More can be added; see docs/network-checks.md.";
    if (t && (!keepUser || !$("#r-url").value)) $("#r-url").value = t.url;
    if (t && (!keepUser || !$("#r-user").value)) $("#r-user").value = t.user;
  };
  const found = types.find((t) => t.id === BOX.router_detected);
  sel.value = st.type && st.type !== "none" ? st.type : (found ? found.id : "");
  $("#r-detected").hidden = !(found && !st.has_password);
  if (found) $("#r-detected").textContent = `Found your router: ${found.label} at ${found.url}. Enter its admin password below.`;
  $("#r-url").value = st.url || "";
  $("#r-user").value = st.user || "";
  fill(true);
  sel.onchange = () => fill(false);
  $("#r-pass").value = "";
  $("#r-pass").type = "password";
  $("#r-pass").placeholder = st.has_password ? "Saved. Leave empty to keep it" : "";
  $("#r-remove").hidden = !st.type || st.type === "none";
  $("#r-result").hidden = true;
  $("#r-show").onclick = () => { const p = $("#r-pass"); p.type = p.type === "password" ? "text" : "password"; $("#r-show").textContent = p.type === "password" ? "Show" : "Hide"; };
  $("#r-test").onclick = () => routerAction("test");
  $("#router-form").onsubmit = (e) => { e.preventDefault(); routerAction("save"); };
  const link = () => { const u = ($("#r-url").value.split(",")[0] || "").trim(); $("#r-open").href = u || "#"; $("#r-open").parentElement.hidden = !u; };
  $("#r-url").oninput = link;
  sel.addEventListener("change", link);
  link();
  $("#r-remove").onclick = () => routerAction("remove");
  d.showModal();
  for (const id of ["r-type", "r-url", "r-user", "r-pass"]) {
    const f = $(`#${id}`); f.classList.remove("invalid");
    f.addEventListener("input", () => f.classList.remove("invalid"));
  }
  (sel.value ? $("#r-pass") : sel).focus();
}

// One step from anywhere on the dashboard: sign in as administrator if needed, then the router prompt.
async function startRouterSignin() {
  if (KIOSK) { location.href = "./?admin&from=kiosk&router=1"; return; }
  try { const [, s] = await api("api/session"); SESSION = s; } catch { return; }
  if (!SESSION.signed_in) {
    AFTER_SIGNIN = startRouterSignin;
    openSignIn("To sign in to the router, first sign in as the lanpulse machine's administrator.");
    return;
  }
  if (!BOX) {
    try { const [r, j] = await api("api/settings"); if (!r.ok) return; BOX = j; } catch { return; }
  }
  openRouterDialog();
}

async function routerAction(action) {
  const out = $("#r-result");
  const body = { action, type: $("#r-type").value, url: $("#r-url").value.trim(), user: $("#r-user").value.trim(),
                 password: $("#r-pass").value };
  if (action !== "remove" && (!body.type || !body.url)) { show("Choose the router type and enter its address.", false); return; }
  for (const b of $("#router-form").querySelectorAll("button")) b.disabled = true;
  show(action === "remove" ? "Disconnecting…" : "Connecting to the router…", null);
  try {
    const r = await fetch("api/router", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok || j.ok === false) { show(j.error || `Failed (HTTP ${r.status})`, false, j.field); return; }
    if (action === "remove") { show("Disconnected. The saved login was removed.", true); }
    else {
      const bands = Object.entries(j.client_bands || {}).map(([k, v]) => `${v} ${k}`).join(", ");
      show(`${action === "save" ? "Saved and connected" : "It works"}: ${j.clients} devices${bands ? ` (${bands})` : ""}` +
           `${j.nodes > 1 ? `, ${j.nodes} access points` : ""}.${action === "test" ? " Press Save and connect to keep it." : " The dashboard updates in a few seconds."}`, true);
      if (action === "save") { $("#r-pass").value = ""; setTimeout(() => $("#router-dialog").close(), 2500); }
    }
    await loadBoxSettings();
    if (action !== "test") setTimeout(refresh, 3000);
  } catch (e) {
    show(`Couldn't reach the lanpulse machine: ${e.message}`, false);
  } finally {
    for (const b of $("#router-form").querySelectorAll("button")) b.disabled = false;
  }
  function show(msg, ok, field) {
    out.hidden = false; out.textContent = msg; out.className = `result ${ok === true ? "good" : ok === false ? "bad" : ""}`;
    for (const id of ["r-type", "r-url", "r-user", "r-pass"]) $(`#${id}`).classList.remove("invalid");
    const el = { password: "#r-pass", url: "#r-url", type: "#r-type", user: "#r-user" }[field];
    if (el) { $(el).classList.add("invalid"); if (field === "password") $("#r-user").classList.add("invalid"); $(el).focus(); $(el).select?.(); }
  }
}

// ---------------------------------------------------------------- this network (admin view)
// The lanpulse machine can move between networks. It recognises each one by its router, keeps a separate device
// list, router login and history for each, and starts a new network with a small starter list.
var NET = null;                       // GET api/network
const CHECKS = { ping: "Ping", http: "Web page", port: "Port open", dns: "Name lookup" };

async function netRequest(body, out) {
  const say = (m, ok) => { if (!out) return; out.hidden = false; out.className = `result ${ok === true ? "good" : ok === false ? "bad" : ""}`; out.textContent = m; };
  try {
    const [r, j] = await api("api/network", { method: "POST", body: JSON.stringify(body) });
    if (j.state) { NET = j.state; renderNetwork(); loadBoxSettings(); }   // router card follows the network
    if (!r.ok || j.ok === false) { say(j.error || `Failed (HTTP ${r.status})`, false); return null; }
    if (j.pending) { say(j.error, null); return null; }
    return j;
  } catch (e) { say(`Couldn't reach the lanpulse machine: ${e.message}`, false); return null; }
}

async function loadNetwork() {
  try {
    const [r, j] = await api("api/network");
    if (r.ok) { NET = j; renderNetwork(); }
  } catch { /* not on a lanpulse machine */ }
}

function renderNetwork() {
  const body = $("#ap-net-body");
  if (!body || !NET) return;
  const n = NET.network;
  if (!n) {
    body.innerHTML = NET.online
      ? `<p class="help">Working out which network this is. The lanpulse machine looks at the evidence when the connection changes, after a restart, and at least every 10 minutes.</p>`
      : `<p class="warning">The lanpulse machine isn't connected to a network right now (no router found). Plug in a network cable${NET.wifi ? ", or join a Wi-Fi network" : ""}.</p>
      ${NET.wifi ? `<button id="ap-wifi" class="ghost">Join Wi-Fi…</button>` : ""}`;
    $("#ap-wifi")?.addEventListener("click", openWifi);
    return;
  }
  const here = NET.networks.find((x) => x.id === n.id) || { rows: [], monitors: 0 };
  const others = NET.networks.filter((x) => x.id !== n.id);
  const fresh = n.setup === "starter";
  const when = (t) => (t ? new Date(t * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "?");
  const m = n.match || {}, cand = n.candidate;
  const list = (a) => (a || []).map(esc).join("; ");
  const how = m.how === "recognised" || m.how === "confirmed"
    ? `<li>${m.how === "confirmed" ? "<b>Confirmed</b> by an administrator" : `<b>Recognised</b> from the evidence: ${list(m.reasons)}`}${m.against?.length ? ` <span class="help">(though: ${list(m.against)})</span>` : ""}
         <button class="ghost small" id="ap-split">Not this network?</button></li>`
    : `<li><b>New network:</b> it didn't match any network the lanpulse machine knows${m.closest && m.closest.score > 0 ? ` <span class="help">(closest: ${esc(m.closest.name)}, ${list(m.closest.reasons)}${m.closest.against?.length ? `; against: ${list(m.closest.against)}` : ""})</span>` : ""}</li>`;
  body.innerHTML = `
    ${cand ? `<div class="setup problem"><div><b>Is this ${esc(cand.name)}?</b><br>
      <span class="help">Some evidence matches (${list(cand.reasons)})${cand.against?.length ? `, some doesn't (${list(cand.against)})` : ""}, but not enough to be sure.
      Until you answer it's treated as a new network: ${esc(cand.name)}'s devices and router login aren't used. The lanpulse machine keeps looking and decides by itself if the evidence becomes clear.</span></div>
      <span class="net-actions"><button id="ap-yes">Yes, it's ${esc(cand.name)}</button><button id="ap-no" class="ghost">No, it's a different network</button></span></div>` : ""}
    ${fresh && !cand ? `<div class="setup invite"><div><b>${n.visits > 1 ? "This network has only the starter list" : "New network"}</b><br>
      <span class="help">The lanpulse machine is watching the router, the internet and name lookups here. Choose the devices that matter on this network.</span></div>
      <button id="ap-dev-open2">Choose devices</button></div>` : ""}
    <form id="ap-net-name" class="inline">
      <label>Name <span class="help">(the dashboard's title on this network)</span>
        <span class="pw"><input id="ap-net-n" value="${esc(n.name)}" maxlength="80"><button type="submit" class="ghost">Rename</button></span>
      </label>
    </form>
    <p id="ap-net-result" class="result" hidden></p>
    <ul class="facts">
      ${how}
      <li>Connected by ${n.kind === "Wi-Fi" ? `<b>Wi-Fi</b>${n.ssid ? ` (${esc(n.ssid)})` : ""}` : "<b>cable</b>"} on ${esc(n.interface || "?")}: address ${esc(n.address || "?")}, network ${esc(n.subnet || "?")}, router ${esc(n.gateway || "?")}</li>
      <li>Here since ${esc(when(n.since))}${n.visits > 1 ? ` · visit ${n.visits}` : ""} · first seen ${esc(when(n.first_seen))}</li>
      <li>Find the lanpulse machine from any network at <a href="${SCHEME}//${esc(NET.hostname || "lanpulse")}.local/">${SCHEME}//${esc(NET.hostname || "lanpulse")}.local</a> <span class="help">(or ${SCHEME}//${esc(n.address || "")})</span></li>
    </ul>
    <div class="net-actions">
      <button id="ap-dev-open" class="${fresh ? "ghost" : ""}">Devices to watch (${here.monitors})</button>
      ${NET.wifi ? `<button id="ap-wifi" class="ghost">Join Wi-Fi…</button>` : ""}
      <button id="ap-forget-here" class="ghost danger">Forget this network and start over</button>
    </div>
    ${others.length ? `<h4>Other networks the lanpulse machine knows</h4>
      <ul class="netlist">${others.map((o) => `<li><b>${esc(o.name)}</b> <span class="help">${esc(o.subnet || "")} · last there ${esc(when(o.last_seen))} · ${o.monitors} devices</span>
        <button class="ghost small danger" data-forget="${esc(o.id)}">Forget</button></li>`).join("")}</ul>
      <p class="help">Their device lists, router logins and history are kept and come back when the lanpulse machine is on that network again.</p>` : ""}`;
  $("#ap-net-name").onsubmit = async (e) => {
    e.preventDefault();
    const out = $("#ap-net-result");
    const j = await netRequest({ type: "rename", network: n.id, name: $("#ap-net-n").value }, out);
    if (j) {
      out.hidden = false; out.className = "result good"; out.textContent = `Renamed to ${j.name}.`;
      $("#site-name").textContent = j.name;            // header now; the next refresh brings the rest
      document.title = j.name;
      setTimeout(refresh, 1500);
    }
  };
  const out = $("#ap-net-result");
  const busy = (b, text) => { out.hidden = false; out.className = "result"; out.textContent = text; b.disabled = true; };
  $("#ap-yes")?.addEventListener("click", async (e) => {
    busy(e.target, `Merging with ${cand.name}: Uptime Kuma restarts, about half a minute…`);
    const j = await netRequest({ type: "confirm", candidate: cand.id }, out);
    if (j) { out.className = "result good"; out.textContent = `This is ${j.network.name}: its devices, router login and history are back.`; setTimeout(refresh, 20_000); }
  });
  $("#ap-no")?.addEventListener("click", async (e) => {
    busy(e.target, "Saving…");
    if (await netRequest({ type: "reject", candidate: cand.id }, out)) { out.className = "result good"; out.textContent = `Kept as a separate network. It won't be confused with ${cand.name} again.`; }
  });
  $("#ap-split")?.addEventListener("click", async (e) => {
    const b = e.target;
    if (b.dataset.sure !== "1") { b.dataset.sure = "1"; b.textContent = `Make this a new network, separate from ${n.name}? Click again`; return; }
    busy(b, "Separating: Uptime Kuma restarts, about half a minute…");
    const j = await netRequest({ type: "split" }, out);
    if (j) { out.className = "result good"; out.textContent = `Now a separate new network (${j.network.name}) with a starter device list. ${n.name} is kept as it was.`; setTimeout(refresh, 20_000); }
  });
  $("#ap-forget-here").onclick = async (e) => {
    const b = e.target;
    if (b.dataset.sure !== "1") { b.dataset.sure = "1"; b.textContent = `Delete ${n.name}'s ${here.monitors} devices, router login link and history, and start over? Click again`; return; }
    busy(b, "Forgetting…");
    const j = await netRequest({ type: "forget", network: n.id }, out);
    if (j) { out.className = "result good"; out.textContent = "Forgotten. The lanpulse machine looks at the network afresh on its next check (within 10 minutes), when the connection changes, or after a restart."; }
  };
  $("#ap-dev-open").onclick = openDevices;
  $("#ap-dev-open2")?.addEventListener("click", openDevices);
  $("#ap-wifi")?.addEventListener("click", openWifi);
  body.querySelectorAll("[data-forget]").forEach((b) => b.addEventListener("click", async () => {
    const o = NET.networks.find((x) => x.id === b.dataset.forget);
    if (!o) return;
    if (b.dataset.sure !== "1") { b.dataset.sure = "1"; b.textContent = `Forget ${o.name} and its ${o.monitors} devices? Click again`; return; }
    b.disabled = true;
    await netRequest({ type: "forget", network: o.id }, $("#ap-net-result"));
  }));
}

// ---- device list editor
let DV_ROWS = [];
function openDevices() {
  const n = NET.network, here = NET.networks.find((x) => x.id === n.id) || { rows: [] };
  DV_ROWS = here.rows.map((r) => ({ ...r }));
  $("#dv-net").textContent = n.name;
  const listed = () => new Set(DV_ROWS.map((r) => r.target.split(/[:@/]/).find((p) => /^\d+\.\d+\.\d+\.\d+$/.test(p)) || r.target));
  const fillFound = () => {
    const have = listed();
    $("#dv-found").innerHTML = `<option value="">Choose a device…</option>` + NET.discovered.filter((d) => !d.this_box)
      .map((d) => `<option value="${esc(d.ip)}"${have.has(d.ip) ? " disabled" : ""}>${esc(d.ip)} · ${esc(d.name || (d.hint && `probably ${d.hint}`) || d.vendor || "unnamed")}${d.online ? "" : " (offline)"}${have.has(d.ip) ? " ✓" : ""}</option>`).join("");
  };
  fillFound();
  $("#dv-copy").innerHTML = `<option value="">Choose a network…</option>` + NET.networks.filter((x) => x.id !== n.id && x.rows.length)
    .map((x) => `<option value="${esc(x.id)}">${esc(x.name)} (${x.rows.length} devices)</option>`).join("");
  $("#dv-copy").disabled = $("#dv-copy").options.length < 2;
  const draw = () => {
    $("#dv-rows").innerHTML = DV_ROWS.map((r, i) => `<tr data-i="${i}">
      <td><input data-k="group" value="${esc(r.group)}" maxlength="60"></td>
      <td><input data-k="name" value="${esc(r.name)}" maxlength="80"></td>
      <td><select data-k="type">${Object.entries(CHECKS).map(([k, v]) => `<option value="${k}"${r.type === k ? " selected" : ""}>${v}</option>`).join("")}</select></td>
      <td><input data-k="target" value="${esc(r.target)}" spellcheck="false"></td>
      <td><button type="button" class="ghost small" data-del="${i}" title="Remove">✕</button></td></tr>`).join("")
      || `<tr><td colspan="5" class="help">No devices yet: add some from the lists above.</td></tr>`;
    fillFound();
  };
  $("#dv-rows").oninput = (e) => { const tr = e.target.closest("tr"); if (tr && e.target.dataset.k) DV_ROWS[+tr.dataset.i][e.target.dataset.k] = e.target.value; };
  $("#dv-rows").onclick = (e) => { const d = e.target.closest("[data-del]"); if (d) { DV_ROWS.splice(+d.dataset.del, 1); draw(); } };
  $("#dv-found").onchange = (e) => {
    const d = NET.discovered.find((x) => x.ip === e.target.value);
    if (d) DV_ROWS.push({ group: "Devices", name: uniqueName(d.name || d.vendor || `Device ${d.ip}`), type: "ping", target: d.ip, description: d.vendor || "" });
    draw();
  };
  $("#dv-copy").onchange = (e) => {
    const x = NET.networks.find((o) => o.id === e.target.value);
    if (x) for (const r of x.rows) if (!DV_ROWS.some((o) => o.name === r.name)) DV_ROWS.push({ ...r });
    e.target.value = "";
    draw();
  };
  $("#dv-csv-add").onclick = () => {
    for (const line of $("#dv-csv").value.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith("#") || /^group\s*,/i.test(t)) continue;
      const [group, name, type, target, ...desc] = t.split(",").map((s) => s.trim());
      if (name && target) DV_ROWS.push({ group: group || "Devices", name: uniqueName(name), type: (type || "ping").toLowerCase(), target, description: desc.join(",") });
    }
    $("#dv-csv").value = "";
    draw();
  };
  $("#dv-new").onclick = () => { DV_ROWS.push({ group: "Devices", name: uniqueName("New device"), type: "ping", target: "", description: "" }); draw(); };
  $("#dv-save").onclick = async () => {
    const out = $("#dv-result"), btn = $("#dv-save");
    out.hidden = false; out.className = "result"; out.textContent = "Saving: Uptime Kuma restarts, so this takes about half a minute…";
    btn.disabled = true;
    const j = await netRequest({ type: "monitors", network: n.id, rows: DV_ROWS }, out);
    btn.disabled = false;
    if (j) { out.className = "result good"; out.textContent = `Saved: ${j.monitors} devices are watched on ${n.name}. The dashboard updates in a minute.`; setTimeout(refresh, 20_000); }
  };
  $("#dv-result").hidden = true;
  draw();
  $("#devices-dialog").showModal();
}
function uniqueName(base) {
  let n = base, i = 2;
  while (DV_ROWS.some((r) => r.name === n)) n = `${base} ${i++}`;
  return n;
}

// ---- Wi-Fi
async function openWifi() {
  const d = $("#wifi-dialog"), out = $("#wf-result");
  $("#wf-host").textContent = `${SCHEME}//${NET?.hostname || "lanpulse"}.local`;
  $("#wf-pass").value = "";
  out.hidden = true;
  const scan = async () => {
    $("#wf-ssid").innerHTML = `<option value="">Scanning…</option>`;
    const j = await netRequest({ type: "wifi_scan" }, out);
    const nets = j?.networks || [];
    $("#wf-ssid").innerHTML = nets.length
      ? nets.map((w) => `<option value="${esc(w.ssid)}" data-open="${w.security === "open" || w.security === "" ? 1 : 0}">${esc(w.ssid)} · signal ${w.signal}%${w.security && w.security !== "open" ? "" : " · no password"}${w.in_use ? " · connected now" : ""}</option>`).join("")
      : `<option value="">No networks found</option>`;
  };
  $("#wf-scan").onclick = scan;
  $("#wf-show").onclick = () => { const p = $("#wf-pass"); p.type = p.type === "password" ? "text" : "password"; $("#wf-show").textContent = p.type === "password" ? "Show" : "Hide"; };
  $("#wf-join").onclick = async () => {
    const ssid = $("#wf-ssid").value;
    if (!ssid) return;
    out.hidden = false; out.className = "result"; out.textContent = `Joining ${ssid}…`;
    $("#wf-join").disabled = true;
    const j = await netRequest({ type: "wifi_join", ssid, password: $("#wf-pass").value }, out);
    $("#wf-join").disabled = false;
    if (j) { out.className = "result good"; out.textContent = `Connected to ${ssid}${j.network ? `: the lanpulse machine is now on ${j.network.name}` : ""}.`; $("#wf-pass").value = ""; }
  };
  d.showModal();
  scan();
}

loadBoxSettings().then(() => {
  if (VIEW === "tools" || VIEW === "alerts" || VIEW === "walk" || VIEW === "floorplan") { TOOLS.noBox = !SESSION; if (LAST_SNAP) renderView(LAST_SNAP); return; }
  if (LAST_SNAP && canRename()) render(LAST_SNAP);   // adds the ✎ buttons
});
setInterval(loadBoxSettings, 60_000);

// ---------------------------------------------------------------- detail pages (?view=devices | wifi)
// starting filter: ?show=… if given, else the devices page opens on the devices online now
const viewState = { filter: params.get("show") || (VIEW === "history" ? "7" : VIEW === "devices" ? "online" : "all"), q: (params.get("q") || "").toLowerCase(), sort: null, dir: 1 };
const RATING = [[-50, "excellent", "Excellent"], [-67, "good", "Good"], [-70, "fair", "Fair"], [-80, "weak", "Weak"], [-999, "poor", "Poor"]];
const rate = (rssi) => (rssi == null ? null : RATING.find(([min]) => rssi >= min));

function mergedDevices(x) {
  // NetAlertX devices + router clients, matched by MAC (or IP)
  const out = new Map();
  for (const d of x.devices || []) out.set((d.mac || d.ip || "").toUpperCase(), { ...d });
  for (const c of x.clients || []) {
    const k = (c.mac || c.ip || "").toUpperCase();
    const byIp = [...out.values()].find((d) => d.ip && d.ip === c.ip);
    const d = out.get(k) || byIp || {};
    if (byIp && !out.get(k)) out.delete((byIp.mac || byIp.ip || "").toUpperCase());
    out.set((d.mac || k).toUpperCase(), { ...d, mac: d.mac || c.mac, ip: d.ip || c.ip, name: [d.name, c.name].find((n) => n && n !== (d.vendor || c.vendor)) || null,
      named: !!(d.named || c.named), online: d.online ?? c.online, link: c.link, usage: c.usage || d.usage, hint: d.hint, clues: d.clues });
  }
  const eq = equipmentIds(x);
  return [...out.values()].filter((d) => !eq.has((d.mac || "").toUpperCase()) && !eq.has((d.ip || "").toUpperCase()));
}

function dashboardHref() {
  const p = new URLSearchParams(location.search);
  p.delete("view");
  const s = p.toString();
  return "./" + (s ? "?" + s : "");
}

function renderView(snap) {
  const x = snap.extras || {}, site = snap.site || {};
  for (const id of ["#banner", "#groups", "#side", "#details", "#setup", "#warning", "#admin-panel"]) { const e = $(id); if (e) e.hidden = true; }
  const v = $("#view");
  v.hidden = false;
  const title = VIEW === "wifi" ? "Wi-Fi signal of devices" : VIEW === "airspace" ? "Wi-Fi airspace" : VIEW === "details" ? "Details" : VIEW === "history" ? "History"
    : VIEW === "tools" ? "Network tools" : VIEW === "alerts" ? "Alerts" : VIEW === "diagram" ? "Network diagram" : VIEW === "walk" ? "Places and Wi-Fi walk test" : VIEW === "floorplan" ? "Floor plan" : VIEW === "logs" ? "Logs" : "Devices on the network";
  document.title = `${title} · ${site.name || "lanpulse"}`;
  $("#site-name").textContent = title;
  $("#site-desc").textContent = site.name || "";
  $("#updated").textContent = snap.generated ? `Updated ${ago(snap.generated)}` : "";
  $("#updated").dataset.t = snap.generated || "";
  if (VIEW === "tools") { viewTools(x); toolsKioskReturn(); return; }
  if (VIEW === "alerts") { viewAlerts(x); return; }
  if (VIEW === "walk") { viewWalk(x); return; }
  if (VIEW === "floorplan") { viewFloorplan(x); return; }
  if (VIEW === "logs") { viewLogs(x); return; }
  if (VIEW === "diagram") { viewDiagram(snap); return; }
  if (VIEW === "details") { viewDetails(x); return; }
  if (!v.dataset.built) {
    v.dataset.built = VIEW;
    const back = FROM_KIOSK_VIEW ? `<a class="button" href="./?kiosk">← Back to wall screen</a>`
                                 : `<a class="button ghost" href="${dashboardHref()}">← Dashboard</a>`;
    const filters = VIEW === "history" ? [["1", "24 hours"], ["7", "7 days"], ["30", "30 days"]]
      : VIEW === "airspace" ? AS_FILTERS
      : VIEW === "wifi"
      ? [["all", "All"], ["online", "Online"], ["poor", "Poor"], ["weak", "Weak"], ["fair", "Fair"], ["good", "Good"], ["excellent", "Excellent"]]
      : [["all", "All"], ["online", "Online"], ["new", "New"], ["offline", "Offline"], ["wired", "Wired"], ["wifi", "Wi-Fi"], ["weak", "Weak signal"], ["unnamed", "Unnamed"]];
    const tools = (VIEW === "devices" ? `<a class="button ghost" href="${pageHref("tools")}">Network tools</a>` : "")
      + (VIEW === "history" ? `<a class="button ghost" href="${pageHref("logs")}">Logs</a>` : `<a class="button ghost" href="${pageHref("diagram")}">Network diagram</a>`);
    v.innerHTML = `
      <div class="view-bar">${back}${tools}
        <input id="v-q" type="search" placeholder="${VIEW === "history" ? "Search by device or check name…" : VIEW === "airspace" ? "Search network name, access point, channel, security…" : "Search name, IP, MAC, maker, access point…"}" autocomplete="off" value="${esc(viewState.q)}">
        ${FROM_KIOSK_VIEW ? "" : `<button type="button" id="v-csv" class="ghost" title="Download what's shown below as a spreadsheet file">⬇ CSV</button>`}
        <div class="chips" id="v-filters">${filters.map(([k, l]) => `<button class="chip${k === viewState.filter ? " on" : ""}" data-f="${k}">${l} <span></span></button>`).join("")}</div>
      </div>
      <div id="v-summary"></div>
      <div id="v-table"></div>
      ${FROM_KIOSK_VIEW ? `<p class="help">Returns to the wall screen by itself after 5 minutes.</p>` : ""}`;
    $("#v-csv")?.addEventListener("click", downloadCsv);
    $("#v-q").addEventListener("input", (e) => { viewState.q = e.target.value.toLowerCase(); renderView(LAST_SNAP); });
    $("#v-filters").addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      viewState.filter = b.dataset.f;
      v.querySelectorAll("#v-filters .chip").forEach((c) => c.classList.toggle("on", c === b));
      renderView(LAST_SNAP);
    });
    if (FROM_KIOSK_VIEW) {
      let t;
      const arm = () => { clearTimeout(t); t = setTimeout(() => { location.href = "./?kiosk"; }, 5 * 60_000); };
      ["pointerdown", "keydown", "scroll"].forEach((ev) => addEventListener(ev, arm, { passive: true }));
      arm();
    }
  }
  (VIEW === "wifi" ? viewWifi : VIEW === "airspace" ? viewAirspace : VIEW === "history" ? viewHistory : viewDevices)(x);
}

// ---------------------------------------------------------------- Logs (?view=logs)
// One searchable timeline: status changes, hourly latency (internet, router, name lookups, watched devices),
// each network check's readings (internet signal, loss, jitter), speed tests, new devices, walk tests.
// The lanpulse machine assembles it (api/logs); history goes back as far as each source keeps it.
const LG = { days: [1, 7, 30].includes(+params.get("days")) ? +params.get("days") : 7, data: null, at: 0, loading: false,
             q: params.get("q") || "", cat: "all", type: "all", shown: 300 };
const LG_CATS = [["all", "Everything"], ["internet", "Internet"], ["network", "Router & network"], ["wifi", "Wi-Fi"], ["devices", "Devices"], ["box", "lanpulse machine"]];
const LG_TYPES = [["all", "All"], ["problems", "Problems"], ["change", "Changes"], ["reading", "Readings"], ["event", "Events"]];
const LG_CAT_NAME = Object.fromEntries(LG_CATS);
function lgDemoRows(x) {                            // demo: the same timeline, from what the demo snapshot carries
  const rows = [], from = Date.now() / 1000 - LG.days * 86400, h = x.history || {};
  const lvl = { down: "bad", warn: "warn", up: "ok", restart: "warn" };
  for (const e of [...(h.events || []), ...(h.changes || [])]) {
    const t = tsOf(e.t) / 1000;
    const id = e.id || "", kuma = id.startsWith("kuma-");
    const cat = id.startsWith("box-") ? "box" : kuma ? (/^(internet|websites|name lookups)/i.test(e.name || "") ? "internet" : /router|mesh|switch|access point/i.test(e.name || "") ? "network" : "devices")
      : /^(node-|router-)|net-(dhcp|upnp|loss-gw)/.test(id) ? "network" : /net-(airspace|utilization|weak)/.test(id) ? "wifi" : "internet";
    const word = { up: kuma ? "up" : "back to normal", down: kuma ? "down" : "problem", warn: "warning", restart: "restarted" }[e.s] || e.s;
    if (t >= from) rows.push({ t, cat, lvl: lvl[e.s] || "info", kind: "change", item: e.name, src: kuma ? "Uptime Kuma" : "lanpulse checks", msg: `${word}${e.msg ? `: ${e.msg}` : ""}` });
  }
  for (const r of x.speed?.history || []) {
    const t = tsOf(r.at) / 1000;
    if (t >= from) rows.push({ t, cat: "internet", lvl: "info", kind: "reading", item: "Speed test", src: "Speedtest Tracker",
      msg: `${Math.round(r.down_mbps)} down / ${Math.round(r.up_mbps)} up Mbps, ping ${Math.round(r.ping_ms)} ms` });
  }
  for (let k = 0; k < LG.days * 24; k++) {          // made-up hourly internet latency
    const t = Math.floor(Date.now() / 3600_000) * 3600 - k * 3600, ms = Math.round(28 + 9 * Math.sin(k / 4) + (k % 17 === 3 ? 60 : 0));
    rows.push({ t, cat: "internet", lvl: k % 17 === 3 ? "warn" : "info", kind: "reading", item: "Internet", src: "Uptime Kuma, hourly", ms,
      msg: `latency avg ${ms} ms (lowest ${ms - 8}, highest ${ms + 30}) · 60 checks${k % 17 === 3 ? ", 2 failed" : ", all answered"}` });
  }
  return rows.sort((a, b) => b.t - a.t);
}
function lgLoad() {
  if (!SESSION || LG.loading) return;
  LG.loading = true;
  api(`api/logs?days=${LG.days}`).then(([r, j]) => {
    if (r.ok) { LG.data = j; LG.at = Date.now(); }
    else LG.error = r.status === 404 ? "this lanpulse machine needs the latest update (run Update lanpulse)" : j.error || `error ${r.status}`;
  }).catch((e) => { LG.error = String(e.message || e); }).finally(() => { LG.loading = false; lgDraw(); });
}
function lgChart(rows) {
  // hourly internet latency, oldest left; a gap where there's no reading
  // ping latency only (not name-lookup or web response times), from the internet check with the most hours
  const lat = rows.filter((r) => r.cat === "internet" && r.kind === "reading" && r.ms != null && r.src.startsWith("Uptime Kuma") && r.msg.startsWith("latency"));
  const n = {};
  for (const r of lat) n[r.item] = (n[r.item] || 0) + 1;
  const best = Object.keys(n).sort((a, b) => (/^internet$/i.test(b) - /^internet$/i.test(a)) || n[b] - n[a])[0];
  const pts = lat.filter((r) => r.item === best).sort((a, b) => a.t - b.t);
  if (pts.length < 3) return "";
  const W = 600, H = 90, t0 = pts[0].t, t1 = pts[pts.length - 1].t, hi = Math.max(50, ...pts.map((p) => p.ms)) * 1.1;
  const xOf = (t) => ((t - t0) / Math.max(1, t1 - t0)) * W, yOf = (v) => H - 4 - (v / hi) * (H - 8);
  let d = "", prev = null;
  for (const p of pts) { d += `${prev != null && p.t - prev > 2 * 3600 ? "M" : d ? "L" : "M"}${xOf(p.t).toFixed(1)} ${yOf(p.ms).toFixed(1)} `; prev = p.t; }
  const avg = pts.reduce((a, p) => a + p.ms, 0) / pts.length, worst = pts.reduce((a, p) => (p.ms > a.ms ? p : a));
  return `<div class="lg-chart"><div class="lg-chart-h"><b>Internet latency</b> <span class="help">hourly average · usually ${Math.round(avg)} ms ·
      worst hour ${Math.round(worst.ms)} ms (${esc(new Date(worst.t * 1000).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }))})</span></div>
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Internet latency over time">
      <line x1="0" x2="${W}" y1="${yOf(avg).toFixed(1)}" y2="${yOf(avg).toFixed(1)}" class="lg-avg"/><path d="${d}" class="lg-line"/></svg>
    <div class="lg-axis help"><span>${esc(new Date(t0 * 1000).toLocaleDateString([], { month: "short", day: "numeric" }))}</span><span>now</span></div></div>`;
}
function lgMatch(r, words) {
  const hay = `${r.item} ${r.msg} ${r.src} ${LG_CAT_NAME[r.cat] || r.cat} ${r.lvl === "bad" ? "problem down" : r.lvl === "warn" ? "warning" : ""}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}
function lgDraw() {
  const x = LAST_SNAP?.extras || {};
  const all = SESSION ? LG.data?.rows || [] : lgDemoRows(x);
  const words = LG.q.toLowerCase().split(/\s+/).filter(Boolean);
  const inCat = all.filter((r) => LG.cat === "all" || r.cat === LG.cat);
  const rows = inCat.filter((r) => (LG.type === "all" || (LG.type === "problems" ? r.lvl === "bad" || r.lvl === "warn" : r.kind === LG.type)) && lgMatch(r, words));
  $("#lg-cats").querySelectorAll(".chip").forEach((c) => { const k = c.dataset.cat; c.classList.toggle("on", k === LG.cat); c.querySelector("span").textContent = k === "all" ? all.length : all.filter((r) => r.cat === k).length; });
  $("#lg-types").querySelectorAll(".chip").forEach((c) => { const k = c.dataset.type; c.classList.toggle("on", k === LG.type);
    c.querySelector("span").textContent = k === "all" ? inCat.length : inCat.filter((r) => (k === "problems" ? r.lvl === "bad" || r.lvl === "warn" : r.kind === k)).length; });
  $("#lg-days").querySelectorAll(".chip").forEach((c) => c.classList.toggle("on", +c.dataset.days === LG.days));
  if (SESSION && !LG.data) {
    $("#lg-summary").innerHTML = LG.error ? `<p class="warning">Couldn't load the logs: ${esc(LG.error)}</p>` : `<p class="help"><span class="spin"></span> Gathering the logs…</p>`;
    $("#lg-table").innerHTML = "";
    return;
  }
  const bad = all.filter((r) => r.lvl === "bad").length, warn = all.filter((r) => r.lvl === "warn").length;
  const speeds = all.filter((r) => r.item === "Speed test" && /down/.test(r.msg));
  $("#lg-summary").innerHTML = `${LG.cat === "all" || LG.cat === "internet" ? lgChart(all) : ""}
    <p class="help">${all.length} entries in the last ${LG.days === 1 ? "24 hours" : `${LG.days} days`}: ${bad} problem${bad === 1 ? "" : "s"}, ${warn} warning${warn === 1 ? "" : "s"}${speeds.length ? `, ${speeds.length} speed test${speeds.length === 1 ? "" : "s"}` : ""}.
      ${rows.length !== all.length ? `<b>${rows.length}</b> match.` : ""} Readings: hourly averages from Uptime Kuma and each network check (about every 10 minutes).
      ${SESSION ? "" : "Demo: the hourly readings are made up."}</p>`;
  const when = (t) => { const d = new Date(t * 1000); return `${d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })} <b>${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</b>`; };
  const hl = (s) => { let o = esc(s); for (const w of words) o = o.replace(new RegExp(`(${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "gi"), "<mark>$1</mark>"); return o; };
  const shown = rows.slice(0, LG.shown);
  $("#lg-table").innerHTML = rows.length ? `<div class="scroll"><table class="view-table lg-table"><thead><tr><th>When</th><th>Area</th><th>What</th><th>Details</th><th>From</th></tr></thead><tbody>
    ${shown.map((r) => `<tr class="lg-${r.lvl} lg-k-${r.kind}"><td class="lg-when">${when(r.t)}</td><td><span class="lg-cat">${esc(LG_CAT_NAME[r.cat] || r.cat)}</span></td>
      <td><span class="sdot ${r.lvl === "bad" ? "down" : r.lvl === "warn" ? "warn" : r.lvl === "ok" ? "up" : ""}"></span> <b>${hl(r.item)}</b></td><td class="dt-wrap">${hl(r.msg)}</td><td class="help">${esc(r.src)}</td></tr>`).join("")}
    </tbody></table></div>
    ${rows.length > shown.length ? `<p><button type="button" class="ghost" id="lg-more">Show ${Math.min(500, rows.length - shown.length)} more (${rows.length - shown.length} left)</button></p>` : ""}
    ${LG.days < 30 ? `<p class="help">Need older entries? <button type="button" class="ghost small" data-days="30">Look back 30 days</button></p>` : ""}`
    : `<p class="help">Nothing matches${words.length ? ` “${esc(LG.q)}”` : ""}.</p>`;
  CSV = { name: `lanpulse-logs-${LG.days}d`, head: ["Time", "Area", "Level", "Type", "What", "Details", "From"],
    rows: rows.map((r) => [isoOrEmpty(r.t * 1000), LG_CAT_NAME[r.cat] || r.cat, r.lvl, r.kind, r.item, r.msg, r.src]) };
}
function viewLogs(x) {
  const v = $("#view");
  if (v.dataset.logs !== "1") {
    v.dataset.logs = "1";
    const back = FROM_KIOSK_VIEW ? `<a class="button" href="./?kiosk">← Back to wall screen</a>` : `<a class="button ghost" href="${dashboardHref()}">← Dashboard</a>`;
    v.innerHTML = `
      <div class="view-bar">${back}<a class="button ghost" href="${pageHref("history")}">History</a>
        <input id="lg-q" type="search" placeholder="Search: internet, latency, jitter, camera, down, a device's name or address…" autocomplete="off" value="${esc(LG.q)}">
        ${FROM_KIOSK_VIEW ? "" : `<button type="button" id="v-csv" class="ghost" title="Download what's shown below as a spreadsheet file">⬇ CSV</button>`}
        <div class="chips" id="lg-days">${[[1, "24 hours"], [7, "7 days"], [30, "30 days"]].map(([d, l]) => `<button type="button" class="chip" data-days="${d}">${l}</button>`).join("")}</div>
      </div>
      <div class="chips lg-chips" id="lg-cats">${LG_CATS.map(([k, l]) => `<button type="button" class="chip" data-cat="${k}">${l} <span></span></button>`).join("")}</div>
      <div class="chips lg-chips" id="lg-types">${LG_TYPES.map(([k, l]) => `<button type="button" class="chip" data-type="${k}">${l} <span></span></button>`).join("")}</div>
      <div id="lg-summary"></div>
      <div id="lg-table"></div>`;
    $("#v-csv")?.addEventListener("click", downloadCsv);
    let tq;
    $("#lg-q").addEventListener("input", (e) => { clearTimeout(tq); tq = setTimeout(() => { LG.q = e.target.value; LG.shown = 300; lgDraw(); }, 150); });
    v.addEventListener("click", (e) => {
      const c = e.target.closest("[data-cat]"), t = e.target.closest("[data-type]"), d = e.target.closest("[data-days]");
      if (c) { LG.cat = c.dataset.cat; LG.shown = 300; lgDraw(); }
      else if (t) { LG.type = t.dataset.type; LG.shown = 300; lgDraw(); }
      else if (d && +d.dataset.days !== LG.days) { LG.days = +d.dataset.days; LG.data = null; LG.shown = 300; lgLoad(); lgDraw(); }
      else if (e.target.closest("#lg-more")) { LG.shown += 500; lgDraw(); }
    });
  }
  if (SESSION && (!LG.data || Date.now() - LG.at > 120_000)) lgLoad();
  lgDraw();
}

// CSV of what the current detail page shows (after search, filter and sort). Each view sets CSV.
let CSV = { name: "", head: [], rows: [] };
function csvCell(v) {
  let t = v == null ? "" : String(v);
  // device-reported names could start a spreadsheet formula: make them plain text
  if (/^[=+\-@\t\r]/.test(t) && !/^-?\d+(\.\d+)?$/.test(t)) t = "'" + t;
  return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}
function downloadCsv() {
  const text = [CSV.head, ...CSV.rows].map((r) => r.map(csvCell).join(",")).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(["﻿" + text], { type: "text/csv;charset=utf-8" }));   // BOM: Excel reads UTF-8
  const d = new Date(), day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  a.download = `lanpulse-${CSV.name}-${day}.csv`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
const isoOrEmpty = (t) => (t ? new Date(t).toISOString() : "");

function sortable(cols, rows, render, first, body) {
  // cols: [key, label, valueFn]; clicking a header sorts by it. first(row): optional group key that
  // always sorts ahead of the clicked column (e.g. online devices stay at the top).
  // body(rows, render): optional, builds the table body itself (the Devices page groups alike devices).
  if (viewState.sort) {
    const c = cols.find((k) => k[0] === viewState.sort);
    if (c) rows.sort((a, b) => {
      if (first) { const g = first(a) - first(b); if (g) return g; }
      const A = c[2](a), B = c[2](b);
      if (A == null && B == null) return 0;
      if (A == null) return 1;
      if (B == null) return -1;
      return (typeof A === "number" && typeof B === "number" ? A - B : String(A).localeCompare(String(B), undefined, { numeric: true })) * viewState.dir;
    });
  }
  const head = cols.map(([k, l]) => `<th data-k="${k}" class="sort${viewState.sort === k ? (viewState.dir > 0 ? " asc" : " desc") : ""}">${l}</th>`).join("");
  $("#v-table").innerHTML = rows.length
    ? `<div class="scroll"><table class="view-table"><thead><tr>${head}</tr></thead><tbody>${body ? body(rows, render) : rows.map(render).join("")}</tbody></table></div>`
    : `<p class="help">Nothing matches.</p>`;
  $("#v-table").querySelectorAll("th.sort").forEach((th) => th.addEventListener("click", () => {
    viewState.dir = viewState.sort === th.dataset.k ? -viewState.dir : 1;
    viewState.sort = th.dataset.k;
    renderView(LAST_SNAP);
  }));
}

const ipNum = (ip) => (ip || "").split(".").reduce((a, n) => a * 256 + (+n || 0), 0) || null;
const tsOf = (s) => (s ? Date.parse(String(s).replace(" ", "T") + (/[Z+]/.test(String(s).slice(10)) ? "" : "Z")) : null);
const matches = (d) => !viewState.q || [d.name, d.hint, d.ip, d.mac, d.vendor, d.link?.node, d.link?.band && `${d.link.band} ghz`, placeOf(d)]
  .some((f) => f && String(f).toLowerCase().includes(viewState.q));

// "Which one is it?": the lanpulse machine sweeps the network every few seconds (api/presence, an ARP
// sweep that every connected device answers), so a device that is unplugged drops off within about
// 10 s, and one that is switched on shows up as soon as it connects. Kept in this browser tab only.
// Without the live sweep (an older lanpulse machine) it falls back to the device finder's scans.
const FIND_EVERY = 5000, FIND_MISSES = 2, FIND_MAX_MS = 20 * 60_000;
const finder = () => { try { return JSON.parse(sessionStorage.getItem("lp-find") || "null"); } catch { return null; } };
const saveFinder = (f) => (f ? sessionStorage.setItem("lp-find", JSON.stringify(f)) : sessionStorage.removeItem("lp-find"));
function finderRow(mac, all, live) {
  const d = all.find((x) => (x.mac || "").toUpperCase() === mac);
  const ip = live?.[mac] || d?.ip || "";
  return `<li>${d ? devLabel(d) + renameBtn(d) : `<span class="help">not in the device list yet</span>`}
    <span class="help mono">${esc(ip)} · ${esc(mac)}</span></li>`;
}
function finderPanel(all) {
  const f = finder();
  if (!f) return `<div id="finder"><p><button type="button" class="ghost" id="find-start">Which one is it?</button>
    <span class="help">Find out which row is a device you can see: start, then unplug it or switch it off (or switch one on).</span></p></div>`;
  const mins = Math.round((Date.now() - f.t) / 60000);
  if (!f.live) {                                   // fallback: the device finder's own scans (minutes)
    const gone = all.filter((d) => !d.online && f.macs.includes((d.mac || "").toUpperCase()));
    return `<div id="finder" class="finder">
      <p><b>Watching for a device to drop off</b> <span class="help">(started ${mins} min ago with ${f.macs.length} online)</span>
        <button type="button" class="ghost" id="find-stop">Stop</button></p>
      ${gone.length ? `<p>Gone since then:</p><ul>${gone.map((d) => finderRow((d.mac || "").toUpperCase(), all)).join("")}</ul>`
        : `<p class="help">Unplug the device or take its battery out now. It drops off here within about 5 minutes, as soon as the next scan misses it.</p>`}
    </div>`;
  }
  const gone = (f.base || []).filter((m) => (f.miss?.[m] || 0) >= FIND_MISSES);
  const came = Object.keys(f.came || {});
  const secs = f.last ? Math.round((Date.now() - f.last) / 1000) : null;
  return `<div id="finder" class="finder">
    <p><b>Watching the network live</b> <span class="help">(started ${mins < 1 ? "just now" : `${mins} min ago`} ${f.base ? `with ${f.base.length} connected` : ""};
      ${f.err ? `<span class="weak">${esc(f.err)}</span>` : secs == null ? "first sweep…" : `last sweep ${secs < 3 ? "just now" : `${secs} s ago`}`})</span>
      <button type="button" class="ghost" id="find-stop">Stop</button></p>
    ${gone.length ? `<p><b>Gone</b> since you started:</p><ul>${gone.map((m) => finderRow(m, all, f.ips)).join("")}</ul>` : ""}
    ${came.length ? `<p><b>Just connected</b> (or woke up) since you started:</p><ul>${came.map((m) => finderRow(m, all, f.came)).join("")}</ul>` : ""}
    <p class="help">${gone.length > 1 ? "More than one went: plug yours back in and see which one comes back."
      : gone.length === 1 ? "That's the one. Plug it back in when you're done."
      : came.length ? "Battery gadgets and cameras also connect when they wake up, so switch yours off and on again to be sure."
      : "Unplug the device or switch it off now: it shows up under Gone within about 10 seconds. Or switch a device on and watch it appear."}</p>
  </div>`;
}
let FIND_TIMER = null;
function drawFinder() {
  const el = $("#finder");
  if (el && LAST_SNAP) el.outerHTML = finderPanel(mergedDevices(LAST_SNAP.extras || {}));
}
async function finderSweep() {
  FIND_TIMER = null;
  let f = finder();
  if (!f || !f.live || VIEW !== "devices") return;
  if (Date.now() - f.t > FIND_MAX_MS) { saveFinder(null); drawFinder(); return; }
  try {
    const [r, j] = await api("api/presence", { method: "POST", body: "{}" });
    if (!r.ok) throw new Error(j.error || `error ${r.status}`);
    f = finder();
    if (!f) return;
    const now = Object.fromEntries((j.present || []).map((p) => [p.mac.toUpperCase(), p.ip]));
    if (!f.base) { f.base = Object.keys(now); f.ips = now; }
    for (const m of f.base) f.miss[m] = now[m] ? 0 : (f.miss[m] || 0) + 1;
    for (const [m, ip] of Object.entries(now)) if (!f.base.includes(m)) f.came[m] = ip;
    Object.assign(f, { last: Date.now(), err: null });
  } catch (err) {
    f = finder();
    if (!f) return;
    if (!f.base) { Object.assign(f, { live: false }); saveFinder(f); drawFinder(); return; }   // no live sweep here
    f.err = "the last sweep failed, trying again";
  }
  saveFinder(f);
  drawFinder();
  if (!FIND_TIMER) FIND_TIMER = setTimeout(finderSweep, FIND_EVERY);
}
document.addEventListener("click", (e) => {
  if (e.target.id === "find-start") {
    const macs = mergedDevices(LAST_SNAP?.extras || {}).filter((d) => d.online && d.mac).map((d) => d.mac.toUpperCase());
    saveFinder({ t: Date.now(), macs, live: true, base: null, miss: {}, came: {}, ips: {} });
    drawFinder();
    clearTimeout(FIND_TIMER);
    finderSweep();
  } else if (e.target.id === "find-stop") {
    clearTimeout(FIND_TIMER);
    FIND_TIMER = null;
    saveFinder(null);
    drawFinder();
  }
});

let RENAME_MAC = null;
function openRename(mac) {
  const d = mergedDevices(LAST_SNAP?.extras || {}).find((x) => (x.mac || "").toUpperCase() === mac) || { mac };
  RENAME_MAC = mac;
  $("#rn-info").textContent = [d.ip, mac, d.vendor, d.hint && `probably ${d.hint}`].filter(Boolean).join(" · ");
  $("#rn-name").value = d.name || "";
  $("#rn-name").placeholder = d.hint ? `e.g. ${d.hint.replace(/ \(.*\)$/, "")}` : "e.g. Basement water sensor";
  $("#rn-clear").hidden = !d.name;
  $("#rn-result").hidden = true;
  $("#rename-dialog").showModal();
  $("#rn-name").focus();
}
async function saveName(name) {
  const out = $("#rn-result");
  try {
    const [r, j] = await api("api/device/name", { method: "POST", body: JSON.stringify({ mac: RENAME_MAC, name }) });
    if (r.status === 401) {
      $("#rename-dialog").close();
      const mac = RENAME_MAC;
      AFTER_SIGNIN = () => openRename(mac);
      return openSignIn("Sign in to rename devices.");
    }
    if (!r.ok) throw new Error(j.error || `error ${r.status}`);
    $("#rename-dialog").close();
    setTimeout(refresh, 1500);                 // the lanpulse machine rebuilds its snapshot right away
  } catch (err) {
    out.textContent = String(err.message || err);
    out.className = "result bad";
    out.hidden = false;
  }
}
$("#rename-form").addEventListener("submit", (e) => { e.preventDefault(); saveName($("#rn-name").value.trim()); });
$("#rn-clear").addEventListener("click", () => saveName(""));
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-rename]");
  if (!b) return;
  e.preventDefault();
  e.stopPropagation();
  const mac = b.dataset.rename;
  if (!SESSION?.signed_in) {
    AFTER_SIGNIN = () => openRename(mac);
    openSignIn("Sign in to rename devices.");
  } else openRename(mac);
}, true);

// how the lanpulse machine identified it, shown under the name (the maker is already on the line above)
function devClues(d, extra = "") {
  const c = (d.clues || []).filter((t) => !/^network chip made by /.test(t));
  return c.length || extra ? `<div class="dt-clues">${c.map(esc).join(" · ")}${c.length && extra ? " · " : ""}${extra}</div>` : "";
}

// "Identify now": the lanpulse machine asks the device again straight away (ports, certificate, web page,
// fingerprint), instead of waiting for its weekly re-check. The answer arrives with the next snapshot.
const IDENT = {};                        // mac -> {asked (s), at (ms)}
const IDENT_GIVE_UP = 5 * 60_000;
const agoS = (t) => (t ? ago(new Date(t * 1000).toISOString()) : "");
function identBtn(d) {
  if (!canRename() || !d.mac || d.this_box) return "";
  const k = d.mac.toUpperCase(), p = IDENT[k];
  if (p && d.checked && d.checked >= p.asked) delete IDENT[k];
  else if (p && Date.now() - p.at > IDENT_GIVE_UP) { delete IDENT[k]; return `<span class="dt-ident">No answer yet: it may be asleep. Try again later.</span>`; }
  else if (p) return `<span class="dt-ident"><span class="spin"></span> checking it now… (about a minute)</span>`;
  if (!d.online) return d.checked ? `<span class="dt-ident">last checked ${esc(agoS(d.checked))}</span>` : "";
  return `<span class="dt-ident"><button type="button" class="linkbtn" data-ident="${esc(k)}"
    title="Ask it again now: open ports, certificate, web page, fingerprint${d.checked ? ` (last asked ${esc(agoS(d.checked))})` : ""}">Identify now</button></span>`;
}
let IDENT_TIMER = null;
function identWatch() {                  // refresh sooner while an answer is on its way
  clearTimeout(IDENT_TIMER);
  if (Object.keys(IDENT).length) IDENT_TIMER = setTimeout(async () => { await refresh(); identWatch(); }, 15_000);
}
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-ident]");
  if (!b) return;
  e.preventDefault();
  const mac = b.dataset.ident;
  b.disabled = true;
  try {
    const [r, j] = await api("api/device/identify", { method: "POST", body: JSON.stringify({ mac }) });
    if (!r.ok) throw new Error(j.error || `error ${r.status}`);
    IDENT[mac] = { asked: j.asked || Math.floor(Date.now() / 1000), at: Date.now() };
    identWatch();
    renderView(LAST_SNAP);
  } catch (err) {
    b.disabled = false;
    b.insertAdjacentHTML("afterend", ` <span class="weak">${esc(err.message || err)}</span>`);
  }
});

// Alike devices (five "Blink-Device", three Espressif gadgets) fold into one row that opens on a click.
// Devices you named yourself are never folded. Off with the "Group alike devices" box (saved per browser).
const groupOn = () => localStorage.getItem("lp-group") !== "0";
const openGroups = new Set();
function likeKey(d) {
  if (d.named || d.this_box) return null;
  if (d.name) {
    // only an ID-like ending is dropped ("echoshow-bf0c…", "Ting-B3-83"), never "Model_3"; same maker too,
    // so two different things sharing a name (a joke name copied to another device) stay apart
    const base = d.name.replace(/[-_ .]?([0-9a-f]{6,}|\d{2,})$/i, "").trim();
    if (base.length >= 3) return { k: `n:${base.toLowerCase()}|${d.vendor || ""}`, label: `<span class="reported">“${esc(base)}${base === d.name ? "" : "…"}”</span>` };
  }
  if (d.hint) return { k: `h:${d.hint}|${d.vendor || ""}`, label: `<span class="guess">Probably ${esc(d.hint)}</span>` };
  if (d.vendor) return { k: `v:${d.vendor}`, label: `Unidentified · ${esc(d.vendor)}` };
  return null;
}
function groupedBody(cols) {
  return (rows, render) => {
    if (!groupOn() || viewState.q) return rows.map(render).join("");
    const keys = rows.map(likeKey), count = {};
    keys.forEach((g) => { if (g) count[g.k] = (count[g.k] || 0) + 1; });
    const done = new Set(), out = [];
    rows.forEach((d, i) => {
      const g = keys[i];
      if (!g || count[g.k] < 2) return out.push(render(d));
      if (done.has(g.k)) return;
      done.add(g.k);
      const members = rows.filter((_, j) => keys[j]?.k === g.k), on = members.filter((m) => m.online).length;
      const open = openGroups.has(g.k), makers = [...new Set(members.map((m) => m.vendor).filter(Boolean))];
      const ips = members.map((m) => m.ip).filter(Boolean).sort((a, b) => ipNum(a) - ipNum(b));
      const last = members.map((m) => tsOf(m.last_seen)).filter(Boolean).sort().pop();
      out.push(`<tr class="dgroup${on ? "" : " off"}" data-group="${esc(g.k)}">
        <td><span class="sdot ${on ? "up" : ""}" title="${on} of ${members.length} online"></span></td>
        <td class="dt-name"><button type="button" class="linkish" data-group="${esc(g.k)}" aria-expanded="${open}">${open ? "▾" : "▸"}</button>
          ${g.label} <span class="chip">×${members.length}</span>
          <div class="dt-sub">${on} of ${members.length} online${makers.length ? ` · ${makers.map(esc).join(", ")}` : ""}${open ? "" : " · click to list them"}</div></td>
        <td class="dt-addr dt-wrap">${ips.slice(0, 4).map(esc).join(", ")}${ips.length > 4 ? " …" : ""}</td>
        <td colspan="${cols - 4}"></td>
        <td class="dt-seen">${last ? esc(ago(new Date(last).toISOString())) : ""}</td></tr>`);
      if (open) out.push(...members.map((m) => render(m).replace(/^<tr class="/, '<tr class="gm ')));
    });
    return out.join("");
  };
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("tr.dgroup, button[data-group]");
  if (!b || e.target.closest("a, [data-rename], [data-ident]")) return;
  const k = b.dataset.group;
  openGroups.has(k) ? openGroups.delete(k) : openGroups.add(k);
  renderView(LAST_SNAP);
});
document.addEventListener("change", (e) => {
  if (e.target.id !== "dg-on") return;
  localStorage.setItem("lp-group", e.target.checked ? "1" : "0");
  renderView(LAST_SNAP);
});

function viewDevices(x) {
  const all = mergedDevices(x);
  const weakAt = -70;
  const test = {
    all: () => true, online: (d) => d.online, offline: (d) => !d.online, new: (d) => d.new,
    wired: (d) => d.link?.type === "wired", wifi: (d) => d.link?.type === "wifi",
    weak: (d) => d.online && d.link?.rssi != null && d.link.rssi < weakAt, unnamed: (d) => !d.name,
  };
  $("#v-filters").querySelectorAll(".chip").forEach((c) => { $("span", c).textContent = all.filter(test[c.dataset.f]).length; });
  const rows = all.filter(test[viewState.filter] || test.all).filter(matches);
  const offline = (d) => (d.online ? 0 : 1);      // online devices are always listed first, even when sorting by a column
  if (!viewState.sort) rows.sort((a, b) => (offline(a) - offline(b)) || ((b.new ? 1 : 0) - (a.new ? 1 : 0)) || (ipNum(a.ip) - ipNum(b.ip)));
  const conn = (d) => (d.link ? linkText({ ...d.link, rssi: null }) : `<span class="help">${x.clients ? "not in router's list" : "connect a router to see"}</span>`);
  $("#v-summary").innerHTML = `<p class="help">${all.filter((d) => d.online).length} online now, ${all.length} seen in total.
    ${x.clients ? "Connection details come from the router." : "Connect your router (admin view) to see wired / 2.4 / 5 GHz and signal for each device."}
    ${canRename() ? "Click ✎ to rename a device, 📍 to say where it is." : "Names and makers come from the device finder (NetAlertX); rename devices there."}</p>
    <p class="help name-key">Plain names are ones you gave · <span class="reported">“quoted”</span> names are what the device or router reports (not confirmed) · <span class="guess">Probably …</span> is the lanpulse machine's guess
      · <label class="dg-toggle"><input type="checkbox" id="dg-on"${groupOn() ? " checked" : ""}> Group alike devices</label></p>
    ${canRename() ? finderPanel(all) : ""}`;
  if (finder()?.live && !FIND_TIMER) FIND_TIMER = setTimeout(finderSweep, 300);   // carry on after a reload
  // fits the page width: guess and maker under the name, MAC under the IP, first/last seen together
  const withUse = rows.some((d) => d.usage), top = maxUsage(rows);
  sortable([
    ["state", "", offline],
    ["name", "Name", (d) => `${sortTier(d)}${sortName(d)}`],
    ["ip", "IP · MAC", (d) => ipNum(d.ip)], ["conn", "Connection", (d) => d.link?.type || ""],
    ["rssi", "Signal", (d) => d.link?.rssi ?? null], ["place", "Place", (d) => placeOf(d).toLowerCase() || null],
    ...(withUse ? [["usage", "Usage", (d) => usageVal(d)]] : []),
    ["last", "Seen", (d) => tsOf(d.last_seen)],
  ], rows, (d) => `<tr class="${d.online ? "" : "off"}">
      <td><span class="sdot ${d.online ? "up" : ""}" title="${d.online ? "online" : "offline"}"></span></td>
      <td class="dt-name" data-tip="${esc(clueText(d))}">${devLabel(d)}${renameBtn(d)} ${d.new ? `<span class="chip warn">new</span>` : ""}${d.this_box ? ` <span class="chip">the lanpulse machine</span>` : ""}
        <div class="dt-sub">${[d.name && d.hint ? `<i>looks like ${esc(d.hint)}</i>` : "", esc(d.vendor || ""),
          d.random_mac ? `<span title="Phones and laptops often use a changing private address">private MAC</span>` : ""].filter(Boolean).join(" · ")}</div>${devClues(d, identBtn(d))}</td>
      <td class="dt-addr">${esc(d.ip || "")}<div class="dt-sub mono">${esc((d.mac || "").toUpperCase())}</div></td>
      <td class="dt-wrap">${conn(d)}</td>
      <td>${d.link?.rssi != null ? `<span class="${d.link.rssi < weakAt ? "weak" : ""}">${Math.round(d.link.rssi)} dBm</span>` : ""}</td>
      <td class="dt-wrap">${esc(placeOf(d))}${placeBtn(d)}</td>
      ${withUse ? `<td class="dt-wrap">${usageHtml(d.usage, top)}</td>` : ""}
      <td class="dt-seen">${esc(d.last_seen ? ago(d.last_seen) : "")}<div class="dt-sub">${d.first_seen ? `first ${esc(ago(d.first_seen))}` : ""}</div></td></tr>`, offline,
    groupedBody(7 + (withUse ? 1 : 0)));
  CSV = { name: "devices",                  // rows is now in the order shown
    head: ["Online", "Name", "Name source", "Looks like", "Maker", "IP", "MAC", "Connection", "Access point", "Band (GHz)", "Signal (dBm)", "Place", "New", "First seen", "Last seen"],
    rows: rows.map((d) => [d.online ? "yes" : "no", d.name || d.hint || "", d.name ? (d.named ? "you" : "reported") : d.hint ? "guess" : "",
      d.name && d.hint ? d.hint : "", d.vendor || "", d.ip || "", (d.mac || "").toUpperCase(), d.link?.type || "", d.link?.node || "",
      d.link?.band ?? "", d.link?.rssi != null ? Math.round(d.link.rssi) : "", placeOf(d), d.new ? "yes" : "", isoOrEmpty(tsOf(d.first_seen)), isoOrEmpty(tsOf(d.last_seen))]) };
}

function viewWifi(x) {
  const wifi = (x.clients || []).filter((c) => c.link?.type === "wifi");
  if (!wifi.length) {
    $("#v-summary").innerHTML = `<p class="warning">No signal data yet. Sign in to the admin view and connect your router: it reports each Wi-Fi device's signal.</p>${nearbyNetworks(x)}`;
    $("#v-table").innerHTML = "";
    return;
  }
  const withSig = wifi.filter((c) => c.online && c.link.rssi != null);   // ratings: connected now (old readings of absent devices don't count)
  const level = (c) => rate(c.link.rssi)?.[1] || "unknown";
  $("#v-filters").querySelectorAll(".chip").forEach((c) => {
    $("span", c).textContent = c.dataset.f === "all" ? wifi.length : c.dataset.f === "online" ? wifi.filter((w) => w.online).length
      : withSig.filter((w) => level(w) === c.dataset.f).length;
  });
  const aps = {};
  for (const c of withSig) {
    const k = c.link.node || "(unknown)";
    (aps[k] ||= []).push(c.link.rssi);
  }
  const apRows = Object.entries(aps).sort((a, b) => b[1].length - a[1].length).map(([n, s]) =>
    `<tr><td>${esc(n)}</td><td>${s.length}</td><td>${Math.round(s.reduce((a, b) => a + b, 0) / s.length)} dBm</td><td>${Math.round(Math.min(...s))} dBm</td></tr>`).join("");
  const counts = RATING.map(([, k, l]) => `<span class="rate ${k}">${l}: ${withSig.filter((c) => level(c) === k).length}</span>`).join(" ");
  const Q = x.wifi_quality || {}, live = x.wifi_live;
  const qa = (c) => Q[(c.mac || "").toUpperCase()];
  const nodes = Object.entries(Q).filter(([k]) => k.startsWith("node:"));
  const nodeRows = nodes.map(([, a]) => `<tr><td>${esc(a.name || "")}</td><td>${spark(a.spark)} ${a.typical} dBm</td><td>${a.low} dBm</td><td>${placeChip(a)}</td></tr>`).join("");
  const liveOn = live?.until && live.until * 1000 > Date.now();
  const liveHtml = !live ? "" : liveOn
    ? `<p class="live-check"><b>Live placement check:</b> asking the router every minute until ${new Date(live.until * 1000).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}. Give each spot about 5 minutes. <button type="button" class="ghost" id="wifi-live" data-stop="1">Stop</button></p>`
    : `<p class="live-check"><button type="button" class="ghost" id="wifi-live">Live placement check</button> <span class="help">Placing a camera or access point? This asks the router every minute for 15 minutes instead of every 5, so you can try a spot and see the result.</span>
       <a class="button ghost" href="${esc(pageHref("walk"))}">Walk test</a> <span class="help">Test speed and signal spot by spot with a phone or laptop.</span></p>`;
  $("#v-summary").innerHTML = `
    <div class="rates"><span class="help">Connected now:</span> ${counts}${(() => { const n = wifi.filter((c) => c.online && c.link.rssi == null).length; return n ? ` <span class="help">${n} not reported</span>` : ""; })()}</div>
    <p class="help"><span class="sdot up"></span> ${wifi.filter((c) => c.online).length} of ${wifi.length} connected to the Wi-Fi now; they're listed first and are the only ones counted in the ratings. Greyed-out rows are offline and show the last signal the router heard.</p>
    <p class="help">Signal as the router hears each device. Excellent −50 dBm or better · Good to −67 · Fair to −70 (video calls OK) · Weak to −80 · Poor below −80.
      For weak devices: move the router more centrally and higher, add a mesh point or access point near them, or use a cable for things that never move.</p>
    <p class="help"><b>Placement</b> judges the last 24 hours, not one reading: how weak the signal regularly gets (dips to), how much it swings, and whether the device dropped off.
      A camera or sensor belongs where it shows <i>Good spot</i>; single bad readings are filtered out. Routers report signal strength only, so this measures the link, not movement in the room.</p>
    ${liveHtml}
    ${Object.keys(aps).length > 1 ? `<details open><summary>By access point</summary><div class="panel"><table><thead><tr><th>Access point</th><th>Devices</th><th>Average</th><th>Weakest</th></tr></thead><tbody>${apRows}</tbody></table></div></details>` : ""}
    ${nodes.length ? `<details open><summary>Mesh backhaul (access point to access point)</summary><div class="panel"><table><thead><tr><th>Access point</th><th>24 h</th><th>Dips to</th><th>Placement</th></tr></thead><tbody>${nodeRows}</tbody></table></div></details>` : ""}
    ${nearbyNetworks(x)}`;
  const lb = $("#wifi-live");
  if (lb) lb.onclick = async () => {
    lb.disabled = true;
    try {
      const [r, j] = await api("api/wifi/live", { method: "POST", body: JSON.stringify(lb.dataset.stop ? { stop: true } : {}) });
      if (r.ok) { x.wifi_live = { ...x.wifi_live, until: j.until }; viewWifi(x); }
      else lb.disabled = false;
    } catch { lb.disabled = false; lb.insertAdjacentHTML("afterend", ` <span class="help">Only works on the lanpulse machine's own dashboard.</span>`); }
  };
  const rows = wifi.filter((c) => viewState.filter === "all" || (viewState.filter === "online" ? c.online : c.online && c.link.rssi != null && level(c) === viewState.filter)).filter(matches);
  const offline = (c) => (c.online ? 0 : 1);
  if (!viewState.sort) rows.sort((a, b) => (offline(a) - offline(b)) || ((a.link.rssi ?? 0) - (b.link.rssi ?? 0)));
  const bar = (r) => {
    if (r == null) return "";
    const p = Math.max(4, Math.min(100, (r + 95) * 100 / 55));
    return `<span class="sigbar"><i class="${rate(r)[1]}" style="width:${p.toFixed(0)}%"></i></span>`;
  };
  const hasBand = wifi.some((c) => c.link.band), hasRate = wifi.some((c) => c.link.rate_mbps);
  sortable([
    ["state", "", offline], ["name", "Device", (c) => c.name || ""], ["ip", "IP address", (c) => ipNum(c.ip)], ["mac", "MAC address", (c) => (c.mac || "").toUpperCase()],
    ["node", "Access point", (c) => c.link.node || ""],
    ...(hasBand ? [["band", "Band", (c) => (c.link.band ? +c.link.band : null)]] : []), ["rssi", "Signal", (c) => c.link.rssi ?? null],
    ["rating", "Rating", (c) => c.link.rssi ?? null], ...(hasRate ? [["rate", "Link speed", (c) => c.link.rate_mbps ?? null]] : []),
    ["typical", "24 h", (c) => qa(c)?.typical ?? null], ["low", "Dips to", (c) => qa(c)?.low ?? null],
    ["place", "Placement", (c) => PLACE_ORDER[qa(c)?.verdict] ?? null],
  ], rows, (c) => {
    const r = rate(c.link.rssi), a = qa(c);
    return `<tr class="${c.online ? "" : "off"}">
      <td><span class="sdot ${c.online ? "up" : ""}" title="${c.online ? "online" : "offline"}"></span></td>
      <td>${esc(c.name || "") || `<span class="help">(no name)</span>`}</td><td>${esc(c.ip || "")}</td><td class="mono">${esc((c.mac || "").toUpperCase())}</td><td>${esc(c.link.node || "")}</td>
      ${hasBand ? `<td>${c.link.band ? `${c.link.band} GHz` : `<span class="help">not reported</span>`}</td>` : ""}
      <td class="sigcell">${bar(c.link.rssi)} ${c.link.rssi != null ? `${Math.round(c.link.rssi)} dBm` : `<span class="help">not reported</span>`}</td>
      <td>${r ? `<span class="rate ${r[1]}">${r[2]}</span>` : ""}</td>${hasRate ? `<td>${c.link.rate_mbps ? `${Math.round(c.link.rate_mbps)} Mbps` : ""}</td>` : ""}
      <td class="sigcell">${a ? `${spark(a.spark)} ${a.typical} dBm` : ""}</td><td>${a ? `${a.low} dBm` : ""}</td><td>${a ? placeChip(a) : ""}</td></tr>`;
  }, offline);
  CSV = { name: "wifi-signal", head: ["Online", "Device", "IP", "MAC", "Access point", "Band (GHz)", "Signal (dBm)", "Rating", "Link speed (Mbps)",
    "Typical 24 h (dBm)", "Dips to (dBm)", "Swing (dB)", "Dropped off (24 h)", "Placement", "Why"],
    rows: rows.map((c) => { const a = qa(c) || {}; return [c.online ? "yes" : "no", c.name || "", c.ip || "", (c.mac || "").toUpperCase(), c.link.node || "", c.link.band ?? "",
      c.link.rssi != null ? Math.round(c.link.rssi) : "", rate(c.link.rssi)?.[2] || "", c.link.rate_mbps ? Math.round(c.link.rate_mbps) : "",
      a.typical ?? "", a.low ?? "", a.swing ?? "", a.gaps ?? "", PLACE[a.verdict] || "", a.reason || ""]; }) };
}

// ---------------------------------------------------------------- Wi-Fi airspace page (?view=airspace)
// Every access point the lanpulse machine's Wi-Fi adapter heard in netcheck's last scan (extras.airspace,
// every 10 minutes): a channel chart per band, then a searchable, sortable table. Built for busy places
// (offices, flats) where dozens of networks share the air; a quiet home shows just its own.
const AS_FILTERS = [["all", "All"], ["yours", "Yours"], ["neighbours", "Neighbours"], ["2.4", "2.4 GHz"], ["5", "5 GHz"], ["6", "6 GHz"], ["open", "Open / old security"]];
const asOpen = (n) => /Open|old/.test(n.security || "");
const AS_TEST = { all: () => true, yours: (n) => n.own, neighbours: (n) => !n.own, "2.4": (n) => n.band === "2.4", 5: (n) => n.band === "5", 6: (n) => n.band === "6", open: asOpen };
const asName = (n) => n.ssid || (n.own_hidden ? "(hidden, yours)" : "(hidden)");
const asMatch = (n) => !viewState.q || [n.ssid, n.bssid, n.security, `ch ${n.channel}`, `${n.band} ghz`, n.own ? "yours" : "neighbour"]
  .some((f) => f && String(f).toLowerCase().includes(viewState.q));

// Where a network's signal sits on its band: the block of 20 MHz channels it occupies (an 80 MHz network on
// channel 36 fills 36-48), in channel numbers (5 MHz apart, so 20 MHz = 4 numbers).
function asSpan(n) {
  const w = n.width_mhz || 20, size = w / 5;
  if (n.band === "2.4") return [n.channel - 2, n.channel + 2 + (w >= 40 ? 4 : 0)];
  const base = n.band === "6" ? 1 : n.channel >= 149 ? 149 : n.channel >= 100 ? 100 : 36;
  const start = base + Math.floor((n.channel - base) / size) * size - 2;
  return [start, start + size];
}

function airspaceChart(band, nets) {
  const W = 760, H = 230, L = 50, R = 12, T = 18, B = 30;
  const spans = nets.map(asSpan);
  let lo, hi, ticks;
  if (band === "2.4") { lo = -1; hi = 15; ticks = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]; }
  else {
    lo = Math.min(...spans.map((s) => s[0])) - 2; hi = Math.max(...spans.map((s) => s[1])) + 2;
    if (hi - lo < 56) { const mid = (hi + lo) / 2; lo = mid - 28; hi = mid + 28; }   // a lone network doesn't fill the chart
    ticks = [...new Set(nets.map((n) => n.channel))].sort((a, b) => a - b);
  }
  const x = (c) => L + ((c - lo) / (hi - lo)) * (W - L - R);
  const y = (dbm) => T + ((-20 - Math.max(-100, Math.min(-20, dbm))) / 80) * (H - T - B);
  const yb = y(-100);
  const grid = [-30, -50, -70, -90].map((d) => `<line class="as-grid" x1="${L}" x2="${W - R}" y1="${y(d)}" y2="${y(d)}"/><text class="as-ax" x="${L - 6}" y="${y(d) + 4}" text-anchor="end">${d}</text>`).join("");
  const xt = ticks.map((c) => `<text class="as-ax" x="${x(c)}" y="${H - 8}" text-anchor="middle">${c}</text>`).join("");
  // weakest first, so strong networks are drawn on top
  const order = nets.map((n, i) => i).sort((a, b) => (nets[a].signal_dbm ?? -100) - (nets[b].signal_dbm ?? -100));
  const marks = order.map((i) => {
    const n = nets[i], [s0, s1] = spans[i], x0 = x(s0), x1 = x(s1), yt = y(n.signal_dbm ?? -100), d = (x1 - x0) * 0.14;
    const path = `M${x0.toFixed(1)} ${yb} Q${(x0 + d).toFixed(1)} ${yt.toFixed(1)} ${(x0 + 2 * d).toFixed(1)} ${yt.toFixed(1)} L${(x1 - 2 * d).toFixed(1)} ${yt.toFixed(1)} Q${(x1 - d).toFixed(1)} ${yt.toFixed(1)} ${x1.toFixed(1)} ${yb}`;
    return `<path class="as-net ${n.own ? "own" : "nb"}" d="${path}" data-i="${n._i}"/>`;
  }).join("");
  // direct labels for the strongest humps. Networks on the same radio (same channels, within 4 dB: a guest or
  // hidden network beside the main one) share one label, "Name +1", named over hidden. A label that would
  // overlap one already placed moves up a line, else it's left to the tooltip and the table.
  const groups = [];
  for (const i of [...order].reverse()) {
    const n = nets[i], g = groups.find((g) => spans[g.i][0] === spans[i][0] && spans[g.i][1] === spans[i][1] && Math.abs((nets[g.i].signal_dbm ?? -100) - (n.signal_dbm ?? -100)) <= 4);
    if (!g) groups.push({ i, names: [asName(n)], named: n.ssid ? i : null });
    else { g.names.push(asName(n)); if (g.named == null && n.ssid) g.named = i; }
  }
  const placed = [], labels = groups.slice(0, 10).map((g) => {
    const i = g.i, n = nets[i], [s0, s1] = spans[i];
    const main = g.named != null ? asName(nets[g.named]) : g.names[0];
    const name = main.slice(0, 22) + (g.names.length > 1 ? ` +${g.names.length - 1}` : ""), w = name.length * 8.2 + 8, cx = x((s0 + s1) / 2);
    for (let k = 0, ly = y(n.signal_dbm ?? -100) - 6; k < 3; k++, ly -= 16) {
      const box = [cx - w / 2, ly - 14, cx + w / 2, ly + 3];
      if (box[1] < 0 || placed.some((b) => box[0] < b[2] && b[0] < box[2] && box[1] < b[3] && b[1] < box[3])) continue;
      placed.push(box);
      return `<text class="as-lbl" x="${cx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle">${esc(name)}</text>`;
    }
    return "";
  }).join("");
  return `<figure class="as-fig"><figcaption>${band} GHz <span class="help">· ${nets.length} access point${nets.length === 1 ? "" : "s"} · channel across, signal up (dBm)</span></figcaption>
    <svg class="as-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${band} GHz channels: ${nets.length} networks">${grid}
      <line class="as-base" x1="${L}" x2="${W - R}" y1="${yb}" y2="${yb}"/>${xt}${marks}${labels}</svg></figure>`;
}

// Laptop scans (wifi-scan.ps1 on a Windows laptop, extras.airspace_reports): a newer adapter hears what the
// lanpulse machine's can't (6 GHz, Wi-Fi 6/7 details). "Heard by" switches the whole page to one of them.
function asSources(x, cur) {
  const reps = x.airspace_reports || [];
  if (!reps.length) return "";
  const b = (id, label, sub) => `<button type="button" class="chip${cur === id ? " on" : ""}" data-asrc="${esc(id)}">${label}${sub ? ` <span>${sub}</span>` : ""}</button>`;
  return `<div class="as-src"><span class="help">Heard by</span>
    ${x.airspace ? b("box", "the lanpulse machine") : ""}${reps.map((r) => b(r.id, esc(r.host), esc(ago(r.generated)))).join("")}</div>`;
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-asrc]");
  if (!b) return;
  viewState.asrc = b.dataset.asrc;
  renderView(LAST_SNAP);
});
function asHelper(open) {
  const host = SESSION ? location.host : "<lanpulse machine address>:8080", base = `${location.protocol}//${host}`;
  const url = `${base}/api/helper/wifi-scan.ps1`;
  const cmd = (extra) => `<div class="as-cmd"><code>${esc(extra ? `& ([scriptblock]::Create((irm ${url}))) ${extra}` : `irm ${url} | iex`)}</code>
    <button type="button" class="ghost small" data-copy="${esc(extra ? `& ([scriptblock]::Create((irm ${url}))) ${extra}` : `irm ${url} | iex`)}">Copy</button></div>`;
  return `<details class="as-helper"${open ? " open" : ""}><summary>Scan from a Windows laptop (hears 6 GHz and Wi-Fi 6/7 if its adapter can)</summary><div class="panel">
    <p>The lanpulse machine's Wi-Fi adapter is older and can't hear everything. A Windows laptop with a newer adapter can scan
      for it and send the result here; nothing is installed, and it only listens.</p>
    <ol>
      <li>On the laptop, on this network, open <b>PowerShell</b> (Start, type <i>PowerShell</i>).</li>
      <li>Paste this and press Enter:${cmd("")}</li>
      <li>The laptop shows up under <b>Heard by</b> on this page within a few seconds.</li>
    </ol>
    <p class="help">To scan every 30 minutes while you're signed in on the laptop (a scheduled task for you only):${cmd("-Every 30")}
      Stop it with:${cmd("-Remove")} Just look without sending anything: ${cmd("-Show")}
      ${SESSION ? `Or <a href="api/helper/wifi-scan.ps1">download the script</a> and run <code>powershell -ExecutionPolicy Bypass -File lanpulse-wifi-scan.ps1</code>.` : ""}
      If Windows refuses the scan, turn on <i>Settings › Privacy &amp; security › Location › Let desktop apps access your location</i>.
      Phones can't do this (Apple and Android don't let web pages or most apps scan); use the <a href="${esc(pageHref("walk"))}">walk test</a> instead.</p>
  </div></details>`;
}
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-copy]");
  if (!b) return;
  try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = "Copied"; }
  catch { b.textContent = "Select and copy it"; }
  setTimeout(() => { b.textContent = "Copy"; }, 2500);
});
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-asforget]");
  if (!b) return;
  if (b.dataset.armed !== "1") { b.dataset.armed = "1"; b.textContent = "Click again to forget it"; return; }
  const [r, j] = await api("api/airspace/report/delete", { method: "POST", body: JSON.stringify({ id: b.dataset.asforget }) });
  if (!r.ok) { b.textContent = j.error || "Couldn't"; return; }
  viewState.asrc = "box";
  setTimeout(refresh, 800);
});

function viewAirspace(x) {
  const reps = x.airspace_reports || [];
  const rep = reps.find((r) => r.id === viewState.asrc) || (!x.airspace ? reps[0] : null);
  const a = rep || x.airspace;
  if (!a || !(a.networks || []).length) {
    $("#v-summary").innerHTML = `<p class="warning">No Wi-Fi scan yet. The lanpulse machine needs a Wi-Fi adapter; it listens to the air every 10 minutes.</p>${asHelper(true)}`;
    $("#v-table").innerHTML = "";
    return;
  }
  const all = a.networks.map((n, i) => ({ ...n, _i: i }));
  $("#v-filters").querySelectorAll(".chip").forEach((c) => {
    const t = AS_TEST[c.dataset.f] || AS_TEST.all, k = all.filter(t).length;
    $("span", c).textContent = k;
    c.hidden = !k && !["all", "yours", "neighbours"].includes(c.dataset.f);   // no 6 GHz / open networks: no chip
  });
  const rows = all.filter(AS_TEST[viewState.filter] || AS_TEST.all).filter(asMatch);
  const mine = all.filter((n) => n.own), nb = all.length - mine.length;
  const msgs = [...(a.problems || []).map((p) => `<li class="weak">${esc(p)}</li>`), ...(a.notes || []).map((p) => `<li>${esc(p)}</li>`)].join("");
  const bands = ["2.4", "5", "6"].filter((b) => rows.some((n) => n.band === b));
  const lvl = { clear: "clear", light: "light", moderate: `<span class="chip warn">moderate</span>`, heavy: `<span class="weak">heavy</span>` };
  const chanRows = (a.channels || []).filter((c) => bands.includes(c.band)).map((c) => `<tr><td>${c.band} GHz</td><td>${c.channel}</td><td>${c.yours ? "★" : ""}</td><td>${c.networks}</td>
    <td>${c.band === "2.4" ? c.overlapping : "–"}</td><td>${c.strongest_dbm != null ? `${Math.round(c.strongest_dbm)} dBm` : ""}</td><td>${c.utilisation_pct != null ? `${c.utilisation_pct}%` : ""}</td><td>${lvl[c.congestion] || esc(c.congestion || "")}</td></tr>`).join("");
  const ssidRows = (a.ssids || []).map((s) => `<tr><td>${s.own ? "★" : ""}</td><td>${esc(s.ssid)}</td><td>${s.access_points}</td><td>${esc(s.bands.map((b) => `${b} GHz`).join(", "))}</td>
    <td>${esc(s.channels.join("  "))}</td><td>${s.strongest_dbm != null ? `${Math.round(s.strongest_dbm)} dBm` : ""}</td><td>${s.security.map((t) => (/Open|old/.test(t) ? `<span class="weak">${esc(t)}</span>` : esc(t))).join(", ")}</td></tr>`).join("");
  const when = x.netcheck?.generated ? `Scanned ${esc(ago(x.netcheck.generated))}` : "Last scan";
  const c = rep?.connected;
  const by = rep
    ? `Scanned ${esc(ago(rep.generated))} by <b>${esc(rep.host)}</b>'s Wi-Fi adapter (${esc(rep.adapter || "?")}), from wherever the laptop was then; heard ${esc((a.adapter_bands || []).join(" / "))} GHz.
       ${c ? `It was connected to ${esc(c.ssid || "?")}${c.band ? ` on ${esc(c.band)} GHz channel ${c.channel}` : ""}${c.signal_dbm != null ? `, ${Math.round(c.signal_dbm)} dBm` : ""}${c.phy ? `, ${esc(c.phy)}` : ""}${c.rx_mbps ? `, ${c.rx_mbps} Mbps link` : ""}.` : ""}
       ${rep.only_here ? `<b>${rep.only_here}</b> of these the lanpulse machine doesn't hear (marked below).` : ""}`
    : `${when} by the lanpulse machine's own Wi-Fi adapter (${esc(a.interface || "?")}, hears ${esc((a.adapter_bands || []).join(" / "))} GHz), from where it sits; it scans every 10 minutes.`;
  $("#v-summary").innerHTML = `${asSources(x, rep ? rep.id : "box")}
    <p><b>${all.length} access point${all.length === 1 ? "" : "s"} heard:</b> ${mine.length} yours, ${nb} neighbouring, ${(a.ssids || []).length} network name${(a.ssids || []).length === 1 ? "" : "s"}${a.hidden_count ? `, ${a.hidden_count} hidden` : ""}.</p>
    <p class="help">${by}
      ★ = your network${a.own_ssids?.length ? ` (${esc(a.own_ssids.join(", "))})` : ""}. On 2.4 GHz only channels 1, 6 and 11 don't overlap each other.
      ${rep && SESSION?.signed_in ? `<button type="button" class="ghost small" data-asforget="${esc(rep.id)}">Forget this laptop's scan</button>` : ""}</p>
    ${msgs ? `<ul class="facts">${msgs}</ul>` : ""}
    ${rows.length ? `<div class="as-legend"><span><i class="own"></i>Yours</span><span><i class="nb"></i>Neighbours</span><span class="help">Each hump is one access point: as wide as the channels it uses, as tall as its signal here. Hover one for details.</span></div>
      <div class="as-charts">${bands.map((b) => airspaceChart(b, rows.filter((n) => n.band === b))).join("")}</div>` : ""}
    ${chanRows ? `<details${(a.channels || []).length > 6 ? " open" : ""}><summary>Channels (${(a.channels || []).filter((c) => bands.includes(c.band)).length} in use)</summary><div class="panel"><div class="scroll"><table><thead><tr><th>Band</th><th>Channel</th><th>Yours</th><th>Networks</th><th>Overlapping</th><th>Strongest</th><th>Airtime used</th><th>Congestion</th></tr></thead><tbody>${chanRows}</tbody></table></div>
      <p class="help">Airtime % is reported by some access points; otherwise congestion is estimated from the networks heard.</p></div></details>` : ""}
    ${ssidRows ? `<details><summary>Network names (${(a.ssids || []).length})</summary><div class="panel"><div class="scroll"><table><thead><tr><th></th><th>Name</th><th>Access points</th><th>Bands</th><th>Channels</th><th>Strongest</th><th>Security</th></tr></thead><tbody>${ssidRows}</tbody></table></div></div></details>` : ""}
    ${asHelper(false)}
    <h3 class="as-h">Every access point heard</h3>`;
  // hover: one tooltip for every hump
  const tip = $("#as-tip") || document.body.appendChild(Object.assign(document.createElement("div"), { id: "as-tip", className: "as-tip", hidden: true }));
  $("#v-summary").querySelectorAll(".as-net").forEach((p) => {
    p.addEventListener("pointermove", (e) => {
      const n = all[+p.dataset.i];
      tip.innerHTML = `<b>${esc(asName(n))}</b>${n.own ? " ★ yours" : ""}<br><span class="mono">${esc((n.bssid || "").toUpperCase())}</span><br>
        ${n.band} GHz · channel ${n.channel}${n.width_mhz ? ` · ${n.width_mhz} MHz` : ""}<br>Signal ${n.signal_dbm != null ? `${Math.round(n.signal_dbm)} dBm` : "?"} · ${esc(n.security || "")}
        ${n.stations != null ? `<br>${n.stations} client${n.stations === 1 ? "" : "s"}` : ""}${n.utilisation_pct != null ? `${n.stations != null ? " · " : "<br>"}${n.utilisation_pct}% airtime` : ""}`;
      tip.hidden = false;
      const r = tip.getBoundingClientRect();
      tip.style.left = `${Math.min(innerWidth - r.width - 8, e.clientX + 14)}px`;
      tip.style.top = `${Math.max(8, e.clientY - r.height - 10)}px`;
      p.classList.add("hot");
    });
    p.addEventListener("pointerleave", () => { tip.hidden = true; p.classList.remove("hot"); });
  });
  const sig = (v) => {
    if (v == null) return "";
    const r = rate(v), w = Math.max(4, Math.min(100, (v + 95) * 100 / 55));
    return `<span class="sigbar"><i class="${r ? r[1] : ""}" style="width:${w.toFixed(0)}%"></i></span> ${Math.round(v)} dBm`;
  };
  if (!viewState.sort) rows.sort((p, q) => ((p.own ? 0 : 1) - (q.own ? 0 : 1)) || ((q.signal_dbm ?? -100) - (p.signal_dbm ?? -100)));
  sortable([
    ["own", "", (n) => (n.own ? 0 : 1)], ["ssid", "Network", (n) => asName(n).toLowerCase()], ["bssid", "Access point", (n) => (n.bssid || "").toUpperCase()],
    ["band", "Band", (n) => +n.band], ["ch", "Ch", (n) => n.channel], ["width", "Width", (n) => n.width_mhz ?? null],
    ["sig", "Signal", (n) => n.signal_dbm ?? null], ["sta", "Clients", (n) => n.stations ?? null], ["util", "Airtime", (n) => n.utilisation_pct ?? null],
    ["sec", "Security", (n) => n.security || ""], ...(rep ? [["phy", "Wi-Fi", (n) => n.phy || ""]] : []),
  ], rows, (n) => `<tr><td>${n.own ? "★" : ""}</td><td>${n.ssid ? esc(n.ssid) : `<span class="help">${esc(asName(n))}</span>`}${n.own_extra && n.ssid ? ` <span class="help">(guest/extra)</span>` : ""}${n.only_here ? ` <span class="chip warn" title="The lanpulse machine's own adapter doesn't hear this one">not heard by the lanpulse machine</span>` : ""}</td>
    <td class="mono">${esc((n.bssid || "").toUpperCase())}</td><td>${esc(n.band)} GHz</td><td>${n.channel}</td><td>${n.width_mhz ? `${n.width_mhz} MHz` : ""}</td>
    <td class="sigcell">${sig(n.signal_dbm)}</td><td>${n.stations ?? ""}</td><td>${n.utilisation_pct != null ? `${n.utilisation_pct}%` : ""}</td>
    <td>${asOpen(n) ? `<span class="weak">${esc(n.security)}</span>` : esc(n.security || "")}</td>${rep ? `<td>${esc(n.phy || "")}</td>` : ""}</tr>`);
  CSV = { name: rep ? `wifi-airspace-${rep.host}` : "wifi-airspace", head: ["Yours", "Network", "Access point", "Band (GHz)", "Channel", "Width (MHz)", "Signal (dBm)", "Clients", "Airtime (%)", "Security", "Wi-Fi", "Heard by"],
    rows: rows.map((n) => [n.own ? "yes" : "", n.ssid || asName(n), (n.bssid || "").toUpperCase(), n.band, n.channel, n.width_mhz ?? "",
      n.signal_dbm != null ? Math.round(n.signal_dbm) : "", n.stations ?? "", n.utilisation_pct ?? "", n.security || "", n.phy || "", rep ? rep.host : "lanpulse machine"]) };
}

// Nearby networks: every access point the lanpulse machine's own Wi-Fi adapter heard in netcheck's
// last airspace scan (extras.airspace, every 10 min). Yours first, then the strongest neighbours.
function nearbyNetworks(x) {
  const a = x.airspace;
  if (!a || !(a.networks || []).length) return "";
  const nets = a.networks, mine = nets.filter((n) => n.own), others = nets.length - mine.length;
  const sig = (v) => {
    if (v == null) return "";
    const r = rate(v), p = Math.max(4, Math.min(100, (v + 95) * 100 / 55));
    return `<span class="sigbar"><i class="${r ? r[1] : ""}" style="width:${p.toFixed(0)}%"></i></span> ${Math.round(v)} dBm`;
  };
  const sec = (s) => (/Open|old/.test(s || "") ? `<span class="weak">${esc(s)}</span>` : esc(s || ""));
  const name = (n) => n.ssid ? esc(n.ssid) + (n.own_extra ? ` <span class="help">(guest/extra)</span>` : "")
    : `<span class="help">${n.own_hidden ? "(hidden, yours)" : "(hidden)"}</span>`;
  const rows = nets.map((n) => `<tr><td>${n.own ? "★" : ""}</td><td>${name(n)}</td><td class="mono">${esc((n.bssid || "").toUpperCase())}</td>
    <td>${esc(n.band)} GHz</td><td>${n.channel}</td><td>${n.width_mhz ? `${n.width_mhz} MHz` : ""}</td><td class="sigcell">${sig(n.signal_dbm)}</td>
    <td>${n.stations ?? ""}</td><td>${n.utilisation_pct != null ? `${n.utilisation_pct}%` : ""}</td><td>${sec(n.security)}</td></tr>`).join("");
  const msgs = [...(a.problems || []).map((p) => `<li class="weak">${esc(p)}</li>`), ...(a.notes || []).map((p) => `<li>${esc(p)}</li>`)].join("");
  const when = x.netcheck?.generated ? `, scanned ${ago(x.netcheck.generated)}` : "";
  return `<details open><summary>Nearby networks (${mine.length} yours, ${others} neighbouring)</summary><div class="panel">
    <p><a class="button ghost" href="${pageHref("airspace")}">Open the Wi-Fi airspace page: channel chart, search, CSV</a></p>
    <p class="help">What the lanpulse machine's own Wi-Fi adapter (${esc(a.interface || "?")}) hears from where it sits${esc(when)}. ★ = your network.
      Clients and airtime are reported by some access points only. Open networks with no password are flagged: a smart speaker or camera broadcasting one has usually lost its Wi-Fi settings.</p>
    ${msgs ? `<ul class="facts">${msgs}</ul>` : ""}
    <div class="scroll"><table><thead><tr><th></th><th>Network</th><th>Access point</th><th>Band</th><th>Ch</th><th>Width</th><th>Signal</th><th>Clients</th><th>Airtime</th><th>Security</th></tr></thead>
    <tbody>${rows}</tbody></table></div></div></details>`;
}

// Placement figures from collector/wifiquality.py (extras.wifi_quality): 24 h verdict + sparkline.
const PLACE = { good: "Good spot", ok: "OK", poor: "Poor spot", learning: "Learning" };
const PLACE_ORDER = { poor: 0, ok: 1, good: 2, learning: 3 };
const placeChip = (a) => `<span class="rate ${{ good: "good", ok: "fair", poor: "poor" }[a.verdict] || "unknown"}" title="${esc(a.reason || "")}">${PLACE[a.verdict] || ""}</span>
  <span class="help place-why">${esc(a.reason || "")}</span>`;
function spark(v) {
  if (!v || !v.some((y) => y != null)) return "";
  // scaled to each device's own range (at least 12 dB tall) so swings and dips show; dashed line = −70 dBm
  const W = 96, H = 24, ys = v.filter((y) => y != null), step = W / (v.length - 1);
  let lo = Math.min(...ys) - 1, hi = Math.max(...ys) + 1;
  if (hi - lo < 12) { const m = (hi + lo) / 2; lo = m - 6; hi = m + 6; }
  const yOf = (y) => (H - 1 - ((y - lo) / (hi - lo)) * (H - 2)).toFixed(1);
  let d = "", pen = false;
  v.forEach((y, i) => { if (y == null) { pen = false; return; } d += `${pen ? "L" : "M"}${(i * step).toFixed(1)} ${yOf(y)} `; pen = true; });
  const ref = -70 > lo && -70 < hi ? `<line x1="0" x2="${W}" y1="${yOf(-70)}" y2="${yOf(-70)}" class="spark-ref"/>` : "";
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"><title>Last 24 h: ${Math.round(Math.min(...ys))} to ${Math.round(Math.max(...ys))} dBm</title>${ref}<path d="${d}"/></svg>`;
}

// ---------------------------------------------------------------- Network diagram page (?view=diagram)
// Internet -> router -> switches / access points -> devices, drawn from what the router adapter, the device finder
// and the network checks report. Solid lines are cables, dashed lines are Wi-Fi. Nested lists, so it reads in order
// without the lines too.
const MAP = { offline: false, model: null };

// Link from a detail page to another one, optionally with its search, filter or tool filled in; keeps the way back to the wall screen
function pageHref(view, extra = {}) {
  const p = new URLSearchParams(viewHref(view).slice(3));
  if (FROM_KIOSK_VIEW) p.set("from", "kiosk");
  for (const [k, v] of Object.entries(extra)) if (v) p.set(k, v);
  return `./?${p}`;
}

// Details of whatever was clicked in the diagram, with links to the same thing on the other pages
function mapDetails(title, rows, links) {
  $("#item-body").innerHTML = `<h2>${title}</h2>
    <table class="item-table"><tbody>${rows.filter(([, v]) => v).map(([k, v]) => `<tr><th>${k}</th><td>${v}</td></tr>`).join("")}</tbody></table>
    <p class="nd-links">${links.filter(Boolean).map(([label, view, extra]) => `<a class="button ghost" href="${esc(pageHref(view, extra))}">${label}</a>`).join("")}</p>`;
  const d = $("#item-dialog");
  if (!d.open) d.showModal();
}
const dbmText = (v) => (v == null ? "" : `<span class="${v < WEAK_RSSI ? "weak" : ""}">${rate(v)[2]}, ${Math.round(v)} dBm</span>`);

function openMapDevice(d, x) {
  const l = d.link || {}, q = (x.wifi_quality || {})[(d.mac || "").toUpperCase()], find = (d.mac || d.ip || "").toLowerCase();
  mapDetails(`${devLabel(d)}${d.new ? ` <span class="chip warn">new</span>` : ""}`, [
    ["Status", d.online ? "Online" : `Offline${d.last_seen ? `, last seen ${esc(ago(d.last_seen))}` : ""}`],
    ["IP address", d.ip && `<span class="mono">${esc(d.ip)}</span>`],
    ["MAC address", d.mac && `<span class="mono">${esc(d.mac.toUpperCase())}</span>${d.random_mac ? " (private, changes)" : ""}`],
    ["Maker", esc(d.vendor || "")],
    ["Looks like", d.hint && esc(d.hint)],
    ["Connection", d.link ? linkText({ ...l, rssi: null }) : "Not reported by the router"],
    ["Signal now", dbmText(l.rssi)],
    ["Place", (placeOf(d) ? `📍 ${esc(placeOf(d))}` : canPlace() ? `<span class="help">not set</span>` : "") + placeBtn(d)],
    ["Signal, last 24 h", q && q.typical != null && `usually ${Math.round(q.typical)} dBm, lowest ${Math.round(q.low)} dBm${q.reason ? ` (${esc(q.reason)})` : ""}`],
    ["First seen", d.first_seen && esc(ago(d.first_seen))],
    ["Clues", (d.clues || []).map(esc).join("<br>")],
  ], [
    l.type === "wifi" && ["Wi-Fi signal", "wifi", { q: find }],
    ["On the Devices page", "devices", { show: "all", q: find }],
    d.ip && ["Ping it", "tools", { tool: "ping", target: d.ip }],
  ]);
}

function openMapNode(n, m) {
  const up = n === m.root ? m.x.uplink : null, b = n.backhaul, on = n.devices.filter((d) => d.online), by = (t) => on.filter((d) => d.link?.type === t).length;
  mapDetails(esc(n.name), [
    ["Type", ROLE[n.role] || "Network equipment"],
    ["Status", n.online === false ? `<span class="weak">Not responding</span>` : "Working"],
    ["Model", esc(n.model || "")],
    ["IP address", n.ip && `<span class="mono">${esc(n.ip)}</span>`],
    ["MAC address", n.mac && `<span class="mono">${esc(n.mac.toUpperCase())}</span>`],
    ["Firmware", esc(n.firmware || "")],
    ["Running for", up?.uptime_s != null && up.model && n.model && up.model.includes(n.model) && `${(up.uptime_s / 86400).toFixed(1)} days`],
    ["Connected to", b && linkText(b)],
    ["Devices online", `${on.length}${on.length ? ` (${[by("wired") && `${by("wired")} by cable`, by("wifi") && `${by("wifi")} by Wi-Fi`].filter(Boolean).join(", ") || "connection not known"})` : ""}`],
  ], [
    by("wifi") > 0 && ["Wi-Fi signal", "wifi", { q: m.nodes.length > 1 ? n.name.toLowerCase() : "" }],
    by("wired") > 0 && ["Wired devices", "devices", { show: "wired", q: m.nodes.length > 1 ? n.name.toLowerCase() : "" }],
    n === m.root && m.x.history && ["History", "history", { q: "router" }],
    n.ip && ["Ping it", "tools", { tool: "ping", target: n.ip }],
  ]);
}

function openMapInternet(m) {
  const x = m.x, e = x.exposure || {}, u = e.upnp || {}, sp = (x.speed?.history || []).filter((s) => s.ok).pop(), net = m.status(/^internet( connection)?$/i);
  mapDetails("Internet", [
    ["Status", net === "down" ? `<span class="weak">Not responding</span>` : net === "up" ? "Working" : ""],
    ["Provider", esc(x.uplink?.provider || sp?.isp || "")],
    ["Public address", e.public_ip && `<span class="mono">${esc(e.public_ip)}</span>`],
    ["Cellular signal", (x.uplink?.cells || []).map((c) => esc([c.tech, (c.bands || []).join(" "), c.bars != null && `${Math.round(c.bars)} bars`, c.rsrp != null && `RSRP ${c.rsrp} dBm`, c.sinr != null && `SINR ${c.sinr} dB`, c.quality].filter(Boolean).join(", "))).join("<br>")],
    ["Last speed test", sp && `${Math.round(sp.down_mbps)} down / ${Math.round(sp.up_mbps)} up Mbps, ${Math.round(sp.ping_ms)} ms, ${esc(ago(sp.at))}`],
    ["Router layout", esc(e.nat || "")],
    ["Ports opened by devices", u.available === false ? "UPnP is off or not answering" : u.available ? `${(u.mappings || []).length}` : ""],
    ["DNS servers", (x.dns_servers || []).map((s) => `<span class="mono">${esc(s)}</span>`).join("<br>")],
  ], [
    x.history && ["History", "history", { q: "internet" }],
    ["Trace the route", "tools", { tool: "traceroute", target: "example.com" }],
  ]);
}


function mapModel(snap) {
  const x = snap.extras || {}, core = (snap.groups || []).filter((g) => CORE_GROUPS.includes(g.name)).flatMap((g) => g.items);
  const status = (re) => core.find((i) => re.test(i.name))?.status;
  const gw = x.netcheck?.gateway || x.network?.gateway || null;
  const nodes = (x.topology?.nodes || []).map((n) => ({ ...n, kids: [], devices: [] }));
  let root = nodes.find((n) => n.role === "router" && n.ip === gw) || nodes.find((n) => n.role === "router");
  if (!root) { root = { name: "Router", role: "router", ip: gw, online: status(/^router$/i) !== "down", kids: [], devices: [] }; nodes.unshift(root); }
  const byName = new Map(nodes.map((n) => [n.name, n]));
  // attach every other box to its parent; an unknown parent or a loop falls back to the router
  for (const n of nodes) {
    if (n === root) continue;
    let p = byName.get(n.backhaul?.parent) || root;
    for (let a = p, seen = new Set([n]); a && a !== root; a = byName.get(a.backhaul?.parent)) {
      if (seen.has(a)) { p = root; break; }
      seen.add(a);
    }
    p.kids.push(n);
  }
  const own = new Set(nodes.flatMap((n) => [n.mac, n.ip]).filter(Boolean).map((s) => s.toUpperCase()));
  const boxIps = new Set((x.box?.ips || []).map((i) => i.ip));
  const all = mergedDevices(x).filter((d) => !own.has((d.mac || "").toUpperCase()) && !own.has((d.ip || "").toUpperCase()));
  for (const d of all) {
    d.this_box = d.this_box || boxIps.has(d.ip);
    (byName.get(d.link?.node) || root).devices.push(d);
  }
  return { x, root, nodes, all, live: all.filter((d) => d.online), status };
}

const ROLE = { router: "Router", switch: "Switch", ap: "Access point", node: "Mesh point" };
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;

// What the picture shows, in a few sentences
function mapSummary(m) {
  const { x, root, nodes, live } = m, out = [];
  const isp = coreFacts({ name: "Internet" }, x)[1].find((f) => f !== x.exposure?.public_ip);
  out.push(`This network reaches the internet through <b>${esc(isp || "its internet provider")}</b>${x.uplink?.kind === "cellular" ? " over a cellular (4G/5G) link" : ""}.`);
  out.push(`The router${root.model ? `, <b>${esc(root.model)}</b>` : ""}${root.ip ? ` at <b class="mono">${esc(root.ip)}</b>` : ""}${root.model ? "," : ""} joins everything here to it.`);
  const extra = nodes.filter((n) => n !== root);
  if (extra.length) {
    const c = {};
    extra.forEach((n) => { const r = (ROLE[n.role] || "Other box").toLowerCase(); c[r] = (c[r] || 0) + 1; });
    out.push(`It is extended by ${Object.entries(c).map(([r, n]) => plural(n, r, /switch$/.test(r) ? r + "es" : /box$/.test(r) ? r + "es" : r + "s")).join(", ")}.`);
  }
  const wired = live.filter((d) => d.link?.type === "wired").length, wifi = live.filter((d) => d.link?.type === "wifi").length, other = live.length - wired - wifi;
  const ssid = (x.airspace?.own_ssids || []).filter(Boolean);
  const parts = [wired && `${wired} by cable`, wifi && `${wifi} by Wi-Fi`, other && `${other} whose connection isn't known`].filter(Boolean);
  out.push(`<b>${plural(live.length, "device")}</b> ${live.length === 1 ? "is" : "are"} online${parts.length ? `: ${parts.join(", ")}` : ""}.${ssid.length ? ` Wi-Fi name: <b>${ssid.map(esc).join("</b>, <b>")}</b>.` : ""}`);
  const dns = x.dns_servers || [];
  if (dns.length) out.push(dns[0] === root.ip ? "Devices' name lookups (DNS) are answered by the router." : `Name lookups (DNS) go to <span class="mono">${dns.map(esc).join(", ")}</span>.`);
  if (x.exposure?.nat) out.push(`${esc(x.exposure.nat)}.`);
  return out.join(" ");
}

function mapDevice(d) {
  const l = d.link || {}, r = l.type === "wifi" ? rate(l.rssi) : null;
  const how = [l.type === "wifi" && l.band ? `${esc(l.band)} GHz` : "", l.rssi != null ? `<a class="${l.rssi < WEAK_RSSI ? "weak" : ""}" href="${esc(pageHref("wifi", { q: (d.mac || d.ip || "").toLowerCase() }))}" title="See its signal on the Wi-Fi page">${r ? r[2] + ", " : ""}${Math.round(l.rssi)} dBm</a>` : "",
    !d.online ? "offline" : "", placeOf(d) ? `📍 ${esc(placeOf(d))}` : ""].filter(Boolean).join(" · ");
  return `<li class="nd-dev nd-hit${d.online ? "" : " off"}"><span class="sdot ${d.online ? "up" : ""}"></span>
    <span class="nd-name"><button type="button" class="nd-open" data-dev="${esc((d.mac || d.ip || "").toUpperCase())}">${devLabel(d)}</button>${d.this_box ? ` <span class="chip">the lanpulse machine</span>` : ""}${d.new ? ` <span class="chip warn">new</span>` : ""}</span>
    <span class="nd-ip mono">${esc(d.ip || "")}</span>${how ? `<span class="nd-how">${how}</span>` : ""}</li>`;
}

function mapGroup(label, cls, list, href) {
  if (!list.length) return "";
  const ip = (s) => (s || "").split(".").reduce((a, n) => a * 256 + (+n || 0), 0);
  list.sort((a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0) || ip(a.ip) - ip(b.ip));
  return `<li class="nd ${cls}"><div class="nd-box nd-group"><h3><a href="${esc(href)}">${label} ↗</a><span>${plural(list.length, "device")}</span></h3><ul class="nd-devs">${list.map(mapDevice).join("")}</ul></div></li>`;
}

function mapNode(n, depth = 0) {
  const show = n.devices.filter((d) => MAP.offline || d.online), of = (t) => show.filter((d) => d.link?.type === t);
  const q = MAP.model.nodes.length > 1 ? n.name.toLowerCase() : "";          // several boxes: only this one's devices
  const kids = n.kids.map((k) => mapNode(k, depth + 1)).join("")
    + mapGroup("By cable", "cable", of("wired"), pageHref("devices", { show: "wired", q })) + mapGroup("By Wi-Fi", "air", of("wifi"), pageHref("wifi", { q }))
    + mapGroup("Connection not known", "unk", show.filter((d) => !["wired", "wifi"].includes(d.link?.type)), pageHref("devices"));
  const b = n.backhaul, via = b ? `<span class="nd-via">${b.type === "wifi" ? "Wi-Fi link" : "Cable"}${b.band ? ` · ${esc(b.band)} GHz` : ""}${b.rssi != null ? ` · <span class="${b.rssi < WEAK_RSSI ? "weak" : ""}">${Math.round(b.rssi)} dBm</span>` : ""}${b.rate_mbps ? ` · ${Math.round(b.rate_mbps)} Mbps` : ""}</span>` : "";
  return `<li class="nd ${depth && b?.type === "wifi" ? "air" : "cable"}"><div class="nd-box nd-hit nd-equip ${n.online === false ? "down" : "up"}">
      <span class="nd-role">${ROLE[n.role] || "Network equipment"}</span><b><button type="button" class="nd-open" data-node="${MAP.model.nodes.indexOf(n)}">${esc(n.name)}</button></b>
      ${n.model && !n.name.includes(n.model) ? `<span>${esc(n.model)}</span>` : ""}${n.ip ? `<span class="mono">${esc(n.ip)}</span>` : ""}
      ${via}${n.online === false ? `<span class="weak">not responding</span>` : ""}</div>${kids ? `<ul class="nd-kids">${kids}</ul>` : ""}</li>`;
}

function viewDiagram(snap) {
  const v = $("#view"), m = MAP.model = mapModel(snap), x = m.x;
  if (!v.dataset.built) {
    v.dataset.built = "diagram";
    const back = FROM_KIOSK_VIEW ? `<a class="button" href="./?kiosk">← Back to wall screen</a>` : `<a class="button ghost" href="${dashboardHref()}">← Dashboard</a>`;
    v.innerHTML = `<div class="view-bar">${back}<label class="nd-opt"><input type="checkbox" id="nd-off"> Show offline devices</label>
        <span class="nd-key"><i class="cable"></i>Cable <i class="air"></i>Wi-Fi<span id="nd-unk" hidden> <i class="unk"></i>Not known</span></span></div>
      <p id="nd-text" class="nd-text"></p><div id="nd-map" class="nd-scroll"></div>
      ${FROM_KIOSK_VIEW ? `<p class="help">Returns to the wall screen by itself after 5 minutes without use.</p>` : ""}`;
    $("#nd-off").addEventListener("change", (e) => { MAP.offline = e.target.checked; viewDiagram(LAST_SNAP); });
    $("#nd-map").addEventListener("click", (e) => {
      const b = e.target.closest(".nd-open"), m = MAP.model;
      if (!b) return;
      if (b.dataset.net) return openMapInternet(m);
      if (b.dataset.node) return openMapNode(m.nodes[+b.dataset.node], m);
      const d = m.all.find((d) => (d.mac || d.ip || "").toUpperCase() === b.dataset.dev);
      if (d) openMapDevice(d, m.x);
    });
    toolsKioskReturn();
  }
  const [addr, isp] = [x.exposure?.public_ip, coreFacts({ name: "Internet" }, x)[1].find((f) => f !== x.exposure?.public_ip)];
  const cell = (x.uplink?.cells || [])[0], sp = (x.speed?.history || []).filter((s) => s.ok).pop(), net = m.status(/^internet( connection)?$/i);
  const html = `<ul class="nd-root"><li class="nd"><div class="nd-box nd-hit nd-net ${net === "down" ? "down" : "up"}">
      <span class="nd-role">Internet</span><b><button type="button" class="nd-open" data-net="1">${esc(isp || "Internet provider")}</button></b>${addr ? `<span class="mono">${esc(addr)}</span>` : ""}
      ${cell ? `<span>${esc(cell.tech || "")}${cell.bars != null ? `, ${Math.round(cell.bars)} bars` : ""}${cell.quality ? ` (${esc(cell.quality)})` : ""}</span>` : ""}
      ${sp ? `<span>${Math.round(sp.down_mbps)} down / ${Math.round(sp.up_mbps)} up Mbps</span>` : ""}${net === "down" ? `<span class="weak">not responding</span>` : ""}</div>
      <ul class="nd-kids">${mapNode(m.root)}</ul></li></ul>
    ${x.topology ? "" : `<p class="help">Sign in to the router in the admin view to see which devices use cable or Wi-Fi, and any switches and access points. Until then every device is drawn on the router.</p>`}`;
  const text = mapSummary(m), map = $("#nd-map");
  $("#nd-unk").hidden = !html.includes('class="nd unk"');
  if ($("#nd-text").dataset.html !== text) { $("#nd-text").innerHTML = text; $("#nd-text").dataset.html = text; }
  if (map.dataset.html !== html) { map.innerHTML = html; map.dataset.html = html; }       // unchanged: keep scroll and selection
}

// ---------------------------------------------------------------- Tools page (?view=tools)
// Hands-on tests run by the lanpulse machine itself (collector/tools.py on the lanpulse machine, through the signed-in API):
// ping, traceroute, DNS lookups, the ARP table and more. Output streams in while a test runs.
const TOOL_DEFS = [
  { id: "ping", name: "Ping", what: "Does it answer, and how fast?", target: "host", opts: ["count", "family"] },
  { id: "traceroute", name: "Traceroute", what: "The route (hops) to an address", target: "host", opts: ["names", "family"] },
  { id: "mtr", name: "MTR", what: "Traceroute that pings every hop: shows where loss starts", target: "host", opts: ["count", "names", "family"] },
  { id: "nslookup", name: "nslookup", what: "Look up a name or address", target: "name", opts: ["type", "server"] },
  { id: "dig", name: "dig", what: "Detailed DNS lookup", target: "name", opts: ["type", "server", "short", "trace"] },
  { id: "neighbours", name: "ARP table", what: "Addresses the lanpulse machine has talked to, with their MACs", target: null, opts: ["nfamily"] },
  { id: "arpscan", name: "ARP scan", what: "Ask every address on the network who is there", target: null, opts: [] },
  { id: "ports", name: "Port check", what: "Which TCP ports answer on a device", target: "host", opts: ["ports", "family"] },
  { id: "nmap", name: "nmap", what: "Port scan that names the services", target: "host", opts: ["versions", "family"] },
  { id: "tls", name: "TLS ciphers", what: "TLS versions and ciphers a server accepts, graded (nmap)", target: "host", opts: ["tlsports", "family"] },
  { id: "whois", name: "whois", what: "Who a domain or IP address is registered to", target: "name", opts: [] },
  { id: "http", name: "Web check", what: "Fetch a web page: status, redirects, timings", target: "url", opts: ["follow", "insecure"] },
  { id: "addresses", name: "Machine addresses", what: "The lanpulse machine's own addresses, routes and DNS servers", target: null, opts: [] },
  { id: "wake", name: "Wake-on-LAN", what: "Wake a sleeping computer by its MAC", target: "mac", opts: [] },
];
const TOOL_TARGET = {
  host: ["Address or name", "e.g. 192.168.1.1 or example.com"],
  name: ["Name or address", "e.g. example.com, or an IP for a reverse lookup"],
  url: ["Web address", "e.g. http://192.168.1.1 or https://example.com"],
  mac: ["MAC address", "e.g. 3c:22:fb:12:34:56"],
};
const DNS_TYPES = ["A", "AAAA", "MX", "TXT", "NS", "CNAME", "SOA", "PTR", "SRV", "CAA", "ANY"];
const TOOLS = { tool: params.get("tool") || "ping", runs: [], avail: null, authKey: null };

function toolOpt(o, d) {
  const fam = `<label class="opt">IP version <select name="family"><option value="">Any</option><option value="4">IPv4</option><option value="6">IPv6</option></select></label>`;
  return {
    count: `<label class="opt">${d.id === "mtr" ? "Rounds" : "Count"} <input name="count" type="number" min="${d.id === "mtr" ? 3 : 1}" max="${d.id === "mtr" ? 30 : 50}" value="${d.id === "mtr" ? 10 : 4}"></label>`,
    family: fam,
    nfamily: `<label class="opt">Show <select name="family"><option value="4">IPv4 (ARP)</option><option value="6">IPv6 (neighbours)</option><option value="all">Both</option></select></label>`,
    names: `<label class="opt check"><input name="names" type="checkbox" checked> Show hop names</label>`,
    type: `<label class="opt">Record <select name="type">${DNS_TYPES.map((t) => `<option>${t}</option>`).join("")}</select></label>`,
    server: `<label class="opt">DNS server <input name="server" list="lp-dns" placeholder="the lanpulse machine's usual one" autocomplete="off" spellcheck="false"></label>`,
    short: `<label class="opt check"><input name="short" type="checkbox"> Short answer</label>`,
    trace: `<label class="opt check"><input name="trace" type="checkbox"> Follow from the root servers</label>`,
    ports: `<label class="opt">Ports <input name="ports" value="common" placeholder="common, or 22, 80, 8000-8010" spellcheck="false"></label>`,
    tlsports: `<label class="opt">Ports <input name="ports" value="443" placeholder="443, 8443" spellcheck="false"></label>`,
    versions: `<label class="opt check"><input name="versions" type="checkbox"> Identify the software (slower)</label>`,
    follow: `<label class="opt check"><input name="follow" type="checkbox" checked> Follow redirects</label>`,
    insecure: `<label class="opt check"><input name="insecure" type="checkbox"> Accept bad certificates</label>`,
  }[o] || "";
}

function toolsLists(x) {
  const devs = mergedDevices(x).filter((d) => d.ip);
  const gw = x.netcheck?.gateway || BOX?.gateway;
  const host = [...(gw ? [[gw, "Router (gateway)"]] : []),
    ...devs.sort((a, b) => ipNum(a.ip) - ipNum(b.ip)).map((d) => [d.ip, d.name || d.hint || d.vendor || ""]),
    ["1.1.1.1", "Cloudflare DNS"], ["8.8.8.8", "Google DNS"], ["example.com", ""]];
  const macs = devs.filter((d) => d.mac).map((d) => [d.mac.toLowerCase(), `${d.name || d.vendor || ""} ${d.ip}`.trim()]);
  const dns = [...(gw ? [[gw, "Router"]] : []), ["1.1.1.1", "Cloudflare"], ["8.8.8.8", "Google"], ["9.9.9.9", "Quad9"]];
  const opt = (rows) => rows.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join("");
  return `<datalist id="lp-hosts">${opt(host)}</datalist><datalist id="lp-macs">${opt(macs)}</datalist><datalist id="lp-dns">${opt(dns)}</datalist>`;
}

function toolsAuth() {
  // "" = can run; otherwise why not: demo (no lanpulse machine behind this page) or loading. No sign-in needed.
  if (!SESSION) return settings.source !== "local" || TOOLS.noBox ? "demo" : "loading";
  return "";
}

function viewDetails(x) {
  const v = $("#view");
  if (!v.dataset.built) {
    v.dataset.built = "details";
    const back = FROM_KIOSK_VIEW ? `<a class="button" href="./?kiosk">← Back to wall screen</a>` : `<a class="button ghost" href="${dashboardHref()}">← Dashboard</a>`;
    v.innerHTML = `<div class="view-bar">${back}<a class="button ghost" href="${pageHref("devices")}">Devices</a><a class="button ghost" href="${pageHref("wifi")}">Wi-Fi signal</a></div>
      <section id="v-details" class="details-view"></section>
      ${FROM_KIOSK_VIEW ? `<p class="help">Returns to the wall screen by itself after 5 minutes without use.</p>` : ""}`;
    toolsKioskReturn();
  }
  renderDetails(x, $("#v-details"));
}

function toolsKioskReturn() {
  if (!FROM_KIOSK_VIEW || toolsKioskReturn.on) return;
  toolsKioskReturn.on = true;
  let t;
  const arm = () => { clearTimeout(t); t = setTimeout(() => { location.href = "./?kiosk"; }, 5 * 60_000); };
  ["pointerdown", "keydown", "scroll"].forEach((ev) => addEventListener(ev, arm, { passive: true }));
  arm();
}

function viewTools(x) {
  const v = $("#view");
  if (v.dataset.tools !== "1") {
    v.dataset.tools = "1";
    const back = FROM_KIOSK_VIEW ? `<a class="button" href="./?kiosk">← Back to wall screen</a>`
                                 : `<a class="button ghost" href="${dashboardHref()}">← Dashboard</a>`;
    v.innerHTML = `
      <div class="view-bar">${back}<a class="button ghost" href="${pageHref("walk")}">Wi-Fi walk test</a></div>
      <div id="t-auth"></div>
      <div class="tool-pick" id="t-pick">${TOOL_DEFS.map((d) => `<button type="button" class="tool-btn${d.id === TOOLS.tool ? " on" : ""}" data-tool="${d.id}"><b>${esc(d.name)}</b><span>${esc(d.what)}</span></button>`).join("")}</div>
      <form id="t-form" class="tool-form" autocomplete="off"></form>
      <div id="t-lists"></div>
      <div id="t-runs"></div>
      ${FROM_KIOSK_VIEW ? `<p class="help">Returns to the wall screen by itself after 5 minutes without use.</p>` : ""}`;
    $("#t-pick").addEventListener("click", (e) => {
      const b = e.target.closest("[data-tool]"); if (!b) return;
      toolsSelect(b.dataset.tool);
    });
    $("#t-form").addEventListener("submit", (e) => { e.preventDefault(); toolsRun(); });
    $("#t-runs").addEventListener("click", toolsRunClick);
    toolsForm(params.get("target") || "");
  }
  $("#t-lists").innerHTML = toolsLists(x);
  const a = toolsAuth();
  if (a !== TOOLS.authKey) {
    TOOLS.authKey = a;
    $("#t-auth").innerHTML = a === "demo"
      ? `<p class="warning">This is the demo: each test plays back a sample result for the made-up Example Site. On a lanpulse machine these tests really run, from the lanpulse machine's own network connection.</p>`
      : a === "signin" ? `<p class="warning">Sign in as administrator to run tests from the lanpulse machine. <button type="button" id="t-signin">Admin</button></p>`
      : a === "loading" ? `<p class="help">Connecting to the lanpulse machine…</p>` : "";
    $("#t-signin")?.addEventListener("click", () => { AFTER_SIGNIN = () => renderView(LAST_SNAP); openSignIn("Sign in to run network tests from the lanpulse machine."); });
    const go = $("#t-go"); if (go) go.disabled = a === "loading";
    if (!a) toolsAvailable();
  }
}

async function toolsAvailable() {
  try {
    const [r, j] = await api("api/tools");
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    TOOLS.avail = Object.fromEntries((j.tools || []).map((t) => [t.id, t.available]));
    if (j.error) $("#t-auth").innerHTML = `<p class="warning">${esc(j.error)}</p>`;
  } catch (err) {
    TOOLS.avail = null;
    $("#t-auth").innerHTML = `<p class="warning">${esc(err.message)}</p>`;
  }
  document.querySelectorAll("#t-pick [data-tool]").forEach((b) => {
    const no = TOOLS.avail && TOOLS.avail[b.dataset.tool] === false;
    b.classList.toggle("missing", no);
    b.title = no ? "Not installed on the lanpulse machine" : "";
  });
  toolsForm($("#t-target")?.value || "");
}

function toolsSelect(id, target) {
  TOOLS.tool = id;
  document.querySelectorAll("#t-pick [data-tool]").forEach((b) => b.classList.toggle("on", b.dataset.tool === id));
  const keep = $("#t-target")?.value || "";
  const d = TOOL_DEFS.find((t) => t.id === id);
  // carry the address over between tools that take one (not into a MAC field, and the other way)
  const same = (a, b) => (a === "mac") === (b === "mac");
  toolsForm(target ?? (same(TOOLS.lastKind, d.target) ? keep : ""));
}

function toolsForm(target) {
  const d = TOOL_DEFS.find((t) => t.id === TOOLS.tool) || TOOL_DEFS[0];
  TOOLS.lastKind = d.target;
  const missing = TOOLS.avail && TOOLS.avail[d.id] === false;
  const tg = d.target ? TOOL_TARGET[d.target] : null;
  $("#t-form").innerHTML = `
    <h3>${esc(d.name)} <span class="help">${esc(d.what)}</span></h3>
    <div class="tool-row">
      ${tg ? `<label class="opt grow">${tg[0]} <input id="t-target" name="target" value="${esc(target)}" placeholder="${esc(tg[1])}"
        list="${d.target === "mac" ? "lp-macs" : "lp-hosts"}" spellcheck="false" autocapitalize="off" required></label>` : ""}
      ${d.opts.map((o) => toolOpt(o, d)).join("")}
      <button id="t-go" type="submit"${toolsAuth() === "loading" || missing ? " disabled" : ""}>Run</button>
    </div>
    ${missing ? `<p class="help">Not installed on the lanpulse machine. Running <code>sudo box/setup.sh</code> again installs it.</p>` : ""}
    ${d.id === "arpscan" ? `<p class="help">Sends one question to every address on the lanpulse machine's network (takes about 10 seconds).</p>` : ""}
    ${d.id === "nmap" || d.id === "ports" || d.id === "tls" ? `<p class="help">Only scan devices on your own network, or ones you look after.</p>` : ""}
    ${d.id === "tls" ? `<p class="help">Use the server's name (e.g. example.com), not just its IP address, so it shows the right certificate. Each cipher is graded A (strong) to F; the lowest grade is the server's overall score. Takes up to a minute per port.</p>` : ""}`;
  if (tg && !FROM_KIOSK_VIEW) $("#t-target").focus();
}

async function toolsRun(override) {
  const f = $("#t-form");
  const req = override || { tool: TOOLS.tool };
  if (!override) {
    for (const el of f.elements) {
      if (!el.name) continue;
      req[el.name] = el.type === "checkbox" ? el.checked : el.value.trim();
    }
  }
  const d = TOOL_DEFS.find((t) => t.id === req.tool);
  const run = { req, title: `${d.name}${req.target ? ` ${req.target}` : ""}`, out: "", next: 0, done: false, id: null, err: null, t: new Date() };
  TOOLS.runs.unshift(run);
  TOOLS.runs = TOOLS.runs.slice(0, 12);
  toolsDrawRuns();
  if (toolsAuth() === "demo") { run.demo = true; demoToolPlay(run); return; }
  try {
    const [r, j] = await api("api/tools/run", { method: "POST", body: JSON.stringify(req) });
    if (!r.ok || j.error) throw new Error(j.error || `HTTP ${r.status}`);
    run.id = j.id;
    toolsPoll(run);
  } catch (err) {
    run.err = err.message; run.done = true;
    if (/sign in/i.test(err.message)) { SESSION && (SESSION.signed_in = false); TOOLS.authKey = ""; viewTools(LAST_SNAP.extras || {}); }
    toolsDrawRuns();
  }
}

async function toolsPoll(run) {
  while (!run.done && run.id) {
    try {
      const [r, j] = await api("api/tools/poll", { method: "POST", body: JSON.stringify({ id: run.id, from: run.next }) });
      if (!r.ok || j.error) throw new Error(j.error || `HTTP ${r.status}`);
      run.out += j.output || ""; run.next = j.next;
      if (j.done) { run.done = true; run.code = j.code; run.rows = j.rows; }
    } catch (err) { run.err = err.message; run.done = true; }
    toolsDrawRun(run);
    if (!run.done) await new Promise((ok) => setTimeout(ok, 700));
  }
}

function toolsDrawRuns() {
  const el = $("#t-runs");
  el.innerHTML = TOOLS.runs.map((r, i) => `<div class="tool-run" id="t-run-${i}"></div>`).join("");
  TOOLS.runs.forEach(toolsDrawRun);
}

function toolsDrawRun(run) {
  const i = TOOLS.runs.indexOf(run);
  const el = $(`#t-run-${i}`);
  if (!el) return;
  const state = run.err ? `<span class="tr-state bad">${esc(run.err)}</span>`
    : !run.done ? `<span class="tr-state busy">running…</span>`
    : run.code === 0 ? `<span class="tr-state good">finished</span>`
    : `<span class="tr-state warn">finished (exit code ${esc(run.code)})</span>`;
  const head = `<div class="tr-head"><b>${esc(run.title)}</b> <span class="help">${run.t.toLocaleTimeString()}</span> ${state}
    <span class="tr-btns">${!run.done ? `<button type="button" class="ghost small" data-stop="${i}">Stop</button>` : `<button type="button" class="ghost small" data-again="${i}">Run again</button>`}
    <button type="button" class="ghost small" data-copyrun="${i}">Copy</button>
    <button type="button" class="ghost small" data-close-run="${i}" aria-label="Remove">✕</button></span></div>`;
  const body = run.rows ? neighTable(run.rows) : `<pre class="tool-out">${esc(run.out || (run.done ? "" : "…"))}</pre>`;
  el.innerHTML = head + body;
  const pre = $("pre", el);
  if (pre) pre.scrollTop = pre.scrollHeight;
}

function neighTable(rows) {
  const devs = mergedDevices(LAST_SNAP?.extras || {});
  const byMac = new Map(devs.filter((d) => d.mac).map((d) => [d.mac.toLowerCase(), d]));
  const byIp = new Map(devs.filter((d) => d.ip).map((d) => [d.ip, d]));
  const st = (s) => /reach|perm/i.test(s) ? "good" : /fail|incomplete/i.test(s) ? "bad" : "";
  return `<div class="scroll"><table class="view-table"><thead><tr><th>Address</th><th>MAC</th><th>Device</th><th>Maker</th><th>Interface</th><th>State</th><th></th></tr></thead><tbody>
    ${rows.map((n) => {
      const d = (n.mac && byMac.get(n.mac)) || byIp.get(n.ip) || {};
      const name = d.named || d.name ? esc(d.name || "") : d.hint ? `<i>Probably ${esc(d.hint)}</i>` : "";
      return `<tr class="${/fail|incomplete/i.test(n.state) ? "off" : ""}"><td class="mono">${esc(n.ip)}</td><td class="mono">${esc(n.mac || "–")}</td>
        <td>${name}${n.router ? ` <span class="help">(router)</span>` : ""}</td><td>${esc(d.vendor || "")}</td><td>${esc(n.iface)}</td>
        <td><span class="tr-state ${st(n.state)}">${esc(n.state.toLowerCase())}</span></td>
        <td><button type="button" class="ghost small" data-ping="${esc(n.ip)}">Ping</button></td></tr>`;
    }).join("")}</tbody></table></div>
    <p class="help">${rows.length} entries. “reachable” answered just now; “stale” is known but not checked lately; “failed” / “incomplete” was asked for and didn't answer.</p>`;
}

async function toolsRunClick(e) {
  const b = e.target.closest("button"); if (!b) return;
  const run = TOOLS.runs[+(b.dataset.stop ?? b.dataset.again ?? b.dataset.copyrun ?? b.dataset.closeRun)];
  if (b.dataset.ping) { toolsSelect("ping", b.dataset.ping); toolsRun({ tool: "ping", target: b.dataset.ping, count: 4 }); return; }
  if (!run) return;
  if (b.dataset.stop != null && run.demo) run.stopped = true;
  else if (b.dataset.stop != null) await api("api/tools/stop", { method: "POST", body: JSON.stringify({ id: run.id }) });
  else if (b.dataset.again != null) toolsRun(run.req);
  else if (b.dataset.closeRun != null) { TOOLS.runs.splice(TOOLS.runs.indexOf(run), 1); toolsDrawRuns(); }
  else if (b.dataset.copyrun != null) {
    try { await navigator.clipboard.writeText(`${run.title}\n${run.out}`); b.textContent = "Copied"; }
    catch { b.textContent = "Couldn't copy"; }
    setTimeout(() => (b.textContent = "Copy"), 2000);
  }
}

// Demo (GitHub Pages): no lanpulse machine to run tests on, so each tool plays back a made-up but realistic
// result built from the demo site's invented devices (192.168.1.x, 02:00:5E MACs, documentation IPs).
function demoToolRun(req) {
  const x = LAST_SNAP?.extras || {};
  const devs = mergedDevices(x).filter((d) => d.ip).sort((a, b) => ipNum(a.ip) - ipNum(b.ip));
  const gw = x.netcheck?.gateway || "192.168.1.1";
  const t = (req.target || "").trim();
  const known = devs.find((d) => d.ip === t);
  const isLocal = t === gw || !!known || /^192\.168\./.test(t);
  const ipOf = (h) => /^[\d.]+$/.test(h) ? h : h === "example.com" ? "203.0.113.80" : `198.51.100.${10 + (h.length * 7) % 200}`;
  const ms = (base, i) => (base + ((i * 37) % 10) / 10 * base * 0.3).toFixed(base < 2 ? 3 : 1);
  if ((TOOL_DEFS.find((d) => d.id === req.tool) || {}).target && !t) return { text: "Enter an address first.\n", code: 2 };
  if (t && (t.startsWith("-") || /[\s;&|$`'"<>]/.test(t) && req.tool !== "http"))
    return { text: "That doesn't look like a host name or IP address.\n", code: 2 };
  const ip = ipOf(t), base = isLocal ? 0.9 : 18;
  const hops = (n) => {
    const path = [[gw, "router.lan"], ["100.64.0.1", ""], ["198.51.100.1", "core1.example-isp.net"], ["198.51.100.17", "edge2.example-isp.net"],
      ["203.0.113.9", "peer.example-transit.net"]];
    return [...(isLocal ? [] : path), [ip, t]].map(([h, name], i) => ({ h, name: n && name ? `${name} (${h})` : h, ms: isLocal ? 0.8 : 1 + i * 4.5 }));
  };
  switch (req.tool) {
    case "ping": {
      const c = Math.max(1, Math.min(50, +req.count || 4));
      const lines = Array.from({ length: c }, (_, i) => `64 bytes from ${ip}: icmp_seq=${i + 1} ttl=${isLocal ? 64 : 57} time=${ms(base, i)} ms`);
      return { text: `$ ping -c ${c} -W 2 ${t}\n\nPING ${t} (${ip}) 56(84) bytes of data.\n${lines.join("\n")}\n\n--- ${t} ping statistics ---\n${c} packets transmitted, ${c} received, 0% packet loss\nrtt min/avg/max/mdev = ${ms(base, 0)}/${ms(base, 3)}/${ms(base, 7)}/0.120 ms\n` };
    }
    case "traceroute": {
      const h = hops(req.names !== false);
      return { text: `$ traceroute${req.names === false ? " -n" : ""} -w 2 -q 2 -m 30 ${t}\n\ntraceroute to ${t} (${ip}), 30 hops max, 60 byte packets\n` +
        h.map((x, i) => `${String(i + 1).padStart(2)}  ${x.name}  ${x.ms.toFixed(3)} ms  ${(x.ms * 1.04).toFixed(3)} ms`).join("\n") + "\n" };
    }
    case "mtr": {
      const c = Math.max(3, Math.min(30, +req.count || 10)), h = hops(req.names !== false);
      return { text: `$ mtr -r -w -b -c ${c} ${t}\n\nHOST: lanpulse${" ".repeat(26)}Loss%   Snt   Last   Avg  Best  Wrst StDev\n` +
        h.map((x, i) => `${String(i + 1).padStart(3)}.|-- ${x.name.padEnd(34)} ${(i === 1 && !isLocal ? "10.0" : "0.0").padStart(5)}%${String(c).padStart(6)} ${x.ms.toFixed(1).padStart(6)} ${(x.ms * 1.1).toFixed(1).padStart(5)} ${(x.ms * 0.9).toFixed(1).padStart(5)} ${(x.ms * 1.6).toFixed(1).padStart(5)}   0.4`).join("\n") +
        (isLocal ? "" : "\n\nLoss at one middle hop only, with none at the end, is usually a router that is slow to answer tests, not real loss.") + "\n" };
    }
    case "nslookup": {
      if (/^[\d.]+$/.test(t)) {
        const d = devs.find((v) => v.ip === t);
        return { text: `$ nslookup ${t}\n\n${d ? `${t.split(".").reverse().join(".")}.in-addr.arpa\tname = ${(d.name || "device").replace(/\W+/g, "-").toLowerCase()}.lan.` : `** server can't find ${t.split(".").reverse().join(".")}.in-addr.arpa: NXDOMAIN`}\n` };
      }
      return { text: `$ nslookup ${req.type && req.type !== "A" ? `-type=${req.type} ` : ""}${t}${req.server ? ` ${req.server}` : ""}\n\nServer:\t\t${req.server || gw}\nAddress:\t${req.server || gw}#53\n\nNon-authoritative answer:\nName:\t${t}\nAddress: ${ip}\n` };
    }
    case "dig": {
      const q = /^[\d.]+$/.test(t) ? "PTR" : (req.type || "A");
      const ans = q === "MX" ? `10 mail.${t}.` : q === "TXT" ? `"v=spf1 -all"` : q === "AAAA" ? "2001:db8::80" : q === "NS" ? `ns1.${t}.` : q === "PTR" ? "host.example.net." : ip;
      if (req.short) return { text: `$ dig ${req.server ? `@${req.server} ` : ""}${q === "PTR" ? `-x ${t}` : `${t} ${q}`} +short\n\n${ans}\n` };
      return { text: `$ dig ${req.server ? `@${req.server} ` : ""}${q === "PTR" ? `-x ${t}` : `${t} ${q}`}\n\n;; ->>HEADER<<- opcode: QUERY, status: NOERROR\n;; flags: qr rd ra; QUERY: 1, ANSWER: 1\n\n;; QUESTION SECTION:\n;${t}.\t\t\tIN\t${q}\n\n;; ANSWER SECTION:\n${t}.\t\t300\tIN\t${q}\t${ans}\n\n;; Query time: 21 msec\n;; SERVER: ${req.server || gw}#53(${req.server || gw}) (UDP)\n` };
    }
    case "neighbours": {
      const rows = [{ ip: gw, mac: "02:00:5e:00:00:01", iface: "eth0", state: "REACHABLE", router: true },
        ...devs.filter((d) => d.mac && d.ip !== gw).slice(0, 14).map((d, i) => ({ ip: d.ip, mac: d.mac.toLowerCase(), iface: "eth0", state: d.online === false ? "FAILED" : i % 3 ? "STALE" : "REACHABLE", router: false }))];
      return { text: rows.map((r) => `${r.ip.padEnd(16)} ${r.mac.padEnd(18)} ${r.state.toLowerCase()}`).join("\n") + "\n", rows };
    }
    case "arpscan": {
      const on = devs.filter((d) => d.mac && d.online !== false);
      return { text: `$ arp-scan --localnet --retry=2 --quiet\n\nInterface: eth0, IPv4: 192.168.1.5\nStarting arp-scan with 256 hosts\n${gw}\t02:00:5e:00:00:01\n${on.map((d) => `${d.ip}\t${d.mac.toLowerCase()}`).join("\n")}\n\n256 hosts scanned in 1.9 seconds. ${on.length + 1} responded\n` };
    }
    case "ports": {
      const open = t === gw ? [53, 80, 443] : /printer/i.test(known?.name || "") ? [80, 443, 631, 9100] : /nas|server/i.test(known?.name || "") ? [22, 80, 139, 445, 5000] : isLocal ? [80] : [80, 443];
      const list = !req.ports || req.ports === "common" ? [21, 22, 23, 25, 53, 80, 139, 443, 445, 631, 3389, 5000, 8080, 9100] : req.ports.split(/[,\s]+/).filter(Boolean).map(Number).filter((n) => n > 0 && n < 65536);
      return { text: `Checking ${list.length} TCP port(s) on ${t} (${ip})…\n\n` + list.map((p) => `${String(p).padStart(5)}/tcp  ${open.includes(p) ? "open      " : "closed    "} ${open.includes(p) ? "1 ms" : "    "}`).join("\n") + `\n\n${list.filter((p) => open.includes(p)).length} open of ${list.length} checked.\n` };
    }
    case "nmap":
      return { text: `$ nmap -F -T4 --host-timeout 90s ${t}\n\nNmap scan report for ${t} (${ip})\nHost is up (0.0012s latency).\nNot shown: 97 closed tcp ports (reset)\nPORT    STATE SERVICE\n80/tcp  open  http\n443/tcp open  https\n${t === gw ? "53/tcp  open  domain\n" : ""}\nNmap done: 1 IP address (1 host up) scanned in 1.41 seconds\n` };
    case "tls": {
      const p = (req.ports || "443").split(/[,\s]+/).filter(Boolean)[0] || "443";
      return { text: `$ nmap -Pn -p ${p} --script ssl-enum-ciphers --host-timeout 150s ${t}

Nmap scan report for ${t} (${ip})
Host is up (0.0021s latency).

PORT    STATE SERVICE
${p}/tcp open  https
| ssl-enum-ciphers:
|   TLSv1.2:
|     ciphers:
|       TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256 (secp256r1) - A
|       TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384 (secp256r1) - A
|       TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256 (secp256r1) - A
|       TLS_RSA_WITH_AES_128_CBC_SHA (rsa 2048) - A
|     compressors:
|       NULL
|     cipher preference: server
|   TLSv1.3:
|     ciphers:
|       TLS_AKE_WITH_AES_128_GCM_SHA256 (ecdh_x25519) - A
|       TLS_AKE_WITH_AES_256_GCM_SHA384 (ecdh_x25519) - A
|       TLS_AKE_WITH_CHACHA20_POLY1305_SHA256 (ecdh_x25519) - A
|     cipher preference: server
|_  least strength: A

Nmap done: 1 IP address (1 host up) scanned in 2.87 seconds
` };
    }
    case "whois": {
      if (/^[\d.]+$/.test(t)) return { text: `$ whois ${t}

# Sample answer (documentation range)
NetRange:       ${t.replace(/\.\d+$/, ".0")} - ${t.replace(/\.\d+$/, ".255")}
OrgName:        Example Internet Provider
Country:        US
RegDate:        2010-04-01
Updated:        2024-06-12
${/^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(t) ? "\nThis is a private address: it isn't registered to anyone; every home and office network can use it.\n" : ""}` };
      return { text: `$ whois ${t}

   Domain Name: ${t.toUpperCase()}
   Registrar: Example Registrar, Inc.
   Creation Date: 1995-08-14T04:00:00Z
   Registry Expiry Date: 2027-08-13T04:00:00Z
   Name Server: NS1.${t.toUpperCase()}
   Name Server: NS2.${t.toUpperCase()}
   DNSSEC: signedDelegation
` };
    }
    case "http": {
      const u = /^https?:\/\//.test(t) ? t : `http://${t}`;
      return { text: `$ curl -sS -o /dev/null -D - --max-time 15 -L ${u}\n\nHTTP/1.1 200 OK\nContent-Type: text/html; charset=UTF-8\nServer: example\nCache-Control: no-cache\n\n-- result --\nstatus 200   final address ${u.replace(/\/?$/, "/")}\nname lookup 0.004s   connect 0.012s   secure setup ${u.startsWith("https") ? "0.041" : "0.000"}s\nfirst byte 0.063s   total 0.065s   address ${ip}:${u.startsWith("https") ? 443 : 80}\n` };
    }
    case "addresses":
      return { text: `== Addresses\nlo               UNKNOWN        127.0.0.1/8 ::1/128\neth0             UP             192.168.1.5/24 2001:db8:1::5/64\nwlan0            UP             192.168.1.6/24\n\n== Routes (IPv4)\ndefault via ${gw} dev eth0 proto dhcp src 192.168.1.5 metric 100\ndefault via ${gw} dev wlan0 proto dhcp src 192.168.1.6 metric 600\n192.168.1.0/24 dev eth0 proto kernel scope link src 192.168.1.5\n\n== DNS servers\nGlobal: ${gw}\n\n== Wi-Fi\nInterface wlan0\n\tssid Example-Office\n\tchannel 36 (5180 MHz), width: 80 MHz\n` };
    case "wake": {
      if (!/^([0-9a-f]{2}[:-]?){5}[0-9a-f]{2}$/i.test(t)) return { text: "Enter the device's MAC address, like 3c:22:fb:12:34:56.\n", code: 2 };
      return { text: `Wake-on-LAN packet for ${t.toLowerCase()} sent to 192.168.1.255 (eth0) (UDP ports 9 and 7).\nThe device must have Wake-on-LAN turned on (BIOS/firmware and network adapter) and be on a cable.\n` };
    }
  }
  return { text: "Unknown tool.\n", code: 2 };
}

function demoToolPlay(run) {
  const res = demoToolRun(run.req);
  const lines = res.text.split(/(?<=\n)/);
  let i = 0;
  const tick = () => {
    if (run.stopped) { run.out += "\n[stopped]\n"; run.done = true; run.code = 130; toolsDrawRun(run); return; }
    run.out += lines.slice(i, i + 2).join(""); i += 2;
    if (i >= lines.length) { run.done = true; run.code = res.code || 0; run.rows = res.rows; }
    toolsDrawRun(run);
    if (!run.done) setTimeout(tick, run.req.tool === "ping" || run.req.tool === "mtr" ? 450 : 120);
  };
  setTimeout(tick, 250);
}

// ---------------------------------------------------------------- Alerts page (?view=alerts, administrator)
// Everything that can send a phone alert, each with an on/off switch:
//   watched devices and checks (Uptime Kuma), the lanpulse machine's own network checks and new devices (lanpulse),
//   and devices on the network that aren't watched yet (switching one on starts watching it).
const AL = { data: null, q: "", msg: "", msgOk: true, busy: new Set(), demo: false, authKey: null, confirm: null };
const AL_SKIP = new Set(["net-airspace", "net-utilization", "net-devices", "net-weak-wifi"]);   // informational only (as alerts.py)

function alertsAuth() {
  if (!SESSION) return settings.source !== "local" || TOOLS.noBox ? "demo" : "loading";
  return SESSION.signed_in ? "" : "signin";
}

function alertsDemoData(x) {
  const snap = LAST_SNAP || {};
  const items = (snap.groups || []).flatMap((g) => g.items.map((i) => ({ ...i, group: g.name })));
  const kuma = items.filter((i) => !["netcheck", "box"].includes(i.kind));      // the demo's watched devices
  const names = new Set(kuma.map((i) => i.name));
  const ipOf = (n) => ((x.devices || []).find((d) => d.name === n) || {}).ip || "";
  return {
    monitors: kuma.map((i, n) => ({ id: n + 1, name: i.name, group: i.group, type: i.kind || "ping", target: i.target || ipOf(i.name),
      on: !/printer|projector|tv/i.test(i.name), attached: true, box: i.group === "lanpulse machine" })),
    checks: items.filter((i) => ["netcheck", "box"].includes(i.kind) && !AL_SKIP.has(i.id))
      .map((i) => ({ id: i.id, name: i.name, group: i.group, status: i.status, message: i.message || "", on: true })),
    devices: (x.devices || []).filter((d) => d.ip && !names.has(d.name) && !d.this_box).slice(0, 40)
      .map((d) => ({ ip: d.ip, mac: d.mac, name: d.name, named: d.named, hint: d.hint, vendor: d.vendor, online: d.online !== false, new: !!d.new })),
    new_devices: true, phone: 1, silenced: false, network: (snap.site || {}).name,
  };
}

// ---------------------------------------------------------------- places: where each device is
// "Laundry room", "Garage": typed once, then picked from a list. Kept on the lanpulse machine (settings
// "device_places", by MAC) and shown on device rows, the Devices page, device details and the walk test's
// Places, next to that spot's latest walk-test result. No sign-in: a place is only a label.
const canPlace = () => !!SESSION && !KIOSK;
const placeMap = () => LAST_SNAP?.extras?.device_places || {};
const placeOf = (d) => (d?.mac ? placeMap()[d.mac.toUpperCase()] || "" : "");
function knownPlaces() {
  const seen = new Map();
  const add = (p) => { if (p && !seen.has(p.toLowerCase())) seen.set(p.toLowerCase(), p); };
  Object.values(placeMap()).forEach(add);
  (LAST_SNAP?.extras?.walk?.spots || []).forEach((s) => add(s.spot));
  (LAST_SNAP?.extras?.spot_scans || []).forEach((s) => add(s.spot));
  Object.keys(LAST_SNAP?.extras?.floorplans?.pins || {}).filter((k) => k.startsWith("p:")).forEach((k) => add(k.slice(2)));
  (WK.results || []).forEach((r) => add(r.spot));
  WK.demo.forEach((r) => add(r.spot));
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}
const canonPlace = (p) => knownPlaces().find((k) => k.toLowerCase() === p.toLowerCase()) || p;
const placeTag = (d) => { const p = placeOf(d); return p ? `<span class="place" title="Where it is">📍 ${esc(p)}</span>` : ""; };
const placeBtn = (d) => (canPlace() && d.mac && !d.this_box
  ? ` <button type="button" class="rn-btn pl-btn${placeOf(d) ? " set" : ""}" data-place="${esc(d.mac.toUpperCase())}" title="${placeOf(d) ? `In ${esc(placeOf(d))}: change` : "Where is it? Give it a place"}" aria-label="Set place">📍</button>` : "");
async function setPlace(mac, place) {
  place = place.replace(/\s+/g, " ").trim().slice(0, 60);
  if (place) place = canonPlace(place);
  const m = { ...placeMap() };
  if (place) m[mac] = place; else delete m[mac];
  if (LAST_SNAP) LAST_SNAP.extras.device_places = m;       // show it straight away
  const [r, j] = await api("api/device/place", { method: "POST", body: JSON.stringify({ mac, place }) });
  if (!r.ok) throw new Error(j.error || `error ${r.status}`);
  if (LAST_SNAP) render(LAST_SNAP);
  setTimeout(refresh, 1500);
}
let PLACE_MAC = null;
function openPlace(mac) {
  const d = mergedDevices(LAST_SNAP?.extras || {}).find((x) => (x.mac || "").toUpperCase() === mac) || { mac };
  PLACE_MAC = mac;
  const cur = placeOf(d);
  $("#pl-info").innerHTML = `${devLabel(d)} <span class="mono">${esc(d.ip || "")}</span>${cur ? ` · now in <b>${esc(cur)}</b>` : ""}`;
  const places = knownPlaces();
  $("#pl-chips").innerHTML = places.length ? places.map((p) => `<button type="button" class="chip${p === cur ? " on" : ""}" data-plpick="${esc(p)}">${esc(p)}</button>`).join("")
    : `<p class="help">No places yet: type the first one below.</p>`;
  $("#pl-new").value = "";
  $("#pl-result").hidden = true;
  $("#place-dialog").showModal();
  if (!places.length) $("#pl-new").focus();
}
async function savePlace(place) {
  try {
    await setPlace(PLACE_MAC, place);
    $("#place-dialog").close();
  } catch (err) {
    const out = $("#pl-result");
    out.textContent = String(err.message || err);
    out.className = "result bad";
    out.hidden = false;
  }
}
$("#place-form").addEventListener("submit", (e) => { e.preventDefault(); const p = $("#pl-new").value.trim(); if (p) savePlace(p); });
$("#pl-clear").addEventListener("click", () => savePlace(""));
let PICK_PLACE = null;
function drawPick() {
  const q = $("#pk-q").value.trim().toLowerCase();
  const devs = mergedDevices(LAST_SNAP?.extras || {}).filter((d) => d.mac && !d.this_box)
    .filter((d) => !q || `${sideHay(d)} ${placeOf(d).toLowerCase()}`.includes(q))
    .sort((a, b) => ((placeOf(b) === PICK_PLACE) - (placeOf(a) === PICK_PLACE)) || ((b.online ? 1 : 0) - (a.online ? 1 : 0)) || (ipNum(a.ip) - ipNum(b.ip)));
  $("#pk-list").innerHTML = devs.slice(0, 150).map((d) => {
    const here = placeOf(d) === PICK_PLACE, other = !here && placeOf(d);
    return `<li><button type="button" class="pk-dev${here ? " here" : ""}" data-pkmac="${esc(d.mac.toUpperCase())}" aria-pressed="${here}">
      <span class="pk-tick">${here ? "✓" : ""}</span><span class="pk-main">${devLabel(d)}<span class="pk-sub">${[esc(d.ip || ""), esc(d.vendor || ""), d.online ? (d.link?.rssi != null ? `${Math.round(d.link.rssi)} dBm` : "online") : "offline",
        other ? `now in ${esc(other)}` : ""].filter(Boolean).join(" · ")}</span></span></button></li>`;
  }).join("") || `<li class="help">No device matches.</li>`;
}
function openPick(place) {
  PICK_PLACE = place;
  $("#pk-title").textContent = `Devices in ${place}`;
  $("#pk-q").value = "";
  drawPick();
  $("#pick-dialog").showModal();
}
$("#pk-q").addEventListener("input", drawPick);
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-place], [data-plpick], [data-pick], [data-pkmac], [data-unplace]");
  if (!b) return;
  e.preventDefault();
  e.stopPropagation();
  if (b.dataset.place) openPlace(b.dataset.place);
  else if (b.dataset.plpick) savePlace(b.dataset.plpick);
  else if (b.dataset.pick) openPick(b.dataset.pick);
  else if (b.dataset.unplace) { try { await setPlace(b.dataset.unplace, ""); } catch (err) { b.title = String(err.message || err); } }
  else if (b.dataset.pkmac) {
    const mac = b.dataset.pkmac, here = b.getAttribute("aria-pressed") === "true";
    try { await setPlace(mac, here ? "" : PICK_PLACE); drawPick(); } catch (err) { b.title = String(err.message || err); }
  }
}, true);

// Which router / mesh node an access point (BSSID) belongs to: same middle bytes as the node's MAC, last
// byte close by (mesh systems number each band's radio from the node's own address).
function nodeFor(bssid) {
  const nodes = LAST_SNAP?.extras?.topology?.nodes || [];
  const b = (bssid || "").toLowerCase().split(":").map((h) => parseInt(h, 16));
  let best = null, gap = 33;
  for (const n of nodes) {
    const m = (n.mac || "").toLowerCase().split(":").map((h) => parseInt(h, 16));
    if (m.length !== 6 || b.length !== 6 || m[1] !== b[1] || m[2] !== b[2] || m[3] !== b[3]) continue;
    const d = Math.abs(((m[4] << 8) | m[5]) - ((b[4] << 8) | b[5]));
    if (d < gap) { gap = d; best = n; }
  }
  return best;
}
// A laptop scan at this spot (wifi-scan.ps1 -Spot / -Walk): your access points heard there, by node and band.
function spotHeard(s) {
  const by = new Map();
  for (const n of s.heard || []) {
    const node = nodeFor(n.bssid), k = node ? node.name || node.mac : `access point ${n.bssid.toUpperCase()}`;
    const e = by.get(k) || {};
    if (e[n.band] == null || n.signal_dbm > e[n.band]) e[n.band] = n.signal_dbm;
    by.set(k, e);
  }
  const cls = (v) => (v >= -67 ? "good" : v >= -75 ? "fair" : "poor");
  const rows = [...by.entries()].sort((a, b) => Math.max(...Object.values(b[1])) - Math.max(...Object.values(a[1])))
    .map(([k, e]) => `<li><b>${esc(k)}</b> ${["2.4", "5", "6"].filter((b) => e[b] != null).map((b) => `<span class="wk-v ${cls(e[b])}">${b} GHz ${Math.round(e[b])} dBm</span>`).join(" · ")}</li>`);
  return `<div class="pl-heard"><span class="help">Heard here by ${esc(s.host)}, ${esc(ago(new Date(s.t * 1000).toISOString()))}:</span>
    ${rows.length ? `<ul>${rows.join("")}</ul>` : `<span class="weak">none of your access points</span>`}</div>`;
}
// What's known about each place: devices there, its latest walk test, the latest laptop scan there.
function placeCtx(results) {
  const devs = LAST_SNAP ? mergedDevices(LAST_SNAP.extras || {}) : [];
  const by = new Map(), latest = new Map();
  for (const d of devs) { const p = placeOf(d).toLowerCase(); if (p) by.set(p, [...(by.get(p) || []), d]); }
  for (const r of [...(results || [])].sort((a, b) => a.t - b.t)) latest.set((r.spot || "").toLowerCase(), r);
  return { by, latest, scans: new Map((LAST_SNAP?.extras?.spot_scans || []).map((s) => [s.spot.toLowerCase(), s])),
           Q: LAST_SNAP?.extras?.wifi_quality || {} };
}
const sigClass = (v) => (v >= -67 ? "good" : v >= -75 ? "fair" : "poor");
// One colour for a place: the worst of its walk test, the best 2.4 GHz signal a laptop heard there (what a
// camera's radio needs) and the signal of the Wi-Fi devices there now. Grey: nothing known yet.
function placeStatus(p, c) {
  const k = p.toLowerCase(), rank = { good: 0, fair: 1, poor: 2 }, why = [];
  let worst = null;
  const take = (cls, text) => { why.push(text); if (worst == null || rank[cls] > rank[worst]) worst = cls; };
  const r = c.latest.get(k);
  if (r) take(wkVerdict(r)[0], `walk test: ${wkVerdict(r)[1]}`);
  const s = c.scans.get(k);
  if (s) {
    const best = Math.max(...(s.heard || []).filter((n) => n.band === "2.4").map((n) => n.signal_dbm ?? -120), -120);
    take(best > -120 ? sigClass(best) : "poor", best > -120 ? `best 2.4 GHz heard ${Math.round(best)} dBm` : "no 2.4 GHz access point heard");
  }
  for (const d of c.by.get(k) || []) {
    if (!d.online) take("poor", `${d.name || d.hint || d.mac} offline`);
    else if (d.link?.rssi != null) take(sigClass(d.link.rssi), `${d.name || d.hint || d.mac} ${Math.round(d.link.rssi)} dBm`);
  }
  return [worst || "none", why];
}
function placeCard(p, c) {
  const mbps = (v) => (v == null ? "?" : `${v >= 100 ? Math.round(v) : v} Mbps`);
  const r = c.latest.get(p.toLowerCase()), ds = c.by.get(p.toLowerCase()) || [], v = r && wkVerdict(r), Q = c.Q;
  return `<div class="pl-card"><div class="pl-head"><b>📍 ${esc(p)}</b>
      ${r ? `<span class="wk-v ${v[0]}">${v[1]}</span><span class="help">${mbps(r.down_mbps)} down · ${mbps(r.up_mbps)} up · ${esc(ago(new Date(r.t * 1000).toISOString()))}${r.device ? ` · ${esc(r.device)}` : ""}</span>`
        : `<span class="help">not walk-tested yet</span>`}</div>
    ${c.scans.get(p.toLowerCase()) ? spotHeard(c.scans.get(p.toLowerCase())) : ""}
    <ul class="pl-devs">${ds.map((d) => { const q = Q[(d.mac || "").toUpperCase()]; return `<li><span class="sdot ${d.online ? "up" : ""}"></span><span class="pl-dn">${devLabel(d)}</span>
      <span class="help">${d.online ? (d.link?.rssi != null ? `<span class="${d.link.rssi < WEAK_RSSI ? "weak" : ""}">${Math.round(d.link.rssi)} dBm</span>${d.link.band ? ` on ${esc(d.link.band)} GHz` : ""}${d.link.node ? ` to ${esc(d.link.node)}` : ""}` : d.link?.type === "wired" ? "cable" : "online") : "offline"}</span>
      ${canPlace() ? `<button type="button" class="ghost small" data-unplace="${esc(d.mac.toUpperCase())}" title="Not in ${esc(p)}" aria-label="Take out of ${esc(p)}">×</button>` : ""}
      ${q && q.typical != null ? `<span class="pl-q">${spark(q.spark)} <span class="help">24 h: usually ${Math.round(q.typical)}, dips to ${Math.round(q.low)} dBm</span> ${placeChip(q)}</span>` : ""}</li>`
      ; }).join("") || `<li class="help">No devices here yet.</li>`}</ul>
    ${canPlace() ? `<button type="button" class="ghost small" data-pick="${esc(p)}">+ Add a device here</button>` : ""}</div>`;
}
// Places on the walk test page: each place's latest test next to the devices that live there.
function wkPlaces(results) {
  const places = knownPlaces();
  if (!places.length) return "";
  const c = placeCtx(results), fp = LAST_SNAP?.extras?.floorplans?.plans?.length;
  return `<h3 class="as-h">Places</h3>
    <p class="help">What lives where, with each place's latest walk test. Signal is the router's reading for that device now,
      and over the last 24 hours. ${canPlace() ? "Use <b>+ Add a device here</b>, or 📍 next to any device on the dashboard." : ""}
      ${fp ? `See them on the <a href="${esc(pageHref("floorplan"))}">floor plan</a>.` : SESSION && !KIOSK ? `Have a picture of the building? Put the places on a <a href="${esc(pageHref("floorplan"))}">floor plan</a>.` : ""}</p>
    <div class="pl-grid">${places.map((p) => placeCard(p, c)).join("")}</div>`;
}
// Laptop walk mode: the scan helper asks for each spot's name and records which access points are heard there.
function wkLaptop() {
  if (!SESSION) return "";
  const url = `${location.protocol}//${location.host}/api/helper/wifi-scan.ps1`, cmd = `& ([scriptblock]::Create((irm ${url}))) -Walk`;
  return `<details class="as-helper"><summary>Walking with a Windows laptop? Also record which access points it hears at each spot</summary><div class="panel">
    <p>A phone's speed test shows how the phone does; a camera only has a small 2.4 GHz radio. A Windows laptop can list every
      access point (mesh node) it hears at a spot, on each band, so you can see which node a camera there would reach and how well.</p>
    <ol><li>On the laptop, open <b>PowerShell</b> and paste:<div class="as-cmd"><code>${esc(cmd)}</code>
      <button type="button" class="ghost small" data-copy="${esc(cmd)}">Copy</button></div></li>
      <li>At each spot type its name (the same as here, e.g. <i>${esc(knownPlaces()[0] || "North parking lot")}</i>) and press Enter. It scans for a few seconds,
        shows your access points in green / yellow / red, and sends them here. Just Enter to finish.</li></ol>
    <p class="help">Each place card then shows "Heard here by …" with the strongest signal from each node, per band. Run the speed test
      in this page on the same laptop at the same spot for the speed too. Windows 11 needs <i>Let desktop apps access your location</i> on.</p>
  </div></details>`;
}

// ---------------------------------------------------------------- walk test (?view=walk)
// Carry a phone or laptop around and test at each spot: latency, download and upload between this device
// and the lanpulse machine (wired, 1 Gbps), plus the signal the router reports for this device. It measures
// this device's own Wi-Fi link, whatever its adapter can do. Results are kept on the lanpulse machine.
const WK = { ip: null, busy: false, results: null, live: 0, demo: [], rev: 0, filter: "all", editing: null,
             token: Math.random().toString(36).slice(2) + Date.now().toString(36) };
const wkKey = (r) => (r.mac || r.ip || "").toUpperCase();          // one device's results, even if its address changes
function wkMine() { const me = wkMe(); return (me?.mac || WK.ip || "").toUpperCase(); }
async function wkTurn() {
  // several people can walk at once; the speed part takes turns so two tests don't split the link between them
  const me = wkMe(), name = me ? (me.name || me.hint || me.vendor || WK.ip) : WK.ip;
  const end = Date.now() + 180_000;
  for (;;) {
    const [r, j] = await api("api/walk/turn", { method: "POST", body: JSON.stringify({ token: WK.token, device: name }) });
    if (r.status === 404) return;                 // a lanpulse machine not updated yet: no turns, test straight away
    if (!r.ok) throw new Error(j.error || `error ${r.status}`);
    if (j.ok) return;
    if (Date.now() > end) throw new Error(`${j.by || "another device"} is still testing; try again in a moment`);
    wkProgress(`<span class="spin"></span> Waiting for <b>${esc(j.by || "another device")}</b> to finish its speed test (about ${j.wait} s): two tests at once would each measure half…`);
    await new Promise((res) => setTimeout(res, 2000));
  }
}
function wkTurnDone() { api("api/walk/turn", { method: "POST", body: JSON.stringify({ token: WK.token, done: true }) }).catch(() => {}); }
const WK_SECS = 5;
let WK_BLOB = null;
function wkBlob() {
  if (WK_BLOB) return WK_BLOB;
  const a = new Uint8Array(1 << 20);
  for (let i = 0; i < a.length; i += 65536) crypto.getRandomValues(a.subarray(i, i + 65536));
  return (WK_BLOB = new Blob([a]));
}
const wkMe = () => (WK.ip && LAST_SNAP ? mergedDevices(LAST_SNAP.extras || {}).find((d) => d.ip === WK.ip) : null);
// Rated on speed and the router's signal reading (only a reading taken during the test). Latency only counts
// when it's very high: phones save power on Wi-Fi and add 20-40 ms to small requests even at a good spot.
function wkVerdict(r) {
  const sig = r.signal_old ? null : r.rssi;
  const bad = (r.down_mbps != null && r.down_mbps < 25) || (sig != null && sig < -75) || (r.ping_ms != null && r.ping_ms > 150);
  const ok = (r.down_mbps != null && r.down_mbps < 100) || (sig != null && sig < -67);
  return bad ? ["poor", "Poor spot"] : ok ? ["fair", "OK"] : ["good", "Good spot"];
}
// The router reports each device's signal about once a minute. Each test asks it for a fresh reading when it
// starts, and the result waits (up to 75 s) for a reading taken after that, so a spot never gets the last spot's.
async function wkFreshSignal(t0) {
  const until = Date.now() + 75_000;
  for (;;) {
    const checked = LAST_SNAP?.extras?.router?.checked || 0;
    const l = wkMe()?.link;
    if (checked >= t0 && l) return { l, old: false };
    if (!LAST_SNAP?.extras?.router?.ok || Date.now() > until) return { l, old: true };
    wkProgress(`<span class="spin"></span> Waiting for the router's signal reading for this spot (up to a minute)…`);
    await new Promise((r) => setTimeout(r, 4000));
    await refresh();
  }
}
async function wkPing() {
  const t = [];
  for (let i = 0; i < 13; i++) {
    const s = performance.now();
    await fetch(`api/walk/ping?i=${i}&r=${Math.random()}`, { cache: "no-store" });
    if (i) t.push(performance.now() - s);                 // the first one also opens the connection
  }
  const sorted = [...t].sort((a, b) => a - b), med = sorted[Math.floor(sorted.length / 2)];
  const jit = t.slice(1).reduce((s, v, i) => s + Math.abs(v - t[i]), 0) / Math.max(1, t.length - 1);
  return { ping_ms: Math.round(med * 10) / 10, jitter_ms: Math.round(jit * 10) / 10 };
}
async function wkDown(show) {
  const ctl = new AbortController(), start = performance.now(), warm = 600, end = start + WK_SECS * 1000;
  let bytes = 0, from = null;
  const one = async () => {
    while (performance.now() < end) {             // a fast link may finish a request early: ask again
      const r = await fetch(`api/walk/down?mb=200&r=${Math.random()}`, { cache: "no-store", signal: ctl.signal });
      const rd = r.body.getReader();
      for (;;) {
        const { done, value } = await rd.read();
        if (done) break;
        const now = performance.now();
        if (now - start > warm) { from ??= now; bytes += value.length; }
        if (from && now > from + 250) show(bytes * 8 / ((now - from) / 1000) / 1e6);
        if (now > end) { ctl.abort(); return; }
      }
    }
  };
  await Promise.allSettled([one(), one()]);
  const secs = (Math.min(performance.now(), end) - (from ?? start)) / 1000;
  return secs > 0.3 ? Math.round(bytes * 8 / secs / 1e5) / 10 : null;
}
async function wkUp(show) {
  const blob = wkBlob(), start = performance.now(), end = start + WK_SECS * 1000;
  let bytes = 0;
  const one = async () => {
    while (performance.now() < end) {
      const r = await fetch(`api/walk/up?r=${Math.random()}`, { method: "POST", body: blob, cache: "no-store" });
      if (!r.ok) throw new Error(`upload ${r.status}`);
      bytes += blob.size;
      show(bytes * 8 / ((performance.now() - start) / 1000) / 1e6);
    }
  };
  await Promise.allSettled([one(), one()]);
  const secs = (performance.now() - start) / 1000;
  return bytes ? Math.round(bytes * 8 / secs / 1e5) / 10 : null;
}
function wkProgress(html) { const p = $("#wk-progress"); p.hidden = !html; p.innerHTML = html || ""; }
async function wkRun(spot) {
  if (WK.busy) return;
  WK.busy = true;
  $("#wk-go").disabled = true;
  const mbps = (v) => `${v >= 100 ? Math.round(v) : v.toFixed(1)} Mbps`;
  try {
    let res;
    if (!SESSION) {                               // demo: made-up numbers, kept in this page only
      wkProgress(`<span class="spin"></span> Demo: pretending to test…`);
      await new Promise((r) => setTimeout(r, 1200));
      const f = Math.random();
      res = { spot, device: "This device (demo)", t: Math.floor(Date.now() / 1000), ping_ms: Math.round(4 + 40 * f), jitter_ms: Math.round(1 + 10 * f),
              down_mbps: Math.round(400 * (1 - f) + 5), up_mbps: Math.round(150 * (1 - f) + 2), rssi: Math.round(-45 - 35 * f), node: "Living room AP", link: "wifi", id: String(Math.random()) };
      WK.demo.unshift(res);
    } else {
      const t0 = Date.now() / 1000 - 1;
      api("api/wifi/live", { method: "POST", body: "{}" }).catch(() => {});   // a fresh router reading for this spot
      WK.live = Date.now();
      await wkTurn();
      wkProgress(`<span class="spin"></span> Measuring latency…`);
      let p, down, up;
      try {
      p = await wkPing();
      wkProgress(`<span class="spin"></span> Latency ${p.ping_ms} ms · measuring download…`);
      down = await wkDown((v) => wkProgress(`<span class="spin"></span> Latency ${p.ping_ms} ms · download <b>${mbps(v)}</b>…`));
      wkProgress(`<span class="spin"></span> Latency ${p.ping_ms} ms · download ${down != null ? mbps(down) : "?"} · measuring upload…`);
      up = await wkUp((v) => wkProgress(`<span class="spin"></span> Latency ${p.ping_ms} ms · download ${down != null ? mbps(down) : "?"} · upload <b>${mbps(v)}</b>…`));
      } finally { wkTurnDone(); }                // the signal wait below doesn't need the turn
      wkProgress(`<span class="spin"></span> Asking the router for this device's signal…`);
      await refresh();
      const fresh = await wkFreshSignal(t0);
      const me = wkMe(), l = fresh.l || {};
      const body = { spot, device: me ? (me.name || me.hint || me.vendor || WK.ip) : WK.ip, ...p, down_mbps: down, up_mbps: up,
                     rssi: l.rssi ?? null, band: l.band ?? null, node: l.node ?? null, link: l.type ?? null, signal_old: fresh.old && l.rssi != null };
      const [r, j] = await api("api/walk/result", { method: "POST", body: JSON.stringify(body) });
      if (!r.ok) throw new Error(j.error || `error ${r.status}`);
      WK.results = j.results;
      res = [...j.results].reverse().find((x) => x.ip === WK.ip && x.spot === spot) || j.results[j.results.length - 1];
    }
    const v = wkVerdict(res);
    wkProgress(`<b>${esc(spot)}:</b> download ${res.down_mbps != null ? mbps(res.down_mbps) : "?"}, upload ${res.up_mbps != null ? mbps(res.up_mbps) : "?"},
      latency ${res.ping_ms} ms${res.rssi != null ? `, signal ${res.rssi} dBm${res.signal_old ? " (an earlier reading: the router didn't report a new one in time)" : ""}` : ""} · <span class="wk-v ${v[0]}">${v[1]}</span>.
      ${canPlace() ? `<button type="button" class="ghost small" data-pick="${esc(canonPlace(spot))}">+ Which devices are in ${esc(spot)}?</button>` : ""} Then move to the next spot and test again.`);
  } catch (err) {
    wkProgress(`<span class="weak">The test didn't finish: ${esc(err.message || err)}</span>`);
  } finally {
    WK.busy = false;
    $("#wk-go").disabled = false;
    wkDraw();
  }
}
function wkDraw() {
  const all = (SESSION ? [...(WK.results || [])].reverse() : WK.demo);
  const mine = wkMine();
  const devs = new Map();                           // device key -> { name, n }
  for (const r of all) { const k = wkKey(r); const d = devs.get(k) || { name: r.device || r.ip || "?", n: 0 }; d.n++; devs.set(k, d); }
  if (WK.filter !== "all" && WK.filter !== "me" && !devs.has(WK.filter)) WK.filter = "all";
  const rows = WK.filter === "all" ? all : all.filter((r) => wkKey(r) === (WK.filter === "me" ? mine : WK.filter));
  const me = wkMe(), l = me?.link;
  $("#wk-me").innerHTML = ON_BOX ? "" : !SESSION ? `<p class="help">Demo: the numbers are made up. On a lanpulse machine this measures the device you're holding.</p>`
    : `<p><b>This device:</b> ${me ? devLabel(me) : `<span class="mono">${esc(WK.ip || "…")}</span>`}${WK.ip ? ` <span class="help mono">${esc(WK.ip)}</span>` : ""}
       ${l ? ` · ${linkText(l)}` : ` · <span class="help">${LAST_SNAP?.extras?.clients ? "not in the router's list" : "connect the router (admin view) to see its signal"}</span>`}</p>
       ${l?.type === "wired" ? `<p class="warning">This device is on a cable: walk with a phone or a laptop on Wi-Fi instead.</p>` : ""}`;
  $("#wk-spots").innerHTML = knownPlaces().map((s) => `<option value="${esc(s)}">`).join("");
  $("#wk-places").innerHTML = wkPlaces(all);
  if (!$("#wk-laptop").innerHTML) $("#wk-laptop").innerHTML = wkLaptop();
  const canDel = SESSION?.signed_in;
  const chips = devs.size > 1 || WK.filter !== "all" ? `<div class="chips wk-devs" role="group" aria-label="Whose results">
      <button type="button" class="chip${WK.filter === "all" ? " on" : ""}" data-wkf="all">Everyone <span>${all.length}</span></button>
      ${mine && devs.has(mine) ? `<button type="button" class="chip${WK.filter === "me" ? " on" : ""}" data-wkf="me">This device <span>${devs.get(mine).n}</span></button>` : ""}
      ${[...devs].filter(([k]) => k !== mine).map(([k, d]) => `<button type="button" class="chip${WK.filter === k ? " on" : ""}" data-wkf="${esc(k)}">${esc(d.name)} <span>${d.n}</span></button>`).join("")}
      ${canDel && WK.filter !== "all" ? `<button type="button" class="ghost small" data-wkdeldev="${esc(WK.filter === "me" ? mine : WK.filter)}">Remove this device's results</button>` : ""}
    </div>` : "";
  if (!rows.length) { $("#wk-results").innerHTML = chips + `<p class="help">No results yet.</p>`; CSV = { name: "walk-test", head: [], rows: [] }; return; }
  const top = Math.max(1, ...rows.map((r) => r.down_mbps || 0));
  const bar = (v) => (v == null ? "" : `<span class="wk-bar"><i style="width:${Math.max(2, v * 100 / top).toFixed(0)}%"></i></span>`);
  const n = (v, unit) => (v == null ? "" : `${v >= 100 ? Math.round(v) : v} ${unit}`);
  const editRow = (r) => `<tr class="wk-edit"><td colspan="${canDel ? 10 : 9}"><form data-wkedit="${esc(r.id)}">
      <label>Spot <input name="spot" list="wk-spots" maxlength="60" required value="${esc(r.spot)}"></label>
      <label>Device <input name="device" maxlength="60" value="${esc(r.device || "")}"></label>
      <button type="submit" class="small">Save</button> <button type="button" class="ghost small" data-wkcancel>Cancel</button>
      <span class="help">${esc(ago(new Date(r.t * 1000).toISOString()))} · <span class="mono">${esc(r.ip || "")}${r.mac ? ` · ${esc(r.mac)}` : ""}</span></span></form></td></tr>`;
  $("#wk-results").innerHTML = chips + `<div class="scroll"><table class="view-table wk-table"><thead><tr><th>Spot</th><th>Device</th><th>When</th><th>Download</th><th>Upload</th><th>Latency</th><th>Signal</th><th>Access point</th><th></th>${canDel ? "<th></th>" : ""}</tr></thead><tbody>
    ${rows.map((r) => { if (canDel && WK.editing === r.id) return editRow(r); const v = wkVerdict(r); return `<tr${wkKey(r) === mine && mine ? ` class="wk-mine"` : ""}><td><b>${esc(r.spot)}</b></td><td>${esc(r.device || r.ip || "")}${wkKey(r) === mine && mine ? ` <span class="chip">you</span>` : ""}${r.edited ? `<div class="dt-sub">edited</div>` : ""}</td><td class="dt-seen">${esc(ago(new Date(r.t * 1000).toISOString()))}</td>
      <td>${n(r.down_mbps, "Mbps")}${bar(r.down_mbps)}</td><td>${n(r.up_mbps, "Mbps")}</td><td>${n(r.ping_ms, "ms")}${r.jitter_ms != null ? `<div class="dt-sub">± ${r.jitter_ms} ms</div>` : ""}</td>
      <td>${r.rssi != null ? (r.signal_old ? `<span class="help" title="The router hadn't reported a new reading by the end of the test; this one is from before it, maybe from the previous spot">${r.rssi} dBm<div class="dt-sub">earlier reading</div></span>` : `<span class="${r.rssi < WEAK_RSSI ? "weak" : ""}">${r.rssi} dBm</span>`) : r.link === "wired" ? "cable" : ""}${r.band ? `<div class="dt-sub">${esc(r.band)} GHz</div>` : ""}</td>
      <td class="dt-wrap">${esc(r.node || "")}</td><td><span class="wk-v ${v[0]}">${v[1]}</span></td>
      ${canDel ? `<td class="wk-act"><button type="button" class="ghost small" data-wkeditbtn="${esc(r.id)}" title="Change the spot or device name">✎</button><button type="button" class="ghost small" data-wkdel="${esc(r.id)}" title="Remove this result">×</button></td>` : ""}</tr>`; }).join("")}
    </tbody></table></div>
    ${canDel ? `<p><button type="button" class="ghost small" data-wkdel="*">Clear all results</button></p>` : SESSION && all.length ? `<p class="help">The administrator can correct or remove results (sign in).</p>` : ""}
    <p class="help">Speeds are between this device and the lanpulse machine over your own network (not the internet), so they show
      how good the Wi-Fi is at each spot. Signal is the router's reading for this device, taken during the test
      (each test waits for one; "earlier reading" means none came in time and it isn't counted).
      Good spot: 100 Mbps or more and signal −67 dBm or better; poor: under 25 Mbps or below −75 dBm.
      Latency only counts above 150 ms: phones save power on Wi-Fi and add 20–40 ms even at a good spot.</p>`;
  CSV = { name: "walk-test", head: ["Spot", "Device", "Device MAC", "Time", "Download (Mbps)", "Upload (Mbps)", "Latency (ms)", "Jitter (ms)", "Signal (dBm)", "Band (GHz)", "Access point", "Verdict"],
    rows: rows.map((r) => [r.spot, r.device || "", r.mac || r.ip || "", isoOrEmpty(r.t * 1000), r.down_mbps ?? "", r.up_mbps ?? "", r.ping_ms ?? "", r.jitter_ms ?? "", r.rssi != null ? `${r.rssi}${r.signal_old ? " (earlier)" : ""}` : "", r.band ?? "", r.node || "", wkVerdict(r)[1]]) };
}
document.addEventListener("click", async (e) => {
  const f = e.target.closest("[data-wkf]");
  if (f) { WK.filter = f.dataset.wkf; wkDraw(); return; }
  const ed = e.target.closest("[data-wkeditbtn]");
  if (ed) { WK.editing = ed.dataset.wkeditbtn; wkDraw(); $(`[data-wkedit="${CSS.escape(WK.editing)}"] input`)?.focus(); return; }
  if (e.target.closest("[data-wkcancel]")) { WK.editing = null; wkDraw(); return; }
  const dd = e.target.closest("[data-wkdeldev]");
  if (dd) {
    if (dd.dataset.armed !== "1") { dd.dataset.armed = "1"; dd.textContent = "Click again to remove all of this device's results"; return; }
    const [r, j] = await api("api/walk/delete", { method: "POST", body: JSON.stringify({ device: dd.dataset.wkdeldev }) });
    if (r.ok) { WK.results = j.results; WK.filter = "all"; wkDraw(); }
    return;
  }
  const b = e.target.closest("[data-wkdel]");
  if (!b) return;
  if (b.dataset.wkdel === "*" && b.dataset.armed !== "1") { b.dataset.armed = "1"; b.textContent = "Click again to clear every result"; return; }
  const [r, j] = await api("api/walk/delete", { method: "POST", body: JSON.stringify(b.dataset.wkdel === "*" ? { all: true } : { id: b.dataset.wkdel }) });
  if (r.ok) { WK.results = j.results; wkDraw(); }
});
document.addEventListener("submit", async (e) => {
  const f = e.target.closest("[data-wkedit]");
  if (!f) return;
  e.preventDefault();
  const body = { id: f.dataset.wkedit, spot: canonPlace(f.spot.value.replace(/\s+/g, " ").trim()), device: f.device.value.trim() };
  const [r, j] = await api("api/walk/edit", { method: "POST", body: JSON.stringify(body) });
  if (r.ok) { WK.results = j.results; WK.editing = null; wkDraw(); }
  else f.querySelector(".help").textContent = j.error || `error ${r.status}`;
});
function viewWalk(x) {
  const v = $("#view");
  if (!SESSION && !WK.seeded && x.walk?.spots) {   // demo: its sample walk test, as if done on a phone
    WK.seeded = true;
    WK.demo = x.walk.spots.map((s, i) => ({ ...s, id: `demo${i}`, device: "Phone (demo)", link: "wifi" }));
  }
  if (v.dataset.walk !== "1") {
    v.dataset.walk = "1";
    const back = FROM_KIOSK_VIEW ? `<a class="button" href="./?kiosk">← Back to wall screen</a>` : `<a class="button ghost" href="${dashboardHref()}">← Dashboard</a>`;
    v.innerHTML = `
      <div class="view-bar">${back}<a class="button ghost" href="${pageHref("floorplan")}">Floor plan</a><a class="button ghost" href="${pageHref("wifi")}">Wi-Fi signal</a><a class="button ghost" href="${pageHref("airspace")}">Wi-Fi airspace</a>
        ${FROM_KIOSK_VIEW ? "" : `<button type="button" id="v-csv" class="ghost" title="Download the results as a spreadsheet file">⬇ CSV</button>`}</div>
      <p class="help wk-intro">Open this page on a phone or laptop, carry it to each place you care about (the kitchen, the garage, where a camera
        will go), type a name for the spot and press <b>Test here</b>. Each test takes about 15 seconds and measures this device's own Wi-Fi from
        that spot, so a newer phone or laptop shows what your Wi-Fi can really do there.</p>
      <div id="wk-me"></div>
      ${ON_BOX ? `<p class="warning">This is the lanpulse machine's own screen, so it can't test Wi-Fi: open this page on a phone or laptop instead. The results show here too.</p>` : ""}
      <form id="wk-form" class="wk-form" autocomplete="off"${ON_BOX ? " hidden" : ""}>
        <label>Spot <input id="wk-spot" list="wk-spots" maxlength="60" required placeholder="e.g. Kitchen, Garage, Back bedroom"></label>
        <datalist id="wk-spots"></datalist>
        <button type="submit" id="wk-go">Test here</button>
      </form>
      <div id="wk-progress" class="wk-progress" hidden></div>
      <div id="wk-places"></div>
      <div id="wk-laptop"></div>
      <h3 class="as-h">Walk test results</h3>
      <div id="wk-results"></div>`;
    $("#v-csv")?.addEventListener("click", downloadCsv);
    $("#wk-form").addEventListener("submit", (e) => { e.preventDefault(); const s = $("#wk-spot").value.replace(/\s+/g, " ").trim(); if (s) wkRun(canonPlace(s)); });
  }
  if (SESSION && !WK.asked) {                   // once the page knows it's on a lanpulse machine (SESSION loads separately)
    WK.asked = true;
    api("api/whoami").then(([r, j]) => { if (r.ok && j.ip) { WK.ip = j.ip.replace(/^::ffff:/, ""); if (!WK.busy) wkDraw(); } }).catch(() => {});
    api("api/walk").then(([r, j]) => { if (r.ok) { WK.results = j.results || []; WK.rev = j.rev || 0; if (!WK.busy) wkDraw(); } }).catch(() => {});
  }
  if (SESSION && WK.asked && x.walk?.rev && x.walk.rev !== WK.rev && !WK.busy && !WK.editing) {
    WK.rev = x.walk.rev;
    api("api/walk").then(([r, j]) => { if (r.ok) { WK.results = j.results || []; WK.rev = j.rev || WK.rev; if (!WK.busy && !WK.editing) wkDraw(); } }).catch(() => {});
  }
  if (SESSION && Date.now() - WK.live > 10 * 60_000) {      // router readings every minute while this page is open
    WK.live = Date.now();
    api("api/wifi/live", { method: "POST", body: "{}" }).catch(() => {});
  }
  if (!WK.busy && !WK.editing) wkDraw();
}

// ---------------------------------------------------------------- floor plan (?view=floorplan)
// A picture of the building with pins for places and router / mesh nodes, coloured by how good each spot is.
// Tap a pin for its place card; in "Arrange" mode drag pins, or pick a place or node and tap the picture.
const FP = { plan: null, armed: null, open: null, drag: null, edit: false };
const fpData = () => LAST_SNAP?.extras?.floorplans || { plans: [], pins: {} };
const fpNodes = () => (LAST_SNAP?.extras?.topology?.nodes || []).filter((n) => n.mac);
function fpNodeStatus(n) {
  if (!n.online) return ["poor", "offline"];
  const bh = n.backhaul;
  if (!bh) return ["good", n.role === "router" ? "main router" : "online"];
  if (bh.type === "wired") return ["good", "wired backhaul"];
  return bh.rssi != null ? [sigClass(bh.rssi), `Wi-Fi backhaul ${Math.round(bh.rssi)} dBm`] : ["fair", "Wi-Fi backhaul"];
}
function fpLabel(key) {
  if (key.startsWith("p:")) return key.slice(2);
  const n = fpNodes().find((m) => `n:${m.mac.toUpperCase()}` === key);
  return n ? n.name || n.mac : key.slice(2);
}
async function fpPin(body) {
  const [r, j] = await api("api/floorplan/pin", { method: "POST", body: JSON.stringify(body) });
  if (!r.ok) throw new Error(j.error || `error ${r.status}`);
  const pins = { ...fpData().pins };
  if (body.remove) delete pins[body.key]; else pins[body.key] = { plan: body.plan, x: body.x, y: body.y };
  if (LAST_SNAP?.extras?.floorplans) LAST_SNAP.extras.floorplans.pins = pins;
  fpDraw();
  setTimeout(refresh, 1500);
}
async function fpUpload(file, name) {
  const out = $("#fp-msg");
  if (!SESSION?.signed_in) {                   // sign in first, then carry on with the same picture
    AFTER_SIGNIN = () => fpUpload(file, name);
    return openSignIn("Sign in to add a floor plan.");
  }
  out.innerHTML = `<span class="spin"></span> Preparing the picture…`;
  try {
    // shrink big phone photos (and turn any format the browser can show into JPEG) before sending
    let blob = file;
    if (file.size > 3e6 || !/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
      const bmp = await createImageBitmap(file), k = Math.min(1, 2400 / Math.max(bmp.width, bmp.height));
      const cv = document.createElement("canvas");
      cv.width = Math.round(bmp.width * k); cv.height = Math.round(bmp.height * k);
      cv.getContext("2d").drawImage(bmp, 0, 0, cv.width, cv.height);
      blob = await new Promise((res) => cv.toBlob(res, "image/jpeg", 0.85));
    }
    out.innerHTML = `<span class="spin"></span> Uploading…`;
    const r = await fetch(`api/floorplan/upload?name=${encodeURIComponent(name || "Floor plan")}`, { method: "POST", body: blob, credentials: "same-origin" });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) { out.textContent = ""; AFTER_SIGNIN = () => fpUpload(file, name); return openSignIn("Sign in to add a floor plan."); }
    if (!r.ok) throw new Error(j.error || `error ${r.status}`);
    FP.plan = j.id; FP.edit = true;
    out.innerHTML = `Added. Now pick a place or node below and tap where it is on the picture.`;
    await refresh();
  } catch (err) {
    out.innerHTML = `<span class="weak">${err instanceof TypeError ? "The upload was cut off before the lanpulse machine answered. Check this device is still on the same network and try again."
      : esc(err.message || err)}</span>`;
  }
}
// No floor plan to hand? Sketch one: drag to draw each room as a box (snapped to a grid), tap a room to name it,
// say which side faces the street. Saved as a picture like any other floor plan. Rough is fine: pins only need
// "about here".
const SK = { rooms: [], sel: -1, drag: null };
const SK_W = 1200, SK_H = 800, SK_G = 20;
function skXY(e) {
  const r = $("#sk-canvas").getBoundingClientRect(), snap = (v) => Math.round(v / SK_G) * SK_G;
  return [snap(Math.min(SK_W, Math.max(0, (e.clientX - r.left) * SK_W / r.width))), snap(Math.min(SK_H, Math.max(0, (e.clientY - r.top) * SK_H / r.height)))];
}
function skDraw(clean) {
  const c = $("#sk-canvas"), g = c.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, SK_W, SK_H);
  for (let x = 0; x <= SK_W; x += SK_G) { g.strokeStyle = x % 100 ? "#eef1f5" : "#dde3ea"; g.lineWidth = 1; g.beginPath(); g.moveTo(x + .5, 0); g.lineTo(x + .5, SK_H); g.stroke(); }
  for (let y = 0; y <= SK_H; y += SK_G) { g.strokeStyle = y % 100 ? "#eef1f5" : "#dde3ea"; g.beginPath(); g.moveTo(0, y + .5); g.lineTo(SK_W, y + .5); g.stroke(); }
  SK.rooms.forEach((r, i) => {
    const on = !clean && i === SK.sel;
    g.fillStyle = on ? "rgba(15,118,110,.10)" : "rgba(30,58,138,.04)"; g.fillRect(r.x, r.y, r.w, r.h);
    g.strokeStyle = on ? "#0f766e" : "#333"; g.lineWidth = on ? 6 : 5; g.strokeRect(r.x, r.y, r.w, r.h);
    if (r.name) {
      g.fillStyle = "#444"; g.font = `${Math.max(16, Math.min(30, r.w / Math.max(4, r.name.length) * 1.6))}px sans-serif`;
      g.textAlign = "center"; g.textBaseline = "middle"; g.fillText(r.name, r.x + r.w / 2, r.y + r.h / 2, r.w - 10);
    }
  });
  const d = SK.drag;
  if (d?.moved) {
    g.setLineDash([10, 8]); g.strokeStyle = "#0f766e"; g.lineWidth = 4;
    g.strokeRect(Math.min(d.x0, d.x1), Math.min(d.y0, d.y1), Math.abs(d.x1 - d.x0), Math.abs(d.y1 - d.y0)); g.setLineDash([]);
  }
  const front = $("#sk-front")?.value.trim();
  if (front) {
    g.fillStyle = "#1e3a8a"; g.font = "bold 26px sans-serif"; g.textAlign = "center"; g.textBaseline = "bottom";
    g.fillText(`▼ ${front} ▼`, SK_W / 2, SK_H - 6);
  }
  const sel = SK.rooms[SK.sel];
  $("#sk-room").hidden = !sel;
  if (sel && document.activeElement !== $("#sk-name")) $("#sk-name").value = sel.name || "";
  $("#sk-undo").disabled = !SK.rooms.length;
}
function skOpen() {
  SK.rooms = []; SK.sel = -1; SK.drag = null;
  $("#fp-sketch").hidden = false;
  $("#sk-plan").value = $("#fp-name")?.value.trim() || "";
  skDraw();
  $("#fp-sketch").scrollIntoView({ block: "start", behavior: "smooth" });
}
function skBind() {
  const c = $("#sk-canvas");
  c.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    const [x, y] = skXY(e);
    SK.drag = { x0: x, y0: y, x1: x, y1: y, moved: false, cx: e.clientX, cy: e.clientY };
    try { c.setPointerCapture(e.pointerId); } catch { /* not a real pointer */ }
  });
  c.addEventListener("pointermove", (e) => {
    const d = SK.drag;
    if (!d) return;
    [d.x1, d.y1] = skXY(e);
    if (Math.hypot(e.clientX - d.cx, e.clientY - d.cy) > 6) d.moved = true;
    if (d.moved) skDraw();
  });
  c.addEventListener("pointerup", (e) => {
    const d = SK.drag;
    if (!d) return;
    SK.drag = null;
    [d.x1, d.y1] = skXY(e);
    const w = Math.abs(d.x1 - d.x0), h = Math.abs(d.y1 - d.y0);
    if (d.moved && w >= SK_G && h >= SK_G) {
      SK.rooms.push({ x: Math.min(d.x0, d.x1), y: Math.min(d.y0, d.y1), w, h, name: "" });
      SK.sel = SK.rooms.length - 1;
      skDraw();
      $("#sk-name").value = "";
      $("#sk-name").focus();
      return;
    }
    // a tap: pick the smallest room under it (rooms can sit inside bigger ones), or none
    const r = R => R.w * R.h, hit = SK.rooms.map((R, i) => [R, i]).filter(([R]) => d.x0 >= R.x && d.x0 <= R.x + R.w && d.y0 >= R.y && d.y0 <= R.y + R.h)
      .sort((a, b) => r(a[0]) - r(b[0]))[0];
    SK.sel = hit ? hit[1] : -1;
    skDraw();
  });
  $("#sk-name").addEventListener("input", () => { const sel = SK.rooms[SK.sel]; if (sel) { sel.name = $("#sk-name").value.slice(0, 30); skDraw(); } });
  $("#sk-front").addEventListener("input", () => skDraw());
  $("#fp-sketch").addEventListener("click", async (e) => {
    const id = e.target.closest("button")?.id;
    if (id === "sk-undo") { SK.rooms.pop(); SK.sel = -1; skDraw(); }
    else if (id === "sk-del") { SK.rooms.splice(SK.sel, 1); SK.sel = -1; skDraw(); }
    else if (id === "sk-done") { SK.sel = -1; skDraw(); }
    else if (id === "sk-cancel") { $("#fp-sketch").hidden = true; }
    else if (id === "sk-save") {
      SK.sel = -1; skDraw(true);
      const blob = await new Promise((res) => $("#sk-canvas").toBlob(res, "image/png"));
      const before = FP.plan, rooms = SK.rooms.filter((r) => r.name.trim());
      await fpUpload(new File([blob], "sketch.png", { type: "image/png" }), $("#sk-plan").value.trim() || "Sketch");
      if (FP.plan && FP.plan !== before) {
        $("#fp-sketch").hidden = true;
        // each named room becomes a place, pinned in its middle (unless that place is already on a plan)
        const pinned = fpData().pins || {};
        for (const r of rooms) {
          const key = `p:${canonPlace(r.name.replace(/\s+/g, " ").trim())}`;
          if (pinned[key]) continue;
          try { await fpPin({ key, plan: FP.plan, x: +((r.x + r.w / 2) / SK_W).toFixed(4), y: +((r.y + r.h / 2) / SK_H).toFixed(4) }); } catch { /* leave it to place by hand */ }
        }
        $("#fp-msg").innerHTML = rooms.length ? "Added, with a pin for each named room. Pick more places or nodes below and tap where they are." : $("#fp-msg").innerHTML;
      }
    }
  });
}
const SKETCH_HTML = `<div id="fp-sketch" class="panel fp-sketch" hidden>
  <h3>Sketch the rooms</h3>
  <p class="help">Drag to draw each room as a box (it snaps to the grid); tap a room to name or remove it. Leave space around the
    building for outside spots (parking, doors, the garden). Rough is fine: pins only need "about here".</p>
  <canvas id="sk-canvas" width="${SK_W}" height="${SK_H}"></canvas>
  <div id="sk-room" class="fp-addrow" hidden><label>Room name <input id="sk-name" maxlength="30" placeholder="e.g. Kitchen, Hall, Office"></label>
    <button type="button" class="ghost" id="sk-done">OK</button><button type="button" class="ghost" id="sk-del">Remove room</button></div>
  <div class="fp-addrow"><label>Street side (written along the bottom) <input id="sk-front" maxlength="30" placeholder="e.g. Main St, front door"></label>
    <label>Name of this plan <input id="sk-plan" maxlength="40" placeholder="Ground floor"></label></div>
  <p class="fp-addrow"><button type="button" class="ghost" id="sk-undo">Undo last room</button><span class="spacer"></span>
    <button type="button" class="ghost" id="sk-cancel">Cancel</button><button type="button" id="sk-save">Save as floor plan</button></p>
</div>`;
function fpAddForm(first) {
  if (!SESSION || KIOSK) return "";
  const touch = matchMedia("(pointer: coarse)").matches;
  return `<details class="as-helper fp-add"${first ? " open" : ""}><summary>${first ? "Add a floor plan" : "+ Add another floor plan"}</summary><div class="panel">
    <p class="help">One per floor or area (e.g. <i>Ground floor</i>, <i>Outside</i>). No plan to hand? Any of these works:</p>
    <ul class="help fp-ways">
      <li><b>Sketch the rooms</b> here: boxes for rooms, with names. Quickest on a laptop, fine with a finger.</li>
      <li><b>Take a photo</b> of a rough sketch on paper, or of the fire-exit plan on a wall.</li>
      <li><b>Choose a picture</b> you have: a drawing, or a screenshot of the property on a map (good for outside spots).</li>
    </ul>
    <div class="fp-addrow"><label>Name <input id="fp-name" maxlength="40" placeholder="Ground floor"></label></div>
    <div class="fp-addrow fp-ways-btns">
      <button type="button" id="fp-sketch-btn">✏️ Sketch the rooms</button>
      <button type="button" class="${touch ? "" : "ghost"}" id="fp-cam-btn">📷 Take a photo</button>
      <button type="button" class="ghost" id="fp-choose">🖼 Choose a picture…</button>
      <input id="fp-cam" type="file" accept="image/*" capture="environment" hidden><input id="fp-file" type="file" accept="image/*" hidden></div>
    <p class="help">Needs the administrator sign-in. Big photos are shrunk before sending.</p>
  </div></details>`;
}
function viewFloorplan(x) {
  const v = $("#view");
  if (v.dataset.fp !== "1") {
    v.dataset.fp = "1";
    const back = FROM_KIOSK_VIEW ? `<a class="button" href="./?kiosk">← Back to wall screen</a>` : `<a class="button ghost" href="${dashboardHref()}">← Dashboard</a>`;
    v.innerHTML = `<div class="view-bar">${back}<a class="button ghost" href="${pageHref("walk")}">Places &amp; walk test</a></div>
      <div id="fp-tabs" class="fp-tabs"></div>
      <div id="fp-msg" class="help fp-msg"></div>
      <div id="fp-stage"></div>
      <div id="fp-legend"></div>
      <div id="fp-card"></div>
      <div id="fp-tools"></div>
      <div id="fp-addwrap"></div>
      ${KIOSK ? "" : SKETCH_HTML}`;
    v.addEventListener("change", (e) => {
      if ((e.target.id === "fp-file" || e.target.id === "fp-cam") && e.target.files[0])
        fpUpload(e.target.files[0], $("#fp-name")?.value.trim() || (e.target.id === "fp-cam" ? "Photo" : ""));
    });
    if ($("#sk-canvas")) skBind();
  }
  if (!FP.drag) fpDraw();
}
function fpDraw() {
  const d = fpData(), plans = d.plans || [];
  if (!plans.some((p) => p.id === FP.plan)) FP.plan = plans[0]?.id || null;
  const plan = plans.find((p) => p.id === FP.plan);
  const editing = canPlace() && FP.edit;
  $("#fp-tabs").innerHTML = plans.length ? `${plans.map((p) => `<button type="button" class="chip${p.id === FP.plan ? " on" : ""}" data-fpplan="${esc(p.id)}">${esc(p.name)}</button>`).join("")}
    ${canPlace() ? `<button type="button" class="ghost small" id="fp-edit" aria-pressed="${FP.edit}">${FP.edit ? "Done arranging" : "Arrange pins"}</button>` : ""}` : "";
  // built once (and again only when the first plan arrives or the last goes): a refresh must never replace the
  // file picker while someone is choosing a photo, or the chosen picture goes nowhere
  if (!$("#fp-addwrap").innerHTML || String(!plans.length) !== $("#fp-addwrap").dataset.first) {
    $("#fp-addwrap").innerHTML = fpAddForm(!plans.length);
    $("#fp-addwrap").dataset.first = String(!plans.length);
  }
  if (!plan) {
    $("#fp-stage").innerHTML = !SESSION ? `<p class="help">Demo: on a lanpulse machine you can add a picture of the building here and put your places and mesh nodes on it.</p>`
      : `<p class="help">No floor plan yet.${KIOSK ? "" : " Add a picture of the building below, then put your places (from the walk test) and your router's mesh nodes on it."}</p>`;
    $("#fp-legend").innerHTML = $("#fp-card").innerHTML = $("#fp-tools").innerHTML = "";
    return;
  }
  // the picture stays put between refreshes; only the pins are redrawn
  let wrap = $("#fp-wrap");
  if (!wrap || wrap.dataset.plan !== plan.id) {
    $("#fp-stage").innerHTML = `<div id="fp-wrap" class="fp-wrap" data-plan="${esc(plan.id)}"><img class="fp-img" alt="${esc(plan.name)}" draggable="false"
      src="${plan.src ? esc(plan.src) : `api/floorplan/img/${esc(plan.id)}?t=${plan.t || 0}`}"><div id="fp-pins" class="fp-pins"></div></div>`;
    wrap = $("#fp-wrap");
  }
  wrap.classList.toggle("editing", editing);
  wrap.classList.toggle("armed", !!FP.armed);
  const c = placeCtx(WK.results || LAST_SNAP?.extras?.walk?.spots || []);
  const pins = Object.entries(d.pins || {}).filter(([, p]) => p.plan === plan.id);
  const nodes = new Map(fpNodes().map((n) => [`n:${n.mac.toUpperCase()}`, n]));
  $("#fp-pins").innerHTML = pins.map(([key, p]) => {
    const isNode = key.startsWith("n:"), node = nodes.get(key);
    const [st, why] = isNode ? (node ? fpNodeStatus(node) : ["none", "not in the router's list now"]) : placeStatus(key.slice(2), c);
    const n = isNode ? 0 : (c.by.get(key.slice(2).toLowerCase()) || []).length;
    return `<button type="button" class="fp-pin s-${st}${isNode ? " node" : ""}${FP.open === key ? " open" : ""}" style="left:${(p.x * 100).toFixed(2)}%;top:${(p.y * 100).toFixed(2)}%"
      data-fpkey="${esc(key)}" title="${esc([fpLabel(key), ...(Array.isArray(why) ? why : [why])].join("\n"))}">
<span>${esc(fpLabel(key))}${n ? ` <em>${n}</em>` : ""}</span></button>`;
  }).join("");
  $("#fp-legend").innerHTML = `<p class="help fp-legend"><span class="fp-dot s-good"></span> good <span class="fp-dot s-fair"></span> OK
    <span class="fp-dot s-poor"></span> poor / offline <span class="fp-dot s-none"></span> nothing measured yet · <span class="fp-dot sq s-good"></span> square = router / mesh node ·
    A place's colour is the worst of its walk test, the best 2.4 GHz signal a laptop heard there (what a camera needs) and its devices' signal now.
    ${canPlace() && !FP.edit ? "Tap a pin for details; <b>Arrange pins</b> to add or move them." : "Tap a pin for details."}</p>`;
  // the open pin's card
  const k = FP.open && d.pins?.[FP.open]?.plan === plan.id ? FP.open : null;
  if (!k) $("#fp-card").innerHTML = "";
  else if (k.startsWith("p:")) $("#fp-card").innerHTML = placeCard(k.slice(2), c) + (canPlace() ? `<p><button type="button" class="ghost small" data-fpunpin="${esc(k)}">Take ${esc(k.slice(2))} off the plan</button></p>` : "");
  else {
    const n = nodes.get(k), [st, why] = n ? fpNodeStatus(n) : ["none", "not in the router's list now"];
    const clients = n ? mergedDevices(LAST_SNAP.extras || {}).filter((dv) => dv.online && dv.link?.node === n.name) : [];
    const weak = clients.filter((dv) => dv.link?.rssi != null && dv.link.rssi < WEAK_RSSI);
    $("#fp-card").innerHTML = `<div class="pl-card"><div class="pl-head"><b>📡 ${esc(fpLabel(k))}</b><span class="wk-v ${st === "none" ? "" : st}">${esc(why)}</span></div>
      ${n ? `<p class="help">${[n.model, n.ip, n.role].filter(Boolean).map(esc).join(" · ")}</p>
      <p>${clients.length} device${clients.length === 1 ? "" : "s"} connected${weak.length ? `, <span class="weak">${weak.length} with a weak signal</span>: ${weak.map((dv) => `${devLabel(dv)} (${Math.round(dv.link.rssi)} dBm${placeOf(dv) ? `, ${esc(placeOf(dv))}` : ""})`).join(", ")}` : ""}.</p>` : ""}
      ${canPlace() ? `<button type="button" class="ghost small" data-fpunpin="${esc(k)}">Take it off the plan</button>` : ""}</div>`;
  }
  // arranging: what can still go on this plan
  if (!editing) { $("#fp-tools").innerHTML = ""; return; }
  const on = new Set(Object.keys(d.pins || {}));
  const placeKeys = knownPlaces().map((p) => `p:${p}`), nodeKeys = [...nodes.keys()];
  const chip = (key) => `<button type="button" class="chip${FP.armed === key ? " on" : ""}${on.has(key) ? " placed" : ""}" data-fparm="${esc(key)}">${key.startsWith("n:") ? "📡 " : "📍 "}${esc(fpLabel(key))}${on.has(key) ? " ✓" : ""}</button>`;
  $("#fp-tools").innerHTML = `<div class="panel fp-tools-in">
    <p><b>${FP.armed ? `Now tap the picture where ${esc(fpLabel(FP.armed))} is.` : "Pick a place or node, then tap the picture where it is."}</b>
      <span class="help">Drag a pin to move it. ✓ = already on a plan (tapping again moves it here).</span></p>
    ${placeKeys.length ? `<p class="fp-chips"><span class="help">Places</span> ${placeKeys.map(chip).join("")}</p>` : ""}
    ${nodeKeys.length ? `<p class="fp-chips"><span class="help">Router / mesh nodes</span> ${nodeKeys.map(chip).join("")}</p>` : `<p class="help">Router / mesh nodes appear here once the router login is set (admin view).</p>`}
    <form id="fp-newplace" class="fp-addrow"><label>New place <input id="fp-np" maxlength="60" placeholder="e.g. North parking lot"></label><button type="submit" class="ghost">Pin it</button></form>
    ${SESSION?.signed_in ? `<p class="help">This picture: <button type="button" class="ghost small" data-fprename="${esc(plan.id)}">Rename</button>
      <button type="button" class="ghost small" data-fpdel="${esc(plan.id)}">Remove picture</button></p>` : ""}
  </div>`;
}
// position from a pointer event, as 0-1 across and down the picture
function fpPos(e) {
  const r = $("#fp-wrap .fp-img").getBoundingClientRect();
  return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
}
document.addEventListener("click", async (e) => {
  if (VIEW !== "floorplan") return;
  const t = e.target;
  if (t.id === "fp-choose") return $("#fp-file").click();
  if (t.id === "fp-cam-btn") return $("#fp-cam").click();
  if (t.id === "fp-sketch-btn") return skOpen();
  const b = t.closest("[data-fpplan], #fp-edit, [data-fparm], [data-fpunpin], [data-fpdel], [data-fprename], .fp-pin");
  if (b?.dataset.fpplan) { FP.plan = b.dataset.fpplan; FP.open = null; return fpDraw(); }
  if (b?.id === "fp-edit") { FP.edit = !FP.edit; FP.armed = null; return fpDraw(); }
  if (b?.dataset.fparm) { FP.armed = FP.armed === b.dataset.fparm ? null : b.dataset.fparm; return fpDraw(); }
  if (b?.dataset.fpunpin) { FP.open = null; try { await fpPin({ key: b.dataset.fpunpin, remove: true }); } catch (err) { b.textContent = err.message; } return; }
  if (b?.dataset.fprename) {
    const p = fpData().plans.find((q) => q.id === b.dataset.fprename);   // renamed in place (no browser dialogs)
    b.outerHTML = `<form class="fp-ren"><input id="fp-rn" maxlength="40" value="${esc(p?.name || "")}"> <button type="submit" class="ghost small">Save</button></form>`;
    $("#fp-rn").focus();
    return;
  }
  if (b?.dataset.fpdel) {
    if (b.dataset.armed !== "1") { b.dataset.armed = "1"; b.textContent = "Click again: removes the picture and its pins"; return; }
    const [r, j] = await api("api/floorplan/delete", { method: "POST", body: JSON.stringify({ id: b.dataset.fpdel }) });
    if (!r.ok) { b.textContent = j.error || "Couldn't"; return; }
    FP.plan = null; FP.open = null; await refresh(); return;
  }
  if (b?.classList.contains("fp-pin")) {
    if (FP.dragged) { FP.dragged = false; return; }
    FP.open = FP.open === b.dataset.fpkey ? null : b.dataset.fpkey;
    fpDraw();
    if (FP.open) $("#fp-card").scrollIntoView({ block: "nearest", behavior: "smooth" });
    return;
  }
  if (FP.armed && t.closest("#fp-wrap")) {
    const key = FP.armed, pos = fpPos(e);
    FP.armed = null;
    try { await fpPin({ key, plan: FP.plan, ...pos }); } catch (err) { $("#fp-msg").textContent = err.message; }
  }
});
document.addEventListener("submit", async (e) => {
  if (e.target.id === "fp-newplace") {
    e.preventDefault();
    const p = $("#fp-np").value.replace(/\s+/g, " ").trim();
    if (!p) return;
    FP.armed = `p:${canonPlace(p)}`;
    fpDraw();
  } else if (e.target.classList.contains("fp-ren")) {
    e.preventDefault();
    const id = FP.plan, name = $("#fp-rn").value.trim();
    const [r] = await api("api/floorplan/rename", { method: "POST", body: JSON.stringify({ id, name }) });
    if (r.ok) await refresh();
  }
});
// dragging pins while arranging (mouse, pen or finger)
document.addEventListener("pointerdown", (e) => {
  const pin = e.target.closest(".fp-wrap.editing .fp-pin");
  if (!pin || VIEW !== "floorplan") return;
  e.preventDefault();
  FP.drag = { key: pin.dataset.fpkey, pin, x0: e.clientX, y0: e.clientY, moved: false };
  try { pin.setPointerCapture(e.pointerId); } catch { /* not a real pointer */ }
});
document.addEventListener("pointermove", (e) => {
  const d = FP.drag;
  if (!d) return;
  if (!d.moved && Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 5) return;
  d.moved = true;
  const p = fpPos(e);
  d.pin.style.left = `${p.x * 100}%`; d.pin.style.top = `${p.y * 100}%`;
});
document.addEventListener("pointerup", async (e) => {
  const d = FP.drag;
  if (!d) return;
  FP.drag = null;
  if (!d.moved) return;
  FP.dragged = true;                         // swallow the click that follows this drag, and only that one
  setTimeout(() => { FP.dragged = false; }, 0);
  try { await fpPin({ key: d.key, plan: FP.plan, ...fpPos(e) }); } catch (err) { $("#fp-msg").textContent = err.message; }
});

function viewAlerts(x) {
  const v = $("#view");
  if (v.dataset.alerts !== "1") {
    v.dataset.alerts = "1";
    const back = FROM_KIOSK_VIEW ? `<a class="button" href="./?kiosk">← Back to wall screen</a>`
      : params.get("back") === "admin" ? `<a class="button ghost" href="./?admin">← Admin view</a>`
      : `<a class="button ghost" href="${dashboardHref()}">← Dashboard</a>`;
    v.innerHTML = `
      <div class="view-bar">${back}
        <input id="al-q" type="search" placeholder="Search name, IP address, maker…" autocomplete="off"></div>
      <div id="al-top"></div>
      <div id="al-body"><p class="help">Loading…</p></div>`;
    $("#al-q").addEventListener("input", (e) => { AL.q = e.target.value.toLowerCase(); alertsDraw(); });
    v.addEventListener("change", alertsChange);
    v.addEventListener("click", alertsClick);
    toolsKioskReturn();
  }
  const a = alertsAuth();
  if (a === AL.authKey && (a || AL.data)) { if (AL.demo) alertsDraw(); return; }
  AL.authKey = a;
  if (a === "demo") { AL.demo = true; AL.data = AL.data || alertsDemoData(x); alertsDraw(); return; }
  if (a === "loading") { $("#al-body").innerHTML = `<p class="help">Connecting to the lanpulse machine…</p>`; return; }
  if (a === "signin") {
    $("#al-body").innerHTML = `<p class="warning">Sign in as administrator to choose what sends alerts. <button type="button" id="al-signin">Admin</button></p>`;
    $("#al-signin").onclick = () => { AFTER_SIGNIN = () => renderView(LAST_SNAP); openSignIn("Sign in to choose what sends alerts."); };
    return;
  }
  alertsLoad();
}

async function alertsLoad() {
  try {
    const [r, j] = await api("api/alerts");
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    AL.data = j;
  } catch (err) { AL.msg = `Couldn't load the alert settings: ${err.message}`; AL.msgOk = false; }
  alertsDraw();
}

const alSwitch = (key, on, label) => `<label class="sw${AL.busy.has(key) ? " busy" : ""}">
  <input type="checkbox" role="switch" data-k="${esc(key)}"${on ? " checked" : ""}${AL.busy.has(key) ? " disabled" : ""} aria-label="${esc(label)}"><span></span></label>`;
const alMatch = (...f) => !AL.q || f.some((s) => s && String(s).toLowerCase().includes(AL.q));

function alertsDraw() {
  const d = AL.data;
  const top = $("#al-top");
  if (!d) { top.innerHTML = AL.msg ? `<p class="result bad">${esc(AL.msg)}</p>` : ""; return; }
  top.innerHTML = [
    AL.demo ? `<p class="warning">This is the demo: switches change only this page. On a lanpulse machine they decide what sends a phone alert.</p>` : "",
    d.silenced ? `<p class="warning">All of lanpulse's own alerts are turned off on the lanpulse machine (<code>LANPULSE_ALERTS=0</code> in lanpulse.env). Uptime Kuma's alerts still follow the switches below.</p>` : "",
    !d.phone ? `<p class="warning">No phone-alert topic is set up yet, so nothing is sent. The switches are saved and start working once you set one up (see <b>Phone alerts</b> in the admin view).</p>`
      : `<p class="help">Switched-on items send a phone alert (ntfy) when they stop working, and again when they recover. Switched-off items are still checked and shown on the dashboard; they just don't alert.</p>`,
    AL.msg ? `<p class="result ${AL.msgOk ? "good" : "bad"}">${esc(AL.msg)}</p>` : "",
  ].join("");
  const sec = (title, help, rows, bulk) => rows.length ? `<section class="al-sec"><div class="al-head"><h3>${title}</h3>${bulk || ""}</div>${help ? `<p class="help">${help}</p>` : ""}<div class="al-list">${rows.join("")}</div></section>` : "";
  const row = (key, on, name, sub, extra = "") => `<div class="al-row${on ? "" : " off"}"><div class="al-name"><b>${name}</b>${sub ? `<span>${sub}</span>` : ""}</div>${extra}${alSwitch(key, on, typeof name === "string" ? name.replace(/<[^>]+>/g, "") : "")}</div>`;
  const bulk = (k) => `<span class="al-bulk"><button type="button" class="ghost small" data-bulk="${k}:1">All on</button><button type="button" class="ghost small" data-bulk="${k}:0">All off</button></span>`;

  // watched devices and checks, by group
  const mons = d.monitors.filter((m) => alMatch(m.name, m.target, m.group));
  const groups = [...new Set(mons.map((m) => m.group))];
  const monRows = groups.flatMap((g) => [`<div class="al-group">${esc(g)}</div>`,
    ...mons.filter((m) => m.group === g).map((m) => row(`m:${m.id}`, m.on, esc(m.name),
      `<span class="mono">${esc(m.target)}</span>${m.on && !m.attached && d.phone ? ` · <span class="weak">alert not attached yet</span>` : ""}`,
      m.box ? "" : `<button type="button" class="ghost small al-unwatch${AL.confirm === m.id ? " sure" : ""}" data-unwatch="${m.id}"${AL.busy.has(`m:${m.id}`) ? " disabled" : ""}
        title="Stop checking this device and remove it from the dashboard">${AL.confirm === m.id ? "Remove it?" : "Stop watching"}</button>`))]);
  const ckRows = [
    ...(alMatch("new devices joining the network") ? [row("n:new", d.new_devices !== false, "New devices joining the network", "One message listing devices seen for the first time")] : []),
    ...d.checks.filter((c) => alMatch(c.name, c.group, c.message)).map((c) => row(`c:${c.id}`, c.on, esc(c.name),
      `${esc(c.group || "")}${c.message ? ` · ${esc(c.message.slice(0, 120))}` : ""}`)),
  ];
  const devs = d.devices.filter((x) => alMatch(x.name, x.hint, x.ip, x.mac, x.vendor))
    .sort((a, b) => (b.online - a.online) || ipNum(a.ip) - ipNum(b.ip));
  const devRows = devs.map((x) => {
    const nm = x.name ? (x.named ? esc(x.name) : `“${esc(x.name)}”`) : x.hint ? `<i>Probably ${esc(x.hint)}</i>` : esc(x.vendor || "Unknown device");
    return row(`w:${x.ip}`, false, nm, `<span class="mono">${esc(x.ip)}</span>${x.vendor ? ` · ${esc(x.vendor)}` : ""}${x.online ? "" : " · offline now"}${x.new ? ` · <span class="new-chip">new</span>` : ""}`);
  });
  $("#al-body").innerHTML =
    sec("Watched devices and checks", "On: shown on the dashboard and sends a phone alert when it stops responding. Off: hidden from the dashboard and no alert; Uptime Kuma keeps checking it quietly, so its history carries on and switching it back on brings it straight back. <b>Stop watching</b> removes it completely (it moves to the list below).", monRows, mons.length > 1 ? bulk("m") : "") +
    sec("Network health and new devices", "The lanpulse machine's own checks (every 10 minutes) and its own health. Off: no phone alert (the tile still shows on the dashboard).", ckRows, ckRows.length > 1 ? bulk("c") : "") +
    sec("Other devices on this network", "Not watched yet. Switching one on starts watching it (ping every minute) with alerts on; Uptime Kuma restarts for a few seconds to add it.", devRows, "") +
    (!mons.length && !ckRows.length && !devRows.length ? `<p class="help">Nothing matches “${esc(AL.q)}”.</p>` : "");
}

async function alertsSend(body, keys, okMsg) {
  keys.forEach((k) => AL.busy.add(k));
  alertsDraw();
  try {
    if (AL.demo) {
      await new Promise((ok) => setTimeout(ok, 300));
      for (const [id, on] of Object.entries(body.monitors || {})) { const m = AL.data.monitors.find((x) => String(x.id) === id); if (m) m.on = on; }
      for (const [id, on] of Object.entries(body.checks || {})) { const c = AL.data.checks.find((x) => x.id === id); if (c) c.on = on; }
      if (typeof body.new_devices === "boolean") AL.data.new_devices = body.new_devices;
      for (const id of body.unwatch || []) {
        const m = AL.data.monitors.find((x) => String(x.id) === String(id));
        AL.data.monitors = AL.data.monitors.filter((x) => x !== m);
        if (m && /^[\d.]+$/.test(m.target)) AL.data.devices.push({ ip: m.target, name: m.name, named: true, online: true });
      }
      for (const w of body.watch || []) {
        AL.data.devices = AL.data.devices.filter((x) => x.ip !== w.ip);
        AL.data.monitors.push({ id: 9000 + AL.data.monitors.length, name: w.name, group: "Devices", type: "ping", target: w.ip, on: true, attached: true });
      }
      AL.msg = okMsg; AL.msgOk = true;
    } else {
      const [r, j] = await api("api/alerts", { method: "POST", body: JSON.stringify(body) });
      if (j.monitors) AL.data = j;
      if (r.status === 401) { SESSION.signed_in = false; AL.authKey = null; AL.msg = ""; keys.forEach((k) => AL.busy.delete(k)); renderView(LAST_SNAP); return; }
      AL.msg = r.ok ? okMsg : j.error || `Failed (HTTP ${r.status})`;
      AL.msgOk = r.ok;
    }
  } catch (err) { AL.msg = `Couldn't reach the lanpulse machine: ${err.message}`; AL.msgOk = false; }
  keys.forEach((k) => AL.busy.delete(k));
  alertsDraw();
}

function alertsBody(entries) {
  const body = {};
  for (const [k, on] of entries) {
    const [t, id] = [k.slice(0, 1), k.slice(2)];
    if (t === "m") (body.monitors ||= {})[id] = on;
    else if (t === "c") (body.checks ||= {})[id] = on;
    else if (t === "n") body.new_devices = on;
  }
  return body;
}

function alertsChange(e) {
  const inp = e.target.closest("input[data-k]");
  if (!inp) return;
  const k = inp.dataset.k, on = inp.checked;
  if (k.startsWith("w:")) {
    const dv = AL.data.devices.find((x) => x.ip === k.slice(2));
    const name = (dv && (dv.name || (dv.hint && `Probably ${dv.hint}`) || dv.vendor)) || `Device ${k.slice(2)}`;
    alertsSend({ watch: [{ ip: k.slice(2), name: name.slice(0, 80), description: dv?.vendor || "" }] }, [k],
      `Now watching ${name} (${k.slice(2)}) with alerts on.`);
    return;
  }
  const label = inp.getAttribute("aria-label");
  alertsSend(alertsBody([[k, on]]), [k], `Alerts ${on ? "on" : "off"}: ${label}.`);
}

function alertsClick(e) {
  const u = e.target.closest("[data-unwatch]");
  if (u) {
    const id = +u.dataset.unwatch;
    if (AL.confirm !== id) { AL.confirm = id; alertsDraw(); return; }   // second click confirms
    AL.confirm = null;
    const m = AL.data.monitors.find((x) => x.id === id);
    alertsSend({ unwatch: [id] }, [`m:${id}`], `Stopped watching ${m ? m.name : "it"}. It leaves the dashboard in a few seconds.`);
    return;
  }
  if (AL.confirm != null && !e.target.closest(".al-unwatch")) { AL.confirm = null; alertsDraw(); }
  const b = e.target.closest("[data-bulk]");
  if (!b) return;
  const [sec, v] = b.dataset.bulk.split(":"), on = v === "1";
  const keys = sec === "m" ? AL.data.monitors.filter((m) => alMatch(m.name, m.target, m.group)).map((m) => `m:${m.id}`)
    : [...(alMatch("new devices joining the network") ? ["n:new"] : []), ...AL.data.checks.filter((c) => alMatch(c.name, c.group, c.message)).map((c) => `c:${c.id}`)];
  if (!keys.length) return;
  alertsSend(alertsBody(keys.map((k) => [k, on])), keys, `Alerts ${on ? "on" : "off"} for ${keys.length} item${keys.length === 1 ? "" : "s"}.`);
}

// ---------------------------------------------------------------- History page (?view=history)
function fmtDur(s) {
  if (s == null) return "";
  if (s < 60) return `${Math.max(1, Math.round(s))} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400) { const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60); return m ? `${h} h ${m} min` : `${h} h`; }
  const d = Math.floor(s / 86400), h = Math.round((s % 86400) / 3600);
  return h ? `${d} d ${h} h` : `${d} d`;
}
const whenText = (iso) => {
  const d = new Date(iso);
  return d.toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
};
// outages that overlap the last `days` days, with the downtime inside that window
function outagesIn(m, days) {
  const from = Date.now() - days * 86400_000;
  return (m.outages || []).map(([a, b, s]) => {
    const A = Date.parse(a), B = b ? Date.parse(b) : Date.now();
    return { start: a, end: b, dur: s, inside: Math.max(0, (B - Math.max(A, from)) / 1000) };
  }).filter((o) => (o.end ? Date.parse(o.end) : Date.now()) >= from);
}
function historyCount(x, days) {
  return (x.history?.monitors || []).reduce((n, m) => n + outagesIn(m, days).length, 0);
}

function viewHistory(x) {
  const h = x.history || {};
  const days = +viewState.filter || 7;
  const from = Date.now() - days * 86400_000;
  $("#v-filters").querySelectorAll(".chip span").forEach((s) => (s.textContent = ""));
  if (!h.monitors && !(h.changes || []).length) {
    $("#v-summary").innerHTML = `<p class="warning">No history yet. It is collected from Uptime Kuma and the network checks, and fills in over the first hours.</p>`;
    $("#v-table").innerHTML = "";
    return;
  }
  const q = viewState.q;
  const mons = (h.monitors || []).filter((m) => !q || m.name.toLowerCase().includes(q));

  // per check: uptime, outages, downtime, and a strip of hours (24 h) or days
  const rows = mons.map((m) => {
    const src = days === 1 ? (m.hourly || []).filter(([t]) => t * 1000 >= from - 3600_000) : (m.daily || []).filter(([t]) => t * 1000 >= from - 86400_000);
    const up = src.reduce((a, r) => a + r[1], 0), down = src.reduce((a, r) => a + r[2], 0);
    const outs = outagesIn(m, days);
    const cells = [];
    const step = days === 1 ? 3600 : 86400, n = days === 1 ? 24 : days;
    const end = Math.floor(Date.now() / 1000 / step) * step;
    const by = new Map(src.map((r) => [r[0], r]));
    for (let k = n - 1; k >= 0; k--) {
      const t = end - k * step, r = by.get(t);
      const pct = r && r[1] + r[2] ? r[1] / (r[1] + r[2]) : null;
      const cls = pct == null ? "none" : pct >= 0.9999 ? "up" : pct >= 0.98 ? "dip" : "down";
      // daily buckets start at UTC midnight, so name the day in UTC (local time would show the day before in the Americas)
      const label = new Date(t * 1000).toLocaleString(undefined, days === 1 ? { hour: "numeric" } : { month: "short", day: "numeric", timeZone: "UTC" });
      cells.push(`<i class="${cls}" title="${esc(label)}: ${pct == null ? "no data" : `${(pct * 100).toFixed(pct >= 0.9995 ? 0 : 1)}% up`}"></i>`);
    }
    return { m, pct: up + down ? up / (up + down) : null, up, down, outs,
             downtime: outs.reduce((a, o) => a + o.inside, 0), strip: cells.join("") };
  }).sort((a, b) => (a.pct ?? 2) - (b.pct ?? 2) || b.outs.length - a.outs.length || a.m.name.localeCompare(b.m.name));

  const allOut = rows.flatMap((r) => r.outs.map((o) => ({ ...o, name: r.m.name })));
  const longest = allOut.reduce((a, o) => (o.dur > (a?.dur || 0) ? o : a), null);
  const totUp = rows.reduce((a, r) => a + r.up, 0), totDown = rows.reduce((a, r) => a + r.down, 0);
  const range = days === 1 ? "24 hours" : `${days} days`;
  const started = h.from && Date.parse(h.from) > from ? `<p class="help">History started ${esc(whenText(h.from))}, so this covers less than ${range}.</p>` : "";
  const card = (big, small, cls = "") => `<div class="hcard ${cls}"><b>${big}</b><span>${small}</span></div>`;
  $("#v-summary").innerHTML = `
    <div class="hcards">
      ${card(allOut.length, `outage${allOut.length === 1 ? "" : "s"} in ${range}`, allOut.length ? "bad" : "good")}
      ${card(allOut.length ? fmtDur(allOut.reduce((a, o) => a + o.inside, 0)) : "none", "total downtime")}
      ${card(longest ? fmtDur(longest.dur) : "none", longest ? `longest: ${esc(longest.name)}` : "longest outage")}
      ${card(totUp + totDown ? `${((totUp / (totUp + totDown)) * 100).toFixed(totUp === totUp + totDown ? 0 : 2)}%` : "–", "of all checks succeeded")}
    </div>${started}`;

  // timeline: Kuma outages/recoveries + changes in the network checks, newest first
  const label = { up: "OK", warn: "needs a look", down: "problem", unknown: "unknown", pending: "checking", maintenance: "maintenance" };
  const ev = [
    ...(h.events || []).filter((e) => !e.first && (e.s === "down" || (e.s === "up" && e.dur_s != null) || e.s === "maintenance"))
      .map((e) => ({ t: e.t, s: e.s, name: e.name,
        text: e.s === "down" ? `stopped responding${e.msg ? `: ${e.msg}` : ""}` : e.s === "up" ? `back up after ${fmtDur(e.dur_s)}` : "maintenance started" })),
    ...(h.changes || []).map((c) => c.kind === "boot"
      ? { t: c.t, s: "restart", name: c.name, text: `restarted: ${c.msg}. Nothing was checked during that time.` }
      : c.kind === "network"
      ? { t: c.t, s: "restart", name: c.name, text: `moved to another network: ${c.msg}. From here on it watches that network's devices.` }
      : { t: c.t, s: c.s === "up" ? "up" : c.s === "down" ? "down" : "warn", name: c.name,
        text: `${label[c.from] || c.from} → ${label[c.s] || c.s}${c.msg ? `: ${c.msg}` : ""}` }),
  ].filter((e) => Date.parse(e.t) >= from && (!q || e.name.toLowerCase().includes(q))).sort((a, b) => b.t.localeCompare(a.t));
  CSV = { name: `history-${days}d`, head: ["When", "Check", "What", "Details"],
    rows: ev.map((e) => [new Date(e.t).toISOString(), e.name, { down: "outage", up: "recovered", restart: "box", warn: "needs a look", maintenance: "maintenance" }[e.s] || e.s, e.text]) };

  // speed tests and newly seen devices in the range
  // Speedtest Tracker times are UTC without a zone marker; tsOf() reads them as UTC
  const speed = ((x.speed || {}).history || []).map((r) => ({ ...r, at: new Date(tsOf(r.at)).toISOString() })).filter((r) => Date.parse(r.at) >= from);
  const devs = x.devices || [];
  const firstSweep = Math.min(...devs.map((d) => tsOf(d.first_seen)).filter(Boolean));
  const newDevs = devs.filter((d) => !d.this_box && tsOf(d.first_seen) >= from && tsOf(d.first_seen) > firstSweep + 3600_000)
    .sort((a, b) => tsOf(b.first_seen) - tsOf(a.first_seen));

  const speedSvg = () => {
    const ok = speed.filter((r) => r.ok && r.down_mbps);
    if (ok.length < 3) return "";
    const max = Math.max(...ok.map((r) => r.down_mbps)), w = 600, ht = 90, bw = w / ok.length;
    return `<svg class="speedchart" viewBox="0 0 ${w} ${ht}" preserveAspectRatio="none" role="img" aria-label="Download speed per test">${ok.map((r, i) => {
      const y = ht - (r.down_mbps / max) * (ht - 4);
      return `<rect x="${(i * bw + 1).toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(1, bw - 2).toFixed(1)}" height="${(ht - y).toFixed(1)}" rx="2"><title>${esc(whenText(r.at))}: ${r.down_mbps} down / ${r.up_mbps ?? "?"} up Mbps</title></rect>`;
    }).join("")}</svg>`;
  };

  $("#v-table").innerHTML = `
    <h3 class="hhead">Uptime by check <span class="help">${days === 1 ? "each square is an hour" : "each square is a day"} · worst first</span></h3>
    ${rows.length ? `<div class="scroll"><table class="view-table htable"><thead><tr><th>Check</th><th>${days === 1 ? "Last 24 hours" : `Last ${days} days`}</th><th>Uptime</th><th>Outages</th><th>Downtime</th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td>${esc(r.m.name)}</td><td><span class="hstrip">${r.strip}</span></td>
        <td class="${r.pct != null && r.pct < 0.99 ? "weak" : ""}">${r.pct == null ? "–" : `${(r.pct * 100).toFixed(r.pct >= 0.9995 ? 0 : 2)}%`}</td>
        <td>${r.outs.length || ""}</td><td>${r.downtime ? fmtDur(r.downtime) : ""}</td></tr>`).join("")}
    </tbody></table></div>` : `<p class="help">Nothing matches.</p>`}

    <h3 class="hhead">What happened <span class="help">outages, recoveries and changes in the network checks, newest first</span></h3>
    ${ev.length ? `<ul class="timeline">${ev.slice(0, 150).map((e) => `<li class="${e.s}"><time>${esc(whenText(e.t))}</time><b>${esc(e.name)}</b> ${esc(e.text)}</li>`).join("")}</ul>`
      : `<p class="help">Nothing went down or changed in the last ${range}.</p>`}

    ${speed.length ? `<h3 class="hhead">Internet speed tests <span class="help">${speed.length} in ${range}</span></h3>${speedSvg()}
      <div class="scroll"><table class="view-table"><thead><tr><th>When</th><th>Down (Mbps)</th><th>Up (Mbps)</th><th>Ping (ms)</th></tr></thead><tbody>
      ${[...speed].reverse().slice(0, 30).map((r) => `<tr><td>${esc(whenText(r.at))}</td><td>${r.ok ? r.down_mbps ?? "" : `<span class="weak">failed</span>`}</td><td>${r.up_mbps ?? ""}</td><td>${r.ping_ms != null ? Math.round(r.ping_ms) : ""}</td></tr>`).join("")}
      </tbody></table></div>` : ""}

    <h3 class="hhead">Devices first seen <span class="help">in the last ${range}</span></h3>
    ${newDevs.length ? `<div class="scroll"><table class="view-table"><thead><tr><th>First seen</th><th>Name</th><th>Maker</th><th>IP address</th></tr></thead><tbody>
      ${newDevs.slice(0, 50).map((d) => `<tr><td>${esc(whenText(new Date(tsOf(d.first_seen)).toISOString()))}</td><td>${esc(d.name || "") || `<span class="help">(no name)</span>`}</td><td>${esc(d.vendor || "")}</td><td>${esc(d.ip || "")}</td></tr>`).join("")}
      </tbody></table></div>` : `<p class="help">No new devices in the last ${range}.</p>`}`;
}

// Cancel/Close buttons are plain buttons (so Enter in a field means Sign in / Save, not Cancel)
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-close]");
  if (b) b.closest("dialog")?.close();
});

// Wall screen: reload by itself when a new version of the page is deployed. Every minute it asks the
// server for the page files' version tags (ETag / Last-Modified, a cheap HEAD request); if any changed
// since the page loaded, it reloads, twice in a row to be sure the deploy has finished.
if (KIOSK && !VIEW) {
  const FILES = ["index.html", "app.js", "style.css", "providers.js"];
  const tag = async (f) => {
    const r = await fetch(`${f}?v=${Date.now()}`, { method: "HEAD", cache: "no-store" });
    return r.ok ? (r.headers.get("etag") || r.headers.get("last-modified") || "") : null;
  };
  let first = null, changedOnce = false;
  const check = async () => {
    try {
      const now = await Promise.all(FILES.map(tag));
      if (now.some((t) => t === null)) return;            // server busy or offline: try again later
      const key = now.join("|");
      if (first === null) { first = key; return; }
      if (key === first) { changedOnce = false; return; }
      if (changedOnce && !paused()) location.reload();                  // changed on two checks in a row
      changedOnce = true;
    } catch { /* offline */ }
  };
  check();
  setInterval(check, 60_000);
}

// Hover details for every tooltip on the page (devices, tiles, banner). The browser's own tooltips vanish
// after a few seconds; this one stays while the pointer is on the row or on the pop-up itself.
const HOVERTIP = { el: null, anchor: null, hide: 0 };
function showTip(a) {
  let el = HOVERTIP.el;
  if (!el) {
    el = HOVERTIP.el = document.createElement("div");
    el.className = "hovertip";
    el.setAttribute("role", "tooltip");
    document.body.append(el);
  }
  HOVERTIP.anchor = a;
  el.textContent = a.dataset.tip;
  el.hidden = false;
  const r = a.getBoundingClientRect(), w = el.offsetWidth, h = el.offsetHeight;
  let x = Math.min(Math.max(8, r.left), innerWidth - w - 8);
  let y = r.bottom + 4;
  if (y + h > innerHeight - 8) y = Math.max(8, r.top - h - 4);   // no room below: show above
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
}
document.addEventListener("pointermove", (e) => {
  const t = e.target instanceof Element ? e.target : null;
  if (t && HOVERTIP.el && HOVERTIP.el.contains(t)) { clearTimeout(HOVERTIP.hide); HOVERTIP.hide = 0; return; }   // reading or selecting it
  // any element with a tooltip: its title moves to data-tip, so the browser's own (vanishing) one never shows
  const a = t && t.closest('[data-tip], [title]:not([title=""])');
  if (a && a.hasAttribute("title")) {
    if (a.title) a.dataset.tip = a.title;
    a.removeAttribute("title");
  }
  if (a && a.dataset.tip) {
    clearTimeout(HOVERTIP.hide); HOVERTIP.hide = 0;
    if (a !== HOVERTIP.anchor || HOVERTIP.el.hidden) showTip(a);
    return;
  }
  // moved away: a short grace period lets the pointer cross the gap onto the pop-up
  if (HOVERTIP.el && !HOVERTIP.el.hidden && !HOVERTIP.hide) HOVERTIP.hide = setTimeout(() => {
    HOVERTIP.el.hidden = true; HOVERTIP.anchor = null; HOVERTIP.hide = 0;
  }, 250);
}, { passive: true });
// scrolling the device list moves the rows away from the pop-up
document.addEventListener("scroll", () => { if (HOVERTIP.el) { HOVERTIP.el.hidden = true; HOVERTIP.anchor = null; } }, { passive: true, capture: true });

// Links marked data-popup open other pages (Uptime Kuma, NetAlertX, GitHub…) in a new tab. On the wall
// screen (Firefox --kiosk) a new tab has no way back, so it shows the address to open elsewhere instead.
// (They used to open in a small pop-up window, but a blocked pop-up could leave the click doing nothing.)
document.addEventListener("click", (e) => {
  const a = e.target instanceof Element && e.target.closest("a[data-popup]");
  if (!a) return;
  if (KIOSK || FROM_KIOSK || FROM_KIOSK_VIEW) { e.preventDefault(); showAddress(a.href, (a.querySelector("b") || a).textContent.trim()); return; }
});
function showAddress(href, what) {
  const box = LAST_SNAP?.extras?.box || {};
  const u = new URL(href);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  const swap = (host) => { const x = new URL(href); x.hostname = host; return x.href; };
  const names = local
    ? [box.hostname && swap(`${box.hostname}.local`), ...((box.ips || []).slice(0, 1).map((x) => swap(x.ip)))].filter(Boolean)
    : [href];
  $("#item-body").innerHTML = `<h2>${esc(what || "Open this page")} on another computer or phone</h2>
    <p>The wall screen can't open other pages and come back to the dashboard. On a computer or phone on this network, go to:</p>
    ${names.map((n, i) => `<p class="addr${i ? " alt" : ""}">${i ? "or " : ""}<b class="mono">${esc(n)}</b></p>`).join("")}`;
  const d = $("#item-dialog");
  if (!d.open) d.showModal();
  clearTimeout(openItem.t);
  openItem.t = setTimeout(() => d.open && d.close(), 120_000);   // don't stay open on the wall screen
}
