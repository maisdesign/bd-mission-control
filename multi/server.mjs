#!/usr/bin/env node
// Mission Control generale — zero dipendenze.
// Legge il registro delle sessioni Claude Code vive (sessions/<pid>.json di ogni profilo),
// raggruppa per progetto e serve una shell con navbar a etichette; ogni tab ospita il pannello
// bd-mission-control originale alimentato da un `bd export` fresco (mai --all, mai nel repo).
// Vive in multi/ dentro il repo bd-mission-control e usa il pannello costruito in ../dist.
// sessionRoots copre sia <profilo>/sessions sia <profilo>/.runtime/sessions; profileLabel toglie
// il segmento ".runtime" dall'etichetta del profilo.

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();

function loadConfig() {
  const defaults = {
    port: 4747,
    host: "127.0.0.1",
    sessionRoots: [
      path.join(HOME, "MultiCliProfiles", "*", "*", "sessions"),
      path.join(HOME, "MultiCliProfiles", "*", "*", ".runtime", "sessions"),
      path.join(HOME, ".claude", "sessions"),
    ],
    panelPaths: [
      // vendor/ (ignorata da Git) permette di fissare una copia del pannello; altrimenti quello del repo.
      path.join(HERE, "vendor", "orchestration.html"),
      path.join(HERE, "..", "dist", "orchestration.html"),
    ],
    bd: "bd",
    minExportIntervalMs: 15000,
    exportCacheMs: 30000,
    sessionCacheMs: 2000,
    panelRefreshMs: 10000,
    pinned: [],
    // { "cartella dove si aprono le sessioni": "cartella che contiene .beads" } quando il tracker sta in una sottocartella.
    trackers: {},
    // { "<slug>": "Nome mostrato" } per rinominare una scheda.
    labels: {},
    // true = /api/state non espone percorsi, sessioni Claude e nome del PC (solo progetti e bead).
    hideSessions: false,
    // Cartelle in cui cercare tutti i progetti con un tracker bd (fino a scanDepth livelli), anche senza sessione aperta.
    scanRoots: [],
    scanDepth: 3,
    // Progetti da non mostrare mai (percorso della cartella che contiene .beads), nemmeno con una sessione aperta.
    scanExclude: [],
    scanCacheMs: 60000,
    // Quanti `bd export` al massimo insieme (all'avvio i progetti scoperti sono tanti).
    maxParallelExports: 3,
    // true = pannelli in modalita' leggera di default (senza animazioni, sfocature e ombre); ?full=1 la scavalca.
    // L'interruttore "animazioni" nella pagina vale per il singolo browser.
    lite: false,
    // Richieste di permesso delle sessioni Claude approvabili dal pannello (hook PermissionRequest, vedi
    // permesso-hook.mjs). Solo su 127.0.0.1/localhost; spente se hideSessions e' true.
    permessi: true,
    // Quanto il server tiene aperta una richiesta prima di rispondere "nessuna decisione" (torna il terminale).
    permessiAttesaMs: 0,
  };
  const file = path.join(HERE, "mission-control.config.json");
  if (!fs.existsSync(file)) return defaults;
  try {
    return { ...defaults, ...JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch (err) {
    console.error(`Config non valida (${file}): ${err.message} — uso i default`);
    return defaults;
  }
}

const CFG = loadConfig();

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: 15000, maxBuffer: 64 * 1024 * 1024, ...opts },
      (error, stdout, stderr) => resolve({ ok: !error, stdout: String(stdout || ""), stderr: String(stderr || ""), error }));
  });
}

function expandGlob(pattern) {
  const parts = path.resolve(pattern).split(path.sep);
  let bases = [parts.shift() + path.sep];
  for (const part of parts) {
    const next = [];
    for (const base of bases) {
      if (part === "*") {
        let entries = [];
        try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { }
        for (const e of entries) if (e.isDirectory()) next.push(path.join(base, e.name));
      } else {
        const p = path.join(base, part);
        if (fs.existsSync(p)) next.push(p);
      }
    }
    bases = next;
  }
  return bases;
}

function profileLabel(sessionsDir) {
  let parent = path.dirname(sessionsDir);
  if (path.basename(parent) === ".runtime") parent = path.dirname(parent);
  const rel = path.relative(path.join(HOME, "MultiCliProfiles"), parent);
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) return rel.split(path.sep).join("/");
  return path.basename(parent) === ".claude" ? "default" : path.basename(parent);
}

let liveCache = { at: 0, pids: new Set() };
async function livePids() {
  if (Date.now() - liveCache.at < CFG.sessionCacheMs) return liveCache.pids;
  const pids = new Set();
  if (process.platform === "win32") {
    const r = await run("tasklist", ["/FO", "CSV", "/NH", "/FI", "IMAGENAME eq claude.exe"]);
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = line.match(/^"[^"]+","(\d+)"/);
      if (m) pids.add(Number(m[1]));
    }
  } else {
    const r = await run("ps", ["-eo", "pid=,comm="]);
    for (const line of r.stdout.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(.*)$/);
      if (m && /claude/i.test(m[2])) pids.add(Number(m[1]));
    }
  }
  liveCache = { at: Date.now(), pids };
  return pids;
}

const normPath = (p) => path.resolve(p).toLowerCase();
const TRACKERS = new Map(Object.entries(CFG.trackers || {}).map(([from, to]) => [normPath(from), path.resolve(to)]));

const PINNED = new Set((CFG.pinned || []).map(normPath));

const rootCache = new Map();
async function resolveProject(cwd) {
  if (rootCache.has(cwd)) return rootCache.get(cwd);
  let beadsRoot = null;
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const mapped = TRACKERS.get(normPath(dir));
    if (mapped) {
      const info = { root: mapped, hasBeads: fs.existsSync(path.join(mapped, ".beads")) };
      rootCache.set(cwd, info);
      return info;
    }
    if (fs.existsSync(path.join(dir, ".beads"))) { beadsRoot = dir; break; }
    if (path.dirname(dir) === dir) break;
  }
  let gitRoot = null;
  const g = await run("git", ["-C", cwd, "rev-parse", "--show-toplevel"]);
  if (g.ok && g.stdout.trim()) gitRoot = path.resolve(g.stdout.trim());
  const root = beadsRoot && (!gitRoot || beadsRoot.length >= gitRoot.length) ? beadsRoot : (gitRoot || path.resolve(cwd));
  const info = { root, hasBeads: fs.existsSync(path.join(root, ".beads")) };
  rootCache.set(cwd, info);
  return info;
}

// Firma del DB bd (size + contenuto dei file piccoli, esclusi i lock). Anche `bd export` scrive nel
// journal Dolt, quindi la firma va presa DOPO il nostro export.
async function beadsSignature(root) {
  const base = path.join(root, ".beads");
  const parts = [];
  async function walk(dir, depth) {
    let entries = [];
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 8) await walk(p, depth + 1); continue; }
      if (/\.lock$/i.test(e.name) || e.name === "issues.jsonl" || e.name === "last-touched") continue;
      try {
        const st = await fsp.stat(p);
        const small = st.size <= 4096 ? (await fsp.readFile(p)).toString("base64") : "";
        parts.push(`${p}|${st.size}|${small}`);
      } catch { }
    }
  }
  for (const sub of ["embeddeddolt", "dolt"]) await walk(path.join(base, sub), 0);
  if (!parts.length) return null;
  return parts.sort().join("\n");
}

// Progetti con tracker bd sotto scanRoots: cartelle con .beads che contiene un DB (embeddeddolt|dolt).
// Esclusi i worktree git (.git e' un file) e le cartelle di servizio; non scende dentro un progetto trovato.
let scanCache = { at: 0, roots: [] };
async function discoverProjects() {
  if (!(CFG.scanRoots || []).length) return [];
  if (scanCache.at && Date.now() - scanCache.at < CFG.scanCacheMs) return scanCache.roots;
  const excluded = new Set((CFG.scanExclude || []).map(normPath));
  const found = [];
  async function walk(dir, depth) {
    const normDir = normPath(dir);
    const isExcludedRoot = depth === 0 && excluded.has(normDir);

    // Rule 3: Skip entirely if an excluded root lies strictly inside another scan root
    if (isExcludedRoot) {
      for (const root of CFG.scanRoots) {
        const normRoot = normPath(root);
        const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
        if (normDir !== normRoot && normDir.startsWith(prefix)) return;
      }
    }

    // Rule 1: Skip entirely if a folder below a scan root is excluded
    if (excluded.has(normDir) && depth !== 0) return;

    const beads = path.join(dir, ".beads");
    if (fs.existsSync(path.join(beads, "embeddeddolt")) || fs.existsSync(path.join(beads, "dolt"))) {
      let isWorktree = false;
      try { isWorktree = fs.statSync(path.join(dir, ".git")).isFile(); } catch { }
      if (!isWorktree && !isExcludedRoot) found.push(dir);
      if (!isExcludedRoot) return; // Rule C: Return after pushing for non-excluded folders with a tracker
    }

    if (depth >= CFG.scanDepth) return;
    let entries = [];
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    await Promise.all(entries.filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules" && e.name !== "vendor")
      .map((e) => walk(path.join(dir, e.name), depth + 1)));
  }
  for (const r of CFG.scanRoots) await walk(path.resolve(r), 0);

  // Deduplicate found entries by dedupKey
  const seen = new Set();
  const dedupKey = process.platform === "win32" ? normPath : (p) => path.resolve(p);
  const uniqueFound = found.filter((f) => {
    const k = dedupKey(f);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  scanCache = { at: Date.now(), roots: uniqueFound.sort() };
  return scanCache.roots;
}

let exportsRunning = 0;
const exportWaiters = [];
async function withExportSlot(fn) {
  if (exportsRunning >= CFG.maxParallelExports) await new Promise((r) => exportWaiters.push(r));
  else exportsRunning++;
  try { return await fn(); } finally {
    const next = exportWaiters.shift();
    if (next) next(); else exportsRunning--;
  }
}

const exportCache = new Map();
async function projectIssues(root) {
  const hit = exportCache.get(root);
  if (hit?.promise) return hit.promise;
  if (hit?.text !== undefined) {
    const age = Date.now() - hit.at;
    if (age < CFG.minExportIntervalMs) return hit;
    if (hit.sig !== null) {
      if ((await beadsSignature(root)) === hit.sig) return hit;
    } else if (age < CFG.exportCacheMs) {
      return hit;
    }
  }
  const promise = (async () => {
    const tmp = path.join(os.tmpdir(), `mission-control-${process.pid}-${Buffer.from(root).toString("hex").slice(-24)}.jsonl`);
    let text = null;
    let source = "bd export";
    if (process.env.MC_DEBUG) console.log(new Date().toISOString(), "bd export", root);
    const r = await withExportSlot(() => run(CFG.bd, ["export", "-o", tmp], { cwd: root }));
    if (r.ok) {
      try { text = await fsp.readFile(tmp, "utf8"); } catch { text = null; }
      fsp.rm(tmp, { force: true }).catch(() => {});
    }
    if (text === null && hit?.text !== undefined) {
      text = hit.text;
      source = "ultimo export (bd occupato, riprovo)";
    }
    if (text === null) {
      source = "issues.jsonl (fallback: bd export fallito)";
      try { text = await fsp.readFile(path.join(root, ".beads", "issues.jsonl"), "utf8"); } catch { text = ""; source = "nessun dato"; }
    }
    const sig = await beadsSignature(root);
    const entry = { at: Date.now(), text, source, counts: countIssues(text), epics: epicList(text), sig: r.ok ? sig : "__retry__" };
    exportCache.set(root, entry);
    return entry;
  })();
  exportCache.set(root, { ...(hit || {}), promise });
  try { return await promise; } catch (err) { exportCache.delete(root); throw err; }
}

function parseIssues(text) {
  const items = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let it;
    try { it = JSON.parse(line); } catch { continue; }
    if (it._type && it._type !== "issue") continue;
    items.push({ it, line });
  }
  return items;
}

// Bead di un epic: l'epic stesso, gli id gerarchici (epic.N...) e i discendenti via dipendenze parent-child.
function epicMembers(items, epicId) {
  const inSet = new Set();
  for (const { it } of items) if (it.id === epicId || String(it.id).startsWith(epicId + ".")) inSet.add(it.id);
  for (let grew = true; grew;) {
    grew = false;
    for (const { it } of items) {
      if (inSet.has(it.id)) continue;
      if ((it.dependencies || []).some((d) => d.type === "parent-child" && d.issue_id === it.id && inSet.has(d.depends_on_id))) { inSet.add(it.id); grew = true; }
    }
  }
  return inSet;
}

function filterEpic(entry, epicId) {
  entry.epicCache ??= new Map();
  if (entry.epicCache.has(epicId)) return entry.epicCache.get(epicId);
  const items = parseIssues(entry.text);
  const inSet = epicMembers(items, epicId);
  const text = items.filter(({ it }) => inSet.has(it.id)).map(({ line }) => line).join("\n") + "\n";
  entry.epicCache.set(epicId, text);
  return text;
}

function epicList(text) {
  const items = parseIssues(text);
  return items.filter(({ it }) => it.issue_type === "epic").map(({ it }) => {
    const inSet = epicMembers(items, it.id);
    const e = { id: it.id, title: it.title || "", status: it.status || "open", total: 0, open: 0, in_progress: 0, closed: 0 };
    for (const { it: x } of items) {
      if (!inSet.has(x.id) || x.id === it.id) continue;
      e.total++;
      const st = x.status || "open";
      if (st in e && typeof e[st] === "number") e[st]++;
    }
    return e;
  });
}

function countIssues(text) {
  const c = { total: 0, open: 0, in_progress: 0, blocked: 0, deferred: 0, closed: 0, epics: 0, closedVerified: 0, lastUpdate: null, active: [] };
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let it;
    try { it = JSON.parse(line); } catch { continue; }
    if (it._type && it._type !== "issue") continue;
    c.total++;
    if (it.issue_type === "epic") c.epics++;
    const st = it.status || "open";
    if (st in c && typeof c[st] === "number") c[st]++;
    if (st === "closed") {
      const comments = Array.isArray(it.comments) ? it.comments : [];
      if (comments.some((cm) => /^VERIFIED\b.*result=pass/m.test(cm.text || cm.body || ""))) c.closedVerified++;
    }
    if (st === "in_progress") c.active.push({ id: it.id, title: it.title, assignee: it.assignee || "" });
    const u = it.updated_at || it.closed_at || it.created_at;
    if (u && (!c.lastUpdate || u > c.lastUpdate)) c.lastUpdate = u;
  }
  c.active = c.active.slice(0, 6);
  return c;
}

const slugByRoot = new Map();
const rootBySlug = new Map();
function slugFor(root) {
  if (slugByRoot.has(root)) return slugByRoot.get(root);
  const base = path.basename(root).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "progetto";
  let slug = base;
  for (let i = 2; rootBySlug.has(slug); i++) slug = `${base}-${i}`;
  slugByRoot.set(root, slug);
  rootBySlug.set(slug, root);
  return slug;
}

// checkAlive=false: anche i file di sessioni non piu' vive (serve solo a leggere lo stato per sessionId).
async function readSessions(checkAlive = CFG.checkSessionPids !== false) {
  const alive = checkAlive ? await livePids() : null;
  const out = [];
  for (const pattern of CFG.sessionRoots) {
    for (const dir of expandGlob(pattern)) {
      let files = [];
      try { files = await fsp.readdir(dir); } catch { continue; }
      for (const f of files) {
        if (!/^\d+\.json$/.test(f)) continue;
        let s;
        try { s = JSON.parse(await fsp.readFile(path.join(dir, f), "utf8")); } catch { continue; }
        // Un file malformato si scarta da solo, senza far fallire la lettura degli altri.
        if (!s || typeof s !== "object" || !s.pid || typeof s.cwd !== "string" || !s.cwd || (alive && !alive.has(Number(s.pid)))) continue;
        out.push({
          pid: s.pid, sessionId: s.sessionId, name: s.name || path.basename(s.cwd),
          status: s.status || "unknown", waitingFor: s.waitingFor || "", cwd: s.cwd,
          profile: profileLabel(dir), kind: s.kind || "",
          startedAt: s.startedAt || null, updatedAt: s.statusUpdatedAt || s.updatedAt || null,
        });
      }
    }
  }
  return out;
}

let stateCache = { at: 0, value: null, promise: null };
async function getState() {
  if (stateCache.promise) return stateCache.promise;
  if (stateCache.value && Date.now() - stateCache.at < CFG.sessionCacheMs) return stateCache.value;
  stateCache.promise = (async () => {
    const sessions = await readSessions();
    const byRoot = new Map();
    const resolved = await Promise.all(sessions.map((s) => resolveProject(s.cwd)));
    for (const [i, s] of sessions.entries()) {
      const { root, hasBeads } = resolved[i];
      if (!byRoot.has(root)) byRoot.set(root, { root, hasBeads, sessions: [] });
      byRoot.get(root).sessions.push(s);
    }
    for (const p of CFG.pinned || []) {
      const root = path.resolve(p);
      if (!byRoot.has(root)) byRoot.set(root, { root, hasBeads: fs.existsSync(path.join(root, ".beads")), sessions: [], pinned: true });
    }
    const have = new Set([...byRoot.keys()].map(normPath));
    for (const root of await discoverProjects()) {
      if (!have.has(normPath(root))) byRoot.set(root, { root, hasBeads: true, sessions: [], discovered: true });
    }
    // scanExclude vale per tutto: un progetto escluso non compare nemmeno con una sessione aperta o se fissato.
    for (const ex of CFG.scanExclude || []) for (const root of [...byRoot.keys()]) if (normPath(root) === normPath(ex)) byRoot.delete(root);
    const projects = await Promise.all([...byRoot.values()].map(async (p) => {
      const slug = slugFor(p.root);
      let counts = null, source = null, epics = [];
      if (p.hasBeads) { const data = await projectIssues(p.root); counts = data.counts; source = data.source; epics = data.epics || []; }
      p.sessions.sort((x, y) => (x.startedAt || 0) - (y.startedAt || 0));
      const label = (CFG.labels || {})[slug] || path.basename(p.root);
      const pinned = !!p.pinned || PINNED.has(normPath(p.root));
      if (CFG.hideSessions) return { slug, label, root: "", hasBeads: p.hasBeads, pinned, discovered: !!p.discovered, sessions: [], counts, source, epics };
      return { slug, label, root: p.root, hasBeads: p.hasBeads, pinned, discovered: !!p.discovered, sessions: p.sessions, counts, source, epics };
    }));
    const shown = CFG.hideSessions ? projects.filter((p) => p.hasBeads) : projects;
    shown.sort((a, b) => (b.hasBeads - a.hasBeads) || a.label.localeCompare(b.label, "it"));
    const value = CFG.hideSessions
      ? { generatedAt: new Date().toISOString(), host: "", hideSessions: true, projects: shown }
      : { generatedAt: new Date().toISOString(), host: os.hostname(), hideSessions: false, projects: shown };
    stateCache = { at: Date.now(), value, promise: null };
    return value;
  })();
  try { return await stateCache.promise; } finally { stateCache.promise = null; }
}

function send(res, code, body, type = "text/plain; charset=utf-8") {
  // frame-ancestors/X-Frame-Options: nessun sito esterno puo' incorniciare le pagine (clickjacking sui pulsanti
  // delle approvazioni); i pannelli restano incorniciabili dalla pagina principale, stessa origine.
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "SAMEORIGIN", "Content-Security-Policy": "frame-ancestors 'self'" });
  res.end(body);
}

// Modalita' leggera (opzionale): spegne animazioni continue, sfocature e ombre del pannello, che da sole
// pesano centinaia di MB tra processo GPU e renderer. Il pannello originale non viene modificato: il CSS
// viene aggiunto solo alla risposta. La schermata di avvio del pannello si chiude su "animationend",
// quindi senza animazioni va nascosta qui.
const LITE_CSS = `<style id="mc-lite">
*,*::before,*::after{animation:none!important;transition:none!important;backdrop-filter:none!important;-webkit-backdrop-filter:none!important;filter:none!important;box-shadow:none!important;text-shadow:none!important;will-change:auto!important}
#boot-overlay,.boot-overlay{display:none!important}
</style>`;

function panelHtml(lite = false) {
  for (const p of CFG.panelPaths) {
    if (!fs.existsSync(p)) continue;
    if (!lite) return fs.readFileSync(p);
    const html = fs.readFileSync(p, "utf8");
    return html.includes("</head>") ? html.replace("</head>", `${LITE_CSS}\n</head>`) : LITE_CSS + html;
  }
  return null;
}

async function projectConfigJs(root, label, epicTitle) {
  const conf = { title: `${label}${epicTitle ? " · " + epicTitle : ""} mission control`, dataPath: "issues.jsonl", refreshInterval: CFG.panelRefreshMs };
  for (const meta of [path.join(root, "docs", "orchestration.meta.json"), path.join(root, "orchestration.meta.json")]) {
    if (fs.existsSync(meta)) { conf.metaPath = "orchestration.meta.json"; break; }
  }
  return `window.BMC_CONFIG = ${JSON.stringify(conf, null, 2)};\n`;
}

// --- Richieste di permesso (bmc-kve) ---
// L'hook PermissionRequest (permesso-hook.mjs) prima verifica che sulla porta ci sia davvero questo server
// (POST /api/permessi/ciao: HMAC della sua sfida con la chiave dell'hook), poi manda la richiesta firmata
// a POST /api/permessi/chiedi e resta in attesa (la decisione torna firmata); il pannello le legge da GET /api/permessi e risponde con
// POST /api/permessi/<id>. Nessuna decisione (tempo scaduto, hook chiuso, risposta data nel terminale,
// server spento) = il terminale chiede come sempre.
// Due chiavi, create una volta sola in %LOCALAPPDATA%\mission-control\permessi-<porta>.json (cartella
// dell'utente, fuori dal repo): hookKey per l'hook, pageKey per la pagina. La pagina riceve la sua una
// volta per browser dal menu dell'icona ("Abilita approvazioni in questo browser", #chiave=...): senza,
// vede solo quante richieste ci sono. Cosi' un programma di un altro account Windows, che puo' raggiungere
// 127.0.0.1 ma non leggere quella cartella, non puo' leggere i comandi ne' decidere.
// Le richieste NON passano da /api/state, servito anche sugli indirizzi di rete locale. Queste rotte
// rispondono solo a una connessione loopback con Host 127.0.0.1/localhost e Origin assente o uguale.
// Limite: un programma che gira con lo stesso utente di Windows puo' leggere il file delle chiavi.
const PERM = {
  enabled: CFG.permessi !== false && !CFG.hideSessions,
  // 0 (default) = nessun limite: la scheda resta finche' qualcuno risponde, dal pannello o dal terminale.
  waitMs: Number(CFG.permessiAttesaMs) > 0 ? Math.max(5000, Number(CFG.permessiAttesaMs)) : 0,
  hookKey: "", pageKey: "", ready: false,
  pending: new Map(),
};
const PERM_FILE = path.join(process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local"), "mission-control", `permessi-${CFG.port}.json`);
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const PERM_MAX_BODY = 256 * 1024;
const PERM_MAX_DETAIL = 20000;
const KEY_RE = /^[0-9a-f]{64}$/;
const RAW = Symbol("raw");
const hmac = (key, text) => crypto.createHmac("sha256", key).update(text).digest("hex");
function hexEqual(a, b) {
  const x = Buffer.from(String(a || ""), "utf8"), y = Buffer.from(String(b || ""), "utf8");
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Legge le chiavi o le crea (una volta sola, "wx": due server che partono insieme non si sovrascrivono).
// Il file non viene mai cancellato: le chiavi restano uguali tra un riavvio e l'altro.
function loadPermKeys() {
  if (!PERM.enabled || PERM.ready) return;
  const valid = (k) => k && typeof k.hookKey === "string" && typeof k.pageKey === "string"
    && KEY_RE.test(k.hookKey) && KEY_RE.test(k.pageKey) && k.hookKey !== k.pageKey;
  try {
    fs.mkdirSync(path.dirname(PERM_FILE), { recursive: true });
    let k = null;
    try { k = JSON.parse(fs.readFileSync(PERM_FILE, "utf8")); } catch {}
    if (!k && !fs.existsSync(PERM_FILE)) {
      const fresh = { port: CFG.port, hookKey: crypto.randomBytes(32).toString("hex"), pageKey: crypto.randomBytes(32).toString("hex") };
      try { fs.writeFileSync(PERM_FILE, JSON.stringify(fresh), { mode: 0o600, flag: "wx" }); k = fresh; }
      catch (err) { if (err.code !== "EEXIST") throw err; k = JSON.parse(fs.readFileSync(PERM_FILE, "utf8")); }
    }
    // Un file esistente ma non valido non si sovrascrive: va controllato (o cancellato) a mano.
    if (!valid(k)) throw new Error("chiavi non valide: controlla o cancella il file");
    PERM.hookKey = k.hookKey; PERM.pageKey = k.pageKey; PERM.ready = true;
  } catch (err) {
    console.error(`Richieste di permesso spente: ${PERM_FILE} non utilizzabile (${err.message})`);
    PERM.enabled = false;
  }
}

// 0 = ok, altrimenti il codice HTTP con cui rifiutare.
function permGuard(req) {
  if (!PERM.enabled || !PERM.ready) return 404;
  if (!LOOPBACK.has(req.socket.localAddress) || !LOOPBACK.has(req.socket.remoteAddress)) return 403;
  const hosts = [`127.0.0.1:${CFG.port}`, `localhost:${CFG.port}`];
  if (!hosts.includes(String(req.headers.host || "").toLowerCase())) return 403;
  const origin = req.headers.origin;
  if (origin !== undefined && !hosts.some((h) => origin === `http://${h}`)) return 403;
  return 0;
}

function keyOk(req, header, want) {
  const got = Buffer.from(String(req.headers[header] || ""));
  const w = Buffer.from(want);
  return got.length === w.length && crypto.timingSafeEqual(got, w);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) return reject(Object.assign(new Error("serve application/json"), { code: 415 }));
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > PERM_MAX_BODY) { req.pause(); reject(Object.assign(new Error("richiesta troppo grande"), { code: 413 })); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      try { const v = JSON.parse(text); if (v && typeof v === "object") Object.defineProperty(v, RAW, { value: text }); resolve(v); }
      catch { reject(Object.assign(new Error("JSON non valido"), { code: 400 })); }
    });
    req.on("error", reject);
  });
}

// Tutti i parametri dello strumento, per intero: si approva solo cio' che si vede. Oltre PERM_MAX_DETAIL
// caratteri la richiesta si mostra ma non si puo' approvare dalla pagina (solo Nega o terminale).
function describeInput(tool, input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return JSON.stringify(input ?? null);
  const keys = Object.keys(input);
  const first = ["command", "file_path", "url", "pattern", "path"].filter((k) => keys.includes(k));
  const parts = [];
  for (const k of [...first, ...keys.filter((k) => !first.includes(k))]) {
    const v = input[k];
    const text = typeof v === "string" ? v : JSON.stringify(v, null, 2);
    parts.push(keys.length === 1 && (k === "command" || k === "file_path" || k === "url") ? text : `${k}:${text.includes("\n") ? "\n" : " "}${text}`);
  }
  return parts.join("\n\n");
}

// Domande di AskUserQuestion: questions[{question, header, multiSelect, options[{label, description}]}].
// Nessun testo accorciato (le etichette tornano come risposte e il testo della domanda e' la chiave):
// se qualcosa non va (troppo lungo, domande uguali, chiavi strane) la domanda resta al terminale.
function parseQuestions(input) {
  const qs = input && Array.isArray(input.questions) ? input.questions : null;
  if (!qs || !qs.length || qs.length > 4) return null;
  // Limite sul contenuto originale, non su quello ricostruito.
  if (JSON.stringify(qs).length > PERM_MAX_DETAIL) return null;
  const seen = new Set();
  const out = [];
  const str = (v, max) => typeof v === "string" && v.length <= max;
  for (const q of qs) {
    if (!q || !str(q.question, 2000) || !q.question.trim() || seen.has(q.question) || q.question === "__proto__") return null;
    if (q.header !== undefined && !str(q.header, 200)) return null;
    if (!Array.isArray(q.options) || !q.options.length || q.options.length > 8) return null;
    const labels = new Set();
    const options = [];
    for (const o of q.options) {
      if (!o || !str(o.label, 500) || !o.label.trim() || labels.has(o.label)) return null;
      if (o.description !== undefined && !str(o.description, 2000)) return null;
      // Campi che la pagina non mostra (es. preview con codice): non si risponde senza vederli.
      if (Object.keys(o).some((k) => k !== "label" && k !== "description" && o[k] !== undefined && o[k] !== null && o[k] !== "")) return null;
      labels.add(o.label);
      options.push({ label: o.label, description: o.description || "" });
    }
    seen.add(q.question);
    out.push({ question: q.question, header: q.header || "", multiSelect: q.multiSelect === true, options });
  }
  // Stesso limite complessivo degli altri strumenti: oltre, la domanda resta al terminale.
  return JSON.stringify(out).length > PERM_MAX_DETAIL ? null : out;
}

async function permHello(req, res) {
  const body = await readJsonBody(req);
  if (!body || typeof body.nonce !== "string" || !/^[0-9a-f]{32,128}$/.test(body.nonce)) return send(res, 400, "sfida non valida");
  const proof = hmac(PERM.hookKey, `mc-server:${body.nonce}`);
  return send(res, 200, JSON.stringify({ proof }), "application/json; charset=utf-8");
}

async function permAsk(req, res) {
  // Registrato subito: se l'hook chiude durante le letture qui sotto, la richiesta non entra in attesa.
  let closed = false;
  res.on("close", () => { closed = true; });
  const body = await readJsonBody(req);
  // La chiave dell'hook non viaggia: l'hook firma il corpo (che contiene il suo nonce) con HMAC.
  if (!body || !hexEqual(req.headers["x-mc-auth"], hmac(PERM.hookKey, `mc-hook:${body[RAW]}`))) return send(res, 403, "firma non valida");
  if (typeof body.nonce !== "string" || !/^[0-9a-f]{32,128}$/.test(body.nonce)) return send(res, 400, "nonce non valido");
  const nobody = () => send(res, 200, JSON.stringify({ behavior: null }), "application/json; charset=utf-8");
  // scanExclude vale anche qui: un progetto escluso non compare nel pannello, nemmeno con le sue richieste.
  if (body.cwd) {
    const { root } = await resolveProject(String(body.cwd)).catch(() => ({ root: "" }));
    if (root && (CFG.scanExclude || []).some((ex) => normPath(ex) === normPath(root))) return nobody();
  }
  // Tutti i file, non solo quelli dei processi claude gia' nella cache dei PID: una sessione appena aperta puo'
  // non esserci ancora, e senza di lei l'associazione sembrerebbe univoca con un'altra sessione con lo stesso id.
  // Si scartano solo i file di processi sicuramente spariti (ESRCH).
  const sessions = await readSessions(false).catch(() => []);
  if (closed || res.destroyed) return;
  // Solo un'associazione univoca: con due sessioni vive con lo stesso id non si sceglie a caso.
  const matches = typeof body.session_id === "string" && body.session_id
    ? sessions.filter((s) => s.sessionId === body.session_id && (!validPid(s.pid) || pidAlive(s.pid))) : [];
  const sess = matches.length === 1 && validPid(matches[0].pid) ? matches[0] : null;
  const id = crypto.randomBytes(12).toString("base64url");
  const tool = typeof body.tool_name === "string" ? body.tool_name : "?";
  const desc = body.tool_input && typeof body.tool_input.description === "string" ? body.tool_input.description : "";
  const item = {
    id, at: Date.now(), until: PERM.waitMs ? Date.now() + PERM.waitMs : 0,
    session: sess ? sess.name : "", profile: sess ? sess.profile : "",
    project: body.cwd ? path.basename(String(body.cwd)) : "", cwd: String(body.cwd || ""),
    tool, description: desc.length > 300 ? `${desc.slice(0, 300)}…` : desc,
    detail: "", approvable: true, mode: String(body.permission_mode || ""),
  };
  let questions = null;
  if (tool === "AskUserQuestion") {
    questions = parseQuestions(body.tool_input);
    if (!questions) return nobody();
    item.kind = "domanda"; item.questions = questions; item.description = "";
  } else {
    item.detail = describeInput(tool, body.tool_input);
    if (item.detail.length > PERM_MAX_DETAIL) {
      item.detail = `${item.detail.slice(0, PERM_MAX_DETAIL)}\n\n… (${item.detail.length - PERM_MAX_DETAIL} caratteri non mostrati: si puo' approvare solo dal terminale)`;
      item.approvable = false;
    }
  }
  let done = false;
  // Unico punto di chiusura. Con una decisione la risposta porta la firma del server (nonce dell'hook +
  // decisione), cosi' l'hook accetta solo una decisione di questo server per questa richiesta.
  const end = (behavior, answers) => {
    if (done) return false;
    done = true;
    clearTimeout(timer);
    PERM.pending.delete(id);
    if (closed || res.destroyed) return false;
    if (!behavior) { nobody(); return true; }
    const decision = answers ? { behavior, answers } : { behavior };
    const mac = hmac(PERM.hookKey, `mc-decisione:${body.nonce}:${JSON.stringify(decision)}`);
    send(res, 200, JSON.stringify({ ...decision, mac }), "application/json; charset=utf-8");
    return true;
  };
  const timer = PERM.waitMs ? setTimeout(() => end(null), PERM.waitMs) : null;
  res.on("close", () => end(null));
  // Per togliere la scheda quando si risponde nel terminale serve la sessione viva (pid + profilo) di adesso.
  const watch = sess && validPid(sess.pid) ? newWatch(sess) : null;
  // Una richiesta nuova della stessa sessione sostituisce la scheda precedente (decisione di Marco, 18/12): di
  // solito la precedente ha gia' avuto risposta nel terminale e la sessione e' passata alla successiva. Se non
  // l'aveva avuta (raro: subagenti in parallelo), il suo hook esce senza decidere e si risponde nel terminale.
  const sid = typeof body.session_id === "string" ? body.session_id : "";
  if (sid) for (const old of [...PERM.pending.values()]) if (old.sid === sid) old.end(null);
  // Associazione piu' tardi solo se adesso non c'e' nessun file con questo id (vedi watchPending).
  const late = !watch && typeof body.session_id === "string" && body.session_id && !matches.length;
  PERM.pending.set(id, { item, end, questions, watch, sid, late });
  if (watch || late) watchPending();
}

// Risposta data nel terminale: Claude Code non chiude l'hook, quindi la scheda resterebbe fino al tempo
// massimo. Se il file della stessa sessione (stesso sessionId, pid e profilo) e' stato visto "waiting" e poi,
// per due letture di fila, non lo e' piu', la richiesta ha avuto risposta altrove: la scheda si toglie e
// l'hook esce senza decidere. Anche il processo della sessione sparito (sessione chiusa) toglie la scheda.
// Nei casi dubbi (file sparito con il processo vivo, file illeggibile, piu' richieste o piu' file della stessa
// sessione, "waiting" mai visto) non si tocca niente: decide il tempo massimo (permessiAttesaMs; 0 = nessuno,
// resta solo il limite di sicurezza dell'hook).
// Solo ESRCH (nessun processo con quel numero) conta come sessione chiusa; ogni altro esito = viva.
// Limite: un PID riusato da un altro processo tiene aperta la scheda (resta il limite di sicurezza dell'hook).
const validPid = (pid) => (typeof pid === "number" || (typeof pid === "string" && /^\d{1,10}$/.test(pid))) && Number.isInteger(Number(pid)) && Number(pid) > 0 && Number(pid) <= 0x7fffffff;
function pidAlive(pid) {
  try { process.kill(Number(pid), 0); return true; } catch (err) { return err.code !== "ESRCH"; }
}
// Se il file dice gia' "waiting" quando si associa, conta come visto: una risposta nel terminale prima del
// giro successivo del controllo toglie comunque la scheda.
const newWatch = (sess) => ({ sessionId: sess.sessionId, pid: Number(sess.pid), profile: sess.profile, seenWaiting: sess.status === "waiting", notWaiting: 0, gone: 0 });

function watchPending() {
  if (PERM.watcher) return;
  PERM.watcher = setInterval(async () => {
    const watched = [...PERM.pending.values()].filter((p) => p.watch || p.late);
    if (!watched.length) { clearInterval(PERM.watcher); PERM.watcher = null; return; }
    if (PERM.watching) return;
    PERM.watching = true;
    try {
      // Prima i processi delle sessioni associate: non dipende dalla lettura dei file delle sessioni.
      for (const p of [...PERM.pending.values()]) {
        const w = p.watch;
        if (!w) continue;
        if (!pidAlive(w.pid)) { w.dead = true; if (++w.gone >= 2) p.end(null); } else { w.dead = false; w.gone = 0; }
      }
      // Come in permAsk: i file di processi sicuramente spariti (sessione terminata che ha lasciato il file) non
      // contano, ne' per l'univocita' ne' per l'associazione tardiva.
      const sessions = (await readSessions(false)).filter((x) => !validPid(x.pid) || pidAlive(x.pid));
      // Contate dopo la lettura e su tutte le richieste in attesa (anche quelle senza controllo).
      const perSession = new Map();
      for (const p of PERM.pending.values()) if (p.sid) perSession.set(p.sid, (perSession.get(p.sid) || 0) + 1);
      for (const p of [...PERM.pending.values()]) {
        const w = p.watch;
        if (!w) {
          if (!p.late) continue;
          // File della sessione comparso dopo la richiesta (all'arrivo non ce n'era nessuno con questo id):
          // associazione solo se e' l'unico, dice "waiting" e il processo e' vivo. Se all'arrivo c'era gia' un
          // file con lo stesso id non si associa mai: non si saprebbe quale sessione ha fatto la richiesta.
          const cand = sessions.filter((x) => x.sessionId === p.sid);
          if (cand.length === 1 && cand[0].status === "waiting" && validPid(cand[0].pid) && pidAlive(cand[0].pid)) {
            p.watch = newWatch(cand[0]); p.late = false;
            p.item.session = p.item.session || cand[0].name || ""; p.item.profile = p.item.profile || cand[0].profile || "";
          }
          continue;
        }
        // Processo sparito: gia' contato sopra (vale anche con file sparito o doppio e con piu' richieste).
        if (w.dead) continue;
        if (perSession.get(w.sessionId) > 1) { w.notWaiting = 0; continue; }
        // Univocita' anche qui: piu' file con lo stesso id (anche comparsi dopo) = nessuna chiusura dal terminale.
        const same = sessions.filter((x) => x.sessionId === w.sessionId);
        const s = same.length === 1 && validPid(same[0].pid) && Number(same[0].pid) === w.pid && same[0].profile === w.profile ? same[0] : null;
        if (!s) { w.notWaiting = 0; continue; }
        if (s.status === "waiting") { w.seenWaiting = true; w.notWaiting = 0; }
        else if (["busy", "idle", "shell"].includes(s.status)) { if (w.seenWaiting && ++w.notWaiting >= 2) p.end(null); }
        else w.notWaiting = 0;
      }
    } catch (err) {
      console.error(`permessi: stato sessioni non leggibile (${err.message})`);
    } finally { PERM.watching = false; }
  }, CFG.permessiControlloMs || 1000);
  PERM.watcher.unref();
}

async function permDecide(req, res, id) {
  if (!keyOk(req, "x-mc-pagina", PERM.pageKey)) return send(res, 403, "browser non abilitato");
  if (!req.headers.origin) return send(res, 403, "manca Origin");
  const body = await readJsonBody(req);
  // "terminale" = nessuna decisione: la richiesta torna al terminale della sessione.
  if (!body || !["allow", "deny", "terminale"].includes(body.behavior)) return send(res, 400, "behavior deve essere allow, deny o terminale");
  const p = PERM.pending.get(id);
  if (!p) return send(res, 410, "richiesta non piu' in attesa");
  let answers;
  if (p.questions) {
    if (body.behavior === "deny") return send(res, 400, "a una domanda si risponde o la si lascia al terminale");
    if (body.behavior === "allow") {
      const a = body.answers;
      if (!a || typeof a !== "object" || Array.isArray(a)) return send(res, 400, "mancano le risposte");
      answers = Object.create(null);
      for (const q of p.questions) {
        const v = Object.hasOwn(a, q.question) ? a[q.question] : undefined;
        if (typeof v !== "string" || !v.trim() || v.length > 4000) return send(res, 400, "ogni domanda vuole una risposta");
        answers[q.question] = v;
      }
    }
  } else if (body.behavior === "allow" && !p.item.approvable) {
    return send(res, 400, "richiesta troppo lunga: si approva solo dal terminale");
  }
  if (p.item.until && Date.now() >= p.item.until) { p.end(null); return send(res, 410, "richiesta scaduta"); }
  if (!p.end(body.behavior === "terminale" ? null : body.behavior, answers)) return send(res, 410, "richiesta non piu' in attesa");
  return send(res, 200, JSON.stringify({ ok: true }), "application/json; charset=utf-8");
}

async function permRoutes(req, res, p) {
  const bad = permGuard(req);
  if (bad) return send(res, bad, bad === 404 ? "non trovato" : "vietato");
  if (p === "/api/permessi" && req.method === "GET") {
    if (!keyOk(req, "x-mc-pagina", PERM.pageKey)) return send(res, 401, JSON.stringify({ paired: false, count: PERM.pending.size }), "application/json; charset=utf-8");
    const items = [...PERM.pending.values()].map((x) => x.item).sort((a, b) => a.at - b.at);
    return send(res, 200, JSON.stringify({ paired: true, now: Date.now(), items }), "application/json; charset=utf-8");
  }
  if (p === "/api/permessi/ciao" && req.method === "POST") return permHello(req, res);
  if (p === "/api/permessi/chiedi" && req.method === "POST") return permAsk(req, res);
  const m = p.match(/^\/api\/permessi\/([A-Za-z0-9_-]{8,32})$/);
  if (m && req.method === "POST") return permDecide(req, res, m[1]);
  return send(res, 405, "metodo non permesso");
}

const handler = async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const p = decodeURIComponent(url.pathname);
    if (p === "/api/permessi" || p.startsWith("/api/permessi/")) return await permRoutes(req, res, p);
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "metodo non permesso");
    if (p === "/" || p === "/index.html") return send(res, 200, await fsp.readFile(path.join(HERE, "public", "index.html")), "text/html; charset=utf-8");
    // Vecchio indirizzo del pannello a schede (python http.server): porta alla pagina nuova.
    if (p === "/docs/orchestration.html") { res.writeHead(302, { Location: "/", "Cache-Control": "no-store" }); return res.end(); }
    if (p === "/api/state") return send(res, 200, JSON.stringify(await getState()), "application/json; charset=utf-8");
    const m = p.match(/^\/p\/([a-z0-9-]+)\/(.*)$/);
    if (m) {
      await getState();
      const root = rootBySlug.get(m[1]);
      if (!root) return send(res, 404, "progetto sconosciuto");
      const label = (CFG.labels || {})[m[1]] || path.basename(root);
      let rest = m[2];
      let epicId = null;
      const em = rest.match(/^e\/([A-Za-z0-9._-]+)\/(.*)$/);
      if (em) { epicId = em[1]; rest = em[2]; }
      const file = rest || "orchestration.html";
      switch (file) {
        case "orchestration.html": {
          // Grafica completa di default; ?lite=1 (interruttore nella pagina) o "lite": true in config la alleggeriscono.
          const lite = url.searchParams.get("lite") === "1" || (CFG.lite === true && url.searchParams.get("full") !== "1");
          const html = panelHtml(lite); return html ? send(res, 200, html, "text/html; charset=utf-8") : send(res, 500, "pannello bd-mission-control non trovato: esegui update-panel.ps1"); }
        case "orchestration.config.js": {
          let epicTitle = "";
          if (epicId) {
            if (!fs.existsSync(path.join(root, ".beads"))) return send(res, 404, "nessun tracker bd");
            const ep = ((await projectIssues(root)).epics || []).find((e) => e.id === epicId);
            if (!ep) return send(res, 404, "epic sconosciuto");
            epicTitle = ep.title || epicId;
          }
          return send(res, 200, await projectConfigJs(root, label, epicTitle), "text/javascript; charset=utf-8");
        }
        case "orchestration-data.js": return send(res, 200, "/* live mode via mission-control */\n", "text/javascript; charset=utf-8");
        case "issues.jsonl": {
          if (!fs.existsSync(path.join(root, ".beads"))) return send(res, 404, "nessun tracker bd");
          const data = await projectIssues(root);
          if (epicId) {
            if (!(data.epics || []).some((e) => e.id === epicId)) return send(res, 404, "epic sconosciuto");
            return send(res, 200, filterEpic(data, epicId), "application/x-ndjson; charset=utf-8");
          }
          return send(res, 200, data.text, "application/x-ndjson; charset=utf-8");
        }
        case "orchestration.meta.json": {
          for (const meta of [path.join(root, "docs", "orchestration.meta.json"), path.join(root, "orchestration.meta.json")]) {
            if (fs.existsSync(meta)) return send(res, 200, await fsp.readFile(meta), "application/json; charset=utf-8");
          }
          return send(res, 404, "{}");
        }
        default: return send(res, 404, "non trovato");
      }
    }
    return send(res, 404, "non trovato");
  } catch (err) {
    if (typeof err.code === "number") return res.headersSent ? res.end() : send(res, err.code, err.message);
    console.error(err);
    return res.headersSent ? res.end() : send(res, 500, `errore: ${err.message}`);
  }
};

// host puo essere un indirizzo o un elenco (es. ["127.0.0.1", "192.168.0.2"]): un listener per indirizzo.
for (const host of [].concat(CFG.host)) {
  const server = http.createServer(handler);
  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") { console.error(`Porta ${CFG.port} già in uso su ${host}`); process.exit(2); }
    if (err.code === "EADDRNOTAVAIL") { console.error(`Indirizzo ${host} non disponibile su questo PC: salto`); return; }
    throw err;
  });
  server.listen(CFG.port, host, () => {
    // Le approvazioni partono solo se questo processo ascolta davvero su 127.0.0.1, l'indirizzo usato dall'hook.
    if (server.address()?.address === "127.0.0.1") loadPermKeys();
    console.log(`Mission Control → http://${host}:${CFG.port}/`);
  });
}
