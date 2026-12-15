# Security

## Reporting a vulnerability

Please do not open a public issue. Report privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability** (private vulnerability reporting), with steps to reproduce. We aim to acknowledge within 3 working days.

## What zrun protects, and what it does not

- The daemon listens on a Unix socket readable only by your user; each agent session has its own random token.
- Data stays on your machine (OS data directory and `.zrun/`). Run logs and cost data are local.
- `zrun integrate` merges locally and never pushes.
- The command guard and protected paths refuse a fixed list of dangerous actions. **zrun is not a sandbox**: it matches text and cannot stop a determined or confused agent. Use a container or VM for real isolation ([docs/site/sandbox.md](docs/site/sandbox.md)).
- Agents run with your permissions and send code to their model provider. That is the agent's behaviour, not zrun's.

## Supported versions

Pre-1.0: only the latest release is supported.
