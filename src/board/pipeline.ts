import type { Pipeline, PipelineStage, StageState } from './types.js';

export interface PipelineInput {
  builder: string;
  task: string;
  phase: 'working' | 'idle';
  /** Does the project define checks to run before a turn can finish? */
  hasChecks: boolean;
  checks?: 'running' | 'pass' | 'fail';
  gaveUp: boolean;
  testerOn: boolean;
  tests?: 'running' | 'pass' | 'fail';
  testRound: number;
  testerLabel?: string;
  /** Review mode is anything but off. */
  reviewOn: boolean;
  /** A reviewer is working on this builder's change right now. */
  reviewActive: boolean;
  /** Verdict on this builder's current turn (undefined until the reviewer reports). */
  verdict?: 'approve' | 'changes';
  reviewRound: number;
  reviewerLabel?: string;
  /** This builder has finished at least one turn with changes. */
  hasTurn: boolean;
}

const st = (id: PipelineStage['id'], label: string, state: StageState, detail = ''): PipelineStage => ({ id, label, state, detail });

/**
 * The flow of one builder's change: build > checks > tests > review > done. Pure: the daemon feeds it facts,
 * the board draws the result. A stage is only active when its turn comes; later stages wait (pending).
 */
export function computePipeline(i: PipelineInput): Pipeline {
  const build = st('build', 'build', i.phase === 'working' ? 'active' : i.hasTurn ? 'pass' : 'pending', i.phase === 'working' ? i.builder : '');

  let checks: PipelineStage;
  if (!i.hasChecks) checks = st('checks', 'checks', 'skip', 'none configured');
  else if (i.checks === 'running') checks = st('checks', 'checks', 'active');
  else if (i.checks === 'pass') checks = st('checks', 'checks', 'pass');
  else if (i.checks === 'fail') checks = st('checks', 'checks', 'fail', i.gaveUp ? 'gave up' : 'retrying');
  else checks = st('checks', 'checks', 'pending');

  let tests: PipelineStage;
  if (!i.testerOn) tests = st('tests', 'tests', 'skip', 'off');
  else if (i.tests === 'running') tests = st('tests', 'tests', 'active', i.testerLabel ?? '');
  else if (i.tests === 'pass') tests = st('tests', 'tests', 'pass');
  else if (i.tests === 'fail') tests = st('tests', 'tests', 'fail', 'sent back');
  else tests = st('tests', 'tests', 'pending');

  let review: PipelineStage;
  if (!i.reviewOn) review = st('review', 'review', 'skip', 'off');
  else if (i.reviewActive) review = st('review', 'review', 'active', i.reviewerLabel ?? '');
  else if (i.verdict === 'approve') review = st('review', 'review', 'pass');
  else if (i.verdict === 'changes') review = st('review', 'review', 'fail', 'sent back');
  else review = st('review', 'review', 'pending');

  const stages = [build, checks, tests, review];
  const mustPass = stages.filter((x) => x.state !== 'skip');
  const allPass = mustPass.length > 0 && mustPass.every((x) => x.state === 'pass');
  const done = st('done', 'done', allPass ? 'pass' : 'pending');
  const loops = Math.max(i.reviewRound, i.testRound);
  return { builder: i.builder, task: i.task, stages: [...stages, done], loops };
}

/** The pipeline worth showing: working builders, and ones whose change is still moving through the stages. */
export function isLive(p: Pipeline): boolean {
  return p.stages.some((s) => s.state === 'active' || s.state === 'fail') || (p.stages[0]!.state === 'pass' && p.stages.at(-1)!.state !== 'pass');
}
