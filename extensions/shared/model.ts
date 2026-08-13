/**
 * Model resolution and switching utilities.
 *
 * Uses Pi's ExtensionAPI.setModel() and ModelRegistry.find() to resolve and switch models.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ModelRef, ModelRouterConfig } from "./types.ts";

/**
 * Resolve a model from the registry by provider/model ID.
 * Returns the Model object if found and has auth configured, otherwise null.
 */
export function resolveModel(
  ctx: ExtensionContext,
  ref: ModelRef
): unknown | null {
  try {
    const model = ctx.modelRegistry.find(ref.provider, ref.model);
    if (!model) return null;
    return model;
  } catch {
    return null;
  }
}

/**
 * Set the current model via Pi's ExtensionAPI.
 * Returns true if successful, false if model not found or no API key.
 */
export async function setModelRef(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  ref: ModelRef,
  reason: string
): Promise<boolean> {
  try {
    const model = ctx.modelRegistry.find(ref.provider, ref.model);
    if (!model) {
      if (ctx.hasUI) {
        ctx.ui.notify(
          `[fusion] model not found: ${ref.provider}/${ref.model}`,
          "warning"
        );
      }
      return false;
    }
    const ok = await pi.setModel(model);
    if (!ok) {
      if (ctx.hasUI) {
        ctx.ui.notify(
          `[fusion] no API key for ${ref.provider}/${ref.model}`,
          "warning"
        );
      }
      return false;
    }
    if (ctx.hasUI) {
      ctx.ui.notify(
        `[fusion] ${reason} -> ${ref.provider}/${ref.model}`,
        "info"
      );
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Try fallback aliases in order when the primary model is unavailable.
 * Returns the alias that was successfully set, or null.
 */
export async function tryFallbacks(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  primaryAlias: string,
  config: ModelRouterConfig
): Promise<string | null> {
  const fallbacks = config.fallbacks[primaryAlias] ?? [];
  for (const fbAlias of fallbacks) {
    const ref = config.models[fbAlias];
    if (!ref) continue;
    const ok = await setModelRef(pi, ctx, ref, `fallback from ${primaryAlias}`);
    if (ok) return fbAlias;
  }
  return null;
}
