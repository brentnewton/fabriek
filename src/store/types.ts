import type { Stage } from "../pipeline/schema.js";

export type RunStatus = "starting" | "running" | "finishing" | "succeeded" | "failed" | "over_budget" | "cancelled";
/**
 * starting: reserved, session not created yet; running: session working;
 * finishing: one worker has claimed the run and is posting results.
 */
export const ACTIVE_STATUSES: RunStatus[] = ["starting", "running", "finishing"];

export interface StageRun {
  id: string;
  repo: string; // owner/name
  installationId: number;
  subjectKind: "pr" | "issue";
  subjectNumber: number;
  stage: Stage;
  status: RunStatus;
  sessionId: string | null;
  /** Commit the run is pinned to (PR head for reviews). */
  headSha: string | null;
  triggeredBy: string;
  listCostCents: number | null;
  summary: string | null;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type NewStageRun = Pick<
  StageRun,
  "repo" | "installationId" | "subjectKind" | "subjectNumber" | "stage" | "headSha" | "triggeredBy"
>;

export type StageRunPatch = Partial<Pick<StageRun, "status" | "sessionId" | "listCostCents" | "summary" | "error">>;

export interface Store {
  /** Record a webhook delivery id; returns false if it was already seen. */
  markDelivery(source: "github" | "anthropic", id: string): Promise<boolean>;
  /**
   * Reserve a run. Returns null when a run for the same subject and stage is already
   * active, so concurrent triggers can't start two sessions.
   */
  createRun(run: NewStageRun): Promise<StageRun | null>;
  updateRun(id: string, patch: StageRunPatch): Promise<StageRun>;
  /**
   * Move a run from one of `from` to a new status atomically. Returns the updated run,
   * or null if another worker already moved it (used to finish a run exactly once).
   */
  transitionRun(id: string, from: RunStatus[], patch: StageRunPatch & { status: RunStatus }): Promise<StageRun | null>;
  getRunBySession(sessionId: string): Promise<StageRun | null>;
  getActiveRun(repo: string, subjectKind: StageRun["subjectKind"], subjectNumber: number, stage: Stage): Promise<StageRun | null>;
  listRunsForSubject(repo: string, subjectKind: StageRun["subjectKind"], subjectNumber: number, limit: number): Promise<StageRun[]>;
  /** Active runs not updated since `before`, for the reconciler. */
  listStaleActiveRuns(before: Date): Promise<StageRun[]>;
}
