import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selfArgv, selfCommand, selfParts, isBinary, buildStamp } from '../../src/core/paths.js';
import { claudeSettings, codexHookArgs, codexMcpArgs } from '../../src/agents/run.js';
import { version } from '../../src/version.js';

const q = (s: string) => `'${s}'`;

test('node mode runs zrun as node plus the script', () => {
  assert.equal(isBinary(), false);
  const { node, cli } = selfParts();
  assert.equal(node, process.execPath);
  assert.match(cli, /cli\.js$/);
  assert.deepEqual(selfArgv(), [node, [cli]]);
  assert.equal(selfCommand(q), `'${node}' '${cli}'`);
});

test('binary mode runs zrun as the executable alone', () => {
  process.env.ZRUN_FORCE_BINARY = '1';
  try {
    assert.equal(isBinary(), true);
    assert.deepEqual(selfParts(), { node: process.execPath, cli: '' });
    assert.deepEqual(selfArgv(), [process.execPath, []]);
    assert.equal(selfCommand(q), `'${process.execPath}'`);
    assert.ok(buildStamp() > 0, 'build stamp comes from the executable');
  } finally {
    delete process.env.ZRUN_FORCE_BINARY;
  }
});

test('generated hook and MCP commands have no empty script argument without a cli', () => {
  const s = JSON.stringify(claudeSettings('/bin/zrun', '', 'builder'));
  assert.ok(s.includes('\\"/bin/zrun\\" hook stop'), s.slice(0, 200));
  assert.ok(!s.includes('\\"\\"'));
  const mcp = codexMcpArgs('/bin/zrun', '', 'tok', 'builder').join(' ');
  assert.ok(mcp.includes('args=["mcp"]'));
  assert.ok(codexHookArgs('/bin/zrun', '').every((a) => !a.includes('"" hook')));
});

test('version comes from package.json when nothing is embedded', () => {
  assert.match(version(), /^\d+\.\d+\.\d+/);
});
