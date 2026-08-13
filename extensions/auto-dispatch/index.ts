import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { featureConfigPath, loadFeatureConfig, readJson, statePath, writeJson } from "../shared/config.ts";
import { diffBundle, execFileResult } from "../shared/git.ts";
import { runSandboxedCommand } from "../shared/sandbox.ts";
import { assessRisk } from "../shared/risk.ts";
import { hashText } from "../shared/text.ts";
import type {
  AuditSummary,
  AuditorDef,
  AutoDispatchConfig,
  DiffBundle,
  DispatchFixPolicy,
  DispatchRoundState,
  DispatchState,
  GuardrailsConfig,
  RiskAssessment,
} from "../shared/types.ts";
import { defaultGuardrailsConfig } from "../guardrails/index.ts";

const FEATURE_NAME = "auto-dispatch";
const GUARDRAILS_EXTENSION = fileURLToPath(new URL("../guardrails/index.ts", import.meta.url));
const BLOCKING_PATTERNS = [/\bFAIL\b/i, /\bBLOCKER\b/i, /\bBLOCKING\b/i, /\bCRITICAL\b/i, /\bHIGH\b/i, /\bSECURITY\b/i];

export function defaultAutoDispatchConfig(): AutoDispatchConfig {
  return {
    enabled: false,
    trigger: { onAgentEnd: true, onlyWhenFilesChanged: true, ignoreExtensionInjectedMessages: true },
    limits: { maxRounds: 3, maxFixLoops: 2, maxParallelAuditors: 4, stopWhenSameFindingRepeats: true },
    verification: { commands: ["npm run typecheck", "npm run lint", "npm test"], continueOnFailure: true },
    selection: { conditional: true, skipDocsOnly: true, alwaysRunCorrectnessForCode: true },
    fixPolicy: { fixBlocking: true, fixImportant: true, fixSuggestions: false },
    auditors: [
      {
        name: "correctness",
        model: { provider: "opencode-go", model: "deepseek-v4-flash", thinking: "high" },
        escalationModel: { provider: "openai-codex", model: "gpt-5.5", thinking: "medium" },
        escalationCategories: ["security", "architecture", "recovery"],
        escalateAt: "high",
        tools: ["read", "grep", "find", "ls", "bash"],
        blocking: true,
        canEdit: false,
        alwaysForCode: true,
        prompt: "Audit the change for correctness, edge cases, regressions, incomplete implementation, and scope drift.",
      },
      {
        name: "security",
        model: { provider: "openai-codex", model: "gpt-5.5", thinking: "medium" },
        tools: ["read", "grep", "find", "ls", "bash"],
        blocking: true,
        canEdit: false,
        categories: ["security"],
        prompt: "Audit auth, sessions, secrets, injection, XSS, CSRF, RBAC, data exposure, unsafe storage, and dependency risk.",
      },
      {
        name: "tests",
        model: { provider: "opencode-go", model: "deepseek-v4-flash", thinking: "high" },
        tools: ["read", "grep", "find", "ls", "bash"],
        blocking: false,
        canEdit: false,
        categories: ["tests", "architecture", "security"],
        prompt: "Audit for missing or weak behavioral tests, especially failure paths, integration boundaries, and regressions. Ignore trivial snapshot requests.",
      },
      {
        name: "frontend",
        model: { provider: "opencode-go", model: "minimax-m3", thinking: "high" },
        tools: ["read", "grep", "find", "ls", "bash"],
        blocking: false,
        canEdit: false,
        categories: ["frontend"],
        prompt: "Audit UI state handling, loading and error states, accessibility, responsive behavior, component structure, and unnecessary complexity.",
      },
    ],
    fixer: { enabled: true, instruction: "Fix only blocking and important findings. Do not expand scope or rewrite unrelated code." },
    pr: {
      enabled: false,
      requiresConfirmation: true,
      branchPrefix: "agent/",
      bodyFile: ".pi/state/auto-dispatch/pr-body.md",
      commands: {
        branch: "git checkout -b ${branch}",
        stage: "git add .",
        commit: "git commit -m \"${commitMessage}\"",
        push: "git push -u origin ${branch}",
        create: "gh pr create --title \"${title}\" --body-file ${bodyFile}",
      },
    },
  };
}

function defaultDispatchState(taskKey = ""): DispatchState {
  return {
    running: false,
    taskKey,
    round: 0,
    fixLoops: 0,
    lastFindingsHash: "",
    lastDiffHash: "",
    passed: false,
    rounds: [],
  };
}

export function parseAuditOutput(output: string): AuditSummary {
  const marker = "AUDIT_JSON:";
  const index = output.lastIndexOf(marker);
  if (index === -1) {
    const blocking = BLOCKING_PATTERNS.some((pattern) => pattern.test(output));
    return {
      verdict: blocking ? "FAIL" : "PASS",
      blocking_findings: blocking ? ["regex fallback matched blocking language"] : [],
      important_findings: [],
      suggestions: [],
      footer_missing: true,
    };
  }

  const tail = output.slice(index + marker.length);
  const start = tail.indexOf("{");
  const end = tail.lastIndexOf("}");
  const raw = start >= 0 && end >= start ? tail.slice(start, end + 1) : tail.trim();
  try {
    const parsed = JSON.parse(raw) as Partial<AuditSummary>;
    return {
      verdict: parsed.verdict === "FAIL" ? "FAIL" : "PASS",
      blocking_findings: Array.isArray(parsed.blocking_findings) ? parsed.blocking_findings : [],
      important_findings: Array.isArray(parsed.important_findings) ? parsed.important_findings : [],
      suggestions: Array.isArray(parsed.suggestions) ? parsed.suggestions : [],
    };
  } catch (error) {
    const blocking = BLOCKING_PATTERNS.some((pattern) => pattern.test(output));
    return {
      verdict: blocking ? "FAIL" : "PASS",
      blocking_findings: blocking ? ["regex fallback matched blocking language"] : [],
      important_findings: [],
      suggestions: [],
      footer_missing: true,
      parse_error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function shouldTriggerFix(summaries: AuditSummary[], policy: DispatchFixPolicy): boolean {
  return summaries.some((summary) =>
    (policy.fixBlocking && summary.blocking_findings.length > 0)
    || (policy.fixImportant && summary.important_findings.length > 0)
    || (policy.fixSuggestions && summary.suggestions.length > 0));
}

export function shouldSkipForStagedStage(stagedState: { active?: boolean; [key: string]: unknown } | null): boolean {
  return Boolean(stagedState?.active);
}

export function selectAuditors(config: AutoDispatchConfig, risk: RiskAssessment): AuditorDef[] {
  if (!config.selection.conditional) return config.auditors.slice(0, config.limits.maxParallelAuditors);
  if (config.selection.skipDocsOnly && risk.docsOnly) return [];

  const requested = new Set(risk.auditors);
  if (config.selection.alwaysRunCorrectnessForCode && risk.codeChanged) requested.add("correctness");
  return config.auditors
    .filter((auditor) => requested.has(auditor.name)
      || Boolean(auditor.alwaysForCode && risk.codeChanged)
      || Boolean(auditor.categories?.some((category) => risk.categories.includes(category))))
    .slice(0, config.limits.maxParallelAuditors);
}


export function resolveAuditorForRisk(auditor: AuditorDef, risk: RiskAssessment): AuditorDef {
  const rank = { low: 0, medium: 1, high: 2 } as const;
  const levelEscalates = auditor.escalateAt ? rank[risk.level] >= rank[auditor.escalateAt] : false;
  const categoryEscalates = auditor.escalationCategories?.some((category) => risk.categories.includes(category)) ?? false;
  return auditor.escalationModel && (levelEscalates || categoryEscalates)
    ? { ...auditor, model: auditor.escalationModel }
    : auditor;
}

export function buildAuditorPrompt(
  auditorPrompt: string,
  bundle: DiffBundle,
  verificationOutput: string,
  risk: RiskAssessment,
  goalContext: string | null,
  stagedContext: string | null,
): string {
  return [
    "You are an independent read-only audit thread.",
    auditorPrompt,
    "Inspect the actual repository using read-only tools. Use `git diff HEAD --` for tracked changes. If HEAD does not exist, inspect staged/unstaged changes separately. Read untracked files listed below.",
    "Return only concrete, actionable findings. Do not edit files.",
    "End with exactly:",
    "AUDIT_JSON:",
    '{"verdict":"PASS","blocking_findings":[],"important_findings":[],"suggestions":[]}',
    "",
    `Risk: ${risk.level} (${risk.score})`,
    `Risk categories: ${risk.categories.join(", ") || "none"}`,
    `Risk reasons: ${risk.reasons.join("; ")}`,
    goalContext ? `Goal: ${goalContext}` : "Goal: none",
    stagedContext ? `Staged workflow: ${stagedContext}` : "Staged workflow: none",
    "",
    "Git status:",
    bundle.status || "(clean)",
    "Changed files:",
    bundle.names.join("\n") || "(none)",
    "Diff stat:",
    bundle.stat || "(none)",
    "Verification output:",
    verificationOutput.slice(0, 12000) || "(none)",
  ].join("\n");
}

async function runAuditorSession(auditor: AuditorDef, prompt: string, cwd: string): Promise<string> {
  const executable = process.platform === "win32" ? "pi.cmd" : "pi";
  const result = await execFileResult(executable, [
    "-p",
    "--no-session",
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--extension",
    GUARDRAILS_EXTENSION,
    "--model",
    `${auditor.model.provider}/${auditor.model.model}`,
    "--thinking",
    auditor.model.thinking,
    "--tools",
    auditor.tools.join(","),
  ], { cwd, timeout: 180000, input: prompt, maxBuffer: 8 * 1024 * 1024 });

  const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
  if (result.code !== 0) throw new Error(output || `auditor exited with code ${result.code}`);
  return output;
}

async function conciseActiveContext(cwd: string): Promise<{
  goal: string | null;
  goalObjective: string | null;
  staged: string | null;
  stagedTask: string | null;
  stagedSkips: boolean;
  workflowKey: string | null;
}> {
  const goal = await readJson<{ active?: boolean; paused?: boolean; slug?: string; objective?: string; status?: string; currentStep?: string } | null>(statePath(cwd, "goal-mode", "current.json"), null);
  const staged = await readJson<{ active?: boolean; slug?: string; task?: string; status?: string; currentStageIndex?: number; stages?: Array<{ name: string }> } | null>(statePath(cwd, "staged-fusion", "current.json"), null);
  const stage = staged?.stages?.[staged.currentStageIndex ?? 0]?.name;
  return {
    goal: goal?.active ? `${goal.objective}; status=${goal.status}; step=${goal.currentStep}` : null,
    goalObjective: goal?.active ? goal.objective ?? null : null,
    staged: staged?.active ? `${staged.task}; status=${staged.status}; stage=${stage}` : null,
    stagedTask: staged?.task ?? null,
    stagedSkips: shouldSkipForStagedStage(staged),
    workflowKey: staged?.active && staged.slug ? `staged:${staged.slug}` : goal?.active && goal.slug ? `goal:${goal.slug}` : null,
  };
}

export function verificationCommandFailed(result: { allowed: boolean; exitCode: number }): boolean {
  return !result.allowed || result.exitCode !== 0;
}

async function commandAvailable(cwd: string, command: string): Promise<boolean> {
  const match = command.match(/^npm\s+(?:run\s+)?([^\s]+)$/);
  if (!match) return true;
  const script = match[1];
  if (["install", "ci"].includes(script)) return true;
  try {
    const pkg = JSON.parse(await readFile(`${cwd}/package.json`, "utf-8")) as { scripts?: Record<string, string> };
    return Boolean(pkg.scripts?.[script]);
  } catch {
    return false;
  }
}

export default function (pi: ExtensionAPI) {
  let config: AutoDispatchConfig | null = null;
  let dispatchState: DispatchState = defaultDispatchState();
  let inputSource: "interactive" | "rpc" | "extension" = "interactive";
  let inputText = "";
  let currentTaskKey = "";
  let currentTaskPrompt = "";

  async function loadConfig(ctx: ExtensionContext): Promise<AutoDispatchConfig> {
    return loadFeatureConfig(ctx.cwd, FEATURE_NAME, defaultAutoDispatchConfig(), ctx.isProjectTrusted());
  }

  async function loadState(cwd: string): Promise<DispatchState> {
    return readJson(statePath(cwd, FEATURE_NAME, "state.json"), defaultDispatchState());
  }

  async function loadGuardrailsConfig(ctx: ExtensionContext): Promise<GuardrailsConfig> {
    return loadFeatureConfig(ctx.cwd, "guardrails", defaultGuardrailsConfig(), ctx.isProjectTrusted());
  }

  async function saveState(cwd: string, state: DispatchState): Promise<void> {
    dispatchState = state;
    await writeJson(statePath(cwd, FEATURE_NAME, "state.json"), state);
  }

  async function handOffToGoal(ctx: ExtensionContext): Promise<void> {
    const goal = await readJson<{ active?: boolean; paused?: boolean } | null>(statePath(ctx.cwd, "goal-mode", "current.json"), null);
    if (goal?.active && !goal.paused) {
      pi.sendUserMessage("[Goal Mode Continue]\nVerification and conditional audits finished. Continue only with remaining goal work.", { deliverAs: "followUp" });
    }
  }

  async function runDispatch(ctx: ExtensionContext, force = false, taskKeyOverride = ""): Promise<void> {
    config = await loadConfig(ctx);
    dispatchState = await loadState(ctx.cwd);
    if ((!config.enabled && !force) || dispatchState.running) return;

    const activeContext = await conciseActiveContext(ctx.cwd);
    if (activeContext.stagedSkips) {
      if (ctx.hasUI) ctx.ui.notify("[dispatch] deferred until staged workflow completes", "info");
      return;
    }

    const bundle = await diffBundle(ctx.cwd);
    if (bundle.status === "not a git repository") {
      if (ctx.hasUI) ctx.ui.notify("[dispatch] requires an existing Git repository to compute a reliable change set", "warning");
      return;
    }
    if (bundle.names.length === 0) {
      await saveState(ctx.cwd, { ...dispatchState, running: false, passed: true });
      if (ctx.hasUI) ctx.ui.notify("[dispatch] no changes to audit", "info");
      await handOffToGoal(ctx);
      return;
    }

    const taskKey = taskKeyOverride || activeContext.workflowKey || currentTaskKey || `diff:${hashText(bundle.names.join("\n"))}`;
    if (dispatchState.taskKey !== taskKey) dispatchState = defaultDispatchState(taskKey);
    if (dispatchState.round >= config.limits.maxRounds) {
      if (ctx.hasUI) ctx.ui.notify("[dispatch] max rounds reached for this task", "warning");
      return;
    }

    const diffHash = hashText(bundle.diff + bundle.names.join("\n"));
    const stagedHandoff = taskKeyOverride.startsWith("staged:");
    const riskPrompt = stagedHandoff
      ? activeContext.stagedTask ?? currentTaskPrompt
      : activeContext.goalObjective ?? currentTaskPrompt ?? inputText;
    const previousRisk = dispatchState.rounds.at(-1)?.risk;
    const freshRisk = assessRisk(riskPrompt || inputText, bundle.names, 0);
    const risk = previousRisk && previousRisk.score > freshRisk.score ? previousRisk : freshRisk;
    const selected = selectAuditors(config, risk);
    const round = dispatchState.round + 1;
    const roundDir = statePath(ctx.cwd, FEATURE_NAME, taskKey.replace(/[^a-z0-9_-]+/gi, "-"), `round-${round}`);
    await saveState(ctx.cwd, { ...dispatchState, running: true, round });

    let verificationOutput = "";
    let verificationFailed = false;
    const guardrailsConfig = await loadGuardrailsConfig(ctx);
    for (const command of config.verification.commands) {
      if (!(await commandAvailable(ctx.cwd, command))) {
        verificationOutput += `\n=== ${command} ===\nSKIPPED: command is not defined for this project\n`;
        continue;
      }
      const result = await runSandboxedCommand(command, ctx, guardrailsConfig, { timeout: 90000 });
      verificationOutput += `\n=== ${command} ===\n${result.output}\n`;
      if (verificationCommandFailed(result)) {
        verificationFailed = true;
        if (!config.verification.continueOnFailure) break;
      }
    }
    await writeJson(`${roundDir}/verification.json`, { output: verificationOutput, timestamp: new Date().toISOString() });
    await writeJson(`${roundDir}/diff-bundle.json`, bundle);
    await writeJson(`${roundDir}/risk.json`, risk);

    if (selected.length === 0) {
      const findingsHash = verificationFailed ? hashText(verificationOutput) : "";
      const roundState: DispatchRoundState = {
        round,
        verificationOutput,
        auditResults: {},
        auditSummaries: {},
        blocking: verificationFailed,
        findingsHash,
        diffHash,
        selectedAuditors: [],
        risk,
        timestamp: new Date().toISOString(),
      };
      const nextState: DispatchState = {
        ...dispatchState,
        running: false,
        passed: !verificationFailed,
        lastFindingsHash: findingsHash,
        lastDiffHash: diffHash,
        rounds: [...dispatchState.rounds, roundState],
      };
      if (verificationFailed && config.fixer.enabled && nextState.fixLoops < config.limits.maxFixLoops) {
        nextState.fixLoops += 1;
        await saveState(ctx.cwd, nextState);
        pi.sendUserMessage([
          "[Auto Dispatch Fix]",
          "Verification failed. Fix only failures caused by the current task.",
          verificationOutput.slice(0, 12000),
          config.fixer.instruction,
        ].join("\n\n"), { deliverAs: "followUp" });
        return;
      }
      await saveState(ctx.cwd, nextState);
      if (ctx.hasUI) ctx.ui.notify(
        verificationFailed ? "[dispatch] verification failed" : "[dispatch] verification complete; no specialist audit matched",
        verificationFailed ? "warning" : "info",
      );
      if (!verificationFailed) await handOffToGoal(ctx);
      return;
    }

    const results = await Promise.all(selected.map(async (auditor) => {
      const effectiveAuditor = resolveAuditorForRisk(auditor, risk);
      const prompt = buildAuditorPrompt(effectiveAuditor.prompt, bundle, verificationOutput, risk, activeContext.goal, activeContext.staged);
      try {
        const output = await runAuditorSession(effectiveAuditor, prompt, ctx.cwd);
        return { auditor: effectiveAuditor, output, summary: parseAuditOutput(output) };
      } catch (error) {
        const output = `AUDITOR_ERROR: ${error instanceof Error ? error.message : String(error)}\nAUDIT_JSON:\n{"verdict":"FAIL","blocking_findings":["auditor failed"],"important_findings":[],"suggestions":[]}`;
        return { auditor: effectiveAuditor, output, summary: parseAuditOutput(output) };
      }
    }));

    const outputs: Record<string, string> = {};
    const summaries: Record<string, AuditSummary> = {};
    for (const result of results) {
      outputs[result.auditor.name] = result.output;
      summaries[result.auditor.name] = result.summary;
      await writeJson(`${roundDir}/audit-${result.auditor.name}.json`, {
        name: result.auditor.name,
        output: result.output,
        summary: result.summary,
        timestamp: new Date().toISOString(),
      });
    }

    const combined = Object.entries(outputs).map(([name, output]) => `## ${name}\n\n${output}`).join("\n\n---\n\n");
    const findingsHash = hashText(JSON.stringify(summaries));
    const triggerFix = verificationFailed || shouldTriggerFix(Object.values(summaries), config.fixPolicy);
    const roundState: DispatchRoundState = {
      round,
      verificationOutput,
      auditResults: outputs,
      auditSummaries: summaries,
      blocking: triggerFix,
      findingsHash,
      diffHash,
      selectedAuditors: selected.map((auditor) => auditor.name),
      risk,
      timestamp: new Date().toISOString(),
    };
    await writeJson(`${roundDir}/aggregate.json`, { combined, summaries, findingsHash, triggerFix, risk, timestamp: new Date().toISOString() });

    if (config.limits.stopWhenSameFindingRepeats && dispatchState.lastFindingsHash === findingsHash && triggerFix) {
      await saveState(ctx.cwd, {
        ...dispatchState,
        running: false,
        lastFindingsHash: findingsHash,
        lastDiffHash: diffHash,
        rounds: [...dispatchState.rounds, roundState],
        passed: false,
      });
      if (ctx.hasUI) ctx.ui.notify("[dispatch] repeated findings; stopping instead of looping", "warning");
      return;
    }

    const nextState: DispatchState = {
      ...dispatchState,
      running: false,
      lastFindingsHash: findingsHash,
      lastDiffHash: diffHash,
      rounds: [...dispatchState.rounds, roundState],
      passed: !triggerFix,
    };

    if (triggerFix && config.fixer.enabled && nextState.fixLoops < config.limits.maxFixLoops) {
      nextState.fixLoops += 1;
      await saveState(ctx.cwd, nextState);
      pi.sendUserMessage([
        "[Auto Dispatch Fix]",
        "Fix only the blocking and important findings below.",
        combined.slice(0, 12000),
        config.fixer.instruction,
      ].join("\n\n"), { deliverAs: "followUp" });
      return;
    }

    await saveState(ctx.cwd, nextState);
    if (ctx.hasUI) ctx.ui.notify(triggerFix ? "[dispatch] findings require attention" : "[dispatch] passed", triggerFix ? "warning" : "info");
    if (!triggerFix) await handOffToGoal(ctx);
  }

  pi.on("input", (event) => {
    inputSource = event.source;
    inputText = event.text;
    if (event.source !== "extension" && !event.text.trim().startsWith("/dispatch")) {
      currentTaskKey = `prompt:${hashText(event.text)}:${Date.now()}`;
      currentTaskPrompt = event.text;
    }
  });

  pi.on("agent_end", async (_event, ctx) => {
    config = await loadConfig(ctx);
    if (!config.enabled || !config.trigger.onAgentEnd || dispatchState.running) return;
    const isFixerTurn = inputSource === "extension" && inputText.startsWith("[Auto Dispatch Fix]");
    if (inputSource === "extension" && config.trigger.ignoreExtensionInjectedMessages && !isFixerTurn) return;
    const activeContext = await conciseActiveContext(ctx.cwd);
    if (activeContext.stagedSkips) return;
    if (config.trigger.onlyWhenFilesChanged) {
      const bundle = await diffBundle(ctx.cwd);
      if (bundle.names.length === 0) return;
    }
    pi.sendUserMessage("/dispatch run", { deliverAs: "followUp" });
  });

  pi.registerCommand("dispatch", {
    description: "Auto Dispatch - conditional verification and audit loop",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      config = await loadConfig(ctx);
      dispatchState = await loadState(ctx.cwd);
      const [sub = "", ...rest] = args.trim().split(/\s+/);
      const normalizedSub = sub.toLowerCase();
      if (normalizedSub === "on" || normalizedSub === "off") {
        config = { ...config, enabled: normalizedSub === "on" };
        await writeJson(featureConfigPath(ctx.cwd, FEATURE_NAME), config);
        return ctx.ui.notify(`[dispatch] ${config.enabled ? "enabled" : "disabled"}`, "info");
      }
      if (normalizedSub === "reset") {
        await saveState(ctx.cwd, defaultDispatchState());
        return ctx.ui.notify("[dispatch] state reset", "info");
      }
      if (normalizedSub === "status") {
        return ctx.ui.notify([
          `[dispatch] ${config.enabled ? "enabled" : "disabled"}`,
          `Running: ${dispatchState.running}`,
          `Task: ${dispatchState.taskKey || "none"}`,
          `Round: ${dispatchState.round}/${config.limits.maxRounds}`,
          `Fix loops: ${dispatchState.fixLoops}/${config.limits.maxFixLoops}`,
          `Passed: ${dispatchState.passed}`,
        ].join("\n"), "info");
      }
      if (normalizedSub === "run") return runDispatch(ctx, true, rest.join(" ").trim());
      return ctx.ui.notify("Usage: /dispatch on | /dispatch off | /dispatch status | /dispatch reset | /dispatch run", "info");
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    config = await loadConfig(ctx);
    dispatchState = await loadState(ctx.cwd);
    if (dispatchState.running) await saveState(ctx.cwd, { ...dispatchState, running: false });
    if (config.enabled && ctx.hasUI) ctx.ui.setStatus("dispatch", "dispatch:on");
  });
}
