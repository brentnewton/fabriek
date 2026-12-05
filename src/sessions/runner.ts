import type Anthropic from "@anthropic-ai/sdk";
import type { ModelChoice } from "../pipeline/policy.js";
import type { Role } from "../pipeline/schema.js";
import type { Registry } from "./registry.js";

export interface StartSessionInput {
  role: Role;
  title: string;
  repo: { url: string; token: string; commitSha: string; mountPath: string };
  budgetCents: number;
  model: ModelChoice;
  /** Context and instructions for the agent. */
  kickoff: string;
  /** When the stage produces one deliverable, the rubric the outcome grader uses. */
  outcome?: { description: string; rubric: string; maxIterations?: number };
  metadata: Record<string, string>;
}

export type SessionPhase =
  | { phase: "running" }
  | { phase: "needs_action"; eventIds: string[] }
  | { phase: "done" }
  | { phase: "over_budget" }
  | { phase: "failed"; reason: string };

export interface SessionInspection {
  state: SessionPhase;
  listCostCents: number | null;
}

/** The slice of Managed Agents fabriek uses; faked in tests. */
export interface AgentRunner {
  start(input: StartSessionInput): Promise<{ sessionId: string }>;
  inspect(sessionId: string): Promise<SessionInspection>;
  /** Deny tool calls paused for approval: nobody watches fabriek sessions live. */
  denyPending(sessionId: string, eventIds: string[], message: string): Promise<void>;
  /** Contents of a file the agent wrote to /mnt/session/outputs/, or null. */
  readOutput(sessionId: string, filename: string): Promise<string | null>;
  interrupt(sessionId: string): Promise<void>;
  consoleUrl(sessionId: string): string;
}

const MANAGED_AGENTS_BETA = "managed-agents-2026-04-01" as const;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class ManagedAgentsRunner implements AgentRunner {
  constructor(
    private client: Anthropic,
    private registry: Registry,
    private opts: { workspace: string; outputRetryDelayMs?: number } = { workspace: "default" },
  ) {}

  async start(input: StartSessionInput) {
    const initialEvents: NonNullable<Parameters<Anthropic["beta"]["sessions"]["create"]>[0]["initial_events"]> = [
      { type: "user.message", content: [{ type: "text", text: input.kickoff }] },
    ];
    if (input.outcome) {
      initialEvents.push({
        type: "user.define_outcome",
        description: input.outcome.description,
        rubric: { type: "text", content: input.outcome.rubric },
        max_iterations: input.outcome.maxIterations ?? 3,
      });
    }

    const session = await this.client.beta.sessions.create({
      // The org policy, not the agent file, decides model and effort for each run.
      agent: {
        type: "agent_with_overrides",
        id: this.registry.agentId(input.role),
        model: { id: input.model.id, effort: input.model.effort },
      },
      environment_id: this.registry.environmentId(),
      title: input.title.slice(0, 200),
      metadata: input.metadata,
      budget: { type: "limit", max_list_cost: { amount: String(input.budgetCents), currency: "USD" } },
      resources: [
        {
          type: "github_repository",
          url: input.repo.url,
          authorization_token: input.repo.token,
          mount_path: input.repo.mountPath,
          checkout: { type: "commit", sha: input.repo.commitSha },
        },
      ],
      initial_events: initialEvents,
    });
    return { sessionId: session.id };
  }

  async inspect(sessionId: string): Promise<SessionInspection> {
    const session = await this.client.beta.sessions.retrieve(sessionId);
    const amount = session.usage?.list_cost?.amount;
    const listCostCents = amount !== undefined && amount !== null ? Number.parseInt(amount, 10) : null;

    if (session.status === "running" || session.status === "rescheduling") {
      return { state: { phase: "running" }, listCostCents };
    }

    // Newest events first: the latest status_idle carries the stop reason; an error
    // event tells a failed termination apart from a normal one.
    const page = await this.client.beta.sessions.events.list(sessionId, { order: "desc", limit: 50 });
    let lastError: string | undefined;
    for (const ev of page.data) {
      if (ev.type === "session.error" && !lastError) lastError = JSON.stringify(ev).slice(0, 500);
      if (ev.type === "session.status_idle") {
        const reason = ev.stop_reason;
        switch (reason.type) {
          case "end_turn":
            return { state: { phase: "done" }, listCostCents };
          case "requires_action":
            if (session.status === "terminated") break;
            return { state: { phase: "needs_action", eventIds: reason.event_ids }, listCostCents };
          case "budget_reached":
            return { state: { phase: "over_budget" }, listCostCents };
          default:
            return { state: { phase: "failed", reason: `agent stopped: ${reason.type}` }, listCostCents };
        }
        break;
      }
    }
    if (session.status === "terminated") {
      return lastError
        ? { state: { phase: "failed", reason: `session terminated with error: ${lastError}` }, listCostCents }
        : { state: { phase: "done" }, listCostCents };
    }
    // Idle with no status event yet (e.g. just created): keep waiting.
    return { state: { phase: "running" }, listCostCents };
  }

  async denyPending(sessionId: string, eventIds: string[], message: string) {
    if (eventIds.length === 0) return;
    await this.client.beta.sessions.events.send(sessionId, {
      events: eventIds.map((id) => ({
        type: "user.tool_confirmation" as const,
        tool_use_id: id,
        result: "deny" as const,
        deny_message: message,
      })),
    });
  }

  async readOutput(sessionId: string, filename: string) {
    // Output files are indexed a few seconds after the session goes idle.
    for (let attempt = 0; attempt < 4; attempt++) {
      const files = await this.client.beta.files.list({ scope_id: sessionId, betas: [MANAGED_AGENTS_BETA] });
      const match = files.data.find((f) => f.filename === filename || f.filename.endsWith(`/${filename}`));
      if (match) {
        const res = await this.client.beta.files.download(match.id);
        return await res.text();
      }
      await sleep(this.opts.outputRetryDelayMs ?? 2_000);
    }
    return null;
  }

  async interrupt(sessionId: string) {
    await this.client.beta.sessions.events.send(sessionId, { events: [{ type: "user.interrupt" }] });
  }

  consoleUrl(sessionId: string) {
    return `https://platform.claude.com/workspaces/${this.opts.workspace}/sessions/${sessionId}`;
  }
}
