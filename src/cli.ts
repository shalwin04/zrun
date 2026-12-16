#!/usr/bin/env node
// Thin launcher. Hooks run several times per agent tool call, so they must start fast: load only what they need.
// Everything else goes through main.ts. (No top-level await: the single-file binary is bundled as CommonJS.)
const args = process.argv.slice(2);
if (args[0] === 'hook') {
  void import('./agents/hooks.js').then(async ({ runHook }) => process.exit(await runHook(args[1] ?? '')));
} else {
  void import('./main.js');
}
