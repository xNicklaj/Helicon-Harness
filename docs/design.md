# Multi-Model Agent Harness for VS Code

A custom, fully owned harness where an **Orchestrator**, **Workers** and a **Reviewer** collaborate, each running on a configurable model (Claude or Gemini) with its own system prompt and permissions.

**Core constraint:** runs entirely on the user's **paid Claude and Google AI subscriptions**. No pay-per-token API billing, ever.

**Core idea:** the harness does **not** call model APIs. It **orchestrates the official CLIs** (`claude` and `agy`) as headless child processes. The official tools make the model calls on the user's subscription and natively load the installed Unreal/Unity skills and MCP servers. The harness owns the workflow: planning, scheduling, isolation, review, approval.

---

## 1. Why this design

| Option | Verdict |
|---|---|
| Call model APIs with API keys | Allowed, full control, but **pay-per-token**. Rejected. |
| Reuse subscription OAuth tokens in own code | **Violates both providers' terms**; accounts get banned. Rejected. |
| Harness as an MCP server that interactive official clients connect to | Safest terms-wise, uses main Claude quota, but harness loses control of the flow, sessions must be started manually, poor observability, context builds up. **Kept as a fallback** (see §9). |
| **Harness launches official CLIs headless** (`claude -p`, `agy -p`) | **Chosen.** Deterministic control, fresh process per task, skills/MCP for free. Google has confirmed on its forum that launching `agy` headless as a local child process is supported. Claude headless reportedly draws from a separate capped monthly credit pool included in the subscription. |

---

## 2. Roles & Workflow

| Role | Responsibility | Runs on |
|---|---|---|
| **Orchestrator** | Splits the request into a **task DAG** with structured specs | Strongest model (e.g. Claude) |
| **Workers** | Carry out tasks inside their isolated environment | Claude or Gemini, per task |
| **Reviewer** | Checks results against acceptance criteria and real test/lint/build output | Different model family from the worker. Needs editor MCP → Claude (see §5) |

### Task spec (Orchestrator output, schema-checked)
```yaml
id: task-03
goal: "Add save-slot UI to pause menu"
kind: engine        # engine | code
depends_on: [task-01]
requires: { engine: unreal, project: MyGame }
worker: claude      # claude | gemini
files_in_scope: [Source/UI/PauseMenu.cpp, Content/UI/WBP_Pause]
mcp_servers: [unreal-mcp]
acceptance_criteria:
  - Builds without warnings
  - Widget opens from pause menu
```

### Worker result (schema-checked)
```yaml
task_id: task-03
status: done        # done | blocked | failed
summary: "..."
files_changed: [...]
commands_run: [{ preset: tests, exit_code: 0 }]
notes_for_reviewer: "..."
```

### Pipeline (one prompt, end to end)
1. **You send a prompt** (VS Code chat panel; optional attachments/reference images). The harness records the **run base** and creates the run's **integration ref** (§3).
2. **Route and scan** (`fast`): Haiku classifies the request and picks the planning tier; Hydrogen/Haiku scans the project (engine, render pipeline, versions, relevant assets/code) **at the run base SHA** into a short summary, **cached per SHA** and reused by the planner and reviewers. Trivial requests skip straight to a single task.
3. **Plan** (`frontier`): the planner builds the task DAG, asking you clarifying questions first if needed.
4. **Plan review** (other family): structured findings; planner revises, **max 2 rounds**.
5. **You approve the plan** (or answer open questions / pick between unresolved alternatives).
6. **Run tasks:** each task goes through the per-task loop below (code tasks in parallel worktrees, engine tasks one at a time under the main-checkout lock).
7. **Final review** (other family): the whole merged result vs your original request.
8. **You approve the result** (diff, screenshots, all review notes, escalation history) → your branch fast-forwards to the integration ref; or reject → whole-run rollback to the run base (§3).
9. **Commit and history:** commits carry trailers, everything logged (§7a).

**Per-task loop:** prepare environment (worktree, or lock + checkpoint) → worker runs (official CLI, assigned tier) → snapshot candidate (editor save, candidate ref) → cross-family task review → **accepted:** merge when the lock is free / **rejected:** escalate tier and retry (§2a). If the top of the ladder fails: back to the orchestrator or you.

### Plan review
A bad plan is the most expensive mistake: every task, review and escalation inherits it, while reviewing a plan costs a fraction of reviewing code.
- **Reviewer:** a model from the **other family** than the planner (e.g. Opus plans → Argon reviews). Big/risky plans: `frontier` at high effort.
- **Checks:**
  - **Coverage:** does the plan deliver exactly what was asked, nothing missing, nothing invented?
  - **Breakdown:** tasks too big (will fail and escalate) or too small (wasted runs)
  - **Labels:** every task touching the editor marked `engine`
  - **Dependencies:** missing edges; needless chains that could run in parallel
  - **Acceptance criteria:** testable via real command presets, not "looks good"
  - **Tiers:** e.g. shaders on `fast`, trivial tasks on `frontier`
  - **Risk:** destructive operations, large asset changes, anything needing explicit user approval
  - **Questions:** ambiguities the planner should have asked about instead of guessing
- **Output (schema-checked):** findings, each with `severity: blocker | suggestion`, the affected task(s) and a short rationale.
- **No endless debate:** the planner must address blockers and may decline suggestions with a reason; **max 2 revision rounds**. Remaining disagreements go to **you** in the plan approval UI as explicit choices.
- **Skipped** for trivial requests (single-task, `fast` routed).

### Task review
- Worker result → cross-family reviewer → `accept` / `reject` with structured findings
- Failed attempts **escalate up the model ladder** (§2a); after the top of the ladder fails, the task goes back to the Orchestrator or to the user
- Reviewer judges against acceptance criteria and real command output, not just "does this look good"

### Final review (result vs request)
Task reviews only check each task's own acceptance criteria. After all tasks are merged, **one cross-family review compares the whole result against your original request** (plus the approved plan), catching drift no single task review sees (e.g. "every task passed, but there's no shoreline foam").
- Reviewer: other family than the majority of the run's authors; `frontier` for large runs.
- Inputs: original prompt and attachments, approved plan, combined diff vs the run's base, preset results, screenshots for engine work.
- Findings with severity; blockers create **follow-up tasks** (through the same per-task loop) or go to you, at your choice in the approval UI.

### Where reviewing stops
Reviews are never reviewed. **Your approval is the final check.**

---

## 2a. Model Routing & Role Configuration

### Tiers (shipped defaults)
Roles reference **tiers**, not models, so new models only need a one-line change.

| Tier | Claude | Gemini |
|---|---|---|
| `frontier` | Opus 5.5 | Gemini 4 Argon |
| `strong` | Sonnet | Gemini 4 Carbon |
| `fast` | Haiku | Gemini 4 Hydrogen |

Opus is also available through `agy` on paid Google AI Pro, so the same model can run on either subscription.

**Model IDs:** the names above are labels. The shipped defaults YAML stores the **exact strings each CLI expects**:
- Claude Code `--model` accepts **aliases for the latest model** (`opus`, `sonnet`, `haiku`, `fable`) or full model names. Defaults use aliases (floating); pin a full name when you need a fixed version.
- Antigravity IDs come from `agy models` (e.g. `gemini-4-hydrogen`, effort suffixes like `-xhigh`); recorded in Spike #0.
- The Roles panel shows labels but writes exact IDs.

### Default pairings
| Task | Default | Notes |
|---|---|---|
| Full planning, architecture, cross-file refactors | `frontier` (Opus / Argon) | |
| Routing / triage of incoming requests | `fast` (Haiku) | Picks the tier, so frontier models aren't spent on trivial decisions |
| Regular coding | `strong` (Sonnet) | |
| One-line / trivial edits | `fast` (Haiku) | |
| Unreal/Unity editor work with judgment (long MCP tool chains) | `strong` (Sonnet) | |
| Bulk repetitive editor ops (renames, batch property changes, reimports) | `fast` (Hydrogen / Haiku) | |
| Scene layout / spatial reasoning | try Hydrogen | Built with strong spatial reasoning; test for level/VR layout |
| Environment scans, large log/crash-dump reading | `fast` (Hydrogen / Haiku) | Summarize, pass only the summary on |
| Writing tests | `strong` (Sonnet) | Fixtures/sample data: `fast` |
| Shaders, HLSL, math-heavy code | `frontier` (Opus) | |
| Commits, changelogs, PR descriptions, docs, localization strings | `fast` (Haiku / Hydrogen) | |
| Handoff summaries, context compaction | `fast` | |
| Review | **other model family** (see below) | Big/risky changes: `frontier` reviewer |

### Per-role settings
- **Model:** a tier or a specific model
- **CLI:** `claude` or `agy`
- **Effort / thinking level** (e.g. `--effort xhigh` on Hydrogen); a pairing is always `model + effort`
- **Fallback chain:** used when a quota is paused, e.g. `opus@claude → opus@agy → argon`
- **Escalation ladder:** see below

### Override layers (lowest → highest priority)
1. **Built-in defaults** (tables above)
2. **Global user config:** `~/.harness/roles.yaml`
3. **Project config:** `.harness/roles/*.yaml`
4. **Per-run override:** chosen in the UI at task start, not saved

The UI shows which layer every value comes from.

### Roles panel (VS Code)
- One card per role: dropdowns for model/tier, CLI, effort, fallbacks, escalation; "reset to default".
- **Dropdowns list only models your accounts can actually use** (queried from each CLI, e.g. `agy models`).
- **Pre-run validation:** warns on chains with no usable model, paused quotas, and rule violations.
- The panel **edits the YAML files**; hand editing and git still work.

### Hard rule: cross-family review
Not configurable.
- **Every review step** (plan review, task review, post-escalation review, final review) uses a model from a **different family** than the author(s) of what is being reviewed (the planner for plans, the code's authors for tasks).
- **Family is determined by the model, not the CLI:** Opus via `agy` is still Claude.
- **Fallbacks never break the rule:** if the other family's quota is paused, the review **waits** (shown as *waiting for review* in the task tree) instead of falling back to the same family.
- **Authorship = models that contributed to the current candidate diff**, nothing more:
  - fresh-from-checkpoint attempt (default): authorship **resets** to that attempt's model
  - `continue_from_attempt: true`: authorship **accumulates**
- **Mixed authorship** (only possible with `continue_from_attempt`, e.g. Sonnet then Hydrogen both edited the candidate): reviewed by a `frontier` model from either family at high effort.
- The Roles panel never offers a same-family reviewer.

### Auto-escalation on retries
Failed attempts climb a ladder instead of repeating the same model.

**Default ladder**
```yaml
escalation:
  ladder: [fast, strong, frontier]   # starts at the task's assigned tier
  retries_per_rung: 1                # one retry at the same tier with feedback, then move up
  effort_bump: true                  # last retry on a rung uses higher effort before moving up
  switch_family_at_top: optional     # try the other family's frontier model before giving up
  on_exhausted: orchestrator         # orchestrator | user
```
Example: `Haiku → Haiku (with feedback) → Sonnet → Sonnet (high effort) → Opus → Argon → user`.

**What counts as a failure (escalates)**
- Reviewer rejection
- Failed acceptance checks (tests, build, lint presets)
- Worker reports `blocked` or `failed`
- Missing/invalid structured result after one resume attempt

**What does *not* escalate** (infrastructure problems, not model quality)
- Quota/rate-limit errors → pause and re-queue on the same tier (fallback chain applies)
- Timeouts caused by the watchdog, crashed CLI, editor MCP unavailable → retry once on the same tier, then flag to the user

**Each escalated attempt**
- Starts **fresh from the task's checkpoint/base commit** (default), not from the failed attempt's files. Optional: `continue_from_attempt: true`.
- Receives a compact **failure history**: previous diffs (summarized), reviewer feedback, failing command output. Summarized by a `fast` model to keep context small.
- Is logged with tier, model, effort, outcome, so the run log shows the full ladder and which defaults need tuning.
- Sets the task's **authorship set** (reset on fresh attempts, accumulated only with `continue_from_attempt`), which the cross-family review rule uses.

**Learning from it (later):** per-project stats on which task kinds needed escalation, so the router can start those kinds one tier higher next time.

---

## 2b. Personas: the Helicon Studio

The harness is presented as a small software studio. **Each model seat (tier × family) is a person; each role is a job that person does.** Personas are a presentation layer: they never change routing, review rules, verdicts or schema output.

### The cast
Two teams, one per model family. Studio policy = the cross-family rule (§2a): *the Muses review the Argo crew's work, and the Argo crew reviews the Muses'.*

| Seat | Name | Character | Typical jobs |
|---|---|---|---|
| Claude `frontier` (Opus) | **Calliope** | Chief of the Muses; calm, sees the whole structure first | Planning, shaders, hard refactors |
| Claude `strong` (Sonnet) | **Erato** | Precise, cares about craft and small quality details | Most engine/editor work, tests |
| Claude `fast` (Haiku) | **Thalia** | Light and quick, very short messages | Routing/triage, commits, changelogs, trivial edits |
| Gemini `frontier` (Argon) | **Pollux** | The immortal twin, a boxer; direct, no softening | Plan review, big/risky reviews |
| Gemini `strong` (Carbon) | **Castor** | The mortal twin, a horse tamer; patient, step by step | Most task reviews |
| Gemini `fast` (Hydrogen) | **Atalanta** | Fastest runner on the Argo, a huntress; sharp-eyed, bullet-style | Project scans, bulk ops, scene layout |

**Not models** (templated lines, zero tokens):
- **Hermes**, the Producer: the scheduler's voice (queueing, quota pauses, machine availability).
- **Mnemosyne**, memory: the history log (§7a) and the per-character journals.
- **You, the Oracle:** final approval. Nothing ships until the Oracle speaks.

**Binding rules**
- A persona belongs to the **model seat**, not the CLI: Opus via `agy` is still Calliope (same as family-by-model in §2a).
- Alias upgrades keep the person: a new Sonnet is still Erato, and the history records the model change (*"Erato came back from training"*).
- A pinned or custom model outside the tier table gets an unnamed seat label (e.g. "Guest: <model>") until the user assigns a persona.
- Every message card shows the real model and effort next to the name.

### Workflow labels
UI section labels only, always with a plain subtitle:

| Label | Means |
|---|---|
| **Council** | Kickoff: routing, scan, planning (§2 steps 2–3) |
| **Calling on an elder** | Escalation up the ladder (§2a) |
| **Chorus** | Final review vs request (§2) |
| **Tragedy** | Postmortem of a rejected run |
| **Resting** | Quota paused / out of office |

### Speaking rules (hard)
Personality is light seasoning; **the user must never have to decode a message.**
- **Facts first:** the first sentence states what happened in plain technical language. Personality shows only in tone and word choice after that.
- **No metaphors for real information:** files, errors, test results, decisions and numbers always use their real names.
- **Myth words only as UI labels**, never inside findings or status text.
- **Catchphrases are rare:** at most one per character per run, never in a review finding.
- **Same length** as the message would be without a persona.
- **Voice, never strictness:** personality may change how something is said, never what is accepted, rejected or how severe a finding is.
- **Structured output is persona-free:** schema fields, verdicts, severities, commit messages and trailers stay plain and factual. Persona voice applies only to free-text fields (`summary`, `notes_for_reviewer`, finding rationales) and UI messages.

Example:
- ❌ *"Alas, the forge of the build has rejected Erato's offering; three trials have fallen."*
- ✅ *"Build failed: 3 tests in `SaveSlotTests` are failing (null widget ref in `PauseMenu.cpp:142`). Sending it back to Erato with the log."* (Castor)

### Character sheets (`~/.harness/studio/*.yaml`, project override in `.harness/studio/`)
```yaml
name: Castor
team: argo                  # muses | argo
seat: { family: gemini, tier: strong }
avatar: castor.png
color: "#4a7fb5"
voice: "Patient and methodical. Works and writes step by step. Plain technical language."
catchphrase: "One thing at a time."
scope: free_text            # off | display_only | free_text
```
- **`voice` describes temperament and style only, never a role.** Every seat can be dispatched as worker, planner or reviewer (e.g. Castor reviews Muse work but also builds tasks; Calliope plans but also writes shaders), so "calm, structured, direct" is valid and "explains review findings" is not. Role behaviour comes only from the role's system prompt (§4); the sheet loader warns on role words in `voice` (review, plan, findings, approve, …).
- `display_only`: name, avatar and color in the UI; **nothing added to the prompt**.
- `free_text`: additionally a **short voice line (≤ 2 sentences)** appended to the system prompt together with the speaking rules. Kept tiny because every token counts against the headless credit pool (§1).
- Project setting `personas: off | display_only | free_text` overrides all sheets.

### Mnemosyne's journals
Per character, per project: a short record of lessons from past runs, so the studio has continuity (*"Last time foam went into a post-process pass, it broke the VR build."*).
- Written after each run by a `fast` model **from history events only** (§7a): reviewer findings, escalations, failed presets, user rejections. No invented events, rivalries or drama.
- Every journal entry links to the events it was derived from.
- **Provenance and confidence:** each lesson is tagged with where it came from, and only `confirmed` lessons are injected into prompts:
  - `confirmed`: backed by an outcome that held up. A reviewer finding whose fix was then accepted, a failing preset that passed after the change, the user's own rejection feedback, or an accepted final result.
  - `unconfirmed`: a hypothesis from an attempt or run that was later rejected or rolled back, e.g. a worker's diagnosis of a root cause, or anything that depended on a plan that was later revised or rejected. Shown in the UI (marked as unconfirmed), never injected.
  - A lesson is **promoted** to `confirmed` only when a later accepted run backs it up, and **retracted** (kept in history, removed from the journal) when a later accepted run contradicts it.
- **Plan-level poisoning:** when a run is rejected because the plan was wrong, every lesson derived from that run's tasks starts as `unconfirmed`, even if individual task reviews passed.
- **Only 2–3 factual lesson lines** relevant to the task's files/kind are injected into the prompt; the full journal is shown in the UI only.
- Stored with the project history; editable and deletable by the user.

### UI
- **Studio feed** in VS Code: run events as messages from the team, in the chat panel and task tree.
- **"Show raw"** toggle on every message: model, effort and the underlying event. A message that disagrees with its raw event is a persona-prompt bug.
- Character cards in the Roles panel show the persona next to the tier/model dropdowns.

### Logging
The active persona, scope and any injected journal lines are recorded with each CLI run (§7a), so replays match the live run.

---

## 3. Execution Model

### Run base and integration ref
Your branch is **never touched until you approve the final result** (pipeline step 8).
- **At run start** (step 1, before any task): record
  - `refs/harness/runs/<run-id>/base`: the commit the run is based on
  - **the target branch name** you were on (e.g. `main`) and its SHA, so the harness knows which branch to promote and can detect if it moved
  - `refs/harness/runs/<run-id>/integration`: created at the base; this is where the run accumulates work
- **Every approved task merges into the integration ref**, not into your branch. Dependent tasks branch off the integration ref's current tip.
- **Engine tasks** run in the main checkout on the run's integration state, checked out as a **local-only branch `harness/run-<id>`** (never pushed; points at the integration commit). VS Code's git UI then shows a clear name instead of a surprising detached HEAD. (Diversion: the real run branch, §3a.)
  - The main checkout is **only switched when the first engine task starts**, and switched back to your target branch when the run ends (approved or rejected). **A run with only code tasks never touches your main checkout.**
- **Final approval:** check out the **recorded target branch** again, verify it still points at the recorded SHA, then **fast-forward** it to the integration commit. If it moved (you or, on Diversion, teammates committed), apply the **moved-base policy** below before promoting. Then delete `harness/run-<id>`.
- **Final rejection:** in the main checkout, editor revert-unsaved → check out the **recorded target branch** (still at `base`, unless it moved independently) → editor reload (or restart, §3a); delete the integration ref and `harness/run-<id>`. One step, and your branch was never moved by the harness.

### Your edits during a run
While an engine task holds the main-checkout lock, the main checkout belongs to the run: **any change you make there would be swept into the candidate snapshot as the agent's work.**
- The VS Code extension shows a persistent **status bar indicator** ("Harness run active: main checkout in use by task-03") and a notice when you open a file in the main checkout during a run.
- A **file watcher** on the main checkout detects changes **not made by the agent's CLI process** (edits from VS Code/editor UI, external tools) while the lock is held. On detection the harness **pauses the task** (no snapshot taken) and asks you: *keep my edits as part of this task* (recorded as user-authored in history), *move my edits to a shelf/stash and continue*, or *abort the task*.
- Code-only runs don't lock the main checkout, so normal editing there is unaffected.
- **Your edits are never lost (git projects).** Before any checkpoint restore of an engine task (cancel, infra failure, invalid or not-done result, abort, review cancelled or rejected), the files you edited are saved byte for byte, untracked files included, on a ref `refs/harness/shelves/<run>/<task>-<n>`. If saving fails, nothing is restored. The `user.edits_shelved` history event and a Hermes message name the ref and the command that gets the files back: `git -c core.autocrlf=false --attr-source=<empty-tree> restore --source=<sha> --worktree -- <files>`. Cleanup and gc never delete shelf refs.
- The question offers `keep`, `shelve` and `abort` (Diversion projects: `keep` and `abort` only). `shelve` saves your version, sets those files back to the checkpoint, reloads the editor and continues to review. If the agent also changed one of them, the shelf holds the whole file, including the agent's changes, and shelving reverts the agent's changes to it too; the question says so.

**Watcher scope and attribution**
- **Ignored paths:** build/editor output and tool folders: `Intermediate/`, `DerivedDataCache/`, `Saved/`, `Binaries/` (Unreal); `Library/`, `Temp/`, `Logs/`, `obj/` (Unity); `.git/`, the VCS's own metadata folder (Diversion), `.harness/run/`, `.harness/worktrees/` (per-task checkouts). Plus everything matched by the project's VCS ignore rules (`.gitignore` etc.), and a configurable extra list in `.harness/project.yaml`.
- **Not attributed by process ID alone:** during engine tasks the agent changes tracked files **through the editor process** (via MCP), and `run_preset` builds and editor background work (reimports, `.meta` files, autosave) also touch files. Changes from the agent's CLI process tree, `run_preset` processes and the editor process are treated as **expected**.
- **What triggers a pause:** saves from **VS Code itself** (the extension sees these directly via its document-save events) and changes from **other processes** (external tools, file managers, other terminals).
- **Known limit:** a change you make **by hand in the Unity/Unreal editor UI** during an engine task can't be told apart from the agent's MCP-driven changes. The status bar indicator and a notice in the editor's own console (if the editor MCP supports it) are the safeguard here: don't work in the editor while an engine task holds the lock.
- Refs are kept for N days after the run (configurable); their SHAs stay in the history log.

### Moved-base policy (candidate can't fast-forward)
Applies when a task's candidate is rooted at an older commit because the integration ref moved meanwhile (parallel `code` tasks), and at final approval if your branch moved.
1. **Rebase in a throwaway worktree** onto the new tip and store the result as a **new candidate ref** (`…-<attempt>-rebased`). History records **both** the reviewed SHA and the merged SHA.
2. **Clean rebase, no overlapping files** with what landed meanwhile: re-run the task's acceptance presets; merge if they pass.
3. **Clean rebase, overlapping files:** re-run the presets **and** a quick cross-family review of the rebased diff only.
4. **Conflict:** never auto-resolved. Default: send the task back as a **new attempt from the new tip** (counts toward the escalation ladder as an infrastructure retry, not a quality failure). Optional per project: show the conflict in the approval UI instead.

Nothing is merged that wasn't verified in the form it is merged.

### Engine vs. code tasks
- **`kind: engine`** tasks run **one at a time in the main checkout** (the editor and its MCP are attached to one open project; worktrees would force a full reimport/recompile of `Library/`, `Intermediate/`, `DerivedDataCache/`).
- **`kind: code`** tasks (pure C++/C#/TS, no editor) can run **in parallel**, each in its own **git worktree**.
- Dependent tasks branch off the integration ref after their upstream task merged (DAG edges); independent parallel tasks branch off the integration tip at their start and use the **moved-base policy** if it advanced.

### Main checkout = single-writer resource
- An engine task holds the **main-checkout lock** from start, **through its review**, until its checkpoint is resolved (nothing may change the open editor mid-review).
- Code tasks may *run* in worktrees meanwhile, but **merging into the integration ref waits** for the lock (the main checkout has the integration commit checked out).

### Checkpoints (engine tasks)
Your branch never moves before final approval; no WIP commits anywhere visible.
1. **Dirty-tree guard:** if `git status --porcelain` is non-empty at run start, refuse (or, if configured, snapshot the user's work under its own ref first).
2. **Snapshot to an ephemeral ref:** temporary index (`GIT_INDEX_FILE=… git add -A` → `git write-tree` → `git commit-tree`) stored at `refs/harness/checkpoints/<task-id>`. Includes untracked files (plain `git stash create` doesn't).
3. **Approve:** commit the task's changes onto the **integration ref**, delete the checkpoint ref.
4. **Reject:** restore the working tree from the ref, delete it.
5. No committing binary assets mid-run; Perforce/Plastic projects need an adapter.

### Candidate snapshots (all tasks)
Workers don't commit. When a worker attempt finishes (after per-run file cleanup and, for engine tasks, the editor save), the harness snapshots its environment with the same temporary-index mechanism into an **immutable candidate ref**:
```
refs/harness/candidates/<task-id>-<attempt>
```
That one commit SHA is used for everything downstream:
- the **Reviewer's throwaway worktree** is created from it
- in distributed mode it is **pushed to the git remote as a ref** (not a visible branch, so the remote doesn't fill up with task branches)
- on task approval it is **merged / fast-forwarded** into the run's integration ref (moved-base policy if needed)
- history entries and commit trailers reference it

Checkpoint refs = "state before the task"; candidate refs = "what the task produced". Both are deleted (or kept for N days, configurable) once the task is resolved; their SHAs stay in the history log.

### Editor state around checkpoints (engine tasks)
Unreal and Unity keep assets in memory; disk and editor can disagree. Mandatory steps, in this order.

**These are harness lifecycle hooks, never agent tools.** They run **between CLI runs** (worker exited, reviewer not yet started, or after the decision), so no agent ever holds the editor at that moment. The harness (core, or the worker daemon on remote machines) performs them itself:
1. via a **short-lived MCP client connection** from the harness process to the editor MCP, or
2. via the editor's own CLI where one exists (e.g. `unity-cli`), or
3. by emitting **`editor.action_required`** so the UI asks the user, and waiting for confirmation.

**Before review and approval**
1. **Force save** (editor save-all), so disk matches what the agent did in the editor and the candidate snapshot, reviewer and commit see the real state.

**On approval**
2. Commit, delete the checkpoint ref, release the lock.

**On rejection**
1. **Discard in-memory changes first** (revert unsaved / close the scene without saving). Restoring files first would let the editor overwrite them with its stale copy on the next save or autosave.
2. **Restore the working tree** from `refs/harness/checkpoints/<task-id>`.
3. **Reload changed assets** in the editor (reimport/refresh).
4. Release the lock.

**If neither the editor MCP nor the editor CLI can do a step:** the approval UI asks the user to do it (e.g. "close the editor without saving") and the **main-checkout lock is not released until the user confirms**.

### Approval boundary
Workers write freely inside their environment. Two gates:
- **Task approval** (reviewer accept): candidate merged into the run's **integration ref**.
- **Final approval** (you): your branch fast-forwards to the integration ref. **This is the only moment your branch moves.**

---

## 3a. Version Control Adapters (Git, Diversion)

Projects use **git** or **Diversion** (cloud VCS for large binary projects), chosen per project in `.harness/project.yaml` (`vcs: git | diversion`). Everything in §3 is written against a **VCS adapter interface**, never against git commands directly.

### Adapter interface
| Operation | Purpose |
|---|---|
| `isClean()` | Dirty-tree guard |
| `runBase()` / `createRunIntegration()` | Record the run base, create the place where the run accumulates work |
| `checkpoint(task)` / `restore(checkpoint)` | State before a task; exact rollback |
| `snapshotCandidate(task, attempt)` | Immutable "what the task produced" |
| `createIsolatedEnv(at)` / `removeEnv()` | Worktrees, throwaway environments for reviewers/scans |
| `mergeCandidate(into)` | Task approval into the run integration |
| `rebaseCandidate(onto)` | Moved-base policy |
| `promote(run)` | Final approval: check out the recorded target branch, **verify it's still at the recorded SHA** (moved-base policy if not), then move it to the run's integration result. Same check for every adapter |
| `rollbackRun(run)` | Final rejection |
| `diff(a, b)`, `changedFiles(a, b)` | Review inputs, overlap detection |
| `syncTo(sha)` | `sync_main` on (remote) workers |
| `commitMetadata()` | Trailers / commit-message metadata for history links |
| `capabilities()` | e.g. `cheapWorktrees`, `hiddenRefs`, `autoSync`, `editorRestartOnSwitch` |

The scheduler reads `capabilities()` to adapt behaviour (e.g. parallelism) instead of special-casing VCS names.

### Git adapter
Everything in §3 as written: hidden refs (`refs/harness/...`), temporary-index snapshots, cheap worktrees, Gitea/any remote in distributed mode.

### Diversion adapter
How Diversion differs and how each operation maps:

| Concern | Diversion behaviour | Adapter mapping |
|---|---|---|
| **Sharing** | Every commit replicates to the cloud (and teammates) automatically; no push/pull | No hidden refs: run integration is a **real branch** `harness/run-<id>`; per-task work on `harness/task-<id>-<attempt>` branches (namespaced, cleaned up after the run) |
| **Low-level plumbing** | No staging area, no `write-tree`/`commit-tree` equivalent | **Checkpoint** = the base commit (the dirty-tree guard guarantees a clean start); **candidate** = a commit on the task branch (or a shelf; decide in spike) |
| **Auto-update** | A workspace on a branch updates automatically when someone commits to it | The main checkout sits on the **run branch** during a run, which only the harness commits to; never on a branch others use |
| **Worktrees** | `dv worktree add` exists, but each worktree is a **full copy incl. binaries** on Linux (content sharing only on Windows Dev Drive / macOS APFS) | `cheapWorktrees: false` on Linux → **parallel code tasks off by default** for Diversion projects (sequential in one workspace); scans/reviews in a worktree only if the project is small enough (configurable size threshold) |
| **Branch switch with editor open** | Unreal may need a restart to see changes | `editorRestartOnSwitch: true` for Unreal: the editor reload hook becomes "restart editor" (via editor CLI, or `editor.action_required` to the user) |
| **Prompts** | Interactive prompts; without a terminal, commands exit with code 3 and name the needed flag | Always run with `DIVERSION_NO_PROMPT=1`, explicit flags (`-f`, `--take-changes`, …), treat exit code 3 as a harness bug to fix, never auto-retry with force |
| **Auth** | Headless auth via API token (`dv authenticate <token>`); REST API on Pro plan+ | Token per machine, stored like other secrets (never logged, §7a redaction) |
| **AI conflict resolution / AI reviews** | Built-in options exist | **Disabled for harness branches:** the "never auto-resolve" rule and our own cross-family review stay authoritative |
| **Distributed mode** | Diversion cloud is the shared remote | No Gitea needed for these projects; `syncTo(sha)` = ensure the workspace is on the run branch at the expected commit |
| **Moved base** | Code tasks run sequentially in one workspace, so tasks don't move the base for each other; but **teammates' commits auto-sync to the target branch** during a run | Moved-base checks happen at **`promote(run)`**, where on a shared Diversion project the target branch having moved is the **common case**: merge the run branch, re-run presets, quick cross-family review if files overlap, never auto-resolve conflicts. Switching the workspace back to the target branch triggers the editor restart hook (Unreal) |
| **Commit metadata** | Commit messages | Trailers written into the commit message, same format as git |

**Open for Spike #0 (Diversion):**
- exact semantics of `dv reset` / `dv clean` for restoring a workspace **exactly** to a commit (incl. untracked files)
- whether worktrees/workspaces can be created **at a specific commit** (docs show branches via `--ref`)
- whether shelves reliably hold **binary assets** (candidate-as-shelf option)
- how fast branch creation/deletion and checkout are on a real Unity/Unreal project
- whether auto-sync can be paused per workspace (would simplify the main-checkout rules)

---

## 4. Architecture

```
core/                 (standalone package, runnable from the CLI)
  events/             typed event stream + response channel
  runners/            CLI runners: claude.ts, agy.ts
  roles/              loads .harness/roles/*.yaml → per-run CLI config
  orchestrator/       deterministic loop: plan → dispatch → review → merge
  scheduler/          DAG, locks, quota awareness, retries
  vcs/                adapter interface + git and diversion adapters (§3a)
  transport/          WorkerTransport: local (now), remote (later)
  history/            append-only per-project event log, blobs, index (see §7a)
worker-daemon/        runs on each remote machine (see §8)
extension/            thin VS Code UI on top of core
```

### Event stream (from step 1)
`core` never writes to stdout or reads stdin directly.
- Emits typed events: `run.started`, `task.started`, `cli.spawned`, `cli.event` (forwarded from the CLI's stream-json), `approval.requested`, `task.finished`, `quota.paused`, …
- Accepts responses: `approval.granted` / `approval.denied` (with feedback), `cancel`.
- CLI, VS Code extension and remote daemons are all thin subscribers.

### CLI runners
A runner turns a role + task into one headless CLI process:

| Concern | Claude Code (`claude`) | Antigravity (`agy`) |
|---|---|---|
| Headless | `-p` | `-p` / `--print` |
| Model | `--model` | `--model` |
| System prompt | `--append-system-prompt` | Generated rules file in `.harness/run/` if `agy` supports a separate rules path; never overwrite the project's own `AGENTS.md` (verify in spike) |
| Built-in tools | `--tools`, `--allowedTools`, `--disallowedTools` | Project-level permissions in settings (merged with user settings, see §5) |
| MCP servers | `--mcp-config <generated.json>` + `--strict-mcp-config` | Global/project MCP config (no per-run allowlist found) |
| Permission mode | `--permission-mode` | Session `permissions.deny` rules; `--dangerously-skip-permissions` only for `bash: true` roles inside disposable environments |
| Structured result | `--json-schema` | Schema-enforced output in `.structured_output` |
| Event stream | `--output-format stream-json` | `--output-format stream-json` |
| Resume | `--resume <session-id>` | Resume / `--conversation` |
| Settings isolation | `--settings`, `--setting-sources` | Project-level settings in the run's workspace |

Exact flags are confirmed in **Spike #0** (§10) and kept in one adapter per CLI.

### Process management
- Every CLI runs in **its own process group**; on timeout/cancel: SIGTERM → grace period → SIGKILL on the group (no orphaned MCP bridge processes).
- **Watchdog** per process: hard wall-clock limit + inactivity limit (no stream events for N minutes).
- **PTY wrapper for `agy`** (e.g. `node-pty`) if the installed version still has the known non-TTY bugs (dropped stdout, hangs). Verify in the spike.
- Fresh worktrees are **pre-trusted/pre-configured** (project settings written before launch) so no first-run trust prompt can block a headless run.

### Structured results
- The final result is the CLI's **schema-checked JSON output** (`--json-schema` / `.structured_output`). No free-text parsing.
- If the process exits without a valid result: **resume the session once** asking for it; otherwise mark the attempt failed and count it as a retry.
- Optional: a small local reporting MCP server for progress updates mid-run, only if needed.

### Role configs (`.harness/roles/*.yaml`)
```yaml
name: reviewer
cli: claude                  # claude | agy
model: <model-name>
system_prompt: prompts/reviewer.md
max_turns: 15
tools: [Read, Grep, Glob]    # built-in tools allowed (no Bash)
commands: [tests, lint]      # named presets, exposed via harness-mcp run_preset
mcp_servers: [unreal-mcp]
mcp_tools: ["mcp__unreal-mcp__get_*", "mcp__unreal-mcp__list_*"]
environment: throwaway       # throwaway | worktree | main
```
The runner translates this into CLI flags, a generated MCP config, a generated settings file and project-level rules for that run.

### Command presets (`.harness/commands.yaml`)
Restricted roles never get a freeform shell, and never get `Bash` at all.
```yaml
tests:
  run: npm test
unreal_tests:
  run: UnrealEditor-Cmd "{project}" -ExecCmds="Automation RunTests {filter};Quit" -unattended -nullrhi
  params: { filter: { pattern: "^[A-Za-z0-9_.]+$" } }
lint:
  run: npm run lint
```
**Exposed through the harness's local MCP server** (`harness-mcp`) as one tool: `run_preset(name, params)`.
- Works identically in `claude` and `agy` (added to each run's MCP config; adding a server per run works in both CLIs, unlike removing one).
- Params are validated against the preset's JSON schema/patterns and passed as arguments, never interpolated into a shell string.
- The server only exposes the presets allowed for that run's role (it receives the role's allowlist at launch).
- Not wrapper scripts: without `Bash`, Claude can't run scripts at all, and pattern-matched `Bash(...)` permissions are leaky.
- Only roles explicitly granted `bash: true` (trusted workers in disposable environments) get a shell.

### Local harness MCP server (`harness-mcp`)
A small stdio MCP server launched per CLI run, scoped to that run's task and role. Tools:
- `run_preset(name, params)`: allowed command presets
- *(optional)* `report_progress(message)`: mid-run status for the UI

**Editor lifecycle actions (save-all, revert-unsaved, reload) are deliberately not exposed here**, so no agent can call them, accidentally or otherwise. They are harness hooks (§3, editor state).
Final results still come from the CLI's schema-checked structured output.

### Per-run generated files
Some config must live in the run's workspace (e.g. `agy` rules and project settings, generated MCP config).
- Written **only** to `.harness/run/` (or the CLI's required location when it has no alternative), never mixed with committed project config: **`.harness/roles/`, `commands.yaml`, `mcp-groups.yaml` etc. are the project config layer and stay committed**.
- `.harness/run/` and any other generated paths are added to **`.git/info/exclude`** in every checkout and worktree, so they never appear in `git status`, never trip the dirty-tree guard and never enter `git add -A` snapshots.
- **Deleted as soon as the CLI process exits**, before the candidate snapshot, so they don't linger and influence the user's own later CLI sessions.
- **Never overwrite a project's own `AGENTS.md` / rules files.** If `agy` can only read rules from a file the project already owns, the harness must merge temporarily and restore the original byte-for-byte on exit (verify in Spike #0 whether `agy` can read rules from a separate file instead).
- **Claude needs no files:** the system prompt goes through `--append-system-prompt`, settings through `--settings`, MCP through `--mcp-config`.

---

## 5. Permissions & Isolation

Per-role restrictions are enforced in **layers**, never by trusting the model:

1. **CLI flags (Claude):** full per-run control of built-in tools, MCP servers (`--strict-mcp-config`), individual MCP tools and permission mode.
2. **Environment (both CLIs, essential for `agy`):**
   - `environment: throwaway`: the role runs in a disposable worktree; **anything it writes is discarded**. This is how read-only roles are enforced on Antigravity, whose permissions merge with user-level settings and have no per-run MCP allowlist. A Reviewer's throwaway worktree is **created from the worker's candidate ref** (`refs/harness/candidates/<task-id>-<attempt>`, §3), never from `HEAD` or the base branch.
   - **Engine task reviews can't use a throwaway worktree:** the editor and its MCP are attached to the main checkout. They run **in the main checkout, under the task's main-checkout lock**, with read-only editor MCP tools only, so these reviewers **must run on Claude** (rule 3).
   - `environment: worktree`: changes are kept but only reach the user's branch through the approval merge.
   - `environment: main`: engine tasks only, under the main-checkout lock with a checkpoint.
3. **Routing rule:** roles that need **editor MCP access but must not mutate** (e.g. a Reviewer inspecting the Unreal scene) run on **Claude**, where MCP tools can be allowlisted individually. `agy` roles touching the editor are treated as able to write.
4. **Git:** nothing reaches the user's branch without passing the approval step.

---

## 6. Subscription Safety (no pay-per-token)

1. **Strip API-key variables** (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, …) from every spawned process. An API key in the environment overrides the subscription login and would bill the API account silently. The harness **refuses to start** if a role config would require one.
2. **Overage / "extra usage" billing turned off** in both accounts, so hitting a cap means a pause, not a charge.
3. **Quota-aware scheduler:** detects rate-limit/quota errors in the CLI stream, emits `quota.paused`, pauses that account's workers with backoff, and re-queues their tasks instead of retrying in a loop.
4. **Per-account concurrency caps** (subscriptions have rate limits; several parallel workers on one account hit them fast).
5. **Never extract, copy or proxy** the CLIs' OAuth tokens. The harness only launches the official binaries.

---

## 7. Skills, MCP & Editors

- **Skills and MCP servers are loaded by the official CLIs natively.** No custom skill loader or MCP client needed. The installed Unreal/Unity skills work exactly as they do in Claude Code / Antigravity.
- The harness only **narrows** what each run sees. Project servers: Claude gets a generated `--mcp-config` + allowlisted tools; Antigravity gets a temporary workspace plugin (`.agents/plugins/helicon-<role>/`), and a server restricted to some of its tools is left out.
- Your own MCP servers are off unless selected for the run (Studio's **MCP** menu; `mcpServers` on the run request). Every role that has tools may then call all tools on them. Claude: `--strict-mcp-config` is dropped and hooks allow the selected servers and deny the rest. Antigravity: one `mcp(<server>/*)` allow rule each. A server reaches only the CLI that has it configured.
- Claude roles that have tools also get the `Skill` tool.
- Your own skills live in `.agents/skills/` (read by Antigravity; symlink into `.claude/skills/` for Claude Code).
- **Editor MCP contention:** each CLI process opens its own connection to unreal-mcp / Unity tooling. The **engine lock** guarantees only one such process at a time per editor, and clean process-group kills avoid orphaned bridges. Verify how each editor MCP handles repeated connect/disconnect (spike).
- Running CLIs with **project root as working directory** (Unity's CLI picks its target Editor from the current directory).

---

## 7a. History & Logging

Every action is recorded, per project, permanently. The event stream (§4) is the history: every event is persisted, not just displayed.

### What is logged
- **User actions:** prompts, attachments, plan approvals, per-run overrides, approvals/rejections with feedback.
- **Decisions:** routing results, plans and task DAGs, task specs, escalations (from/to model and reason), review verdicts with notes.
- **Every CLI run:** machine, role, CLI, model, effort, exact arguments, the **fully resolved role config with the override layer of each value**, exit code, duration.
- **Agent activity:** the raw `stream-json` transcript of each run (every tool call and result the CLI reports) and every `harness-mcp` call (`run_preset` params, output, exit code).
- **Personas:** active persona and scope per CLI run, plus any journal lines injected into the prompt (§2b).
- **Harness lifecycle hooks:** every editor save/revert/reload performed by the harness, how it was done (editor MCP, editor CLI or user confirmation) and its result.
- **Editor and git actions:** save-all, revert-unsaved, reload; worktree creation, checkpoint refs, merges, commits, with **SHAs before and after** each step.
- **Infrastructure:** quota pauses and resumes, timeouts, process kills, `sync_main` results, workers connecting/disconnecting, orchestrator lease changes.

### Entry format
```json
{
  "seq": 18342,
  "ts": "2026-11-29T01:45:12.384Z",
  "project": "forest-rpg",
  "run": "run_7f3a", "task": "task-03", "attempt": 2,
  "machine": "desktop",
  "actor": "agent:worker",          // user | agent:<role> | harness
  "type": "tool.called",
  "data": { "...": "..." },
  "blobs": ["sha256:9c1e…"],        // transcripts, diffs, screenshots
  "prev_hash": "sha256:41ab…",
  "hash": "sha256:d07f…"
}
```

### Storage
- **One append-only log per project on the orchestrator:** JSONL as the source of truth + a **SQLite index** for queries.
- **Hash-chained entries** (`prev_hash` → `hash`): any edit or deletion is detectable; entries are never rewritten.
- **Large artifacts** (transcripts, diffs, screenshots) are stored as **content-addressed blobs**, referenced by hash.
- **Remote workers buffer events locally** until the orchestrator acknowledges them, so nothing is lost if Tailscale drops; buffered events are replayed in order on reconnect.
- **Moving the orchestrator** (§8) moves the history with it (log files, blobs, index).

### Redaction
Applied **before** anything is written:
- Tokens, keys and credentials are scrubbed from arguments, transcripts and command output.
- **Environment variables are logged by name only, never by value.**
- Redaction rules are configurable and themselves logged (which rule matched, not what was removed).

### Linking history to code
Every commit the harness makes carries trailers:
```
Harness-Run: run_7f3a
Harness-Task: task-03
Harness-Models: opus@claude (author), carbon@agy (review)
```
`git blame` → commit → run → full transcript: for any line you can see **which model wrote it, under which instructions, and who reviewed and approved it**.

### In the UI
- **History view per project:** timeline filterable by run, task, model, machine, file and event type.
- **"Why did this change?"** on any line in the editor jumps to the run and task that produced it.
- **Run replay:** step through a past run event by event for debugging.
- **Stats from history:** escalation rates, review rejections, retries, quota use per model and task kind (feeds the router's "start one tier higher" learning, §2a).
- **Export:** a run or a whole project's history as JSONL + blobs (e.g. for archiving or analysis).
- **Token dashboard:** see Token usage below.

### Token usage
Token usage is logged like any other event, so it can be charted to find what costs the most and what to optimize, and totalled per run and per project.

**Sources**
- **Claude Code:** per-message `usage` blocks in `stream-json` (input, output, cache-write, cache-read tokens) and run totals in the final `result` event (tokens, turns, duration, equivalent-cost figure). Exact fields confirmed in Spike #0.
- **Antigravity:** whatever `agy` reports per run / per turn (Spike #0). If only run totals exist, per-turn charts are Claude-only.
- **Subscription caveat:** token counts are real, but their mapping to each plan's quota isn't published. Use them as **relative cost** for optimization, not as an exact share of the quota. Quota pauses (§6) remain the authoritative limit signal.

**Events**
- `usage.turn`: one per model turn where the CLI reports it, including the tool or MCP call whose result entered the context that turn and its result size.
- `usage.recorded`: one per CLI run with totals.
- Both carry the full dimension set: `project, run, task, attempt, role, persona, model, family, tier, effort, cli, machine, task_kind, escalation_rung`, plus `parent_tool_use_id` / `subagent` for turns from Claude Code's internal subagents.
- **Outcome is joined, never written back:** log entries are immutable (hash chain), so the outcome (`accepted | rejected | rolled_back | infra_retry`) comes from a separate `attempt.resolved` event. The SQLite index joins it onto usage rows by `(run, task, attempt)`; attempts with no resolution yet show as `pending`.
- **Subagent turns:** when Claude Code spawns internal subagents (Task/Agent tool), their per-turn usage blocks appear in the stream nested under a `parent_tool_use_id`, while the final `result` event aggregates everything. The parser records subagent turns with that parent ID, **counts each message once** (deduplicated by message ID), and attributes subagent tokens to the parent tool call in the context-bloat view.
- **Reconciliation check:** after each run, the sum of `usage.turn` must match the `usage.recorded` totals. A mismatch above a small tolerance is logged as a `usage.mismatch` event (parser bug or unreported usage) and flagged in the dashboard; the run's total uses the CLI's own `result` figure.
- **Harness overhead** measured per run: size of the system prompt, persona voice line, injected journal lines, failure history and scan summary, so the harness's own context cost is visible separately from the agent's work.
- Stored in the SQLite index (§7a storage); every chart is a group-by over these dimensions.

**Dashboard views (VS Code)**
- **Tokens by role / model / tier / family:** where the budget goes (planning vs work vs review).
- **Wasted tokens:** spent on attempts later rejected, rolled back or retried. Main optimization signal; feeds the router's "start one tier higher" learning (§2a).
- **Tokens per accepted task, by task kind:** e.g. engine vs code, shaders vs UI.
- **Context bloat by tool:** input tokens added per tool / MCP result (large scene dumps, log reads stand out).
- **Cache-read ratio** per role: low values mean prompts change between turns more than they should.
- **Harness overhead share:** how much of each run is the harness's injected context.
- **Escalation cost:** tokens per ladder rung, and how often climbing actually paid off.
- **Trends over time:** per project and per model, to catch regressions after config or model changes.

**Totals**
- **End-of-run summary** in the approval UI: total tokens, split by role and model, wasted share, cache-read ratio.
- **Project totals:** running and lifetime totals in the History view and in the export (JSONL and CSV).
- **Soft budgets (optional):** per run or per project; Hermes warns when a run goes well above the usual cost for its task kind (e.g. *"This run has used 2× the usual tokens for an engine task."*). Warning only: never stops a run on its own.
- **External tools:** the SQLite index can also be read by a dashboard like Grafana on the always-on server.

### Retention
- **The event log is kept forever** (small).
- **Raw transcripts and screenshots** are compressed after a configurable number of days, with an optional per-project size cap; when the cap is hit, the oldest raw blobs are pruned but their **events, hashes and summaries stay**, so the chain remains verifiable.
- Retention settings are per project and logged when changed.

---

## 8. Distributed Mode: One Orchestrator, Remote Workers

A single orchestrator sends tasks to worker daemons on several machines. (Peer orchestrators were considered and set aside; if ever needed, use a hierarchy of sub-orchestrators sharing state through a task board, not chat.)

### Deployment roles: any machine, any combination
Three roles, one install: **orchestrator**, **worker**, **client** (the VS Code extension).
```
harness serve --role orchestrator,worker    # e.g. laptop doing both
harness serve --role worker                  # e.g. desktop with Unity/Unreal
```
The extension just points at an orchestrator address (`localhost` or a Tailscale name).

| Setup | Orchestrator | Workers | Client |
|---|---|---|---|
| All-in-one | laptop | laptop | laptop |
| Client + orchestrator | laptop | desktop (+ others) | laptop |
| Dedicated | Fedora server | desktop (+ others) | any machine |

- **The orchestrator runs no model CLIs itself.** Routing, scanning and planning are dispatched to workers like any other task, so any machine can orchestrate without being logged in to the CLIs.
  - Scan and plan jobs are routed **preferentially to a worker that already has the repo locally** (for engine projects: the machine with the project checkout), never one that would have to clone it.
  - They run in a **throwaway worktree at the run base SHA** sent by the orchestrator. Cheap: worktrees share the repo's object store, and reading files doesn't need `Library/`/`Intermediate/`.
  - The scan summary is **cached per SHA** on the orchestrator and reused by the planner and reviewers.
- **Exactly one orchestrator per fleet:** workers and clients are configured with a fleet ID and the current orchestrator address; a lease prevents a second machine from taking over while the first is active, and workers reject unknown orchestrators.
- **Moving the orchestrator:** its state is one SQLite file plus run logs. Stop it with no tasks running, copy the state, start it on the new machine, update the address.
- **Client + orchestrator on a laptop:** closing the lid pauses the fleet; the UI warns before sleep when tasks are queued. Workers reconnect on wake and resume or re-queue tasks.
- **The git remote is independent of the orchestrator** and lives on an always-on machine (the Fedora server), so it's reachable whichever machine orchestrates.

### Networking: Tailscale
- Machines address each other by **MagicDNS names** (`fedora-server`, `desktop`, …).
- **Tailscale ACLs** restrict who talks to whom (e.g. only the orchestrator may call worker daemons; clients only reach the orchestrator).
- **Tailscale identity** (which node/user a connection comes from) is checked in addition to per-worker tokens.
- Nothing is exposed through the public dynamic-DNS name.

### Raspberry Pi 3B
Not used as orchestrator or git host (1 GB RAM shared with nginx/Pi-hole, microSD writes for logs, 100 Mbit Ethernet on USB 2 too slow for LFS). Optional helper role: **wake-on-LAN** for the desktop when engine tasks are queued, and an always-on status page.

### Example topology (dedicated setup)
```
            ┌──────────────────────────┐
            │ Orchestrator             │
            │ Fedora server (always-on)│
            │ + git remote (Gitea)     │
            └─────┬──────────────┬─────┘
       MCP/HTTP   │              │   MCP/HTTP
     (private net)│              │
   ┌──────────────▼───┐   ┌──────▼───────────┐
   │ Worker daemon    │   │ Worker daemon    │
   │ Fedora desktop   │   │ Laptop / other   │
   │ claude + agy     │   │ claude + agy     │
   │ Unreal + Unity   │   │ code-only tasks  │
   └──────────────────┘   └──────────────────┘
        push/pull task branches to the server's git remote
```

- **Desktop availability:** the desktop is the only engine-capable worker; engine tasks wait while it's asleep/offline. Settings: keep awake while engine tasks are queued; wake-on-LAN from the server or the Pi.
- **Approvals from anywhere:** the approval UI always shows which machine and editor a task touched.

- **Worker daemon** on each machine exposes `run_task`, `get_status`, `cancel`, `get_capabilities` over MCP/HTTP, and runs the CLI runners **locally**, with that machine's own logged-in `claude`/`agy` (each machine signed in to the user's own subscriptions; credentials never leave the machine).
- **Capabilities:** OS, GPU, installed engines and versions, open editor projects, installed CLIs and which accounts they're logged in to.
- **Routing:** `requires` in the task spec; engine tasks go to the machine with the matching editor/project open.
- **Code moves only via git:** workers fetch the base commit, work, push a task branch; the orchestrator's merge is still the approval step. Git LFS (or Perforce) for large binaries.
- **Remote engine tasks are owned by the worker daemon.** On its own machine the daemon performs: dirty-tree guard, checkpoint creation, the editor lifecycle hooks, candidate snapshot, pushing the candidate ref to the remote for review, and rollback. It holds its **local main-checkout lock** until the orchestrator sends an explicit **`release_lock(approve | reject)`** after the user decides:
  - `approve`: commit/fast-forward to the candidate, push, delete refs, release
  - `reject`: revert unsaved editor state → restore from checkpoint → reload assets, delete refs, release
- **Crash/disconnect recovery:** if the daemon restarts or reconnects and finds an unresolved engine task (checkpoint ref present, lock held), it **rolls that task back first** (same rejection sequence) and reports it as lost to the orchestrator **before** declaring itself ready. The orchestrator re-queues it from its base commit.
- **`sync_main` before every task** (part of the daemon protocol): the daemon verifies its main checkout is **clean** and at the **expected base SHA** sent by the orchestrator, fast-forwarding to it if needed; if the editor is open, it reloads assets changed by the pull. If the checkout is dirty or can't fast-forward, the daemon **refuses the task** and reports why. This keeps a remote machine's open editor in sync with merges approved elsewhere.
- **Security:** private network only (Tailscale/WireGuard), never exposed through the public dynamic-DNS name; per-worker tokens or mTLS; allowlists enforced by the daemon; restricted OS user limited to project directories; logs on both ends.
- **Failure handling:** heartbeats; lost tasks re-queued from a fresh checkout; per-task timeouts; idempotent `cancel`; durable task state (e.g. SQLite).
- Quota awareness is **per account**, so two machines on the same subscription share one budget.

---

## 9. Fallback: MCP-Server Mode (later, optional)

If Claude's headless credit pool proves too small: the harness additionally exposes a coordination MCP server (`get_next_task`, `submit_result`, `get_review_queue`, `submit_review`) that **interactive** Claude Code sessions connect to, drawing from the main subscription quota. Same scheduler, locks and approval flow; only the runner changes. Trade-off: the agent must follow the protocol, sessions must be started, less visibility.

---

## 10. Build Order

0. **Spike #0 (do first, ~1 evening).** For both `claude -p` and `agy -p`:
   - run inside a fresh git worktree, with API-key env vars stripped
   - confirm usage counts against the **subscription** (not API billing)
   - run **without a TTY** (subprocess with pipes); check for the `agy` dropped-stdout/hang bugs; try a PTY wrapper if needed
   - stream-json output and schema-enforced structured output
   - session resume
   - Claude: `--tools`/`--allowedTools`/`--disallowedTools`, `--mcp-config` + `--strict-mcp-config`, `--permission-mode`, `--settings`
   - Antigravity: how far project-level permissions/MCP config can **narrow** user settings; how to inject a system prompt
   - first-run trust prompts in new worktrees
   - repeated connect/disconnect of unreal-mcp across sequential CLI runs
   - adding a per-run local MCP server (`harness-mcp`) in both CLIs
   - whether `agy` can read rules/system-prompt from a **separate file** (e.g. under `.harness/run/`) instead of the project's `AGENTS.md`
   - whether the harness can open a **short-lived MCP client connection** to the editor MCP between CLI runs (and whether `unity-cli` covers save/revert/reload)
   - which editor MCP commands exist for save-all, revert-unsaved and asset reload (Unreal and Unity)
   - **record exact model IDs** from `agy models` and the Claude aliases/full names that work on your plan
   - **token usage reporting:** exact `usage` / `result` fields in Claude's `stream-json`; what `agy` reports per turn and per run (if anything) and in which events
   - **subagent usage:** run a Claude task that spawns internal subagents; check how their turns appear (`parent_tool_use_id`, duplicated messages across stream events), whether the `result` total includes them, and that the parser's per-turn sum reconciles with it. Same for `agy` if it has an equivalent. Also decide whether worker roles may use subagents at all (`--disallowedTools` can turn them off)
   - **Diversion:** the open items in §3a (exact restore, workspace at a commit, shelves with binaries, branch/checkout speed, pausing auto-sync), plus both CLIs running inside a Diversion workspace
1. **Core + event stream + history + Claude runner:** one worker, one task, process groups, watchdog, schema result, env stripping, local `WorkerTransport`. **Every event persisted from day one** (append-only JSONL, hash chain, blobs, redaction), **including `usage.*` events**; the SQLite index and token dashboard can come later.
2. **Antigravity runner** (PTY wrapper if needed), same interface.
3. **Role configs → CLI config generation** (flags, generated MCP config/settings, project rules) and **`harness-mcp`** with `run_preset`.
4. **Reviewer** and structured worker → reviewer handoff, cross-family review rule, auto-escalation ladder, tier/override config layers.
5. **Orchestrator:** task DAG, **plan review** (max 2 rounds) and **final review vs request**, run base + integration ref, moved-base policy, `engine`/`code` labels, dirty-tree guard, checkpoint and candidate refs, main-checkout lock (held through review), editor lifecycle hooks, per-run file cleanup + `.git/info/exclude`.
6. **Quota-aware scheduler:** per-account caps, pause/backoff, re-queue.
7. **Worktrees** for parallel `code` tasks; throwaway environments for read-only roles. **Diversion adapter** (§3a) once the git adapter is solid.
8. **VS Code extension:** chat panel, task tree, live CLI event view, diff/merge approval, Roles panel, History view ("why did this change?", replay), "run active" status bar indicator + main-checkout file watcher. **Personas (§2b):** character sheets, studio feed, "show raw" toggle, Hermes templates; then Mnemosyne's journals once the history index exists.
9. **Distributed mode:** worker daemon owning the remote engine-task lifecycle (`release_lock`, crash recovery), capability routing, candidate refs on the shared git remote, private network and auth, heartbeats, durable state.
10. *(Optional)* MCP-server mode for interactive Claude sessions (§9); hierarchical sub-orchestrators.

---

## 11. Principles

- **Subscriptions only:** no API keys anywhere, ever; refuse to start rather than silently bill.
- **Official binaries only:** never touch or proxy OAuth tokens.
- **The harness owns the workflow;** the CLIs own model calls, tools, skills and MCP.
- **Your branch moves only at final approval;** work accumulates in a per-run integration ref, and nothing is merged in a form that wasn't verified.
- **Enforce permissions in layers:** CLI flags where possible, disposable environments where not, git as the final gate.
- **Core speaks only events;** every UI is a subscriber.
- **Schema-checked results,** never parsed prose.
- **Log everything, per project, forever:** append-only, hash-chained, redacted before writing, linked to commits via trailers.
- **Everything in editable config:** roles, prompts, presets, routing, personas.
- **Personas are presentation only:** facts first in plain language; they never change routing, verdicts or structured output.
- **TypeScript throughout;** core runnable from the terminal without VS Code.
- **Location-agnostic workers;** never expose workers publicly.

---

## 12. Open Questions

- Spike #0 results for Antigravity: system prompt injection, permission/MCP narrowing, non-TTY behaviour
- Personas: whether `free_text` voice lines measurably change review accept/reject rates (compare against `display_only` runs before making it the default)
- Actual size of Claude's headless credit pool vs. expected workload; whether §9 is needed (logged token usage gives the workload side of this)
- How closely logged token counts track each subscription's quota consumption
- Antigravity quota limits for headless use on Google AI Pro
- Tuning the default ladder per task kind (e.g. should engine tasks start at `strong`?)
- Whether escalated attempts should default to fresh-from-checkpoint or continue-from-attempt for long engine tasks
- How the Reviewer gets build/test results for engine tasks (headless build preset vs. editor MCP)
- Dirty-tree default: refuse vs. auto-snapshot
- Which editor MCP commands cover save-all / revert-unsaved / reload in Unreal and Unity, and how good the user-prompt fallback needs to be
- Lease mechanism details for "one orchestrator per fleet" (file lease on the git server vs. worker-side check)
- How remote workers get an editor open on the right project (manual vs. daemon launches it)
- Perforce/Plastic adapter scope, if any project needs it (same adapter interface as §3a)
- Diversion: candidate as commit on a task branch vs. shelf; size threshold for allowing worktrees on Linux

---

## References

- Anthropic, Claude Code legal & compliance (subscription OAuth only for official apps): https://code.claude.com/docs/en/legal-and-compliance
- Gemini CLI terms (third-party use of its OAuth prohibited): https://www.geminicli.com/docs/resources/tos-privacy
- Google forum answer: orchestrating `agy` headless as a local child process is supported: https://discuss.ai.google.dev/t/is-external-orchestration-of-antigravity-cli-headless-mode-supported-with-account-based-usage/183051
- Antigravity CLI headless mode: https://antigravity.google/docs/cli/headless
- Antigravity skills: https://antigravity.google/docs/skills
- `agy` non-TTY issues: https://github.com/google-antigravity/antigravity-cli/issues/76, https://github.com/google-antigravity/antigravity-cli/issues/318
- Report on Claude's separate headless credit pool: https://tech-insider.org/claude-code-agent-pricing-split-2026/
- Diversion agent quickstart (dv CLI, worktrees, auto-sync, non-interactive use): https://docs.diversion.dev/agent-quickstart
- Diversion branching & workspaces: https://docs.diversion.dev/basic/working-in-parallel
