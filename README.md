# Pi Conditional Orchestration Stack

A security-conscious, conditional orchestration setup for [Pi](https://github.com/badlogic/pi-mono). Ordinary tasks stay lightweight; planning, model routing, subagents, audits, and staged execution activate only when the task warrants them.

> [!IMPORTANT]
> This repository contains reusable configuration and source code—not a complete copy of `~/.pi`. Runtime sessions, credentials, local state, logs, and dependencies are intentionally excluded.

## Features

- **Shared risk classifier** — routing, staging, and auditing use one risk decision surface.
- **Prompt Router** — selects a starting model for normal tasks without overriding explicit staged or subagent model choices.
- **Explicit-model Subagents** — isolated child Pi processes verify that requested, session, and provider-payload models match.
- **Goal Mode** — durable objectives with pause, resume, criteria, non-goals, and evidence.
- **Staged Fusion** — conditionally adds planning, implementation, tests, security review, and final review.
- **Auto Dispatch** — runs change-aware verification and relevant auditors after code changes.
- **Guardrails** — blocks known destructive commands and requires confirmation for risky operations.
- **Threads** — persistent independent agent sessions.
- **Workflows** — controlled multi-agent fan-out with budgets, concurrency limits, persistence, and reviewable run state.

Guardrails reduce accidents but are **not** an OS-level sandbox. Use a container or VM for untrusted code.

## Requirements

- Node.js `>=22.19.0`
- npm
- Pi `0.84.1` (matching the pinned extension SDK)
- A configured Pi model provider
- Git for change-aware auditing

## Quick start

Back up your existing Pi configuration first:

```bash
cp -R ~/.pi ~/.pi.backup
```

Clone the repository to a temporary directory and install dependencies:

```bash
git clone https://github.com/ekasc/pi-config.git /tmp/pi-stack
cd /tmp/pi-stack
npm ci
npm run verify
```

Copy the reusable files into `~/.pi`:

```bash
mkdir -p ~/.pi
cp -R extensions features docs scripts proxy pi-workflows ~/.pi/
cp package.json package-lock.json tsconfig.json pi-workflows.json ~/.pi/
# Optional: use the minimal sample as a starting point. Back up your real settings first.
cp settings.example.json ~/.pi/agent/settings.json
cd ~/.pi
npm ci
npm run verify
```

Review these files before starting Pi:

- `settings.example.json` — minimal **global** settings sample; paths are relative to `~/.pi/agent`, so do not copy it unchanged as project-local settings
- `features/*.json` — feature defaults and model aliases
- `pi-workflows.json` — workflow tier-to-model mappings and limits
- `proxy/models.json` — optional local Fusion proxy configuration

Replace example/provider-specific model IDs with models available in your Pi installation.

### Project-local install

Copy the following into `<project>/.pi/` instead of `~/.pi/`. For project-local settings, create `.pi/settings.json` and change the sample extension paths from `../extensions/...` to `extensions/...` and `../pi-workflows/index.ts` to `pi-workflows/index.ts`:

```text
extensions/
features/
pi-workflows/
pi-workflows.json
settings.example.json
package.json
package-lock.json
tsconfig.json
```

Then run `npm ci && npm run verify` from `<project>/.pi`.

## Commands

```text
/subagent status
/subagent models [filter]
/subagent default <provider/model|clear>
/subagent verify <provider/model>
/subagent run <provider/model> <task>

/goal <objective>
/goal
/goal edit <objective>
/goal pause|resume|clear
/goal step <step>
/goal criteria add <criterion>
/goal non-goal add <constraint>
/goal evidence add <note>

/staged <task>
/staged plan <task>
/staged status|run|resume|cancel

/dispatch on|off|status|reset|run
/router on|off|status|reset
/router debug on|off
/guardrails on|off|status|test
/sandbox status

/workflows
/workflows agents [run-id]
/workflows status [run-id]
/workflows stop|resume <run-id>
/workflows config|models|history
```

## How to use it

### Ordinary work

Use Pi normally. The router selects the starting model; low-risk work avoids unnecessary planning and review.

### Exact-model subagent

```text
/subagent run <provider/model-id> Inspect the authentication path and return file:line evidence only
```

The main session keeps its selected model. The child is isolated and fails closed if its requested model does not match the provider payload.

### Long-running objective

```text
/goal Implement account recovery with email verification
```

Goal Mode continues until completion, a blocker, pause, or its configured turn limit. Completion requires an exact final `GOAL_DONE` line.

### Complex or high-risk work

```text
/staged Migrate OAuth sessions from local storage to secure cookies
```

The shared classifier chooses the stage set. Low-risk tasks skip ceremony; high-risk tasks receive planning and final review, with test and security auditors when relevant.

### Multi-agent workflow

```text
Use workflows to audit this repository.
```

Workflows run only after an explicit request for multi-agent orchestration. See [`pi-workflows/README.md`](pi-workflows/README.md) for configuration and safety behavior.

## Configuration precedence

Feature configuration merges in this order, with later entries winning:

1. Built-in defaults
2. `~/.pi/agent/features/<feature>.json`
3. `~/.pi/features/<feature>.json`
4. `<project>/.pi/features/<feature>.json`

Commands such as `/router off` write project-local overrides.

## Development

```bash
npm ci
npm run typecheck
npm run smoke
npm run verify
npm run verify:all

cd pi-workflows
npm ci
npm run typecheck
npm test
npm run build
```

GitHub Actions runs both verification suites on pushes and pull requests.

## Publishing safely

Before the first push:

```bash
git init
git add .
git status --short
git diff --cached --check
npm run verify
```

Inspect the staged file list carefully. Do not force-add ignored files. In particular, never publish:

- `agent/auth.json`, provider credentials, tokens, or trust files
- `sessions/`, `state/`, `.pi/`, workflow run records, or transcripts
- crash logs, caches, local absolute-path wrappers, or `node_modules/`

If any secret was previously committed, removing the file in a later commit is insufficient: rotate the credential and purge it from Git history.

## Documentation

- [Feature reference](docs/features.md)
- [Workflow engine](pi-workflows/README.md)
- [Workflow architecture](pi-workflows/docs/architecture.md)
- [Pi integration](pi-workflows/docs/pi-integration.md)

## License

No license has been selected yet. Add a `LICENSE` file before inviting external reuse or contributions.
