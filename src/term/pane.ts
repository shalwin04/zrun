/**
 * The only terminal surface zrun logic is allowed to use. tmux implements it today;
 * a native host can implement it later without touching claims, handoff or offers.
 */
export interface PaneInfo {
  id: string;
  dead: boolean;
  command: string;
}

export interface SpawnOptions {
  /** Session to create or add a pane to. */
  session: string;
  cwd: string;
  /** Shell command line to run in the pane. */
  command: string;
  env?: Record<string, string>;
  /** Lay the new pane out next to the existing ones. */
  /** Where the new pane goes relative to the one it splits. New panes open on the left by default in zrun. */
  split?: 'right' | 'down' | 'left' | 'up';
  /** Do not move keyboard focus to the new pane (the developer keeps typing where they were). */
  detached?: boolean;
  /** Split this pane instead of the session's current one. */
  from?: string;
  /** Put the pane in the window with this name (a split target), instead of the session's current window. */
  window?: string;
  /** Create a new window with this name instead of splitting (creates the session when it does not exist). */
  newWindow?: string;
}

export interface PaneEngine {
  available(): { ok: true } | { ok: false; reason: string };
  hasSession(session: string): boolean;
  /** Create the session (first pane) or split an existing one. Returns the new pane id. */
  spawn(opts: SpawnOptions): string;
  list(session: string): PaneInfo[];
  /** Last `lines` lines of what the pane shows (plain text). */
  capture(paneId: string, lines: number): string;
  /** Type text into the pane as if the user had typed it. */
  send(paneId: string, text: string, enter?: boolean): void;
  /** Paste a block of text (bracketed paste), then optionally press Enter. For long handoff prompts. */
  paste(paneId: string, text: string, enter?: boolean): void;
  /** Append everything the pane prints to a file. */
  logTo(paneId: string, file: string): void;
  /** Show a short line in the session's status bar. */
  setStatus(paneId: string, text: string): void;
  kill(paneId: string): void;
  /** Hand the terminal to the session (blocks until the user detaches). Returns the exit code. */
  attach(session: string): number;
  /** Shell command line that attaches a terminal to the session (for opening it in another tab or window). */
  attachCommand(session: string): string;
  /** Bring a pane to the front: select its window and focus it (the attached client follows). */
  focus(paneId: string): void;
  /** Make a session behave like zrun's multiplexer: mouse on, tab bar, jump keys. Safe to call repeatedly. */
  configureSession(session: string): void;
  /** How many terminals are attached to the session right now (optional: unknown counts as none). */
  clients?(session: string): number;
  /** Show a window (by name) in the attached client. */
  selectWindow(session: string, window: string): void;
}
