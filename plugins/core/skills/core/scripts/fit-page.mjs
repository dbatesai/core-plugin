#!/usr/bin/env node
/**
 * fit-page.mjs — keeps a page that agents load in full within its size.
 *
 * A page over its budget has long list entries moved, word for word, into an archive file; each
 * leaves one short line behind: its checkbox and date, its bold lead or first sentence, every
 * sentence that reads like a hold, a limit or a wait on someone, its links, and a pointer (archive
 * file name plus a key). Finished [x] entries move first, then the longest, until the page is at
 * the target, which sits below the budget so small edits don't trigger another pass. A page within
 * its budget is left alone. Nothing is deleted and no model is called.
 *
 *   node fit-page.mjs <project> [--apply]                        PROJECT.md -> PROJECT-ARCHIVE.md
 *   node fit-page.mjs --memory-md <path/MEMORY.md> [--apply]     MEMORY.md  -> archive/MEMORY-ARCHIVE.md
 *
 * Without --apply it reports what would move and writes nothing.
 *
 * Never moved: headings, prose and tables, the What & Why, Critical Premises and Right now
 * sections, marker-delimited generated blocks, the memory index's generated unit list, entries
 * holding an HTML comment, and entries that already point into an archive.
 *
 * Write order: archive first, read back and checked for every moved line, then the page.
 * PROJECT.md goes through the same guards as its other writers (shared lock, refusal on an
 * unreconciled edit or a missing baseline, live recheck, atomic write, baseline re-stamp).
 *
 * Exit: 0 done or nothing to do · 1 refused · 2 bad call, unreadable or failed write · 3 link or
 * folder boundary.
 */

import { readFileSync, lstatSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync } from './fs-atomic.mjs';
import { isCliEntry } from './cli-entry.mjs';
import { logEvent, todayUTC } from './log-event.mjs';
import { readProjectCache } from './state-cache.mjs';
import { classifyProjectMdChange, findExistingBlock, recordProjectMdWrite } from './hot-section.mjs';
import { writeGuardDecision, withProjectMdWriterLock } from './lifecycle-core.mjs';
import { assertStoreBoundary, refusalExit } from './generate-summary-index.mjs';
import { PROJECT_MD_CAP_BYTES } from './compact-project.mjs';
import { ARCHIVE_FILE, ensureArchiveFile, containsWholeLines } from './demote-moves.mjs';
import { replaceIfUnchanged } from './generate-memory-index.mjs';
import { DEFAULT_MEMORY_CAP_BYTES } from './check-context-integrity.mjs';

// The lowest size any other script calls PROJECT.md over, so a fitted page is over none of them.
export const PROJECT_BUDGET_BYTES = PROJECT_MD_CAP_BYTES;
export const PROJECT_TARGET_BYTES = 60000;
// The harness drops whatever of MEMORY.md is past its load cap, so act before reaching it.
export const MEMORY_BUDGET_BYTES = Math.floor(DEFAULT_MEMORY_CAP_BYTES * 0.9);
export const MEMORY_TARGET_BYTES = Math.floor(DEFAULT_MEMORY_CAP_BYTES * 0.75);
export const MEMORY_ARCHIVE_FILE = 'MEMORY-ARCHIVE.md';
/** An entry moves only if its short line saves at least this much. */
export const MIN_SAVING_BYTES = 100;
/** A bold lead shorter than this is a label: the sentence after it is kept too. */
const LABEL_CHARS = 60;

// Sentences that hold, limit or wait on someone. Over-matching only keeps more in the page, but a
// pattern that matches ordinary reporting ("approved", "only", "is not") would keep nearly all of it.
export const HOLD_RULE = new RegExp(String.raw`\b(?:` + [
  String.raw`never|cannot|can['’]t|won['’]t|(?:do|must|may|should|shall|will) not|(?:don|mustn|shouldn)['’]t`,
  'until|unless|not yet',
  String.raw`only (?:if|when|after|with|once|by)|only \w+ (?:may|can|merges?|decides?|approves?|triggers?)`,
  String.raw`paus(?:e|es|ed)|on hold|holds?|held|blocked|pending|deferred|parked|frozen|owed|still open`,
  String.raw`wait(?:s|ed|ing)?|await(?:s|ed|ing)?`,
  String.raw`(?:need|require)s? (?:an? )?(?:yes|approval|sign-?off|permission|go-ahead|decision)`,
  String.raw`(?:need|require)s? (?:his|her|their|your|the (?:owner|user)['’]s|\w+['’]s) (?:ok|okay|yes|go|approval|decision|call|answer|input|review|check)`,
  String.raw`approval|sign-?off|go-ahead|ask(?:s)? (?:first|before)`,
  String.raw`at most|no more than|capped|limited to|limit (?:is|of)`,
  String.raw`(?:not|nothing(?: is| has)?(?: been)?) (?:approved|authori[sz]ed|allowed|verified|established|decided|merged|shipped|pushed|released|built|switche[sd]|changes)`,
  'superseded|reverted|withdrawn|expires?|deadline',
].join('|') + String.raw`)\b`, 'i');
// "needs <Name>" is a wait on that person; case matters, so it is its own pattern.
const WAITS_ON_NAME = /\b[Nn]eeds? [A-Z][a-z]+\b/;
export const readsAsHold = (sentence) => HOLD_RULE.test(sentence) || WAITS_ON_NAME.test(sentence);

// ---------- reading the page ----------

const PROTECTED_HEADING = /^(?:§\s*)?(?:what\s*(?:&|and)\s*why|critical premises|right now|top project units)\b/i;
const ITEM = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/;
const OTHER_BLOCK = /^[ \t]*(?:#{1,6}[ \t]|```|~~~|\||<!--|(?:-{3,}|\*{3,}|_{3,})[ \t]*$)/;
const HEAD = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX~-]\][ \t]+)?(?:`?\d{4}-\d{2}-\d{2}[a-z]?`?[ \t]*(?:—|–|-|:)[ \t]+)?/;
const DONE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[[xX]\]/;
const ARCHIVE_POINTER = /\(full text: `|→\s*(?:see\s+)?`?PROJECT-ARCHIVE|\]\(<?(?:\.\/)?archive\//;
const BEGIN_MARK = /^\s*<!--\s*[\w-]+:BEGIN\w*\s*-->\s*$/;
const END_MARK = /^\s*<!--\s*[\w-]+:END\w*\s*-->\s*$/;

const bytes = (s) => Buffer.byteLength(s, 'utf8');
const bare = (line) => line.replace(/\r?\n$/, '');

/** A line split into its blockquote prefix and what follows. */
function unquote(line) {
  const quote = bare(line).match(/^(?:[ \t]*>[ \t]?)*/)[0];
  const rest = bare(line).slice(quote.length);
  return { quote, depth: quote.split('>').length - 1, rest, indent: rest.match(/^[ \t]*/)[0].length };
}

/** Index after the last line of the list item starting at `i`: its own text, not its sub-items. */
function itemEnd(lines, i) {
  const first = unquote(lines[i]);
  let j = i + 1;
  while (j < lines.length) {
    const p = unquote(lines[j]);
    if (p.depth !== first.depth) break;
    if (!p.rest.trim()) {
      // A blank line continues the item only when an indented paragraph of it follows.
      let k = j + 1;
      while (k < lines.length && !unquote(lines[k]).rest.trim()) k++;
      if (k >= lines.length) break;
      const next = unquote(lines[k]);
      if (next.depth !== first.depth || next.indent <= first.indent || ITEM.test(next.rest) || OTHER_BLOCK.test(next.rest)) break;
      j = k;
      continue;
    }
    if (ITEM.test(p.rest) || OTHER_BLOCK.test(p.rest)) break;
    j++;
  }
  return j;
}

/** The list entries that may move, with the section each sits in. */
function movableEntries(lines) {
  const entries = [];
  let section = '';
  let fence = null;
  let comment = false;
  let generated = false;
  let protectedLevel = 0;
  let i = 0;
  if (lines.length && bare(lines[0]).replace(/^\uFEFF/, '') === '---') {
    const close = lines.findIndex((l, n) => n > 0 && bare(l) === '---');
    if (close > 0) i = close + 1;
  }
  for (; i < lines.length; i++) {
    const { rest } = unquote(lines[i].replace(/^\uFEFF/, ''));
    if (fence) { if (rest.trim().startsWith(fence)) fence = null; continue; }
    if (comment) { if (rest.includes('-->')) comment = false; continue; }
    const opens = rest.match(/^\s*(```|~~~)/);
    if (opens) { fence = opens[1]; continue; }
    if (BEGIN_MARK.test(rest)) { generated = true; continue; }
    if (END_MARK.test(rest)) { generated = false; continue; }
    if (/^\s*<!--/.test(rest) && !rest.includes('-->')) { comment = true; continue; }
    if (generated) continue;
    const heading = rest.match(/^(#{1,6})[ \t]+(.*?)\s*$/);
    if (heading) {
      const level = heading[1].length;
      if (protectedLevel && level <= protectedLevel) protectedLevel = 0;
      if (!protectedLevel && PROTECTED_HEADING.test(heading[2].replace(/\*/g, ''))) protectedLevel = level;
      section = heading[2];
      continue;
    }
    if (protectedLevel || !ITEM.test(rest)) continue;
    const end = itemEnd(lines, i);
    const block = lines.slice(i, end).join('');
    if (block.lastIndexOf('<!--') > block.lastIndexOf('-->')) comment = true;
    if (!block.includes('<!--') && !ARCHIVE_POINTER.test(block)) entries.push({ start: i, end, block, section });
    i = end - 1;
  }
  return entries;
}

// ---------- the short line ----------

function sentences(text) {
  // Code spans and link targets are masked so a full stop inside one never splits a sentence.
  const held = [];
  const masked = text.replace(/`[^`]*`|\[\[[^\]]*\]\]|\]\([^)]*\)/g, (m) => `\u0000${held.push(m) - 1}\u0000`);
  return masked
    .split(/(?<=[.!?][*_)"'”]{0,3})(?<!\b(?:e\.g|i\.e|vs|cf|approx)\.)\s+(?=[A-Z0-9*_[("“`\u0000])/)
    .map((s) => s.replace(/\u0000(\d+)\u0000/g, (_, n) => held[Number(n)]).trim())
    .filter(Boolean);
}

/** Drop bold marks a sentence split left unpaired. */
const balanced = (s) => ((s.split('**').length - 1) % 2 ? s.replaceAll('**', '') : s);

function linksIn(text) {
  const found = text.match(/\[\[[^\]]+\]\]|\[[^\]]*\]\((?:<[^>]*>|(?:[^()]|\([^()]*\))*)\)|\*Backed by[^*]*\*|`[^`]+`|https?:\/\/[^\s)>\]`]+/g) || [];
  // A backticked span counts when it looks like a repo path, not a slash command or a code word.
  return [...new Set(found)].filter((l) => !l.startsWith('`')
    || (l.includes('/') && !/^`\/[\w:-]+`$/.test(l)) || /\.(?:md|mjs|cjs|js|ts|json|jsonl|py|sh|html|ya?ml|toml|txt|csv)\b/i.test(l));
}

export function entryKey(block) {
  return 'FP-' + createHash('sha256').update(block.replace(/\r\n/g, '\n').trimEnd()).digest('hex').slice(0, 10);
}

/** The line left in the page for `block`, or null when there is nothing to lead it with. */
export function shortLine(block, archiveName, key) {
  const lines = block.split('\n').filter((l) => l.trim());
  const first = unquote(lines[0]);
  const head = first.rest.match(HEAD)?.[0];
  if (!head) return null;
  const body = [first.rest.slice(head.length), ...lines.slice(1).map((l) => unquote(l).rest)]
    .map((s) => s.trim()).filter(Boolean).join(' ');
  const bold = body.match(/^(?:~~)?\*\*(?:(?!\*\*).)+\*\*(?:~~)?/)?.[0];
  const all = bold ? sentences(body.slice(bold.length)) : sentences(body);
  let lead = bold || balanced(all.shift() || '');
  if (bold && bold.length < LABEL_CHARS && all.length) lead = `${bold} ${balanced(all.shift())}`;
  if (!lead) return null;
  const holds = all.filter(readsAsHold).map(balanced);
  // Punctuation that followed the bold lead stays against it.
  const kept = [lead, ...holds].join(' ').replace(/^((?:~~)?\*\*(?:(?!\*\*).)+\*\*(?:~~)?) (?=[:,;.])/, '$1');
  const links = linksIn(body).filter((l) => !kept.includes(l));
  const eol = block.endsWith('\r\n') ? '\r\n' : block.endsWith('\n') ? '\n' : '';
  return `${first.quote}${head}${[kept, ...links].join(' ')} (full text: \`${archiveName}\` ${key})${eol}`;
}

// ---------- the plan ----------

/**
 * What would move and what the page becomes. Lines keep their own endings; only moved entries
 * change.
 */
export function planFit(text, { archiveName, budget, target }) {
  const before = bytes(text);
  if (before <= budget) return { before, after: before, budget, target, moves: [], text };
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) || [];
  const candidates = movableEntries(lines)
    .map((e) => {
      const key = entryKey(e.block);
      const short = shortLine(e.block, archiveName, key);
      return { ...e, key, short, done: DONE.test(unquote(lines[e.start]).rest), size: bytes(e.block) };
    })
    .filter((e) => e.short && e.size - bytes(e.short) >= MIN_SAVING_BYTES)
    .sort((a, b) => (b.done - a.done) || (b.size - a.size) || (a.start - b.start));
  const moves = [];
  let after = before;
  for (const c of candidates) {
    if (after <= target) break;
    moves.push(c);
    after -= c.size - bytes(c.short);
  }
  for (const m of [...moves].sort((a, b) => b.start - a.start)) lines.splice(m.start, m.end - m.start, m.short);
  return { before, after, budget, target, moves, text: lines.join('') };
}

// ---------- files ----------

/** A page read as UTF-8, refused when rewriting it as UTF-8 would change bytes it didn't move. */
function readPage(path) {
  const raw = readFileSync(path);
  const text = raw.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(raw)) throw new Error(`${path} is not valid UTF-8; left as it was`);
  return text;
}

function isLink(path) {
  try { return lstatSync(path).isSymbolicLink(); } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

/** Append the moved entries to the archive, then read it back. Throws unless every one is there. */
function archiveEntries(path, moves, { today, writeArchive }) {
  let old = Buffer.alloc(0);
  try { old = readFileSync(path); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const have = old.toString('utf8');
  const seen = new Set();
  const fresh = moves.filter((m) => {
    if (seen.has(m.key)) return false;
    seen.add(m.key);
    return !containsWholeLines(have, bare(m.block));
  });
  if (fresh.length) {
    const eol = moves[0].block.endsWith('\r\n') ? '\r\n' : '\n';
    const parts = [have && !have.endsWith('\n') ? eol : '', `${eol}## Moved by the size rule, ${today}${eol}`];
    for (const m of fresh) {
      parts.push(`${eol}### ${m.key}${m.section ? ` (from §${m.section.replace(/^§/, '')})` : ''}${eol}${eol}`, bare(m.block), eol);
    }
    mkdirSync(dirname(path), { recursive: true });
    writeArchive(path, Buffer.concat([old, Buffer.from(parts.join(''), 'utf8')]));
  }
  const written = readFileSync(path, 'utf8');
  const missing = moves.filter((m) => !containsWholeLines(written, bare(m.block)));
  if (missing.length) {
    throw new Error(`${path} does not hold ${missing.length} of the moved entries word for word; the page was left as it was`);
  }
}

// ---------- PROJECT.md ----------

export function fitProject(projectDir, {
  apply = false, budget = PROJECT_BUDGET_BYTES, target = PROJECT_TARGET_BYTES,
  today = todayUTC(), writeArchive = atomicWriteFileSync,
} = {}) {
  const root = resolve(projectDir);
  assertStoreBoundary(root, { synthesis: true });
  const page = join(root, 'PROJECT.md');
  const text = readPage(page);
  // A malformed generated block is refused by every PROJECT.md writer: nothing is guessed at.
  if (!findExistingBlock(text).ok) {
    return { status: 'refused', reason: 'malformed-hot-markers', before: bytes(text), after: bytes(text), budget, target, moves: [] };
  }
  const plan = planFit(text, { archiveName: ARCHIVE_FILE, budget, target });
  if (!plan.moves.length) return { status: 'unchanged', ...plan };
  if (!apply) return { status: 'dry-run', ...plan };

  const result = { status: 'written', ...plan };
  const refuse = (reason) => Object.assign(result, { status: 'refused', reason, after: plan.before });
  withProjectMdWriterLock(root, () => {
    const live = readPage(page);
    const cachedStamp = readProjectCache(root).files[page];
    const decision = writeGuardDecision({ cachedStamp, classification: classifyProjectMdChange(cachedStamp, live) });
    if (!decision.proceed) return refuse(`pending-edit (${decision.classification})`);
    if (live !== text) return refuse('stale-preimage');
    ensureArchiveFile(root);
    archiveEntries(join(root, ARCHIVE_FILE), plan.moves, { today, writeArchive });
    if (readPage(page) !== text) return refuse('stale-preimage');
    atomicWriteFileSync(page, plan.text);
    const stamp = recordProjectMdWrite(page, { written: plan.text });
    if (stamp && stamp.stamped === false) result.attribution = stamp;
  });
  logEvent(root, 'hygiene-log.jsonl', result.status === 'refused'
    ? { kind: 'fit-page-refused', reason: result.reason }
    : { kind: 'fit-page', before_bytes: result.before, after_bytes: result.after, moved: result.moves.length });
  return result;
}

// ---------- MEMORY.md ----------

export function fitMemory(memoryPath, {
  apply = false, budget = MEMORY_BUDGET_BYTES, target = MEMORY_TARGET_BYTES,
  today = todayUTC(), writeArchive = atomicWriteFileSync, beforeWrite = null,
} = {}) {
  const page = resolve(memoryPath);
  if (basename(page).toLowerCase() !== 'memory.md') throw new Error(`--memory-md takes a MEMORY.md file, not ${basename(page)}`);
  const archiveDir = join(dirname(page), 'archive');
  const archive = join(archiveDir, MEMORY_ARCHIVE_FILE);
  for (const p of [page, archiveDir, archive]) {
    if (isLink(p)) return { status: 'refused', reason: `${p} is a link`, moves: [] };
  }
  readPage(page);
  let plan;
  const { status } = replaceIfUnchanged(page, (text) => {
    plan = planFit(text, { archiveName: `archive/${MEMORY_ARCHIVE_FILE}`, budget, target });
    if (apply && plan.moves.length) archiveEntries(archive, plan.moves, { today, writeArchive });
    return plan.text;
  }, { dryRun: !apply, beforeWrite });
  if (status === 'changing') return { ...plan, status: 'refused', reason: 'the file kept changing', after: plan.before };
  return { ...plan, status: status === 'current' ? 'unchanged' : status };
}

// ---------- CLI ----------

const USAGE = 'usage: fit-page.mjs <project> [--apply]  |  fit-page.mjs --memory-md <path/MEMORY.md> [--apply]\n';

export function main(argv) {
  let apply = false;
  let memoryMd = null;
  let project = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') apply = true;
    else if (a === '--memory-md' && argv[i + 1] && !argv[i + 1].startsWith('--')) memoryMd = argv[++i];
    else if (!a.startsWith('--') && project === null) project = a;
    else { process.stderr.write(USAGE); return 2; }
  }
  if ((project === null) === (memoryMd === null)) { process.stderr.write(USAGE); return 2; }

  let r;
  try { r = memoryMd ? fitMemory(memoryMd, { apply }) : fitProject(project, { apply }); }
  catch (e) {
    if (e?.code === 'STORE_OUTSIDE_ROOT' || e?.code === 'STORE_BOUNDARY_UNVERIFIED') return refusalExit(e);
    process.stderr.write(`fit-page: ${e.message}\n`);
    return 2;
  }

  const name = memoryMd ? 'MEMORY.md' : 'PROJECT.md';
  const archive = memoryMd ? `archive/${MEMORY_ARCHIVE_FILE}` : ARCHIVE_FILE;
  if (r.status === 'refused') {
    process.stderr.write(`fit-page: refused (${r.reason}); ${name} was left as it was.\n`);
    return 1;
  }
  if (r.before <= r.budget) {
    process.stdout.write(`${name}: ${r.before} bytes, within ${r.budget}; nothing to do.\n`);
    return 0;
  }
  const verb = r.status === 'dry-run' ? 'would move' : 'moved';
  process.stdout.write(`${name}: ${r.before} -> ${r.after} bytes; ${verb} ${r.moves.length} entries to ${archive} (budget ${r.budget}, target ${r.target}).\n`);
  if (r.after > r.budget) {
    process.stdout.write(`${name} is still over budget: what remains is headings, prose, protected sections and entries too short to move.\n`);
  }
  if (r.attribution) {
    process.stderr.write(`fit-page: WROTE PROJECT.md but the authorship stamp failed (${r.attribution.outcome}: ${r.attribution.reason}); recovery is required before the next write.\n`);
    return 1;
  }
  return 0;
}

if (isCliEntry(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
