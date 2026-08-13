import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { featureConfigPath, loadFeatureConfig, writeJson } from "../shared/config.ts";
import { confirmDecision, guardrailsSelfTest, logGuardrailDecision, validateCommand, validatePath } from "../shared/sandbox.ts";
import type { GuardrailDecision, GuardrailsConfig } from "../shared/types.ts";

const FEATURE_NAME = "guardrails";
const sessionAllows = new Set<string>();

export function defaultGuardrailsConfig(): GuardrailsConfig {
  return {
    enabled: true,
    yoloMode: {
      enabled: false,
      bypassConfirmations: true,
      bypassBlocks: false,
    },
    permissions: {
      allowForSession: true,
    },
    sandbox: {
      enforceWorkspaceBoundary: true,
      blockProtectedReads: false,
      blockProtectedWrites: true,
      blockDangerousCommands: true,
      confirmRiskyCommands: true,
      confirmPackageInstalls: true,
      confirmNetworkScripts: true,
      confirmGitPush: true,
      confirmPrCreation: true,
      confirmMigrations: true,
      logDecisions: true,
    },
    allowedReadOutsideWorkspace: [],
    allowedWriteOutsideWorkspace: [],
  };
}

export function commandDecision(command: string, config: GuardrailsConfig): { decision: GuardrailDecision; reason: string } {
  return validateCommand(command, config);
}

export function pathDecision(path: string, mode: "read" | "write", cwd: string, config: GuardrailsConfig): { decision: GuardrailDecision; reason: string } {
  return validatePath(path, mode, cwd, config);
}

function eventPath(event: ToolCallEvent): string | null {
  const input = event.input as Record<string, unknown>;
  const value = input.path ?? input.filePath ?? input.pattern;
  return typeof value === "string" ? value : null;
}

async function handleDecision(ctx: ExtensionContext, config: GuardrailsConfig, toolName: string, decision: { decision: GuardrailDecision; reason: string }, detail?: unknown) {
  await logGuardrailDecision(ctx.cwd, config, { at: new Date().toISOString(), toolName, decision: decision.decision, reason: decision.reason, detail }).catch(() => undefined);
  if (decision.decision === "allow") return undefined;

  if (config.yoloMode?.enabled) {
    if (decision.decision === "confirm" && config.yoloMode.bypassConfirmations) return undefined;
    if (decision.decision === "block" && config.yoloMode.bypassBlocks) return undefined;
  }

  if (decision.decision === "block") return { block: true, reason: decision.reason };

  const sessionKey = permissionSessionKey(toolName, decision.reason, detail);
  if (config.permissions?.allowForSession && sessionAllows.has(sessionKey)) return undefined;

  const result = await confirmDecision(ctx, decision, config.permissions?.allowForSession ? ["Allow once", "Allow for session", "Deny"] : undefined);
  if (result === "session") {
    sessionAllows.add(sessionKey);
    ctx.ui.notify(`[guardrails] allowed for session: ${decision.reason}`, "info");
    return undefined;
  }
  if (result === "allow") return undefined;
  return { block: true, reason: `user denied: ${decision.reason}` };
}

function permissionSessionKey(toolName: string, reason: string, _detail?: unknown): string {
  // "Allow for session" grants the risk category, not one byte-identical
  // command. Including the command/path detail made every variation prompt
  // again (for example, each different `npm install <package>` invocation).
  return `${toolName}:${reason}`;
}

export default function (pi: ExtensionAPI) {
  let config: GuardrailsConfig | null = null;

  async function loadConfig(ctx: ExtensionContext): Promise<GuardrailsConfig> {
    return loadFeatureConfig(ctx.cwd, FEATURE_NAME, defaultGuardrailsConfig(), ctx.isProjectTrusted());
  }

  pi.on("user_bash", async (event, ctx) => {
    if (!config) config = await loadConfig(ctx);
    if (!config.enabled) return;
    const decision = commandDecision(event.command, config);
    await logGuardrailDecision(ctx.cwd, config, {
      at: new Date().toISOString(),
      toolName: "user_bash",
      decision: decision.decision,
      reason: decision.reason,
      detail: { command: event.command },
    }).catch(() => undefined);
    if (decision.decision === "allow") return;
    if (config.yoloMode?.enabled) {
      if (decision.decision === "confirm" && config.yoloMode.bypassConfirmations) return;
      if (decision.decision === "block" && config.yoloMode.bypassBlocks) return;
    }
    if (decision.decision === "confirm") {
      const sessionKey = permissionSessionKey("user_bash", decision.reason, { command: event.command });
      if (config.permissions?.allowForSession && sessionAllows.has(sessionKey)) return;
      const result = await confirmDecision(ctx, decision, config.permissions?.allowForSession ? ["Allow once", "Allow for session", "Deny"] : undefined);
      if (result === "allow") return;
      if (result === "session") {
        sessionAllows.add(sessionKey);
        ctx.ui.notify(`[guardrails] allowed for session: ${decision.reason}`, "info");
        return;
      }
    }
    return {
      result: {
        output: `BLOCKED: ${decision.reason}`,
        exitCode: 126,
        cancelled: false,
        truncated: false,
      },
    };
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!config) config = await loadConfig(ctx);
    if (!config.enabled) return;

    if (event.toolName === "bash") {
      const command = ((event.input as Record<string, unknown>).command as string | undefined) ?? "";
      return handleDecision(ctx, config, event.toolName, commandDecision(command, config), { command });
    }

    if (["read", "grep", "find", "ls"].includes(event.toolName)) {
      const path = eventPath(event);
      if (!path) return;
      return handleDecision(ctx, config, event.toolName, pathDecision(path, "read", ctx.cwd, config), { path });
    }

    if (["edit", "write"].includes(event.toolName)) {
      const path = eventPath(event);
      if (!path) return { block: true, reason: "write/edit missing path" };
      return handleDecision(ctx, config, event.toolName, pathDecision(path, "write", ctx.cwd, config), { path });
    }
  });

  pi.registerCommand("guardrails", {
    description: "Guardrails - workspace sandbox and safety gates",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      if (!config) config = await loadConfig(ctx);
      const sub = args.trim().toLowerCase();
      if (sub === "on" || sub === "off") {
        config = { ...config, enabled: sub === "on" };
        await writeJson(featureConfigPath(ctx.cwd, FEATURE_NAME), config);
        ctx.ui.notify(`[guardrails] ${config.enabled ? "enabled" : "disabled"}`, "info");
        return;
      }
      if (sub === "test") {
        const results = guardrailsSelfTest(config);
        const passed = results.filter((result) => result.pass).length;
        ctx.ui.notify([
          `[guardrails test] ${passed}/${results.length} passed`,
          ...results.map((result) => `${result.pass ? "PASS" : "FAIL"}: ${result.name} (${result.detail})`),
        ].join("\n"), passed === results.length ? "info" : "warning");
        return;
      }
      ctx.ui.notify([
        `[guardrails] ${config.enabled ? "enabled" : "disabled"}`,
        `Workspace boundary: ${config.sandbox.enforceWorkspaceBoundary ? "on" : "off"}`,
        `Protected writes: ${config.sandbox.blockProtectedWrites ? "blocked" : "allowed"}`,
        `YOLO mode: ${config.yoloMode?.enabled ? "on" : "off"}`,
        `Allow-for-session prompts: ${config.permissions?.allowForSession ? "on" : "off"}`,
        `Session permissions: ${sessionAllows.size}`,
        `Dangerous commands: ${config.sandbox.blockDangerousCommands ? "blocked" : "allowed"}`,
        `Risky commands: ${config.sandbox.confirmRiskyCommands ? "confirm" : "allowed"}`,
      ].join("\n"), "info");
    },
  });

  pi.registerCommand("yolo", {
    description: "YOLO mode - bypass guardrail prompts for this config",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      if (!config) config = await loadConfig(ctx);
      const sub = args.trim().toLowerCase();
      const yoloMode = config.yoloMode ?? { enabled: false, bypassConfirmations: true, bypassBlocks: false };
      if (sub === "on" || sub === "off") {
        config = { ...config, yoloMode: { ...yoloMode, enabled: sub === "on" } };
        await writeJson(featureConfigPath(ctx.cwd, FEATURE_NAME), config);
        ctx.ui.notify(`[yolo] ${config.yoloMode?.enabled ? "enabled" : "disabled"}`, config.yoloMode?.enabled ? "warning" : "info");
        return;
      }
      ctx.ui.notify([
        `[yolo] ${yoloMode.enabled ? "enabled" : "disabled"}`,
        `Bypass confirmations: ${yoloMode.bypassConfirmations ? "yes" : "no"}`,
        `Bypass hard blocks: ${yoloMode.bypassBlocks ? "yes" : "no"}`,
      ].join("\n"), yoloMode.enabled ? "warning" : "info");
    },
  });

  pi.registerCommand("sandbox", {
    description: "Sandbox status",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      if (!config) config = await loadConfig(ctx);
      ctx.ui.notify([
        "[sandbox] software guardrail sandbox active",
        `Root: ${ctx.cwd}`,
        `Boundary: ${config.sandbox.enforceWorkspaceBoundary ? "workspace-only" : "not enforced"}`,
        "Note: this is not an OS/container sandbox.",
      ].join("\n"), "info");
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    config = await loadConfig(ctx);
    if (config.enabled && ctx.hasUI) ctx.ui.setStatus("guardrails", "sandbox:on");
  });
}
