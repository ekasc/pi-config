import type { WorkflowPlan, WorkflowTask, WorkerResult } from "./schema.js";
import type { Limits } from "./config.js";
import { WorkflowError } from "./errors.js";
import { emptyUsage, type Usage } from "./usage.js";
import type { TranscriptMetadata } from "./transcripts.js";

export type TaskStatus = "pending" | "ready" | "running" | "completed" | "failed" | "blocked" | "cancelled";
export interface TaskRun {
  status: TaskStatus;
  result?: WorkerResult;
  error?: string;
  usage?: Usage;
  startedAt?: string;
  endedAt?: string;
  transcript?: Omit<TranscriptMetadata, "events" | "result" | "usage" | "state"> & { state?: TranscriptMetadata["state"] };
}
export type Worker = (task: WorkflowTask, deps: WorkerResult[], signal: AbortSignal) => Promise<{ result: WorkerResult; usage: Usage; transcript?: TranscriptMetadata }>;

export class Scheduler {
  readonly state: Record<string, TaskRun>;
  readonly controller = new AbortController();
  private readonly taskControllers = new Map<string, AbortController>();
  private readonly running = new Map<string, Promise<void>>();
  private paused = false;
  private wakeResolver?: () => void;
  usage = emptyUsage();

  constructor(
    readonly plan: WorkflowPlan,
    readonly limits: Limits,
    readonly worker: Worker,
    readonly update?: () => void,
    initial?: Record<string, TaskRun>,
  ) {
    this.state = Object.fromEntries(plan.tasks.map(task => [task.id, initial?.[task.id] ?? { status: "pending" }]));
  }

  pause(): void { this.paused = true; this.update?.(); }
  resume(): void { this.paused = false; this.wake(); this.update?.(); }
  get isPaused(): boolean { return this.paused; }
  private wake(): void { this.wakeResolver?.(); this.wakeResolver = undefined; }
  private waitForWake(): Promise<void> { return new Promise(resolve => { this.wakeResolver = resolve; }); }

  async cancel(taskId?: string): Promise<void> {
    if (taskId) {
      const task = this.state[taskId];
      if (!task) throw new Error(`Unknown workflow task: ${taskId}`);
      if (task.status === "pending" || task.status === "ready") task.status = "cancelled";
      this.taskControllers.get(taskId)?.abort();
      this.update?.();
      await this.running.get(taskId)?.catch(() => undefined);
      return;
    }

    this.controller.abort();
    this.wake();
    for (const controller of this.taskControllers.values()) controller.abort();
    for (const task of Object.values(this.state)) {
      if (task.status === "pending" || task.status === "ready") task.status = "cancelled";
    }
    this.update?.();
    await Promise.allSettled([...this.running.values()]);
  }

  async run(): Promise<Record<string, TaskRun>> {
    while (true) {
      this.promotePendingTasks();
      this.startReadyTasks();
      this.update?.();

      if (!this.running.size) {
        if (this.paused && !this.controller.signal.aborted) { await this.waitForWake(); continue; }
        if (!this.plan.tasks.some(task => ["pending", "ready"].includes(this.state[task.id].status))) break;
        if (this.controller.signal.aborted) break;
        throw new Error("scheduler made no progress");
      }
      await Promise.race(this.running.values());
    }
    return this.state;
  }

  private promotePendingTasks(): void {
    for (const task of this.plan.tasks) {
      const state = this.state[task.id];
      if (state.status !== "pending") continue;
      const dependencies = task.dependsOn.map(id => this.state[id].status);
      if (dependencies.some(status => status === "failed" || status === "blocked" || status === "cancelled")) state.status = "blocked";
      else if (dependencies.every(status => status === "completed")) state.status = "ready";
    }
  }

  private startReadyTasks(): void {
    if (this.paused) return;
    for (const task of this.plan.tasks.filter(candidate => this.state[candidate.id].status === "ready")) {
      if (this.running.size >= this.limits.maxConcurrency || this.controller.signal.aborted) break;
      const writerRunning = [...this.running.keys()].some(id => this.plan.tasks.find(candidate => candidate.id === id)?.access === "write");
      if ((task.access === "write" && this.running.size > 0) || (task.access === "read" && writerRunning)) continue;

      const controller = new AbortController();
      const abortFromRun = () => controller.abort();
      this.controller.signal.addEventListener("abort", abortFromRun, { once: true });
      this.taskControllers.set(task.id, controller);
      this.state[task.id] = { ...this.state[task.id], status: "running", startedAt: new Date().toISOString() };
      const execution = this.execute(task, controller)
        .finally(() => {
          this.controller.signal.removeEventListener("abort", abortFromRun);
          this.taskControllers.delete(task.id);
          this.running.delete(task.id);
        });
      this.running.set(task.id, execution);
    }
  }

  private async execute(task: WorkflowTask, controller: AbortController): Promise<void> {
    let timeout: NodeJS.Timeout | undefined;
    try {
      const dependencies = task.dependsOn.map(id => this.state[id].result!).filter(Boolean);
      const timeoutMs = Math.min(task.timeoutMs ?? this.limits.defaultTimeoutMs, this.limits.defaultTimeoutMs);
      const timeoutFailure = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          reject(new WorkflowError("TASK_TIMEOUT", "Task timed out", task.id));
        }, timeoutMs);
        timeout.unref();
      });
      const workerExecution = this.worker(task, dependencies, controller.signal);
      let result: Awaited<ReturnType<Worker>>;
      try {
        result = await Promise.race([workerExecution, timeoutFailure]);
      } catch (error) {
        if (error instanceof WorkflowError && error.code === "TASK_TIMEOUT") await workerExecution.catch(() => undefined);
        throw error;
      }
      this.usage = {
        ...this.usage,
        input: this.usage.input + result.usage.input,
        output: this.usage.output + result.usage.output,
        cacheRead: this.usage.cacheRead + result.usage.cacheRead,
        cacheWrite: this.usage.cacheWrite + result.usage.cacheWrite,
        cost: this.usage.cost + result.usage.cost,
        durationMs: this.usage.durationMs + result.usage.durationMs,
      };
      this.state[task.id] = {
        status: result.result.status === "completed" ? "completed" : "failed",
        result: result.result,
        usage: result.usage,
        endedAt: new Date().toISOString(),
        transcript: result.transcript ? {
          taskId: result.transcript.taskId,
          path: result.transcript.path,
          sessionId: result.transcript.sessionId,
          sessionFile: result.transcript.sessionFile,
          model: result.transcript.model,
          tier: result.transcript.tier,
          state: result.transcript.state,
        } : this.state[task.id].transcript,
      };
    } catch (error) {
      this.state[task.id] = {
        ...this.state[task.id],
        status: controller.signal.aborted && !(error instanceof WorkflowError && error.code === "TASK_TIMEOUT") ? "cancelled" : "failed",
        error: error instanceof Error ? error.message : String(error),
        endedAt: new Date().toISOString(),
      };
    } finally {
      if (timeout) clearTimeout(timeout);
      this.update?.();
    }
  }
}
