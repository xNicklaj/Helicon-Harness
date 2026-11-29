export interface RedactionRule {
  name: string;
  pattern: RegExp;
  /** Replacement; `$1` etc. allowed to keep a key name while dropping its value. */
  replace?: string;
}

export interface RedactionHit {
  rule: string;
  count: number;
}

/** Default rules; configurable per project (§7a Redaction). */
export const DEFAULT_RULES: RedactionRule[] = [
  { name: "anthropic-key", pattern: /sk-ant-[A-Za-z0-9_-]{8,}/g },
  { name: "openai-style-key", pattern: /\bsk-[A-Za-z0-9]{20,}\b/g },
  { name: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g },
  { name: "github-token", pattern: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}\b/g },
  { name: "bearer", pattern: /(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, replace: "$1[REDACTED]" },
  { name: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  {
    name: "assignment",
    pattern: /((?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd)["']?\s*[:=]\s*["']?)[^\s"',}]{6,}/gi,
    replace: "$1[REDACTED]",
  },
  { name: "private-key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
];

export class Redactor {
  private literals: string[] = [];
  constructor(private rules: RedactionRule[] = DEFAULT_RULES) {}

  /** Exact secret values to scrub (e.g. a Diversion token loaded at startup). */
  addLiteral(secret: string): void {
    if (secret && secret.length >= 6) this.literals.push(secret);
  }

  get ruleNames(): string[] {
    return this.rules.map((r) => r.name);
  }

  redactString(s: string, hits: Map<string, number>): string {
    let out = s;
    for (const lit of this.literals) {
      if (out.includes(lit)) {
        const n = out.split(lit).length - 1;
        out = out.split(lit).join("[REDACTED]");
        hits.set("literal", (hits.get("literal") ?? 0) + n);
      }
    }
    for (const r of this.rules) {
      r.pattern.lastIndex = 0;
      let n = 0;
      out = out.replace(r.pattern, (...args) => {
        n++;
        if (!r.replace) return "[REDACTED]";
        return r.replace.replace(/\$(\d)/g, (_, i) => String(args[Number(i)] ?? ""));
      });
      if (n) hits.set(r.name, (hits.get(r.name) ?? 0) + n);
    }
    return out;
  }

  /** Deep-redacts any JSON value. Keys named `env` must hold names only. */
  redact<T>(value: T): { value: T; hits: RedactionHit[] } {
    const hits = new Map<string, number>();
    const walk = (v: unknown, key?: string): unknown => {
      if (typeof v === "string") return this.redactString(v, hits);
      if (Array.isArray(v)) return v.map((x) => walk(x));
      if (v && typeof v === "object") {
        if (key === "env" && !Array.isArray(v)) {
          // Environment variables are logged by name only, never by value.
          hits.set("env-values", (hits.get("env-values") ?? 0) + Object.keys(v).length);
          return Object.keys(v as object).sort();
        }
        const out: Record<string, unknown> = {};
        for (const [k, val] of Object.entries(v)) out[k] = walk(val, k);
        return out;
      }
      return v;
    };
    const value2 = walk(value) as T;
    return { value: value2, hits: [...hits].map(([rule, count]) => ({ rule, count })) };
  }
}
