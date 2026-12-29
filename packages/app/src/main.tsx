import { render } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { api, type FileChange, type Pr, type RepoStatus, type Run, type RunEvent, type Workspace, type Project } from './api';

const ago = (t: number) => { const s = Math.max(0, Math.round((Date.now() - t) / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`; };
const money = (c?: number) => (c === undefined ? '' : `$${c.toFixed(c < 1 ? 3 : 2)}`);
const tok = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
const live = (s: string) => s === 'starting' || s === 'running' || s === 'waiting';
const stateTone = (s: string) => (s === 'waiting' ? 'warn' : s === 'passed' || s === 'done' ? 'ok' : live(s) ? '' : 'bad');

function usePoll<T>(fn: () => Promise<T>, ms: number, deps: unknown[]): [T | undefined, () => void] {
  const [v, setV] = useState<T>();
  const run = useCallback(() => { fn().then(setV).catch(() => {}); }, deps);
  useEffect(() => { setV(undefined); run(); const t = setInterval(run, ms); return () => clearInterval(t); }, [run, ms]);
  return [v, run];
}

/** Events of one run: what has happened so far, then live. */
function useEvents(runId?: string): RunEvent[] {
  const [events, setEvents] = useState<RunEvent[]>([]);
  useEffect(() => {
    setEvents([]);
    if (!runId) return;
    const es = new EventSource(`/api/runs/${runId}/events`);
    es.onmessage = (m) => setEvents((e) => [...e, JSON.parse(m.data)]);
    return () => es.close();
  }, [runId]);
  return events;
}

type Item = { kind: 'text'; text: string } | { kind: 'tool'; ev: RunEvent } | { kind: 'note'; text: string } | { kind: 'end'; ev: RunEvent } | { kind: 'error'; text: string } | { kind: 'perm'; ev: RunEvent } | { kind: 'user'; text: string };
function toItems(events: RunEvent[], task: string): Item[] {
  const out: Item[] = [{ kind: 'user', text: task }];
  for (const e of events) {
    if (e.type === 'text') { const last = out[out.length - 1]; if (last && last.kind === 'text') last.text += e.text; else out.push({ kind: 'text', text: e.text }); }
    else if (e.type === 'tool') out.push({ kind: 'tool', ev: e });
    else if (e.type === 'note') out.push({ kind: 'note', text: e.text });
    else if (e.type === 'permission_request') out.push({ kind: 'perm', ev: e });
    else if (e.type === 'end') out.push({ kind: 'end', ev: e });
    else if (e.type === 'error') out.push({ kind: 'error', text: e.message });
  }
  return out;
}

function Tool({ ev }: { ev: RunEvent }) {
  const [open, setOpen] = useState(ev.isError);
  const args = ev.name === 'bash' ? String(ev.args?.command ?? '') : ev.args?.path ? String(ev.args.path) : JSON.stringify(ev.args ?? {}).slice(0, 100);
  return <div class="tool" onClick={() => setOpen(!open)}>
    <span class={ev.isError ? 'err' : 'ok'}>{ev.isError ? '✗' : '✓'}</span> {ev.name} <span>{args.length > 110 ? args.slice(0, 110) + '…' : args}</span> <span>· {ev.ms}ms</span>
    {open && <pre>{String(ev.text ?? '')}</pre>}
  </div>;
}

function Thread({ run, onChange }: { run: Run; onChange: () => void }) {
  const events = useEvents(run.id);
  const items = useMemo(() => toItems(events, run.task), [events, run.task]);
  const end = useRef<HTMLDivElement>(null);
  const [msg, setMsg] = useState('');
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [items.length]);
  const waitingId = run.waitingFor?.id;
  const answer = async (a: 'yes' | 'always' | 'no') => { if (waitingId) { await api.answer(run.id, waitingId, a); onChange(); } };
  const send = async () => { if (!msg.trim()) return; await api.message(run.id, msg.trim()); setMsg(''); };
  const cached = run.tokens.cacheRead;
  return <div class="main">
    <div class="head">
      <h2>{run.task.length > 140 ? run.task.slice(0, 140) + '…' : run.task}</h2>
      <div class="meta">
        <span class={`pill ${stateTone(run.state)}`}>{run.state === 'waiting' ? 'needs you' : run.state}</span>
        <span>{run.workspace ?? 'main'}</span><span>· {run.calls} calls</span><span>· {tok(run.tokens.input + cached + run.tokens.output)} tokens</span>
        {run.cost !== undefined && <span>· {money(run.cost)}</span>}<span>· started {ago(run.started)} ago</span>
      </div>
    </div>
    <div class="scroll">
      {items.map((it, i) => it.kind === 'user' ? <div class="msg user" key={i}>{it.text}</div>
        : it.kind === 'text' ? <div class="msg" key={i}>{it.text}</div>
        : it.kind === 'tool' ? <Tool key={i} ev={it.ev} />
        : it.kind === 'note' ? <div class="note" key={i}>{it.text}</div>
        : it.kind === 'error' ? <div class="err-text" key={i}>{it.text}</div>
        : it.kind === 'perm' ? (run.waitingFor?.id === it.ev.id
            ? <div class="ask" key={i}><b>Permission needed</b> <span class="pill warn">{it.ev.kind}</span><code>{it.ev.summary}</code><div class="sub">{it.ev.reason}</div>
                <div class="btns"><button class="primary" onClick={() => answer('yes')}>Allow once</button><button onClick={() => answer('always')}>Always this run</button><button class="danger" onClick={() => answer('no')}>Decline</button></div></div>
            : <div class="note" key={i}>asked: {it.ev.summary}</div>)
        : <div class="endcard" key={i}><b>{it.ev.ending}</b>{it.ev.reason ? ` · ${it.ev.reason}` : ''}<div class="sub">{it.ev.calls} calls · {it.ev.seconds}s{it.ev.cost !== undefined ? ` · ${money(it.ev.cost)}` : ''}</div></div>)}
      <div ref={end} />
    </div>
    <div class="composer">
      <input value={msg} placeholder={live(run.state) ? 'Send an instruction to the agent…' : 'This run has ended'} disabled={!live(run.state)} onInput={(e) => setMsg((e.target as HTMLInputElement).value)} onKeyDown={(e) => e.key === 'Enter' && send()} />
      <button disabled={!live(run.state) || !msg.trim()} onClick={send}>Send</button>
      <button class="danger" disabled={!live(run.state)} onClick={async () => { await api.abort(run.id); onChange(); }}>Stop</button>
    </div>
  </div>;
}

function NewThread({ project, workspaces, defaultWs, onStarted }: { project: Project; workspaces: Workspace[]; defaultWs: string; onStarted: (r: Run) => void }) {
  const [task, setTask] = useState('');
  const [ws, setWs] = useState(defaultWs);
  const [newName, setNewName] = useState('');
  const [flags, setFlags] = useState('');
  const [err, setErr] = useState('');
  useEffect(() => setWs(defaultWs), [defaultWs]);
  const start = async () => {
    setErr('');
    try {
      const target = ws === '__new' ? newName.trim() : ws;
      const r = await api.startRun(project.path, target || 'main', task.trim(), flags.trim() ? flags.trim().split(/\s+/) : []);
      setTask(''); onStarted(r);
    } catch (e) { setErr(String((e as Error).message)); }
  };
  return <div class="main"><div class="head"><h2>New thread in {project.name}</h2><div class="meta">One agent run in its own git workspace. You can answer its questions here and review the diff before anything is pushed.</div></div>
    <div class="scroll"><div style="display:grid;gap:12px;max-width:640px">
      <label>What should the agent do?<textarea value={task} onInput={(e) => setTask((e.target as HTMLTextAreaElement).value)} placeholder="Fix the failing test in src/…" /></label>
      <label>Workspace<select value={ws} onChange={(e) => setWs((e.target as HTMLSelectElement).value)}>{workspaces.map((w) => <option value={w.name}>{w.name === 'main' ? `main checkout (${w.branch})` : `${w.name} (${w.branch})`}</option>)}<option value="__new">New workspace…</option></select></label>
      {ws === '__new' && <label>New workspace name<input value={newName} placeholder="fix-login-test" onInput={(e) => setNewName((e.target as HTMLInputElement).value)} /></label>}
      <label>Options (flags for <code>zrun code</code>)<input value={flags} placeholder="--model gemini-3.5-flash --max-cost 2 --price 0.3,2.5" onInput={(e) => setFlags((e.target as HTMLInputElement).value)} /></label>
      {err && <div class="err-text">{err}</div>}
      <div><button class="primary" disabled={!task.trim() || (ws === '__new' && !newName.trim())} onClick={start}>Start</button></div>
    </div></div></div>;
}

function Diff({ patch }: { patch: string }) {
  return <div class="diff">{patch.split('\n').map((l) => <div class={l.startsWith('+') && !l.startsWith('+++') ? 'a' : l.startsWith('-') && !l.startsWith('---') ? 'd' : l.startsWith('@@') ? 'h' : ''}>{l || ' '}</div>)}</div>;
}

function Changes({ cwd, ghAvailable, taskHint }: { cwd: string; ghAvailable: boolean; taskHint: string }) {
  const [st, reload] = usePoll(() => api.changes(cwd), 4000, [cwd]);
  const [pr, reloadPr] = usePoll(() => api.pr(cwd).catch(() => null), 15000, [cwd]);
  const [sel, setSel] = useState<FileChange>();
  const [patch, setPatch] = useState('');
  const [msg, setMsg] = useState('');
  const [note, setNote] = useState('');
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { setSel(undefined); setPatch(''); setNote(''); }, [cwd]);
  useEffect(() => { if (sel) api.patch(cwd, sel.path).then((r) => setPatch(r.patch)).catch(() => setPatch('')); }, [cwd, sel?.path]);
  if (!st) return <div class="empty">Loading…</div>;
  if ('error' in st) return <div class="empty">{st.error}</div>;
  const s: RepoStatus = st;
  const act = async (f: () => Promise<{ ok: boolean; error?: string; url?: string; output?: string }>, okText: string) => {
    setBusy(true); setNote('');
    try { const r = await f(); setNote(r.ok ? `${okText}${r.url ? ` ${r.url}` : ''}` : r.error ?? 'failed'); reload(); reloadPr(); } catch (e) { setNote(String((e as Error).message)); }
    setBusy(false);
  };
  const adds = s.files.reduce((n, f) => n + f.additions, 0), dels = s.files.reduce((n, f) => n + f.deletions, 0);
  return <div>
    <h3>Changes <span class="pill">{s.branch}</span></h3>
    <div class="sub" style="padding:0 14px 6px">{s.files.length} files · <span class="add">+{adds}</span> <span class="del">−{dels}</span> · {s.commitsAhead} commit(s) ahead of {s.base ?? 'base'}{s.dirty ? ` · ${s.dirty} uncommitted` : ''}</div>
    {s.files.length === 0 && <div class="empty">No changes yet.</div>}
    {s.files.map((f) => <div class={`file ${sel?.path === f.path ? 'sel' : ''}`} onClick={() => setSel(f)}><span>{f.status}</span><span class="p">{f.path}</span><span class="add">+{f.additions}</span><span class="del">−{f.deletions}</span></div>)}
    {sel && <Diff patch={patch} />}
    {s.dirty > 0 && <div class="box"><input value={msg} placeholder="Commit message" onInput={(e) => setMsg((e.target as HTMLInputElement).value)} /><button disabled={busy || !msg.trim()} onClick={() => act(() => api.commit(cwd, msg.trim()), 'committed').then(() => setMsg(''))}>Commit all changes</button></div>}
    {s.commitsAhead > 0 && s.dirty === 0 && <div class="box">
      <button disabled={busy} onClick={() => act(() => api.push(cwd), 'pushed')}>{s.upstream ? `Push (${s.ahead} ahead)` : 'Push branch to origin'}</button>
      {ghAvailable && !pr && <><input value={title} placeholder={taskHint.slice(0, 70) || 'Pull request title'} onInput={(e) => setTitle((e.target as HTMLInputElement).value)} /><button class="primary" disabled={busy} onClick={() => act(() => api.createPr(cwd, title.trim() || taskHint.slice(0, 70), `Created from zrun.\n\n${taskHint}`, false), 'PR opened')}>Open pull request</button></>}
      {!ghAvailable && <div class="sub">Install the GitHub CLI (gh) to open pull requests from here.</div>}
    </div>}
    {pr && <div class="box"><div><a href={pr.url} target="_blank" rel="noreferrer">#{pr.number} {pr.title}</a></div><div class="sub">{pr.state}{pr.isDraft ? ' · draft' : ''}{pr.checks ? ` · checks ${pr.checks}` : ''}</div></div>}
    {note && <div class="box"><div class={note.startsWith('committed') || note.startsWith('pushed') || note.startsWith('PR') ? 'sub' : 'err-text'}>{note}</div></div>}
  </div>;
}

function App() {
  const [data, reloadState] = usePoll(api.state, 2000, []);
  const [projectPath, setProjectPath] = useState<string>();
  const [wsName, setWsName] = useState('main');
  const [runId, setRunId] = useState<string>();
  const [composing, setComposing] = useState(false);
  const [addPath, setAddPath] = useState('');
  const [addErr, setAddErr] = useState('');
  const project = data?.projects.find((p) => p.path === projectPath) ?? data?.projects[0];
  const [workspaces] = usePoll(() => (project ? api.workspaces(project.path) : Promise.resolve([] as Workspace[])), 4000, [project?.path]);
  const wsList = workspaces ?? [];
  const runs = (data?.runs ?? []).filter((r) => r.project === project?.path);
  const ws = wsList.find((w) => w.name === wsName) ?? wsList[0];
  const wsRuns = runs.filter((r) => r.cwd === ws?.dir || (!r.workspace && ws?.name === 'main'));
  const run = (data?.runs ?? []).find((r) => r.id === runId);
  const needs = (data?.runs ?? []).filter((r) => r.state === 'waiting').length;
  useEffect(() => { document.title = needs ? `(${needs}) zrun · needs you` : 'zrun'; }, [needs]);
  const add = async () => { setAddErr(''); try { const p = await api.addProject(addPath.trim()); setAddPath(''); setProjectPath(p.path); reloadState(); } catch (e) { setAddErr(String((e as Error).message)); } };
  const showRight = !!ws && !composing;
  return <div class={`app ${showRight ? '' : 'no-right'}`}>
    <div class="col side">
      <div class="brand"><span>zrun</span>{needs > 0 && <span class="pill warn">{needs} need you</span>}</div>
      <h3>Project</h3>
      <div style="padding:0 14px 8px"><select value={project?.path} onChange={(e) => { setProjectPath((e.target as HTMLSelectElement).value); setRunId(undefined); setComposing(false); setWsName('main'); }}>{(data?.projects ?? []).map((p) => <option value={p.path}>{p.name}</option>)}</select></div>
      <div style="padding:0 14px 8px;display:flex;gap:6px"><input value={addPath} placeholder="Add a project by path" onInput={(e) => setAddPath((e.target as HTMLInputElement).value)} /><button onClick={add} disabled={!addPath.trim()}>Add</button></div>
      {addErr && <div class="err-text" style="padding:0 14px 8px">{addErr}</div>}
      <div style="padding:6px 14px"><button class="primary" style="width:100%" disabled={!project} onClick={() => { setComposing(true); setRunId(undefined); }}>New thread</button></div>
      <h3>Workspaces</h3>
      {wsList.map((w) => <div class={`row ${ws?.name === w.name ? 'sel' : ''}`} onClick={() => { setWsName(w.name); setComposing(false); setRunId(undefined); }}>
        <span class={`dot ${w.runs.length ? 'running' : ''}`} /><div class="grow"><div class="name">{w.name}</div><div class="sub">{w.branch}{w.status ? ` · ${w.status.commitsAhead} ahead${w.status.dirty ? ` · ${w.status.dirty} dirty` : ''}` : ''}</div></div></div>)}
      <h3>Threads</h3>
      {wsRuns.length === 0 && <div class="sub" style="padding:0 14px">No threads in this workspace yet.</div>}
      {wsRuns.map((r) => <div class={`row ${runId === r.id ? 'sel' : ''}`} onClick={() => { setRunId(r.id); setComposing(false); }}>
        <span class={`dot ${r.state}`} /><div class="grow"><div class="name">{r.task}</div><div class="sub">{r.state === 'waiting' ? 'needs you' : r.state} · {ago(r.started)} ago{r.cost !== undefined ? ` · ${money(r.cost)}` : ''}</div></div></div>)}
    </div>
    {composing && project ? <NewThread project={project} workspaces={wsList} defaultWs={ws?.name ?? 'main'} onStarted={(r) => { setComposing(false); setRunId(r.id); setWsName(r.workspace ?? 'main'); reloadState(); }} />
      : run ? <Thread run={run} onChange={reloadState} />
      : <div class="main"><div class="empty">{project ? 'Pick a thread, or start a new one.' : data ? 'Add a project to begin: paste the path of a git repository.' : 'Loading…'}</div></div>}
    {showRight && ws && <div class="col right"><Changes cwd={ws.dir} ghAvailable={data?.ghAvailable ?? false} taskHint={run?.task ?? ''} /></div>}
  </div>;
}

render(<App />, document.getElementById('root')!);
