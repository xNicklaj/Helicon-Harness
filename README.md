# Helicon Harness

A multi-model agent harness. An **orchestrator**, **workers** and **reviewers** work together. Each runs on Claude or
Gemini with its own system prompt and permissions. The harness never calls a model API. It runs the official
`claude` and `agy` CLIs as headless child processes on your **paid subscriptions**: no API keys, ever.

The design is in [`docs/design.md`](docs/design.md). Section numbers below (§) refer to it.

```
packages/
  core/              standalone TypeScript package + `harness` CLI (terminal, no VS Code needed)
  worker-daemon/     `harness-serve`: worker for distributed mode (§8)
  vscode-extension/  thin VS Code UI on top of core
docs/
  design.md          the design
  spike-0.md         what must be verified on a real machine, and where the answers go
```

## Status

| Area | State |
|---|---|
| Event stream, history (JSONL + hash chain, blobs, redaction, SQLite index, usage events) | done, tested |
| Claude runner (flags, stream-json, schema result, process groups, watchdog, API-key stripping, `apiKeySource` guard, quota detection, usage dedupe and reconciliation) | done; tested against a fake CLI |
| Antigravity runner (same interface; every unverified flag isolated in `AgyFlavor`, optional PTY via `script(1)`) | done; flags confirmed on agy 1.5.20 (Spike #0); no per-run MCP |
| Role configs → CLI flags, generated MCP config, `harness-mcp` with `run_preset` | done, tested |
| Override layers with per-value provenance, tiers, fallbacks, hard cross-family rule, escalation ladder | done, tested |
| Orchestrator: route → scan (cached per SHA) → plan → plan review (max 2 rounds) → approval → DAG → per-task loop → final review → follow-ups → approval → promote / roll back | done, end-to-end tested |
| Git adapter: run base, integration ref, checkpoints, candidate refs, worktrees, moved-base policy (merge-tree), promote, roll back, commit trailers | done, tested |
| Engine tasks: main-checkout lock held through review, editor lifecycle hooks (MCP → editor CLI → ask user) | done, tested with stub editor commands |
| Quota-aware scheduler, per-account concurrency caps | done, tested |
| Personas: cast, voice lines (`free_text`), Hermes templates, journals with provenance/confirmation | done |
| Diversion adapter | written from the docs; **untested** (no `dv` here). Gaps listed in `DvFlavor` and docs/spike-0.md |
| Worker daemon: auth + fleet + orchestrator lease, durable event buffer with ack/replay, cancel, `sync_main`, `release_lock`, crash recovery, Tailscale peer check, `RemoteRunner` | done, tested over localhost |
| Distributed orchestration (capability routing, pushing candidate refs to the shared remote, remote worktrees) | **not wired yet**: the daemon protocol and client exist; see "Next steps" |
| VS Code extension: studio feed + approvals + show-raw, task tree, run-active status bar, main-checkout save watcher, Roles panel, History, "Why did this change?", token dashboard | builds and type-checks; **not run inside VS Code yet** |
| MCP-server fallback mode (§9) | not started (optional) |

`npm test` runs 63 tests: 55 in core (one only on Windows), 6 in the worker daemon, 2 in the extension. On Windows many fail because the fake CLI is a shebang
script and git converts line endings. The end-to-end tests drive the real orchestrator,
git and processes. Only the two model CLIs are replaced, by a scripted fake (`packages/core/test/fixtures/fake-cli.mjs`).

## Quick start

Needs Node ≥ 22.5, git ≥ 2.38, and `claude` and/or `agy` installed and logged in.

```sh
npm install
npm run build
npm test

# in your project
node /path/to/packages/core/dist/cli/main.js init --engine unity     # writes .harness/
node /path/to/packages/core/dist/cli/main.js roles --check-models    # resolved chains, provenance, validation
node /path/to/packages/core/dist/cli/main.js run "Add save-slot UI to the pause menu"
```

Run Spike #0 (`harness spike`, see [docs/spike-0.md](docs/spike-0.md)) on each new machine or CLI version.

`harness run` shows the studio feed in the terminal. It asks for your decisions: clarifying questions, plan approval
(or feedback to revise), editor actions, and final approval (`approve` / `reject` / `followup`). Ctrl-C cancels and
rolls back. Your branch moves **only** at final approval.

Other commands: `harness history verify|tail|stats|export [--csv]|compact`, `harness gc`, `harness defaults`.

## Project configuration (`.harness/`, committed)

```
.harness/
  project.yaml       vcs, engine, project_file, personas, editor hooks, watcher_ignore, conflicts
  commands.yaml      named presets (the only way agents run commands; no shell)
  mcp-groups.yaml    project MCP servers tasks may request (unreal-mcp, unity-mcp, …); your own are ticked per run in Studio
  roles/*.yaml       project override layer (a full fragment, or one role per file: `name: reviewer`)
  prompts/*.md       optional system-prompt overrides (`system_prompt: prompts/reviewer.md`)
  studio/*.yaml      optional character-sheet overrides
  run/               per-run generated files; in .git/info/exclude, deleted when each CLI exits
  worktrees/         per-task checkouts; in .git/info/exclude, removed after use
```

Override layers, lowest first: built-in defaults (`harness defaults`), then `~/.harness/roles.yaml`, then
`.harness/roles/*.yaml`, then a per-run override (`--override file.yaml`). `harness roles` and the Roles panel show
which layer set each value.

Example preset with a validated parameter. The parameter is substituted into one argv element and never into a
shell string:

```yaml
unreal_tests:
  run: UnrealEditor-Cmd "{project}" -ExecCmds="Automation RunTests {filter};Quit" -unattended -nullrhi
  params: { filter: { pattern: "^[A-Za-z0-9_.]+$" } }
```

Task specs can list `checks: [tests, lint]`; a task that lists none gets `tests`, if that preset exists. The harness
runs these presets itself on every candidate and passes the real output to the reviewer. A failing check counts as a
failed attempt.

## Guarantees and where they are enforced

- **Subscriptions only.** `runners/env.ts` strips API-key variables from every child, and a role that sets one
  refuses to start. The Claude runner also aborts if the CLI reports `apiKeySource` ≠ `none`.
- **Your branch moves only at final approval.** Work collects on `refs/harness/runs/<id>/integration`. A run with only
  code tasks never touches your checkout. Engine tasks use a local-only `harness/run-<id>` branch (`vcs/git.ts`).
- **Nothing is merged unverified.** A candidate rebased onto a moved base is stored under its own `-rebased` ref,
  then re-checked (plus a quick cross-family review if files overlap) before it is merged. Conflicts are never
  resolved automatically (`task-loop.ts` `mergeVerified`).
- **Cross-family review.** `resolveRole` never puts a same-family model in a reviewer chain. When the other family's
  quota is paused, the review **waits** and does not fall back (`invoker.ts`).
- **Permissions in layers.** Claude runs with CLI flags (`--tools`, `--allowedTools`, `--disallowedTools Bash,Task,Agent`,
  `--strict-mcp-config`). agy runs commands and writes files by default, so a role without `bash: true` gets a session
  deny rule for commands, and a read-only role one for file writes too. This is not a sandbox: an agy worker can still
  write outside its worktree. Read-only roles also get disposable worktrees. Engine reviewers in the main checkout run
  on Claude with read-only editor MCP tools only. Git is the final gate.
- **Schema-checked results.** Each result is checked against the JSON Schemas in `schemas/index.ts`. A missing or
  invalid result gets one `--resume`; after that the attempt counts as failed.
- **Everything logged.** Each project's history lives under `~/.harness/projects/<name>/history/`. Entries are
  redacted before they are written, hash-chained (`harness history verify`), and linked to commits through
  `Harness-Run` / `Harness-Task` / `Harness-Models` trailers.

## Distributed mode (partial)

```yaml
# ~/.harness/worker.yaml on the desktop
fleet: home
token_file: ~/.harness/worker.token
listen: { host: 100.101.102.103, port: 7433 }   # Tailscale address only
allowed_peers: [fedora-server]
projects: [{ name: forest-rpg, root: /home/me/forest-rpg }]
```

`harness-serve --config ~/.harness/worker.yaml` starts the daemon. It rolls back any unresolved engine task before it
reports ready. On the orchestrator side, `new RemoteRunner("claude", new WorkerClient({...}, bus, blobs))` can be
passed as `createHarness({ runners })`. That works today when worker and orchestrator see the same paths.

## Next steps

1. Finish Spike #0: the unticked items in [docs/spike-0.md](docs/spike-0.md).
2. Distributed orchestration. Route by `requires` and worker capabilities. Push candidate refs to the shared remote and
   have workers fetch them. Create worktrees on the worker. Run remote engine tasks through `acquire_lock` /
   `release_lock`, and send scan/plan jobs to the worker that already has the repo.
3. Try the extension inside VS Code (`packages/vscode-extension`: `npm run build`, then F5 with that folder open).
4. Main-checkout watcher: detect changes from other processes. VS Code saves are handled; "move my edits to a shelf"
   is not implemented yet, so the choices are keep / abort.
5. Router learning ("start one tier higher" from escalation stats), and making journal lesson text model-written.
