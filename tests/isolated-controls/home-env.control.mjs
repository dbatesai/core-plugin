// Control fixture: a test file, and a node process it spawns, find the home through HOME, USERPROFILE and
// os.homedir(); each must be the runner's disposable account home. Before any write, each process refuses,
// exiting nonzero with a message naming the key, unless CORE_TEST_ACCOUNT_HOME is a folder the runner itself
// made and HOME, USERPROFILE (where set) and os.homedir() all name it. Only then does it write a marker into
// that home, next to (never inside) its .core, and check that the marker exists there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isRunnerHome } from '../helpers/disposable-home.mjs';

const HELPER_URL = new URL('../helpers/disposable-home.mjs', import.meta.url).href;

// Run in this process and, as source text, in the spawned one. Returns the marker paths, or exits 1 before writing.
function guardThenWrite(who, isRunnerHome, writeFileSync, homedir, join) {
  const home = process.env.CORE_TEST_ACCOUNT_HOME;
  const refuse = (why) => { process.stderr.write(`home-env control (${who}): refused before any write: ${why}\n`); process.exit(1); };
  if (!home || !isRunnerHome(home)) refuse(`CORE_TEST_ACCOUNT_HOME (${home || 'unset'}) is not a disposable home the runner made`);
  const homes = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, 'os.homedir()': homedir() };
  for (const [k, v] of Object.entries(homes)) {
    if (k !== 'os.homedir()' && v === undefined) continue;   // HOME and USERPROFILE are checked where set
    if (v !== home) refuse(`${k} is ${v || '(empty)'}, not the disposable home ${home}`);
  }
  const written = {};
  for (const k of Object.keys(homes)) {
    if (homes[k] === undefined) continue;
    written[k] = join(homes[k], `.core-runner-probe-${who}-${k.replace(/\W/g, '')}`);
    writeFileSync(written[k], 'x');
  }
  return written;
}

test('the test process and a node process it spawns write through HOME, USERPROFILE and os.homedir() into the disposable home', () => {
  const own = guardThenWrite('test', isRunnerHome, writeFileSync, homedir, join);
  // The same function, run in a spawned node process the way a test runs a hook or a CLI; it inherits this environment.
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { writeFileSync } from 'node:fs'; import { homedir } from 'node:os'; import { join } from 'node:path';
     import { isRunnerHome } from ${JSON.stringify(HELPER_URL)};
     ${guardThenWrite.toString()}
     process.stdout.write(JSON.stringify(guardThenWrite('child', isRunnerHome, writeFileSync, homedir, join)));`], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const home = process.env.CORE_TEST_ACCOUNT_HOME;
  for (const [who, written] of [['test', own], ['child', JSON.parse(child.stdout)]]) {
    assert.ok(written.HOME && written['os.homedir()'], `${who}: HOME and os.homedir() were both written through`);
    for (const [k, p] of Object.entries(written)) {
      assert.equal(p, join(home, `.core-runner-probe-${who}-${k.replace(/\W/g, '')}`), `${who}: the marker written through ${k}`);
      assert.ok(existsSync(p), `${who}: the marker written through ${k} exists in the disposable home`);
    }
  }
});
