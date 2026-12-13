import { rewardHackFlags } from '../review/flags.js';

export type Risk = 'low' | 'medium' | 'high';
export interface RiskAssessment {
  level: Risk;
  reasons: string[];
}

const LOW_FILE = /\.(md|mdx|txt|css|scss|less|svg)$|(^|\/)(docs?|assets|public)\//i;
const SENSITIVE = /(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|\.env[^/]*|Dockerfile|docker-compose[^/]*|\.github\/|\.zrun\/|[^/]*\.config\.[cm]?[jt]s|tsconfig[^/]*\.json)$|(auth|secur|crypt|password|payment|billing|migrat|secret)/i;

/**
 * How much scrutiny a change deserves. Docs and styling edits that are small are low (no tester, no review: checks are enough);
 * sensitive files, big changes, deleted files or reward-hack flags are high (always a human before it lands); the rest is medium.
 */
export function assessRisk(files: string[], changedLines: number, diffText: string): RiskAssessment {
  const reasons: string[] = [];
  const sens = files.filter((f) => SENSITIVE.test(f));
  if (sens.length) reasons.push(`touches ${sens.slice(0, 3).join(', ')}`);
  if (changedLines > 300 || files.length > 8) reasons.push(`large change (${files.length} files, ${changedLines} lines)`);
  const flags = rewardHackFlags(diffText);
  if (flags.length) reasons.push(`${flags.length} reward-hack flag(s): ${flags[0]!.text.slice(0, 80)}`);
  if (/^deleted file mode/m.test(diffText)) reasons.push('deletes files');
  if (reasons.length) return { level: 'high', reasons };
  if (files.length && files.length <= 2 && changedLines <= 15 && files.every((f) => LOW_FILE.test(f))) return { level: 'low', reasons: ['small docs or styling change'] };
  return { level: 'medium', reasons: [] };
}
