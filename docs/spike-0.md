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

## Results (2026-11-29, Windows 11, Claude Code 2.1.318, agy 1.5.20)

The automated probes pass. Ticked items below were checked with small real calls; unticked ones are still open.

**Claude token accounting** (found here, fixed in `runners/stream.ts` and `runners/base.ts`):

- `assistant` events carry only the starting output count. Final per-turn counts come from `message_delta`
  (`--include-partial-messages`).
- Run totals come from `result.modelUsage`, because `result.usage` leaves out subagents and background calls.
  `usage.mismatch` compares main-loop turns with `result.usage`.
- `modelUsage` and `total_cost_usd` cover the whole session, so a resumed run records the difference.
- Subagent turns are only partly streamed, so per-turn rows add up to less than the run total.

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
- `agy --version`, flags in `--help`, `agy models`, and `agy --output-format stream-json` with the prompt on stdin, without a TTY. If it
  prints 0 lines, it retries through `script(1)` (not available on Windows). If only the PTY run works, set
  `pty: "script"` in `AgyFlavor`.

## Manual part

Tick these off and write the results into the report or this file.

### Both CLIs
- [ ] Usage really counts against the **subscription**. Check each account's usage page after the spike runs.
      Overage / "extra usage" billing is **off** in both accounts.
- [x] First-run trust prompts: neither CLI blocked in a brand-new directory.
- [ ] Quota error text for each CLI. Check that `looksLikeQuota` / `parseRetryAfter` in `runners/stream.ts` match it,
      and add the real strings to the tests.

### Claude Code
- [x] A role with `tools: [Read, Grep, Glob]` could not edit.
- [x] `dontAsk` (read-only) and `acceptEdits` (worker): no prompt blocked.
- [x] `--settings` JSON string accepted.
- [x] Subagents: turns carry `parent_tool_use_id`; run totals include them and no `usage.mismatch` appears.
      Worker roles have subagents off by default (`allow_subagents: false` → `--disallowedTools Task,Agent`).

### Antigravity (`agy`)
- [x] System prompt: `prompt_prefix` is followed. `--help` shows no rules-file flag.
- [ ] Narrowing: in the default headless mode file writes **and shell commands** are **allowed**, also outside the
      working directory (an earlier note here said commands were auto-denied; they are not).
      `--settings '{"permissions":{"deny":["command(*)","write_file(*)"]}}'` blocks both, and `invoker.ts` sends these
      deny rules for roles without a shell or write tools. MCP calls are denied unless allowed. Still open:
      subagents, and limiting a worker's writes to its worktree. `--mode plan` wrote no workspace file. Project-level
      config files were not tested.
- [x] `--json-schema`; the final `result` event carries `result.structured_output`.
- [x] Usage: per turn in `step_update.usage`, totals in `result.usage` (`input_tokens`, `output_tokens` including
      `thinking_tokens`, `cache_read_tokens`). After a resume the totals cover the whole conversation, so the parser
      sums the turns. Whether subagent turns appear as steps is untested.
- [x] Resume: `--conversation <id>`.
- [x] Effort: base model id plus `--effort`. Only Hydrogen and Neon accept `xhigh`, none accepts `max`; the
      runner clamps. `-p`/`--print` takes the prompt as its value, so the runner sends the prompt on stdin instead.
- [x] Per-run MCP server: there is no flag, but a workspace plugin works headless
      (`.agents/plugins/<name>/{plugin.json,mcp_config.json}`). The server is named `<name>_<server>`, and calls are
      denied unless allowed by `mcp(<server>/*)`, `mcp(<server>/<tool>)` or `mcp(*)`; partial tool globs do not match.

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
