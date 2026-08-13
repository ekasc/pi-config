/** Configuration and state file utilities. */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";

export async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(path, "utf-8");
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2) + "\n", "utf-8");
}

export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}

export function featureConfigPath(cwd: string, featureName: string): string {
  return join(cwd, ".pi", "features", `${featureName}.json`);
}

export function globalFeatureConfigPaths(featureName: string): string[] {
  const agentDir = resolve(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"));
  return [
    join(agentDir, "features", `${featureName}.json`),
    join(dirname(agentDir), "features", `${featureName}.json`),
  ];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function mergeConfig<T>(base: T, override: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(override)) return (override ?? base) as T;
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    result[key] = isPlainObject(result[key]) && isPlainObject(value)
      ? mergeConfig(result[key], value)
      : value;
  }
  return result as T;
}

export async function loadFeatureConfig<T>(
  cwd: string,
  featureName: string,
  defaults: T,
  projectTrusted: boolean,
): Promise<T> {
  let merged = defaults;
  for (const path of globalFeatureConfigPaths(featureName)) {
    const loaded = await readJson<unknown | null>(path, null);
    if (loaded) merged = mergeConfig(merged, loaded);
  }
  if (projectTrusted) {
    const project = await readJson<unknown | null>(featureConfigPath(cwd, featureName), null);
    if (project) merged = mergeConfig(merged, project);
  }
  return merged;
}

export function statePath(cwd: string, featureName: string, ...parts: string[]): string {
  return join(cwd, ".pi", "state", featureName, ...parts);
}
