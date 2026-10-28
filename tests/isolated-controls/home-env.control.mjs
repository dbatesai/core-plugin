// Control fixture: a test file, and a node process it spawns, find the home through HOME, USERPROFILE and
// os.homedir(); each must be the runner's disposable account home. Each writes a marker named by
// CORE_RUNNER_PROBE_NAME next to (never inside) that home's .core, then checks where it landed; the calling
// test checks that no marker reached the real account home.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const KEYS = ['HOME', 'USERPROFILE', 'homedir'];

function writeMarkers(who) {
  const homes = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, homedir: homedir() };
  const written = {};
  for (const k of KEYS) {
    written[k] = homes[k] ? join(homes[k], `${process.env.CORE_RUNNER_PROBE_NAME}-${who}-${k}`) : null;
    if (homes[k]) writeFileSync(written[k], 'x');
  }
  return written;
}

function assertInDisposableHome(who, written) {
  for (const k of KEYS) assert.equal(written[k], join(process.env.CORE_TEST_ACCOUNT_HOME, `${process.env.CORE_RUNNER_PROBE_NAME}-${who}-${k}`), `${who}: the marker written through ${k}`);
}

test('the test process and a node process it spawns write through HOME, USERPROFILE and os.homedir() into the disposable home', () => {
  assert.ok(process.env.CORE_TEST_ACCOUNT_HOME, 'the runner sets CORE_TEST_ACCOUNT_HOME');
  assert.match(process.env.CORE_RUNNER_PROBE_NAME || '', /^\.core-runner-probe-[0-9a-f]+$/, 'the caller names the markers');
  const own = writeMarkers('test');
  // The same function, run in a spawned node process the way a test runs a hook or a CLI.
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { writeFileSync } from 'node:fs'; import { homedir } from 'node:os'; import { join } from 'node:path';
     const KEYS = ${JSON.stringify(KEYS)}; ${writeMarkers.toString()}
     process.stdout.write(JSON.stringify(writeMarkers('child')));`], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assertInDisposableHome('test', own);
  assertInDisposableHome('child', JSON.parse(child.stdout));
});
