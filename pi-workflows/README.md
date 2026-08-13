# pi-workflows

Controlled, model-planned multi-agent workflows for Pi.

## Install
Create `~/.pi/agent/extensions/pi-workflows.ts` which exports this package's `src/extension.ts`, then restart Pi. Configure `~/.pi/pi-workflows.json` or `<project>/.pi/pi-workflows.json` (project wins):
```json
{"models":{"small":"provider/model:low","medium":"provider/model:high","big":"provider/model:medium"},"limits":{"maxAgents":8,"maxConcurrency":3,"maxBigAgents":1,"defaultTimeoutMs":900000,"maxExpansionRounds":1,"maxRepairRounds":1},"postWriteChecks":[{"command":"npm","args":["test"],"timeoutMs":600000}],"repair":{"tier":"medium"}}
```

## Usage
Say `Use workflows to audit this repository.` The parent model plans and calls `workflow`; every plan task needs a tier. `How do workflows work?`, `Could workflows help?`, and `Do not use workflows` do not authorize a call.

The extension does not scan user messages for trigger words.

The parent model calls the workflow tool only after interpreting an explicit user request for multi-agent orchestration.

Bare `/workflows` opens the workflow UI: active agents first, then history, or an empty state. Commands: `/workflows agents [run-id]`, `/workflows status [run-id]`, `/workflows stop <run-id>`, `/workflows resume <run-id>`, `/workflows config`, `/workflows models`, `/workflows history`.

Tiers resolve only from configuration; no parent-model, provider, or tier fallback exists. Workers are isolated fresh Pi sessions and cannot access workflow/subagent tools. Read tasks are checked for modifications; one write task runs at a time. Plans, route snapshots, evidence, and task journal are stored under `.pi/workflows/runs`.

Expansion and output-format repair are bounded to one round/attempt. Partial failure means incomplete coverage. Token budgets prevent new starts, though in-flight workers can overshoot. `/workflows resume` reuses completed read-only results and reruns incomplete read tasks. It intentionally refuses runs containing completed writes because safe replay cannot be proven. Post-write checks are only commands explicitly configured with argument arrays; failed checks remain visible if no configured bounded repair can resolve them.
