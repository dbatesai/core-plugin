# CORE Scripts

**Contents**

- [Why scripts ship in the plugin](#why-scripts-ship-in-the-plugin)
- [Key scripts](#key-scripts)
  - [`priority.mjs`](#prioritymjs)
  - [`generate-unit-index.mjs`](#generate-unit-indexmjs)
  - [`validate.mjs`](#validatemjs)
  - [`graph-walk.mjs`](#graph-walkmjs)
  - [`record-retrieval-event.mjs`](#record-retrieval-eventmjs)
  - [`check-units.mjs`](#check-unitsmjs)
- [What lives elsewhere](#what-lives-elsewhere)
  - [Swarm log visualization](#swarm-log-visualization)
- [Cloud-synced stores (OneDrive / iCloud Drive / Dropbox)](#cloud-synced-stores-onedrive--icloud-drive--dropbox)
- [Adding new scripts](#adding-new-scripts)
- [Proportionality note — the metrics layer at single-user scale](#proportionality-note--the-metrics-layer-at-single-user-scale)

## Why scripts ship in the plugin

The plugin form factor exists specifically so CORE can ship prescriptive code for surfaces the inference model needs to rely on — deterministic computation, indexing, retrieval math, integrity checks, parse/validate operations, graph traversal. The skill-only era forced "100% markdown specs the LLM derives from each session." The plugin era escapes that constraint deliberately. The standing rule: **executable units stay in the plugin; project folders hold only data.**

When a surface earns its way into "the agent relies on this being right every time," the response is to ship code here, not to write a longer markdown spec.

By convention, all scripts ship as `.mjs` (Node.js ESM). Node is the only runtime Claude Code guarantees on every supported platform (Mac, Windows, Linux). Invoke via `node "${CLAUDE_PLUGIN_ROOT}/skills/core/scripts/<name>.mjs"`.

## Key scripts

This README explains the handful of scripts the protocols lean on hardest; it is a guide, not an inventory. The complete, generated list of every shipped surface — every script in this directory and its subdirectories, every hook, every skill — lives at `docs/shipped-surface-inventory.json` in the source repository, regenerated and guard-tested on every change.

### `priority.mjs`

The committed priority function. Computes `priority(unit, t) = w_R·R + w_F·F + w_S·S + w_A·A + P` over CORE memory units. Importable library (`score`, `scoreUnitFile`, `scoreProxyRS`) and a CLI diagnostic that ranks a project's units by priority for a given session intent.

```bash
node ${CLAUDE_PLUGIN_ROOT}/skills/core/scripts/priority.mjs <project>/_memories/ \
    --intent topic1,topic2 --top 10
```

Used by Tier 2 retrieval (R·S proxy for walk pruning) and full-priority ranking at retrieval time. Weights live in this file so tuning propagates to every project via the next plugin update — not per-project drift.

### `generate-unit-index.mjs`

Walks one unit family (`--kind decisions` → `dc-*.md`, `--kind risks` → `risk-*.md`), parses YAML frontmatter, extracts H1 summaries, and writes `_memories/INDEX-decisions.md` or `INDEX-risks.md`. Pure logic over the units; deterministic output; the per-kind facts live in one table.

```bash
node ${CLAUDE_PLUGIN_ROOT}/skills/core/scripts/generate-unit-index.mjs --kind decisions [<project>/_memories/]
node ${CLAUDE_PLUGIN_ROOT}/skills/core/scripts/generate-unit-index.mjs --kind risks --store <project>
```

Invoked by the memory hygiene protocol's "regenerate canonical indexes" step.

### `validate.mjs`

The CORE retrieval validation runner. Reads `<project>/_memories/_validation/tests/test-*.yaml`, simulates Tier 1 retrieval (grep), scores precision and recall against expected/forbidden unit lists, and writes a report to `<project>/_outputs/validation/<date>/REPORT.md`.

```bash
node ${CLAUDE_PLUGIN_ROOT}/skills/core/scripts/validate.mjs <project-path>
```

Used by the validation protocol (on-demand health checks; the runner simulates a Tier-1-only retrieval and is not the product retrieval path — see `protocols/validation.md` for its honest scope).

### `graph-walk.mjs`

Tier 2 edge traversal for CORE retrieval, per retrieval.md. Given a seed unit, walks typed edges up to a hop cap applying the R·S proxy from `priority.mjs:scoreProxyRS()` for branch pruning. Deterministic alternative to LLM-by-hand edge traversal.

```bash
node ${CLAUDE_PLUGIN_ROOT}/skills/core/scripts/graph-walk.mjs <project>/_memories/dc-67-no-mcp.md \
    --hops 2 --format text
```

Used by the Tier 2 retrieval protocol: call this to get edge-reachable candidates, then Read the top results.

### `record-retrieval-event.mjs`

Validated producer for retrieval-quality evidence. Writes a `kind: "retrieval"` event through `log-event.mjs` to `<project>/_sessions/<date>/retrieval-log.jsonl` — the sole event substrate.

```bash
node ${CLAUDE_PLUGIN_ROOT}/skills/core/scripts/record-retrieval-event.mjs <project> --event-json '{"trigger":"session-start","intent_topics":["memory"],"tier_reached":1,"escalation_path":[1],"units_retrieved":[{"id":"dc-memory","tier":1}],"dip_back_count":0}'
```

Use it from startup, refresh-context, and any Tier 1+ retrieval path. Invalid rows fail before write.

### `check-units.mjs`

Unit store integrity validator. Two modes (combined by default):

- **schema**: required frontmatter fields, valid status/type enums, edge target existence
- **integrity**: orphan detection, dangling edges, stale flagging (R·S < 0.05), INDEX-decisions drift, cold-store eligibility

```bash
node ${CLAUDE_PLUGIN_ROOT}/skills/core/scripts/check-units.mjs <project>
node ${CLAUDE_PLUGIN_ROOT}/skills/core/scripts/check-units.mjs <project> --mode schema
node ${CLAUDE_PLUGIN_ROOT}/skills/core/scripts/check-units.mjs <project> --json
```

Exit codes: 0 = all pass, 1 = warnings, 2 = failures. Run at `/process-memory` to surface hygiene work. Run `--mode schema` after writing a new unit to catch structural errors immediately.

### `fit-page.mjs`

Keeps `PROJECT.md` or a `MEMORY.md` within its load size. Over budget, long list entries move word for word into an archive and a short line stays, with every hold sentence and link. Dry run by default.

```bash
node fit-page.mjs <project> [--apply]
node fit-page.mjs --memory-md <path/MEMORY.md> [--apply]
```

---

## What lives elsewhere

### Swarm log visualization

For interactive HTML visualization of multi-agent session logs (agent reasoning chains, position changes, adversarial exchanges, convergence), use the `agent-interactions` skill. It produces a single self-contained HTML file from any directory of agent logs.

A CORE-specific eight-field-schema visualizer (Persuasion Log / Mind Changes / Minority Views with their CORE-prescribed shapes) is not currently shipped. If the generic skill output proves insufficient for reviewing CORE swarm runs in real use, that's the prompt to author a CORE-specific renderer here.

## Cloud-synced stores (OneDrive / iCloud Drive / Dropbox)

Two write surfaces interact with sync-client virtualization; everything funnels through them:

- **File writes.** Every mutating script writes via `fs-atomic.mjs` (`atomicWriteFileSync`: sibling temp file + rename — the ONLY `renameSync` call site in the plugin). On Windows, OneDrive or antivirus can transiently hold the rename target open (EPERM/EACCES); the writer retries 3× with a 50ms delay before throwing, and a throw always leaves the old file intact. On iCloud Drive, the visible `.<name>.tmp-*` sibling can be uploaded as a conflict copy if the sync client races the rename — if conflict copies appear, move the store out of iCloud Drive (a `.nosync` temp dir is the known mitigation but would break same-filesystem rename atomicity, so it isn't the default).
- **Folder renames.** The startup protocols (`protocols/startup.md` Step 4 and `protocols/startup-conditional-loads.md` §folder rename) never `mv` on a cloud-synced path: `mv` can corrupt the sync state. They use `cp -r <src> <dst>` then `rm -rf <src>` after verifying file counts match.

## Adding new scripts

Two questions to answer first:

1. **Does this surface need to be deterministic across sessions?** If the answer is "yes, the agent relies on this being right every time," it earns prescription. Examples: computing a numeric score, generating an index, parsing structured data, walking a graph, computing precision/recall.
2. **Does this surface need to be the same across all projects using CORE?** If yes, it belongs in the plugin (one source of truth, propagates via plugin update). Per-project copies create drift.

If both are yes, write the script here as `.mjs`. If "deterministic across sessions" is no, it's probably inference-territory and a markdown spec is the better answer.

## Proportionality note — the metrics layer at single-user scale

The metrics stack here (six-state classifier → daily rollup → orient-signal, the silent-failure detectors, the calibration pipeline) is sized for a feedback loop that needs more corpus than a single-user install generates — the calibration pool sat at 57/100 labeled turns after months of real use. That is a deliberate forward-looking tradeoff: the architecture is being validated at small scale before it can earn its keep at larger scale, and capture is cheap while interpretation is replayable.

The investment discipline until then: keep the one headline path robust — `classify-turns` → `metrics-rollup` → `orient-signal` (the rec-fail-tier-0 self-audit) — and don't grow the rest. The next investment in this layer is justified when any of these turns true: the calibration pool clears its gate, a second active user or workspace starts generating parallel corpora, or a second consumer starts reading the capture streams beyond the maintenance pass. Absent those, prefer hardening the headline path over adding subsystems.
