import type { RiskAssessment, RiskLevel } from "./types.ts";
import { includesAny, pathMatchesAny } from "./text.ts";

const SECURITY_WORDS = [
  "auth", "oauth", "session", "jwt", "cookie", "csrf", "xss", "rbac", "permission",
  "secret", "token", "encryption", "payment", "billing", "webhook", "injection", "security",
];
const ARCHITECTURE_WORDS = [
  "architecture", "schema", "migration", "data loss", "race condition", "concurrency",
  "transaction", "distributed", "cache invalidation", "refactor", "breaking change", "api contract",
];
const FRONTEND_WORDS = [
  "frontend", "react", "component", "css", "tailwind", "layout", "responsive", "accessibility",
  "form", "loading state", "error state", "ui", "ux",
];
const TEST_WORDS = ["test", "spec", "regression", "coverage", "failure path", "integration"];
const ROUTINE_WORDS = ["rename", "typo", "format", "lint", "small bug", "boilerplate", "read", "inspect", "find"];

const FRONTEND_PATHS = ["**/*.tsx", "**/*.jsx", "**/*.css", "**/*.scss", "components/**", "app/**", "pages/**", "styles/**", "tailwind.config.*"];
const SECURITY_PATHS = ["**/auth/**", "**/middleware/**", "**/session/**", "**/payments/**", "**/billing/**", "**/*secret*", "**/*token*"];
const TEST_PATHS = ["**/*.test.*", "**/*.spec.*", "test/**", "tests/**", "__tests__/**"];
const DOC_PATHS = ["**/*.md", "docs/**", "README*", "LICENSE*"];
const CODE_PATHS = ["**/*.ts", "**/*.tsx", "**/*.js", "**/*.jsx", "**/*.go", "**/*.rs", "**/*.py", "**/*.java", "**/*.cs", "**/*.sql", "**/*.sh"];

function hasPath(paths: string[], patterns: string[]): boolean {
  return paths.some((path) => pathMatchesAny(path, patterns));
}

function levelFor(score: number): RiskLevel {
  if (score >= 7) return "high";
  if (score >= 3) return "medium";
  return "low";
}

export function assessRisk(prompt: string, paths: string[] = [], failureCount = 0): RiskAssessment {
  const text = prompt.toLowerCase();
  const categories = new Set<string>();
  const reasons: string[] = [];
  let score = 0;

  const security = includesAny(text, SECURITY_WORDS) || hasPath(paths, SECURITY_PATHS);
  const architecture = includesAny(text, ARCHITECTURE_WORDS) || paths.some((path) => /migration|schema|infra|terraform|docker|k8s/i.test(path));
  const frontend = includesAny(text, FRONTEND_WORDS) || hasPath(paths, FRONTEND_PATHS);
  const tests = includesAny(text, TEST_WORDS) || hasPath(paths, TEST_PATHS);
  const codeChanged = hasPath(paths, CODE_PATHS);
  const docsOnly = paths.length > 0 && paths.every((path) => pathMatchesAny(path, DOC_PATHS));
  const routine = includesAny(text, ROUTINE_WORDS) && !security && !architecture;

  if (security) {
    score += 5;
    categories.add("security");
    reasons.push("security-sensitive surface");
  }
  if (architecture) {
    score += 4;
    categories.add("architecture");
    reasons.push("cross-cutting or data-model change");
  }
  if (frontend) {
    score += 2;
    categories.add("frontend");
    reasons.push("frontend behavior or presentation");
  }
  if (tests) categories.add("tests");
  if (codeChanged) {
    score += 1;
    categories.add("code");
  }
  if (docsOnly) {
    score = Math.max(0, score - 3);
    categories.add("docs");
    reasons.push("documentation-only change");
  }
  if (prompt.length > 500) {
    score += 1;
    reasons.push("large task description");
  }
  if (/multiple|across|end[- ]to[- ]end|migrate|rewrite|redesign|implement.+and.+test/i.test(text)) {
    score += 2;
    reasons.push("multi-part task");
  }
  if (failureCount > 0) {
    score += Math.min(3, failureCount * 2);
    categories.add("recovery");
    reasons.push(`${failureCount} prior failed task${failureCount === 1 ? "" : "s"}`);
  }
  if (routine) score = Math.max(0, score - 1);

  const level = levelFor(score);
  const recommendedAlias = security || architecture || failureCount > 0
    ? "gpt"
    : frontend
      ? "m3"
      : "deepseek";

  const auditors = new Set<string>();
  if (codeChanged && !docsOnly) auditors.add("correctness");
  if (security) auditors.add("security");
  if (frontend) auditors.add("frontend");
  if (codeChanged && (tests || level !== "low" || !routine)) auditors.add("tests");

  return {
    score,
    level,
    categories: [...categories],
    reasons: reasons.length ? reasons : ["routine scoped task"],
    recommendedAlias,
    needsPlan: level !== "low" || architecture || security,
    needsFinalReview: level === "high" || architecture || security,
    auditors: [...auditors],
    codeChanged,
    docsOnly,
    testRelevant: codeChanged && !docsOnly,
  };
}
