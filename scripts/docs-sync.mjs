#!/usr/bin/env node
// Checks that the places that describe zrun agree. Exit 1 on drift. Run: npm run docs:sync
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const web = process.env.ZRUN_WEB_DIR || path.resolve(root, '../zrun-web');
const read = (p) => fs.readFileSync(p, 'utf8');
const problems = [];
const warn = (m) => problems.push(m);
const body = (t) => t.replace(/^---\n[\s\S]*?\n---\n/, '').replace(/^# .*\n\n?/, '').trim();

const pkg = JSON.parse(read(path.join(root, 'package.json')));
const v = pkg.version;

// 1. version in the CHANGELOG and README
const changelog = read(path.join(root, 'CHANGELOG.md'));
const top = changelog.match(/^## (\S+)/m)?.[1];
if (top !== v) warn(`CHANGELOG top entry is "${top}" but package.json is "${v}"`);
const readme = read(path.join(root, 'README.md'));
const minor = v.split('.').slice(0, 2).join('.');
if (!readme.includes(`(${minor})`)) warn(`README Status does not mention (${minor})`);

// 2. the public roadmap is identical in the repo and on the site
const roadmap = path.join(root, 'docs/ROADMAP.md');
const siteRoadmap = path.join(web, 'src/content/docs/roadmap.md');
if (!fs.existsSync(web)) {
  console.log(`docs-sync: site folder not found at ${web}; checking this repo only (set ZRUN_WEB_DIR to include the site)`);
} else if (fs.existsSync(siteRoadmap)) {
  if (body(read(roadmap)) !== body(read(siteRoadmap))) warn('docs/ROADMAP.md and zrun-web roadmap.md differ');
} else warn(`site roadmap not found at ${siteRoadmap}`);

// 3. site reference pages cover every command, config key and env var documented in the repo
if (fs.existsSync(web)) {
  const names = (file, re) => new Set([...read(file).matchAll(re)].map((m) => m[1]));
  const pairs = [
    ['cli.md', /`zrun ([a-z-]+)/g],
    ['configuration.md', /`((?:[a-z]+\.)+[a-zA-Z]+)`/g],
    ['environment.md', /`(ZRUN_[A-Z_]+)`/g],
  ];
  for (const [f, re] of pairs) {
    const repoNames = names(path.join(root, 'docs/site', f), /`?(zrun [a-z-]+|(?:[a-z]+\.)+[a-zA-Z]+|ZRUN_[A-Z_]+)/g);
    const siteText = read(path.join(web, 'src/content/docs', f));
    for (const n of repoNames) {
      const key = n.replace(/^zrun /, '');
      if (!siteText.includes(key)) warn(`${f}: "${n}" is in the repo docs but not on the site`);
    }
  }
  // 4. install line and beta status on the site
  const install = read(path.join(web, 'src/content/docs/install.md'));
  if (!install.includes('@zlock/zrun@next') && v.includes('-')) warn('site install page does not use @next for a pre-release');
  if (install.includes('@zlock/zrun@next') && !v.includes('-')) warn('site install page still uses @next for a stable release');
  if (!read(path.join(web, 'src/content/docs/introduction.md')).includes(`(${minor})`)) warn(`site introduction does not mention (${minor})`);
}

if (problems.length) {
  console.log(`docs-sync: ${problems.length} drift${problems.length > 1 ? 's' : ''}`);
  for (const p of problems) console.log(`  - ${p}`);
  process.exit(1);
}
console.log(`docs-sync: ok (version ${v})`);
