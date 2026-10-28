import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync, renameSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { registerProject, touchProject } from '../../plugins/core/skills/core/scripts/index-registry.mjs';
import { applyMigration } from '../../plugins/core/skills/core/scripts/migrate-workspace-state.mjs';
import { readSignedFileAt, writePinSigned, readPinSigned, classifyStamp, stateDir, duringMigration } from '../../plugins/core/skills/core/scripts/project-state.mjs';
import { stampFile, readProjectCache, projectCachePath } from '../../plugins/core/skills/core/scripts/state-cache.mjs';
import { acquireFileLock, releaseFileLock, withFileLock } from '../../plugins/core/skills/core/scripts/file-lock.mjs';

const MIGRATE = fileURLToPath(new URL('../../plugins/core/skills/core/scripts/migrate-workspace-state.mjs', import.meta.url));

const H = 'claude-code';
const RECEIPT = 'migrated-from.json';
const WHEN = '2026-10-27T00:00:00.000Z';

function sandbox() {
  const base = realpathSync(realpathSync.native(mkdtempSync(join(tmpdir(), 'repeated-move-'))));
  const home = join(base, 'home');
  const coreDir = join(home, '.core');
  mkdirSync(coreDir, { recursive: true });
  const mk = (...parts) => { const p = join(base, ...parts); mkdirSync(p, { recursive: true }); return p; };
  return { base, home, coreDir, mk, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

/**
 * A project migrated from a legacy workspace at Projects/Old, with a file baseline and a metrics pin, then renamed to Projects/New.
 * `oldStamp` is the stamp's bytes before any moved run; writing them back makes the next startup take the moved path again.
 */
function migratedMoved(s) {
  const old = s.mk('Projects', 'Old');
  const ws = join(s.coreDir, 'workspaces', 'legacy');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'workspace.json'), JSON.stringify({ workspace_id: 'legacy', agent_name: 'Plover' }));
  writeFileSync(join(ws, 'capability-history.jsonl'), '{"row":1}\n');
  writeFileSync(join(ws, 'hot-section-draft.md'), 'draft\n');
  writeFileSync(join(s.coreDir, 'index.json'), JSON.stringify([{ workspace_id: 'legacy', name: 'legacy', path: old }], null, 2));
  const table = { version: 1, entries: { legacy: { harness: H, evidence: 'fixture' } } };
  writeFileSync(join(s.coreDir, 'migrate-harness-table.json'), JSON.stringify(table));
  registerProject(s.coreDir, old);
  const mig = applyMigration({ root: old, harness: H, coreDir: s.coreDir, table });
  assert.equal(mig.status, 'migrated', JSON.stringify(mig));
  const unit = join(old, 'notes.md');
  writeFileSync(unit, 'hello\n');
  assert.equal(stampFile(old, unit, 'h-notes', 'seed-writer', { now: '2026-10-01T00:00:00Z' }).stamped, true, 'fixture: baseline seeded');
  s.mk('Projects', 'Old', '_metrics');
  const meta = s.mk('Projects', 'Old', '_core', H, 'metrics');
  writePinSigned({ dir: meta, path: join(old, '_metrics'), root: old, coreDir: s.coreDir });
  assert.equal(readPinSigned({ dir: meta, root: old, coreDir: s.coreDir }), join(old, '_metrics'), 'fixture: pin seeded');
  const seeded = JSON.parse(readFileSync(join(old, '_core', H, RECEIPT), 'utf8'));
  assert.equal(seeded.root, old, 'fixture: the receipt names the old root');

  const now = join(s.base, 'Projects', 'New');
  renameSync(old, now);
  // Startup registers the new path before the move is noticed.
  registerProject(s.coreDir, now);
  const state = join(now, '_core', H);
  const stampPath = join(state, 'stamp');
  const receiptBytes = () => [readFileSync(join(state, RECEIPT)), readFileSync(join(state, `${RECEIPT}.mac`))];
  return { old, now, state, stampPath, oldStamp: readFileSync(stampPath), receiptFiles: seeded.files.length, receiptBytes, table };
}

// Paths are matched in their JSON-escaped form, then written with forward slashes, so Windows paths compare too.
const normalize = (s, v) => JSON.parse(JSON.stringify(v).split(JSON.stringify(s.base).slice(1, -1)).join('<BASE>').replaceAll('\\\\', '/'));

/** Registry, cache, pin, receipt and stamp as parsed values, with the sandbox path replaced so two sandboxes compare. */
function endState(s, m) {
  const rows = JSON.parse(readFileSync(join(s.coreDir, 'projects.json'), 'utf8'))
    .map(({ registered_at: _registered, last_seen: _seen, ...rest }) => rest);
  const cache = readProjectCache(m.now);
  const pinFile = join(m.state, 'metrics', 'storage-path.txt');
  const receipt = JSON.parse(readFileSync(join(m.state, RECEIPT), 'utf8'));
  const stamp = JSON.parse(readFileSync(m.stampPath, 'utf8'));
  return normalize(s, {
    registry: rows,
    cache: { status: cache.status, files: cache.files },
    pin: {
      body: existsSync(pinFile) ? JSON.parse(readFileSync(pinFile, 'utf8')) : null,
      verifies: readPinSigned({ dir: join(m.state, 'metrics'), root: m.now, coreDir: s.coreDir }),
    },
    receipt: {
      verifies: readSignedFileAt({ dir: m.state, name: RECEIPT, coreDir: s.coreDir }) !== null,
      root: receipt.root,
      files: receipt.files.map(({ from, to, sha256, length }) => ({ from, to, sha256, length })),
    },
    stamp: { path: stamp.path, status: classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status },
  });
}

/** One startup: register the folder, then touch it. Returns the state-moved event's reports, or null when none ran. */
function startup(s, m) {
  registerProject(s.coreDir, m.now);
  const touched = touchProject(s.coreDir, { root: m.now, harness: H, when: WHEN });
  const ev = touched.events.find((e) => e.kind === 'state-moved');
  if (!ev) return null;
  return {
    cache: ev.repointed.cache.status,
    pins: ev.repointed.pins.map((p) => p.status),
    receipts: ev.repointed.receipts.map(({ folder: _folder, ...r }) => r),
  };
}

function writeBackOldStamp(s, m) {
  writeFileSync(m.stampPath, m.oldStamp);
  assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'moved', 'precondition: the old stamp reads as moved');
}

/** The end state one clean moved run leaves, from its own sandbox. */
function cleanRunEndState() {
  const s = sandbox();
  try {
    const m = migratedMoved(s);
    assert.ok(startup(s, m), 'CORE\'s own move handling ran');
    return endState(s, m);
  } finally { s.cleanup(); }
}

test('one moved run carries the cache, metrics pin and receipt to the new path', () => {
  const s = sandbox();
  try {
    const m = migratedMoved(s);
    assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'moved', 'precondition: moved');
    const run = startup(s, m);
    assert.deepEqual(run, { cache: 'repointed', pins: ['repointed'], receipts: [{ status: 'repointed', count: m.receiptFiles }] });

    const end = endState(s, m);
    assert.deepEqual(end.registry, [{ path: '<BASE>/Projects/New', moved_from: '<BASE>/Projects/Old' }], 'one registry row, for the new path');
    assert.deepEqual(Object.keys(end.cache.files), ['<BASE>/Projects/New/notes.md']);
    assert.equal(end.pin.verifies, '<BASE>/Projects/New/_metrics');
    assert.equal(end.receipt.verifies, true);
    assert.equal(end.receipt.root, '<BASE>/Projects/New');
    for (const f of end.receipt.files) assert.ok(f.to.startsWith('<BASE>/Projects/New/'), `destination under the new path: ${f.to}`);
    assert.deepEqual(end.stamp, { path: '<BASE>/Projects/New', status: 'verified' });
  } finally { s.cleanup(); }
});

test('a moved run repeated with the old stamp written back reaches the same end state as one run', () => {
  const reference = cleanRunEndState();
  const s = sandbox();
  try {
    const m = migratedMoved(s);
    assert.ok(startup(s, m), 'CORE\'s own move handling ran');
    assert.deepEqual(endState(s, m), reference, 'after run 1');
    for (const n of [2, 3]) {
      writeBackOldStamp(s, m);
      const before = m.receiptBytes();
      const run = startup(s, m);
      assert.deepEqual(run, { cache: 'nothing-to-do', pins: ['already-current'], receipts: [{ status: 'already-current' }] }, `run ${n}`);
      assert.deepEqual(m.receiptBytes(), before, `run ${n}: receipt and its MAC are unchanged`);
      assert.deepEqual(endState(s, m), reference, `after run ${n}`);
    }
  } finally { s.cleanup(); }
});

/** Run `fn` while another session holds the project's close lock. */
function closeLockHeld(m, fn) {
  const lockFile = join(m.now, '_memories', '_close.lock');
  const lock = acquireFileLock(lockFile, { extra: { session_id: 'test-close' } });
  assert.ok(lock.ok, 'fixture: the close lock is held');
  try { return fn(); } finally { releaseFileLock(lockFile, lock.nonce); }
}

test('a receipt carry held by the close lock is carried by the next moved run', () => {
  const reference = cleanRunEndState();
  const s = sandbox();
  try {
    const m = migratedMoved(s);
    const touched = closeLockHeld(m, () => touchProject(s.coreDir, { root: m.now, harness: H, when: WHEN }));
    assert.equal(touched.events.some((e) => e.kind === 'state-moved'), false, 'no completed move is reported');
    const held = touched.events.find((e) => e.kind === 'state-move-incomplete');
    assert.deepEqual(held?.repointed.receipts.map(({ folder: _folder, ...r }) => r), [{ status: 'held', reason: 'lock-held' }]);
    assert.deepEqual(readFileSync(m.stampPath), m.oldStamp, 'the stamp still names the old folder');
    assert.equal(endState(s, m).receipt.root, '<BASE>/Projects/Old', 'the held receipt still names the old root');

    const run = startup(s, m);
    assert.deepEqual(run?.receipts, [{ status: 'repointed', count: m.receiptFiles }]);
    assert.deepEqual(endState(s, m), reference);
  } finally { s.cleanup(); }
});

test('a retry after a partial pass reports the finished pin and receipt already-current', () => {
  const reference = cleanRunEndState();
  const s = sandbox();
  try {
    const m = migratedMoved(s);
    const cacheLock = join(dirname(projectCachePath(m.now)), '.state-cache.lock');
    const touched = withFileLock(cacheLock, () => touchProject(s.coreDir, { root: m.now, harness: H, when: WHEN }));
    const first = touched.events.find((e) => e.kind === 'state-move-incomplete');
    assert.ok(first, 'a cache held on its lock leaves the move incomplete');
    assert.deepEqual(first.retry.map((r) => [r.step, r.reason]), [['cache', 'LOCK_HELD']]);
    assert.deepEqual(first.repointed.pins.map((p) => p.status), ['repointed']);
    assert.deepEqual(first.repointed.receipts.map((r) => r.status), ['repointed']);
    const run = startup(s, m);
    assert.deepEqual(run, { cache: 'repointed', pins: ['already-current'], receipts: [{ status: 'already-current' }] });
    assert.deepEqual(endState(s, m), reference);
  } finally { s.cleanup(); }
});

/** Startup's drift check, as the CLI runs it. */
function driftCheck(s, root) {
  const r = spawnSync(process.execPath, [MIGRATE, '--drift-check', '--root', root, '--harness', H, '--core-dir', s.coreDir], { encoding: 'utf8' });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* reported by the caller */ }
  return { status: r.status, json, out: r.stdout + r.stderr };
}

test('applyMigration on a moved project defers the receipt and returns moved-incomplete, writes the check record for the new root, and the following drift check finishes the move and exits 0', () => {
  const s = sandbox();
  try {
    const m = migratedMoved(s);
    const events = [];
    const inside = duringMigration(() => stateDir({ root: m.now, harness: H, coreDir: s.coreDir, forWrite: true, onEvent: (e) => events.push(e) }));
    assert.equal(inside.status, 'moved-incomplete');
    assert.equal(inside.dir, m.state, 'the project folder is handed back');
    const ev = events.find((e) => e.kind === 'state-move-incomplete');
    assert.deepEqual(ev?.repointed.receipts, [{ folder: m.state, status: 'deferred-in-migration' }]);
    assert.deepEqual(readFileSync(m.stampPath), m.oldStamp, 'the stamp still names the old folder');

    const applied = applyMigration({ root: m.now, harness: H, coreDir: s.coreDir, table: m.table });
    assert.equal(applied.status, 'nothing-to-migrate', JSON.stringify(applied));
    assert.deepEqual(readFileSync(m.stampPath), m.oldStamp, 'the migration leaves the stamp for a later pass');
    assert.equal(JSON.parse(m.receiptBytes()[0]).root, m.old, 'the receipt waits');
    const record = JSON.parse(readSignedFileAt({ dir: m.state, name: 'migration-check.json', coreDir: s.coreDir }));
    assert.equal(record.root, m.now, 'the check record is written for the new root');

    const drift = driftCheck(s, m.now);
    assert.equal(drift.status, 0, drift.out);
    assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'verified', 'the drift check finished the move');
    assert.equal(JSON.parse(m.receiptBytes()[0]).root, m.now, 'the receipt was carried');
  } finally { s.cleanup(); }
});

test('the migrate CLI\'s JSON carries the move events: --apply on a moved project names the deferred receipt, and the drift check that finishes the move says state-moved', () => {
  const s = sandbox();
  try {
    const m = migratedMoved(s);
    const r = spawnSync(process.execPath, [MIGRATE, '--apply', '--root', m.now, '--harness', H, '--core-dir', s.coreDir], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const applied = JSON.parse(r.stdout);
    assert.deepEqual(applied.events, [`state-move-incomplete (was ${m.old}) waiting on: receipt (deferred-in-migration)`]);

    const drift = driftCheck(s, m.now);
    assert.equal(drift.status, 0, drift.out);
    assert.deepEqual(drift.json.events, [`state-moved (was ${m.old})`]);

    const again = driftCheck(s, m.now);
    assert.equal(again.status, 0, again.out);
    assert.equal(again.json.events, undefined, 'a project with no move in progress carries no events');
  } finally { s.cleanup(); }
});

test('--drift-check with the close lock held by another session leaves the move incomplete, reports receipt-unverified naming the old root and exits 3; the next touch finishes the move', () => {
  const s = sandbox();
  try {
    const m = migratedMoved(s);
    const drift = closeLockHeld(m, () => driftCheck(s, m.now));
    assert.equal(drift.status, 3, drift.out);
    assert.equal(drift.json?.status, 'receipt-unverified');
    assert.ok(String(drift.json.problems[0]).includes(m.old), `the problem names the old root: ${drift.json.problems[0]}`);
    assert.deepEqual(readFileSync(m.stampPath), m.oldStamp, 'the stamp still names the old folder');
    const run = startup(s, m);
    assert.deepEqual(run?.receipts, [{ status: 'repointed', count: m.receiptFiles }], 'the next touch carries the receipt');
    assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'verified');
  } finally { s.cleanup(); }
});

test('a STATE_MOVE_CARRY_FAILED in the migration\'s record step appears as move_waiting, and the status is one --apply exits 0 on', () => {
  const s = sandbox();
  try {
    const m = migratedMoved(s);
    const mac = join(m.state, 'workspace.json.mac');
    const original = fs.renameSync;
    let hit = 0;
    fs.renameSync = (from, to, ...rest) => {
      if (to === mac && !hit++) throw Object.assign(new Error('synthetic write failure'), { code: 'EIO' });
      return original(from, to, ...rest);
    };
    syncBuiltinESMExports();
    let applied;
    try { applied = applyMigration({ root: m.now, harness: H, coreDir: s.coreDir, table: m.table }); }
    finally { fs.renameSync = original; syncBuiltinESMExports(); }
    assert.equal(hit, 1, 'fixture: the manifest re-sign was reached');
    assert.deepEqual(applied.move_waiting, { code: 'STATE_MOVE_CARRY_FAILED', file: 'workspace.json' });
    assert.equal(applied.status, 'nothing-to-migrate', 'not a blocked status, so the CLI exits 0');
    assert.deepEqual(readFileSync(m.stampPath), m.oldStamp, 'the stamp still names the old folder');
  } finally { s.cleanup(); }
});
