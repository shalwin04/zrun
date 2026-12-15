# Contributing

Thanks for helping. zrun is small on purpose: TypeScript, zero runtime dependencies, one daemon.

## Setup

```bash
npm install
npm run build
npm test
```

Node 20+, git, and tmux 3.2+ are needed for the full suite. Tests that need a real `claude` binary or tmux skip themselves when it is missing.

## Rules of the road

- **Tests live in `test/`**, mirroring `src/`. Fix a bug with a test that fails first.
- **No runtime dependencies.** Dev dependencies are fine. Ask before adding a runtime one.
- **Humans win over agents.** Any change that lets an agent override a person's edit or decision will be rejected.
- **Fail open.** A failure in zrun must never break the agent it wraps.
- **Never push.** zrun merges locally only.
- **Docs travel with code.** User-facing changes update `docs/site/`; a test fails when a command, setting or environment variable is undocumented.
- **Keep the public docs in step.** `npm run docs:sync` checks the version, the roadmap, and that the site documents every command, config key and variable. It checks the site too when `../zrun-web` is next to this repo.
- **Be honest in docs.** Mark what is verified and what is not. Do not quote figures from sources you did not read.

## Pull requests

Keep them small and focused. Describe what changed and how you tested it (a real-agent run counts for a lot). `npm test` must pass.

## Conduct

Be kind. See [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Licensing

By contributing you agree your work is licensed under Apache-2.0, the project license.
