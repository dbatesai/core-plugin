import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync, renameSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerProject, touchProject } from '../../plugins/core/skills/core/scripts/index-registry.mjs';
import { applyMigration, buildManifest } from '../../plugins/core/skills/core/scripts/migrate-workspace-state.mjs';
import { readSignedFileAt, writePinSigned, readPinSigned, classifyStamp, stateDir, duringMigration, updateManifest, repointMovedState, stateLocations, readManifest, readRootBoundFileAt } from '../../plugins/core/skills/core/scripts/project-state.mjs';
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

/**
 * A project stamped at Projects/Old with nothing to migrate, renamed to Projects/New, and then given a
 * legacy workspace registered at the new path, by default with a metrics pin naming a folder inside it.
 * Its first migration runs at a moved project, so the metrics marker's state write and the manifest
 * update each make a moved pass of their own while the migration marker is down.
 */
function legacyRegisteredAfterMove(s, { pin = true } = {}) {
  const old = s.mk('Projects', 'Old');
  registerProject(s.coreDir, old);
  touchProject(s.coreDir, { root: old, harness: H, when: WHEN });
  // A manifest signed for the old folder gives the moved pass's re-sign a file to read.
  updateManifest({ root: old, harness: H, coreDir: s.coreDir, fields: { agent_name: 'Plover' } });

  const now = join(s.base, 'Projects', 'New');
  renameSync(old, now);
  registerProject(s.coreDir, now);
  const ws = join(s.coreDir, 'workspaces', 'legacy-new');
  mkdirSync(join(ws, 'metrics'), { recursive: true });
  writeFileSync(join(ws, 'workspace.json'), JSON.stringify({ workspace_id: 'legacy-new', agent_name: 'Plover' }));
  writeFileSync(join(ws, 'capability-history.jsonl'), '{"row":1}\n');
  if (pin) {
    writeFileSync(join(ws, 'metrics', 'storage-path.txt'), join(now, '_metrics'));
    mkdirSync(join(now, '_metrics'));
  }
  writeFileSync(join(s.coreDir, 'index.json'), JSON.stringify([{ workspace_id: 'legacy-new', name: 'legacy-new', path: now }], null, 2));
  const table = { version: 1, entries: { 'legacy-new': { harness: H, evidence: 'fixture' } } };
  writeFileSync(join(s.coreDir, 'migrate-harness-table.json'), JSON.stringify(table));

  const state = join(now, '_core', H);
  const stampPath = join(state, 'stamp');
  const verdict = classifyStamp({ root: now, harness: H, coreDir: s.coreDir });
  assert.deepEqual({ status: verdict.status, oldPath: verdict.oldPath }, { status: 'moved', oldPath: old }, 'fixture: the stamp reads as moved from the old folder');
  assert.equal(existsSync(join(state, RECEIPT)), false, 'fixture: no receipt at the new folder');
  assert.equal(existsSync(join(state, '.migrating')), false, 'fixture: no migration marker');
  const row = buildManifest({ coreDir: s.coreDir, table, applyHarness: H }).entries.find((e) => e.workspace_id === 'legacy-new');
  assert.deepEqual({ class: row?.class, path: row?.path }, { class: 'migrate', path: now }, 'fixture: the legacy row is migrated at the new folder');
  return { old, now, state, stampPath, oldStamp: readFileSync(stampPath), table, manifest: join(state, 'workspace.json'), marker: join(state, '.migrating'), via: join(state, 'move-via') };
}

/** applyMigration's outcome as a value: what it returned, or the code and file of what it threw. */
function migrationOutcome(s, m) {
  try {
    const r = applyMigration({ root: m.now, harness: H, coreDir: s.coreDir, table: m.table });
    return { returned: { status: r.status, code: r.code } };
  } catch (e) { return { threw: { code: e.code, file: e.file } }; }
}

/** The migrate CLI's --apply, with `--import` preloads. */
function applyCli(s, m, preloads = [], env = {}) {
  const r = spawnSync(process.execPath, [...preloads.flatMap((p) => ['--import', pathToFileURL(p).href]), MIGRATE, '--apply', '--root', m.now, '--harness', H, '--core-dir', s.coreDir],
    { encoding: 'utf8', env: { ...process.env, ...env } });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* not JSON: the failure went to stderr */ }
  return { status: r.status, json, stderr: r.stderr, out: r.stdout + r.stderr };
}

// Reads of the project's manifest fail with EIO while the migration marker is down. Each failed read
// is logged with whether the metrics marker's state write and the manifest re-sign are on its stack.
const MANIFEST_READ_FAULT = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const { FAULT_FILE, FAULT_MARKER, FAULT_LOG } = process.env;
const original = fs.readFileSync;
fs.readFileSync = (p, ...rest) => {
  if (p === FAULT_FILE && fs.existsSync(FAULT_MARKER)) {
    const stack = new Error('fault site').stack;
    fs.appendFileSync(FAULT_LOG, JSON.stringify({ markerPass: stack.includes('markMetricsEverExternal'), resign: stack.includes('rebindMovedControlFiles') }) + '\\n');
    throw Object.assign(new Error('synthetic read failure'), { code: 'EIO' });
  }
  return original(p, ...rest);
};
syncBuiltinESMExports();
`;

/** Install the manifest read fault in a sandbox; returns the preload path, its env, and a reader for its log. */
function manifestReadFault(s, m) {
  const preload = join(s.base, 'manifest-read-fault.mjs');
  const log = join(s.base, 'manifest-read-fault.log');
  writeFileSync(preload, MANIFEST_READ_FAULT);
  return { preload, env: { FAULT_FILE: m.manifest, FAULT_MARKER: m.marker, FAULT_LOG: log },
    hits: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []) };
}

/** Every failed read came from the metrics marker's moved pass, and one of them was the manifest re-sign. */
function assertFaultSites(hits) {
  assert.ok(hits.length > 0, 'fixture: the fault fired');
  assert.ok(hits.every((h) => h.markerPass), `fixture: every failed read is in the metrics marker's state write: ${JSON.stringify(hits)}`);
  assert.ok(hits.some((h) => h.resign), `fixture: the manifest re-sign was reached: ${JSON.stringify(hits)}`);
}

test('a carry failure in the metrics marker\'s moved pass leaves applyMigration as STATE_MOVE_CARRY_FAILED naming the file, not as a metrics-marker failure', async () => {
  const s = sandbox();
  try {
    const m = legacyRegisteredAfterMove(s);
    const fault = manifestReadFault(s, m);
    const saved = Object.fromEntries(Object.keys(fault.env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, fault.env);
    const original = fs.readFileSync;
    await import(pathToFileURL(fault.preload).href);
    let outcome;
    try { outcome = migrationOutcome(s, m); }
    finally {
      fs.readFileSync = original; syncBuiltinESMExports();
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    assertFaultSites(fault.hits());
    assert.deepEqual(outcome, { threw: { code: 'STATE_MOVE_CARRY_FAILED', file: 'workspace.json' } });
    assert.ok(existsSync(m.marker), 'the marker stays, as after a carry failure at the manifest update');
    assert.equal(existsSync(join(m.state, RECEIPT)), false, 'no receipt');
    assert.deepEqual(readFileSync(m.stampPath), m.oldStamp, 'the stamp still names the old folder');
  } finally { s.cleanup(); }
});

test('the migrate CLI exits 2 naming the file when the metrics marker\'s moved pass cannot carry it', () => {
  const s = sandbox();
  try {
    const m = legacyRegisteredAfterMove(s);
    const fault = manifestReadFault(s, m);
    const r = applyCli(s, m, [fault.preload], fault.env);
    assertFaultSites(fault.hits());
    assert.equal(r.json?.code, undefined, `no relabelled result: ${r.out}`);
    assert.equal(r.status, 2, r.out);
    assert.match(r.stderr, /could not carry workspace\.json: EIO/);
    assert.ok(existsSync(m.marker), 'the marker stays');
  } finally { s.cleanup(); }
});

test('at a moved project, a metrics marker that cannot be written still holds the migration as METRICS_MARKER_UNPERSISTED and the CLI exits 3', () => {
  const s = sandbox();
  try {
    const m = legacyRegisteredAfterMove(s);
    // A folder in the marker file's place makes its write fail after the moved pass has handed back the folder.
    mkdirSync(join(m.state, 'metrics-ever-external.txt'), { recursive: true });
    const r = applyCli(s, m);
    assert.equal(r.status, 3, r.out);
    assert.deepEqual({ status: r.json?.status, code: r.json?.code }, { status: 'legacy-held', code: 'METRICS_MARKER_UNPERSISTED' }, r.out);
    assert.ok(existsSync(m.marker), 'the marker stays');
    assert.equal(existsSync(join(m.state, RECEIPT)), false, 'no receipt');
  } finally { s.cleanup(); }
});

for (const pin of [true, false]) {
  const shape = pin ? 'with a metrics pin' : 'with no metrics pin';
  test(`a migration at a moved project, ${shape}, leaves the stamp for after the migration: every moved pass inside it defers the receipt, and the drift check finishes the move`, () => {
    const s = sandbox();
    try {
      const m = legacyRegisteredAfterMove(s, { pin });
      const events = [];
      const applied = applyMigration({ root: m.now, harness: H, coreDir: s.coreDir, table: m.table, onEvent: (e) => events.push(e) });
      assert.equal(applied.status, 'migrated', JSON.stringify(applied));
      assert.equal(applied.move_waiting, undefined);
      assert.deepEqual(readFileSync(m.stampPath), m.oldStamp, 'the stamp still names the old folder');
      assert.ok(existsSync(m.via), 'the move-via record is kept for the pass that finishes the move');
      assert.deepEqual(events.map((e) => e.kind), Array(4).fill('state-move-incomplete'), 'the two state writes, the manifest update and the check record each report a waiting move');
      for (const e of events) assert.deepEqual(e.retry.map((r) => [r.step, r.status]), [['receipt', 'deferred-in-migration']]);
      assert.equal(JSON.parse(readFileSync(join(m.state, RECEIPT), 'utf8')).root, m.now, 'the receipt is written for the new folder');
      assert.equal(existsSync(m.marker), false, 'the migration marker is removed');
      assert.equal(readManifest({ root: m.now, harness: H, coreDir: s.coreDir })?.project_id, 'legacy-new');

      const drift = driftCheck(s, m.now);
      assert.equal(drift.status, 0, drift.out);
      assert.deepEqual(drift.json.events, [`state-moved (was ${m.old})`]);
      assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'verified', 'the drift check finished the move');
      assert.equal(existsSync(m.via), false, 'the move-via record is retired');
    } finally { s.cleanup(); }
  });

  test(`the migrate CLI at a moved project, ${shape}: --apply reports the move waiting on the deferred receipt and leaves the stamp, and the drift check reports state-moved`, () => {
    const s = sandbox();
    try {
      const m = legacyRegisteredAfterMove(s, { pin });
      const r = applyCli(s, m);
      assert.equal(r.status, 0, r.out);
      assert.equal(r.json?.status, 'migrated', r.out);
      assert.deepEqual(r.json.events, [`state-move-incomplete (was ${m.old}) waiting on: receipt (deferred-in-migration)`]);
      assert.deepEqual(readFileSync(m.stampPath), m.oldStamp, 'the stamp still names the old folder');
      assert.ok(existsSync(m.via), 'the move-via record is kept');

      const drift = driftCheck(s, m.now);
      assert.equal(drift.status, 0, drift.out);
      assert.deepEqual(drift.json.events, [`state-moved (was ${m.old})`]);
      assert.equal(existsSync(m.via), false, 'the move-via record is retired');
    } finally { s.cleanup(); }
  });
}

test('outside a migration a project folder holding the migration marker stays off the state locations and its receipt is not looked at; inside one the receipt there defers', () => {
  const s = sandbox();
  try {
    const m = legacyRegisteredAfterMove(s, { pin: false });
    writeFileSync(m.marker, '');
    const listed = stateLocations({ root: m.now, harness: H, coreDir: s.coreDir });
    assert.equal(listed.locations.some((l) => l.kind === 'project'), false, 'the marked project folder is not listed');
    assert.ok(listed.problems.some((p) => p.what === m.state && /migration in progress/.test(p.reason)), JSON.stringify(listed.problems));

    const outside = repointMovedState({ root: m.now, harness: H, coreDir: s.coreDir, oldPath: m.old });
    assert.deepEqual(outside.receipts, [], 'outside a migration nothing is read from the fenced folder');
    assert.throws(() => stateDir({ root: m.now, harness: H, coreDir: s.coreDir, forWrite: true }), 'an ordinary write is still refused');
    assert.deepEqual(readFileSync(m.stampPath), m.oldStamp, 'the fenced stamp is not re-written');

    const inside = duringMigration(() => repointMovedState({ root: m.now, harness: H, coreDir: s.coreDir, oldPath: m.old }));
    assert.deepEqual(inside.receipts, [{ folder: m.state, status: 'deferred-in-migration' }]);
  } finally { s.cleanup(); }
});

/**
 * A first migration at Projects/Old stopped part-way, then the folder renamed to Projects/New and a legacy
 * workspace registered there. The first migration's metrics marker could not be written (a folder stood in
 * its place), so it left the migration marker down, the stamp naming the old folder, no receipt, and a
 * metrics pin in the project folder signed for the old folder. The new legacy workspace has a metrics pin
 * of its own only when `pin` is set. The resumed migration's first moved pass meets the marker.
 */
function interruptedThenMoved(s, { pin = true } = {}) {
  const old = s.mk('Projects', 'Old');
  s.mk('Projects', 'Old', '_metrics');
  const wsOld = join(s.coreDir, 'workspaces', 'legacy-old');
  mkdirSync(join(wsOld, 'metrics'), { recursive: true });
  writeFileSync(join(wsOld, 'workspace.json'), JSON.stringify({ workspace_id: 'legacy-old', agent_name: 'Plover' }));
  writeFileSync(join(wsOld, 'metrics', 'storage-path.txt'), join(old, '_metrics'));
  const rows = [{ workspace_id: 'legacy-old', name: 'legacy-old', path: old }];
  writeFileSync(join(s.coreDir, 'index.json'), JSON.stringify(rows, null, 2));
  const table = { version: 1, entries: { 'legacy-old': { harness: H, evidence: 'fixture' } } };
  writeFileSync(join(s.coreDir, 'migrate-harness-table.json'), JSON.stringify(table));
  registerProject(s.coreDir, old);
  touchProject(s.coreDir, { root: old, harness: H, when: WHEN });
  const obstruction = join(old, '_core', H, 'metrics-ever-external.txt');
  mkdirSync(obstruction, { recursive: true });
  const first = applyMigration({ root: old, harness: H, coreDir: s.coreDir, table });
  assert.deepEqual({ status: first.status, code: first.code }, { status: 'legacy-held', code: 'METRICS_MARKER_UNPERSISTED' }, 'fixture: the first migration stopped part-way');
  assert.equal(readPinSigned({ dir: join(old, '_core', H, 'metrics'), root: old, coreDir: s.coreDir }), join(old, '_metrics'), 'fixture: the stopped migration left a pin signed for the old folder');
  rmSync(obstruction, { recursive: true });

  const now = join(s.base, 'Projects', 'New');
  renameSync(old, now);
  registerProject(s.coreDir, now);
  const ws = join(s.coreDir, 'workspaces', 'legacy-new');
  mkdirSync(join(ws, 'metrics'), { recursive: true });
  writeFileSync(join(ws, 'workspace.json'), JSON.stringify({ workspace_id: 'legacy-new', agent_name: 'Plover' }));
  writeFileSync(join(ws, 'capability-history.jsonl'), '{"row":1}\n');
  if (pin) writeFileSync(join(ws, 'metrics', 'storage-path.txt'), join(now, '_metrics'));
  writeFileSync(join(s.coreDir, 'index.json'), JSON.stringify([...rows, { workspace_id: 'legacy-new', name: 'legacy-new', path: now }], null, 2));
  table.entries['legacy-new'] = { harness: H, evidence: 'fixture' };
  writeFileSync(join(s.coreDir, 'migrate-harness-table.json'), JSON.stringify(table));

  const state = join(now, '_core', H);
  const stampPath = join(state, 'stamp');
  const verdict = classifyStamp({ root: now, harness: H, coreDir: s.coreDir });
  assert.deepEqual({ status: verdict.status, oldPath: verdict.oldPath }, { status: 'moved', oldPath: old }, 'fixture: the stamp reads as moved from the old folder');
  assert.ok(existsSync(join(state, '.migrating')), 'fixture: the stopped migration\'s marker is down at the new folder');
  assert.equal(existsSync(join(state, RECEIPT)), false, 'fixture: no receipt at the new folder');
  assert.equal(readPinSigned({ dir: join(state, 'metrics'), root: old, coreDir: s.coreDir }), join(old, '_metrics'), 'fixture: the project folder\'s pin is signed for the old folder');
  const row = buildManifest({ coreDir: s.coreDir, table, applyHarness: H }).entries.find((e) => e.workspace_id === 'legacy-new');
  assert.deepEqual({ class: row?.class, path: row?.path }, { class: 'migrate', path: now }, 'fixture: the legacy row is migrated at the new folder');
  return { old, now, state, stampPath, oldStamp: readFileSync(stampPath), table, marker: join(state, '.migrating'), via: join(state, 'move-via') };
}

for (const pin of [true, false]) {
  const shape = pin ? 'with a metrics pin' : 'with no metrics pin';
  test(`a first migration stopped part-way and resumed after a move, ${shape}, leaves the stamp for after the migration; the old folder's pin is carried by the check record's pass once the marker is off, and the drift check finishes the move`, () => {
    const s = sandbox();
    try {
      const m = interruptedThenMoved(s, { pin });
      const events = [];
      const applied = applyMigration({ root: m.now, harness: H, coreDir: s.coreDir, table: m.table, onEvent: (e) => events.push(e) });
      assert.equal(applied.status, 'migrated', JSON.stringify(applied));
      assert.equal(applied.move_waiting, undefined);
      assert.deepEqual(readFileSync(m.stampPath), m.oldStamp, 'the stamp still names the old folder');
      assert.ok(existsSync(m.via), 'the move-via record is kept for the pass that finishes the move');
      assert.deepEqual(events.map((e) => e.kind), Array(4).fill('state-move-incomplete'), 'the two state writes, the manifest update and the check record each report a waiting move');
      for (const e of events) assert.deepEqual(e.retry.map((r) => [r.step, r.status]), [['receipt', 'deferred-in-migration']]);
      const pins = events.map((e) => e.repointed.pins.map((p) => [p.folder, p.status]));
      // A legacy pin is copied over the old one and signed for the new folder by the migration itself.
      assert.deepEqual(pins, [[], [], [], [[join(m.state, 'metrics'), pin ? 'already-current' : 'repointed']]],
        'the passes made with the marker down do not see the project folder\'s pin; the check record\'s pass does');
      assert.equal(readPinSigned({ dir: join(m.state, 'metrics'), root: m.now, coreDir: s.coreDir }), join(m.now, '_metrics'), 'the pin verifies for the new folder');
      assert.equal(JSON.parse(readFileSync(join(m.state, RECEIPT), 'utf8')).root, m.now, 'the receipt is written for the new folder');
      assert.equal(existsSync(m.marker), false, 'the migration marker is removed');

      const drift = driftCheck(s, m.now);
      assert.equal(drift.status, 0, drift.out);
      assert.deepEqual(drift.json.events, [`state-moved (was ${m.old})`]);
      assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'verified', 'the drift check finished the move');
      assert.equal(existsSync(m.via), false, 'the move-via record is retired');
    } finally { s.cleanup(); }
  });

  test(`the migrate CLI resuming a first migration after a move, ${shape}: --apply reports the move waiting on the deferred receipt and leaves the stamp, and the drift check reports state-moved`, () => {
    const s = sandbox();
    try {
      const m = interruptedThenMoved(s, { pin });
      const r = applyCli(s, m);
      assert.equal(r.status, 0, r.out);
      assert.equal(r.json?.status, 'migrated', r.out);
      assert.deepEqual(r.json.events, [`state-move-incomplete (was ${m.old}) waiting on: receipt (deferred-in-migration)`]);
      assert.deepEqual(readFileSync(m.stampPath), m.oldStamp, 'the stamp still names the old folder');
      assert.ok(existsSync(m.via), 'the move-via record is kept');

      const drift = driftCheck(s, m.now);
      assert.equal(drift.status, 0, drift.out);
      assert.deepEqual(drift.json.events, [`state-moved (was ${m.old})`]);
      assert.equal(existsSync(m.via), false, 'the move-via record is retired');
      assert.equal(readPinSigned({ dir: join(m.state, 'metrics'), root: m.now, coreDir: s.coreDir }), join(m.now, '_metrics'), 'the pin verifies for the new folder');
    } finally { s.cleanup(); }
  });
}

// ---------- a manifest read that fails on the read-only path to an already-carried record ----------

const WS = 'workspace.json';

/**
 * A migrated project moved, then written once with the cache lock held: the carry landed, the move-via
 * record lists the new folder and the manifest is signed for it, and the stamp still names the old
 * folder. The next moved pass reads the record and the manifest on its read-only path first.
 * `oldManifestMac` is the manifest's MAC as signed for the old folder, and `viaGen` the record's generation.
 */
function carriedThenHeld(s) {
  const m = migratedMoved(s);
  const manifest = join(m.state, WS);
  const via = join(m.state, 'move-via');
  const oldManifestMac = readFileSync(`${manifest}.mac`);
  assert.equal(readRootBoundFileAt({ dir: m.state, name: WS, root: m.now, oldPath: m.old, coreDir: s.coreDir })?.form, 'old-root', 'fixture: the manifest is signed for the old folder');
  const cacheLock = join(dirname(projectCachePath(m.now)), '.state-cache.lock');
  const touched = withFileLock(cacheLock, () => touchProject(s.coreDir, { root: m.now, harness: H, when: WHEN }));
  assert.ok(touched.events.some((e) => e.kind === 'state-move-incomplete'), 'fixture: the move waits on the cache');
  assert.deepEqual(readFileSync(m.stampPath), m.oldStamp, 'fixture: the stamp still names the old folder');
  const rec = JSON.parse(readFileSync(via, 'utf8'));
  assert.ok(rec.roots.includes(m.now), 'fixture: the record lists the new folder');
  assert.equal(readRootBoundFileAt({ dir: m.state, name: WS, root: m.now, coreDir: s.coreDir })?.form, 'bound', 'fixture: the manifest is signed for the new folder');
  return { ...m, manifest, via, viaGen: rec.gen, oldManifestMac };
}

/**
 * One moved pass (a write through stateDir) with reads of the manifest failing with EIO wherever
 * `failRead(site, reads)` says, and each MAC rename `dropMac` names lost. Returns the pass's outcome,
 * its events, every manifest read with whether it was on the read-only path (`fastPath`) or in the
 * re-sign (`resign`) and whether it failed, and how many times the move-via record was written.
 */
function movedPass(s, m, { failRead = () => false, dropMac = () => false } = {}) {
  const read = fs.readFileSync;
  const rename = fs.renameSync;
  const reads = [];
  let viaWrites = 0;
  fs.readFileSync = (p, ...rest) => {
    if (p === m.manifest) {
      const stack = new Error('fault site').stack;
      const site = { fastPath: stack.includes('carriedMoveVia'), resign: stack.includes('rebindMovedControlFiles') };
      const failed = Boolean(failRead(site, reads));
      reads.push({ ...site, failed });
      if (failed) throw Object.assign(new Error('synthetic read failure'), { code: 'EIO' });
    }
    return read(p, ...rest);
  };
  fs.renameSync = (from, to, ...rest) => {
    if (to === m.via) viaWrites++;
    if (dropMac(to)) { fs.unlinkSync(from); return undefined; }   // the write is lost: the old MAC stays beside the body
    return rename(from, to, ...rest);
  };
  syncBuiltinESMExports();
  const events = [];
  let outcome;
  try { outcome = { returned: stateDir({ root: m.now, harness: H, coreDir: s.coreDir, forWrite: true, onEvent: (e) => events.push(e) }) }; }
  catch (e) { outcome = { threw: e }; }
  finally { fs.readFileSync = read; fs.renameSync = rename; syncBuiltinESMExports(); }
  return { outcome, events, reads, viaWrites };
}

const viaGen = (m) => (existsSync(m.via) ? JSON.parse(readFileSync(m.via, 'utf8')).gen : null);

test('a manifest read that fails once on the read-only path falls back to the locked path, and the pass ends as a healthy one does with the manifest verifying for the new folder', () => {
  const healthy = (() => {
    const s = sandbox();
    try {
      const m = carriedThenHeld(s);
      const pass = movedPass(s, m);
      assert.equal(pass.viaWrites, 0, 'healthy: the record is used as found, not appended to');
      return { status: pass.outcome.returned?.status, kinds: pass.events.map((e) => e.kind), resigned: pass.events.map((e) => e.resigned), end: endState(s, m) };
    } finally { s.cleanup(); }
  })();
  assert.equal(healthy.status, 'moved', 'healthy: the pass finishes the move');

  const s = sandbox();
  try {
    const m = carriedThenHeld(s);
    const pass = movedPass(s, m, { failRead: (site, reads) => site.fastPath && reads.length === 0 });
    assert.deepEqual(pass.reads.filter((r) => r.failed), [{ fastPath: true, resign: false, failed: true }], 'fixture: only the first read failed, on the read-only path');
    assert.ok(pass.reads.some((r) => r.resign && !r.failed), 'the re-sign read the manifest after the failure');
    assert.equal(pass.viaWrites, 1, 'the locked path appended to the record');
    assert.equal(pass.outcome.threw, undefined, `no throw: ${pass.outcome.threw?.stack}`);
    assert.equal(pass.outcome.returned.status, healthy.status, 'the outcome matches the healthy pass');
    assert.deepEqual(pass.events.map((e) => e.kind), healthy.kinds);
    assert.deepEqual(pass.events.map((e) => e.resigned), healthy.resigned, 'the re-sign reports what it reports in the healthy pass');
    assert.equal(readRootBoundFileAt({ dir: m.state, name: WS, root: m.now, coreDir: s.coreDir })?.form, 'bound', 'the manifest verifies for the new folder');
    assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'verified');
    assert.equal(existsSync(m.via), false, 'the record is retired by the generation the locked path wrote');
    assert.deepEqual(endState(s, m), healthy.end, 'the end state matches the healthy pass');
  } finally { s.cleanup(); }
});

test('a manifest that cannot be read at all throws STATE_MOVE_CARRY_FAILED naming it, after the locked path has appended a fresh record generation; the stamp is not written and the record is not retired', () => {
  const s = sandbox();
  try {
    const m = carriedThenHeld(s);
    const pass = movedPass(s, m, { failRead: () => true });
    assert.ok(pass.reads.length > 0 && pass.reads.every((r) => r.failed), 'fixture: every manifest read failed');
    assert.ok(pass.reads.some((r) => r.fastPath), 'fixture: the read-only path read the manifest');
    assert.ok(pass.reads.some((r) => r.resign), 'fixture: the re-sign read the manifest');
    assert.equal(pass.outcome.returned, undefined, 'no result is returned');
    assert.deepEqual({ code: pass.outcome.threw?.code, file: pass.outcome.threw?.file, cause: pass.outcome.threw?.cause?.code },
      { code: 'STATE_MOVE_CARRY_FAILED', file: WS, cause: 'EIO' });
    assert.equal(pass.events.some((e) => e.kind === 'state-moved'), false, 'no completed move is reported');
    assert.deepEqual(readFileSync(m.stampPath), m.oldStamp, 'the stamp bytes are unchanged');
    assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'moved', 'the move is still pending');
    // Not a zero-write failure: the record was rewritten with a new generation before the re-sign failed.
    assert.equal(pass.viaWrites, 1, 'the locked path wrote the record once');
    assert.ok(existsSync(m.via), 'the record is not retired');
    assert.notEqual(viaGen(m), m.viaGen, 'the record holds a fresh generation');
    assert.ok(JSON.parse(readFileSync(m.via, 'utf8')).roots.includes(m.now), 'the record still lists the new folder');

    const again = movedPass(s, m);
    assert.equal(again.outcome.returned?.status, 'moved', 'a clean pass finishes the move');
    assert.equal(existsSync(m.via), false, 'and retires the record');
  } finally { s.cleanup(); }
});

test('after a failed read on the read-only path, a re-sign whose MAC does not read back throws STATE_MOVE_CARRY_FAILED; the stamp is not written, the record is not retired and the manifest stays signed for the old folder', () => {
  const s = sandbox();
  try {
    const m = carriedThenHeld(s);
    writeFileSync(`${m.manifest}.mac`, m.oldManifestMac);   // the manifest needs a re-sign again
    const pass = movedPass(s, m, { failRead: (site, reads) => site.fastPath && reads.length === 0, dropMac: (to) => to === `${m.manifest}.mac` });
    assert.deepEqual(pass.reads.filter((r) => r.failed), [{ fastPath: true, resign: false, failed: true }], 'fixture: only the first read failed, on the read-only path');
    assert.equal(pass.viaWrites, 1, 'the locked path appended to the record');
    assert.equal(pass.outcome.returned, undefined, 'no result is returned');
    assert.deepEqual({ code: pass.outcome.threw?.code, file: pass.outcome.threw?.file, cause: pass.outcome.threw?.cause?.code },
      { code: 'STATE_MOVE_CARRY_FAILED', file: WS, cause: 'MAC_READBACK' });
    assert.equal(pass.events.some((e) => e.kind === 'state-moved'), false, 'no completed move is reported');
    assert.deepEqual(readFileSync(m.stampPath), m.oldStamp, 'the stamp bytes are unchanged');
    assert.ok(existsSync(m.via), 'the record is not retired');
    assert.equal(readRootBoundFileAt({ dir: m.state, name: WS, root: m.now, oldPath: m.old, coreDir: s.coreDir })?.form, 'old-root', 'the manifest is not signed for the new folder');
  } finally { s.cleanup(); }
});
