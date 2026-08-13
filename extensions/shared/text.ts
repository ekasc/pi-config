/**
 * Text and path utilities.
 */

import { createHash } from "node:crypto";

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
}

export function includesAny(text: string, keywords: string[]): boolean {
  const lower = text.toLowerCase();
  return keywords.some((kw) => lower.includes(kw.toLowerCase()));
}

export function globToRegex(glob: string): RegExp {
  let pattern = glob
    .replace(/\./g, "\\.")
    .replace(/\*\*/g, "⟨GLOBSTAR⟩")
    .replace(/\*/g, "[^/]*")
    .replace(/⟨GLOBSTAR⟩/g, ".*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${pattern}$`, "i");
}

export function pathMatchesAny(filePath: string, globs: string[]): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return globs.some((glob) => {
    const regex = globToRegex(glob);
    if (regex.test(normalized)) return true;
    const parts = normalized.split("/");
    for (let i = 0; i < parts.length; i++) {
      const sub = parts.slice(i).join("/");
      if (regex.test(sub)) return true;
    }
    return false;
  });
}

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export function normalizeCommandArgs(args: string): string {
  return args.trim().replace(/\s+/g, " ");
}
