import type { EventBus } from "../events/bus.js";
import { McpStdioClient } from "../mcp/client.js";
import { exec } from "../util/exec.js";
import { tokenize } from "../presets/presets.js";
import { newId } from "../util/ids.js";

export type EditorAction = "save_all" | "revert_unsaved" | "reload" | "restart";

export interface HookContext {
  run?: string;
  task?: string;
  files?: string[];
  signal?: AbortSignal;
}

export interface HookResult {
  ok: boolean;
  via: "mcp" | "cli" | "user" | "none";
  detail?: string;
}

/**
 * Harness lifecycle hooks (§3 "Editor state around checkpoints"). Never agent
 * tools: they run between CLI runs, performed by the harness itself.
 */
export interface EditorHooks {
  readonly attached: boolean;
  perform(action: EditorAction, ctx: HookContext): Promise<HookResult>;
}

/** Code-only projects: nothing to do. */
export class NoEditor implements EditorHooks {
  readonly attached = false;
  async perform(): Promise<HookResult> {
    return { ok: true, via: "none" };
  }
}

export interface EditorConfig {
  engine: "unreal" | "unity";
  /** Short-lived MCP client connection to the editor MCP. */
  mcp?: { command: string; args?: string[]; env?: Record<string, string>; tools: Partial<Record<EditorAction, { name: string; args?: Record<string, unknown> }>> };
  /** Editor CLI commands per action (e.g. unity-cli), argv-tokenized, never through a shell. */
  cli?: Partial<Record<EditorAction, string>>;
  cwd: string;
}

const USER_TEXT: Record<EditorAction, string> = {
  save_all: "Save all open assets and scenes in the editor (File → Save All), then confirm.",
  revert_unsaved: "Discard unsaved changes in the editor (close the scene/level without saving), then confirm.",
  reload: "Reload changed assets in the editor (reimport / refresh), then confirm.",
  restart: "Close the editor without saving and reopen the project, then confirm.",
};

/** Tries the editor MCP, then the editor CLI, then asks the user and waits. */
export class LayeredEditorHooks implements EditorHooks {
  readonly attached = true;
  constructor(
    private cfg: EditorConfig,
    private bus: EventBus,
  ) {}

  async perform(action: EditorAction, ctx: HookContext): Promise<HookResult> {
    const res = await this.tryAll(action, ctx);
    this.bus.emit({ type: "editor.hook", run: ctx.run, task: ctx.task, data: { action, engine: this.cfg.engine, ...res } });
    return res;
  }

  private async tryAll(action: EditorAction, ctx: HookContext): Promise<HookResult> {
    const errors: string[] = [];
    const tool = this.cfg.mcp?.tools[action];
    if (this.cfg.mcp && tool) {
      const client = new McpStdioClient({ ...this.cfg.mcp, cwd: this.cfg.cwd });
      try {
        await client.connect();
        const r = await client.callTool(tool.name, { ...tool.args, ...(ctx.files && action === "reload" ? { paths: ctx.files } : {}) });
        if (!r.isError) return { ok: true, via: "mcp" };
        errors.push(`mcp: ${JSON.stringify(r.content).slice(0, 300)}`);
      } catch (e) {
        errors.push(`mcp: ${(e as Error).message}`);
      } finally {
        client.close();
      }
    }
    const cmd = this.cfg.cli?.[action];
    if (cmd) {
      const argv = tokenize(cmd);
      const r = await exec(argv[0]!, argv.slice(1), { cwd: this.cfg.cwd, check: false }).catch((e) => ({ code: 127, stdout: "", stderr: String(e) }));
      if (r.code === 0) return { ok: true, via: "cli" };
      errors.push(`cli: exit ${r.code} ${r.stderr.slice(0, 300)}`);
    }
    // Fallback: the user does it; the main-checkout lock is not released until they confirm.
    const id = newId("editor");
    this.bus.emit({
      type: "editor.action_required",
      run: ctx.run,
      task: ctx.task,
      data: { approvalId: id, action, engine: this.cfg.engine, message: USER_TEXT[action], errors },
    });
    await this.bus.waitForResponse(id, ctx.signal);
    return { ok: true, via: "user", detail: errors.join("; ") || undefined };
  }
}
