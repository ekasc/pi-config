import path from "node:path";
import { createAgentSession, SessionManager, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import type { WorkflowTask, WorkerResult } from "./schema.js";
import { ResultSchema } from "./schema.js";
import { roleInstructions } from "./roles.js";
import { WorkflowError } from "./errors.js";
import { emptyUsage, type Usage } from "./usage.js";
import { appendEvent, saveTranscript, type TranscriptMetadata } from "./transcripts.js";

export interface WorkerRequest {
  task: WorkflowTask;
  goal: string;
  cwd: string;
  modelRoute: string;
  registry: ModelRegistry;
  dependencies: unknown[];
  signal: AbortSignal;
  transcript?: TranscriptMetadata;
  onTranscript?: (transcript: TranscriptMetadata) => void;
}
export interface WorkerResponse { result: WorkerResult; usage: Usage; transcript?: TranscriptMetadata }

function extract(text: string): unknown {
  const match = text.match(/\{[\s\S]*\}/);
  return match ? JSON.parse(match[0]) : undefined;
}
const RESULT_CONTRACT = `Return exactly one JSON object with no markdown and no additional properties:
{
  "status": "completed" | "blocked" | "failed",
  "summary": "concise plain text, at most 1200 characters",
  "evidence": [{ "path"?: "relative/path", "command"?: "command", "detail": "specific evidence" }],
  "changedFiles": ["relative/path"],
  "tests": [{ "command": "exact command", "passed": true, "summary": "concise result" }],
  "findings": [{ "severity": "critical" | "high" | "medium" | "low", "summary": "finding", "evidence": "specific evidence" }],
  "suggestedTasks": [{ "title": "task", "role": "inspect" | "implement" | "test" | "verify" | "synthesize", "suggestedTier": "small" | "medium" | "big", "access": "read" | "write", "reason": "why", "evidence": "why this is in scope", "prompt": "bounded worker prompt" }]
}
Use [] when a list is empty. status must be \"completed\", never \"complete\". Keep evidence and findings bounded to the most important 20 items.`;

export async function runPiWorker(request: WorkerRequest): Promise<WorkerResponse> {
  const [provider, idWithThinking] = request.modelRoute.split("/");
  const [id, thinking = "medium"] = idWithThinking.split(":");
  const model = request.registry.find(provider, id);
  if (!model) throw new WorkflowError("MODEL_UNAVAILABLE", `Model disappeared: ${request.modelRoute}`, request.task.id);

  const tools = request.task.access === "read"
    ? ["read", "grep", "find", "ls"]
    : ["read", "grep", "find", "ls", "bash", "edit", "write"];
  const runId = request.transcript ? path.basename(path.dirname(request.transcript.path)) : "untracked";
  const sessionDirectory = path.join(request.cwd, ".pi", "workflows", "sessions", runId, request.task.id);
  const { session } = await createAgentSession({
    cwd: request.cwd,
    model,
    thinkingLevel: thinking as never,
    tools,
    excludeTools: ["workflow", "subagent", "spawn_thread", "functions.subagent"] as never,
    sessionManager: SessionManager.create(request.cwd, sessionDirectory),
  });

  const transcript = request.transcript;
  let flushTimer: NodeJS.Timeout | undefined;
  const flush = () => {
    if (!transcript) return;
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = undefined;
    saveTranscript(transcript);
    request.onTranscript?.(transcript);
  };
  const scheduleFlush = () => {
    if (!transcript || flushTimer) return;
    flushTimer = setTimeout(flush, 75);
    flushTimer.unref();
  };
  const emit = (kind: Parameters<typeof appendEvent>[1]["kind"], text: string, tool?: string, hidden?: boolean) => {
    if (!transcript) return;
    appendEvent(transcript.events, { kind, timestamp: new Date().toISOString(), text, tool, hidden });
    scheduleFlush();
  };
  const appendAssistantDelta = (delta: string) => {
    if (!transcript || !delta) return;
    const last = transcript.events.at(-1);
    if (last?.kind === "assistant" && !last.tool) last.text += delta;
    else {
      if (!delta.trim()) return;
      appendEvent(transcript.events, { kind: "assistant", timestamp: new Date().toISOString(), text: delta });
    }
    scheduleFlush();
  };

  if (transcript) {
    transcript.sessionId = session.sessionId;
    transcript.sessionFile = session.sessionFile;
    transcript.state = "running";
    flush();
  }

  const prompt = `Workflow goal: ${request.goal}\nRole: ${request.task.role}. ${roleInstructions(request.task.role)}\nTask: ${request.task.title}\n${request.task.prompt}\nAccess: ${request.task.access}\nDependencies (only these): ${JSON.stringify(request.dependencies).slice(0, 24000)}\nNever spawn agents.\n\n${RESULT_CONTRACT}`;
  emit("user", prompt);

  const started = Date.now();
  let text = "";
  let abortPromise: Promise<void> | undefined;
  const abort = () => { abortPromise ??= session.abort(); };
  const unsubscribe = session.subscribe((event: any) => {
    if (event.type === "message_update") {
      const update = event.assistantMessageEvent;
      if (update?.type === "text_delta") appendAssistantDelta(update.delta ?? "");
    }
    if (event.type === "message_end") {
      const message = event.message;
      if (message.role === "assistant") {
        text = session.getLastAssistantText() ?? text;
        const last = transcript?.events.at(-1);
        if (text.trim() && (last?.kind !== "assistant" || last.text.trim() !== text.trim())) emit("assistant", text);
      } else if (message.role === "toolResult") emit("tool-result", JSON.stringify(message).slice(0, 12000), undefined, true);
    }
    if (event.type === "tool_execution_start") emit("tool-call", JSON.stringify(event.args ?? {}), event.toolName);
    if (event.type === "tool_execution_update") emit("tool-result", JSON.stringify(event.partialResult ?? {}).slice(0, 12000), event.toolName, true);
    if (event.type === "agent_end") text = session.getLastAssistantText() ?? text;
  });
  request.signal.addEventListener("abort", abort, { once: true });

  try {
    if (request.signal.aborted) abort();
    await session.prompt(prompt, { expandPromptTemplates: false });
    if (request.signal.aborted) throw new WorkflowError("RUN_CANCELLED", "Worker cancelled", request.task.id);

    let raw: unknown;
    try { raw = extract(text); } catch { raw = undefined; }
    if (!Value.Check(ResultSchema, raw)) {
      emit("status", "Structured output repair requested", undefined, true);
      await session.prompt(`Your previous output violated the required contract. Correct it without adding new work. Validation errors: ${[...Value.Errors(ResultSchema, raw)].map(error => `${("path" in error ? error.path : "result") || "result"}: ${error.message}`).join("; ")}\n\n${RESULT_CONTRACT}`, { expandPromptTemplates: false });
      if (request.signal.aborted) throw new WorkflowError("RUN_CANCELLED", "Worker cancelled", request.task.id);
      text = session.getLastAssistantText() ?? "";
      try { raw = extract(text); } catch { raw = undefined; }
      if (!Value.Check(ResultSchema, raw)) throw new WorkflowError("TASK_OUTPUT_INVALID", "Worker returned invalid structured output after one repair attempt.", request.task.id);
    }

    const stats = session.getSessionStats();
    const usage = {
      ...emptyUsage(request.task.tier, request.modelRoute),
      input: stats.tokens.input,
      output: stats.tokens.output,
      cacheRead: stats.tokens.cacheRead,
      cacheWrite: stats.tokens.cacheWrite,
      cost: stats.cost,
      durationMs: Date.now() - started,
    };
    if (transcript) {
      transcript.state = "completed";
      transcript.usage = usage;
      transcript.result = raw;
      flush();
    }
    return { result: raw as WorkerResult, usage, transcript };
  } catch (error) {
    if (transcript) {
      transcript.state = request.signal.aborted ? "cancelled" : "failed";
      emit("error", error instanceof Error ? error.message : String(error));
      flush();
    }
    throw error;
  } finally {
    if (flushTimer) clearTimeout(flushTimer);
    request.signal.removeEventListener("abort", abort);
    if (abortPromise) await abortPromise.catch(() => undefined);
    unsubscribe();
    session.dispose();
  }
}
