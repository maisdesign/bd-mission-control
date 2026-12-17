// Richieste di permesso dal pannello multi (bmc-kve): server.mjs + permesso-hook.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = join(repoRoot, 'multi', 'permesso-hook.mjs');
const TIMEOUT_MS = 15000;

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
  const port = await freePort();
  await writeFile(join(app, 'mission-control.config.json'), JSON.stringify({
    port, host: '127.0.0.1', sessionRoots: [join(dir, 'sessions')], scanRoots: [], bd: join(dir, 'no-such-bd'), ...config,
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
  return { port, env, keyFile, local, sessions: join(dir, 'sessions') };
}

// Richiesta HTTP grezza (serve per scegliere Host e Origin).
function raw(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((ok, ko) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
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

const askInput = (tool = 'Bash', tool_input = { command: 'mkdir prova', description: 'Crea la cartella' }) => ({
  session_id: 'sess-1', cwd: join(tmpdir(), 'ProgettoProva'), permission_mode: 'default',
  hook_event_name: 'PermissionRequest', tool_name: tool, tool_input,
});

async function waitItems(port, n = 1) {
  const until = Date.now() + TIMEOUT_MS;
  while (Date.now() < until) {
    const r = await raw(port, { path: '/api/permessi' });
    const d = JSON.parse(r.body);
    if (d.items.length >= n) return d;
    await new Promise((s) => setTimeout(s, 100));
  }
  throw new Error('nessuna richiesta in attesa');
}

const decide = (port, id, token, behavior, extra = {}) => raw(port, {
  method: 'POST', path: `/api/permessi/${id}`, body: JSON.stringify({ behavior }),
  headers: { 'Content-Type': 'application/json', 'X-MC-Token': token, Origin: `http://127.0.0.1:${port}`, ...extra },
});

test('permessi: Approva dal pannello arriva all\'hook come allow', async (t) => {
  const { port, env } = await startServer(t);
  const hook = runHook(port, env, askInput());
  const d = await waitItems(port);
  assert.equal(d.items[0].tool, 'Bash');
  assert.equal(d.items[0].detail, 'mkdir prova');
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
  await writeFile(keyFile, JSON.stringify({ ...key, token: 'x'.repeat(48) }));
  const h = await runHook(port, env, askInput());
  assert.deepEqual(h, { code: 0, out: '' });
  const r = await raw(port, { method: 'POST', path: '/api/permessi/chiedi', body: '{}', headers: { 'Content-Type': 'application/json', 'X-MC-Token': 'sbagliata' } });
  assert.equal(r.status, 403);
});

test('permessi: ExitPlanMode e AskUserQuestion malformata restano al terminale', async (t) => {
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
  const solo1 = await raw(port, { method: 'POST', path: `/api/permessi/${it.id}`, body: JSON.stringify({ behavior: 'allow', answers: { 'Che colore?': 'Verde' } }), headers: { 'Content-Type': 'application/json', 'X-MC-Token': d.token, Origin: `http://127.0.0.1:${port}` } });
  assert.equal(solo1.status, 400, 'servono tutte le risposte');
  const answers = { 'Che colore?': 'Verde', 'Quali giorni?': 'Lun, Mar' };
  const ok = await raw(port, { method: 'POST', path: `/api/permessi/${it.id}`, body: JSON.stringify({ behavior: 'allow', answers: { ...answers, 'Intrusa?': 'x' } }), headers: { 'Content-Type': 'application/json', 'X-MC-Token': d.token, Origin: `http://127.0.0.1:${port}` } });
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
  const noOrigin = await raw(port, { method: 'POST', path: `/api/permessi/${id}`, body: '{"behavior":"allow"}', headers: { 'Content-Type': 'application/json', 'X-MC-Token': d.token } });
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
  const { token } = JSON.parse(await readFile(keyFile, 'utf8'));
  const body = JSON.stringify(askInput());
  const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/permessi/chiedi', headers: { 'Content-Type': 'application/json', 'X-MC-Token': token } });
  req.on('error', () => {});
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

test('permessi: risposta data nel terminale (la sessione esce da "waiting") toglie la scheda', async (t) => {
  const { port, env, sessions } = await startServer(t);
  const file = join(sessions, '4242.json');
  const sess = (status) => writeFile(file, JSON.stringify({ pid: 4242, sessionId: 'sess-1', cwd: tmpdir(), name: 'Prova', status }));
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
