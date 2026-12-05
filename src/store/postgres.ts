import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { ACTIVE_STATUSES, type NewStageRun, type RunStatus, type StageRun, type StageRunPatch, type Store } from "./types.js";

const COLUMNS: Record<keyof StageRunPatch, string> = {
  status: "status",
  sessionId: "session_id",
  listCostCents: "list_cost_cents",
  summary: "summary",
  error: "error",
};

interface Row {
  id: string;
  repo: string;
  installation_id: string;
  subject_kind: StageRun["subjectKind"];
  subject_number: number;
  stage: StageRun["stage"];
  status: RunStatus;
  session_id: string | null;
  head_sha: string | null;
  triggered_by: string;
  list_cost_cents: number | null;
  summary: string | null;
  error: string | null;
  created_at: Date;
  updated_at: Date;
}

const toRun = (r: Row): StageRun => ({
  id: r.id,
  repo: r.repo,
  installationId: Number(r.installation_id),
  subjectKind: r.subject_kind,
  subjectNumber: r.subject_number,
  stage: r.stage,
  status: r.status,
  sessionId: r.session_id,
  headSha: r.head_sha,
  triggeredBy: r.triggered_by,
  listCostCents: r.list_cost_cents,
  summary: r.summary,
  error: r.error,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

function setClause(patch: StageRunPatch, startAt: number): { sql: string; values: unknown[] } {
  const parts: string[] = [];
  const values: unknown[] = [];
  for (const [key, col] of Object.entries(COLUMNS) as [keyof StageRunPatch, string][]) {
    if (patch[key] !== undefined) {
      values.push(patch[key]);
      parts.push(`${col} = $${startAt + values.length - 1}`);
    }
  }
  parts.push("updated_at = now()");
  return { sql: parts.join(", "), values };
}

export class PostgresStore implements Store {
  constructor(private pool: pg.Pool) {}

  async markDelivery(source: string, id: string) {
    const res = await this.pool.query(
      "INSERT INTO webhook_deliveries (source, id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [source, id],
    );
    return res.rowCount === 1;
  }

  async createRun(run: NewStageRun) {
    const res = await this.pool.query<Row>(
      `INSERT INTO stage_runs (repo, installation_id, subject_kind, subject_number, stage, status, head_sha, triggered_by)
       VALUES ($1, $2, $3, $4, $5, 'starting', $6, $7)
       ON CONFLICT DO NOTHING
       RETURNING *`,
      [run.repo, run.installationId, run.subjectKind, run.subjectNumber, run.stage, run.headSha, run.triggeredBy],
    );
    return res.rows[0] ? toRun(res.rows[0]) : null;
  }

  async updateRun(id: string, patch: StageRunPatch) {
    const { sql, values } = setClause(patch, 2);
    const res = await this.pool.query<Row>(`UPDATE stage_runs SET ${sql} WHERE id = $1 RETURNING *`, [id, ...values]);
    if (!res.rows[0]) throw new Error(`run ${id} not found`);
    return toRun(res.rows[0]);
  }

  async transitionRun(id: string, from: RunStatus[], patch: StageRunPatch & { status: RunStatus }) {
    const { sql, values } = setClause(patch, 3);
    const res = await this.pool.query<Row>(
      `UPDATE stage_runs SET ${sql} WHERE id = $1 AND status = ANY($2) RETURNING *`,
      [id, from, ...values],
    );
    return res.rows[0] ? toRun(res.rows[0]) : null;
  }

  async getRunBySession(sessionId: string) {
    const res = await this.pool.query<Row>("SELECT * FROM stage_runs WHERE session_id = $1", [sessionId]);
    return res.rows[0] ? toRun(res.rows[0]) : null;
  }

  async getActiveRun(repo: string, kind: StageRun["subjectKind"], num: number, stage: StageRun["stage"]) {
    const res = await this.pool.query<Row>(
      `SELECT * FROM stage_runs
       WHERE repo = $1 AND subject_kind = $2 AND subject_number = $3 AND stage = $4 AND status = ANY($5)`,
      [repo, kind, num, stage, ACTIVE_STATUSES],
    );
    return res.rows[0] ? toRun(res.rows[0]) : null;
  }

  async listRunsForSubject(repo: string, kind: StageRun["subjectKind"], num: number, limit: number) {
    const res = await this.pool.query<Row>(
      `SELECT * FROM stage_runs WHERE repo = $1 AND subject_kind = $2 AND subject_number = $3
       ORDER BY created_at DESC LIMIT $4`,
      [repo, kind, num, limit],
    );
    return res.rows.map(toRun);
  }

  async listStaleActiveRuns(before: Date) {
    const res = await this.pool.query<Row>(
      "SELECT * FROM stage_runs WHERE status = ANY($1) AND updated_at < $2 ORDER BY updated_at",
      [ACTIVE_STATUSES, before],
    );
    return res.rows.map(toRun);
  }
}

/** Apply every migration in order. Migrations are idempotent (IF NOT EXISTS). */
export async function migrate(pool: pg.Pool, dir: string): Promise<string[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  for (const f of files) await pool.query(await readFile(join(dir, f), "utf8"));
  return files;
}
