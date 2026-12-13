import { loadConfig, setConfig, type Config } from './config.js';

/**
 * One dial for how much the harness does on its own, instead of five settings:
 *   supervised  you ask for review; nothing runs by itself
 *   gated       every finished turn is reviewed, and commits wait for it
 *   autonomous  a tester writes and runs tests first, then review; commits wait for both
 * Checks, the command guard and budgets are policy (.zrun/harness.json) and apply at every level.
 */
export type Autonomy = 'supervised' | 'gated' | 'autonomous';
export const AUTONOMY_LEVELS: readonly Autonomy[] = ['supervised', 'gated', 'autonomous'];

const PRESETS: Record<Autonomy, [string, string][]> = {
  supervised: [['review.mode', 'manual'], ['review.commitGate', 'warn'], ['tester.mode', 'off']],
  gated: [['review.mode', 'turn'], ['review.commitGate', 'block'], ['tester.mode', 'off']],
  autonomous: [['review.mode', 'turn'], ['review.commitGate', 'block'], ['tester.mode', 'auto']],
};

export function applyAutonomy(level: Autonomy, scope: 'global' | 'project', cwd: string): void {
  for (const [k, v] of PRESETS[level]) setConfig(k, v, scope, cwd);
}

/** Which preset the current settings match; "custom" when they match none. */
export function currentAutonomy(c: Config): Autonomy | 'custom' {
  const get = (k: string) => {
    const [a, b] = k.split('.') as [keyof Config, string];
    return (c[a] as unknown as Record<string, unknown>)[b];
  };
  for (const level of AUTONOMY_LEVELS) if (PRESETS[level].every(([k, v]) => get(k) === v)) return level;
  return 'custom';
}

/** The preset closest to the current settings and the settings that differ from it. */
export function nearestAutonomy(c: Config): { level: Autonomy; differs: string[] } {
  const get = (k: string) => {
    const [a, b] = k.split('.') as [keyof Config, string];
    return String((c[a] as unknown as Record<string, unknown>)[b]);
  };
  let best: { level: Autonomy; differs: string[] } | undefined;
  for (const level of AUTONOMY_LEVELS) {
    const differs = PRESETS[level].filter(([k, v]) => get(k) !== v).map(([k, v]) => `${k} is ${get(k)}, ${level} wants ${v}`);
    if (!best || differs.length < best.differs.length) best = { level, differs };
  }
  return best!;
}

export const autonomyFor = (cwd: string) => currentAutonomy(loadConfig(cwd));
