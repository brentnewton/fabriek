import { App } from "@octokit/app";
import type { CodeHost, CommitState, PullRequestInfo, RepoRef, RepoToken, ReviewInput } from "../codehost/types.js";
import type { Permission } from "../pipeline/schema.js";

type Octokit = Awaited<ReturnType<App["getInstallationOctokit"]>>;

function httpStatus(err: unknown): number | undefined {
  return typeof err === "object" && err !== null && "status" in err ? Number((err as { status: unknown }).status) : undefined;
}

/** CodeHost backed by a GitHub App installation. */
export class GitHubHost implements CodeHost {
  private clients = new Map<number, Promise<Octokit>>();

  constructor(private app: App) {}

  /** Installation clients refresh their own tokens; cache one per installation. */
  private client(repo: RepoRef): Promise<Octokit> {
    let c = this.clients.get(repo.installationId);
    if (!c) {
      c = this.app.getInstallationOctokit(repo.installationId);
      c.catch(() => this.clients.delete(repo.installationId));
      this.clients.set(repo.installationId, c);
    }
    return c;
  }

  repoUrl(repo: RepoRef) {
    return `https://github.com/${repo.owner}/${repo.name}`;
  }

  async getDefaultBranch(repo: RepoRef) {
    const gh = await this.client(repo);
    const { data } = await gh.request("GET /repos/{owner}/{repo}", { owner: repo.owner, repo: repo.name });
    return data.default_branch;
  }

  async getFile(repo: RepoRef, path: string, ref?: string) {
    const gh = await this.client(repo);
    try {
      const { data } = await gh.request("GET /repos/{owner}/{repo}/contents/{path}", {
        owner: repo.owner,
        repo: repo.name,
        path,
        ...(ref ? { ref } : {}),
      });
      if (Array.isArray(data) || data.type !== "file" || !("content" in data)) return null;
      return Buffer.from(data.content, "base64").toString("utf8");
    } catch (err) {
      if (httpStatus(err) === 404) return null;
      throw err;
    }
  }

  async getPermission(repo: RepoRef, user: string): Promise<Permission | "none"> {
    const gh = await this.client(repo);
    try {
      const { data } = await gh.request("GET /repos/{owner}/{repo}/collaborators/{username}/permission", {
        owner: repo.owner,
        repo: repo.name,
        username: user,
      });
      // `role_name` carries maintain/triage, which the legacy `permission` field folds into
      // write/read. Custom role names fall back to the legacy value.
      const known: string[] = ["read", "triage", "write", "maintain", "admin"];
      if (known.includes(data.role_name)) return data.role_name as Permission;
      return known.includes(data.permission) ? (data.permission as Permission) : "none";
    } catch (err) {
      if (httpStatus(err) === 404) return "none";
      throw err;
    }
  }

  async getPullRequest(repo: RepoRef, number: number): Promise<PullRequestInfo> {
    const gh = await this.client(repo);
    const { data } = await gh.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
      owner: repo.owner,
      repo: repo.name,
      pull_number: number,
    });
    return {
      number: data.number,
      title: data.title,
      body: data.body ?? "",
      author: data.user?.login ?? "",
      draft: Boolean(data.draft),
      state: data.state === "open" ? "open" : "closed",
      baseRef: data.base.ref,
      baseSha: data.base.sha,
      headRef: data.head.ref,
      headSha: data.head.sha,
      fromFork: data.head.repo?.full_name !== data.base.repo.full_name,
      url: data.html_url,
    };
  }

  async mintRepoToken(repo: RepoRef, permissions: { contents: "read" | "write" }): Promise<RepoToken> {
    // Scoped to one repository and only the contents permission, so a session can never
    // reach other repos or act on issues/PRs: fabriek's service does all of that itself.
    const { data } = await this.app.octokit.request("POST /app/installations/{installation_id}/access_tokens", {
      installation_id: repo.installationId,
      repositories: [repo.name],
      permissions: { contents: permissions.contents },
    });
    return { token: data.token, expiresAt: data.expires_at };
  }

  async comment(repo: RepoRef, issueNumber: number, body: string) {
    const gh = await this.client(repo);
    await gh.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
      owner: repo.owner,
      repo: repo.name,
      issue_number: issueNumber,
      body,
    });
  }

  async setCommitStatus(repo: RepoRef, sha: string, context: string, state: CommitState, description: string, targetUrl?: string) {
    const gh = await this.client(repo);
    await gh.request("POST /repos/{owner}/{repo}/statuses/{sha}", {
      owner: repo.owner,
      repo: repo.name,
      sha,
      state,
      context,
      description: description.slice(0, 140),
      ...(targetUrl ? { target_url: targetUrl } : {}),
    });
  }

  async postReview(repo: RepoRef, prNumber: number, review: ReviewInput) {
    const gh = await this.client(repo);
    const base = { owner: repo.owner, repo: repo.name, pull_number: prNumber, commit_id: review.commitSha, event: "COMMENT" as const };
    try {
      await gh.request("POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews", {
        ...base,
        body: review.body,
        comments: review.comments.map((c) => ({ path: c.path, line: c.line, side: "RIGHT" as const, body: c.body })),
      });
      return { inlinePosted: true };
    } catch (err) {
      // 422 when a comment's line is outside the diff: keep the findings, drop the anchors.
      if (httpStatus(err) !== 422 || review.comments.length === 0) throw err;
      const findings = review.comments.map((c) => `#### \`${c.path}:${c.line}\`\n\n${c.body}`).join("\n\n");
      await gh.request("POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews", {
        ...base,
        body: `${review.body}\n\n---\n\n${findings}`,
      });
      return { inlinePosted: false };
    }
  }
}
