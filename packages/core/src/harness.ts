import { join } from "node:path";
import { hostname } from "node:os";
import { EventBus } from "./events/bus.js";
import { HistoryRecorder } from "./history/recorder.js";
import { Redactor } from "./history/redact.js";
import { ClaudeRunner, type ClaudeFlavor, DEFAULT_CLAUDE_FLAVOR } from "./runners/claude.js";
import { AgyRunner, type AgyFlavor, DEFAULT_AGY_FLAVOR } from "./runners/agy.js";
import { loadProject, type Project } from "./orchestrator/project.js";
import { Orchestrator } from "./orchestrator/orchestrator.js";
import type { CliRunner } from "./runners/types.js";

export interface HarnessOptions {
  projectRoot: string;
  home?: string;
  stateDir?: string;
  machine?: string;
  binaries?: { claude?: string; agy?: string };
  claudeFlavor?: Partial<ClaudeFlavor>;
  agyFlavor?: Partial<AgyFlavor>;
  runOverride?: unknown;
  /** Replace runners entirely (tests, remote transports). */
  runners?: Partial<Record<"claude" | "agy", CliRunner>>;
  sqliteIndex?: boolean;
}

export interface Harness {
  bus: EventBus;
  project: Project;
  recorder: HistoryRecorder;
  orchestrator: Orchestrator;
  close(): void;
}

/** Wires bus → history → project → runners → orchestrator. */
export function createHarness(o: HarnessOptions): Harness {
  const machine = o.machine ?? hostname();
  const bus = new EventBus({ machine });
  const project = loadProject(o.projectRoot, bus, { home: o.home, stateDir: o.stateDir, runOverride: o.runOverride });
  bus.context.project = project.name;
  const recorder = new HistoryRecorder(bus, join(project.stateDir, "history"), { redactor: new Redactor(), index: o.sqliteIndex });
  const runners: Record<"claude" | "agy", CliRunner> = {
    claude: o.runners?.claude ?? new ClaudeRunner(bus, { binary: o.binaries?.claude ?? "claude", history: recorder.log, machine }, { ...DEFAULT_CLAUDE_FLAVOR, ...o.claudeFlavor }),
    agy: o.runners?.agy ?? new AgyRunner(bus, { binary: o.binaries?.agy ?? "agy", history: recorder.log, machine }, { ...DEFAULT_AGY_FLAVOR, ...o.agyFlavor }),
  };
  const orchestrator = new Orchestrator(project, bus, runners);
  return {
    bus,
    project,
    recorder,
    orchestrator,
    close() {
      orchestrator.pool.dispose();
      recorder.close();
    },
  };
}
