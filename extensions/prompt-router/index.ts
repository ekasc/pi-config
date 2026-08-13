import type {
  AgentEndEvent,
  BeforeProviderRequestEvent,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { loadFeatureConfig, readJson, statePath, writeJson, featureConfigPath } from "../shared/config.ts";
import { changedFiles } from "../shared/git.ts";
import { setModelRef, tryFallbacks } from "../shared/model.ts";
import { assessRisk } from "../shared/risk.ts";
import { includesAny, pathMatchesAny } from "../shared/text.ts";
import type { PromptRouterConfig, RiskAssessment, Route, RouterSignals, RouterState } from "../shared/types.ts";

const FEATURE_NAME = "prompt-router";

function defaultSignals(failureCount = 0): RouterSignals {
  return {
    phase: "",
    lastPrompt: "",
    lastToolName: "",
    lastToolResult: "",
    filesRead: [],
    filesEdited: [],
    changedFiles: [],
    failureCount,
    currentAlias: "deepseek",
  };
}

export function defaultPromptRouterConfig(): PromptRouterConfig {
  return {
    enabled: true,
    defaultAlias: "deepseek",
    routeEvery: "prompt_start_only",
    ignoreExtensionPrompts: true,
    models: {
      gpt: { provider: "openai-codex", model: "gpt-5.5", thinking: "medium" },
      m3: { provider: "opencode-go", model: "minimax-m3", thinking: "high" },
      deepseek: { provider: "opencode-go", model: "deepseek-v4-flash", thinking: "high" },
    },
    routes: [
      { name: "failure-escalation", priority: 120, alias: "gpt", match: { failureCountAtLeast: 1 } },
      { name: "security-risk", priority: 100, alias: "gpt", match: { categoriesAny: ["security"] } },
      { name: "architecture-risk", priority: 95, alias: "gpt", match: { categoriesAny: ["architecture"] } },
      { name: "frontend-work", priority: 80, alias: "m3", match: { categoriesAny: ["frontend"] } },
      { name: "cheap-routine-work", priority: 50, alias: "deepseek", match: { riskLevelAny: ["low"] } },
    ],
    fallbacks: { gpt: ["m3", "deepseek"], m3: ["deepseek", "gpt"], deepseek: ["m3", "gpt"] },
  };
}

function corpus(signals: RouterSignals): string {
  return [
    signals.phase,
    signals.lastPrompt,
    signals.lastToolName,
    signals.lastToolResult,
    ...signals.filesRead,
    ...signals.filesEdited,
    ...signals.changedFiles,
  ].join(" ").toLowerCase();
}

export function matchRoute(
  signals: RouterSignals,
  routes: Route[],
  risk: RiskAssessment,
): { rule: Route; reason: string } | null {
  const text = corpus(signals);
  for (const rule of [...routes].sort((a, b) => b.priority - a.priority)) {
    const match = rule.match;
    if (match.failureCountAtLeast !== undefined && signals.failureCount >= match.failureCountAtLeast) {
      return { rule, reason: `prior task failure count ${signals.failureCount}` };
    }
    if (match.riskLevelAny?.includes(risk.level)) return { rule, reason: `risk level ${risk.level}` };
    if (match.categoriesAny?.some((category) => risk.categories.includes(category))) {
      return { rule, reason: `risk category ${match.categoriesAny.find((category) => risk.categories.includes(category))}` };
    }
    if (match.phaseAny?.includes(signals.phase)) return { rule, reason: `phase ${signals.phase}` };
    if (match.pathsAny && pathMatchesAny([...signals.filesRead, ...signals.filesEdited, ...signals.changedFiles].join(" "), match.pathsAny)) {
      return { rule, reason: "path matched" };
    }
    if (match.keywordsAny && includesAny(text, match.keywordsAny)) return { rule, reason: "keyword matched" };
  }
  return null;
}

async function appendJsonl(path: string, entry: unknown): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, JSON.stringify(entry) + "\n", "utf-8");
  } catch {
    // Debug logging must never break a task.
  }
}

function agentFailed(event: AgentEndEvent): boolean {
  const assistant = [...event.messages].reverse().find((message) => (message as { role?: string }).role === "assistant") as
    | { stopReason?: string; errorMessage?: string }
    | undefined;
  return assistant?.stopReason === "error" || Boolean(assistant?.errorMessage);
}

export default function (pi: ExtensionAPI) {
  let config: PromptRouterConfig | null = null;
  let signals = defaultSignals();
  let lastDecision: RouterState | null = null;
  let debugEnabled = false;
  let inputSource: "interactive" | "rpc" | "extension" = "interactive";

  async function loadConfig(ctx: ExtensionContext): Promise<PromptRouterConfig> {
    return loadFeatureConfig(ctx.cwd, FEATURE_NAME, defaultPromptRouterConfig(), ctx.isProjectTrusted());
  }

  async function saveState(cwd: string, state: RouterState): Promise<void> {
    await writeJson(statePath(cwd, FEATURE_NAME, "latest.json"), state);
  }

  async function loadState(cwd: string): Promise<RouterState | null> {
    return readJson(statePath(cwd, FEATURE_NAME, "latest.json"), null);
  }

  async function stagedIsActive(cwd: string): Promise<boolean> {
    const staged = await readJson<{ active?: boolean } | null>(statePath(cwd, "staged-fusion", "current.json"), null);
    return Boolean(staged?.active);
  }

  async function routePromptStart(ctx: ExtensionContext, risk: RiskAssessment): Promise<void> {
    if (!config?.enabled) return;
    const match = matchRoute(signals, config.routes, risk);
    const alias = match?.rule.alias ?? risk.recommendedAlias ?? config.defaultAlias;
    const rule = match?.rule.name ?? "risk-default";
    const reason = match?.reason ?? risk.reasons.join(", ");
    const ref = config.models[alias] ?? config.models[config.defaultAlias];
    if (!ref) return;

    let selectedAlias = alias;
    let ok = await setModelRef(pi, ctx, ref, rule);
    if (!ok) {
      const fallback = await tryFallbacks(pi, ctx, alias, config);
      ok = Boolean(fallback);
      selectedAlias = fallback ?? alias;
    }

    signals.currentAlias = selectedAlias;
    signals.risk = risk;
    lastDecision = {
      enabled: config.enabled,
      currentAlias: selectedAlias,
      lastRule: rule,
      lastReason: reason,
      failureCount: signals.failureCount,
      risk,
      updatedAt: new Date().toISOString(),
    };
    await saveState(ctx.cwd, lastDecision);

    if (ok) {
      const thinking = config.models[selectedAlias]?.thinking as "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | undefined;
      if (thinking) pi.setThinkingLevel(thinking);
    }
  }

  pi.on("input", (event) => {
    inputSource = event.source;
    if (event.source !== "extension") {
      const previousFailures = signals.failureCount;
      signals = defaultSignals(previousFailures);
      signals.lastPrompt = event.text;
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    config = await loadConfig(ctx);
    if (!config.enabled) return;
    if ((config.ignoreExtensionPrompts ?? true) && inputSource === "extension") return;
    if (await stagedIsActive(ctx.cwd)) return;

    signals.lastPrompt = event.prompt;
    signals.changedFiles = await changedFiles(ctx.cwd);
    const risk = assessRisk(event.prompt, signals.changedFiles, signals.failureCount);
    await routePromptStart(ctx, risk);
  });

  pi.on("before_provider_request", async (event: BeforeProviderRequestEvent, ctx) => {
    if (!debugEnabled) return;
    const payload = event.payload as Record<string, unknown> | undefined;
    await appendJsonl(statePath(ctx.cwd, FEATURE_NAME, "provider-calls.jsonl"), {
      at: new Date().toISOString(),
      ctxModel: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
      payloadModel: payload?.model,
      inputSource,
      lastDecision,
      note: "Prompt Router selects the starting model only; staged workflows own their model selection.",
    });
  });

  pi.on("tool_call", async (event) => {
    signals.lastToolName = event.toolName;
    const input = event.input as Record<string, unknown>;
    const path = (input.path ?? input.filePath) as string | undefined;
    if (path && ["read", "grep", "find", "ls"].includes(event.toolName)) signals.filesRead.push(path);
    if (path && ["edit", "write"].includes(event.toolName)) signals.filesEdited.push(path);
  });

  pi.on("tool_result", async (event) => {
    signals.lastToolResult = event.content.map((part) => ("text" in part ? part.text : "")).join(" ").slice(0, 500);
  });

  pi.on("agent_end", async (event, ctx) => {
    signals.failureCount = agentFailed(event) ? Math.min(3, signals.failureCount + 1) : 0;
    if (lastDecision) {
      lastDecision = { ...lastDecision, failureCount: signals.failureCount, updatedAt: new Date().toISOString() };
      await saveState(ctx.cwd, lastDecision);
    }
  });

  pi.registerCommand("router", {
    description: "Prompt Router - select starting model for a task",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      config = await loadConfig(ctx);
      const parts = args.trim().toLowerCase().split(/\s+/);
      const sub = parts[0] ?? "";
      if (sub === "on" || sub === "off") {
        config = { ...config, enabled: sub === "on" };
        await writeJson(featureConfigPath(ctx.cwd, FEATURE_NAME), config);
        ctx.ui.notify(`[router] ${config.enabled ? "enabled" : "disabled"}`, "info");
        return;
      }
      if (sub === "debug") {
        debugEnabled = parts[1] === "on";
        ctx.ui.notify(`[router] debug ${debugEnabled ? "on" : "off"}`, "info");
        return;
      }
      if (sub === "reset") {
        signals = defaultSignals();
        lastDecision = null;
        await writeJson(statePath(ctx.cwd, FEATURE_NAME, "latest.json"), null);
        ctx.ui.notify("[router] reset", "info");
        return;
      }
      if (sub === "status") {
        const state = lastDecision ?? (await loadState(ctx.cwd));
        ctx.ui.notify([
          `[router] ${config.enabled ? "enabled" : "disabled"}`,
          `Debug: ${debugEnabled ? "on" : "off"}`,
          `Current alias: ${signals.currentAlias}`,
          state ? `Last rule: ${state.lastRule}` : "Last rule: none",
          state ? `Last reason: ${state.lastReason}` : "",
          state?.risk ? `Risk: ${state.risk.level} (${state.risk.score})` : "",
        ].filter(Boolean).join("\n"), "info");
        return;
      }
      ctx.ui.notify("Usage: /router on | /router off | /router status | /router reset | /router debug on|off", "info");
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    config = await loadConfig(ctx);
    lastDecision = await loadState(ctx.cwd);
    signals = defaultSignals(lastDecision?.failureCount ?? 0);
    if (lastDecision) signals.currentAlias = lastDecision.currentAlias;
    if (config.enabled && ctx.hasUI) ctx.ui.setStatus("router", "router:on");
  });
}
