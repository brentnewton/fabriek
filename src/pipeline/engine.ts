import type { CodeHost, RepoRef } from "../codehost/types.js";
import { repoKey } from "../codehost/types.js";
import { HELP_TEXT, parseCommand } from "../github/commands.js";
import type { AgentRunner } from "../sessions/runner.js";
import {
  REPO_MOUNT,
  REVIEW_OUTPUT_FILE,
  buildReviewKickoff,
  parseReviewOutput,
  toPullRequestReview,
} from "../sessions/review.js";
import type { RunStatus, StageRun, Store } from "../store/types.js";
import { loadPipeline } from "./loader.js";
import { permissionAtLeast, type ResolvedReviewStage } from "./policy.js";
import type { OrgPolicy, PullRequestTrigger } from "./schema.js";

export interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface EngineDeps {
  host: CodeHost;
  store: Store;
  runner: AgentRunner;
  policy: OrgPolicy;
  log: Logger;
  now?: () => Date;
}

export interface PullRequestSignal {
  repo: RepoRef;
  action: string;
  prNumber: number;
  sender: string;
  senderIsBot: boolean;
}

export interface CommentSignal {
  repo: RepoRef;
  issueNumber: number;
  isPullRequest: boolean;
  body: string;
  author: string;
  authorIsBot: boolean;
}

const STATUS_CONTEXT = "fabriek/review";
const DENY_MESSAGE =
  "This fabriek session runs unattended, so tool calls that need approval are denied. Continue without this action, or note in your output why it was needed.";
/** A run that has not created its session after this long is considered lost. */
const STARTING_TIMEOUT_MS = 10 * 60_000;
/** A run stuck in `finishing` this long (worker crashed mid-post) may be re-claimed. */
const FINISHING_TIMEOUT_MS = 10 * 60_000;

type Trigger = { source: "event"; action: PullRequestTrigger } | { source: "command" };

export class Engine {
  private host: CodeHost;
  private store: Store;
  private runner: AgentRunner;
  private policy: OrgPolicy;
  private log: Logger;
  private now: () => Date;

  constructor(deps: EngineDeps) {
    this.host = deps.host;
    this.store = deps.store;
    this.runner = deps.runner;
    this.policy = deps.policy;
    this.log = deps.log;
    this.now = deps.now ?? (() => new Date());
  }

  // -------------------------------------------------------------------------
  // GitHub signals
  // -------------------------------------------------------------------------

  async onPullRequest(sig: PullRequestSignal): Promise<void> {
    const action = `pull_request.${sig.action}` as PullRequestTrigger;
    if (sig.senderIsBot) return;
    await this.startReview(sig.repo, sig.prNumber, sig.sender, { source: "event", action });
  }

  async onComment(sig: CommentSignal): Promise<void> {
    if (sig.authorIsBot) return;
    const cmd = parseCommand(sig.body);
    if (!cmd) return;

    const permission = await this.host.getPermission(sig.repo, sig.author);
    if (!permissionAtLeast(permission, this.policy.security.min_trigger_permission)) {
      this.log.info({ repo: repoKey(sig.repo), author: sig.author, permission }, "ignoring command from user without permission");
      return;
    }

    const reply = (body: string) => this.host.comment(sig.repo, sig.issueNumber, body);
    const subjectKind = sig.isPullRequest ? "pr" : "issue";

    switch (cmd.name) {
      case "review":
        if (!sig.isPullRequest) return reply("`/fabriek review` only works on pull requests.");
        return this.startReview(sig.repo, sig.issueNumber, sig.author, { source: "command" });
      case "status":
        return reply(await this.renderStatus(repoKey(sig.repo), subjectKind, sig.issueNumber));
      case "cancel":
        return reply(await this.cancel(repoKey(sig.repo), subjectKind, sig.issueNumber, sig.author));
      case "plan":
      case "approve":
      case "implement":
      case "retry":
        return reply(`\`/fabriek ${cmd.name}\` is not available yet in this fabriek version. Only \`review\`, \`status\` and \`cancel\` are.`);
      case "help":
      case "unknown":
        return reply(HELP_TEXT);
    }
  }

  // -------------------------------------------------------------------------
  // Review stage
  // -------------------------------------------------------------------------

  private async startReview(repo: RepoRef, prNumber: number, triggeredBy: string, trigger: Trigger): Promise<void> {
    const key = repoKey(repo);
    const ctx = { repo: key, pr: prNumber, triggeredBy, trigger: trigger.source };
    // Explain refusals to people who asked; stay quiet for automatic events.
    const refuse = async (msg: string) => {
      this.log.info({ ...ctx, reason: msg }, "review not started");
      if (trigger.source === "command") await this.host.comment(repo, prNumber, msg);
    };

    const loaded = await loadPipeline(this.host, repo, this.policy);
    if (loaded.kind === "absent") return refuse("This repository has no `.fabriek/pipeline.yml` on its default branch, so fabriek is not enabled here.");
    if (loaded.kind === "invalid") {
      return refuse(["`.fabriek/pipeline.yml` is invalid, so fabriek did not run:", "", ...loaded.errors.map((e) => `- ${e}`)].join("\n"));
    }
    const stage = loaded.pipeline.stages.review;
    if (!stage) return refuse("The `review` stage is not enabled in `.fabriek/pipeline.yml`.");
    if (trigger.source === "event" && !stage.triggerOn.includes(trigger.action)) return;

    const pr = await this.host.getPullRequest(repo, prNumber);
    if (pr.state !== "open") return refuse("This pull request is closed.");
    if (pr.draft && trigger.source === "event") return;
    if (pr.fromFork && !this.policy.security.allow_fork_prs) {
      return refuse("fabriek does not run on pull requests from forks in this organization.");
    }
    if (trigger.source === "event") {
      // Automatic runs act on behalf of whoever caused the event; hold them to the same bar as commands.
      const permission = await this.host.getPermission(repo, triggeredBy);
      if (!permissionAtLeast(permission, this.policy.security.min_trigger_permission)) return refuse("sender lacks permission");
    }

    const run = await this.store.createRun({
      repo: key,
      installationId: repo.installationId,
      subjectKind: "pr",
      subjectNumber: prNumber,
      stage: "review",
      headSha: pr.headSha,
      triggeredBy,
    });
    if (!run) return refuse("A fabriek review is already running on this pull request. Use `/fabriek cancel` to stop it.");

    try {
      const token = await this.host.mintRepoToken(repo, { contents: "read" });
      const { sessionId } = await this.runner.start({
        role: "reviewer",
        title: `review ${key}#${prNumber} @ ${pr.headSha.slice(0, 7)}`,
        repo: { url: this.host.repoUrl(repo), token: token.token, commitSha: pr.headSha, mountPath: REPO_MOUNT },
        budgetCents: stage.budgetCents,
        model: stage.model,
        kickoff: buildReviewKickoff(pr, stage),
        metadata: { fabriek_run_id: run.id, fabriek_stage: "review", fabriek_repo: key, fabriek_subject: `pr#${prNumber}` },
      });
      const started = await this.store.transitionRun(run.id, ["starting"], { status: "running", sessionId });
      if (!started) {
        // Cancelled while the session was being created: stop the agent we just started.
        await this.store.updateRun(run.id, { sessionId });
        await this.runner.interrupt(sessionId).catch(() => undefined);
        return;
      }
      this.log.info({ ...ctx, runId: run.id, sessionId }, "review session started");
      await this.safeStatus(repo, pr.headSha, "pending", "Review agent running", this.runner.consoleUrl(sessionId));
    } catch (err) {
      const error = errorMessage(err);
      await this.store.updateRun(run.id, { status: "failed", error });
      this.log.error({ ...ctx, runId: run.id, err: error }, "failed to start review session");
      await this.safeStatus(repo, pr.headSha, "error", "fabriek could not start the review agent");
      if (trigger.source === "command") await this.host.comment(repo, prNumber, `fabriek could not start the review agent: ${error}`);
    }
  }

  // -------------------------------------------------------------------------
  // Session completion (Managed Agents webhook or reconciler)
  // -------------------------------------------------------------------------

  async onSessionSignal(sessionId: string): Promise<void> {
    const run = await this.store.getRunBySession(sessionId);
    if (!run || run.status !== "running") return;
    await this.advance(run, ["running"]);
  }

  /** Inspect a run's session and, if it has finished, claim it and publish the result. */
  private async advance(run: StageRun, claimFrom: RunStatus[]): Promise<void> {
    if (!run.sessionId) return;
    const { state, listCostCents } = await this.runner.inspect(run.sessionId);

    if (state.phase === "running") {
      await this.store.updateRun(run.id, { listCostCents }); // also bumps updated_at for the reconciler
      return;
    }
    if (state.phase === "needs_action") {
      this.log.warn({ runId: run.id, sessionId: run.sessionId, events: state.eventIds }, "denying tool calls that paused for approval");
      await this.runner.denyPending(run.sessionId, state.eventIds, DENY_MESSAGE);
      await this.store.updateRun(run.id, { listCostCents });
      return;
    }

    // Terminal for this stage: claim the run so only one worker publishes it.
    const claimed = await this.store.transitionRun(run.id, claimFrom, { status: "finishing", listCostCents });
    if (!claimed) return;

    const repo = this.repoRef(claimed);
    const sha = claimed.headSha ?? "";
    const consoleUrl = this.runner.consoleUrl(run.sessionId);

    if (state.phase === "over_budget") {
      await this.finish(claimed, "over_budget", { error: "session reached its budget" });
      await this.safeStatus(repo, sha, "failure", "Review agent hit its budget", consoleUrl);
      await this.host.comment(
        repo,
        claimed.subjectNumber,
        `fabriek's review agent stopped at its budget ($${((claimed.listCostCents ?? 0) / 100).toFixed(2)}) before finishing. Raise \`stages.review.budget_usd\` in \`.fabriek/pipeline.yml\` (within the org cap) or run \`/fabriek review\` again. [Session transcript](${consoleUrl})`,
      );
      return;
    }
    if (state.phase === "failed") {
      await this.finish(claimed, "failed", { error: state.reason });
      await this.safeStatus(repo, sha, "error", "Review agent failed", consoleUrl);
      return;
    }

    try {
      await this.publishReview(claimed, repo, consoleUrl);
    } catch (err) {
      const error = errorMessage(err);
      this.log.error({ runId: claimed.id, err: error }, "failed to publish review");
      await this.finish(claimed, "failed", { error });
      await this.safeStatus(repo, sha, "error", "fabriek could not publish the review", consoleUrl);
    }
  }

  private async publishReview(run: StageRun, repo: RepoRef, consoleUrl: string): Promise<void> {
    const sessionId = run.sessionId!;
    const sha = run.headSha ?? "";
    const text = await this.runner.readOutput(sessionId, REVIEW_OUTPUT_FILE);
    if (text === null) {
      await this.finish(run, "failed", { error: `agent did not write ${REVIEW_OUTPUT_FILE}` });
      await this.safeStatus(repo, sha, "error", "Review agent produced no review", consoleUrl);
      return;
    }
    const parsed = parseReviewOutput(text);
    if (!parsed.ok) {
      await this.finish(run, "failed", { error: parsed.error });
      await this.safeStatus(repo, sha, "error", "Review agent output was malformed", consoleUrl);
      return;
    }

    // The team may have changed its threshold since the run started; use the current file,
    // falling back to the default threshold if it no longer loads.
    const loaded = await loadPipeline(this.host, repo, this.policy);
    const stage: Pick<ResolvedReviewStage, "minSeverity"> =
      loaded.kind === "ok" && loaded.pipeline.stages.review ? loaded.pipeline.stages.review : { minSeverity: "medium" };

    const review = toPullRequestReview(parsed.review, {
      commitSha: sha,
      minSeverity: stage.minSeverity,
      consoleUrl,
      costCents: run.listCostCents,
    });
    const { inlinePosted } = await this.host.postReview(repo, run.subjectNumber, review);
    const summary = `${review.comments.length} finding(s)${inlinePosted ? "" : " (inline comments rejected; posted in review body)"}`;
    await this.finish(run, "succeeded", { summary });
    await this.safeStatus(repo, sha, "success", `Review posted: ${summary}`.slice(0, 140), consoleUrl);
    this.log.info({ runId: run.id, sessionId, summary }, "review published");
  }

  private finish(run: StageRun, status: RunStatus, patch: { summary?: string; error?: string }) {
    return this.store.updateRun(run.id, { status, ...patch });
  }

  // -------------------------------------------------------------------------
  // Reconciler: Managed Agents webhooks are not durable, so poll what's overdue.
  // -------------------------------------------------------------------------

  async reconcile(staleAfterMs = 2 * 60_000): Promise<{ checked: number }> {
    const now = this.now();
    const stale = await this.store.listStaleActiveRuns(new Date(now.getTime() - staleAfterMs));
    for (const run of stale) {
      const age = now.getTime() - run.updatedAt.getTime();
      try {
        if (run.status === "starting") {
          if (age > STARTING_TIMEOUT_MS) {
            await this.store.transitionRun(run.id, ["starting"], { status: "failed", error: "session was never created" });
          }
        } else if (run.status === "running") {
          await this.advance(run, ["running"]);
        } else if (run.status === "finishing" && age > FINISHING_TIMEOUT_MS) {
          await this.advance(run, ["finishing"]);
        }
      } catch (err) {
        this.log.error({ runId: run.id, err: errorMessage(err) }, "reconcile failed for run");
      }
    }
    return { checked: stale.length };
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  private async renderStatus(repo: string, kind: StageRun["subjectKind"], num: number): Promise<string> {
    const runs = await this.store.listRunsForSubject(repo, kind, num, 10);
    if (runs.length === 0) return "No fabriek runs on this item yet.";
    const rows = runs.map((r) => {
      const cost = r.listCostCents != null ? `$${(r.listCostCents / 100).toFixed(2)}` : "-";
      const link = r.sessionId ? `[session](${this.runner.consoleUrl(r.sessionId)})` : "-";
      const note = (r.error ?? r.summary ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").slice(0, 120);
      return `| ${r.stage} | ${r.status} | ${r.createdAt.toISOString().slice(0, 16).replace("T", " ")} | ${cost} | ${link} | ${note} |`;
    });
    return ["| Stage | Status | Started (UTC) | Cost | Transcript | Note |", "|---|---|---|---|---|---|", ...rows].join("\n");
  }

  private async cancel(repo: string, kind: StageRun["subjectKind"], num: number, by: string): Promise<string> {
    const runs = (await this.store.listRunsForSubject(repo, kind, num, 20)).filter((r) => r.status === "starting" || r.status === "running");
    if (runs.length === 0) return "Nothing to cancel: no fabriek agent is running on this item.";
    for (const run of runs) {
      const moved = await this.store.transitionRun(run.id, ["starting", "running"], { status: "cancelled", error: `cancelled by @${by}` });
      if (moved && run.sessionId) {
        await this.runner.interrupt(run.sessionId).catch((err) => this.log.warn({ runId: run.id, err: errorMessage(err) }, "interrupt failed"));
      }
      if (moved && run.headSha) await this.safeStatus(this.repoRef(run), run.headSha, "error", `Cancelled by @${by}`);
    }
    return `Cancelled ${runs.length} running fabriek agent(s).`;
  }

  // -------------------------------------------------------------------------

  private repoRef(run: StageRun): RepoRef {
    const [owner, name] = run.repo.split("/") as [string, string];
    return { owner, name, installationId: run.installationId };
  }

  private async safeStatus(repo: RepoRef, sha: string, state: "pending" | "success" | "failure" | "error", description: string, url?: string) {
    if (!sha) return;
    try {
      await this.host.setCommitStatus(repo, sha, STATUS_CONTEXT, state, description, url);
    } catch (err) {
      this.log.warn({ repo: repoKey(repo), sha, err: errorMessage(err) }, "could not set commit status");
    }
  }
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

