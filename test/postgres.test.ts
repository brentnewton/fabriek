import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, PostgresStore } from "../src/store/postgres.js";

// Runs only when TEST_DATABASE_URL points at a disposable database.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("PostgresStore", () => {
  let pool: pg.Pool;
  let store: PostgresStore;
  const base = { repo: "acme/widgets", installationId: 42, subjectKind: "pr" as const, stage: "review" as const, headSha: "abc", triggeredBy: "dev" };

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    await pool.query("DROP TABLE IF EXISTS stage_runs, webhook_deliveries");
    await migrate(pool, "src/store/migrations");
    await migrate(pool, "src/store/migrations"); // idempotent
    store = new PostgresStore(pool);
  });
  afterAll(async () => pool?.end());

  it("dedupes deliveries per source", async () => {
    expect(await store.markDelivery("github", "d1")).toBe(true);
    expect(await store.markDelivery("github", "d1")).toBe(false);
    expect(await store.markDelivery("anthropic", "d1")).toBe(true);
  });

  it("allows one active run per subject and stage", async () => {
    const [a, b] = await Promise.all([store.createRun({ ...base, subjectNumber: 1 }), store.createRun({ ...base, subjectNumber: 1 })]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    const run = (a ?? b)!;
    expect(run.status).toBe("starting");
    expect(run.installationId).toBe(42);

    await store.updateRun(run.id, { status: "running", sessionId: "sesn_pg" });
    expect((await store.getRunBySession("sesn_pg"))?.id).toBe(run.id);
    expect((await store.getActiveRun("acme/widgets", "pr", 1, "review"))?.id).toBe(run.id);

    // exactly one of two concurrent claims wins
    const claims = await Promise.all([
      store.transitionRun(run.id, ["running"], { status: "finishing", listCostCents: 9 }),
      store.transitionRun(run.id, ["running"], { status: "finishing", listCostCents: 9 }),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);

    await store.updateRun(run.id, { status: "succeeded", summary: "ok" });
    expect(await store.getActiveRun("acme/widgets", "pr", 1, "review")).toBeNull();
    expect(await store.createRun({ ...base, subjectNumber: 1 })).not.toBeNull();
  });

  it("lists runs for a subject and stale active runs", async () => {
    const runs = await store.listRunsForSubject("acme/widgets", "pr", 1, 10);
    expect(runs).toHaveLength(2);
    expect(runs[0]!.createdAt.getTime()).toBeGreaterThanOrEqual(runs[1]!.createdAt.getTime());
    const stale = await store.listStaleActiveRuns(new Date(Date.now() + 60_000));
    expect(stale.map((r) => r.status)).toEqual(["starting"]);
  });
});
