# fabriek

Sandboxed Claude agents for every team's SDLC: **planning, plan assessment, implementation
and code review**, triggered from GitHub and configured per repository.

Agents run on **Claude Managed Agents**: Anthropic hosts the agent loop and an isolated
container per session. fabriek is the thin orchestrator around it. It receives GitHub
events, applies each team's pipeline within org policy, starts sessions, and posts results
back to GitHub.

> **Status: v0.1 (phase 1 of 4).** The **review** stage runs end to end. Planner, plan
> assessor, approval gate and implementer are designed and validated in the pipeline file,
> but not executed yet. See [Roadmap](#roadmap).

```
GitHub (PRs, comments) ──webhook──▶ fabriek ──SDK──▶ Managed Agents session
        ▲                             │   policy +        (repo mounted read-only token,
        └── PR review / status ◀──────┘   Postgres         hard $ budget, limited egress)
                                      ◀──webhook── session.status_idled / terminated
```

## How a review runs

1. A PR opens (or someone comments `/fabriek review`).
2. fabriek reads `.fabriek/pipeline.yml` **from the default branch** and validates it against
   [`config/org-policy.yaml`](config/org-policy.yaml). A PR can't loosen its own policy.
3. It checks the trigger: the sender needs write access, the PR is not from a fork (unless
   the org allows it), and no review is already running for the PR.
4. It mints a GitHub App token scoped to **this repo, `contents: read` only**. It then
   creates a session with the repo mounted at the PR head commit, the stage's dollar
   budget, and the org's model and effort settings.
5. The agent writes `/mnt/session/outputs/review.json`. It never touches GitHub itself.
6. A Managed Agents webhook (plus a reconciler that catches dropped webhooks) tells fabriek
   the session is done. fabriek posts a PR review with inline comments, filtered by the
   team's severity threshold, and sets the `fabriek/review` commit status.

Tool calls that pause for approval are denied automatically, because nobody watches these
sessions live. A session that reaches its budget is stopped and reported on the PR.

## Repository layout

| Path | What |
|---|---|
| `agents/*.md` | One Managed Agent per role (frontmatter = config, body = system prompt), synced with `ant apply` |
| `environments/default.yaml` | Sandbox: `limited` networking, package registries allowed |
| `config/org-policy.yaml` | Org caps and allowlists: budgets, autonomy, models, effort, hosts, fork policy |
| `examples/pipeline.yml` | Starter `.fabriek/pipeline.yml` for teams |
| `src/pipeline/` | Pipeline schema, policy resolution, engine (state machine) |
| `src/sessions/` | Managed Agents runner, agent registry, review prompt and output handling |
| `src/github/`, `src/codehost/` | GitHub App code host behind a `CodeHost` interface (GitLab can be added later) |
| `src/store/` | Postgres store and migrations (in-memory store for tests) |

## Setup

### 1. Managed Agents resources
```sh
ant auth login            # or export ANTHROPIC_API_KEY
ant apply --dry-run -v agents environments
ant apply agents environments      # writes claude-lock.json: commit it
```
After that, CI (`.github/workflows/agents-apply.yml`) runs a dry-run plan on PRs and applies
on merge to `main`. Changing a role's prompt bumps the agent version, and running sessions
keep the version they started with. fabriek reads agent and environment ids from
`claude-lock.json`, or from the `FABRIEK_AGENT_*` and `FABRIEK_ENVIRONMENT_ID` variables.

### 2. GitHub App
Create an org-owned GitHub App with:
- **Repository permissions:** Contents: Read (Read and write once the implementer ships),
  Pull requests: Read and write, Issues: Read and write, Commit statuses: Read and write,
  Metadata: Read.
- **Events:** `Pull request`, `Issue comment`.
- **Webhook URL:** `https://<fabriek-host>/webhooks/github`, plus a webhook secret.

Install it on the repos (or the whole org) that will use fabriek.

### 3. Managed Agents webhook
In the Claude Console, go to **Manage → Webhooks** and add
`https://<fabriek-host>/webhooks/anthropic`. Subscribe it to `session.status_idled` and
`session.status_terminated`, and store the `whsec_…` secret.

### 4. Run the service
Environment variables (see `src/config.ts`):

| Variable | |
|---|---|
| `DATABASE_URL` | Postgres connection string |
| `ANTHROPIC_API_KEY` | API key for the workspace that holds the agents (or Workload Identity Federation) |
| `ANTHROPIC_WEBHOOK_SIGNING_KEY` | `whsec_…` from step 3 |
| `ANTHROPIC_WORKSPACE` | Console workspace id used in session links (`default` for the Default workspace) |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_FILE` (or `GITHUB_APP_PRIVATE_KEY`), `GITHUB_WEBHOOK_SECRET` | From step 2 |

```sh
npm ci && npm run build
npm run migrate
npm start                 # or build the Dockerfile
```

### 5. Onboard a team
Teams copy [`examples/pipeline.yml`](examples/pipeline.yml) to `.fabriek/pipeline.yml` on
their default branch. Branch protection, so that only humans merge, is a prerequisite. See
[docs/pipeline-reference.md](docs/pipeline-reference.md).

## Development
```sh
npm test                                   # unit and HTTP tests (no network)
TEST_DATABASE_URL=postgres://… npm test    # also runs the Postgres store tests
npm run typecheck
```

## Things to know about Managed Agents
It is in **beta**. Sessions bill **runtime** ($0.08 per hour) on top of tokens. Session
history is **retained until deleted**, which is useful as an audit trail in the Console
session viewer. It is **not eligible for Zero Data Retention**. Every session carries a hard
dollar budget taken from the team pipeline, capped by org policy.

## Roadmap
1. **Review stage, end to end** ✅ (this release)
2. Planner, plan assessor with a revise loop, and the human `/fabriek approve` gate
3. Implementer with `patch` / `branch` / `draft_pr` autonomy and an outcome rubric
4. Hardening: per-team egress (`network.extra_hosts` is validated today but **not yet
   applied**), token rotation for long sessions, a cost and status dashboard, then a pilot
   team
