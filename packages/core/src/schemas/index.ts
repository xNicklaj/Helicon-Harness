import AjvImport from "ajv";
import type { ErrorObject, ValidateFunction, Options } from "ajv";

// ajv ships CJS: depending on the loader the class is the import itself or its `.default`.
type AjvLike = { compile(schema: object): ValidateFunction };
const AjvCtor = (((AjvImport as unknown as { default?: unknown }).default ?? AjvImport) as unknown) as new (o: Options) => AjvLike;

export type Tier = "frontier" | "strong" | "fast";
export type Family = "claude" | "gemini";
export type CliName = "claude" | "agy";
export type TaskKind = "engine" | "code";

export interface TaskSpec {
  id: string;
  goal: string;
  kind: TaskKind;
  depends_on: string[];
  requires?: { engine?: "unreal" | "unity"; project?: string };
  worker?: Family;
  tier?: Tier;
  files_in_scope: string[];
  mcp_servers?: string[];
  acceptance_criteria: string[];
  /** Command presets the harness runs on the candidate before review. */
  checks?: string[];
  risk?: string;
}

export interface WorkerResult {
  task_id: string;
  status: "done" | "blocked" | "failed";
  summary: string;
  files_changed: string[];
  commands_run: Array<{ preset: string; exit_code: number }>;
  notes_for_reviewer?: string;
}

export interface Finding {
  severity: "blocker" | "suggestion";
  tasks?: string[];
  file?: string;
  rationale: string;
}

export interface TaskReview {
  verdict: "accept" | "reject";
  findings: Finding[];
  summary: string;
}

export interface RouteDecision {
  complexity: "trivial" | "normal" | "large";
  planning_tier: Tier;
  /** For trivial requests the router may emit the single task directly. */
  single_task?: { goal: string; kind: TaskKind; files_in_scope: string[]; acceptance_criteria: string[] };
  rationale: string;
}

export interface ScanSummary {
  engine: "unreal" | "unity" | "none";
  summary: string;
  versions?: Record<string, string>;
  relevant_paths?: string[];
}

export interface Plan {
  questions: Array<{ id: string; question: string; options?: string[] }>;
  tasks: TaskSpec[];
  notes?: string;
  /** When revising after plan review: suggestions declined, with a reason. */
  declined?: Array<{ finding: number; reason: string }>;
}

export interface PlanReview {
  findings: Finding[];
  summary: string;
}

export interface FinalReview {
  verdict: "accept" | "reject";
  findings: Finding[];
  summary: string;
}

export interface FailureSummary {
  summary: string;
}

const tier = { type: "string", enum: ["frontier", "strong", "fast"] };
const strArr = { type: "array", items: { type: "string" } };

const finding = {
  type: "object",
  required: ["severity", "rationale"],
  additionalProperties: false,
  properties: {
    severity: { type: "string", enum: ["blocker", "suggestion"] },
    tasks: strArr,
    file: { type: "string" },
    rationale: { type: "string", minLength: 1 },
  },
};

export const taskSpecSchema = {
  type: "object",
  required: ["id", "goal", "kind", "depends_on", "files_in_scope", "acceptance_criteria"],
  additionalProperties: false,
  properties: {
    id: { type: "string", pattern: "^[A-Za-z0-9_.-]+$", maxLength: 64 },
    goal: { type: "string", minLength: 1 },
    kind: { type: "string", enum: ["engine", "code"] },
    depends_on: strArr,
    requires: {
      type: "object",
      additionalProperties: false,
      properties: { engine: { type: "string", enum: ["unreal", "unity"] }, project: { type: "string" } },
    },
    worker: { type: "string", enum: ["claude", "gemini"] },
    tier,
    files_in_scope: strArr,
    mcp_servers: strArr,
    acceptance_criteria: { type: "array", items: { type: "string" }, minItems: 1 },
    checks: strArr,
    risk: { type: "string" },
  },
} as const;

export const workerResultSchema = {
  type: "object",
  required: ["task_id", "status", "summary", "files_changed", "commands_run"],
  additionalProperties: false,
  properties: {
    task_id: { type: "string" },
    status: { type: "string", enum: ["done", "blocked", "failed"] },
    summary: { type: "string" },
    files_changed: strArr,
    commands_run: {
      type: "array",
      items: {
        type: "object",
        required: ["preset", "exit_code"],
        additionalProperties: false,
        properties: { preset: { type: "string" }, exit_code: { type: "integer" } },
      },
    },
    notes_for_reviewer: { type: "string" },
  },
} as const;

export const taskReviewSchema = {
  type: "object",
  required: ["verdict", "findings", "summary"],
  additionalProperties: false,
  properties: {
    verdict: { type: "string", enum: ["accept", "reject"] },
    findings: { type: "array", items: finding },
    summary: { type: "string" },
  },
} as const;

export const finalReviewSchema = taskReviewSchema;

export const routeSchema = {
  type: "object",
  required: ["complexity", "planning_tier", "rationale"],
  additionalProperties: false,
  properties: {
    complexity: { type: "string", enum: ["trivial", "normal", "large"] },
    planning_tier: tier,
    single_task: {
      type: "object",
      required: ["goal", "kind", "files_in_scope", "acceptance_criteria"],
      additionalProperties: false,
      properties: {
        goal: { type: "string" },
        kind: { type: "string", enum: ["engine", "code"] },
        files_in_scope: strArr,
        acceptance_criteria: { type: "array", items: { type: "string" }, minItems: 1 },
      },
    },
    rationale: { type: "string" },
  },
} as const;

export const scanSchema = {
  type: "object",
  required: ["engine", "summary"],
  additionalProperties: false,
  properties: {
    engine: { type: "string", enum: ["unreal", "unity", "none"] },
    summary: { type: "string", maxLength: 6000 },
    versions: { type: "object", additionalProperties: { type: "string" } },
    relevant_paths: strArr,
  },
} as const;

export const planSchema = {
  type: "object",
  required: ["questions", "tasks"],
  additionalProperties: false,
  properties: {
    questions: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "question"],
        additionalProperties: false,
        properties: { id: { type: "string" }, question: { type: "string" }, options: strArr },
      },
    },
    tasks: { type: "array", items: taskSpecSchema },
    notes: { type: "string" },
    declined: {
      type: "array",
      items: {
        type: "object",
        required: ["finding", "reason"],
        additionalProperties: false,
        properties: { finding: { type: "integer" }, reason: { type: "string" } },
      },
    },
  },
} as const;

export const planReviewSchema = {
  type: "object",
  required: ["findings", "summary"],
  additionalProperties: false,
  properties: { findings: { type: "array", items: finding }, summary: { type: "string" } },
} as const;

export const failureSummarySchema = {
  type: "object",
  required: ["summary"],
  additionalProperties: false,
  properties: { summary: { type: "string", maxLength: 4000 } },
} as const;

export const SCHEMAS = {
  task_spec: taskSpecSchema,
  worker_result: workerResultSchema,
  task_review: taskReviewSchema,
  final_review: finalReviewSchema,
  route: routeSchema,
  scan: scanSchema,
  plan: planSchema,
  plan_review: planReviewSchema,
  failure_summary: failureSummarySchema,
} as const;

export type SchemaName = keyof typeof SCHEMAS;

export interface SchemaTypes {
  task_spec: TaskSpec;
  worker_result: WorkerResult;
  task_review: TaskReview;
  final_review: FinalReview;
  route: RouteDecision;
  scan: ScanSummary;
  plan: Plan;
  plan_review: PlanReview;
  failure_summary: FailureSummary;
}

const ajv = new AjvCtor({ allErrors: true, strict: false });
const compiled = new Map<string, ValidateFunction>();

export function validate<N extends SchemaName>(
  name: N,
  value: unknown,
): { ok: true; value: SchemaTypes[N] } | { ok: false; errors: string[] } {
  let fn = compiled.get(name);
  if (!fn) {
    fn = ajv.compile(SCHEMAS[name] as object);
    compiled.set(name, fn);
  }
  if (fn(value)) return { ok: true, value: value as SchemaTypes[N] };
  return { ok: false, errors: (fn.errors ?? []).map(fmtErr) };
}

function fmtErr(e: ErrorObject): string {
  return `${e.instancePath || "/"} ${e.message ?? "invalid"}`;
}

/** Extra plan checks the JSON schema can't express (DAG sanity). */
export function checkPlanGraph(tasks: TaskSpec[]): string[] {
  const errs: string[] = [];
  const ids = new Set<string>();
  for (const t of tasks) {
    if (ids.has(t.id)) errs.push(`duplicate task id ${t.id}`);
    ids.add(t.id);
  }
  for (const t of tasks)
    for (const d of t.depends_on) if (!ids.has(d)) errs.push(`${t.id} depends on unknown task ${d}`);
  // cycle check
  const state = new Map<string, number>();
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const visit = (id: string, path: string[]): void => {
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) {
      errs.push(`dependency cycle: ${[...path, id].join(" -> ")}`);
      return;
    }
    state.set(id, 1);
    for (const d of byId.get(id)?.depends_on ?? []) if (byId.has(d)) visit(d, [...path, id]);
    state.set(id, 2);
  };
  for (const t of tasks) visit(t.id, []);
  return errs;
}
