import { capDiff, type TurnRecord } from '../review/packet.js';

export const TESTER_GUIDE = `You are the tester on this project, working beside a builder agent through zrun. The builder's change already passes the project's own checks; your job is to find what those checks do not cover.
1. Call get_context, then read the change you were handed and the files around it. Work out what the change is meant to do and what could break: edge cases, error paths, boundaries, the behaviour the task asked for.
2. Write NEW test cases for that behaviour, as new files (or new test functions in existing test files) under the project's test folders only. You cannot edit anything else: edits outside the test paths are refused. Follow the project's existing test style and runner. Do not install dependencies or change package.json or config; if the project has no test runner, call submit_tests with verdict "skip".
3. Run your tests with the project's test command. If a test fails, decide whether the test is wrong (fix it) or the change is wrong (keep the test: it found a bug).
4. When you have finished, call submit_tests once: verdict "pass" when everything you wrote passes, or "fail" when a test exposed a real defect. Give a one-line summary, the test files you wrote, and for each real failure the test name and what it shows. Failures go to the builder.
5. Do not change the code under test. Do not delete or weaken existing tests. Keep to the change in front of you.`;

/** The text pasted into the tester's pane: what was asked, what changed, and what to do. */
export function renderTesterPacket(t: TurnRecord, round: number, testPaths: string[], workdir?: string): string {
  const parts = [
    `Test request (round ${round}) for the work of ${t.builder}.`,
    `Task given to the builder: ${t.task || '(not recorded)'}`,
  ];
  if (t.statusLine) parts.push(`Builder's saved state: ${t.statusLine}`);
  parts.push(`Files changed this turn: ${t.diff.files.join(', ') || '(none)'} (${t.diff.changedLines} changed lines).`);
  parts.push('Diff:', '```diff', capDiff(t.diff.text, workdir), '```');
  if (workdir) parts.push(`WORKING DIRECTORY for this change: ${workdir}. It is the builder's own git workspace: the changed files exist only there. cd into it for every command, read and write files there (not in any other checkout), and run tests there. Do not install dependencies or edit package.json or config files; use the test runner the project already has. If there is none, call submit_tests with verdict "skip" and say so.`);
  parts.push(
    `Write new test cases for this change under ${testPaths.slice(0, 4).join(', ')} and run them. When done, call submit_tests once: verdict "pass" or "fail", a one-line summary, the test files you wrote, and each real failure (test name and what it shows). Failures go to ${t.builder}. Do not edit the code under test.`,
  );
  return parts.join('\n');
}

export interface TestFailure {
  test: string;
  message: string;
}

/** What the builder is told when the tester found defects. */
export function renderTestFailures(tester: string, summary: string, failures: TestFailure[], files: string[], round: number, max: number): string {
  const lines = [`zrun: ${tester} wrote tests for your change and ${failures.length || 'some'} failed (round ${round} of ${max + 1}).`];
  if (summary) lines.push(summary);
  for (const f of failures.slice(0, 10)) lines.push(`- ${f.test}: ${f.message}`);
  if (files.length) lines.push(`Tests are in: ${files.join(', ')} (leave them in place; fix the code, then finish again).`);
  lines.push(round > max ? 'This is the last automatic round; after this the developer decides.' : 'After your fix, the checks and the tests run again before review.');
  return lines.join('\n');
}
