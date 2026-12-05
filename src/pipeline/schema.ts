import { z } from "zod";

/** Stages a team pipeline can declare. Gates (`approve`) are stages too. */
export const STAGES = ["plan", "assess", "approve", "implement", "review"] as const;
export type Stage = (typeof STAGES)[number];

/** Stages that run an agent session (and therefore carry a budget). */
export const AGENT_STAGES = ["plan", "assess", "implement", "review"] as const;
export type AgentStage = (typeof AGENT_STAGES)[number];

export const ROLES = ["planner", "plan_assessor", "implementer", "reviewer"] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_FOR_STAGE: Record<AgentStage, Role> = {
  plan: "planner",
  assess: "plan_assessor",
  implement: "implementer",
  review: "reviewer",
};

export const AUTONOMY_LEVELS = ["patch", "branch", "draft_pr"] as const;
export type Autonomy = (typeof AUTONOMY_LEVELS)[number];

export const SEVERITIES = ["low", "medium", "high", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export const PERMISSIONS = ["read", "triage", "write", "maintain", "admin"] as const;
export type Permission = (typeof PERMISSIONS)[number];

const budget = z.number().positive().max(10_000);
const instructions = z.string().max(4_000);
const hostname = z
  .string()
  .regex(/^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i, "must be a hostname");

const PR_EVENTS = [
  "pull_request.opened",
  "pull_request.ready_for_review",
  "pull_request.synchronize",
  "pull_request.reopened",
] as const;
export type PullRequestTrigger = (typeof PR_EVENTS)[number];

// ---------------------------------------------------------------------------
// Team pipeline file: .fabriek/pipeline.yml (read from the default branch)
// ---------------------------------------------------------------------------

export const PipelineSchema = z
  .object({
    version: z.literal(1),
    triggers: z
      .object({
        plan: z
          .object({ label: z.string().min(1).optional(), command: z.string().optional() })
          .strict()
          .optional(),
        review: z
          .object({ on: z.array(z.enum(PR_EVENTS)).default([]), command: z.string().optional() })
          .strict()
          .optional(),
      })
      .strict()
      .default({}),
    stages: z
      .object({
        plan: z.object({ budget_usd: budget.optional(), instructions: instructions.optional() }).strict().optional(),
        assess: z
          .object({
            budget_usd: budget.optional(),
            instructions: instructions.optional(),
            max_revisions: z.number().int().min(0).max(10).optional(),
            gate: z.enum(["auto", "human"]).default("auto"),
          })
          .strict()
          .optional(),
        approve: z
          .object({ gate: z.literal("human"), approvers: z.array(z.string().min(1)).default([]) })
          .strict()
          .optional(),
        implement: z
          .object({
            budget_usd: budget.optional(),
            instructions: instructions.optional(),
            autonomy: z.enum(AUTONOMY_LEVELS).default("draft_pr"),
            test_command: z.string().max(500).optional(),
          })
          .strict()
          .optional(),
        review: z
          .object({
            budget_usd: budget.optional(),
            instructions: instructions.optional(),
            min_severity_to_comment: z.enum(SEVERITIES).default("medium"),
            test_command: z.string().max(500).optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .default({}),
    model_overrides: z
      .partialRecord(
        z.enum(ROLES),
        z.object({ model: z.string().optional(), effort: z.enum(EFFORTS).optional() }).strict(),
      )
      .default({}),
    network: z.object({ extra_hosts: z.array(hostname).default([]) }).strict().default({ extra_hosts: [] }),
  })
  .strict();

export type Pipeline = z.infer<typeof PipelineSchema>;

// ---------------------------------------------------------------------------
// Org policy: config/org-policy.yaml (owned by the platform team)
// ---------------------------------------------------------------------------

const perStageBudget = z.object({ plan: budget, assess: budget, implement: budget, review: budget }).strict();

export const OrgPolicySchema = z
  .object({
    version: z.literal(1),
    defaults: z
      .object({
        model: z.string().min(1),
        effort: z.record(z.enum(ROLES), z.enum(EFFORTS)),
      })
      .strict(),
    limits: z
      .object({
        max_budget_usd: perStageBudget,
        default_budget_usd: perStageBudget,
        max_autonomy: z.enum(AUTONOMY_LEVELS),
        max_revisions: z.number().int().min(0).max(10),
      })
      .strict(),
    allowlists: z
      .object({
        models: z.array(z.string().min(1)).min(1),
        efforts: z.array(z.enum(EFFORTS)).min(1),
        extra_hosts: z.array(hostname).default([]),
      })
      .strict(),
    security: z
      .object({
        allow_fork_prs: z.boolean().default(false),
        min_trigger_permission: z.enum(["write", "maintain", "admin"]).default("write"),
      })
      .strict(),
  })
  .strict();

export type OrgPolicy = z.infer<typeof OrgPolicySchema>;
