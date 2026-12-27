/**
 * The contract between the loop and whatever confines a command. It is plain JSON so the confining side can be a separate program
 * (and later a Rust binary) without the loop changing. Version it: a reader must refuse a version it does not know.
 */
export interface SandboxSpec {
  v: 1;
  /** Backend to use; the helper may refuse one it cannot provide. */
  backend: 'seatbelt' | 'bwrap';
  /** Working directory of the command (the project). Always writable. */
  cwd: string;
  /** Other folders the command may write to (temp, package caches). Everything else is read-only. */
  writable: string[];
  /** Paths the command must not read at all (credentials). */
  denyRead: string[];
  /**
   * none:  no network.
   * proxy: only the local allowlist proxy (proxyPort) is reachable; the child gets HTTP(S)_PROXY pointing at it.
   * open:  unrestricted (an approved install on a backend that cannot filter by host).
   */
  network: 'none' | 'proxy' | 'open';
  proxyPort?: number;
  /** The command, run as `bash -c <command>`. */
  command: string;
}

/** What to execute instead of `bash -c <command>`. */
export interface SandboxPlan {
  file: string;
  args: string[];
  env: Record<string, string>;
}

export type SandboxMode = 'off' | 'auto' | 'strict';

/** Per-call permission to go beyond the default network policy (set by the permission layer). */
export interface Grant {
  /** Network unrestricted for this call (an approved install). */
  open?: boolean;
  /** Extra hosts the proxy lets through for the rest of the run (approved hosts). */
  hosts?: string[];
}
