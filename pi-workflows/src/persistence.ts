import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { WorkflowPlan } from "./schema.js";
import type { Limits } from "./config.js";
import type { TaskRun } from "./scheduler.js";
import type { CheckResult } from "./checks.js";

export const PERSISTENCE_VERSION = 2;
export interface RunRecord {
  version: number;
  runId: string;
  projectPath: string;
  requestHash: string;
  authorizationEvidence: string;
  plan: WorkflowPlan;
  limits: Limits;
  routes: Record<string, string>;
  tasks: Record<string, TaskRun>;
  cancelled: boolean;
  paused?: boolean;
  createdAt: string;
  updatedAt: string;
  expansionRound: number;
  acceptedExpansion: string[];
  rejectedSuggestions: Array<{ title: string; reason: string }>;
  checks: CheckResult[];
  repairRound: number;
}

const runDirectory = (cwd: string) => path.join(cwd, ".pi", "workflows", "runs");
function atomicWrite(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    const descriptor = fs.openSync(temporary, "w", 0o600);
    try {
      fs.writeFileSync(descriptor, content, "utf8");
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch {}
    throw error;
  }
}
function appendBoundedJournal(file: string, line: string, maxBytes = 512 * 1024): void {
  fs.appendFileSync(file, line, { encoding: "utf8", mode: 0o600 });
  const size = fs.statSync(file).size;
  if (size <= maxBytes) return;
  const content = fs.readFileSync(file, "utf8");
  const lines = content.trimEnd().split("\n");
  let kept = "";
  for (let index = lines.length - 1; index >= 0; index--) {
    const candidate = `${lines[index]}\n${kept}`;
    if (Buffer.byteLength(candidate) > Math.floor(maxBytes * 0.75)) break;
    kept = candidate;
  }
  atomicWrite(file, kept);
}

export function saveRun(record: RunRecord): void {
  record.updatedAt = new Date().toISOString();
  const directory = runDirectory(record.projectPath);
  fs.mkdirSync(directory, { recursive: true });
  atomicWrite(path.join(directory, `${record.runId}.json`), `${JSON.stringify(record, null, 2)}\n`);
  const taskStates = Object.fromEntries(Object.entries(record.tasks).map(([id, task]) => [id, { status: task.status, error: task.error, startedAt: task.startedAt, endedAt: task.endedAt }]));
  appendBoundedJournal(path.join(directory, `${record.runId}.journal.jsonl`), `${JSON.stringify({ at: record.updatedAt, cancelled: record.cancelled, paused: record.paused, tasks: taskStates, checks: record.checks.map(check => ({ command: check.command, passed: check.passed })) })}\n`);
}
export function loadRun(cwd: string, id: string): RunRecord {
  let record: RunRecord;
  try { record = JSON.parse(fs.readFileSync(path.join(runDirectory(cwd), `${id}.json`), "utf8")); }
  catch { throw new Error("corrupt or missing workflow run"); }
  if (record.version !== PERSISTENCE_VERSION || record.projectPath !== cwd || !record.plan || !record.routes || !record.limits) throw new Error("incompatible workflow run");
  return record;
}
export function listRuns(cwd: string): RunRecord[] {
  const directory = runDirectory(cwd);
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => name.endsWith(".json")).flatMap(name => {
    try { return [JSON.parse(fs.readFileSync(path.join(directory, name), "utf8")) as RunRecord]; }
    catch { return []; }
  });
}
