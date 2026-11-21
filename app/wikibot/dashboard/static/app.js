"use strict";
/* WikiBot live system dashboard.
 * Scene layer (#scene) is redrawn from each state snapshot (2 Hz).
 * FX layer (#fx) holds animated dots driven by individual events. */

const SVGNS = "http://www.w3.org/2000/svg";
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const trunc = (s, n) => { s = String(s ?? ""); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const STEPS = ["rewrite", "search", "check", "answer"];
const POS = {};
const MAX_DOTS = 80;

let S = null;
let view = store("view", "logical");
let tab = "chat";
let selectedJob = null;
let logEvents = [];
let activeDots = 0;

function store(k, d) { try { return localStorage.getItem("wb." + k) || d; } catch { return d; } }
function persist(k, v) { try { localStorage.setItem("wb." + k, v); } catch { /* private mode */ } }

function jobColor(id) {
  if (!id) return "#9aa4b2";
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `hsl(${h % 360} 80% 64%)`;
}
function shortPod(name) {
  if (!name) return "?";
  const p = name.split("-");
  return p.length > 2 && /^[a-z0-9]{5}$/.test(p[p.length - 1]) ? `${p[0]}·${p[p.length - 1]}` : name;
}
function fmtMs(ms) {
  if (ms == null) return "–";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}
function fmtK(n) { return n == null ? "–" : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n); }
function statusTone(s) {
  if (["Running", "Active", "UP", "ready", "Completed", "Succeeded", "DONE"].includes(s)) return "okt";
  if (["Terminating", "Gone", "Failed", "Dead", "DOWN", "CrashLoopBackOff", "ImagePullBackOff", "ErrImagePull"].includes(s)) return "badt";
  return "warnt";
}

/* ------------------------------------------------------------ websocket */
let ws = null;
function connect() {
  ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  ws.onopen = () => $("#conn").classList.add("live");
  ws.onclose = () => { $("#conn").classList.remove("live"); setTimeout(connect, 1500); };
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.type === "hello") {
      S = msg.state;
      logEvents = msg.events.slice().reverse();
      renderAll();
      renderLog();
    } else if (msg.type === "state") {
      S = msg.state;
      renderAll();
    } else if (msg.type === "event") {
      onEvent(msg.event);
    }
  };
}
setInterval(() => { if (ws && ws.readyState === 1) ws.send("ping"); }, 20000);

/* ---------------------------------------------------------- status bar */
function renderHeader() {
  const c = S.counters, q = S.queue || {}, w = (S.workloads || {}).worker, llm = S.llm || {};
  const kpi = (v, l, cls = "") => `<div class="kpi ${cls}"><b>${esc(v)}</b><span>${esc(l)}</span></div>`;
  $("#kpis").innerHTML = [
    kpi(c.qpm, "answers / min"),
    kpi(`${fmtMs(c.p50_ms)} · ${fmtMs(c.p95_ms)}`, "p50 · p95 latency"),
    kpi(c.cache_hit_rate == null ? "–" : `${Math.round(c.cache_hit_rate * 100)}%`, "cache hits (5 min)"),
    kpi(w ? `${w.ready}/${w.desired}` : workerPods().length, "workers ready", w && w.ready < w.desired ? "bad" : ""),
    kpi(`${(q.waiting || []).length} · ${(q.pending || []).length}`, "queued · in progress"),
    kpi(llm.cost ? `$${llm.cost.toFixed(4)}` : `${fmtK((llm.tokens_in || 0) + (llm.tokens_out || 0))} tok`, llm.cost ? "LLM spend" : "LLM tokens"),
    c.failed ? kpi(c.failed, "dead-lettered", "bad") : "",
  ].join("");
  const k8s = S.k8s.ok ? "k8s ✓" : `k8s: ${trunc(S.k8s.error, 40)}`;
  $("#sub").textContent = `${k8s} · ${(S.nodes || []).length || "?"} nodes · ${llm.model || "–"}`;
}

/* ------------------------------------------------------------- helpers */
function workerPods() {
  return (S.pods || []).filter((p) => p.component === "worker").sort((a, b) => a.created - b.created || a.name.localeCompare(b.name));
}
function podByName(name) { return (S.pods || []).find((p) => p.name === name); }
function failedNodes() { return new Set((S.nodes || []).filter((n) => n.unschedulable && !n.control_plane).map((n) => n.name)); }
const PROTECTED = {
  redis: "Redis is a single replica with no persistence: killing it would lose the queue and the cache. A known single point of failure (a replicated Redis fixes it in production).",
  dashboard: "This is the dashboard itself: killing it would end the view (it's off the request path, so answers would not be affected).",
  toolbox: "The toolbox only runs benchmarks and checks; it is not part of the system.",
  loader: "The loader Job has already finished.",
};
function killAttr(p) {
  if (!S.chaos || !S.chaos.enabled || !p) return "";
  if (PROTECTED[p.component]) return `data-protect="${esc(PROTECTED[p.component])}"`;
  if (["Gone", "Terminating", "Succeeded", "Completed"].includes(p.status)) return "";
  return `data-kill="${esc(p.name)}" data-kind="${esc(p.component)}"`;
}
function podLabel(p, s) { return KILLED.has(p.name) && ["Gone", "Terminating"].includes(p.status) ? "KILLED" : s; }
function jobById(id) { return (S.jobs || []).find((j) => j.id === id); }
const shortNode = (n) => String(n || "pending").replace(/^wikibot-/, "");
const fitChars = (w, px = 6.3) => Math.max(4, Math.floor(w / px));

function reg(id, x, y, w, h) { POS[id] = { x, y, w, h }; }
function t(x, y, s, cls = "", extra = "") { return `<text x="${x}" y="${y}" class="${cls}" ${extra}>${esc(s)}</text>`; }
function rect(x, y, w, h, cls, extra = "", r = 12) { return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" class="box ${cls}" ${extra}/>`; }
function pill(x, y, s, anchor = "end") { return t(x, y, s, `pill ${statusTone(s)}`, `text-anchor="${anchor}"`); }

// Role colours + icons (symbols in index.html).
const ROLE = {
  client: ["#a371f7", "i-client"], gateway: ["#6ea8fe", "i-gateway"], redis: ["#f778ba", "i-redis"],
  worker: ["#7c8cff", "i-worker"], qdrant: ["#2ea98f", "i-qdrant"], openrouter: ["#c084fc", "i-llm"],
  postgres: ["#79c0ff", "i-db"], hf: ["#ffd166", "i-data"], loader: ["#ffd166", "i-data"],
  node: ["#8b98a8", "i-node"], dashboard: ["#8b98a8", "i-node"], toolbox: ["#8b98a8", "i-node"],
};
const roleOf = (r) => ROLE[r] || ROLE.node;
function icon(x, y, role, size = 24) {
  const [col, id] = roleOf(role);
  return `<rect x="${x}" y="${y}" width="${size}" height="${size}" rx="7" fill="${col}" fill-opacity=".15"/>` +
    `<svg x="${x + 4}" y="${y + 4}" width="${size - 8}" height="${size - 8}" viewBox="0 0 16 16"><use href="#${id}" class="ico" stroke="${col}"/></svg>`;
}
// Card frame: box + role accent bar + icon + title (+ status pill, + subtitle).
function card(r, { role, cls = "", title, titleCls = "title", sub, subCls = "tiny", status, accent }) {
  const [col] = roleOf(role);
  let s = rect(r.x, r.y, r.w, r.h, cls);
  s += `<rect x="${r.x + 1}" y="${r.y + 14}" width="3" height="${Math.max(8, r.h - 28)}" rx="1.5" fill="${accent || col}" pointer-events="none"/>`;
  s += icon(r.x + 14, r.y + 12, role);
  s += t(r.x + 46, r.y + 25, title, titleCls);
  if (status) s += pill(r.x + r.w - 14, r.y + 25, status);
  if (sub) s += t(r.x + 46, r.y + 40, sub, subCls);
  return s;
}

/* ------------------------------------------------- curved edges + heat */
const center = (r) => [r.x + r.w / 2, r.y + r.h / 2];
// Cubic bezier between two boxes, leaving/entering on the facing sides.
function bez(a, b) {
  const [ax, ay] = center(a), [bx, by] = center(b);
  const dx = bx - ax, dy = by - ay;
  // Side by side (x-ranges don't overlap) -> leave from the sides; stacked -> top/bottom.
  const horiz = a.x + a.w <= b.x || b.x + b.w <= a.x;
  if (horiz) {
    const s = Math.sign(dx) || 1;
    const p0 = [ax + s * (a.w / 2 + 2), ay], p3 = [bx - s * (b.w / 2 + 4), by];
    const k = (p3[0] - p0[0]) * 0.5;
    return [p0, [p0[0] + k, p0[1]], [p3[0] - k, p3[1]], p3];
  }
  const s = Math.sign(dy) || 1;
  const p0 = [ax, ay + s * (a.h / 2 + 2)], p3 = [bx, by - s * (b.h / 2 + 4)];
  const k = (p3[1] - p0[1]) * 0.5;
  return [p0, [p0[0], p0[1] + k], [p3[0], p3[1] - k], p3];
}
function bpt(P, k) {
  const u = 1 - k;
  return [0, 1].map((i) => u * u * u * P[0][i] + 3 * u * u * k * P[1][i] + 3 * u * k * k * P[2][i] + k * k * k * P[3][i]);
}
const bpath = (P) => `M${P[0]} C${P[1]} ${P[2]} ${P[3]}`;
const HOT = {};
// Light up edges that just carried traffic (they glow and flow for ~1.6 s).
function heat(...keys) {
  const now = performance.now();
  for (const k of keys) {
    HOT[k] = now;
    const el = document.querySelector(`[data-edge="${k}"]`);
    if (el) { el.classList.add("hot"); el.setAttribute("marker-end", "url(#arrowhot)"); }
  }
}
function edge(key, fromId, toId) {
  const a = POS[fromId], b = POS[toId];
  if (!a || !b) return "";
  const hot = performance.now() - (HOT[key] || -1e9) < 1600;
  return `<path d="${bpath(bez(a, b))}" class="edge${hot ? " hot" : ""}" data-edge="${esc(key)}" marker-end="url(#${hot ? "arrowhot" : "arrow"})"/>`;
}

/* ------------------------------------------------------------ diagram */
function renderDiagram() {
  for (const k of Object.keys(POS)) delete POS[k];
  const out = view === "physical" ? physical() : view === "agent" ? agentView() : logical();
  const svg = $("#diagram"), vb = `0 0 ${out.w} ${out.h}`;
  if (svg.getAttribute("viewBox") !== vb) svg.setAttribute("viewBox", vb);
  $("#scene").innerHTML = out.svg;
}

// Canvas in viewBox units (scaled to the window): left-to-right request flow.
// Sized from the actual worker count so the diagram is never mostly empty space.
function logical() {
  const ws = workerPods();
  const n = Math.max(1, ws.length), gap = 10;
  const ch = n <= 4 ? 100 : Math.max(46, (4 * 100 + 3 * gap - gap * (n - 1)) / n);
  const top = 48;
  const B = { x: 684, y: top, w: 346, h: 40 + n * ch + (n - 1) * gap + 14 };
  const R = { x: 414, y: top + Math.max(0, (B.h - 312) / 2), w: 244, h: 312 };
  const midH = Math.max(B.h, R.h);
  const Q = { x: 414, y: top + midH + 26, w: B.x + B.w - 414, h: 176 };
  const G = { x: 212, y: R.y + R.h / 2 - 70, w: 176, h: 140 };
  const cl = { x: 14, y: G.y + 20, w: 168, h: 100 };
  const cluster = { x: 196, y: top - 30, w: B.x + B.w + 16 - 196, h: Q.y + Q.h + 16 - (top - 30) };
  const ex = cluster.x + cluster.w + 30, ew = 226;
  const ext = {
    openrouter: { x: ex, y: top, w: ew, h: 196 },
    postgres: { x: ex, y: top + 214, w: ew, h: 160 },
    hf: { x: ex, y: Q.y + 26, w: ew, h: 122 },
  };
  const W = ex + ew + 14, H = cluster.y + cluster.h + 12;
  const L = { client: cl, cluster, gateway: G, redis: R, workers: B, qdrant: Q, ...ext };
  for (const [k, r] of Object.entries(L)) reg(k, r.x, r.y, r.w, r.h);
  reg("queue", R.x + 14, R.y + 72, R.w - 28, 34);
  reg("cache", R.x + 14, R.y + 186, R.w - 28, R.h - 200);
  ws.forEach((p, i) => reg("pod:" + p.name, B.x + 14, B.y + 36 + i * (ch + gap), B.w - 28, ch));

  const qpods = S.qdrant.pods || [];
  const qn = Math.max(3, qpods.length), qg = 12, qw = (Q.w - 28 - qg * (qn - 1)) / qn;
  qpods.forEach((p, i) => reg("pod:" + p.name, Q.x + 14 + i * (qw + qg), Q.y + 40, qw, Q.h - 54));

  // Layers: region, edges, cards (edges under cards).
  let h = "";
  const C = L.cluster;
  h += `<rect x="${C.x}" y="${C.y}" width="${C.w}" height="${C.h}" rx="24" class="region"/>`;
  h += `<svg x="${C.x + 16}" y="${C.y + 10}" width="16" height="16" viewBox="0 0 16 16"><use href="#i-k8s" class="ico" stroke="#7fa6e0"/></svg>`;
  h += t(C.x + 38, C.y + 23, `Kubernetes cluster · ${(S.nodes || []).filter((x) => !x.control_plane).length || "?"} nodes · namespace wikibot`, "region-label");
  h += t(L.client.x, L.client.y - 12, "User", "region-label");
  h += t(ext.openrouter.x, ext.openrouter.y - 14, "Outside the cluster", "region-label");

  h += edge("client-gateway", "client", "gateway");
  h += edge("gateway-redis", "gateway", "redis");
  ws.forEach((p) => { h += edge("redis-" + p.name, "redis", "pod:" + p.name); });
  h += edge("workers-openrouter", "workers", "openrouter");
  h += edge("workers-postgres", "workers", "postgres");
  h += edge("workers-qdrant", "workers", "qdrant");
  h += edge("hf-qdrant", "hf", "qdrant");

  h += clientCard(L.client);
  h += gatewayCard(L.gateway);
  h += redisCard(L.redis);
  h += workersBand(B, ws);
  h += qdrantBand(Q, qpods);
  h += externals(ext);
  return { svg: h, w: W, h: H };
}

function clientCard(r) {
  let s = card(r, { role: "client", cls: "ext", title: "Browser", sub: "you · chat panel" });
  s += t(r.x + 16, r.y + 66, "via port-forward", "tiny");
  s += t(r.x + 16, r.y + 82, "localhost:8080", "tiny mono");
  return s;
}

function gatewayCard(r) {
  const gw = (S.workloads || {}).gateway;
  const gwPod = (S.pods || []).find((p) => p.component === "gateway" && p.status !== "Gone");
  const down = !gw || !gw.ready;
  let s = `<g ${gwPod ? killAttr(gwPod) : ""}>`;
  s += card(r, { role: "gateway", cls: down ? "down" : "", title: "Gateway", status: gw ? `${gw.ready}/${gw.desired}` : "?",
    sub: gwPod ? `on ${shortNode(gwPod.node)}` : "no pod" });
  s += t(r.x + 16, r.y + 66, "POST /ask", "small mono");
  if (down) s += t(r.x + 16, r.y + 90, "DOWN · new questions fail", "small badt");
  else {
    s += t(r.x + 16, r.y + 88, "① check the cache", "tiny");
    s += t(r.x + 16, r.y + 104, "② miss → enqueue job", "tiny");
    s += t(r.x + 16, r.y + 120, "③ wait for the answer", "tiny");
  }
  return s + "</g>";
}

function redisCard(r) {
  const q = S.queue || {};
  const redisPod = (S.pods || []).find((p) => p.component === "redis" && p.status !== "Gone");
  let s = `<g ${redisPod ? killAttr(redisPod) : ""}>`;
  s += card(r, { role: "redis", cls: q.ok === false ? "down" : "", title: "Redis", status: q.ok === false ? "DOWN" : "UP",
    sub: "queue · cache · event stream" });
  s += "</g>";
  // Job queue: a pipe, oldest job at the exit (right, towards the workers).
  const qr = POS.queue;
  s += t(qr.x, qr.y - 8, "job queue", "band-label");
  s += t(qr.x + qr.w, qr.y - 8, `lag ${q.lag ?? "–"} · dead ${q.dead ?? 0}`, "tiny", 'text-anchor="end"');
  s += `<rect x="${qr.x}" y="${qr.y}" width="${qr.w}" height="${qr.h}" rx="9" class="pipe"/>`;
  const waiting = q.waiting || [], fit = Math.floor((qr.w - 12) / 22);
  if (!waiting.length) s += t(qr.x + qr.w / 2, qr.y + 21, "empty · workers keep up", "tiny", 'text-anchor="middle"');
  waiting.slice(0, fit).forEach((it, i) => {
    s += `<rect x="${qr.x + qr.w - 26 - i * 22}" y="${qr.y + 8}" width="18" height="18" class="chip" fill="${jobColor(it.job_id)}" data-job="${esc(it.job_id)}"><title>${esc(it.question)}</title></rect>`;
  });
  if (waiting.length > fit) s += t(qr.x + 8, qr.y + 22, `+${waiting.length - fit}`, "tiny");
  // In progress: delivered to a worker, not yet acknowledged.
  const pend = q.pending || [], py = qr.y + qr.h + 26;
  s += t(qr.x, py, `in progress · ${pend.length}`, "band-label");
  s += t(qr.x + qr.w, py, "red = no heartbeat", "tiny", 'text-anchor="end"');
  pend.slice(0, fit).forEach((it, i) => {
    const idle = it.idle_ms > 4000;
    s += `<rect x="${qr.x + i * 22}" y="${py + 8}" width="18" height="18" class="chip" fill="${jobColor(it.job_id)}" stroke="${idle ? "#f85149" : "none"}" stroke-width="2.5" data-job="${esc(it.job_id)}"><title>${esc(shortPod(it.consumer))} · idle ${fmtMs(it.idle_ms)} · deliveries ${it.deliveries}</title></rect>`;
  });
  if (!pend.length) s += t(qr.x, py + 22, "nothing claimed", "tiny");
  // Answer cache with a hit-rate donut.
  const cr = POS.cache, hr = S.counters.cache_hit_rate;
  s += `<g class="clickable" data-cachecard="1"><title>Open the Cache tab: what Redis holds</title>`;
  s += `<rect x="${cr.x}" y="${cr.y}" width="${cr.w}" height="${cr.h}" rx="12" fill="#0f1a17" stroke="#24564c"/>`;
  const cx = cr.x + 46, cy = cr.y + cr.h / 2, rr = 28, circ = 2 * Math.PI * rr, frac = hr == null ? 0 : hr;
  s += `<circle cx="${cx}" cy="${cy}" r="${rr}" class="donut-bg"/>`;
  s += `<circle cx="${cx}" cy="${cy}" r="${rr}" class="donut" stroke-dasharray="${(frac * circ).toFixed(1)} ${circ.toFixed(1)}" transform="rotate(-90 ${cx} ${cy})"/>`;
  s += t(cx, cy + 5, hr == null ? "–" : `${Math.round(hr * 100)}%`, "title", 'text-anchor="middle"');
  s += t(cr.x + 90, cr.y + 26, "answer cache", "band-label");
  s += t(cr.x + 90, cr.y + 52, `${fmtK(S.cache.keys)}`, "big");
  s += t(cr.x + 90, cr.y + 70, "answers · TTL 24 h", "tiny");
  s += t(cr.x + 90, cr.y + 86, "hit rate, last 5 min", "tiny");
  s += t(cr.x + cr.w - 10, cr.y + cr.h - 8, "inspect ›", "tiny", 'text-anchor="end" style="fill:#f2a6cf"');
  return s + "</g>";
}

function workersBand(B, ws) {
  const wl = (S.workloads || {}).worker;
  let s = `<rect x="${B.x}" y="${B.y}" width="${B.w}" height="${B.h}" rx="18" class="band"/>`;
  s += t(B.x + 16, B.y + 22, "agent workers", "band-label");
  s += t(B.x + B.w - 16, B.y + 22, `LangGraph · Deployment ${wl ? `${wl.ready}/${wl.desired} ready` : ""}`, "tiny", 'text-anchor="end"');
  ws.forEach((p) => { s += workerCard(p, POS["pod:" + p.name]); });
  if (!ws.length) s += t(B.x + 16, B.y + 60, "no worker pods", "small badt");
  return s;
}

function workerCard(p, r) {
  const act = (S.activity || {})[p.name], hb = (S.heartbeats || {})[p.name];
  const busy = act && !act.stale, stale = act && act.stale;
  const gone = ["Gone", "Terminating"].includes(p.status);
  const cls = ["worker", p.status, busy ? "busy" : "", stale ? "stale" : ""].join(" ");
  let s = `<g class="clickable" ${act ? `data-job="${esc(act.job_id)}"` : ""} ${killAttr(p)}>`;
  s += card(r, { role: "worker", cls, title: shortPod(p.name), titleCls: "title mono", accent: gone || stale ? "#f85149" : null,
    status: podLabel(p, stale ? "NO HEARTBEAT" : p.status),
    sub: `on ${shortNode(p.node)}${p.restarts ? ` · ${p.restarts} restarts` : ""}` });
  const age = hb ? Math.max(0, S.ts - hb.ts) : null;
  s += t(r.x + r.w - 14, r.y + 40, hb ? `♥ ${age.toFixed(1)} s` : gone ? "" : "no heartbeat", `tiny ${hb ? "" : "badt"}`, 'text-anchor="end"');
  const j = act && jobById(act.job_id);
  if (r.h >= 80) {
    // Line 3: the question; line 4: step progress.
    if (act) {
      s += `<circle cx="${r.x + 20}" cy="${r.y + 56}" r="5" fill="${jobColor(act.job_id)}"/>`;
      s += t(r.x + 32, r.y + 60, trunc(j ? j.question : act.job_id, fitChars(r.w - 110)), "small");
      s += t(r.x + r.w - 14, r.y + 60, `${Math.round(S.ts - act.since)} s`, "tiny", 'text-anchor="end"');
    } else {
      s += t(r.x + 16, r.y + 60, gone ? "" : "idle · waiting for a job", "tiny");
    }
    s += stepper(r.x + 24, r.x + r.w - 24, r.y + r.h - 22, act);
  } else if (act) {
    s += `<circle cx="${r.x + r.w - 120}" cy="${r.y + 21}" r="4" fill="${jobColor(act.job_id)}"/>`;
    s += t(r.x + r.w - 112, r.y + 25, act.step || "claimed", "tiny");
  }
  return s + "</g>";
}

function stepper(x1, x2, y, act) {
  const idx = act ? STEPS.indexOf(act.step) : -1;
  const dx = (x2 - x1) / (STEPS.length - 1);
  let s = `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" class="step-line"/>`;
  if (idx > 0) s += `<line x1="${x1}" y1="${y}" x2="${x1 + dx * idx}" y2="${y}" stroke="#4655a8" stroke-width="2"/>`;
  STEPS.forEach((st, i) => {
    const cx = x1 + i * dx;
    const c = i < idx ? "done" : i === idx ? `cur${act.stale ? " stale" : ""}` : "";
    s += `<circle cx="${cx}" cy="${y}" r="${i === idx ? 6 : 4.5}" class="step-dot ${c}"/>`;
    s += t(cx, y + 15, st, `step-lbl ${i === idx ? "cur" : ""}`, 'text-anchor="middle"');
  });
  return s;
}

function qdrantBand(Q, qpods) {
  const col = S.qdrant.collection || {};
  let s = `<rect x="${Q.x}" y="${Q.y}" width="${Q.w}" height="${Q.h}" rx="18" class="band"/>`;
  s += t(Q.x + 16, Q.y + 24, "qdrant vector database", "band-label");
  s += t(Q.x + Q.w - 16, Q.y + 24, col.exists === false ? "collection NOT CREATED"
    : `${fmtK(col.points)} vectors · ${col.shards ?? "?"} shards × ${col.rf ?? "?"} copies · ${col.status ?? "?"} · read consistency ${S.qdrant.consistency ?? "–"}`, "tiny", 'text-anchor="end"');
  qpods.forEach((qp) => { s += qdrantCard(qp, POS["pod:" + qp.name]); });
  if (!qpods.length) s += t(Q.x + 16, Q.y + 70, "no Qdrant pods reachable", "small badt");
  return s;
}

function qdrantCard(qp, r) {
  const k = podByName(qp.name);
  const shards = (S.qdrant.shards || []).map((sh) => ({ id: sh.shard_id, r: sh.replicas.find((x) => x.pod === qp.name) })).filter((x) => x.r);
  const nodeFailed = k && failedNodes().has(k.node);
  const searches = (S.qdrant.searches || {})[qp.name] || 0;
  const kst = k && k.status !== "Running" ? k.status : null;
  let s = `<g ${k && qp.up ? killAttr(k) : ""}>`;
  s += card(r, { role: "qdrant", cls: "data" + (qp.up ? "" : " down"), title: qp.name, titleCls: "title mono",
    accent: qp.up ? null : "#f85149", status: qp.up ? "UP" : k ? podLabel(k, kst || "DOWN") : "DOWN",
    sub: `on ${k ? shortNode(k.node) : "?"}${nodeFailed ? " (machine down)" : ""} · ${searches} searches`, subCls: `tiny ${nodeFailed ? "badt" : ""}` });
  if (qp.leader) s += t(r.x + r.w - 14, r.y + r.h - 9, "★ raft leader", "tiny", 'text-anchor="end" style="fill:#e3b341;font-weight:600"');
  if (!shards.length) s += t(r.x + 16, r.y + 72, qp.up ? "no shards reported yet" : "unreachable", "small");
  const per = 4, sg = 6, sw = (r.w - 28 - sg * (per - 1)) / per;
  shards.forEach((sh, i) => {
    const cx = r.x + 14 + (i % per) * (sw + sg), cy = r.y + 54 + Math.floor(i / per) * 46;
    const st = sh.r.state || "unknown";
    s += `<rect x="${cx}" y="${cy}" width="${sw}" height="40" class="shard ${esc(st)}"><title>shard ${sh.id} on ${qp.name}: ${esc(st)}</title></rect>`;
    s += t(cx + sw / 2, cy + 17, `S${sh.id}`, "small", 'text-anchor="middle" style="fill:#e6edf3;font-weight:700"');
    s += t(cx + sw / 2, cy + 31, sh.r.points != null ? fmtK(sh.r.points) : st, "tiny", 'text-anchor="middle"');
  });
  return s + "</g>";
}

function externals(EXT) {
  let h = "";
  const llm = S.llm || {}, inflight = llm.inflight || [];
  const o = EXT.openrouter;
  reg("openrouter", o.x, o.y, o.w, o.h);
  h += card(o, { role: "openrouter", cls: "ext", title: "OpenRouter", status: llm.errors ? `${llm.errors} ERR` : "", sub: trunc(llm.model || "LLM API", 32), subCls: "tiny mono" });
  h += t(o.x + 16, o.y + 66, `${inflight.length}`, "big");
  h += t(o.x + 16 + String(inflight.length).length * 14 + 8, o.y + 66, "calls in flight", "tiny");
  h += t(o.x + 16, o.y + 86, `${llm.calls} calls · p50 ${fmtMs(llm.p50_ms)}`, "tiny");
  h += t(o.x + 16, o.y + 101, `${fmtK((llm.tokens_in || 0) + (llm.tokens_out || 0))} tokens${llm.cost ? ` · $${llm.cost.toFixed(4)}` : ""}`, "tiny");
  inflight.slice(0, 4).forEach((c, i) => {
    const yy = o.y + 124 + i * 18;
    h += `<circle cx="${o.x + 21}" cy="${yy - 4}" r="4.5" fill="${jobColor(c.job_id)}" class="clickable" data-job="${esc(c.job_id)}"/>`;
    h += t(o.x + 32, yy, `${shortPod(c.pod)} · ${c.step}`, "tiny mono clickable", `data-job="${esc(c.job_id)}"`);
  });
  if (!inflight.length) h += t(o.x + 16, o.y + 124, "idle", "tiny");

  const pg = S.postgres || {}, p = EXT.postgres;
  reg("postgres", p.x, p.y, p.w, p.h);
  h += card(p, { role: "postgres", cls: "ext" + (pg.ok ? "" : " down"), title: "PostgreSQL", status: pg.ok ? "UP" : "DOWN", sub: "Supabase · agent checkpoints" });
  if (pg.ok) {
    h += t(p.x + 16, p.y + 68, fmtK(pg.checkpoints), "big");
    h += t(p.x + 16 + fmtK(pg.checkpoints).length * 14 + 8, p.y + 68, `saved steps · ping ${fmtMs(pg.latency_ms)}`, "tiny");
    Object.entries(pg.per_job || {}).slice(0, 4).forEach(([jid, n], i) => {
      const yy = p.y + 92 + i * 17;
      h += `<circle cx="${p.x + 21}" cy="${yy - 4}" r="4.5" fill="${jobColor(jid)}" class="clickable" data-job="${esc(jid)}"/>`;
      h += t(p.x + 32, yy, `job ${jid.slice(0, 8)} · ${n} steps saved`, "tiny mono");
    });
  } else {
    h += t(p.x + 16, p.y + 70, trunc(pg.error || "connecting…", 36), "small badt");
  }

  const ld = S.loader, f = EXT.hf;
  reg("hf", f.x, f.y, f.w, f.h);
  h += card(f, { role: "hf", cls: "ext", title: "Hugging Face", sub: "wiki_gte · one-time loader Job" });
  if (ld) {
    const pct = ld.total ? Math.min(1, (ld.loaded || 0) / ld.total) : 0;
    h += `<rect x="${f.x + 16}" y="${f.y + 62}" width="${f.w - 32}" height="8" rx="4" class="bar-bg"/>`;
    h += `<rect x="${f.x + 16}" y="${f.y + 62}" width="${(f.w - 32) * pct}" height="8" rx="4" class="bar-fg" style="fill:${ld.phase === "done" ? "#3fb950" : "#d29922"}"/>`;
    h += t(f.x + 16, f.y + 90, `${ld.phase === "done" ? "loaded" : ld.phase} · ${fmtK(ld.loaded)}/${fmtK(ld.total)} passages${ld.rate ? ` · ${ld.rate}/s` : ""}`, "tiny");
  } else if ((S.qdrant.collection || {}).points) {
    // No loader events seen by this dashboard: fall back to what Qdrant actually holds.
    h += `<rect x="${f.x + 16}" y="${f.y + 62}" width="${f.w - 32}" height="8" rx="4" class="bar-fg"/>`;
    h += t(f.x + 16, f.y + 90, `${fmtK(S.qdrant.collection.points)} passages in Qdrant`, "tiny");
  } else {
    h += t(f.x + 16, f.y + 72, "not loaded yet (make load)", "tiny");
  }
  return h;
}

/* --------------------------------------------------- physical view */
function physical() {
  const W = 1400;
  let nodes = (S.nodes || []).map((n) => n.name);
  const podNodes = [...new Set((S.pods || []).map((p) => p.node).filter(Boolean))];
  for (const n of podNodes) if (!nodes.includes(n)) nodes.push(n);
  const meta = Object.fromEntries((S.nodes || []).map((n) => [n.name, n]));
  if ((S.pods || []).some((p) => !p.node)) nodes.push("(unscheduled)");
  const X0 = 40, inner = 1114 - 20 - X0, gap = 14;
  const podsOf = (n) => (S.pods || []).filter((p) => (n === "(unscheduled)" ? !p.node : p.node === n))
    .sort((a, b) => a.component.localeCompare(b.component) || a.name.localeCompare(b.name));
  const narrow = (n) => (meta[n] || {}).control_plane && !podsOf(n).length;
  const nNarrow = nodes.filter(narrow).length, nWide = Math.max(1, nodes.length - nNarrow);
  const ncw = 130, wcw = (inner - gap * (nodes.length - 1) - ncw * nNarrow) / nWide;
  const ph = 54, pg = 8, top = 70;
  const maxPods = Math.max(1, ...nodes.map((n) => podsOf(n).length));
  const nh = Math.max(200, 62 + maxPods * (ph + pg));
  const H = Math.max(620, top + nh + 40);

  let h = `<rect x="20" y="22" width="1094" height="${top + nh + 20 - 22}" rx="24" class="region"/>`;
  h += `<svg x="36" y="32" width="16" height="16" viewBox="0 0 16 16"><use href="#i-k8s" class="ico" stroke="#7fa6e0"/></svg>`;
  h += t(58, 45, "Kubernetes cluster · every pod inside the machine it runs on (kind nodes here, VMs on GKE)", "region-label");
  const EXT = { openrouter: { x: 1146, y: 70, w: 236, h: 196 }, postgres: { x: 1146, y: 290, w: 236, h: 160 }, hf: { x: 1146, y: 474, w: 236, h: 122 } };
  h += t(EXT.openrouter.x, EXT.openrouter.y - 14, "Outside the cluster", "region-label");
  let nx = X0;
  nodes.forEach((n) => {
    const cw = narrow(n) ? ncw : wcw, ny = top;
    const m = meta[n] || {};
    const failed = !!m.unschedulable && !m.control_plane;
    const r = { x: nx, y: ny, w: cw, h: nh };
    reg("node:" + n, nx, ny, cw, nh);
    h += `<g ${!m.control_plane && meta[n] ? `data-node="${esc(n)}"` : ""}>`;
    h += rect(nx, ny, cw, nh, "node" + (m.control_plane ? " cp" : "") + (m.ready === false || failed ? " down" : ""), "", 16);
    if (failed) h += `<rect x="${nx}" y="${ny}" width="${cw}" height="${nh}" rx="16" fill="url(#hatch)" pointer-events="none"/>`;
    h += icon(nx + 12, ny + 12, "node");
    h += t(nx + 44, ny + 26, trunc(n === "(unscheduled)" ? "unscheduled" : shortNode(n), fitChars(cw - 56, 8)), "title mono");
    h += t(nx + 44, ny + 41, m.control_plane ? "control plane" : failed ? "MACHINE DOWN · cordoned" : m.ready === false ? "NOT READY"
      : n === "(unscheduled)" ? "waiting for a machine" : "worker machine", `tiny ${m.ready === false || failed || n === "(unscheduled)" ? "badt" : ""}`);
    h += "</g>";
    podsOf(n).forEach((p, j) => {
      const px = nx + 10, py = ny + 56 + j * (ph + pg), pw = cw - 20;
      reg("pod:" + p.name, px, py, pw, ph);
      const act = (S.activity || {})[p.name];
      const kind = p.component === "worker" ? "worker" : ["qdrant", "redis"].includes(p.component) ? "data" : "";
      const [col] = roleOf(p.component);
      h += `<g class="clickable" ${act ? `data-job="${esc(act.job_id)}"` : ""} ${killAttr(p)}>`;
      h += rect(px, py, pw, ph, `${kind} ${p.status}${act && !act.stale ? " busy" : ""}`, "", 10);
      h += `<rect x="${px + 1}" y="${py + 10}" width="3" height="${ph - 20}" rx="1.5" fill="${["Gone", "Terminating"].includes(p.status) ? "#f85149" : col}"/>`;
      h += icon(px + 10, py + 9, p.component, 20);
      h += t(px + 38, py + 23, trunc(shortPod(p.name), fitChars(pw - 50, 7)), "small mono", 'style="fill:#e6edf3"');
      h += pill(px + pw - 10, py + 42, podLabel(p, p.status));
      if (act) {
        h += `<circle cx="${px + 42}" cy="${py + 38}" r="4" fill="${jobColor(act.job_id)}"/>`;
        h += t(px + 50, py + 42, `${act.step || "claimed"}`, "tiny");
      } else {
        h += t(px + 38, py + 42, p.component, "tiny");
      }
      h += "</g>";
    });
    nx += cw + gap;
  });
  h += externals(EXT);
  return { svg: h, w: W, h: H };
}

/* ----------------------------------------------------------- animation */
function resolve(id) {
  if (POS[id]) return POS[id];
  const comp = { gateway: "gateway", queue: "redis", cache: "redis" }[id];
  if (comp && S) {
    const p = (S.pods || []).find((x) => x.component === comp && x.status !== "Gone");
    if (p && POS["pod:" + p.name]) return POS["pod:" + p.name];
  }
  return null;
}

// A glowing dot (with a short trail) travelling along the same curve as the edges.
// Animations stretch with slow motion so the dots stay in step with the (slowed) system.
const anim = (ms) => ms * (1 + Math.min(1.6, ((S && S.slowmo) || 0) * 0.45));
function fly(fromId, toId, color, ms = 650, label = null) {
  ms = anim(ms);
  return new Promise((done) => {
    const a = resolve(fromId), b = resolve(toId);
    if (!a || !b || a === b || activeDots > MAX_DOTS || document.hidden) return done();
    activeDots++;
    const P = bez(a, b), fx = $("#fx");
    const mk = (r, o) => {
      const c = document.createElementNS(SVGNS, "circle");
      c.setAttribute("r", r); c.setAttribute("fill", color); c.setAttribute("opacity", o);
      fx.appendChild(c);
      return c;
    };
    const trail = [mk(3, 0.22), mk(4.2, 0.42)], dot = mk(7, 1);
    dot.setAttribute("class", "fxdot");
    let lab = null;
    if (label) {
      lab = document.createElementNS(SVGNS, "text");
      lab.setAttribute("class", "fxlabel"); lab.setAttribute("fill", color); lab.textContent = label;
      fx.appendChild(lab);
    }
    const t0 = performance.now();
    const step = (now) => {
      const k = Math.min(1, (now - t0) / ms);
      const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      const [x, y] = bpt(P, e);
      dot.setAttribute("cx", x); dot.setAttribute("cy", y);
      [[trail[0], 0.09], [trail[1], 0.045]].forEach(([c, d]) => { const [tx, ty] = bpt(P, Math.max(0, e - d)); c.setAttribute("cx", tx); c.setAttribute("cy", ty); });
      if (lab) { lab.setAttribute("x", x + 10); lab.setAttribute("y", y - 9); }
      if (k < 1) requestAnimationFrame(step);
      else { dot.remove(); trail.forEach((c) => c.remove()); if (lab) lab.remove(); activeDots--; done(); }
    };
    requestAnimationFrame(step);
  });
}
async function path(ids, color, label) {
  for (let i = 0; i < ids.length - 1; i++) await fly(ids[i], ids[i + 1], color, 560, label);
}
function pulse(id, color) {
  const r = resolve(id);
  if (!r || document.hidden) return;
  const el = document.createElementNS(SVGNS, "rect");
  el.setAttribute("class", "pulse"); el.setAttribute("stroke", color); el.setAttribute("rx", "14");
  $("#fx").appendChild(el);
  const t0 = performance.now();
  const step = (now) => {
    const k = Math.min(1, (now - t0) / anim(900)), g = 12 * k;
    el.setAttribute("x", r.x - g); el.setAttribute("y", r.y - g);
    el.setAttribute("width", r.w + 2 * g); el.setAttribute("height", r.h + 2 * g);
    el.setAttribute("opacity", 1 - k);
    if (k < 1) requestAnimationFrame(step); else el.remove();
  };
  requestAnimationFrame(step);
}
async function fanout(workerId, coordId, color) {
  await fly(workerId, coordId, color, 480);
  const others = (S.qdrant.pods || []).filter((p) => p.up && "pod:" + p.name !== coordId);
  await Promise.all(others.map((o) => fly(coordId, "pod:" + o.name, color, 320).then(() => fly("pod:" + o.name, coordId, color, 320))));
  await fly(coordId, workerId, color, 480);
}

function animate(ev) {
  if (view === "agent") { agentAnimate(ev); return; }
  const col = jobColor(ev.job_id), P = "pod:" + ev.pod, d = ev.data || {};
  switch (ev.type) {
    case "job_queued": heat("client-gateway", "gateway-redis"); path(["client", "gateway", "queue"], col); break;
    case "cache_hit": heat("client-gateway", "gateway-redis"); path(["client", "gateway", "cache", "gateway", "client"], "#3fb950", "cache hit"); break;
    case "job_claimed":
      heat("redis-" + ev.pod);
      if (d.via === "reclaim" && d.previous_owner) {
        pulse("pod:" + d.previous_owner, "#f85149");
        path(["queue", P], col, `re-claimed from ${shortPod(d.previous_owner)}`);
      } else path(["queue", P], col);
      break;
    case "job_resumed": heat("workers-postgres"); pulse(P, "#d29922"); fly("postgres", P, col, 750, `resume @ ${d.from_step}`); break;
    case "llm_started": heat("workers-openrouter"); fly(P, "openrouter", col, 560, ev.step); break;
    case "llm_call": heat("workers-openrouter"); fly("openrouter", P, d.status === "ok" ? col : "#f85149", 560); break;
    case "qdrant_search": heat("workers-qdrant"); if (d.status === "ok") fanout(P, "pod:" + d.coordinator, col); break;
    case "checkpoint_saved": heat("workers-postgres"); fly(P, "postgres", col, 460); break;
    case "job_done": heat("redis-" + ev.pod, "gateway-redis", "client-gateway"); pulse(P, "#3fb950"); path([P, "cache", "gateway", "client"], col, "answer"); break;
    case "job_failed": case "job_error": pulse(P, "#f85149"); break;
    case "worker_started": pulse(P, "#3fb950"); break;
    case "worker_stopping": pulse(P, "#f85149"); break;
    case "loader_progress": heat("hf-qdrant"); break;
    case "chaos":
      if (d.action === "kill_pod") explode("pod:" + d.target);
      else if (d.action === "fail_node") { explode("node:" + d.target, 1.6); (d.killed || []).forEach((p) => explode("pod:" + p)); }
      else if (d.action === "restore_node") pulse("node:" + d.target, "#3fb950");
      break;
    default: break;
  }
}

function explode(id, scale = 1) {
  const r = resolve(id);
  if (!r || document.hidden) return;
  const [cx, cy] = center(r);
  const fx = $("#fx");
  const ring = document.createElementNS(SVGNS, "circle");
  ring.setAttribute("class", "boom"); ring.setAttribute("cx", cx); ring.setAttribute("cy", cy);
  fx.appendChild(ring);
  const flash = document.createElementNS(SVGNS, "rect");
  flash.setAttribute("class", "flash"); flash.setAttribute("rx", "12");
  for (const [k, v] of Object.entries({ x: r.x, y: r.y, width: r.w, height: r.h })) flash.setAttribute(k, v);
  fx.appendChild(flash);
  const parts = [...Array(14)].map((_, i) => {
    const c = document.createElementNS(SVGNS, "circle");
    c.setAttribute("r", 3 + (i % 3)); c.setAttribute("fill", i % 2 ? "#f85149" : "#ffb347");
    fx.appendChild(c);
    const a = (i / 14) * Math.PI * 2 + Math.random() * 0.4;
    return { c, dx: Math.cos(a), dy: Math.sin(a), v: (60 + Math.random() * 50) * scale };
  });
  const lab = document.createElementNS(SVGNS, "text");
  lab.setAttribute("class", "boomlabel"); lab.setAttribute("x", cx); lab.setAttribute("y", cy + 6);
  lab.setAttribute("text-anchor", "middle"); lab.textContent = "💥 KILLED";
  fx.appendChild(lab);
  const t0 = performance.now(), dur = 1100;
  const step = (now) => {
    const k = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - k, 3);
    ring.setAttribute("r", 10 + 90 * scale * e); ring.setAttribute("opacity", 1 - k);
    flash.setAttribute("opacity", 0.55 * (1 - k));
    parts.forEach((p) => { p.c.setAttribute("cx", cx + p.dx * p.v * e); p.c.setAttribute("cy", cy + p.dy * p.v * e); p.c.setAttribute("opacity", 1 - k); });
    lab.setAttribute("opacity", k < 0.7 ? 1 : (1 - k) / 0.3);
    lab.setAttribute("y", cy + 6 - 18 * e);
    if (k < 1) requestAnimationFrame(step);
    else { ring.remove(); flash.remove(); lab.remove(); parts.forEach((p) => p.c.remove()); }
  };
  requestAnimationFrame(step);
}

/* -------------------------------------------------------------- events */
const TYPE_COLOR = {
  job_queued: "#6ea8fe", cache_hit: "#3fb950", cache_miss: "#8b98a8", job_claimed: "#a5b4fc",
  job_resumed: "#d29922", step_started: "#8b98a8", step_done: "#8b98a8", llm_started: "#c084fc",
  llm_call: "#c084fc", qdrant_search: "#2ea98f", check_result: "#8b98a8", checkpoint_saved: "#e3b341",
  job_done: "#3fb950", job_failed: "#f85149", job_error: "#f85149", worker_started: "#3fb950",
  worker_stopping: "#f85149", loader_progress: "#a371f7", chaos: "#ff5f56",
};
function summary(ev) {
  const d = ev.data || {};
  switch (ev.type) {
    case "job_queued": return `“${trunc(d.question, 70)}”`;
    case "cache_hit": return `“${trunc(d.question, 50)}” served in ${d.latency_ms} ms`;
    case "cache_miss": return "→ queue";
    case "job_claimed": return `${d.via}${d.previous_owner ? ` from ${shortPod(d.previous_owner)}` : ""} · delivery ${d.deliveries}`;
    case "job_resumed": return `from step “${d.from_step}” (checkpoint ${trunc(d.checkpoint_id, 14)})`;
    case "step_started": return ev.step;
    case "step_done": return `${ev.step} · ${fmtMs(d.duration_ms)}`;
    case "llm_started": return `${ev.step} → ${d.model} · ${d.prompt_chars} chars`;
    case "llm_call": return d.status === "ok" ? `${ev.step} ← ${d.tokens_in ?? "?"}→${d.tokens_out ?? "?"} tokens · ${fmtMs(d.latency_ms)}` : `ERROR ${trunc(d.error, 80)}`;
    case "qdrant_search":
      return d.status === "ok"
        ? `via ${d.coordinator} · ${fmtMs(d.latency_ms)} · top “${trunc(d.hits?.[0]?.title, 30)}” ${d.hits?.[0]?.score ?? ""}${d.failed_over?.length ? ` · failed over: ${d.failed_over.map((f) => f.pod).join(", ")}` : ""}`
        : `ALL QDRANT PODS FAILED`;
    case "check_result": return `top score ${d.top_score} ${d.sufficient ? "✓ enough" : "✗ weak"}${d.will_retry ? " → search again" : ""}`;
    case "checkpoint_saved": return `after ${ev.step} → next ${(d.next || []).join(",") || "END"}`;
    case "job_done": return `${fmtMs(d.latency_ms)}${d.resumed ? " · resumed" : ""} · ${d.attempts} attempt(s)`;
    case "job_failed": case "job_error": return trunc(d.error, 90);
    case "worker_started": return `llm=${d.llm_mode} ${d.model || ""}`;
    case "worker_stopping": return d.reason || "";
    case "loader_progress": return `${d.phase}${d.loaded != null ? ` ${d.loaded}/${d.total}` : ""}`;
    case "chaos":
      if (d.action === "kill_pod") return `☠ killed ${shortPod(d.target)}${d.in_flight_step ? ` mid-“${d.in_flight_step}”` : ""}`;
      if (d.action === "fail_node") return `☠ machine ${d.target} failed · killed ${(d.killed || []).map(shortPod).join(", ") || "nothing"}`;
      return `↺ machine ${d.target === "*" ? "(all)" : d.target} restored`;
    default: return "";
  }
}
function clock(ts) { return new Date(ts * 1000).toLocaleTimeString([], { hour12: false }); }

function onEvent(ev) {
  logEvents.unshift(ev);
  if (logEvents.length > 500) logEvents.length = 500;
  if (ev.type === "chaos") chaosEvent(ev);
  incidentEvent(ev);
  narrate(ev);
  animate(ev);
  scheduleLog();
  if (selectedJob && ev.job_id === selectedJob) scheduleJob();
}

let logQueued = false;
function scheduleLog() {
  if (logQueued || tab !== "events") return;
  logQueued = true;
  setTimeout(() => { logQueued = false; renderLog(); }, 250);
}
function renderLog() {
  const f = $("#filter").value.trim().toLowerCase();
  const rows = [];
  for (const ev of logEvents) {
    const s = summary(ev);
    if (f && !`${ev.type} ${ev.pod} ${ev.job_id || ""} ${s}`.toLowerCase().includes(f)) continue;
    rows.push(`<div class="logrow"><span class="t">${clock(ev.ts)}</span><span class="dotc clickable" data-job="${esc(ev.job_id || "")}" style="background:${ev.job_id ? jobColor(ev.job_id) : "transparent"}"></span><span><span class="ty" style="color:${TYPE_COLOR[ev.type] || "#ccc"}">${esc(ev.type)}</span> <span class="pod">${esc(shortPod(ev.pod))}</span> ${esc(s)}</span></div>`);
    if (rows.length >= 300) break;
  }
  $("#log").innerHTML = rows.join("") || '<div class="meta">no events yet</div>';
}

/* ---------------------------------------------------------------- jobs */
function renderJobList() {
  if (tab !== "jobs") return;
  $("#joblist").innerHTML = (S.jobs || []).map((j) =>
    `<div class="jobrow${j.id === selectedJob ? " sel" : ""}" data-job="${esc(j.id)}"><span class="dotc" style="background:${jobColor(j.id)}"></span><span class="st">${esc(j.status)}${j.resumed ? " ↻" : ""}</span><span class="q">${esc(j.question || j.id)}</span></div>`
  ).join("") || '<div class="meta">no jobs yet</div>';
}

let jobTimer = null;
function scheduleJob() {
  if (jobTimer) return;
  jobTimer = setTimeout(() => { jobTimer = null; loadJob(); }, 400);
}
function selectJob(id) {
  if (!id) return;
  selectedJob = id;
  setTab("jobs");
  loadJob();
}
async function loadJob() {
  if (!selectedJob) return;
  const res = await fetch(`/api/jobs/${encodeURIComponent(selectedJob)}`);
  if (!res.ok) { $("#jobdetail").innerHTML = '<div class="meta">job not known to the dashboard yet</div>'; return; }
  renderJob(await res.json());
  renderJobList();
}

function waterfall(j) {
  const evs = j.events;
  if (!evs.length) return "";
  const t0 = evs[0].ts;
  const running = j.status === "running" || j.status === "queued";
  const tEnd = running ? Math.max(S ? S.ts : t0, evs[evs.length - 1].ts) : evs[evs.length - 1].ts;
  const total = Math.max(tEnd - t0, 0.001);
  const spans = [];
  const open = {};
  const claimed = evs.find((e) => e.type === "job_claimed");
  if (claimed) spans.push({ label: "queued", start: t0, end: claimed.ts });
  evs.forEach((e, idx) => {
    if (e.type === "step_started") open[e.pod + e.step] = { label: `${e.step} · ${shortPod(e.pod)}`, start: e.ts, pod: e.pod, idx };
    if (e.type === "step_done" && open[e.pod + e.step]) { spans.push({ ...open[e.pod + e.step], end: e.ts }); delete open[e.pod + e.step]; }
  });
  for (const s of Object.values(open)) {
    const next = evs.slice(s.idx + 1).find((e) => e.pod !== s.pod && e.pod);
    if (next) spans.push({ ...s, end: next.ts, cut: true, label: s.label + " ✕ crashed" });
    else spans.push({ ...s, end: tEnd });
  }
  spans.sort((a, b) => a.start - b.start);
  return `<div class="wf">${spans.map((s) => {
    const l = ((s.start - t0) / total) * 100, w = Math.max(0.8, ((s.end - s.start) / total) * 100);
    return `<div class="wfrow"><span class="lbl" title="${esc(s.label)}">${esc(s.label)}</span><span class="wfbar"><i class="${s.cut ? "cut" : ""}" style="left:${l}%;width:${w}%;${s.label === "queued" ? "background:#4b5869" : ""}"></i></span></div>`;
  }).join("")}<div class="meta">0 → ${(total).toFixed(1)} s</div></div>`;
}

function renderJob(j) {
  const t0 = j.events.length ? j.events[0].ts : 0;
  const owners = (j.owners || []).map(shortPod).join(" → ") || "–";
  const pgN = (S && S.postgres.per_job || {})[j.id];
  let h = `<div class="meta"><span class="dotc" style="background:${jobColor(j.id)}"></span> job <b class="mono">${esc(j.id)}</b></div>`;
  h += `<div style="font-weight:600;margin:4px 0 6px">${esc(j.question)}</div>`;
  h += `<div class="meta"><span class="badge ${j.status === "done" ? "cache" : j.status === "failed" || j.status === "error" ? "fail" : "worker"}">${esc(j.status)}</span>`;
  if (j.resumed) h += `<span class="badge resumed">resumed @ ${esc(j.resumed_from)}</span>`;
  h += `workers: ${esc(owners)} · checkpoints ${j.checkpoints}${pgN ? ` (${pgN} rows in Postgres)` : ""}${j.latency_ms ? ` · ${fmtMs(j.latency_ms)}` : ""}</div>`;
  h += waterfall(j);
  h += j.events.map((e) => {
    const d = e.data || {};
    let extra = "";
    if (e.type === "llm_started") extra = `<details><summary>prompt (${e.step})</summary>${d.system ? `<pre>${esc(d.system)}</pre>` : ""}<pre>${esc(d.prompt)}</pre></details>`;
    if (e.type === "llm_call" && d.response) extra = `<details><summary>response</summary><pre>${esc(d.response)}</pre></details>`;
    if (e.type === "qdrant_search" && d.hits) extra = `<details><summary>${d.hits.length} passages</summary><pre>${esc(d.hits.map((x) => `${x.score}  ${x.title}`).join("\n"))}</pre></details>`;
    return `<div class="evrow"><span class="t">+${(e.ts - t0).toFixed(2)}s</span><span class="ty" style="color:${TYPE_COLOR[e.type] || "#ccc"}">${esc(e.type)}</span><span class="pod">${esc(shortPod(e.pod))}</span> ${esc(summary(e))}${extra}</div>`;
  }).join("");
  const el = $("#jobdetail");
  const open = [...el.querySelectorAll("details")].map((d) => d.open);
  el.classList.remove("empty");
  el.innerHTML = h;
  el.querySelectorAll("details").forEach((d, i) => { if (open[i]) d.open = true; });
}

/* ---------------------------------------------------------------- chat */
function showAnswer(r) {
  const el = $("#answer");
  el.classList.remove("empty");
  if (r.status === "failed" || r.error) {
    el.innerHTML = `<span class="badge fail">failed</span>${esc(r.error || "unknown error")}`;
    return;
  }
  const badge = r.source === "cache" ? '<span class="badge cache">cache</span>' : '<span class="badge worker">worker</span>';
  const resumed = r.resumed ? '<span class="badge resumed">resumed after crash</span>' : "";
  const meta = r.source === "cache" ? `${r.latency_ms} ms from Redis` : `${fmtMs(r.latency_ms)} · ${shortPod(r.worker)} on ${r.node} · ${r.attempts} search attempt(s)`;
  const src = (r.sources || []).map((s) => `<li><a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.title)}</a> <span class="meta">${s.score}</span></li>`).join("");
  el.innerHTML = `<div class="meta">${badge}${resumed}${esc(meta)}</div>${esc(r.answer)}${src ? `<ol class="sources">${src}</ol>` : ""}`;
}

$("#ask").addEventListener("submit", async (e) => {
  e.preventDefault();
  const q = $("#question").value.trim();
  if (!q) return;
  const btn = $("#askbtn");
  btn.disabled = true;
  const el = $("#answer");
  el.classList.remove("empty");
  el.textContent = "sending…";
  try {
    const r = await (await fetch("/api/ask", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: q, no_cache: $("#nocache").checked }),
    })).json();
    if (r.source === "cache") { showAnswer(r); return; }
    if (!r.job_id) { el.textContent = JSON.stringify(r); return; }
    selectedJob = r.job_id;
    followInAgent(r.job_id);
    el.innerHTML = `<div class="meta"><span class="dotc" style="background:${jobColor(r.job_id)}"></span> queued as job <b class="mono">${esc(r.job_id)}</b>. Follow it in the diagram or the Jobs tab.</div>`;
    for (let i = 0; i < 10; i++) {
      const res = await (await fetch(`/api/result/${r.job_id}?timeout=60`)).json();
      if (res.status !== "pending") { showAnswer(res); return; }
    }
    el.textContent = "still pending after 10 minutes";
  } catch (err) {
    el.textContent = `error: ${err}`;
  } finally {
    btn.disabled = false;
  }
});

/* ------------------------------------------------------------- wiring */
// Floating side panel: open/closed is remembered; "\" toggles it.
const TAB_LABEL = { chat: "💬 Chat", jobs: "☰ Jobs", events: "≡ Events", cache: "▤ Cache", chaos: "🔥 Resilience" };
function setPanel(open) {
  document.body.classList.toggle("panel-open", open);
  persist("panel", open ? "1" : "0");
}
setPanel(store("panel", "1") === "1");
$("#panel-close").addEventListener("click", () => setPanel(false));
$("#panel-open").addEventListener("click", () => setPanel(true));
document.addEventListener("keydown", (e) => {
  if (e.key === "\\" && !e.target.closest("input, textarea")) { e.preventDefault(); setPanel(!document.body.classList.contains("panel-open")); }
});

function setTab(name) {
  tab = name;
  $("#panel-open").textContent = TAB_LABEL[name] || "Panel";
  if (!document.body.classList.contains("panel-open")) setPanel(true);
  document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === name));
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("hidden", t.id !== "tab-" + name));
  if (name === "events") renderLog();
  if (name === "jobs" && S) { renderJobList(); loadJob(); }
  if (name === "chaos" && S) renderChaos(true);
  if (name === "cache") loadCache();
}
document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));
function setView(v) {
  view = v; persist("view", v);
  document.querySelectorAll(".seg button[data-view]").forEach((x) => x.classList.toggle("on", x.dataset.view === v));
  // Agent view: the chat docks on the left, next to the LangGraph diagram.
  document.body.classList.toggle("view-agent", v === "agent");
  if (v === "agent") { setTab("chat"); loadAgent(); }
  if (S) renderDiagram();
}
document.querySelectorAll(".seg button[data-view]").forEach((b) => b.addEventListener("click", () => setView(b.dataset.view)));
$("#filter").addEventListener("input", renderLog);
document.addEventListener("click", (e) => {
  if (killMode && e.target.closest("[data-kill],[data-node],[data-protect]")) return; // handled on pointerdown
  if (e.target.closest("[data-cachecard]")) { setTab("cache"); return; }
  const el = e.target.closest("[data-job]");
  if (el && el.dataset.job) selectJob(el.dataset.job);
});

let lastJobRefresh = 0;
function renderAll() {
  if (!S) return;
  renderHeader();
  renderDiagram();
  renderJobList();
  incidentState();
  renderChaos();
  renderSpeed();
  const now = Date.now();
  if (tab === "jobs" && selectedJob && now - lastJobRefresh > 1500) {
    const j = jobById(selectedJob);
    if (j && (j.status === "running" || j.status === "queued")) { lastJobRefresh = now; loadJob(); }
  }
}

/* ========================================================== kill mode
 * Click a pod or a machine to crash it (POST /api/chaos/*). Each kill opens an
 * "incident" that records, from real events and state, how the system recovered:
 * replacement pods, job re-claims, checkpoint resumes, shard re-sync. */
let killMode = false;
const KILLED = new Set();
const incidents = [];
const score = { kills: 0, recovered: 0, rescued: 0, lost: 0, served: 0 };
let pendingKill = null;

function toast(msg, tone = "") {
  const el = $("#toast");
  el.className = `toast ${tone}`;
  el.textContent = msg;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.add("hidden"), 4500);
}

function setKillMode(on) {
  killMode = on && !!(S && S.chaos && S.chaos.enabled);
  document.body.classList.toggle("kill-on", killMode);
  $("#killbtn").classList.toggle("on", killMode);
  $("#killbar").classList.toggle("hidden", !killMode);
  if (killMode) {
    setTab("chaos");
    if (!traffic) toast("Tip: start ▶ Traffic so there is work in flight when you kill something.");
  } else hideConfirm();
  if (S) renderDiagram();
}
$("#killbtn").addEventListener("click", () => setKillMode(!killMode));

/* --- targeting: pointerdown, because the diagram is redrawn every 500 ms and a
 *     click (down+up) on a replaced element would be lost. */
document.addEventListener("pointerdown", (e) => {
  if (!killMode || e.button !== 0 || e.target.closest("#confirm, #bar, #panel, .panel-fab, #killbar")) return;
  const k = e.target.closest("[data-kill]"), n = e.target.closest("[data-node]"), pr = e.target.closest("[data-protect]");
  if (!k && !n && !pr) { hideConfirm(); return; }
  e.preventDefault();
  if (k) armKill({ type: "pod", name: k.dataset.kill, kind: k.dataset.kind }, e);
  else if (n) armKill({ type: "node", name: n.dataset.node }, e);
  else { hideConfirm(); toast("🛡 " + pr.dataset.protect); }
}, true);
document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideConfirm(); });

function describe(tg) {
  if (tg.type === "node") {
    const pods = (S.pods || []).filter((p) => p.node === tg.name && !["Gone", "Succeeded"].includes(p.status));
    const victims = pods.filter((p) => !PROTECTED[p.component]), spared = pods.filter((p) => PROTECTED[p.component]);
    const q = victims.find((p) => p.component === "qdrant");
    return {
      title: `Fail machine ${tg.name}?`,
      body: `Simulates the whole machine dying: it is cordoned and its ${victims.length} pod(s) are killed at once (${victims.map((p) => shortPod(p.name)).join(", ") || "none"}). ` +
        `Deployments come back on the other machines.${q ? ` ${q.name} stays down until you restore the machine, because its disk lives here; its shards keep being served from their other copy.` : ""}` +
        `${spared.length ? ` Spared (protected): ${spared.map((p) => p.component).join(", ")}.` : ""}`,
    };
  }
  const p = podByName(tg.name) || { component: tg.kind, name: tg.name };
  if (p.component === "worker") {
    const act = (S.activity || {})[p.name], j = act && jobById(act.job_id);
    return {
      title: `Crash ${shortPod(p.name)}?`,
      body: act
        ? `Busy on “${trunc(j ? j.question : act.job_id, 60)}” (step ${act.step || "starting"}). The job stays in Redis's pending list; when its lease expires (~10 s without a heartbeat) another worker re-claims it and resumes from the last Postgres checkpoint.`
        : "Idle, so no work is in flight. Kubernetes starts a replacement pod. (Start ▶ Traffic and kill a busy worker for the full story.)",
    };
  }
  if (p.component === "qdrant") {
    const ids = (S.qdrant.shards || []).filter((s) => s.replicas.some((r) => r.pod === p.name)).map((s) => "S" + s.shard_id);
    return {
      title: `Crash ${p.name}?`,
      body: `It holds ${ids.join(", ") || "its shards"}; every one has a second copy on another pod, so searches fail over and answers keep coming. The StatefulSet restarts it with the same disk and its shards re-sync.`,
    };
  }
  if (p.component === "gateway") {
    return { title: `Crash the gateway?`, body: "Single replica: new questions fail for a few seconds until Kubernetes restarts it. Questions already queued keep being answered by the workers." };
  }
  return { title: `Crash ${shortPod(p.name)}?`, body: "Kubernetes will restart it." };
}

function armKill(tg, e) {
  if (e.shiftKey) { hideConfirm(); doKill(tg); return; }
  pendingKill = tg;
  const d = describe(tg);
  $("#cf-title").textContent = d.title;
  $("#cf-body").textContent = d.body;
  $("#cf-go").textContent = tg.type === "node" ? "⚡ Fail machine" : "💥 Kill";
  const el = $("#confirm");
  el.classList.remove("hidden");
  const w = el.offsetWidth, h = el.offsetHeight;
  el.style.left = `${Math.min(window.innerWidth - w - 12, Math.max(12, e.clientX + 14))}px`;
  el.style.top = `${Math.min(window.innerHeight - h - 12, Math.max(12, e.clientY + 14))}px`;
  $("#cf-go").focus();
}
function hideConfirm() { $("#confirm").classList.add("hidden"); pendingKill = null; }
$("#cf-cancel").addEventListener("click", hideConfirm);
$("#cf-go").addEventListener("click", () => { const tg = pendingKill; hideConfirm(); if (tg) doKill(tg); });

function chaosHeaders() {
  const h = { "Content-Type": "application/json" };
  const tok = store("chaosToken", "");
  if (tok) h["X-Chaos-Token"] = tok;
  return h;
}
async function doKill(tg) {
  const url = tg.type === "node" ? "/api/chaos/node" : "/api/chaos/pod";
  const body = tg.type === "node" ? { name: tg.name, action: "fail" } : { name: tg.name };
  try {
    const res = await fetch(url, { method: "POST", headers: chaosHeaders(), body: JSON.stringify(body) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) toast(`✗ ${out.detail || res.statusText}`, "bad");
  } catch (err) { toast(`✗ ${err}`, "bad"); }
}
async function restoreNode(name) {
  try {
    const res = await fetch("/api/chaos/node", { method: "POST", headers: chaosHeaders(), body: JSON.stringify({ name, action: "restore" }) });
    if (!res.ok) toast(`✗ ${(await res.json().catch(() => ({}))).detail || res.statusText}`, "bad");
  } catch (err) { toast(`✗ ${err}`, "bad"); }
}
$("#kb-restore").addEventListener("click", () => restoreNode("*"));
$("#kb-nodes").addEventListener("pointerdown", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  e.preventDefault();
  if (b.dataset.restore) restoreNode(b.dataset.restore);
  else if (b.dataset.fail) armKill({ type: "node", name: b.dataset.fail }, e);
});

/* --- incidents: opened by chaos events, advanced by events + state --- */
function chaosEvent(ev) {
  const d = ev.data || {};
  if (d.action === "kill_pod") KILLED.add(d.target);
  (d.killed || []).forEach((p) => KILLED.add(p));
  if (d.action === "restore_node") {
    incidents.filter((i) => i.kind === "node" && !i.done && (d.target === "*" || d.target === i.target))
      .forEach((i) => { i.restored = ev.ts; mile(i, ev.ts, "machine restored (uncordoned): pods may schedule there again", "ok"); });
    return;
  }
  score.kills++;
  const inc = {
    id: ev.id || String(ev.ts), t0: ev.ts, target: d.target, done: null, served: 0, ms: [], flags: {},
    kind: d.action === "fail_node" ? "node" : d.component,
    jobs: d.action === "fail_node" ? Object.values(d.jobs || {}).filter(Boolean) : (ev.job_id ? [ev.job_id] : []),
    killed: d.killed || [d.target], step: d.in_flight_step, node: d.target_node,
  };
  inc.jobsOk = new Set();
  if (inc.kind === "node") {
    inc.qdrant = (inc.killed || []).filter((p) => p.startsWith("qdrant-"));
    mile(inc, ev.ts, `machine cordoned; ${inc.killed.length} pod(s) killed at once: ${inc.killed.map(shortPod).join(", ")}`, "bad");
    if ((d.spared || []).length) mile(inc, ev.ts, `spared (protected): ${d.spared.map(shortPod).join(", ")}`, "");
  } else {
    mile(inc, ev.ts, `${shortPod(d.target)} killed (no graceful shutdown)${inc.step ? ` mid-“${inc.step}”` : ""}`, "bad");
  }
  incidents.unshift(inc);
  if (incidents.length > 20) incidents.length = 20;
  renderChaos(true);
}

function mile(inc, ts, txt, tone = "ok") { inc.ms.push({ ts, txt, tone }); }
function once(inc, key, ts, txt, tone) { if (!inc.flags[key]) { inc.flags[key] = ts; mile(inc, ts, txt, tone); } }
const since = (inc, ts) => `+${(ts - inc.t0).toFixed(1)} s`;

function incidentEvent(ev) {
  const d = ev.data || {};
  for (const inc of incidents) {
    if (inc.done || ev.ts < inc.t0) continue;
    if (ev.type === "job_done" || ev.type === "cache_hit") { inc.served++; score.served++; }
    const mine = ev.job_id && inc.jobs.includes(ev.job_id);
    if (mine && ev.type === "job_claimed" && d.via === "reclaim")
      once(inc, "claim:" + ev.job_id, ev.ts, `job re-claimed by ${shortPod(ev.pod)} ${since(inc, ev.ts)} (lease timeout 10 s after the last heartbeat)`);
    if (mine && ev.type === "job_resumed")
      once(inc, "resume:" + ev.job_id, ev.ts, `resumed at step “${d.from_step}” from its Postgres checkpoint: finished steps are not redone`);
    if (mine && ev.type === "job_done") {
      inc.jobsOk.add(ev.job_id);
      once(inc, "done:" + ev.job_id, ev.ts, `answer delivered ${since(inc, ev.ts)}: no work lost ✓`);
    }
    if (mine && ev.type === "job_failed") once(inc, "fail:" + ev.job_id, ev.ts, "job dead-lettered after too many crashes ✗", "bad");
    if (ev.type === "qdrant_search" && (d.failed_over || []).some((f) => inc.killed.includes(f.pod) || (inc.qdrant || []).includes(f.pod))) {
      inc.failovers = (inc.failovers || 0) + 1;
      once(inc, "failover", ev.ts, `search failed over: ${d.failed_over.map((f) => f.pod).join(", ")} unreachable → answered via ${d.coordinator}`);
    }
  }
}

function shardsAllActive() {
  const sh = S.qdrant.shards || [], c = S.qdrant.collection || {};
  const want = (c.shards || 0) * (c.rf || 0);
  const reps = sh.flatMap((s) => s.replicas);
  return want > 0 && reps.length >= want && reps.every((r) => r.state === "Active") && (S.qdrant.pods || []).every((p) => p.up);
}
function deploymentsHealthy() {
  return Object.values(S.workloads || {}).filter((w) => w.kind === "Deployment").every((w) => w.ready >= w.desired);
}

function incidentState() {
  if (!incidents.length) return;
  const now = S.ts;
  for (const inc of incidents) {
    if (inc.done) continue;
    const fresh = (comp) => (S.pods || []).find((p) => p.component === comp && p.created > inc.t0 - 1 && p.status === "Running");
    const deadShards = (S.qdrant.shards || []).flatMap((s) => s.replicas).filter((r) => r.state && r.state !== "Active").length;
    if (deadShards) {
      const uncovered = (S.qdrant.shards || []).filter((s) => !s.replicas.some((r) => r.state === "Active")).map((s) => "S" + s.shard_id);
      once(inc, "shards-dead", now, uncovered.length
        ? `${deadShards} shard replica(s) not Active, and ${uncovered.join(", ")} have NO live copy: searches over them fail`
        : `${deadShards} shard replica(s) not Active: every shard still has a live copy, so searches keep working`, uncovered.length ? "bad" : "warn");
    }
    const jobsSettled = inc.jobs.every((j) => inc.jobsOk.has(j) || inc.flags["fail:" + j]);
    if (inc.kind === "worker" || inc.kind === "gateway") {
      const p = fresh(inc.kind);
      if (p) once(inc, "replaced", now, `Kubernetes started replacement ${shortPod(p.name)} on ${p.node} ${since(inc, now)}`);
      if (inc.flags.replaced && jobsSettled) inc.done = now;
    } else if (inc.kind === "qdrant") {
      const p = podByName(inc.target), up = (S.qdrant.pods || []).find((q) => q.name === inc.target);
      // A new pod instance (same name, newer creation time), not the old one before the watch caught up.
      if (p && p.created > inc.t0 - 1 && p.status === "Running" && up && up.up) once(inc, "back", now, `${inc.target} restarted by its StatefulSet with the same disk ${since(inc, now)}`);
      if (inc.flags.back && shardsAllActive()) { once(inc, "synced", now, "all shard replicas Active again (re-synced)"); inc.done = now; }
    } else if (inc.kind === "node") {
      (inc.qdrant || []).forEach((q) => {
        const p = podByName(q);
        if (p && p.status !== "Running" && !inc.restored) once(inc, "pending:" + q, now, `${q} stays Pending: its disk lives on the dead machine (restore it to bring it back)`, "warn");
      });
      // Every killed Deployment pod (worker, gateway) needs a fresh Running replacement.
      const needed = {};
      inc.killed.filter((k) => !k.startsWith("qdrant-")).forEach((k) => {
        const c = (k.match(/^([a-z]+)-/) || [])[1];
        if (c) needed[c] = (needed[c] || 0) + 1;
      });
      const replaced = Object.entries(needed).every(([c, n]) =>
        (S.pods || []).filter((p) => p.component === c && p.created > inc.t0 - 1 && p.status === "Running").length >= n);
      if (replaced && deploymentsHealthy()) once(inc, "rescheduled", now, `all Deployments back at full strength on the remaining machines ${since(inc, now)}`);
      if (inc.restored && shardsAllActive()) once(inc, "synced", now, "Qdrant back to 3 pods, all shard replicas Active");
      if (inc.restored && inc.flags.synced && inc.flags.rescheduled && jobsSettled) inc.done = now;
    }
    if (inc.done) {
      score.recovered++;
      score.rescued += inc.jobsOk.size;
      score.lost += inc.jobs.filter((j) => inc.flags["fail:" + j]).length;
      mile(inc, now, `recovered in ${(inc.done - inc.t0).toFixed(1)} s · ${inc.served} answer(s) served meanwhile`, "win");
    }
  }
}

function waitingFor(inc) {
  const w = [];
  inc.jobs.forEach((j) => {
    if (inc.jobsOk.has(j) || inc.flags["fail:" + j]) return;
    w.push(inc.flags["claim:" + j] ? "the resumed job to finish" : "the job's lease to expire, then a re-claim (~10 s)");
  });
  if ((inc.kind === "worker" || inc.kind === "gateway") && !inc.flags.replaced) w.push("Kubernetes to start a replacement");
  if (inc.kind === "qdrant") w.push(inc.flags.back ? "shards to re-sync" : "the StatefulSet to restart the pod");
  if (inc.kind === "node") w.push(inc.restored ? "Qdrant to rejoin and re-sync" : "you to restore the machine (↺ in the kill bar)");
  return w;
}

let lastChaosHtml = "", lastBarHtml = "";
function renderChaos(force = false) {
  if (!S) return;
  const enabled = !!(S.chaos && S.chaos.enabled);
  $("#killbtn").classList.toggle("hidden", !enabled);
  $("#chaostab").classList.toggle("hidden", !enabled && !incidents.length);
  if (killMode) {
    const bar = (S.nodes || []).filter((n) => !n.control_plane).map((n) => n.unschedulable
      ? `<button class="kb-btn ok" data-restore="${esc(n.name)}">↺ ${esc(shortNode(n.name))}</button>`
      : `<button class="kb-btn bad" data-fail="${esc(n.name)}" title="Fail machine ${esc(n.name)}">⚡ ${esc(shortNode(n.name))}</button>`).join("");
    if (bar !== lastBarHtml) { $("#kb-nodes").innerHTML = bar; lastBarHtml = bar; }
  }
  if (tab !== "chaos" && !force) return;
  const sb = `
    <div class="sc"><b>${score.kills}</b><span>kills</span></div>
    <div class="sc"><b>${score.recovered}</b><span>recovered</span></div>
    <div class="sc good"><b>${score.rescued}</b><span>jobs rescued</span></div>
    <div class="sc ${score.lost ? "badc" : "good"}"><b>${score.lost}</b><span>jobs lost</span></div>
    <div class="sc"><b>${score.served}</b><span>answers during incidents</span></div>`;
  const cards = incidents.map((inc) => {
    const open = !inc.done;
    const el = ((inc.done || S.ts) - inc.t0).toFixed(1);
    const head = inc.kind === "node" ? `machine ${inc.target}` : `${inc.kind} ${shortPod(inc.target)}`;
    const ms = inc.ms.map((m) => `<li class="${m.tone}"><span class="t">${since(inc, m.ts)}</span>${esc(m.txt)}</li>`).join("");
    const wait = open ? waitingFor(inc).map((w) => `<li class="wait"><span class="t">…</span>waiting for ${esc(w)}</li>`).join("") : "";
    return `<div class="inc ${open ? "open" : "closed"}"><div class="inc-h"><span>${open ? "🔥" : "✅"} ${esc(head)}</span><span class="el">${open ? "" : "recovered in "}${el} s</span></div><ul>${ms}${wait}</ul></div>`;
  }).join("") || `<div class="meta">${enabled ? "No incidents yet. Turn on ☠ Kill mode and click a worker, a Qdrant pod, the gateway, or ⚡ fail a machine. Each kill is tracked here until the system has recovered." : "Kill mode is disabled on this deployment (CHAOS_ENABLED not set)."}</div>`;
  const html = sb + "|" + cards;
  if (html === lastChaosHtml) return;
  lastChaosHtml = html;
  $("#scoreboard").innerHTML = sb;
  $("#incidents").innerHTML = cards;
}

/* ============================================================ traffic
 * A steady stream of (cache-bypassing) questions so workers are busy when you
 * kill one. Sent through the dashboard -> gateway, like any other client. */
const TRAFFIC_Q = [
  "How does photosynthesis work?", "What is the Eiffel Tower?", "Who was Isaac Newton?",
  "What causes earthquakes?", "How do vaccines work?", "What is the Great Wall of China?",
  "Who painted the Mona Lisa?", "What is a black hole?", "How does the heart pump blood?",
  "What is the capital of Canada?", "Who was Napoleon Bonaparte?", "What are volcanoes?",
  "How do airplanes fly?", "What is DNA?", "Who invented the telephone?", "What is the Amazon rainforest?",
  "What is the theory of relativity?", "How do bees make honey?", "What was the Roman Empire?",
  "What is climate change?", "Who was Marie Curie?", "How does the internet work?",
  "What is the Moon made of?", "What are dinosaurs?",
];
let traffic = false, trafficSent = 0, trafficFail = 0;
function renderTrafficBtn() {
  const b = $("#trafficbtn");
  b.classList.toggle("on", traffic);
  b.textContent = traffic ? `■ Traffic · ${trafficSent} sent${trafficFail ? ` · ${trafficFail} failed` : ""}` : "▶ Traffic";
}
$("#trafficbtn").addEventListener("click", () => { traffic = !traffic; renderTrafficBtn(); if (traffic) trafficTick(); });
async function trafficTick() {
  if (!traffic || !S) return;
  if (((S.queue || {}).waiting || []).length >= 4) return; // don't flood the queue
  const q = TRAFFIC_Q[trafficSent % TRAFFIC_Q.length];
  trafficSent++;
  renderTrafficBtn();
  try {
    const r = await fetch("/api/ask", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ question: q, no_cache: true }) });
    if (!r.ok) throw new Error(r.statusText);
    const out = await r.json();
    if (!out.job_id) throw new Error("no job id");
  } catch { trafficFail++; renderTrafficBtn(); }
}
setInterval(trafficTick, 2000);

/* ======================================================== slow motion
 * The speed control sets demo:slowmo in Redis; workers and the gateway pause that
 * long at each step. The narrator follows one question at a time and explains
 * each step as it happens. */
const SPEED_LBL = { 0: "1×", 1.5: "½×", 3.5: "¼×" };
function renderSpeed() {
  const enabled = !!(S.chaos && S.chaos.enabled);
  $("#speed").classList.toggle("hidden", !enabled);
  const cur = S.slowmo || 0;
  document.querySelectorAll("#speed button").forEach((b) => b.classList.toggle("on", Math.abs(+b.dataset.speed - cur) < 0.01));
  const show = cur > 0;
  $("#narrator").classList.toggle("hidden", !show);
  if (show && !captions.length) renderNarrator();
}
document.querySelectorAll("#speed button").forEach((b) => b.addEventListener("click", async () => {
  const seconds = +b.dataset.speed;
  try {
    const r = await fetch("/api/slowmo", { method: "POST", headers: chaosHeaders(), body: JSON.stringify({ seconds }) });
    if (!r.ok) { toast(`✗ ${(await r.json().catch(() => ({}))).detail || r.statusText}`, "bad"); return; }
    if (S) S.slowmo = seconds;
    captions.length = 0; followJob = null;
    renderSpeed();
    toast(seconds ? `Slow motion ${SPEED_LBL[seconds]}: every step pauses ${seconds} s. Ask a question (or start ▶ Traffic) and follow the narration.` : "Back to full speed.");
  } catch (err) { toast(`✗ ${err}`, "bad"); }
}));

let followJob = null, followQ = "";
const captions = [];
function caption(ev) {
  const d = ev.data || {}, w = `<b>${esc(shortPod(ev.pod))}</b>`;
  switch (ev.type) {
    case "cache_miss": return "<b>Gateway</b>: normalised the question, hashed it, and looked the hash up in the <b>Redis answer cache</b>: <b>miss</b>, it has not been asked before.";
    case "job_queued": return "The gateway appended a job to the Redis stream <code>jobs</code>: the <b>queue</b>. It doesn't know, or care, which worker will take it.";
    case "cache_hit": return `<b>Cache hit</b>: this question was answered before, so the gateway replied straight from Redis in ${esc(d.latency_ms)} ms. No worker, no LLM call, no cost.`;
    case "job_claimed": return d.via === "reclaim"
      ? `<b>${esc(shortPod(d.previous_owner))}</b> stopped sending heartbeats, so its claim on the job expired after 10 s. ${w} took it over with <code>XCLAIM</code>.`
      : `${w} pulled the job with <code>XREADGROUP</code>. Redis now lists it as <i>pending, owned by ${esc(shortPod(ev.pod))}</i> until it is acknowledged; a heartbeat every 2 s keeps that claim alive.`;
    case "job_resumed": return `${w} loaded the job's last <b>checkpoint from Postgres</b> and resumes at step “${esc(d.from_step)}”. The steps that already finished are not redone.`;
    case "step_started": return ({
      rewrite: ev.attempt > 1 ? "<b>Step 1 again · rewrite</b>: the passages were not good enough, so the LLM writes a broader search query."
        : `<b>Step 1 · rewrite</b>: ${w} asks the LLM (DeepSeek, via OpenRouter) to turn the question into a short search query.`,
      search: "<b>Step 2 · search</b>: the query becomes a 384-number vector (gte-small) and goes to one Qdrant pod, which asks all 6 shards and merges the best 5 passages.",
      check: "<b>Step 3 · check</b>: is the best passage close enough to the question (similarity ≥ 0.80)?",
      answer: "<b>Step 4 · answer</b>: the LLM writes the answer from those 5 passages and cites them [1], [2]…",
    })[ev.step] || null;
    case "qdrant_search": return d.status === "ok"
      ? `<b>${esc(d.coordinator)}</b> coordinated the search (${esc(d.latency_ms)} ms): best match “${esc(d.hits?.[0]?.title)}”, similarity ${esc(d.hits?.[0]?.score)}.${d.failed_over?.length ? ` It got there by failing over from ${esc(d.failed_over.map((f) => f.pod).join(", "))}, which did not answer.` : ""}`
      : "Every Qdrant pod failed to answer the search.";
    case "check_result": return d.sufficient
      ? `Best similarity ${esc(d.top_score)} ≥ ${esc(d.threshold)}: <b>good enough</b> → go to answer.`
      : `Best similarity ${esc(d.top_score)} &lt; ${esc(d.threshold)}: <b>too weak</b>${d.will_retry ? " → rewrite the query and search again." : ", and no attempts left → answer with what we have."}`;
    case "checkpoint_saved": return `Checkpoint saved to <b>Postgres</b> after “${esc(ev.step)}”. If ${esc(shortPod(ev.pod))} died right now, another worker would resume from here.`;
    case "job_done": return `${w} wrote the answer to Redis (the result and the cache entry), <i>then</i> acknowledged the job with <code>XACK</code>. Acknowledging last means a crash before this point loses nothing. Total: ${esc(fmtMs(d.latency_ms))}.`;
    case "job_failed": return "The job crashed too many workers and was moved to the dead-letter stream.";
    case "chaos": return d.action === "kill_pod" ? `☠ <b>${esc(shortPod(d.target))}</b> was killed.` : d.action === "fail_node" ? `☠ Machine <b>${esc(d.target)}</b> failed.` : null;
    default: return null;
  }
}
function narrate(ev) {
  if (!S || !(S.slowmo > 0)) return;
  // Follow one question at a time; pick up the next one when it is finished.
  if (!followJob && ev.type === "job_queued") { followJob = ev.job_id; followQ = (ev.data || {}).question || ""; captions.length = 0; }
  const mine = !ev.job_id || ev.job_id === followJob;
  if (ev.type === "cache_hit" && followJob) return;
  if (ev.type === "cache_miss" && followJob) return;
  if (ev.job_id && !mine) return;
  const txt = caption(ev);
  if (!txt) return;
  captions.unshift({ txt, color: ev.job_id ? jobColor(ev.job_id) : ev.type === "chaos" ? "#f85149" : "#3fb950" });
  if (captions.length > 3) captions.length = 3;
  renderNarrator();
  if (["job_done", "job_failed"].includes(ev.type) && ev.job_id === followJob) followJob = null;
}
function renderNarrator() {
  const head = followJob
    ? `<span>▶ narration · following</span><span class="dotc" style="background:${jobColor(followJob)}"></span><span class="q">“${esc(trunc(followQ, 80))}”</span>`
    : "<span>▶ narration</span><span class=\"q\">waiting for the next question… ask one in Chat, or start ▶ Traffic</span>";
  $("#narrator").innerHTML = `<div class="nar-h">${head}</div>` +
    captions.map((c) => `<div class="nar-row"><span class="d" style="background:${c.color}"></span><span>${c.txt}</span></div>`).join("");
}

/* ======================================================== cache viewer */
const ago = (ts) => {
  if (!ts) return "?";
  const s = Math.max(0, Date.now() / 1000 - ts);
  return s < 60 ? `${Math.round(s)} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${(s / 3600).toFixed(1)} h ago`;
};
const left = (s) => (s < 0 ? "no expiry" : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`);
let cacheOpen = new Set();
async function loadCache() {
  if (tab !== "cache") return;
  try {
    const d = await (await fetch("/api/cache?limit=150")).json();
    renderCache(d);
  } catch (err) { $("#cacheview").textContent = `could not read Redis: ${err}`; }
}
function renderCache(d) {
  const el = $("#cacheview");
  el.querySelectorAll("details[open]").forEach((x) => cacheOpen.add(x.dataset.k));
  el.querySelectorAll("details:not([open])").forEach((x) => cacheOpen.delete(x.dataset.k));
  const canEvict = !!(S && S.chaos && S.chaos.enabled);
  let h = `<div class="h3">What Redis holds · ${esc(d.dbsize)} keys · ${esc(d.memory)} used</div><table class="ks">`;
  h += d.keyspace.map((k) => `<tr><td>${esc(k.name)}</td><td class="n">${esc(k.count)}</td><td class="w">${esc(k.kind)} · ${esc(k.what)}</td></tr>`).join("");
  h += `</table><div class="h3">Answer cache · ${d.total} entries (newest first)</div>`;
  if (!d.entries.length) h += '<div class="meta">Empty. Ask a question: the answer is stored here when the worker finishes, and the same question is then answered from Redis.</div>';
  h += d.entries.map((e) => {
    const hash = e.key.split(":")[1] || "";
    const pct = e.ttl_s > 0 ? Math.min(100, (e.ttl_s / 86400) * 100) : 100;
    const src = (e.sources || []).map((s) => `<li><a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.title)}</a> <span class="meta">${esc(s.score)}</span></li>`).join("");
    return `<div class="ce"><div class="ce-top"><div class="ce-q">${esc(e.question || "(no question)")}</div>${canEvict ? `<button class="evict" data-evict="${esc(hash)}" title="Delete this entry: the next identical question is a cache miss">evict</button>` : ""}</div>
      <div class="ce-m">cached ${ago(e.cached_at)} · expires in ${left(e.ttl_s)} · ${(e.bytes / 1024).toFixed(1)} kB · <code>cache:${esc(hash.slice(0, 10))}…</code>${e.job_id ? ` · from job <span class="mono">${esc(e.job_id)}</span>` : ""}</div>
      <span class="ttl"><i style="width:${pct}%"></i></span>
      <details data-k="${esc(hash)}" ${cacheOpen.has(hash) ? "open" : ""}><summary>stored answer + ${(e.sources || []).length} sources</summary><div class="ce-a">${esc(e.answer)}</div>${src ? `<ol>${src}</ol>` : ""}</details></div>`;
  }).join("");
  el.classList.remove("meta");
  el.innerHTML = h;
}
$("#cacheview").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-evict]");
  if (!b) return;
  try {
    const r = await fetch(`/api/cache/${encodeURIComponent(b.dataset.evict)}`, { method: "DELETE", headers: chaosHeaders() });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText);
    toast("Evicted. Ask the same question again: it will be a cache miss and go through a worker.");
    loadCache();
  } catch (err) { toast(`✗ ${err.message || err}`, "bad"); }
});
setInterval(() => { if (tab === "cache" && document.body.classList.contains("panel-open")) loadCache(); }, 3000);

/* ================================================= agent (LangGraph) view
 * A close-up of one job going through the LangGraph agent: the graph, what each
 * node did (from its events), the State it writes, and the checkpoints saved to
 * Postgres after every node. Follows the latest chat question (or the newest
 * running job); a picker pins a specific job. */
const AGENT_NODES = [
  { id: "rewrite", n: 1, what: "LLM turns the question into a short search query", tool: "llm" },
  { id: "search", n: 2, what: "embed the query, search Qdrant (6 shards), keep the best 5", tool: "qdrant" },
  { id: "check", n: 3, what: "is the best passage similar enough to the question?", tool: "none" },
  { id: "answer", n: 4, what: "LLM writes the answer from the passages, with citations", tool: "llm" },
];
let agentPick = "auto", agentCur = null, agentDoneAt = 0, agentSetAt = 0, AG = null;

function followInAgent(id) { agentCur = id; agentSetAt = Date.now(); agentDoneAt = 0; if (agentPick !== "auto") agentPick = "auto"; loadAgent(); }

// Which job to show: pinned, else stay on the current one until it has been done
// for a few seconds, then hop to the newest running job.
function agentTarget() {
  if (agentPick !== "auto") return agentPick;
  const jobs = (S && S.jobs) || [];
  const running = jobs.filter((j) => j.status === "running" || j.status === "queued");
  const cur = jobs.find((j) => j.id === agentCur);
  // A question just asked in the chat may not be in the job list yet: keep following it.
  if (!cur && agentCur && Date.now() - agentSetAt < 15000) return agentCur;
  if (!cur) { agentCur = (running[0] || jobs[0] || {}).id || null; agentDoneAt = 0; return agentCur; }
  if (["done", "failed", "error"].includes(cur.status)) {
    if (!agentDoneAt) agentDoneAt = Date.now();
    if (Date.now() - agentDoneAt > 6000 && running.length && running[0].id !== agentCur) { agentCur = running[0].id; agentDoneAt = 0; }
  } else agentDoneAt = 0;
  return agentCur;
}

let agentLoading = false;
async function loadAgent() {
  if (view !== "agent" || !S || agentLoading) return;
  const id = agentTarget();
  renderAgentPicker();
  if (!id) { AG = null; return; }
  agentLoading = true;
  try {
    const r = await fetch(`/api/jobs/${encodeURIComponent(id)}`);
    AG = r.ok ? await r.json() : null;
  } catch { /* keep the last one */ } finally { agentLoading = false; }
}
setInterval(loadAgent, 700);

let lastPicker = "";
function renderAgentPicker() {
  const sel = $("#agentjob");
  if (!sel || !S) return;
  const jobs = (S.jobs || []).slice(0, 25);
  const html = `<option value="auto">Auto · follow the latest question</option>` +
    jobs.map((j) => `<option value="${esc(j.id)}">${esc(j.status)} · ${esc(trunc(j.question || j.id, 60))}</option>`).join("");
  if (html !== lastPicker) { sel.innerHTML = html; lastPicker = html; }
  sel.value = agentPick;
}
$("#agentjob").addEventListener("change", (e) => { agentPick = e.target.value; if (agentPick !== "auto") agentCur = agentPick; AG = null; loadAgent(); });

// Fold the job's events into per-node status and outputs.
function agentDerive(j) {
  const nodes = Object.fromEntries(AGENT_NODES.map((n) => [n.id, { runs: 0, done: 0, ms: null, pods: [], state: "waiting", since: null }]));
  const out = { nodes, llm: {}, search: null, check: null, ckpts: [], resumed: null, owner: null, done: null, crashes: [], claimedAt: null, queuedAt: null };
  const open = {};
  for (const e of (j ? j.events : [])) {
    const d = e.data || {};
    switch (e.type) {
      case "job_queued": out.queuedAt = e.ts; break;
      case "job_claimed": out.owner = e.pod; out.claimedAt = out.claimedAt || e.ts; break;
      case "job_resumed": out.resumed = { ...d, pod: e.pod, ts: e.ts }; break;
      case "step_started": if (nodes[e.step]) { nodes[e.step].runs++; nodes[e.step].pods.push(e.pod); open[e.step] = e; } break;
      case "step_done": if (nodes[e.step]) { nodes[e.step].done++; nodes[e.step].ms = d.duration_ms; delete open[e.step]; } break;
      case "llm_started": out.llm[e.step] = { ...(out.llm[e.step] || {}), prompt: d.prompt, system: d.system, model: d.model, response: null }; break;
      case "llm_call": out.llm[e.step] = { ...(out.llm[e.step] || {}), ...d }; break;
      case "qdrant_search": out.search = d; break;
      case "check_result": out.check = d; break;
      case "checkpoint_saved": out.ckpts.push({ step: e.step, id: d.checkpoint_id, next: d.next || [], pod: e.pod, ts: e.ts }); break;
      case "job_done": out.done = { ...d, ts: e.ts, pod: e.pod }; break;
      case "chaos": out.crashes.push({ ...d, ts: e.ts }); break;
      default: break;
    }
  }
  const finished = !!out.done || (j && ["done", "failed", "error"].includes(j.status));
  for (const n of AGENT_NODES) {
    const s = nodes[n.id], o = open[n.id];
    if (o && !finished && o.pod === out.owner) { s.state = "running"; s.since = o.ts; }
    else if (o && o.pod !== out.owner) s.state = s.done ? "done" : "crashed";
    else if (s.done) s.state = "done";
  }
  // A step that crashed and was then redone shows as done, with the crash noted.
  return out;
}

const wrap = (str, n, maxLines) => {
  const words = String(str || "").replace(/\s+/g, " ").trim().split(" ");
  const lines = [];
  let cur = "";
  for (const w of words) {
    if ((cur + " " + w).trim().length > n) { lines.push(cur.trim()); cur = w; if (lines.length >= maxLines) break; } else cur += " " + w;
  }
  if (lines.length < maxLines && cur.trim()) lines.push(cur.trim());
  if (lines.length === maxLines && words.join(" ").length > lines.join(" ").length + 1) lines[maxLines - 1] = trunc(lines[maxLines - 1], n - 1) + "…";
  return lines;
};
const tlines = (x, y, lines, cls, lh = 14, extra = "") => lines.map((l, i) => t(x, y + i * lh, l, cls, extra)).join("");

function agentView() {
  const W = 1220, H = 810;
  const j = AG && AG.id === agentTarget() ? AG : null;
  const A = agentDerive(j);
  const y0 = 166, cw = 206, chh = 196, xs = [96, 372, 648, 924];
  const sx = 46, sy = y0 + chh / 2, ex = xs[3] + cw + 52;
  reg("ag:start", sx - 22, sy - 22, 44, 44);
  reg("ag:end", ex - 22, sy - 22, 44, 44);
  AGENT_NODES.forEach((n, i) => {
    reg("ag:" + n.id, xs[i], y0, cw, chh);
    reg("agt:" + n.id, xs[i] + 14, y0 + chh + 58, cw - 28, 78);
  });
  const SP = { x: 40, y: 530, w: 560, h: 266 }, CP = { x: 630, y: 530, w: 562, h: 266 };
  reg("ag:state", SP.x, SP.y, SP.w, SP.h);
  reg("ag:ckpt", CP.x, CP.y, CP.w, CP.h);

  let h = "";
  // ---- header: which job, who runs it, status
  const st = j ? j.status : null;
  h += t(40, 34, "LangGraph agent · one question, step by step", "region-label");
  if (!j) {
    h += t(40, 64, agentTarget() ? "loading the job…" : "No job yet. Ask a question in the chat on the left, and its run through the graph appears here.", "small");
  } else {
    h += `<circle cx="47" cy="59" r="6" fill="${jobColor(j.id)}"/>`;
    h += t(60, 64, `“${trunc(j.question, 95)}”`, "title");
    const owners = (j.owners || []).map(shortPod).join(" → ") || "not claimed yet";
    const tEnd = A.done ? A.done.ts : S.ts;
    const el = A.queuedAt ? `${(tEnd - A.queuedAt).toFixed(1)} s` : "";
    h += t(60, 84, `job ${j.id} · thread_id = job id · run by ${owners}${el ? ` · ${el}` : ""}${A.resumed ? ` · ↻ resumed at “${A.resumed.from_step}”` : ""}`, "tiny mono");
    h += pill(395, 34, st === "done" ? "DONE" : st === "running" ? "RUNNING" : st ? st.toUpperCase() : "", "start");
  }

  // ---- edges (under the cards)
  const E = (key, a, b) => edge(key, a, b);
  h += E("ag:start-rewrite", "ag:start", "ag:rewrite");
  h += E("ag:rewrite-search", "ag:rewrite", "ag:search");
  h += E("ag:search-check", "ag:search", "ag:check");
  h += E("ag:check-answer", "ag:check", "ag:answer");
  h += E("ag:answer-end", "ag:answer", "ag:end");
  AGENT_NODES.forEach((n) => { if (n.tool !== "none") h += E(`ag:${n.id}-tool`, "ag:" + n.id, "agt:" + n.id); });
  // Retry loop: check -> rewrite, arcing over the row.
  const lx1 = xs[2] + cw / 2, lx2 = xs[0] + cw / 2, ly = y0 - 4;
  const retried = A.nodes.rewrite.runs > 1;
  const loopHot = performance.now() - (HOT["ag:loop"] || -1e9) < 2500;
  h += `<path d="M${lx1},${ly} C${lx1},${ly - 46} ${lx2},${ly - 46} ${lx2},${ly}" class="edge${loopHot ? " hot" : ""}" style="${retried && !loopHot ? "stroke:#d29922" : ""}" marker-end="url(#${loopHot ? "arrowhot" : "arrow"})"/>`;
  h += t((lx1 + lx2) / 2, ly - 38, `score < ${A.check ? A.check.threshold : "0.80"} and attempts < 2 → try again${retried ? `  (taken ${A.nodes.rewrite.runs - 1}×)` : ""}`, "tiny", `text-anchor="middle" style="${retried ? "fill:#e3b341" : ""}"`);
  h += t((xs[2] + cw + xs[3]) / 2, y0 + chh / 2 - 10, "✓ enough", "tiny", 'text-anchor="middle"');

  // ---- START / END
  const doneAll = !!A.done;
  h += `<circle cx="${sx}" cy="${sy}" r="20" class="box" style="fill:#16202c;stroke:${j ? "#3fb950" : "#3d4b5e"}"/>` + t(sx, sy + 4, "START", "pill", 'text-anchor="middle"');
  h += `<circle cx="${ex}" cy="${sy}" r="20" class="box" style="fill:${doneAll ? "#173f2a" : "#16202c"};stroke:${doneAll ? "#3fb950" : "#3d4b5e"}"/>` + t(ex, sy + 4, "END", "pill", 'text-anchor="middle"');

  // ---- node cards
  AGENT_NODES.forEach((n, i) => { h += agentNode(n, POS["ag:" + n.id], A, j); h += agentTool(n, POS["agt:" + n.id], A); });

  // ---- state + checkpoints
  h += agentState(SP, A, j);
  h += agentCkpts(CP, A, j);
  return { svg: h, w: W, h: H };
}

function agentNode(n, r, A, j) {
  const s = A.nodes[n.id];
  const running = s.state === "running", done = s.state === "done", crashed = s.state === "crashed";
  const cls = `worker${running ? " busy" : ""}${crashed ? " down" : ""}`;
  let h = `<g class="clickable" ${j ? `data-job="${esc(j.id)}"` : ""}><title>Open this job's prompts and events</title>`;
  h += rect(r.x, r.y, r.w, r.h, cls, done ? 'style="stroke:#2f8f52"' : "", 14);
  h += `<circle cx="${r.x + 24}" cy="${r.y + 24}" r="12" fill="${running ? "#ffd166" : done ? "#2f8f52" : "#26304a"}"/>`;
  h += t(r.x + 24, r.y + 28, String(n.n), "pill", `text-anchor="middle" style="fill:${running ? "#111" : "#e6edf3"}"`);
  h += t(r.x + 44, r.y + 29, n.id, "title mono", 'style="font-size:16px"');
  const label = running ? "RUNNING" : done ? "DONE" : crashed ? "CRASHED" : "WAITING";
  h += pill(r.x + r.w - 12, r.y + 28, label);
  h += tlines(r.x + 14, r.y + 52, wrap(n.what, 33, 2), "tiny");
  h += `<line x1="${r.x + 12}" y1="${r.y + 76}" x2="${r.x + r.w - 12}" y2="${r.y + 76}" stroke="#26304a"/>`;
  const oy = r.y + 96, ox = r.x + 14, ow = r.w - 28;
  if (n.id === "rewrite") {
    const q = A.search ? A.search.query : (A.llm.rewrite || {}).response;
    h += t(ox, oy, "writes  query =", "tiny mono");
    h += q ? tlines(ox, oy + 18, wrap(`“${q}”`, 28, 3), "small", 15, 'style="fill:#e6edf3"') : t(ox, oy + 18, running ? "asking the LLM…" : "—", "small");
  } else if (n.id === "search") {
    const hits = A.search && A.search.hits ? A.search.hits.slice(0, 4) : [];
    h += t(ox, oy, "writes  passages =", "tiny mono");
    hits.forEach((x, k) => {
      const yy = oy + 16 + k * 19, bw = Math.max(4, ((x.score - 0.7) / 0.3) * 60);
      h += `<rect x="${ox}" y="${yy - 8}" width="60" height="7" rx="3" class="bar-bg"/><rect x="${ox}" y="${yy - 8}" width="${Math.min(60, bw)}" height="7" rx="3" fill="#2ea98f"/>`;
      h += t(ox + 66, yy, `${x.score.toFixed(2)} ${trunc(x.title, 18)}`, "tiny", 'style="fill:#c9d1d9"');
    });
    if (!hits.length) h += t(ox, oy + 18, running ? "searching 224k passages…" : "—", "small");
  } else if (n.id === "check") {
    const c = A.check;
    h += t(ox, oy, "writes  sufficient =", "tiny mono");
    // Gauge from 0.70 to 1.00 with the threshold marked.
    const gx = ox, gw = ow, gy = oy + 22, map = (v) => gx + Math.max(0, Math.min(1, (v - 0.7) / 0.3)) * gw;
    h += `<rect x="${gx}" y="${gy}" width="${gw}" height="10" rx="5" class="bar-bg"/>`;
    const thr = c ? c.threshold : 0.8;
    h += `<rect x="${map(thr)}" y="${gy}" width="${gx + gw - map(thr)}" height="10" rx="5" fill="#173f2a"/>`;
    h += `<line x1="${map(thr)}" y1="${gy - 5}" x2="${map(thr)}" y2="${gy + 15}" stroke="#e3b341" stroke-width="2"/>`;
    h += t(map(thr), gy + 28, `${thr}`, "tiny", 'text-anchor="middle" style="fill:#e3b341"');
    if (c) {
      h += `<circle cx="${map(c.top_score)}" cy="${gy + 5}" r="7" fill="${c.sufficient ? "#3fb950" : "#f85149"}" stroke="#0b0f15" stroke-width="2"/>`;
      h += t(ox, gy + 50, `best ${c.top_score} → ${c.sufficient ? "true: answer" : c.will_retry ? "false: try again" : "false: out of tries"}`, "small", `style="fill:${c.sufficient ? "#9be9b0" : "#ffb3ad"}"`);
    } else h += t(ox, gy + 50, running ? "comparing…" : "—", "small");
  } else if (n.id === "answer") {
    const a = (A.llm.answer || {}).response;
    h += t(ox, oy, "writes  answer, sources", "tiny mono");
    h += a ? tlines(ox, oy + 18, wrap(a, 31, 4), "tiny", 14, 'style="fill:#c9d1d9"') : t(ox, oy + 18, running ? "the LLM is writing…" : "—", "small");
  }
  // footer: duration / runs / who
  const foot = running ? `running ${(S.ts - s.since).toFixed(1)} s · ${shortPod(s.pods[s.pods.length - 1])}`
    : s.ms != null ? `${fmtMs(s.ms)}${s.runs > 1 ? ` · ran ${s.runs}×` : ""} · ${shortPod(s.pods[s.pods.length - 1])}` : crashed ? "worker died mid-step" : "";
  h += t(r.x + 14, r.y + r.h - 10, foot, `tiny ${crashed ? "badt" : ""}`);
  return h + "</g>";
}

function agentTool(n, r, A) {
  if (n.tool === "none") {
    let h = `<rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" rx="12" fill="none" stroke="#2c3a4f" stroke-dasharray="4 4"/>`;
    h += t(r.x + r.w / 2, r.y + 34, "no external call", "small", 'text-anchor="middle"');
    h += t(r.x + r.w / 2, r.y + 52, "plain Python: compare a number", "tiny", 'text-anchor="middle"');
    return h;
  }
  if (n.tool === "llm") {
    const c = A.llm[n.id] || {};
    let h = card(r, { role: "openrouter", cls: "ext", title: "LLM call", sub: trunc(String(c.model || (S.llm || {}).model || "OpenRouter").split("/").pop(), 22) });
    const line = c.status === "ok" ? `${c.tokens_in ?? "?"} → ${c.tokens_out ?? "?"} tokens · ${fmtMs(c.latency_ms)}${c.cost ? ` · $${(+c.cost).toFixed(5)}` : ""}`
      : c.status === "error" ? `error: ${trunc(c.error, 28)}` : c.prompt ? "waiting for the reply…" : "not called yet";
    h += t(r.x + 14, r.y + 64, line, `tiny ${c.status === "error" ? "badt" : ""}`);
    return h;
  }
  const s = A.search;
  let h = card(r, { role: "qdrant", cls: "data", title: "Embed + Qdrant", sub: "gte-small · 384-d", subCls: "tiny" });
  h += t(r.x + 14, r.y + 64, s ? `via ${s.coordinator} · ${fmtMs(s.latency_ms)}${(s.failed_over || []).length ? " · failed over" : ""}` : "not called yet", `tiny ${(s && (s.failed_over || []).length) ? "warnt" : ""}`);
  return h;
}

function agentState(r, A, j) {
  let h = rect(r.x, r.y, r.w, r.h, "", "", 16);
  h += icon(r.x + 14, r.y + 12, "worker");
  h += t(r.x + 46, r.y + 25, "Graph state", "title");
  h += t(r.x + 46, r.y + 40, "the State dict each step reads and writes (saved with every checkpoint)", "tiny");
  const c = A.check, hits = A.search && A.search.hits;
  const rows = [
    ["question", j ? `“${j.question}”` : null, "input"],
    ["query", A.search ? `“${A.search.query}”` : (A.llm.rewrite || {}).response ? `“${A.llm.rewrite.response.trim()}”` : null, "rewrite"],
    ["attempts", A.nodes.rewrite.runs ? String(A.nodes.rewrite.runs) : null, "rewrite"],
    ["passages", hits ? `${hits.length} passages · best “${hits[0] ? hits[0].title : "?"}” ${hits[0] ? hits[0].score : ""}` : null, "search"],
    ["sufficient", c ? String(c.sufficient) : null, "check"],
    ["answer", (A.llm.answer || {}).response || null, "answer"],
    ["sources", A.done ? `${A.done.n_sources ?? "?"} links to Wikipedia` : null, "answer"],
  ];
  rows.forEach(([k, v, by], i) => {
    const yy = r.y + 70 + i * 28;
    h += `<line x1="${r.x + 14}" y1="${yy + 9}" x2="${r.x + r.w - 14}" y2="${yy + 9}" stroke="#1d2531"/>`;
    h += t(r.x + 18, yy, k, "small mono", `style="fill:${v ? "#f2a6cf" : "#5b6b80"}"`);
    h += t(r.x + 110, yy, v ? trunc(v.replace(/\s+/g, " "), 52) : "—", "small", `style="fill:${v ? "#e6edf3" : "#5b6b80"}"`);
    h += t(r.x + r.w - 16, yy, by === "input" ? "from the queue" : `set by ${by}`, "tiny", 'text-anchor="end"');
  });
  return h;
}

const SAVES = { rewrite: "query, attempts", search: "passages", check: "sufficient", answer: "answer, sources" };
function agentCkpts(r, A, j) {
  let h = rect(r.x, r.y, r.w, r.h, "ext", "", 16);
  h += icon(r.x + 14, r.y + 12, "postgres");
  h += t(r.x + 46, r.y + 25, "Checkpoints in Postgres", "title");
  h += t(r.x + 46, r.y + 40, `PostgresSaver · durability="sync" · thread_id = ${j ? j.id : "job id"}`, "tiny mono");
  // Chain of checkpoints (the last 4): what each one saved and what runs next.
  const cks = A.ckpts.slice(-4);
  const per = 4, gap = 22, cw = (r.w - 28 - gap * (per - 1)) / per, chh = 92, cy = r.y + 58;
  cks.forEach((c, i) => {
    const cx = r.x + 14 + i * (cw + gap);
    const last = i === cks.length - 1;
    if (i) h += `<line x1="${cx - gap + 3}" y1="${cy + chh / 2}" x2="${cx - 5}" y2="${cy + chh / 2}" class="edge" marker-end="url(#arrow)"/>`;
    h += `<rect x="${cx}" y="${cy}" width="${cw}" height="${chh}" rx="10" fill="${last ? "#2a2410" : "#17202b"}" stroke="${last ? "#e3b341" : "#2c3a4f"}"/>`;
    h += `<text x="${cx + 10}" y="${cy + 20}" class="small" style="fill:#e6edf3;font-weight:650">after ${esc(c.step)}<title>checkpoint ${esc(c.id || "")}</title></text>`;
    h += t(cx + 10, cy + 38, "saved", "tiny");
    h += t(cx + 10, cy + 52, trunc(SAVES[c.step] || "state", fitChars(cw - 20, 6.2)), "tiny mono", 'style="fill:#f2a6cf"');
    h += t(cx + 10, cy + 70, `next → ${(c.next || []).join(",") || "END"}`, "tiny");
    h += t(cx + 10, cy + 84, shortPod(c.pod), "tiny mono");
  });
  if (!cks.length) h += t(r.x + 16, cy + 30, j ? "none yet: one is written after every step" : "—", "small");
  if (A.ckpts.length > 4) h += t(r.x + r.w - 14, r.y + 40, `${A.ckpts.length} in total, last 4 shown`, "tiny", 'text-anchor="end"');

  // Resume rule: what a crash right now would do.
  const ry = cy + chh + 18, rh = r.y + r.h - ry - 14;
  const lastCk = A.ckpts[A.ckpts.length - 1];
  const running = AGENT_NODES.find((n) => A.nodes[n.id].state === "running");
  let tone = "#9fb0c6", msg;
  if (A.resumed) {
    tone = "#e3b341";
    msg = `↻ This job was resumed: ${shortPod(A.resumed.pod)} re-claimed it and continued at “${A.resumed.from_step}” from the last checkpoint. The steps before it were not redone.`;
  } else if (A.done) {
    msg = "Finished: the last checkpoint says next → END. If the worker had died before acknowledging, the next owner would find this and just re-deliver the stored answer.";
  } else if (running && lastCk) {
    tone = "#ffd166";
    msg = `If ${shortPod(A.owner)} dies now (during “${running.id}”), another worker re-claims the job in ~10 s and starts again at “${running.id}”, from the highlighted checkpoint. Only this step is redone.`;
  } else if (running) {
    tone = "#ffd166";
    msg = `If ${shortPod(A.owner)} dies now, nothing is saved yet: the next worker starts from the beginning.`;
  } else {
    msg = "After every step the full state is written to Postgres before the next step starts, so a crash costs at most one step.";
  }
  h += `<rect x="${r.x + 14}" y="${ry}" width="${r.w - 28}" height="${rh}" rx="10" fill="rgba(255,255,255,.025)" stroke="#2c3a4f"/>`;
  h += t(r.x + 26, ry + 20, "resume rule", "band-label");
  h += t(r.x + r.w - 26, ry + 20, "tables: checkpoints · checkpoint_blobs · checkpoint_writes", "tiny mono", 'text-anchor="end"');
  h += tlines(r.x + 26, ry + 40, wrap(msg, 86, 3), "small", 15, `style="fill:${tone}"`);
  return h;
}

// Animations for the followed job only.
function agentAnimate(ev) {
  if (!ev.job_id || ev.job_id !== agentTarget()) {
    if (ev.type === "chaos") loadAgent();
    return;
  }
  loadAgent();
  const col = jobColor(ev.job_id), d = ev.data || {};
  const PREV = { search: "ag:rewrite", check: "ag:search", answer: "ag:check" };
  switch (ev.type) {
    case "job_claimed": pulse("ag:start", col); break;
    case "step_started": {
      const id = "ag:" + ev.step;
      if (ev.step === "rewrite") {
        if (ev.attempt > 1) { heat("ag:loop"); fly("ag:check", id, "#d29922", 700, "try again"); }
        else { heat("ag:start-rewrite"); fly("ag:start", id, col, 500); }
      } else if (PREV[ev.step]) { heat(`ag:${PREV[ev.step].slice(3)}-${ev.step}`); fly(PREV[ev.step], id, col, 520); }
      pulse(id, "#ffd166");
      break;
    }
    case "llm_started": heat(`ag:${ev.step}-tool`); fly("ag:" + ev.step, "agt:" + ev.step, col, 520, "prompt"); break;
    case "llm_call": heat(`ag:${ev.step}-tool`); fly("agt:" + ev.step, "ag:" + ev.step, d.status === "ok" ? col : "#f85149", 520, d.status === "ok" ? "reply" : "error"); break;
    case "qdrant_search": heat("ag:search-tool"); fly("ag:search", "agt:search", col, 450, "vector").then(() => fly("agt:search", "ag:search", col, 450, "top 5")); break;
    case "check_result": pulse("ag:check", d.sufficient ? "#3fb950" : "#f85149"); break;
    case "checkpoint_saved": fly("ag:" + ev.step, "ag:ckpt", "#e3b341", 650, "checkpoint"); break;
    case "job_resumed": pulse("ag:ckpt", "#d29922"); fly("ag:ckpt", "ag:" + d.from_step, "#d29922", 800, `resume @ ${d.from_step}`); break;
    case "job_done": heat("ag:answer-end"); fly("ag:answer", "ag:end", col, 500, "answer").then(() => pulse("ag:end", "#3fb950")); break;
    default: break;
  }
}

setView(view);  // restore the last view (and dock the chat left in Agent view)
connect();
