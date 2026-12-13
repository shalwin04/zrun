import { spawnSync } from 'node:child_process';

/** The command that shows a desktop notification on this platform, or null when there is no known one. */
export function notifyCommand(platform: NodeJS.Platform, title: string, body: string): { cmd: string; args: string[] } | null {
  const clean = (s: string) => s.replace(/[\u0000-\u001f]/g, ' ').slice(0, 200);
  if (platform === 'darwin') {
    const esc = (s: string) => clean(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return { cmd: 'osascript', args: ['-e', `display notification "${esc(body)}" with title "${esc(title)}"`] };
  }
  if (platform === 'linux') return { cmd: 'notify-send', args: [clean(title), clean(body)] };
  return null;
}

/** Show a desktop notification. Never throws: a missing notifier must not affect the daemon. */
export function notifyOS(title: string, body: string, platform: NodeJS.Platform = process.platform): boolean {
  const c = notifyCommand(platform, title, body);
  if (!c) return false;
  try {
    return spawnSync(c.cmd, c.args, { stdio: 'ignore', timeout: 4000 }).status === 0;
  } catch {
    return false;
  }
}
