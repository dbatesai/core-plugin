/**
 * registered-root.mjs — which registered CORE project, if any, a path belongs to.
 *
 * The trust gate the hooks run before touching a project. It sits apart from the
 * session-close code so the hooks don't depend on close orchestration;
 * close-pass.mjs re-exports all three functions so existing imports keep working.
 */
import { dirname, join, resolve, sep } from 'node:path';
import { trustedHome } from './trusted-home.mjs';
import { readRegisteredRoots, resolveProjectRoot } from './project-state.mjs';

/**
 * Security gate: which registered CORE project, if any, does `store` belong to?
 * A generic `_memories/` dirname is NOT proof — an attacker-supplied repo can have one,
 * and neither is a `_core/` folder. The trust anchor is the ~/.core registry
 * (projects.json, plus the legacy index.json while older installs still register
 * there), which an attacker can't plant from inside a project dir. The store's
 * realpath resolves to its nearest registered ancestor, stopping at any `.git`
 * boundary, so a plain subfolder closes its project while a worktree or vendored
 * clone inside it closes nothing.
 */
// Resolve the registry directory. CORE_CLOSE_INDEX is an override naming a registry
// file, but Claude Code forwards a trusted project's .claude/settings.json env into
// hook subprocesses — so a hostile-but-trusted repo could aim the trust check at its
// own fake registry. Honor the override only when it resolves inside ~/.core;
// otherwise ignore it and use the real registry. Pure + exported for unit testing.
export function resolveIndexPath(env = process.env) {
  const home = trustedHome();
  if (!home) return null;                 // no trusted OS home → caller fails closed
  const coreDir = join(home, '.core');
  const dflt = join(coreDir, 'projects.json');
  const override = env && env.CORE_CLOSE_INDEX;
  if (!override) return dflt;
  const resolved = resolve(override);
  // Honor the override ONLY inside the trusted ~/.core — a store-local or attacker
  // path (the shape Claude Code forwards from a project settings.json) is ignored.
  if (resolved === coreDir || resolved.startsWith(coreDir + sep)) return override;
  return dflt;
}

// resolveIndexPath() (above) is the hardened resolver: it bases ~/.core on the trusted
// OS home (not the spoofable $HOME) and ignores any CORE_CLOSE_INDEX pointing outside it.
// It is the active default here. The explicit `indexPath` option is the TRUSTED
// in-process channel — a caller passing it does so from code, not from a project's
// forwarded env — which is how the tests exercise the positive path. The registry
// read is the directory holding that file.
export function resolveRegisteredRoot(store, { indexPath = resolveIndexPath() } = {}) {
  if (!indexPath) return null;                // no trusted registry → fail closed
  const home = trustedHome();
  if (!home) return null;
  const coreDir = dirname(indexPath);
  let registered;
  try { registered = readRegisteredRoots({ coreDir }); } catch { return null; }
  try {
    return resolveProjectRoot(store, { home, coreDir, registered }).root;
  } catch { return null; }
}

export function isRegisteredWorkspace(store, opts = {}) {
  return resolveRegisteredRoot(store, opts) !== null;
}
