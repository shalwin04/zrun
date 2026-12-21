/**
 * Cap a tool output by keeping its head and tail and saying how much was dropped. Short outputs are returned unchanged.
 * (HarnessTax: capping tool output at ~2,000 tokens cut cost 14 to 26% with no change in success.)
 */
export function capOutput(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const keep = Math.max(80, maxChars - 120);
  const head = Math.ceil(keep * 0.6);
  const tail = keep - head;
  const dropped = text.length - head - tail;
  const lines = text.slice(head, text.length - tail).split('\n').length - 1;
  return `${text.slice(0, head)}\n[... ${dropped} characters (${lines} lines) omitted; narrow the command or read a range ...]\n${text.slice(text.length - tail)}`;
}
