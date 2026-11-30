import * as vscode from "vscode";
import { createHarness, queryMcpServers, type AvailableMcpServer, type Harness, type HarnessEvent } from "@helicon/core";
import { LiveAgents } from "./live.js";

/** One harness per workspace folder, driven in-process (core is a library; the UI only subscribes). */
export class HarnessSession implements vscode.Disposable {
  readonly harness: Harness;
  readonly events: HarnessEvent[] = [];
  private emitter = new vscode.EventEmitter<HarnessEvent>();
  readonly onEvent = this.emitter.event;
  readonly live = new LiveAgents();
  private liveEmitter = new vscode.EventEmitter<HarnessEvent>();
  /** `agent.live` events, apart from `onEvent`: they come many times a second. */
  readonly onLive = this.liveEmitter.event;
  activeRun?: string;

  constructor(
    readonly folder: vscode.WorkspaceFolder,
    extensionPath: string,
    private memory: vscode.Memento,
  ) {
    process.env.HELICON_HARNESS_MCP ??= `${extensionPath}/dist/harness-mcp.js`;
    const cfg = vscode.workspace.getConfiguration("helicon");
    this.harness = createHarness({
      projectRoot: folder.uri.fsPath,
      machine: undefined,
      binaries: { claude: cfg.get("claudePath", "claude"), agy: cfg.get("agyPath", "agy") },
    });
    this.harness.bus.subscribe((e) => {
      if (e.type === "cli.event" || e.type === "usage.turn") return; // too chatty for the feed
      if (e.type === "agent.live") {
        // Only the start is replayed, to mark the block's place; its content comes from `live`.
        if (this.live.apply(e)) this.keep(e);
        return this.liveEmitter.fire(e);
      }
      this.keep(e);
      if (e.type === "run.started") this.activeRun = e.run;
      if (e.type === "run.finished") this.activeRun = undefined;
      this.emitter.fire(e);
    });
  }

  private keep(e: HarnessEvent): void {
    this.events.push(e);
    if (this.events.length > 5000) this.events.splice(0, 1000);
  }

  async start(prompt: string, attachments: string[] = []): Promise<void> {
    if (this.activeRun) throw new Error("a run is already active in this workspace");
    const s = await this.harness.orchestrator.run({ prompt, attachments, mcpServers: this.mcpSelected });
    vscode.window.showInformationMessage(`Helicon run ${s.runId}: ${s.status}${s.error ? ` (${s.error})` : ""}`);
  }

  /** MCP servers ticked for runs in this workspace. */
  get mcpSelected(): string[] {
    return this.memory.get<string[]>("helicon.mcp", []);
  }

  set mcpSelected(names: string[]) {
    void this.memory.update("helicon.mcp", names);
  }

  /** Studio sidebar width in pixels, once the user has resized it in this workspace. */
  get sidebarWidth(): number | undefined {
    return this.memory.get<number>("helicon.sidebarWidth");
  }

  set sidebarWidth(px: number) {
    void this.memory.update("helicon.sidebarWidth", px);
  }

  mcpServers(): Promise<AvailableMcpServer[]> {
    const claude = vscode.workspace.getConfiguration("helicon").get("claudePath", "claude");
    return queryMcpServers(this.folder.uri.fsPath, { claude });
  }

  cancel(): void {
    this.harness.bus.respond({ type: "cancel", run: this.activeRun, reason: "cancelled from VS Code" });
  }

  dispose(): void {
    this.harness.close();
    this.emitter.dispose();
    this.liveEmitter.dispose();
  }
}
