import { randomBytes } from "node:crypto";

/** Short random id with a prefix, e.g. `run_7f3a9c`. */
export function newId(prefix: string, bytes = 3): string {
  return `${prefix}_${randomBytes(bytes).toString("hex")}`;
}

/** Ref-safe component: keeps letters, digits, dot, dash and underscore. */
export function refSafe(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]/g, "-").replace(/\.{2,}/g, ".").replace(/^[-.]+|[-.]+$/g, "") || "x";
}
