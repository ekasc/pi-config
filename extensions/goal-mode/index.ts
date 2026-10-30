import { dirname, isAbsolute, resolve } from "node:path";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import type { AgentEndEvent, ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadFeatureConfig, readJson } from "../shared/config.ts";
import { changedFiles } from "../shared/git.ts";
import { slugify } from "../shared/text.ts";
import type { GoalModeConfig, GoalState, GoalStatus } from "../shared/types.ts";

const FEATURE_NAME = "goal-mode";
const MAX_GOAL_LENGTH = 4000;

interface GoalModeT3Tuning {
  preferT3Delegation?: boolean;
  forbidTopLevelThreadsForSubwork?: boolean;
  respectPendingQueueBeforeContinue?: boolean;
}

type GoalModeConfigT3 = GoalModeConfig & { t3?: GoalModeT3Tuning };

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

export function isT3Environment(): boolean {
  return Boolean(process.env.T3_MCP_URL || process.env.T3_PI_RUNTIME_MODE);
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

function t3GuidanceBlock(): string {
  return [
    "T3 Code adaptation (this Pi session runs inside a T3 thread):",
    "- Child work belongs to THIS thread. Discover models with orchestrator_capabilities, then delegate with mcp__t3-code__delegate_task. Do not use Pi's native subagent/threads spawn for goal work.",
    "- Never use t3_thread_launch or create_threads for sub-work. Those create ordinary top-level conversations, not child agents.",
    "- For each delegated review round call delegate_task again with the full brief plus prior findings; track each round by its own taskId with a distinct clientRequestId.",
    "- Prefer delegate_task mode='async' for long work and end the turn instead of polling; a completion notification wakes this thread. Use task_status only when the result is needed mid-turn. mode='wait' timeouts do not cancel the child — keep the taskId and re-read status later.",
    "- Do not send follow-ups to a delegated child's childThreadId with t3_thread_send; that ID is backing storage, not a review channel.",
    "- Register every PR with link_pull_request. Respect the thread's runtimeMode; never bypass approvals to keep the goal moving.",
  ].join("\n");
}

export function renderGoalContext(state: GoalState, marker = "GOAL_DONE", t3active = isT3Environment()): string {
  if (!state.active || state.paused) return "";
  const base = [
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
  ];
  if (t3active) base.push(t3GuidanceBlock());
  return base.join("\n");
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

async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, JSON.stringify(value, null, 2) + "\n", "utf-8");
  try {
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export default function (pi: ExtensionAPI) {
  let config: GoalModeConfigT3 | null = null;
  let goalState: GoalState | null = null;
  let currentInputSource: "interactive" | "rpc" | "extension" = "interactive";
  let currentInputText = "";

  async function loadConfig(ctx: ExtensionContext): Promise<GoalModeConfigT3> {
    return loadFeatureConfig(ctx.cwd, FEATURE_NAME, defaultGoalModeConfig() as GoalModeConfigT3, ctx.isProjectTrusted());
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
    await atomicWriteJson(configuredGoalPath(cwd, activeConfig), state);
  }

  async function clearGoal(cwd: string): Promise<void> {
    const activeConfig = config ?? defaultGoalModeConfig();
    await rm(configuredGoalPath(cwd, activeConfig), { force: true });
    goalState = null;
  }

  function appendLog(state: GoalState, event: string, details: Record<string, unknown> = {}): GoalState {
    return { ...state, log: [...state.log, { at: new Date().toISOString(), event, details }] };
  }

  function respectQueue(): boolean {
    return config?.t3?.respectPendingQueueBeforeContinue ?? true;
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
      t3: isT3Environment(),
    });
    await saveGoal(ctx.cwd, next);

    // Under T3, a queued follow-up behind pending user input piles up turns.
    // Persist state first, then only continue when the queue is clear.
    if (isT3Environment() && respectQueue() && ctx.hasPendingMessages()) return;

    const goalOwnedExtensionTurn = currentInputText.startsWith("[Goal Mode");
    const mayContinue = currentInputSource !== "extension" || goalOwnedExtensionTurn;
    if (config.behavior.autoContinueUntilDone && nextStatus !== "blocked" && mayContinue) {
      pi.sendUserMessage(renderContinuationPrompt(), { deliverAs: "followUp" });
    }
  });

  // Auto-compaction (`threshold` with willRetry:false) rebuilds agent.state.messages
  // and then relies on `hasQueuedMessages()` to continue the loop. The goal's
  // follow-up is queued from `agent_end`, but if that queue is consumed or
  // cleared by the compaction rebuild/continue dance, the goal appears to
  // stop. This handler re-queues the continuation after a non-retry
  // compaction when the goal is still active and no message is already pending.
  pi.on("session_compact", async (event, ctx) => {
    config = await loadConfig(ctx);
    if (!config.enabled || !config.behavior.autoContinueUntilDone) return;
    goalState = await loadGoal(ctx.cwd);
    if (!goalState?.active || goalState.paused) return;
    if (event.willRetry) return;
    if (event.reason !== "threshold") return;
    if (goalState.status === "blocked") return;
    if (ctx.hasPendingMessages()) return;
    // Check turn budget - compaction itself does not consume a turn, but verify we are not at max
    const maxTurns = config.behavior.maxTurns ?? 40;
    if ((goalState.turnCount ?? 0) >= maxTurns) return;
    pi.sendUserMessage(renderContinuationPrompt(), { deliverAs: "followUp" });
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
          ...(isT3Environment() ? ["Runtime: T3 Code (delegate via delegate_task)"] : []),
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

      if (sub === "t3" && parts.length === 1) {
        return ctx.ui.notify([
          `T3 detected: ${isT3Environment() ? "yes" : "no"} (T3_MCP_URL / T3_PI_RUNTIME_MODE)`,
          "Delegation: orchestrator_capabilities -> delegate_task (async, end turn, task_status only mid-turn)",
          "Forbidden for sub-work: t3_thread_launch, create_threads",
          `State: ${configuredGoalPath(ctx.cwd, config)} (cwd-scoped; one goal per scratch thread / worktree)`,
          "PRs: link_pull_request for every layer",
        ].join("\n"), "info");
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
        ...(isT3Environment() ? ["T3: use orchestrator_capabilities + delegate_task for child work; never t3_thread_launch/create_threads for sub-work."] : []),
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
