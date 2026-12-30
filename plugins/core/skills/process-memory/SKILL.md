---
name: process-memory
description: On-demand memory-processing pass. Looks back at the current session for missed observations and captures them, pulls inbox, walks observations for graduation, validates units, regenerates indexes, compacts PROJECT.md when over the file cap, then surfaces anything that needs human judgment. Use for mid-session housekeeping without running a full /finalize.
user-invocable: true
allowed-tools:
  - Read
  - Write
  - Edit
  - Bash(node ${CLAUDE_PLUGIN_ROOT}/skills/core/scripts/*.mjs *)
  - Bash(node ${CLAUDE_PLUGIN_ROOT}/skills/core/scripts/*.mjs)
  - Bash(wc -c *)
  - Glob
  - Grep
---

# `/process-memory`

Run the memory housekeeping pass: pull the inbox, graduate the observations that are ready, validate the units, regenerate both indexes, compact `PROJECT.md` when it's over the file cap, and fit `PROJECT.md` and `MEMORY.md` to their size.

The pass is best-effort, not a guarantee. Almost everything gets decided in-pass, on judgment — that's the default outcome, not the exception. What's deliberately left open and named rather than forced is narrower than it looks: an inbox block on a genuinely critical question the user hasn't answered stays in the inbox, and `IMPROVEMENT_LOG.md` can finish over cap with a recommendation rather than a rewrite. `PROJECT.md` and `MEMORY.md` are yours to keep within size (Step 5); never ask or warn the user to trim them by hand. Step 8 narrates whatever remains open, so the honest postcondition is "everything resolvable is resolved, and anything still open is named."

Runs synchronously in the current session.

**Where the scripts are.** `<scripts>` below is `${CLAUDE_PLUGIN_ROOT}/skills/core/scripts` — type that path in full (forward slashes; double-quote the script path if it contains a space, per `core/SKILL.md` §"Running CORE's scripts"), one `node <scripts>/<name>.mjs …` per Bash call, nothing chained, no `cd`, no variable prefix, no redirect. (If the variable shows unexpanded, the harness didn't substitute it: take this skill's base directory, strip `/skills/process-memory`, append `/skills/core/scripts`.) If `node` answers `Cannot find module`, the install path is wrong or stale: say so, skip that step, and never run against a guessed path.

---

## Project-only mode

If this session started with `/core project-only`, or the task says **project-only**, don't run the script commands in the steps below: several of them read session transcripts, the harness's own memory or state outside the folder. Use this instead, with the harness you are running in:

```bash
node <scripts>/project-only.mjs process-memory --root <project> --apply
```

It checks the units, refreshes the link blocks, regenerates the indexes and checks the `PROJECT.md` cap, from the folder alone. Then do the reasoning half yourself, writing only inside `_memories/`: Step 0 (look back over this conversation), Step 1 (the inbox) and Step 2 (graduating observations). Skip Steps 0.5, 6.5b, 6.5c, 6.6 and 6.7 and the direct script calls in Steps 3 to 5.5; the command's `not_run` list names what is waiting for a normal session. Tell the user which parts ran and which are waiting. A `refused` answer means a link or an unreadable folder was found: say which path, and stop.

---

## Step 0 — Look back, capture missed observations from this session

Before any other hygiene work, scan the current session for moments that should have become observations and weren't. The in-flow "answer the user" tradeoff regularly suppresses observation writes — this step exists because that failure mode is consistent and named in PROJECT.md §Moves (memory-capture robustness).

For each of these patterns in the recent conversation, write the observation now if it isn't already on disk:

- User named a constraint that affects future sessions ("we always do X" / "don't ever Y" / "the rule for this project is Z")
- User shared a stakeholder preference, dynamic, or relationship detail
- User surfaced a research finding, experiment result, or empirical fact worth keeping
- User corrected the agent's approach (caught a mistake, redirected work, named a missing step)
- User confirmed a non-obvious approach worked when proposed (validated judgment call)
- A workflow lesson surfaced that affects how future scheduled agents, hygiene passes, or other automation should be designed
- A misalignment between a protocol document and observed behavior
- The agent itself made a judgment-call decision worth recording with rationale
- **Source-pull deferral pattern:** Did any external-source sweep this session find sentinel content references (event-detail blocks, file/message IDs, recording metadata) but defer fetching the actual content? "Queued for later," "added to backlog," "fetch next time" framings usually mean the deferral fired and the content never lands. Write an observation flagging the missed pulls and surface to the user for follow-up. Step 0 is the backstop when in-loop discipline slips.

Write to `<project>/_memories/observations/<YYYY-MM>/obs-<timestamp>-<slug>.md` per the spec at `protocols/data-storage.md §Tier 1`, OR to `<project>/_memories/obs-<descriptive-slug>.md` if the observation has unit-shaped weight (rich edges, durable sources, ongoing relevance).

After you write each new unit or observation, run `node <scripts>/lifecycle-detect.mjs "<project>" --stamp-created "<path>" --kind unit` as the very next command, so the edit guard treats the file as CORE's own write.

Then narrate in plain voice: "Captured N observations from this session before processing." If zero, say "Scanned the session; nothing missed." One line is enough — don't burn a paragraph defending the scan.

---

## Step 0.5 — Back-fill sessions the automatic close preserved without memory processing

The automatic session close is deterministic and makes zero model calls, so an auto-closed session gets a lifecycle receipt but no observation capture. This step is where that work happens.

```bash
node <scripts>/backfill-memory.mjs list "<project>" --json --limit 5
```

For each pending session (newest first, at most 5 per pass so one long gap doesn't blow up the run): read its transcript via `read-transcript.mjs` (the receipt carries the session id), apply the same Step-0 capture patterns to what you find, then stamp it done:

```bash
node <scripts>/backfill-memory.mjs mark "<project>" --session <session-id>
```

Mark a session even when it produced nothing — processed-and-empty is a result; unmarked means unprocessed. If the list reports corrupt receipts, name the count — that's evidence in an unknown state, not nothing. If `total_pending` exceeds the limit, say how many remain for the next pass.

---

## Step 1 — Pull inbox

If `<project>/inbox.md` is non-empty, run the mechanical pre-flight first:

```bash
node <scripts>/check-inbox.mjs "<project>"
```

It validates block structure — required pre-graduation fields, valid `mode` values, `judgment-needed` present on `mode: C`, no graduation-only fields (a ratified `stability-class` belongs to graduation, not the extractor). FAILs name the block and field; fix or bounce the block back to its source rather than graduating it on a guess. WARNs ride along into the walk as context. Then walk the entries and graduate within authorized scope; user-only authorship decisions and required approvals still wait for the user (`protocols/data-storage.md` §"Deciding on memory writes"). Two shapes can appear:

**Tagged observation blocks** carry full frontmatter (id, type, status, source, source-instance, extracted-at, references-person, confidence-level, body) plus two framework fields: `mode: B | C` and, on `mode: C`, `judgment-needed: <prose>`. These come from extractors implementing the source-registration framework (`references/external-sources/source-registration-framework.md §4`). The two framework fields are inbox-only annotations — strip them from the frontmatter before writing the graduated unit.

- **`mode: B` (routine)** — check the proposed frontmatter against the store, adjust anything wrong, and write the block to `<project>/_memories/observations/<YYYY-MM>/obs-<id>.md` with `status: active`. Discard noise with a one-line note. Narrate what you graduated.
- **`mode: C` (open question)** — answer the `judgment-needed` question from the evidence: the retrieval ladder, the sources the block and the existing units cite, the user's own words. Expect this to resolve the large majority of mode-C blocks — a contradiction usually has a higher-authority source (sourced beats inferred, newer beats older, the user's own words beat everything), and a genuinely unresolvable tie is rare. When the evidence settles it, graduate the block with your answer and its evidence in a `## Resolution` body subsection, even when you're not fully certain — a wrong call here is corrected by the next supersession, not lost. If it meets the critical bar in `protocols/data-storage.md` §"Deciding on memory writes" and the evidence cannot settle it, or if a required authorization/authorship decision belongs to the user, ask that one question, record it as an open-question unit, and leave the block in `inbox.md` until they answer. In particular, restoring user-removed content is always user-only, even when new evidence supports it.

**Untagged entries** (free-form text, observations dropped in without frontmatter):
- Worth keeping → write to `_memories/observations/<YYYY-MM>/`
- Noise → discard with a one-line note

Truncate processed entries when done. Only blocks waiting on a user answer stay in place.

---

## Step 2 — Walk recent observations

For each file in `_memories/observations/<YYYY-MM>/` not yet reviewed this session, apply the graduation criteria from `protocols/data-storage.md §Graduation`:
- Graduate what's ready on your own judgment, update edges, narrate
- Leave what isn't ready as an observation; it gets another look next pass
- Ask the user only for a critical decision you can't make (`protocols/data-storage.md` §"Deciding on memory writes")

---

## Step 2.5 — Cloud-sync ghost reporting: folded into Step 4

macOS sync engines (iCloud Drive, OneDrive, Dropbox) preserve concurrent-write conflicts by creating `<filename> 2.md` (with leading space) duplicates in `_memories/`. `maintenance-run.mjs` (Step 4, below) already walks for these, verifies byte-identity to the un-suffixed original, and reports exact duplicates. It never deletes them: CORE does not remove user data unattended, so the user removes a reported duplicate. No separate pass here — see Step 4's narration for the count. If `maintenance-run` surfaces a ghost that *differs* from its original (a real sync-preserved divergence), surface it to the user; never delete an unverified ghost.

---

## Step 3 — Validate units

Run the schema + integrity check:

```bash
node <scripts>/check-units.mjs "<project>/_memories"
```

Read the output. The validator emits three counts: PASS, WARN, FAIL.

**Auto-fix safe issues** when possible:
- `required-field: topics` — add `topics: []` if no better inference; otherwise pick reasonable topics from the unit's body and surrounding edges.
- `status-value: open` on a risk unit → rewrite to `active`.
- `status-value: closed` on a risk unit → rewrite to `archived`.
- `superseded` is a valid terminal status; do not rewrite it as a schema repair.
- `archived-in-active`: unit has `status: archived` but sits in active dir → move to `_memories/archive/`.
- `edge-unknown-type`: edge type not in the committed set (`cites`, `supersedes`, `superseded-by`, `depends-on`, `conflicts-with`, `references-person`, `references-topic`, `depended-on-by`, `supersedes-claim`, `refines`, `amends`) → two cases: (a) a type in the normalize map (`relates`/`relates-to`/`related` → `cites`) → **relabel to the named target** — the validator prints the target in the warning detail, so this is a mechanical safe-fix, not a guess; (b) anything else → surface for a bless-or-relabel decision (don't invent a type). `superseded-by`, `depended-on-by`, `refines`, and `amends` are committed types and do not flag; preserve valid inverse edges.
- `external-ref`: a cross-store/citation/path edge target recognized as legitimately outside the unit store (benign; not a break) — no fix, leave it.

**Decide the rest yourself** — a WARN isn't an escalation signal, it's the validator telling you something isn't mechanically safe to guess at *automatically*; you still resolve it the same way as any other memory decision (`protocols/data-storage.md` §"Deciding on memory writes"), you just can't do it by pattern-matching a fixed rule the way the auto-fix list above does:
- `dangling-edge` / `edge-target-missing` — look at what the edge was pointing at and decide: a renamed/retired unit → relabel to the current id; a typo → fix it; genuinely nothing there → remove the edge. (Recognized cross-store refs are `external-ref`, handled above — they do not show here.)
- `orphan` (no edges) — link it to related units if any are findable via the retrieval ladder, or write one line arguing why it stands alone (risks and some assumptions legitimately do) and move on.
- Anything else the validator flags that isn't on the safe-fix list — same standard: decide and narrate what you did and why.

Escalate a specific instance only if it independently meets the critical bar in `protocols/data-storage.md` §"Deciding on memory writes" (for example, a dangling edge that turns out to point at something the user explicitly retired, where restoring the link would be a resurrection call) — that should be rare, not the default handling for the category. FAIL is the severity that blocks: fix it or don't graduate past it. WARN just means "no fixed rule for this one" — it doesn't mean "ask the user."

After fixing what you can, re-run the validator and report the new counts.

---

## Step 4 — Run mechanical maintenance

Run the consolidated mechanical pass. It regenerates both indexes + the summary index, reports ghost duplicates, and checks the PROJECT.md cap — signature-gated (no-op when units are unchanged) and recorded in the cadence ledger (`_memories/_maintenance-state.json`):

```bash
node <scripts>/maintenance-run.mjs "<project>"
```

Surface its one-line narration (never silent — visible-continuous-curation). This is the mechanical half of upkeep; the judgment half (graduation review, Tier-C surfacing) is the rest of this pass. Indexes write to `_memories/INDEX-*.md`, top-level units only — archived ones in `_memories/archive/` are excluded. Autonomous/unattended runs are gated per `hygiene.md §"Autonomous maintenance"` and not enabled here.

---

## Step 4.5 — Decorate the memory graph (Obsidian wikilinks)

Regenerate the marker-delimited `[[wikilink]]` block in every active unit, computed from that unit's own `edges:` frontmatter, so `_memories/` itself opens directly as an Obsidian vault — graph view, backlinks, note browsing, no separate export copy to go stale:

```bash
node <scripts>/decorate-graph.mjs "<project>"
```

The script is the only writer of the generated block — it sits between `<!-- CORE:BEGIN_EDGES -->` / `<!-- CORE:END_EDGES -->` markers and is fully regenerated each run; a unit is only rewritten when its computed block actually differs from what's on disk. Retired/archived units are excluded from the snapshot entirely, so they're never decorated. A unit whose markers are duplicated, orphaned, or out of order is refused and left byte-identical rather than guessed at — name any refused file plainly, it needs a manual look. Narrate "decorated N units" only if N > 0; "none needed" is a clean result, not a failure.

*On failure:* each file writes atomically, and a non-zero exit never means nothing landed. It means one of three things: at least one unit was refused (others may have decorated cleanly in the same run), or the writes landed but their stamp did not, or the stamp landed but its lock cleanup failed. The script's diagnostics say which. Name the refused file(s), or the stamp or cleanup failure and the recovery the script names. Don't re-run to cover it or clear a lock by hand. Then continue to Step 5.

---

## Step 5 — PROJECT.md tier discipline (Phase 1b + 1c)

**Lifecycle preflight FIRST — the user-authorship boundary.** Before any PROJECT.md writer runs, classify the store's files against the last CORE baseline. Without this edit-detection gate, an unreconciled user correction to a §Decisions entry would be compacted away silently.

```bash
node <scripts>/lifecycle-detect.mjs "<project>" --json
```

Handle each classification before writing: `pending-edit` → reconcile it first (propagate the user's edit back to the source unit, fire anti-resurrection for removals) — do NOT run the writers over it; `malformed` → surface by name, a manual marker fix is needed; `no-baseline` → always refuse and surface it; `missing`/`read-only` → surface plainly. Only `clean`/`generated-only` are safe to write. A creating writer must stamp its newly created bytes in the same operation; an existing unbaselined file follows reconciliation or explicit legacy-store adoption in `protocols/startup.md` §"The authorship rule", never a timing-based first-write exception. The detector is preflight/reporting — the writers below ALSO self-refuse at their own boundary (each rechecks its live preimage and the shared PROJECT.md lock immediately before its atomic write), so a skipped preflight degrades safely rather than opening the hole again.

Then run three scripts in order — demote-moves first, then compact-project, then demote-state-narrative. The first two auto-apply: PROJECT.md is agent-managed, with effectiveness measured via the hygiene-log events these scripts emit (not user review of the diffs). The third is dry-run-default in v1 by decision — only `--apply` writes. Each shares one PROJECT.md writer lock and re-stamps the baseline after its write, so they compose without falsely reading each other's changes as user edits; a writer that prints a `refused` line (pending-edit / stale-preimage) wrote nothing — reconcile and re-run rather than forcing past it.

```bash
node <scripts>/demote-moves.mjs "<project>"
node <scripts>/compact-project.mjs "<project>"
node <scripts>/demote-state-narrative.mjs "<project>"
```

- `demote-moves.mjs` walks §Moves and demotes closed `[x]` bullets to `PROJECT-ARCHIVE.md §Moves` on **checkbox + age** — a done item is done regardless of its cited units' status. Age = most-recent non-future date in the bullet text (citation/backtick/wikilink/obs-id dates stripped), falling back to cited-unit dates when the bullet has no date; kept when no age is provable or age < 30 days, and archived stubs are never re-demoted. `--strict` gates on "all cited units terminal" instead of checkbox + age. Emits `kind: demote-moves` to `_sessions/<date>/hygiene-log.jsonl`. A large first batch (≥20) is **held** unless re-run with `--apply-large-batch` — narrate the held count and that nothing was written.
- `compact-project.mjs` collapses `§Decisions` paragraphs to one-line stubs pointing at units. Auto-applies as a MIGRATE; idempotent. Also emits `kind: compact-project` with section-size breakdown and `kind: project-md-over-cap` when the file remains >70KB after compaction. Use `--section-sizes` to inspect the breakdown without writing.
- `demote-state-narrative.mjs` walks §State and surfaces demotion candidates when the bullet carries a strict `*Backed by ...*` footer, ALL cited units are in terminal status (mirrors `demote-moves` set for cross-script symmetry), AND the most-recent backing-unit `updated:` date is >60 days old. **Default is dry-run in v1** by decision — emits a candidate list and a `kind: demote-state` event to hygiene-log without writing. Pass `--apply` only when a §State-heavy non-CORE corpus has been exercised and produces clean candidate lists for multiple sessions; flip the default in a tracked decision then. Narrate "would demote N items" only if N > 0.

Then fit the two pages every session loads. `fit-page.mjs` calls no model and leaves a page within budget alone. Over budget, it moves long list entries word for word into an archive (`PROJECT-ARCHIVE.md`; `archive/MEMORY-ARCHIVE.md` beside `MEMORY.md`), checks they are all there, and only then leaves a short line for each with its holds and links. Run the second command on Claude Code only, with the `MEMORY.md` path your system prompt names:

```bash
node <scripts>/fit-page.mjs "<project>" --apply
node <scripts>/fit-page.mjs --memory-md "<MEMORY.md path>" --apply
```

A `refused` line means nothing in the page changed: reconcile what it names, then run it again. If it says a page is still over budget, finish the job yourself: shorten prose or short entries outside the What & Why, Critical Premises and Right now sections, appending the original words to the same archive first. Before a hand edit to `PROJECT.md`, run the preflight again, since the scripts above have written to it; edit only if it says `clean` or `generated-only`, then run `node <scripts>/lifecycle-detect.mjs "<project>" --stamp-created "<project>/PROJECT.md" --kind project` as the very next command.

Report the demoted count and the before/after sizes the scripts print. Size warnings from the first three scripts are answered by `fit-page.mjs`, not passed to the user.

---

## Step 5.5 — Validity-dimension stamp + impact pass (storage hygiene)

Three operations over the world-time validity dimension, on the project's own corpus:

1. `node <scripts>/bitemporal.mjs "<project>" --stamp` — **dry-run first.** Lists the `t_invalid` stamps a supersedes-edge would set and any loose supersedes edges (a supersedes edge pointing at a still-active target). The writer is conservative (terminal-status targets only, never overwriting an explicit value), but `t_invalid` writes to historical units — eyeball the stamps, then re-run with `--apply` if they look right. Name loose edges as fix candidates. If the dry-run itself errors, skip the whole sub-step and say so — never `--apply` past a failed dry-run.
2. `node <scripts>/bitemporal.mjs "<project>" --metrics` — the storage-health readout. Surface only what's actionable.
3. `node <scripts>/impact-trace.mjs "<project>" --superseded-impact` — for anything invalidated this pass, what still depends on it. `clean` → silence.

---

## Step 6 — Cap-check IMPROVEMENT_LOG.md

```bash
wc -c "<project>/IMPROVEMENT_LOG.md"
```

If over ~66KB, surface a recommendation but do not auto-compact — review any count-based IMPROVEMENT_LOG rotation during this hygiene pass or explicit on-demand maintenance; `/finalize` does not rotate or compact it.

---

## Step 6.5 — Retrieval quality scan

Run the retrieval-quality analyzer over the last 30 days of session logs:

```bash
node <scripts>/analyze-retrieval-quality.mjs "<project>"
```

Read the output. The three signals worth surfacing in plain voice:

- **Dip-back rate** above ~50% on a unit retrieved more than 3 times → the unit isn't satisfying queries that find it. Either the body needs sharpening, the topic tags don't match what surfaces it, or it should split into two units.
- **Tier-2+ escalation rate** above ~70% on a topic that appears in more than 3 events → the lexical layer isn't finding what it should. Either there's no unit yet for that topic, or the existing units have mismatched tags.
- **Tier 3 fires** repeatedly on similar queries → infrastructure-escalation trip-wire territory. Note the pattern for the user.

Narrate one or two top anomalies in plain voice. Don't dump the raw report. If everything is clean, say so in one sentence ("Retrieval quality looked clean — 47 events, T1=60% / T2=30% / T3=11%, no unit dipping back over 30%.").

If the project has no `_sessions/<date>/retrieval-log.jsonl` files yet, the analyzer reports "No retrieval events found" — surface that as a one-liner ("No retrieval log yet — the corpus builds with use.").

## Step 6.5b — Retrieval-skip scan (transcript-based, v2.9)

Complements Step 6.5: that one reads the retrieval *log* (precision/recall, needs logged events); this one reads the session *transcript* directly, so it works even when the log is empty. It detects the recognition-failure signature — a memory-dependent turn answered without reaching the CORE store first (the IGM-episode shape: a project term was asked about and answered from head, no `_memories/` grep).

```bash
node <scripts>/analyze-retrieval-skip.mjs "<project>"
```

Read the output honestly — these are **candidates, not verdicts** (term presence is a heuristic for memory-dependence). If `SKIPS-FOUND`, surface the flagged term(s) in plain voice as a self-audit prompt ("I answered about IGM without grepping `_memories/` first — that's the retrieval-skip pattern; worth checking I had it right."). `CLEAN` → one sentence or silence. `UNKNOWN` means the transcript yielded no tool records — that is unexpected on both harnesses (the read-transcript adapter extracts tool records from Claude Code and Codex transcripts alike), so investigate it; never wave it off, and never treat it as clean. This is the behavioral consumer of the `read-transcript` helper (a self-dispatching script, not a `harness.md` contract verb); it surfaces the lapse so the user doesn't have to catch it.

## Step 6.5c — Memory-boundary audit (v3.0)

Surface where native harness memory (MEMORY.md / `~/.codex/memories`) holds project-relevant facts the CORE store doesn't — read-only, sampled:

```bash
node <scripts>/audit-memory-boundary.mjs "<project>"
```

**Honest framing — these are candidates, never auto-promote.** A native-only entry is NOT automatically a missing unit: it may be a fact the user *deleted* from CORE, and anti-resurrection says deleted facts stay deleted. If candidates surface, name them in plain voice as graduation *prompts* ("native memory mentions R-99 with no CORE unit — promote it, or is it intentionally gone?"), and let the normal graduation path (which respects anti-resurrection) decide. `0 native-only` → one sentence or silence. Sampled + read-only; never a gate. Conflict detection is not performed — it is too noisy without a stronger matcher.

---

## Step 6.6 — Capability drift scan (v2.7)

Read the per-session capability history and surface any drift:

```bash
node <scripts>/analyze-capability-drift.mjs "<project>"
```

It reads `<project>/_core/<harness>/capability-history.jsonl` (appended each session at startup by `record-capability-snapshot.mjs`), renders `<project>/_memories/_capability-drift-log.md`, and reports degrading drift + regressions. Narrate only what's actionable in plain voice — a capability that slipped PASS→DEGRADED, or one that stopped reporting between sessions. If there's no history yet, say so in one sentence ("No capability history yet — it accrues per session."). Healing-direction changes are informational; don't lead with them.

---

## Step 6.7 — Turn classification + rollup (keeps the startup signal fresh)

Run the mechanical recognition pipeline — capture-gated like everything metrics (a workspace that opted out prints `DISABLED`; say so once and move on):

```bash
node <scripts>/classify-turns.mjs "<project>"
node <scripts>/metrics-rollup.mjs "<project>"
node <scripts>/metrics-detectors.mjs "<project>"
node <scripts>/calibrate-classifier.mjs "<project>" --check
```

The rollup writes the one-line recognition signal the next startup reads, so this pass is what keeps that signal current. Classifier output is PROVISIONAL until calibration clears — narrate the headline as a self-audit signal, never a graded metric. Surface citation-resolver/stale-context findings in plain voice; `clean` → a sentence or silence. The interpretation and verdict layer stays behind `/metrics`.

---

## Step 7 — Write state

Update `<project>/_memories/_pm-state.json` with the current timestamp:

```json
{"last_run": "<ISO timestamp>", "last_pass_outputs": "<one-line summary of what happened>"}
```

Create the file if it doesn't exist.

---

## Step 8 — Narrate results

Tell the user what happened across all steps in one tight block:
- Look-back: count captured from this session, or "nothing missed"
- Back-fill: sessions processed and marked, remaining count, any corrupt receipts
- Inbox: count processed / surfaced
- Observations: count graduated / surfaced
- Validation: before/after counts (PASS/WARN/FAIL) + names of any issues surfaced for user judgment
- Indexes: regenerated (and whether anything changed)
- Graph decoration: units decorated, or "none needed"
- PROJECT.md and MEMORY.md: before/after bytes if compacted or fitted, or "within budget"; a refused fit with its reason
- IMPROVEMENT_LOG.md: under cap, or surfaced recommendation
- Retrieval quality: tier distribution + any anomalies, or "clean"
- Memory-boundary audit: 0 native-only → silence; candidates → name them as graduation prompts
- Capability drift: clean → silence; a PASS→DEGRADED slip or a capability that stopped reporting → surfaced in plain voice
- Anything else worth knowing

Two or three sentences if everything was clean. Longer only if there's something the user needs to act on.
