# `.fabriek/pipeline.yml` reference

fabriek reads this file from the repository's **default branch** only. Every value is
checked against the org policy, and a value beyond a cap is **rejected**, never silently
changed. When a team member runs a command, the validation errors are posted back on the PR.

```yaml
version: 1                      # required

triggers:
  review:
    on: [pull_request.opened]   # any of: pull_request.opened, .ready_for_review, .synchronize, .reopened
  plan:
    label: "fabriek:plan"       # phase 2

stages:
  review:
    budget_usd: 5               # default and cap come from org policy
    min_severity_to_comment: medium   # low | medium | high | critical
    test_command: "make test"   # optional; the reviewer may run it to confirm findings
    instructions: "..."         # up to 4000 chars, added to the kickoff message
  plan:      { budget_usd: 5, instructions: "..." }                     # phase 2
  assess:    { budget_usd: 3, max_revisions: 2, gate: auto }            # phase 2
  approve:   { gate: human, approvers: ["@org/team"] }                  # phase 2
  implement: { budget_usd: 25, autonomy: draft_pr, test_command: "..." } # phase 3

model_overrides:                # per role: planner | plan_assessor | implementer | reviewer
  reviewer: { model: claude-opus-5-5, effort: high }   # must be in the org allowlists

network:
  extra_hosts: []               # must be in the org allowlist; applied in phase 4
```

## Behavior

- **Automatic reviews** run only for the events listed in `triggers.review.on`, skip draft
  PRs, and require the event's sender to have at least the org's `min_trigger_permission`
  (default: write). Bots never trigger runs.
- **`/fabriek review`** on a PR runs the review stage whenever the stage is enabled,
  regardless of `triggers`.
- **One active run per PR and stage.** Use `/fabriek cancel` to stop one.
- **Fork PRs** are skipped unless the org policy sets `security.allow_fork_prs: true`.
  Mounted repos load `.claude/skills/` as agent instructions, so treat forks as untrusted.
- **Results:** one PR review per run (event `COMMENT`, never an approval) with inline
  findings at or above `min_severity_to_comment`, plus a `fabriek/review` commit status
  that links to the session transcript. If GitHub rejects inline anchors, the findings go
  into the review body instead.

## Commands

| Command | Who | Effect |
|---|---|---|
| `/fabriek review` | write+ | Run the review stage on this PR |
| `/fabriek status` | write+ | Table of recent runs, costs and transcript links |
| `/fabriek cancel` | write+ | Stop running agents on this item |
| `/fabriek help` | write+ | List commands |

A command must start a line of the comment. Quoted or inline mentions are ignored.
