import { isAbsolute, resolve } from "node:path";
import { rm } from "node:fs/promises";
import type { AgentEndEvent, ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadFeatureConfig, readJson, writeJson } from "../shared/config.ts";
import { changedFiles } from "../shared/git.ts";
import { slugify } from "../shared/text.ts";
import type { GoalModeConfig, GoalState, GoalStatus } from "../shared/types.ts";

const FEATURE_NAME = "goal-mode";
const MAX_GOAL_LENGTH = 4000;

export function defaultGoalModeConfig(): GoalModeConfig {
  return {
    enabled: true,
    stateFile: ".pi/state/goal-mode/current.json",
    behavior: {
      injectGoalIntoSystemPrompt: true,
      trackAfterEveryAgentEnd: true,
      showStatusInTui: true,
      doNotAutoDispatchUnlessDispatchEnabled: true,
      doNotAutoPrUnlessDispatchPrEnabled: true,
      autoContinueUntilDone: true,
      maxTurns: 40,
      completionMarker: "GOAL_DONE",
    },
    defaultAcceptanceCriteria: [
      "Implementation stays inside stated scope.",
      "Changed behavior is verified with tests or explicit command output.",
      "Security-sensitive changes receive review before completion.",
      "Final answer states what changed and how it was verified.",
    ],
    defaultNonGoals: [
      "Do not rewrite unrelated code.",
      "Do not change public behavior outside the objective.",
      "Do not modify infrastructure unless the goal explicitly requires it.",
    ],
  };
}

export function createGoalState(objective: string, config: GoalModeConfig): GoalState {
  return {
    active: true,
    paused: false,
    objective,
    slug: slugify(objective),
    status: "planning",
    currentStep: "Inspect relevant files and choose the smallest safe implementation path",
    turnCount: 0,
    maxTurnsReached: false,
    acceptanceCriteria: [...config.defaultAcceptanceCriteria],
    nonGoals: [...config.defaultNonGoals],
    completedSteps: [],
    evidence: [],
    log: [{ at: new Date().toISOString(), event: "started", details: { objective } }],
  };
}

export function renderGoalContext(state: GoalState, marker = "GOAL_DONE"): string {
  if (!state.active || state.paused) return "";
  return [
    "## Active Goal",
    `Objective: ${state.objective}`,
    `Status: ${state.status}`,
    `Current step: ${state.currentStep}`,
    "Acceptance criteria:",
    ...state.acceptanceCriteria.map((criterion) => `- ${criterion}`),
    "Non-goals:",
    ...state.nonGoals.map((nonGoal) => `- ${nonGoal}`),
    "Rules:",
    "- Keep work tied to the objective and avoid unrelated cleanup.",
    "- Use evidence, not claims, to decide whether the goal is complete.",
    `- Only when fully complete, end the final response with ${marker} on its own line.`,
  ].join("\n");
}

export function extractLastAssistantText(event: AgentEndEvent): string {
  const assistant = [...event.messages].reverse().find((message) => (message as { role?: string }).role === "assistant");
  if (!assistant) return "";
  const content = (assistant as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => part && typeof part === "object" && "type" in part && (part as { type?: string }).type === "text" && "text" in part
      ? String((part as { text: unknown }).text)
      : "")
    .filter(Boolean)
    .join("\n");
}

export function completedWithMarker(text: string, marker: string): boolean {
  const finalLine = text.trimEnd().split(/\r?\n/).at(-1)?.trim();
  return finalLine === marker;
}

function lastAssistantFailed(event: AgentEndEvent): boolean {
  const assistant = [...event.messages].reverse().find((message) => (message as { role?: string }).role === "assistant") as
    | { stopReason?: string; errorMessage?: string }
    | undefined;
  return assistant?.stopReason === "error" || Boolean(assistant?.errorMessage);
}

function renderContinuationPrompt(): string {
  return "[Goal Mode Continue]\nContinue the active goal from the current step. Stay inside scope and verify before declaring completion.";
}

export default function (pi: ExtensionAPI) {
  let config: GoalModeConfig | null = null;
  let goalState: GoalState | null = null;
  let currentInputSource: "interactive" | "rpc" | "extension" = "interactive";
  let currentInputText = "";

  async function loadConfig(ctx: ExtensionContext): Promise<GoalModeConfig> {
    return loadFeatureConfig(ctx.cwd, FEATURE_NAME, defaultGoalModeConfig(), ctx.isProjectTrusted());
  }

  function configuredGoalPath(cwd: string, activeConfig: GoalModeConfig): string {
    return isAbsolute(activeConfig.stateFile) ? activeConfig.stateFile : resolve(cwd, activeConfig.stateFile);
  }

  async function loadGoal(cwd: string): Promise<GoalState | null> {
    const activeConfig = config ?? defaultGoalModeConfig();
    return readJson(configuredGoalPath(cwd, activeConfig), null);
  }

  async function saveGoal(cwd: string, state: GoalState): Promise<void> {
    const activeConfig = config ?? defaultGoalModeConfig();
    goalState = state;
    await writeJson(configuredGoalPath(cwd, activeConfig), state);
  }

  async function clearGoal(cwd: string): Promise<void> {
    const activeConfig = config ?? defaultGoalModeConfig();
    await rm(configuredGoalPath(cwd, activeConfig), { force: true });
    goalState = null;
  }

  function appendLog(state: GoalState, event: string, details: Record<string, unknown> = {}): GoalState {
    return { ...state, log: [...state.log, { at: new Date().toISOString(), event, details }] };
  }

  pi.on("input", (event) => {
    currentInputSource = event.source;
    currentInputText = event.text;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    config = await loadConfig(ctx);
    goalState = await loadGoal(ctx.cwd);
    if (!config.enabled || !config.behavior.injectGoalIntoSystemPrompt || !goalState?.active || goalState.paused) return;
    const context = renderGoalContext(goalState, config.behavior.completionMarker ?? "GOAL_DONE");
    return { systemPrompt: `${event.systemPrompt}\n\n${context}` };
  });

  pi.on("agent_end", async (event, ctx) => {
    config = await loadConfig(ctx);
    if (!config.enabled || !config.behavior.trackAfterEveryAgentEnd) return;
    goalState = await loadGoal(ctx.cwd);
    if (!goalState?.active || goalState.paused) return;

    const files = await changedFiles(ctx.cwd);
    const marker = config.behavior.completionMarker ?? "GOAL_DONE";
    const assistantText = extractLastAssistantText(event);
    const turnCount = (goalState.turnCount ?? 0) + 1;
    const maxTurns = config.behavior.maxTurns ?? 40;

    if (completedWithMarker(assistantText, marker)) {
      await saveGoal(ctx.cwd, appendLog(
        { ...goalState, active: false, status: "complete", turnCount },
        "completed_by_marker",
        { marker, changedFiles: files },
      ));
      if (ctx.hasUI) ctx.ui.setStatus("goal", undefined);
      return;
    }

    if (turnCount >= maxTurns) {
      await saveGoal(ctx.cwd, appendLog(
        { ...goalState, paused: true, status: "paused", turnCount, maxTurnsReached: true },
        "max_turns_reached",
        { maxTurns },
      ));
      if (ctx.hasUI) ctx.ui.setStatus("goal", "goal:paused-max-turns");
      return;
    }

    const nextStatus: GoalStatus = lastAssistantFailed(event) ? "blocked" : files.length > 0 ? "verifying" : "executing";
    const next = appendLog({ ...goalState, status: nextStatus, turnCount }, "agent_end", {
      changedFiles: files,
      status: nextStatus,
      inputSource: currentInputSource,
    });
    await saveGoal(ctx.cwd, next);

    const goalOwnedExtensionTurn = currentInputText.startsWith("[Goal Mode");
    const mayContinue = currentInputSource !== "extension" || goalOwnedExtensionTurn;
    if (config.behavior.autoContinueUntilDone && nextStatus !== "blocked" && mayContinue) {
      pi.sendUserMessage(renderContinuationPrompt(), { deliverAs: "followUp" });
    }
  });

  pi.registerCommand("goal", {
    description: "Set, inspect, pause, resume, edit, or clear a durable goal",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      config = await loadConfig(ctx);
      if (!config.enabled) return ctx.ui.notify("Goal Mode is disabled", "warning");
      goalState = await loadGoal(ctx.cwd);

      const raw = args.trim();
      const parts = raw ? raw.split(/\s+/) : [];
      const sub = parts[0] ?? "";
      const sub2 = parts[1] ?? "";
      const rest = parts.slice(2).join(" ").trim();

      const renderStatus = () => {
        if (!goalState) return "No goal is set.";
        return [
          `Objective: ${goalState.objective}`,
          `Status: ${goalState.status}${goalState.paused ? " (paused)" : ""}`,
          `Current step: ${goalState.currentStep}`,
          `Turns: ${goalState.turnCount ?? 0}`,
          "",
          "Acceptance criteria:",
          ...goalState.acceptanceCriteria.map((criterion) => `- ${criterion}`),
          "",
          "Non-goals:",
          ...goalState.nonGoals.map((nonGoal) => `- ${nonGoal}`),
          "",
          "Evidence:",
          ...(goalState.evidence.length ? goalState.evidence.map((item) => `- ${item}`) : ["(none)"]),
        ].join("\n");
      };

      // Codex-compatible behavior: bare /goal views the durable objective.
      if (!raw || (sub === "status" && parts.length === 1)) {
        return ctx.ui.notify(renderStatus(), "info");
      }

      if (sub === "edit") {
        const objective = parts.slice(1).join(" ").trim();
        if (!goalState) return ctx.ui.notify("No goal is set. Use /goal <objective> first.", "warning");
        if (!objective) return ctx.ui.notify("Usage: /goal edit <objective>", "warning");
        if (objective.length > MAX_GOAL_LENGTH) return ctx.ui.notify(`Goal is too long (${objective.length}/${MAX_GOAL_LENGTH}). Put detailed instructions in a file and reference it.`, "warning");
        await saveGoal(ctx.cwd, appendLog({
          ...goalState,
          objective,
          slug: slugify(objective),
          active: true,
          paused: false,
          status: "executing",
          maxTurnsReached: false,
        }, "edited", { objective }));
        if (ctx.hasUI) ctx.ui.setStatus("goal", "goal:executing");
        return ctx.ui.notify("Goal updated", "info");
      }

      if (sub === "clear" && parts.length === 1) {
        await clearGoal(ctx.cwd);
        if (ctx.hasUI) ctx.ui.setStatus("goal", undefined);
        return ctx.ui.notify("Goal cleared", "info");
      }

      if (sub === "criteria" && sub2 === "add") {
        if (!goalState?.active || !rest) return ctx.ui.notify("Usage: /goal criteria add <criterion>", "warning");
        await saveGoal(ctx.cwd, appendLog({ ...goalState, acceptanceCriteria: [...goalState.acceptanceCriteria, rest] }, "criteria_added", { criterion: rest }));
        return ctx.ui.notify("Criterion added", "info");
      }
      if (sub === "criteria" && sub2 === "list") return ctx.ui.notify((goalState?.acceptanceCriteria ?? []).map((criterion) => `- ${criterion}`).join("\n") || "(none)", "info");
      if (sub === "non-goal" && sub2 === "add") {
        if (!goalState?.active || !rest) return ctx.ui.notify("Usage: /goal non-goal add <constraint>", "warning");
        await saveGoal(ctx.cwd, appendLog({ ...goalState, nonGoals: [...goalState.nonGoals, rest] }, "non_goal_added", { constraint: rest }));
        return ctx.ui.notify("Non-goal added", "info");
      }
      if (sub === "evidence" && sub2 === "add") {
        if (!goalState?.active || !rest) return ctx.ui.notify("Usage: /goal evidence add <note>", "warning");
        await saveGoal(ctx.cwd, appendLog({ ...goalState, evidence: [...goalState.evidence, rest] }, "evidence_added", { note: rest }));
        return ctx.ui.notify("Evidence added", "info");
      }
      if (sub === "evidence" && sub2 === "list") return ctx.ui.notify((goalState?.evidence ?? []).map((item) => `- ${item}`).join("\n") || "(none)", "info");

      if (["pause", "resume", "done", "cancel"].includes(sub) && parts.length === 1) {
        if (!goalState) return ctx.ui.notify("No goal is set", "warning");
        const next = { ...goalState };
        if (sub === "pause") { next.paused = true; next.status = "paused"; }
        if (sub === "resume") { next.paused = false; next.active = true; next.status = "executing"; next.maxTurnsReached = false; }
        if (sub === "done") { next.active = false; next.status = "complete"; }
        if (sub === "cancel") { next.active = false; next.status = "cancelled"; }
        await saveGoal(ctx.cwd, appendLog(next, sub));
        if (ctx.hasUI) ctx.ui.setStatus("goal", next.active && !next.paused ? `goal:${next.status}` : undefined);
        return ctx.ui.notify(`Goal ${sub}`, "info");
      }

      if (sub === "step") {
        const step = parts.slice(1).join(" ").trim();
        if (!goalState?.active || !step) return ctx.ui.notify("Usage: /goal step <step>", "warning");
        const completed = goalState.currentStep ? [...goalState.completedSteps, goalState.currentStep] : goalState.completedSteps;
        await saveGoal(ctx.cwd, appendLog({ ...goalState, currentStep: step, completedSteps: completed }, "step", { step }));
        return ctx.ui.notify(`Step: ${step}`, "info");
      }

      const objective = raw;
      if (objective.length > MAX_GOAL_LENGTH) return ctx.ui.notify(`Goal is too long (${objective.length}/${MAX_GOAL_LENGTH}). Put detailed instructions in a file and reference it.`, "warning");
      await saveGoal(ctx.cwd, createGoalState(objective, config));
      if (ctx.hasUI) ctx.ui.setStatus("goal", "goal:planning");
      pi.sendUserMessage([
        "[Goal Mode Start]",
        `Objective: ${objective}`,
        "Work toward the durable objective across turns. Keep changes scoped and verify the stopping condition before completion.",
      ].join("\n"), { deliverAs: "followUp" });
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    config = await loadConfig(ctx);
    goalState = await loadGoal(ctx.cwd);
    if (goalState?.active && !goalState.paused && config.behavior.showStatusInTui && ctx.hasUI) {
      ctx.ui.setStatus("goal", `goal:${goalState.status}`);
    }
  });
}
