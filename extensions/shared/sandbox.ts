import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { statePath } from "./config.ts";
import { execShellResult } from "./git.ts";
import { dangerousCommandReason, riskyCommandReason, validateWorkspacePath, isProtectedPath } from "./safety.ts";
import type { GuardrailDecision, GuardrailLogEntry, GuardrailsConfig } from "./types.ts";

export interface SandboxDecisionResult {
  decision: GuardrailDecision;
  reason: string;
}

export interface SandboxCommandResult {
  allowed: boolean;
  confirmed: boolean;
  output: string;
  exitCode: number;
  decision: SandboxDecisionResult;
}

export function validateCommand(command: string, config: GuardrailsConfig): SandboxDecisionResult {
  if (!config.enabled) return { decision: "allow", reason: "guardrails disabled" };
  const dangerousReason = dangerousCommandReason(command);
  if (config.sandbox.blockDangerousCommands && dangerousReason) {
    return { decision: "block", reason: dangerousReason };
  }
  const riskyReason = riskyCommandReason(command);
  if (config.sandbox.confirmRiskyCommands && riskyReason) {
    return { decision: "confirm", reason: riskyReason };
  }
  return { decision: "allow", reason: "command allowed" };
}

export function validatePath(path: string, mode: "read" | "write", cwd: string, config: GuardrailsConfig): SandboxDecisionResult {
  if (!config.enabled) return { decision: "allow", reason: "guardrails disabled" };
  const allowOutside = mode === "read" ? config.allowedReadOutsideWorkspace : config.allowedWriteOutsideWorkspace;
  if (config.sandbox.enforceWorkspaceBoundary) {
    const boundary = validateWorkspacePath(cwd, path, allowOutside);
    if (!boundary.ok) return { decision: "block", reason: boundary.reason };
  }
  if (mode === "read" && config.sandbox.blockProtectedReads && isProtectedPath(path)) {
    return { decision: "block", reason: `protected read blocked: ${path}` };
  }
  if (mode === "write" && config.sandbox.blockProtectedWrites && isProtectedPath(path)) {
    return { decision: "block", reason: `protected write blocked: ${path}` };
  }
  return { decision: "allow", reason: `${mode} allowed` };
}

export async function logGuardrailDecision(cwd: string, config: GuardrailsConfig, entry: GuardrailLogEntry): Promise<void> {
  if (!config.sandbox.logDecisions) return;
  const path = statePath(cwd, "guardrails", "decisions.jsonl");
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, JSON.stringify(entry) + "\n", "utf-8");
}

export type ConfirmationResult = "allow" | "session" | "deny";

export async function confirmDecision(ctx: ExtensionContext, decision: SandboxDecisionResult, options?: [string, string, string]): Promise<ConfirmationResult> {
  if (decision.decision !== "confirm") return decision.decision === "allow" ? "allow" : "deny";
  if (!ctx.hasUI) return "deny";
  if (options) {
    const choice = await ctx.ui.select("Sandbox confirmation required", options);
    if (choice === options[0]) return "allow";
    if (choice === options[1]) return "session";
    return "deny";
  }
  return await ctx.ui.confirm("Sandbox confirmation required", `${decision.reason}\n\nAllow this action?`) ? "allow" : "deny";
}

export async function runSandboxedCommand(command: string, ctx: ExtensionContext, config: GuardrailsConfig, opts?: { timeout?: number }): Promise<SandboxCommandResult> {
  const decision = validateCommand(command, config);
  let confirmed = false;
  if (decision.decision === "block") {
    await logGuardrailDecision(ctx.cwd, config, { at: new Date().toISOString(), decision: "block", toolName: "extension.exec", reason: decision.reason, detail: { command } }).catch(() => undefined);
    return { allowed: false, confirmed, output: `BLOCKED: ${decision.reason}`, exitCode: -1, decision };
  }
  if (decision.decision === "confirm") {
    confirmed = await confirmDecision(ctx, decision) === "allow";
    if (!confirmed) {
      await logGuardrailDecision(ctx.cwd, config, { at: new Date().toISOString(), decision: "block", toolName: "extension.exec", reason: `${decision.reason}; confirmation denied or unavailable`, detail: { command } }).catch(() => undefined);
      return { allowed: false, confirmed, output: `BLOCKED: ${decision.reason}; confirmation denied or unavailable`, exitCode: -1, decision };
    }
  }
  await logGuardrailDecision(ctx.cwd, config, { at: new Date().toISOString(), decision: decision.decision, toolName: "extension.exec", reason: decision.reason, detail: { command, confirmed } }).catch(() => undefined);
  const result = await execShellResult(command, { cwd: ctx.cwd, timeout: opts?.timeout });
  const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
  return { allowed: true, confirmed, output, exitCode: result.code, decision };
}

export function guardrailsSelfTest(config: GuardrailsConfig): Array<{ name: string; pass: boolean; detail: string }> {
  const cases: Array<[string, boolean, string]> = [
    ["rm -rf .", true, "destructive rm blocked"],
    ["git checkout .", true, "worktree discard blocked"],
    ["git restore .", true, "restore discard blocked"],
    ["sudo whoami", true, "sudo blocked"],
    ["pnpm install", false, "package install confirm"],
    ["git push", false, "git push confirm"],
  ];
  return [
    ...cases.map(([command, shouldBlock, name]) => {
      const result = validateCommand(command, config);
      return { name, pass: shouldBlock ? result.decision === "block" : result.decision === "confirm", detail: `${command} -> ${result.decision}: ${result.reason}` };
    }),
    { name: "protected env write blocked", pass: validatePath(".env", "write", "/repo", config).decision === "block", detail: ".env write" },
    { name: "outside workspace write blocked", pass: validatePath("../outside", "write", "/repo", config).decision === "block", detail: "../outside write" },
    { name: "normal source write allowed", pass: validatePath("src/index.ts", "write", "/repo", config).decision === "allow", detail: "src/index.ts write" },
  ];
}
