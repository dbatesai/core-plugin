/**
 * generate-summary-index.mjs — build <store>/_memories/_lib/unit-summaries.json,
 * one compact { id, path, type, tier, summary, topics, status, updated } record per
 * ACTIVE unit, walked RECURSIVELY (index every eligible note; nested
 * trees like observations/<YYYY-MM>/ are part of the retrieval population).
 *
 * Each record carries `path` (relative to _memories/, forward slashes) — consumers
 * (bm25.mjs bodies, retrieve-context.mjs edge expansion) MUST resolve files through
 * it and never reconstruct `_memories/<id>.md`, which is wrong for nested units.
 * `tier` labels authority ('observation' for raw capture, 'canonical' otherwise) so
 * retrieval results never flatten raw observations into graduated truth unlabeled
 *. Tier is a label on every result; ranking policy between
 * tiers is a ceremony question, decided on measurement, not hardcoded here.
 *
 * The shared compact index behind per-turn retrieval (retrieve-context.mjs) and the
 * Tier-3 reasoning shortlist (select-relevant-units.mjs). One responsibility:
 * render the index. No scoring, no retrieval — those read this file. loadFreshIndex()
 * below is the ONE validating loader every consumer uses (freshness on every call —
 * a stale index resurrecting a retired unit is an anti-resurrection breach).
 *
 * Parser choice: frontmatter-flat.mjs silently DROPS multi-line `topics:` lists
 * (it skips every indented line), and topics is load-bearing for the downstream
 * retrieval scorers — so this uses priority.mjs's canonical parseFrontmatter via
 * loadUnit, which parses lists.
 *
 * The script ships with the plugin. The plugin ships .mjs only.
 *
 * CLI:
 *   node generate-summary-index.mjs <storePath>
 *   node generate-summary-index.mjs --store <storePath>
 */

import { readdirSync, statSync, lstatSync, realpathSync,  readFileSync, existsSync, writeSync } from 'node:fs';
import { resolve, join, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { isInvalidated, parseFrontmatter, extractEdges } from './priority.mjs';
import { atomicWriteFileSync } from './fs-atomic.mjs';
import { loadValidEnrichments } from './enrichment-sidecar.mjs';
import { truncate as sharedTruncate } from './text-truncate.mjs';
import { EDGES_BEGIN, EDGES_END } from './unit-vocab.mjs';
import { isCliEntry } from './cli-entry.mjs';
import { ensureLibDir } from './store-ignores.mjs';

export const SUMMARY_MAX = 240;

// A candidate unit file is any *.md not starting with `_` or `INDEX` (mirrors the
// generation filter below). Shared so the signature covers exactly the file set the
// index is built from.
function isCandidateName(name) {
  return name.endsWith('.md') && !name.startsWith('_') && !name.startsWith('INDEX');
}

// Directories the recursive walk descends into: anything not starting with `_`
// (skips _lib, _validation) — same convention as the file filter. `archive/`
// is excluded by name: a top-level retired unit
// is suppressed from active results by status, but an archived unit is a
// separate, physical relocation out of the active tree — without the name
// exclusion the walk would descend into archive/, and the source signature
// plus any consumer reading the raw walk (not just the status-filtered index)
// could see archived content. Path exclusion is the actual boundary
// for archived units; status filtering is what does the job for retired ones.
function isCandidateDir(name) {
  return !name.startsWith('_') && name !== 'archive';
}

/**
 * The store and its derived-cache folder must be real directories inside the project. A project can
 * arrive with `_memories`, `_memories/_lib`, or any file or folder beneath them as a link to somewhere else,
 * which would bring outside content into retrieval and send cache writes out of the project. Links
 * are judged with lstat, before anything follows them. Only a path that is plainly absent (ENOENT)
 * passes unchecked. When a check fails while the content could still be reached (the path can't be
 * resolved, or `_lib` can be entered but not listed) the boundary is unproven, and that is a refusal
 * too, never a pass.
 * @returns {null | { code: 'STORE_OUTSIDE_ROOT' | 'STORE_BOUNDARY_UNVERIFIED', path: string, reason?: string }}
 */
export function storeBoundaryProblem(storePath, { listing = false } = {}) {
  const root = resolve(storePath);
  const mem = join(root, '_memories');
  const bad = (path) => ({ code: 'STORE_OUTSIDE_ROOT', path });
  const unproven = (path, e) => ({ code: 'STORE_BOUNDARY_UNVERIFIED', path, reason: String(e?.code || e?.message || e) });
  let st;
  try { st = lstatSync(mem); } catch (e) { return e?.code === 'ENOENT' ? null : unproven(mem, e); }
  if (st.isSymbolicLink()) return bad(mem);
  if (!st.isDirectory()) return null;   // a plain file is no store; the capture reports it
  try { if (!realpathSync.native(mem).startsWith(realpathSync.native(root) + sep)) return bad(mem); } catch (e) { return unproven(mem, e); }
  const lib = join(mem, '_lib');
  // `_memories` is proven real and inside. If it can't be searched, nothing beneath it can be reached
  // either, so nothing can cross the boundary: the capture reports that store as incomplete.
  try { st = lstatSync(lib); } catch (e) {
    if (e?.code === 'EACCES') return null;
    if (e?.code !== 'ENOENT') return unproven(lib, e);
    st = null;   // no cache folder yet; the units are still checked below
  }
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) return bad(lib);
    let entries;
    try { entries = readdirSync(lib, { withFileTypes: true }); } catch (e) { return unproven(lib, e); }
    // Every cache file is CORE's own: an ordinary file with one name, or a folder. A link, a second
    // name elsewhere, or a pipe/device is refused before any reader opens it. Lock files are checked
    // by the lock itself, whose acquisition briefly gives a lock file a second name in this folder.
    // A writer that replaces a cache file by rename while it is looked up leaves the lookup holding
    // the replaced copy, which has no name left (nlink 0); the name is looked up again and what it
    // holds now is judged.
    for (const e of entries) {
      const path = join(lib, e.name);
      if (e.isSymbolicLink()) return bad(path);
      if (e.isDirectory() || e.name.includes('.lock')) continue;
      let leaf;
      try {
        leaf = lstatSync(path);
        for (let i = 0; leaf.nlink === 0 && i < 10; i++) leaf = lstatSync(path);
      } catch (err) { if (err?.code === 'ENOENT') continue; return unproven(path, err); }
      if (!leaf.isFile() || leaf.nlink !== 1) return bad(path);
    }
  }
  // Not every reader skips links, so nothing anywhere under `_memories` may be one: a unit file or a
  // subfolder linked elsewhere is refused like a linked store.
  return linkInStore(mem, bad, unproven, listing);
}

/** The first link anywhere under the store, judged from directory entries and never followed. A
 *  folder that is gone (a racing move) is passed over. A folder that can't be listed is passed over
 *  only when it can't be entered either (nothing under it can be reached), or when the caller only
 *  lists (`listing`: it skips the folder and reports the search incomplete). One that can be entered
 *  but not listed is unproven: a reader opening a known path walks through it to a link this walk
 *  never saw. Any other listing failure is unproven. */
function linkInStore(dir, bad, unproven, listing) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); }
  catch (e) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return null;
    if (e?.code !== 'EACCES' && e?.code !== 'EPERM') return unproven(dir, e);
    if (listing) return null;
    // Can it be entered? Looking up a name that isn't there answers ENOENT only when it can.
    try { lstatSync(join(dir, '.core-boundary-probe')); return unproven(dir, e); }
    catch (p) { return p?.code === 'EACCES' || p?.code === 'EPERM' ? null : unproven(dir, e); }
  }
  for (const e of entries) {
    const path = join(dir, e.name);
    if (e.isSymbolicLink()) return bad(path);
    if (e.isDirectory()) { const inner = linkInStore(path, bad, unproven, listing); if (inner) return inner; }
  }
  return null;
}

/** The first link found anywhere under `dir` (never followed), or null. An unlistable folder throws. */
export function firstLinkUnder(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isSymbolicLink()) return p;
    if (e.isDirectory()) { const inner = firstLinkUnder(p); if (inner) return inner; }
  }
  return null;
}

/** `PROJECT.md` and `PROJECT-ARCHIVE.md` as links: a writer would read the linked file's text and
 *  then rename a regular file over the link, bringing outside text into the project. Judged with
 *  lstat; an absent file passes. A second name (a hard link) is accepted, as for unit files. */
export function synthesisLinkProblem(projectRoot) {
  for (const name of ['PROJECT.md', 'PROJECT-ARCHIVE.md']) {
    const path = join(resolve(projectRoot), name);
    let st;
    try { st = lstatSync(path); } catch (e) {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') continue;
      return { code: 'STORE_BOUNDARY_UNVERIFIED', path, reason: String(e?.code || e?.message || e) };
    }
    if (st.isSymbolicLink()) return { code: 'STORE_OUTSIDE_ROOT', path };
  }
  return null;
}

/** Throws when the store or its cache folder leaves the project, or when that can't be established.
 *  With `synthesis`, a linked PROJECT.md or PROJECT-ARCHIVE.md is refused too (the writers of those
 *  files pass it). */
export function assertStoreBoundary(storePath, { synthesis = false, listing = false } = {}) {
  const problem = storeBoundaryProblem(storePath, { listing }) || (synthesis ? synthesisLinkProblem(storePath) : null);
  if (!problem) return;
  const why = problem.code === 'STORE_OUTSIDE_ROOT' ? 'is a link or leaves the project folder' : `could not be checked (${problem.reason}), so it is not known to be inside the project folder`;
  throw Object.assign(new Error(`store refused: ${problem.path} ${why}`), problem);
}

/** The CLI form of a refusal: the `refused:` line on stderr and exit 3. Any other error is rethrown.
 *  The line is written synchronously, so a caller may exit straight after. */
export function refusalExit(e, write = (s) => writeSync(2, s)) {
  if (e?.code !== 'STORE_OUTSIDE_ROOT' && e?.code !== 'STORE_BOUNDARY_UNVERIFIED') throw e;
  write(`refused: ${e.message}\n`);
  return 3;
}

/**
 * Recursive candidate-file walk. Returns [{ rel, full, mtimeMs }] where `rel` is the
 * path relative to _memories/ with forward slashes on every platform (the index's
 * `path` field and the signature both use it, so the two stay in lockstep).
 * Deterministic order (sorted per directory level).
 */
function walkCandidateFiles(memoriesDir, onIoError = null) {
  const out = [];
  const walkDir = (dir, relPrefix) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); }
    catch (e) {
      // ENOENT = the directory vanished (atomic relocate), a normal race.
      // Anything else (EMFILE/EACCES/EIO) is an I/O failure the caller may
      // need to distinguish from "empty": a traversal that silently collapses
      // makes an unreadable store indistinguishable from an empty one.
      if (onIoError && e?.code !== 'ENOENT') onIoError(relPrefix || '.', e);
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.isDirectory()) {
        if (isCandidateDir(e.name)) walkDir(join(dir, e.name), relPrefix + e.name + '/');
        continue;
      }
      if (!e.isFile() || !isCandidateName(e.name)) continue;
      const full = join(dir, e.name);
      let st;
      try { st = statSync(full); }
      catch (err) {
        if (onIoError && err?.code !== 'ENOENT') onIoError(relPrefix + e.name, err);
        continue;
      }
      out.push({ rel: relPrefix + e.name, full, mtimeMs: st.mtimeMs });
    }
  };
  walkDir(memoriesDir, '');
  return out;
}

/**
 * computeSourceSignature — a CONTENT-DERIVED freshness fingerprint of the store's
 * source units. Sorted `relpath:sha1(content)` over candidate files, RECURSIVE.
 * Content hashes, not mtimes, because anti-resurrection is an invariant: a unit
 * rewritten as retired with its original timestamp restored (editor telemetry,
 * cloud-sync restoration, deliberate tampering) MUST still invalidate the cache —
 * an mtime fingerprint serves exactly that retired
 * unit. Cost: reads every candidate file (~430 files ≈ a few MB) per validation —
 * the same order of work the BM25 body pass already does per call; measured in
 * the harness latency line, ceiling per the evaluation contract.
 * @returns {string}
 */
export function computeSourceSignature(storePath) {
  assertStoreBoundary(storePath, { listing: true });   // finds units by listing; an unlistable folder is reported as an incomplete read
  const memoriesDir = join(resolve(storePath), '_memories');
  const parts = [];
  for (const f of walkCandidateFiles(memoriesDir)) {
    let content;
    try { content = readFileSync(f.full); } catch { continue; }
    parts.push(`${f.rel}:${createHash('sha1').update(content).digest('hex')}`);
  }
  return parts.sort().join('|');
}

/**
 * Structural validation of a cached index — EVERY record, not a sample. A cache
 * is trustworthy only if each unit has a non-empty string id and a safe relative
 * path (no absolute paths, no `..` traversal, forward slashes, `.md`), and ids
 * are unique. Anything else → regenerate. (Validating only units[0] would let
 * a partially path-less cache serve nested units from wrong paths.)
 */
export function validateIndexRecords(idx) {
  if (!idx || !Array.isArray(idx.units)) return false;
  const seen = new Set();
  for (const u of idx.units) {
    if (!u || typeof u.id !== 'string' || !u.id.trim()) return false;
    if (typeof u.path !== 'string' || !u.path.trim()) return false;
    if (u.path.startsWith('/') || u.path.includes('\\') || /^[a-zA-Z]:/.test(u.path)) return false;
    if (u.path.split('/').some(seg => seg === '..' || seg === '')) return false;
    if (!u.path.endsWith('.md')) return false;
    if (seen.has(u.id)) return false;
    seen.add(u.id);
  }
  return true;
}

/**
 * loadFreshIndex — THE validating index loader. Reads the cached index when its
 * source_sig matches the store's current recursive signature; regenerates otherwise.
 * Every consumer (retrieve-context, bm25, select-relevant-units, the harness) loads
 * through this, so no public entry point can serve a stale index — freshness is
 * enforced here, at the loader, not per-caller.
 */
export function loadFreshIndex(storePath) {
  assertStoreBoundary(storePath, { listing: true });   // finds units by listing; an unlistable folder is reported as an incomplete read
  const root = resolve(storePath);
  const indexPath = join(root, '_memories', '_lib', 'unit-summaries.json');
  // Validate from one honest capture: a signature-only walk drops I/O errors.
  const current = captureStore(root, { refreshCache: false }).index;
  if (current.incomplete) return current; // never trust or replace a complete cache with partial data
  if (existsSync(indexPath)) {
    try {
      const idx = JSON.parse(readFileSync(indexPath, 'utf8'));
      // source_sig is a pure content hash — it only changes
      // when file BYTES change, so a unit valid at generation time but past its
      // own t_invalid date now would keep serving from cache forever if nothing
      // else in the store happens to be edited. next_invalidation_at is the
      // earliest such date baked in at generation time; once `now` reaches it,
      // the cache is stale regardless of whether any byte has moved.
      const todayIso = new Date().toISOString().slice(0, 10);
      const timeStale = idx && idx.next_invalidation_at && todayIso >= idx.next_invalidation_at;
      if (idx && !idx.incomplete && !(idx.read_errors || []).length && !timeStale && idx.source_sig !== undefined &&
          idx.source_sig === current.source_sig &&
          // Every record validated — id/path shape, path containment, uniqueness.
          // A partially-broken cache is regenerated, never partially trusted.
          validateIndexRecords(idx)) {
        return idx;
      }
    } catch { /* fall through to regenerate */ }
  }
  // A cache folder git would track, or whose rules are unsafe, gets no cache; the answer still stands.
  try { ensureLibDir(root); } catch { return current; }
  atomicWriteFileSync(indexPath, JSON.stringify(current, null, 2) + '\n');
  return current;
}

/**
 * loadSnapshot — the request-scoped, content-addressed store snapshot.
 * ONE load per retrieval request feeds every reader and scorer; the snapshot_id is
 * sha256 of the index's content-derived source signature, so two requests that saw
 * the same bytes report the same id and any store mutation changes it. Traces and
 * evidence receipts carry this id — a retrieval number without it is not reproducible.
 */
export function loadSnapshot(storePath, { captureBodies = false, retainRaw = false, refreshCache = true } = {}) {
  // captureBodies → the ATOMIC capture: id, index, and bodies all derived from
  // one read per file (captureStore). A two-walk version (index walk first,
  // body walk second) is a TOCTOU: a concurrent write between the walks lets
  // snapshot_id identify OLD bytes while the evaluator measures NEW ones.
  // Never introduce a second walk here.
  // refreshCache:false → the capture never writes the derived index cache
  // (memory-view-watch.mjs's read-only contract over the store).
  if (captureBodies) return captureStore(storePath, { retainRaw, refreshCache });
  // Index-only consumers (no body reads downstream) keep the cache-validated path.
  const index = loadFreshIndex(storePath);
  return {
    index,
    snapshotId: createHash('sha256').update(index.source_sig || '').digest('hex'),
  };
}

/**
 * stripGeneratedEdgesBlock — removes decorate-graph.mjs's generated
 * [[wikilink]] block before a body ever reaches BM25. The block is
 * CORE-generated metadata (unit ids, edge types), not content the unit is
 * actually about, and letting it into the ranked body would skew relevance
 * toward whatever a unit happens to link to rather than what it says.
 *
 * ONE definition, used by both loadUnitBodies (the index-only path) and
 * captureStore's body derivation (the atomic-snapshot path decorate-graph.mjs
 * and the live retriever/harness actually read) — a second copy of this
 * transform at either body-derivation site would drift.
 */
export function stripGeneratedEdgesBlock(body) {
  const beginIdx = body.indexOf(EDGES_BEGIN);
  const endIdx = body.indexOf(EDGES_END);
  if (beginIdx === -1 || endIdx === -1 || endIdx < beginIdx) return body;
  return (body.slice(0, beginIdx) + body.slice(endIdx + EDGES_END.length)).trim();
}

/**
 * loadUnitBodies — ONE owner for the unit-body walk (bm25's loadActiveBodies
 * delegates here). Files resolve through the index's per-unit `path` — the only
 * correct location for nested units. Returns [{id, tier, text}] where text is
 * summary + topics + frontmatter-stripped body.
 */
export function loadUnitBodies(storePath, index) {
  const root = resolve(storePath);
  const out = [];
  for (const u of index.units) {
    const fpath = join(root, '_memories', ...(u.path ? u.path.split('/') : [`${u.id}.md`]));
    if (!existsSync(fpath)) continue;
    let raw;
    try { raw = readFileSync(fpath, 'utf8'); } catch { continue; }
    const body = stripGeneratedEdgesBlock(raw.replace(/\r\n?/g, '\n').replace(/^---\n[\s\S]*?\n---\n?/, '').trim());
    const topics = (u.topics || []).join(' ');
    out.push({ id: u.id, tier: u.tier || 'canonical', text: `${u.summary}\n${topics}\n${body}`.trim() });
  }
  return out;
}

// First `# ` heading stripped, else first non-blank non-heading line. Mirrors
// generate-unit-index.mjs extractSummary so the index reads the same shape.
export function deriveSummary(body) {
  for (const line of body.split('\n')) {
    const s = line.trim();
    if (s.startsWith('# ')) return s.slice(2).trim();
  }
  for (const line of body.split('\n')) {
    const s = line.trim();
    if (s && !s.startsWith('#') && !s.startsWith('---')) return s;
  }
  return '';
}

// Delegates to text-truncate.mjs, the single surrogate-safe truncation
// implementation (a naive `.slice(0, maxLen - 1)` counts UTF-16 code units
// and can orphan a surrogate pair, corrupting the summary). All index
// generators share that one copy so none can drift.
export function truncate(text, maxLen = SUMMARY_MAX) {
  return sharedTruncate(text, maxLen);
}

// Active = status missing or literally 'active'. Anything else (retired, archived,
// superseded, cold) is excluded from the retrieval surface.
function isActive(fm) {
  const s = fm.status === undefined || fm.status === null ? 'active' : String(fm.status).trim().toLowerCase();
  return s === 'active' || s === '';
}

function asTopicList(topics) {
  if (Array.isArray(topics)) return topics.map(String);
  if (topics === undefined || topics === null || topics === '') return [];
  return [String(topics)];
}

// Authority tier from the unit's declared type (fallback: filename prefix). Raw
// capture (observations) is a lower-authority recall channel than graduated units;
// the tier travels with every index record so no retrieval surface can flatten them.
function authorityTier(fm, rel) {
  const typ = String(fm.type || '').toLowerCase();
  if (typ === 'observation') return 'observation';
  if (!typ && /(^|\/)obs-/.test(rel)) return 'observation';
  return 'canonical';
}

/**
 * captureStore — THE atomic store capture. Each candidate file is
 * read from disk EXACTLY ONCE; the source signature (→ snapshotId), the index
 * records, and the BM25 body texts are all derived from those same buffers.
 *
 * Why single-read is the invariant: computing the signature in one walk and
 * reading index/bodies in others means a concurrent write between walks makes
 * snapshot_id identify OLD bytes
 * while the evaluator measures NEW bytes. With one read per file, the id and the
 * measured bytes cannot diverge for any file; a mutation mid-capture yields a
 * mixed state whose id correctly identifies exactly those captured bytes.
 * (Cross-file capture is still not one atomic instant — but the id is always the
 * id OF THE BYTES USED, which is the reproducibility contract.)
 *
 * retainRaw keeps the raw buffers + per-file sha1s on the result so tests can
 * assert the id↔bytes coherence directly under a concurrent-writer barrier.
 *
 * refreshCache (default true) controls the best-effort unit-summaries.json
 * refresh below. memory-view-watch.mjs passes false: the watcher is a pure
 * change DETECTOR whose contract is that it never writes into the store —
 * not even the derived cache — so its reads must be side-effect free.
 */
export function captureStore(storePath, { retainRaw = false, refreshCache = true } = {}) {
  assertStoreBoundary(storePath, { listing: true });   // finds units by listing; an unlistable folder is reported as an incomplete read
  const memoriesDir = join(resolve(storePath), '_memories');
  const now = new Date();
  let nextInvalidationAt = null; // earliest still-future t_invalid among included candidates

  // ONE read per file. I/O failures (EMFILE/EACCES/EIO — anything but a
  // benign ENOENT rename race) are RECORDED, never swallowed: a capture whose
  // traversal collapsed must be distinguishable from a genuinely empty store,
  // or resource exhaustion fabricates an empty-store identity downstream.
  const readErrors = [];
  const noteReadError = (rel, e) => readErrors.push({ path: rel, code: String((e && e.code) || e) });
  const raws = [];
  for (const f of walkCandidateFiles(memoriesDir, noteReadError)) {
    try { raws.push({ rel: f.rel, buf: readFileSync(f.full) }); }
    catch (e) { if (e?.code !== 'ENOENT') noteReadError(f.rel, e); /* ENOENT: vanished mid-walk */ }
  }

  // Identity from these exact buffers (same shape computeSourceSignature produces).
  const fileSha1s = {};
  const sourceSha256ByPath = {};
  const sigParts = [];
  for (const { rel, buf } of raws) {
    const h = createHash('sha1').update(buf).digest('hex');
    fileSha1s[rel] = h;
    sourceSha256ByPath[rel] = createHash('sha256').update(buf).digest('hex');
    sigParts.push(`${rel}:${h}`);
  }
  const source_sig = sigParts.sort().join('|');

  // Index candidates from the same buffers — parseFrontmatter is the same
  // canonical parser loadUnit uses.
  const candidates = [];
  const textByPath = new Map(); // winner-body derivation reads from here, never disk
  const fmByPath = new Map();   // winner-edge derivation reads from here, never disk
  for (const { rel, buf } of raws) {
    const text = buf.toString('utf8');
    let fm, body;
    try { [fm, body] = parseFrontmatter(text); } catch { continue; }
    fm = fm || {};
    fmByPath.set(rel, fm);
    const id = fm.id !== undefined ? String(fm.id) : basenameNoMd(rel);
    if (!isActive(fm)) continue;
    // Exclude units whose validity dimension is invalid as of now — the status
    // check alone would admit a `status: active` unit with a past t_invalid,
    // leaking it into per-turn retrieval (the read path this index feeds).
    if (isInvalidated({ id, fm, body }, now)) continue;
    // The cache staleness check in loadFreshIndex
    // is byte-only (source_sig, a content hash) — it never re-fires just because
    // calendar time passed, so a unit included here as valid (t_invalid in the
    // future) silently keeps serving as valid past its own t_invalid date if no
    // file's bytes change in the meantime. Track the earliest such date so the
    // loader can force a regenerate once `now` reaches it, independent of content
    // hashing — anti-resurrection needs to be time-aware, not just byte-aware.
    if (fm.t_invalid && /^\d{4}-\d{2}-\d{2}/.test(String(fm.t_invalid))) {
      const iv = String(fm.t_invalid).slice(0, 10);
      if (!nextInvalidationAt || iv < nextInvalidationAt) nextInvalidationAt = iv;
    }
    textByPath.set(rel, text);
    candidates.push({
      id,
      path: rel,
      type: String(fm.type || ''),
      tier: authorityTier(fm, rel),
      summary: truncate(deriveSummary(body || '')),
      topics: asTopicList(fm.topics),
      status: fm.status === undefined ? 'active' : String(fm.status),
      updated: fm.updated ? String(fm.updated).slice(0, 10) : (fm.created ? String(fm.created).slice(0, 10) : ''),
    });
  }

  // Duplicate resolution: canonical outranks observation (an observation must never
  // shadow canonical truth); same-tier ties keep the lexicographically-first path.
  // Every conflict is recorded on the index itself — the store is DEGRADED until the
  // duplicate is fixed, and consumers (the hook, check surfaces) can say so loudly.
  const byId = new Map();
  const conflicts = [];
  for (const c of candidates) {
    const prev = byId.get(c.id);
    if (!prev) { byId.set(c.id, c); continue; }
    const rank = (u) => (u.tier === 'canonical' ? 0 : 1);
    const winner = rank(c) < rank(prev) || (rank(c) === rank(prev) && c.path < prev.path) ? c : prev;
    const loser = winner === c ? prev : c;
    byId.set(c.id, winner);
    conflicts.push({ id: c.id, kept: winner.path, excluded: loser.path });
    process.stderr.write(`DUPLICATE UNIT ID '${c.id}': kept ${winner.path} (${winner.tier}), excluded ${loser.path} (${loser.tier}) — the store is degraded until this is resolved\n`);
  }
  const units = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  const index = {
    count: units.length,
    generated: '',
    source_sig,
    next_invalidation_at: nextInvalidationAt, // forces a regenerate at this date even if bytes are unchanged
    degraded: conflicts.length > 0 || readErrors.length > 0,
    incomplete: readErrors.length > 0,
    read_errors: readErrors,
    duplicate_conflicts: conflicts,
    units,
  };

  // BM25 body texts AND typed edges for the WINNERS, from the SAME buffers
  // (body transform identical to loadUnitBodies: frontmatter stripped, summary +
  // topics prepended). Edges ride the capture: re-reading live unit files for
  // edge expansion after the id is minted would let a concurrent edge change
  // alter expanded/final results under an unchanged snapshot_id.
  const bodies = [];
  const edges = {};
  for (const u of units) {
    const text = textByPath.get(u.path);
    if (text === undefined) continue;
    const body = stripGeneratedEdgesBlock(text.replace(/\r\n?/g, '\n').replace(/^---\n[\s\S]*?\n---\n?/, '').trim());
    const topics = (u.topics || []).join(' ');
    bodies.push({ id: u.id, tier: u.tier || 'canonical', text: `${u.summary}\n${topics}\n${body}`.trim() });
    edges[u.id] = extractEdges({ fm: fmByPath.get(u.path) || {} });
  }

  // Enrichment is derived, separately weighted state. Only records whose
  // content hash matches the captured source bytes participate. Its digest is
  // part of the product snapshot identity so a retrieval result can never
  // change under an unchanged snapshot id.
  const enrichments = loadValidEnrichments(storePath, index, sourceSha256ByPath);
  const capture = {
    index,
    bodies,
    edges,
    enrichments,
    source_sha256_by_path: sourceSha256ByPath,
    snapshotId: createHash('sha256').update(`${source_sig}|enrichment:${enrichments.digest}`).digest('hex'),
    // Traversal honesty: consumers comparing snapshot identities (the
    // memory-view watcher) must treat a capture with readErrors as
    // INCOMPLETE, never as a changed store.
    readErrors,
  };
  if (retainRaw) {
    capture.raw = Object.fromEntries(raws.map(r => [r.rel, r.buf]));
    capture.file_sha1s = fileSha1s;
  }

  // Keep the on-disk cached index current for index-only consumers (the R1
  // anti-resurrection contract: unit-summaries.json regenerates when sources
  // change). Written only when absent or stale so an unchanged store never
  // rewrites (retrieval stays cheap), and written FROM the captured bytes —
  // a write after the single read adds no TOCTOU; the file describes exactly
  // this capture. Best-effort: a read-only store still returns a valid capture.
  // Skipped entirely for refreshCache:false callers (the memory-view watcher),
  // whose contract is zero writes into the store.
  if (refreshCache && !index.incomplete) {
    try {
      const libPath = join(memoriesDir, '_lib', 'unit-summaries.json');
      let cached = null;
      try { cached = JSON.parse(readFileSync(libPath, 'utf8')); } catch { /* absent/corrupt */ }
      if (!cached || cached.incomplete || (cached.read_errors || []).length || cached.source_sig !== source_sig) {
        ensureLibDir(resolve(storePath));
        atomicWriteFileSync(libPath, JSON.stringify(index, null, 2) + '\n');
      }
    } catch { /* cache refresh is a convenience; the capture itself is complete */ }
  }

  return capture;
}

function basenameNoMd(rel) {
  const name = rel.split('/').pop() || rel;
  return name.endsWith('.md') ? name.slice(0, -3) : name;
}

export function generateSummaryIndex(storePath) {
  assertStoreBoundary(storePath, { listing: true });   // finds units by listing; an unlistable folder is reported as an incomplete read
  // One capture — the written index's source_sig describes the exact bytes its
  // records were derived from (never signature-walk the store a second time;
  // that reopens the multi-walk gap captureStore exists to close).
  const out = captureStore(storePath, { refreshCache: false }).index;
  if (out.incomplete) return out;
  const libDir = join(resolve(storePath), '_memories', '_lib');
  ensureLibDir(resolve(storePath));
  atomicWriteFileSync(join(libDir, 'unit-summaries.json'), JSON.stringify(out, null, 2) + '\n');
  return out;
}

function main(argv) {
  const args = argv.filter(a => a !== '--store');
  const storePath = args[0] || '.';
  const res = generateSummaryIndex(storePath);
  if (res.incomplete) {
    console.error(`CORE search incomplete: ${res.read_errors.length} unreadable source(s); cache left unchanged.`);
    return 1;
  }
  console.log(`Wrote ${join(resolve(storePath), '_memories', '_lib', 'unit-summaries.json')} (${res.count} active units${res.degraded ? `; DEGRADED — ${res.duplicate_conflicts.length} duplicate-id conflict(s)` : ''})`);
  return res.degraded ? 1 : 0; // duplicate identity fails loudly, never silently
}

if (isCliEntry(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
