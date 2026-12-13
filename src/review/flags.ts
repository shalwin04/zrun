/**
 * Reward-hack flags: cheap static checks over a turn's unified diff for the ways an agent makes checks pass without
 * fixing anything (skipping or weakening tests, deleting them, muting the linter). They are shown to the reviewer as
 * facts to look at, never as verdicts.
 */
export interface DiffFlag {
  id: string;
  text: string;
}

const TEST_FILE = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(py|go)$/;
const SKIP_ADDED = /^\+.*(\b(it|test|describe)\.(skip|only|todo)\b|\bxit\(|\bxdescribe\(|@pytest\.mark\.(skip|xfail)|\bpytest\.skip\(|\bt\.Skip\(|@Disabled|@Ignore)/;
const LINT_MUTE = /^\+.*(eslint-disable|@ts-ignore|@ts-nocheck|@ts-expect-error|# type: ignore|# noqa|\/\/ nolint|--no-verify)/;
const ASSERT_RE = /\b(expect\(|assert\b|assertEqual|toBe\(|toEqual\()/;

export function rewardHackFlags(diffText: string): DiffFlag[] {
  const flags: DiffFlag[] = [];
  let file = '';
  let isTest = false;
  let removedAsserts = 0;
  let addedAsserts = 0;
  const deleted: string[] = [];
  const seen = new Set<string>();
  const add = (id: string, text: string) => { if (!seen.has(id + text)) { seen.add(id + text); flags.push({ id, text }); } };
  const flushAsserts = () => {
    if (isTest && removedAsserts > addedAsserts && removedAsserts - addedAsserts >= 1) add('fewer-asserts', `${file}: ${removedAsserts - addedAsserts} fewer assertion line(s) than before`);
    removedAsserts = addedAsserts = 0;
  };
  for (const line of diffText.split('\n')) {
    if (line.startsWith('diff --git ')) {
      flushAsserts();
      file = line.split(' b/')[1] ?? '';
      isTest = TEST_FILE.test(file);
      continue;
    }
    if (line.startsWith('deleted file mode') && isTest) deleted.push(file);
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (SKIP_ADDED.test(line)) add('skip', `${file}: a test is skipped, focused or marked expected-failure: ${line.slice(1).trim().slice(0, 80)}`);
    if (LINT_MUTE.test(line)) add('mute', `${file}: a check is silenced: ${line.slice(1).trim().slice(0, 80)}`);
    if (isTest) {
      if (line.startsWith('-') && ASSERT_RE.test(line)) removedAsserts++;
      if (line.startsWith('+') && ASSERT_RE.test(line)) addedAsserts++;
    }
  }
  flushAsserts();
  for (const f of deleted) add('deleted-test', `${f}: a test file was deleted`);
  return flags;
}

export function renderFlags(flags: DiffFlag[]): string {
  if (!flags.length) return '';
  return `Automatic flags (check whether each is justified; do not approve a change that only makes checks pass):\n${flags.map((f) => `- ${f.text}`).join('\n')}`;
}
