#!/usr/bin/env node
// Bundles the app (packages/app) into dist/ui: one JS file, one CSS file, index.html. No runtime dependencies are added to zrun.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'dist', 'ui');
fs.mkdirSync(out, { recursive: true });
const esbuild = path.join(root, 'node_modules', '.bin', 'esbuild' + (process.platform === 'win32' ? '.cmd' : ''));
execFileSync(esbuild, [path.join(root, 'packages/app/src/main.tsx'), '--bundle', '--minify', '--format=esm', '--target=es2022', '--jsx=automatic', '--jsx-import-source=preact', `--outfile=${path.join(out, 'app.js')}`, '--log-level=warning'], { stdio: 'inherit', cwd: root });
for (const f of ['index.html', 'app.css']) fs.copyFileSync(path.join(root, 'packages/app', f), path.join(out, f));
