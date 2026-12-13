import fs from 'node:fs';

export const BEGIN = '<!-- zrun:begin (managed by zrun, edits inside this block are overwritten) -->';
export const END = '<!-- zrun:end -->';

/** Insert or replace the managed block in text. Content outside the markers is never touched. */
export function upsertBlock(text: string, body: string): string {
  const block = `${BEGIN}\n${body.trim()}\n${END}`;
  const b = text.indexOf('<!-- zrun:begin');
  const e = text.indexOf(END);
  if (b >= 0 && e > b) return text.slice(0, b) + block + text.slice(e + END.length);
  const sep = text.length === 0 ? '' : text.endsWith('\n') ? '\n' : '\n\n';
  return `${text}${sep}${block}\n`;
}

/** Remove the managed block, leaving the rest of the file as it was. */
export function removeBlock(text: string): string {
  const b = text.indexOf('<!-- zrun:begin');
  const e = text.indexOf(END);
  if (b < 0 || e < b) return text;
  const out = text.slice(0, b).replace(/\n+$/, '\n') + text.slice(e + END.length).replace(/^\n+/, '');
  return out.trim() === '' ? '' : out;
}

export function writeBlockFile(file: string, body: string): void {
  const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  fs.writeFileSync(file, upsertBlock(cur, body));
}

export function instructionFile(agent: string): string {
  return agent === 'claude' ? 'CLAUDE.md' : 'AGENTS.md';
}
