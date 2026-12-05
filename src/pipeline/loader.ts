import { parse as parseYaml } from "yaml";
import type { CodeHost, RepoRef } from "../codehost/types.js";
import { resolvePipeline, type ResolvedPipeline } from "./policy.js";
import { OrgPolicySchema, PipelineSchema, type OrgPolicy } from "./schema.js";

export const PIPELINE_PATH = ".fabriek/pipeline.yml";

export type LoadResult =
  | { kind: "absent" }
  | { kind: "invalid"; errors: string[] }
  | { kind: "ok"; pipeline: ResolvedPipeline };

/** Parse and validate pipeline YAML text against the org policy. */
export function parsePipeline(text: string, policy: OrgPolicy): Exclude<LoadResult, { kind: "absent" }> {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    return { kind: "invalid", errors: [`${PIPELINE_PATH} is not valid YAML: ${(err as Error).message}`] };
  }
  const parsed = PipelineSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      kind: "invalid",
      errors: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
    };
  }
  const resolved = resolvePipeline(parsed.data, policy);
  return resolved.ok ? { kind: "ok", pipeline: resolved.pipeline } : { kind: "invalid", errors: resolved.errors };
}

/**
 * Load the team pipeline from the repository's **default branch**. Never read it from a
 * PR branch: a pull request must not be able to loosen its own policy.
 */
export async function loadPipeline(host: CodeHost, repo: RepoRef, policy: OrgPolicy): Promise<LoadResult> {
  const branch = await host.getDefaultBranch(repo);
  const text = await host.getFile(repo, PIPELINE_PATH, branch);
  if (text === null) return { kind: "absent" };
  return parsePipeline(text, policy);
}

export function parseOrgPolicy(text: string): OrgPolicy {
  return OrgPolicySchema.parse(parseYaml(text));
}
