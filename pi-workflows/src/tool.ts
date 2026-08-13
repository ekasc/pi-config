import { Value } from "typebox/value";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { PlanSchema, type WorkflowPlan, Tiers } from "./schema.js";
import { authorize } from "./authorization.js";
import { loadConfig, effectiveLimits } from "./config.js";
import { resolveRoutes } from "./models.js";
import { validatePlan } from "./validator.js";
import { createIsolation } from "./isolation.js";
import { newRecord, startRun } from "./engine.js";
import { renderPanel, renderWorkflowCall, renderWorkflowError } from "./ui.js";
import { WorkflowError } from "./errors.js";

export const WORKFLOW_DESCRIPTION = `Run a planned multi-agent workflow.

Call this tool only when the current user explicitly requests workflows, subagents, multiple agents, delegation, fan-out, or equivalent multi-agent orchestration for the current task.

Do not call it merely because the user mentions, discusses, compares, debugs, quotes, or asks a question about workflows. Do not call it when the user rejects or negates workflow use. Every call requires exact authorization evidence quoted from the latest user message.

If a workflow call returns an error, do not retry the same plan unchanged. Correct the reported problem first.`;

function isRun(value: unknown): value is ReturnType<typeof newRecord> {
  return Boolean(value && typeof value === "object" && "plan" in value && "tasks" in value && "runId" in value);
}
function isWorkflowError(value: unknown): value is { code: string; message: string; correction?: string } {
  return Boolean(value && typeof value === "object" && "code" in value && "message" in value);
}

export function registerWorkflowTool(pi: ExtensionAPI, getLatest: () => string | undefined) {
  pi.registerTool({
    name: "workflow",
    label: "Workflow",
    description: WORKFLOW_DESCRIPTION,
    parameters: PlanSchema,
    renderCall(args, theme) {
      return renderWorkflowCall(args, theme);
    },
    renderResult(result, options, theme, context) {
      const details = result.details;
      if (isRun(details)) {
        context.state.run = details;
        return renderPanel(details, theme, options.expanded);
      }
      if (isWorkflowError(details)) return renderWorkflowError(details, theme);
      if (isRun(context.state.run)) return renderPanel(context.state.run, theme, options.expanded);
      return renderWorkflowError({ code: "RESULT_UNAVAILABLE", message: "The workflow returned no valid run state." }, theme);
    },
    async execute(_id, params, signal, onUpdate, ctx) {
      try {
        if (!Value.Check(PlanSchema, params)) throw new WorkflowError("PLAN_INVALID", "Plan does not match strict workflow schema.");
        const plan = params as WorkflowPlan;
        const evidence = authorize(getLatest(), plan.authorization.evidence);
        const config = loadConfig(ctx.cwd);
        const limits = effectiveLimits(config.limits, plan.limits);
        validatePlan(plan, limits, createIsolation(ctx.cwd).safeWritable);
        const routes = resolveRoutes(config, ctx.modelRegistry, [...Tiers]);
        const record = newRecord(ctx, plan, limits, routes, evidence);
        if (ctx.hasUI) ctx.ui.setStatus("workflow", `workflow: 0/${plan.tasks.length}`);
        let lastUpdate = 0;
        const execution = startRun(ctx, record, config, run => {
          const now = Date.now();
          if (ctx.hasUI) {
            const complete = Object.values(run.tasks).filter(task => task.status === "completed").length;
            const running = Object.values(run.tasks).filter(task => task.status === "running").length;
            ctx.ui.setStatus("workflow", `workflow: ${complete}/${run.plan.tasks.length}${running ? ` · ${running} live` : ""}`);
          }
          if (now - lastUpdate >= 150) {
            lastUpdate = now;
            onUpdate?.({ content: [{ type: "text", text: "Workflow running" }], details: run });
          }
        });
        const abort = () => execution.controller.abort();
        signal?.addEventListener("abort", abort, { once: true });
        try {
          const completed = await execution.promise;
          const failed = Object.values(completed.tasks).some(task => task.status === "failed" || task.status === "blocked") || completed.checks.some(check => !check.passed);
          return { content: [{ type: "text", text: failed ? "Workflow finished with issues" : "Workflow finished" }], details: completed, isError: failed };
        } finally {
          signal?.removeEventListener("abort", abort);
          if (ctx.hasUI) ctx.ui.setStatus("workflow", undefined);
        }
      } catch (error) {
        const workflowError = error instanceof WorkflowError ? error : new WorkflowError("TASK_FAILED", error instanceof Error ? error.message : String(error));
        return { content: [{ type: "text", text: `${workflowError.code}: ${workflowError.message}` }], details: workflowError.toJSON(), isError: true };
      }
    },
  });
}
