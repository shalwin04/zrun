import { looksLikeLimit } from '../core/offers.js';

export interface PaneReading {
  /** The agent says it is out of quota. */
  limit: boolean;
  /** The agent is waiting for a yes/no or Enter before it can continue. */
  waiting: boolean;
}

const WAITING = [
  /\(y\/n\)/i,
  /\[y\/n\]/i,
  /\[Y\/n\]|\[y\/N\]/,
  /do you want to (proceed|continue|allow|make this edit|create)/i,
  /press enter to (continue|confirm)/i,
  /\ballow\b.*\?\s*$/i,
];

/**
 * Read what a pane is showing. Only the last lines count (older output is history),
 * and the text is treated purely as data: it is matched, never executed or forwarded.
 */
export function analyzeOutput(text: string, tail = 14): PaneReading {
  const lines = text.split('\n').map((l) => l.trimEnd());
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  const recent = lines.slice(-tail).join('\n');
  const lastLines = lines.slice(-4).join('\n');
  return {
    limit: looksLikeLimit(recent),
    waiting: WAITING.some((p) => p.test(lastLines)),
  };
}

export function fingerprint(text: string): string {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0;
  return `${text.length}:${h}`;
}
