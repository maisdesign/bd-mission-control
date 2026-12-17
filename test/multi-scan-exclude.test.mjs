import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TIMEOUT_MS = 10000;

function freePort() {
  return new Promise((ok, ko) => {
    const s = createServer();
    s.once('error', ko);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); });
  });
}

// Starts a copy of multi/server.mjs with its own config and returns the project roots of /api/state.
// `trackers` are folders (relative to the scan folder "Progetti", '' = the folder itself) that get a bd tracker;
// `config(base)` returns the scan settings, with `base` = the absolute path of "Progetti".
async function stateRoots(t, { trackers = ['alpha', join('group', 'beta')], config = () => ({}) } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'bmc-multi-'));
  let child = null;
  let closed = null;
  t.after(async () => {
    if (child) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const base = join(dir, 'Progetti');
  for (const name of trackers) await mkdir(join(base, name, '.beads', 'dolt'), { recursive: true });
  await mkdir(join(dir, 'sessions'));
  const app = join(dir, 'app');
  await mkdir(join(app, 'public'), { recursive: true });
  await copyFile(join(repoRoot, 'multi', 'server.mjs'), join(app, 'server.mjs'));
  const port = await freePort();
  const settings = {
    port,
    host: '127.0.0.1',
    sessionRoots: [join(dir, 'sessions')],
    scanRoots: [base],
    bd: join(dir, 'no-such-bd'),
    // Le richieste di permesso scriverebbero la chiave nel vero %LOCALAPPDATA%: qui non servono.
    permessi: false,
    ...config(base),
  };
  await writeFile(join(app, 'mission-control.config.json'), JSON.stringify(settings), 'utf8');

  child = spawn(process.execPath, [join(app, 'server.mjs')], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  closed = new Promise((ok) => child.once('close', ok));
  await new Promise((ok, ko) => {
    const timer = setTimeout(() => ko(new Error('server did not start')), TIMEOUT_MS);
    child.stdout.on('data', (d) => { if (String(d).includes(String(port))) { clearTimeout(timer); ok(); } });
    child.once('exit', (code) => { clearTimeout(timer); ko(new Error(`server exited with ${code}`)); });
  });
  const res = await fetch(`http://127.0.0.1:${port}/api/state`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  assert.equal(res.status, 200);
  const state = await res.json();
  return { base, roots: state.projects.map((p) => p.root).sort() };
}

test('multi: scanning finds the trackers under scanRoots', async (t) => {
  const { base, roots } = await stateRoots(t);
  assert.deepEqual(roots, [join(base, 'alpha'), join(base, 'group', 'beta')].sort());
});

test('multi: excluding the scan root itself keeps the projects found below it', async (t) => {
  const { base, roots } = await stateRoots(t, { config: (b) => ({ scanExclude: [b] }) });
  assert.deepEqual(roots, [join(base, 'alpha'), join(base, 'group', 'beta')].sort());
});

test('multi: an excluded scan root with its own tracker is hidden, the projects below it are not', async (t) => {
  const { base, roots } = await stateRoots(t, { trackers: ['', 'alpha'], config: (b) => ({ scanExclude: [b] }) });
  assert.deepEqual(roots, [join(base, 'alpha')]);
});

test('multi: excluding a project or a folder below the scan root still hides it', async (t) => {
  const { roots } = await stateRoots(t, { config: (b) => ({ scanExclude: [join(b, 'alpha'), join(b, 'group')] }) });
  assert.deepEqual(roots, []);
});

test('multi: an excluded folder stays hidden when it is also a scan root nested in another scan root', async (t) => {
  const { base, roots } = await stateRoots(t, {
    config: (b) => ({ scanRoots: [b, join(b, 'group')], scanExclude: [join(b, 'group')] }),
  });
  assert.deepEqual(roots, [join(base, 'alpha')]);
});

test('multi: overlapping scan roots written with a different case do not list a project twice', { skip: process.platform !== 'win32' }, async (t) => {
  const { roots } = await stateRoots(t, {
    config: (b) => ({ scanRoots: [b, join(b, 'GROUP').toLowerCase()] }),
  });
  const keys = roots.map((r) => r.toLowerCase());
  assert.equal(keys.length, new Set(keys).size, `duplicates in ${JSON.stringify(roots)}`);
  assert.equal(keys.length, 2);
});

test('multi: on a case-sensitive file system two folders that differ only in case are two projects', { skip: process.platform === 'win32' || process.platform === 'darwin' }, async (t) => {
  const { base, roots } = await stateRoots(t, {
    trackers: ['Alpha', 'alpha'],
  });
  assert.deepEqual(roots, [join(base, 'Alpha'), join(base, 'alpha')].sort());
});
