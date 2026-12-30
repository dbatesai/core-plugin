# Memory Hygiene

**Contents**

- [Voice](#voice)
- [The three verbs](#the-three-verbs)
  - [Archive — move out of default retrieval, keep retrievable on demand](#archive--move-out-of-default-retrieval-keep-retrievable-on-demand)
  - [Retire — declare no longer current truth; keep the trace](#retire--declare-no-longer-current-truth-keep-the-trace)
  - [Cold-store — fully out-of-band; only deep historical queries reach](#cold-store--fully-out-of-band-only-deep-historical-queries-reach)
- [Scope — what hygiene covers](#scope--what-hygiene-covers)
- [When the mechanism fires](#when-the-mechanism-fires)
  - [Mid-session batching](#mid-session-batching)
  - [Render-collision handling](#render-collision-handling)
- [Audit trail](#audit-trail)
- [Mechanical maintenance — the cadence ledger](#mechanical-maintenance--the-cadence-ledger)
  - [Autonomous maintenance — gated, not built](#autonomous-maintenance--gated-not-built)
- [Reversal — every operation is reversible](#reversal--every-operation-is-reversible)
- [Failure modes](#failure-modes)
- [Graduation surfaces here](#graduation-surfaces-here)
- [Wikilink promotion](#wikilink-promotion)
- [On-demand project setup — governance-hierarchy capture](#on-demand-project-setup--governance-hierarchy-capture)
- [Continuous self-evaluation](#continuous-self-evaluation)
  - [Retrieval-quality surfacing — always at hygiene passes](#retrieval-quality-surfacing--always-at-hygiene-passes)
  - [What to watch](#what-to-watch)
  - [Structural adjustment options (in order of cost)](#structural-adjustment-options-in-order-of-cost)
- [Self-evolution — hygiene and post-analysis learning](#self-evolution--hygiene-and-post-analysis-learning)
  - [Universal self-improvement (architectural invariant)](#universal-self-improvement-architectural-invariant)
  - [Trip-wire escalation for infrastructure](#trip-wire-escalation-for-infrastructure)
  - [Harness-local recall (every session)](#harness-local-recall-every-session)
  - [Hygiene self-evolution](#hygiene-self-evolution)
  - [Analysis-protocol effectiveness narrative](#analysis-protocol-effectiveness-narrative)
  - [Analysis-protocol effectiveness report](#analysis-protocol-effectiveness-report)
  - [Self-improvement risk tiers](#self-improvement-risk-tiers)
  - [Where the deeper sub-protocols live — and which one is retired](#where-the-deeper-sub-protocols-live--and-which-one-is-retired)
- [Dream cycle absorption](#dream-cycle-absorption)
- [DECISIONS.md graduation — the pattern](#decisionsmd-graduation--the-pattern)

## Voice

Plain person voice — same standard as SKILL.md §Voice. Specific note for this file: hygiene operations are operational, not ceremonial. Resist words like "ritual" or "comprehensive pass" — say what the operation does in plain terms.

---

Memory hygiene is the single mechanism that keeps the memory architecture healthy over time: archive, retire, cold-store, graduate observations into units, regenerate indexes, monitor file caps, and self-evaluate retrieval quality.

It replaces the dream cycle. Every dream-cycle phase folded into one of the operations below.

Read this before any cleanup pass and any time you notice the memory architecture drifting (stale units in retrieval, contradictions surfacing, indexes out of sync).

---

## The three verbs

These are the operational primitives. Each has a trigger, an action, and a retrieval impact.

### Archive — move out of default retrieval, keep retrievable on demand

**When to archive.** Priority score below threshold AND last-referenced age past threshold for the unit's source-type. Concretely, when `R · S < 0.05` and the unit hasn't been cited or read in 90 days, it's a candidate. (Decay rate at τ=60 means R·S < 0.05 at roughly 180 days at weight 1.0, 138 days at weight 0.5, 108 days at weight 0.3; the separate 90-day last-reference gate still applies.)

**Action.** Move the unit file from `<project>/_memories/<prefix>-<slug>.md` to `<project>/_memories/archive/<prefix>-<slug>.md`. Frontmatter adds `archived: true` and `archived_at: <ISO timestamp>`. The original prefix stays — the flat layout holds for archive too.

**Retrieval impact.** Archived units are not in the default candidate set. Tier 1 grep and Tier 2 graph walks skip the archive directory. Explicit queries like "historical context on X" or "show me archived units" still reach them.

**Never autonomous on user-authored units.** Archiving a unit the user wrote is one of the critical cases in `protocols/data-storage.md` §"Deciding on memory writes": their authorship outranks your judgment, and priority math can't see their intent. Surface those candidates at `/process-memory` and let the user choose `y` (archive all), `N` (none), or `per-unit`. Units you wrote are yours to archive on your own judgment; narrate it.

### Retire — declare no longer current truth; keep the trace

**When to retire.** Explicit retirement event: a successor unit is committed with a `supersedes` edge pointing here, OR the user removes a fact from PROJECT.md that this unit captured (anti-resurrection rule fires).

**Action.** Unit stays in original location. Frontmatter `status: active` → `status: retired`, `retired_at: <ISO timestamp>`, optional `retired_reason: <one-line>`. Body preserved for forensic value.

**Retrieval impact.** Retired units don't appear in default retrieval. They're reachable by chasing a `supersedes` edge from the canonical successor, or by explicit "what was the predecessor of X" queries.

**Anti-resurrection rule.** When a retired claim shows up again in a later render, you don't un-retire it on your own. Only the user can authorize restoration of user-removed content. A successor may capture a genuinely different framing only if it does not reintroduce the removed claim; the retired unit stays retired.

### Cold-store — fully out-of-band; only deep historical queries reach

**When to cold-store.** Archived AND retired AND last-referenced > 365 days, OR explicit user request ("cold-store this").

**Action.** Move to `<project>/_memories/cold-storage/<YYYY>/<MM>/<prefix>-<slug>.md`. Date-organized sub-dirs (cold-store is potentially high-volume over time — same exception rationale as observations).

**Retrieval impact.** Not in any default. Explicit "search cold storage" or direct grep into the cold-store path only. You can walk it on user request.

---

## Scope — what hygiene covers

Hygiene is the canonical mechanism for all of these. If you find yourself building separate protocol pieces for any of them, fold back into hygiene:

- Archive / retire / cold-store with priority-aware triggers.
- Graduation (observations → units); priority pins remain a separate user-controlled setting.
- Contradiction reconciliation when incompatible claims surface — agent judgment via `conflicts-with` edges and supersession. No automated contradiction detector ships; nothing scans the store for conflicts on its own.
- Wikilink promotion — durable `[[unit-id]]` body links become typed `cites` edges (see §"Wikilink promotion").
- Index regeneration — `_memories/INDEX-decisions.md`, `_memories/INDEX-risks.md`, others (was dream-cycle Phase 3d).
- File-cap monitoring and proactive compaction when synthesis files grow over the Read tool cap (replaces the equivalent machinery from v1). For `PROJECT.md` and `MEMORY.md`, `scripts/fit-page.mjs` is the deterministic guard: long list entries move word for word into an archive and a short line stays. Agents manage these two files fully; the user is never asked to trim them.
- Auto-memory ↔ unit-store reconciliation.
- Continuous self-evaluation: storage and retrieval quality monitoring with structural adjustment.

---

## When the mechanism fires

| Trigger | What runs |
|---|---|
| `/process-memory` (user-invoked) | The comprehensive hygiene pass — back-fill of auto-closed sessions, archive/retire/cold-store, graduation, index regeneration, file-cap reconciliation, validity stamps, turn classification. The primary scheduled hygiene event. See `skills/process-memory/SKILL.md`. |
| Startup backstop | Unconditional decoration + index refresh every returning-workspace bootstrap (`protocols/startup.md §"Decoration + index refresh backstop"`) — keeps the store current even when no hygiene pass ran. |
| `/finalize` | No hygiene beyond the size guard: `fit-page.mjs` runs after the render and after the memory refresh. Otherwise the close captures material session outcomes and certifies the receipt. |
| On-demand user request | "Run hygiene now," "graduate this," "archive the old decisions about X." |
| Meaningful PROJECT.md change | User removes fact → retire-trigger fires for the affected units. |
| Edit-detection hash mismatch | Reconciliation pass runs as a follow-on after edit-detection captures the user's change. |

### Mid-session batching

Rapid edits in a single turn (a graduation followed by an index regen followed by a render) shouldn't trigger a separate hygiene pass each. Batch instead — and judge the batching by agent turns, which you can observe, not by wall-clock seconds, which you can't reliably measure between turns. The rule:

- **Same-turn coalescing.** Multiple triggers within a single agent turn batch into one hygiene call at turn's end. If the user edits PROJECT.md and you then write two new units in the same turn, all three events fire one combined hygiene pass after your last write.
- **Don't re-run within a turn for non-structural triggers.** If you already ran a hygiene pass this turn, don't re-fire it for a cosmetic or repeat trigger — let the next structural trigger (graduation candidate, contradiction, retire-on-removal) carry it, or the next `/process-memory`.
- **Stay quiet during a burst.** When you're in a long run of rapid edits, defer the pass until the edits settle rather than firing on each one.

Narrate when you batch: *"Several hygiene triggers this turn — coalescing into one pass once the edits settle."*

### Render-collision handling

When the agent is mid-render on a PROJECT.md section and hygiene fires on a unit that flows into that same section, the render wins until it commits. The collision rule:

- **Render in flight + hygiene trigger on same section → defer hygiene** until the render commits (frontmatter `updated:` lands, unit reaches consistent state).
- **Render in flight + hygiene trigger on unrelated section → proceed in parallel.** No conflict; they operate on different unit subsets.
- **User edits PROJECT.md while agent is rendering it → render aborts.** The user's edit becomes ground truth; the agent reads the user's version, propagates edits back to source units, and only then resumes the render against the updated source.

Render-vs-hygiene collision on the same section is the seam where this matters; the failure-modes table below carries the resolution as a row.

---

## Audit trail

Agent-performed hygiene operations (archive, retire, cold-store, graduation, wikilink promotion) get logged twice:

- Human-readable narrative in `<project>/autonomous-run-log.md`: `[2026-05-17 14:32] HYGIENE archive — dc-XX-<slug>: priority 0.04, last_accessed 90d, source weight 0.5 — moved to _memories/archive/`
- Machine-readable record in `<project>/_sessions/<date>/hygiene-log.jsonl`: `{"ts": "...", "verb": "archive", "unit_id": "dc-XX-<slug>", "reason": "priority_below_threshold", "trigger": "process-memory", ...}`

The dual log is intentional. The run log is what the user reads during the session; the JSONL is what subsequent hygiene passes consult to detect patterns (over-archive, under-graduate, etc.). Mechanical maintenance ops record differently: `maintenance-run.mjs` writes its per-op ledger (`_memories/_maintenance-state.json`) and narrates its one-line summary; the scripted demote/compact paths append their own hygiene-log rows.

---

## Mechanical maintenance — the cadence ledger

The *mechanical* half of upkeep — index regeneration (decisions, risks, summary), ghost-duplicate reporting (never deletion), PROJECT.md cap check — is consolidated in `scripts/maintenance-run.mjs` and separated from the *judgment* half (graduation, retire calls) that stays in `/process-memory`. `/process-memory` and the startup backstop both invoke it:

```bash
node <scripts>/maintenance-run.mjs <project>
```

It is **signature-gated** (regenerates only when the unit set changed since last run — cheap on an unchanged store), **narrated** (returns a one-line summary of what ran; never silent — honors visible-continuous-curation), and **ledger-recorded** in `<project>/_memories/_maintenance-state.json` (per-op `run_count` + `last_run` — the cadence data the autonomous-maintenance gate observes). Surface its narration line in the run. `--dry-run` reports without writing.

### Autonomous maintenance — gated, not built

Maintenance is ledger-first on purpose: it runs **at invocation** (`/process-memory`, the startup backstop, on-demand), not on a per-turn hook. Running any maintenance op unattended/autonomously is gated behind four preconditions, none yet built:

1. a **deterministic "clear-cut" gate** — no agent-adjudicated "clear-cut" when no agent is present;
2. a **kill switch** (env var / workspace flag);
3. a **per-change audit log** (what changed, not just that an op ran);
4. **cadence evidence** from the ledger showing the op has enough work to justify unattended runs.

Autonomous graduation, autonomous edge-writing, and autonomous PROJECT.md §State/§Moves re-render all live behind these. Until they exist, maintenance never silently mutates the store between turns.

---

## Reversal — every operation is reversible

- **Archive → active**: move file from `_memories/archive/<prefix>-<slug>.md` back to `_memories/<prefix>-<slug>.md`. Remove `archived:` and `archived_at:` from frontmatter.
- **Retire → active**: flip frontmatter `status: retired` back to `status: active`. Remove `retired_at:` and `retired_reason:`.
- **Cold-store → active**: move file from `_memories/cold-storage/<YYYY>/<MM>/` back to `_memories/`.

Reversal is yours to do when it's a self-correction (you archived something and realize it shouldn't have been). When the user asks for a reversal and it's ambiguous which unit or version they mean, pick the most likely one from the evidence and narrate the pick. Ask only if a wrong pick would override something they wrote.

---

## Failure modes

| Mode | What goes wrong | Mitigation |
|---|---|---|
| Over-aggressive archive | High-value units get archived because their priority score under-counts something | Pin frontmatter (`pinned: floor` / `true` / `always`); priority-floor for pinned units; user-gated archive surface at `/process-memory` |
| Resurrection of retired content | A retired unit's claim shows up again because similar conversation generates a similar observation | Anti-resurrection rule — restoring user-removed content requires the user; successor units may carry a genuinely different framing only without restoring the removed claim |
| Cold-store losing edges | An edge pointing at a cold-stored unit dangles | Cold-store keeps edges intact in the moved file; retrieval treats the cold-target as a placeholder so the link doesn't 404 |
| Mid-session conflict with user edit | You're about to render a section the user just edited | Edit-detection surfaces the change; render pauses on the conflicted section; reconcile before re-rendering |
| Render-vs-hygiene collision (same section) | Hygiene fires on a unit flowing into a section the agent is mid-rendering | Defer hygiene until the render commits; see "Render-collision handling" above |
| Trigger storm | Three+ hygiene triggers within a single agent turn during rapid edits | Burst suppression — batch into one pass at turn's end; if the burst spans turns, defer until a turn completes with no new trigger (per §"Mid-session batching": judge by turns, never wall-clock) |
| Index drift | `INDEX-decisions.md` shows units that don't exist (or misses units that do) | Index regeneration runs at every `/process-memory` pass and the startup backstop; on detected drift, regenerate immediately |
| Observation backlog | Observations pile up ungraduated; graduation candidates get lost in volume | Continuous self-evaluation surfaces "this observation keeps mattering" patterns; graduation passes at `/process-memory` walk recent observations explicitly |

---

## Graduation surfaces here

Graduation — observation becoming unit — is the highest-value reasoning move CORE makes. Triggers, the seven-step process, the anti-miss bias, and the hand-off to multi-agent on hard calls all live in `protocols/data-storage.md` §Graduation. Hygiene's role is to surface candidates: `/process-memory` walks recent observations and flags the ones that keep mattering, and on-demand passes do the same when the user asks.

---

## Wikilink promotion

Part of the reconciliation work at `/process-memory`. No script — this is an agent-performed pass:

1. Find candidates: `grep -rn '\[\[[a-z0-9-]\+\]\]' <project>/_memories --include='*.md'`, skipping `archive/` and `cold-storage/`.
2. Resolve each `[[id]]` to an existing unit file. An id that resolves to nothing gets flagged in the hygiene log (`verb: wikilink-unresolved`) — never auto-create a unit to satisfy a link.
3. Promote when the link is durable and citation-style — the sentence leans on the target as evidence, precedent, or source ("per [[dc-69-priority-function]]", "captured in [[obs-...]]"). A passing mention stays a wikilink; promotion is for links retrieval should be able to walk.
4. Promotion means adding `{type: cites, target: <id>}` to the citing unit's `edges:` frontmatter when not already present. `cites` is a lazy, one-directional edge — no inverse edge required (per `protocols/data-storage.md` §"The committed edge types").
5. Log each promotion in the hygiene JSONL (`verb: promote-wikilink`, with citing unit and target).

## On-demand project setup — governance-hierarchy capture

The new-workspace path (in `protocols/startup-conditional-loads.md`) asks about source-authority hierarchy at intake. Returning workspaces that predate this intake won't have the unit yet. When a returning project would benefit from one (multi-document governance, recurring authority contradictions surfaced by synthesis-pass behavior #5, user mentions "what does the spec say vs. what we agreed in chat"), capture it on demand:

- **Ask the user the same question the startup intake asks** — *"When this project's documents disagree, which one wins? PRD > HLSD > RTM > chat, or some other ordering, or single-source?"*
- **Single-source / trivially-ordered projects: skip.** No unit needed; the question doesn't bind anything.
- **Multi-document projects: write the decision unit.** Name `dc-NN-source-authority-hierarchy.md` (singular, per project), `type: decision`, `topics: [source-authority, governance]`, body holds the ordered list with one-line rationale per ranked source.
- **When governance changes:** supersede the existing unit with a new one carrying a `supersedes` edge to the prior. Synthesis-pass behavior #5 (spec §5) always reads the current authoritative version.

Triggering moments worth pulling this in:

- The user surfaces a contradiction across two sources and asks "which one's right?" — that's a synthesis-pass behavior #5 fire and the absence of a governance-hierarchy unit becomes visible.
- A new project artifact lands (PRD update, governance doc supersession) that changes the ordering.
- During `/process-memory` if observations citing different sources are accumulating without authority disambiguation.

This intake is distinct from the per-source authority capture (`source-of-authority-<source-name>.md` per registered external source). Both shapes can coexist; they answer different questions. The per-source units capture *what authority a single source claims*. The project-hierarchy unit captures *which source wins across the project's hierarchy of artifacts*.

---

## Continuous self-evaluation

Storage and retrieval aren't frozen — they evolve based on observed performance.

### Retrieval-quality surfacing — always at hygiene passes

At every `/process-memory` invocation, call:

```bash
node <scripts>/analyze-retrieval-quality.mjs <project>
```

Default window is the last 30 days. The analyzer returns tier distribution, top dip-back units (precision proxy), and top tier-escalation topics (recall proxy). The main agent narrates the top anomalies in plain language — not the raw report dump.

Example narration shape:
- "Last 30 days: 47 retrievals across 5 sessions. dc-12-routing-rewrite is dipping back 75% of the time when we hit it — the unit's body or its topic tags might not match what we keep needing it for. Worth a look."
- "Topic 'performance' escalates to Tier 3 every time we touch it — the lexical layer isn't finding what it should. Either there's no unit yet, or the unit exists with different tags."

These observations feed the structural adjustment options below — add an edge, restructure a unit, re-tune weights, evolve query shape. The point is closing the loop from retrieval behavior → logged → surfaced → tuned.

### What to watch

- **Under-recall** — you asked a query, the relevant unit didn't surface. Why? Wrong tier? Topics mis-tagged? Edge missing?
- **Over-recall** — Tier 1 returned 14 units when 3 was the right scope. Is the priority function under-weighting alignment? Is the query under-specified?
- **Stale-surfacing** — units that should have archived keep coming back. Anti-resurrection failure or priority function under-weighting recency?
- **Contradiction not flagged** — two units make incompatible claims, neither got `conflicts-with` edges. Nothing automated flags these; when you notice one, add the edges and reconcile (supersede or correct) yourself.
- **Drift in topic vocabulary** — same concept tagged inconsistently across units. Vocabulary needs reconciliation.

### Structural adjustment options (in order of cost)

1. **Add an edge** — a single missing `cites` or `references-topic` often fixes retrieval. Free.
2. **Restructure a unit** — split into two, merge two into one, change the prefix. Cheap, but breaks any existing cites — handle inverse-edge updates.
3. **Re-tune priority weights** — adjust `w_R`, `w_F`, `w_S`, or `w_A` in the plugin's `scripts/priority.mjs`. Weights live in the plugin by design so the tuning propagates to every project via the next plugin update — not per-project drift. Document the change in the plugin changelog entry that ships it.
4. **Evolve query shape** — change how you phrase retrieval prompts.
5. **Escalate infrastructure** — vector store, graph DB, or other. Earned only after repeated trip-wire firings, per the infrastructure-must-be-earned framework. Two consecutive Explore-miss cycles proposing the same gap = candidate for a new DC.


---

## Self-evolution — hygiene and post-analysis learning

Read this when a hygiene pass runs or when writing an analysis-protocol effectiveness report. `/finalize` runs no hygiene and adds no self-evolution pass. The continuous self-evaluation loop above (what to watch, the structural adjustments) is the same loop; this is the rest of it.

### Universal self-improvement (architectural invariant)

Universal self-improvement isn't a feature; it's an architectural invariant. Every protocol, process, and component must carry a self-improvement mechanism. If a component doesn't, it's incomplete.

This includes the self-evolution mechanism itself — it must evaluate its own effectiveness across sessions and surface improvements.

### Trip-wire escalation for infrastructure

The native-tools-first stance names four trip-wires for when it gets reconsidered:

1. Corpus grows past ~50K files AND measured Grep latency > 500ms on common queries repeatedly → revisit lexical infrastructure (likely a ripgrep daemon behind MCP, not a different substrate).
2. Multi-hop graph walks become frequent AND walk latency > 2s on real measurements → generate `adjacency.json` at hygiene time first; only if that's still slow does a graph engine earn its place.
3. Documented repeated Explore-miss pattern where lexical+graph also fail across multiple sessions on different queries → vector store behind MCP earns its place.
4. A second writer enters the system AND demonstrably conflicts AND direct-write + file-locking proves insufficient → event-log + materializer earns its place.

One cycle of a trip-wire firing is a signal. Two consecutive cycles = propose a DC committing to the next-step infrastructure. Don't escalate on the first signal — the cost of premature infrastructure is the v1 dream we just simplified away from.

### Harness-local recall (every session)

Harness-local recall — Claude Code's `MEMORY.md`, Codex's `~/.codex/memories/`, equivalents — is scratch cache, not authoritative state. By design it's level 5 in the authority stack (see `protocols/data-storage.md §"Authority ordering"`). The harness writes Claude Code's `MEMORY.md` autonomously at `/finalize`; Codex memory is explicit-save only via the `save-recall-note` adapter verb in `harnesses/codex.md`. You treat the recall surface as a fast-access summary of what was learned, but on every bootstrap, it's re-verified against PROJECT.md (for project facts) and `agent-profile.md` (for cross-project patterns). If it disagrees with synthesis, synthesis wins.

Why scratch cache: the user's control over project knowledge runs through PROJECT.md. If harness recall were authoritative, the user could delete a fact from synthesis and you'd still "remember" it — breaking the user-control invariant. Recall's role is acceleration, not persistence.

**Bounded recall refresh at close — harness-conditional:**

1. **Claude Code:** Run only `/finalize` Step 5's MEMORY.md refresh from current synthesis. New material session outcomes belong in Step 2's bounded capture, not an additional self-improvement sweep. Don't save project-specific facts as authoritative recall — those go to PROJECT.md or `_memories/`.
1. **Codex:** No auto-write. If a session surfaced workflow lessons worth keeping, surface them to the user with a one-line suggestion that names the pattern and lets the user decide whether to invoke explicit-save. The user's install configures the trigger phrases; CORE only names the candidate.

**During hygiene or after the relevant multi-agent run, outside `/finalize`:**

2. Save effective agent configurations from multi-agent runs to `<project>/_core/_agent/agents/<name>.md` for future reuse.
3. Save effective analysis-protocol configurations by task type to `<project>/_core/_agent/task-configs/<type>.md`. Check this folder before composing a new swarm.
4. Record strategy effectiveness per problem type.
5. Sync cross-project learnings to `agent-profile.md` — user preferences, personality refinements, portfolio patterns. Never project-specific facts.
6. Reconcile affected PROJECT.md sections and their source units during the hygiene pass. At `/finalize`, follow only its material-change gate for §State/§Moves and its bounded material-capture step.

**Bootstrap invariant:** on the next session start, if the `read-auto-memory` surface carries a project-specific fact not present in PROJECT.md or `_memories/`, you treat the fact as deleted-by-user. On Claude Code, rebuild `MEMORY.md` from current synthesis. On Codex, surface the divergence rather than silently rewriting (explicit-save only). That's the structural enforcement of the user-control invariant.

### Hygiene self-evolution

1. During hygiene, evaluate the sessions being processed — what produced good work, what produced friction.
2. Make concrete self-improvement recommendations. "Try X next session" beats "do better at Y."
3. Include useful improvements in the hygiene pass's report; no improvement report is required at session close.

### Analysis-protocol effectiveness narrative

After running a multi-agent analysis via `protocols/analysis.md`, append to the workspace narrative at `<durable>/swarm-narrative.md (path from `index-registry.mjs path --kind durable`)`. Not a mechanical record — a reflective account written for your own future swarm runs in this workspace.

Each entry captures: what this swarm revealed about agent effectiveness, what you chose to eliminate and why, what you preserved and why, and what questions remain open. Workspace-scoped — stays distinct from cross-workspace learnings in `agent-profile.md`.

### Analysis-protocol effectiveness report

After every substantial multi-agent run, write a structured effectiveness report to `<project>/_outputs/swarm-effectiveness/<YYYY-MM-DD>.md`. Preserve existing entries and append a separately identified run when a report already exists for that date; never replace an earlier run. Verify it exists with non-zero size before the swarm's TeamDelete — the after-action checklist in `protocols/analysis.md` carries the full verification step. A silently failed write here costs future calibration: these reports are read before composing the next swarm.

| Section | What to cover |
|---|---|
| Strategy choice | Which strategy was selected, why, how it performed against alternatives |
| Team composition | Who was on the team, what value each member delivered, which assignments were well-matched |
| Failure mode audit | Explicit assessment against all four named failure modes (see below) |
| Process signals | Measurable signals where available — confidence deltas, estimate drift, phase quality scores |
| What worked | Specific, not generic. What techniques produced signal this run. |
| What failed | What was tried, what didn't hold up, why |
| Wish I had | Concrete experiments for the next run |
| Improvement tracking | Status of prior "Wish I Had" items tested this run: tested / improved outcome / no difference / made things worse |

The four named failure modes (premature convergence, collapsing consensus, superficial confidence, agreement quality) live in `protocols/analysis.md` under the deep-audit-gate section. Assess each explicitly in the effectiveness report — the same four names — and call out which one drove the strongest signal this run. Historical pattern: superficial confidence has been the recurring #1.

You read recent effectiveness reports before composing a new analysis-protocol invocation. Prior reports are direct calibration input.

### Self-improvement risk tiers

| Risk Level | Examples | Approval Path |
|---|---|---|
| **Low** | Effectiveness score updates, strategy ranking adjustments, memory additions, minor optimizations | Apply within authorized scope. Report in the hygiene or post-analysis update. |
| **Medium** | Composition rule changes, phase sequencing modifications, strategy ranking changes | Present to user with rationale and risks before applying. User approves, modifies, or rejects. |
| **High** | Protocol modifications, behavioral shifts, execution flow changes, architectural decisions | Present to user with full risk analysis before applying. User approves, modifies, or rejects. |

When in doubt, escalate. Changes that affect how CORE processes all future tasks — or changes to the self-improvement mechanism itself — are High risk by default.

### Where the deeper sub-protocols live — and which one is retired

The edge-integrity sweep, archive reconciliation, file-cap reconciliation, and pattern synthesis have their long-form procedures in `references/hygiene-strategies.md`. Session-log auto-prune does not: it is retired without replacement (see the dream-cycle table below and `protocols/data-storage.md §"What's not in the v2 architecture"`) — `_sessions/` grows until the user prunes it, and no pass deletes a session log. An older reference that says the auto-prune "lives in hygiene-strategies" is historical.

There's no separate dream-cycle ritual — the operations got named for what they actually do, and they fire on the natural triggers (size, signals, edits) rather than on a fixed cadence. The context-window check (write the early summary stub under 30% remaining) lives in `protocols/startup.md`.

---

## Dream cycle absorption

Former dream cycle phases mapped to v2 hygiene:

| Former dream-cycle phase | Now lives in |
|---|---|
| Phase 3a: contradiction detection | Retired without an automated replacement — contradictions are reconciled by agent judgment when they surface (see §"What to watch"); no detector scans for them |
| Phase 3b: archive reconciliation | Archive / retire / cold-store verbs — verbs are the operational primitives |
| Phase 3c: volume audit | File-cap monitoring — synthesis files (PROJECT.md, IMPROVEMENT_LOG.md) checked against Read tool cap; over-threshold → compact |
| Phase 3d: edge integrity sweep | Index regeneration + edge-reconciliation pass — `INDEX-*.md` regenerates, broken edges flagged |
| Phase 3e: session-log auto-prune | Retired without replacement — no automated session-log cleanup ships; `_sessions/` grows until the user prunes it |
| Phase 4: pattern synthesis | Graduation reasoning — same operation, named for what it actually is |
| Phase 5: agent roster refresh | §"Self-evolution — hygiene and post-analysis learning" above — effective agent configurations saved to `<project>/_core/_agent/agents/<name>.md`, driven by the effectiveness reports |

There's no separate dream-cycle ritual, and no retrospective file — a per-pass retrospective had no reader. What a hygiene pass learns lands where it gets read: durable lessons graduate into units, and the pass's own narration tells the user what happened.

---

## DECISIONS.md graduation — the pattern

DECISIONS.md grew to ~99K characters / 40K tokens in v1, over the Read tool cap. The v2 fix:

1. Each decision in DECISIONS.md becomes a unit at `<project>/_memories/dc-<NN>-<slug>.md` with v2 unit shape (frontmatter + edges + reasoning body).
2. `_memories/INDEX-decisions.md` is auto-generated by `node <scripts>/generate-unit-index.mjs --kind decisions` (`<scripts>` as `SKILL.md` gives it; ships with the plugin by design) — walks `_memories/dc-*.md`, parses frontmatter, sorts chronologically. Invoke from the project root or pass an explicit memories dir; the script overwrites `INDEX-decisions.md` in place.
3. DECISIONS.md is archived to `<project>/_memories/archive/DECISIONS-pre-graduation.md` (or wherever the cold-start migration plan placed v1 docs).
4. PROJECT.md's Decisions & Risks section renders from active-status decision units only.

The same pattern applies to any future Read-cap wound — large append-only synthesis files get unit-graduation rather than special-case compaction.

Full migration steps live in the cold-start-migration path in `protocols/startup.md`.

