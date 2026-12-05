import { readFileSync } from "node:fs";
import { z } from "zod";

const EnvSchema = z.object({
  PORT: z.coerce.number().int().default(8080),
  DATABASE_URL: z.string().min(1),
  GITHUB_APP_ID: z.string().min(1),
  /** PEM contents, or use GITHUB_APP_PRIVATE_KEY_FILE. */
  GITHUB_APP_PRIVATE_KEY: z.string().optional(),
  GITHUB_APP_PRIVATE_KEY_FILE: z.string().optional(),
  GITHUB_WEBHOOK_SECRET: z.string().min(16),
  /** whsec_ secret for Managed Agents webhooks; read by the SDK's webhooks.unwrap(). */
  ANTHROPIC_WEBHOOK_SIGNING_KEY: z.string().startsWith("whsec_"),
  /** Console workspace id for session links ("default" for the Default workspace). */
  ANTHROPIC_WORKSPACE: z.string().default("default"),
  ORG_POLICY_PATH: z.string().default("config/org-policy.yaml"),
  LOCK_FILE_PATH: z.string().default("claude-lock.json"),
  RECONCILE_INTERVAL_SECONDS: z.coerce.number().int().min(10).default(60),
  LOG_LEVEL: z.string().default("info"),
});

export type Config = z.infer<typeof EnvSchema> & { githubPrivateKey: string };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.parse(env);
  const githubPrivateKey =
    parsed.GITHUB_APP_PRIVATE_KEY ??
    (parsed.GITHUB_APP_PRIVATE_KEY_FILE ? readFileSync(parsed.GITHUB_APP_PRIVATE_KEY_FILE, "utf8") : undefined);
  if (!githubPrivateKey) throw new Error("Set GITHUB_APP_PRIVATE_KEY or GITHUB_APP_PRIVATE_KEY_FILE");
  return { ...parsed, githubPrivateKey };
}
