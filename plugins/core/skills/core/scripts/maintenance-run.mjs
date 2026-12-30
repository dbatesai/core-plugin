/**
 * maintenance-run.mjs — narrated, cadence-ledgered mechanical memory maintenance.
 *
 * The mechanical half of memory upkeep, separated from the judgment half (graduation,
 * retire calls) that stays in /process-memory. Runs the cheap deterministic ops —
 * index regeneration, summary-index freshness, ghost-duplicate reporting, PROJECT.md
 * cap check — gated on a durable signature so it only does work when the units actually
 * changed since last run. Records what ran in <store>/_memories/_maintenance-state.json
 * (the cadence ledger), and returns a narration string so the run is VISIBLE, never
 * silent (honors visible-continuous-curation). This is NOT a per-turn Stop hook: maintenance
 * is ledger-first — observe real cadence, then decide whether unattended runs are
 * warranted. Autonomous/unattended operation is gated behind the preconditions in
 * hygiene.md §"Autonomous maintenance" (deterministic clear-cut gate, kill switch,
 * per-change audit log) and is deliberately not built here.
 *
 * Ships with the plugin by convention; .mjs (Node.js) only.
 *
 * CLI: node maintenance-run.mjs <projectPath> [--json] [--dry-run]
 */

import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { atomicWriteFileSync } from './fs-atomic.mjs';
import { buildIndex as buildUnitIndex } from './generate-unit-index.mjs';
import { generateSummaryIndex, computeSourceSignature, assertStoreBoundary } from './generate-summary-index.mjs';
import { hashText, stampFiles, stampNeedsRecovery, stampRecoveryMessage } from './state-cache.mjs';
import { purgeTurnCapture } from './turn-capture.mjs';
import { resolveStoragePath, metricsEnabled } from './log-event.mjs';
import { shouldComputeScorecard, computeScorecard, appendScorecard } from './scorecard.mjs';
import { judgeUnjudgedTurns } from './hindsight-judge.mjs';
import { TRIPWIRE_THRESHOLDS } from './metrics-tripwires.mjs';
import { shouldAuthorFreshRound, markAutoAuthorTriggered } from './self-test-round.mjs';
import { regradeNewestRound } from './self-test-round.mjs';
import { isCliEntry } from './cli-entry.mjs';
import { ensureStoreIgnores, trackedGenerated, STORE_IGNORES, PROJECT_IGNORES } from './store-ignores.mjs';

// Matches compact-project.mjs SOFT_TARGET_BYTES — the soft cap PROJECT.md should stay under.
export const PROJECT_SOFT_CAP_BYTES = 70000;

// Find `<name> 2.md` cloud-sync conflict duplicates that exactly match their original.
// REPORT ONLY: CORE never deletes user data unattended. A person removes a duplicate, or
// a later explicit, bounded command does (path assertions and a receipt). A duplicate that
// differs from its original is a real divergence and is not listed here at all.
function findGhostDuplicates(memoriesDir) {
  const found = [];
  let entries;
  try { entries = readdirSync(memoriesDir); } catch { return found; }
  for (const name of entries) {
    if (!/ 2\.md$/.test(name)) continue;
    const ghost = join(memoriesDir, name);
    const original = join(memoriesDir, name.replace(/ 2\.md$/, '.md'));
    if (!existsSync(original)) continue; // a genuinely different file, not a dup — leave it
    try {
      if (readFileSync(ghost, 'utf8') === readFileSync(original, 'utf8')) found.push(name);
    } catch { /* unreadable — leave for human */ }
  }
  return found;
}

/**
 * @param {string} projectPath
 * @param {{ apply?: boolean, now?: string, home?: string, env?: object }} opts
 * @returns {{ ranOps: string[], notes: string[], unitsChanged: boolean, narration: string }}
 */
export function runMaintenance(projectPath, { apply = true, now = new Date().toISOString(), home, env = process.env, metrics = true } = {}) {
  const root = resolve(projectPath);
  assertStoreBoundary(root);   // before the ignore files are written or any unit is read
  const mem = join(root, '_memories');
  const ledgerPath = join(mem, '_maintenance-state.json');
  const ignoreProblems = apply ? [...ensureStoreIgnores(root, { families: [...STORE_IGNORES, ...PROJECT_IGNORES] }), ...trackedGenerated(root)] : [];

  let ledger = {};
  if (existsSync(ledgerPath)) {
    try { ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')); } catch { ledger = {}; }
  }

  const ranOps = [];
  const notes = [];
  for (const problem of ignoreProblems) notes.push(`git ignore: ${problem}`);
  let attribution = null;

  // 1. Ghost duplicates — always (cheap). Reported, never removed.
  const ghosts = findGhostDuplicates(mem);
  if (ghosts.length) {
    notes.push(`${ghosts.length} byte-identical cloud-sync duplicate${ghosts.length === 1 ? '' : 's'} in _memories/ (for example "${ghosts[0]}"); nothing was deleted, they are yours to remove`);
  }

  // 2. Index + summary regeneration — only when the unit set changed since last run.
  const sig = computeSourceSignature(root);
  const unitsChanged = ledger.last_sig !== sig;
  if (unitsChanged) {
    if (apply) {
      // Stamp the state cache for every generated file this pass actually
      // rewrites, in the same operation as the write (same pattern
      // decorate-graph.mjs and hot-section.mjs
      // use: a script that rewrites a file on the user's behalf must record
      // that in code, not rely on the agent remembering to update the cache
      // by hand). These files are fully machine-generated with no
      // human-authored region to preserve, so a plain whole-file hash is
      // enough — no marker-delimited-block split needed here.
      const stampEntries = [];

      const decisionsPath = join(mem, 'INDEX-decisions.md');
      const decisionsText = buildUnitIndex(mem, 'decisions');
      atomicWriteFileSync(decisionsPath, decisionsText);
      stampEntries.push({ path: decisionsPath, hash: hashText(decisionsText), lastWrittenBy: 'maintenance-run' });

      const risksPath = join(mem, 'INDEX-risks.md');
      const risksText = buildUnitIndex(mem, 'risks');
      atomicWriteFileSync(risksPath, risksText);
      stampEntries.push({ path: risksPath, hash: hashText(risksText), lastWrittenBy: 'maintenance-run' });

      generateSummaryIndex(root);
      const summaryPath = join(mem, '_lib', 'unit-summaries.json');
      try {
        stampEntries.push({ path: summaryPath, hash: hashText(readFileSync(summaryPath, 'utf8')), lastWrittenBy: 'maintenance-run' });
      } catch { /* best-effort: a stamp we can't compute never blocks the regen itself */ }

      const stampOutcome = stampFiles(root, stampEntries, { now, home });
      attribution = stampOutcome;
      // Keep the stamp receipt and cleanup failure visible after index writes.
      if (stampNeedsRecovery(stampOutcome)) {
        notes.push(`index ${stampRecoveryMessage(stampOutcome)}`);
      }
    }
    ranOps.push('decisions-index', 'risks-index', 'summary-index');
  }

  // 3. PROJECT.md cap check — always; surface only (compaction itself is its own gated op).
  const pmPath = join(root, 'PROJECT.md');
  if (existsSync(pmPath)) {
    const bytes = statSync(pmPath).size;
    if (bytes > PROJECT_SOFT_CAP_BYTES) {
      notes.push(`PROJECT.md is ${(bytes / 1000).toFixed(1)}KB, over the ~${PROJECT_SOFT_CAP_BYTES / 1000}KB soft cap — run compaction, then fit-page.mjs --apply`);
    }
  }

  // 3.5 No routine deletion of the turn-capture evidence stream or the
  // classified turn log: CORE never deletes data on a schedule. Removal
  // is explicit only — `--purge-turn-capture` below, or `turn-capture.mjs --purge`.

  // 3.6 A leftover rich-context stream directory from the retired opt-in capture mechanism
  // (turn-capture is the live capture layer) is reported, never removed: CORE does not delete
  // data unattended. Remove this block, and the folder, in a release that adds the explicit
  // bounded removal command.
  if (apply && metrics) {
    try {
      const legacyDir = join(resolveStoragePath(root), 'rich-context');
      if (existsSync(legacyDir)) {
        notes.push(`a retired rich-context stream remains at ${legacyDir} (superseded by turn-capture); nothing was deleted, it is yours to remove`);
      }
    } catch (e) {
      notes.push(`rich-context legacy check skipped (${String(e && e.message).slice(0, 60)})`);
    }
  }

  // 3.65 Hindsight judge (v3.14.0 Link 2): grade up to 50 unjudged evidence
  // rows against the full-prompt ranking — mechanical grade, bounded,
  // idempotent. Runs BEFORE the scorecard op so fresh verdicts pin same-pass.
  // The global metrics opt-out covers derived metrics and automatic self-tests
  // too. Keep ordinary memory indexes and their cadence ledger independent.
  // `metrics: false` is the folder-only caller: the metrics gate reads the registry and the signed
  // manifest, so that caller keeps the memory indexes current and leaves derived metrics alone.
  const maintainMetrics = apply && metrics && metricsEnabled({ project: root, home, env });
  if (maintainMetrics) {
    try {
      const jr = judgeUnjudgedTurns(root, { limit: 50, now, env });
      if (jr.judged > 0) {
        ranOps.push('hindsight-judge');
        const counts = Object.entries(jr.verdicts).map(([v, c]) => `${c} ${v}`).join(', ');
        notes.push(`hindsight judge (mechanical grade): ${jr.judged} turn(s) graded — ${counts}${jr.skipped ? `; ${jr.skipped} skipped` : ''}`);
      } else if (jr.error) {
        notes.push(`hindsight judge failed (${jr.error})`);
      }
    } catch (e) {
      notes.push(`hindsight judge skipped (${String(e && e.message).slice(0, 60)})`);
    }
  }

  // 3.7 Scorecard computation (v3.14.0 Link 3): pin one immutable conclusions
  // row when a judgment or self-test result postdates the last pinned card.
  // Gated by shouldComputeScorecard (no new inputs → silent skip); failure
  // never blocks the pass.
  if (maintainMetrics) {
    try {
      if (shouldComputeScorecard(root)) {
        // Thresholds stamped from the live single source so a threshold
        // change is visible in scorecard history (visible-goalposts rule).
        const card = computeScorecard(root, { now, thresholds: TRIPWIRE_THRESHOLDS });
        const pinRes = appendScorecard(root, card, { home, env });
        if (pinRes.written) {
          ranOps.push('scorecard-computation');
          notes.push(`scorecard pinned: ${card.hindsight.judged_turns} judged turn(s), self-test headline ${card.self_test.headline ?? 'n/a'}`);
        } else {
          notes.push(`scorecard pin failed (${pinRes.reason})`);
        }
      }
    } catch (e) {
      notes.push(`scorecard computation skipped (${String(e && e.message).slice(0, 60)})`);
    }
  }

  // 3.8 Self-test staleness trigger: when the newest round is stale (corpus
  // growth / session age / no round yet), emit ONE narrated note requesting a
  // fresh round. This zero-model pass only stamps the trigger and asks —
  // authoring is a blind model step that runs at the next user-invoked
  // /metrics pass. The weekly hard cap lives inside the assessment and is
  // stamped when the trigger fires, so a repeat pass inside the cap stays
  // silent.
  if (maintainMetrics) {
    try {
      const staleness = shouldAuthorFreshRound(root, { now });
      if (staleness.due) {
        markAutoAuthorTriggered(root, { now });
        notes.push(`self-test round authoring is due (${staleness.reason}) — schedule a fresh blind round; capped to once per week`);
      }
    } catch (e) {
      notes.push(`self-test staleness check skipped (${String(e && e.message).slice(0, 60)})`);
    }
  }

  // 4. Update the cadence ledger (per-op run counts = the "observe cadence" data for the unattended-runs decision).
  const ops = (ledger.ops && typeof ledger.ops === 'object') ? ledger.ops : {};
  for (const op of ranOps) {
    const prev = ops[op] || { run_count: 0 };
    ops[op] = { last_run: now, run_count: (prev.run_count || 0) + 1 };
  }
  const newLedger = { last_run: now, last_sig: sig, ops };
  if (apply) atomicWriteFileSync(ledgerPath, JSON.stringify(newLedger, null, 2) + '\n');

  const narration = composeNarration(ranOps, notes);
  return { ranOps, notes, unitsChanged, narration, attribution };
}

function composeNarration(ranOps, notes) {
  const parts = [];
  if (!ranOps.length) parts.push('Memory already current — no unit changes since last maintenance.');
  else {
    const friendly = [];
    if (ranOps.includes('decisions-index')) friendly.push('regenerated indexes + summary index');
    parts.push('Kept memory current: ' + friendly.join('; ') + '.');
  }
  for (const n of notes) parts.push('Heads up: ' + n + '.');
  return parts.join(' ');
}

// Cheap, best-effort re-grading of the newest registered self-test round —
// rides this CLI's cadence (invoked unconditionally at startup, /finalize, and
// /process-memory per hygiene.md/startup.md) since that IS the ledger-first
// maintenance cadence the redesign spec (§3d) wires it into. Deliberately
// scoped to this CLI entry point, not the synchronous in-process
// runMaintenance() export close-pass.mjs calls directly from the headless
// SessionEnd close — folding it in there would mean making that whole
// synchronous close chain async, a much larger and riskier change than this
// additive feature warrants. Skipped entirely on --dry-run (it's a real
// append, not a report). Never null-returns without a reason: no registered
// round is a normal, silent no-op (nothing to regrade yet).
async function autoRegradeSelfTest(projectPath, { dryRun }) {
  if (dryRun || !metricsEnabled({ project: projectPath })) return null;
  try {
    const record = await regradeNewestRound(projectPath);
    if (!record) return null;
    const pct = record.headline == null ? '—' : `${Math.round(record.headline * 100)}%`;
    return { note: `self-test round ${record.round} re-graded automatically: headline ${pct}`, record };
  } catch (e) {
    return { note: `self-test auto-regrade skipped (${String(e && e.message || e).slice(0, 80)})`, record: null };
  }
}

async function main(argv) {
  const json = argv.includes('--json');
  const dryRun = argv.includes('--dry-run');
  const projectPath = argv.find(a => !a.startsWith('--'));
  if (!projectPath) { process.stderr.write('usage: maintenance-run.mjs <projectPath> [--json] [--dry-run] [--purge-turn-capture]\n'); return 2; }
  // CLI trust boundary: the path comes from an untrusted command line. Validate
  // it is a real directory BEFORE any filesystem work, so a hostile or mistyped
  // argument is one named diagnostic and a nonzero exit — never a Node fs stack.
  let isDir = false;
  try { isDir = statSync(projectPath).isDirectory(); } catch { /* not a real path */ }
  if (!isDir) { process.stderr.write(`maintenance-run: project path is not a directory: ${projectPath.slice(0, 120)}\n`); return 2; }

  // --purge-turn-capture: destructive, explicit, and standalone (never part of
  // a routine run). The confirmation contract is prose-level — the
  // SKILL/protocol require an explicit user ask before this is invoked; the
  // flag does the mechanical part only, behind turn-capture.mjs's
  // declared scope and marker-bounded close selection. Respects --dry-run;
  if (argv.includes('--purge-turn-capture')) {
    const res = purgeTurnCapture(projectPath, { apply: !dryRun });
    if (json) process.stdout.write(JSON.stringify(res) + '\n');
    else if (res.purged) process.stdout.write(`Purged the turn-capture evidence stream and eligible generated close files: ${res.dir}\nManual, edited, and unmarked historical close files were preserved; use --json for the per-scope report.\n`);
    else if (res.reason === 'dry-run') process.stdout.write(`Would purge the turn-capture evidence stream: ${res.dir}\n`);
    else process.stdout.write(`Turn-capture purge did not run: ${res.reason} (${res.dir})\n`);
    return res.purged || res.reason === 'dry-run' ? 0 : 2;
  }

  const res = runMaintenance(projectPath, { apply: !dryRun });
  const regrade = await autoRegradeSelfTest(projectPath, { dryRun });
  if (json) process.stdout.write(JSON.stringify({ ...res, self_test_regrade: regrade }) + '\n');
  else process.stdout.write(res.narration + (regrade ? ' ' + regrade.note + '.' : '') + '\n');
  return stampNeedsRecovery(res.attribution) ? 1 : 0;
}

if (isCliEntry(import.meta.url)) {
  // The CLI boundary turns an unexpected failure into one bounded line, never
  // an unhandled-rejection stack; library callers still see the raw throw.
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => { process.stderr.write(`maintenance-run: ${String(err && err.message || err).slice(0, 200)}\n`); process.exit(1); },
  );
}
