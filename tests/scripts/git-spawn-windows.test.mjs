// Windows check for the git spawn settings. The plugin's gitSafeArgs passes core.hooksPath=NUL on
// Windows, and git then looks for hooks under NUL\. On Windows 11 that path does not exist, so no hook
// is found; on older Windows a path that begins with a device name may resolve to the null device
// itself, and git would find a "hook" it cannot start, so the push would fail instead of passing.
// gitFilterOffArgs blanks the filter drivers a status call could run. Each case runs the protected call
// first, then a control without the plugin argument under test, which must leave the marker: a planted
// program that cannot run on this machine then fails the test instead of passing it quietly.
// The planted programs are node programs, so they run without a POSIX shell: the hook is a node script
// that Git for Windows starts through its #! line, and the filters are node -e one-liners.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, existsSync, utimesSync } from 'node:fs';
import { spawnSync, execFileSync } from 'node:child_process';
import { tmpdir, release } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import { gitSafeArgs, gitFilterOffArgs, gitSafeEnv } from '../../plugins/core/skills/core/scripts/store-ignores.mjs';

const SKIP = process.platform === 'win32' ? false
  : 'Windows only: checks the plugin hook and filter settings under Git for Windows; git-spawn-hardening.test.mjs covers the other platforms';

const NODE = process.execPath;
// Forward slashes, so a path survives inside the sh that Git for Windows runs filter commands with.
const shPath = (p) => p.replaceAll('\\', '/');
const fixtureGit = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const run = (args, env) => spawnSync('git', args, { encoding: 'utf8', env, timeout: 60000 });

/** gitSafeEnv with this node's folder first on the search path, under whatever case the variable already has. */
function testEnv() {
  const env = gitSafeEnv();
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  env[key] = [dirname(NODE), env[key]].filter(Boolean).join(delimiter);
  return env;
}

function repoWithFile() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'git-win-')));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  fixtureGit(repo, 'init', '-q');
  writeFileSync(join(repo, 'a.txt'), 'same\n');
  return { base, repo, marker: join(base, 'ran'), cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test('diagnostics: Windows build, git version, and where the plugin args send the hook lookup', { skip: SKIP }, () => {
  const env = testEnv();
  const f = repoWithFile();
  try {
    const where = run(gitSafeArgs(['-C', f.repo, 'rev-parse', '--git-path', 'hooks/pre-push']), env);
    console.log('os.release():', release(), '| git version:', execFileSync('git', ['version'], { encoding: 'utf8' }).trim());
    console.log('gitSafeArgs hooks setting:', gitSafeArgs([]).find((a) => a.startsWith('core.hooksPath=')));
    console.log('hook lookup path under gitSafeArgs:', JSON.stringify(where.stdout.trim()), '| exists:', existsSync(where.stdout.trim()));
    console.log("existsSync('NUL\\\\pre-push'):", existsSync('NUL\\pre-push'), "| existsSync('NUL/pre-push'):", existsSync('NUL/pre-push'));
    assert.equal(where.status, 0, `rev-parse --git-path ran: ${where.stderr}`);
  } finally { f.cleanup(); }
});

test('gitSafeArgs: a pre-push hook in .git/hooks does not run on a dry-run push, and the push still succeeds', { skip: SKIP }, () => {
  const f = repoWithFile();
  try {
    fixtureGit(f.repo, 'add', 'a.txt');
    fixtureGit(f.repo, 'commit', '-qm', 'fixture');
    const remote = join(f.base, 'origin.git');
    execFileSync('git', ['init', '-q', '--bare', remote], { stdio: 'ignore' });
    fixtureGit(f.repo, 'remote', 'add', 'origin', remote);
    // Git for Windows reads the #! line, looks the name after its last slash up on the search path
    // (node.exe), and runs the hook with it; node skips a leading #! line.
    writeFileSync(join(f.repo, '.git', 'hooks', 'pre-push'),
      `#!/usr/bin/node\nrequire('fs').writeFileSync(${JSON.stringify(f.marker)}, 'pre-push');\nprocess.exit(1);\n`);
    const env = testEnv();
    // No --no-verify: core.hooksPath alone is what keeps the hook from running.
    const push = ['-C', f.repo, 'push', '--dry-run', 'origin', 'HEAD'];

    const lookup = run(gitSafeArgs(['-C', f.repo, 'rev-parse', '--git-path', 'hooks/pre-push']), env).stdout.trim();
    console.log('os.release():', release(), '| hook lookup path under gitSafeArgs:', JSON.stringify(lookup));
    const guarded = run(gitSafeArgs(push), env);
    assert.equal(existsSync(f.marker), false, 'the planted pre-push hook did not run under gitSafeArgs');
    if (guarded.status !== 0) {
      const found = /hook|cannot (run|spawn)/i.test(guarded.stderr);
      assert.fail(found
        ? `the dry-run push failed closed (exit ${guarded.status}): git found a pre-push hook at ${JSON.stringify(lookup)} `
          + `that it could not start, so the device-prefixed hooks path resolved to the null device on this Windows build `
          + `(os.release() ${release()}; exists: ${existsSync(lookup)}; NUL\\pre-push exists: ${existsSync('NUL\\pre-push')}). stderr: ${guarded.stderr}`
        : `the dry-run push failed (exit ${guarded.status}) for a reason other than a hook. stderr: ${guarded.stderr}`);
    }

    // Control: the same push without the plugin args runs the hook, which leaves the marker and stops the push.
    const control = run(push, env);
    assert.equal(existsSync(f.marker), true, `control: without gitSafeArgs the hook runs (exit ${control.status}; stderr: ${control.stderr})`);
    assert.notEqual(control.status, 0, 'control: the failing hook stops the push');
  } finally { f.cleanup(); }
});

// Filter commands with spaces run through Git for Windows' sh; each leaves the marker when it starts.
// The clean filter passes the content through unchanged; the process filter exits at once.
const FILTERS = {
  clean: (m) => `'${shPath(NODE)}' -e 'require("fs").writeFileSync(process.argv[1], "clean"); process.stdin.pipe(process.stdout)' '${shPath(m)}'`,
  process: (m) => `'${shPath(NODE)}' -e 'require("fs").writeFileSync(process.argv[1], "process")' '${shPath(m)}'`,
};

for (const [kind, command] of Object.entries(FILTERS)) {
  test(`gitFilterOffArgs: a ${kind} filter named in .git/config does not run during status`, { skip: SKIP }, () => {
    const f = repoWithFile();
    try {
      writeFileSync(join(f.repo, '.gitattributes'), '* filter=x\n');
      fixtureGit(f.repo, 'add', '.gitattributes', 'a.txt');
      fixtureGit(f.repo, 'commit', '-qm', 'fixture');
      fixtureGit(f.repo, 'config', `filter.x.${kind}`, command(f.marker));
      // An older modified time than the index records makes status hash the file again, through the filter.
      const moved = new Date(Date.now() - 3600_000);
      utimesSync(join(f.repo, 'a.txt'), moved, moved);
      assert.equal(existsSync(f.marker), false, 'fixture control: building the fixture ran no filter');
      const env = testEnv();
      const status = ['-C', f.repo, '--no-optional-locks', 'status', '--porcelain'];

      const off = gitFilterOffArgs(f.repo, env);
      assert.ok(off.includes(`filter.x.${kind}=`), `gitFilterOffArgs blanks the planted ${kind} command: ${JSON.stringify(off)}`);
      const guarded = run(gitSafeArgs([...off, ...status]), env);
      assert.equal(existsSync(f.marker), false, `the ${kind} filter did not run under gitFilterOffArgs`);
      assert.equal(guarded.status, 0, `status succeeds with the filter blanked: ${guarded.stderr}`);

      // Control: gitSafeArgs alone, without gitFilterOffArgs, so only the helper under test is taken away.
      const control = run(gitSafeArgs(status), env);
      assert.equal(existsSync(f.marker), true, `control: without gitFilterOffArgs the ${kind} filter runs (exit ${control.status}; stderr: ${control.stderr})`);
    } finally { f.cleanup(); }
  });
}
