import type { PaneEngine, PaneInfo, SpawnOptions } from '../../src/term/pane.js';

/** In-memory PaneEngine: records what zrun does to panes and lets tests set what a pane "shows". */
export class FakeEngine implements PaneEngine {
  screens = new Map<string, string>();
  pasted: { pane: string; text: string; enter: boolean }[] = [];
  status = new Map<string, string>();
  logs = new Map<string, string>();
  sessions = new Map<string, string[]>();
  private n = 0;

  available() { return { ok: true as const }; }
  hasSession(s: string) { return this.sessions.has(s); }
  spawned: SpawnOptions[] = [];
  spawn(o: SpawnOptions) {
    this.spawned.push(o);
    const id = `%${++this.n + 100}`;
    this.sessions.set(o.session, [...(this.sessions.get(o.session) ?? []), id]);
    return id;
  }
  list(s: string): PaneInfo[] { return (this.sessions.get(s) ?? []).map((id) => ({ id, dead: false, command: 'fake' })); }
  capture(id: string) { return this.screens.get(id) ?? ''; }
  send() {}
  paste(pane: string, text: string, enter = false) { this.pasted.push({ pane, text, enter }); }
  logTo(id: string, file: string) { this.logs.set(id, file); }
  setStatus(id: string, text: string) { this.status.set(id, text); }
  kill() {}
  attach() { return 0; }
  attachCommand(session: string) { return `attach ${session}`; }
  focused: string[] = [];
  focus(id: string) { this.focused.push(id); }
  configured: string[] = [];
  configureSession(s: string) { this.configured.push(s); }
  attached = 0;
  clients() { return this.attached; }
  selected: string[] = [];
  selectWindow(s: string, w: string) { this.selected.push(`${s}:${w}`); }
}
