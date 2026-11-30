import { seatModel, type CharacterSheet, type HarnessConfig, type ModelEntry } from "@helicon/core";
import type { LatestRun } from "./live.js";

export interface AgentCard {
  name: string;
  model: string;
  /** Unset until the agent has run: effort belongs to the role it runs as, not to the agent. */
  effort?: string;
  status: "Idle" | "Working" | "Failed" | "Limit reached";
  /** Tokens in context at the latest turn of the run shown. */
  tokens?: number;
  /** The model's context window, when the model settings give one. */
  window?: number;
}

const status = (r: LatestRun): AgentCard["status"] =>
  r.running ? "Working" : r.status === "quota" ? "Limit reached" : r.status === "ok" || r.status === "cancelled" ? "Idle" : "Failed";

/** The sidebar's list: every cast member whose seat has a model, then any guest that has run. */
export function agentCards(cfg: HarnessConfig, cast: CharacterSheet[], runs: Map<string, LatestRun>): AgentCard[] {
  const find = (id: string) => cfg.models.find((m) => m.id === id);
  const card = (name: string, seat: ModelEntry | undefined, r?: LatestRun): AgentCard => {
    const m = r ? find(r.model) : seat;
    const base = { name, model: m?.label ?? r!.model, window: m?.context_window };
    return r ? { ...base, effort: r.effort, status: status(r), tokens: r.context } : { ...base, status: "Idle" };
  };
  const cards = cast.flatMap((c) => {
    const seat = seatModel(cfg, c.seat.family, c.seat.tier);
    return seat ? [card(c.name, seat, runs.get(c.name))] : [];
  });
  for (const [name, r] of runs) if (!cards.some((c) => c.name === name)) cards.push(card(name, undefined, r));
  return cards;
}
