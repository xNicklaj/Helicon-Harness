#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { WorkerDaemon, tailscalePeerCheck, type DaemonProject } from "./daemon.js";

/**
 * harness-serve --config ~/.harness/worker.yaml
 *   fleet: my-fleet
 *   token_file: ~/.harness/worker.token     # per-worker token, never logged
 *   listen: { host: 100.x.y.z, port: 7433 } # Tailscale address only, never public
 *   allowed_peers: [fedora-server]          # Tailscale node names allowed to connect
 *   projects: [{ name: forest-rpg, root: /home/me/forest-rpg }]
 */
const argIdx = process.argv.indexOf("--config");
const file = argIdx > 0 ? process.argv[argIdx + 1]! : join(homedir(), ".harness", "worker.yaml");
const cfg = YAML.parse(readFileSync(file, "utf8")) as {
  fleet: string;
  token_file: string;
  machine?: string;
  listen?: { host?: string; port?: number };
  allowed_peers?: string[];
  projects: DaemonProject[];
  state_dir?: string;
};
const expand = (p: string) => p.replace(/^~(?=$|\/)/, homedir());
const d = new WorkerDaemon({
  fleet: cfg.fleet,
  token: readFileSync(expand(cfg.token_file), "utf8").trim(),
  machine: cfg.machine,
  stateDir: expand(cfg.state_dir ?? "~/.harness/worker"),
  projects: cfg.projects.map((p) => ({ ...p, root: expand(p.root) })),
  verifyPeer: cfg.allowed_peers?.length ? tailscalePeerCheck(cfg.allowed_peers) : undefined,
});
await d.recover();
const port = await d.listen(cfg.listen?.port ?? 7433, cfg.listen?.host ?? "127.0.0.1");
console.log(`harness worker ${d.machine} listening on ${cfg.listen?.host ?? "127.0.0.1"}:${port}`);
process.on("SIGTERM", () => void d.close().then(() => process.exit(0)));
