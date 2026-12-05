/**
 * event-log.mjs — the shared structured event logger.
 *
 * Appends JSONL events to `<project>/_sessions/<date>/<filename>`. Used by
 * hot-section, demote-moves, demote-state-narrative, compact-project,
 * record-retrieval-event and self-test-round. It is separate from the metrics
 * gate: logEvent never checks metricsEnabled. log-event.mjs re-exports
 * everything here so existing imports keep working.
 *
 * Failure mode discipline: never throws, never blocks the host. Each call
 * returns {legacy, reason?} so a producer can tell a delivered event from a
 * skipped one.
 */
import { existsSync, lstatSync, openSync, writeFileSync, closeSync, constants as fsConstants } from 'node:fs';
import { join } from 'node:path';
import { ensureStoreIgnores, folderChain, makeRealDir, SESSIONS_IGNORE } from './store-ignores.mjs';

export function todayUTC() {
  return new Date().toISOString().slice(0, 10);
}

export function eventLogPath(projectDir, filename, { today } = {}) {
  const date = today || todayUTC();
  return join(projectDir, '_sessions', date, filename);
}

/**
 * Resolve the session id for trace bucketing.
 *
 * Resolution chain, in order:
 *   1. explicit option
 *   2. CLAUDE_CODE_SESSION_ID (Claude Code's native env var)
 *   3. CODEX_THREAD_ID (Codex Desktop on Windows; a `019e6287-...`-shaped id)
 *   4. sentinel `no-session-context`
 *
 * Codex's THREAD_ID is per-thread/per-conversation, good enough for trace
 * grouping and cross-event correlation. Not semantically identical to Claude
 * Code's session.id — name it as `codex-thread-id-fallback` in tests so the
 * provenance stays visible.
 */
export function resolveSessionId({ explicit } = {}) {
  if (explicit) return explicit;
  if (process.env.CLAUDE_CODE_SESSION_ID) return process.env.CLAUDE_CODE_SESSION_ID;
  if (process.env.CODEX_THREAD_ID) return process.env.CODEX_THREAD_ID;
  return 'no-session-context';
}

// Bound and sanitize what lands in metrics payloads. Project content
// (unit ids, file paths, free text) reaches logEvent calls; without a cap, an
// adversarial or just-huge value is serialized verbatim into the trace JSONL.
export const MAX_ATTRIBUTE_STRING = 1000;
const MAX_ATTRIBUTE_DEPTH = 4;
const MAX_ATTRIBUTE_ENTRIES = 100;
// C0 controls except \n (0x0A) and \t (0x09), plus DEL. JSON escaping makes them
// inert on disk, but downstream renderers of the trace are not guaranteed to.
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export function sanitizeAttributeValue(value, { maxLen = MAX_ATTRIBUTE_STRING, maxDepth = MAX_ATTRIBUTE_DEPTH } = {}) {
  if (typeof value === 'string') {
    const stripped = value.replace(CONTROL_CHARS_RE, '');
    return stripped.length > maxLen
      ? `${stripped.slice(0, maxLen)}…[truncated ${stripped.length - maxLen} chars]`
      : stripped;
  }
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (maxDepth <= 0) return '[depth-capped]';
  if (Array.isArray(value)) {
    return value.slice(0, MAX_ATTRIBUTE_ENTRIES).map((v) => sanitizeAttributeValue(v, { maxLen, maxDepth: maxDepth - 1 }));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, MAX_ATTRIBUTE_ENTRIES)) {
      out[sanitizeAttributeValue(k, { maxLen: 200, maxDepth: 1 })] = sanitizeAttributeValue(v, { maxLen, maxDepth: maxDepth - 1 });
    }
    return out;
  }
  return sanitizeAttributeValue(String(value), { maxLen, maxDepth });
}

// Returns a write outcome — {legacy, reason?} — so producers can tell a
// delivered event from a silently-swallowed one. Still best-effort: never
// throws, never blocks the host.
// Appends only to a single-named regular file, or creates it; never through a link. O_NOFOLLOW where the
// platform has it, and the lstat check everywhere.
export function appendLeaf(file, text, mode = 0o644) {
  let st = null;
  try { st = lstatSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (st && (!st.isFile() || st.nlink !== 1)) throw Object.assign(new Error('log file is a link or not a regular file'), { code: 'LOG_UNSAFE' });
  const fd = openSync(file, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW || 0), mode);
  // writeFileSync on a descriptor keeps writing until every byte is down, or throws.
  try { writeFileSync(fd, text); } finally { closeSync(fd); }
}

export function logEvent(projectDir, filename, event, { today, now } = {}) {
  const outcome = { legacy: false };
  if (!existsSync(projectDir)) { outcome.reason = 'project-dir-missing'; return outcome; }
  const date = today || todayUTC();
  const sessionDir = join(projectDir, '_sessions', date);
  // Machine telemetry stays out of git from its first line; the rest of `_sessions/` stays visible.
  // A linked folder on the way, or an ignore file that couldn't be made, means nothing is appended.
  const chain = folderChain(projectDir, '_sessions');
  if (chain !== 'real' && chain !== 'absent') { outcome.reason = 'sessions-folder-unsafe'; return outcome; }
  try { if (chain === 'absent') makeRealDir(projectDir, '_sessions'); }
  catch { outcome.reason = 'session-dir-create-failed'; return outcome; }
  if (ensureStoreIgnores(projectDir, { families: [SESSIONS_IGNORE], verify: false }).length) { outcome.reason = 'ignore-policy-not-established'; return outcome; }
  const dated = folderChain(projectDir, `_sessions/${date}`);
  if (dated !== 'real' && dated !== 'absent') { outcome.reason = 'sessions-folder-unsafe'; return outcome; }
  try { if (dated === 'absent') makeRealDir(projectDir, `_sessions/${date}`); }
  catch { outcome.reason = 'session-dir-create-failed'; return outcome; }
  const ts = now || new Date().toISOString();
  const record = { ts, ...event };

  try {
    appendLeaf(join(sessionDir, filename), JSON.stringify(record) + '\n');
    outcome.legacy = true;
  } catch {
    outcome.reason = 'legacy-append-failed'; // best-effort by design — reported, not thrown
  }
  return outcome;
}
