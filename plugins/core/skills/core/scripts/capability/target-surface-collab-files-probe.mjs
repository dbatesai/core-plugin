/**
 * target-surface-collab-files-probe.mjs — target-surface capability.
 *
 * Proves that this install's configured collab-files repo (if any) is
 * reachable, is the expected git repo, has a known remote, and has a
 * parseable working-tree state. Called by capability-probe.mjs when the
 * descriptor declares delegate: 'capability/target-surface-collab-files-probe.mjs'.
 *
 * Five proofs, all required, checked in order:
 *   1. Files repo path exists at the configured location
 *   2. Git repo root matches configured path (not a sub-directory of something else).
 *      If it does not, the probe stops here: no status, remote or push command runs, the
 *      status and push proofs are recorded as not attempted, and the row is DEGRADED.
 *   3. Working tree state is parseable (git status --porcelain exits 0)
 *   4. Remote URL matches the DECLARED expected upstream. An undeclared destination is
 *      not verified, and this surface writes, so it degrades rather than corroborates.
 *   5. Write capability: git push --dry-run succeeds, OR explicitly marked unproven.
 *      The push runs only when proof 4 matched; with no declared remote, no origin, or
 *      an origin other than the declared one, the push is recorded as not attempted
 *      and the write stays unproven.
 *
 * Config source, in priority order:
 *   1. opts.filesRepo / opts.expectedRemote        (test override)
 *   2. CORE_COLLAB_FILES_REPO / CORE_COLLAB_FILES_EXPECTED_REMOTE   (per-installation env vars)
 *   3. descriptor's surfaces.collab_files_repo / surfaces.collab_files_expected_remote
 *
 * The descriptor ships with (3) unset (null): this capability applies only to an
 * install that uses a git-backed collab-files transport (see collab-plugin's
 * `github:<repo>` transport), which is not every install. Per-installation config goes
 * through (2); (3) is an opt-in descriptor override for an install that sets its own
 * default.
 *
 * Identity_status:
 *   PASS     — all five proofs pass
 *   DEGRADED — one or more proofs produce conflicting evidence (repo root mismatch,
 *              wrong or undeclared remote, push not attempted, push-dry-run failed)
 *   NOT-YET  — configured but the surface has not been created here yet; not ready
 *              rather than broken, and still not a PASS, so mutation gates stay closed
 *   UNKNOWN  — probe couldn't run (nothing configured, git not found, the repository
 *              root could not be read; no git command runs after that failed read)
 *
 * Ships with the plugin by design.
 * Node.js (.mjs) only, zero dependencies.
 */

import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { gitFilterOffArgs, gitSafeArgs } from '../store-ignores.mjs';

export const SCHEMA_VERSION = '1.0.0';
export const CAPABILITY_ID = 'target-surface-collab-files';

// Expand ~ to homedir. Only handles leading ~/ (not ~user/).
function expandTilde(p) {
  if (!p) return p;
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

// Run a git command under cwd; return { stdout, ok, error }. gitSafeArgs turns off the repository's
// file-system monitor command, hooks folder and untracked cache, and the status call also blanks its
// filter drivers. core.hooksPath stops hooks in a folder only, not hooks defined in config
// (hook.<name>.command); the push, the one call here that fires a hook event, passes --no-verify, and
// status runs with --no-optional-locks, so it never writes the index that would fire post-index-change.
// Any other setting in the repository's config still applies. Unlike the plugin's other
// git calls, these do not set GIT_CONFIG_NOSYSTEM: the environment is inherited as it is, so system
// config is read and the dry-run push uses the account's credentials and transport settings.
function gitRun(args, cwd) {
  try {
    const stdout = execFileSync('git', gitSafeArgs(args), {
      cwd,
      timeout: 5000,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    return { stdout, ok: true };
  } catch (e) {
    return { stdout: null, ok: false, error: e.message };
  }
}

/**
 * probe() — exported entry point. Called by capability-probe.mjs invokeProbe().
 *
 * @param {object} opts
 * @param {object} [opts.descriptor]  the loaded harness-capability-descriptor.json
 * @param {string} [opts.filesRepo]   override files repo path (for testing)
 * @param {string} [opts.expectedRemote] override expected remote URL (for testing)
 */

/** Canonical filesystem-path equality: resolves symlinks and Windows 8.3
 * short names via the native realpath, then compares with separators
 * normalized and the drive letter case-folded. */
function samePath(a, b) {
  const norm = (v) => String(v).replace(/\\/g, '/').replace(/^([A-Za-z]):/, (m, d) => d.toLowerCase() + ':').replace(/\/+$/, '');
  const canon = (v) => { try { return realpathSync.native(String(v)); } catch { return null; } };
  const ca = canon(a);
  const cb = canon(b);
  if (ca && cb) return norm(ca) === norm(cb);
  return norm(a) === norm(b);
}

/**
 * Compare a declared remote with the one git reports. URL-shaped remotes
 * (scheme:// or scp-like user@host:) compare exactly. Filesystem-path remotes
 * compare as canonical paths.
 */
function remoteMatchesExpected(actual, expected) {
  if (actual === expected) return true;
  const urlish = (v) => /^[a-z][a-z0-9+.-]*:\/\//i.test(v) || /^[^/\\]+@[^/\\]+:/.test(v);
  if (urlish(actual) || urlish(expected)) return false;
  return samePath(actual, expected);
}

export async function probe(opts = {}) {
  const observed_at = new Date().toISOString();
  const evidence = [];

  // Resolve config per the priority order documented above the probe() entry point:
  // test override > per-installation env var > descriptor surfaces (opt-in only).
  const surfaces = opts.descriptor?.surfaces || {};
  const configuredRepo = opts.filesRepo
    || expandTilde(process.env.CORE_COLLAB_FILES_REPO)
    || expandTilde(surfaces.collab_files_repo)
    || null;
  const expectedRemote = opts.expectedRemote
    || process.env.CORE_COLLAB_FILES_EXPECTED_REMOTE
    || surfaces.collab_files_expected_remote
    || null;

  // --- Proof 1: files repo path exists ---
  // Not every install uses a git-backed collab-files transport, so "unconfigured" is
  // the expected default state, not a broken one. UNKNOWN is still the right
  // identity_status for a mutation-kind capability nobody's set up — it correctly
  // fails closed against any pre-action gate that requires this capability PASS —
  // but the evidence should read as "not applicable to this install" rather than
  // "something is wrong."
  if (!configuredRepo) {
    evidence.push({
      source: 'config-check',
      value: 'not configured for this install — set CORE_COLLAB_FILES_REPO (and optionally CORE_COLLAB_FILES_EXPECTED_REMOTE) to enable, or configure surfaces.collab_files_repo in the descriptor',
      agrees_with_others: false,
      weight: 'conflicting',
    });
    return buildRow({ identity_status: 'UNKNOWN', observed_at, evidence, configuredRepo });
  }

  let repoPath;
  try { repoPath = realpathSync(configuredRepo); } catch { repoPath = configuredRepo; }

  // A configured surface that isn't there yet has not failed — it has not been set up.
  // Reporting that as DEGRADED tells the user something is wrong with a repo they simply
  // have not cloned, and buries a real degradation in the same bucket. NOT-YET is the
  // readiness state; it is not a PASS, so a mutation gate still stays closed.
  if (!existsSync(repoPath)) {
    evidence.push({
      source: 'repo-exists',
      value: { configured: configuredRepo, resolved: repoPath, exists: false, note: 'configured but not present — clone or create it to enable this surface' },
      agrees_with_others: false,
      weight: 'conflicting',
    });
    return buildRow({ identity_status: 'NOT-YET', reason_code: 'target-surface-not-scaffolded', observed_at, evidence, configuredRepo });
  }
  evidence.push({
    source: 'repo-exists',
    value: { resolved: repoPath, exists: true },
    agrees_with_others: true,
    weight: 'primary',
  });

  // --- Proof 2: git repo root matches configured path ---
  const rootResult = gitRun(['rev-parse', '--show-toplevel'], repoPath);
  if (!rootResult.ok) {
    evidence.push({
      source: 'git-repo-root',
      value: { error: rootResult.error, note: 'status, remote and push not attempted: the repository root could not be read' },
      agrees_with_others: false,
      weight: 'conflicting',
    });
    return buildRow({ identity_status: 'UNKNOWN', observed_at, evidence, configuredRepo });
  }
  let actualRoot;
  try { actualRoot = realpathSync(rootResult.stdout); } catch { actualRoot = rootResult.stdout; }
  const rootMatches = samePath(actualRoot, repoPath);
  evidence.push({
    source: 'git-repo-root',
    value: { actual: actualRoot, configured: repoPath, matches: rootMatches },
    agrees_with_others: rootMatches,
    weight: rootMatches ? 'primary' : 'conflicting',
  });
  // A configured path inside some other repository would have status read, and the push act on,
  // that repository. Stop before any further git command runs.
  if (!rootMatches) {
    const note = 'not attempted: the repository root does not match the configured path';
    evidence.push({
      source: 'git-status',
      value: { attempted: false, note },
      agrees_with_others: false,
      weight: 'conflicting',
    });
    evidence.push({
      source: 'git-push-dry-run',
      value: { ok: false, attempted: false, unproven_code: 'target_surface_write_unproven', note },
      agrees_with_others: false,
      weight: 'conflicting',
    });
    return buildRow({ identity_status: 'DEGRADED', observed_at, evidence, configuredRepo });
  }

  // --- Proof 3: working tree state parseable ---
  // --no-optional-locks keeps git from taking the index lock and writing a refreshed index back to disk.
  // Git still refreshes the index in memory, hashing each file whose stat data changed, and that hash
  // runs any filter driver the attributes name: no optional locks does not mean no programs run. The
  // gitFilterOffArgs settings blank those drivers, and --ignore-submodules=dirty keeps git from starting
  // a status inside each submodule, whose own config those settings do not cover.
  let statusResult;
  try {
    statusResult = gitRun([...gitFilterOffArgs(repoPath), '--no-optional-locks', 'status', '--porcelain', '--ignore-submodules=dirty'], repoPath);
  } catch (e) {
    statusResult = { stdout: null, ok: false, error: e.message };
  }
  if (!statusResult.ok) {
    evidence.push({
      source: 'git-status',
      value: { error: statusResult.error },
      agrees_with_others: false,
      weight: 'conflicting',
    });
  } else {
    const lines = statusResult.stdout.split('\n').filter(l => l.trim());
    evidence.push({
      source: 'git-status',
      value: { parseable: true, uncommitted_count: lines.length },
      agrees_with_others: true,
      weight: 'corroborating',
    });
  }

  // --- Proof 4: remote URL matches expected ---
  // The remote is the destination a write lands on, so the push in proof 5 runs only when origin
  // is the declared destination. pushSkipped holds why it does not run otherwise.
  let pushSkipped = null;
  const remoteResult = gitRun(['remote', 'get-url', 'origin'], repoPath);
  if (!remoteResult.ok) {
    pushSkipped = 'not attempted: origin could not be read, so there is no destination to check';
    evidence.push({
      source: 'git-remote',
      value: { error: remoteResult.error },
      agrees_with_others: false,
      weight: 'conflicting',
    });
  } else {
    const actualRemote = remoteResult.stdout;
    if (expectedRemote) {
      const remoteMatches = remoteMatchesExpected(actualRemote, expectedRemote);
      if (!remoteMatches) pushSkipped = 'not attempted: origin does not match the declared destination';
      evidence.push({
        source: 'git-remote',
        value: { actual: actualRemote, expected: expectedRemote, matches: remoteMatches },
        agrees_with_others: remoteMatches,
        weight: remoteMatches ? 'corroborating' : 'conflicting',
      });
    } else {
      // An undeclared destination is unverified, and on a mutation surface unverified is
      // conflicting, so the surface degrades.
      pushSkipped = 'not attempted: no destination is declared';
      evidence.push({
        source: 'git-remote',
        value: { actual: actualRemote, expected: null, unverified_code: 'target_surface_destination_undeclared', note: 'expected_remote not configured — set CORE_COLLAB_FILES_EXPECTED_REMOTE so writes have a declared destination' },
        agrees_with_others: false,
        weight: 'conflicting',
      });
    }
  }

  // --- Proof 5: write/push capability ---
  // Runs git push --dry-run when proof 4 matched. A failed or skipped push is recorded as
  // unproven with a stable code, weighted conflicting: this is a mutation-kind surface, the
  // runner gates mutation on identity PASS, and an unproven write must not yield that PASS.
  // --no-verify skips the pre-push hook, both from the hooks folder and from hook.<name> settings in
  // config, which core.hooksPath does not reach; the probe checks push access only, so no hook needs to run.
  if (pushSkipped) {
    evidence.push({
      source: 'git-push-dry-run',
      value: { ok: false, attempted: false, unproven_code: 'target_surface_write_unproven', note: pushSkipped },
      agrees_with_others: false,
      weight: 'conflicting',
    });
    return buildRow({ identity_status: 'DEGRADED', observed_at, evidence, configuredRepo });
  }
  const pushResult = gitRun(['push', '--dry-run', '--no-verify', 'origin', 'HEAD'], repoPath);
  if (pushResult.ok) {
    evidence.push({
      source: 'git-push-dry-run',
      value: { ok: true },
      agrees_with_others: true,
      weight: 'corroborating',
    });
  } else {
    evidence.push({
      source: 'git-push-dry-run',
      value: {
        ok: false,
        unproven_code: 'target_surface_write_unproven',
        note: 'push dry-run failed; write capability unverified — mutation-kind surface degrades fail-closed',
        error: pushResult.error?.slice(0, 200),
      },
      agrees_with_others: false,
      weight: 'conflicting',
    });
  }

  // Identity classification
  const conflicting = evidence.filter(e => e.weight === 'conflicting');
  const identity_status = conflicting.length === 0 ? 'PASS' : 'DEGRADED';

  return buildRow({ identity_status, observed_at, evidence, configuredRepo });
}

function buildRow({ identity_status, observed_at, evidence, configuredRepo, reason_code = null }) {
  return {
    schema_version: SCHEMA_VERSION,
    ...(reason_code ? { reason_code } : {}),
    capability_id: CAPABILITY_ID,
    capability_name: 'Target surface — collab files transport',
    capability_kind: 'mutation',
    freshness: 'operation-volatile',
    refresh_policy: 'per-operation',
    observed_at,
    cwd: process.cwd(),
    target_surface: configuredRepo || null,
    identity_status,
    // mutation_permitted is set by capability-probe.mjs runner after the action gate
    mutation_permitted: null,
    mutation_block_reason: null,
    evidence,
  };
}
