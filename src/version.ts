import fs from 'node:fs';

/** Replaced at bundle time (esbuild --define) so a single-file binary needs no package.json. */
declare const __ZRUN_VERSION__: string | undefined;

/** zrun's version: embedded in a binary build, else read from package.json next to the compiled code. */
export function version(): string {
  if (typeof __ZRUN_VERSION__ === 'string') return __ZRUN_VERSION__;
  try {
    return (JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;
  } catch {
    return 'unknown';
  }
}
