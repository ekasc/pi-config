import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { StringEnum } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { featureConfigPath, loadFeatureConfig, readJson } from "../shared/config.ts";

const FEATURE_NAME = "threads";
type ThreadProfile = "full" | "read_only" | "review" | "verification";
type ThreadMode = "background" | "foreground";
type ThreadContextMode = "fresh" | "summary";
type ThreadDelivery = "steer" | "follow_up";
type ThreadStatus = "queued" | "starting" | "running" | "interrupting" | "idle" | "blocked" | "completed" | "failed" | "stopped";
type ThreadWaitUntil = "idle" | "blocked" | "completed" | "next_update";

interface ThreadConfig {
  enabled: boolean;
  maxActive: number;
  maxNestingDepth: number;
  maxDevServers: number;
  timeoutMs: number;
  maxOutputBytes: number;
  devServerCommands: string[];
  profiles: Record<ThreadProfile, string[]>;
  defaultProfile: ThreadProfile;
  defaultModel: string | null;
  defaultThinking: string;
  supervisionPacketMaxBytes: number;
  eventNotifications: Record<string, boolean>;
}
interface ThreadMessage { at: string; role: "assistant" | "activity" | "status" | "error"; text: string }
interface ThreadMilestone { at: string; name: string; note?: string }
interface ThreadState {
  threadId: string;
  name: string | null;
  goal: string;
  status: ThreadStatus;
  mode: ThreadMode;
  profile: ThreadProfile;
  contextMode: ThreadContextMode;
  model: string;
  thinking: string;
  parentSessionId: string;
  sessionDir: string;
  sessionFile: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  latestSummary: string | null;
  latestActivity: string | null;
  filesChanged: string[];
  commandsRun: string[];
  testsRun: string[];
  blocker: string | null;
  result: unknown;
  failureReason: string | null;
  nestingDepth: number;
  childPid: number | null;
  pendingPrompt?: string | null;
  recentMessages?: ThreadMessage[];
  milestones?: ThreadMilestone[];
  revision?: number;
}

const SpawnThreadParams = Type.Object({
  name: Type.Optional(Type.String()), goal: Type.String(), prompt: Type.Optional(Type.String()),
  context: Type.Optional(StringEnum(["fresh", "summary"] as const)),
  mode: Type.Optional(StringEnum(["background", "foreground"] as const)),
  capability: Type.Optional(StringEnum(["full", "read_only", "review", "verification"] as const)),
});
const SendInputParams = Type.Object({ threadId: Type.String(), message: Type.String(), delivery: Type.Optional(StringEnum(["steer", "follow_up"] as const)) });
const InspectThreadParams = Type.Object({ threadId: Type.String(), includeMessages: Type.Optional(Type.Boolean()), maxMessages: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })) });
const WaitThreadParams = Type.Object({ threadIds: Type.Array(Type.String()), until: Type.Optional(StringEnum(["idle", "blocked", "completed", "next_update"] as const)), timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 600 })) });
const CloseThreadParams = Type.Object({ threadId: Type.String(), reason: Type.Optional(Type.String()) });
const ListThreadsParams = Type.Object({});

export function defaultThreadConfig(): ThreadConfig {
  return {
    enabled: true, maxActive: 2, maxNestingDepth: 1, maxDevServers: 1, timeoutMs: 600_000, maxOutputBytes: 1_048_576,
    devServerCommands: ["wrangler dev", "vite", "next dev", "npm run dev", "pnpm dev", "yarn dev", "bun dev", "npm start", "pnpm start", "yarn start"],
    profiles: { full: ["read", "grep", "find", "ls", "bash", "edit", "write", "report_milestone"], read_only: ["read", "grep", "find", "ls", "report_milestone"], review: ["read", "grep", "find", "ls", "bash", "report_milestone"], verification: ["read", "grep", "find", "ls", "bash", "report_milestone"] },
    defaultProfile: "read_only", defaultModel: null, defaultThinking: "high", supervisionPacketMaxBytes: 8192,
    eventNotifications: { threadStarted: true, threadBlocked: true, threadCompleted: true, threadFailed: true, threadStopped: true, testRegression: true, riskyAction: true, scopeChange: true },
  };
}

const threadRoot = (cwd: string) => join(cwd, ".pi", "state", "threads");
const threadFile = (cwd: string, id: string) => join(threadRoot(cwd), id, "thread.json");
async function atomicJson(file: string, value: unknown) {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, file).catch(async error => { await rm(temporary, { force: true }); throw error; });
}
async function loadThread(cwd: string, id: string) { return readJson<ThreadState | null>(threadFile(cwd, id), null); }
async function saveThread(cwd: string, state: ThreadState) { state.updatedAt = new Date().toISOString(); state.revision = (state.revision ?? 0) + 1; state.recentMessages = (state.recentMessages ?? []).slice(-100); await atomicJson(threadFile(cwd, state.threadId), state); }
async function listAllThreads(cwd: string) {
  const entries = await readdir(threadRoot(cwd), { withFileTypes: true }).catch(() => []);
  const states = await Promise.all(entries.filter(entry => entry.isDirectory()).map(entry => loadThread(cwd, entry.name)));
  return states.filter((state): state is ThreadState => Boolean(state));
}
function parentSessionId(ctx: ExtensionContext) { return ctx.sessionManager.getSessionId(); }
function message(state: ThreadState, role: ThreadMessage["role"], text: string) { if (!text.trim()) return; (state.recentMessages ??= []).push({ at: new Date().toISOString(), role, text: text.slice(0, 12_000) }); state.recentMessages = state.recentMessages.slice(-100); }
function resolveState(states: ThreadState[], id: string) { return states.find(state => state.threadId === id) ?? states.find(state => state.threadId.startsWith(id)); }
function toolResult(text: string, details?: unknown) { return { content: [{ type: "text" as const, text }], details: details ?? {} }; }
function toolError(text: string) { return { ...toolResult(text, { error: true }), isError: true }; }

// sessionId -> owning thread, so report_milestone can find its state from inside
// the thread's own session (threads run with noExtensions: true, so the tool is
// injected as a custom tool instead of a registered extension tool).
const threadBySessionId = new Map<string, { threadId: string; cwd: string }>();

const reportMilestoneTool = {
  name: "report_milestone",
  label: "Report Milestone",
  description: "Report a milestone checkpoint to your parent orchestrator. Call this when you complete a meaningful, verifiable unit of work (a drafted plan, a compiling change, passing tests). The parent is notified and can steer at checkpoints instead of continuously.",
  promptSnippet: "Report a milestone checkpoint to the parent",
  promptGuidelines: [
    "Call report_milestone at each meaningful, verifiable checkpoint: plan drafted, implementation compiles, tests pass.",
    "Keep notes short and evidence-based (file paths, test counts, commands run).",
  ],
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["name"],
    properties: {
      name: { type: "string", minLength: 1, maxLength: 80, description: "Short milestone name, e.g. 'plan drafted' or 'tests passing'." },
      note: { type: "string", maxLength: 2000, description: "Optional evidence note: files changed, test results, commands run." },
    },
  },
  async execute(_toolCallId: string, params: any, _signal: unknown, _onUpdate: unknown, ctx: any) {
    try {
      const sessionId = ctx.sessionManager?.getSessionId?.();
      const owner = sessionId ? threadBySessionId.get(sessionId) : undefined;
      if (!owner) return toolError("report_milestone is only available inside a thread session.");
      const state = await readJson(threadFile(owner.cwd, owner.threadId), null) as ThreadState | null;
      if (!state) return toolError(`Thread ${owner.threadId} state not found.`);
      (state.milestones ??= []).push({ at: new Date().toISOString(), name: String(params?.name ?? "").slice(0, 80), note: params?.note ? String(params.note).slice(0, 2000) : undefined });
      await saveThread(owner.cwd, state);
      return toolResult(`Milestone reported: ${params?.name}. The parent orchestrator will be notified at this checkpoint.`, { milestone: params?.name });
    } catch (error: any) {
      return toolError(`report_milestone failed: ${error?.message ?? error}`);
    }
  },
};

function freshPrompt(state: ThreadState, prompt: string) {
  const capability = state.profile === "full" ? "You may inspect and modify code within the assigned goal." : state.profile === "verification" ? "Run verification and report evidence. Do not edit source files." : "Inspect and report only. Do not modify code.";
  return [`## Goal: ${state.goal}`, "", "You are an independent persistent Pi thread supervised by a parent session.", capability, "Do not spawn threads or workflows.", "When interrupted by parent steering, abandon the rejected trajectory immediately and follow the correction.", "", state.contextMode === "fresh" ? "Inspect repository state yourself; do not assume the parent's conclusions are correct." : "Use the supplied context, then verify it against repository state.", "", "## Task", prompt || state.goal].join("\n");
}
function steeringPrompt(text: string) { return `[Parent Hard Steering]\n${text}\n\nThe prior trajectory was interrupted. Do not resume rejected work. Preserve only verified useful results, reassess, and continue under this instruction.`; }

class ThreadRuntime {
  session: any;
  currentRun?: Promise<void>;
  closed = false;
  steering = false;
  private unsubscribe?: () => void;
  constructor(public state: ThreadState, private config: ThreadConfig, private ctx: ExtensionContext, private settled: () => void) {}

  async initialize() {
    if (this.session) return;
    const [provider, ...modelParts] = this.state.model.split("/");
    const modelId = modelParts.join("/");
    const model = this.ctx.modelRegistry.find(provider, modelId);
    if (!model) throw new Error(`Thread model unavailable: ${this.state.model}`);
    const manager = this.state.sessionFile && existsSync(this.state.sessionFile) ? SessionManager.open(this.state.sessionFile) : SessionManager.create(this.ctx.cwd, this.state.sessionDir);
    const loader = new DefaultResourceLoader({ cwd: this.ctx.cwd, agentDir: resolve(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent")), noExtensions: true, appendSystemPrompt: ["You are a persistent worker thread supervised by a parent Pi session. Do not spawn workflows, subagents, or threads. Parent hard steering is authoritative and replaces the interrupted trajectory."] });
    await loader.reload();
    const created = await createAgentSession({
      cwd: this.ctx.cwd, model, thinkingLevel: this.state.thinking as any, resourceLoader: loader,
      tools: this.config.profiles[this.state.profile],
      excludeTools: ["workflow", "subagent", "spawn_thread", "send_input", "inspect_thread", "wait_thread", "close_thread", "list_threads"] as any,
      customTools: [reportMilestoneTool as any],
      sessionManager: manager,
    });
    this.session = created.session;
    this.state.sessionFile = this.session.sessionFile ?? null;
    threadBySessionId.set(this.session.sessionId, { threadId: this.state.threadId, cwd: this.ctx.cwd });
    this.unsubscribe = this.session.subscribe((event: any) => this.handleEvent(event));
    await saveThread(this.ctx.cwd, this.state);
  }

  private handleEvent(event: any) {
    if (event.type === "tool_execution_start") {
      const input = event.args ?? {};
      const detail = `${event.toolName}${input.path ? ` ${input.path}` : input.command ? ` ${input.command}` : ""}`;
      this.state.latestActivity = detail.slice(0, 1000);
      message(this.state, "activity", detail);
      if (event.toolName === "bash" && typeof input.command === "string") {
        this.state.commandsRun.push(input.command.slice(0, 1000));
        if (/\b(test|vitest|jest|pytest|go test|cargo test)\b/i.test(input.command)) this.state.testsRun.push(input.command.slice(0, 1000));
      }
      if ((event.toolName === "edit" || event.toolName === "write") && typeof input.path === "string") this.state.filesChanged.push(input.path);
      this.state.commandsRun = this.state.commandsRun.slice(-50); this.state.testsRun = this.state.testsRun.slice(-50); this.state.filesChanged = [...new Set(this.state.filesChanged)].slice(-100);
      void saveThread(this.ctx.cwd, this.state);
    }
    if (event.type === "message_end" && event.message?.role === "assistant") {
      const text = this.session.getLastAssistantText?.() ?? "";
      if (text.trim()) { this.state.latestSummary = text.slice(0, this.config.supervisionPacketMaxBytes); message(this.state, "assistant", text); void saveThread(this.ctx.cwd, this.state); }
    }
    if (event.type === "auto_retry_start") { this.state.latestActivity = `Retrying: ${event.error ?? "provider error"}`; message(this.state, "status", this.state.latestActivity); void saveThread(this.ctx.cwd, this.state); }
  }

  launch(prompt: string) { if (this.closed) throw new Error("Thread is closed"); if (this.currentRun) throw new Error("Thread already has an active turn"); this.state.status = "starting"; this.state.latestActivity = "Starting agent turn"; this.currentRun = this.runTurn(prompt).finally(() => { this.currentRun = undefined; this.settled(); }); }
  private async runTurn(prompt: string) {
    await this.initialize();
    this.state.status = "running"; this.state.completedAt = null; this.state.failureReason = null; this.state.blocker = null; this.state.pendingPrompt = null;
    message(this.state, "status", "Turn started"); await saveThread(this.ctx.cwd, this.state);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; void this.session.abort(); }, this.config.timeoutMs); timer.unref();
    try {
      await this.session.prompt(prompt, { expandPromptTemplates: false });
      if (!this.steering && !this.closed) { this.state.status = timedOut ? "failed" : "completed"; this.state.failureReason = timedOut ? "timeout" : null; this.state.completedAt = new Date().toISOString(); message(this.state, timedOut ? "error" : "status", timedOut ? "Turn timed out" : "Turn completed"); }
    } catch (error) {
      if (!this.steering && !this.closed) { this.state.status = timedOut ? "failed" : "blocked"; this.state.failureReason = timedOut ? "timeout" : error instanceof Error ? error.message : String(error); message(this.state, "error", this.state.failureReason); }
    } finally { clearTimeout(timer); await saveThread(this.ctx.cwd, this.state); }
  }

  async hardSteer(instruction: string) {
    await this.initialize();
    if (this.closed) throw new Error("Thread is closed");
    this.steering = true; this.state.status = "interrupting"; this.state.latestActivity = "Interrupting active turn for parent steering"; message(this.state, "status", this.state.latestActivity); await saveThread(this.ctx.cwd, this.state);
    if (this.currentRun) { await this.session.abort(); await this.currentRun.catch(() => undefined); }
    await this.session.agent.waitForIdle();
    this.steering = false;
    this.launch(steeringPrompt(instruction));
  }

  async followUp(instruction: string) {
    await this.initialize();
    if (this.closed) throw new Error("Thread is closed");
    if (this.currentRun) { await this.session.followUp(`[Parent Follow-Up]\n${instruction}`); this.state.latestActivity = "Follow-up queued"; await saveThread(this.ctx.cwd, this.state); }
    else this.launch(`[Parent Follow-Up]\n${instruction}`);
  }

  async close(reason = "closed by parent") {
    this.closed = true; this.steering = false;
    if (this.session && this.currentRun) { await this.session.abort(); await this.currentRun.catch(() => undefined); }
    if (this.session) { threadBySessionId.delete(this.session.sessionId); await this.session.agent.waitForIdle().catch(() => undefined); this.unsubscribe?.(); this.session.dispose(); }
    this.state.status = "stopped"; this.state.completedAt = new Date().toISOString(); this.state.failureReason = reason; this.state.pendingPrompt = null; message(this.state, "status", `Stopped: ${reason}`); await saveThread(this.ctx.cwd, this.state);
  }
  async disposeForShutdown() {
    this.closed = true; this.steering = false;
    const wasActive = Boolean(this.currentRun);
    if (this.session && this.currentRun) { await this.session.abort(); await this.currentRun.catch(() => undefined); }
    if (this.session) { threadBySessionId.delete(this.session.sessionId); await this.session.agent.waitForIdle().catch(() => undefined); this.unsubscribe?.(); this.session.dispose(); }
    if (wasActive) { this.state.status = "blocked"; this.state.failureReason = "parent session shut down during active turn"; message(this.state, "status", "Interrupted by parent session shutdown; steer to resume"); await saveThread(this.ctx.cwd, this.state); }
  }
}

export default function threadsExtension(pi: ExtensionAPI) {
  let config: ThreadConfig = defaultThreadConfig();
  const runtimes = new Map<string, ThreadRuntime>();
  const queuedContexts = new Map<string, ExtensionContext>();

  const loadConfig = (ctx: ExtensionContext) => loadFeatureConfig(ctx.cwd, FEATURE_NAME, defaultThreadConfig(), ctx.isProjectTrusted());
  const activeCount = () => [...runtimes.values()].filter(runtime => ["starting", "running", "interrupting"].includes(runtime.state.status)).length;
  const updateFooter = async (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;
    const states = await listAllThreads(ctx.cwd), running = states.filter(state => ["starting", "running", "interrupting"].includes(state.status)).length, queued = states.filter(state => state.status === "queued").length;
    ctx.ui.setStatus("threads", running || queued ? `threads:${running} live${queued ? `,${queued} queued` : ""}` : undefined);
  };
  const pump = async () => {
    if (activeCount() >= config.maxActive) return;
    for (const [id, ctx] of queuedContexts) {
      if (activeCount() >= config.maxActive) break;
      const state = await loadThread(ctx.cwd, id); queuedContexts.delete(id);
      if (!state || state.status !== "queued" || !state.pendingPrompt) continue;
      const runtime = await runtimeFor(state, ctx); runtime.launch(state.pendingPrompt); await updateFooter(ctx);
    }
  };
  const runtimeFor = async (state: ThreadState, ctx: ExtensionContext) => {
    const existing = runtimes.get(state.threadId); if (existing) return existing;
    const runtime = new ThreadRuntime(state, config, ctx, () => { void updateFooter(ctx); void pump(); }); runtimes.set(state.threadId, runtime); return runtime;
  };
  const findState = async (ctx: ExtensionContext, id: string) => resolveState(await listAllThreads(ctx.cwd), id);

  pi.registerTool({
    name: "spawn_thread", label: "Spawn Thread",
    description: "Create a persistent main-like Pi agent session with its own context, transcript, model, and tools. The parent can inspect, hard-steer, follow up, and stop it.",
    promptSnippet: "Create a persistent independent agent thread",
    promptGuidelines: ["Threads are persistent multi-turn sessions, not bounded workflow workers.", "Use send_input delivery:'steer' to interrupt and redirect immediately.", "Track the returned threadId."],
    parameters: SpawnThreadParams,
    async execute(_id, params, _signal, _update, ctx) {
      config = await loadConfig(ctx); if (!config.enabled) return toolError("Threads are disabled.");
      const p = params as any, profile = (p.capability ?? config.defaultProfile) as ThreadProfile, mode = (p.mode ?? "background") as ThreadMode, contextMode = (p.context ?? "fresh") as ThreadContextMode;
      const model = config.defaultModel || (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : ""); if (!model) return toolError("No model available for thread.");
      const threadId = randomUUID(), now = new Date().toISOString();
      const state: ThreadState = { threadId, name: p.name?.trim() || null, goal: p.goal, status: "queued", mode, profile, contextMode, model, thinking: config.defaultThinking, parentSessionId: parentSessionId(ctx), sessionDir: join(ctx.cwd, ".pi", "threads", threadId, "sessions"), sessionFile: null, createdAt: now, updatedAt: now, completedAt: null, latestSummary: null, latestActivity: "Queued", filesChanged: [], commandsRun: [], testsRun: [], blocker: null, result: null, failureReason: null, nestingDepth: 0, childPid: null, pendingPrompt: freshPrompt({ goal: p.goal, profile, contextMode } as ThreadState, p.prompt || p.goal), recentMessages: [], milestones: [], revision: 0 };
      await saveThread(ctx.cwd, state); queuedContexts.set(threadId, ctx); await pump();
      const runtime = runtimes.get(threadId);
      if (mode === "foreground" && runtime?.currentRun) await runtime.currentRun;
      await updateFooter(ctx);
      return toolResult(`Thread ${threadId} ${runtime ? "started" : "queued"}. Use inspect_thread to monitor it and send_input with delivery:'steer' to interrupt and redirect it.`, { threadId, status: runtime ? "running" : "queued", sessionId: runtime?.session?.sessionId });
    },
  });

  pi.registerTool({
    name: "send_input", label: "Steer Thread",
    description: "Send an instruction to a thread. delivery:'steer' hard-interrupts the active model/tool turn before applying the correction. delivery:'follow_up' intentionally queues work after the current turn.",
    parameters: SendInputParams,
    async execute(_id, params, _signal, _update, ctx) {
      config = await loadConfig(ctx); const p = params as any, state = await findState(ctx, p.threadId); if (!state) return toolError(`Thread ${p.threadId} not found.`);
      const runtime = await runtimeFor(state, ctx), delivery = (p.delivery ?? "steer") as ThreadDelivery;
      if (delivery === "steer") await runtime.hardSteer(p.message); else await runtime.followUp(p.message);
      await updateFooter(ctx); return toolResult(`${delivery === "steer" ? "Interrupted and redirected" : "Queued follow-up for"} thread ${state.threadId}.`, { threadId: state.threadId, status: runtime.state.status });
    },
  });

  pi.registerTool({
    name: "inspect_thread", label: "Inspect Thread", description: "Return bounded live progress for a thread, optionally including recent meaningful messages.", parameters: InspectThreadParams,
    async execute(_id, params, _signal, _update, ctx) {
      config = await loadConfig(ctx); const p = params as any, state = await findState(ctx, p.threadId); if (!state) return toolError(`Thread ${p.threadId} not found.`);
      const lines = [`Thread: ${state.threadId}${state.name ? ` (${state.name})` : ""}`, `Status: ${state.status}`, `Goal: ${state.goal}`, `Model: ${state.model} · ${state.profile}`, `Activity: ${state.latestActivity || "none"}`, `Files changed: ${state.filesChanged.length ? state.filesChanged.join(", ") : "none"}`, `Recent commands: ${state.commandsRun.slice(-5).join(" | ") || "none"}`, `Blocker: ${state.blocker || state.failureReason || "none"}`, state.latestSummary ? `Summary: ${state.latestSummary.slice(0, config.supervisionPacketMaxBytes)}` : ""];
      if (p.includeMessages) lines.push("", "Recent messages:", ...(state.recentMessages ?? []).slice(-(p.maxMessages ?? 10)).map(item => `[${item.role}] ${item.text}`));
      return toolResult(lines.filter(Boolean).join("\n"), { ...state, recentMessages: p.includeMessages ? (state.recentMessages ?? []).slice(-(p.maxMessages ?? 10)) : undefined });
    },
  });

  pi.registerTool({
    name: "wait_thread", label: "Wait for Thread", description: "Wait for one or more threads to reach a meaningful state.", parameters: WaitThreadParams,
    async execute(_id, params, signal, onUpdate, ctx) {
      const p = params as any, until = (p.until ?? "completed") as ThreadWaitUntil, start = Date.now(), timeout = (p.timeoutSeconds ?? 120) * 1000, revisions = new Map<string, number>();
      for (const id of p.threadIds) { const state = await findState(ctx, id); if (state) revisions.set(state.threadId, state.revision ?? 0); }
      onUpdate?.({ content: [{ type: "text", text: `Waiting for ${p.threadIds.join(", ")}…` }], details: { status: "waiting" } });
      while (Date.now() - start <= timeout) {
        if (signal?.aborted) return toolResult("Wait cancelled.");
        for (const id of p.threadIds) { const state = await findState(ctx, id); if (!state) continue; const reached = until === "next_update" ? (state.revision ?? 0) > (revisions.get(state.threadId) ?? 0) : until === "blocked" ? ["blocked", "failed", "stopped"].includes(state.status) : until === "idle" ? ["idle", "completed", "failed", "stopped"].includes(state.status) : ["completed", "failed", "stopped"].includes(state.status); if (reached) return toolResult(`Thread ${state.threadId} reached ${state.status}.`, { threadId: state.threadId, status: state.status }); }
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      return toolResult(`Wait timed out after ${timeout / 1000}s.`);
    },
  });

  pi.registerTool({
    name: "close_thread", label: "Close Thread", description: "Abort and close a thread. State and transcript remain inspectable.", parameters: CloseThreadParams,
    async execute(_id, params, _signal, _update, ctx) { const p = params as any, state = await findState(ctx, p.threadId); if (!state) return toolError(`Thread ${p.threadId} not found.`); queuedContexts.delete(state.threadId); const runtime = runtimes.get(state.threadId); if (runtime) { await runtime.close(p.reason); runtimes.delete(state.threadId); } else { state.status = "stopped"; state.failureReason = p.reason || "closed by parent"; state.completedAt = new Date().toISOString(); state.pendingPrompt = null; await saveThread(ctx.cwd, state); } await updateFooter(ctx); await pump(); return toolResult(`Thread ${state.threadId} closed.`); },
  });

  pi.registerTool({
    name: "list_threads", label: "List Threads", description: "List threads belonging to the current parent session.", parameters: ListThreadsParams,
    async execute(_id, _params, _signal, _update, ctx) { const parent = parentSessionId(ctx), all = await listAllThreads(ctx.cwd), ours = all.filter(state => state.parentSessionId === parent); if (!ours.length) return toolResult("No threads found for this session."); return toolResult(ours.map(state => `${state.status.padEnd(12)} ${state.threadId} ${state.name || ""} · ${state.goal}`).join("\n"), { threads: ours.map(state => ({ threadId: state.threadId, name: state.name, status: state.status, goal: state.goal })) }); },
  });

  pi.registerCommand("threads", {
    description: "Inspect and manage persistent threads",
    getArgumentCompletions: prefix => ["list", "status", "inspect", "steer", "follow-up", "stop", "on", "off"].filter(value => value.startsWith(prefix.trim())).map(value => ({ value, label: value })),
    handler: async (args, ctx) => {
      config = await loadConfig(ctx); const [command = "list", id, ...rest] = args.trim().split(/\s+/);
      if (command === "on" || command === "off") { config.enabled = command === "on"; await atomicJson(featureConfigPath(ctx.cwd, FEATURE_NAME), config); ctx.ui.notify(`Threads ${config.enabled ? "enabled" : "disabled"}.`, "info"); return; }
      if (command === "steer" || command === "follow-up") { const state = id && await findState(ctx, id); if (!state || !rest.length) return ctx.ui.notify(`Usage: /threads ${command} <id> <message>`, "warning"); const runtime = await runtimeFor(state, ctx); if (command === "steer") await runtime.hardSteer(rest.join(" ")); else await runtime.followUp(rest.join(" ")); return ctx.ui.notify(command === "steer" ? "Thread interrupted and redirected." : "Follow-up queued.", "info"); }
      if (command === "stop") { const state = id && await findState(ctx, id); if (!state) return ctx.ui.notify("Thread not found.", "warning"); const runtime = runtimes.get(state.threadId); if (runtime) { await runtime.close("stopped by parent"); runtimes.delete(state.threadId); } else { state.status = "stopped"; await saveThread(ctx.cwd, state); } return ctx.ui.notify(`Stopped ${state.threadId}.`, "info"); }
      if (command === "inspect" && id) { const state = await findState(ctx, id); return ctx.ui.notify(state ? [`${state.status} · ${state.name || state.threadId}`, state.goal, state.latestActivity || "", state.latestSummary || ""].filter(Boolean).join("\n") : "Thread not found.", state ? "info" : "warning"); }
      const states = (await listAllThreads(ctx.cwd)).filter(state => state.parentSessionId === parentSessionId(ctx)); ctx.ui.notify(states.length ? states.map(state => `[${state.status}] ${state.threadId} ${state.name || ""} · ${state.goal}`).join("\n") : "No threads.", "info");
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    config = await loadConfig(ctx);
    if (!config.enabled) return;
    for (const state of await listAllThreads(ctx.cwd)) {
      if (state.status === "queued" && state.pendingPrompt && state.parentSessionId === parentSessionId(ctx)) queuedContexts.set(state.threadId, ctx);
      if (["starting", "running", "interrupting"].includes(state.status)) { state.status = "blocked"; state.failureReason = "parent runtime restarted; inspect and steer to resume"; await saveThread(ctx.cwd, state); }
    }
    await pump(); await updateFooter(ctx);
  });

  pi.on("session_shutdown", async () => { for (const runtime of runtimes.values()) await runtime.disposeForShutdown(); runtimes.clear(); });
}
