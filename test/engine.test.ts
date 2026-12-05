import { describe, expect, it } from "vitest";
import { PIPELINE_PATH } from "../src/pipeline/loader.js";
import { GOOD_REVIEW, REPO, pr, setup } from "./fakes.js";

const opened = (over: Partial<{ action: string; sender: string; senderIsBot: boolean }> = {}) => ({
  repo: REPO,
  action: "opened",
  prNumber: 7,
  sender: "dev",
  senderIsBot: false,
  ...over,
});
const comment = (body: string, author = "dev", isPullRequest = true) => ({
  repo: REPO,
  issueNumber: 7,
  isPullRequest,
  body,
  author,
  authorIsBot: false,
});

describe("starting a review", () => {
  it("starts a read-only, budgeted session pinned to the PR head on a configured PR event", async () => {
    const { engine, host, runner, store } = setup();
    await engine.onPullRequest(opened());

    expect(runner.started).toHaveLength(1);
    const s = runner.started[0]!;
    expect(s.role).toBe("reviewer");
    expect(s.budgetCents).toBe(400);
    expect(s.repo).toMatchObject({ url: "https://github.com/acme/widgets", commitSha: "a".repeat(40), token: "ghs_test" });
    expect(s.model).toEqual({ id: "claude-opus-5-5", effort: "high" });
    expect(s.kickoff).toContain("Check migrations.");
    expect(host.tokens).toEqual([{ contents: "read" }]);
    // pipeline is read from the default branch, never the PR head
    expect(host.fileReads).toContainEqual({ path: PIPELINE_PATH, ref: "main" });
    expect(host.statuses.at(-1)).toMatchObject({ state: "pending", context: "fabriek/review", url: "https://console.test/sesn_1" });

    const [run] = await store.listRunsForSubject("acme/widgets", "pr", 7, 5);
    expect(run).toMatchObject({ status: "running", sessionId: "sesn_1", stage: "review", headSha: "a".repeat(40) });
  });

  it.each([
    ["action not in triggers", () => opened({ action: "synchronize" }), (_: ReturnType<typeof setup>) => {}],
    ["bot sender", () => opened({ senderIsBot: true }), () => {}],
    ["sender without write", () => opened({ sender: "drive-by" }), () => {}],
    ["draft PR", () => opened(), (c: ReturnType<typeof setup>) => c.host.pulls.set(7, pr({ draft: true }))],
    ["fork PR", () => opened(), (c: ReturnType<typeof setup>) => c.host.pulls.set(7, pr({ fromFork: true }))],
    ["no pipeline file", () => opened(), (c: ReturnType<typeof setup>) => c.host.files.clear()],
    ["review stage disabled", () => opened(), (c: ReturnType<typeof setup>) => c.host.files.set(PIPELINE_PATH, "version: 1\n")],
  ])("does not start (and stays quiet) for %s", async (_name, signal, arrange) => {
    const ctx = setup();
    arrange(ctx);
    await ctx.engine.onPullRequest(signal());
    expect(ctx.runner.started).toHaveLength(0);
    expect(ctx.host.comments).toHaveLength(0);
  });

  it("starts on /fabriek review regardless of automatic triggers, and refuses a second concurrent run", async () => {
    const { engine, host, runner } = setup();
    host.files.set(PIPELINE_PATH, "version: 1\nstages:\n  review: {}\n");
    await engine.onComment(comment("/fabriek review"));
    expect(runner.started).toHaveLength(1);
    await engine.onComment(comment("/fabriek review", "lead"));
    expect(runner.started).toHaveLength(1);
    expect(host.comments.at(-1)?.body).toMatch(/already running/);
  });

  it("ignores commands from users without write permission", async () => {
    const { engine, host, runner } = setup();
    await engine.onComment(comment("/fabriek review", "drive-by"));
    expect(runner.started).toHaveLength(0);
    expect(host.comments).toHaveLength(0);
  });

  it("explains an invalid pipeline file to the person who asked", async () => {
    const { engine, host, runner } = setup();
    host.files.set(PIPELINE_PATH, "version: 1\nstages:\n  review: { budget_usd: 999 }\n");
    await engine.onComment(comment("/fabriek review"));
    expect(runner.started).toHaveLength(0);
    expect(host.comments[0]?.body).toMatch(/invalid[\s\S]*exceeds the org cap/);
  });

  it("marks the run failed and frees the slot when the session cannot start", async () => {
    const { engine, host, runner, store } = setup();
    runner.failStart = true;
    await engine.onComment(comment("/fabriek review"));
    const [run] = await store.listRunsForSubject("acme/widgets", "pr", 7, 5);
    expect(run).toMatchObject({ status: "failed", error: "boom" });
    expect(host.statuses.at(-1)?.state).toBe("error");
    runner.failStart = false;
    await engine.onComment(comment("/fabriek review"));
    expect(runner.started).toHaveLength(1);
  });

  it("answers help, status and not-yet-available commands", async () => {
    const { engine, host } = setup();
    await engine.onComment(comment("/fabriek"));
    expect(host.comments.at(-1)?.body).toMatch(/fabriek commands/);
    await engine.onComment(comment("/fabriek status"));
    expect(host.comments.at(-1)?.body).toMatch(/No fabriek runs/);
    await engine.onComment(comment("/fabriek implement"));
    expect(host.comments.at(-1)?.body).toMatch(/not available yet/);
    await engine.onComment(comment("/fabriek review", "dev", false));
    expect(host.comments.at(-1)?.body).toMatch(/only works on pull requests/);
  });
});

describe("finishing a review", () => {
  async function running() {
    const ctx = setup();
    await ctx.engine.onPullRequest(opened());
    return ctx;
  }

  it("posts the filtered review once, records cost, and sets a success status", async () => {
    const { engine, host, runner, store } = await running();
    runner.inspection = { state: { phase: "done" }, listCostCents: 87 };
    runner.outputs.set("review.json", GOOD_REVIEW);

    await engine.onSessionSignal("sesn_1");
    await engine.onSessionSignal("sesn_1"); // duplicate webhook

    expect(host.reviews).toHaveLength(1);
    expect(host.reviews[0]!.review.commitSha).toBe("a".repeat(40));
    expect(host.reviews[0]!.review.comments).toHaveLength(1); // low-severity finding filtered
    expect(host.reviews[0]!.review.body).toContain("$0.87");
    expect(host.statuses.at(-1)).toMatchObject({ state: "success" });
    const [run] = await store.listRunsForSubject("acme/widgets", "pr", 7, 5);
    expect(run).toMatchObject({ status: "succeeded", listCostCents: 87, summary: "1 finding(s)" });
  });

  it("keeps running sessions running and denies tool calls paused for approval", async () => {
    const { engine, runner, store } = await running();
    await engine.onSessionSignal("sesn_1");
    runner.inspection = { state: { phase: "needs_action", eventIds: ["sevt_1", "sevt_2"] }, listCostCents: 20 };
    await engine.onSessionSignal("sesn_1");
    expect(runner.denied).toEqual([{ sessionId: "sesn_1", eventIds: ["sevt_1", "sevt_2"] }]);
    expect((await store.getRunBySession("sesn_1"))?.status).toBe("running");
  });

  it("reports budget exhaustion on the PR", async () => {
    const { engine, host, runner, store } = await running();
    runner.inspection = { state: { phase: "over_budget" }, listCostCents: 401 };
    await engine.onSessionSignal("sesn_1");
    expect((await store.getRunBySession("sesn_1"))?.status).toBe("over_budget");
    expect(host.comments.at(-1)?.body).toMatch(/stopped at its budget \(\$4\.01\)/);
    expect(host.statuses.at(-1)?.state).toBe("failure");
  });

  it.each([
    ["missing output", undefined, /did not write review.json/],
    ["malformed output", "{\"summary\": 3}", /does not match the schema/],
  ])("fails the run on %s", async (_n, output, error) => {
    const { engine, host, runner, store } = await running();
    runner.inspection = { state: { phase: "done" }, listCostCents: 10 };
    if (output) runner.outputs.set("review.json", output);
    await engine.onSessionSignal("sesn_1");
    const run = await store.getRunBySession("sesn_1");
    expect(run?.status).toBe("failed");
    expect(run?.error).toMatch(error);
    expect(host.reviews).toHaveLength(0);
  });

  it("notes when inline comments had to be folded into the review body", async () => {
    const { engine, host, runner, store } = await running();
    host.rejectInline = true;
    runner.inspection = { state: { phase: "done" }, listCostCents: 10 };
    runner.outputs.set("review.json", GOOD_REVIEW);
    await engine.onSessionSignal("sesn_1");
    expect((await store.getRunBySession("sesn_1"))?.summary).toMatch(/inline comments rejected/);
  });

  it("cancel interrupts the session and later signals are ignored", async () => {
    const { engine, host, runner, store } = await running();
    await engine.onComment(comment("/fabriek cancel", "lead"));
    expect(runner.interrupted).toEqual(["sesn_1"]);
    expect((await store.getRunBySession("sesn_1"))?.status).toBe("cancelled");
    runner.inspection = { state: { phase: "done" }, listCostCents: 10 };
    runner.outputs.set("review.json", GOOD_REVIEW);
    await engine.onSessionSignal("sesn_1");
    expect(host.reviews).toHaveLength(0);
  });
});

describe("reconciler", () => {
  it("advances stale running runs and fails runs whose session was never created", async () => {
    let now = new Date("2026-12-01T10:00:00Z");
    const ctx = setup({ now: () => now });
    await ctx.engine.onPullRequest(opened());
    const lost = await ctx.store.createRun({
      repo: "acme/widgets", installationId: 42, subjectKind: "pr", subjectNumber: 8, stage: "review", headSha: null, triggeredBy: "dev",
    });

    now = new Date("2026-12-01T10:30:00Z");
    ctx.runner.inspection = { state: { phase: "done" }, listCostCents: 50 };
    ctx.runner.outputs.set("review.json", GOOD_REVIEW);
    const { checked } = await ctx.engine.reconcile();

    expect(checked).toBe(2);
    expect(ctx.host.reviews).toHaveLength(1);
    expect((await ctx.store.getRunBySession("sesn_1"))?.status).toBe("succeeded");
    expect(ctx.store.runs.get(lost!.id)?.status).toBe("failed");
  });
});
