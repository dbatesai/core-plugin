import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync, rmSync, realpathSync, renameSync, cpSync,
} from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  registerProject, touchProject, readLastActive, defaultCoreDir, recordBootstrap, mutateProjects, readProjects, settleState,
} from '../../plugins/core/skills/core/scripts/index-registry.mjs';
import { writeStamp, readManifest, updateManifest, stateDir, classifyStamp } from '../../plugins/core/skills/core/scripts/project-state.mjs';
import { stampFile, projectCachePath } from '../../plugins/core/skills/core/scripts/state-cache.mjs';
import { withFileLock } from '../../plugins/core/skills/core/scripts/file-lock.mjs';

const REGISTRY_CLI = fileURLToPath(new URL('../../plugins/core/skills/core/scripts/index-registry.mjs', import.meta.url));
const H = 'claude-code';

// Genuinely concurrent child processes (spawnSync would serialize the "race").
function spawnAsync(args) {
  return new Promise((res) => {
    const c = spawn(process.execPath, args, { timeout: 30000, env: { ...process.env, CORE_HARNESS: H } });
    let stdout = '', stderr = '';
    c.stdout.on('data', d => { stdout += d; });
    c.stderr.on('data', d => { stderr += d; });
    c.on('close', (status) => res({ status, stdout, stderr }));
  });
}

function sandbox() {
  const base = realpathSync(realpathSync.native(mkdtempSync(join(tmpdir(), 'index-registry-'))));
  const home = join(base, 'home');
  const coreDir = join(home, '.core');
  mkdirSync(coreDir, { recursive: true });
  const mk = (...parts) => { const p = join(base, ...parts); mkdirSync(p, { recursive: true }); return p; };
  return { base, home, coreDir, mk, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}
const paths = (coreDir) => readProjects(coreDir).map((e) => e.path).sort();
const run = (coreDir, args) => spawnSync(process.execPath, [REGISTRY_CLI, ...args, '--core-dir', coreDir],
  { encoding: 'utf8', env: { ...process.env, CORE_HARNESS: H } });

test('register: new, then idempotent; refuses $HOME, ~/.core, and a folder holding registered projects', () => {
  const s = sandbox();
  try {
    const p = s.mk('Projects', 'P');
    assert.deepEqual(registerProject(s.coreDir, p), { action: 'new', root: p });
    assert.deepEqual(registerProject(s.coreDir, p), { action: 'registered', root: p });
    assert.deepEqual(paths(s.coreDir), [p]);
    assert.equal(registerProject(s.coreDir, s.home).reason, 'home');
    assert.equal(registerProject(s.coreDir, join(s.coreDir)).reason, 'core-dir');
    const parent = registerProject(s.coreDir, join(s.base, 'Projects'));
    assert.equal(parent.action, 'refuse');
    assert.equal(parent.reason, 'contains-registered');
    assert.deepEqual(paths(s.coreDir), [p], 'nothing registered by a refusal');
  } finally { s.cleanup(); }
});

test('register: a folder inside a registered project asks join-or-new; --confirm-new registers it', () => {
  const s = sandbox();
  try {
    const p = s.mk('Projects', 'P');
    registerProject(s.coreDir, p);
    const sub = s.mk('Projects', 'P', 'sub');
    assert.deepEqual(registerProject(s.coreDir, sub), { action: 'ask', parent: p });
    assert.deepEqual(paths(s.coreDir), [p]);
    assert.deepEqual(registerProject(s.coreDir, sub, { confirmNew: true }), { action: 'new', root: sub });
  } finally { s.cleanup(); }
});

test('mutateProjects refuses a non-array projects.json loudly (never silently rebuilds the registry)', () => {
  const s = sandbox();
  try {
    writeFileSync(join(s.coreDir, 'projects.json'), JSON.stringify({ projects: [] }));
    assert.throws(() => mutateProjects(s.coreDir, (e) => e), /not an array/);
  } finally { s.cleanup(); }
});

test('touch writes last-active into the project state; the reader finds it there', () => {
  const s = sandbox();
  try {
    const p = s.mk('Projects', 'P');
    registerProject(s.coreDir, p);
    assert.equal(readLastActive(s.coreDir, { root: p, harness: H }), null);
    const r = touchProject(s.coreDir, { root: p, harness: H, when: '2026-09-26T00:00:00Z' });
    assert.ok(existsSync(join(p, '_core', H, 'last-active')));
    assert.deepEqual(r.events.map((e) => e.kind), ['state-created']);
    assert.equal(readLastActive(s.coreDir, { root: p, harness: H }), '2026-09-26T00:00:00Z');
  } finally { s.cleanup(); }
});

test('touch on a moved project re-stamps it and moves the registry entry', () => {
  const s = sandbox();
  try {
    const p = s.mk('Projects', 'Old');
    registerProject(s.coreDir, p);
    updateManifest({ root: p, harness: H, coreDir: s.coreDir, fields: { agent_name: 'Plover' } });
    const moved = join(s.base, 'Projects', 'New');
    renameSync(p, moved);
    registerProject(s.coreDir, moved); // startup registers the new path first
    const r = touchProject(s.coreDir, { root: moved, harness: H });
    assert.ok(r.events.some((e) => e.kind === 'state-moved' && e.oldPath === p));
    assert.deepEqual(paths(s.coreDir), [moved], 'the registry follows the move');
    assert.equal(readManifest({ root: moved, harness: H, coreDir: s.coreDir }).agent_name, 'Plover', 'history kept');
  } finally { s.cleanup(); }
});

test('touch on a copy sets the inherited state aside, keeps the original untouched, and mints a new project_id', () => {
  const s = sandbox();
  try {
    const p = s.mk('Projects', 'Orig');
    registerProject(s.coreDir, p);
    const orig = updateManifest({ root: p, harness: H, coreDir: s.coreDir, fields: { agent_name: 'Plover' } });
    const copy = join(s.base, 'Projects', 'Copy');
    cpSync(p, copy, { recursive: true });
    const before = readFileSync(join(p, '_core', H, 'workspace.json'), 'utf8');
    registerProject(s.coreDir, copy);
    const r = touchProject(s.coreDir, { root: copy, harness: H });
    assert.ok(r.events.some((e) => e.kind === 'state-copied'));
    const fresh = updateManifest({ root: copy, harness: H, coreDir: s.coreDir });
    assert.notEqual(fresh.project_id, orig.project_id, 'the copy gets its own project_id');
    assert.equal(fresh.agent_name, undefined, 'the copy starts fresh');
    assert.equal(readFileSync(join(p, '_core', H, 'workspace.json'), 'utf8'), before, 'the original is untouched');
  } finally { s.cleanup(); }
});

test('state-ask: a verified stamp for a path whose parent is gone waits for the user; both answers work', () => {
  for (const decision of ['accept-move', 'fresh']) {
    const s = sandbox();
    try {
      const gone = s.mk('Drive', 'Projects', 'P');
      registerProject(s.coreDir, gone);
      updateManifest({ root: gone, harness: H, coreDir: s.coreDir, fields: { agent_name: 'Plover' } });
      const here = join(s.base, 'P');
      renameSync(gone, here);
      rmSync(join(s.base, 'Drive'), { recursive: true, force: true });
      registerProject(s.coreDir, here);
      assert.throws(()=>touchProject(s.coreDir, { root: here, harness: H }),e=>e.code==='STATE_NO_PROJECT_PLACE'&&e.reason==='ask');
      assert.equal(existsSync(join(s.coreDir,'local')),false);
      const out = settleState(s.coreDir, { root: here, harness: H, decision });
      assert.equal(out.changed, true);
      const m = readManifest({ root: here, harness: H, coreDir: s.coreDir });
      if (decision === 'accept-move') assert.equal(m.agent_name, 'Plover', 'accepting the move keeps the history');
      else assert.equal(m.agent_name, undefined, 'fresh starts over, old state set aside');
    } finally { s.cleanup(); }
  }
});

test('another install\'s valid-looking state is left alone; new local fallback writes are refused', () => {
  const s = sandbox();
  const other = sandbox();
  try {
    const p = s.mk('Shared', 'P');
    registerProject(other.coreDir, p);
    writeStamp({ root: p, harness: H, coreDir: other.coreDir });
    const theirs = readFileSync(join(p, '_core', H, 'stamp'), 'utf8');
    registerProject(s.coreDir, p);
    assert.throws(()=>touchProject(s.coreDir, { root: p, harness: H }),e=>e.code==='STATE_NO_PROJECT_PLACE'&&e.reason==='foreign-install');
    assert.equal(existsSync(join(s.coreDir,'local')),false);
    assert.equal(readFileSync(join(p, '_core', H, 'stamp'), 'utf8'), theirs, 'the other machine\'s stamp is untouched');
    assert.equal(readLastActive(s.coreDir, { root: p, harness: H }),null);
  } finally { s.cleanup(); other.cleanup(); }
});

test('CLI: register, list, touch, last-active, manifest, bootstrap', () => {
  const s = sandbox();
  try {
    const p = s.mk('Projects', 'C');
    const reg = run(s.coreDir, ['register', p]);
    assert.equal(reg.status, 0, reg.stderr);
    assert.equal(JSON.parse(reg.stdout).action, 'new');
    assert.equal(run(s.coreDir, ['list']).stdout.trim(), p);
    assert.equal(run(s.coreDir, ['touch', '--root', p, '--when', '2026-09-26T01:00:00Z']).status, 0);
    assert.equal(run(s.coreDir, ['last-active', '--root', p]).stdout.trim(), '2026-09-26T01:00:00Z');
    const m = run(s.coreDir, ['manifest', '--root', p, '--set-json', '{"agent_name":"Plover"}']);
    assert.equal(JSON.parse(m.stdout).agent_name, 'Plover');
    const b = run(s.coreDir, ['bootstrap', '--root', p, '--session-started', '2026-09-26T09:00:00Z']);
    assert.equal(b.status, 0, b.stderr);
    const rec = JSON.parse(readFileSync(join(p, '_core', H, 'last-bootstrap.json'), 'utf8'));
    assert.equal(rec.session_started_at, '2026-09-26T09:00:00Z');
    assert.equal(run(s.coreDir, ['register', s.home]).status, 3, 'a refusal exits 3');
    assert.equal(run(s.coreDir, ['nope']).status, 2);
  } finally { s.cleanup(); }
});

test('CLI touch names an incomplete move and the step it waits on, then the step a finished move left behind', () => {
  const s = sandbox();
  try {
    const { p, moved } = movedProject(s, 'Old', 'New');
    const held = withFileLock(join(dirname(projectCachePath(moved)), '.state-cache.lock'), () => run(s.coreDir, ['touch', '--root', moved]));
    assert.equal(held.status, 0, held.stderr);
    assert.deepEqual(held.stdout.trim().split('\n').slice(1), [`state-move-incomplete (was ${p}) waiting on: cache (held: LOCK_HELD)`]);
    const done = run(s.coreDir, ['touch', '--root', moved]);
    assert.equal(done.status, 0, done.stderr);
    assert.deepEqual(done.stdout.trim().split('\n').slice(1), [`state-moved (was ${p})`], 'a move with nothing left behind prints no permanent line');

    const q = s.mk('Projects', 'Damaged');
    registerProject(s.coreDir, q);
    updateManifest({ root: q, harness: H, coreDir: s.coreDir, fields: { agent_name: 'Finch' } });
    writeFileSync(join(q, 'notes.md'), 'n\n');
    assert.equal(stampFile(q, join(q, 'notes.md'), 'h-notes', 'seed-writer').stamped, true, 'fixture: baseline seeded');
    writeFileSync(projectCachePath(q), '{ not json');
    const there = join(s.base, 'Projects', 'Damaged2');
    renameSync(q, there);
    registerProject(s.coreDir, there);
    const left = run(s.coreDir, ['touch', '--root', there]);
    assert.equal(left.status, 0, left.stderr);
    assert.deepEqual(left.stdout.trim().split('\n').slice(1), [`state-moved (was ${q})`, '  permanent: cache (held: cache-corrupt)']);
  } finally { s.cleanup(); }
});

test('control: touch on a project waiting on the move question refuses with the text readiness keys on', () => {
  const s = sandbox();
  try {
    const gone = s.mk('Drive', 'Projects', 'P');
    registerProject(s.coreDir, gone);
    updateManifest({ root: gone, harness: H, coreDir: s.coreDir, fields: { agent_name: 'Plover' } });
    const here = join(s.base, 'P');
    renameSync(gone, here);
    rmSync(join(s.base, 'Drive'), { recursive: true, force: true });
    registerProject(s.coreDir, here);
    const r = run(s.coreDir, ['touch', '--root', here]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /not stored: ask/);
    assert.equal(r.stdout, '');
  } finally { s.cleanup(); }
});

// THE LOST-UPDATE PROOF: concurrent writers through the scripted entrypoint, every
// registration survives. A freehand read-modify-write would lose all but the last.
test('race: 6 concurrent CLI registrations all land; no lost update, no torn file', async () => {
  const s = sandbox();
  try {
    const seed = s.mk('Projects', 'seed');
    registerProject(s.coreDir, seed);
    const dirs = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'].map((n) => s.mk('Projects', n));
    const procs = await Promise.all(dirs.map((d) => spawnAsync([REGISTRY_CLI, 'register', d, '--core-dir', s.coreDir])));
    for (const p of procs) assert.equal(p.status, 0, `register exited 0 (stderr: ${p.stderr})`);
    assert.deepEqual(paths(s.coreDir), [...dirs, seed].sort(), 'all six concurrent registrations + the seed survived');
  } finally { s.cleanup(); }
});

test('race: two concurrent registrations of the SAME folder leave exactly one entry', async () => {
  const s = sandbox();
  try {
    const d = s.mk('Projects', 'same');
    const procs = await Promise.all([1, 2].map(() => spawnAsync([REGISTRY_CLI, 'register', d, '--core-dir', s.coreDir])));
    for (const p of procs) assert.equal(p.status, 0, p.stderr);
    assert.deepEqual(paths(s.coreDir), [d]);
  } finally { s.cleanup(); }
});

test('defaultCoreDir fails closed when the trusted OS-account home is unavailable', () => {
  assert.throws(() => defaultCoreDir({ resolve: () => null }),
    (e) => e.code === 'NO_TRUSTED_HOME',
    'the registry must not fall back to an environment-controlled home');
});

test('the bootstrap record is an atomic, owner-only write in the project state', () => {
  const s = sandbox();
  try {
    const p = s.mk('Projects', 'B');
    registerProject(s.coreDir, p);
    const r = recordBootstrap(s.coreDir, { root: p, harness: H, sessionStartedAt: '2026-07-28T09:00:00Z', completedAt: '2026-07-28T09:00:12Z' });
    const file = join(p, '_core', H, 'last-bootstrap.json');
    assert.equal(r.path, file);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      session_started_at: '2026-07-28T09:00:00Z',
      bootstrap_completed_at: '2026-07-28T09:00:12Z',
    });
    // Temp-file + rename, not a truncating write: no sibling temp survives.
    const litter = readdirSync(join(p, '_core', H)).filter((n) => n.startsWith('.'));
    assert.deepEqual(litter, [], `atomic write left temp litter: ${litter.join(', ')}`);
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600, 'the bootstrap record is owner-only');
  } finally { s.cleanup(); }
});

/** A registered project with a manifest and one baselined file, renamed to `to` and registered there. */
function movedProject(s, from, to) {
  const p = s.mk('Projects', from);
  registerProject(s.coreDir, p);
  updateManifest({ root: p, harness: H, coreDir: s.coreDir, fields: { agent_name: 'Plover' } });
  writeFileSync(join(p, 'notes.md'), 'n\n');
  assert.equal(stampFile(p, join(p, 'notes.md'), 'h-notes', 'seed-writer').stamped, true, 'fixture: baseline seeded');
  const moved = join(s.base, 'Projects', to);
  renameSync(p, moved);
  registerProject(s.coreDir, moved);
  return { p, moved };
}

/** A write-path state lookup while another session holds the file-baseline lock, so the move stays incomplete. */
function writeWithCacheHeld(s, root) {
  return withFileLock(join(dirname(projectCachePath(root)), '.state-cache.lock'), () => stateDir({ root, harness: H, coreDir: s.coreDir, forWrite: true }));
}

const registryFile = (s) => join(s.coreDir, 'projects.json');
const fileId = (f) => { const st = statSync(f); return `${st.ino}:${st.mtimeMs}`; };

test('stateDir(forWrite) on a moved project with the old row present moves the row once; a second call does not write projects.json; after a case-only rename, writing stops after the first call', () => {
  const cases = [['Old', 'New']];
  const probe = sandbox();
  try {
    const dir = probe.mk('CaseProbe');
    if (existsSync(join(probe.base, 'caseprobe'))) cases.push(['Proj', 'proj']);
    rmSync(dir, { recursive: true, force: true });
  } finally { probe.cleanup(); }
  for (const [from, to] of cases) {
    const s = sandbox();
    try {
      const { p, moved } = movedProject(s, from, to);
      const first = writeWithCacheHeld(s, moved);
      assert.equal(first.status, 'moved-incomplete', `${from}->${to}`);
      assert.equal(first.dir, join(moved, '_core', H));
      assert.deepEqual(readProjects(s.coreDir).map((e) => [e.path, e.moved_from]), [[moved, p]], `${from}->${to}: the row follows the move`);
      const written = fileId(registryFile(s));
      const second = writeWithCacheHeld(s, moved);
      assert.equal(second.status, 'moved-incomplete');
      assert.equal(fileId(registryFile(s)), written, `${from}->${to}: the second call does not write projects.json`);
    } finally { s.cleanup(); }
  }
});

test('a recordMove that throws leaves the move incomplete, and the next call moves the row and writes the stamp', () => {
  const s = sandbox();
  try {
    const { p, moved } = movedProject(s, 'Old', 'New');
    const stamp = join(moved, '_core', H, 'stamp');
    const stampBytes = readFileSync(stamp);
    const original = fs.renameSync;
    let hit = 0;
    fs.renameSync = (from, to, ...rest) => {
      if (to === registryFile(s) && !hit++) throw Object.assign(new Error('synthetic write failure'), { code: 'EIO' });
      return original(from, to, ...rest);
    };
    syncBuiltinESMExports();
    let first;
    try { first = stateDir({ root: moved, harness: H, coreDir: s.coreDir, forWrite: true }); }
    finally { fs.renameSync = original; syncBuiltinESMExports(); }
    assert.equal(hit, 1, 'fixture: the registry write was reached');
    assert.equal(first.status, 'moved-incomplete');
    assert.deepEqual(readFileSync(stamp), stampBytes, 'the stamp still names the old folder');
    assert.ok(readProjects(s.coreDir).some((e) => e.path === p), 'the old row is still there');
    const next = stateDir({ root: moved, harness: H, coreDir: s.coreDir, forWrite: true });
    assert.equal(next.status, 'moved');
    assert.deepEqual(paths(s.coreDir), [moved]);
    assert.equal(classifyStamp({ root: moved, harness: H, coreDir: s.coreDir }).status, 'verified');
  } finally { s.cleanup(); }
});
