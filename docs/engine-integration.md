# Unity and Unreal Engine 5 integration plan

Status: proposal, 2026-11-30. Nothing here is built yet. Extends §3 and §7 of [design.md](design.md).

## Goal

Every Helicon agent, on both `claude` and `agy`, can use Unity's and Epic's own tools. Only one agent at a time can change the editor.

## Official pieces

| Piece | Unity | Unreal Engine 5.8+ |
|---|---|---|
| Live editor (MCP) | `unity mcp` (stdio, Unity CLI) with the `com.unity.pipeline` package | **Unreal MCP** plugin (`ModelContextProtocol`, experimental) plus `AllToolsets`, HTTP at `http://127.0.0.1:8000/mcp` |
| Agent skills | `unity` plugin ([unity-agent-plugin](https://github.com/Unity-Technologies/unity-agent-plugin)) | `unreal-engine-skills-for-claude-code` plugin, plus project skills served by the editor (`AgentSkillToolset`) |
| Headless build and test | `unity test`, `unity build`, `unity recompile` | `UnrealEditor-Cmd` automation tests, `RunUAT BuildCookRun` |
| Minimum version | Unity 6.0 | UE 5.8 |

Do not use the MCP server inside `com.unity.ai.assistant`: [Unity has deprecated it](https://docs.unity.com/en-us/unity-cli/replace-mcp-server-unity-cli) in favour of `unity mcp`.

## What this machine has (checked 2026-11-30)

- Unity CLI 1.0.0-beta.13 (latest is 1.1.0). Editors 6000.3.25f1 and 6000.6.0f1. The `Scrolls` project has Pipeline 0.7.0-exp.1, but its editor server was unreachable and `unity mcp` listed 0 tools. Cause not yet known.
- UE 5.8 with Unreal MCP and the toolsets. `Thesis` and `MoireShader` already enable them and have an `.mcp.json`. UE 5.6 is also installed; third-party guides say the official server starts at 5.8.
- Headless `claude -p` loads both plugins, including with `--strict-mcp-config` (36 skill names matched "unity" or "unreal").
- `agy` has neither plugin. Unity's passes `agy plugin validate` with 33 skills, but 7 skill bodies exceed agy's 24,000-byte limit and are cut off, `unity-cli` among them. Epic's is Claude-format; `agy plugin install` says it converts it (untested).

## Gaps in Helicon today (from reading the code, not reproduced)

1. **Reviewers can change the editor.** `mcpFor` ([invoker.ts](../packages/core/src/orchestrator/invoker.ts)) restricts a server only when `readOnlyEditor` is set. A reviewer in a throwaway worktree, or a code worker in a worktree, whose task lists an editor server gets all of its tools, aimed at the editor open on the main checkout.
2. **`harness init` writes commands that don't exist.** `unity-mcp` and `unreal-mcp` are not executables. The Unity command is `unity mcp`; Unreal is an HTTP URL.
3. **No HTTP servers.** `McpServerSpec` and the editor-hook client are stdio only.
4. **Most agents never get an editor.** Servers come only from `task.mcp_servers`, so the scanner, planner, plan reviewer and final reviewer get none. The planner prompt does not name the available servers either.
5. **Read-only access fails on Unreal.** Its default tool search exposes `list_toolsets`, `describe_toolset` and `call_tool`. The read-only patterns can't allow `call_tool` for reads alone, and restricted servers are dropped entirely on `agy`.

## Design

### One gate in front of each editor

A small stdio MCP server in Helicon, `editor-gate`, sits between each agent and the official server. It adds no tools. It forwards, and in read mode refuses anything not on a per-engine allowlist.

```
claude / agy  --stdio-->  editor-gate (read | write)  -->  unity mcp --project-path <main checkout>
                                                      -->  Unreal MCP (HTTP :8000)
```

- One enforcement point for both CLIs, so `agy` reviewers can inspect the editor too. This replaces the rule that engine reviews needing the editor must run on Claude.
- For Unreal, the gate reads the toolset and tool name inside `call_tool`. `ProgrammaticToolset` (runs scripts that call other tools) is write only.
- The editor hooks use the same gate, so the existing stdio client reaches Unreal without learning HTTP.
- Default is deny: a tool nobody has classified is a write.

Alternative considered: connect `claude` and `agy` straight to the official servers (both support HTTP; `agy` uses `serverUrl`) and filter with Claude hooks. Less code, but `agy` roles that must not write would get no editor at all.

### Who gets what

| Role | Skills | Editor |
|---|---|---|
| Engine worker, in the main checkout, holding the lock | yes | **write** |
| Code worker (worktree) | yes | read |
| Scanner, planner, plan reviewer | yes | read |
| Task reviewer, final reviewer | yes | read |
| Router, summarizer, journaler | no | none (open question 1) |

- Granted from `engine:` in `project.yaml`, not from the planner's task list. An editor that is closed gives a warning and the run continues from files.
- Agents outside the main checkout are told that the editor shows the main checkout, which may differ from their files and may be mid-change.
- Agents are told to use the MCP tools: Unity's skills prefer shelling out to `unity command`, and these roles have no shell.

### Code execution

Unity's `script eval` runs arbitrary C# in the editor. For an agent with `bash: false` that is a shell by another door. The gate denies it unless the project opts in (`editor: { allow_eval: true }`). Check for Unreal equivalents in step 0. The Unreal server showed no authentication in its source (it checks the `Origin` header), so any local process can call it; this is outside what Helicon can fix.

### Build and test

Add engine presets to `commands.yaml` at `init`. `run_preset` already works on both CLIs for every role with `commands`, so no new code is expected. To confirm: whether batch-mode runs can work while the editor has the same project open.

### Editor hooks

| Hook | Unity (candidate) | Unreal (candidate) |
|---|---|---|
| save_all | `unity command scene save` (scenes; confirm other assets) | `AssetTools.save_assets` with an empty list (saves all dirty) |
| reload | `unity recompile` plus asset refresh (confirm command) | confirm in step 0, else ask the user |
| revert_unsaved / restart | `unity close` (exits without saving) then `unity open` | no tool found yet; ask the user |

## Steps

Each step ships and is approved on its own.

| # | Step | Done when |
|---|---|---|
| 0 | **Spike, no product code.** Update the Unity CLI; get `Scrolls` reachable; start Unreal MCP. Record both tool lists, hook commands, two clients at once, reconnects, `agy` against HTTP. | Answers added to [spike-0.md](spike-0.md) |
| 1 | **Close gap 1.** Only the engine worker in the main checkout gets an editor server; everyone else gets none until step 3. | Test: reviewer and worktree worker receive no editor server |
| 2 | **Connect.** Fix `init` (gap 2), allow `{ type: http, url }` specs, translate to `serverUrl` for `agy`. | Both CLIs call a read tool on both editors |
| 3 | **Gate.** `editor-gate` with read and write modes and the allowlists from step 0. | Tests: write, eval and unknown tools refused in read mode, including inside `call_tool` |
| 4 | **Everyone.** Grant by role per the table; add the prompt notes. | End-to-end test of the table on both CLIs |
| 5 | **Skills on `agy`.** Install both plugins; deal with the 7 truncated skills. Document setup for both CLIs. | `agy` run lists the skills |
| 6 | **Hooks** defaults per engine. | Reject a task: editor ends matching disk |
| 7 | **Presets** for build and test. | A test preset passes on each engine |

Step 1 comes first because granting more agents access before it widens the hole. It does not need step 0.

## Left out

- **UE 5.7 and older, Unity before 6:** only community servers cover them.
- **Perforce MCP** (official, [p4mcp-server](https://github.com/perforce/p4mcp-server)): Helicon has no Perforce adapter. A search found no official Diversion or Fab MCP server.
- **Unity Gaming Services and AI asset CLIs** (`unity ugs`, `unity ai`): the plugin's skills cover services; `unity ai` is listed as an internal alpha.
- **Other connectors** (Figma, Trello, GameAnalytics docs): already selectable per run in Studio's MCP menu, `claude` side only for claude.ai connectors.

## Open questions

1. Router, summarizer and journaler have no tools and a 2-turn limit. Proposal: leave them without editor access. Include them anyway?
2. May Helicon agents run `script eval`? Proposal: off, opt-in per project.
3. Step 5 installs plugins into your global `agy` setup, which also affects your own sessions. Acceptable?

## Not verified

- Epic's documentation page did not load; Unreal facts come from the installed 5.8 source and Epic's plugin.
- No editor tool was called on either engine.
- Whether `unity mcp` marks tools as read-only, and the exact Unreal toolset names, are unknown until step 0.
