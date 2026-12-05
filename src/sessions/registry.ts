import { readFileSync, existsSync } from "node:fs";
import type { Role } from "../pipeline/schema.js";

/** Agent file for each role, as written in this repo and tracked in claude-lock.json. */
export const AGENT_FILES: Record<Role, string> = {
  planner: "./agents/planner.md",
  plan_assessor: "./agents/plan-assessor.md",
  implementer: "./agents/implementer.md",
  reviewer: "./agents/reviewer.md",
};
export const ENVIRONMENT_FILE = "./environments/default.yaml";

const ENV_VAR: Record<Role, string> = {
  planner: "FABRIEK_AGENT_PLANNER",
  plan_assessor: "FABRIEK_AGENT_PLAN_ASSESSOR",
  implementer: "FABRIEK_AGENT_IMPLEMENTER",
  reviewer: "FABRIEK_AGENT_REVIEWER",
};

export interface Registry {
  agentId(role: Role): string;
  environmentId(): string;
}

interface LockFile {
  resources?: Record<string, { id?: string }>;
}

/**
 * Resolve Managed Agents resource ids. An explicit env var wins; otherwise the id comes
 * from claude-lock.json, which `ant apply` writes when it syncs agents/ and environments/.
 */
export function loadRegistry(lockPath = "claude-lock.json", env: NodeJS.ProcessEnv = process.env): Registry {
  const lock: LockFile = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, "utf8")) : {};
  const fromLock = (file: string) => lock.resources?.[file]?.id;

  return {
    agentId(role) {
      const id = env[ENV_VAR[role]] ?? fromLock(AGENT_FILES[role]);
      if (!id) throw new Error(`No agent id for role ${role}: set ${ENV_VAR[role]} or run \`ant apply\` to write claude-lock.json`);
      return id;
    },
    environmentId() {
      const id = env.FABRIEK_ENVIRONMENT_ID ?? fromLock(ENVIRONMENT_FILE);
      if (!id) throw new Error("No environment id: set FABRIEK_ENVIRONMENT_ID or run `ant apply`");
      return id;
    },
  };
}
