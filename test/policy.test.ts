import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parsePipeline } from "../src/pipeline/loader.js";
import { permissionAtLeast } from "../src/pipeline/policy.js";
import { policy } from "./fakes.js";

const parse = (yaml: string) => parsePipeline(yaml, policy());

describe("pipeline validation against org policy", () => {
  it("accepts the shipped example", () => {
    const res = parse(readFileSync("examples/pipeline.yml", "utf8"));
    expect(res.kind).toBe("ok");
    if (res.kind !== "ok") return;
    const review = res.pipeline.stages.review!;
    expect(review.budgetCents).toBe(500);
    expect(review.model).toEqual({ id: "claude-opus-5-5", effort: "high" });
    expect(review.triggerOn).toEqual(["pull_request.opened", "pull_request.ready_for_review"]);
    expect(res.pipeline.stages.implement?.autonomy).toBe("draft_pr");
  });

  it("applies org defaults when a stage gives no budget or model", () => {
    const res = parse("version: 1\nstages:\n  review: {}\n  implement: {}\n");
    expect(res.kind).toBe("ok");
    if (res.kind !== "ok") return;
    expect(res.pipeline.stages.review?.budgetCents).toBe(500);
    expect(res.pipeline.stages.review?.minSeverity).toBe("medium");
    expect(res.pipeline.stages.review?.triggerOn).toEqual([]);
    expect(res.pipeline.stages.implement?.model.effort).toBe("xhigh");
  });

  it("rejects values beyond org caps instead of clamping them", () => {
    const res = parse(`
version: 1
stages:
  review: { budget_usd: 500 }
  implement: { autonomy: draft_pr }
model_overrides:
  reviewer: { model: claude-haiku-4-5, effort: max }
network: { extra_hosts: [evil.example.com] }
`);
    expect(res.kind).toBe("invalid");
    if (res.kind !== "invalid") return;
    const text = res.errors.join("\n");
    expect(text).toMatch(/stages.review.budget_usd: 500 exceeds the org cap of 10/);
    expect(text).toMatch(/claude-haiku-4-5" is not in the org allowlist/);
    expect(text).toMatch(/effort: "max" is not allowed/);
    expect(text).toMatch(/evil.example.com" is not in the org allowlist/);
  });

  it("rejects autonomy above the org maximum", () => {
    const p = policy();
    p.limits.max_autonomy = "branch";
    const res = parsePipeline("version: 1\nstages:\n  implement: { autonomy: draft_pr }\n", p);
    expect(res.kind === "invalid" && res.errors[0]).toMatch(/exceeds the org maximum "branch"/);
  });

  it("rejects unknown keys, bad YAML and wrong versions", () => {
    expect(parse("version: 1\nstagez: {}\n").kind).toBe("invalid");
    expect(parse("version: 2\n").kind).toBe("invalid");
    expect(parse("version: [1\n").kind).toBe("invalid");
    expect(parse("version: 1\nstages:\n  review: { min_severity_to_comment: urgent }\n").kind).toBe("invalid");
  });
});

describe("permissionAtLeast", () => {
  it("orders GitHub roles", () => {
    expect(permissionAtLeast("write", "write")).toBe(true);
    expect(permissionAtLeast("maintain", "write")).toBe(true);
    expect(permissionAtLeast("triage", "write")).toBe(false);
    expect(permissionAtLeast("none", "read")).toBe(false);
  });
});
