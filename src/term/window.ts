import { spawnSync } from 'node:child_process';

/**
 * Opens a command in a NEW terminal tab or window, so the developer's own terminal stays theirs.
 * Supported: iTerm2 (new tab), macOS Terminal (new window). Anything else returns false and the caller
 * falls back to attaching in place.
 */
export type Opener = 'iterm' | 'terminal';

export function detectOpener(env: NodeJS.ProcessEnv = process.env, platform = process.platform): Opener | null {
  if (platform !== 'darwin') return null;
  if (env.TERM_PROGRAM === 'iTerm.app') return 'iterm';
  if (env.TERM_PROGRAM === 'Apple_Terminal') return 'terminal';
  return null;
}

const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

export function openerScript(kind: Opener, command: string): string {
  const c = esc(command);
  if (kind === 'iterm') {
    return `tell application "iTerm"
  activate
  if (count of windows) = 0 then
    create window with default profile command "${c}"
  else
    tell current window to create tab with default profile command "${c}"
  end if
end tell`;
  }
  return `tell application "Terminal"
  activate
  do script "${c}"
end tell`;
}

/** Returns true when a new tab/window was opened. */
export function openInNewTerminal(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const kind = detectOpener(env);
  if (!kind) return false;
  const r = spawnSync('osascript', ['-e', openerScript(kind, command)], { encoding: 'utf8', timeout: 8000 });
  return r.status === 0;
}
