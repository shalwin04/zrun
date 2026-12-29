/** What the board shows. Built by the daemon, drawn by the client. Plain JSON on purpose: a future native host reuses it. */
export interface BoardAgent {
  id: string;
  label: string;
  agent: string;
  role: 'builder' | 'reviewer' | 'tester';
  phase: 'working' | 'idle';
  task: string;
  waiting: boolean;
  /** What a self-reporting agent is asking, when it says so. */
  asking?: string;
  limit: boolean;
  turn: number;
  maxTurns?: number;
  gate: { tries: number; gaveUp: boolean; failed: string[] };
  reviewRound: number;
  files: string[];
  held: number;
  idleSec: number;
  pane?: { socket: string; id: string };
  /** Workspace (git worktree) this agent works in; absent when it shares the main checkout. */
  workspace?: string;
}

export interface BoardClaim {
  pattern: string;
  owner: string;
  intent: string;
}

export type AttentionLevel = 'now' | 'soon';

export interface AttentionItem {
  level: AttentionLevel;
  who: string;
  text: string;
  /** What the developer can do about it. */
  hint: string;
  sessionId?: string;
  pane?: { socket: string; id: string };
  /** Decisions the developer can take with one key while this item is selected. */
  actions?: { key: string; label: string; args: string[] }[];
}

/** Where a workspace's change stands on its way into the base branch. */
export interface Integration {
  workspace: string;
  state: 'ready' | 'merging' | 'landed' | 'needs-you' | 'blocked';
  detail: string;
}

export interface BoardProject {
  root: string;
  name: string;
  agents: number;
}

export type StageState = 'pending' | 'active' | 'pass' | 'fail' | 'skip';

export interface PipelineStage {
  id: 'build' | 'checks' | 'tests' | 'review' | 'done';
  label: string;
  state: StageState;
  detail: string;
}

/** One builder's change moving through build > checks > tests > review > done. */
export interface Pipeline {
  builder: string;
  task: string;
  stages: PipelineStage[];
  /** How many times it has been sent back (the larger of the test and review rounds). */
  loops: number;
}

/** What one finished turn amounted to, and where it stands. Kept so a change can be judged after the agent moved on. */
export interface Receipt {
  id: string;
  at: number;
  builder: string;
  task: string;
  files: string[];
  lines: number;
  checks: 'pass' | 'fail' | 'none';
  tests: 'off' | 'pending' | 'pass' | 'fail';
  review: 'off' | 'pending' | 'approve' | 'changes' | 'waived';
  /** Checkpoint taken when the turn began: rewind to it to undo this change. */
  checkpoint?: string;
  seen: boolean;
  /** Tokens the builder used this turn, and what the helpers (reviewer, tester) used on this change. */
  tokens?: number;
  usd?: number;
  helperTokens?: number;
  helperUsd?: number;
  risk?: 'low' | 'medium' | 'high';
  riskWhy?: string;
  /** The reviewer approved although another signal disagrees (weak tests, reward-hack flags): a human looks before it lands. */
  disagree?: string;
  /** The builder and the reviewer are different model families. */
  crossFamily?: boolean;
}

export interface BoardState {
  receipts: Receipt[];
  unseen: number;
  autonomy: string;
  pipelines: Pipeline[];
  /** Latest happenings, newest last. */
  activity: string[];
  root: string;
  name: string;
  projects: BoardProject[];
  agents: BoardAgent[];
  claims: BoardClaim[];
  attention: AttentionItem[];
  /** Workspaces on their way into the base branch (absent when none). */
  integrations?: Integration[];
  reviewMode: string;
  testerMode: string;
  at: number;
}
