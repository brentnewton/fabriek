import Fastify, { type FastifyInstance } from "fastify";
import type { RepoRef } from "./codehost/types.js";
import { errorMessage, type Engine, type Logger } from "./pipeline/engine.js";
import type { Store } from "./store/types.js";

export interface ServerDeps {
  engine: Engine;
  store: Store;
  log: Logger;
  /** Verify a GitHub webhook body against its X-Hub-Signature-256 header. */
  verifyGitHub(body: string, signature: string): Promise<boolean>;
  /** Verify and parse a Managed Agents webhook (SDK `beta.webhooks.unwrap`). Throws when invalid. */
  unwrapAnthropic(body: string, headers: Record<string, string>): { id: string; data: { type: string; id: string } };
  /** Track async work so tests and graceful shutdown can await it. */
  track?(p: Promise<unknown>): void;
}

const SESSION_SIGNALS = new Set(["session.status_idled", "session.status_terminated"]);

function headerMap(raw: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) if (v !== undefined) out[k] = Array.isArray(v) ? v.join(",") : v;
  return out;
}

interface GitHubUser { login: string; type?: string }
interface GitHubPayload {
  action?: string;
  installation?: { id: number };
  repository?: { name: string; owner: { login: string } };
  sender?: GitHubUser;
  pull_request?: { number: number };
  issue?: { number: number; pull_request?: unknown };
  comment?: { body: string; user: GitHubUser };
}

const isBot = (u?: GitHubUser) => !u || u.type === "Bot" || u.login.endsWith("[bot]");

export function buildServer(deps: ServerDeps): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 5 * 1024 * 1024 });
  // Signatures are computed over the exact bytes received: keep the body as a string.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => done(null, body));

  const background = (what: string, p: Promise<unknown>) => {
    const tracked = p.catch((err) => deps.log.error({ err: errorMessage(err) }, `${what} failed`));
    deps.track?.(tracked);
  };

  app.get("/healthz", async () => ({ ok: true }));

  app.post("/webhooks/github", async (req, reply) => {
    const body = req.body as string;
    const signature = String(req.headers["x-hub-signature-256"] ?? "");
    if (!signature || !(await deps.verifyGitHub(body, signature))) return reply.code(401).send({ error: "bad signature" });

    const event = String(req.headers["x-github-event"] ?? "");
    const delivery = String(req.headers["x-github-delivery"] ?? "");
    if (!delivery || !(await deps.store.markDelivery("github", delivery))) return reply.code(202).send({ duplicate: true });

    const payload = JSON.parse(body) as GitHubPayload;
    if (!payload.installation || !payload.repository) return reply.code(202).send({ ignored: true });
    const repo: RepoRef = {
      owner: payload.repository.owner.login,
      name: payload.repository.name,
      installationId: payload.installation.id,
    };

    // Acknowledge within GitHub's 10s window; the work continues in the background.
    if (event === "pull_request" && payload.pull_request && payload.action) {
      background("pull_request handler", deps.engine.onPullRequest({
        repo,
        action: payload.action,
        prNumber: payload.pull_request.number,
        sender: payload.sender?.login ?? "",
        senderIsBot: isBot(payload.sender),
      }));
    } else if (event === "issue_comment" && payload.action === "created" && payload.issue && payload.comment) {
      background("issue_comment handler", deps.engine.onComment({
        repo,
        issueNumber: payload.issue.number,
        isPullRequest: Boolean(payload.issue.pull_request),
        body: payload.comment.body,
        author: payload.comment.user.login,
        authorIsBot: isBot(payload.comment.user),
      }));
    }
    return reply.code(202).send({ accepted: true });
  });

  app.post("/webhooks/anthropic", async (req, reply) => {
    let event: ReturnType<ServerDeps["unwrapAnthropic"]>;
    try {
      event = deps.unwrapAnthropic(req.body as string, headerMap(req.headers));
    } catch {
      return reply.code(400).send({ error: "invalid signature" });
    }
    if (!(await deps.store.markDelivery("anthropic", event.id))) return reply.code(204).send();
    if (SESSION_SIGNALS.has(event.data.type)) {
      background("session signal", deps.engine.onSessionSignal(event.data.id));
    }
    return reply.code(204).send();
  });

  return app;
}

