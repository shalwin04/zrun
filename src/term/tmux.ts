import { execFileSync, spawnSync } from 'node:child_process';
import type { PaneEngine, PaneInfo, SpawnOptions } from './pane.js';

const MIN_MAJOR = 3;
const MIN_MINOR = 2; // `-e` env on new-session/split-window needs tmux 3.2

export function parseTmuxVersion(out: string): { major: number; minor: number } | null {
  const m = out.match(/(\d+)\.(\d+)/);
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}

export const TMUX_INSTALL_HINT = `zrun term needs tmux 3.2 or newer.
  macOS:   brew install tmux
  Ubuntu:  sudo apt install tmux
Without tmux you can still use "zrun run <agent>" in any terminal.`;

/** tmux on a private socket, so zrun never touches the developer's own tmux server. */
export class TmuxEngine implements PaneEngine {
  constructor(private socket: string) {}

  private tmux(args: string[], input?: string): string {
    return execFileSync('tmux', ['-S', this.socket, ...args], {
      encoding: 'utf8',
      input,
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  available(): { ok: true } | { ok: false; reason: string } {
    try {
      const v = parseTmuxVersion(execFileSync('tmux', ['-V'], { encoding: 'utf8', timeout: 3000 }));
      if (!v) return { ok: false, reason: 'could not read the tmux version' };
      if (v.major < MIN_MAJOR || (v.major === MIN_MAJOR && v.minor < MIN_MINOR)) {
        return { ok: false, reason: `tmux ${v.major}.${v.minor} is too old` };
      }
      return { ok: true };
    } catch {
      return { ok: false, reason: 'tmux is not installed' };
    }
  }

  hasSession(session: string): boolean {
    try {
      this.tmux(['has-session', '-t', `=${session}`]);
      return true;
    } catch {
      return false;
    }
  }

  spawn(o: SpawnOptions): string {
    const env = Object.entries(o.env ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    const fmt = ['-P', '-F', '#{pane_id}'];
    const exists = this.hasSession(o.session);
    let out: string;
    if (o.newWindow) {
      out = exists
        ? this.tmux(['new-window', '-d', '-t', `=${o.session}:`, '-n', o.newWindow, '-c', o.cwd, ...env, ...fmt, o.command])
        : this.tmux(['new-session', '-d', '-s', o.session, '-n', o.newWindow, '-c', o.cwd, '-x', '220', '-y', '50', ...env, ...fmt, o.command]);
    } else if (o.from || exists) {
      const target = o.from ?? `=${o.session}:${o.window ? '=' + o.window : ''}`;
      const dir = o.split === 'down' ? ['-v'] : o.split === 'up' ? ['-v', '-b'] : o.split === 'left' ? ['-h', '-b'] : ['-h'];
      out = this.tmux(['split-window', ...(o.detached ? ['-d'] : []), '-t', target, ...dir, '-c', o.cwd, ...env, ...fmt, o.command]);
    } else {
      out = this.tmux(['new-session', '-d', '-s', o.session, '-c', o.cwd, '-x', '220', '-y', '50', ...env, ...fmt, o.command]);
    }
    return out.trim();
  }

  list(session: string): PaneInfo[] {
    try {
      return this.tmux(['list-panes', '-s', '-t', `=${session}`, '-F', '#{pane_id} #{pane_dead} #{pane_current_command}'])
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          const [id = '', dead = '0', ...cmd] = l.split(' ');
          return { id, dead: dead === '1', command: cmd.join(' ') };
        });
    } catch {
      return [];
    }
  }

  capture(paneId: string, lines: number): string {
    return this.tmux(['capture-pane', '-p', '-t', paneId, '-S', `-${lines}`]);
  }

  send(paneId: string, text: string, enter = false): void {
    if (text) this.tmux(['send-keys', '-t', paneId, '-l', text]);
    if (enter) this.tmux(['send-keys', '-t', paneId, 'Enter']);
  }

  paste(paneId: string, text: string, enter = false): void {
    this.tmux(['load-buffer', '-b', 'zrun', '-'], text);
    this.tmux(['paste-buffer', '-p', '-d', '-b', 'zrun', '-t', paneId]);
    if (!enter) return;
    // Agent TUIs fold a large paste into "[Pasted text #1 +N lines]" and ignore an Enter that arrives while
    // they are still ingesting it. Wait in proportion to the size, press Enter, and press it again if the
    // placeholder is still sitting unsent in the input box.
    sleepMs(Math.min(1500, 250 + Math.floor(text.length / 200)));
    this.tmux(['send-keys', '-t', paneId, 'Enter']);
    // A short single-line paste leaves no placeholder; some Claude Code versions still drop an early Enter
    // and leave the text sitting in the input line. Recognise that as: the last "❯" line still holds the text.
    const lastLine = text.split('\n').filter((l) => l.trim()).pop()?.trim() ?? '';
    const needle = text.includes('\n') ? '' : lastLine.slice(-30);
    for (let i = 0; i < 3; i++) {
      sleepMs(400);
      const screen = this.capture(paneId, 20).split('\n').filter((l) => l.trim());
      const tail = screen.slice(-4).join('\n');
      const input = [...screen].reverse().find((l) => /^\s*❯/.test(l)) ?? '';
      const unsent = /\[Pasted text #\d+/.test(tail) || (needle.length >= 8 && input.includes(needle));
      if (!unsent) return;
      this.tmux(['send-keys', '-t', paneId, 'Enter']);
    }
  }

  logTo(paneId: string, file: string): void {
    // single-quote the path for the shell tmux runs the pipe command in
    this.tmux(['pipe-pane', '-o', '-t', paneId, `cat >> '${file.replace(/'/g, `'\\''`)}'`]);
  }

  setStatus(paneId: string, text: string): void {
    this.tmux(['set-option', '-t', paneId, 'status-right-length', '120']);
    this.tmux(['set-option', '-t', paneId, 'status-interval', '3']);
    this.tmux(['set-option', '-t', paneId, 'status-right', text]);
  }

  kill(paneId: string): void {
    try {
      this.tmux(['kill-pane', '-t', paneId]);
    } catch {
      /* already gone */
    }
  }

  attach(session: string): number {
    const r = spawnSync('tmux', ['-S', this.socket, 'attach-session', '-t', `=${session}`], { stdio: 'inherit' });
    return r.status ?? 1;
  }

  attachCommand(session: string): string {
    const q = (x: string) => `'${x.replace(/'/g, `'\\''`)}'`;
    return `tmux -S ${q(this.socket)} attach-session -t ${q('=' + session)}`;
  }

  clients(session: string): number {
    try {
      return this.tmux(['list-clients', '-t', `=${session}`, '-F', '#{client_tty}']).split('\n').filter(Boolean).length;
    } catch {
      return 0;
    }
  }

  focus(paneId: string): void {
    this.tmux(['select-window', '-t', paneId]);
    this.tmux(['select-pane', '-t', paneId]);
  }

  selectWindow(session: string, window: string): void {
    try {
      this.tmux(['select-window', '-t', `=${session}:=${window}`]);
    } catch {
      /* window not there */
    }
  }

  configureSession(session: string): void {
    const t = `=${session}`;
    const set = (...a: string[]) => {
      try {
        this.tmux(a);
      } catch {
        /* cosmetic */
      }
    };
    // the tmux server is zrun's own (private socket), so these never touch the developer's tmux
    set('set-option', '-t', t, 'remain-on-exit', 'failed'); // a pane whose command crashed stays on screen with its error
    set('set-option', '-t', t, 'mouse', 'on'); // click a tab to switch, drag borders, scroll
    set('set-option', '-t', t, 'status', 'on');
    set('set-option', '-t', t, 'status-position', 'top');
    set('set-option', '-t', t, 'status-style', 'bg=#1e1e1e,fg=#c8c8c8');
    set('set-option', '-t', t, 'window-status-format', ' #I #W ');
    set('set-option', '-t', t, 'window-status-current-format', ' #I #W ');
    set('set-option', '-t', t, 'window-status-current-style', 'bg=#a6e22e,fg=#1e1e1e,bold');
    set('set-option', '-t', t, 'status-left', '#[bold] zrun ');
    set('set-option', '-t', t, 'allow-rename', 'off');
    set('set-option', '-t', t, 'automatic-rename', 'off');
    // jump keys after the prefix: b = board, a = agents
    set('bind-key', 'b', 'select-window', '-t', ':=board');
    set('bind-key', 'a', 'select-window', '-t', ':=agents');
  }

  /** Test and shutdown helper: stop the private server. */
  killServer(): void {
    try {
      this.tmux(['kill-server']);
    } catch {
      /* not running */
    }
  }
}

/** Block the thread briefly (paste is synchronous by design). */
function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
