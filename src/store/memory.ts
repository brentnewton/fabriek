import { randomUUID } from "node:crypto";
import { ACTIVE_STATUSES, type NewStageRun, type RunStatus, type StageRun, type StageRunPatch, type Store } from "./types.js";

/** In-process store for tests and local experiments. Not for production. */
export class MemoryStore implements Store {
  private deliveries = new Set<string>();
  readonly runs = new Map<string, StageRun>();
  private clock: () => Date;

  constructor(clock: () => Date = () => new Date()) {
    this.clock = clock;
  }

  async markDelivery(source: string, id: string) {
    const key = `${source}:${id}`;
    if (this.deliveries.has(key)) return false;
    this.deliveries.add(key);
    return true;
  }

  async createRun(run: NewStageRun) {
    const existing = await this.getActiveRun(run.repo, run.subjectKind, run.subjectNumber, run.stage);
    if (existing) return null;
    const now = this.clock();
    const row: StageRun = {
      ...run,
      id: randomUUID(),
      status: "starting",
      sessionId: null,
      listCostCents: null,
      summary: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    this.runs.set(row.id, row);
    return { ...row };
  }

  async updateRun(id: string, patch: StageRunPatch) {
    const row = this.runs.get(id);
    if (!row) throw new Error(`run ${id} not found`);
    Object.assign(row, patch, { updatedAt: this.clock() });
    return { ...row };
  }

  async transitionRun(id: string, from: RunStatus[], patch: StageRunPatch & { status: RunStatus }) {
    const row = this.runs.get(id);
    if (!row || !from.includes(row.status)) return null;
    return this.updateRun(id, patch);
  }

  async getRunBySession(sessionId: string) {
    for (const r of this.runs.values()) if (r.sessionId === sessionId) return { ...r };
    return null;
  }

  async getActiveRun(repo: string, kind: StageRun["subjectKind"], num: number, stage: StageRun["stage"]) {
    for (const r of this.runs.values()) {
      if (r.repo === repo && r.subjectKind === kind && r.subjectNumber === num && r.stage === stage && ACTIVE_STATUSES.includes(r.status)) {
        return { ...r };
      }
    }
    return null;
  }

  async listRunsForSubject(repo: string, kind: StageRun["subjectKind"], num: number, limit: number) {
    return [...this.runs.values()]
      .filter((r) => r.repo === repo && r.subjectKind === kind && r.subjectNumber === num)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  async listStaleActiveRuns(before: Date) {
    return [...this.runs.values()]
      .filter((r) => ACTIVE_STATUSES.includes(r.status) && r.updatedAt < before)
      .map((r) => ({ ...r }));
  }
}
