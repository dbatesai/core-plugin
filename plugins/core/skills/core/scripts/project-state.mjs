/**
 * project-state.mjs — where a project's CORE operational state lives, and whether
 * state found there can be trusted.
 *
 * Layout: <project-root>/_core/<harness>/, with a `*` .gitignore written into
 * _core/ before anything else. ~/.core keeps only the registry and the install keys,
 * projects.json (the registered roots) and local/ (state that must not sit in the
 * project: read-only roots, another install's project).
 *
 * The project root is the nearest ancestor of the working directory that is
 * registered. The walk stops at any folder carrying its own `.git` (directory or
 * worktree/submodule file) and never considers $HOME or anything inside ~/.core,
 * so a home-directory repo or a nested clone never becomes, or inherits, a root.
 *
 * Trust: a registry entry can only be written by a startup the user ran, so the
 * registry is the auto-close anchor. State inside the project is trusted only when
 * its stamp verifies: an HMAC-SHA256 over (path, harness, install_id) keyed with
 * ~/.core/install-secret. A cloned or downloaded _core/ cannot carry a valid stamp.
 *
 * Ships with the plugin by convention; .mjs (Node.js) only, node:* imports only.
 */

import {
  appendFileSync, chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmSync, statSync, writeFileSync, accessSync, constants as fsConstants,
} from 'node:fs';
import { basename, dirname, join, resolve, sep, isAbsolute } from 'node:path';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { atomicWriteFileSync } from './fs-atomic.mjs';
import { withFileLock, acquireFileLock, withAcquiredFileLock } from './file-lock.mjs';
import { ensureRealFolders, gitEnv, gitSafeArgs } from './store-ignores.mjs';
import { mapProjectPathToSlug } from './project-slug.mjs';
import { requireTrustedHome, containedPath } from './trusted-home.mjs';
import { registerProject, readProjects, recordMove } from './index-registry.mjs';
import { repointMovedCache } from './state-cache.mjs';

export { STATE_DIRNAME, LEGACY_STATE_DIRNAME, settleStateFolderName } from './state-dirname.mjs';
import { STATE_DIRNAME, LEGACY_STATE_DIRNAME, settleStateFolderName } from './state-dirname.mjs';
const HARNESS_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

export function defaultHome(opts) { return requireTrustedHome(opts); }
export function defaultCoreDir(opts) { return join(requireTrustedHome(opts), '.core'); }

/** realpath with native expansion (Windows 8.3 short names); the resolved spelling when absent. */
export function canonical(p) {
  try { return realpathSync.native(resolve(p)); } catch { return resolve(p); }
}

function isInside(child, parent) {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

function hasGitMarker(dir) {
  try { lstatSync(join(dir, '.git')); return true; } catch { return false; }
}

function readJsonArray(file) {
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  return Array.isArray(parsed) ? parsed : [];
}

/**
 * Registered project roots, canonicalized. projects.json is the registry; the
 * legacy index.json is read alongside it while older installs may still register
 * there (pass includeLegacyIndex: false once no unmigrated entry remains).
 */
/**
 * The folder a registry entry names. Older registrations spell the field `project_path`
 * (schema v2, forward slashes); newer ones spell it `path`. Every reader of the legacy
 * registry goes through this so the two spellings cannot drift apart again.
 */
export function registryEntryPath(entry) {
  return (entry && (entry.path || entry.project_path)) || null;
}

/**
 * Why the registry cannot be trusted as a complete list, or null when it can: a file that is not a
 * JSON array, or an entry without a usable path. readRegisteredRoots skips such entries for
 * everyday lookups; a caller that must know it saw every project uses this.
 */
export function registryShapeProblem({ coreDir = defaultCoreDir() } = {}) {
  for (const name of ['projects.json', 'index.json']) {
    const file = join(coreDir, name);
    if (!existsSync(file)) continue;
    let parsed;
    try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { return `${name} cannot be read (${e.code || 'not JSON'})`; }
    if (!Array.isArray(parsed)) return `${name} is not a list`;
    const bad = parsed.findIndex((e) => !e || typeof (name === 'projects.json' ? e.path : registryEntryPath(e)) !== 'string' || !(name === 'projects.json' ? e.path : registryEntryPath(e)));
    if (bad !== -1) return `${name} entry ${bad} has no usable path`;
  }
  return null;
}

export function readRegisteredRoots({ coreDir = defaultCoreDir(), includeLegacyIndex = true } = {}) {
  const paths = readJsonArray(join(coreDir, 'projects.json')).map((e) => e && e.path);
  if (includeLegacyIndex) {
    // An entry the migration marked migrated is history: its project is registered in
    // projects.json at wherever it lives now, and its old path must not authorize
    // whatever folder later appears there.
    for (const e of readJsonArray(join(coreDir, 'index.json'))) if (e && e.migrated !== true) paths.push(registryEntryPath(e));
  }
  const home = dirname(coreDir);
  const out = new Set();
  for (const p of paths) {
    if (typeof p !== 'string' || !p) continue;
    const expanded = p.startsWith('~/') || p === '~' ? join(home, p.slice(1)) : p;
    out.add(canonical(expanded));
  }
  return out;
}

/**
 * The registered project a working directory belongs to, or null.
 * Returns { root, reason }. reason is 'registered' when found, otherwise why the
 * walk stopped: 'git-boundary', 'home', or 'filesystem-root'.
 */
export function resolveProjectRoot(cwd, { home = defaultHome(), coreDir, registered } = {}) {
  const core = canonical(coreDir || join(home, '.core'));
  const homeReal = canonical(home);
  const roots = registered || readRegisteredRoots({ coreDir: core });
  let dir = canonical(cwd);
  for (;;) {
    if (dir === homeReal) return { root: null, reason: 'home' };
    if (!isInside(dir, core) && roots.has(dir)) return { root: dir, reason: 'registered' };
    if (hasGitMarker(dir)) return { root: null, reason: 'git-boundary', boundary: dir };
    const parent = dirname(dir);
    if (parent === dir) return { root: null, reason: 'filesystem-root' };
    dir = parent;
  }
}

/**
 * What `/core` should do with an unregistered directory.
 *   { action: 'registered', root }
 *   { action: 'refuse', reason: 'home' | 'core-dir' | 'contains-registered', contains? }
 *   { action: 'ask', parent }   — inside a registered project, below no .git boundary
 *   { action: 'new', root }
 */
export function classifyRegistration(dir, { home = defaultHome(), coreDir } = {}) {
  const core = canonical(coreDir || join(home, '.core'));
  const homeReal = canonical(home);
  const real = canonical(dir);
  const roots = readRegisteredRoots({ coreDir: core });
  if (real === homeReal) return { action: 'refuse', reason: 'home' };
  if (isInside(real, core)) return { action: 'refuse', reason: 'core-dir' };
  if (roots.has(real)) return { action: 'registered', root: real };

  const contained = [];
  for (const r of roots) {
    if (r === real || !isInside(r, real)) continue;
    let behindBoundary = false;
    for (let d = r; d !== real && isInside(d, real); d = dirname(d)) {
      if (hasGitMarker(d)) { behindBoundary = true; break; }
    }
    if (!behindBoundary) contained.push(r);
  }
  if (contained.length) return { action: 'refuse', reason: 'contains-registered', contains: contained };

  const up = resolveProjectRoot(real, { home, coreDir: core, registered: roots });
  if (up.root) return { action: 'ask', parent: up.root };
  return { action: 'new', root: real };
}

// ---------- where state goes ----------

function isWritableDir(p) {
  try { accessSync(p, fsConstants.W_OK); return true; } catch { return false; }
}

export function assertHarnessName(harness) {
  if (typeof harness !== 'string' || !HARNESS_RE.test(harness)) {
    throw Object.assign(new Error(`unsafe harness name ${JSON.stringify(harness)}`), { code: 'UNSAFE_HARNESS' });
  }
  return harness;
}

/**
 * ~/.core/local/<root-slug>-<hash>/<harness>/ — state that must stay on this machine's disk.
 * The slug is for people reading the folder; the hash of the canonical root is what keeps
 * the key one-to-one, because the slug maps `.`, `-`, `/` and `:` all to `-` and two
 * different projects (`a.b`, `a-b`) would otherwise share one folder and one metrics pin.
 */
export function localRootKey(root) {
  const real = canonical(root);
  return `${mapProjectPathToSlug(real)}-${createHash('sha256').update(real).digest('hex').slice(0, 12)}`;
}

export function localStateDir({ root, harness, coreDir = defaultCoreDir() }) {
  return join(coreDir, 'local', localRootKey(root), assertHarnessName(harness));
}

/**
 * The directory a kind of state belongs in. Does not create anything.
 * Both kinds, 'durable' (manifest, stamp, drafts) and 'hot' (append logs, metrics,
 * locks), stay in the project, synced folder or not, unless the root is not writable.
 * A root that is not registered (~/.core/projects.json, or the legacy index.json)
 * never gets in-project state: new payload writes are refused, while any older
 * ~/.core/local/ copy remains history for read-only consumers.
 * Returns { dir, location: 'project' | 'local', reason }.
 */
export function projectStateDir({ root, harness, kind = 'durable', coreDir = defaultCoreDir(), registered }) {
  assertHarnessName(harness);
  if (kind !== 'durable' && kind !== 'hot') throw new Error(`projectStateDir: unknown kind ${kind}`);
  const real = canonical(root);
  const core = canonical(coreDir);
  if (real === dirname(core) || isInside(real, core)) {
    return { dir: localStateDir({ root: real, harness, coreDir }), location: 'local', reason: 'not-a-project-root' };
  }
  // Only a folder the user registered by running /core gets a _core/ inside it; a
  // hook or script working anywhere else keeps its state on this machine.
  let roots = registered;
  if (!roots) { try { roots = readRegisteredRoots({ coreDir: core }); } catch { roots = new Set(); } }
  if (!roots.has(real)) {
    return { dir: localStateDir({ root: real, harness, coreDir }), location: 'local', reason: 'unregistered' };
  }
  if (!isWritableDir(real)) {
    return { dir: localStateDir({ root: real, harness, coreDir }), location: 'local', reason: 'root-not-writable' };
  }
  return { dir: join(real, STATE_DIRNAME, harness), location: 'project', reason: 'in-project' };
}

/**
 * Containment for in-project state: _core/ and _core/<harness>/ must each be a real
 * directory (not a symlink) directly inside the root. Returns null when they are
 * absent, 'ok' when sound, or the refusal reason.
 */
export function checkStateContainment({ root, harness }) {
  const real = canonical(root);
  const coreDir = join(real, STATE_DIRNAME);
  for (const p of [coreDir, join(coreDir, harness)]) {
    let st;
    try { st = lstatSync(p); } catch { return p === coreDir ? null : 'ok-absent-harness'; }
    if (st.isSymbolicLink()) return 'symlink';
    if (!st.isDirectory()) return 'not-directory';
    if (canonical(p) !== p) return 'escapes-root';
  }
  return 'ok';
}

/**
 * Create the state directory for writing. In-project: _core/.gitignore ("*") is
 * written before any other file, and a symlinked or non-directory _core refuses.
 */
export function ensureStateDir(opts) {
  // Provisioning uses the same stamp, migration and no-place checks as every writer.
  return stateDir({ ...opts, forWrite: true });
}

function noProjectPlace(reason) {
  throw Object.assign(new Error(`not stored: ${reason}; no writable project state`), { code: 'STATE_NO_PROJECT_PLACE', reason });
}

/** Create <root>/_core/ — refusing a symlinked or escaping _core — with .gitignore first. */
function ensureCoreDir(root, harness) {
  const real = canonical(root);
  const containment = checkStateContainment({ root: real, harness });
  if (containment && containment !== 'ok' && containment !== 'ok-absent-harness') {
    throw Object.assign(new Error(`refusing ${join(real, STATE_DIRNAME)}: ${containment}`), { code: 'STATE_CONTAINMENT', reason: containment });
  }
  const coreDir = join(real, STATE_DIRNAME);
  mkdirSync(coreDir, { recursive: true });
  const gitignore = join(coreDir, '.gitignore');
  if (!existsSync(gitignore)) writeFileSync(gitignore, '*\n');
  return coreDir;
}

// A harness folder never exists without its stamp: it is built beside its final name
// with the stamp inside and renamed into place, so a concurrent reader can't see an
// unstamped folder and set it aside as planted. Losing the rename race is fine.
function createStampedHarnessDir(stateRoot, harness, stampBody) {
  const final = join(stateRoot, harness);
  if (existsSync(final)) return final;
  const tmp = join(stateRoot, `.creating-${harness}-${randomBytes(6).toString('hex')}`);
  mkdirSync(tmp);
  try {
    writeFileSync(join(tmp, 'stamp'), stampBody);
    renameSync(tmp, final);
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    if (!existsSync(final)) throw err;
  }
  return final;
}

// ---------- install identity and the stamp ----------

// Written whole to a temp file, then hard-linked into place: a concurrent reader sees
// either no file or the complete one, never an empty file mid-write.
function createOnce(file, content, mode) {
  if (!existsSync(file)) {
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, content, { mode });
    try { linkSync(tmp, file); } catch (err) { if (err.code !== 'EEXIST') throw err; } finally { rmSync(tmp, { force: true }); }
  }
  return readFileSync(file, 'utf8').trim();
}

// An install id is one token (the writer makes 32 hex characters). Reader and writer hold it to the
// same shape, so an id the writer would accept is never one the reader calls absent.
const INSTALL_ID_RE = /^[0-9A-Za-z._-]{1,128}$/;

/** This install's secret and id, created on first use (the secret mode 0600). */
export function ensureInstallIdentity({ coreDir = defaultCoreDir() } = {}) {
  mkdirSync(coreDir, { recursive: true });
  const secretHex = createOnce(join(coreDir, 'install-secret'), randomBytes(32).toString('hex') + '\n', 0o600);
  const installId = createOnce(join(coreDir, 'install-id'), randomBytes(16).toString('hex') + '\n', 0o644);
  if (!HEX64_RE.test(secretHex)) throw new Error(`install-secret is malformed: ${join(coreDir, 'install-secret')}`);
  if (!INSTALL_ID_RE.test(installId)) throw new Error(`install-id is malformed: ${join(coreDir, 'install-id')}`);
  return { secret: Buffer.from(secretHex, 'hex'), installId };
}

/**
 * This install's secret and id as they are on disk, or null when either is absent, unreadable or
 * malformed. Never creates anything: every check that only reads state uses this, so looking at a
 * project can't mint an identity. Only a write (enrollment, a stamp, a signed file) creates one.
 */
export function readInstallIdentity({ coreDir = defaultCoreDir() } = {}) {
  try {
    const secretHex = readFileSync(join(coreDir, 'install-secret'), 'utf8').trim();
    const installId = readFileSync(join(coreDir, 'install-id'), 'utf8').trim();
    if (!HEX64_RE.test(secretHex) || !INSTALL_ID_RE.test(installId)) return null;
    return { secret: Buffer.from(secretHex, 'hex'), installId };
  } catch { return null; }
}

export function stampHmac(secret, { path, harness, install_id }) {
  return createHmac('sha256', secret).update(JSON.stringify([path, harness, install_id])).digest('hex');
}

/** Write the stamp for a root this install owns. Returns the stamp object. */
export function writeStamp({ root, harness, coreDir = defaultCoreDir() }) {
  const { secret, installId } = ensureInstallIdentity({ coreDir });
  const path = canonical(root);
  const stamp = { path, harness: assertHarnessName(harness), install_id: installId };
  stamp.hmac = stampHmac(secret, stamp);
  const body = JSON.stringify(stamp, null, 2) + '\n';
  const dir = createStampedHarnessDir(ensureCoreDir(path, harness), stamp.harness, body);
  atomicWriteFileSync(join(dir, 'stamp'), body);
  return stamp;
}

/**
 * Whether `oldPath` names the folder at `real` under another spelling: it resolves to `real`
 * and is the same directory by device and inode. Names are never compared ignoring case, so
 * on a case-sensitive disk `Proj` and `proj` stay two folders. A link at the old spelling is
 * not the same folder.
 */
function sameFolderRespelled(oldPath, real) {
  try {
    if (canonical(oldPath) !== real) return false;
    const was = lstatSync(oldPath, { bigint: true });
    const now = statSync(real, { bigint: true });
    return was.isDirectory() && now.isDirectory() && was.dev === now.dev && was.ino === now.ino;
  } catch { return false; }
}

/**
 * Whether what sits at a stamp's old path cannot be the project's source: a real folder, not a
 * link, holding no state for this harness, and named by no registry row (compared as written).
 * Such a folder (a fresh clone, an empty folder) does not make a move read as a copy. Any doubt,
 * including an unreadable registry or a state folder that cannot be looked at, answers false.
 */
function oldPathIsBareFolder(oldPath, harness, coreDir) {
  try {
    if (!lstatSync(oldPath).isDirectory()) return false;
    try { lstatSync(join(oldPath, STATE_DIRNAME, harness)); return false; }
    catch (e) { if (e?.code !== 'ENOENT') return false; }
    return !readProjects(coreDir).some((e) => e?.path === oldPath);
  } catch { return false; }
}

function wellFormed(s) {
  return s && typeof s === 'object'
    && typeof s.path === 'string' && s.path
    && typeof s.harness === 'string'
    && typeof s.install_id === 'string' && s.install_id
    && typeof s.hmac === 'string' && HEX64_RE.test(s.hmac);
}

/**
 * Classify the in-project state for (root, harness). Reads only the stamp file,
 * never any other state file; when something sits at the stamp's old path, it also
 * looks at that path and reads the registry (projects.json).
 *   absent          — no _core/<harness>/ yet
 *   refused         — _core or _core/<harness> is a symlink, not a directory, or escapes the root
 *   verified        — this install's stamp for this path: use the state
 *   planted         — missing/malformed stamp, or this install's id but it does not verify
 *   foreign-install — well-formed stamp from another install: leave it untouched
 *   moved           — verifies, old path gone and its parent still exists, or the old path
 *                     is this same folder under another spelling (a rename by letter case
 *                     on a case-insensitive disk), or the old path holds only a bare folder
 *                     (see oldPathIsBareFolder)
 *   copied          — verifies, old path still exists as a different folder or a link
 *   ask             — verifies, old path and its parent both gone
 */
export function classifyStamp({ root, harness, coreDir = defaultCoreDir() }) {
  assertHarnessName(harness);
  const real = canonical(root);
  const containment = checkStateContainment({ root: real, harness });
  if (containment === null || containment === 'ok-absent-harness') return { status: 'absent' };
  if (containment !== 'ok') return { status: 'refused', reason: containment };

  const stampFile = join(real, STATE_DIRNAME, harness, 'stamp');
  let stamp = null;
  try {
    const st = lstatSync(stampFile);
    if (st.isFile()) stamp = JSON.parse(readFileSync(stampFile, 'utf8'));
  } catch { stamp = null; }
  if (!wellFormed(stamp)) return { status: 'planted', reason: stamp ? 'malformed-stamp' : 'missing-stamp' };

  // No identity on this machine: the stamp can't be this install's, so it is another install's.
  const identity = readInstallIdentity({ coreDir });
  if (!identity || stamp.install_id !== identity.installId) return { status: 'foreign-install', stamp };
  const { secret } = identity;
  const expected = Buffer.from(stampHmac(secret, stamp), 'hex');
  const given = Buffer.from(stamp.hmac, 'hex');
  if (stamp.harness !== harness || given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { status: 'planted', reason: 'hmac-mismatch' };
  }
  if (stamp.path === real) return { status: 'verified', stamp };
  if (sameFolderRespelled(stamp.path, real)) return { status: 'moved', stamp, oldPath: stamp.path };
  if (existsSync(stamp.path)) {
    return { status: oldPathIsBareFolder(stamp.path, harness, coreDir) ? 'moved' : 'copied', stamp, oldPath: stamp.path };
  }
  if (existsSync(dirname(stamp.path))) return { status: 'moved', stamp, oldPath: stamp.path };
  return { status: 'ask', stamp, oldPath: stamp.path };
}

// A migration writes into the project's state before it is whole. While its marker is
// present, everything except the migration itself is kept out of that state: reads see
// nothing from the fenced state, and ordinary writes are refused, so no reader
// or writer consumes half a copy. Existing local history remains read-only.
export const MIGRATING_MARKER = '.migrating';

/** Read-only state preflight: an unfinished or uninspectable state cannot supply
 * retrieval or capture. Inspect each parent before the marker; never follow a link. */
export function projectMigrationFence({ root, harness }) {
  const real = canonical(root);
  const parent = join(real, STATE_DIRNAME, assertHarnessName(harness));
  for (const dir of [join(real, STATE_DIRNAME), parent]) {
    try {
      const st = lstatSync(dir);
      if (!st.isDirectory() || st.isSymbolicLink()) return 'state-untrusted';
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      return 'state-uninspectable';
    }
  }
  try { lstatSync(join(parent, MIGRATING_MARKER)); return 'migration-in-progress'; }
  catch (e) { return e.code === 'ENOENT' ? null : 'state-uninspectable'; }
}

let migrationDepth = 0;
export const insideMigration = () => migrationDepth > 0;
export function duringMigration(fn) {
  migrationDepth++;
  try { return fn(); } finally { migrationDepth--; }
}

// ---------- the harness and the root a caller is working in ----------

/**
 * The harness whose subfolder this process reads and writes. CORE_HARNESS wins
 * when it is a safe name; otherwise each harness is detected by its own positive
 * env signal. An unrecognized harness gets 'unknown' rather than borrowing another
 * harness's subfolder, so two harnesses never share one manifest by accident.
 * Canonical signal list: harnesses/<name>.md §detect-harness (env-visible subset).
 */
function harnessFromEnv(env) {
  if (!env) return null;
  const forced = env.CORE_HARNESS;
  if (typeof forced === 'string' && HARNESS_RE.test(forced)) return forced;
  if (env.CODEX_PLUGIN_ROOT || env.CODEX_THREAD_ID || env.CODEX_HARNESS || env.CODEX_SANDBOX) return 'codex';
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT || env.CLAUDE_PLUGIN_ROOT) return 'claude-code';
  return null;
}

// A caller's env object often carries only config flags; with no harness signal in it,
// the process's own env decides, so a partial env never re-files state under 'unknown'.
export function detectStateHarness(env = process.env) {
  return harnessFromEnv(env) ?? (env !== process.env ? harnessFromEnv(process.env) : null) ?? 'unknown';
}

/**
 * The project root a script working on `projectDir` should use: its registered
 * root when it is (or sits inside) a registered project, otherwise the directory
 * itself — a store that has not been registered yet still gets its own state.
 */
export function projectRootFor(projectDir, { home = defaultHome(), coreDir } = {}) {
  const found = resolveProjectRoot(projectDir, { home, coreDir: coreDir || join(home, '.core') });
  return found.root || canonical(projectDir);
}

// ---------- trust-gated state access ----------

function isoStamp(now = new Date()) {
  return now.toISOString().replace(/[:.]/g, '-');
}

/** Move everything in a harness state dir except superseded/ into superseded/<label>/, unread. */
function setAside(harnessDir, label) {
  const dest = join(harnessDir, 'superseded', label);
  mkdirSync(dest, { recursive: true });
  for (const name of readdirSync(harnessDir)) {
    if (name === 'superseded') continue;
    renameSync(join(harnessDir, name), join(dest, name));
  }
  return dest;
}

/**
 * The state directory to use for (root, harness, kind), applying the stamp rules.
 *
 * Returns { dir, location, status, trusted } or null when there is nothing
 * trustworthy to read (forWrite false). With forWrite true the directory exists on
 * return and is this install's: an absent state dir is created and stamped; planted
 * or copied state is set aside unread under superseded/ and replaced; another
 * install's state and an unresolved move/copy ('ask') refuse new payload writes;
 * existing ~/.core/local/ history stays available to readers;
 * a moved project's registry row naming the old path exactly as written is moved first, then its
 * new path is appended to its move-via record (unless the record already lists it
 * and nothing is left to re-sign, when its lock is not taken), its manifest and bootstrap
 * record are re-signed for that path, and the records naming the old path are carried
 * (repointMovedState). A planted or copied state that reads as moved when looked at again just
 * before its set-aside is carried the same way instead. When no
 * step is left to retry (sortMoveSteps), it is re-stamped there, the record is retired, `state-moved`
 * is noted with any `permanent` steps, and the status is `moved`. Otherwise the stamp keeps naming
 * the old path, `state-move-incomplete` is noted with the `retry` steps, and the status is
 * `moved-incomplete`: the project folder is still handed back for ordinary writes, and the next
 * write tries the move again. A record append, re-sign or stamp write that fails throws
 * STATE_MOVE_CARRY_FAILED and leaves the stamp naming the old path. A read of a moved project
 * returns the stamp's old path as `oldPath`. A write at a verified project first consumes a
 * move-via record left there (see consumeMoveVia); one it does not use is returned as
 * `moveVia: { skipped }`, as the moved events carry a record the carry did not merge. A move-via
 * record git tracks is never written or deleted.
 *
 * Refused containment (a symlinked or escaping _core) throws on write and reads as null.
 * Optional readDirectoryGuard checks a selected state directory before child probes;
 * false means genuinely absent, and throws distinguish unsafe/unreadable parents.
 */
export function stateDir({ root, harness, kind = 'durable', coreDir = defaultCoreDir(), forWrite = false, onEvent, readDirectoryGuard } = {}) {
  assertHarnessName(harness);
  const real = canonical(root);
  const target = projectStateDir({ root: real, harness, kind, coreDir });
  // Only a registered project's own folder is renamed, and before anything in it is read. A strict
  // read (a readDirectoryGuard and no write) never renames: it changes nothing on disk, so a project
  // still holding a legacy folder reads as having no state until startup or a writer settles the name.
  const strictRead = !forWrite && Boolean(readDirectoryGuard);
  if (target.location === 'project' && !strictRead) {
    const settled = settleStateFolderName(real, { coreDir });
    if (forWrite && settled?.startsWith('not-renamed')) noProjectPlace(`the older ${LEGACY_STATE_DIRNAME} folder could not be renamed (${settled.slice(12)})`);
  }
  // Strict consumers inspect the selected parent chain before any child probe.
  // Ordinary readers and explicit writers retain their existing behavior.
  if (!forWrite && readDirectoryGuard && !readDirectoryGuard(target.dir)) return null;
  if (target.location === 'local') {
    if (forWrite) noProjectPlace(target.reason);
    if (!existsSync(target.dir)) return null;
    return { dir: target.dir, location: 'local', status: target.reason, trusted: true };
  }

  const verdict = classifyStamp({ root: real, harness, coreDir });
  const harnessDir = join(real, STATE_DIRNAME, harness);
  const local = (reason = verdict.status) => {
    const dir = localStateDir({ root: real, harness, coreDir });
    if (!forWrite && readDirectoryGuard && !readDirectoryGuard(dir)) return null;
    if (forWrite) noProjectPlace(reason);
    if (!existsSync(dir)) return null;
    return { dir, location: 'local', status: reason, trusted: true };
  };
  const note = (event) => { if (typeof onEvent === 'function') onEvent({ ...event, root: real, harness }); };
  // The write side of a move, once the fence has passed: the registry row first, then the control
  // files and the records naming the old path, and the stamp only when no step is left to retry.
  const carryMove = ({ oldPath }) => {
    const registry = moveRegistryRow(coreDir, oldPath, real);
    const { resigned, gen, moveVia } = carryMovedControlFiles({ real, harness, oldPath, coreDir });
    const repointed = repointMovedState({ root: real, harness, coreDir, oldPath });
    const { permanent, retry } = sortMoveSteps({ ...repointed, registry });
    const moved = { oldPath, repointed, resigned, registry, ...(moveVia ? { moveVia } : {}) };
    if (retry.length) {
      note({ kind: 'state-move-incomplete', ...moved, retry });
      return { dir: target.dir, location: 'project', status: 'moved-incomplete', trusted: true, oldPath };
    }
    try { writeStamp({ root: real, harness, coreDir }); }
    catch (e) {
      // A stamp that landed before the throw is the commit; one that did not leaves the move to be tried again.
      if (classifyStamp({ root: real, harness, coreDir }).status !== 'verified') throw moveCarryFailed('stamp', real, e);
    }
    retireMoveVia({ dir: harnessDir, gen });
    note({ kind: 'state-moved', ...moved, ...(permanent.length ? { permanent } : {}) });
    return { dir: target.dir, location: 'project', status: 'moved', trusted: true, oldPath };
  };

  switch (verdict.status) {
    case 'verified': {
      const fence = !migrationDepth && projectMigrationFence({root:real, harness});
      if (fence) {
        const reason = fence === 'migration-in-progress' ? 'migrating' : fence;
        const held = local(reason);
        return held && { ...held, status: reason };
      }
      let moveVia = null;
      if (forWrite) {
        mkdirSync(target.dir, { recursive: true });
        moveVia = consumeMoveVia({ real, harness, dir: harnessDir, coreDir });
      }
      return { dir: target.dir, location: 'project', status: 'verified', trusted: true, ...(moveVia ? { moveVia } : {}) };
    }
    case 'refused':
      if (forWrite) {
        throw Object.assign(new Error(`refusing ${join(real, STATE_DIRNAME)}: ${verdict.reason}`), { code: 'STATE_CONTAINMENT', reason: verdict.reason });
      }
      return null;
    case 'foreign-install':
    case 'ask':
      return local();
    case 'absent':
      if (!forWrite) return null;
      writeStamp({ root: real, harness, coreDir });
      note({ kind: 'state-created' });
      return { dir: target.dir, location: 'project', status: 'created', trusted: true };
    case 'moved': {
      // A moved project's half-finished migration is fenced the same way, before any re-stamp or write.
      const fence = !migrationDepth && projectMigrationFence({ root: real, harness });
      if (fence) {
        const reason = fence === 'migration-in-progress' ? 'migrating' : fence;
        const held = local(reason);
        return held && { ...held, status: reason };
      }
      if (!forWrite) return { dir: target.dir, location: 'project', status: 'moved', trusted: true, oldPath: verdict.oldPath };
      return carryMove(verdict);
    }
    case 'planted':
    case 'copied': {
      if (!forWrite) return null;
      // Nothing is archived or re-stamped while a migration is unfinished: the marker and bytes stay as found.
      const fence = !migrationDepth && projectMigrationFence({ root: real, harness });
      if (fence) {
        const reason = fence === 'migration-in-progress' ? 'migrating' : fence;
        const held = local(reason);
        return held && { ...held, status: reason };
      }
      // Looked at again just before the set-aside: another session may have finished the stamp or
      // moved the registry row since, and a move found now is carried, not set aside.
      const again = classifyStamp({ root: real, harness, coreDir });
      if (again.status === 'verified') {
        return { dir: target.dir, location: 'project', status: 'verified', trusted: true };
      }
      if (again.status === 'moved') return carryMove(again);
      const label = `${verdict.status === 'copied' ? 'copied' : 'unverified'}-${isoStamp()}`;
      const aside = setAside(harnessDir, label);
      writeStamp({ root: real, harness, coreDir });
      note({ kind: verdict.status === 'copied' ? 'state-copied' : 'state-unverified', setAside: aside, oldPath: verdict.oldPath });
      return { dir: target.dir, location: 'project', status: verdict.status, trusted: true, setAside: aside };
    }
    default:
      return null;
  }
}

// ---------- signed control files ----------

// A stamp proves where state belongs, not that its files are unchanged. Files whose
// values can suppress a safety action (the manifest's disclosure and metrics flags,
// the bootstrap dedup record) carry a MAC sidecar; a missing or wrong MAC, or a copy
// git tracks (a force-added file a pull could overwrite), reads as absent.

const MAC_SUFFIX = '.mac';

const SIGNED_STATE_DOMAIN = 'core-signed-state-file-v1';

/**
 * The MAC of a signed file: HMAC-SHA256 over a JSON array. With `root`, the array is
 * [SIGNED_STATE_DOMAIN, rel, root, base64(bytes)], so the pair verifies only for that folder; without
 * it, the path-free form [rel, base64(bytes)] verifies wherever the pair is copied. The domain string
 * keeps the root-bound input from ever matching another three-string MAC input such as the stamp's,
 * and the two forms sign arrays of different lengths, so one can never pass as the other. `root` is
 * signed exactly as given.
 */
export function contentMac(secret, rel, bytes, root) {
  const b64 = Buffer.from(bytes).toString('base64');
  return createHmac('sha256', secret).update(JSON.stringify(root == null ? [rel, b64] : [SIGNED_STATE_DOMAIN, rel, root, b64])).digest('hex');
}

/** The root-bound MAC of a signed file for the canonical spelling of `root`; every bound write and `bound` check uses it. */
function boundMac(secret, rel, bytes, root) {
  return contentMac(secret, rel, bytes, canonical(root));
}

/** Names under _core/<harness>/ that git tracks at `root`; empty outside a repo or without git. */
/** The git index file for the repo containing `root` (worktrees and submodules included), or null. */
function gitIndexFile(root) {
  for (let dir = root; ; dir = dirname(dir)) {
    const dotGit = join(dir, '.git');
    let st;
    try { st = lstatSync(dotGit); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (st) {
      if (st.isDirectory()) return join(dotGit, 'index');
      if (!st.isFile() || st.isSymbolicLink()) throw new Error('Unknown Git metadata type');
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
      if (!m) throw new Error('Unreadable Git metadata pointer');
      return join(resolve(dir, m[1]), 'index');
    }
    if (dirname(dir) === dir) return null;
  }
}

// Inside a repository, git alone says what is tracked: a raw scan of the index cannot tell an
// index git would reject (truncated, an unsupported version, an extension it does not know)
// from a healthy one that tracks nothing here.
function indexMightTrack(root) {
  return gitIndexFile(root) !== null;
}

// Returned when git ls-files errors or times out while the index says the prefix
// MIGHT be tracked: we can no longer tell which names are tracked, so every name
// must read as tracked (untrusted) rather than falling back to "nothing tracked".
// Fail-closed duck-types the real Set's only call-site contract, `.has(name)`.
const UNKNOWN_TRACKED = { has: () => true };

export function trackedStateFiles(root, harness) {
  const prefix = `${STATE_DIRNAME}/${harness}/`;
  try { return indexMightTrack(root) ? trackedProjectFiles(root, prefix) : new Set(); }
  catch { return UNKNOWN_TRACKED; }
}

/** Generated-family tracking guard. Metadata errors remain unknown, never an empty set. */
export function trackedProjectFiles(root, prefix) {
  if (typeof prefix !== 'string' || !prefix.endsWith('/') || prefix.startsWith('/') || prefix.split('/').some(p => p === '..' || p === '.')) return UNKNOWN_TRACKED;
  try {
    if (!gitIndexFile(root)) return new Set();
    // Without --full-name, ls-files prints paths relative to -C, so a project nested
    // inside a larger repo still lists as `_core/<harness>/<name>`.
    const out = execFileSync('git', gitSafeArgs(['-C', root, 'ls-files', '-z', '--', prefix]), {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, env: gitEnv(),
    });
    return new Set(out.split('\0').filter(Boolean).filter((n) => n.startsWith(prefix)).map((n) => n.slice(prefix.length)));
  } catch {
    return UNKNOWN_TRACKED;
  }
}

/**
 * Write `name` in the state dir with its MAC sidecar. Callers hold the file's lock. With `root`,
 * the MAC binds the file to that project folder (canonical spelling); without it, the MAC is path-free.
 */
export function writeSignedFile({ dir, name, body, coreDir = defaultCoreDir(), mode, root }) {
  const { secret } = ensureInstallIdentity({ coreDir });
  const file = join(dir, name);
  atomicWriteFileSync(file, body);
  if (mode) { try { chmodSync(file, mode); } catch { /* Windows: mode is advisory */ } }
  atomicWriteFileSync(`${file}${MAC_SUFFIX}`, (root == null ? contentMac(secret, name, body) : boundMac(secret, name, body, root)) + '\n');
  return file;
}

/**
 * Read `file` and its MAC sidecar and return { bytes, form } for the first candidate form whose MAC
 * matches, or null. `formsFor(bytes)` lists [form, mac] candidates in order. A writer sits between
 * the file and its sidecar for a moment, so one re-read is taken before calling a mismatch. A read
 * error other than a missing file is thrown when `throwReadErrors` is set; otherwise it reads as absent.
 */
function readMacPair(file, formsFor, { throwReadErrors = false } = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let bytes, mac;
    try {
      bytes = readFileSync(file);
      mac = readFileSync(`${file}${MAC_SUFFIX}`, 'utf8').trim();
    } catch (e) {
      if (throwReadErrors && e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
      return null;
    }
    const got = /^[0-9a-f]{64}$/.test(mac) ? Buffer.from(mac, 'hex') : null;
    if (got) {
      for (const [form, want] of formsFor(bytes)) if (timingSafeEqual(Buffer.from(want, 'hex'), got)) return { bytes, form };
    }
    if (attempt === 0) sleepMs(25);
  }
  return null;
}

const pathFreeForm = (secret, name) => (bytes) => [['path-free', contentMac(secret, name, bytes)]];

/**
 * The candidate forms of a root-bound file: `bound` (signed for canonical(root)), then `old-root`
 * (signed for `oldPath` exactly as the stamp wrote it, never re-resolved: after a rename by letter
 * case the old spelling resolves to the new folder), then `via` (signed for a root in `viaRoots`, the
 * folders an unfinished move carried the file to, each as recorded), then `legacy` (path-free).
 */
const rootBoundForms = (secret, name, root, oldPath, viaRoots = []) => {
  const real = canonical(root);
  const hasOld = typeof oldPath === 'string' && oldPath !== real;
  const via = viaRoots.filter((v) => v !== real && !(hasOld && v === oldPath));
  return (bytes) => [
    ['bound', boundMac(secret, name, bytes, real)],
    ...(hasOld ? [['old-root', contentMac(secret, name, bytes, oldPath)]] : []),
    ...via.map((v) => ['via', contentMac(secret, name, bytes, v)]),
    ['legacy', contentMac(secret, name, bytes)],
  ];
};

// ---------- the roots an unfinished move has passed through (move-via) ----------

// A move re-signs the manifest and the bootstrap record one at a time, then re-stamps. When it stops
// between those steps and the folder moves again, a file can be left signed for a root that is
// neither the stamp's path nor the folder's. Before any re-sign, the move appends its target root to
// _core/<harness>/move-via, { from, roots, gen }: `from` is the stamp's path exactly as written, and
// the record is honored only while the stamp still names it. Its roots are then extra candidate roots
// for the root-bound readers, in the moved state and in the verified state (a move back to `from`).
//
// The record is one file holding its own MAC, written by a single atomic rename, so a failed append
// leaves the previous record whole rather than a body and a MAC that no longer match. The MAC is
// HMAC-SHA256 over [MOVE_VIA_DOMAIN, from, roots, gen]: the domain string and the list in the third
// place keep it from ever equalling the input of the stamp or of a signed state file. It is not bound
// to a folder because the folder is what is moving; the stamp match on `from` is what binds it.
const MOVE_VIA = 'move-via';
const MOVE_VIA_DOMAIN = 'core-move-via-v1';
const GEN_RE = /^[0-9a-f]{16}$/;

function moveViaMac(secret, { from, roots, gen }) {
  return createHmac('sha256', secret).update(JSON.stringify([MOVE_VIA_DOMAIN, from, roots, gen])).digest('hex');
}

/**
 * The move-via record in `dir` as { from, roots, gen } when it is well formed and its MAC verifies for
 * this install, or null. A read error other than a missing file is thrown when `throwReadErrors` is set.
 */
function readMoveVia(dir, secret, { throwReadErrors = false } = {}) {
  let rec;
  try { rec = JSON.parse(readFileSync(join(dir, MOVE_VIA), 'utf8')); }
  catch (e) {
    if (throwReadErrors && e?.code && e.code !== 'ENOENT') throw e;
    return null;
  }
  if (!rec || typeof rec.from !== 'string' || !rec.from || !Array.isArray(rec.roots)
    || !rec.roots.every((r) => typeof r === 'string' && r) || typeof rec.gen !== 'string' || !GEN_RE.test(rec.gen)
    || typeof rec.mac !== 'string' || !HEX64_RE.test(rec.mac)) return null;
  const want = Buffer.from(moveViaMac(secret, rec), 'hex');
  if (!timingSafeEqual(want, Buffer.from(rec.mac, 'hex'))) return null;
  return { from: rec.from, roots: rec.roots, gen: rec.gen };
}

/**
 * The move-via record in `dir` when the readers, the carry and the consume may use it: a regular
 * file (not a link) that is well formed, whose MAC verifies for this install, whose `from` is
 * `stampPath` exactly, and that git does not track at `root`. Returns { rec } for such a record, {}
 * when there is none, and { skipped } naming why one that is there is not used: `not-a-file`,
 * `unverified`, `other-path` (with the record's `gen`) or `tracked`. `tracked` is
 * trackedStateFiles(root, harness) when the caller already holds it; otherwise it is asked for only
 * once the record passes every other check.
 * A read error other than a missing file is thrown when `throwReadErrors` is set.
 */
function eligibleMoveVia({ dir, secret, stampPath, root, harness, tracked, throwReadErrors = false }) {
  let st;
  try { st = lstatSync(join(dir, MOVE_VIA)); }
  catch (e) {
    if (throwReadErrors && e?.code && e.code !== 'ENOENT') throw e;
    return {};
  }
  if (!st.isFile()) return { skipped: 'not-a-file' };
  const rec = readMoveVia(dir, secret, { throwReadErrors });
  if (!rec) return { skipped: 'unverified' };
  if (rec.from !== stampPath) return { skipped: 'other-path', gen: rec.gen };
  if ((tracked ?? trackedStateFiles(root, harness)).has(MOVE_VIA)) return { skipped: 'tracked' };
  return { rec };
}

/** What a failed append left in `dir`: the record itself when it holds this attempt's generation, and any temp file. */
function moveViaWritten(dir, gen) {
  const out = [];
  try { if (JSON.parse(readFileSync(join(dir, MOVE_VIA), 'utf8'))?.gen === gen) out.push(MOVE_VIA); } catch { /* not this attempt's */ }
  try { for (const n of readdirSync(dir)) if (n.startsWith(`.${MOVE_VIA}.tmp-`)) out.push(n); } catch { /* folder unreadable */ }
  return out;
}

/**
 * Append canonical(`root`) to the move-via record in `dir` (the state folder for `harness` at `root`)
 * under the record's own lock, with a fresh random generation. A record eligibleMoveVia accepts for
 * `from` keeps its roots; any other is never merged and is replaced by a record holding only this
 * root. Returns { from, roots, gen }, with `moveVia: { skipped }` naming why a record that was there
 * was not merged. A record that is there and git tracks (whether or not it verifies) is never
 * written: the result is { from, roots: [], gen: null, moveVia: { skipped: 'tracked', written: false } }
 * and the move goes on without one. Throws
 * STATE_MOVE_CARRY_FAILED naming `move-via` when the record cannot be read (other than missing),
 * locked, written or read back; `written` lists what the attempt left behind (the record, a temp
 * file), empty when nothing landed.
 */
export function appendMoveVia({ dir, from, root, harness, coreDir = defaultCoreDir() }) {
  const { secret } = ensureInstallIdentity({ coreDir });
  const real = canonical(root);
  const file = join(dir, MOVE_VIA);
  const gen = randomBytes(8).toString('hex');
  try {
    return withFileLock(`${file}.lock`, () => {
      let present = true;
      try { lstatSync(file); } catch (e) { if (e?.code !== 'ENOENT') throw e; present = false; }
      const tracked = present ? trackedStateFiles(real, harness) : new Set();
      if (tracked.has(MOVE_VIA)) return { from, roots: [], gen: null, moveVia: { skipped: 'tracked', written: false } };
      const was = eligibleMoveVia({ dir, secret, stampPath: from, root: real, harness, tracked, throwReadErrors: true });
      const roots = was.rec ? [...new Set([...was.rec.roots, real])] : [real];
      const rec = { from, roots, gen };
      atomicWriteFileSync(file, JSON.stringify({ ...rec, mac: moveViaMac(secret, rec) }) + '\n');
      if (readMoveVia(dir, secret)?.gen !== gen) throw Object.assign(new Error(`${MOVE_VIA} did not read back`), { code: 'MAC_READBACK' });
      return was.skipped ? { ...rec, moveVia: { skipped: was.skipped } } : rec;
    });
  } catch (e) {
    // The append landed and read back; only its lock's release failed.
    if (e?.code === 'LOCK_RELEASE_FAILED' && e.operationResult) return e.operationResult;
    throw Object.assign(moveCarryFailed(MOVE_VIA, real, e), { written: moveViaWritten(dir, gen) });
  }
}

/**
 * Delete the move-via record in `dir` (`<root>/_core/<harness>`) under its lock, only while its
 * generation is still `gen` and git does not track it: a record another attempt appended since is left
 * for that attempt, and a tracked one is left as found. Never throws.
 * @returns {'removed'|'kept-newer'|'tracked'|'absent'|string} a failure reads `failed:<code>`
 */
export function retireMoveVia({ dir, gen }) {
  const file = join(dir, MOVE_VIA);
  if (!existsSync(file)) return 'absent';
  try {
    return withFileLock(`${file}.lock`, () => {
      let live;
      try { live = JSON.parse(readFileSync(file, 'utf8'))?.gen; }
      catch (e) { if (e?.code === 'ENOENT') return 'absent'; throw e; }
      if (live !== gen) return 'kept-newer';
      if (trackedStateFiles(dirname(dirname(dir)), basename(dir)).has(MOVE_VIA)) return 'tracked';
      rmSync(file);
      return 'removed';
    });
  } catch (e) {
    if (e?.code === 'LOCK_RELEASE_FAILED' && e.operationResult) return e.operationResult;
    return `failed:${e?.code || 'error'}`;
  }
}

/**
 * The move-via record in `dir` as { roots, gen } when eligibleMoveVia accepts it for `oldPath`, its
 * roots already include `root`, and no control file reads as signed for the old path or a listed root
 * (nothing is left to re-sign); otherwise null. Read only: no lock is taken and nothing is written. A
 * read error reads as null, so the caller appends under the lock.
 */
function carriedMoveVia({ dir, root, harness, oldPath, coreDir }) {
  try {
    const identity = readInstallIdentity({ coreDir });
    if (!identity) return null;
    const { rec } = eligibleMoveVia({ dir, secret: identity.secret, stampPath: oldPath, root, harness, throwReadErrors: true });
    if (!rec?.roots.includes(root)) return null;
    for (const name of MOVE_CARRY_FILES) {
      const hit = readMacPair(join(dir, name), rootBoundForms(identity.secret, name, root, oldPath, rec.roots), { throwReadErrors: true });
      if (RESIGN_FORMS.has(hit?.form)) return null;
    }
    return { roots: rec.roots, gen: rec.gen };
  } catch {
    return null;
  }
}

/**
 * The carry step of a move to `real` from the stamp's `oldPath`: append `real` to the move-via record,
 * then re-sign every control file signed for the old path or a root the record lists. A record that
 * already lists `real`, with no control file left to re-sign (carriedMoveVia), is used as found: its
 * lock is not taken and it is not rewritten. The caller writes the stamp and then retires the record
 * by the returned `gen`. `moveVia: { skipped }` names why a record that was there was not merged; a
 * record git tracks is left unwritten, `gen` is null and `moveVia` is { skipped: 'tracked', written: false }.
 * @returns {{ resigned: ReturnType<typeof rebindMovedControlFiles>, gen: string|null, dir: string, moveVia?: { skipped: string, written?: false } }}
 */
export function carryMovedControlFiles({ real, harness, oldPath, coreDir = defaultCoreDir() }) {
  const root = canonical(real);
  const dir = join(root, STATE_DIRNAME, assertHarnessName(harness));
  const { roots, gen, moveVia } = carriedMoveVia({ dir, root, harness, oldPath, coreDir })
    ?? appendMoveVia({ dir, from: oldPath, root, harness, coreDir });
  return { resigned: rebindMovedControlFiles({ real: root, harness, oldPath, viaRoots: roots, coreDir }), gen, dir, ...(moveVia ? { moveVia } : {}) };
}

/**
 * At a verified root, a move-via record left by a carry that did not finish is consumed by the next
 * write: when eligibleMoveVia accepts it for this root, each file still signed for a listed root is
 * re-signed here, then the record is retired by the generation read before the re-sign. A re-sign that
 * fails leaves the record, which the readers keep honoring, and the write goes on. A verified record
 * git does not track whose `from` names another path (a finished move whose retire step failed) is
 * retired without re-signing anything and returned as { skipped: 'other-path' }. Any other record
 * that is there but not eligible, a tracked one included, is left as found, re-signs nothing, and is
 * returned as { skipped }; otherwise the result is null.
 */
function consumeMoveVia({ real, harness, dir, coreDir }) {
  try { lstatSync(join(dir, MOVE_VIA)); } catch { return null; }
  const tracked = trackedStateFiles(real, harness);
  if (tracked.has(MOVE_VIA)) return { skipped: 'tracked' };
  const identity = readInstallIdentity({ coreDir });
  if (!identity) return { skipped: 'unverified' };
  const { rec, skipped, gen } = eligibleMoveVia({ dir, secret: identity.secret, stampPath: real, root: real, harness, tracked });
  if (skipped === 'other-path') retireMoveVia({ dir, gen });
  if (!rec) return skipped ? { skipped } : null;
  try { rebindMovedControlFiles({ real, harness, viaRoots: rec.roots, coreDir }); }
  catch { return null; }
  retireMoveVia({ dir, gen: rec.gen });
  return null;
}

/**
 * The verified bytes of `name` in the state for (root, harness), as a string, or null
 * when the state is absent or untrusted, git tracks the file, or its path-free MAC doesn't match.
 */
export function readSignedFile({ root, harness, name, coreDir = defaultCoreDir(), throwReadErrors = false }) {
  const s = stateDir({ root, harness, kind: 'durable', coreDir });
  if (!s) return null;
  if (s.location === 'project' && trackedStateFiles(canonical(root), harness).has(name)) return null;
  const identity = readInstallIdentity({ coreDir });
  if (!identity) return null;   // nothing here was signed by an install that doesn't exist
  const hit = readMacPair(join(s.dir, name), pathFreeForm(identity.secret, name), { throwReadErrors });
  return hit && hit.bytes.toString('utf8');
}

/**
 * The verified bytes of `name` in `dir` (any directory of this install's state, such as the
 * metrics folder), or null when the file or its MAC sidecar is missing or the path-free MAC does
 * not match this install's secret. A file written by anything but writeSignedFile reads as absent.
 */
export function readSignedFileAt({ dir, name, coreDir = defaultCoreDir() }) {
  const identity = readInstallIdentity({ coreDir });
  if (!identity) return null;   // nothing here was signed by an install that doesn't exist
  const hit = readMacPair(join(dir, name), pathFreeForm(identity.secret, name));
  return hit && hit.bytes.toString('utf8');
}

/**
 * A root-bound file in the state for (root, harness), read through the same routing, tracked-file
 * and re-read rules as readSignedFile, as { text, form } or null. `form` is `bound` (signed for this
 * root), `old-root` (signed for the stamp's old path, only while the state reads as moved), `via`
 * (signed for a root the project's move-via record lists, while the record's `from` is the stamp's
 * path, in the moved or the verified state) or `legacy` (path-free). Only a move-via record
 * eligibleMoveVia accepts adds roots; one git tracks is not read.
 */
export function readRootBoundFile({ root, harness, name, coreDir = defaultCoreDir(), throwReadErrors = false }) {
  const s = stateDir({ root, harness, kind: 'durable', coreDir });
  if (!s) return null;
  const tracked = s.location === 'project' ? trackedStateFiles(canonical(root), harness) : new Set();
  if (tracked.has(name)) return null;
  const identity = readInstallIdentity({ coreDir });
  if (!identity) return null;
  const oldPath = s.status === 'moved' ? s.oldPath : undefined;
  const stampPath = s.status === 'moved' ? s.oldPath : s.status === 'verified' ? canonical(root) : null;
  const viaRoots = s.location === 'project' && stampPath !== null
    ? eligibleMoveVia({ dir: s.dir, secret: identity.secret, stampPath, tracked }).rec?.roots ?? []
    : [];
  const hit = readMacPair(join(s.dir, name), rootBoundForms(identity.secret, name, root, oldPath, viaRoots), { throwReadErrors });
  return hit && { text: hit.bytes.toString('utf8'), form: hit.form };
}

/**
 * A root-bound file read in `dir` directly, without routing, as { text, form } or null. The forms are
 * readRootBoundFile's; `old-root` is checked only when `oldPath` is given.
 */
export function readRootBoundFileAt({ dir, name, root, oldPath, coreDir = defaultCoreDir() }) {
  const identity = readInstallIdentity({ coreDir });
  if (!identity) return null;
  const hit = readMacPair(join(dir, name), rootBoundForms(identity.secret, name, root, oldPath));
  return hit && { text: hit.bytes.toString('utf8'), form: hit.form };
}

const MOVE_CARRY_FILES = ['workspace.json', 'last-bootstrap.json'];

function moveCarryFailed(file, real, cause) {
  return Object.assign(new Error(`the move to ${real} could not carry ${file}: ${cause?.code || cause?.message || cause}`), { code: 'STATE_MOVE_CARRY_FAILED', file, cause });
}

// Read errors that another attempt cannot clear: the file stays as found and the move goes on without it.
const UNREADABLE_CODES = new Set(['EISDIR', 'EACCES', 'EPERM', 'ENOTDIR', 'ELOOP']);

// The forms a re-sign rewrites for the new root.
const RESIGN_FORMS = new Set(['old-root', 'via']);

/**
 * Re-sign a moved project's manifest and bootstrap record for its new root, before the stamp is
 * rewritten. `real` is signed and read back in its canonical spelling. Each file is looked at first
 * without its lock: one that is absent, path-free, already signed for the root, or signed for no root
 * this move knows is left as it is and its lock is not taken. A file signed for `oldPath` (the stamp's
 * path exactly as written) or for a root in `viaRoots` (each as recorded in the move-via record) gets
 * a new MAC under the file's own lock, which the manifest and bootstrap
 * writers take too; the body is never rewritten. The pair is then read back in the project folder
 * itself, never through routing, and counts as re-signed only when it verifies in the bound form for
 * the root with the same bytes.
 *
 * A file that cannot be read for a reason another attempt cannot clear (a folder in its place, no
 * read permission, a broken path) is reported `unreadable` with the error code, left as found, and
 * the move goes on. Throws STATE_MOVE_CARRY_FAILED naming the file when any other read fails, its lock
 * is held, or its MAC cannot be written or read back, so the caller leaves the stamp as it is and the
 * move is tried again. A lock that cannot be released after a write that reads back is reported as
 * `lock: release-failed: <lock>`.
 * @returns {{name: string, status: 're-signed'|'already-current'|'legacy'|'absent'|'unverified'|'unreadable', code?: string, lock?: string}[]}
 */
export function rebindMovedControlFiles({ real, harness, oldPath, viaRoots = [], coreDir = defaultCoreDir() }) {
  const root = canonical(real);
  const dir = join(root, STATE_DIRNAME, assertHarnessName(harness));
  const identity = readInstallIdentity({ coreDir });
  const out = [];
  for (const name of MOVE_CARRY_FILES) {
    const file = join(dir, name);
    // A read error another attempt cannot clear comes back as an `unreadable` row; any other is thrown.
    const look = () => {
      try { return { hit: identity ? readMacPair(file, rootBoundForms(identity.secret, name, root, oldPath, viaRoots), { throwReadErrors: true }) : null }; }
      catch (e) { if (UNREADABLE_CODES.has(e?.code)) return { row: { name, status: 'unreadable', code: e.code } }; throw e; }
    };
    const statusOf = (hit) => (hit ? (hit.form === 'bound' ? 'already-current' : hit.form) : (existsSync(file) ? 'unverified' : 'absent'));
    const readsBack = (bytes) => {
      const back = readMacPair(file, (b) => [['bound', boundMac(identity.secret, name, b, root)]]);
      return back !== null && Buffer.compare(back.bytes, bytes) === 0;
    };
    let first;
    try { first = look(); } catch (e) { throw moveCarryFailed(name, root, e); }
    if (first.row) { out.push(first.row); continue; }
    if (!RESIGN_FORMS.has(first.hit?.form)) { out.push({ name, status: statusOf(first.hit) }); continue; }
    let signed = null;
    try {
      out.push(withFileLock(`${file}.lock`, () => {
        const now = look();
        if (now.row) return now.row;
        if (!RESIGN_FORMS.has(now.hit?.form)) return { name, status: statusOf(now.hit) };
        atomicWriteFileSync(`${file}${MAC_SUFFIX}`, boundMac(identity.secret, name, now.hit.bytes, root) + '\n');
        signed = now.hit.bytes;
        if (!readsBack(signed)) throw Object.assign(new Error(`${name} did not read back signed for ${root}`), { code: 'MAC_READBACK' });
        return { name, status: 're-signed' };
      }));
    } catch (e) {
      // The re-sign returned; only its lock's release failed. It stands if the pair reads back.
      if (e?.code === 'LOCK_RELEASE_FAILED' && e.operationResult && (signed === null || readsBack(signed))) {
        out.push({ ...e.operationResult, lock: `release-failed: ${e.lockPath}` });
        continue;
      }
      throw moveCarryFailed(name, root, e);
    }
  }
  return out;
}

/**
 * The metrics storage pin is signed together with the project root it belongs to, so a pin
 * file and its MAC copied into another project's state verify as a signature but name the
 * wrong project and are refused.
 */
export function writePinSigned({ dir, path, root, coreDir = defaultCoreDir() }) {
  writeSignedFile({ dir, name: 'storage-path.txt', body: JSON.stringify({ path, root: canonical(root) }), coreDir });
}

/** The pinned folder in `dir`, when it is signed by this install and was written for `root`; otherwise null. */
export function readPinSigned({ dir, root, coreDir = defaultCoreDir() }) {
  const pin = readPinRecord({ dir, coreDir });
  if (pin && canonical(pin.root) === canonical(root)) return pin.path.trim() || null;
  return null;
}

/** The signed pin in `dir` as stored, { path, root }, or null when it does not verify or is not a pin this code wrote. */
function readPinRecord({ dir, coreDir }) {
  const raw = readSignedFileAt({ dir, name: 'storage-path.txt', coreDir });
  if (raw === null) return null;
  try {
    const j = JSON.parse(raw);
    if (j && typeof j.path === 'string' && typeof j.root === 'string') return { path: j.path, root: j.root };
  } catch { /* not a pin this code wrote */ }
  return null;
}

/** The spellings an old root may have been recorded under: as given, and with its parent resolved when it is gone. */
function oldRootSpellings(oldPath) {
  const out = new Set([resolve(oldPath)]);
  out.add(canonical(oldPath));
  try { out.add(join(realpathSync.native(dirname(resolve(oldPath))), basename(oldPath))); } catch { /* parent gone too */ }
  return [...out];
}

/** The signed record of a project's migration from its legacy workspace, in the project's durable state. */
export const MIGRATION_RECEIPT = 'migrated-from.json';
/** How long a close or migration lock counts as live; the migration takes the same lock with the same budget. */
const CLOSE_LOCK_STALE_MS = 15 * 60 * 1000;

/**
 * Carry the signed migration receipt in `dir` from an old root to `real`: each destination under
 * the receipt's own root moves to the same place under `real`, and `root` becomes `real`. Only a
 * receipt this install signed whose `root` is one of the old spellings the move was proved from is
 * rewritten; one naming any other folder was not this project's and is left as it was. A receipt
 * git tracks is left first; one already signed for `real` reads `already-current` without the lock.
 * Otherwise taken under the project's close lock, which every receipt writer holds, without
 * waiting: a held lock leaves the receipt as it was. The new pair is read back; a failed write or read-back puts the original
 * pair back while the lock is still held, reads it back, and reports `restored` (whether the
 * original verifies again) and, when a restore write threw, `restoreFailed` (that file's name).
 * Never throws.
 * @returns {{folder: string, status: string, count?: number, reason?: string, restored?: boolean, restoreFailed?: string, lock?: string}}
 */
function carryMovedReceipt({ real, harness, dir, olds, coreDir }) {
  const file = join(dir, MIGRATION_RECEIPT);
  const report = (status, extra = {}) => ({ folder: dir, status, ...extra });
  if (!existsSync(file)) return report('no-receipt');
  if (trackedStateFiles(real, harness).has(MIGRATION_RECEIPT)) return report('left-tracked');
  // A receipt already carried for this exact spelling needs no lock: a finished step must not read
  // held while another session holds the close lock. Anything else is looked at under the lock.
  try {
    const peek = JSON.parse(readSignedFileAt({ dir, name: MIGRATION_RECEIPT, coreDir }) ?? 'null');
    if (peek && peek.root === real && Array.isArray(peek.files)) return report('already-current');
  } catch { /* unreadable here is decided under the lock */ }
  let lockFile, lock;
  try {
    lockFile = join(ensureRealFolders(real, '_memories'), '_close.lock');
    lock = acquireFileLock(lockFile, { extra: { session_id: 'move-receipt' }, staleMs: CLOSE_LOCK_STALE_MS, hardStaleMs: 2 * CLOSE_LOCK_STALE_MS });
  } catch (e) { return report('held', { reason: String(e?.code || e?.message || e) }); }
  if (!lock.ok) return report('held', { reason: `lock-${lock.reason}` });
  try {
    return withAcquiredFileLock(lockFile, lock.nonce, () => {
      const raw = readSignedFileAt({ dir, name: MIGRATION_RECEIPT, coreDir });
      if (raw === null) return report('left-unsigned');
      let receipt;
      try { receipt = JSON.parse(raw); } catch { return report('left-unreadable'); }
      if (!receipt || typeof receipt.root !== 'string' || !Array.isArray(receipt.files)) return report('left-unreadable');
      // Current only when written for this exact spelling, as for the pin.
      if (receipt.root === real) return report('already-current');
      const from = receipt.root;
      if (!olds.some((o) => o === from || canonical(o) === canonical(from))) return report('left-root-mismatch');
      let count = 0;
      const files = receipt.files.map((f) => {
        if (!f || typeof f.to !== 'string' || !isInside(f.to, from) || f.to === from) return f;
        count++;
        return { ...f, to: join(real, f.to.slice(from.length + (from.endsWith(sep) ? 0 : 1))) };
      });
      const body = JSON.stringify({ ...receipt, root: real, files }, null, 2) + '\n';
      const original = { body: readFileSync(file), mac: readFileSync(`${file}${MAC_SUFFIX}`) };
      try {
        writeSignedFile({ dir, name: MIGRATION_RECEIPT, body, coreDir });
        if (readSignedFileAt({ dir, name: MIGRATION_RECEIPT, coreDir }) !== body) throw Object.assign(new Error('receipt did not read back as written'), { code: 'RECEIPT_READBACK' });
      } catch (e) {
        // Put the original pair back before the lock is released, so no other receipt writer's
        // bytes can land in between and be overwritten. Each file is attempted on its own; the
        // read-back decides whether the original verifies again.
        let restoreFailed = null;
        for (const [path, bytes, name] of [[file, original.body, MIGRATION_RECEIPT], [`${file}${MAC_SUFFIX}`, original.mac, `${MIGRATION_RECEIPT}${MAC_SUFFIX}`]]) {
          try { atomicWriteFileSync(path, bytes); } catch { restoreFailed ??= name; }
        }
        const restored = readSignedFileAt({ dir, name: MIGRATION_RECEIPT, coreDir }) === original.body.toString('utf8');
        return report('held', { reason: String(e?.code || e?.message || e), restored, ...(restoreFailed ? { restoreFailed } : {}) });
      }
      return report('repointed', { count });
    });
  } catch (e) {
    // The operation returned its report; only the lock's release failed.
    if (e?.code === 'LOCK_RELEASE_FAILED' && e.operationResult) return { ...e.operationResult, lock: `release-failed: ${e.lockPath}` };
    return report('held', { reason: String(e?.code || e?.message || e) });
  }
}

/**
 * For a move that was verified (the stamp is this install's and the old folder is gone), carry
 * the records that name the old path to the new one: the file baseline keyed by absolute path,
 * the signed metrics storage pin, and the signed migration receipt. Hashes and times are kept as
 * they were, so nothing is re-baselined. A pin that names somewhere other than under the old root,
 * or a receipt written for another root, is left as it was and reported. Inside a migration, which
 * holds the close lock the carry needs, the receipt is not tried and reads `deferred-in-migration`.
 * Runs before the stamp names the new folder; `accepted` lists the project's own state among the
 * locations while the stamp still reads as a move the person has accepted. Never throws.
 *
 * @returns {{cache: object, pins: {folder: string, status: string}[], receipts: {folder: string, status: string}[]}}
 */
export function repointMovedState({ root, harness, coreDir = defaultCoreDir(), oldPath, accepted = false }) {
  const result = { cache: { status: 'nothing-to-do', count: 0 }, pins: [], receipts: [] };
  if (typeof oldPath !== 'string' || !isAbsolute(oldPath)) return result;
  const real = canonical(root);
  const olds = oldRootSpellings(oldPath).filter((o) => o !== real);
  if (!olds.length) return result;
  try { result.cache = repointMovedCache(real, olds); }
  catch (e) { result.cache = { status: 'held', count: 0, reason: String(e?.code || e?.message || e) }; }
  // Listed once for the pins and the receipts; a listing that throws is not kept, so each loop reports it.
  let listed;
  const locations = () => {
    if (listed) return listed;
    const found = stateLocations({ root: real, harness, coreDir }).locations;
    listed = accepted && !found.some((l) => l.kind === 'project') ? [{ kind: 'project', dir: join(real, STATE_DIRNAME, harness) }, ...found] : found;
    return listed;
  };
  try {
    for (const { dir } of locations()) {
      const meta = join(dir, 'metrics');
      // Current only when it was signed for this exact spelling: after a rename by letter case the
      // old spelling still resolves here, and a pin left naming it is lost on the next move.
      if (readPinRecord({ dir: meta, coreDir })?.root === real) { result.pins.push({ folder: meta, status: 'already-current' }); continue; }
      let moved = false;
      for (const old of olds) {
        const pinned = readPinSigned({ dir: meta, root: old, coreDir });
        if (pinned === null) continue;
        if (!isInside(pinned, old)) { result.pins.push({ folder: meta, status: 'left-outside-old-root' }); moved = true; break; }
        const next = join(real, pinned.slice(old.length + 1));
        if (!metricsStorageAllowed(next, { projectDir: real, home: defaultHome() })) { result.pins.push({ folder: meta, status: 'refused-target' }); moved = true; break; }
        writePinSigned({ dir: meta, path: next, root: real, coreDir });
        result.pins.push({ folder: meta, status: 'repointed' });
        moved = true;
        break;
      }
      if (!moved) result.pins.push({ folder: meta, status: readPinSigned({ dir: meta, root: real, coreDir }) !== null ? 'already-current' : 'no-pin-for-old-root' });
    }
  } catch (e) {
    result.pins.push({ folder: null, status: `held: ${String(e?.code || e?.message || e)}` });
  }
  // A migration's own marker keeps the project folder off the list while the migration writes into
  // it; a pass made inside that migration still sees the folder, so its receipt defers like any other.
  const receiptLocations = () => {
    const found = locations();
    const projectDir = join(real, STATE_DIRNAME, harness);
    return insideMigration() && !found.some((l) => l.kind === 'project') && existsSync(join(projectDir, MIGRATING_MARKER))
      ? [{ kind: 'project', dir: projectDir }, ...found] : found;
  };
  try {
    for (const { kind, dir } of receiptLocations()) {
      if (kind === 'project') result.receipts.push(insideMigration() ? { folder: dir, status: 'deferred-in-migration' } : carryMovedReceipt({ real, harness, dir, olds, coreDir }));
    }
  } catch (e) {
    result.receipts.push({ folder: null, status: 'held', reason: String(e?.code || e?.message || e) });
  }
  return result;
}

/**
 * Move the registry row for a moved project from `oldPath` to `real`. Without `always`, only a row
 * whose path is `oldPath` exactly as written is moved, and none means `nothing-to-do`; with it the
 * move is recorded whatever the rows say, and a row already naming `real` counts as
 * `already-current`. A throw reads `held` with its reason; a release failure after the write keeps
 * the landed row and attaches `lockReleaseFailures`.
 * @returns {{status: string, reason?: string, lockReleaseFailures?: object[]}}
 */
export function moveRegistryRow(coreDir, oldPath, real, { always = false } = {}) {
  try {
    if (!always && !readProjects(coreDir).some((e) => e?.path === oldPath)) return { status: 'nothing-to-do' };
    if (recordMove(coreDir, oldPath, real).moved) return { status: 'repointed' };
    return readProjects(coreDir).some((e) => typeof e?.path === 'string' && canonical(e.path) === canonical(real)) ? { status: 'already-current' } : { status: 'held', reason: 'no-row' };
  } catch (e) {
    if (e?.code === 'LOCK_RELEASE_FAILED' && e.operationResult) return { status: 'repointed', lockReleaseFailures: [{ lockPath: e.lockPath, releaseResult: e.releaseResult }] };
    return { status: 'held', reason: String(e?.code || e?.message || e) };
  }
}

const DONE_STEPS = new Set(['repointed', 'already-current', 'nothing-to-do', 'no-receipt', 'no-pin-for-old-root']);
const PERMANENT_STEPS = new Set(['left-tracked', 'left-unsigned', 'left-unreadable', 'left-root-mismatch', 'refused-target', 'left-outside-old-root']);

/**
 * Sort a move's step reports (repointMovedState's cache, pins and receipts, and the registry step)
 * into `permanent`, which another pass cannot finish, and `retry`, which the move waits on; finished
 * steps are dropped. A receipt held with its original not put back, and a cache held for its own
 * custody or contents (a reason starting `cache-`), are permanent. Any status not known as finished
 * or permanent is retry. Each entry is the report with its `step` named.
 * @returns {{ permanent: object[], retry: object[] }}
 */
export function sortMoveSteps({ cache, pins = [], receipts = [], registry } = {}) {
  const out = { permanent: [], retry: [] };
  for (const [step, row] of [['cache', cache], ...pins.map((p) => ['pin', p]), ...receipts.map((r) => ['receipt', r]), ['registry', registry]]) {
    if (!row || DONE_STEPS.has(row.status)) continue;
    const permanent = PERMANENT_STEPS.has(row.status) || (row.status === 'held'
      && ((step === 'receipt' && row.restored === false) || (step === 'cache' && String(row.reason).startsWith('cache-'))));
    out[permanent ? 'permanent' : 'retry'].push({ step, ...row });
  }
  return out;
}

/**
 * Where a project's metrics may be stored: its own `_metrics/`, or the Windows AppData
 * folder the OneDrive redirect uses. A pin naming anywhere else is refused, so a pin can
 * never send prompt and context evidence to an arbitrary directory or a mounted share. An
 * AppData folder some other project claimed (`.project-root`) is refused too.
 */
export function metricsStorageAllowed(pinned, { projectDir, home }) {
  if (typeof pinned !== 'string' || !isAbsolute(pinned)) return false;
  if (containedPath(join(projectDir, '_metrics'), pinned)) return true;
  // An older Windows OneDrive redirect left some projects' metrics in AppData; their pins stay valid.
  if (!containedPath(join(home, 'AppData', 'Local', 'core-metrics'), pinned)) return false;
  try {
    const owner = readFileSync(join(pinned, METRICS_OWNER_FILE), 'utf8').trim();
    if (owner && canonical(owner) !== canonical(projectDir)) return false;
  } catch { /* unclaimed: whether this project may have it is decided where pins are compared */ }
  return true;
}

/** Record, signed, that this project was held off an ambiguously named legacy metrics folder. */
export function writeHeldSigned({ dir, folder, alsoNamedBy = [], coreDir = defaultCoreDir() }) {
  writeSignedFile({ dir, name: 'held-legacy-folder.txt', body: JSON.stringify({ folder, also_named_by: alsoNamedBy }), coreDir });
}

/** The signed hold record in `dir` as { folder, also_named_by }, or null. Reads the older plain-folder body too. */
export function readHeldSigned({ dir, coreDir = defaultCoreDir() }) {
  const raw = readSignedFileAt({ dir, name: 'held-legacy-folder.txt', coreDir });
  if (raw === null) return null;
  try {
    const j = JSON.parse(raw);
    if (j && typeof j.folder === 'string') return { folder: j.folder, also_named_by: Array.isArray(j.also_named_by) ? j.also_named_by : [] };
  } catch { /* an older record: the body is the folder */ }
  return raw.trim() ? { folder: raw.trim(), also_named_by: [] } : null;
}

export const METRICS_OWNER_FILE = '.project-root';
export const METRICS_EXTERNAL_MARKER = 'metrics-ever-external.txt';

/**
 * Record, durably and outside the metrics dir the pin itself lives in, that a project's metrics
 * were ever redirected externally. The producer of an external pin (the migration
 * that carries one over) calls this; `metricsHistoryFolders` reads it back to name the folder. Throws
 * on failure — the caller decides whether that failure is fatal to the operation writing the pin.
 */
export function markMetricsEverExternal({ projectDir, harness, home, coreDir = defaultCoreDir(), folder }) {
  const durable = stateDir({ root: projectRootFor(projectDir, { home, coreDir }), harness, coreDir, forWrite: true });
  if (!durable) throw new Error('no durable state for this project');
  writeSignedFile({ dir: durable.dir, name: METRICS_EXTERNAL_MARKER, body: JSON.stringify({ folder }), coreDir });
}



/**
 * The harnesses with state for this project, in the project's `_core/` and its machine-local
 * fallback folder: the names found in every folder that could be listed, plus each folder that
 * couldn't. A missing folder has no harnesses; one that can't be read is a problem, not an
 * absence, and the names seen in the other one are still returned.
 * @returns {{harnesses: string[], problems: {what: string, code: string}[]}}
 */
export function stateHarnessesPartial({ root, coreDir = defaultCoreDir(), include = [] }) {
  const names = new Set(include);
  const problems = [];
  const real = canonical(root);
  for (const dir of [join(real, STATE_DIRNAME), join(coreDir, 'local', localRootKey(real))]) {
    let entries = [];
    try { entries = readdirSync(dir); }
    catch (e) {
      if (!(e && (e.code === 'ENOENT' || e.code === 'ENOTDIR'))) problems.push({ what: dir, code: (e && e.code) || 'error' });
      continue;
    }
    // Every harness-shaped entry counts, a link or a file included: classifying it (refused, for a
    // link) is how its state gets reported, and skipping it would read as no state at all.
    for (const name of entries) if (HARNESS_RE.test(name)) names.add(name);
  }
  return { harnesses: [...names], problems };
}

/**
 * Every place this project's state for one harness can be, whichever one routing picks today: the
 * project folder (`<root>/_core/<harness>`) and the machine-local fallback
 * (`~/.core/local/<project>/<harness>`). Registration and root writability move routing between
 * them, and the one not chosen can still hold records and rows. Read-only: nothing is created,
 * adopted or set aside. A place that exists but can't be trusted as this project's is a problem,
 * not an absence: project state whose stamp doesn't verify, or a fallback folder that is a link
 * or resolves somewhere other than its own spot under `~/.core/local`.
 *
 * @returns {{ locations: {kind: 'project'|'local', dir: string, keyDir?: string}[], problems: {what: string, reason: string}[] }}
 */
export function stateLocations({ root, harness, coreDir = defaultCoreDir() }) {
  assertHarnessName(harness);
  const real = canonical(root);
  const locations = [];
  const problems = [];
  const projectDir = join(real, STATE_DIRNAME, harness);
  const unreadable = (what) => {
    const p = pathPresence(what);
    if (p.state === 'unknown') problems.push({ what, reason: `this project's ${harness} state could not be looked at (${p.code})` });
    return p.state === 'unknown';
  };
  if (unreadable(projectDir)) { /* reported */ }
  else if (existsSync(projectDir) || isSymlink(projectDir)) {
    const { status } = classifyStamp({ root: real, harness, coreDir });
    if (existsSync(join(projectDir, MIGRATING_MARKER))) problems.push({ what: projectDir, reason: `this project's ${harness} state cannot be read as its own (migration in progress)` });
    else if (status === 'verified' || status === 'moved') locations.push({ kind: 'project', dir: projectDir });
    else if (status !== 'absent') problems.push({ what: projectDir, reason: `this project's ${harness} state cannot be read as its own (${status})` });
  }
  const localRoot = join(coreDir, 'local');
  const keyDir = join(localRoot, localRootKey(real));
  const localDir = join(keyDir, harness);
  if (unreadable(keyDir)) { /* reported */ }
  else if (existsSync(keyDir) || isSymlink(keyDir)) {
    let expected = null;
    try { expected = join(realpathSync.native(localRoot), localRootKey(real)); } catch { /* no local root */ }
    let actual = null;
    try { actual = realpathSync.native(keyDir); } catch { /* dangling */ }
    if (isSymlink(keyDir) || !expected || actual !== expected) {
      problems.push({ what: keyDir, reason: "this project's machine-local state folder is a link or resolves outside its own place, so it cannot be read as this project's" });
    } else if (isSymlink(localDir)) {
      problems.push({ what: localDir, reason: `this project's machine-local ${harness} state is a link, so it cannot be read as this project's` });
    } else if (unreadable(localDir)) { /* reported */ }
    else if (existsSync(localDir)) {
      locations.push({ kind: 'local', dir: localDir, keyDir });
    }
  }
  return { locations, problems };
}

/**
 * Whether a path is there, for callers that must not read "could not look" as "absent": only a
 * missing path (ENOENT, ENOTDIR) is absent; any other failure (EACCES, EPERM) is unknown.
 * @returns {{state: 'present'|'absent'|'unknown', code?: string}}
 */
export function pathPresence(p) {
  try { statSync(p); return { state: 'present' }; }
  catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return { state: 'absent' };
    return { state: 'unknown', code: (e && e.code) || 'error' };
  }
}

function isSymlink(p) {
  try { return lstatSync(p).isSymbolicLink(); } catch { return false; }
}

/**
 * The external folders a project's records name for one harness, read from every place its state
 * can be (`stateLocations`): the signed storage pin and held record under `metrics/`, and the
 * signed ever-external marker. Records that do not verify name nothing here; `metricsHistoryHeld`
 * reports them.
 *
 * @returns {{folder: string, ambiguous: boolean}[]}
 */
export function historyRecordFolders({ root, harness, coreDir = defaultCoreDir() }) {
  const out = [];
  for (const { dir } of stateLocations({ root, harness, coreDir }).locations) {
    const meta = join(dir, 'metrics');
    const pin = readPinSigned({ dir: meta, root, coreDir });
    if (pin) out.push({ folder: pin, ambiguous: false });
    const held = readHeldSigned({ dir: meta, coreDir });
    if (held) out.push({ folder: held.folder, ambiguous: true });
    const raw = readSignedFileAt({ dir, name: METRICS_EXTERNAL_MARKER, coreDir });
    if (raw !== null) {
      try { const f = JSON.parse(raw).folder; if (typeof f === 'string') out.push({ folder: f, ambiguous: false }); } catch { /* not a marker this code wrote */ }
    }
  }
  return out;
}

/**
 * The other registered projects, on this machine and readable by this install, whose signed
 * pin (or signed hold record) names `folder`. A hold record keeps the answer the same whichever
 * project scaffolds first. Advisory: the migration uses it to avoid signing a shared folder for
 * either project. Nothing destructive relies on it, because an unreadable project is skipped.
 */
export function otherProjectsNamingFolder(folder, { projectDir, home, env }) {
  const coreDir = join(home, '.core');
  const harness = detectStateHarness(env);
  const out = [];
  const self = canonical(projectDir);
  let roots;
  try { roots = readRegisteredRoots({ coreDir }); } catch { return out; }
  for (const root of roots) {
    if (root === self) continue;
    try {
      const s = stateDir({ root, harness, kind: 'hot', coreDir });
      if (!s) continue;
      const metricsDir = join(s.dir, 'metrics');
      const named = readPinSigned({ dir: metricsDir, root, coreDir }) === folder
        || readHeldSigned({ dir: metricsDir, coreDir })?.folder === folder;
      if (named) out.push(root);
    } catch { /* an unreadable project cannot vouch for a claim */ }
  }
  return out;
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// ---------- the per-harness manifest (workspace.json) ----------

const MANIFEST = 'workspace.json';

// A manifest signed path-free proves only that this install wrote it, not for which folder, so it
// could be a copy of another project's. Its opt-ins and its record of the notice are not honored;
// its identity, data fields and opt-outs are.
function legacyManifestFields(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return m;
  const { metrics_disclosure_shown: _shown, metrics_disclosure_version: _version, ...kept } = m;
  for (const optIn of ['metrics_enabled', 'turn_capture']) if (kept[optIn] === true) delete kept[optIn];
  return kept;
}

/**
 * The manifest for (root, harness), or null when absent, untrusted, tracked, or its MAC fails. One
 * signed path-free reads with its opt-ins and notice fields dropped; everything else is kept.
 */
export function readManifest({ root, harness, coreDir = defaultCoreDir(), throwReadErrors = false }) {
  const hit = readRootBoundFile({ root, harness, name: MANIFEST, coreDir, throwReadErrors });
  if (hit === null) return null;
  let m;
  try { m = JSON.parse(hit.text); } catch { return null; }
  return hit.form === 'legacy' ? legacyManifestFields(m) : m;
}

/**
 * Merge `fields` into the manifest and sign it for the project folder. A manifest created here gets
 * a fresh random project_id; a copied project's replacement manifest therefore gets a new one.
 * A manifest whose MAC doesn't verify is set aside unread (never deleted) and the merge starts from
 * empty. One signed path-free is merged as readManifest reads it, so it keeps its project_id.
 * Throws MANIFEST_UNPARSEABLE rather than overwrite a verified manifest it cannot parse.
 */
export function updateManifest({ root, harness, coreDir = defaultCoreDir(), fields = {}, onEvent }) {
  const s = stateDir({ root, harness, kind: 'durable', coreDir, forWrite: true, onEvent });
  const file = join(s.dir, MANIFEST);
  return withFileLock(`${file}.lock`, () => {
    let current = {};
    if (existsSync(file)) {
      const hit = readRootBoundFile({ root, harness, name: MANIFEST, coreDir });
      if (hit === null) {
        // An untrusted manifest can only make capture safer: its opt-out survives the set-aside.
        current = readCaptureOptOuts(file);
        renameSync(file, `${file}.unverified-${isoStamp()}`);
      } else {
        // An unparseable manifest is surfaced, never silently replaced.
        try { current = JSON.parse(hit.text); } catch (err) {
          throw Object.assign(new Error(`manifest-unparseable: ${file}: ${err.message}`), { code: 'MANIFEST_UNPARSEABLE' });
        }
        if (hit.form === 'legacy') current = legacyManifestFields(current);
      }
    }
    const next = { ...current, ...fields };
    if (!next.project_id) next.project_id = randomBytes(16).toString('hex');
    if (!next.harness) next.harness = harness;
    writeSignedFile({ dir: s.dir, name: MANIFEST, body: JSON.stringify(next, null, 2) + '\n', coreDir, root });
    return next;
  });
}

// Which capture switches an unverified manifest turns off. Untrusted content may only ever
// make capture safer, so each opt-out it carries survives the set-aside.
export function readCaptureOptOuts(file) {
  const out = {};
  let text;
  try { text = readFileSync(file, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return out;
    // Unable to read is unknown, not an absent opt-out. Privacy consumers fail OFF;
    // updateManifest must also preserve the unreadable file rather than replace it.
    throw e;
  }
  try {
    const m = JSON.parse(text);
    if (m?.metrics_enabled === false) out.metrics_enabled = false;
    if (m?.turn_capture === false) out.turn_capture = false;
  } catch { /* readable malformed untrusted data carries no valid switch */ }
  return out;
}
function untrustedOptOut(file) { return readCaptureOptOuts(file).metrics_enabled === false; }

/**
 * True when this harness's manifest says metrics_enabled:false but doesn't verify.
 * Untrusted content may switch capture off, never on.
 */
export function manifestOptsOutUnverified({ root, harness }) {
  return optOutManifests(root, harness).some(untrustedOptOut);
}

/** Same rule for the turn-capture switch: an unverified manifest may switch it off, never on. */
export function manifestTurnCaptureOptsOutUnverified({ root, harness }) {
  return optOutManifests(root, harness).some((f) => readCaptureOptOuts(f).turn_capture === false);
}

// An older `.core` still in the project (not yet renamed, or left beside `_core`) is read too:
// these switches only turn capture off, so a second place can restrict and never enable.
function optOutManifests(root, harness) {
  const real = canonical(root);
  return [STATE_DIRNAME, LEGACY_STATE_DIRNAME].map((d) => join(real, d, harness, MANIFEST));
}

// ---------- the bootstrap record (last-bootstrap.json) ----------

const BOOTSTRAP = 'last-bootstrap.json';

/** Record that bootstrap ran; signed for the project folder, owner-only, written under its own lock. */
export function writeBootstrap({ root, harness, coreDir = defaultCoreDir(), record }) {
  const s = stateDir({ root, harness, kind: 'durable', coreDir, forWrite: true });
  const file = join(s.dir, BOOTSTRAP);
  withFileLock(`${file}.lock`, () => {
    writeSignedFile({ dir: s.dir, name: BOOTSTRAP, body: JSON.stringify(record, null, 2) + '\n', coreDir, mode: 0o600, root });
  });
  return file;
}

/**
 * The verified bootstrap record, or null (absent, untrusted, tracked, or MAC fails). One signed
 * path-free could be another project's, so it reads as absent and startup runs in full.
 */
export function readBootstrap({ root, harness, coreDir = defaultCoreDir() }) {
  const hit = readRootBoundFile({ root, harness, name: BOOTSTRAP, coreDir });
  if (hit === null || hit.form === 'legacy') return null;
  try { return JSON.parse(hit.text); } catch { return null; }
}

// ---------- adopting another install's state (a restore) ----------

const DECLINED_ADOPT = 'declined-adopt';
const ADOPTED_INSTALLS = 'adopted-sibling-stamps';

function declinedAdoptFile({ root, coreDir }) {
  return join(coreDir, 'local', localRootKey(root), DECLINED_ADOPT);
}

function declinedStamps({ root, coreDir }) {
  try {
    return new Set(readFileSync(declinedAdoptFile({ root, coreDir }), 'utf8').split('\n').map((l) => l.trim()).filter(Boolean));
  } catch { return new Set(); }
}

function pendingAdoptFile({ root, harness, coreDir }) {
  return join(coreDir, 'local', localRootKey(root), `pending-adopt-${harness}.json`);
}

/** An adoption this machine started for (root, harness) and didn't finish, with a sound archive. */
function pendingAdoption({ root, harness, coreDir }) {
  try {
    const plan = JSON.parse(readFileSync(pendingAdoptFile({ root, harness, coreDir }), 'utf8'));
    const superseded = join(root, STATE_DIRNAME, harness, 'superseded');
    // A plan written before the state folder took its visible name names the archive under the older name.
    const older = join(root, LEGACY_STATE_DIRNAME, harness, 'superseded');
    if (plan && typeof plan.archive === 'string' && dirname(plan.archive) === older) plan.archive = join(superseded, basename(plan.archive));
    if (!plan || typeof plan.archive !== 'string' || dirname(plan.archive) !== superseded) return null;
    if (!lstatSync(superseded).isDirectory() || !lstatSync(plan.archive).isDirectory()) return null;
    return plan;
  } catch { return null; }
}

function adoptedInstallsFile({ root, coreDir }) {
  return join(coreDir, 'local', localRootKey(root), ADOPTED_INSTALLS);
}

/**
 * Stamps of the restore's other harnesses, recorded when its first harness was adopted: the
 * sha256 of each sibling _core/<harness>/stamp exactly as it arrived. An install id inside a
 * foreign stamp is self-asserted and copyable, so the second-harness offer is bound to these
 * bytes instead: state planted after the first adoption never matches.
 */
function adoptedInstalls({ root, coreDir }) {
  try {
    return new Set(readFileSync(adoptedInstallsFile({ root, coreDir }), 'utf8').split('\n').map((l) => l.trim()).filter(Boolean));
  } catch { return new Set(); }
}

// Persistent descriptive data a restore carries, each with the only shape it may have. These
// are data, not controls: the control allowlist below is unchanged. A wrong-typed value is not
// coerced; it stays in the inert archive and is named in the adoption result.
const plainText = (max, multiline) => (v) => typeof v === 'string' && v.length > 0 && v.length <= max
  && !(multiline ? /[\u0000-\u0008\u000b-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/).test(v);
const ADOPTED_DATA_FIELDS = {
  name: plainText(200, false),
  agent_notes: plainText(20000, true),
  created: (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}([T ][0-9:.+Z-]{0,30})?$/.test(v),
  session_log_refs: (v) => Array.isArray(v) && v.length <= 500 && v.every(plainText(1000, false)),
};

function lastWrittenAt(dir) {
  let newest = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (name === 'superseded') continue;
      try { newest = Math.max(newest, lstatSync(join(dir, name)).mtimeMs); } catch { /* vanished */ }
    }
  } catch { return null; }
  return newest ? new Date(newest).toISOString() : null;
}

/**
 * The adoption question for (root, harness), or null when there's nothing to offer.
 * Offered only for a folder not registered here whose _core/<harness>/ is a real
 * directory holding a well-formed stamp from another install, for this harness,
 * that git doesn't track and the user hasn't declined. Reads the stamp and file
 * times only, never any other state file.
 * Returns { root, harness, oldPath, lastWritten, stampHmac }.
 */
export function adoptionCandidate({ root, harness, coreDir = defaultCoreDir(), forDecline = false }) {
  assertHarnessName(harness);
  const real = canonical(root);
  const core = canonical(coreDir);
  const registered = readRegisteredRoots({ coreDir: core }).has(real);
  if (!registered && classifyRegistration(real, { home: dirname(core), coreDir: core }).action === 'refuse') return null;
  if (checkStateContainment({ root: real, harness }) !== 'ok') return null;
  // Nothing is offered while a migration is unfinished: adopting would archive and re-stamp half-copied state.
  // A no to an offer already made is still recorded: it writes only this machine's consent record.
  if (!forDecline && !migrationDepth && projectMigrationFence({ root: real, harness })) return null;
  const harnessDir = join(real, STATE_DIRNAME, harness);
  // an adoption this machine started here and didn't finish is resumed, whatever the stamp now says
  const resume = pendingAdoption({ root: real, harness, coreDir });
  if (resume) return { root: real, harness, oldPath: resume.oldPath, lastWritten: lastWrittenAt(harnessDir), stampHmac: null, resume };
  let stamp = null;
  try {
    const st = lstatSync(join(harnessDir, 'stamp'));
    if (st.isFile()) stamp = JSON.parse(readFileSync(join(harnessDir, 'stamp'), 'utf8'));
  } catch { return null; }
  if (!wellFormed(stamp) || stamp.harness !== harness) return null;
  if (stamp.install_id === readInstallIdentity({ coreDir })?.installId) return null;
  if (trackedStateFiles(real, harness).has('stamp')) return null;
  if (declinedStamps({ root: real, coreDir }).has(stamp.hmac)) return null;
  // A registered root is offered only for another harness of an install this machine already
  // adopted here — the rest of the same restore. Any other foreign state on a registered root
  // (a synced folder another machine is writing) stays not-a-candidate.
  const stampHash = createHash('sha256').update(readFileSync(join(harnessDir, 'stamp'))).digest('hex');
  if (registered && !adoptedInstalls({ root: real, coreDir }).has(stampHash)) return null;
  return { root: real, harness, oldPath: stamp.path, lastWritten: lastWrittenAt(harnessDir), stampHmac: stamp.hmac };
}

function setAsideUnparseable(file) {
  const tag = `unparseable-${isoStamp()}`;
  renameSync(file, `${file}.${tag}`);
  if (existsSync(`${file}${MAC_SUFFIX}`)) renameSync(`${file}${MAC_SUFFIX}`, `${file}${MAC_SUFFIX}.${tag}`);
}

/**
 * Act on the user's answer to the adoption question. Only an interactive /core
 * startup calls this, after asking.
 *   'no'  — remember the refusal for this stamp; the foreign state is left untouched.
 *   'yes' — make the state this install's: keep the original manifest and stamp byte for
 *           byte in superseded/adopted-<time>/, re-stamp, re-sign the manifest (an
 *           unparseable one is set aside, not adopted), then register the folder.
 *           project_id and agent_name carry over, plus the typed descriptive data in
 *           ADOPTED_DATA_FIELDS (a wrong-typed field is named in not_imported); the install
 *           is recorded so the same restore's other harness can be adopted next. Adoption never
 *           switches capture on: an explicit metrics_enabled:true is dropped, an
 *           opt-out (the adopted one or this machine's own) is kept, and the metrics
 *           notice shows again on this machine.
 * Returns { status: 'adopted' | 'declined' | 'not-a-candidate', ... }.
 */
export function adoptForeignState({ root, harness, coreDir = defaultCoreDir(), decision }) {
  if (decision !== 'yes' && decision !== 'no') throw new Error(`adoptForeignState: decision must be 'yes' or 'no', got ${JSON.stringify(decision)}`);
  // A yes is held, before anything is read or moved, while a migration is unfinished.
  const fence = decision === 'yes' && !migrationDepth && projectMigrationFence({ root: canonical(root), harness: assertHarnessName(harness) });
  if (fence) return { status: 'held', reason: fence };
  const cand = adoptionCandidate({ root, harness, coreDir, forDecline: decision === 'no' });
  if (!cand) return { status: 'not-a-candidate' };
  const real = cand.root;

  if (decision === 'no' && cand.resume) {
    // declining an interrupted adoption ends it: the plan goes, the archive and state stay as they are
    rmSync(pendingAdoptFile({ root: real, harness, coreDir }), { force: true });
    return { status: 'declined', oldPath: cand.oldPath, resumed: true };
  }
  if (decision === 'no') {
    const file = declinedAdoptFile({ root: real, coreDir });
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, cand.stampHmac + '\n');
    return { status: 'declined', oldPath: cand.oldPath };
  }

  const localManifest = readManifest({ root: real, harness, coreDir });
  const localOptOut = localManifest?.metrics_enabled === false;
  const localTurnOptOut = localManifest?.turn_capture === false;
  const harnessDir = join(real, STATE_DIRNAME, harness);
  const manifestFile = join(harnessDir, MANIFEST);
  const supersededDir = join(harnessDir, 'superseded');
  const pendingFile = pendingAdoptFile({ root: real, harness, coreDir });

  // A plan recorded before anything is committed makes the adoption resumable: if a later write
  // fails (the stamp is already local, the manifest or registration isn't), a retry finishes from
  // the archived original instead of finding nothing to adopt.
  let plan = cand.resume || null;
  let manifest = null;
  // A read error is not "no manifest": it holds the adoption so the same call can retry. Only a
  // file that reads fine but isn't a JSON object counts as unparseable.
  const readJsonFile = (f) => {
    try { if (!lstatSync(f).isFile()) return { value: null }; } catch { return { value: null }; }   // never through a link
    let text;
    try { text = readFileSync(f, 'utf8'); } catch (e) { return { error: e.code || 'read-failed' }; }
    try { const m = JSON.parse(text); return { value: m && typeof m === 'object' && !Array.isArray(m) ? m : null, parsed: true }; } catch { return { value: null, parsed: false }; }
  };

  if (!plan) {
    let manifestIsFile = false;
    try { manifestIsFile = lstatSync(manifestFile).isFile(); } catch { /* absent */ }
    // Only a regular file is read: a planted symlink must not pull another file's contents into
    // the signed manifest. A non-file manifest is left untouched and named in not_archived.
    if (manifestIsFile) {
      const got = readJsonFile(manifestFile);
      if (got.error) return { status: 'held', reason: `manifest-unreadable:${got.error}`, oldPath: cand.oldPath };
      manifest = got.value;
      if (!manifest) setAsideUnparseable(manifestFile);
    }
    // The bootstrap record is completion evidence, and another install's record proves nothing
    // about this one: it is never carried or re-signed. Left unsigned where it is, it reads as
    // absent, so the first session here runs startup in full.

    const wasRegistered = readRegisteredRoots({ coreDir: canonical(coreDir) }).has(real);
    const siblingStamps = [];
    for (const other of (() => { try { return readdirSync(join(real, STATE_DIRNAME)); } catch { return []; } })()) {
      if (other === harness || !HARNESS_RE.test(other)) continue;
      const f = join(real, STATE_DIRNAME, other, 'stamp');
      try { if (lstatSync(join(real, STATE_DIRNAME, other)).isDirectory() && lstatSync(f).isFile()) siblingStamps.push(createHash('sha256').update(readFileSync(f)).digest('hex')); } catch { /* absent */ }
    }

    // Keep the originals byte for byte, inert, before anything is re-signed. The archive folder is
    // created fresh and exclusively (a non-recursive mkdir fails on anything already there,
    // including a link), under a superseded/ that must be a real directory, and only regular
    // files are copied, so a planted link can neither pull bytes in nor redirect the write.
    try { mkdirSync(supersededDir); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    try { if (!lstatSync(supersededDir).isDirectory()) return { status: 'held', reason: 'superseded-not-a-directory', oldPath: cand.oldPath }; }
    catch { return { status: 'held', reason: 'superseded-unreadable', oldPath: cand.oldPath }; }
    const archive = join(supersededDir, `adopted-${isoStamp()}-${randomBytes(4).toString('hex')}`);
    try { mkdirSync(archive); } catch (e) { if (e.code === 'EEXIST') return { status: 'held', reason: 'archive-name-taken', oldPath: cand.oldPath }; throw e; }
    if (!lstatSync(archive).isDirectory()) return { status: 'held', reason: 'archive-not-a-directory', oldPath: cand.oldPath };
    const notArchived = [];
    for (const name of [MANIFEST, 'stamp']) {
      const f = join(harnessDir, name);
      let st = null;
      try { st = lstatSync(f); } catch { continue; }
      if (!st.isFile()) { notArchived.push(name); continue; }
      writeFileSync(join(archive, name), readFileSync(f), { flag: 'wx' });
    }

    // The sibling stamps are remembered before the commit (harmless while the root is
    // unregistered), so no later failure can strand the restore's other harness.
    if (!wasRegistered) {
      const known = adoptedInstalls({ root: real, coreDir });
      const fresh = siblingStamps.filter((h) => !known.has(h));
      if (fresh.length) {
        const file = adoptedInstallsFile({ root: real, coreDir });
        mkdirSync(dirname(file), { recursive: true });
        appendFileSync(file, fresh.map((h) => h + '\n').join(''));
      }
    }
    plan = { archive, notArchived, oldPath: cand.oldPath, manifestArchived: !notArchived.includes(MANIFEST) && existsSync(join(archive, MANIFEST)) };
    mkdirSync(dirname(pendingFile), { recursive: true });
    const tmp = `${pendingFile}.tmp-${process.pid}-${randomBytes(2).toString('hex')}`;
    writeFileSync(tmp, JSON.stringify(plan) + '\n');
    renameSync(tmp, pendingFile);
  } else if (plan.manifestArchived) {
    // resume: the original, from the archive. It was archived, so it is required: anything short of
    // a readable JSON object holds the adoption with the plan kept, never an empty completion.
    const got = readJsonFile(join(plan.archive, MANIFEST));
    if (!got.value) return { status: 'held', reason: `archived-original-unusable:${got.error || 'not-a-json-object'}`, oldPath: plan.oldPath, resumed: true };
    manifest = got.value;
  }

  const notImported = [];
  writeStamp({ root: real, harness, coreDir });
  if (manifest) {
    // Allowlist, not spread: the stated carry-over contract is project identity/name
    // and explicit opt-outs only. A hostile manifest can plant arbitrary extra keys
    // (project-state.mjs's own trust model never verifies a foreign install), so any
    // key outside this list must not survive into the newly-signed local manifest.
    const next = { harness };
    if (typeof manifest.project_id === 'string' && manifest.project_id) next.project_id = manifest.project_id;
    if (typeof manifest.agent_name === 'string' && manifest.agent_name) next.agent_name = manifest.agent_name;
    if (manifest.metrics_enabled === false || localOptOut) next.metrics_enabled = false;
    if (manifest.turn_capture === false || localTurnOptOut) next.turn_capture = false;
    for (const [field, ok] of Object.entries(ADOPTED_DATA_FIELDS)) {
      if (!(field in manifest)) continue;
      if (ok(manifest[field])) next[field] = manifest[field]; else notImported.push(field);
    }
    withFileLock(`${manifestFile}.lock`, () => {
      writeSignedFile({ dir: harnessDir, name: MANIFEST, body: JSON.stringify(next, null, 2) + '\n', coreDir, root: real });
    });
  } else if (localOptOut || localTurnOptOut) {
    withFileLock(`${manifestFile}.lock`, () => {
      writeSignedFile({ dir: harnessDir, name: MANIFEST, body: JSON.stringify({ ...(localOptOut ? { metrics_enabled: false } : {}), ...(localTurnOptOut ? { turn_capture: false } : {}), harness }, null, 2) + '\n', coreDir, root: real });
    });
  }
  const registered = registerProject(coreDir, real, { home: dirname(canonical(coreDir)), confirmNew: true });
  rmSync(pendingFile, { force: true });                         // the adoption is complete
  return {
    status: 'adopted', oldPath: plan.oldPath, registration: registered, resumed: Boolean(cand.resume),
    project_id: manifest?.project_id ?? null, agent_name: manifest?.agent_name ?? null,
    archived: plan.archive, not_archived: plan.notArchived, not_imported: notImported,
  };
}
