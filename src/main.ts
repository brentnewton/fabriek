import { readFileSync } from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { App } from "@octokit/app";
import pg from "pg";
import pino from "pino";
import { loadConfig } from "./config.js";
import { GitHubHost } from "./github/host.js";
import { Engine, errorMessage } from "./pipeline/engine.js";
import { parseOrgPolicy } from "./pipeline/loader.js";
import { buildServer } from "./server.js";
import { loadRegistry } from "./sessions/registry.js";
import { ManagedAgentsRunner } from "./sessions/runner.js";
import { PostgresStore } from "./store/postgres.js";

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });

const policy = parseOrgPolicy(readFileSync(config.ORG_POLICY_PATH, "utf8"));
const registry = loadRegistry(config.LOCK_FILE_PATH);
registry.agentId("reviewer"); // fail fast if the reviewer agent has not been applied
registry.environmentId();

const anthropic = new Anthropic(); // ANTHROPIC_API_KEY (or workload identity) from the environment
const githubApp = new App({
  appId: config.GITHUB_APP_ID,
  privateKey: config.githubPrivateKey,
  webhooks: { secret: config.GITHUB_WEBHOOK_SECRET },
});
const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
const store = new PostgresStore(pool);

const engine = new Engine({
  host: new GitHubHost(githubApp),
  store,
  runner: new ManagedAgentsRunner(anthropic, registry, { workspace: config.ANTHROPIC_WORKSPACE }),
  policy,
  log,
});

const inflight = new Set<Promise<unknown>>();
const server = buildServer({
  engine,
  store,
  log,
  verifyGitHub: (body, sig) => githubApp.webhooks.verify(body, sig),
  unwrapAnthropic: (body, headers) => anthropic.beta.webhooks.unwrap(body, { headers }),
  track: (p) => {
    inflight.add(p);
    void p.finally(() => inflight.delete(p));
  },
});

let reconciling = false;
const timer = setInterval(async () => {
  if (reconciling) return;
  reconciling = true;
  try {
    const { checked } = await engine.reconcile();
    if (checked) log.info({ checked }, "reconciled stale runs");
  } catch (err) {
    log.error({ err: errorMessage(err) }, "reconcile pass failed");
  } finally {
    reconciling = false;
  }
}, config.RECONCILE_INTERVAL_SECONDS * 1000);

await server.listen({ port: config.PORT, host: "0.0.0.0" });
log.info({ port: config.PORT }, "fabriek listening");

const shutdown = async () => {
  clearInterval(timer);
  await server.close();
  await Promise.allSettled([...inflight]);
  await pool.end();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
