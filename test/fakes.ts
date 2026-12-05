import { readFileSync } from "node:fs";
import type { CodeHost, CommitState, PullRequestInfo, RepoRef, ReviewInput } from "../src/codehost/types.js";
import { Engine, type Logger } from "../src/pipeline/engine.js";
import { parseOrgPolicy, PIPELINE_PATH } from "../src/pipeline/loader.js";
import type { OrgPolicy, Permission } from "../src/pipeline/schema.js";
import type { AgentRunner, SessionInspection, StartSessionInput } from "../src/sessions/runner.js";
import { MemoryStore } from "../src/store/memory.js";

export const REPO: RepoRef = { owner: "acme", name: "widgets", installationId: 42 };

export const policy = (): OrgPolicy => parseOrgPolicy(readFileSync("config/org-policy.yaml", "utf8"));

export const PIPELINE_YAML = `
version: 1
triggers:
  review: { on: [pull_request.opened, pull_request.ready_for_review] }
stages:
  review: { budget_usd: 4, min_severity_to_comment: medium, instructions: "Check migrations." }
`;

export function pr(overrides: Partial<PullRequestInfo> = {}): PullRequestInfo {
  return {
    number: 7,
    title: "Add widget cache",
    body: "Speeds things up.",
    author: "dev",
    draft: false,
    state: "open",
    baseRef: "main",
    baseSha: "b".repeat(40),
    headRef: "feature",
    headSha: "a".repeat(40),
    fromFork: false,
    url: "https://github.com/acme/widgets/pull/7",
    ...overrides,
  };
}

export class FakeHost implements CodeHost {
  files = new Map<string, string>([[PIPELINE_PATH, PIPELINE_YAML]]);
  permissions = new Map<string, Permission | "none">([["dev", "write"], ["lead", "admin"]]);
  pulls = new Map<number, PullRequestInfo>([[7, pr()]]);
  comments: { issue: number; body: string }[] = [];
  statuses: { sha: string; context: string; state: CommitState; description: string; url?: string }[] = [];
  reviews: { pr: number; review: ReviewInput }[] = [];
  tokens: { contents: string }[] = [];
  rejectInline = false;
  fileReads: { path: string; ref?: string }[] = [];

  repoUrl(r: RepoRef) { return `https://github.com/${r.owner}/${r.name}`; }
  async getDefaultBranch() { return "main"; }
  async getFile(_r: RepoRef, path: string, ref?: string) {
    this.fileReads.push({ path, ref });
    return this.files.get(path) ?? null;
  }
  async getPermission(_r: RepoRef, user: string) { return this.permissions.get(user) ?? "none"; }
  async getPullRequest(_r: RepoRef, n: number) {
    const p = this.pulls.get(n);
    if (!p) throw new Error(`no PR ${n}`);
    return p;
  }
  async mintRepoToken(_r: RepoRef, perms: { contents: "read" | "write" }) {
    this.tokens.push(perms);
    return { token: "ghs_test", expiresAt: "2099-01-01T00:00:00Z" };
  }
  async comment(_r: RepoRef, issue: number, body: string) { this.comments.push({ issue, body }); }
  async setCommitStatus(_r: RepoRef, sha: string, context: string, state: CommitState, description: string, url?: string) {
    this.statuses.push({ sha, context, state, description, url });
  }
  async postReview(_r: RepoRef, n: number, review: ReviewInput) {
    this.reviews.push({ pr: n, review });
    return { inlinePosted: !this.rejectInline };
  }
}

export class FakeRunner implements AgentRunner {
  started: StartSessionInput[] = [];
  inspection: SessionInspection = { state: { phase: "running" }, listCostCents: 12 };
  outputs = new Map<string, string>();
  denied: { sessionId: string; eventIds: string[] }[] = [];
  interrupted: string[] = [];
  failStart = false;
  private n = 0;

  async start(input: StartSessionInput) {
    if (this.failStart) throw new Error("boom");
    this.started.push(input);
    return { sessionId: `sesn_${++this.n}` };
  }
  async inspect() { return this.inspection; }
  async denyPending(sessionId: string, eventIds: string[]) { this.denied.push({ sessionId, eventIds }); }
  async readOutput(_s: string, filename: string) { return this.outputs.get(filename) ?? null; }
  async interrupt(sessionId: string) { this.interrupted.push(sessionId); }
  consoleUrl(sessionId: string) { return `https://console.test/${sessionId}`; }
}

export const silentLog: Logger = { info() {}, warn() {}, error() {} };

export function setup(opts: { now?: () => Date } = {}) {
  const host = new FakeHost();
  const runner = new FakeRunner();
  const store = new MemoryStore(opts.now);
  const engine = new Engine({ host, runner, store, policy: policy(), log: silentLog, now: opts.now });
  return { host, runner, store, engine };
}

export const GOOD_REVIEW = JSON.stringify({
  summary: "Mostly fine; one real bug.",
  verdict: "request_changes",
  comments: [
    { path: "src/cache.ts", line: 10, severity: "high", title: "Cache never expires", body: "Entries live forever." },
    { path: "src/cache.ts", line: 20, severity: "low", title: "Naming", body: "Consider a clearer name." },
  ],
});
