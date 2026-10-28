import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, realpathSync, renameSync, cpSync, chmodSync, statSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createHmac } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { registerProject, touchProject, settleState } from '../../plugins/core/skills/core/scripts/index-registry.mjs';
import { writePinSigned, readPinSigned, updateManifest, writeBootstrap, readInstallIdentity, classifyStamp, readManifest, rebindMovedControlFiles } from '../../plugins/core/skills/core/scripts/project-state.mjs';
import { withFileLock } from '../../plugins/core/skills/core/scripts/file-lock.mjs';
import { checkMetricsDisclosure } from '../../plugins/core/skills/core/scripts/metrics-disclosure.mjs';
import { stampFile, hashText, readProjectCache, projectCachePath } from '../../plugins/core/skills/core/scripts/state-cache.mjs';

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
    assert.equal(out.changed, true);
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
