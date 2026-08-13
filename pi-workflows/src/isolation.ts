import fs from "node:fs";
import path from "node:path";

export interface Isolation { before(): string[]; after(before: string[]): string[]; safeWritable: boolean }

const RUNTIME_DIRECTORIES = new Set([".pi/state", ".pi/workflows", ".pi/sessions", ".pi/threads"]);
function normalized(value: string) { return value.split(path.sep).join("/"); }
function ignoredDirectory(relative: string) {
  const value = normalized(relative);
  return value === ".git" || value.startsWith(".git/") || value === "node_modules" || value.startsWith("node_modules/") || [...RUNTIME_DIRECTORIES].some(directory => value === directory || value.startsWith(`${directory}/`));
}
function snapshot(root: string, output: string[] = [], relative = ""): string[] {
  for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
    const child = path.join(relative, entry.name);
    if (entry.isDirectory()) {
      if (!ignoredDirectory(child)) snapshot(root, output, child);
      continue;
    }
    const stat = fs.statSync(path.join(root, child));
    output.push(`${normalized(child)}\0${stat.mtimeMs}\0${stat.size}`);
  }
  return output.sort();
}
function toMap(values: string[]) {
  const result = new Map<string, string>();
  for (const value of values) {
    const separator = value.indexOf("\0");
    result.set(separator < 0 ? value : value.slice(0, separator), value);
  }
  return result;
}

export function createIsolation(cwd: string): Isolation {
  return {
    safeWritable: fs.existsSync(cwd) && fs.statSync(cwd).isDirectory(),
    before: () => snapshot(cwd),
    after: before => {
      const previous = toMap(before), current = toMap(snapshot(cwd));
      const paths = new Set([...previous.keys(), ...current.keys()]);
      return [...paths].filter(file => previous.get(file) !== current.get(file)).sort();
    },
  };
}
