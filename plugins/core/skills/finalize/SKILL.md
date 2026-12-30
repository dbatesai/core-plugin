---
name: finalize
description: Close the session — capture what must survive, write the resume summary, certify this exact session's close receipt. Use when the user runs /finalize or asks to close or wrap up the current session.
user-invocable: true
allowed-tools:
  - Bash(node ${CLAUDE_PLUGIN_ROOT}/skills/core/scripts/*.mjs *)
  - Bash(node ${CLAUDE_PLUGIN_ROOT}/skills/core/scripts/*.mjs)
---

# `/finalize`

You're closing the session. Project state has been updating continuously — observations written as the user talks, units graduated as patterns emerge, PROJECT.md re-rendered when something meaningful changed. Finalize is the bounded close: preserve what this session produced that isn't yet durable, write the resume summary, certify the exact-session receipt. Nothing else.

Everything the old close did beyond that has a different home: memory maintenance runs in `/process-memory`, analytics in `/metrics`, priority recentering in `/refocus`, plugin-development checks in the test suite. Do not run those here. A close that reruns maintenance "to be safe" is a defect, not diligence. The size guard `fit-page.mjs` (Steps 3 and 5) is not such a rerun: it is deterministic, calls no model and leaves a page within budget alone.

**Where the scripts are.** `<scripts>` below is `${CLAUDE_PLUGIN_ROOT}/skills/core/scripts` — type that path in full (forward slashes; double-quote the script path if it contains a space, per `core/SKILL.md` §"Running CORE's scripts"), one `node <scripts>/<name>.mjs …` per Bash call, nothing chained, no `cd`, no variable prefix, no redirect. (If the variable shows unexpanded, the harness didn't substitute it: take this skill's base directory, strip `/skills/finalize`, append `/skills/core/scripts`.) If `node` answers `Cannot find module`, the install path is wrong or stale: say so, skip that step, and never run against a guessed path.

**Kill switch.** `CORE_AUTO_CLOSE=0` disables the automatic close hook, not this command — the user typed `/finalize`, so run it. But while it's set, don't perform unattended autonomous writes beyond what this skill names.

---

## Project-only mode

When the task includes the word **project-only** (`/finalize project-only`), close from the project folder alone. Use the same steps below, with these commands instead of `close-pass.mjs`, a session id you already know, and the name of the harness you are running in (`claude-code`, `codex`). Pass that same `--harness` to every command here: it is the one the project-only startup used, and each harness keeps its own record. The session id is the one on the "CORE session id for this session (from the harness)" line in your context (on Codex, the thread id Codex gives you). Never take one from a folder name, a path, a file or an earlier session. There's no transcript search in this mode. If you have no id, still write the session's units and summary, don't run the close commands, and tell the user the close is unresolved: it can't be certified without the real id.

```bash
node <scripts>/project-only.mjs finalize-begin --root <project> --harness <harness> --session <session-id>
```

Record `material-capture`, `render-project-md` (`done` or `skipped`) and `session-summary` as you finish each, with `project-only.mjs finalize-record --root <project> --harness <harness> --session <id> --op <op> --status done|skipped|failed`. Skip Step 5's native memory refresh: the harness's own memory is outside the folder, and the op is already recorded `unavailable`. Skip the `fit-page.mjs` commands in Steps 3 and 5 too: they aren't set up for this mode. Then run `finalize-certify` and `finalize-finish` with the same `--root`, `--harness` and `--session`. A command run without `--harness` refuses with `harness-required`. Certification returns `outcome: partial` with `unavailable: ["memory-refresh"]`. Tell the user exactly that: the session's work is captured in the project, and the native memory refresh didn't run. Each step refuses a linked or substituted path, but it can't defend against another program running as the user that renames project folders during the step itself. The record stays in `_core/_project-only/`, so a later normal session still treats this session's close as owed.

## Step 1 — Begin: lock and owed-ops marker

```bash
node <scripts>/close-pass.mjs begin <project> --session <session-id-if-known> --ops material-capture,render-project-md,session-summary,memory-refresh
```

Without `--session`, `begin` names the session from the newest project-bound transcript, the same way `certify` does, so the op record belongs to this session. If `begin` refuses ("lock held"), another close is running — stop and say so. If it prints a `refused:` line (exit 3), the project's `_memories` is a link or leaves the project folder: nothing was written, so stop and tell the user the line. Record each op below as you complete it (`close-pass.mjs record <project> --op <op> --status done|skipped|failed`); the per-op trail is what makes a crashed close recoverable.

## Step 2 — Material capture (from the active context, once)

Use the context you already have. Do not re-read the transcript from the top; do not scan the store for hypothetical omissions. Ask one question: **what became true this session that isn't yet durable?**

- Decisions made, corrected, or reversed → a unit each (or update the existing unit), with edges.
- Conclusions and corrections that change what the next session should believe → unit or observation.
- Open work and obligations → §Moves reflects next-session priorities (edit-gated, below).
- Explicit user requests from this session → each one traceable to a task, unit, or a named §Moves bullet.

After you write each new unit or observation, run `node <scripts>/lifecycle-detect.mjs <project> --stamp-created "<path>" --kind unit` as the very next command, so the edit guard treats the file as CORE's own write.

When in doubt about one item, write the unit — the cost asymmetry favors capture. What you must NOT do is turn this into a store-wide sweep; `/process-memory` owns that.

Record op `material-capture`.

## Step 3 — Project render, only when it's owed

Run the edit gate first — every PROJECT.md write is edit-gated, no exceptions:

```bash
node <scripts>/lifecycle-detect.mjs <project> --json
```

`pending-edit` → the user's edit wins: propagate it to source units, fire anti-resurrection for removals, and do not render over it this pass. `malformed` / `no-baseline` / `missing` / `read-only` → surface plainly, don't write. A missing baseline always refuses; only `clean` / `generated-only` proceeds. See `protocols/startup.md` §"The authorship rule" for creation-time stamping and explicit legacy-store adoption; neither is an exception for a later writer.

Render only when this session materially changed §State or §Moves — a session that changed neither records `render-project-md` as `skipped`. When it fires interactively, show the draft and let the user accept or edit (their edits become ground truth and propagate back to units). Stamp the written render as the very next command, `node <scripts>/lifecycle-detect.mjs <project> --stamp-created "<project>/PROJECT.md" --kind project`, so the writers that follow don't read it as a user edit. Then refresh the hot section (`hot-section.mjs candidates` → compose 5–7 plain lines → `hot-section.mjs apply --file`), skipping when the existing one still describes current truth.

Last, whether or not you rendered, keep `PROJECT.md` within size. Long list entries move word for word to `PROJECT-ARCHIVE.md` and a short line stays:

```bash
node <scripts>/fit-page.mjs <project> --apply
```

A `refused` line means the page was left as it was; name it in your closing line. Never ask the user to trim the page. If either size command in this close says a page is still over budget, finish that yourself the way `/process-memory` Step 5 describes.

Record op `render-project-md`.

## Step 4 — Resume summary (bounded)

Write `<project>/_summaries/summary-<YYYY-MM-DD>.md` (letter suffix if taken). At most ~400 words. Compose from the active context and the units written this session — never from prior summaries. Shape:

```markdown
# Session Summary — <YYYY-MM-DD>

## Resume here
[2–3 lines: start here, in this order.]

## What was done
## Decisions made        [unit ids; "None" is a fine answer]
## Open work             [consistent with §Moves]
## Open questions        [waiting on the user]
## Honest assessment     [one paragraph — what surprised us, what degraded]
```

Scale honestly: a trivial session gets one-liners, not padding. Summaries are write-only at bootstrap.

Record op `session-summary`.

## Step 5 — Harness memory refresh (cheap, Claude Code only)

On Claude Code: run `node <scripts>/generate-memory-index.mjs <project>/_memories --memory-md ~/.claude/projects/<mapped-root>/memory/MEMORY.md --top 15`, where `<mapped-root>` is the slug of the git worktree root (the cwd when the project isn't in a repo) — that's the folder the harness actually injects; the system prompt's "persistent, file-based memory system at …" line names it. A project inside a larger repository (a home-directory repo) shares that file with its siblings, and the script skips the priority block there on its own with a one-line reason — expected, not a failure. Add this session's one-line entry to "Recent activity", drop pointers to anything retired, keep MEMORY.md under 200 lines. The script also removes any leftover visibility-canary line from MEMORY.md; CORE no longer writes one.

Then, on Claude Code, keep that file within the harness's load size. Long entries move word for word to `archive/MEMORY-ARCHIVE.md` beside it; never ask the user to trim it:

```bash
node <scripts>/fit-page.mjs --memory-md ~/.claude/projects/<mapped-root>/memory/MEMORY.md --apply
```

On Codex: no harness-memory writes (explicit-save only) — confirm the facts are in `_memories/` and the summary from Step 4, and say so in one line.

Record op `memory-refresh`.

## Step 6 — Certify and finish

Certify this exact session's close receipt — this is what stops the SessionEnd hook from running a second close over a session you just closed by hand:

```bash
node <scripts>/close-pass.mjs certify <project> --summary <summary-path>
```

`certify` resolves the current session's native id from the newest project-bound transcript and writes the `closed` receipt. It counts only ops recorded for this same session: if it prints `MARKER-SESSION-MISMATCH`, the recorded ops belong to another session, so begin again for this one and record its ops. If it prints `UNRESOLVED`, pass `--session <id>` explicitly if you know it; otherwise say so — the automatic close will record the session's lifecycle evidence instead, and nothing is lost.

Then finish the marker and release the lock:

```bash
node <scripts>/close-pass.mjs finish <project> --session <session-id>
```

Close in plain voice, naming anything skipped or failed:

> *"Session closed. Summary at `_summaries/summary-<date>.md`. PROJECT.md render skipped — no material §State/§Moves change. Receipt certified for this session."*

---

## What moved out, and where it lives

| Old close work | Where it runs now |
|---|---|
| Index regen, ghost reporting, cap checks, decoration, demotion, compaction, validation, bitemporal stamps, boundary audit | `/process-memory` (the size guard `fit-page.mjs` also runs at close) |
| Back-fill of auto-closed sessions' memory processing | `/process-memory` (backfill-memory list/mark) |
| Turn classification, rollups, detectors, calibration, retrieval-quality/skip analysis, capability drift | `/metrics` |
| Session perspective critique (overconfidence, smuggling, contradiction) | `/refocus` |
| Orphan detection, manifest checks, doc-reference checks | test suite / release review |

The automatic close (SessionEnd) is deterministic and zero-model: it validates the registered workspace, normalizes the native session id, skips an already-certified session, and records lifecycle evidence (`recorded`) with no writes to PROJECT.md or units. Its receipts are recovery evidence, not canonical project truth.
