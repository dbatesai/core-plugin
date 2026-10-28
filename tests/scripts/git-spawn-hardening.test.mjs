// A repository's own .git/config can name programs for git to run: core.fsmonitor names a
// command git starts whenever it reads the index, and hooks run on push. CORE asks git about
// project folders it does not own, so every git spawn turns those off. Each fixture repository
// here names a program that leaves a marker file in the test's temp folder; the CORE function
// must answer as before and the marker must never appear.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackedProjectFiles } from '../../plugins/core/skills/core/scripts/project-state.mjs';
import { ensureLibDir, ensureStoreIgnores, trackedGenerated, METRICS_IGNORE } from '../../plugins/core/skills/core/scripts/store-ignores.mjs';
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
