import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseSkillFile, discoverSkills, skillRoots, skillsPrompt, skillTool } from '../../src/agent/index.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'zskill-'));
const mk = (root: string, name: string, fm: string, body = 'Do the thing.\n') => {
  fs.mkdirSync(path.join(root, name), { recursive: true });
  fs.writeFileSync(path.join(root, name, 'SKILL.md'), `---\n${fm}\n---\n${body}`);
};

test('front matter: plain, quoted and block values', () => {
  assert.deepEqual(parseSkillFile('---\nname: a\ndescription: "Use for X"\n---\nbody'), { name: 'a', description: 'Use for X', body: 'body' });
  const f = parseSkillFile('---\nname: b\ndescription: >\n  first line\n  second line\n---\nB');
  assert.equal(f.description, 'first line second line');
  assert.equal(parseSkillFile('no front matter').name, undefined);
});

test('discovery: project beats home, .claude skills are read, no description means skipped', () => {
  const root = tmp();
  const home = tmp();
  try {
    mk(path.join(root, '.zrun', 'skills'), 'deploy', 'name: deploy\ndescription: project deploy steps');
    mk(path.join(home, '.zrun', 'skills'), 'deploy', 'name: deploy\ndescription: home deploy steps');
    mk(path.join(root, '.claude', 'skills'), 'lint', 'name: lint\ndescription: fix lint');
    mk(path.join(home, '.claude', 'skills'), 'nodesc', 'name: nodesc');
    const found = discoverSkills(skillRoots(root, home));
    assert.deepEqual(found.map((s) => `${s.name}:${s.description}`).sort(), ['deploy:project deploy steps', 'lint:fix lint']);
    assert.match(skillsPrompt(found), /- deploy: project deploy steps/);
    assert.equal(skillsPrompt([]), '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('skill tool: body on demand, bundled files, no path escape', async () => {
  const root = tmp();
  try {
    mk(root, 'review', 'name: review\ndescription: review code', 'Step 1.\nStep 2.\n');
    fs.mkdirSync(path.join(root, 'review', 'scripts'));
    fs.writeFileSync(path.join(root, 'review', 'scripts', 'check.sh'), 'echo ok');
    fs.writeFileSync(path.join(root, 'secret.txt'), 'nope');
    const tool = skillTool(discoverSkills([{ dir: root, source: 'x' }]));
    const body = await tool.run({ name: 'review' }, { root });
    assert.match(body.text, /Step 1\./);
    assert.match(body.text, /scripts\/check\.sh/);
    assert.doesNotMatch(body.text, /^---/);
    assert.equal((await tool.run({ name: 'review', file: 'scripts/check.sh' }, { root })).text, 'echo ok');
    const esc = await tool.run({ name: 'review', file: '../secret.txt' }, { root });
    assert.ok(esc.isError && /outside/.test(esc.text));
    const none = await tool.run({ name: 'zzz' }, { root });
    assert.ok(none.isError && /Available: review/.test(none.text));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
