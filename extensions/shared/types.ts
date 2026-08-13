export interface ModelRef {
  provider: string;
  model: string;
  thinking: string;
}

export type RiskLevel = "low" | "medium" | "high";

export interface RiskAssessment {
  score: number;
  level: RiskLevel;
  categories: string[];
  reasons: string[];
  recommendedAlias: string;
  needsPlan: boolean;
  needsFinalReview: boolean;
  auditors: string[];
  codeChanged: boolean;
  docsOnly: boolean;
  testRelevant: boolean;
}

export interface RouteMatch {
  failureCountAtLeast?: number;
  phaseAny?: string[];
  keywordsAny?: string[];
  pathsAny?: string[];
  riskLevelAny?: RiskLevel[];
  categoriesAny?: string[];
}

export interface Route {
  name: string;
  priority: number;
  alias: string;
  match: RouteMatch;
}

export interface PromptRouterConfig {
  enabled: boolean;
  defaultAlias: string;
  routeEvery: string;
  ignoreExtensionPrompts?: boolean;
  models: Record<string, ModelRef>;
  routes: Route[];
  fallbacks: Record<string, string[]>;
}

export type ModelRouterConfig = PromptRouterConfig;

export interface RouterSignals {
  phase: string;
  lastPrompt: string;
  lastToolName: string;
  lastToolResult: string;
  filesRead: string[];
  filesEdited: string[];
  changedFiles: string[];
  failureCount: number;
  currentAlias: string;
  risk?: RiskAssessment;
}

export interface RouterState {
  enabled: boolean;
  currentAlias: string;
  lastRule: string;
  lastReason: string;
  failureCount: number;
  risk?: RiskAssessment;
  updatedAt: string;
}

export interface DispatchTrigger {
  onAgentEnd: boolean;
  onlyWhenFilesChanged: boolean;
  ignoreExtensionInjectedMessages: boolean;
}

export interface DispatchLimits {
  maxRounds: number;
  maxFixLoops: number;
  maxParallelAuditors: number;
  stopWhenSameFindingRepeats: boolean;
}

export interface DispatchVerification {
  commands: string[];
  continueOnFailure: boolean;
}

export interface DispatchSelection {
  conditional: boolean;
  skipDocsOnly: boolean;
  alwaysRunCorrectnessForCode: boolean;
}

export interface AuditorDef {
  name: string;
  model: ModelRef;
  tools: string[];
  blocking: boolean;
  canEdit: boolean;
  prompt: string;
  categories?: string[];
  alwaysForCode?: boolean;
  escalationModel?: ModelRef;
  escalationCategories?: string[];
  escalateAt?: RiskLevel;
}

export interface DispatchFixer {
  enabled: boolean;
  instruction: string;
}

export interface DispatchFixPolicy {
  fixBlocking: boolean;
  fixImportant: boolean;
  fixSuggestions: boolean;
}

export interface DispatchPR {
  enabled: boolean;
  requiresConfirmation: boolean;
  branchPrefix: string;
  bodyFile: string;
  commands: Record<string, string>;
}

export interface AutoDispatchConfig {
  enabled: boolean;
  trigger: DispatchTrigger;
  limits: DispatchLimits;
  verification: DispatchVerification;
  selection: DispatchSelection;
  auditors: AuditorDef[];
  fixer: DispatchFixer;
  fixPolicy: DispatchFixPolicy;
  pr: DispatchPR;
}

export interface AuditSummary {
  verdict: "PASS" | "FAIL";
  blocking_findings: unknown[];
  important_findings: unknown[];
  suggestions: unknown[];
  footer_missing?: boolean;
  parse_error?: string;
}

export interface DispatchRoundState {
  round: number;
  verificationOutput: string;
  auditResults: Record<string, string>;
  auditSummaries: Record<string, AuditSummary>;
  blocking: boolean;
  findingsHash: string;
  diffHash: string;
  selectedAuditors: string[];
  risk: RiskAssessment;
  timestamp: string;
}

export interface DispatchState {
  running: boolean;
  taskKey: string;
  round: number;
  fixLoops: number;
  lastFindingsHash: string;
  lastDiffHash: string;
  passed: boolean;
  rounds: DispatchRoundState[];
}

export type GoalStatus =
  | "planning"
  | "executing"
  | "verifying"
  | "blocked"
  | "complete"
  | "cancelled"
  | "paused";

export interface GoalLogEntry {
  at: string;
  event: string;
  details: Record<string, unknown>;
}

export interface GoalState {
  active: boolean;
  paused: boolean;
  objective: string;
  slug: string;
  status: GoalStatus;
  currentStep: string;
  turnCount?: number;
  maxTurnsReached?: boolean;
  acceptanceCriteria: string[];
  nonGoals: string[];
  completedSteps: string[];
  evidence: string[];
  log: GoalLogEntry[];
}

export interface GoalModeConfig {
  enabled: boolean;
  stateFile: string;
  behavior: {
    injectGoalIntoSystemPrompt: boolean;
    trackAfterEveryAgentEnd: boolean;
    showStatusInTui: boolean;
    doNotAutoDispatchUnlessDispatchEnabled: boolean;
    doNotAutoPrUnlessDispatchPrEnabled: boolean;
    autoContinueUntilDone?: boolean;
    maxTurns?: number;
    completionMarker?: string;
  };
  defaultAcceptanceCriteria: string[];
  defaultNonGoals: string[];
}

export interface StageDefinition {
  name: string;
  modelAlias: string;
  instruction: string;
}

export type StagedFusionStatus = "planning" | "running" | "paused" | "complete" | "cancelled" | "failed";
export type StageStatus = "pending" | "running" | "complete" | "failed" | "skipped";

export interface StagedFusionStage extends StageDefinition {
  status: StageStatus;
  startedAt: string | null;
  completedAt: string | null;
  evidencePath: string;
}

export interface StagedFusionState {
  active: boolean;
  task: string;
  slug: string;
  status: StagedFusionStatus;
  currentStageIndex: number;
  stages: StagedFusionStage[];
  stopBeforeImplement?: boolean;
  risk?: RiskAssessment;
  createdAt: string;
  updatedAt: string;
}

export interface StagedFusionConfig {
  enabled: boolean;
  models: Record<string, ModelRef>;
  defaultStages: StageDefinition[];
  autoAdvance: boolean;
  stopBeforeImplement: boolean;
  maxStages: number;
  conditionalStages?: boolean;
}

export interface DiffBundle {
  status: string;
  names: string[];
  stat: string;
  diff: string;
  untracked?: string[];
}

export interface AuditFinding {
  severity: string;
  file: string;
  issue: string;
  source: string;
  raw: string;
}

export interface GuardrailsConfig {
  enabled: boolean;
  yoloMode?: {
    enabled: boolean;
    bypassConfirmations: boolean;
    bypassBlocks: boolean;
  };
  permissions?: {
    allowForSession: boolean;
  };
  sandbox: {
    enforceWorkspaceBoundary: boolean;
    blockProtectedReads: boolean;
    blockProtectedWrites: boolean;
    blockDangerousCommands: boolean;
    confirmRiskyCommands: boolean;
    confirmPackageInstalls: boolean;
    confirmNetworkScripts: boolean;
    confirmGitPush: boolean;
    confirmPrCreation: boolean;
    confirmMigrations: boolean;
    logDecisions: boolean;
  };
  allowedReadOutsideWorkspace: string[];
  allowedWriteOutsideWorkspace: string[];
}

export type GuardrailDecision = "allow" | "block" | "confirm";

export interface GuardrailLogEntry {
  at: string;
  decision: GuardrailDecision;
  toolName: string;
  reason: string;
  detail?: unknown;
}
