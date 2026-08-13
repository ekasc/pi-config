import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { featureConfigPath, loadFeatureConfig, statePath, writeJson } from "../shared/config.ts";
import {
  createRouteRecord,
  exactModelRef,
  extractPayloadModel,
  resolveRequestedModel,
  type PayloadRouteRecord,
  type SubagentConfig,
  type SubagentProfile,
  type SubagentThinkingLevel,
  validateSubagentConfig,
} from "../shared/subagents.ts";

const FEATURE_NAME = "subagents";
const CHILD_EXIT_MODEL_MISMATCH = 78;
const CURRENT_EXTENSION = fileURLToPath(import.meta.url);
const GUARDRAILS_EXTENSION = resolve(dirname(CURRENT_EXTENSION), "../guardrails/index.ts");

const SubagentParams = Type.Object({
  task: Type.String({ description: "A narrow, self-contained task for the child agent." }),
  model: Type.Optional(Type.String({ description: "Exact provider/model identifier. Uses defaultSubagentModel only when omitted." })),
  profile: Type.Optional(StringEnum(["read-only", "verify", "write"] as const)),
  thinking: Type.Optional(StringEnum(["off", "minimal", "low", "medium", "high", "xhigh"] as const)),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 3600000 })),
  name: Type.Optional(Type.String({ description: "Optional diagnostic label. Does not select the model." })),
});

interface RunOptions {
  task: string;
  model?: string;
  profile?: SubagentProfile;
  thinking?: SubagentThinkingLevel;
  timeoutMs?: number;
  name?: string;
}

interface RunDetails {
  runId: string;
  name: string | null;
  status: "completed" | "failed" | "cancelled" | "timed_out" | "routing_mismatch";
  requestedModel: string;
  primaryModel: string | null;
  childSessionModels: string[];
  payloadModelsObserved: string[];
  profile: SubagentProfile;
  thinking: SubagentThinkingLevel;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  routeLog: string;
  stderr: string;
}

export function defaultSubagentConfig(): SubagentConfig {
  return {
    enabled: true,
    defaultModel: null,
    defaultProfile: "read-only",
    defaultThinking: "high",
    maxConcurrent: 2,
    timeoutMs: 300_000,
    maxOutputBytes: 1_048_576,
    profiles: {
      "read-only": ["read", "grep", "find", "ls"],
      verify: ["read", "grep", "find", "ls", "bash"],
      write: ["read", "grep", "find", "ls", "bash", "edit", "write"],
    },
    payloadVerification: {
      enabled: true,
      failClosed: true,
      logPayloadMetadata: true,
    },
  };
}

function resolvePiInvocation(): { command: string; prefixArgs: string[] } {
  const currentEntry = process.argv[1];
  if (currentEntry && existsSync(currentEntry) && /(?:pi-coding-agent|[/\\]pi(?:\.[cm]?js)?$|[/\\]cli\.[cm]?js$)/i.test(currentEntry)) {
    return { command: process.execPath, prefixArgs: [currentEntry] };
  }
  return { command: process.env.PI_SUBAGENT_PI_BIN?.trim() || "pi", prefixArgs: [] };
}

function appendLimited(current: string, chunk: Buffer | string, maxBytes: number): string {
  const next = current + chunk.toString();
  if (Buffer.byteLength(next) <= maxBytes) return next;
  const buffer = Buffer.from(next);
  return buffer.subarray(buffer.length - maxBytes).toString("utf-8");
}

function parseRouteLog(raw: string): PayloadRouteRecord[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as PayloadRouteRecord);
}

function formatRunResult(output: string, details: RunDetails): string {
  const routing = details.payloadModelsObserved.length
    ? `Routing: ${details.requestedModel} -> ${details.payloadModelsObserved.join(", ")}`
    : `Routing: ${details.requestedModel} -> no provider payload observed`;
  return [
    `[subagent ${details.status}] ${details.name ?? details.runId}`,
    routing,
    `Profile: ${details.profile}; thinking: ${details.thinking}`,
    "",
    output.trim() || "(no child output)",
  ].join("\n");
}

function safeRouteHook(): ((event: { payload: unknown }, ctx: ExtensionContext) => void) | null {
  const runId = process.env.PI_SUBAGENT_RUN_ID?.trim();
  const requestedModel = process.env.PI_SUBAGENT_REQUESTED_MODEL?.trim();
  const routeLog = process.env.PI_SUBAGENT_ROUTE_LOG?.trim();
  if (!runId || !requestedModel || !routeLog) return null;

  return (event, ctx) => {
    const sessionModel = ctx.model ? exactModelRef(ctx.model) : null;
    const payloadModel = extractPayloadModel(event.payload);
    const record = createRouteRecord({ runId, requestedModel, sessionModel, payloadModel });
    mkdirSync(dirname(routeLog), { recursive: true });
    appendFileSync(routeLog, JSON.stringify(record) + "\n", "utf-8");

    if (!record.matched && process.env.PI_SUBAGENT_FAIL_CLOSED !== "0") {
      process.stderr.write(`[subagent routing-integrity] ${record.reason}\n`);
      // before_provider_request handler errors are intentionally non-fatal in Pi.
      // This code runs only in an isolated child process, so terminating here is
      // the only reliable way to prevent a mismatched provider request.
      process.exit(CHILD_EXIT_MODEL_MISMATCH);
    }
  };
}

async function terminateChild(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 750));
  if (child.exitCode === null) child.kill("SIGKILL");
}

export default function (pi: ExtensionAPI) {
  let config: SubagentConfig | null = null;
  let activeCount = 0;

  const routeHook = safeRouteHook();
  if (routeHook) pi.on("before_provider_request", routeHook);

  async function loadConfig(ctx: ExtensionContext): Promise<SubagentConfig> {
    const loaded = await loadFeatureConfig(ctx.cwd, FEATURE_NAME, defaultSubagentConfig(), ctx.isProjectTrusted());
    validateSubagentConfig(loaded);
    return loaded;
  }

  async function runSubagent(options: RunOptions, ctx: ExtensionContext, signal?: AbortSignal, onUpdate?: (message: string) => void): Promise<{ text: string; details: RunDetails }> {
    config = await loadConfig(ctx);
    if (!config.enabled) throw new Error("Subagents are disabled.");
    if (activeCount >= config.maxConcurrent) {
      throw new Error(`Subagent concurrency limit reached (${config.maxConcurrent}). Wait for an active child to finish.`);
    }

    const requested = options.model?.trim() || config.defaultModel?.trim();
    if (!requested) throw new Error("No subagent model selected. Pass model=provider/model or configure defaultModel.");
    const resolution = resolveRequestedModel(ctx.modelRegistry, requested);
    const profile = options.profile ?? config.defaultProfile;
    const thinking = options.thinking ?? config.defaultThinking;
    const timeoutMs = options.timeoutMs ?? config.timeoutMs;
    const tools = config.profiles[profile];
    const runId = randomUUID();
    const runDir = statePath(ctx.cwd, FEATURE_NAME, "runs", runId);
    const routeLog = join(runDir, "provider-models.jsonl");
    const stderrPath = join(runDir, "stderr.log");
    const stdoutPath = join(runDir, "stdout.log");
    await mkdir(runDir, { recursive: true });

    const primaryModel = ctx.model ? exactModelRef(ctx.model) : null;
    const invocation = resolvePiInvocation();
    const childArgs = [
      ...invocation.prefixArgs,
      "--print",
      "--no-session",
      "--model",
      resolution.exact,
      "--thinking",
      thinking,
      "--tools",
      tools.join(","),
      "--no-extensions",
      "--extension",
      CURRENT_EXTENSION,
      "--extension",
      GUARDRAILS_EXTENSION,
      ctx.isProjectTrusted() ? "--approve" : "--no-approve",
    ];

    const env = {
      ...process.env,
      PI_SUBAGENT_RUN_ID: runId,
      PI_SUBAGENT_REQUESTED_MODEL: resolution.exact,
      PI_SUBAGENT_ROUTE_LOG: routeLog,
      PI_SUBAGENT_FAIL_CLOSED: config.payloadVerification.enabled && config.payloadVerification.failClosed ? "1" : "0",
      PI_SUBAGENT_PARENT_MODEL: primaryModel ?? "",
      PI_SUBAGENT_PROFILE: profile,
    };

    activeCount += 1;
    onUpdate?.(`Launching ${resolution.exact} (${profile})`);

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let cancelled = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;

    try {
      const child = spawn(invocation.command, childArgs, {
        cwd: ctx.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });

      const timeout = setTimeout(() => {
        timedOut = true;
        void terminateChild(child);
      }, timeoutMs);

      const abortHandler = () => {
        cancelled = true;
        void terminateChild(child);
      };
      signal?.addEventListener("abort", abortHandler, { once: true });
      if (signal?.aborted) abortHandler();

      child.stdout.on("data", (chunk) => {
        stdout = appendLimited(stdout, chunk, config!.maxOutputBytes);
      });
      child.stderr.on("data", (chunk) => {
        stderr = appendLimited(stderr, chunk, config!.maxOutputBytes);
      });
      child.stdin.end(options.task.trim());

      await new Promise<void>((resolvePromise, rejectPromise) => {
        child.once("error", rejectPromise);
        child.once("close", (code, childSignal) => {
          exitCode = code;
          exitSignal = childSignal;
          resolvePromise();
        });
      });

      clearTimeout(timeout);
      signal?.removeEventListener("abort", abortHandler);
      await writeFile(stdoutPath, stdout, "utf-8");
      await writeFile(stderrPath, stderr, "utf-8");

      const routeRecords = existsSync(routeLog) ? parseRouteLog(await readFile(routeLog, "utf-8")) : [];
      const mismatch = config.payloadVerification.enabled && routeRecords.some((record) => !record.matched);
      const noPayloadProof = config.payloadVerification.enabled && routeRecords.length === 0;
      const status: RunDetails["status"] = cancelled
        ? "cancelled"
        : timedOut
          ? "timed_out"
          : mismatch || exitCode === CHILD_EXIT_MODEL_MISMATCH || noPayloadProof
            ? "routing_mismatch"
            : exitCode === 0
              ? "completed"
              : "failed";

      const details: RunDetails = {
        runId,
        name: options.name?.trim() || null,
        status,
        requestedModel: resolution.exact,
        primaryModel,
        childSessionModels: [...new Set(routeRecords.map((record) => record.sessionModel).filter((value): value is string => Boolean(value)))],
        payloadModelsObserved: [...new Set(routeRecords.map((record) => record.payloadModel).filter((value): value is string => Boolean(value)))],
        profile,
        thinking,
        exitCode,
        signal: exitSignal,
        routeLog,
        stderr: stderr.trim(),
      };

      if (noPayloadProof) stdout = `${stdout}\n\nROUTING FAILURE: no provider payload metadata was observed.`;
      if (status !== "completed" && stderr.trim()) stdout = `${stdout}\n\nChild stderr:\n${stderr.trim()}`;
      return { text: formatRunResult(stdout, details), details };
    } finally {
      activeCount -= 1;
    }
  }

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description: "Run an isolated Pi child session on an explicitly selected model. The main session model is never changed.",
    promptSnippet: "Delegate one narrow task to an isolated child using an explicit provider/model",
    promptGuidelines: [
      "Use subagent only for narrow, independent work and always specify the exact provider/model requested by the user.",
      "Do not assume the subagent model from the main model. The subagent tool verifies the actual provider payload and fails closed on mismatch.",
      "Use read-only for inspection, verify for tests/runtime checks, and write only for a bounded implementation task.",
    ],
    parameters: SubagentParams,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const result = await runSubagent(params as RunOptions, ctx, signal, (message) => {
        onUpdate?.({ content: [{ type: "text", text: message }], details: { status: "running" } });
      });
      return {
        content: [{ type: "text", text: result.text }],
        details: result.details,
      };
    },
  });

  pi.registerCommand("subagent", {
    description: "Run or configure an isolated subagent with an explicit model",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      config = await loadConfig(ctx);
      const trimmed = args.trim();
      const [sub = "status", ...restParts] = trimmed ? trimmed.split(/\s+/) : ["status"];

      if (sub === "status") {
        ctx.ui.notify([
          `[subagents] ${config.enabled ? "enabled" : "disabled"}`,
          `Active: ${activeCount}/${config.maxConcurrent}`,
          `Default model: ${config.defaultModel ?? "(explicit model required)"}`,
          `Default profile: ${config.defaultProfile}`,
          `Payload verification: ${config.payloadVerification.enabled ? "on" : "off"}`,
        ].join("\n"), "info");
        return;
      }

      if (sub === "models") {
        const search = restParts.join(" ").toLowerCase();
        const available = ctx.modelRegistry.getAvailable()
          .map(exactModelRef)
          .filter((model) => !search || model.toLowerCase().includes(search))
          .sort();
        ctx.ui.notify(available.join("\n") || "No configured models matched.", "info");
        return;
      }

      if (sub === "default") {
        const value = restParts.join(" ").trim();
        if (!value) return ctx.ui.notify("Usage: /subagent default <provider/model|clear>", "warning");
        const nextDefault = value === "clear" ? null : resolveRequestedModel(ctx.modelRegistry, value).exact;
        config = { ...config, defaultModel: nextDefault };
        await writeJson(featureConfigPath(ctx.cwd, FEATURE_NAME), config);
        ctx.ui.notify(`Default subagent model: ${nextDefault ?? "cleared"}`, "info");
        return;
      }

      if (sub === "verify") {
        const model = restParts.join(" ").trim() || config.defaultModel || "";
        if (!model) return ctx.ui.notify("Usage: /subagent verify <provider/model>", "warning");
        const result = await runSubagent({
          model,
          profile: "read-only",
          thinking: "minimal",
          timeoutMs: Math.min(config.timeoutMs, 120_000),
          name: "routing-self-test",
          task: "Reply with exactly SUBAGENT_OK and nothing else.",
        }, ctx);
        const passed = result.details.status === "completed" && result.text.includes("SUBAGENT_OK");
        ctx.ui.notify(result.text, passed ? "info" : "error");
        return;
      }

      if (sub === "run") {
        const model = restParts.shift()?.trim() ?? "";
        const task = restParts.join(" ").trim();
        if (!model || !task) return ctx.ui.notify("Usage: /subagent run <provider/model> <task>", "warning");
        const result = await runSubagent({ model, task }, ctx);
        ctx.ui.notify(result.text, result.details.status === "completed" ? "info" : "error");
        return;
      }

      if (sub === "on" || sub === "off") {
        config = { ...config, enabled: sub === "on" };
        await writeJson(featureConfigPath(ctx.cwd, FEATURE_NAME), config);
        ctx.ui.notify(`[subagents] ${config.enabled ? "enabled" : "disabled"}`, "info");
        return;
      }

      ctx.ui.notify([
        "Usage:",
        "/subagent status",
        "/subagent models [filter]",
        "/subagent default <provider/model|clear>",
        "/subagent verify <provider/model>",
        "/subagent run <provider/model> <task>",
        "/subagent on|off",
      ].join("\n"), "info");
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    config = await loadConfig(ctx);
    if (config.enabled && ctx.hasUI && !process.env.PI_SUBAGENT_RUN_ID) {
      ctx.ui.setStatus("subagents", `subagents:${config.maxConcurrent}`);
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (!process.env.PI_SUBAGENT_RUN_ID) return;
    const runId = process.env.PI_SUBAGENT_RUN_ID;
    const runDir = statePath(ctx.cwd, FEATURE_NAME, "runs", runId);
    // Empty directories from model-resolution failures are noise. Keep any run
    // containing routing or process evidence.
    try {
      const routeLog = join(runDir, "provider-models.jsonl");
      if (!existsSync(routeLog)) await rm(runDir, { recursive: true, force: true });
    } catch {
      // Diagnostics cleanup must never break shutdown.
    }
  });
}
