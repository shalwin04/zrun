#!/usr/bin/env node
// Builds a single-file zrun executable (Node single-executable application) for the platform it runs on.
//   npm run build && node scripts/build-binary.mjs [outDir]
// Needs devDependencies esbuild and postject. The result is outDir/zrun-<platform>-<arch>[.exe] (default: dist-bin/).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.resolve(process.argv[2] ?? path.join(root, 'dist-bin'));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const name = `zrun-${process.platform}-${process.arch}${process.platform === 'win32' ? '.exe' : ''}`;
const tmp = fs.mkdtempSync(path.join(out.startsWith(root) ? root : path.dirname(out), '.sea-'));
fs.mkdirSync(out, { recursive: true });

const bin = (n) => path.join(root, 'node_modules', '.bin', n + (process.platform === 'win32' ? '.cmd' : ''));
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit', cwd: root });

try {
  // 1. bundle the compiled ESM into one CommonJS file (SEA runs a CJS script); import.meta.url is rebuilt from __filename
  const bundle = path.join(tmp, 'zrun.cjs');
  run(bin('esbuild'), [
    path.join(root, 'dist/src/cli.js'), '--bundle', '--platform=node', '--format=cjs', `--outfile=${bundle}`,
    '--define:import.meta.url=__zrunImportMetaUrl',
    `--define:__ZRUN_VERSION__=${JSON.stringify(pkg.version)}`,
    `--banner:js=const __zrunImportMetaUrl = require('node:url').pathToFileURL(__filename).href;`,
    '--log-level=warning',
  ]);
  // 2. SEA blob
  const cfg = path.join(tmp, 'sea-config.json');
  const blob = path.join(tmp, 'sea.blob');
  fs.writeFileSync(cfg, JSON.stringify({ main: bundle, output: blob, disableExperimentalSEAWarning: true }));
  run(process.execPath, ['--experimental-sea-config', cfg]);
  // 3. copy node, inject the blob
  const target = path.join(out, name);
  fs.copyFileSync(process.execPath, target);
  fs.chmodSync(target, 0o755);
  if (process.platform === 'darwin') execFileSync('codesign', ['--remove-signature', target], { stdio: 'inherit' });
  const inject = [target, 'NODE_SEA_BLOB', blob, '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2'];
  if (process.platform === 'darwin') inject.push('--macho-segment-name', 'NODE_SEA');
  run(bin('postject'), inject);
  if (process.platform === 'darwin') execFileSync('codesign', ['--sign', '-', target], { stdio: 'inherit' });
  console.log(`built ${target} (${(fs.statSync(target).size / 1e6).toFixed(0)} MB, zrun ${pkg.version})`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
