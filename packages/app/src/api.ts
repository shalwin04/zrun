export interface Project { path: string; name: string }
export interface FileChange { path: string; status: string; additions: number; deletions: number; untracked?: boolean }
export interface RepoStatus { branch: string; base?: string; upstream?: string; ahead: number; behind: number; dirty: number; files: FileChange[]; commitsAhead: number }
export interface Workspace { name: string; dir: string; branch: string; status?: RepoStatus; runs: string[] }
export interface Run {
  id: string; project: string; cwd: string; workspace?: string; task: string; state: string; started: number; ended?: number; calls: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }; cost?: number; ending?: string; reason?: string;
  waitingFor?: { id: string; kind: string; reason: string; summary: string };
}
export interface RunEvent { type: string; [k: string]: any }
export interface Pr { number: number; url: string; state: string; title: string; isDraft?: boolean; checks?: string }

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, { method, headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error((j as { error?: string } | null)?.error ?? `${r.status}`);
  return j as T;
}
export const api = {
  state: () => req<{ version: string; projects: Project[]; runs: Run[]; ghAvailable: boolean }>('GET', '/api/state'),
  addProject: (path: string) => req<Project>('POST', '/api/projects', { path }),
  workspaces: (project: string) => req<Workspace[]>('GET', `/api/workspaces?project=${encodeURIComponent(project)}`),
  changes: (cwd: string) => req<RepoStatus | { error: string }>('GET', `/api/changes?cwd=${encodeURIComponent(cwd)}`),
  patch: (cwd: string, file: string) => req<{ patch: string }>('GET', `/api/patch?cwd=${encodeURIComponent(cwd)}&file=${encodeURIComponent(file)}`),
  commit: (cwd: string, message: string) => req<{ ok: boolean; sha?: string; error?: string }>('POST', '/api/git/commit', { cwd, message }),
  push: (cwd: string) => req<{ ok: boolean; error?: string; output?: string }>('POST', '/api/git/push', { cwd }),
  pr: (cwd: string) => req<Pr | null>('GET', `/api/git/pr?cwd=${encodeURIComponent(cwd)}`),
  createPr: (cwd: string, title: string, body: string, draft: boolean) => req<{ ok: boolean; url?: string; error?: string }>('POST', '/api/git/pr', { cwd, title, body, draft }),
  startRun: (project: string, workspace: string, task: string, args: string[]) => req<Run>('POST', '/api/runs', { project, workspace, task, args }),
  answer: (id: string, permId: string, answer: 'yes' | 'always' | 'no') => req<{ ok: boolean }>('POST', `/api/runs/${id}/answer`, { id: permId, answer }),
  message: (id: string, text: string) => req<{ ok: boolean }>('POST', `/api/runs/${id}/message`, { text }),
  abort: (id: string) => req<{ ok: boolean }>('POST', `/api/runs/${id}/abort`, {}),
};
