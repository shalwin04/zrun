import { spawnSync } from 'node:child_process';
import { projectRoot, selfArgv } from '../core/paths.js';
import { applyRewind, listCheckpoints, planRewind } from '../harness/checkpoint.js';
import { call, ensureDaemon } from '../daemon/client.js';
import path from 'node:path';
import { defaultEngine, termSessionName } from '../term/session.js';
import { listFiles } from './files.js';
import { renderScreen } from './render.js';
import type { BoardState } from './types.js';
import { fileRowsFor, initialView, reduce, splitKeys, type ViewState } from './view.js';

const EMPTY = (root: string): BoardState => ({ root, name: root.split('/').pop() ?? root, projects: [], agents: [], claims: [], attention: [], pipelines: [], activity: [], reviewMode: 'manual', testerMode: 'off', receipts: [], unseen: 0, autonomy: 'supervised', at: Date.now() });

/** The live board. Draws from daemon snapshots once a second and on every key. Returns the exit code. */
export async function runBoard(cwd: string, opts: { view?: 'board' | 'files' } = {}): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write('zrun board needs an interactive terminal.\n');
    return 1;
  }
  await ensureDaemon();
  let view: ViewState = { ...initialView(), tab: opts.view ?? 'board' };
  let root = cwd;
  let state = EMPTY(cwd);
  let fileCache: { root: string; at: number; files: string[]; status: Map<string, string> } | null = null;

  const refresh = async () => {
    try {
      state = await call<BoardState>('cli_board', { cwd: root });
    } catch {
      /* daemon restarting: keep the last picture */
    }
  };
  const files = () => {
    // listing files shells out to git, so keep it for a couple of seconds
    if (!fileCache || fileCache.root !== state.root || Date.now() - fileCache.at > 3000) {
      const l = listFiles(state.root);
      fileCache = { root: state.root, at: Date.now(), ...l };
    }
    return fileRowsFor(fileCache.files, fileCache.status, state, view.open);
  };
  const projectDir = () => projectRoot(state.root);
  const checkpoints = () => (view.mode === 'rewind' ? listCheckpoints(projectDir(), 30) : []);
  const draw = () => {
    const rows = view.tab === 'files' ? files() : [];
    const lines = renderScreen(state, view, rows, { cols: process.stdout.columns || 100, rows: process.stdout.rows || 30 }, true, { checkpoints: checkpoints() });
    process.stdout.write('\u001b[H' + lines.map((l) => l + '\u001b[K').join('\n') + '\u001b[J');
  };

  process.stdout.write('\u001b[?1049h\u001b[?25l');
  process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  process.stdin.resume();
  await refresh();
  draw();
  const timer = setInterval(async () => {
    await refresh();
    draw();
  }, 1000);
  process.stdout.on('resize', draw);

  return await new Promise<number>((resolve) => {
    const done = () => {
      clearInterval(timer);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write('\u001b[?25h\u001b[?1049l');
      resolve(0);
    };
    const handle = async (key: string) => {
      const { view: next, action } = reduce(view, key, { state, files: view.tab === 'files' ? files() : [], checkpoints: checkpoints().map((c) => c.id) });
      view = next;
      if (action.type === 'quit') return done();
      if (action.type === 'jump') {
        try {
          defaultEngine().focus(action.pane.id);
          view = { ...view, message: `jumped to ${action.label}; prefix+b comes back here` };
        } catch {
          view = { ...view, message: `could not reach ${action.label}'s pane` };
        }
      } else if (action.type === 'review') {
        try {
          const r = await call<{ started: boolean; reason?: string }>('cli_review', { cwd: state.root });
          view = { ...view, message: r.started ? 'sent to the reviewer' : (r.reason ?? 'not started') };
        } catch (e) {
          view = { ...view, message: e instanceof Error ? e.message : String(e) };
        }
      } else if (action.type === 'cli') {
        // run the same command the developer would type, and show what it says
        const [self, selfArgs] = selfArgv();
        const r = spawnSync(self, [...selfArgs, ...action.args], { cwd: state.root, encoding: 'utf8', timeout: 120_000 });
        const text = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split('\n');
        view = text.length > 1 ? { ...view, mode: 'output', output: [`zrun ${action.args.join(' ')}`, '', ...text], message: '' } : { ...view, message: text[0] || (r.status === 0 ? `${action.label}: done` : `${action.label}: failed`) };
        await refresh();
      } else if (action.type === 'open') {
        const abs = path.join(state.root, action.path);
        const editor = process.env.VISUAL || process.env.EDITOR || 'vi';
        const q = (x: string) => `'${x.replace(/'/g, `'\\''`)}'`;
        if (process.env.TMUX) {
          // a window of its own in the zrun session, named after the file; it closes when the editor exits
          try {
            const eng = defaultEngine();
            const id = eng.spawn({ session: termSessionName(state.root), cwd: state.root, newWindow: `edit:${path.basename(action.path).slice(0, 18)}`, command: `${editor} ${q(abs)}` });
            eng.focus(id);
            view = { ...view, message: `opened ${action.path} in ${editor}; closing the editor returns here` };
          } catch {
            view = { ...view, message: `could not open ${action.path}` };
          }
        } else {
          // not inside zrun's tmux: hand the terminal to the editor, then come back
          process.stdin.setRawMode(false);
          process.stdout.write('\u001b[?25h\u001b[?1049l');
          spawnSync(editor, [abs], { stdio: 'inherit', shell: true });
          process.stdout.write('\u001b[?1049h\u001b[?25l');
          process.stdin.setRawMode(true);
          view = { ...view, message: '' };
        }
      } else if (action.type === 'seen') {
        try {
          await call('cli_receipt_seen', { cwd: state.root, id: action.id });
          await refresh();
        } catch {
          /* best effort */
        }
      } else if (action.type === 'rewind_plan') {
        const plan = planRewind(projectDir(), action.id);
        view = { ...view, preview: 'error' in plan ? { id: action.id, restore: [], remove: [], error: plan.error } : { id: plan.checkpoint.id, restore: plan.restore, remove: plan.remove } };
      } else if (action.type === 'rewind_apply') {
        const plan = planRewind(projectDir(), action.id);
        if ('error' in plan) view = { ...view, message: plan.error };
        else {
          const { safety } = applyRewind(projectDir(), plan);
          view = { ...view, message: `rewound ${plan.restore.length + plan.remove.length} file(s).${safety ? ` Undo: zrun rewind ${safety.id} --apply` : ''}` };
          fileCache = null;
        }
      } else if (action.type === 'project') {
        root = state.projects[action.index]?.root ?? root;
        await refresh();
      }
      draw();
    };
    let chain: Promise<void> = Promise.resolve();
    process.stdin.on('data', (chunk: string) => {
      // keys are handled one at a time, in order, even when several arrive together
      for (const k of splitKeys(chunk)) chain = chain.then(() => handle(k));
    });
  });
}
