// A repository's own .git/config can name programs for git to run: core.fsmonitor names a
// command git starts whenever it reads the index, hooks run on push, and a filter driver runs when
// status hashes a worktree file. CORE asks git about project folders it does not own, so every git
// spawn turns off the monitor and the hooks folder, the push skips its hooks (including hooks defined
// in config, which the hooks folder setting does not reach), and each status call blanks the filter drivers. Each fixture repository
// here names a program that leaves a marker file in the test's temp folder; the CORE function
// must answer as before and the marker must never appear.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync, existsSync, utimesSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackedProjectFiles } from '../../plugins/core/skills/core/scripts/project-state.mjs';
import { ensureLibDir, ensureStoreIgnores, trackedGenerated, METRICS_IGNORE, gitFilterOffArgs } from '../../plugins/core/skills/core/scripts/store-ignores.mjs';
import { pluginTreeDirty } from '../../plugins/core/skills/core/scripts/artifact-provenance.mjs';
import { applyMigration } from '../../plugins/core/skills/core/scripts/migrate-workspace-state.mjs';
import { resolveMemoryProjectRoot } from '../../plugins/core/skills/core/scripts/project-slug.mjs';
import { treeOid, manifestFromGit } from '../../plugins/core/skills/core/scripts/artifact-identity.mjs';
import { probe } from '../../plugins/core/skills/core/scripts/capability/target-surface-collab-files-probe.mjs';

const SKIP = process.platform === 'win32' ? 'the planted programs are POSIX shell scripts' : false;

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/**
 * A temp folder holding `repo/` (a git repository with `files` committed, its index carrying the
 * file-system monitor extension) whose config names a monitor program that writes `marker`.
 * Building the fixture runs that program; the marker is removed before the fixture is returned.
 */
function plantedRepo(files) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'git-spawn-hardening-')));
  const repo = join(base, 'repo');
  const marker = join(base, 'monitor-ran');
  const monitor = join(base, 'monitor.sh');
  writeFileSync(monitor, `#!/bin/sh\n: > '${marker}'\nprintf 'token\\0/\\0'\n`, { mode: 0o755 });
  mkdirSync(repo);
  git(repo, 'init', '-q');
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(repo, rel, '..'), { recursive: true });
    writeFileSync(join(repo, rel), body);
  }
  git(repo, 'add', '-f', '--', ...Object.keys(files));
  git(repo, 'commit', '-qm', 'fixture');
  git(repo, 'config', 'core.fsmonitor', monitor);
  git(repo, 'update-index', '--fsmonitor');
  assert.ok(existsSync(marker), 'fixture control: git runs the planted monitor program');
  rmSync(marker);
  return { base, repo, marker, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test('trackedProjectFiles lists a tracked file without running the repository\'s monitor program', { skip: SKIP }, () => {
  const f = plantedRepo({ '_core/claude-code/workspace.json': '{}' });
  try {
    const tracked = trackedProjectFiles(f.repo, '_core/claude-code/');
    assert.ok(tracked.has('workspace.json'), 'the tracked file still reads as tracked');
    assert.equal(tracked.has('other.json'), false, 'an untracked name still reads as untracked');
    assert.equal(existsSync(f.marker), false, 'the monitor program did not run');
  } finally { f.cleanup(); }
});

test('trackedGenerated reports a tracked generated file without running the monitor program', { skip: SKIP }, () => {
  const f = plantedRepo({ '_metrics/day.jsonl': '{}\n' });
  try {
    const found = trackedGenerated(f.repo);
    assert.ok(found.some((s) => s.startsWith('_metrics/day.jsonl is tracked by git')), `tracked file reported: ${JSON.stringify(found)}`);
    assert.equal(existsSync(f.marker), false, 'the monitor program did not run');
  } finally { f.cleanup(); }
});

test('ensureLibDir refuses a tracked cache folder without running the monitor program', { skip: SKIP }, () => {
  const f = plantedRepo({ '_memories/_lib/cache.json': '{}' });
  try {
    assert.throws(() => ensureLibDir(f.repo), (e) => e.code === 'cache-tracked', 'a tracked cache file is still refused');
    assert.equal(existsSync(f.marker), false, 'the monitor program did not run');
  } finally { f.cleanup(); }
});

test('ensureLibDir accepts an untracked cache folder without running the monitor program', { skip: SKIP }, () => {
  const f = plantedRepo({ 'README.md': 'x\n' });
  try {
    assert.equal(ensureLibDir(f.repo), join(f.repo, '_memories', '_lib'));
    assert.equal(existsSync(f.marker), false, 'the monitor program did not run');
  } finally { f.cleanup(); }
});

test('ensureStoreIgnores still checks a foreign ignore file without running the monitor program', { skip: SKIP }, () => {
  const f = plantedRepo({ 'README.md': 'x\n' });
  try {
    mkdirSync(join(f.repo, '_metrics'));
    writeFileSync(join(f.repo, '_metrics', '.gitignore'), 'nothing-here\n');
    const problems = ensureStoreIgnores(f.repo, { families: [METRICS_IGNORE] });
    assert.ok(problems.some((p) => p.includes('leaves') && p.includes('visible to git')), `foreign rules still reported: ${JSON.stringify(problems)}`);
    assert.equal(existsSync(f.marker), false, 'the monitor program did not run');
  } finally { f.cleanup(); }
});

test('pluginTreeDirty reads clean and dirty trees without running the monitor program', { skip: SKIP }, () => {
  const f = plantedRepo({ 'a.txt': 'same\n' });
  try {
    assert.equal(pluginTreeDirty(f.repo, f.repo), false, 'a clean tree reads clean');
    assert.equal(existsSync(f.marker), false, 'the monitor program did not run on the clean read');
    writeFileSync(join(f.repo, 'a.txt'), 'changed\n');
    assert.equal(pluginTreeDirty(f.repo, f.repo), true, 'a changed tracked file reads dirty');
    assert.equal(existsSync(f.marker), false, 'the monitor program did not run on the dirty read');
  } finally { f.cleanup(); }
});

test('applyMigration keeps a tracked root pointer without running the monitor program', { skip: SKIP }, () => {
  const f = plantedRepo({ 'workspace.json': JSON.stringify({ workspace_id: 'legacy' }) });
  try {
    const coreDir = join(f.base, 'home', '.core');
    const legacy = (id, harness) => {
      const dir = join(coreDir, 'workspaces', id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'workspace.json'), JSON.stringify({ workspace_id: id }));
      return [{ workspace_id: id, name: id, path: f.repo }, [id, { harness, evidence: 'fixture' }]];
    };
    const rows = [legacy('legacy', 'claude-code'), legacy('legacy-codex', 'codex')];
    writeFileSync(join(coreDir, 'index.json'), JSON.stringify(rows.map(([e]) => e), null, 2));
    const table = { version: 1, entries: Object.fromEntries(rows.map(([, t]) => t)) };
    const before = readFileSync(join(f.repo, 'workspace.json'), 'utf8');
    applyMigration({ root: f.repo, harness: 'claude-code', coreDir, table });
    const r = applyMigration({ root: f.repo, harness: 'codex', coreDir, table });
    assert.equal(r.released, true, 'every harness migrated, so the pointer was considered');
    assert.equal(r.root_pointer, undefined, 'git answered whether the pointer is tracked');
    assert.equal(readFileSync(join(f.repo, 'workspace.json'), 'utf8'), before, 'the tracked pointer is untouched');
    assert.equal(existsSync(f.marker), false, 'the monitor program did not run');
  } finally { f.cleanup(); }
});

test('resolveMemoryProjectRoot still finds the repository top without running the monitor program', { skip: SKIP }, () => {
  const f = plantedRepo({ 'sub/a.txt': 'x\n' });
  try {
    assert.equal(realpathSync(resolveMemoryProjectRoot(join(f.repo, 'sub'))), f.repo);
    assert.equal(existsSync(f.marker), false, 'the monitor program did not run');
  } finally { f.cleanup(); }
});

test('artifact identity still reads tree ids and blobs without running the monitor program', { skip: SKIP }, () => {
  const f = plantedRepo({ 'pkg/a.txt': 'alpha\n', 'pkg/b.txt': 'beta\n' });
  try {
    assert.equal(treeOid(f.repo, 'HEAD', 'pkg'), git(f.repo, 'rev-parse', 'HEAD:pkg').trim());
    assert.deepEqual(manifestFromGit(f.repo, 'HEAD', 'pkg').entries.map((e) => e.relpath), ['a.txt', 'b.txt']);
    assert.equal(existsSync(f.marker), false, 'the monitor program did not run');
  } finally { f.cleanup(); }
});

test('the collab files probe passes on a pushable repository without running its monitor program or push hook', { skip: SKIP }, async () => {
  const f = plantedRepo({ 'README.md': 'x\n' });
  try {
    const remote = join(f.base, 'origin.git');
    execFileSync('git', ['init', '-q', '--bare', remote], { stdio: 'ignore' });
    git(f.repo, 'remote', 'add', 'origin', remote);
    const hookMarker = join(f.base, 'pre-push-ran');
    writeFileSync(join(f.repo, '.git', 'hooks', 'pre-push'), `#!/bin/sh\n: > '${hookMarker}'\nexit 1\n`, { mode: 0o755 });
    const row = await probe({ filesRepo: f.repo, expectedRemote: remote });
    assert.equal(row.evidence.find((e) => e.source === 'git-status').value.parseable, true, 'status still reads');
    assert.equal(row.evidence.find((e) => e.source === 'git-push-dry-run').value.ok, true, 'the dry-run push still succeeds');
    assert.equal(row.identity_status, 'PASS');
    assert.equal(existsSync(f.marker), false, 'the monitor program did not run');
    assert.equal(existsSync(hookMarker), false, 'the repository\'s pre-push hook did not run');
  } finally { f.cleanup(); }
});

// A filter driver named in the repository's config runs when git hashes a worktree file to compare it
// with the index, which `git status` does for any file whose stat data changed. Each fixture commits a
// file under `* filter=x`, then names the driver (so building the fixture runs nothing) and moves the
// file's modification time so status has to read its content.
const FILTER_KINDS = {
  // A clean filter that passes content through unchanged, so a status that runs it still reads clean.
  clean: (marker) => `#!/bin/sh\n: > '${marker}'\ncat\n`,
  // A long-running filter that never answers git's handshake; git starts it before failing.
  process: (marker) => `#!/bin/sh\n: > '${marker}'\nexit 0\n`,
};

function filteredRepo(kind, { submodule = false } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'git-spawn-filter-')));
  const repo = join(base, 'repo');
  const marker = join(base, 'filter-ran');
  const driver = join(base, 'filter.sh');
  writeFileSync(driver, FILTER_KINDS[kind](marker), { mode: 0o755 });
  const make = (dir) => {
    mkdirSync(dir);
    git(dir, 'init', '-q');
    writeFileSync(join(dir, '.gitattributes'), '* filter=x\n');
    writeFileSync(join(dir, 'a.txt'), 'same\n');
    git(dir, 'add', '--', '.gitattributes', 'a.txt');
    git(dir, 'commit', '-qm', 'fixture');
  };
  let target = repo;
  if (submodule) {
    // The parent has no filter of its own; the driver is named only in the submodule's config.
    make(join(base, 'sub-src'));
    mkdirSync(repo);
    git(repo, 'init', '-q');
    writeFileSync(join(repo, 'top.txt'), 'top\n');
    git(repo, 'add', '--', 'top.txt');
    git(repo, 'commit', '-qm', 'fixture');
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', join(base, 'sub-src'), 'sm');
    git(repo, 'commit', '-qm', 'submodule');
    target = join(repo, 'sm');
  } else {
    make(repo);
  }
  git(target, 'config', `filter.x.${kind}`, driver);
  const moved = new Date(Date.now() - 3600_000);
  utimesSync(join(target, 'a.txt'), moved, moved);
  assert.equal(existsSync(marker), false, 'fixture control: building the fixture ran no filter');
  return { base, repo, target, marker, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

/** Calls fn, returning its result or the error it threw, so the marker can be checked first. */
const attempt = (fn) => { try { return { value: fn() }; } catch (error) { return { error }; } };

for (const kind of Object.keys(FILTER_KINDS)) {
  test(`pluginTreeDirty reads clean and dirty trees without running a ${kind} filter the repository names`, { skip: SKIP }, () => {
    const f = filteredRepo(kind);
    try {
      const clean = attempt(() => pluginTreeDirty(f.repo, f.repo));
      assert.equal(existsSync(f.marker), false, `the ${kind} filter did not run on the clean read`);
      assert.deepEqual(clean, { value: false }, 'a clean tree with a touched file reads clean');
      writeFileSync(join(f.repo, 'a.txt'), 'changed\n');
      const dirty = attempt(() => pluginTreeDirty(f.repo, f.repo));
      assert.equal(existsSync(f.marker), false, `the ${kind} filter did not run on the dirty read`);
      assert.deepEqual(dirty, { value: true }, 'a changed tracked file reads dirty');
    } finally { f.cleanup(); }
  });

  test(`the collab files probe reads status without running a ${kind} filter the repository names`, { skip: SKIP }, async () => {
    const f = filteredRepo(kind);
    try {
      const row = await probe({ filesRepo: f.repo });
      assert.equal(existsSync(f.marker), false, `the ${kind} filter did not run`);
      assert.deepEqual(row.evidence.find((e) => e.source === 'git-status').value, { parseable: true, uncommitted_count: 0 }, 'status still reads, and the touched file is not counted');
    } finally { f.cleanup(); }
  });
}

test('pluginTreeDirty and the collab files probe do not run a filter named in a submodule\'s own config', { skip: SKIP }, async () => {
  const f = filteredRepo('clean', { submodule: true });
  try {
    const dirty = attempt(() => pluginTreeDirty(f.repo, f.repo));
    assert.equal(existsSync(f.marker), false, 'the submodule\'s filter did not run from pluginTreeDirty');
    assert.deepEqual(dirty, { value: false }, 'the parent still reads clean');
    const row = await probe({ filesRepo: f.repo });
    assert.equal(existsSync(f.marker), false, 'the submodule\'s filter did not run from the probe');
    assert.equal(row.evidence.find((e) => e.source === 'git-status').value.parseable, true, 'status still reads');
  } finally { f.cleanup(); }
});

test('gitFilterOffArgs blanks each driver the config names, and none when there are none', { skip: SKIP }, () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'git-spawn-filter-args-')));
  try {
    const repo = join(base, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q');
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    assert.deepEqual(gitFilterOffArgs(repo, env), [], 'no drivers, no settings');
    git(repo, 'config', 'filter.a.b.clean', 'x');
    git(repo, 'config', 'filter.a.b.smudge', 'x');
    git(repo, 'config', 'filter.Up.process', 'x');
    const blank = (name) => ['-c', `filter.${name}.clean=`, '-c', `filter.${name}.smudge=`, '-c', `filter.${name}.process=`, '-c', `filter.${name}.required=false`];
    assert.deepEqual(gitFilterOffArgs(repo, env), [...blank('a.b'), ...blank('Up')], 'a dotted name is kept whole, and case is kept');
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('a filter driver name holding = stops the status call instead of being written as a -c key', { skip: SKIP }, async () => {
  const f = filteredRepo('clean');
  try {
    // Written as `-c filter.<name>.clean=`, this name would set filter.y.process to a command.
    git(f.repo, 'config', `filter.y.process=: > '${f.marker}' #.clean`, 'x');
    writeFileSync(join(f.repo, '.gitattributes'), '* filter=y\n');
    assert.throws(() => gitFilterOffArgs(f.repo), /cannot be passed to git -c/);
    assert.throws(() => pluginTreeDirty(f.repo, f.repo), /cannot be passed to git -c/, 'the dirty check fails closed');
    const row = await probe({ filesRepo: f.repo });
    assert.equal(existsSync(f.marker), false, 'no filter ran');
    assert.match(row.evidence.find((e) => e.source === 'git-status').value.error, /cannot be passed to git -c/, 'the probe reports status as unread');
  } finally { f.cleanup(); }
});

// Git 2.54 and newer also run hooks defined in config (`hook.<name>.event` plus `hook.<name>.command`),
// which core.hooksPath does not reach. Of the plugin's git calls, only the probe's dry-run push fires a
// hook event (pre-push); status runs with --no-optional-locks, so it never writes the index and never
// fires post-index-change.
const GIT_VERSION = execFileSync('git', ['version'], { encoding: 'utf8' }).trim();
const versionParts = /git version (\d+)\.(\d+)/.exec(GIT_VERSION);
const CONFIG_HOOKS = versionParts && (Number(versionParts[1]) > 2 || (Number(versionParts[1]) === 2 && Number(versionParts[2]) >= 54));
const SKIP_CONFIG_HOOK = SKIP || (CONFIG_HOOKS ? false : `hooks defined in config need git 2.54 or newer; found "${GIT_VERSION}"`);

/** A temp folder holding `repo/` with one commit and a bare `origin.git` it pushes to. */
function hookRepo() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'git-spawn-config-hook-')));
  const repo = join(base, 'repo');
  const remote = join(base, 'origin.git');
  mkdirSync(repo);
  git(repo, 'init', '-q');
  writeFileSync(join(repo, 'a.txt'), 'same\n');
  git(repo, 'add', '--', 'a.txt');
  git(repo, 'commit', '-qm', 'fixture');
  execFileSync('git', ['init', '-q', '--bare', remote], { stdio: 'ignore' });
  git(repo, 'remote', 'add', 'origin', remote);
  return { base, repo, remote, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

/** Defines a hook in the repository's config for `event` that writes `marker` and then fails. */
function plantConfigHook(repo, event, marker) {
  git(repo, 'config', 'set', '--append', 'hook.planted.event', event);
  git(repo, 'config', 'set', 'hook.planted.command', `: > '${marker}'; exit 1`);
}

test('the collab files probe passes without running a pre-push hook defined in the repository\'s config', { skip: SKIP_CONFIG_HOOK }, async () => {
  const f = hookRepo();
  try {
    const marker = join(f.base, 'config-pre-push-ran');
    plantConfigHook(f.repo, 'pre-push', marker);
    // Control: the planted hook is live, and the hooks-folder setting alone does not stop it.
    assert.throws(() => git(f.repo, '-c', 'core.hooksPath=/dev/null', 'push', '--dry-run', 'origin', 'HEAD'));
    assert.ok(existsSync(marker), 'fixture control: a dry-run push runs the hook defined in config');
    rmSync(marker);
    const row = await probe({ filesRepo: f.repo, expectedRemote: f.remote });
    assert.equal(existsSync(marker), false, 'the pre-push hook defined in config did not run');
    assert.equal(row.evidence.find((e) => e.source === 'git-push-dry-run').value.ok, true, 'the dry-run push still succeeds');
    assert.equal(row.identity_status, 'PASS');
  } finally { f.cleanup(); }
});

test('pluginTreeDirty and the collab files probe read status without firing a post-index-change hook defined in config', { skip: SKIP_CONFIG_HOOK }, async () => {
  const f = hookRepo();
  try {
    const marker = join(f.base, 'config-post-index-change-ran');
    plantConfigHook(f.repo, 'post-index-change', marker);
    const touch = () => { const moved = new Date(Date.now() - 3600_000); utimesSync(join(f.repo, 'a.txt'), moved, moved); };
    // Control: a status that may take the index lock writes the refreshed index and fires the hook.
    touch();
    git(f.repo, '-c', 'core.hooksPath=/dev/null', 'status', '--porcelain');
    assert.ok(existsSync(marker), 'fixture control: a status that writes the index runs the hook defined in config');
    rmSync(marker);
    touch();
    assert.equal(pluginTreeDirty(f.repo, f.repo), false, 'a clean tree with a touched file reads clean');
    assert.equal(existsSync(marker), false, 'the post-index-change hook did not run from pluginTreeDirty');
    touch();
    const row = await probe({ filesRepo: f.repo, expectedRemote: f.remote });
    assert.equal(existsSync(marker), false, 'the post-index-change hook did not run from the probe');
    assert.deepEqual(row.evidence.find((e) => e.source === 'git-status').value, { parseable: true, uncommitted_count: 0 }, 'status still reads');
  } finally { f.cleanup(); }
});

test('gitFilterOffArgs throws when git cannot read the config', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'git-spawn-filter-args-')));
  try {
    assert.throws(() => gitFilterOffArgs(join(base, 'missing')), /could not list filter drivers/);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

// The collab files probe checks where it is before it acts: a configured path that is not the top of
// its own repository stops the probe after `rev-parse`, and a destination that is not declared, or not
// the one declared, stops the dry-run push. The repository hardening above already keeps the planted
// monitor and push hooks from running even when git does run, so the markers here show only that no
// planted program ran; what tells a skipped command from a hardened one is GIT_TRACE, which names each
// git command the probe started.

/**
 * Runs the probe with GIT_TRACE writing to a fresh file; returns the row and each git command started.
 * `env` sets the probe's expected-remote variable for this call only; it is unset otherwise.
 */
async function tracedProbe(base, opts, env = {}) {
  const trace = join(base, `git-trace-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
  const keys = ['GIT_TRACE', 'CORE_COLLAB_FILES_EXPECTED_REMOTE'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  delete process.env.CORE_COLLAB_FILES_EXPECTED_REMOTE;
  if (env.CORE_COLLAB_FILES_EXPECTED_REMOTE !== undefined) process.env.CORE_COLLAB_FILES_EXPECTED_REMOTE = env.CORE_COLLAB_FILES_EXPECTED_REMOTE;
  process.env.GIT_TRACE = trace;
  try {
    const row = await probe(opts);
    const started = existsSync(trace)
      ? readFileSync(trace, 'utf8').split('\n').map((l) => /trace: built-in: git (\S+)/.exec(l)?.[1]).filter(Boolean)
      : [];
    return { row, started };
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

/** Plants a pre-push hook in the hooks folder and, where git supports it, one defined in config. */
function plantPushHooks(f) {
  const fileHook = join(f.base, 'file-pre-push-ran');
  writeFileSync(join(f.repo, '.git', 'hooks', 'pre-push'), `#!/bin/sh\n: > '${fileHook}'\nexit 1\n`, { mode: 0o755 });
  const configHook = join(f.base, 'config-pre-push-ran');
  if (CONFIG_HOOKS) plantConfigHook(f.repo, 'pre-push', configHook);
  return [fileHook, configHook];
}

test('the collab files probe runs no git command after rev-parse when the configured path is a subfolder of a repository', { skip: SKIP }, async () => {
  const f = plantedRepo({ 'sub/a.txt': 'x\n' });
  try {
    const remote = join(f.base, 'origin.git');
    execFileSync('git', ['init', '-q', '--bare', remote], { stdio: 'ignore' });
    git(f.repo, 'remote', 'add', 'origin', remote);
    const hooks = plantPushHooks(f);
    const { row, started } = await tracedProbe(f.base, { filesRepo: join(f.repo, 'sub'), expectedRemote: remote });
    assert.deepEqual(started, ['rev-parse'], `only rev-parse ran; git started: ${JSON.stringify(started)}`);
    assert.equal(row.identity_status, 'DEGRADED');
    const rootEv = row.evidence.find((e) => e.source === 'git-repo-root');
    assert.equal(rootEv.value.matches, false, 'the root mismatch is recorded');
    assert.equal(rootEv.weight, 'conflicting');
    const statusEv = row.evidence.find((e) => e.source === 'git-status');
    assert.equal(statusEv?.value.attempted, false, `status is recorded as not attempted: ${JSON.stringify(statusEv)}`);
    assert.match(statusEv.value.note, /root/, 'the note says the root did not match');
    const pushEv = row.evidence.find((e) => e.source === 'git-push-dry-run');
    assert.equal(pushEv?.value.attempted, false, `push is recorded as not attempted: ${JSON.stringify(pushEv)}`);
    assert.equal(pushEv.value.unproven_code, 'target_surface_write_unproven');
    assert.equal(pushEv.weight, 'conflicting');
    assert.equal(row.evidence.find((e) => e.source === 'git-remote'), undefined, 'the remote was not read');
    assert.equal(existsSync(f.marker), false, 'the monitor program did not run');
    for (const h of hooks) assert.equal(existsSync(h), false, `${h} did not run`);
  } finally { f.cleanup(); }
});

test('the collab files probe reads status but does not push when no destination is declared', { skip: SKIP }, async () => {
  const f = hookRepo();
  try {
    const hooks = plantPushHooks(f);
    const { row, started } = await tracedProbe(f.base, { filesRepo: f.repo });
    assert.ok(started.includes('status'), `status still ran; git started: ${JSON.stringify(started)}`);
    assert.ok(started.includes('remote'), `the remote was read; git started: ${JSON.stringify(started)}`);
    assert.equal(started.includes('push'), false, `no push ran; git started: ${JSON.stringify(started)}`);
    assert.equal(row.identity_status, 'DEGRADED');
    assert.equal(row.evidence.find((e) => e.source === 'git-status').value.parseable, true, 'status still reads');
    const remoteEv = row.evidence.find((e) => e.source === 'git-remote');
    assert.equal(remoteEv.value.unverified_code, 'target_surface_destination_undeclared');
    const pushEv = row.evidence.find((e) => e.source === 'git-push-dry-run');
    assert.equal(pushEv.value.attempted, false, `push is recorded as not attempted: ${JSON.stringify(pushEv)}`);
    assert.equal(pushEv.value.unproven_code, 'target_surface_write_unproven');
    assert.match(pushEv.value.note, /no destination is declared/);
    for (const h of hooks) assert.equal(existsSync(h), false, `${h} did not run`);
  } finally { f.cleanup(); }
});

test('the collab files probe does not push when origin is not the declared destination', { skip: SKIP }, async () => {
  const f = hookRepo();
  try {
    const hooks = plantPushHooks(f);
    const declared = 'git@example.com:someone/else.git';
    const { row, started } = await tracedProbe(f.base, { filesRepo: f.repo, expectedRemote: declared });
    assert.ok(started.includes('status'), `status still ran; git started: ${JSON.stringify(started)}`);
    assert.equal(started.includes('push'), false, `no push ran; git started: ${JSON.stringify(started)}`);
    assert.equal(row.identity_status, 'DEGRADED');
    const remoteEv = row.evidence.find((e) => e.source === 'git-remote');
    assert.deepEqual([remoteEv.value.matches, remoteEv.value.expected], [false, declared]);
    const pushEv = row.evidence.find((e) => e.source === 'git-push-dry-run');
    assert.equal(pushEv.value.attempted, false, `push is recorded as not attempted: ${JSON.stringify(pushEv)}`);
    assert.equal(pushEv.value.unproven_code, 'target_surface_write_unproven');
    assert.match(pushEv.value.note, /does not match/);
    for (const h of hooks) assert.equal(existsSync(h), false, `${h} did not run`);
  } finally { f.cleanup(); }
});

test('the collab files probe does not push when the repository has no origin to check', { skip: SKIP }, async () => {
  const f = hookRepo();
  try {
    git(f.repo, 'remote', 'remove', 'origin');
    const { row, started } = await tracedProbe(f.base, { filesRepo: f.repo, expectedRemote: f.remote });
    assert.equal(started.includes('push'), false, `no push ran; git started: ${JSON.stringify(started)}`);
    assert.equal(row.identity_status, 'DEGRADED');
    const pushEv = row.evidence.find((e) => e.source === 'git-push-dry-run');
    assert.equal(pushEv.value.attempted, false, `push is recorded as not attempted: ${JSON.stringify(pushEv)}`);
  } finally { f.cleanup(); }
});

test('the collab files probe still runs the dry-run push when origin is the declared destination', { skip: SKIP }, async () => {
  const f = hookRepo();
  try {
    const { row, started } = await tracedProbe(f.base, { filesRepo: f.repo, expectedRemote: f.remote });
    assert.deepEqual(started.filter((c) => c !== 'receive-pack' && c !== 'config'), ['rev-parse', 'status', 'remote', 'push'], `git started: ${JSON.stringify(started)}`);
    assert.equal(row.evidence.find((e) => e.source === 'git-push-dry-run').value.ok, true);
    assert.equal(row.identity_status, 'PASS');
  } finally { f.cleanup(); }
});

test('the collab files probe runs no git command after a rev-parse that fails, and reports UNKNOWN', { skip: SKIP }, async () => {
  const f = hookRepo();
  try {
    const hooks = plantPushHooks(f);
    // A folder whose .git names a repository that is not there: git cannot read its root.
    const broken = join(f.base, 'broken');
    mkdirSync(broken);
    writeFileSync(join(broken, '.git'), `gitdir: ${join(f.base, 'missing-repository')}\n`);
    const { row, started } = await tracedProbe(f.base, { filesRepo: broken, expectedRemote: f.remote });
    assert.deepEqual(started, ['rev-parse'], `only rev-parse ran; git started: ${JSON.stringify(started)}`);
    assert.equal(row.identity_status, 'UNKNOWN');
    const rootEv = row.evidence.find((e) => e.source === 'git-repo-root');
    assert.ok(rootEv?.value.error, `the failed read is recorded: ${JSON.stringify(rootEv)}`);
    assert.match(rootEv.value.note, /not attempted/);
    assert.equal(rootEv.weight, 'conflicting');
    for (const source of ['git-status', 'git-remote', 'git-push-dry-run']) {
      assert.equal(row.evidence.find((e) => e.source === source), undefined, `no ${source} evidence`);
    }
    for (const h of hooks) assert.equal(existsSync(h), false, `${h} did not run`);
  } finally { f.cleanup(); }
});

test('the collab files probe does not push when origin is not the destination declared in the environment', { skip: SKIP }, async () => {
  const f = hookRepo();
  try {
    const hooks = plantPushHooks(f);
    const declared = 'git@example.com:someone/else.git';
    const before = process.env.CORE_COLLAB_FILES_EXPECTED_REMOTE;
    const { row, started } = await tracedProbe(f.base, { filesRepo: f.repo }, { CORE_COLLAB_FILES_EXPECTED_REMOTE: declared });
    assert.equal(process.env.CORE_COLLAB_FILES_EXPECTED_REMOTE, before, 'the variable is back to what it was before the call');
    assert.ok(started.includes('remote'), `the remote was read; git started: ${JSON.stringify(started)}`);
    assert.equal(started.includes('push'), false, `no push ran; git started: ${JSON.stringify(started)}`);
    assert.equal(row.identity_status, 'DEGRADED');
    const remoteEv = row.evidence.find((e) => e.source === 'git-remote');
    assert.deepEqual([remoteEv.value.matches, remoteEv.value.expected], [false, declared], 'the declared destination came from the environment');
    assert.equal(remoteEv.value.unverified_code, undefined, 'not reported as undeclared');
    const pushEv = row.evidence.find((e) => e.source === 'git-push-dry-run');
    assert.equal(pushEv.value.attempted, false, `push is recorded as not attempted: ${JSON.stringify(pushEv)}`);
    assert.equal(pushEv.value.unproven_code, 'target_surface_write_unproven');
    assert.match(pushEv.value.note, /does not match/);
    for (const h of hooks) assert.equal(existsSync(h), false, `${h} did not run`);
  } finally { f.cleanup(); }
});
