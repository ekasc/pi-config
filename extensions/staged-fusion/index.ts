import type { AgentEndEvent, ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { ensureDir, loadFeatureConfig, readJson, statePath, writeJson } from "../shared/config.ts";
import { changedFiles } from "../shared/git.ts";
import { setModelRef, tryFallbacks } from "../shared/model.ts";
import { assessRisk } from "../shared/risk.ts";
import { slugify } from "../shared/text.ts";
import type { RiskAssessment, StagedFusionConfig, StagedFusionStage, StagedFusionState } from "../shared/types.ts";

const FEATURE_NAME = "staged-fusion";

export function defaultStagedFusionConfig(): StagedFusionConfig {
  return {
    enabled: true,
    models: {
      gpt: { provider: "openai-codex", model: "gpt-5.5", thinking: "medium" },
      m3: { provider: "opencode-go", model: "minimax-m3", thinking: "high" },
      deepseek: { provider: "opencode-go", model: "deepseek-v4-flash", thinking: "high" },
      auto: { provider: "current", model: "current", thinking: "medium" },
    },
    defaultStages: [
      { name: "repo_scan", modelAlias: "deepseek", instruction: "Inspect the repository and identify relevant files, commands, constraints, risks, and impact areas. Do not edit." },
      { name: "plan", modelAlias: "gpt", instruction: "Create a scoped implementation plan with acceptance criteria, risks, and explicit non-goals. Do not edit." },
      { name: "implement", modelAlias: "auto", instruction: "Implement the smallest complete solution. Preserve existing conventions and avoid unrelated cleanup." },
      { name: "verify", modelAlias: "deepseek", instruction: "Run proportionate verification. Fix only direct lint, type, test, or build failures caused by this task." },
      { name: "final_review", modelAlias: "gpt", instruction: "Review the final change for correctness, security, scope drift, and missing tests. Edit only to resolve a blocking issue." },
    ],
    autoAdvance: true,
    stopBeforeImplement: false,
    maxStages: 8,
    conditionalStages: true,
  };
}

export function selectStages(config: StagedFusionConfig, risk: RiskAssessment, planOnly = false) {
  const byName = new Map(config.defaultStages.map((stage) => [stage.name, stage]));
  const names = new Set<string>(["repo_scan", "implement", "verify"]);
  if (planOnly || !config.conditionalStages || risk.needsPlan) names.add("plan");
  if (!config.conditionalStages || risk.needsFinalReview) names.add("final_review");
  return config.defaultStages.filter((stage) => names.has(stage.name) && byName.has(stage.name)).slice(0, config.maxStages);
}

export function createStagedState(
  task: string,
  config: StagedFusionConfig,
  stopBeforeImplement = false,
  risk = assessRisk(task),
): StagedFusionState {
  const now = new Date().toISOString();
  const stages = selectStages(config, risk, stopBeforeImplement).map<StagedFusionStage>((stage) => ({
    ...stage,
    status: "pending",
    startedAt: null,
    completedAt: null,
    evidencePath: `.pi/state/staged-fusion/${slugify(task)}/${stage.name}.md`,
  }));
  return {
    active: true,
    task,
    slug: slugify(task),
    status: "planning",
    currentStageIndex: 0,
    stages,
    stopBeforeImplement,
    risk,
    createdAt: now,
    updatedAt: now,
  };
}

export function currentStage(state: StagedFusionState): StagedFusionStage | undefined {
  return state.stages[state.currentStageIndex];
}

export function renderStagePrompt(state: StagedFusionState): string {
  const stage = currentStage(state);
  if (!stage) return "";
  const priorEvidence = state.stages
    .slice(0, state.currentStageIndex)
    .filter((item) => item.status === "complete")
    .map((item) => `- ${item.name}: ${item.evidencePath}`);
  return [
    "[Staged Fusion]",
    `Task: ${state.task}`,
    `Stage: ${stage.name}`,
    `Instruction: ${stage.instruction}`,
    priorEvidence.length ? "Prior stage evidence:" : "",
    ...priorEvidence,
    "Rules:",
    "- Do only this stage and do not jump ahead.",
    "- Read prior evidence when it is relevant.",
    "- Respect any do-not-edit instruction.",
    "- Report concrete evidence or the exact blocker.",
  ].filter(Boolean).join("\n");
}

function lastAssistant(event: AgentEndEvent): { text: string; failed: boolean } {
  const assistant = [...event.messages].reverse().find((message) => (message as { role?: string }).role === "assistant") as
    | { content?: unknown; stopReason?: string; errorMessage?: string }
    | undefined;
  if (!assistant) return { text: "No assistant response captured.", failed: true };
  const text = Array.isArray(assistant.content)
    ? assistant.content
      .map((part) => part && typeof part === "object" && "type" in part && (part as { type?: string }).type === "text" && "text" in part
        ? String((part as { text: unknown }).text)
        : "")
      .filter(Boolean)
      .join("\n")
    : typeof assistant.content === "string" ? assistant.content : "";
  return {
    text: text.slice(-8000) || "No textual evidence captured.",
    failed: assistant.stopReason === "error" || Boolean(assistant.errorMessage),
  };
}

export default function (pi: ExtensionAPI) {
  let config: StagedFusionConfig | null = null;
  let state: StagedFusionState | null = null;
  let currentInputSource: "interactive" | "rpc" | "extension" = "interactive";
  let currentInputText = "";

  async function loadConfig(ctx: ExtensionContext): Promise<StagedFusionConfig> {
    return loadFeatureConfig(ctx.cwd, FEATURE_NAME, defaultStagedFusionConfig(), ctx.isProjectTrusted());
  }

  async function loadState(cwd: string): Promise<StagedFusionState | null> {
    return readJson(statePath(cwd, FEATURE_NAME, "current.json"), null);
  }

  async function saveState(cwd: string, next: StagedFusionState): Promise<void> {
    state = { ...next, updatedAt: new Date().toISOString() };
    await writeJson(statePath(cwd, FEATURE_NAME, "current.json"), state);
  }

  async function setStageModel(ctx: ExtensionContext, stage: StagedFusionStage): Promise<void> {
    if (!config || !state) return;
    const alias = stage.modelAlias === "auto" ? (state.risk?.recommendedAlias ?? "deepseek") : stage.modelAlias;
    const ref = config.models[alias];
    if (!ref || ref.provider === "current") return;
    let selectedAlias = alias;
    let ok = await setModelRef(pi, ctx, ref, `staged:${stage.name}`);
    if (!ok) {
      const fallback = await tryFallbacks(pi, ctx, alias, {
        enabled: true,
        defaultAlias: alias,
        routeEvery: "stage",
        models: config.models,
        routes: [],
        fallbacks: { gpt: ["m3", "deepseek"], m3: ["deepseek", "gpt"], deepseek: ["m3", "gpt"] },
      });
      selectedAlias = fallback ?? alias;
      ok = Boolean(fallback);
    }
    const thinking = config.models[selectedAlias]?.thinking as "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | undefined;
    if (ok && thinking) pi.setThinkingLevel(thinking);
  }

  async function queueCurrentStage(ctx: ExtensionContext): Promise<void> {
    if (!state) return;
    const stage = currentStage(state);
    if (!stage) return;
    stage.status = "running";
    stage.startedAt = stage.startedAt ?? new Date().toISOString();
    state.status = "running";
    await saveState(ctx.cwd, state);
    await setStageModel(ctx, stage);
    if (ctx.hasUI) ctx.ui.setStatus("staged", `staged:${stage.name}`);
    pi.sendUserMessage(renderStagePrompt(state), { deliverAs: "followUp" });
  }

  async function handOffAfterCompletion(ctx: ExtensionContext): Promise<void> {
    const dispatch = await loadFeatureConfig(ctx.cwd, "auto-dispatch", { enabled: false }, ctx.isProjectTrusted());
    if (dispatch.enabled) {
      pi.sendUserMessage(`/dispatch run staged:${state?.slug ?? "workflow"}`, { deliverAs: "followUp" });
      return;
    }
    const goal = await readJson<{ active?: boolean; paused?: boolean } | null>(statePath(ctx.cwd, "goal-mode", "current.json"), null);
    if (goal?.active && !goal.paused) {
      pi.sendUserMessage("[Goal Mode Continue]\nThe staged workflow completed. Reassess the active goal and continue only with remaining work.", { deliverAs: "followUp" });
    }
  }

  async function start(task: string, ctx: ExtensionCommandContext, planOnly = false): Promise<void> {
    config = await loadConfig(ctx);
    if (!config.enabled) return ctx.ui.notify("[staged] disabled", "warning");
    const paths = await changedFiles(ctx.cwd);
    const risk = assessRisk(task, paths);
    state = createStagedState(task, config, planOnly || config.stopBeforeImplement, risk);
    await saveState(ctx.cwd, state);
    ctx.ui.notify(`[staged] ${risk.level} risk; stages: ${state.stages.map((stage) => stage.name).join(" -> ")}`, "info");
    await queueCurrentStage(ctx);
  }

  pi.on("input", (event) => {
    currentInputSource = event.source;
    currentInputText = event.text;
  });

  pi.registerCommand("staged", {
    description: "Staged Fusion - run a task through conditional model-assigned stages",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      config = await loadConfig(ctx);
      state = await loadState(ctx.cwd);
      const [sub, ...rest] = args.trim().split(/\s+/);
      if (sub === "status") {
        if (!state) return ctx.ui.notify("[staged] no state", "info");
        const stage = currentStage(state);
        return ctx.ui.notify([
          `Task: ${state.task}`,
          `Status: ${state.status}`,
          `Risk: ${state.risk?.level ?? "unknown"} (${state.risk?.score ?? "?"})`,
          `Stage: ${stage?.name ?? "none"} (${Math.min(state.currentStageIndex + 1, state.stages.length)}/${state.stages.length})`,
        ].join("\n"), "info");
      }
      if (sub === "cancel") {
        if (!state) return ctx.ui.notify("[staged] no state", "info");
        await saveState(ctx.cwd, { ...state, active: false, status: "cancelled" });
        if (ctx.hasUI) ctx.ui.setStatus("staged", undefined);
        return ctx.ui.notify("[staged] cancelled", "info");
      }
      if (sub === "resume" || sub === "run") {
        if (!state) return ctx.ui.notify("[staged] no state", "warning");
        const stage = currentStage(state);
        if (!stage) return ctx.ui.notify("[staged] no remaining stage", "info");
        if (stage.status === "failed" || stage.status === "complete") stage.status = "pending";
        await saveState(ctx.cwd, { ...state, active: true, status: "running", stopBeforeImplement: false });
        return queueCurrentStage(ctx);
      }
      if (sub === "plan") {
        const task = rest.join(" ").trim();
        if (!task) return ctx.ui.notify("Usage: /staged plan <task>", "warning");
        return start(task, ctx, true);
      }
      const task = args.trim();
      if (!task) return ctx.ui.notify("Usage: /staged <task> | /staged status | /staged cancel | /staged resume | /staged plan <task> | /staged run", "info");
      return start(task, ctx, false);
    },
  });

  pi.on("agent_end", async (event, ctx) => {
    config = await loadConfig(ctx);
    state = await loadState(ctx.cwd);
    if (!state?.active || state.status === "paused") return;
    if (currentInputSource !== "extension" || !currentInputText.startsWith("[Staged Fusion]")) return;
    const stage = currentStage(state);
    if (!stage || stage.status !== "running") return;

    const result = lastAssistant(event);
    const evidenceFile = statePath(ctx.cwd, FEATURE_NAME, state.slug, `${stage.name}.md`);
    await ensureDir(dirname(evidenceFile));
    await writeFile(evidenceFile, result.text + "\n", "utf-8");
    stage.evidencePath = `.pi/state/staged-fusion/${state.slug}/${stage.name}.md`;
    stage.completedAt = new Date().toISOString();

    if (result.failed) {
      stage.status = "failed";
      await saveState(ctx.cwd, { ...state, active: false, status: "failed" });
      if (ctx.hasUI) ctx.ui.setStatus("staged", "staged:failed");
      return;
    }

    stage.status = "complete";
    const nextIndex = state.currentStageIndex + 1;
    const nextStage = state.stages[nextIndex];

    if (nextStage && state.stopBeforeImplement && nextStage.name === "implement") {
      await saveState(ctx.cwd, { ...state, active: false, status: "paused", currentStageIndex: nextIndex });
      if (ctx.hasUI) ctx.ui.setStatus("staged", "staged:awaiting-run");
      return;
    }

    if (!nextStage) {
      await saveState(ctx.cwd, { ...state, active: false, status: "complete", currentStageIndex: state.stages.length - 1 });
      if (ctx.hasUI) ctx.ui.setStatus("staged", undefined);
      await handOffAfterCompletion(ctx);
      return;
    }

    state.currentStageIndex = nextIndex;
    state.status = "running";
    await saveState(ctx.cwd, state);
    if (config.autoAdvance) await queueCurrentStage(ctx);
  });

  pi.on("session_start", async (_event, ctx) => {
    config = await loadConfig(ctx);
    state = await loadState(ctx.cwd);
    if (state?.active && ctx.hasUI) ctx.ui.setStatus("staged", `staged:${currentStage(state)?.name ?? "active"}`);
  });
}
