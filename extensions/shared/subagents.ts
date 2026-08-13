import type { Model } from "@earendil-works/pi-ai/compat";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

export type SubagentProfile = "read-only" | "verify" | "write";
export type SubagentThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface SubagentConfig {
  enabled: boolean;
  defaultModel: string | null;
  defaultProfile: SubagentProfile;
  defaultThinking: SubagentThinkingLevel;
  maxConcurrent: number;
  timeoutMs: number;
  maxOutputBytes: number;
  profiles: Record<SubagentProfile, string[]>;
  payloadVerification: {
    enabled: boolean;
    failClosed: boolean;
    logPayloadMetadata: boolean;
  };
}

export interface ModelResolution {
  model: Model<any>;
  exact: string;
}

export interface PayloadRouteRecord {
  at: string;
  runId: string;
  requestedModel: string;
  sessionModel: string | null;
  payloadModel: string | null;
  provider: string | null;
  matched: boolean;
  reason: string;
}

export function exactModelRef(model: Pick<Model<any>, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

export function splitExactModelRef(value: string): { provider: string; id: string } | null {
  const trimmed = value.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return null;
  return { provider: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) };
}

export function resolveRequestedModel(registry: ModelRegistry, requested: string): ModelResolution {
  const trimmed = requested.trim();
  if (!trimmed) throw new Error("Subagent model is required. Use an exact provider/model identifier.");

  const exact = splitExactModelRef(trimmed);
  let model: Model<any> | undefined;

  if (exact) {
    model = registry.find(exact.provider, exact.id);
  } else {
    const matches = registry.getAll().filter((candidate) => candidate.id === trimmed);
    if (matches.length > 1) {
      throw new Error(`Ambiguous subagent model '${trimmed}'. Use provider/model. Matches: ${matches.map(exactModelRef).join(", ")}`);
    }
    model = matches[0];
  }

  if (!model) throw new Error(`Unknown subagent model '${trimmed}'. Use /subagent models to inspect configured models.`);
  if (!registry.hasConfiguredAuth(model)) {
    throw new Error(`Subagent model '${exactModelRef(model)}' exists but its provider is not configured.`);
  }

  return { model, exact: exactModelRef(model) };
}

function stringAt(payload: unknown, path: string[]): string | null {
  let current: unknown = payload;
  for (const part of path) {
    if (!current || typeof current !== "object" || !(part in current)) return null;
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === "string" && current.trim() ? current.trim() : null;
}

/**
 * Provider payloads are intentionally provider-specific. These are the model
 * locations used by Pi's built-in providers and common OpenAI-compatible
 * proxies. Returning null is safer than pretending a payload was verified.
 */
export function extractPayloadModel(payload: unknown): string | null {
  let candidate = payload;
  if (typeof candidate === "string") {
    try { candidate = JSON.parse(candidate); } catch { return null; }
  }
  if (candidate && typeof candidate === "object") {
    const body = (candidate as Record<string, unknown>).body;
    if (typeof body === "string") {
      try {
        const parsedBody = JSON.parse(body);
        const nested = extractPayloadModel(parsedBody);
        if (nested) return nested;
      } catch {
        // Non-JSON bodies are provider-specific and not safely observable here.
      }
    }
  }
  const paths = [
    ["model"],
    ["modelId"],
    ["model_id"],
    ["deployment"],
    ["deployment_id"],
    ["request", "model"],
    ["body", "model"],
  ];
  for (const path of paths) {
    const value = stringAt(candidate, path);
    if (value) return value;
  }
  return null;
}

export function payloadModelMatches(requestedExact: string, payloadModel: string | null): boolean {
  if (!payloadModel) return false;
  const requested = splitExactModelRef(requestedExact);
  if (!requested) return false;
  return payloadModel === requestedExact || payloadModel === requested.id;
}

export function sessionModelMatches(requestedExact: string, sessionExact: string | null): boolean {
  return sessionExact === requestedExact;
}

export function createRouteRecord(input: {
  at?: string;
  runId: string;
  requestedModel: string;
  sessionModel: string | null;
  payloadModel: string | null;
}): PayloadRouteRecord {
  const sessionOk = sessionModelMatches(input.requestedModel, input.sessionModel);
  const payloadOk = payloadModelMatches(input.requestedModel, input.payloadModel);
  const reason = !sessionOk
    ? `requested ${input.requestedModel}, child session used ${input.sessionModel ?? "unknown"}`
    : !payloadOk
      ? `requested ${input.requestedModel}, provider payload used ${input.payloadModel ?? "unobservable"}`
      : "requested, session, and payload models match";
  return {
    at: input.at ?? new Date().toISOString(),
    runId: input.runId,
    requestedModel: input.requestedModel,
    sessionModel: input.sessionModel,
    payloadModel: input.payloadModel,
    provider: input.sessionModel ? splitExactModelRef(input.sessionModel)?.provider ?? null : null,
    matched: sessionOk && payloadOk,
    reason,
  };
}

export function validateSubagentConfig(config: SubagentConfig): void {
  if (!Number.isInteger(config.maxConcurrent) || config.maxConcurrent < 1 || config.maxConcurrent > 8) {
    throw new Error("subagents.maxConcurrent must be an integer from 1 to 8");
  }
  if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1_000 || config.timeoutMs > 3_600_000) {
    throw new Error("subagents.timeoutMs must be between 1000 and 3600000");
  }
  if (!Number.isInteger(config.maxOutputBytes) || config.maxOutputBytes < 16_384 || config.maxOutputBytes > 16_777_216) {
    throw new Error("subagents.maxOutputBytes must be between 16384 and 16777216");
  }
  for (const profile of ["read-only", "verify", "write"] as const) {
    const tools = config.profiles[profile];
    if (!Array.isArray(tools) || tools.some((tool) => typeof tool !== "string" || !tool.trim())) {
      throw new Error(`subagents.profiles.${profile} must be a non-empty string array`);
    }
    if (tools.includes("subagent")) throw new Error(`subagents.profiles.${profile} must not enable recursive subagents`);
  }
}
