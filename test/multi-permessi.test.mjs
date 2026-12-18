// Richieste di permesso dal pannello multi (bmc-kve): server.mjs + permesso-hook.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = join(repoRoot, 'multi', 'permesso-hook.mjs');
const TIMEOUT_MS = 15000;
// porta -> chiave della pagina, letta dal file creato dal server.
const PAGE_KEYS = new Map();

function freePort() {
  return new Promise((ok, ko) => {
    const s = createServer();
    s.once('error', ko);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); });
  });
}

// Avvia una copia di multi/server.mjs con LOCALAPPDATA in una cartella temporanea.
async function startServer(t, config = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'bmc-perm-'));
  let child = null;
  let closed = null;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const app = join(dir, 'app');
  const local = join(dir, 'local');
  await mkdir(join(app, 'public'), { recursive: true });
  await mkdir(join(dir, 'sessions'));
  await mkdir(local);
  await copyFile(join(repoRoot, 'multi', 'server.mjs'), join(app, 'server.mjs'));
  await copyFile(join(repoRoot, 'multi', 'public', 'index.html'), join(app, 'public', 'index.html'));
  const port = await freePort();
  await writeFile(join(app, 'mission-control.config.json'), JSON.stringify({
    port, host: '127.0.0.1', sessionRoots: [join(dir, 'sessions')], scanRoots: [], bd: join(dir, 'no-such-bd'),
    // Nei test i pid delle sessioni finte non sono processi claude.exe vivi.
    checkSessionPids: false, ...config,
  }), 'utf8');
  const env = { ...process.env, LOCALAPPDATA: local };
  child = spawn(process.execPath, [join(app, 'server.mjs')], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env });
  closed = new Promise((ok) => child.once('close', ok));
  await new Promise((ok, ko) => {
    const timer = setTimeout(() => ko(new Error('server did not start')), TIMEOUT_MS);
    child.stdout.on('data', (d) => { if (String(d).includes(String(port))) { clearTimeout(timer); ok(); } });
    child.once('exit', (code) => { clearTimeout(timer); ko(new Error(`server exited with ${code}`)); });
  });
  const keyFile = join(local, 'mission-control', `permessi-${port}.json`);
  try { PAGE_KEYS.set(port, JSON.parse(await readFile(keyFile, 'utf8')).pageKey); } catch {}
  return { port, env, keyFile, local, sessions: join(dir, 'sessions') };
}

// Richiesta HTTP grezza (serve per scegliere Host e Origin).
function raw(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((ok, ko) => {
    const auto = method === 'GET' && path === '/api/permessi' && PAGE_KEYS.has(port) ? { 'X-MC-Pagina': PAGE_KEYS.get(port) } : {};
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: { Host: `127.0.0.1:${port}`, ...auto, ...headers } }, (res) => {
      let out = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { out += c; });
      res.on('end', () => ok({ status: res.statusCode, body: out }));
    });
    req.on('error', ko);
    req.end(body);
  });
}

function runHook(port, env, input) {
  return new Promise((ok) => {
    const c = spawn(process.execPath, [HOOK, String(port)], { env, windowsHide: true });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.on('close', (code) => ok({ code, out }));
    c.stdin.end(JSON.stringify(input));
  });
}

// Richiesta firmata come la manda l'hook (per i test che parlano direttamente al server).
function signedAsk(port, hookKey, input) {
  const body = JSON.stringify({ nonce: crypto.randomBytes(24).toString('hex'), ...input });
  const auth = crypto.createHmac('sha256', hookKey).update(`mc-hook:${body}`).digest('hex');
  const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/permessi/chiedi', headers: { 'Content-Type': 'application/json', 'X-MC-Auth': auth } });
  req.on('error', () => {});
  return { req, body };
}

const askInput = (tool = 'Bash', tool_input = { command: 'mkdir prova', description: 'Crea la cartella' }) => ({
  session_id: 'sess-1', cwd: join(tmpdir(), 'ProgettoProva'), permission_mode: 'default',
  hook_event_name: 'PermissionRequest', tool_name: tool, tool_input,
});

async function waitItems(port, n = 1) {
  const until = Date.now() + TIMEOUT_MS;
  while (Date.now() < until) {
    const r = await raw(port, { path: '/api/permessi' });
    const d = JSON.parse(r.body);
    if (d.items.length >= n) return { ...d, token: PAGE_KEYS.get(port) };
    await new Promise((s) => setTimeout(s, 100));
  }
  throw new Error('nessuna richiesta in attesa');
}

const decide = (port, id, token, behavior, extra = {}) => raw(port, {
  method: 'POST', path: `/api/permessi/${id}`, body: JSON.stringify({ behavior }),
  headers: { 'Content-Type': 'application/json', 'X-MC-Pagina': token, Origin: `http://127.0.0.1:${port}`, ...extra },
});

test('permessi: Approva dal pannello arriva all\'hook come allow', async (t) => {
  const { port, env } = await startServer(t);
  const hook = runHook(port, env, askInput());
  const d = await waitItems(port);
  assert.equal(d.items[0].tool, 'Bash');
  assert.equal(d.items[0].detail, 'command: mkdir prova\n\ndescription: Crea la cartella');
  assert.equal(d.items[0].project, 'ProgettoProva');
  const r = await decide(port, d.items[0].id, d.token, 'allow');
  assert.equal(r.status, 200);
  const h = await hook;
  assert.equal(h.code, 0);
  assert.deepEqual(JSON.parse(h.out), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
  assert.equal(JSON.parse((await raw(port, { path: '/api/permessi' })).body).items.length, 0);
});

test('permessi: Nega arriva come deny con messaggio', async (t) => {
  const { port, env } = await startServer(t);
  const hook = runHook(port, env, askInput());
  const d = await waitItems(port);
  assert.equal((await decide(port, d.items[0].id, d.token, 'deny')).status, 200);
  const out = JSON.parse((await hook).out);
  assert.equal(out.hookSpecificOutput.decision.behavior, 'deny');
  assert.match(out.hookSpecificOutput.decision.message, /pannello/);
});

test('permessi: tempo scaduto = nessuna decisione e la richiesta sparisce', async (t) => {
  const { port, env } = await startServer(t, { permessiAttesaMs: 5000 });
  const start = Date.now();
  const hook = runHook(port, env, askInput());
  const d = await waitItems(port);
  const h = await hook;
  assert.equal(h.code, 0);
  assert.equal(h.out, '');
  assert.ok(Date.now() - start >= 4500);
  assert.equal((await decide(port, d.items[0].id, d.token, 'allow')).status, 410);
});

test('permessi: server spento o chiave mancante = nessuna decisione', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bmc-perm-off-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const port = await freePort();
  const h1 = await runHook(port, { ...process.env, LOCALAPPDATA: dir }, askInput());
  assert.deepEqual(h1, { code: 0, out: '' });
  await mkdir(join(dir, 'mission-control'));
  await writeFile(join(dir, 'mission-control', `permessi-${port}.json`), JSON.stringify({ port, token: 'vecchia' }));
  const h2 = await runHook(port, { ...process.env, LOCALAPPDATA: dir }, askInput());
  assert.deepEqual(h2, { code: 0, out: '' });
});

test('permessi: chiave sbagliata sull\'hook = nessuna decisione', async (t) => {
  const { port, env, keyFile } = await startServer(t);
  const key = JSON.parse(await readFile(keyFile, 'utf8'));
  await writeFile(keyFile, JSON.stringify({ ...key, hookKey: 'a'.repeat(64) }));
  const h = await runHook(port, env, askInput());
  assert.deepEqual(h, { code: 0, out: '' });
  const r = await raw(port, { method: 'POST', path: '/api/permessi/chiedi', body: '{}', headers: { 'Content-Type': 'application/json', 'X-MC-Token': 'sbagliata' } });
  assert.equal(r.status, 403);
});

test('permessi: ExitPlanMode e AskUserQuestion malformata restano al terminale', { timeout: 15000 }, async (t) => {
  const { port, env } = await startServer(t);
  assert.deepEqual(await runHook(port, env, askInput('ExitPlanMode', {})), { code: 0, out: '' });
  assert.deepEqual(await runHook(port, env, askInput('AskUserQuestion', { questions: [] })), { code: 0, out: '' });
  assert.deepEqual(await runHook(port, env, askInput('AskUserQuestion', {})), { code: 0, out: '' });
  assert.equal(JSON.parse((await raw(port, { path: '/api/permessi' })).body).items.length, 0);
});

const domanda = {
  questions: [
    { question: 'Che colore?', header: 'Colore', multiSelect: false, options: [{ label: 'Rosso', description: 'caldo' }, { label: 'Verde', description: 'freddo' }] },
    { question: 'Quali giorni?', header: 'Giorni', multiSelect: true, options: [{ label: 'Lun', description: '' }, { label: 'Mar', description: '' }] },
  ],
};

test('permessi: AskUserQuestion risposta dal pannello diventa updatedInput.answers', async (t) => {
  const { port, env } = await startServer(t);
  const hook = runHook(port, env, askInput('AskUserQuestion', domanda));
  const d = await waitItems(port);
  const it = d.items[0];
  assert.equal(it.kind, 'domanda');
  assert.equal(it.questions.length, 2);
  assert.equal(it.questions[1].multiSelect, true);
  assert.equal((await decide(port, it.id, d.token, 'deny')).status, 400, 'una domanda non si nega');
  const solo1 = await raw(port, { method: 'POST', path: `/api/permessi/${it.id}`, body: JSON.stringify({ behavior: 'allow', answers: { 'Che colore?': 'Verde' } }), headers: { 'Content-Type': 'application/json', 'X-MC-Pagina': d.token, Origin: `http://127.0.0.1:${port}` } });
  assert.equal(solo1.status, 400, 'servono tutte le risposte');
  const answers = { 'Che colore?': 'Verde', 'Quali giorni?': 'Lun, Mar' };
  const ok = await raw(port, { method: 'POST', path: `/api/permessi/${it.id}`, body: JSON.stringify({ behavior: 'allow', answers: { ...answers, 'Intrusa?': 'x' } }), headers: { 'Content-Type': 'application/json', 'X-MC-Pagina': d.token, Origin: `http://127.0.0.1:${port}` } });
  assert.equal(ok.status, 200);
  const out = JSON.parse((await hook).out);
  assert.deepEqual(out.hookSpecificOutput.decision, { behavior: 'allow', updatedInput: { ...domanda, answers } });
});

test('permessi: "Rispondi nel terminale" = nessuna decisione', async (t) => {
  const { port, env } = await startServer(t);
  for (const [tool, input] of [['Bash', { command: 'mkdir x' }], ['AskUserQuestion', domanda]]) {
    const hook = runHook(port, env, askInput(tool, input));
    const d = await waitItems(port);
    assert.equal((await decide(port, d.items[0].id, d.token, 'terminale')).status, 200);
    assert.deepEqual(await hook, { code: 0, out: '' });
  }
});

test('permessi: Host, Origin e chiave vengono controllati; /api/state non mostra le richieste', async (t) => {
  const { port, env } = await startServer(t);
  assert.equal((await raw(port, { path: '/api/permessi', headers: { Host: `evil.example:${port}` } })).status, 403);
  assert.equal((await raw(port, { path: '/api/permessi', headers: { Origin: 'http://evil.example' } })).status, 403);
  assert.equal((await raw(port, { path: '/api/permessi', headers: { Host: `localhost:${port}` } })).status, 200);
  const hook = runHook(port, env, askInput('Bash', { command: 'echo SEGRETO-123' }));
  const d = await waitItems(port);
  const id = d.items[0].id;
  const state = await raw(port, { path: '/api/state' });
  assert.ok(!state.body.includes('SEGRETO-123'));
  assert.equal((await decide(port, id, 'sbagliata', 'allow')).status, 403);
  assert.equal((await decide(port, id, d.token, 'allow', { Origin: 'http://evil.example' })).status, 403);
  const noOrigin = await raw(port, { method: 'POST', path: `/api/permessi/${id}`, body: '{"behavior":"allow"}', headers: { 'Content-Type': 'application/json', 'X-MC-Pagina': d.token } });
  assert.equal(noOrigin.status, 403);
  const textPlain = await decide(port, id, d.token, 'allow', { 'Content-Type': 'text/plain' });
  assert.equal(textPlain.status, 415);
  assert.equal((await decide(port, id, d.token, 'sempre')).status, 400);
  assert.equal(JSON.parse((await raw(port, { path: '/api/permessi' })).body).items.length, 1, 'la richiesta deve essere ancora in attesa');
  assert.equal((await decide(port, id, d.token, 'deny')).status, 200);
  assert.equal(JSON.parse((await hook).out).hookSpecificOutput.decision.behavior, 'deny');
});

test('permessi: se l\'hook chiude prima, la richiesta sparisce e non si puo\' piu\' approvare', async (t) => {
  const { port, keyFile } = await startServer(t);
  const { hookKey } = JSON.parse(await readFile(keyFile, 'utf8'));
  const { req, body } = signedAsk(port, hookKey, askInput());
  req.end(body);
  const d = await waitItems(port);
  req.destroy();
  const until = Date.now() + TIMEOUT_MS;
  while (JSON.parse((await raw(port, { path: '/api/permessi' })).body).items.length && Date.now() < until) await new Promise((s) => setTimeout(s, 50));
  assert.equal((await decide(port, d.items[0].id, d.token, 'allow')).status, 410);
});

test('permessi: con hideSessions le rotte non esistono e il file della chiave non viene scritto', async (t) => {
  const { port, keyFile } = await startServer(t, { hideSessions: true });
  assert.equal((await raw(port, { path: '/api/permessi' })).status, 404);
  await assert.rejects(readFile(keyFile));
});

test('permessi: risposta data nel terminale (la sessione esce da "waiting") toglie la scheda', { timeout: 20000 }, async (t) => {
  const { port, env, sessions } = await startServer(t);
  const file = join(sessions, '4242.json');
  const sess = (status) => writeFile(file, JSON.stringify({ pid: process.pid, sessionId: 'sess-1', cwd: tmpdir(), name: 'Prova', status }));
  await sess('busy');
  const hook = runHook(port, env, askInput());
  await waitItems(port);
  await new Promise((s) => setTimeout(s, 1500));
  assert.equal(JSON.parse((await raw(port, { path: '/api/permessi' })).body).items.length, 1, 'busy prima del dialogo: la scheda resta');
  await sess('waiting');
  await new Promise((s) => setTimeout(s, 1500));
  assert.equal(JSON.parse((await raw(port, { path: '/api/permessi' })).body).items.length, 1, 'waiting: la scheda resta');
  await sess('busy');
  assert.deepEqual(await hook, { code: 0, out: '' });
  assert.equal(JSON.parse((await raw(port, { path: '/api/permessi' })).body).items.length, 0);
});

test('permessi: senza la chiave della pagina si vede solo quante richieste ci sono', async (t) => {
  const { port, env, keyFile } = await startServer(t);
  const hook = runHook(port, env, askInput('Bash', { command: 'echo SEGRETO-456' }));
  const d = await waitItems(port);
  const anon = await raw(port, { path: '/api/permessi', headers: { 'X-MC-Pagina': '' } });
  assert.equal(anon.status, 401);
  assert.deepEqual(JSON.parse(anon.body), { paired: false, count: 1 });
  const { hookKey } = JSON.parse(await readFile(keyFile, 'utf8'));
  assert.equal((await decide(port, d.items[0].id, hookKey, 'allow')).status, 403, 'la chiave dell\'hook non vale per decidere');
  assert.equal((await decide(port, d.items[0].id, d.token, 'deny')).status, 200);
  assert.equal(JSON.parse((await hook).out).hookSpecificOutput.decision.behavior, 'deny');
});

test('permessi: le pagine non si possono incorniciare da altri siti', async (t) => {
  const { port } = await startServer(t);
  for (const path of ['/', '/api/state']) {
    const r = await new Promise((ok, ko) => http.get({ host: '127.0.0.1', port, path }, (res) => { res.resume(); ok(res); }).on('error', ko));
    assert.equal(r.statusCode, 200, path);
    assert.equal(r.headers['x-frame-options'], 'SAMEORIGIN');
    assert.equal(r.headers['content-security-policy'], "frame-ancestors 'self'");
  }
});

test('permessi: un altro server sulla porta non riceve chiave ne\' comando e non puo\' approvare', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bmc-perm-rogue-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seen = [];
  const rogue = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      seen.push({ path: req.url, token: req.headers['x-mc-token'] || '', body: b });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(req.url.endsWith('/ciao') ? JSON.stringify({ proof: 'b'.repeat(64) }) : JSON.stringify({ behavior: 'allow' }));
    });
  });
  await new Promise((ok) => rogue.listen(0, '127.0.0.1', ok));
  t.after(() => new Promise((ok) => rogue.close(ok)));
  const port = rogue.address().port;
  await mkdir(join(dir, 'mission-control'));
  await writeFile(join(dir, 'mission-control', `permessi-${port}.json`), JSON.stringify({ hookKey: 'c'.repeat(64), pageKey: 'd'.repeat(64) }));
  const h = await runHook(port, { ...process.env, LOCALAPPDATA: dir }, askInput('Bash', { command: 'echo SEGRETO-789' }));
  assert.deepEqual(h, { code: 0, out: '' });
  assert.deepEqual(seen.map((x) => x.path), ['/api/permessi/ciao']);
  assert.ok(!JSON.stringify(seen).includes('SEGRETO-789') && !JSON.stringify(seen).includes('c'.repeat(64)));
});

test('permessi: si approva solo cio\' che si vede (tutti i parametri, niente approva se troppo lungo)', async (t) => {
  const { port, env } = await startServer(t);
  const h1 = runHook(port, env, askInput('Edit', { file_path: 'a.txt', old_string: 'x', new_string: 'y', replace_all: true }));
  const d1 = await waitItems(port);
  assert.match(d1.items[0].detail, /replace_all: true/);
  assert.match(d1.items[0].detail, /old_string: x/);
  assert.equal(d1.items[0].approvable, true);
  await decide(port, d1.items[0].id, d1.token, 'deny');
  await h1;
  const h2 = runHook(port, env, askInput('Bash', { command: 'echo ' + 'z'.repeat(30000) }));
  const d2 = await waitItems(port);
  assert.equal(d2.items[0].approvable, false);
  assert.equal((await decide(port, d2.items[0].id, d2.token, 'allow')).status, 400);
  assert.equal((await decide(port, d2.items[0].id, d2.token, 'deny')).status, 200);
  assert.equal(JSON.parse((await h2).out).hookSpecificOutput.decision.behavior, 'deny');
});

test('permessi: domande uguali, __proto__ o etichette troppo lunghe restano al terminale', { timeout: 15000 }, async (t) => {
  const { port, env } = await startServer(t);
  const o = [{ label: 'A', description: '' }];
  const bad = [
    { questions: [{ question: 'Q?', options: o }, { question: 'Q?', options: o }] },
    { questions: [{ question: '__proto__', options: o }] },
    { questions: [{ question: 'Q?', options: [{ label: 'x'.repeat(600) }] }] },
    { questions: [{ question: 'Q?', options: [{ label: 'A' }, { label: 'A' }] }] },
  ];
  for (const input of bad) assert.deepEqual(await runHook(port, env, askInput('AskUserQuestion', input)), { code: 0, out: '' });
  assert.equal(JSON.parse((await raw(port, { path: '/api/permessi' })).body).items.length, 0);
});

test('permessi: hook che chiude subito non lascia una scheda fantasma', async (t) => {
  const { port, keyFile } = await startServer(t);
  const { hookKey } = JSON.parse(await readFile(keyFile, 'utf8'));
  const { req, body } = signedAsk(port, hookKey, askInput());
  req.end(body, () => setImmediate(() => req.destroy()));
  await new Promise((s) => setTimeout(s, 800));
  assert.equal(JSON.parse((await raw(port, { path: '/api/permessi' })).body).items.length, 0);
});

test('permessi: le due chiavi sono valide e diverse', async (t) => {
  const a = await startServer(t);
  const k1 = JSON.parse(await readFile(a.keyFile, 'utf8'));
  assert.match(k1.hookKey, /^[0-9a-f]{64}$/);
  assert.match(k1.pageKey, /^[0-9a-f]{64}$/);
  assert.notEqual(k1.hookKey, k1.pageKey);
});

test('permessi: la decisione deve essere firmata dal server per quella richiesta', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bmc-perm-mac-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hookKey = 'e'.repeat(64);
  const seen = [];
  const fake = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      seen.push(JSON.stringify(req.headers));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.endsWith('/ciao')) {
        const { nonce } = JSON.parse(b);
        res.end(JSON.stringify({ proof: crypto.createHmac('sha256', hookKey).update(`mc-server:${nonce}`).digest('hex') }));
      } else res.end(JSON.stringify({ behavior: 'allow', mac: 'f'.repeat(64) }));
    });
  });
  await new Promise((ok) => fake.listen(0, '127.0.0.1', ok));
  t.after(() => new Promise((ok) => fake.close(ok)));
  const port = fake.address().port;
  await mkdir(join(dir, 'mission-control'));
  await writeFile(join(dir, 'mission-control', `permessi-${port}.json`), JSON.stringify({ hookKey, pageKey: 'd'.repeat(64) }));
  assert.deepEqual(await runHook(port, { ...process.env, LOCALAPPDATA: dir }, askInput()), { code: 0, out: '' });
  assert.equal(seen.length, 2);
  assert.ok(!seen.join('').includes(hookKey), 'la chiave dell\'hook non viaggia');
});

test('permessi: richieste di un progetto escluso non arrivano al pannello', { timeout: 15000 }, async (t) => {
  // Un progetto vero (con .beads): una cartella inesistente verrebbe risolta sul primo tracker sopra di lei.
  const proj = await mkdtemp(join(tmpdir(), 'bmc-perm-escluso-'));
  t.after(() => rm(proj, { recursive: true, force: true }));
  await mkdir(join(proj, '.beads'));
  await mkdir(join(proj, 'sotto'));
  const { port, env } = await startServer(t, { scanExclude: [proj] });
  assert.deepEqual(await runHook(port, env, { ...askInput(), cwd: join(proj, 'sotto') }), { code: 0, out: '' });
  assert.equal(JSON.parse((await raw(port, { path: '/api/permessi' })).body).items.length, 0);
});

test('permessi: richiesta nuova della stessa sessione sostituisce la scheda; file sparito lascia la scheda', { timeout: 25000 }, async (t) => {
  const { port, env, sessions } = await startServer(t);
  const file = join(sessions, '4243.json');
  const sess = (status) => writeFile(file, JSON.stringify({ pid: process.pid, sessionId: 'sess-1', cwd: tmpdir(), name: 'Prova', status }));
  await sess('waiting');
  const h1 = runHook(port, env, askInput('Bash', { command: 'uno' }));
  await waitItems(port);
  // Risposta nel terminale e subito la richiesta successiva, prima che il controllo se ne accorga.
  const h2 = runHook(port, env, askInput('Bash', { command: 'due' }));
  assert.deepEqual(await h1, { code: 0, out: '' }, 'la scheda precedente si toglie e il suo hook esce senza decidere');
  const now = await itemsNow(port);
  assert.equal(now.length, 1);
  assert.equal(now[0].detail, 'due');
  await sess('busy');
  assert.deepEqual(await h2, { code: 0, out: '' }, 'la scheda rimasta segue le regole normali');
  await sess('waiting');
  const h3 = runHook(port, env, askInput());
  await waitItems(port);
  await new Promise((s) => setTimeout(s, 1500));
  await rm(file);
  await new Promise((s) => setTimeout(s, 2500));
  const d3 = JSON.parse((await raw(port, { path: '/api/permessi' })).body);
  assert.equal(d3.items.length, 1, 'file sparito: la scheda resta');
  await decide(port, d3.items[0].id, PAGE_KEYS.get(port), 'deny');
  await h3;
});

for (const [name, content] of [
  ['vecchio formato', '{"token":"vecchio formato"}'],
  ['chiavi uguali', JSON.stringify({ hookKey: 'a'.repeat(64), pageKey: 'a'.repeat(64) })],
  ['chiave non stringa', JSON.stringify({ hookKey: ['b'.repeat(64)], pageKey: 'c'.repeat(64) })],
]) test(`permessi: file delle chiavi non valido (${name}) non sovrascritto, approvazioni spente`, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bmc-perm-bad-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const port = await freePort();
  await mkdir(join(dir, 'mission-control'));
  const keyFile = join(dir, 'mission-control', `permessi-${port}.json`);
  await writeFile(keyFile, content);
  const app = join(dir, 'app');
  await mkdir(join(app, 'public'), { recursive: true });
  await copyFile(join(repoRoot, 'multi', 'server.mjs'), join(app, 'server.mjs'));
  await writeFile(join(app, 'mission-control.config.json'), JSON.stringify({ port, host: '127.0.0.1', sessionRoots: [join(dir, 's')], scanRoots: [], bd: join(dir, 'x') }));
  const child = spawn(process.execPath, [join(app, 'server.mjs')], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, LOCALAPPDATA: dir } });
  const closed = new Promise((ok) => child.once('close', ok));
  t.after(async () => { child.kill(); await closed; });
  await new Promise((ok, ko) => { const tm = setTimeout(() => ko(new Error('avvio')), TIMEOUT_MS); child.stdout.on('data', (d) => { if (String(d).includes(String(port))) { clearTimeout(tm); ok(); } }); });
  assert.equal((await raw(port, { path: '/api/permessi' })).status, 404);
  assert.equal(await readFile(keyFile, 'utf8'), content);
});

test('permessi: la scheda porta profilo e percorso; due sessioni con lo stesso id = nessuna chiusura automatica', async (t) => {
  const { port, env, sessions } = await startServer(t);
  const w = (pid, status) => writeFile(join(sessions, `${pid}.json`), JSON.stringify({ pid, sessionId: 'sess-1', cwd: tmpdir(), name: 'Doppia', status }));
  // Due processi vivi: i file di processi spariti non contano per l'univocita'.
  const p1 = fakeSession(t).pid, p2 = fakeSession(t).pid;
  await w(p1, 'waiting'); await w(p2, 'waiting');
  const hook = runHook(port, env, askInput());
  const d = await waitItems(port);
  assert.equal(d.items[0].cwd, join(tmpdir(), 'ProgettoProva'));
  assert.equal(d.items[0].session, '', 'id non univoco: nessun nome scelto a caso');
  await new Promise((s) => setTimeout(s, 1500));
  await w(p1, 'busy'); await w(p2, 'busy');
  await new Promise((s) => setTimeout(s, 3000));
  assert.equal(JSON.parse((await raw(port, { path: '/api/permessi' })).body).items.length, 1);
  await decide(port, d.items[0].id, d.token, 'deny');
  await hook;
});

test('permessi: una domanda oltre il limite complessivo resta al terminale', { timeout: 15000 }, async (t) => {
  const { port, env } = await startServer(t);
  const opt = (n) => ({ label: `O${n}`, description: 'd'.repeat(1900) });
  const questions = [1, 2, 3, 4].map((q) => ({ question: `Domanda ${q}?`, options: [1, 2, 3].map(opt) }));
  assert.deepEqual(await runHook(port, env, askInput('AskUserQuestion', { questions })), { code: 0, out: '' });
  assert.equal(JSON.parse((await raw(port, { path: '/api/permessi' })).body).items.length, 0);
});

test('permessi: una domanda con campi non mostrati (preview) resta al terminale', { timeout: 15000 }, async (t) => {
  const { port, env } = await startServer(t);
  const input = { questions: [{ question: 'Quale?', options: [{ label: 'A', description: '', preview: 'codice nascosto' }] }] };
  assert.deepEqual(await runHook(port, env, askInput('AskUserQuestion', input)), { code: 0, out: '' });
  assert.equal(JSON.parse((await raw(port, { path: '/api/permessi' })).body).items.length, 0);
});

test('permessi: un secondo file con lo stesso id comparso dopo blocca la chiusura automatica', async (t) => {
  const { port, env, sessions } = await startServer(t);
  const w = (pid, status) => writeFile(join(sessions, `${pid}.json`), JSON.stringify({ pid, sessionId: 'sess-1', cwd: tmpdir(), name: 'Una', status }));
  // Sessione con processo vivo (quello dei test): la chiusura non deve venire dal processo sparito.
  await w(process.pid, 'waiting');
  const hook = runHook(port, env, askInput());
  const d = await waitItems(port);
  assert.equal(d.items[0].session, 'Una');
  await new Promise((s) => setTimeout(s, 1500));
  await w(fakeSession(t).pid, 'busy'); // processo vivo: i file di processi spariti non contano
  await w(process.pid, 'busy');
  await new Promise((s) => setTimeout(s, 3000));
  assert.equal(JSON.parse((await raw(port, { path: '/api/permessi' })).body).items.length, 1);
  await decide(port, d.items[0].id, d.token, 'deny');
  await hook;
});

test('permessi: senza permessiAttesaMs la richiesta resta senza scadenza', { timeout: 20000 }, async (t) => {
  const { port, env } = await startServer(t);
  let ended = false;
  const hook = runHook(port, env, askInput()).then((r) => { ended = true; return r; });
  const d = await waitItems(port);
  assert.equal(d.items[0].until, 0, 'nessuna scadenza');
  await new Promise((s) => setTimeout(s, 7000));
  assert.equal(ended, false, "l'hook aspetta ancora");
  assert.equal(JSON.parse((await raw(port, { path: '/api/permessi' })).body).items.length, 1);
  assert.equal((await decide(port, d.items[0].id, d.token, 'deny')).status, 200);
  assert.match((await hook).out, /"deny"/);
});

test('permessi: sessione chiusa (processo sparito) toglie la scheda', { timeout: 20000 }, async (t) => {
  const { port, env, sessions } = await startServer(t);
  const fake = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  const gone = new Promise((ok) => fake.once('exit', ok));
  t.after(async () => { if (fake.exitCode === null && fake.signalCode === null) fake.kill(); await gone; });
  await writeFile(join(sessions, `${fake.pid}.json`), JSON.stringify({ pid: fake.pid, sessionId: 'sess-1', cwd: tmpdir(), name: 'Chiusa', status: 'waiting' }));
  const hook = runHook(port, env, askInput());
  const d = await waitItems(port);
  assert.equal(d.items[0].session, 'Chiusa');
  await new Promise((s) => setTimeout(s, 2500));
  assert.equal(JSON.parse((await raw(port, { path: '/api/permessi' })).body).items.length, 1, 'processo vivo: la scheda resta');
  fake.kill();
  await gone;
  assert.deepEqual(await hook, { code: 0, out: '' });
  assert.equal(JSON.parse((await raw(port, { path: '/api/permessi' })).body).items.length, 0);
});

// Processo finto che fa da sessione Claude viva; kill() la "chiude".
function fakeSession(t) {
  const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  const gone = new Promise((ok) => c.once('exit', ok));
  t.after(async () => { if (c.exitCode === null && c.signalCode === null) c.kill(); await gone; });
  return { pid: c.pid, close: async () => { c.kill(); await gone; } };
}
const itemsNow = async (port) => JSON.parse((await raw(port, { path: '/api/permessi' })).body).items;

test('permessi: sessione chiusa toglie la scheda anche dopo una sostituzione o con il file sparito', { timeout: 25000 }, async (t) => {
  const { port, env, sessions } = await startServer(t);
  const a = fakeSession(t);
  const fa = join(sessions, `${a.pid}.json`);
  await writeFile(fa, JSON.stringify({ pid: a.pid, sessionId: 'sess-1', cwd: tmpdir(), name: 'Due', status: 'waiting' }));
  const h1 = runHook(port, env, askInput('Bash', { command: 'uno' }));
  await waitItems(port);
  const h2 = runHook(port, env, askInput('Bash', { command: 'due' }));
  assert.deepEqual(await h1, { code: 0, out: '' });
  await new Promise((s) => setTimeout(s, 2500));
  assert.equal((await itemsNow(port)).length, 1, 'processo vivo: la scheda resta');
  await a.close();
  assert.deepEqual(await h2, { code: 0, out: '' });
  assert.equal((await itemsNow(port)).length, 0);

  await rm(fa); // file rimasto della sessione chiusa: con lo stesso id l'associazione non sarebbe univoca
  const b = fakeSession(t);
  const fb = join(sessions, `${b.pid}.json`);
  await writeFile(fb, JSON.stringify({ pid: b.pid, sessionId: 'sess-1', cwd: tmpdir(), name: 'Sparito', status: 'waiting' }));
  const h3 = runHook(port, env, askInput());
  await waitItems(port);
  await rm(fb);
  await new Promise((s) => setTimeout(s, 2500));
  assert.equal((await itemsNow(port)).length, 1, 'file sparito ma processo vivo: la scheda resta');
  await b.close();
  assert.deepEqual(await h3, { code: 0, out: '' });
  assert.equal((await itemsNow(port)).length, 0);
});

test('permessi: file della sessione comparso dopo la richiesta viene associato', { timeout: 25000 }, async (t) => {
  const { port, env, sessions } = await startServer(t);
  const hook = runHook(port, env, askInput());
  const d = await waitItems(port);
  assert.equal(d.items[0].session, '', 'nessun file: nessuna sessione');
  const c = fakeSession(t);
  await writeFile(join(sessions, `${c.pid}.json`), JSON.stringify({ pid: c.pid, sessionId: 'sess-1', cwd: tmpdir(), name: 'Tardiva', status: 'waiting' }));
  await new Promise((s) => setTimeout(s, 2500));
  const now = await itemsNow(port);
  assert.equal(now.length, 1);
  assert.equal(now[0].session, 'Tardiva');
  await c.close();
  assert.deepEqual(await hook, { code: 0, out: '' });
  assert.equal((await itemsNow(port)).length, 0);
});

test("permessi: un servizio che tace sulla porta non tiene fermo l'hook", { timeout: 25000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bmc-perm-mute-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socks = new Set();
  const mute = http.createServer(() => {});
  mute.on('connection', (s) => { socks.add(s); s.on('close', () => socks.delete(s)); });
  await new Promise((ok) => mute.listen(0, '127.0.0.1', ok));
  t.after(() => new Promise((ok) => { for (const s of socks) s.destroy(); mute.close(ok); }));
  const port = mute.address().port;
  await mkdir(join(dir, 'mission-control'));
  await writeFile(join(dir, 'mission-control', `permessi-${port}.json`), JSON.stringify({ hookKey: 'e'.repeat(64), pageKey: 'f'.repeat(64) }));
  const start = Date.now();
  assert.deepEqual(await runHook(port, { ...process.env, LOCALAPPDATA: dir }, askInput()), { code: 0, out: '' });
  const ms = Date.now() - start;
  assert.ok(ms >= 9000 && ms < 20000, `uscito dopo ${ms} ms`);
});

test("permessi: se all'arrivo c'era gia' un file con lo stesso id non si associa piu' tardi", { timeout: 25000 }, async (t) => {
  const { port, env, sessions } = await startServer(t);
  const a = fakeSession(t), b = fakeSession(t);
  const fa = join(sessions, `${a.pid}.json`);
  await writeFile(fa, JSON.stringify({ pid: a.pid, sessionId: 'sess-1', cwd: tmpdir(), name: 'A', status: 'waiting' }));
  await writeFile(join(sessions, `${b.pid}.json`), JSON.stringify({ pid: b.pid, sessionId: 'sess-1', cwd: tmpdir(), name: 'B', status: 'waiting' }));
  const hook = runHook(port, env, askInput());
  const d = await waitItems(port);
  assert.equal(d.items[0].session, '', 'due file con lo stesso id: nessuna associazione');
  await rm(fa);
  await new Promise((s) => setTimeout(s, 2500));
  assert.equal((await itemsNow(port))[0].session, '', 'resta un solo file, ma non si sa chi ha chiesto');
  await b.close();
  await new Promise((s) => setTimeout(s, 2500));
  assert.equal((await itemsNow(port)).length, 1, "la chiusura dell'altra sessione non toglie la scheda");
  assert.equal((await decide(port, d.items[0].id, d.token, 'deny')).status, 200);
  assert.match((await hook).out, /deny/);
});

test('permessi: un file malformato non blocca il controllo della sessione chiusa', { timeout: 20000 }, async (t) => {
  const { port, env, sessions } = await startServer(t);
  await writeFile(join(sessions, '99999.json'), JSON.stringify({ pid: 99999, sessionId: 'altra', cwd: 5 }));
  const c = fakeSession(t);
  await writeFile(join(sessions, `${c.pid}.json`), JSON.stringify({ pid: c.pid, sessionId: 'sess-1', cwd: tmpdir(), name: 'Buona', status: 'waiting' }));
  const hook = runHook(port, env, askInput());
  const d = await waitItems(port);
  assert.equal(d.items[0].session, 'Buona');
  await c.close();
  assert.deepEqual(await hook, { code: 0, out: '' });
});

test('permessi: risposta nel terminale prima del primo controllo toglie la scheda', { timeout: 25000 }, async (t) => {
  const { port, env, sessions } = await startServer(t, { permessiControlloMs: 3000 });
  const file = join(sessions, `${process.pid}.json`);
  const sess = { pid: process.pid, sessionId: 'sess-1', cwd: tmpdir(), name: 'Veloce', status: 'waiting' };
  await writeFile(file, JSON.stringify(sess));
  const hook = runHook(port, env, askInput());
  await waitItems(port);
  await writeFile(file, JSON.stringify({ ...sess, status: 'busy' }));
  assert.deepEqual(await hook, { code: 0, out: '' });
});

test("permessi: un servizio che risponde a pezzi lenti non tiene fermo l'hook", { timeout: 25000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bmc-perm-slow-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const timers = new Set();
  const slow = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const iv = setInterval(() => res.write(' '), 500);
    timers.add(iv);
    res.on('close', () => { clearInterval(iv); timers.delete(iv); });
  });
  await new Promise((ok) => slow.listen(0, '127.0.0.1', ok));
  t.after(() => new Promise((ok) => { for (const iv of timers) clearInterval(iv); slow.closeAllConnections(); slow.close(ok); }));
  const port = slow.address().port;
  await mkdir(join(dir, 'mission-control'));
  await writeFile(join(dir, 'mission-control', `permessi-${port}.json`), JSON.stringify({ hookKey: 'e'.repeat(64), pageKey: 'f'.repeat(64) }));
  const start = Date.now();
  assert.deepEqual(await runHook(port, { ...process.env, LOCALAPPDATA: dir }, askInput()), { code: 0, out: '' });
  const ms = Date.now() - start;
  assert.ok(ms >= 9000 && ms < 20000, `uscito dopo ${ms} ms`);
});

test('permessi: con il filtro dei processi attivo la sessione appena aperta viene comunque associata', { timeout: 20000 }, async (t) => {
  const { port, env, sessions } = await startServer(t, { checkSessionPids: true });
  const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
  await new Promise((ok) => dead.once('exit', ok));
  await writeFile(join(sessions, `${dead.pid}.json`), JSON.stringify({ pid: dead.pid, sessionId: 'sess-1', cwd: tmpdir(), name: 'Vecchia', status: 'idle' }));
  const c = fakeSession(t); // non e' un processo claude.exe: non e' nella cache dei PID
  await writeFile(join(sessions, `${c.pid}.json`), JSON.stringify({ pid: c.pid, sessionId: 'sess-1', cwd: tmpdir(), name: 'Nuova', status: 'waiting' }));
  const hook = runHook(port, env, askInput());
  const d = await waitItems(port);
  assert.equal(d.items[0].session, 'Nuova', 'file di un processo sparito scartato, sessione viva associata subito');
  await c.close();
  assert.deepEqual(await hook, { code: 0, out: '' });
});

test('permessi: con un secondo file comparso dopo, la chiusura della sessione associata toglie la scheda', { timeout: 25000 }, async (t) => {
  const { port, env, sessions } = await startServer(t);
  const a = fakeSession(t), b = fakeSession(t);
  await writeFile(join(sessions, `${a.pid}.json`), JSON.stringify({ pid: a.pid, sessionId: 'sess-1', cwd: tmpdir(), name: 'Prima', status: 'waiting' }));
  const hook = runHook(port, env, askInput());
  const d = await waitItems(port);
  assert.equal(d.items[0].session, 'Prima');
  await writeFile(join(sessions, `${b.pid}.json`), JSON.stringify({ pid: b.pid, sessionId: 'sess-1', cwd: tmpdir(), name: 'Seconda', status: 'idle' }));
  await new Promise((s) => setTimeout(s, 2500));
  assert.equal((await itemsNow(port)).length, 1, 'due file, processo associato vivo: la scheda resta');
  await a.close();
  assert.deepEqual(await hook, { code: 0, out: '' });
  assert.equal((await itemsNow(port)).length, 0);
});

test('permessi: con il file rimasto di una sessione terminata la risposta nel terminale toglie la scheda', { timeout: 20000 }, async (t) => {
  const { port, env, sessions } = await startServer(t);
  const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
  await new Promise((ok) => dead.once('exit', ok));
  await writeFile(join(sessions, `${dead.pid}.json`), JSON.stringify({ pid: dead.pid, sessionId: 'sess-1', cwd: tmpdir(), name: 'Vecchia', status: 'waiting' }));
  const file = join(sessions, `${process.pid}.json`);
  const sess = { pid: process.pid, sessionId: 'sess-1', cwd: tmpdir(), name: 'Ripresa', status: 'waiting' };
  await writeFile(file, JSON.stringify(sess));
  const hook = runHook(port, env, askInput());
  const d = await waitItems(port);
  assert.equal(d.items[0].session, 'Ripresa');
  await new Promise((s) => setTimeout(s, 1500));
  await writeFile(file, JSON.stringify({ ...sess, status: 'busy' }));
  assert.deepEqual(await hook, { code: 0, out: '' });
});
