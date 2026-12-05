import { describe, expect, it } from "vitest";
import { buildServer } from "../src/server.js";
import { GOOD_REVIEW, setup, silentLog } from "./fakes.js";

function server() {
  const ctx = setup();
  const pending: Promise<unknown>[] = [];
  const app = buildServer({
    engine: ctx.engine,
    store: ctx.store,
    log: silentLog,
    verifyGitHub: async (_body, sig) => sig === "sha256=good",
    unwrapAnthropic: (body, headers) => {
      if (headers["webhook-signature"] !== "v1,good") throw new Error("bad");
      return JSON.parse(body);
    },
    track: (p) => pending.push(p),
  });
  const settle = () => Promise.all(pending);
  return { ...ctx, app, settle };
}

const prOpened = JSON.stringify({
  action: "opened",
  installation: { id: 42 },
  repository: { name: "widgets", owner: { login: "acme" } },
  sender: { login: "dev", type: "User" },
  pull_request: { number: 7 },
});

const gh = (delivery: string, sig = "sha256=good", event = "pull_request") => ({
  "content-type": "application/json",
  "x-hub-signature-256": sig,
  "x-github-event": event,
  "x-github-delivery": delivery,
});

describe("HTTP webhooks", () => {
  it("rejects GitHub deliveries with a bad signature", async () => {
    const { app, runner } = server();
    const res = await app.inject({ method: "POST", url: "/webhooks/github", headers: gh("d1", "sha256=bad"), payload: prOpened });
    expect(res.statusCode).toBe(401);
    expect(runner.started).toHaveLength(0);
  });

  it("handles a GitHub delivery once even if redelivered", async () => {
    const { app, runner, settle } = server();
    for (let i = 0; i < 2; i++) {
      const res = await app.inject({ method: "POST", url: "/webhooks/github", headers: gh("d1"), payload: prOpened });
      expect(res.statusCode).toBe(202);
    }
    await settle();
    expect(runner.started).toHaveLength(1);
  });

  it("routes PR comments to the command handler", async () => {
    const { app, host, settle } = server();
    const payload = JSON.stringify({
      action: "created",
      installation: { id: 42 },
      repository: { name: "widgets", owner: { login: "acme" } },
      issue: { number: 7, pull_request: {} },
      comment: { body: "/fabriek help", user: { login: "dev", type: "User" } },
    });
    await app.inject({ method: "POST", url: "/webhooks/github", headers: gh("d2", "sha256=good", "issue_comment"), payload });
    await settle();
    expect(host.comments[0]?.body).toMatch(/fabriek commands/);
  });

  it("verifies, dedupes and dispatches Managed Agents session webhooks", async () => {
    const { app, host, runner, settle } = server();
    await app.inject({ method: "POST", url: "/webhooks/github", headers: gh("d3"), payload: prOpened });
    await settle();
    runner.inspection = { state: { phase: "done" }, listCostCents: 5 };
    runner.outputs.set("review.json", GOOD_REVIEW);

    const event = JSON.stringify({ type: "event", id: "whe_1", data: { type: "session.status_idled", id: "sesn_1" } });
    const bad = await app.inject({ method: "POST", url: "/webhooks/anthropic", headers: { "content-type": "application/json", "webhook-signature": "nope" }, payload: event });
    expect(bad.statusCode).toBe(400);
    for (let i = 0; i < 2; i++) {
      const res = await app.inject({ method: "POST", url: "/webhooks/anthropic", headers: { "content-type": "application/json", "webhook-signature": "v1,good" }, payload: event });
      expect(res.statusCode).toBe(204);
    }
    await settle();
    expect(host.reviews).toHaveLength(1);
  });
});
