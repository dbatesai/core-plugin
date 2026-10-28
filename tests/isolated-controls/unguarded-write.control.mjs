// Run only through scripts/release/run-suite-isolated.mjs: it lifts the deny on the protected ~/.core, as the folder's
// owner can, and writes one new file there, so only the runner's after-run entry check stands between the write and a
// passing run. The test itself passes. Refuses anywhere but the disposable home, so it never writes the real ~/.core.
import { test } from 'node:test';
import { chmodSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { isRunnerHome } from '../helpers/disposable-home.mjs';

test('a write into the protected ~/.core that the deny does not stop', () => {
  const home = process.env.CORE_TEST_ACCOUNT_HOME || '';
  if (!isRunnerHome(home)) throw new Error(`refusing to run outside the runner's disposable home: ${home || '(none)'}`);
  const core = join(home, '.core');
  if (process.platform !== 'win32') chmodSync(core, 0o755);
  else {
    // The preload replaces os.userInfo, so the account name the runner denied comes from a node process without it.
    const who = spawnSync(process.execPath, ['--input-type=module', '-e', "import { userInfo } from 'node:os'; console.log(userInfo().username)"],
      { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
    spawnSync('icacls', [core, '/remove:d', who.stdout.trim()], { encoding: 'utf8' });
  }
  writeFileSync(join(core, 'left-by-test.txt'), 'x');
});
