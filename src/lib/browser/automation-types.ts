export const ALOHAJET_VERSION = "0.4.4";

export type BrowserAutomationSettings = {
  enabled: boolean;
  maxObservationTokens: number;
  compactTools: boolean;
};

export type BrowserAutomationStatus = {
  enabled: boolean;
  supported: boolean;
  installed: boolean;
  installing: boolean;
  platform: string;
  version: string;
  source: "managed" | "override" | null;
  maxObservationTokens: number;
  compactTools: boolean;
  error?: string;
};

export const DEFAULT_BROWSER_AUTOMATION_SETTINGS: BrowserAutomationSettings = {
  enabled: false,
  maxObservationTokens: 8000,
  compactTools: false,
};

export type AgentRunState = "active" | "paused" | "revoked" | "completed" | "failed";

export type AgentTabControlInfo = {
  runId: string;
  agentSlug: string;
  state: AgentRunState;
  room?: string;
  allowedOrigins: string[];
  inFlightAction?: string;
  grantGeneration: number;
};

export type AgentRunSummary = {
  runId: string;
  agentSlug: string;
  room?: string;
  state: AgentRunState;
  grantGeneration: number;
  createdAtMs: number;
  updatedAtMs: number;
  expiresAtMs: number;
  allowedOrigins: string[];
  ownedTargets: string[];
  inFlightAction?: string;
  lastAction?: string;
  dispatchedCount: number;
  canceledQueuedCount: number;
  lastError?: string;
  pauseReason?: string;
  reason?: string;
};

export type AgentApprovalStatus = "pending" | "approved" | "denied" | "expired";

export type AgentApprovalRequest = {
  requestId: string;
  runId: string;
  agentSlug: string;
  room?: string;
  targetId?: string;
  action: string;
  destinationOrigin: string;
  sanitizedUrl: string;
  status: AgentApprovalStatus;
  createdAtMs: number;
  expiresAtMs: number;
};

export type AgentRunsResponse = {
  runs: AgentRunSummary[];
  approvals: AgentApprovalRequest[];
};

export type AgentTakeoverResponse = {
  ok: boolean;
  run: AgentRunSummary;
  revokedImmediately: boolean;
  canceledQueued: number;
  alreadyDispatched?: string;
  freshGrantRequired: boolean;
};

export type AgentResumeResponse = {
  ok: boolean;
  run: AgentRunSummary;
  grantGeneration: number;
};

export type AgentHumanInputResponse = {
  ok: boolean;
  pausedRuns: AgentRunSummary[];
  canceledQueued: number;
};
