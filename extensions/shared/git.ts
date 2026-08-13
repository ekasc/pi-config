/** Git and process utilities. */

import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DiffBundle } from "./types.ts";

export interface ProcessResult {
  stdout: string;
  stderr: string;
  code: number;
  killed: boolean;
}

export async function execFileResult(
  command: string,
  args: string[],
  opts?: { cwd?: string; timeout?: number; input?: string; maxBuffer?: number }
): Promise<ProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: opts?.cwd,
      stdio: [opts?.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      shell: false,
    });
    const maxBuffer = opts?.maxBuffer ?? 5 * 1024 * 1024;
    let stdout = "";
    let stderr = "";
    let killed = false;
    let settled = false;

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      resolve({ stdout: stdout.trim(), stderr: stderr.trim(), code, killed });
    };

    const timer = setTimeout(() => {
      killed = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 1000).unref();
    }, opts?.timeout ?? 15000);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < maxBuffer) stdout += chunk.toString("utf-8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < maxBuffer) stderr += chunk.toString("utf-8");
    });
    child.on("error", (error) => {
      stderr += `${stderr ? "\n" : ""}${error.message}`;
      clearTimeout(timer);
      finish(-1);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish(code ?? -1);
    });

    if (opts?.input !== undefined) child.stdin?.end(opts.input);
  });
}

export async function execFileText(
  command: string,
  args: string[],
  opts?: { cwd?: string; timeout?: number; input?: string; maxBuffer?: number }
): Promise<string> {
  const result = await execFileResult(command, args, opts);
  return [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
}

/** Execute an extension-owned command string through the platform shell. */
export async function execShellResult(
  command: string,
  opts?: { cwd?: string; timeout?: number }
): Promise<ProcessResult> {
  const shell = process.platform === "win32" ? "cmd.exe" : process.env.SHELL || "/bin/sh";
  const args = process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-lc", command];
  return execFileResult(shell, args, opts);
}

export async function execText(
  command: string,
  opts?: { cwd?: string; timeout?: number }
): Promise<string> {
  const result = await execShellResult(command, opts);
  return [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
}

async function git(cwd: string | undefined, args: string[], timeout = 15000): Promise<ProcessResult> {
  return execFileResult("git", args, { cwd, timeout });
}

export async function isGitRepo(cwd?: string): Promise<boolean> {
  const result = await git(cwd, ["rev-parse", "--is-inside-work-tree"]);
  return result.code === 0 && result.stdout === "true";
}

export async function gitStatus(cwd?: string): Promise<string> {
  if (!(await isGitRepo(cwd))) return "";
  return (await git(cwd, ["status", "--short"])).stdout;
}

async function untrackedFiles(cwd?: string): Promise<string[]> {
  if (!(await isGitRepo(cwd))) return [];
  const result = await git(cwd, ["ls-files", "--others", "--exclude-standard"]);
  return result.code === 0 ? result.stdout.split("\n").filter(Boolean) : [];
}

async function trackedChangedFiles(cwd?: string): Promise<string[]> {
  if (!(await isGitRepo(cwd))) return [];
  const head = await git(cwd, ["rev-parse", "--verify", "HEAD"]);
  const args = head.code === 0 ? ["diff", "--name-only", "HEAD", "--"] : ["diff", "--name-only", "--"];
  const result = await git(cwd, args);
  const staged = head.code === 0 ? [] : (await git(cwd, ["diff", "--cached", "--name-only", "--"])).stdout.split("\n").filter(Boolean);
  return [...result.stdout.split("\n").filter(Boolean), ...staged];
}

export async function changedFiles(cwd?: string): Promise<string[]> {
  const [tracked, untracked] = await Promise.all([trackedChangedFiles(cwd), untrackedFiles(cwd)]);
  return [...new Set([...tracked, ...untracked])].sort();
}

function untrackedPatch(path: string, content: string): string {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
  ].join("\n");
}

async function renderUntracked(cwd: string | undefined, paths: string[]): Promise<{ diff: string; stat: string }> {
  const patches: string[] = [];
  const stats: string[] = [];
  for (const path of paths) {
    try {
      const data = await readFile(cwd ? join(cwd, path) : path);
      if (data.length > 250_000 || data.includes(0)) {
        stats.push(`${path} | binary/untracked`);
        continue;
      }
      const content = data.toString("utf-8");
      patches.push(untrackedPatch(path, content));
      stats.push(`${path} | ${content.split(/\r?\n/).length} +`);
    } catch {
      stats.push(`${path} | unreadable/untracked`);
    }
  }
  return { diff: patches.join("\n\n"), stat: stats.join("\n") };
}

export async function diffStat(cwd?: string): Promise<string> {
  return (await diffBundle(cwd)).stat;
}

export async function diffText(cwd?: string): Promise<string> {
  return (await diffBundle(cwd)).diff;
}

export async function diffBundle(cwd?: string): Promise<DiffBundle> {
  if (!(await isGitRepo(cwd))) return { status: "not a git repository", names: [], stat: "", diff: "", untracked: [] };

  const [status, untracked, tracked] = await Promise.all([gitStatus(cwd), untrackedFiles(cwd), trackedChangedFiles(cwd)]);
  const head = await git(cwd, ["rev-parse", "--verify", "HEAD"]);
  const trackedDiff = head.code === 0
    ? await git(cwd, ["diff", "--no-ext-diff", "--binary", "HEAD", "--"], 30000)
    : await git(cwd, ["diff", "--no-ext-diff", "--binary", "--"], 30000);
  const stagedDiff = head.code === 0 ? { stdout: "" } : await git(cwd, ["diff", "--cached", "--no-ext-diff", "--binary", "--"], 30000);
  const trackedStat = head.code === 0
    ? await git(cwd, ["diff", "--stat", "HEAD", "--"])
    : await git(cwd, ["diff", "--stat", "--"]);
  const stagedStat = head.code === 0 ? { stdout: "" } : await git(cwd, ["diff", "--cached", "--stat", "--"]);
  const extra = await renderUntracked(cwd, untracked);

  return {
    status,
    names: [...new Set([...tracked, ...untracked])].sort(),
    stat: [trackedStat.stdout, stagedStat.stdout, extra.stat].filter(Boolean).join("\n"),
    diff: [trackedDiff.stdout, stagedDiff.stdout, extra.diff].filter(Boolean).join("\n\n"),
    untracked,
  };
}
