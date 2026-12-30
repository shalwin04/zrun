export type Role = 'builder' | 'reviewer' | 'tester';
export const ROLES: readonly Role[] = ['builder', 'reviewer', 'tester'];

export interface Session {
  id: string;
  /** builder (default) edits; reviewer is read-only and reports findings. */
  role?: Role;
  projectId: string;
  /** The directory this agent works in (a workspace's worktree, or the project root). */
  root: string;
  /** The project's main checkout: where policy, config and the run log belong. Same as root outside a workspace. */
  mainRoot?: string;
  /** Name of the workspace this session works in; absent when it shares the main checkout. */
  workspace?: string;
  agent: string; // 'claude-code' | 'codex' | other
  cwd: string;
  startedAt: number;
  lastBeat: number;
  token: string;
  /** Last time the agent did something observable (edit, read). Drives idle detection. */
  lastActivity?: number;
  /** Set when the agent reported hitting a usage limit. */
  limitHit?: boolean;
  /** The terminal pane this agent runs in, when started under tmux. */
  pane?: { socket: string; id: string };
  /** Agent output currently looks like it is waiting for a yes/no or Enter. */
  waiting?: boolean;
  /** Paths (files or folders ending in /) this agent reserved at dispatch; the others are told, and it is held to them. */
  scope?: string[];
  /** A self-reporting agent (zrun code) is asking the developer this right now; shown on the board as waiting. */
  asking?: string;
  /** Highest activity-event number this agent has been shown. */
  eventSeen?: number;
  /** The developer's current prompt to this agent (recorded automatically, so others know its task even if it never announces). */
  task?: string;
  /** working while handling a prompt, idle once its turn ended. */
  phase?: 'working' | 'idle';
  /** Files this agent changed during its current turn. */
  touched?: string[];
  turnStartedAt?: number;
  /** What this agent said it is working on (announced), shown to the other agents. */
  intent?: string;
  /** A shell command is running (or just finished) for this session: file changes are the agent's, not the developer's. */
  shellUntil?: number;
  /** Notes with a higher seq than this have not been shown to the agent yet. */
  noteSeen?: number;
  /** Highest working-state version this agent has seen. */
  stateSeen?: number;
  /** Git tree of the working directory when the current turn began (for the per-turn diff). */
  turnTree?: string;
  /** On a reviewer: which builder turn it was asked to review (set when a packet is sent). */
  /** Saved working state when it said "blocked" (the text), so the agent can be woken when what it waits on finishes. */
  conflictTries?: number;
  intentFiles?: string[];
  served?: number;
  testsWeak?: boolean;
  /** A turn is in progress (set when the developer prompts, cleared when the turn ends). A session that vanishes with this set was stopped. */
  turnOpen?: boolean;
  spentUsd?: number;
  spentTokens?: number;
  lastSig?: { tests?: string; review?: string };
  blockedOn?: string;
  /** The agent's transcript file and where this turn began in it (for token accounting). */
  transcript?: string;
  transcriptPos?: number;
  /** What this turn has used so far (builder) and which change a helper's turn is working on. */
  turnUsage?: import('./usage.js').TurnUsage;
  usageFor?: { builderId: string; turnAt: number };
  reviewing?: { builderId: string; turnAt: number; round: number; diffHash: string; startedAt?: number };
  /** On a builder: review rounds since the last approval. */
  reviewRound?: number;
  /** What the last finished turn changed; input for a review. */
  lastTurn?: import('../review/packet.js').TurnRecord;
  /** Turns this session has started (counts against the task's turn budget). */
  turnCount?: number;
  /** Failed verification attempts in the current turn. */
  gateTries?: number;
  /** Checkpoint taken when the current turn began. */
  turnCheckpoint?: string;
  /** Result of the project checks for the current turn (set by the gate); review waits for 'pass'. */
  checksState?: 'running' | 'pass' | 'fail';
  /** The tester's state for the builder's current turn. */
  testState?: 'running' | 'pass' | 'fail';
  testRound?: number;
  /** Test files the tester wrote for the current turn. */
  testFiles?: string[];
  /** On a tester: which builder turn it was asked to test. */
  testing?: { builderId: string; turnAt: number; round: number; startedAt?: number };
  /** The verification gate gave up this turn; names of the checks still failing. */
  gateGaveUp?: string[];
  /** When the developer declined an offered handoff; suppresses repeats. */
  offerDismissedAt?: number;
}

export interface Claim {
  projectId: string;
  /** Relative path, or a directory prefix ending in "/". */
  pattern: string;
  /** Session id, or "human" for IDE edits. */
  owner: string;
  ownerLabel: string;
  intent: string;
  expiresAt: number;
  /** Claims only conflict inside one workspace; workspaces are reconciled at integrate time. */
  workspace?: string;
  /** Taken implicitly by an edit (released when the agent's turn ends), not by an explicit claim. */
  auto?: boolean;
  /** The machine the claim was made on. A claim from another machine is shown and warned about, never enforced. */
  site?: string;
}

export interface Note {
  at: number;
  author: string;
  text: string;
  /** Addressed to one agent label; others do not get it pushed. */
  to?: string;
  /** Delivery order within this daemon run; used to push only unseen notes. */
  seq?: number;
}

export interface PlanStep {
  step: string;
  state: 'done' | 'doing' | 'todo';
}

/** The structured working state agents keep current so another agent can pick the work up. */
export interface WorkingState {
  goal: string;
  status: 'in_progress' | 'blocked' | 'done';
  plan: PlanStep[];
  decisions?: { what: string; why: string }[];
  failed_attempts?: { tried: string; result: string }[];
  open_questions?: string[];
  files_of_interest?: Record<string, string>;
  next_action: string;
  updated_by?: string;
}

export interface StateVersion {
  version: number;
  at: number;
  by: string;
  state: WorkingState;
}

export type CheckResult =
  | { allow: true; note?: string }
  | { allow: false; reason: string };

export type ClaimResult =
  | { ok: true; claim: Claim }
  | { ok: false; heldBy: { label: string; intent: string; expiresAt: number } };
