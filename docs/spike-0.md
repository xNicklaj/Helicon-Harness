# Spike #0 checklist

Spike #0 (design §10) must run on **your** machine, signed in to **your** subscriptions. It could not run
where this code was written. Every CLI behaviour that was unverified while writing the code is collected in one place
so the results only change configuration, never the orchestrator:

| What | Where the answer goes |
|---|---|
| Claude flags (`--max-turns`, `--setting-sources`, extra args) | `ClaudeFlavor` in `packages/core/src/runners/claude.ts` (or `createHarness({ claudeFlavor })`) |
| Antigravity flags, system-prompt injection, schema flag, MCP config flag, resume flag, effort encoding, PTY | `AgyFlavor` in `packages/core/src/runners/agy.ts` (or `createHarness({ agyFlavor })`) |
| Exact model ids | `models:` in `~/.harness/roles.yaml` (overrides `BUILTIN_DEFAULTS.models`) |
| Diversion commands | `DvFlavor` in `packages/core/src/vcs/diversion.ts` |
| Editor save / revert / reload | `.harness/project.yaml` → `editor.mcp.tools` or `editor.cli` |

## Automated part

```sh
npm run build
node packages/core/dist/cli/main.js spike --out spike-0-report.json
```

This makes a few tiny **fast-tier** calls on your subscriptions. It checks:

- API-key variables are stripped from the child environment (`ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, …).
- `claude -p` without a TTY in a fresh git worktree: stream-json, `--json-schema` → `structured_output`,
  `apiKeySource` in the init event (it must be `none`, meaning the subscription login is used), per-message `usage`
  (counts unique message ids), `result.usage`, `--strict-mcp-config` with a per-run `harness-mcp`, `--max-turns`,
  and `--resume`.
- `agy --version`, flags in `--help`, `agy models`, and `agy -p --output-format stream-json` without a TTY. If it
  prints 0 lines (the known dropped-stdout bug), it retries through `script(1)`. When the PTY run works, set
  `pty: "script"` in `AgyFlavor`.

## Manual part

Tick these off and write the results into the report or this file.

### Both CLIs
- [ ] Usage really counts against the **subscription**. Check each account's usage page after the spike runs.
      Overage / "extra usage" billing is **off** in both accounts.
- [ ] First-run trust prompts in a brand-new worktree: does a headless run block? If so, write the CLI's project
      trust settings before launch (add it to the runner's `build()`).
- [ ] Quota error text for each CLI. Check that `looksLikeQuota` / `parseRetryAfter` in `runners/stream.ts` match it,
      and add the real strings to the tests.

### Claude Code
- [ ] `--tools` / `--allowedTools` / `--disallowedTools`: confirm that a role with `tools: [Read, Grep, Glob]` cannot edit.
- [ ] `--permission-mode dontAsk` for read-only roles and `acceptEdits` for workers: no prompt blocks.
- [ ] `--settings` JSON string accepted.
- [ ] Subagents: run a task that spawns one. Check that its turns carry `parent_tool_use_id`, that the `result` total
      includes them, and that no `usage.mismatch` event appears. Worker roles have subagents off by default
      (`allow_subagents: false` → `--disallowedTools Task,Agent`).

### Antigravity (`agy`)
- [ ] How the system prompt is injected. The default `prompt_prefix` never touches `AGENTS.md`. If `agy` can read
      rules from a separate file, set `systemPrompt: { strategy: "rules_file", flag: "<flag>" }`. The file is written
      to `.harness/run/` and deleted on exit.
- [ ] How far project-level permissions and MCP config can **narrow** user settings. Read-only agy roles are enforced
      by throwaway worktrees either way (design §5).
- [ ] Schema-enforced output: the flag name and the event that carries `structured_output`.
- [ ] Per-turn and per-run usage fields (the parser accepts `usage`, `stats` and `usageMetadata`).
- [ ] Resume flag (`--conversation` vs `--resume`).
- [ ] Effort as a model-id suffix (`gemini-4-hydrogen-xhigh`) or as a flag.
- [ ] Adding a per-run MCP server (`harness-mcp`). If it works, set `mcpConfigFlag`. Without it, agy workers have no
      `run_preset`: their acceptance checks still run, because the harness runs `checks` itself.

### Editors
- [ ] Repeated connect/disconnect of unreal-mcp / unity-mcp across sequential CLI runs.
- [ ] A short-lived MCP client from the harness to the editor MCP between CLI runs (`LayeredEditorHooks`).
- [ ] Which editor MCP tools (or `unity-cli` commands) do save-all, revert-unsaved and asset reload. Put them in
      `.harness/project.yaml`:

```yaml
engine: unity
editor:
  mcp:
    command: unity-mcp
    tools:
      save_all: { name: save_all_assets }
      revert_unsaved: { name: revert_scene }
      reload: { name: refresh_assets }
  cli:
    reload: unity-cli refresh
```

When neither works, the harness asks you to do the step and keeps the main-checkout lock until you confirm.

### Diversion
- [ ] The exact semantics of `dv reset --all --clean -f` for restoring a workspace exactly (untracked files included).
- [ ] `dv worktree add --ref <commit>` at a specific commit.
- [ ] Printing the current commit id (`DvFlavor.headCommand`), the `dv status` clean output (`cleanPattern`), and a
      diff command (`diffCommand`).
- [ ] Whether shelves reliably hold binary assets.
- [ ] Branch create/delete and checkout speed on a real Unity/Unreal project.
- [ ] Whether auto-sync can be paused per workspace.
- [ ] Both CLIs running inside a Diversion workspace.
