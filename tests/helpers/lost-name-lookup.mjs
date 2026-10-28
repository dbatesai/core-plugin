// Stages a lookup that races another process on one file name. The first lstat of `target` opens
// the file, then either renames a fresh copy over it ('rename') or removes the name ('unlink'), and
// returns the open copy's stats: the copy that just lost its name, with nlink 0, which is what a
// real lookup can return when the other process lands between finding the name and reading the
// inode. Every later lstat is the real one. `staged` is the stats returned, or false when this
// filesystem would not let the open file be replaced; a caller skips unless `staged.nlink === 0`.
// A lookup made while `target` does not exist yet is the real one and leaves the race unstaged, so
// a test can stage the first lookup after the file is created. With `after`, that many lookups of
// `target` are the real one first, so the race lands on a later reader of the same name.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, dirname, basename } from 'node:path';

export function stageLostName(target, how = 'rename', { after = 0 } = {}) {
  const realLstat = fs.lstatSync;
  let staged = null;
  let passed = 0;
  fs.lstatSync = function lstatDuringRace(path, ...rest) {
    if (staged === null && String(path) === target) {
      if (passed < after) { passed++; return realLstat.call(this, path, ...rest); }
      let fd;
      try { fd = fs.openSync(target, 'r'); }
      catch (e) { if (e.code === 'ENOENT') return realLstat.call(this, path, ...rest); throw e; }
      try {
        if (how === 'rename') {
          const tmp = join(dirname(target), `.${basename(target)}.tmp-staged`);
          fs.writeFileSync(tmp, fs.readFileSync(target));
          try { fs.renameSync(tmp, target); } catch { fs.rmSync(tmp, { force: true }); staged = false; return realLstat.call(this, path, ...rest); }
        } else {
          try { fs.unlinkSync(target); } catch { staged = false; return realLstat.call(this, path, ...rest); }
        }
        staged = fs.fstatSync(fd);
      } finally { fs.closeSync(fd); }
      return staged;
    }
    return realLstat.call(this, path, ...rest);
  };
  syncBuiltinESMExports();
  return {
    get staged() { return staged; },
    get reached() { return Boolean(staged) && staged.nlink === 0; },
    restore() { fs.lstatSync = realLstat; syncBuiltinESMExports(); },
  };
}
