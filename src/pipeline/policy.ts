import {
  AUTONOMY_LEVELS,
  PERMISSIONS,
  ROLE_FOR_STAGE,
  type AgentStage,
  type Effort,
  type Autonomy,
  type OrgPolicy,
  type Permission,
  type Pipeline,
  type PullRequestTrigger,
  type Role,
  type Severity,
} from "./schema.js";

export interface ModelChoice {
  id: string;
  effort: Effort;
}

export interface ResolvedAgentStage {
  stage: AgentStage;
  role: Role;
  budgetCents: number;
  instructions?: string;
  model: ModelChoice;
}

export interface ResolvedReviewStage extends ResolvedAgentStage {
  stage: "review";
  minSeverity: Severity;
  testCommand?: string;
  triggerOn: PullRequestTrigger[];
}

export interface ResolvedImplementStage extends ResolvedAgentStage {
  stage: "implement";
  autonomy: Autonomy;
  testCommand?: string;
}

export interface ResolvedPipeline {
  stages: Partial<{
    plan: ResolvedAgentStage;
    assess: ResolvedAgentStage & { maxRevisions: number; gate: "auto" | "human" };
    approve: { approvers: string[] };
    implement: ResolvedImplementStage;
    review: ResolvedReviewStage;
  }>;
  extraHosts: string[];
}

export type ResolveResult = { ok: true; pipeline: ResolvedPipeline } | { ok: false; errors: string[] };

const toCents = (usd: number) => Math.round(usd * 100);

/**
 * Validate a team pipeline against the org policy. Values beyond a cap are rejected
 * with an explanation rather than clamped, so a team never runs with settings it
 * didn't ask for.
 */
export function resolvePipeline(pipeline: Pipeline, policy: OrgPolicy): ResolveResult {
  const errors: string[] = [];

  const model = (stage: AgentStage): ModelChoice => {
    const role = ROLE_FOR_STAGE[stage];
    const override = pipeline.model_overrides[role] ?? {};
    const id = override.model ?? policy.defaults.model;
    const effort: Effort = override.effort ?? policy.defaults.effort[role] ?? "high";
    if (!policy.allowlists.models.includes(id)) {
      errors.push(`model_overrides.${role}.model: "${id}" is not in the org allowlist (${policy.allowlists.models.join(", ")})`);
    }
    if (!policy.allowlists.efforts.includes(effort)) {
      errors.push(`model_overrides.${role}.effort: "${effort}" is not allowed (${policy.allowlists.efforts.join(", ")})`);
    }
    return { id, effort };
  };

  const budgetCents = (stage: AgentStage, requested: number | undefined): number => {
    const max = policy.limits.max_budget_usd[stage];
    const usd = requested ?? policy.limits.default_budget_usd[stage];
    if (usd > max) errors.push(`stages.${stage}.budget_usd: ${usd} exceeds the org cap of ${max}`);
    return toCents(Math.min(usd, max));
  };

  const base = (stage: AgentStage, cfg: { budget_usd?: number; instructions?: string }): ResolvedAgentStage => ({
    stage,
    role: ROLE_FOR_STAGE[stage],
    budgetCents: budgetCents(stage, cfg.budget_usd),
    instructions: cfg.instructions,
    model: model(stage),
  });

  const out: ResolvedPipeline = { stages: {}, extraHosts: pipeline.network.extra_hosts };
  const s = pipeline.stages;

  if (s.plan) out.stages.plan = base("plan", s.plan);
  if (s.assess) {
    const maxRevisions = s.assess.max_revisions ?? Math.min(2, policy.limits.max_revisions);
    if (maxRevisions > policy.limits.max_revisions) {
      errors.push(`stages.assess.max_revisions: ${maxRevisions} exceeds the org cap of ${policy.limits.max_revisions}`);
    }
    out.stages.assess = { ...base("assess", s.assess), maxRevisions, gate: s.assess.gate };
  }
  if (s.approve) out.stages.approve = { approvers: s.approve.approvers };
  if (s.implement) {
    const autonomy = s.implement.autonomy;
    if (AUTONOMY_LEVELS.indexOf(autonomy) > AUTONOMY_LEVELS.indexOf(policy.limits.max_autonomy)) {
      errors.push(`stages.implement.autonomy: "${autonomy}" exceeds the org maximum "${policy.limits.max_autonomy}"`);
    }
    out.stages.implement = {
      ...base("implement", s.implement),
      stage: "implement",
      autonomy,
      testCommand: s.implement.test_command,
    };
  }
  if (s.review) {
    out.stages.review = {
      ...base("review", s.review),
      stage: "review",
      minSeverity: s.review.min_severity_to_comment,
      testCommand: s.review.test_command,
      triggerOn: pipeline.triggers.review?.on ?? [],
    };
  }

  for (const host of pipeline.network.extra_hosts) {
    if (!policy.allowlists.extra_hosts.includes(host)) {
      errors.push(`network.extra_hosts: "${host}" is not in the org allowlist`);
    }
  }

  return errors.length ? { ok: false, errors } : { ok: true, pipeline: out };
}

export function permissionAtLeast(actual: Permission | "none", required: Permission): boolean {
  if (actual === "none") return false;
  return PERMISSIONS.indexOf(actual) >= PERMISSIONS.indexOf(required);
}
