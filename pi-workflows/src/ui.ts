import { Box, Text, type Component, Key, matchesKey, visibleWidth, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { RunRecord } from "./persistence.js";
import type { TaskRun, TaskStatus } from "./scheduler.js";
import { loadTranscript, type TranscriptEvent } from "./transcripts.js";

const GLYPH: Record<TaskStatus, string> = { pending: "○", ready: "◌", running: "●", completed: "✓", failed: "×", blocked: "◇", cancelled: "■" };
const STATUS_LABEL: Record<TaskStatus, string> = { pending: "queued", ready: "ready", running: "running", completed: "complete", failed: "failed", blocked: "blocked", cancelled: "stopped" };

function safeLines(lines: string[], width: number): string[] {
  const max = Math.max(1, width);
  return lines.flatMap(line => line.split("\n").flatMap(part => wrapTextWithAnsi(part, max)).map(part => visibleWidth(part) > max ? truncateToWidth(part, max) : part));
}
function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
function taskDuration(task: TaskRun, now = Date.now()): string {
  if (!task.startedAt) return STATUS_LABEL[task.status];
  return duration((task.endedAt ? Date.parse(task.endedAt) : now) - Date.parse(task.startedAt));
}
function runState(run: RunRecord): TaskStatus {
  const states = Object.values(run.tasks).map(task => task.status);
  if (states.includes("running")) return "running";
  if (states.includes("ready") || states.includes("pending")) return "pending";
  if (states.includes("failed")) return "failed";
  if (states.includes("cancelled")) return "cancelled";
  if (states.includes("blocked")) return "blocked";
  return "completed";
}
function overallLabel(run: RunRecord): string { return run.paused ? "paused" : STATUS_LABEL[runState(run)]; }
function metrics(run: RunRecord) {
  const tasks = Object.values(run.tasks);
  const complete = tasks.filter(task => task.status === "completed").length;
  const running = tasks.filter(task => task.status === "running").length;
  const waiting = tasks.filter(task => task.status === "pending" || task.status === "ready").length;
  const failed = tasks.filter(task => task.status === "failed" || task.status === "blocked").length;
  const tokens = tasks.reduce((sum, task) => sum + (task.usage?.input ?? 0) + (task.usage?.output ?? 0), 0);
  const cachedTokens = tasks.reduce((sum, task) => sum + (task.usage?.cacheRead ?? 0) + (task.usage?.cacheWrite ?? 0), 0);
  const cost = tasks.reduce((sum, task) => sum + (task.usage?.cost ?? 0), 0);
  return { complete, running, waiting, failed, total: run.plan.tasks.length, tokens, cachedTokens, cost };
}
function progressBar(done: number, total: number, width = 18): string {
  const filled = total ? Math.round(width * done / total) : 0;
  return `${"━".repeat(filled)}${"─".repeat(Math.max(0, width - filled))}`;
}
function statusColor(theme: Theme, status: TaskStatus, text: string): string {
  if (status === "completed") return theme.fg("success", text);
  if (status === "failed") return theme.fg("error", text);
  if (status === "blocked" || status === "cancelled") return theme.fg("warning", text);
  if (status === "running") return theme.fg("accent", text);
  return theme.fg("muted", text);
}
function taskPlain(run: RunRecord, id: string): string {
  const definition = run.plan.tasks.find(task => task.id === id)!;
  const task = run.tasks[id] ?? { status: "pending" };
  return `${GLYPH[task.status]} ${definition.title}   ${definition.tier}   ${STATUS_LABEL[task.status]}`;
}
function taskStyled(run: RunRecord, id: string, theme: Theme, selected = false): string {
  const definition = run.plan.tasks.find(task => task.id === id)!;
  const task = run.tasks[id] ?? { status: "pending" };
  const marker = selected ? theme.fg("accent", "▌") : " ";
  const icon = statusColor(theme, task.status, GLYPH[task.status]);
  const title = selected ? theme.bold(definition.title) : definition.title;
  const status = statusColor(theme, task.status, STATUS_LABEL[task.status]);
  return `${marker} ${icon} ${title}  ${theme.fg("dim", definition.role)}  ${theme.fg("muted", definition.tier)}  ${status}  ${theme.fg("dim", taskDuration(task))}`;
}

export function panelText(run: RunRecord, expanded = false): string {
  const now = Date.now();
  const rows = run.plan.tasks.map(definition => {
    const task = run.tasks[definition.id] ?? { status: "pending" };
    const extra = expanded ? ` · ${run.routes[definition.tier] ?? "unrouted"}${task.error ? ` · ${task.error.slice(0, 140)}` : ""}` : "";
    return `${GLYPH[task.status]} ${definition.title.padEnd(18)} ${definition.role.padEnd(10)} ${definition.tier.padEnd(7)} ${taskDuration(task, now)}${extra}`;
  });
  const value = metrics(run);
  return [`Workflow · ${run.plan.goal}`, ...rows, "", `${value.running} running · ${value.complete} complete · ${value.waiting} pending`, `Tokens: ${(value.tokens / 1000).toFixed(1)}k · Cost: $${value.cost.toFixed(2)} · Elapsed: ${duration(now - Date.parse(run.createdAt))}`].join("\n");
}

function concise(text: string, limit = 96): string { return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text; }
export function workflowCallText(args: { goal?: string; tasks?: unknown[] }): string {
  const count = Array.isArray(args.tasks) ? args.tasks.length : 0;
  return `WORKFLOW  ${count} ${count === 1 ? "agent" : "agents"}  ·  ${concise(args.goal?.trim() || "Preparing workflow")}`;
}
export function workflowErrorText(error: { code?: string; message?: string; correction?: string }): string {
  return [`NOT STARTED  ·  ${error.code || "WORKFLOW_ERROR"}`, error.message || "The workflow could not be started.", error.correction ? `Fix: ${error.correction}` : "Review the plan and retry only after correcting the error."].join("\n");
}
export function renderWorkflowCall(args: { goal?: string; tasks?: unknown[] }, theme: Theme): Component {
  return new Text(`${theme.fg("accent", "◆")} ${theme.bold(workflowCallText(args))}`, 0, 0);
}
export function renderWorkflowError(error: { code?: string; message?: string; correction?: string }, theme: Theme): Component {
  const lines = workflowErrorText(error).split("\n");
  return new Text([`${theme.fg("error", "×")} ${theme.bold(theme.fg("error", lines[0]))}`, theme.fg("error", lines[1]), theme.fg("muted", lines[2])].join("\n"), 0, 0);
}
export function renderPanel(run: RunRecord, theme: Theme, expanded: boolean): Component {
  const value = metrics(run);
  if (!value.total) return renderWorkflowError({ code: "EMPTY_WORKFLOW", message: "The workflow contains no tasks." }, theme);
  const state = runState(run);
  const progress = `${theme.fg("success", progressBar(value.complete, value.total))}  ${theme.bold(`${value.complete}/${value.total}`)}  ${value.running ? theme.fg("accent", `${value.running} live`) : statusColor(theme, state, overallLabel(run))}`;
  const important = run.plan.tasks.filter(task => ["running", "failed", "blocked"].includes(run.tasks[task.id]?.status));
  const visible = expanded ? run.plan.tasks : important.slice(0, 4);
  const rows = visible.flatMap(task => { const state = run.tasks[task.id]; return [taskStyled(run, task.id, theme), ...(state?.error ? [`    ${theme.fg(state.status === "failed" ? "error" : "warning", concise(state.error, 150))}`] : [])]; });
  const summary = `${value.waiting ? `${value.waiting} queued  ` : ""}${value.failed ? `${value.failed} issues  ` : ""}${theme.fg("dim", `${(value.tokens / 1000).toFixed(1)}k new${value.cachedTokens ? `  ${(value.cachedTokens / 1000).toFixed(1)}k cached` : ""}  $${value.cost.toFixed(2)}  ${duration(Date.now() - Date.parse(run.createdAt))}`)}`;
  return new Text([progress, ...rows, summary].join("\n"), 0, 0);
}

export function agentRows(run: RunRecord): string[] { return run.plan.tasks.map(task => taskPlain(run, task.id)); }
export function runRows(runs: RunRecord[]): string[] { return runs.map(run => `${GLYPH[runState(run)]} ${run.plan.goal}   ${overallLabel(run)}`); }

class OpaqueShell implements Component {
  private readonly box: Box;
  constructor(private readonly child: Component, theme: Theme) {
    this.box = new Box(2, 1, text => theme.bg("customMessageBg", text));
    this.box.addChild(child);
  }
  render(width: number) { return this.box.render(width); }
  handleInput(data: string) { this.child.handleInput?.(data); }
  invalidate() { this.box.invalidate(); }
  dispose() { (this.child as { dispose?: () => void }).dispose?.(); }
}

export function visibleTranscriptEvents(events: TranscriptEvent[], tools: boolean): TranscriptEvent[] {
  return events.filter(event => {
    if (event.kind === "assistant" && !event.text.trim()) return false;
    if (!tools && (event.kind === "tool-call" || event.kind === "tool-result" || event.hidden)) return false;
    return true;
  });
}
function parseStructured(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try { const value = JSON.parse(trimmed); return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined; } catch { return undefined; }
}
export function summarizeAssistantText(text: string): string {
  const value = parseStructured(text);
  if (!value || typeof value.summary !== "string") return text.trim();
  const details: string[] = [];
  if (Array.isArray(value.findings) && value.findings.length) details.push(`${value.findings.length} ${value.findings.length === 1 ? "finding" : "findings"}`);
  if (Array.isArray(value.changedFiles) && value.changedFiles.length) details.push(`${value.changedFiles.length} files changed`);
  if (Array.isArray(value.tests) && value.tests.length) details.push(`${value.tests.length} ${value.tests.length === 1 ? "test" : "tests"}`);
  if (Array.isArray(value.suggestedTasks) && value.suggestedTasks.length) details.push(`${value.suggestedTasks.length} follow-up tasks`);
  const status = typeof value.status === "string" ? value.status : "complete";
  return [value.summary.trim(), details.length ? `${status} · ${details.join(" · ")}` : status].join("\n");
}
function summarizeBrief(text: string): string {
  const task = text.match(/(?:^|\n)Task:\s*([^\n]+)/)?.[1];
  const prompt = text.match(/(?:^|\n)Task:[^\n]*\n([\s\S]*?)\nAccess:/)?.[1]?.trim();
  return [task, prompt].filter(Boolean).join("\n") || text.trim();
}
function eventLines(event: TranscriptEvent, theme: Theme): string[] {
  const time = event.timestamp ? new Date(event.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "";
  if (event.kind === "assistant") return [`${theme.fg("accent", "PI")} ${theme.fg("dim", time)}`, summarizeAssistantText(event.text), ""];
  if (event.kind === "user") return [`${theme.fg("muted", "BRIEF")} ${theme.fg("dim", time)}`, theme.fg("muted", summarizeBrief(event.text)), ""];
  if (event.kind === "error") return [`${theme.fg("error", "ERROR")} ${theme.fg("dim", time)}`, theme.fg("error", event.text), ""];
  if (event.kind === "status") return [`${theme.fg("warning", "STATUS")} ${theme.fg("dim", time)}  ${event.text}`, ""];
  if (event.kind === "tool-call") {
    const input = parseStructured(event.text);
    const target = typeof input?.path === "string" ? input.path.replace(/^.*?\/(?:Projects|projects)\//, "") : typeof input?.command === "string" ? concise(input.command, 88) : concise(event.text.replace(/\s+/g, " "), 88);
    const range = typeof input?.offset === "number" || typeof input?.limit === "number" ? `  ${input.offset ?? 1}${input.limit ? `+${input.limit}` : ""}` : "";
    return [`${theme.fg("dim", "›")} ${event.tool ? theme.bold(event.tool) : "tool"}  ${theme.fg("muted", target)}${theme.fg("dim", range)}  ${theme.fg("dim", time)}`];
  }
  return [`${theme.fg("dim", "result")} ${event.tool ? theme.bold(event.tool) : ""} ${theme.fg("dim", time)}`, theme.fg("dim", concise(event.text.replace(/\s+/g, " "), 120))];
}

class Browser implements Component {
  private index = 0;
  private transcript = false;
  private summary = false;
  private tools = false;
  private follow = true;
  private readonly timer: NodeJS.Timeout;
  constructor(private run: RunRecord, private theme: Theme, private done: () => void, private refresh: () => RunRecord | undefined, private tui: any, private stop?: (taskId?: string) => Promise<void>) {
    this.timer = setInterval(() => this.tui.requestRender(), 250);
    this.timer.unref();
  }
  dispose() { clearInterval(this.timer); }
  invalidate() {}
  render(width: number) {
    const run = this.refresh() ?? this.run;
    const value = metrics(run);
    const state = runState(run);
    const header = [
      `${statusColor(this.theme, state, GLYPH[state])} ${this.theme.bold("WORKFLOW CONTROL")}`,
      this.theme.fg("toolTitle", run.plan.goal),
      `${this.theme.fg("success", progressBar(value.complete, value.total, Math.min(28, Math.max(12, width - 34))))}  ${this.theme.bold(`${value.complete}/${value.total}`)}  ${value.running ? this.theme.fg("accent", `${value.running} live`) : statusColor(this.theme, state, overallLabel(run))}`,
    ];
    if (!this.transcript && this.summary) {
      const stats = `${this.theme.bold(String(value.running))} live   ${this.theme.bold(String(value.waiting))} queued   ${this.theme.bold(String(value.failed))} issues`;
      return safeLines([...header, "", stats, `${(value.tokens / 1000).toFixed(1)}k new${value.cachedTokens ? `   ${(value.cachedTokens / 1000).toFixed(1)}k cached` : ""}   $${value.cost.toFixed(2)}   ${duration(Date.now() - Date.parse(run.createdAt))}`, "", ...run.plan.tasks.map(task => taskStyled(run, task.id, this.theme)), "", this.theme.fg("dim", "Tab agents  ·  Esc close")], width);
    }
    if (!this.transcript) {
      return safeLines([...header, "", this.theme.fg("dim", "AGENTS"), ...run.plan.tasks.map((task, index) => taskStyled(run, task.id, this.theme, index === this.index)), "", this.theme.fg("dim", "↑↓ navigate  ·  Enter transcript  ·  Tab overview"), this.theme.fg("dim", "x stop agent  ·  X stop workflow  ·  Esc close")], width);
    }
    const definition = run.plan.tasks[this.index];
    const task = run.tasks[definition.id] ?? { status: "pending" };
    const metadata = task.transcript;
    const transcript = loadTranscript(metadata?.path);
    const allEvents = transcript?.events ?? [];
    const toolCount = allEvents.filter(event => event.kind === "tool-call").length;
    const events = visibleTranscriptEvents(allEvents, this.tools);
    const visible = this.follow ? events.slice(-50) : events;
    const conversation = visible.flatMap(event => eventLines(event, this.theme));
    const empty = task.status === "pending" || task.status === "ready"
      ? [this.theme.fg("muted", definition.dependsOn?.length ? `Waiting for ${definition.dependsOn.join(", ")}` : "Queued for the next available worker slot")]
      : [this.theme.fg("warning", "No transcript events have been recorded.")];
    return safeLines([
      `${statusColor(this.theme, task.status, GLYPH[task.status])} ${this.theme.bold(definition.title)}`,
      `${statusColor(this.theme, task.status, STATUS_LABEL[task.status])}  ${this.theme.fg("dim", metadata?.model ?? run.routes[definition.tier] ?? definition.tier)}  ${this.theme.fg("dim", taskDuration(task))}`,
      this.theme.fg("dim", "─".repeat(Math.max(8, Math.min(48, width - 4)))),
      "",
      ...(conversation.length ? conversation : empty),
      "",
      !this.tools && toolCount ? this.theme.fg("dim", `${toolCount} tool calls hidden`) : "",
      this.theme.fg("dim", `Esc agents  ·  Space ${this.follow ? "pause" : "follow"}  ·  T ${this.tools ? "hide activity" : "show activity"}  ·  ${this.follow ? "● live" : "paused"}`),
    ], width);
  }
  handleInput(data: string) {
    const run = this.refresh() ?? this.run;
    if (matchesKey(data, Key.escape)) {
      if (this.transcript) this.transcript = false;
      else this.done();
      this.tui.requestRender();
      return;
    }
    if (!this.transcript) {
      if (matchesKey(data, Key.tab)) { this.summary = !this.summary; this.tui.requestRender(); return; }
      if (data === "r") { this.tui.requestRender(); return; }
      if (data === "x" && this.stop) { void this.stop(run.plan.tasks[this.index]?.id).finally(() => this.tui.requestRender()); return; }
      if (data === "X" && this.stop) { void this.stop().finally(() => this.tui.requestRender()); return; }
      if (matchesKey(data, Key.down) || matchesKey(data, Key.pageDown)) this.index = Math.min(run.plan.tasks.length - 1, this.index + (matchesKey(data, Key.pageDown) ? 10 : 1));
      else if (matchesKey(data, Key.up) || matchesKey(data, Key.pageUp)) this.index = Math.max(0, this.index - (matchesKey(data, Key.pageUp) ? 10 : 1));
      else if (matchesKey(data, Key.home)) this.index = 0;
      else if (matchesKey(data, Key.end)) this.index = Math.max(0, run.plan.tasks.length - 1);
      else if (matchesKey(data, Key.enter)) this.transcript = true;
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, Key.space)) this.follow = !this.follow;
    if (data === "t" || data === "T") this.tools = !this.tools;
    if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.up)) this.follow = false;
    this.tui.requestRender();
  }
}

class MainBrowser implements Component {
  private runs: RunRecord[] | undefined;
  private index = 0;
  private readonly timer: NodeJS.Timeout;
  constructor(private theme: Theme, private done: (run?: RunRecord) => void, private load: () => Promise<RunRecord[]>, private tui: any) {
    this.timer = setInterval(() => this.tui.requestRender(), 250);
    this.timer.unref();
    this.reload();
  }
  private reload() { this.runs = undefined; void this.load().then(runs => { this.runs = runs; this.index = Math.min(this.index, Math.max(0, runs.length - 1)); this.tui.requestRender(); }).catch(() => { this.runs = []; this.tui.requestRender(); }); }
  dispose() { clearInterval(this.timer); }
  invalidate() {}
  render(width: number) {
    const heading = [`${this.theme.fg("accent", "◆")} ${this.theme.bold("WORKFLOWS")}`, this.theme.fg("muted", "Orchestrated agents, live progress, durable results")];
    if (!this.runs) return safeLines([...heading, "", this.theme.fg("accent", "◌ Loading runs…")], width);
    if (!this.runs.length) return safeLines([...heading, "", this.theme.bold("No runs yet"), this.theme.fg("muted", "Ask Pi to use a workflow for a task that benefits from parallel work."), "", this.theme.fg("dim", "/workflows config  ·  tune models and limits"), this.theme.fg("dim", "Esc close")], width);
    const rows = this.runs.map((run, index) => {
      const state = runState(run), value = metrics(run), selected = index === this.index;
      return `${selected ? this.theme.fg("accent", "▌") : " "} ${statusColor(this.theme, state, GLYPH[state])} ${selected ? this.theme.bold(run.plan.goal) : run.plan.goal}  ${this.theme.fg("dim", `${value.complete}/${value.total}`)}  ${statusColor(this.theme, state, overallLabel(run))}`;
    });
    const selected = this.runs[this.index], value = metrics(selected);
    return safeLines([...heading, "", ...rows, "", `${this.theme.fg("success", progressBar(value.complete, value.total))}  ${value.running ? this.theme.fg("accent", `${value.running} live`) : statusColor(this.theme, runState(selected), overallLabel(selected))}`, this.theme.fg("dim", "↑↓ navigate  ·  Enter open  ·  R refresh  ·  Esc close")], width);
  }
  handleInput(data: string) {
    if (matchesKey(data, Key.escape)) { this.done(); return; }
    if (!this.runs) return;
    if (matchesKey(data, Key.down)) this.index = Math.min(this.runs.length - 1, this.index + 1);
    if (matchesKey(data, Key.up)) this.index = Math.max(0, this.index - 1);
    if (matchesKey(data, Key.enter)) this.done(this.runs[this.index]);
    if (data === "r" || data === "R") this.reload();
    this.tui.requestRender();
  }
}

export function openAgentBrowser(ctx: any, run: RunRecord, refresh: () => RunRecord | undefined, stop?: (taskId?: string) => Promise<void>) {
  if (!ctx.hasUI) return false;
  void ctx.ui.custom((tui: any, theme: Theme, _keys: any, done: () => void) => new OpaqueShell(new Browser(run, theme, done, refresh, tui, stop), theme));
  return true;
}
export function openMainWorkflowUI(ctx: any, load: () => Promise<RunRecord[]>, open: (run: RunRecord) => void) {
  if (!ctx.hasUI) return false;
  void ctx.ui.custom((tui: any, theme: Theme, _keys: any, done: (run?: RunRecord) => void) => new OpaqueShell(new MainBrowser(theme, done, load, tui), theme)).then((run: RunRecord | undefined) => { if (run) open(run); });
  return true;
}
