import { isAbsolute, relative, resolve } from "node:path";

const LOCKFILES = new Set(["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb"]);

export interface PathSafetyResult {
  ok: boolean;
  reason: string;
}

interface DangerousPattern {
  pattern: RegExp;
  reason: string;
}

const DANGEROUS_PATTERNS: DangerousPattern[] = [
  // Filesystem destruction.
  { pattern: /(^|[;&|]\s*)rm\s+(?:-[^\s]*r[^\s]*|--recursive)(?:\s|$)/i, reason: "recursive file deletion is blocked" },
  { pattern: /(^|[;&|]\s*)find\b[^\n;&|]*\s-delete(?:\s|$)/i, reason: "bulk find -delete is blocked" },
  { pattern: /\b(?:xargs|parallel)\b[^\n;&|]*\brm\b/i, reason: "bulk deletion through xargs/parallel is blocked" },
  { pattern: /(^|[;&|]\s*)(?:shred|srm|wipefs)\b/i, reason: "secure erase/wipe command is blocked" },
  { pattern: /(^|[;&|]\s*)truncate\s+(?:-s\s*0|--size(?:=|\s+)0)\b/i, reason: "destructive file truncation is blocked" },

  // Disk, filesystem, and machine destruction.
  { pattern: /(^|[;&|]\s*)(?:mkfs(?:\.[\w-]+)?|fdisk|parted|diskutil\s+(?:erase|partition)|zpool\s+destroy)\b/i, reason: "disk/filesystem destruction is blocked" },
  { pattern: /\bdd\b[^\n;&|]*\bof=\s*\/dev\//i, reason: "raw disk overwrite is blocked" },
  { pattern: /(^|[;&|]\s*)(?:shutdown|reboot|halt|poweroff)\b/i, reason: "machine shutdown/reboot is blocked" },
  { pattern: /:\(\)\s*\{\s*:\|:&\s*;\s*\}\s*;\s*:/, reason: "fork bomb is blocked" },

  // Privilege and broad permission mutation.
  { pattern: /(^|[;&|]\s*)sudo\b/i, reason: "sudo is blocked" },
  { pattern: /(^|[;&|]\s*)chmod\s+[^\n;&|]*(?:-R|--recursive|777|a\+rwx)\b/i, reason: "broad permission mutation is blocked" },
  { pattern: /(^|[;&|]\s*)chown\b/i, reason: "ownership mutation is blocked" },

  // Destructive Git operations.
  { pattern: /\bgit\s+reset\s+--hard\b/i, reason: "git reset --hard is blocked" },
  { pattern: /\bgit\s+clean\b[^\n;&|]*-[^\s]*f/i, reason: "git clean with force is blocked" },
  { pattern: /\bgit\s+checkout\s+\.\s*(?:$|[;&|])/i, reason: "discarding the worktree with git checkout is blocked" },
  { pattern: /\bgit\s+checkout\s+--(?:\s|$)/i, reason: "discarding paths with git checkout -- is blocked" },
  { pattern: /\bgit\s+restore\b(?![^\n;&|]*--staged\b)[^\n;&|]+/i, reason: "discarding worktree changes with git restore is blocked" },
  { pattern: /\bgit\s+restore\b[^\n;&|]*--source\b/i, reason: "destructive git restore --source is blocked" },
  { pattern: /\bgit\s+branch\s+-D\b/i, reason: "forced branch deletion is blocked" },
  { pattern: /\bgit\s+stash\s+(?:drop|clear)\b/i, reason: "destructive stash removal is blocked" },
  { pattern: /\bgit\s+rm\b[^\n;&|]*(?:-r|--recursive)\b/i, reason: "recursive git rm is blocked" },
  { pattern: /\bgit\s+reflog\s+expire\b/i, reason: "reflog expiration is blocked" },
  { pattern: /\bgit\s+gc\b[^\n;&|]*--prune(?:=|\s+)now\b/i, reason: "immediate Git object pruning is blocked" },
  { pattern: /\bgit\s+push\b[^\n;&|]*(?:--force(?:-with-lease)?|-f\b|--mirror\b)/i, reason: "forced or mirrored git push is blocked" },

  // Broad process termination. Specific numeric PID termination remains allowed.
  { pattern: /(^|[;&|]\s*)(?:killall|pkill)\b/i, reason: "broad process-name termination is blocked" },
  { pattern: /(^|[;&|]\s*)kill\s+(?:-[^\s]+\s+)?(?:-1|0|\$\(|`|\*)/i, reason: "broad process termination is blocked" },

  // Remote script execution.
  { pattern: /\b(?:curl|wget)\b[^\n]*(?:\||\>\s*\/tmp\/)[^\n]*\b(?:sh|bash|zsh)\b/i, reason: "download-and-execute pipeline is blocked" },
  { pattern: /\b(?:bash|sh|zsh)\s+<\(\s*(?:curl|wget)\b/i, reason: "process-substitution network script is blocked" },
  { pattern: /\beval\s+["']?\$\(\s*(?:curl|wget)\b/i, reason: "evaluating downloaded code is blocked" },

  // Destructive databases, containers, infrastructure, and publishing.
  { pattern: /\b(?:DROP\s+(?:DATABASE|SCHEMA|TABLE)|TRUNCATE\s+(?:TABLE\s+)?)[\s\S]*/i, reason: "destructive SQL operation is blocked" },
  { pattern: /\bterraform\s+destroy\b/i, reason: "terraform destroy is blocked" },
  { pattern: /\bpulumi\s+destroy\b/i, reason: "pulumi destroy is blocked" },
  { pattern: /\bkubectl\s+delete\s+(?:namespace|ns)\b/i, reason: "Kubernetes namespace deletion is blocked" },
  { pattern: /\bdocker\s+(?:system|volume)\s+prune\b/i, reason: "Docker system/volume pruning is blocked" },
  { pattern: /\bdocker\s+compose\s+down\b[^\n;&|]*(?:-v|--volumes)\b/i, reason: "Docker Compose volume deletion is blocked" },
  { pattern: /\b(?:npm|pnpm|yarn)\s+publish\b/i, reason: "package publication is blocked" },
];

export function isProtectedPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  const base = normalized.split("/").at(-1) ?? normalized;

  if (normalized === ".env" || base === ".env") return true;
  if (normalized.startsWith(".env.") || base.startsWith(".env.")) return true;
  if (normalized === ".git" || normalized.startsWith(".git/")) return true;
  if (normalized.includes("/.git/")) return true;
  if (normalized === "node_modules" || normalized.startsWith("node_modules/") || normalized.includes("/node_modules/")) return true;
  if (normalized === "dist" || normalized.startsWith("dist/") || normalized.includes("/dist/")) return true;
  if (normalized === "build" || normalized.startsWith("build/") || normalized.includes("/build/")) return true;
  if (normalized === ".next" || normalized.startsWith(".next/") || normalized.includes("/.next/")) return true;
  if (normalized === "coverage" || normalized.startsWith("coverage/") || normalized.includes("/coverage/")) return true;
  if (normalized === "migrations" || normalized.startsWith("migrations/") || normalized.includes("/migrations/")) return true;
  return LOCKFILES.has(base);
}

export function dangerousCommandReason(command: string): string | null {
  const normalized = command.trim();
  if (!normalized) return null;
  for (const rule of DANGEROUS_PATTERNS) {
    if (rule.pattern.test(normalized)) return rule.reason;
  }
  return null;
}

export function isDangerousCommand(command: string): boolean {
  return dangerousCommandReason(command) !== null;
}

export function isRiskyCommand(command: string): boolean {
  return riskyCommandReason(command) !== null;
}

export function riskyCommandReason(command: string): string | null {
  const lower = command.toLowerCase().trim();
  if (/\b(npm|pnpm|yarn|bun)\s+(i|install|add)\b/.test(lower)) return "package install requires confirmation";
  if (/\bgit\s+push\b/.test(lower)) return "git push requires confirmation";
  if (/\bgh\s+pr\s+create\b/.test(lower)) return "PR creation requires confirmation";
  if (/\b(npm|pnpm|yarn)\s+run\s+.*migrat/.test(lower) || /\b(drizzle|prisma|knex|wrangler\s+d1)\b.*migrat/.test(lower)) return "migration command requires confirmation";
  if (/\b(curl|wget)\b/.test(lower)) return "network command requires confirmation";
  if (/\b(?:docker|podman)\s+(?:rm|rmi|prune)\b/.test(lower)) return "container deletion requires confirmation";
  if (/\bkubectl\s+delete\b/.test(lower)) return "Kubernetes deletion requires confirmation";
  if (/\b(?:rm|unlink|rmdir)\b/.test(lower)) return "file deletion requires confirmation";
  return null;
}

export function isInsideWorkspace(cwd: string, targetPath: string): boolean {
  const resolvedCwd = resolve(cwd);
  const resolvedTarget = resolve(cwd, targetPath);
  const rel = relative(resolvedCwd, isAbsolute(targetPath) ? resolvedTarget : resolvedTarget);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function validateWorkspacePath(cwd: string, targetPath: string, allowOutside: string[] = []): PathSafetyResult {
  if (!targetPath) return { ok: false, reason: "missing path" };
  if (isInsideWorkspace(cwd, targetPath)) return { ok: true, reason: "inside workspace" };
  if (allowOutside.some((allowed) => targetPath.startsWith(allowed))) return { ok: true, reason: "outside workspace allowlisted" };
  return { ok: false, reason: `outside workspace: ${targetPath}` };
}
