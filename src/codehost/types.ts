import type { Permission } from "../pipeline/schema.js";

/** A repository reachable through an installed GitHub App (or, later, another host). */
export interface RepoRef {
  owner: string;
  name: string;
  /** Host-specific installation/tenant id (GitHub App installation id). */
  installationId: number;
}

export const repoKey = (r: Pick<RepoRef, "owner" | "name">) => `${r.owner}/${r.name}`;

export interface PullRequestInfo {
  number: number;
  title: string;
  body: string;
  author: string;
  draft: boolean;
  state: "open" | "closed";
  baseRef: string;
  baseSha: string;
  headRef: string;
  headSha: string;
  /** True when the head branch lives in a different repository (a fork). */
  fromFork: boolean;
  url: string;
}

export interface ReviewCommentInput {
  path: string;
  line: number;
  body: string;
}

export interface ReviewInput {
  commitSha: string;
  body: string;
  comments: ReviewCommentInput[];
}

export type CommitState = "pending" | "success" | "failure" | "error";

export interface RepoToken {
  token: string;
  expiresAt: string;
}

/**
 * Everything fabriek needs from a code host. The GitHub implementation lives in
 * src/github/; a GitLab one can be added behind the same interface.
 */
export interface CodeHost {
  repoUrl(repo: RepoRef): string;
  getDefaultBranch(repo: RepoRef): Promise<string>;
  /** File contents at `ref` (default branch when omitted), or null when absent. */
  getFile(repo: RepoRef, path: string, ref?: string): Promise<string | null>;
  getPermission(repo: RepoRef, user: string): Promise<Permission | "none">;
  getPullRequest(repo: RepoRef, number: number): Promise<PullRequestInfo>;
  /** Short-lived token scoped to this one repository, with only the given permissions. */
  mintRepoToken(repo: RepoRef, permissions: { contents: "read" | "write" }): Promise<RepoToken>;
  comment(repo: RepoRef, issueNumber: number, body: string): Promise<void>;
  setCommitStatus(repo: RepoRef, sha: string, context: string, state: CommitState, description: string, targetUrl?: string): Promise<void>;
  /** Post a PR review; implementations fall back to a body-only review if inline comments are rejected. */
  postReview(repo: RepoRef, prNumber: number, review: ReviewInput): Promise<{ inlinePosted: boolean }>;
}
