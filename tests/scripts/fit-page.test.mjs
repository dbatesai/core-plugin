import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, symlinkSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  fitProject, fitMemory, shortLine, HOLD_RULE, PROJECT_BUDGET_BYTES, PROJECT_TARGET_BYTES,
  MEMORY_BUDGET_BYTES, MEMORY_TARGET_BYTES,
} from '../../plugins/core/skills/core/scripts/fit-page.mjs';
import { PROJECT_MD_CAP_BYTES, SOFT_TARGET_BYTES } from '../../plugins/core/skills/core/scripts/compact-project.mjs';
import { DEFAULT_MEMORY_CAP_BYTES } from '../../plugins/core/skills/core/scripts/check-context-integrity.mjs';
import { stampCreatedBaseline } from '../../plugins/core/skills/core/scripts/lifecycle-detect.mjs';
import { readProjectCache } from '../../plugins/core/skills/core/scripts/state-cache.mjs';
import { classifyProjectMdChange } from '../../plugins/core/skills/core/scripts/hot-section.mjs';

import { demoteMoves } from '../../plugins/core/skills/core/scripts/demote-moves.mjs';
import { symlinkCapable } from './trusted-test-tmp.mjs';

const SCRIPT = fileURLToPath(new URL('../../plugins/core/skills/core/scripts/fit-page.mjs', import.meta.url));
const SMALL = { budget: 3000, target: 1500 };
const filler = (tag, n = 8) => Array.from({ length: n }, (_, i) => `Detail ${tag} number ${i} about what happened on that run.`).join(' ');

const HOLD = 'Nothing ships until the second review is in.';
const WAIT = 'The release is waiting on the owner.';
const LINKS = ['[[obs-alpha-capture]]', '[the report](docs/report.md)', '`_outputs/2026-01-02/notes.md`'];

function projectPage() {
  return [
    '# Demo — Project Synthesis',
    '',
    '<!-- HOT-SECTION:BEGIN -->',
    '## Right now',
    '',
    `- Hot line that stays. ${filler('hot')}`,
    '<!-- HOT-SECTION:END -->',
    '',
    '## What & Why',
    '',
    `- Why line that stays. ${filler('why')}`,
    '',
    '## Critical Premises',
    '',
    '### Sub-rule',
    '',
    `- Premise line that stays. ${filler('premise')}`,
    '',
    '## State',
    '',
    `- **State lead.** ${filler('state')} ${HOLD} ${filler('more', 3)} ${WAIT} See ${LINKS.join(' and ')}.`,
    `- A plain first sentence leads this one. ${filler('plain')}`,
    '',
    '## Moves',
    '',
    `- [ ] \`2026-01-03\` — **Open item.** ${filler('open', 14)}`,
    `  - **Nested item.** ${filler('nested')}`,
    `- [x] **Finished item.** ${filler('done', 6)}`,
    `- [ ] **Wrapped item.** ${filler('wrap', 4)}`,
    `  continuation of the wrapped item. ${filler('wrap2', 4)}`,
    `- Already moved. ${filler('old')} (full text: \`PROJECT-ARCHIVE.md\` F-1)`,
    '',
    '```',
    `- fenced example. ${filler('fence')}`,
    '```',
    '',
    '## Notes',
    '',
    `Prose paragraph that is not a list entry. ${filler('prose')}`,
    '',
  ].join('\n');
}

/** Temp project whose PROJECT.md carries a CORE baseline, as a render leaves it. */
function project(text = projectPage(), { stamp = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fit-page-'));
  mkdirSync(join(dir, '_memories'), { recursive: true });
  writeFileSync(join(dir, 'PROJECT.md'), text);
  if (stamp) stampCreatedBaseline(dir, join(dir, 'PROJECT.md'), { kind: 'project' });
  return dir;
}
const page = (dir) => readFileSync(join(dir, 'PROJECT.md'), 'utf8');
const archive = (dir) => readFileSync(join(dir, 'PROJECT-ARCHIVE.md'), 'utf8');
const lineWith = (text, needle) => text.split('\n').find((l) => l.includes(needle));
const archivedLines = (dir) => new Set(archive(dir).split('\n').map((l) => l.replace(/\r$/, '')));

test('the trigger sits at or below every size a shipped check calls over, and each target below its trigger', () => {
  assert.ok(PROJECT_BUDGET_BYTES <= Math.min(PROJECT_MD_CAP_BYTES, SOFT_TARGET_BYTES));
  assert.ok(PROJECT_TARGET_BYTES < PROJECT_BUDGET_BYTES);
  assert.ok(MEMORY_BUDGET_BYTES < DEFAULT_MEMORY_CAP_BYTES);
  assert.ok(MEMORY_TARGET_BYTES < MEMORY_BUDGET_BYTES);
});

test('nothing is lost: every line gone from the page is in the archive word for word', () => {
  const dir = project();
  const before = page(dir);
  const r = fitProject(dir, { apply: true, ...SMALL });
  assert.equal(r.status, 'written');
  assert.ok(r.after < r.before);
  assert.equal(Buffer.byteLength(page(dir)), r.after);
  const kept = new Set(page(dir).split('\n'));
  const removed = before.split('\n').filter((l) => !kept.has(l));
  assert.ok(removed.length >= 5);
  const archived = archivedLines(dir);
  for (const line of removed) assert.ok(archived.has(line), `missing from the archive: ${line.slice(0, 60)}`);
});

test('the short line keeps date, checkbox, lead, hold and wait sentences, links and a keyed pointer', () => {
  const dir = project();
  fitProject(dir, { apply: true, budget: 3000, target: 0 });
  const state = lineWith(page(dir), '**State lead.**');
  for (const part of [HOLD, WAIT, ...LINKS]) assert.ok(state.includes(part), `lost: ${part}`);
  assert.ok(!state.includes('number 3 about'), 'ordinary detail leaves the page');
  const key = state.match(/\(full text: `PROJECT-ARCHIVE\.md` (FP-[0-9a-f]{10})\)$/)?.[1];
  assert.ok(key, state);
  assert.ok(archive(dir).includes(`### ${key} (from §State)`));
  assert.ok(lineWith(page(dir), '**Open item.**').startsWith('- [ ] `2026-01-03` — **Open item.**'));
  assert.ok(lineWith(page(dir), '**Nested item.**').startsWith('  - **Nested item.**'), 'indent kept');
  assert.ok(lineWith(page(dir), 'A plain first sentence leads this one.').startsWith('- A plain first sentence'));
  assert.ok(!page(dir).includes('continuation of the wrapped item'), 'a wrapped entry moves whole');
  assert.ok(archivedLines(dir).has(lineWith(projectPage(), 'continuation of the wrapped item')));
});

test('headings, hot block, protected sections, fences, prose and archive pointers are untouched', () => {
  const dir = project();
  fitProject(dir, { apply: true, budget: 3000, target: 0 });
  const after = page(dir);
  for (const needle of ['Hot line that stays.', 'Why line that stays.', 'Premise line that stays.',
    'Already moved.', 'fenced example.', 'Prose paragraph']) {
    assert.equal(lineWith(after, needle), lineWith(projectPage(), needle), needle);
  }
  const headings = (t) => t.split('\n').filter((l) => /^#|^<!--/.test(l));
  assert.deepEqual(headings(after), headings(projectPage()));
});

test('a finished item moves before a longer open one', () => {
  const dir = project();
  const size = Buffer.byteLength(page(dir));
  const r = fitProject(dir, { apply: true, budget: size - 1, target: size - 1 });
  assert.equal(r.moves.length, 1);
  assert.ok(r.moves[0].block.includes('**Finished item.**'));
});

test('within budget is a no-op, and so is a dry run over budget', () => {
  const dir = project();
  const before = page(dir);
  assert.equal(fitProject(dir, { apply: true }).status, 'unchanged');
  assert.equal(fitProject(dir, { ...SMALL }).status, 'dry-run');
  assert.equal(page(dir), before);
  assert.ok(!existsSync(join(dir, 'PROJECT-ARCHIVE.md')));
});

test('a second run changes nothing, and a later pass never re-shortens a short line', () => {
  const dir = project();
  fitProject(dir, { apply: true, budget: 3000, target: 0 });
  const once = page(dir);
  const archiveOnce = archive(dir);
  assert.equal(fitProject(dir, { apply: true, budget: 3000, target: 0 }).status, 'unchanged');
  assert.equal(page(dir), once);
  assert.equal(archive(dir), archiveOnce);
  const grown = `${once}\n## Later\n\n- **New entry.** ${filler('new', 20)}\n`;
  writeFileSync(join(dir, 'PROJECT.md'), grown);
  stampCreatedBaseline(dir, join(dir, 'PROJECT.md'), { kind: 'project' });
  const r = fitProject(dir, { apply: true, budget: 1000, target: 0 });
  assert.equal(r.moves.length, 1);
  assert.equal(page(dir).match(/\(full text: `[^`]+` FP-[0-9a-f]{10}\)/g).length, once.match(/\(full text: `[^`]+` FP-/g).length + 1);
});

test('the write is re-stamped, so the next writer does not read it as a user edit', () => {
  const dir = project();
  fitProject(dir, { apply: true, ...SMALL });
  const stamp = readProjectCache(dir).files[join(dir, 'PROJECT.md')];
  assert.equal(classifyProjectMdChange(stamp, page(dir)), 'hot-block-only');
});

test('a pending user edit is refused and neither file changes', () => {
  const dir = project();
  const edited = page(dir).replace('## Notes', '## Notes\n\n- A line the user typed.');
  writeFileSync(join(dir, 'PROJECT.md'), edited);
  const r = fitProject(dir, { apply: true, ...SMALL });
  assert.equal(r.status, 'refused');
  assert.match(r.reason, /pending-edit \(outside-changed\)/);
  assert.equal(page(dir), edited);
  assert.ok(!existsSync(join(dir, 'PROJECT-ARCHIVE.md')));
});

test('a page with no baseline is refused', () => {
  const dir = project(projectPage(), { stamp: false });
  const r = fitProject(dir, { apply: true, ...SMALL });
  assert.match(r.reason, /no-baseline/);
  assert.equal(page(dir), projectPage());
  assert.ok(!existsSync(join(dir, 'PROJECT-ARCHIVE.md')));
});

test('malformed hot-section markers are refused', () => {
  const text = projectPage().replace('<!-- HOT-SECTION:END -->\n', '');
  const dir = project(text);
  assert.equal(fitProject(dir, { apply: true, ...SMALL }).reason, 'malformed-hot-markers');
  assert.equal(page(dir), text);
});

test('a failed or wrong archive write leaves the page untouched', () => {
  for (const [writeArchive, expected] of [
    [() => { throw new Error('disk full'); }, /disk full/],
    [(p, data) => writeFileSync(p, data.subarray(0, data.length - 200)), /word for word/],
    [() => {}, /word for word/],
  ]) {
    const dir = project();
    assert.throws(() => fitProject(dir, { apply: true, ...SMALL, writeArchive }), expected);
    assert.equal(page(dir), projectPage());
  }
});

test('an existing archive keeps its bytes and an entry already in it is not appended twice', () => {
  const dir = project();
  const block = lineWith(projectPage(), '**Finished item.**');
  writeFileSync(join(dir, 'PROJECT-ARCHIVE.md'), `# Old archive\n\n${block}\n`);
  fitProject(dir, { apply: true, budget: 3000, target: 0 });
  assert.ok(archive(dir).startsWith(`# Old archive\n\n${block}\n`));
  assert.equal(archive(dir).split(block).length, 2);
});

test('a page edited while the archive was being written is refused and keeps the edit', () => {
  const dir = project();
  const edited = `${projectPage()}- Typed during the pass.\n`;
  const r = fitProject(dir, {
    apply: true, ...SMALL,
    writeArchive: (path, data) => { writeFileSync(path, data); writeFileSync(join(dir, 'PROJECT.md'), edited); },
  });
  assert.equal(r.status, 'refused');
  assert.equal(r.reason, 'stale-preimage');
  assert.equal(page(dir), edited);
});

test('a finished short line later demoted by demote-moves still leads to its full text', () => {
  const text = `# Demo\n\n## Moves\n\n- [x] **Finished 2026-01-02.** ${filler('old', 8)}\n`;
  const dir = project(text);
  const [move] = fitProject(dir, { apply: true, budget: 100, target: 0 }).moves;
  assert.equal(demoteMoves(dir, { today: '2026-06-02' }).demoted, 1);
  assert.ok(!page(dir).includes(move.key), 'the short line left the page');
  assert.ok(archive(dir).includes(move.short.trimEnd()), 'and went to the archive with its key');
  assert.ok(archive(dir).includes(`### ${move.key}`) && archive(dir).includes(move.block.trimEnd()));
});

test('CRLF endings are preserved in the page and the archive', () => {
  const dir = project(projectPage().replace(/\n/g, '\r\n'));
  const r = fitProject(dir, { apply: true, budget: 3000, target: 0 });
  assert.equal(r.status, 'written');
  assert.ok(!/(?<!\r)\n/.test(page(dir)), 'no bare LF in the page');
  const moved = archive(dir).slice(archive(dir).indexOf('## Moved by the size rule'));
  assert.ok(!/(?<!\r)\n/.test(moved), 'no bare LF in what was appended');
});

test('abbreviations and code spans do not cut a hold sentence apart', () => {
  const line = `- **A lead that is long enough to stand on its own as the headline of it.** ${filler('x', 3)} Do not run tools, e.g. The \`sync. Now\` step, on a live project.\n`;
  const short = shortLine(line, 'A.md', 'K');
  assert.ok(short.includes('Do not run tools, e.g. The `sync. Now` step, on a live project.'), short);
});

test('holds, limits and waits are recognised however they are worded', () => {
  for (const s of [
    "The plan isn't approved.", "The build hasn’t shipped.", 'It needs his answer first.', 'Needs her sign-off.',
    'Windows runs are allowed (tests only).', 'Stop the loop on a low disk.', "Nothing runs without the owner's yes.",
    'Requires a second reader.', 'The owner has not answered the review questions.', 'Nothing is designed or built yet.',
    'No replies yet.', 'The slice is explained and undecided.', 'Ask first.', 'It waits on the other seat.',
    'Never merge it.', 'Held at that commit.', 'The release is blocked.', 'Do this unless the disk is full.',
    'The reviewer must run it.', 'Moving computers is not the goal.', 'At most twenty sessions.',
    "What follows is the owner's call.", 'It is up to the owner.',
  ]) assert.ok(HOLD_RULE.test(s), `missed: ${s}`);
  for (const s of [
    'The suite passed on both machines.', 'The page was rebuilt that evening.', 'Notable changes are listed.',
    'The knot was untied.', 'Two files moved into the folder.',
  ]) assert.ok(!HOLD_RULE.test(s), `over-matched: ${s}`);
});

test('every link form survives, including one written inside backticks', () => {
  const links = ['`[[obs-inside-ticks]]`', '[[obs-bare]]', '[a page](docs/a (1).md)', 'https://example.com/x', '`src/run.mjs`', '*Backed by [[dc-1-backing]]*'];
  const block = `- **A lead long enough to be a headline for this entry.** ${filler('l', 4)} See ${links.join(' then ')} there.\n`;
  const short = shortLine(block, 'A.md', 'K');
  for (const link of links) assert.ok(short.includes(link.replace(/^`(\[\[.*\]\])`$/, '$1')), `lost ${link}: ${short}`);
});

// ---------- MEMORY.md ----------

function memoryPage() {
  return [
    '# Index',
    '',
    '## Recent activity',
    '',
    `- **Tuesday**: ${filler('tue')} Do not launch before the check. \`_summaries/summary-2026-01-02.md\``,
    `- [Older sessions](archive/older.md) ${filler('pointer')}`,
    '',
    '## Top project units (refreshed from priority.mjs --top 15, 2026-01-02)',
    '',
    `- [obs-a](_memories/obs-a.md) — ${filler('unit')}`,
    '',
    '## Pointers',
    '',
    `- [Git hang](reference_git_hang.md) — short hook. ${filler('ref')}`,
    '',
  ].join('\n');
}

function memory(text = memoryPage()) {
  const dir = mkdtempSync(join(tmpdir(), 'fit-memory-'));
  const path = join(dir, 'MEMORY.md');
  writeFileSync(path, text);
  return { dir, path, archive: join(dir, 'archive', 'MEMORY-ARCHIVE.md') };
}

test('MEMORY.md: long entries move under archive/, the unit list and pointers stay', () => {
  const m = memory();
  const r = fitMemory(m.path, { apply: true, budget: 1000, target: 0 });
  assert.equal(r.status, 'written');
  assert.equal(r.moves.length, 2);
  const after = readFileSync(m.path, 'utf8');
  for (const needle of ['[Older sessions]', '[obs-a]', '## Top project units']) {
    assert.equal(lineWith(after, needle), lineWith(memoryPage(), needle), needle);
  }
  const day = lineWith(after, '**Tuesday**');
  assert.ok(day.startsWith('- **Tuesday** Do not launch before the check.'), day);
  assert.ok(day.includes('Do not launch before the check.') && day.includes('`_summaries/summary-2026-01-02.md`'));
  assert.match(day, /\(full text: `archive\/MEMORY-ARCHIVE\.md` FP-/);
  const archived = new Set(readFileSync(m.archive, 'utf8').split('\n'));
  for (const needle of ['**Tuesday**', '[Git hang]']) assert.ok(archived.has(lineWith(memoryPage(), needle)), needle);
  assert.equal(fitMemory(m.path, { apply: true, budget: 1000, target: 0 }).status, 'unchanged');
});

test('MEMORY.md: within budget and dry run write nothing', () => {
  const m = memory();
  assert.equal(fitMemory(m.path, { apply: true }).status, 'unchanged');
  assert.equal(fitMemory(m.path, { budget: 1000, target: 0 }).status, 'dry-run');
  assert.equal(readFileSync(m.path, 'utf8'), memoryPage());
  assert.ok(!existsSync(join(m.dir, 'archive')));
});

test('MEMORY.md: an archive that cannot be written leaves the page untouched', () => {
  const m = memory();
  writeFileSync(join(m.dir, 'archive'), 'a file where the folder should be');
  assert.throws(() => fitMemory(m.path, { apply: true, budget: 1000, target: 0 }));
  assert.equal(readFileSync(m.path, 'utf8'), memoryPage());
});

test('MEMORY.md: an entry written by someone else during the pass survives', () => {
  const m = memory();
  const added = '- A line another writer added.\n';
  const r = fitMemory(m.path, {
    apply: true, budget: 1000, target: 0,
    beforeWrite: (attempt) => { if (!attempt) writeFileSync(m.path, memoryPage() + added); },
  });
  assert.equal(r.status, 'written');
  assert.ok(readFileSync(m.path, 'utf8').includes(added));
});

test('MEMORY.md: a linked page or archive is refused', { skip: !symlinkCapable() }, () => {
  const real = memory();
  const elsewhere = mkdtempSync(join(tmpdir(), 'fit-outside-'));
  symlinkSync(elsewhere, join(real.dir, 'archive'), 'dir');
  assert.equal(fitMemory(real.path, { apply: true, budget: 1000, target: 0 }).status, 'refused');
  assert.equal(readFileSync(real.path, 'utf8'), memoryPage());
  assert.deepEqual(readdirSync(elsewhere), []);
  const linked = mkdtempSync(join(tmpdir(), 'fit-linked-'));
  symlinkSync(real.path, join(linked, 'MEMORY.md'), 'file');
  assert.equal(fitMemory(join(linked, 'MEMORY.md'), { apply: true, budget: 1000, target: 0 }).status, 'refused');
});

test('MEMORY.md: a file that changes on every attempt is refused and left as the other writer had it', () => {
  const m = memory();
  const r = fitMemory(m.path, {
    apply: true, budget: 1000, target: 0,
    beforeWrite: (attempt) => writeFileSync(m.path, `${memoryPage()}- Write ${attempt}.\n`),
  });
  assert.equal(r.status, 'refused');
  assert.equal(readFileSync(m.path, 'utf8'), `${memoryPage()}- Write 2.\n`);
});

test('CLI: a linked archive is refused with exit 3 before anything is written', { skip: !symlinkCapable() }, () => {
  const dir = project();
  const outside = join(mkdtempSync(join(tmpdir(), 'fit-outside-')), 'other.md');
  writeFileSync(outside, 'not ours\n');
  symlinkSync(outside, join(dir, 'PROJECT-ARCHIVE.md'), 'file');
  const run = spawnSync(process.execPath, [SCRIPT, dir, '--apply'], { encoding: 'utf8' });
  assert.equal(run.status, 3, run.stderr);
  assert.equal(page(dir), projectPage());
  assert.equal(readFileSync(outside, 'utf8'), 'not ours\n');
});

test('MEMORY.md: any other file name is refused, and bytes that are not UTF-8 are left alone', () => {
  const m = memory();
  assert.throws(() => fitMemory(join(m.dir, 'CLAUDE.md')), /takes a MEMORY\.md/);
  const raw = Buffer.concat([Buffer.from(memoryPage()), Buffer.from([0xff, 0xfe, 0x0a])]);
  writeFileSync(m.path, raw);
  assert.throws(() => fitMemory(m.path, { apply: true, budget: 1000, target: 0 }), /not valid UTF-8/);
  assert.ok(readFileSync(m.path).equals(raw));
});

// ---------- CLI ----------

test('CLI: dry run by default, --apply writes, a refusal exits 1, a bad call exits 2', () => {
  const big = `${projectPage()}\n## Extra\n\n${Array.from({ length: 160 }, (_, i) => `- **Entry ${i}.** ${filler(`e${i}`)}`).join('\n')}\n`;
  const dir = project(big);
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  const dry = run(dir);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /would move \d+ entries/);
  assert.equal(page(dir), big);
  const applied = run(dir, '--apply');
  assert.equal(applied.status, 0, applied.stderr);
  assert.ok(Buffer.byteLength(page(dir)) <= PROJECT_TARGET_BYTES);
  assert.match(run(dir).stdout, /nothing to do/);
  writeFileSync(join(dir, 'PROJECT.md'), big);
  const refused = run(dir, '--apply');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /refused/);
  assert.equal(run().status, 2);
  assert.equal(run(dir, '--aply').status, 2);
  rmSync(dir, { recursive: true, force: true });
});
