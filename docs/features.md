# Feature Reference

## Shared risk classification

`extensions/shared/risk.ts` classifies each task using the current prompt and changed paths. It returns:

- risk score and `low` / `medium` / `high` level
- categories such as `security`, `architecture`, `frontend`, `tests`, and `docs`
- recommended model alias
- whether planning and final review are justified
- which auditors are relevant

This is intentionally heuristic and conservative. It is one shared decision surface, so routing, staging, and auditing cannot silently disagree.

## Prompt Router

Prompt Router selects the model only at the start of a normal user task.

It does not route:

- extension-generated Goal Mode continuations
- Staged Fusion stages
- Auto Dispatch fixer turns

Task-local file and tool signals reset on each interactive/RPC prompt. Only a failed prior task can carry a bounded escalation signal into the next task; a successful task clears it.

## Subagents

The `subagent` tool and `/subagent` command launch a separate Pi process without changing the primary session model. The caller selects an exact configured `provider/model` for every child, or can set an optional subagent-only default.

Profiles:

| Profile | Enabled tools |
|---|---|
| `read-only` | `read`, `grep`, `find`, `ls` |
| `verify` | read-only tools plus `bash` |
| `write` | verification tools plus `edit`, `write` |

Children load only the Subagents and Guardrails extensions. This prevents Prompt Router, Staged Fusion, or another main-session workflow from overriding the selected child model. Child state is ephemeral (`--no-session`), recursion is disabled, concurrency is bounded, and cancellation/timeout terminate only the child process.

Every child provider call writes safe routing metadata to:

```text
.pi/state/subagents/runs/<run-id>/provider-models.jsonl
```

The extension checks:

```text
requested provider/model = child session provider/model = outbound payload model
```

A mismatch fails closed inside the isolated child. Run `/subagent verify <provider/model>` to perform a live payload-level check with your configured provider.

## Goal Mode

Goal Mode provides Codex-style `/goal <objective>`, bare `/goal` status, `/goal edit`, `/goal pause`, `/goal resume`, and `/goal clear`. Objectives are limited to 4,000 characters; longer instructions should live in a referenced file.

Goal Mode stores state at:

```text
.pi/state/goal-mode/current.json
```

The objective and acceptance criteria are appended to the system prompt for the current turn only. They are not inserted as persistent custom messages on every turn.

Completion requires the final non-empty assistant line to exactly equal:

```text
GOAL_DONE
```

Markers in user messages or earlier assistant messages do not count.

Goal Mode does not compete with another active workflow. Staged Fusion and Auto Dispatch hand control back to Goal Mode when they finish.

## Staged Fusion

State is stored at:

```text
.pi/state/staged-fusion/current.json
```

Default stage policy:

| Risk | Stages |
|---|---|
| Low | `repo_scan -> implement -> verify` |
| Medium | `repo_scan -> plan -> implement -> verify` |
| High | `repo_scan -> plan -> implement -> verify -> final_review` |

`/staged plan <task>` pauses at the implementation boundary. `/staged run` resumes from `implement`.

Each stage writes evidence to:

```text
.pi/state/staged-fusion/<task-slug>/<stage>.md
```

Stage prompts include prior evidence paths rather than repeating all prior output.

## Auto Dispatch

Auto Dispatch requires an existing Git repository. It captures:

- unstaged tracked changes
- staged changes
- untracked text files

It does not initialize Git.

Auditor selection:

- documentation-only: no specialist auditor
- routine code: correctness
- frontend: correctness, frontend, tests
- security/architecture: correctness, security when applicable, tests

Auditors run concurrently up to `maxParallelAuditors`. They launch Pi with:

- `--no-session`
- `--no-extensions`
- a read-only tool allowlist
- the configured model and thinking level
- prompt content sent through stdin

Verification commands that map to missing npm scripts are skipped instead of generating fake failures.

State is task-scoped at:

```text
.pi/state/auto-dispatch/state.json
.pi/state/auto-dispatch/<task-key>/round-N/
```

Use `/dispatch reset` to clear it manually.

## Guardrails

Guardrails block:

- protected writes such as `.env`, `.git`, generated output, lockfiles, and migrations
- writes outside the workspace
- recursive/bulk deletion and secure erase commands
- destructive Git operations, including hard reset, forced clean, forced push, and worktree discard
- disk formatting, raw-device overwrite, shutdown/reboot, broad process termination, and fork bombs
- download-and-execute shell pipelines
- destructive SQL, Terraform/Pulumi destroy, namespace deletion, Docker volume/system pruning, and package publication

The same policy applies to model `bash` tool calls and user `!`/`!!` commands. Package installation, ordinary network commands, non-recursive deletion, pushes, PR creation, migrations, and other risky operations require confirmation when UI is available.

Decision logs are written to:

```text
.pi/state/guardrails/decisions.jsonl
```
