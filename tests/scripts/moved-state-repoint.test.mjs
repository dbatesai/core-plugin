import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, realpathSync, renameSync, cpSync, chmodSync, statSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createHmac, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { registerProject, touchProject, settleState, recordBootstrap, readProjects, main as registryMain } from '../../plugins/core/skills/core/scripts/index-registry.mjs';
import { writePinSigned, readPinSigned, updateManifest, writeBootstrap, readInstallIdentity, classifyStamp, readManifest, rebindMovedControlFiles, writeSignedFile, readSignedFileAt, sortMoveSteps, stateDir, retireMoveVia } from '../../plugins/core/skills/core/scripts/project-state.mjs';
import { withFileLock, acquireFileLock, releaseFileLock } from '../../plugins/core/skills/core/scripts/file-lock.mjs';
import { checkMetricsDisclosure } from '../../plugins/core/skills/core/scripts/metrics-disclosure.mjs';
import { stampFile, hashText, readProjectCache, projectCachePath, repointMovedCache } from '../../plugins/core/skills/core/scripts/state-cache.mjs';

const H = 'claude-code';
const isWin = process.platform === 'win32';
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
const ENV = { CORE_HARNESS: H };

function sandbox() {
  const base = realpathSync(realpathSync.native(mkdtempSync(join(tmpdir(), 'moved-repoint-'))));
  const coreDir = join(base, 'home', '.core');
  mkdirSync(coreDir, { recursive: true });
  const mk = (...parts) => { const p = join(base, ...parts); mkdirSync(p, { recursive: true }); return p; };
  return { base, home: join(base, 'home'), coreDir, mk, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

/** Show the notice in `p` and return its project_id, so a move can be checked to keep both. */
function noticeSeen(s, p) {
  assert.equal(checkMetricsDisclosure({ projectDir: p, home: s.home, env: ENV }).shown, true, 'fixture: the notice is shown once');
  return readManifest({ root: p, harness: H, coreDir: s.coreDir }).project_id;
}

/** After a move, the project keeps its identity and the notice it has seen. */
function identityKept(s, now, projectId) {
  assert.equal(readManifest({ root: now, harness: H, coreDir: s.coreDir }).project_id, projectId, 'project_id is unchanged by the move');
  assert.equal(checkMetricsDisclosure({ projectDir: now, home: s.home, env: ENV }).shown, false, 'the notice is not shown again');
}

// A registered project with one stamped file and a signed metrics pin, as a few sessions would leave it.
function seeded(s, ...parts) {
  const p = s.mk(...parts);
  registerProject(s.coreDir, p);
  updateManifest({ root: p, harness: H, coreDir: s.coreDir, fields: { agent_name: 'Plover' } });
  const text = '# Project\n\nBudget: 40k\n';
  writeFileSync(join(p, 'PROJECT.md'), text);
  const out = stampFile(p, join(p, 'PROJECT.md'), hashText(text), 'test-writer', { now: '2026-09-01T10:00:00Z' });
  assert.equal(out.stamped, true);
  const meta = join(p, '_core', H, 'metrics');
  mkdirSync(meta, { recursive: true });
  mkdirSync(join(p, '_metrics'), { recursive: true });
  writePinSigned({ dir: meta, path: join(p, '_metrics'), root: p, coreDir: s.coreDir });
  assert.equal(readPinSigned({ dir: meta, root: p, coreDir: s.coreDir }), join(p, '_metrics'));
  return { p, text, meta };
}

test('a confirmed move carries the file baseline and the metrics pin to the new path, hashes and times unchanged', () => {
  const s = sandbox();
  try {
    const { p, text } = seeded(s, 'Projects', 'Old');
    const projectId = noticeSeen(s, p);
    const moved = join(s.base, 'Projects', 'New');
    renameSync(p, moved);
    registerProject(s.coreDir, moved);
    const r = touchProject(s.coreDir, { root: moved, harness: H });
    const ev = r.events.find((e) => e.kind === 'state-moved');
    assert.ok(ev, 'the move is reported');
    assert.equal(ev.repointed.cache.status, 'repointed');
    assert.equal(ev.repointed.cache.count, 1);
    identityKept(s, moved, projectId);

    const files = readProjectCache(moved).files;
    assert.deepEqual(Object.keys(files), [join(moved, 'PROJECT.md')], 'the old key is gone, the new one is present');
    const stamp = files[join(moved, 'PROJECT.md')];
    assert.equal(stamp.last_hash, hashText(text), 'hash kept');
    assert.equal(stamp.last_written, '2026-09-01T10:00:00Z', 'time kept: nothing was re-baselined');
    assert.equal(stamp.last_written_by, 'test-writer');

    const meta = join(moved, '_core', H, 'metrics');
    assert.equal(readPinSigned({ dir: meta, root: moved, coreDir: s.coreDir }), join(moved, '_metrics'), 'pin names the new folder');
    assert.ok(ev.repointed.pins.some((x) => x.status === 'repointed'));

    // An edit made before the next pass is still detected: the baseline hash is not the edited text's.
    const edited = text.replace('40k', '55k');
    assert.notEqual(hashText(edited), stamp.last_hash);
  } finally { s.cleanup(); }
});

test('the user-answered move (state-ask, accept-move) repoints the same two records', () => {
  const s = sandbox();
  try {
    const { p, text } = seeded(s, 'Drive', 'Projects', 'P');
    const projectId = noticeSeen(s, p);
    const here = join(s.base, 'P');
    renameSync(p, here);
    rmSync(join(s.base, 'Drive'), { recursive: true, force: true });
    registerProject(s.coreDir, here);
    const out = settleState(s.coreDir, { root: here, harness: H, decision: 'accept-move' });
    assert.equal(out.status, 'moved');
    assert.equal(out.changed, true);
    assert.deepEqual(out.permanent, []);
    identityKept(s, here, projectId);
    assert.equal(out.repointed.cache.status, 'repointed');
    const stamp = readProjectCache(here).files[join(here, 'PROJECT.md')];
    assert.equal(stamp.last_hash, hashText(text));
    assert.equal(readPinSigned({ dir: join(here, '_core', H, 'metrics'), root: here, coreDir: s.coreDir }), join(here, '_metrics'));
  } finally { s.cleanup(); }
});

test('a copied folder is not a move: the original keeps its records and the copy gets no baseline from them', () => {
  const s = sandbox();
  try {
    const { p } = seeded(s, 'Projects', 'Orig');
    const copy = join(s.base, 'Projects', 'Copy');
    cpSync(p, copy, { recursive: true });
    const origCache = readFileSync(projectCachePath(p), 'utf8');
    registerProject(s.coreDir, copy);
    const r = touchProject(s.coreDir, { root: copy, harness: H });
    assert.ok(r.events.some((e) => e.kind === 'state-copied'));
    assert.ok(!r.events.some((e) => e.kind === 'state-moved'));
    assert.equal(readFileSync(projectCachePath(p), 'utf8'), origCache, 'the original baseline is untouched');
    const copyKeys = Object.keys(readProjectCache(copy).files);
    assert.ok(!copyKeys.includes(join(copy, 'PROJECT.md')), 'the copy does not inherit a baseline for its own path');
    assert.equal(readPinSigned({ dir: join(copy, '_core', H, 'metrics'), root: copy, coreDir: s.coreDir }), null, 'the copy does not inherit the pin');
    assert.ok(existsSync(join(p, 'PROJECT.md')));
  } finally { s.cleanup(); }
});

test('a damaged baseline is held and left as found, and the move still completes', () => {
  const s = sandbox();
  try {
    const { p } = seeded(s, 'Projects', 'Old');
    writeFileSync(projectCachePath(p), '{ not json');
    const moved = join(s.base, 'Projects', 'New');
    renameSync(p, moved);
    registerProject(s.coreDir, moved);
    const r = touchProject(s.coreDir, { root: moved, harness: H });
    const ev = r.events.find((e) => e.kind === 'state-moved');
    assert.ok(ev, 'the move itself still goes through');
    assert.equal(ev.repointed.cache.status, 'held');
    assert.deepEqual(ev.permanent, [{ step: 'cache', status: 'held', count: 0, reason: 'cache-corrupt' }], 'the damaged baseline is named, not retried');
    assert.equal(readFileSync(projectCachePath(moved), 'utf8'), '{ not json', 'damaged bytes are kept, not rewritten');
  } finally { s.cleanup(); }
});

test('a pin that names a folder outside the old root is left as it was and reported', () => {
  const s = sandbox();
  try {
    const { p, meta } = seeded(s, 'Projects', 'Old');
    const elsewhere = s.mk('elsewhere', 'metrics');
    writePinSigned({ dir: meta, path: elsewhere, root: p, coreDir: s.coreDir });
    const moved = join(s.base, 'Projects', 'New');
    renameSync(p, moved);
    registerProject(s.coreDir, moved);
    const r = touchProject(s.coreDir, { root: moved, harness: H });
    const ev = r.events.find((e) => e.kind === 'state-moved');
    assert.ok(ev.repointed.pins.some((x) => x.status === 'left-outside-old-root'));
    assert.equal(readPinSigned({ dir: join(moved, '_core', H, 'metrics'), root: moved, coreDir: s.coreDir }), null, 'no pin is invented for the new root');
  } finally { s.cleanup(); }
});

// ---------- the manifest and bootstrap record follow a move ----------

const WS = 'workspace.json';
const BOOT = 'last-bootstrap.json';

/** The MAC of `name` signed together with `root`: HMAC-SHA256 over the JSON array ['core-signed-state-file-v1', name, root, base64(bytes)]. */
function boundMac(coreDir, name, bytes, root) {
  const { secret } = readInstallIdentity({ coreDir });
  return createHmac('sha256', secret).update(JSON.stringify(['core-signed-state-file-v1', name, root, Buffer.from(bytes).toString('base64')])).digest('hex');
}

/** Sign `name` in `dir` for `root`, keeping its body. */
function bindTo(coreDir, dir, name, root) {
  const file = join(dir, name);
  writeFileSync(`${file}.mac`, boundMac(coreDir, name, readFileSync(file), root) + '\n');
}

/** Sign `name` in `dir` path-free, the form that reads as legacy, keeping its body. */
function unbind(coreDir, dir, name) {
  const file = join(dir, name);
  const { secret } = readInstallIdentity({ coreDir });
  writeFileSync(`${file}.mac`, createHmac('sha256', secret).update(JSON.stringify([name, readFileSync(file).toString('base64')])).digest('hex') + '\n');
}

/** The body and MAC of `name` in a project's state, as bytes on disk. */
function pair(root, name) {
  const file = join(root, '_core', H, name);
  return { body: readFileSync(file), mac: readFileSync(`${file}.mac`, 'utf8').trim() };
}

/** A seeded project whose manifest and bootstrap record are signed for its root. */
function seededBound(s, ...parts) {
  const seed = seeded(s, ...parts);
  writeBootstrap({ root: seed.p, harness: H, coreDir: s.coreDir, record: { session_started_at: null, bootstrap_completed_at: new Date(0).toISOString() } });
  const dir = join(seed.p, '_core', H);
  for (const name of [WS, BOOT]) bindTo(s.coreDir, dir, name, seed.p);
  return seed;
}

/** A bound project moved within its parent and registered at the new path, ready for its first write there. */
function movedBound(s) {
  const { p } = seededBound(s, 'Projects', 'Old');
  const now = join(s.base, 'Projects', 'New');
  renameSync(p, now);
  registerProject(s.coreDir, now);
  const dir = join(now, '_core', H);
  return { p, now, dir, stamp: join(dir, 'stamp'), stampBytes: readFileSync(join(dir, 'stamp')) };
}

/** Run `fn` with `fs.renameSync` replaced by `patched(original, from, to)`, as every module importing node:fs sees it. */
function withRename(patched, fn) {
  const original = fs.renameSync;
  fs.renameSync = (from, to, ...rest) => patched(original, from, to, ...rest);
  syncBuiltinESMExports();
  try { return fn(); }
  finally { fs.renameSync = original; syncBuiltinESMExports(); }
}

/** Run `fn` with `fs.readFileSync` replaced by `patched(original, path, ...rest)`. */
function withReadFile(patched, fn) {
  const original = fs.readFileSync;
  fs.readFileSync = (path, ...rest) => patched(original, path, ...rest);
  syncBuiltinESMExports();
  try { return fn(); }
  finally { fs.readFileSync = original; syncBuiltinESMExports(); }
}

/** The error `fn` throws, or null. */
function thrown(fn) {
  try { fn(); return null; } catch (e) { return e; }
}

const eio = () => Object.assign(new Error('synthetic write failure'), { code: 'EIO' });

/** Nothing in the harness folder was set aside, and no manifest was replaced as unverified. */
function nothingSetAside(dir) {
  assert.equal(existsSync(join(dir, 'superseded')), false, 'nothing is set aside');
  assert.deepEqual(readdirSync(dir).filter((n) => n.includes('.unverified-')), [], 'no manifest is set aside as unverified');
}

/** After the failed pass, a clean pass finishes the move and leaves both files signed for the new root. */
function cleanRerunFinishes(s, now) {
  const again = touchProject(s.coreDir, { root: now, harness: H });
  assert.ok(again.events.some((e) => e.kind === 'state-moved'), 'the next pass finishes the move');
  assert.equal(classifyStamp({ root: now, harness: H, coreDir: s.coreDir }).status, 'verified');
  for (const name of [WS, BOOT]) {
    const { body, mac } = pair(now, name);
    assert.equal(mac, boundMac(s.coreDir, name, body, now), `${name} is signed for the new root`);
  }
}

/** Run a move through `run` and check both files were re-signed for `now` before the stamp, bodies unchanged. Returns the paths read for the manifest. */
function resignedBeforeStamp(s, now, run) {
  const dir = join(now, '_core', H);
  const before = { [WS]: pair(now, WS).body, [BOOT]: pair(now, BOOT).body };
  const renamedTo = [];
  const manifestReads = [];
  const out = withRename((rename, from, to, ...rest) => { renamedTo.push(String(to)); return rename(from, to, ...rest); },
    () => withReadFile((read, path, ...rest) => {
      if (String(path).endsWith(WS)) manifestReads.push(String(path));
      return read(path, ...rest);
    }, run));
  const macAt = [WS, BOOT].map((name) => renamedTo.indexOf(join(dir, `${name}.mac`)));
  assert.ok(macAt.every((i) => i >= 0), 'both MAC files were rewritten');
  const stampAt = renamedTo.indexOf(join(dir, 'stamp'));
  assert.ok(stampAt > Math.max(...macAt), 'the stamp is written after both re-signs');
  for (const name of [WS, BOOT]) {
    const { body, mac } = pair(now, name);
    assert.deepEqual(body, before[name], `${name}: the body bytes are unchanged`);
    assert.equal(mac, boundMac(s.coreDir, name, body, now), `${name} is signed for the new root`);
  }
  assert.equal(classifyStamp({ root: now, harness: H, coreDir: s.coreDir }).status, 'verified');
  return { out, manifestReads };
}

test('a move re-signs a manifest and bootstrap record bound to the old root before the stamp; the body bytes are unchanged', () => {
  const s = sandbox();
  try {
    const m = movedBound(s);
    const { out } = resignedBeforeStamp(s, m.now, () => touchProject(s.coreDir, { root: m.now, harness: H }));
    const ev = out.events.find((e) => e.kind === 'state-moved');
    assert.deepEqual(ev.resigned, [{ name: WS, status: 're-signed' }, { name: BOOT, status: 're-signed' }]);
  } finally { s.cleanup(); }
});

test('accept-move re-signs a manifest and bootstrap record bound to the old root before the stamp, reading them back at the project folder', () => {
  const s = sandbox();
  try {
    const { p } = seededBound(s, 'Drive', 'Projects', 'P');
    const here = join(s.base, 'P');
    renameSync(p, here);
    rmSync(join(s.base, 'Drive'), { recursive: true, force: true });
    registerProject(s.coreDir, here);
    assert.equal(classifyStamp({ root: here, harness: H, coreDir: s.coreDir }).status, 'ask', 'precondition: the question is asked');
    const { out, manifestReads } = resignedBeforeStamp(s, here, () => settleState(s.coreDir, { root: here, harness: H, decision: 'accept-move' }));
    assert.equal(out.changed, true);
    assert.deepEqual(out.resigned, [{ name: WS, status: 're-signed' }, { name: BOOT, status: 're-signed' }]);
    assert.ok(manifestReads.length > 0, 'the manifest was read back');
    for (const f of manifestReads) assert.equal(f, join(here, '_core', H, WS), 'every read of the manifest is the project folder\'s copy, not the machine-local one');
  } finally { s.cleanup(); }
});

test('accept-move whose re-sign fails throws STATE_MOVE_CARRY_FAILED, and the verdict stays ask', () => {
  const s = sandbox();
  try {
    const { p } = seededBound(s, 'Drive', 'Projects', 'P');
    const here = join(s.base, 'P');
    renameSync(p, here);
    rmSync(join(s.base, 'Drive'), { recursive: true, force: true });
    registerProject(s.coreDir, here);
    const stamp = join(here, '_core', H, 'stamp');
    const stampBytes = readFileSync(stamp);
    const mac = join(here, '_core', H, `${WS}.mac`);
    let failed = 0;
    const err = thrown(() => withRename((rename, from, to, ...rest) => {
      if (to === mac && !failed++) throw eio();
      return rename(from, to, ...rest);
    }, () => settleState(s.coreDir, { root: here, harness: H, decision: 'accept-move' })));
    assert.equal(err?.code, 'STATE_MOVE_CARRY_FAILED');
    assert.equal(err.file, WS);
    assert.deepEqual(readFileSync(stamp), stampBytes, 'the stamp is unchanged');
    assert.equal(classifyStamp({ root: here, harness: H, coreDir: s.coreDir }).status, 'ask', 'the person is asked again');
    const rows = JSON.parse(readFileSync(join(s.coreDir, 'projects.json'), 'utf8'));
    assert.ok(rows.some((e) => e.path === p), 'the registry row still names the old path');
  } finally { s.cleanup(); }
});

test('a pair already bound for the new root is skipped without taking its lock', () => {
  const s = sandbox();
  try {
    const { p } = seededBound(s, 'Projects', 'Old');
    const now = join(s.base, 'Projects', 'New');
    renameSync(p, now);
    registerProject(s.coreDir, now);
    const dir = join(now, '_core', H);
    for (const name of [WS, BOOT]) bindTo(s.coreDir, dir, name, now);
    const locks = () => readdirSync(dir).filter((n) => n.startsWith(`${WS}.lock`) || n.startsWith(`${BOOT}.lock`)).sort();
    const locksBefore = locks();
    const macs = { [WS]: pair(now, WS).mac, [BOOT]: pair(now, BOOT).mac };
    const r = touchProject(s.coreDir, { root: now, harness: H });
    const ev = r.events.find((e) => e.kind === 'state-moved');
    assert.deepEqual(ev.resigned, [{ name: WS, status: 'already-current' }, { name: BOOT, status: 'already-current' }]);
    assert.deepEqual(locks(), locksBefore, 'no lock generation was created for either file');
    for (const name of [WS, BOOT]) assert.equal(pair(now, name).mac, macs[name], `${name}: the MAC is not rewritten`);
  } finally { s.cleanup(); }
});

for (const [label, name, how] of [
  ['the manifest MAC write fails', WS, 'throw'],
  ['the bootstrap record MAC write fails', BOOT, 'throw'],
  ['the manifest MAC does not read back as written', WS, 'drop'],
]) {
  test(`a move whose re-sign fails (${label}) throws STATE_MOVE_CARRY_FAILED naming the file and leaves the stamp; a clean rerun finishes`, () => {
    const s = sandbox();
    try {
      const m = movedBound(s);
      const mac = join(m.dir, `${name}.mac`);
      let hit = 0;
      const err = thrown(() => withRename((rename, from, to, ...rest) => {
        if (to === mac && !hit++) {
          if (how === 'throw') throw eio();
          fs.unlinkSync(from);   // the write is lost: the old MAC stays beside the body
          return undefined;
        }
        return rename(from, to, ...rest);
      }, () => touchProject(s.coreDir, { root: m.now, harness: H })));
      assert.equal(hit, 1, 'fixture: the MAC write was reached');
      assert.equal(err?.code, 'STATE_MOVE_CARRY_FAILED');
      assert.equal(err.file, name);
      assert.deepEqual(readFileSync(m.stamp), m.stampBytes, 'the stamp bytes are unchanged');
      assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'moved', 'the move is still pending');
      nothingSetAside(m.dir);
      cleanRerunFinishes(s, m.now);
    } finally { s.cleanup(); }
  });
}

test('a re-sign whose lock cannot be released after a good write still commits the move and names the lock', () => {
  const s = sandbox();
  try {
    const m = movedBound(s);
    const wsFile = join(m.dir, WS);
    const projectId = JSON.parse(pair(m.now, WS).body).project_id;
    let failed = 0;
    const r = withRename((rename, from, to, ...rest) => {
      if (String(from).startsWith(`${wsFile}.lock.g`) && String(to).endsWith('.done') && !failed++) throw eio();
      return rename(from, to, ...rest);
    }, () => touchProject(s.coreDir, { root: m.now, harness: H }));
    assert.equal(failed, 1, 'fixture: the manifest lock release was reached');
    const ev = r.events.find((e) => e.kind === 'state-moved');
    assert.ok(ev, 'the move is reported');
    assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'verified', 'the stamp advanced');
    assert.deepEqual(ev.resigned, [
      { name: WS, status: 're-signed', lock: `release-failed: ${wsFile}.lock` },
      { name: BOOT, status: 're-signed' },
    ]);
    const { body, mac } = pair(m.now, WS);
    assert.equal(JSON.parse(body).project_id, projectId, 'the project keeps its identity');
    assert.equal(mac, boundMac(s.coreDir, WS, body, m.now));
    nothingSetAside(m.dir);
  } finally { s.cleanup(); }
});

test('a stamp write that fails before it lands throws STATE_MOVE_CARRY_FAILED naming the stamp; one that fails after it lands counts as committed', () => {
  const s = sandbox();
  try {
    const m = movedBound(s);
    let hit = 0;
    const err = thrown(() => withRename((rename, from, to, ...rest) => {
      if (to === m.stamp && !hit++) throw eio();
      return rename(from, to, ...rest);
    }, () => touchProject(s.coreDir, { root: m.now, harness: H })));
    assert.equal(hit, 1, 'fixture: the stamp write was reached');
    assert.equal(err?.code, 'STATE_MOVE_CARRY_FAILED');
    assert.equal(err.file, 'stamp');
    assert.deepEqual(readFileSync(m.stamp), m.stampBytes, 'the stamp bytes are unchanged');
    assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'moved');
    nothingSetAside(m.dir);
  } finally { s.cleanup(); }
  const s2 = sandbox();
  try {
    const m = movedBound(s2);
    let hit = 0;
    const r = withRename((rename, from, to, ...rest) => {
      if (to === m.stamp && !hit++) { rename(from, to, ...rest); throw eio(); }
      return rename(from, to, ...rest);
    }, () => touchProject(s2.coreDir, { root: m.now, harness: H }));
    assert.equal(hit, 1, 'fixture: the stamp write was reached');
    assert.ok(r.events.some((e) => e.kind === 'state-moved'), 'the landed stamp is the commit');
    assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s2.coreDir }).status, 'verified');
    nothingSetAside(m.dir);
  } finally { s2.cleanup(); }
});

test('a move with a path-free manifest and no bootstrap record completes and leaves both as they were', () => {
  const s = sandbox();
  try {
    const { p } = seeded(s, 'Projects', 'Old');
    unbind(s.coreDir, join(p, '_core', H), WS);
    const before = pair(p, WS);
    const now = join(s.base, 'Projects', 'New');
    renameSync(p, now);
    registerProject(s.coreDir, now);
    const r = touchProject(s.coreDir, { root: now, harness: H });
    const ev = r.events.find((e) => e.kind === 'state-moved');
    assert.ok(ev, 'the move completes');
    assert.deepEqual(ev.resigned, [{ name: WS, status: 'legacy' }, { name: BOOT, status: 'absent' }]);
    assert.deepEqual(pair(now, WS), before, 'the path-free manifest is not re-signed');
    assert.equal(existsSync(join(now, '_core', H, BOOT)), false);
    assert.equal(classifyStamp({ root: now, harness: H, coreDir: s.coreDir }).status, 'verified');
  } finally { s.cleanup(); }
});

// ---------- a control file that cannot be read ----------

/** Turn the bootstrap record in `dir` into a folder of the same name; its old MAC stays beside it. */
function bootstrapAsFolder(dir) {
  const file = join(dir, BOOT);
  rmSync(file);
  mkdirSync(file);
  return file;
}

test('a moved project whose bootstrap record is a folder completes the move and reports the record unreadable', () => {
  const s = sandbox();
  try {
    const m = movedBound(s);
    const boot = bootstrapAsFolder(m.dir);
    const r = touchProject(s.coreDir, { root: m.now, harness: H });
    const ev = r.events.find((e) => e.kind === 'state-moved');
    assert.ok(ev, 'the move completes');
    assert.deepEqual(ev.resigned, [{ name: WS, status: 're-signed' }, { name: BOOT, status: 'unreadable', code: 'EISDIR' }]);
    assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'verified', 'the stamp advanced');
    assert.ok(statSync(boot).isDirectory(), 'the folder is left as found');
    const { body, mac } = pair(m.now, WS);
    assert.equal(mac, boundMac(s.coreDir, WS, body, m.now), 'the readable manifest is signed for the new root');
    nothingSetAside(m.dir);
  } finally { s.cleanup(); }
});

test('a moved project whose bootstrap record cannot be opened (mode 000) completes the move and reports the record unreadable', { skip: isWin ? 'file modes do not restrict reads on Windows' : false }, (t) => {
  const s = sandbox();
  let boot = null;
  try {
    const m = movedBound(s);
    boot = join(m.dir, BOOT);
    chmodSync(boot, 0o000);
    if (isRoot || thrown(() => readFileSync(boot)) === null) return t.skip('mode 000 does not stop this user reading the file');
    const r = touchProject(s.coreDir, { root: m.now, harness: H });
    const ev = r.events.find((e) => e.kind === 'state-moved');
    assert.ok(ev, 'the move completes');
    assert.deepEqual(ev.resigned, [{ name: WS, status: 're-signed' }, { name: BOOT, status: 'unreadable', code: 'EACCES' }]);
    assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'verified', 'the stamp advanced');
    nothingSetAside(m.dir);
  } finally { if (boot) try { chmodSync(boot, 0o644); } catch { /* gone */ } s.cleanup(); }
});

test('a bootstrap record that turns unreadable between the first look and the locked re-read is reported unreadable, and the move completes', () => {
  const s = sandbox();
  try {
    const m = movedBound(s);
    const boot = join(m.dir, BOOT);
    let reads = 0;
    const r = withReadFile((read, path, ...rest) => {
      if (String(path) === boot && ++reads === 2) throw Object.assign(new Error('synthetic permission failure'), { code: 'EACCES' });
      return read(path, ...rest);
    }, () => touchProject(s.coreDir, { root: m.now, harness: H }));
    assert.ok(reads >= 2, 'fixture: the locked re-read was reached');
    const ev = r.events.find((e) => e.kind === 'state-moved');
    assert.ok(ev, 'the move completes');
    assert.deepEqual(ev.resigned, [{ name: WS, status: 're-signed' }, { name: BOOT, status: 'unreadable', code: 'EACCES' }]);
    assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'verified', 'the stamp advanced');
    nothingSetAside(m.dir);
  } finally { s.cleanup(); }
});

test('a control file whose lock is held throws STATE_MOVE_CARRY_FAILED and leaves the stamp; the move finishes once the lock is free', () => {
  const s = sandbox();
  try {
    const m = movedBound(s);
    const err = withFileLock(join(m.dir, `${WS}.lock`), () => thrown(() => touchProject(s.coreDir, { root: m.now, harness: H })));
    assert.equal(err?.code, 'STATE_MOVE_CARRY_FAILED');
    assert.equal(err.file, WS);
    assert.equal(err.cause?.code, 'LOCK_HELD');
    assert.deepEqual(readFileSync(m.stamp), m.stampBytes, 'the stamp bytes are unchanged');
    assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'moved', 'the move is still pending');
    assert.deepEqual(readProjects(s.coreDir).map((e) => e.path), [m.now], 'the registry row moved before the re-sign');
    nothingSetAside(m.dir);
    cleanRerunFinishes(s, m.now);
  } finally { s.cleanup(); }
});

test('a control file whose read fails with EIO throws STATE_MOVE_CARRY_FAILED and leaves the stamp; a clean rerun finishes', () => {
  const s = sandbox();
  try {
    const m = movedBound(s);
    const boot = join(m.dir, BOOT);
    let hit = 0;
    const err = thrown(() => withReadFile((read, path, ...rest) => {
      if (String(path) === boot && !hit++) throw eio();
      return read(path, ...rest);
    }, () => touchProject(s.coreDir, { root: m.now, harness: H })));
    assert.equal(hit, 1, 'fixture: the bootstrap record read was reached');
    assert.equal(err?.code, 'STATE_MOVE_CARRY_FAILED');
    assert.equal(err.file, BOOT);
    assert.deepEqual(readFileSync(m.stamp), m.stampBytes, 'the stamp bytes are unchanged');
    assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'moved', 'the move is still pending');
    cleanRerunFinishes(s, m.now);
  } finally { s.cleanup(); }
});

// ---------- the re-sign signs the canonical spelling of the root ----------

test('a re-sign given a non-canonical spelling of the new root signs and reads back for the canonical root', () => {
  const s = sandbox();
  try {
    const m = movedBound(s);
    const { oldPath } = classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir });
    assert.equal(oldPath, m.p, 'precondition: the stamp names the old path');
    const out = rebindMovedControlFiles({ real: m.now + sep, harness: H, oldPath, coreDir: s.coreDir });
    assert.deepEqual(out, [{ name: WS, status: 're-signed' }, { name: BOOT, status: 're-signed' }]);
    for (const name of [WS, BOOT]) {
      const { body, mac } = pair(m.now, name);
      assert.equal(mac, boundMac(s.coreDir, name, body, m.now), `${name} is signed for the canonical root`);
    }
  } finally { s.cleanup(); }
});

// ---------- the re-sign is confirmed only by the bound form ----------

test('a re-sign that reads back as a path-free MAC over the same body throws STATE_MOVE_CARRY_FAILED and leaves the stamp', () => {
  const s = sandbox();
  try {
    const m = movedBound(s);
    const mac = join(m.dir, `${WS}.mac`);
    const { secret } = readInstallIdentity({ coreDir: s.coreDir });
    const pathFree = createHmac('sha256', secret).update(JSON.stringify([WS, readFileSync(join(m.dir, WS)).toString('base64')])).digest('hex');
    let hit = 0;
    const err = thrown(() => withRename((rename, from, to, ...rest) => {
      if (to === mac && !hit++) {
        fs.unlinkSync(from);
        writeFileSync(to, pathFree + '\n');   // the sidecar lands holding the path-free MAC of the same body
        return undefined;
      }
      return rename(from, to, ...rest);
    }, () => touchProject(s.coreDir, { root: m.now, harness: H })));
    assert.equal(hit, 1, 'fixture: the MAC write was reached');
    assert.equal(err?.code, 'STATE_MOVE_CARRY_FAILED');
    assert.equal(err.file, WS);
    assert.equal(err.cause?.code, 'MAC_READBACK');
    assert.deepEqual(readFileSync(m.stamp), m.stampBytes, 'the stamp bytes are unchanged');
    assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'moved', 'the move is still pending');
    nothingSetAside(m.dir);
  } finally { s.cleanup(); }
});

// ---------- a carry that did not finish, then another move ----------

const VIA = 'move-via';

/** A move-via record as the carry writes it: HMAC-SHA256 over ['core-move-via-v1', from, roots, gen]. */
function viaRecord(coreDir, from, roots, gen = randomBytes(8).toString('hex')) {
  const { secret } = readInstallIdentity({ coreDir });
  return { from, roots, gen, mac: createHmac('sha256', secret).update(JSON.stringify(['core-move-via-v1', from, roots, gen])).digest('hex') };
}
const writeVia = (dir, rec) => writeFileSync(join(dir, VIA), JSON.stringify(rec) + '\n');
const readVia = (dir) => { try { return JSON.parse(readFileSync(join(dir, VIA), 'utf8')); } catch { return null; } };

/** Run `fn` with `fs.unlinkSync` replaced by `patched(original, path, ...rest)`. */
function withUnlink(patched, fn) {
  const original = fs.unlinkSync;
  fs.unlinkSync = (path, ...rest) => patched(original, path, ...rest);
  syncBuiltinESMExports();
  try { return fn(); }
  finally { fs.unlinkSync = original; syncBuiltinESMExports(); }
}

/** Run `fn` with the first rename onto `target` failing; returns the error `fn` throws and whether the rename was reached. */
function failingRename(target, fn) {
  let hit = 0;
  const err = thrown(() => withRename((rename, from, to, ...rest) => {
    if (to === target && !hit++) throw eio();
    return rename(from, to, ...rest);
  }, fn));
  return { err, hit };
}

/** Move `from` to `to` and run the first write there with the MAC write for `name` failing: the carry stops before the stamp. */
function failedHop(s, from, to, name) {
  renameSync(from, to);
  registerProject(s.coreDir, to);
  const { err, hit } = failingRename(join(to, '_core', H, `${name}.mac`), () => touchProject(s.coreDir, { root: to, harness: H }));
  assert.equal(hit, 1, `fixture: the ${name} re-sign was reached at ${to}`);
  assert.equal(err?.code, 'STATE_MOVE_CARRY_FAILED');
  assert.equal(err.file, name);
}

/** Copy `name` and its MAC from project `q` into `dir`. */
function copyPair(q, dir, name) {
  for (const n of [name, `${name}.mac`]) cpSync(join(q, '_core', H, n), join(dir, n));
}

test('a move whose bootstrap re-sign failed, then a second move, keeps the manifest signed for the root the first move reached', () => {
  const s = sandbox();
  try {
    const { p } = seededBound(s, 'Projects', 'A');
    const projectId = noticeSeen(s, p);
    const b = join(s.base, 'Projects', 'B');
    failedHop(s, p, b, BOOT);
    const c = join(s.base, 'Projects', 'C');
    renameSync(b, c);
    registerProject(s.coreDir, c);
    touchProject(s.coreDir, { root: c, harness: H });
    assert.equal(readManifest({ root: c, harness: H, coreDir: s.coreDir })?.project_id, projectId, 'the manifest is read at the new root with its project_id');
    recordBootstrap(s.coreDir, { root: c, harness: H, sessionStartedAt: null });
    nothingSetAside(join(c, '_core', H));
    identityKept(s, c, projectId);
    assert.equal(existsSync(join(c, '_core', H, VIA)), false, 'the record is retired once the stamp lands');
  } finally { s.cleanup(); }
});

test('the same two hops through accept-move keep the manifest', () => {
  const s = sandbox();
  try {
    const { p } = seededBound(s, 'Drive', 'Projects', 'P');
    const projectId = noticeSeen(s, p);
    const b = join(s.base, 'B');
    renameSync(p, b);
    rmSync(join(s.base, 'Drive'), { recursive: true, force: true });
    registerProject(s.coreDir, b);
    const first = failingRename(join(b, '_core', H, `${BOOT}.mac`), () => settleState(s.coreDir, { root: b, harness: H, decision: 'accept-move' }));
    assert.equal(first.hit, 1, 'fixture: the bootstrap re-sign was reached');
    assert.equal(first.err?.code, 'STATE_MOVE_CARRY_FAILED');
    const c = join(s.base, 'C');
    renameSync(b, c);
    registerProject(s.coreDir, c);
    assert.equal(classifyStamp({ root: c, harness: H, coreDir: s.coreDir }).status, 'ask', 'precondition: the question is asked again');
    settleState(s.coreDir, { root: c, harness: H, decision: 'accept-move' });
    assert.equal(readManifest({ root: c, harness: H, coreDir: s.coreDir })?.project_id, projectId, 'the manifest is read at the new root with its project_id');
    recordBootstrap(s.coreDir, { root: c, harness: H, sessionStartedAt: null });
    nothingSetAside(join(c, '_core', H));
    identityKept(s, c, projectId);
  } finally { s.cleanup(); }
});

test('a stamp write that fails after both re-signs, then a second move: both files are signed for the final root', () => {
  const s = sandbox();
  try {
    const m = movedBound(s);
    const { err, hit } = failingRename(m.stamp, () => touchProject(s.coreDir, { root: m.now, harness: H }));
    assert.equal(hit, 1, 'fixture: the stamp write was reached');
    assert.equal(err?.code, 'STATE_MOVE_CARRY_FAILED');
    const c = join(s.base, 'Projects', 'C');
    renameSync(m.now, c);
    registerProject(s.coreDir, c);
    touchProject(s.coreDir, { root: c, harness: H });
    for (const name of [WS, BOOT]) {
      const { body, mac } = pair(c, name);
      assert.equal(mac, boundMac(s.coreDir, name, body, c), `${name} is signed for the final root`);
    }
    assert.equal(existsSync(join(c, '_core', H, VIA)), false, 'the record is retired once the stamp lands');
  } finally { s.cleanup(); }
});

test('two failed hops in a row, then a third move: both files are signed for the final root and the project keeps its id', () => {
  const s = sandbox();
  try {
    const { p } = seededBound(s, 'Projects', 'A');
    const projectId = noticeSeen(s, p);
    const b = join(s.base, 'Projects', 'B');
    const c = join(s.base, 'Projects', 'C');
    const d = join(s.base, 'Projects', 'D');
    failedHop(s, p, b, BOOT);   // the manifest is signed for B, the bootstrap record still for A
    failedHop(s, b, c, WS);     // the manifest's re-sign for C fails: still signed for B
    renameSync(c, d);
    registerProject(s.coreDir, d);
    touchProject(s.coreDir, { root: d, harness: H });
    for (const name of [WS, BOOT]) {
      const { body, mac } = pair(d, name);
      assert.equal(mac, boundMac(s.coreDir, name, body, d), `${name} is signed for the final root`);
    }
    identityKept(s, d, projectId);
  } finally { s.cleanup(); }
});

test('a move back to the original folder after a failed carry reads the original manifest and retires the record on the next write', () => {
  const s = sandbox();
  try {
    const { p } = seededBound(s, 'Projects', 'A');
    const projectId = noticeSeen(s, p);
    const b = join(s.base, 'Projects', 'B');
    failedHop(s, p, b, BOOT);
    renameSync(b, p);
    // The failed hop already moved the registry row to B; startup registers the folder it runs in.
    registerProject(s.coreDir, p);
    assert.equal(classifyStamp({ root: p, harness: H, coreDir: s.coreDir }).status, 'verified', 'precondition: the stamp names this folder');
    assert.equal(readManifest({ root: p, harness: H, coreDir: s.coreDir })?.project_id, projectId, 'the original manifest is read');
    touchProject(s.coreDir, { root: p, harness: H });
    const dir = join(p, '_core', H);
    assert.equal(existsSync(join(dir, VIA)), false, 'the record is gone after the next write');
    for (const name of [WS, BOOT]) {
      const { body, mac } = pair(p, name);
      assert.equal(mac, boundMac(s.coreDir, name, body, p), `${name} is signed for this folder again`);
    }
    recordBootstrap(s.coreDir, { root: p, harness: H, sessionStartedAt: null });
    nothingSetAside(dir);
    identityKept(s, p, projectId);
  } finally { s.cleanup(); }
});

test('a move back to the original folder after a failed carry, before the folder is registered again: a write is refused and a read finds nothing, with no byte changed anywhere', () => {
  const s = sandbox();
  try {
    const { p } = seededBound(s, 'Projects', 'A');
    const projectId = noticeSeen(s, p);
    const b = join(s.base, 'Projects', 'B');
    failedHop(s, p, b, BOOT);
    renameSync(b, p);
    const dir = join(p, '_core', H);
    const rows = readProjects(s.coreDir);
    assert.deepEqual(rows.map((e) => e.path), [b], 'precondition: the failed hop left only the row for the folder it moved to');
    assert.equal(classifyStamp({ root: p, harness: H, coreDir: s.coreDir }).status, 'verified', 'precondition: the stamp still names this folder');
    const before = { ws: pair(p, WS), boot: pair(p, BOOT), stamp: readFileSync(join(dir, 'stamp')), via: readVia(dir), names: readdirSync(dir).sort() };
    assert.ok(before.via, 'precondition: the failed hop left its move-via record');

    const err = thrown(() => stateDir({ root: p, harness: H, coreDir: s.coreDir, forWrite: true }));
    assert.equal(err?.code, 'STATE_NO_PROJECT_PLACE', 'a write is refused');
    assert.equal(err.reason, 'unregistered');
    assert.equal(stateDir({ root: p, harness: H, coreDir: s.coreDir }), null, 'a read is handed no state directory');
    assert.equal(readManifest({ root: p, harness: H, coreDir: s.coreDir }), null, 'no manifest is read, neither this folder\'s nor one signed for the other');

    assert.deepEqual(pair(p, WS), before.ws, 'the manifest and its MAC are unchanged');
    assert.deepEqual(pair(p, BOOT), before.boot, 'the bootstrap record and its MAC are unchanged');
    assert.deepEqual(readFileSync(join(dir, 'stamp')), before.stamp, 'the stamp is unchanged');
    assert.deepEqual(readVia(dir), before.via, 'the move-via record is kept, not consumed');
    assert.deepEqual(readdirSync(dir).sort(), before.names, 'nothing was added to or removed from the state folder');
    nothingSetAside(dir);
    assert.equal(existsSync(b), false, 'nothing was created at the other folder');
    assert.equal(existsSync(join(s.coreDir, 'local')), false, 'no machine-local state was created');
    assert.deepEqual(readProjects(s.coreDir), rows, 'the registry is unchanged');

    registerProject(s.coreDir, p);
    assert.equal(readManifest({ root: p, harness: H, coreDir: s.coreDir })?.project_id, projectId, 'once registered again, the original manifest is read');
  } finally { s.cleanup(); }
});

test('a move-via write that fails throws STATE_MOVE_CARRY_FAILED before any MAC changes and reports the temp file it left; a rerun finishes', () => {
  const s = sandbox();
  try {
    const m = movedBound(s);
    const macs = { [WS]: pair(m.now, WS).mac, [BOOT]: pair(m.now, BOOT).mac };
    const leftover = `.${VIA}.tmp-`;
    const { err, hit } = withUnlink((unlink, path, ...rest) => {
      if (String(path).includes(leftover)) throw eio();   // the temp file cannot be cleaned up either
      return unlink(path, ...rest);
    }, () => failingRename(join(m.dir, VIA), () => touchProject(s.coreDir, { root: m.now, harness: H })));
    assert.equal(hit, 1, 'fixture: the move-via write was reached');
    assert.equal(err?.code, 'STATE_MOVE_CARRY_FAILED');
    assert.equal(err.file, VIA);
    assert.ok(Array.isArray(err.written) && err.written.some((n) => n.startsWith(leftover)), 'the temp file left behind is reported');
    for (const name of [WS, BOOT]) assert.equal(pair(m.now, name).mac, macs[name], `${name}: the MAC is unchanged`);
    assert.deepEqual(readFileSync(m.stamp), m.stampBytes, 'the stamp bytes are unchanged');
    assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'moved', 'the move is still pending');
    nothingSetAside(m.dir);
    cleanRerunFinishes(s, m.now);
  } finally { s.cleanup(); }
});

test('a record whose from is not the stamp path is ignored, in the moved and the verified state', () => {
  const s = sandbox();
  try {
    const m = movedBound(s);
    const elsewhere = s.mk('Projects', 'Elsewhere');
    writeVia(m.dir, viaRecord(s.coreDir, join(s.base, 'Projects', 'Other'), [elsewhere]));
    bindTo(s.coreDir, m.dir, WS, elsewhere);
    assert.equal(readManifest({ root: m.now, harness: H, coreDir: s.coreDir }), null, 'moved: a record for another stamp path is not honored');
    const r = touchProject(s.coreDir, { root: m.now, harness: H });
    assert.deepEqual(r.events.find((e) => e.kind === 'state-moved').resigned[0], { name: WS, status: 'unverified' });
    writeVia(m.dir, viaRecord(s.coreDir, m.p, [elsewhere]));
    assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'verified');
    assert.equal(readManifest({ root: m.now, harness: H, coreDir: s.coreDir }), null, 'verified: a record naming the old stamp path is not honored');
  } finally { s.cleanup(); }
});

test('negative control: a pair signed for an unrelated registered project reads unverified mid-move and is set aside', () => {
  const s = sandbox();
  try {
    const { p: q } = seededBound(s, 'Projects', 'Q');
    const { p } = seededBound(s, 'Projects', 'A');
    const b = join(s.base, 'Projects', 'B');
    failedHop(s, p, b, BOOT);
    copyPair(q, join(b, '_core', H), WS);
    assert.equal(readManifest({ root: b, harness: H, coreDir: s.coreDir }), null, 'the other project\'s manifest does not verify here');
    const c = join(s.base, 'Projects', 'C');
    renameSync(b, c);
    registerProject(s.coreDir, c);
    const r = touchProject(s.coreDir, { root: c, harness: H });
    assert.deepEqual(r.events.find((e) => e.kind === 'state-moved').resigned[0], { name: WS, status: 'unverified' });
    recordBootstrap(s.coreDir, { root: c, harness: H, sessionStartedAt: null });
    assert.equal(readdirSync(join(c, '_core', H)).filter((n) => n.startsWith(`${WS}.unverified-`)).length, 1, 'it is set aside');
  } finally { s.cleanup(); }
});

test('negative control: an unsigned or tampered record naming an unrelated registered project does not make its pair verify', () => {
  const s = sandbox();
  try {
    const { p: q } = seededBound(s, 'Projects', 'Q');
    const m = movedBound(s);
    copyPair(q, m.dir, WS);
    const { mac: _mac, ...unsigned } = viaRecord(s.coreDir, m.p, [q]);
    const tampered = { ...viaRecord(s.coreDir, m.p, [m.now]), roots: [q] };
    for (const [label, rec] of [['unsigned', unsigned], ['tampered', tampered]]) {
      writeVia(m.dir, rec);
      assert.equal(readManifest({ root: m.now, harness: H, coreDir: s.coreDir }), null, `${label}: the pair still reads unverified`);
    }
    const r = touchProject(s.coreDir, { root: m.now, harness: H });
    assert.deepEqual(r.events.find((e) => e.kind === 'state-moved').resigned[0], { name: WS, status: 'unverified' });
  } finally { s.cleanup(); }
});

test('touch names a carried file that read unverified', () => {
  const s = sandbox();
  try {
    const { p: q } = seededBound(s, 'Projects', 'Q');
    const m = movedBound(s);
    copyPair(q, m.dir, WS);
    let out = '';
    const write = process.stdout.write;
    process.stdout.write = (chunk) => { out += chunk; return true; };
    let code;
    try { code = registryMain(['touch', '--root', m.now, '--harness', H, '--core-dir', s.coreDir]); }
    finally { process.stdout.write = write; }
    assert.equal(code, 0);
    assert.match(out, /state-moved/);
    assert.match(out, /workspace\.json[^\n]*unverified/, 'the file left unverified is named');
  } finally { s.cleanup(); }
});

test('cleanup leaves a record another attempt appended after this one took its snapshot', () => {
  const s = sandbox();
  try {
    const m = movedBound(s);
    let seen = null;
    let other = null;
    let hit = 0;
    withRename((rename, from, to, ...rest) => {
      if (to === m.stamp && !hit++) {
        seen = readVia(m.dir);
        other = viaRecord(s.coreDir, m.p, [m.now, join(s.base, 'Projects', 'Elsewhere')]);
        writeVia(m.dir, other);
      }
      return rename(from, to, ...rest);
    }, () => touchProject(s.coreDir, { root: m.now, harness: H }));
    assert.equal(hit, 1, 'fixture: the stamp write was reached');
    assert.ok(seen && seen.from === m.p && seen.roots.includes(m.now), 'fixture: this attempt\'s record is in place before the stamp');
    assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'verified');
    assert.deepEqual(readVia(m.dir), other, 'the newer record is left for the attempt that wrote it');
  } finally { s.cleanup(); }
});

// ---------- a write while a move is incomplete and its record already lists this root ----------

/** A bound project moved and written once with the cache lock held: the carry landed, the stamp still names the old path. */
function incompleteCarried(s) {
  const m = movedBound(s);
  const cacheLock = join(dirname(projectCachePath(m.now)), '.state-cache.lock');
  const r = withFileLock(cacheLock, () => touchProject(s.coreDir, { root: m.now, harness: H }));
  assert.deepEqual(r.events.find((e) => e.kind === 'state-move-incomplete')?.retry, [{ step: 'cache', status: 'held', count: 0, reason: 'LOCK_HELD' }], 'fixture: the move waits on the cache');
  assert.deepEqual(readFileSync(m.stamp), m.stampBytes, 'fixture: the stamp still names the old folder');
  assert.ok(readVia(m.dir)?.roots.includes(m.now), 'fixture: the record lists the new root');
  for (const name of [WS, BOOT]) {
    const { body, mac } = pair(m.now, name);
    assert.equal(mac, boundMac(s.coreDir, name, body, m.now), `fixture: ${name} is signed for the new root`);
  }
  return { ...m, cacheLock };
}

test('a write while the move is incomplete, whose record already lists this root and whose control files are carried, does not take the record lock', () => {
  const s = sandbox();
  try {
    const m = incompleteCarried(s);
    const viaBytes = readFileSync(join(m.dir, VIA));
    const out = withFileLock(m.cacheLock, () => withFileLock(join(m.dir, `${VIA}.lock`),
      () => stateDir({ root: m.now, harness: H, coreDir: s.coreDir, forWrite: true })));
    assert.equal(out?.status, 'moved-incomplete');
    assert.equal(out.dir, m.dir);
    assert.deepEqual(readFileSync(join(m.dir, VIA)), viaBytes, 'the record is not rewritten');
    assert.deepEqual(readFileSync(m.stamp), m.stampBytes, 'the stamp still names the old folder');
    const done = touchProject(s.coreDir, { root: m.now, harness: H });
    assert.ok(done.events.some((e) => e.kind === 'state-moved'), 'the next free write finishes the move');
    assert.equal(existsSync(join(m.dir, VIA)), false, 'the record is retired by its own generation');
  } finally { s.cleanup(); }
});

test('control: with the record lock held, a move to a root the record does not list still throws STATE_MOVE_CARRY_FAILED naming move-via', () => {
  const s = sandbox();
  try {
    const m = incompleteCarried(s);
    const c = join(s.base, 'Projects', 'C');
    renameSync(m.now, c);
    registerProject(s.coreDir, c);
    const cDir = join(c, '_core', H);
    const stampBytes = readFileSync(join(cDir, 'stamp'));
    const err = withFileLock(join(cDir, `${VIA}.lock`), () => thrown(() => stateDir({ root: c, harness: H, coreDir: s.coreDir, forWrite: true })));
    assert.equal(err?.code, 'STATE_MOVE_CARRY_FAILED');
    assert.equal(err.file, VIA);
    assert.equal(err.cause?.code, 'LOCK_HELD');
    assert.deepEqual(readFileSync(join(cDir, 'stamp')), stampBytes, 'the stamp bytes are unchanged');
    assert.equal(classifyStamp({ root: c, harness: H, coreDir: s.coreDir }).status, 'moved', 'the move is still pending');
  } finally { s.cleanup(); }
});

test('control: with the record lock held, a listed root whose control file still needs a re-sign throws STATE_MOVE_CARRY_FAILED naming move-via', () => {
  const s = sandbox();
  try {
    const m = incompleteCarried(s);
    bindTo(s.coreDir, m.dir, WS, m.p);
    const err = withFileLock(m.cacheLock, () => withFileLock(join(m.dir, `${VIA}.lock`),
      () => thrown(() => stateDir({ root: m.now, harness: H, coreDir: s.coreDir, forWrite: true }))));
    assert.equal(err?.code, 'STATE_MOVE_CARRY_FAILED');
    assert.equal(err.file, VIA);
    assert.equal(err.cause?.code, 'LOCK_HELD');
    assert.deepEqual(readFileSync(m.stamp), m.stampBytes, 'the stamp bytes are unchanged');
  } finally { s.cleanup(); }
});

// ---------- a move-via record the readers skip is skipped by the carry and the consume too ----------

const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: gitEnv });

/**
 * In project `root` (state folder `dir`), write a move-via record whose `from` is `from` and whose
 * roots name a folder B, sign the manifest for B, and make `root` a git repository that tracks the
 * record when `tracked` is set. `rec` replaces the record, for a damaged one. Returns B.
 */
function viaThroughB(s, root, dir, from, { tracked = false, rec } = {}) {
  const b = s.mk('Projects', 'B');
  writeVia(dir, rec ? rec(viaRecord(s.coreDir, from, [b])) : viaRecord(s.coreDir, from, [b]));
  bindTo(s.coreDir, dir, WS, b);
  assert.equal(git(root, 'init', '-q').status, 0, 'fixture: git init');
  if (tracked) {
    assert.equal(git(root, 'add', '-f', `_core/${H}/${VIA}`).status, 0, 'fixture: git add');
    assert.equal(git(root, 'ls-files', '--', `_core/${H}/${VIA}`).stdout.trim(), `_core/${H}/${VIA}`, 'fixture: git tracks the record');
  }
  return b;
}

const badMac = (rec) => ({ ...rec, mac: rec.mac.replace(/^./, (c) => (c === '0' ? '1' : '0')) });

/** The first write at a moved project, with its events. */
function movedWrite(s, m) {
  const events = [];
  stateDir({ root: m.now, harness: H, coreDir: s.coreDir, forWrite: true, onEvent: (e) => events.push(e) });
  const ev = events.find((e) => e.kind === 'state-moved');
  assert.ok(ev, 'the move completes');
  return ev;
}

test('a move-via record git tracks adds no root to a move and is never rewritten: the move goes on without one and reports it skipped, not written', () => {
  const s = sandbox();
  try {
    const m = movedBound(s);
    const b = viaThroughB(s, m.now, m.dir, m.p, { tracked: true });
    const before = readFileSync(join(m.dir, VIA));
    assert.equal(readManifest({ root: m.now, harness: H, coreDir: s.coreDir }), null, 'the readers skip the tracked record');
    const ev = movedWrite(s, m);
    assert.deepEqual(ev.resigned.find((r) => r.name === WS), { name: WS, status: 'unverified' }, 'the record\'s root B is not merged into the carry');
    assert.ok(existsSync(join(m.dir, VIA)), 'the tracked record is still there after the move');
    assert.deepEqual(readFileSync(join(m.dir, VIA)), before, 'the tracked record\'s bytes are unchanged');
    assert.deepEqual(ev.moveVia, { skipped: 'tracked', written: false });
    const { body, mac } = pair(m.now, WS);
    assert.equal(mac, boundMac(s.coreDir, WS, body, b), 'the manifest is still signed for B');
    assert.equal(readManifest({ root: m.now, harness: H, coreDir: s.coreDir }), null, 'after the move, the manifest signed for B does not verify');
  } finally { s.cleanup(); }
});

test('a move-via record git tracks survives the retire step: retired by its own generation, and through accept-move', () => {
  const s = sandbox();
  try {
    const { p } = seededBound(s, 'Drive', 'Projects', 'P');
    const here = join(s.base, 'Moved');
    renameSync(p, here);
    rmSync(join(s.base, 'Drive'), { recursive: true, force: true });
    registerProject(s.coreDir, here);
    assert.equal(classifyStamp({ root: here, harness: H, coreDir: s.coreDir }).status, 'ask', 'precondition: the question is asked');
    const dir = join(here, '_core', H);
    viaThroughB(s, here, dir, p, { tracked: true });
    const before = readFileSync(join(dir, VIA));
    const { gen } = JSON.parse(before.toString('utf8'));
    assert.equal(retireMoveVia({ dir, gen }), 'tracked', 'retire by its own generation leaves a tracked record');
    assert.ok(existsSync(join(dir, VIA)), 'retire by its own generation: the tracked record is still there');
    assert.deepEqual(readFileSync(join(dir, VIA)), before, 'retire by its own generation: the bytes are unchanged');
    const out = settleState(s.coreDir, { root: here, harness: H, decision: 'accept-move' });
    assert.equal(out.status, 'moved', JSON.stringify(out));
    assert.ok(existsSync(join(dir, VIA)), 'accept-move: the tracked record is still there after the stamp');
    assert.deepEqual(readFileSync(join(dir, VIA)), before, 'accept-move: the tracked record\'s bytes are unchanged');
    assert.deepEqual(out.moveVia, { skipped: 'tracked', written: false });
  } finally { s.cleanup(); }
});

test('a valid untracked move-via record naming another stamp path is retired by the next verified write and reported once; a tracked one is left', () => {
  const s = sandbox();
  try {
    const { p } = seededBound(s, 'Projects', 'A');
    const dir = join(p, '_core', H);
    const b = viaThroughB(s, p, dir, join(s.base, 'Projects', 'Other'));
    const first = stateDir({ root: p, harness: H, coreDir: s.coreDir, forWrite: true });
    assert.equal(first.status, 'verified');
    assert.deepEqual(first.moveVia, { skipped: 'other-path' }, 'the write that retires it reports it');
    assert.equal(existsSync(join(dir, VIA)), false, 'the record is retired');
    const { body, mac } = pair(p, WS);
    assert.equal(mac, boundMac(s.coreDir, WS, body, b), 'nothing is re-signed from its roots');
    const second = stateDir({ root: p, harness: H, coreDir: s.coreDir, forWrite: true });
    assert.equal('moveVia' in second, false, 'the next write reports nothing');
  } finally { s.cleanup(); }
  const t = sandbox();
  try {
    const { p } = seededBound(t, 'Projects', 'A');
    const dir = join(p, '_core', H);
    viaThroughB(t, p, dir, join(t.base, 'Projects', 'Other'), { tracked: true });
    const before = readFileSync(join(dir, VIA));
    const out = stateDir({ root: p, harness: H, coreDir: t.coreDir, forWrite: true });
    assert.deepEqual(out.moveVia, { skipped: 'tracked' });
    assert.deepEqual(readFileSync(join(dir, VIA)), before, 'control: a tracked record naming another stamp path is left as found');
  } finally { t.cleanup(); }
});

test('a move-via record git tracks at a verified project is not consumed: no file is re-signed from its roots, and it is left and reported', () => {
  const s = sandbox();
  try {
    const { p } = seededBound(s, 'Projects', 'A');
    const dir = join(p, '_core', H);
    const b = viaThroughB(s, p, dir, p, { tracked: true });
    const before = readFileSync(join(dir, VIA));
    const out = stateDir({ root: p, harness: H, coreDir: s.coreDir, forWrite: true });
    assert.equal(out.status, 'verified');
    const { body, mac } = pair(p, WS);
    assert.equal(mac, boundMac(s.coreDir, WS, body, b), 'the manifest is not re-signed from B');
    assert.deepEqual(readFileSync(join(dir, VIA)), before, 'the record is left as found');
    assert.deepEqual(out.moveVia, { skipped: 'tracked' });
    assert.equal(readManifest({ root: p, harness: H, coreDir: s.coreDir }), null, 'the manifest signed for B does not verify');
  } finally { s.cleanup(); }
});

test('control: an untracked move-via record in a git repository is merged by the carry and consumed at a verified project', () => {
  const s = sandbox();
  try {
    const m = movedBound(s);
    viaThroughB(s, m.now, m.dir, m.p);
    assert.ok(readManifest({ root: m.now, harness: H, coreDir: s.coreDir }), 'moved: the reader honors the record');
    const ev = movedWrite(s, m);
    assert.deepEqual(ev.resigned.find((r) => r.name === WS), { name: WS, status: 're-signed' });
    assert.equal('moveVia' in ev, false, 'nothing is reported skipped');
    const { body, mac } = pair(m.now, WS);
    assert.equal(mac, boundMac(s.coreDir, WS, body, m.now), 'the manifest is signed for the new root');
  } finally { s.cleanup(); }
  const t = sandbox();
  try {
    const { p } = seededBound(t, 'Projects', 'A');
    const dir = join(p, '_core', H);
    viaThroughB(t, p, dir, p);
    assert.ok(readManifest({ root: p, harness: H, coreDir: t.coreDir }), 'verified: the reader honors the record');
    const out = stateDir({ root: p, harness: H, coreDir: t.coreDir, forWrite: true });
    assert.equal('moveVia' in out, false, 'nothing is reported skipped');
    const { body, mac } = pair(p, WS);
    assert.equal(mac, boundMac(t.coreDir, WS, body, p), 'the manifest is re-signed for this folder');
    assert.equal(existsSync(join(dir, VIA)), false, 'the record is retired');
  } finally { t.cleanup(); }
});

test('control: a move-via record with a wrong MAC is skipped by the readers, the carry and the consume', () => {
  const s = sandbox();
  try {
    const m = movedBound(s);
    const b = viaThroughB(s, m.now, m.dir, m.p, { rec: badMac });
    assert.equal(readManifest({ root: m.now, harness: H, coreDir: s.coreDir }), null, 'moved: the reader skips the record');
    const ev = movedWrite(s, m);
    assert.deepEqual(ev.resigned.find((r) => r.name === WS), { name: WS, status: 'unverified' });
    assert.deepEqual(ev.moveVia, { skipped: 'unverified' });
    const { body, mac } = pair(m.now, WS);
    assert.equal(mac, boundMac(s.coreDir, WS, body, b), 'the manifest is still signed for B');
  } finally { s.cleanup(); }
  const t = sandbox();
  try {
    const { p } = seededBound(t, 'Projects', 'A');
    const dir = join(p, '_core', H);
    const b = viaThroughB(t, p, dir, p, { rec: badMac });
    assert.equal(readManifest({ root: p, harness: H, coreDir: t.coreDir }), null, 'verified: the reader skips the record');
    const before = readFileSync(join(dir, VIA));
    const out = stateDir({ root: p, harness: H, coreDir: t.coreDir, forWrite: true });
    assert.deepEqual(out.moveVia, { skipped: 'unverified' });
    const { body, mac } = pair(p, WS);
    assert.equal(mac, boundMac(t.coreDir, WS, body, b), 'the manifest is not re-signed from B');
    assert.deepEqual(readFileSync(join(dir, VIA)), before, 'the record is left as found');
  } finally { t.cleanup(); }
});

// ---------- sorting a move's steps ----------

test('a pin held: <code> sorts as retry; a cache held for its custody or contents is permanent, on its lock is retry', () => {
  const sorted = sortMoveSteps({
    cache: { status: 'held', count: 0, reason: 'cache-custody: the folder is a link' },
    pins: [{ folder: '/p', status: 'held: EIO' }, { folder: '/q', status: 'already-current' }, { folder: '/r', status: 'refused-target' }],
    receipts: [
      { folder: '/p', status: 'held', reason: 'EIO', restored: false },
      { folder: '/q', status: 'held', reason: 'EIO', restored: true },
      { folder: '/r', status: 'deferred-in-migration' },
      { folder: '/s', status: 'repointed', count: 1, lock: 'release-failed: /s/_close.lock' },
      { folder: '/t', status: 'held', reason: 'FOLDER_UNSAFE' },
    ],
    registry: { status: 'held', reason: 'LOCK_HELD' },
  });
  assert.deepEqual(sorted.permanent.map((x) => `${x.step}:${x.folder ?? ''}:${x.status}`), ['cache::held', 'pin:/r:refused-target', 'receipt:/p:held']);
  assert.deepEqual(sorted.retry.map((x) => `${x.step}:${x.folder ?? ''}:${x.status}`), ['pin:/p:held: EIO', 'receipt:/q:held', 'receipt:/r:deferred-in-migration', 'receipt:/t:held', 'registry::held']);
  assert.deepEqual(sortMoveSteps({ cache: { status: 'held', count: 0, reason: 'LOCK_HELD' }, pins: [], receipts: [{ status: 'something-new' }] }).retry.map((x) => x.step), ['cache', 'receipt'], 'an unknown status is retry');
  assert.deepEqual(sortMoveSteps({ cache: { status: 'held', count: 0, reason: 'cache-unreadable' } }).permanent.map((x) => x.step), ['cache']);
});

test('a cache held as cache-custody or cache-corrupt writes the stamp and lists the cache as permanent; a cache held on LOCK_HELD leaves the move incomplete', () => {
  const s = sandbox();
  try {
    const { p } = seeded(s, 'Projects', 'Old');
    const now = join(s.base, 'Projects', 'New');
    renameSync(p, now);
    registerProject(s.coreDir, now);
    const stamp = join(now, '_core', H, 'stamp');
    const stampBytes = readFileSync(stamp);
    const r = withFileLock(join(dirname(projectCachePath(now)), '.state-cache.lock'), () => touchProject(s.coreDir, { root: now, harness: H }));
    assert.equal(r.events.some((e) => e.kind === 'state-moved'), false, 'no completed move is reported');
    const ev = r.events.find((e) => e.kind === 'state-move-incomplete');
    assert.deepEqual(ev?.retry, [{ step: 'cache', status: 'held', count: 0, reason: 'LOCK_HELD' }]);
    assert.deepEqual(readFileSync(stamp), stampBytes, 'the stamp still names the old folder');
    const again = touchProject(s.coreDir, { root: now, harness: H });
    assert.equal(again.events.find((e) => e.kind === 'state-moved')?.repointed.cache.status, 'repointed', 'the next pass carries the cache and completes the move');
  } finally { s.cleanup(); }
});

test('a cache already carried takes no .state-cache.lock: with that lock held it reads nothing-to-do and the move completes', () => {
  const s = sandbox();
  try {
    const { p } = seeded(s, 'Projects', 'Old');
    const now = join(s.base, 'Projects', 'New');
    renameSync(p, now);
    registerProject(s.coreDir, now);
    assert.deepEqual(repointMovedCache(now, [p]), { status: 'repointed', count: 1 }, 'fixture: an earlier pass carried the cache');
    assert.equal(classifyStamp({ root: now, harness: H, coreDir: s.coreDir }).status, 'moved', 'fixture: the stamp still names the old folder');
    const { direct, r } = withFileLock(join(dirname(projectCachePath(now)), '.state-cache.lock'), () => ({
      direct: repointMovedCache(now, [p]),
      r: touchProject(s.coreDir, { root: now, harness: H }),
    }));
    assert.deepEqual(direct, { status: 'nothing-to-do', count: 0 }, 'no key under the old root: the lock is not needed');
    const ev = r.events.find((e) => e.kind === 'state-moved');
    assert.ok(ev, JSON.stringify(r.events.map((e) => [e.kind, e.retry])));
    assert.deepEqual(ev.repointed.cache, { status: 'nothing-to-do', count: 0 });
    assert.equal(classifyStamp({ root: now, harness: H, coreDir: s.coreDir }).status, 'verified');
    assert.deepEqual(Object.keys(readProjectCache(now).files), [join(now, 'PROJECT.md')], 'the carried key is kept');
  } finally { s.cleanup(); }
});

// ---------- the person's answer to a move commits only a whole move ----------

const RECEIPT = 'migrated-from.json';

/** A seeded project with a signed migration receipt, moved where its old folder and that folder's parent are both gone. */
function askedMove(s) {
  const { p } = seeded(s, 'Drive', 'Projects', 'P');
  const state = join(p, '_core', H);
  writeSignedFile({ dir: state, name: RECEIPT, coreDir: s.coreDir, body: JSON.stringify({ complete: true, harness: H, root: p, live: 'legacy', superseded: [],
    files: [{ from: join(s.coreDir, 'workspaces', 'legacy', 'notes.md'), to: join(state, 'notes.md'), sha256: '0'.repeat(64), length: 1 }] }, null, 2) + '\n' });
  const here = join(s.base, 'P');
  renameSync(p, here);
  rmSync(join(s.base, 'Drive'), { recursive: true, force: true });
  registerProject(s.coreDir, here);
  const dir = join(here, '_core', H);
  assert.equal(classifyStamp({ root: here, harness: H, coreDir: s.coreDir }).status, 'ask', 'precondition: the question is asked');
  const receiptBytes = () => [readFileSync(join(dir, RECEIPT)), readFileSync(join(dir, `${RECEIPT}.mac`))];
  return { p, here, dir, stamp: join(dir, 'stamp'), stampBytes: readFileSync(join(dir, 'stamp')), receiptBytes };
}

const acceptMove = (s, a) => settleState(s.coreDir, { root: a.here, harness: H, decision: 'accept-move' });

/** The question is still open: the stamp, the receipt and the registry row are as they were. */
function stillAsked(s, a, receiptBefore) {
  assert.deepEqual(readFileSync(a.stamp), a.stampBytes, 'the stamp is unchanged');
  assert.equal(classifyStamp({ root: a.here, harness: H, coreDir: s.coreDir }).status, 'ask', 'the person is asked again');
  if (receiptBefore) assert.deepEqual(a.receiptBytes(), receiptBefore, 'the receipt is untouched');
}

/** A second accept-move commits: moved, receipt carried, stamp current, one registry row for the new folder. */
function secondAcceptCommits(s, a) {
  const out = acceptMove(s, a);
  assert.equal(out.status, 'moved', JSON.stringify(out));
  assert.equal(out.changed, true);
  assert.equal(classifyStamp({ root: a.here, harness: H, coreDir: s.coreDir }).status, 'verified');
  assert.equal(JSON.parse(readSignedFileAt({ dir: a.dir, name: RECEIPT, coreDir: s.coreDir })).root, a.here, 'the receipt is carried');
  assert.deepEqual(readProjects(s.coreDir).map((e) => e.path), [a.here]);
  return out;
}

test('accept-move with the close lock held returns move-held with the reason, leaves the stamp and the receipt, and the state command exits 6; a second accept-move after the lock frees commits', () => {
  const s = sandbox();
  try {
    const a = askedMove(s);
    const before = a.receiptBytes();
    const lockFile = join(a.here, '_memories', '_close.lock');
    const lock = acquireFileLock(lockFile, { extra: { session_id: 'test-close' } });
    assert.ok(lock.ok, 'fixture: the close lock is held');
    let out, code, printed = '';
    try {
      out = acceptMove(s, a);
      const write = process.stdout.write;
      process.stdout.write = (chunk) => { printed += chunk; return true; };
      try { code = registryMain(['state', '--accept-move', '--root', a.here, '--harness', H, '--core-dir', s.coreDir]); }
      finally { process.stdout.write = write; }
    } finally { releaseFileLock(lockFile, lock.nonce); }
    assert.equal(out.status, 'move-held', JSON.stringify(out));
    assert.equal(out.changed, false);
    assert.match(out.reason, /^receipt: lock-/);
    assert.deepEqual(out.retry.map((x) => x.step), ['receipt']);
    assert.equal(code, 6, 'the CLI exit tells a held move from a finished one');
    assert.equal(JSON.parse(printed).status, 'move-held');
    stillAsked(s, a, before);
    assert.ok(readProjects(s.coreDir).some((e) => e.path === a.p), 'the registry row still names the old path');
    secondAcceptCommits(s, a);
  } finally { s.cleanup(); }
});

test('the state command exits 0 when a migration fence holds the answer', () => {
  const s = sandbox();
  try {
    const a = askedMove(s);
    writeFileSync(join(a.dir, '.migrating'), '');
    let printed = '';
    const write = process.stdout.write;
    process.stdout.write = (chunk) => { printed += chunk; return true; };
    let code;
    try { code = registryMain(['state', '--accept-move', '--root', a.here, '--harness', H, '--core-dir', s.coreDir]); }
    finally { process.stdout.write = write; }
    assert.equal(JSON.parse(printed).status, 'held');
    assert.equal(code, 0);
  } finally { s.cleanup(); }
});

test('accept-move with a permanent step commits and names the step', () => {
  const s = sandbox();
  try {
    const a = askedMove(s);
    writeFileSync(projectCachePath(a.here), '{ not json');
    const out = acceptMove(s, a);
    assert.equal(out.status, 'moved', JSON.stringify(out));
    assert.deepEqual(out.permanent, [{ step: 'cache', status: 'held', count: 0, reason: 'cache-corrupt' }]);
    assert.equal(classifyStamp({ root: a.here, harness: H, coreDir: s.coreDir }).status, 'verified');
  } finally { s.cleanup(); }
});

test('accept-move whose registry write fails returns move-held with the registry reason and no stamp; a second accept-move commits', () => {
  const s = sandbox();
  try {
    const a = askedMove(s);
    let hit = 0;
    const out = withRename((rename, from, to, ...rest) => {
      if (to === join(s.coreDir, 'projects.json') && !hit++) throw eio();
      return rename(from, to, ...rest);
    }, () => acceptMove(s, a));
    assert.equal(hit, 1, 'fixture: the registry write was reached');
    assert.equal(out.status, 'move-held', JSON.stringify(out));
    assert.deepEqual(out.registry, { status: 'held', reason: 'EIO' });
    assert.equal(out.reason, 'registry: EIO');
    stillAsked(s, a);
    const second = secondAcceptCommits(s, a);
    assert.equal(second.registry.status, 'repointed');
  } finally { s.cleanup(); }
});

test('accept-move whose stamp write fails after the registry row moved is asked again, and a second accept-move counts the moved row as landed and stamps', () => {
  const s = sandbox();
  try {
    const a = askedMove(s);
    const { err, hit } = failingRename(a.stamp, () => acceptMove(s, a));
    assert.equal(hit, 1, 'fixture: the stamp write was reached');
    assert.ok(err, 'the failed stamp write is reported');
    assert.deepEqual(readProjects(s.coreDir).map((e) => e.path), [a.here], 'precondition: the registry row already names the new folder');
    stillAsked(s, a);
    const second = secondAcceptCommits(s, a);
    assert.equal(second.registry.status, 'already-current');
  } finally { s.cleanup(); }
});

test('accept-move whose registry lock cannot be released reports the row moved with the release failure', () => {
  const s = sandbox();
  try {
    const a = askedMove(s);
    const lockPath = join(s.coreDir, 'index.lock');
    let failed = 0;
    const out = withRename((rename, from, to, ...rest) => {
      if (String(from).startsWith(lockPath) && String(to).endsWith('.done') && !failed++) throw eio();
      return rename(from, to, ...rest);
    }, () => acceptMove(s, a));
    assert.equal(failed, 1, 'fixture: the registry lock release was reached');
    assert.equal(out.status, 'moved', JSON.stringify(out));
    assert.equal(out.registry.status, 'repointed');
    assert.equal(out.registry.lockReleaseFailures?.[0]?.lockPath, lockPath);
    assert.equal(classifyStamp({ root: a.here, harness: H, coreDir: s.coreDir }).status, 'verified');
  } finally { s.cleanup(); }
});

// ---------- the full step order of the first write after a move ----------

test('the first write after a move runs its steps in order: registry row, move-via, re-sign, carry, stamp', () => {
  const s = sandbox();
  try {
    const m = movedBound(s);
    const steps = new Map([
      [join(s.coreDir, 'projects.json'), 'registry'],
      [join(m.dir, VIA), 'move-via'],
      [join(m.dir, `${WS}.mac`), 're-sign'],
      [join(m.dir, `${BOOT}.mac`), 're-sign'],
      [projectCachePath(m.now), 'carry'],
      [join(m.dir, 'metrics', 'storage-path.txt'), 'carry'],
      [m.stamp, 'stamp'],
    ]);
    const seen = [];
    const out = withRename((rename, from, to, ...rest) => {
      const landed = rename(from, to, ...rest);
      if (steps.has(String(to))) seen.push(String(to));
      return landed;
    }, () => touchProject(s.coreDir, { root: m.now, harness: H }));
    const ev = out.events.find((e) => e.kind === 'state-moved');
    assert.ok(ev, 'the move completes in this pass');
    assert.equal(ev.registry.status, 'repointed', 'fixture: the registry row was moved');
    assert.equal(ev.repointed.cache.status, 'repointed', 'fixture: the file baseline was carried');
    assert.ok(ev.repointed.pins.some((x) => x.status === 'repointed'), 'fixture: the metrics pin was carried');
    for (const path of steps.keys()) assert.ok(seen.includes(path), `the write to ${path} was seen`);
    const order = seen.map((path) => steps.get(path)).filter((step, i, all) => step !== all[i - 1]);
    assert.deepEqual(order, ['registry', 'move-via', 're-sign', 'carry', 'stamp'], `every write of one step lands before the next step's first write: ${JSON.stringify(seen)}`);
  } finally { s.cleanup(); }
});

test('accept-move runs its steps in order: move-via, re-sign, carry, registry row, stamp', () => {
  const s = sandbox();
  try {
    const { p } = seededBound(s, 'Drive', 'Projects', 'P');
    const here = join(s.base, 'P');
    renameSync(p, here);
    rmSync(join(s.base, 'Drive'), { recursive: true, force: true });
    registerProject(s.coreDir, here);
    assert.equal(classifyStamp({ root: here, harness: H, coreDir: s.coreDir }).status, 'ask', 'precondition: the question is asked');
    const dir = join(here, '_core', H);
    const steps = new Map([
      [join(s.coreDir, 'projects.json'), 'registry'],
      [join(dir, VIA), 'move-via'],
      [join(dir, `${WS}.mac`), 're-sign'],
      [join(dir, `${BOOT}.mac`), 're-sign'],
      [projectCachePath(here), 'carry'],
      [join(dir, 'metrics', 'storage-path.txt'), 'carry'],
      [join(dir, 'stamp'), 'stamp'],
    ]);
    const seen = [];
    const out = withRename((rename, from, to, ...rest) => {
      const landed = rename(from, to, ...rest);
      if (steps.has(String(to))) seen.push(String(to));
      return landed;
    }, () => settleState(s.coreDir, { root: here, harness: H, decision: 'accept-move' }));
    assert.equal(out.status, 'moved', JSON.stringify(out));
    assert.equal(out.registry.status, 'repointed', 'fixture: the registry row was moved');
    assert.equal(out.repointed.cache.status, 'repointed', 'fixture: the file baseline was carried');
    assert.ok(out.repointed.pins.some((x) => x.status === 'repointed'), 'fixture: the metrics pin was carried');
    for (const path of steps.keys()) assert.ok(seen.includes(path), `the write to ${path} was seen`);
    const order = seen.map((path) => steps.get(path)).filter((step, i, all) => step !== all[i - 1]);
    assert.deepEqual(order, ['move-via', 're-sign', 'carry', 'registry', 'stamp'], `every write of one step lands before the next step's first write: ${JSON.stringify(seen)}`);
  } finally { s.cleanup(); }
});

// ---------- known gap: the bootstrap record's writer reports no move ----------

test('known gap: a bootstrap record written at a moved folder finishes the move and reports no move event to an event hook', () => {
  const s = sandbox();
  try {
    const m = movedBound(s);
    assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'moved', 'precondition: the move is pending');
    const events = [];
    const record = { session_started_at: null, bootstrap_completed_at: new Date(0).toISOString() };
    const path = writeBootstrap({ root: m.now, harness: H, coreDir: s.coreDir, record, onEvent: (e) => events.push(e) });
    assert.equal(path, join(m.dir, BOOT));
    assert.equal(classifyStamp({ root: m.now, harness: H, coreDir: s.coreDir }).status, 'verified', 'the stamp now names the new folder: the move finished in this write');
    assert.deepEqual(readProjects(s.coreDir).map((e) => e.path), [m.now], 'the registry row moved');
    for (const name of [WS, BOOT]) {
      const { body, mac } = pair(m.now, name);
      assert.equal(mac, boundMac(s.coreDir, name, body, m.now), `${name} is signed for the new root`);
    }
    // writeBootstrap takes no event hook, so the hook passed here is never called.
    assert.deepEqual(events, [], 'no state-moved or state-move-incomplete event reaches the caller');
  } finally { s.cleanup(); }
});
