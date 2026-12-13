#!/usr/bin/env node
// Thin launcher. Hooks run several times per agent tool call, so they must start fast: load only what they need.
// Everything else goes through main.ts.
const args = process.argv.slice(2);
if (args[0] === 'hook') {
  const { runHook } = await import('./agents/hooks.js');
  const code = await runHook(args[1] ?? '');
  process.exit(code);
} else {
  await import('./main.js');
}
