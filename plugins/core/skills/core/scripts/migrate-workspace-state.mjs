#!/usr/bin/env node
/**
 * migrate-workspace-state.mjs — move per-project state from the legacy
 * ~/.core/workspaces/<id>/ folders into <project>/_core/<harness>/.
 *
 * --manifest (dry run) classifies every legacy workspace folder and
 * ~/.core/index.json entry and reports; it writes nothing but --out.
 *
 * --apply migrates ONE project for ONE harness (the one running it). It holds
 * the project's close lock for the whole run, re-classifies (so workspaces an older install registered since the last run
 * are seen), copies — never moves — the live workspace into the project's state
 * and duplicates into superseded/<old-id>/, verifies every copy by SHA-256 and
 * writes the migrated-from.json receipt last. A run that finds the receipt does
 * nothing; a run interrupted mid-copy has no receipt and redoes the copy. Only
 * once EVERY harness registered for the path has migrated does it write legacy-moved.md
 * into the project's state folder (nothing is written into the account's old folders), turn the root workspace.json pointer into a moved note
 * (left alone when git tracks it), and mark the index.json entries migrated —
 * an older install that still reads them keeps working until then. A finished
 * run is recorded in the project (signed, with fingerprints of the legacy registry and the
 * classification table); while those match and the receipt still verifies, a startup returns
 * from that record without taking the close lock or the shared registry lock.
 *
 * Marks that a workspace has migrated are read from the project's own signed per-harness receipts (and
 * from an older install's migration-manifest.json, read only); nothing is written to the account's
 * migration-manifest.json and no account-wide manifest lock is taken. Lock order: the project's close
 * lock, then the registry lock. Nothing is deleted.
 *
 * Classes (exactly one per workspace id):
 *   migrate              registered, path exists, harness known — becomes the live state
 *   supersede            another registration of the same path and harness; kept, not live
 *   orphan-gone          registered, but the path no longer exists
 *   orphan-unregistered  a workspace folder with no registry entry that holds data
 *   empty                a workspace folder with no registry entry and no data
 *   hold                 needs a person: harness unknown, or duplicates with no tie-break
 *   history              a person selected it in the table (disposition: retained-history, with evidence):
 *                        reported as legacy history retained, not imported; never copied, never marked migrated
 *
 * The harness comes from an explicit table (--table), never from the id's
 * spelling; a workspace.json `harness` field is the fallback for workspaces the
 * table predates. Without either, a workspace is claimed by the harness running
 * the apply only when it is the sole registration for its path; otherwise it is
 * held. Duplicate tie-break: the id the project's root workspace.json pointer
 * names, then the newer last-active; otherwise every duplicate is held.
 *
 * CLI:
 *   node migrate-workspace-state.mjs --manifest [--core-dir <dir>] [--table <file>] [--harness <h>] [--out <file>]
 *   node migrate-workspace-state.mjs --apply [--root <dir>] [--harness <h>] [--core-dir <dir>] [--table <file>]
 *
 * Ships with the plugin by convention; .mjs (Node.js) only, node:* imports only.
 */

import { existsSync, readdirSync, readFileSync, lstatSync, copyFileSync, statSync, appendFileSync, openSync, readSync, closeSync, rmSync, truncateSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { atomicWriteFileSync, lstatSettledSync } from './fs-atomic.mjs';
import { isCliEntry } from './cli-entry.mjs';
import {
  canonical, defaultCoreDir, stateDir, updateManifest, readManifest, readCaptureOptOuts, detectStateHarness, assertHarnessName, resolveProjectRoot,
  writeSignedFile, writePinSigned, writeHeldSigned, readSignedFile, duringMigration, MIGRATING_MARKER, metricsStorageAllowed, otherProjectsNamingFolder, registryEntryPath, markMetricsEverExternal, MIGRATION_RECEIPT,
} from './project-state.mjs';
import { acquireFileLock, withAcquiredFileLock } from './file-lock.mjs';
import { mutateIndex, mutateProjects, stateEventLines } from './index-registry.mjs';
import { assertSafeWorkspaceId, isSafeWorkspaceId, containedPath } from './trusted-home.mjs';
import { STATE_DIRNAME, LEGACY_STATE_DIRNAME } from './state-dirname.mjs';
import { ensureRealFolders, assertOrdinaryLeaf, gitSafeArgs, gitSafeEnv } from './store-ignores.mjs';

// Bookkeeping, not data: a folder holding only these has nothing worth migrating.
const BOOKKEEPING = [/^\.DS_Store$/, /^last-active$/, /^last-bootstrap\.json$/, /\.lock(\.g\d+)?(\.done)?$/, /^visibility-canary\.json$/];
const HARNESS_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RETAINED_HISTORY = 'retained-history';

function readTextOrNull(file) {
  try { return readFileSync(file, 'utf8').trim(); } catch { return null; }
}

/** sha256 of a file's bytes, 'absent' when it doesn't exist, 'unreadable' on any other read error. */
function fileSha(file) {
  try { return createHash('sha256').update(readFileSync(file)).digest('hex'); }
  catch (e) { return e.code === 'ENOENT' ? 'absent' : 'unreadable'; }
}

function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; }
}

// A legacy workspace is read for two different jobs. Classifying it only needs to know
// whether it holds data, so an unreadable corner is skipped. Copying it has to be exact:
// `strict` makes an unreadable folder, an unstatable entry or any symlink stop the walk,
// because a partial list would be copied and then signed off as complete, and a symlink
// would be followed out of the workspace by the copy.
class LegacyStateError extends Error {
  constructor(code, path, detail) {
    super(`legacy state cannot be migrated safely: ${detail}: ${path}`);
    this.code = code; this.path = path;
  }
}

/** 'folder' (a real directory), 'absent', or 'other' (a link, not a directory, or not examinable). */
function legacyFolderState(path) {
  try { const st = lstatSync(path); return st.isDirectory() && !st.isSymbolicLink() ? 'folder' : 'other'; }
  catch (e) { return e.code === 'ENOENT' ? 'absent' : 'other'; }
}
/**
 * 'file' (an ordinary single-named file), 'absent', or 'other' (a link, a second name, a FIFO, not examinable).
 * An older install still running may be replacing the file by rename, so the name is looked up again before it is judged.
 */
function legacyLeafState(path) {
  try { const st = lstatSettledSync(path); return st.isFile() && !st.isSymbolicLink() && st.nlink === 1 ? 'file' : 'other'; }
  catch (e) { return e.code === 'ENOENT' ? 'absent' : 'other'; }
}
function isRealFolder(path) { try { const st = lstatSync(path); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; } }

/** A legacy folder that is absent is fine; one that is a link, not a folder, or can't be examined is held. */
function assertLegacyFolder(path) {
  let st;
  try { st = lstatSync(path); }
  catch (e) { if (e.code === 'ENOENT') return; throw new LegacyStateError('LEGACY_UNREADABLE', path, `cannot examine (${e.code || e.message})`); }
  if (st.isSymbolicLink()) throw new LegacyStateError('LEGACY_SYMLINK', path, 'the legacy folder is a link');
  if (!st.isDirectory()) throw new LegacyStateError('LEGACY_UNREADABLE', path, 'not a folder');
}

/** Every entry is an ordinary single-named file or a folder: walked in full before anything is copied. */
function assertLegacyContents(path) {
  if (isRealFolder(path)) listFiles(path, { strict: true });
}

function listFiles(dir, { strict = false } = {}) {
  const out = [];
  const walk = (d) => {
    let names;
    try { names = readdirSync(d); }
    catch (e) { if (strict) throw new LegacyStateError('LEGACY_UNREADABLE', d, `cannot list (${e.code || e.message})`); return; }
    for (const n of names) {
      const p = join(d, n);
      let st;
      try { st = lstatSettledSync(p); }
      catch (e) { if (strict) throw new LegacyStateError('LEGACY_UNREADABLE', p, `cannot stat (${e.code || e.message})`); continue; }
      if (strict && st.isSymbolicLink()) throw new LegacyStateError('LEGACY_SYMLINK', p, 'symlink inside the legacy workspace');
      // A file with a second name is the same bytes living somewhere else; a FIFO or device would
      // block or misbehave when read. Neither is this workspace's own ordinary file.
      if (strict && !st.isDirectory() && (!st.isFile() || st.nlink !== 1)) throw new LegacyStateError('LEGACY_UNREADABLE', p, st.isFile() ? 'a file with a second name inside the legacy workspace' : 'not an ordinary file inside the legacy workspace');
      if (st.isDirectory()) walk(p);
      else out.push(relative(dir, p).replace(/\\/g, '/'));
    }
  };
  walk(dir);
  return out;
}

function dataFiles(dir) {
  return listFiles(dir).filter((f) => {
    const base = f.split('/').pop();
    return !BOOKKEEPING.some((re) => re.test(base));
  });
}

/**
 * Before its first migration a project's storage pin is still in its legacy workspace
 * (unsigned), registered in `index.json` under `path` or `project_path`. Pure read, for history
 * discovery: a pin can name a folder to report, never authorize anything. A pin that exists but
 * can't be read is unknown, not absent.
 * @returns {{folders: {folder: string, ambiguous: boolean}[], unknown: {what: string, code: string}[]}}
 */
export function legacyMetricsPins(root, { coreDir = defaultCoreDir(), home = join(coreDir, '..') } = {}) {
  const out = { folders: [], unknown: [] };
  const missing = (e) => e && (e.code === 'ENOENT' || e.code === 'ENOTDIR');
  let index;
  try { index = JSON.parse(readFileSync(join(coreDir, 'index.json'), 'utf8')); }
  catch (e) { if (!missing(e)) out.unknown.push({ what: join(coreDir, 'index.json'), code: (e && e.code) || 'unparseable' }); return out; }
  if (!Array.isArray(index)) return out; // registryShapeProblem reports it
  for (const entry of index) {
    const raw = registryEntryPath(entry);
    const id = entry && entry.workspace_id;
    if (typeof raw !== 'string' || !isSafeWorkspaceId(id) || canonical(expandHome(raw, home)) !== root) continue;
    const pin = join(coreDir, 'workspaces', id, 'metrics', 'storage-path.txt');
    try { const folder = readFileSync(pin, 'utf8').trim(); if (folder) out.folders.push({ folder, ambiguous: false }); }
    catch (e) { if (!missing(e)) out.unknown.push({ what: pin, code: (e && e.code) || 'error' }); }
  }
  return out;
}

function expandHome(p, home) {
  return p === '~' || p.startsWith('~/') ? join(home, p.slice(1)) : p;
}

/**
 * When this workspace was last active: { t, unknown }. Its own ordinary last-active file in a real
 * legacy folder wins; a genuinely absent file falls back to the registry field. A link, a second
 * name, a FIFO or a read error is never opened or trusted, and is reported in `unknown`: the
 * registry date is still returned, but a choice between duplicates must not rest on it.
 */
function lastActive(coreDir, id, indexEntry) {
  const dir = join(coreDir, 'workspaces', id), file = join(dir, 'last-active');
  let unknown = null;
  if (legacyFolderState(dir) === 'other') unknown = 'the workspace folder is a link or not a folder';
  else if (legacyFolderState(dir) === 'folder') {
    const leaf = legacyLeafState(file);
    if (leaf === 'other') unknown = 'last-active is a link, has a second name, or is not an ordinary file';
    else if (leaf === 'file') {
      try {
        const t = Date.parse(readFileSync(file, 'utf8').trim());
        if (!Number.isNaN(t)) return { t, unknown: null };
      } catch (e) { if (e.code !== 'ENOENT') unknown = `last-active could not be read (${e.code || 'error'})`; }
    }
  }
  const t = Date.parse(indexEntry?.last_active || '');
  return { t: Number.isNaN(t) ? null : t, unknown };
}

/** Build the manifest. Pure read. */
export function buildManifest({ coreDir = defaultCoreDir(), table = { entries: {} }, now = new Date(), applyHarness = null } = {}) {
  const home = join(coreDir, '..');
  // The registry is read once, and the fingerprint is of the exact bytes classified. A read
  // that fails, or bytes that don't parse, are classified as empty (as before) but marked
  // 'unreadable', so that result is never recorded as a finished check.
  let index = [];
  let indexSha;
  try {
    const raw = readFileSync(join(coreDir, 'index.json'));
    indexSha = createHash('sha256').update(raw).digest('hex');
    try { index = JSON.parse(raw.toString('utf8')); } catch { indexSha = 'unreadable'; }
  } catch (e) { indexSha = e.code === 'ENOENT' ? 'absent' : 'unreadable'; }
  const byId = new Map();
  for (const e of Array.isArray(index) ? index : []) if (e && e.workspace_id) byId.set(e.workspace_id, e);

  const wsRoot = join(coreDir, 'workspaces');
  const dirs = existsSync(wsRoot)
    ? readdirSync(wsRoot).filter((n) => { try { return lstatSync(join(wsRoot, n)).isDirectory(); } catch { return false; } })
    : [];
  const ids = [...new Set([...dirs, ...byId.keys()])].sort();

  const entries = ids.map((id) => {
    const reg = byId.get(id) || null;
    const dir = join(wsRoot, id);
    const dirExists = dirs.includes(id);
    // Parsed and fingerprinted from one read, as the registry is: the record must name the bytes
    // the classifier used. An unreadable or unparseable manifest is classified as empty, as
    // before, and marked 'unreadable' so that result is never recorded.
    let manifest = {};
    let manifestSha = 'absent';
    if (dirExists && legacyLeafState(join(dir, 'workspace.json')) === 'other') {
      // Not this workspace's own ordinary file: never opened, classified as empty, and marked so the
      // result is not recorded. The copy step holds on it by name.
      manifestSha = 'unreadable';
    } else if (dirExists) {
      try {
        const raw = readFileSync(join(dir, 'workspace.json'));
        manifestSha = createHash('sha256').update(raw).digest('hex');
        try { manifest = JSON.parse(raw.toString('utf8')) || {}; } catch { manifestSha = 'unreadable'; }
      } catch (err) { manifestSha = err.code === 'ENOENT' ? 'absent' : 'unreadable'; }
    }
    const files = dirExists ? dataFiles(dir) : [];
    const rawPath = registryEntryPath(reg);
    const path = rawPath ? canonical(expandHome(rawPath, home)) : null;
    const pathExists = path ? existsSync(path) : false;

    const tableEntry = table.entries?.[id];
    let harness = 'unknown';
    let harnessEvidence = 'not in the harness table and no harness field recorded';
    if (tableEntry && HARNESS_RE.test(tableEntry.harness || '') && tableEntry.harness !== 'unknown') {
      harness = tableEntry.harness; harnessEvidence = `table: ${tableEntry.evidence || 'no evidence recorded'}`;
    } else if (tableEntry && tableEntry.harness === 'unknown') {
      harnessEvidence = `table marks unknown: ${tableEntry.evidence || 'no evidence recorded'}`;
    } else if (typeof manifest.harness === 'string' && HARNESS_RE.test(manifest.harness)) {
      harness = manifest.harness; harnessEvidence = 'workspace.json harness field';
    }
    const unlabeled = harness === 'unknown' && !(tableEntry && tableEntry.harness === 'unknown');
    // A person may select a registered row, whose path exists, to be kept as history and not imported. It needs
    // recorded evidence and no harness label; a malformed selection is held, never taken as a guess.
    const retainedSelection = tableEntry && tableEntry.disposition === RETAINED_HISTORY;
    const retainedValid = retainedSelection && typeof tableEntry.evidence === 'string' && tableEntry.evidence.trim() && !tableEntry.harness;

    const e = {
      workspace_id: id, registered: !!reg, dir_exists: dirExists, path, path_exists: pathExists, manifest_sha256: manifestSha,
      harness, harness_evidence: harnessEvidence, data_files: files.length,
      sample_files: files.slice(0, 5), class: null, reason: null,
      _unlabeled: unlabeled,
    };
    if (!reg) {
      e.class = files.length ? 'orphan-unregistered' : 'empty';
      e.reason = files.length ? 'workspace folder with data but no registry entry' : 'no registry entry and no data';
    } else if (!pathExists) {
      e.class = 'orphan-gone'; e.reason = 'registered path no longer exists';
    }
    if (!e.class && retainedSelection) {
      if (retainedValid) { e.class = 'history'; e.reason = `legacy history retained, not imported (${tableEntry.evidence.trim()})`; }
      else { e.class = 'hold'; e.reason = `a ${RETAINED_HISTORY} selection needs recorded evidence and no harness label`; }
    }
    const active = lastActive(coreDir, id, reg);
    e._last = active.t;
    if (active.unknown) e.last_active_unknown = active.unknown;
    return e;
  });

  // General harness rule for workspaces with no recorded harness: the harness
  // running the apply claims one only when it is the sole registration for its path.
  const perPath = new Map();
  for (const e of entries) {
    if ((e.class && e.class !== 'history') || !e.path) continue;   // a retained-history row still counts: selecting one of two never lets the running harness claim the other
    perPath.set(e.path, (perPath.get(e.path) || 0) + 1);
  }
  for (const e of entries) {
    if (e.class || e.harness !== 'unknown') continue;
    if (e._unlabeled && applyHarness && perPath.get(e.path) === 1) {
      e.harness = applyHarness;
      e.harness_evidence = `general rule: sole registration for its path, claimed by ${applyHarness}`;
    } else {
      e.class = 'hold';
      e.reason = e._unlabeled && perPath.get(e.path) > 1 ? 'harness-unknown: path has several unlabeled registrations' : 'harness-unknown';
    }
  }

  // Duplicate registrations: same canonical path and harness.
  const groups = new Map();
  for (const e of entries) {
    if (e.class) continue;
    const key = `${e.path}\u0000${e.harness}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  for (const group of groups.values()) {
    if (group.length === 1) { group[0].class = 'migrate'; group[0].reason = 'single registration'; continue; }
    const pointer = readJson(join(group[0].path, 'workspace.json'), {});
    let live = group.find((e) => e.workspace_id === pointer.workspace_id);
    let why = live ? `project pointer names ${live.workspace_id}` : null;
    const unsure = group.find((e) => e.last_active_unknown);
    if (!live && unsure) why = `last-active of ${unsure.workspace_id} unknown: ${unsure.last_active_unknown}`;
    else if (!live) {
      const dated = group.filter((e) => e._last !== null).sort((a, b) => b._last - a._last);
      if (dated.length === group.length && dated[0]._last !== dated[1]._last) {
        live = dated[0]; why = `newest last-active (${new Date(live._last).toISOString()})`;
      }
    }
    for (const e of group) {
      if (!live) { e.class = 'hold'; e.reason = `duplicate-no-tiebreak with ${group.filter((x) => x !== e).map((x) => x.workspace_id).join(', ')}${why ? ` (${why})` : ''}`; }
      else if (e === live) { e.class = 'migrate'; e.reason = `live duplicate: ${why}`; }
      else { e.class = 'supersede'; e.reason = `duplicate of ${live.workspace_id}: ${why}`; }
    }
  }

  for (const e of entries) { delete e._last; delete e._unlabeled; }
  const counts = {};
  for (const e of entries) counts[e.class] = (counts[e.class] || 0) + 1;
  const flagged = entries.filter((e) => e.class === 'hold' || e.class === 'orphan-unregistered' || e.class === 'history')
    .map((e) => ({ workspace_id: e.workspace_id, class: e.class, reason: e.reason, harness_evidence: e.harness_evidence, sample_files: e.sample_files }));
  return { generated_at: now.toISOString(), core_dir: coreDir, table_version: table.version ?? null, index_sha256: indexSha, counts, flagged, entries };
}

// ---------- apply ----------

// Statuses that mean the project's state is not migrated and needs attention or a retry.
const BLOCKED_STATUSES = new Set(['held', 'legacy-held', 'migration-incomplete', 'receipt-unverified', 'lock-held']);
const LOCK_STALE_MS = 15 * 60 * 1000;
const RECEIPT = MIGRATION_RECEIPT;
const LEGACY_MANIFEST = 'legacy-workspace.json';
// Per-project records the new layout keeps; lock artifacts and the retired canary are not copied.
const SKIP_ON_COPY = [/\.lock(\.g\d+)?(\.done)?$/, /\.lock\.g\d+\.done$/, /^\.DS_Store$/, /^visibility-canary\.json$/];
// Files that belong in the 'hot' state location (append-heavy or lock-bearing).
const HOT_TOP = new Set(['metrics', 'capability-history.jsonl', 'capability-state.json']);

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/**
 * Ready a destination inside one of `stateDirs` (folders stateDir has already checked): every folder
 * between them is made one level at a time and must be a real folder, and the file itself is absent
 * or an ordinary file. A link anywhere on the way holds the run before anything lands outside.
 */
function prepareDest(stateDirs, to) {
  const base = stateDirs.find((d) => containedPath(d, to));
  if (!base) throw new LegacyStateError('DESTINATION_UNSAFE', to, 'destination outside the project state');
  try {
    ensureRealFolders(base, relative(base, dirname(to)));
    assertOrdinaryLeaf(to);
  } catch (e) {
    if (e.code === 'FOLDER_UNSAFE' || e.code === 'FILE_UNSAFE') throw new LegacyStateError('DESTINATION_UNSAFE', to, e.message);
    throw e;
  }
}

/** The project's `_memories` folder, which holds the close lock: made if absent, refused if it is a link or not a folder. */
function lockParent(real) {
  try { return ensureRealFolders(real, '_memories'); }
  catch (e) { if (e.code === 'FOLDER_UNSAFE') throw new LegacyStateError('DESTINATION_UNSAFE', join(real, '_memories'), e.message); throw e; }
}

function copyTree(src, dest, recorded, stateDirs) {
  for (const rel of listFiles(src, { strict: true })) {
    const base = rel.split('/').pop();
    if (SKIP_ON_COPY.some((re) => re.test(base))) continue;
    const from = join(src, rel);
    const to = join(dest, rel);
    prepareDest(stateDirs, to);
    copyFileSync(from, to);
    recorded.push({ from, to, sha256: sha256(from), length: statSync(from).size });
  }
}

/**
 * A receipt is only a claim. `complete: true` says nothing about whether the files it
 * lists are there, and a destination it names is only safe to write to if it lies inside
 * this project's own state. So it is trusted only when this install signed it (a forged,
 * copied or git-tracked receipt reads as unsigned), it names this project's folder as its
 * `root`, every destination resolves inside the state, and every listed file exists. The root
 * is compared canonically on both sides, so the same folder respelled by letter case on a
 * case-insensitive disk matches; a receipt with no root, or one written for another folder,
 * is refused even when it lists no files. Files are checked by existence, not hash: the
 * project's copies legitimately change after migration. Returns { ok, receipt, problems }.
 */
function verifiedReceipt({ root, harness, coreDir, stateDirs }) {
  const raw = readSignedFile({ root, harness, name: RECEIPT, coreDir });
  if (raw === null) return { ok: false, problems: ['receipt is not signed by this install, or git tracks it'] };
  let receipt;
  try { receipt = JSON.parse(raw); } catch { return { ok: false, problems: ['receipt is not valid JSON'] }; }
  if (!receipt || receipt.complete !== true) return { ok: false, receipt, problems: ['receipt does not say complete'] };
  if (!Array.isArray(receipt.files)) return { ok: false, receipt, problems: ['receipt has no file list'] };
  const problems = [];
  if (typeof receipt.root !== 'string') problems.push('receipt names no root');
  else if (canonical(receipt.root) !== canonical(root)) problems.push(`receipt was written for another folder: ${receipt.root}`);
  // A receipt written before the state folder took its visible name lists destinations under the
  // older name; they are read as the same files in the renamed folder.
  const older = join(root, LEGACY_STATE_DIRNAME) + sep;
  receipt.files = receipt.files.map((f) => (f && typeof f.to === 'string' && f.to.startsWith(older) ? { ...f, to: join(root, STATE_DIRNAME, f.to.slice(older.length)) } : f));
  for (const f of receipt.files) {
    if (!f || typeof f.to !== 'string') { problems.push('a receipt entry has no destination'); continue; }
    if (!stateDirs.some((d) => containedPath(d, f.to))) { problems.push(`destination outside this project's state: ${f.to}`); continue; }
    let st;
    try { st = lstatSync(f.to); } catch { if (!f.pending) problems.push(`missing: ${f.to}`); continue; }
    if (!st.isFile()) problems.push(`not a regular file: ${f.to}`);
  }
  return { ok: problems.length === 0, receipt, problems };
}

/**
 * Settle an append an earlier drift check recorded but may not have finished, before
 * anything new is appended. The recorded range of the source is re-read and must still
 * hash to what was recorded. In the project's copy, whatever sits past the recorded offset
 * is one of: the whole tail (done), part of the tail (cut back to the offset and append it
 * whole), or nothing (append it). Anything else is not ours to overwrite.
 * Returns { known } (the entry as if the append had completed) or { conflict: true }.
 */
function resolvePendingAppend({ from, known }) {
  const { from_offset: fromOffset, from_length: fromLength, to_offset: toOffset, tail_sha: tailSha } = known.pending;
  const source = readFileSync(from);
  const tail = source.subarray(fromOffset, fromLength);
  if (source.length < fromLength || createHash('sha256').update(tail).digest('hex') !== tailSha) return { conflict: true };
  const to = known.to;
  const current = existsSync(to) ? readFileSync(to) : Buffer.alloc(0);
  if (current.length < toOffset) return { conflict: true };
  const extra = current.subarray(toOffset);
  if (!(extra.length >= tail.length && extra.subarray(0, tail.length).equals(tail))) {
    if (!tail.subarray(0, extra.length).equals(extra)) return { conflict: true };
    if (extra.length) truncateSync(to, toOffset);
    appendFileSync(to, tail);
  }
  return { known: { from, to, sha256: createHash('sha256').update(source.subarray(0, fromLength)).digest('hex'), length: fromLength } };
}

function manifestPath(coreDir) { return join(coreDir, 'migration-manifest.json'); }

/**
 * The "already migrated" marks for the workspaces on one project path: what an older install recorded
 * in the account's migration-manifest.json (read only, never written now), plus the ids named by this
 * project's own signed receipts, one per harness. A receipt counts only when it passes the same check
 * as the running harness's own (signed, complete, every listed file inside that harness's state and
 * present); one that fails contributes nothing and is named in `unverified`, so release waits.
 */
function migratedMarks(coreDir, real, unverified = []) {
  const marks = new Map();
  const prior = readJson(manifestPath(coreDir), null);
  for (const e of prior?.entries || []) if (e.migrated_at) marks.set(e.workspace_id, { migrated_at: e.migrated_at, migrated_to: e.migrated_to, migrated_by: e.migrated_by });
  let harnesses = [];
  try { harnesses = readdirSync(join(real, STATE_DIRNAME), { withFileTypes: true }).filter((d) => d.isDirectory() && HARNESS_RE.test(d.name)).map((d) => d.name); } catch { /* no state folder yet */ }
  for (const h of harnesses) {
    const durable = stateDir({ root: real, harness: h, kind: 'durable', coreDir });
    const hot = stateDir({ root: real, harness: h, kind: 'hot', coreDir });
    if (!durable || !hot) continue;
    if (readSignedFile({ root: real, harness: h, name: RECEIPT, coreDir }) === null) continue;
    const checked = verifiedReceipt({ root: real, harness: h, coreDir, stateDirs: [durable.dir, hot.dir] });
    if (!checked.ok) { if (checked.receipt?.complete === true) unverified.push({ harness: h, problems: checked.problems.slice(0, 10) }); continue; }
    const receipt = checked.receipt;
    for (const id of [receipt.live, ...(Array.isArray(receipt.superseded) ? receipt.superseded : [])]) {
      if (typeof id === 'string' && id) marks.set(id, { migrated_at: receipt.migrated_at, migrated_to: join(real, STATE_DIRNAME, h), migrated_by: h });
    }
  }
  return marks;
}

/**
 * Classify the legacy workspaces (a pure read of the account's older folders) and merge the migrated
 * marks for `real`. `mutate(manifest)` may add marks in memory. Nothing is written to the account's
 * folder and no account-wide lock is taken: the project's close lock, held by the caller, is the only
 * serialization, and a mark persists as the project's signed receipt.
 */
function withManifest(coreDir, table, applyHarness, mutate, real, unverified) {
  const marks = migratedMarks(coreDir, real, unverified);
  const m = buildManifest({ coreDir, table, applyHarness });
  for (const e of m.entries) if (marks.has(e.workspace_id)) Object.assign(e, marks.get(e.workspace_id));
  const out = mutate ? mutate(m) : undefined;
  return { manifest: m, out };
}

/**
 * Whether git tracks `rel`: true, false, or 'unknown'. Only two answers count as "no": exit 1 from
 * --error-unmatch (the path is not tracked), or git's "not a git repository" when no `.git` entry
 * exists at the root or above it and the caller named no repository of its own (GIT_DIR or
 * GIT_WORK_TREE). A `.git` that git cannot use is damaged metadata, not absence; a named repository
 * this check does not consult may track the file.
 * Any other failure (git missing, an I/O error, a timeout) is unknown, and unknown never licenses
 * rewriting the file. The question is asked of the project's own repository and index: inherited
 * GIT_* settings are not passed on.
 */
function gitTracks(root, rel) {
  const named = Object.keys(process.env).some((k) => ['GIT_DIR', 'GIT_WORK_TREE'].includes(k.toUpperCase()));
  const env = gitSafeEnv(Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_'))));
  try {
    execFileSync('git', gitSafeArgs(['-C', root, 'ls-files', '--error-unmatch', rel]), { stdio: ['ignore', 'ignore', 'pipe'], timeout: 3000, env });
    return true;
  } catch (e) {
    if (e?.status === 1) return false;
    if (e?.status === 128 && /not a git repository/i.test(String(e.stderr || '')) && !named && !gitEntryAtOrAbove(root)) return false;
    return 'unknown';
  }
}
function gitEntryAtOrAbove(root) {
  for (let dir = root; ; dir = dirname(dir)) {
    try { lstatSync(join(dir, '.git')); return true; } catch (e) { if (e.code !== 'ENOENT') return true; }
    if (dirname(dir) === dir) return false;
  }
}

/**
 * Migrate one project root for one harness. Returns a summary:
 *   { status: 'migrated' | 'already-migrated' | 'nothing-to-migrate' | 'held' | 'lock-held', ... }
 * plus `move_waiting: { code, file }` when the record step met a moved project whose carry failed.
 * `opts.onEvent` receives the state events (a move noted or left incomplete) of its state writes.
 */
export function applyMigration(opts = {}) {
  try { return duringMigration(() => applyMigrationInner(opts)); }
  catch (e) {
    // The marker stays, so nothing reads the half-copied state; the old workspace is untouched.
    if (e instanceof LegacyStateError) return { status: 'legacy-held', root: canonical(opts.root), code: e.code, path: e.path, reason: e.message };
    throw e;
  }
}

// A finished migration is recorded in the project, signed, with fingerprints of everything that
// could give it new work: the legacy registry and the classification table. While both match,
// a startup returns from the record without taking the project's close lock or the shared
// manifest and registry locks, so one project's startup never queues behind another's.
const CHECK_RECORD = 'migration-check.json';
// Older fast records can omit unresolved pointer state; revalidate them once.
const CHECK_RECORD_VERSION = 1;
const RECORDABLE = new Set(['migrated', 'already-migrated', 'nothing-to-migrate']);

const historyField = (history) => (history.length ? { history } : {});

const tableSha = (table) => createHash('sha256').update(JSON.stringify(table)).digest('hex');

/** What a pass classified from: the registry bytes, the table, and the legacy manifest of every
 *  registration on this path (any harness; its own workspace.json can name the harness). */
function classifiedInputs(manifest, real, table) {
  return { index_sha256: manifest.index_sha256, table_sha256: tableSha(table),
    path_entries: manifest.entries.filter((e) => e.path === real).map((e) => ({ workspace_id: e.workspace_id, manifest_sha256: e.manifest_sha256 })) };
}

function currentMigrationCheck({ real, harness, coreDir, table }) {
  if (existsSync(join(real, STATE_DIRNAME, harness, MIGRATING_MARKER))) return null;
  const raw = readSignedFile({ root: real, harness, name: CHECK_RECORD, coreDir });
  if (raw === null) return null;
  let rec;
  try { rec = JSON.parse(raw); } catch { return null; }
  if (!rec || rec.validation_version !== CHECK_RECORD_VERSION || rec.harness !== harness || rec.root !== real || !RECORDABLE.has(rec.status) || !Array.isArray(rec.path_entries)) return null;
  const index = fileSha(join(coreDir, 'index.json'));
  if (index === 'unreadable' || index !== rec.index_sha256 || tableSha(table) !== rec.table_sha256) return null;
  for (const e of rec.path_entries) {
    if (!e || !isSafeWorkspaceId(e.workspace_id)) return null;
    // A recorded check proves what was read then, not where this path leads now. If the legacy store
    // or this workspace is no longer a real folder, nothing under it is opened and the full path
    // (which holds or skips it) decides.
    if (legacyFolderState(join(coreDir, 'workspaces')) === 'other' || legacyFolderState(join(coreDir, 'workspaces', e.workspace_id)) === 'other') return null;
    // The same for the manifest file itself: only its own ordinary file is opened.
    if (legacyLeafState(join(coreDir, 'workspaces', e.workspace_id, 'workspace.json')) === 'other') return null;
    const now = fileSha(join(coreDir, 'workspaces', e.workspace_id, 'workspace.json'));
    if (now === 'unreadable' || now !== e.manifest_sha256) return null;
  }
  // The receipt is re-checked every time, as the full path does: project-local reads, no lock.
  if (rec.status !== 'nothing-to-migrate') {
    const durable = stateDir({ root: real, harness, kind: 'durable', coreDir });
    const hot = stateDir({ root: real, harness, kind: 'hot', coreDir });
    if (!durable || !hot || !verifiedReceipt({ root: real, harness, coreDir, stateDirs: [durable.dir, hot.dir] }).ok) return null;
  }
  return { status: rec.status === 'nothing-to-migrate' ? 'nothing-to-migrate' : 'already-migrated', root: real, harness,
    live: rec.live ?? null, superseded: rec.superseded || [], files: 0, released: rec.released ?? false, ...historyField(Array.isArray(rec.history) ? rec.history : []), fast: true };
}

/** Write the check record. Returns { code, file } when a moved project's carry failed on the way; otherwise nothing. */
function recordMigrationCheck({ real, harness, coreDir, result, inputs, now, onEvent }) {
  // A root pointer kept because git could not say, or a release held on a sibling's damaged receipt,
  // is unresolved: every run re-inspects it and says so.
  if (!RECORDABLE.has(result.status) || result.metrics_held || result.root_pointer || result.release_held || !inputs) return;
  // Only a classification made from bytes that were all read is recorded.
  if (inputs.index_sha256 === 'unreadable' || inputs.path_entries.some((e) => e.manifest_sha256 === 'unreadable')) return;
  try {
    const durable = stateDir({ root: real, harness, kind: 'durable', coreDir, forWrite: true, onEvent });
    writeSignedFile({ dir: durable.dir, name: CHECK_RECORD, coreDir, body: JSON.stringify({
      validation_version: CHECK_RECORD_VERSION,
      status: result.status, root: real, harness, live: result.live ?? null, superseded: result.superseded || [],
      released: result.released ?? false, history: result.history || [], checked_at: now.toISOString(), ...inputs,
    }, null, 2) + '\n' });
  } catch (e) {
    // No record just means the next startup takes the full path; a carry that failed is the move waiting on that file.
    if (e?.code === 'STATE_MOVE_CARRY_FAILED') return { code: e.code, file: e.file };
  }
}

function applyMigrationInner(opts = {}) {
  const { root, harness = detectStateHarness(), coreDir = defaultCoreDir(), table = { entries: {} }, now = new Date(), onEvent } = opts;
  assertHarnessName(harness);
  const real = canonical(root);
  const fast = currentMigrationCheck({ real, harness, coreDir, table });
  if (fast) return fast;
  const seen = {};
  const result = fullMigration({ root, harness, coreDir, table, now, seen, onEvent });
  if (typeof opts.beforeRecord === 'function') opts.beforeRecord();   // test seam: a change after the pass, before the record
  const waiting = recordMigrationCheck({ real, harness, coreDir, result, inputs: seen.inputs, now, onEvent });
  return waiting ? { ...result, move_waiting: waiting } : result;
}

function fullMigration({ root, harness, coreDir, table, now, seen, onEvent }) {
  assertHarnessName(harness);
  // The legacy store's own folder is checked before it is listed: a link there would make every
  // read below somebody else's files.
  assertLegacyFolder(join(coreDir, 'workspaces'));
  const real = canonical(root);
  const iso = now.toISOString();
  const lockFile = join(lockParent(real), '_close.lock');
  const lock = acquireFileLock(lockFile, { extra: { session_id: `migrate-${harness}` }, staleMs: LOCK_STALE_MS, hardStaleMs: 2 * LOCK_STALE_MS });
  if (!lock.ok) return { status: 'lock-held', root: real, reason: lock.reason };
  return withAcquiredFileLock(lockFile, lock.nonce, () => {
    const { manifest } = withManifest(coreDir, table, harness, undefined, real);
    seen.inputs = classifiedInputs(manifest, real, table);
    const mine = manifest.entries.filter((e) => e.path === real && e.harness === harness);
    const held = manifest.entries.filter((e) => e.path === real && e.class === 'hold');
    const history = manifest.entries.filter((e) => e.path === real && e.class === 'history').map((e) => ({ workspace_id: e.workspace_id, reason: e.reason }));
    const live = mine.find((e) => e.class === 'migrate');
    const dups = mine.filter((e) => e.class === 'supersede');
    if (!live && !dups.length) {
      const marker = join(real, STATE_DIRNAME, harness, MIGRATING_MARKER);
      if (existsSync(marker)) return { status: 'migration-incomplete', root: real, harness, reason: 'an earlier migration stopped part-way and there is no legacy state left to finish it from' };
      return { status: held.length ? 'held' : 'nothing-to-migrate', root: real, harness, held: held.map((e) => ({ workspace_id: e.workspace_id, reason: e.reason })), ...historyField(history) };
    }

    const durable = stateDir({ root: real, harness, kind: 'durable', coreDir, forWrite: true, onEvent });
    const hot = stateDir({ root: real, harness, kind: 'hot', coreDir, forWrite: true, onEvent });
    const receiptFile = join(durable.dir, RECEIPT);
    let copies = [];
    let metricsHeld = null;
    const markerFile = join(durable.dir, MIGRATING_MARKER);
    if (existsSync(receiptFile)) {
      // A receipt that claims success but does not match the disk is never trusted and
      // never repaired over: the project's copies may have moved on since. A person decides.
      const checked = verifiedReceipt({ root: real, harness, coreDir, stateDirs: [durable.dir, hot.dir] });
      if (!checked.ok) return { status: 'receipt-unverified', root: real, harness, problems: checked.problems.slice(0, 10) };
      // A workspace an older install registered after the receipt was written is not covered
      // by it. It is copied, as a kept duplicate and never over live state, before anything is
      // marked migrated or released.
      const covered = new Set([checked.receipt.live, ...(checked.receipt.superseded || [])].filter(Boolean));
      const late = [...(live ? [live] : []), ...dups].filter((e) => !covered.has(e.workspace_id));
      if (late.length) {
        // The same rule as a first migration: each late source is a real folder, checked before the
        // marker, the copy and the receipt change, so a refusal leaves the earlier receipt as it was.
        for (const e of late) { assertSafeWorkspaceId(e.workspace_id); assertLegacyFolder(join(coreDir, 'workspaces', e.workspace_id)); }
        atomicWriteFileSync(markerFile, `${iso}\n`);
        for (const e of late) assertLegacyContents(join(coreDir, 'workspaces', e.workspace_id));
        const lateCopies = [];
        for (const e of late) {
          assertSafeWorkspaceId(e.workspace_id);
          const src = join(coreDir, 'workspaces', e.workspace_id);
          if (existsSync(src)) copyTree(src, join(durable.dir, 'superseded', e.workspace_id), lateCopies, [durable.dir, hot.dir]);
        }
        for (const c of lateCopies) {
          if (sha256(c.to) !== c.sha256) throw new Error(`copy verification failed: ${c.to}`);
        }
        writeSignedFile({ dir: durable.dir, name: RECEIPT, coreDir, body: JSON.stringify({
          ...checked.receipt,
          superseded: [...(checked.receipt.superseded || []), ...late.map((e) => e.workspace_id)],
          files: [...checked.receipt.files, ...lateCopies.map((c) => ({ from: c.from, to: c.to, sha256: c.sha256, length: c.length }))],
          late_registered_at: iso,
        }, null, 2) + '\n' });
      }
      rmSync(markerFile, { force: true });
      copies = null;
    }

    if (copies) {
      // Each workspace about to be copied from must itself be a real folder. Checked before the
      // marker, the copy and the MOVED note, so a refusal leaves both sides exactly as found.
      for (const e of [...(live ? [live] : []), ...dups]) { assertSafeWorkspaceId(e.workspace_id); assertLegacyFolder(join(coreDir, 'workspaces', e.workspace_id)); }
      atomicWriteFileSync(markerFile, `${iso}\n`);
      // Every source is walked in full before the first byte is copied: a link, a second-named file
      // or a non-ordinary file anywhere inside holds the migration with nothing copied. The marker is
      // already down, so the project's state stays fenced until the legacy folder is put right.
      for (const e of [...(live ? [live] : []), ...dups]) assertLegacyContents(join(coreDir, 'workspaces', e.workspace_id));
      const toCopy = [...(live ? [{ e: live, superseded: false }] : []), ...dups.map((e) => ({ e, superseded: true }))];
      for (const { e, superseded } of toCopy) {
        assertSafeWorkspaceId(e.workspace_id);
        const src = join(coreDir, 'workspaces', e.workspace_id);
        if (!existsSync(src)) continue;
        if (superseded) {
          copyTree(src, join(durable.dir, 'superseded', e.workspace_id), copies, [durable.dir, hot.dir]);
          continue;
        }
        // Live workspace: hot files to the hot location, everything else to durable.
        for (const name of readdirSync(src)) {
          const from = join(src, name);
          let st;
          try { st = lstatSync(from); } catch (e) { throw new LegacyStateError('LEGACY_UNREADABLE', from, `cannot stat (${e.code || e.message})`); }
          if (st.isSymbolicLink()) throw new LegacyStateError('LEGACY_SYMLINK', from, 'symlink inside the legacy workspace');
          const target = HOT_TOP.has(name) ? hot.dir : durable.dir;
          if (st.isDirectory()) { copyTree(from, join(target, name), copies, [durable.dir, hot.dir]); continue; }
          if (SKIP_ON_COPY.some((re) => re.test(name))) continue;
          // The legacy manifest is kept verbatim beside the live one, which is built from its fields.
          const to = join(target, name === 'workspace.json' ? LEGACY_MANIFEST : name);
          if (name === 'last-bootstrap.json') {
            // A control file: carried over signed for this project's folder, so it verifies only here.
            writeSignedFile({ dir: target, name, body: readFileSync(from), coreDir, mode: 0o600, root: real });
          } else {
            prepareDest([durable.dir, hot.dir], to);
            copyFileSync(from, to);
          }
          copies.push({ from, to, sha256: sha256(from), length: statSync(from).size });
        }
      }
      for (const c of copies) {
        const got = sha256(c.to);
        if (got !== c.sha256) throw new Error(`copy verification failed: ${c.to}`);
      }
      // The legacy metrics pin arrives unsigned. It is signed here only if it names a place metrics
      // may live; anything else stays unsigned, which readers ignore.
      if (live) {
        const pinFile = join(hot.dir, 'metrics', 'storage-path.txt');
        if (existsSync(pinFile)) {
          const pinned = readFileSync(pinFile, 'utf8').trim();
          const homeDir = dirname(coreDir);
          // A peer that has not migrated yet still keeps its pin in its old workspace, where the
          // project scan cannot see it, so those are read here: a folder two projects' pins name
          // is signed for neither, whichever migrates first.
          const legacyPeers = manifest.entries.filter((e) => e.path !== real && e.dir_exists && readTextOrNull(join(coreDir, 'workspaces', e.workspace_id, 'metrics', 'storage-path.txt')) === pinned);
          const otherProjects = otherProjectsNamingFolder(pinned, { projectDir: real, home: homeDir, env: { CORE_HARNESS: harness } });
          if (metricsStorageAllowed(pinned, { projectDir: real, home: homeDir }) && !legacyPeers.length && !otherProjects.length) {
            writePinSigned({ dir: dirname(pinFile), path: pinned, root: real, coreDir });
            // Recorded as history: the signed pin and this durable marker let the purge and the notice
            // name the folder. Neither routes writes; captured rows go to the project. A marker that
            // cannot be persisted stops completion (no receipt, old state not released, `.migrating`
            // stays) so a later run resumes once the obstruction is cleared. A moved project's carry
            // that fails in the marker's own state write is the move's failure, not the marker's: it
            // leaves unchanged, as it does from the other state writes here.
            try {
              markMetricsEverExternal({ projectDir: real, harness, home: homeDir, coreDir, folder: pinned });
            } catch (e) {
              if (e?.code === 'STATE_MOVE_CARRY_FAILED') throw e;
              throw new LegacyStateError('METRICS_MARKER_UNPERSISTED', pinned, `carried metrics pin's redirect marker could not be written (${e && e.message})`);
            }
          } else if (metricsStorageAllowed(pinned, { projectDir: real, home: homeDir })) {
            // Ambiguous: left unsigned, and recorded so the scaffold and the readiness summary can say so.
            metricsHeld = { folder: pinned, also_named_by: [...legacyPeers.map((e) => e.path), ...otherProjects] };
            writeHeldSigned({ dir: dirname(pinFile), folder: pinned, alsoNamedBy: metricsHeld.also_named_by, coreDir });
          }
        }
      }

      // The migrated manifest keeps the old workspace id as project_id (export pseudonym
      // continuity). Each capture switch is decided from three inputs: the manifest already in the
      // project (read as updateManifest reads it: verified in full, or only its opt-outs when it
      // does not verify), the legacy manifest, and the root pointer. A `false` from any of them
      // wins. A `true` carries only from the legacy manifest, and only when no input says false;
      // the pointer is unsigned, so it can switch capture off, never on. With no input setting a
      // switch, the manifest keeps what it had.
      const pointer = readJson(join(real, 'workspace.json'), {});
      if (live) {
        const legacy = readJson(join(coreDir, 'workspaces', live.workspace_id, 'workspace.json'), {});
        const { workspace_id: _id, path: _path, project_path: _pp, metrics_enabled: _me, turn_capture: _tc, ...kept } = legacy && typeof legacy === 'object' ? legacy : {};
        const current = readManifest({ root: real, harness, coreDir }) ?? readCaptureOptOuts(join(durable.dir, 'workspace.json'));
        const switches = {};
        for (const k of ['metrics_enabled', 'turn_capture']) {
          if ([current?.[k], legacy?.[k], pointer?.[k]].includes(false)) switches[k] = false;
          else if (legacy?.[k] === true) switches[k] = true;
        }
        updateManifest({ root: real, harness, coreDir, fields: { ...kept, ...switches, project_id: live.workspace_id, harness, migrated_from: live.workspace_id }, onEvent });
      }

      writeSignedFile({ dir: durable.dir, name: RECEIPT, coreDir, body: JSON.stringify({
        complete: true, migrated_at: iso, harness, root: real,
        live: live ? live.workspace_id : null, superseded: dups.map((e) => e.workspace_id),
        files: copies.map((c) => ({ from: c.from, to: c.to, sha256: c.sha256, length: c.length })),
      }, null, 2) + '\n' });
      rmSync(markerFile, { force: true });
    }

    // Record the marks, then release the old surfaces once every harness on the path has migrated.
    const ids = [...(live ? [live.workspace_id] : []), ...dups.map((e) => e.workspace_id)];
    const unverified = [];
    const { out: release } = withManifest(coreDir, table, harness, (m) => {
      for (const e of m.entries) {
        if (ids.includes(e.workspace_id) && !e.migrated_at) Object.assign(e, { migrated_at: iso, migrated_to: durable.dir, migrated_by: harness });
      }
      const onPath = m.entries.filter((e) => e.path === real && e.registered && (e.class === 'migrate' || e.class === 'supersede' || e.class === 'hold'));
      return { allDone: onPath.length > 0 && onPath.every((e) => e.migrated_at), onPath };
    }, real, unverified);

    mutateProjects(coreDir, (entries) => {
      if (entries.some((e) => e && typeof e.path === 'string' && canonical(e.path) === real)) return entries;
      return [...entries, { path: real, registered_at: iso }];
    });

    let released = false;
    let pointerKept = null;   // why the project's root workspace.json was left as it was, when it was
    // A sibling receipt that failed its check holds release even when an older install's account
    // manifest marks the same workspaces migrated: the project's own record outranks that history.
    if (release.allDone && unverified.length === 0) {
      // The note that says where each legacy workspace's state went lives in the project, not in the account's folders.
      const movedNote = join(real, STATE_DIRNAME, 'legacy-moved.md');
      if (!existsSync(movedNote)) {
        const lines = release.onPath.map((e) => `- workspace ${e.workspace_id}: its CORE state now lives in ${e.migrated_to || join(real, STATE_DIRNAME)} (migrated ${e.migrated_at || iso}). Nothing was deleted.`);
        atomicWriteFileSync(movedNote, `# Where the older CORE workspaces for this project went\n\n${lines.join('\n')}\n`);
      }
      const pointerFile = join(real, 'workspace.json');
      const tracked = existsSync(pointerFile) ? gitTracks(real, 'workspace.json') : false;
      if (tracked === 'unknown') pointerKept = 'tracking-unknown';
      if (existsSync(pointerFile) && tracked === false) {
        atomicWriteFileSync(pointerFile, JSON.stringify({ moved: `${STATE_DIRNAME}/`, note: `CORE state for this project now lives in ${STATE_DIRNAME}/<harness>/.` }) + '\n');
      }
      const onIds = new Set(release.onPath.map((e) => e.workspace_id));
      mutateIndex(coreDir, (entries) => entries.map((e) => (e && onIds.has(e.workspace_id) && !e.migrated ? { ...e, migrated: true, migrated_at: iso } : e)));
      released = true;
    }

    return {
      status: copies === null ? 'already-migrated' : 'migrated',
      root: real, harness, live: live ? live.workspace_id : null, superseded: dups.map((e) => e.workspace_id),
      files: copies ? copies.length : 0, released, ...(unverified.length ? { release_held: unverified } : {}), ...historyField(history), ...(pointerKept ? { root_pointer: `kept (${pointerKept})` } : {}), ...(metricsHeld ? { metrics_held: metricsHeld } : {}),
    };
  });
}

// ---------- old builds after migration ----------

function sha256Prefix(file, length) {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    let off = 0;
    while (off < length) {
      const n = readSync(fd, buf, off, length - off, off);
      if (n === 0) break;
      off += n;
    }
    return off === length ? createHash('sha256').update(buf).digest('hex') : null;
  } finally { closeSync(fd); }
}

function readRange(file, start) {
  const bytes = readFileSync(file);
  return bytes.subarray(start);
}

/**
 * An older build of the same harness (a rollback, or a second machine) can keep
 * writing to the legacy workspace after migration. Compare each legacy file with the
 * receipt: an append-only log (*.jsonl) whose recorded prefix is unchanged gets its new
 * tail appended to the in-project copy; anything else that changed or appeared is
 * copied to superseded/legacy-<date>/. The receipt is updated so a re-run is a no-op.
 * Returns { status, root, harness, appended: [...], superseded: [...] }. `opts.onEvent` receives
 * the state events of its state write, as applyMigration's does.
 */
export function checkLegacyDrift(opts = {}) {
  try { return checkLegacyDriftInner(opts); }
  catch (e) {
    if (e instanceof LegacyStateError) return { status: 'legacy-held', root: canonical(opts.root), code: e.code, path: e.path, reason: e.message };
    throw e;
  }
}

function checkLegacyDriftInner({ root, harness = detectStateHarness(), coreDir = defaultCoreDir(), now = new Date(), onEvent } = {}) {
  assertHarnessName(harness);
  const real = canonical(root);
  const durable = stateDir({ root: real, harness, kind: 'durable', coreDir });
  if (!durable) return { status: 'no-state', root: real, harness };
  const receiptFile = join(durable.dir, RECEIPT);
  if (!existsSync(receiptFile)) return { status: 'not-migrated', root: real, harness };
  const hotDir = stateDir({ root: real, harness, kind: 'hot', coreDir, forWrite: true, onEvent });
  const checked = verifiedReceipt({ root: real, harness, coreDir, stateDirs: [durable.dir, hotDir.dir] });
  if (!checked.ok && !checked.receipt) return { status: 'receipt-unverified', root: real, harness, problems: checked.problems.slice(0, 10) };
  if (!checked.receipt.complete) return { status: 'not-migrated', root: real, harness };
  if (!checked.ok) return { status: 'receipt-unverified', root: real, harness, problems: checked.problems.slice(0, 10) };
  const receipt = checked.receipt;

  const lockFile = join(lockParent(real), '_close.lock');
  const lock = acquireFileLock(lockFile, { extra: { session_id: `legacy-drift-${harness}` }, staleMs: LOCK_STALE_MS, hardStaleMs: 2 * LOCK_STALE_MS });
  if (!lock.ok) return { status: 'lock-held', root: real, reason: lock.reason };
  return withAcquiredFileLock(lockFile, lock.nonce, () => {
    const hot = hotDir;
    const stateDirs = [durable.dir, hot.dir];
    const byFrom = new Map((receipt.files || []).map((f) => [f.from, f]));
    const sources = [
      ...(receipt.live ? [{ id: receipt.live, superseded: false }] : []),
      ...(receipt.superseded || []).map((id) => ({ id, superseded: true })),
    ];
    const day = now.toISOString().slice(0, 10);
    const appended = [];
    const superseded = [];
    const persistReceipt = () => writeSignedFile({ dir: durable.dir, name: RECEIPT, coreDir, body: JSON.stringify({ ...receipt, files: [...byFrom.values()], legacy_checked_at: now.toISOString() }, null, 2) + '\n' });
    // Every source is listed before anything is written: an unreadable folder or a symlink
    // must stop the check with the project's copies and the receipt still as they were.
    assertLegacyFolder(join(coreDir, 'workspaces'));
    const listed = sources.map(({ id, superseded: isSup }) => {
      assertSafeWorkspaceId(id);
      const src = join(coreDir, 'workspaces', id);
      assertLegacyFolder(src);
      return { id, isSup, src, rels: existsSync(src) ? listFiles(src, { strict: true }) : [] };
    });
    for (const { id, isSup, src, rels } of listed) {
      for (const rel of rels) {
        const base = rel.split('/').pop();
        if (base === 'MOVED.md' || SKIP_ON_COPY.some((re) => re.test(base))) continue;
        const from = join(src, rel);
        const size = statSync(from).size;
        let known = byFrom.get(from);
        if (known && known.pending) {
          prepareDest(stateDirs, known.to);
          const resolved = resolvePendingAppend({ from, known });
          if (resolved.conflict) {
            // The recorded range is gone from the source, or the project's copy holds something
            // that is neither the tail nor a part of it: keep the legacy bytes aside and say so.
            const aside = join(durable.dir, 'superseded', `legacy-${day}`, id, rel);
            prepareDest(stateDirs, aside);
            copyFileSync(from, aside);
            superseded.push({ from, to: aside, reason: 'unresolved-pending-append' });
            byFrom.set(from, { from, to: known.to, sha256: sha256(from), length: statSync(from).size });
            persistReceipt();
            continue;
          }
          known = resolved.known;
          byFrom.set(from, known);
          persistReceipt();
        }
        if (known && known.sha256 === sha256(from)) continue;

        const top = rel.split('/')[0];
        const defaultTo = isSup
          ? join(durable.dir, 'superseded', id, rel)
          : join(HOT_TOP.has(top) ? hot.dir : durable.dir, rel === 'workspace.json' ? LEGACY_MANIFEST : rel);
        const to = known ? known.to : defaultTo;
        const priorLen = known && typeof known.length === 'number' ? known.length : 0;
        const appendOnly = base.endsWith('.jsonl') && size >= priorLen
          && (!known || known.pending || (typeof known.length === 'number' && sha256Prefix(from, priorLen) === known.sha256));

        if (appendOnly) {
          prepareDest(stateDirs, to);
          const tail = readRange(from, priorLen);
          // Write ahead: the intent reaches the signed receipt before the bytes reach the copy.
          byFrom.set(from, { from, to, sha256: known ? known.sha256 : null, length: priorLen, pending: {
            from_offset: priorLen, from_length: size, to_offset: existsSync(to) ? statSync(to).size : 0,
            tail_sha: createHash('sha256').update(tail).digest('hex'),
          } });
          persistReceipt();
          appendFileSync(to, tail);
          appended.push({ from, to, bytes: size - priorLen });
          byFrom.set(from, { from, to, sha256: sha256(from), length: size });
          persistReceipt();
        } else {
          const aside = join(durable.dir, 'superseded', `legacy-${day}`, id, rel);
          prepareDest(stateDirs, aside);
          copyFileSync(from, aside);
          superseded.push({ from, to: aside });
          byFrom.set(from, { from, to: known ? known.to : aside, sha256: sha256(from), length: size });
        }
      }
    }
    if (appended.length || superseded.length) persistReceipt();
    return { status: appended.length || superseded.length ? 'brought-in' : 'unchanged', root: real, harness, appended, superseded };
  });
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--manifest') out.manifest = true;
    else if (a === '--drift-check') out.driftCheck = true;
    else if (a === '--apply') out.apply = true;
    else if (a === '--root') out.root = argv[++i];
    else if (a === '--harness') out.harness = argv[++i];
    else if (a === '--core-dir') out.coreDir = argv[++i];
    else if (a === '--table') out.table = argv[++i];
    else if (a === '--out') out.out = argv[++i];
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

if (isCliEntry(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (!args.manifest && !args.apply && !args.driftCheck) {
      throw new Error('usage: migrate-workspace-state.mjs --manifest|--apply|--drift-check [--root <dir>] [--harness <h>] [--core-dir <dir>] [--table <file>] [--out <file>]');
    }
    const coreDir = args.coreDir || defaultCoreDir();
    const tableFile = args.table || join(coreDir, 'migrate-harness-table.json');
    const table = existsSync(tableFile) ? JSON.parse(readFileSync(tableFile, 'utf8')) : { entries: {} };
    let result;
    if (args.apply || args.driftCheck) {
      const harness = args.harness || detectStateHarness();
      let root = args.root;
      if (!root) {
        const found = resolveProjectRoot(process.cwd(), { home: dirname(coreDir), coreDir });
        root = found.root || process.cwd();
      }
      // The state events print as `touch` prints them; an event several writes noted alike is listed once.
      const seen = new Map();
      const onEvent = (e) => { const lines = stateEventLines(e); seen.set(lines.join('\n'), lines); };
      result = args.apply ? applyMigration({ root, harness, coreDir, table, onEvent }) : checkLegacyDrift({ root, harness, coreDir, onEvent });
      if (seen.size) result = { ...result, events: [...seen.values()].flat() };
    } else {
      result = buildManifest({ coreDir, table, applyHarness: args.harness || null });
    }
    const text = JSON.stringify(result, null, 2) + '\n';
    if (args.out) atomicWriteFileSync(args.out, text);
    else process.stdout.write(text);
    // A migration that could not finish is not a clean run: exit 3 so a caller sees it.
    process.exit(BLOCKED_STATUSES.has(result.status) ? 3 : 0);
  } catch (err) {
    if (err.code === 'LOCK_RELEASE_FAILED' || err.lockReleaseFailure) {
      const result = { status: err.code === 'LOCK_RELEASE_FAILED' ? 'lock-release-failed' : 'operation-failed',
        error: { code: err.code ?? null, message: err.message }, lock_path: err.lockPath,
        release: err.releaseResult ?? err.lockReleaseFailure, operation: err.operationResult ?? null,
        additional_lock_releases: err.lockReleaseFailures || [], recovery: err.recovery };
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    }
    process.stderr.write(`migrate-workspace-state: ${err.message}\n`);
    process.exit(2);
  }
}
