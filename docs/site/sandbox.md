---
title: Sandbox and containers
description: What zrun's command guard does, what it does not, and a container recipe.
---
# Sandbox and containers

zrun is not a sandbox. Its command guard refuses a fixed list of dangerous commands (force pushes, `reset --hard`, broad deletes, `sudo`, piping a download into a shell, publishing packages, destroying infrastructure, dropping data, reading SSH and cloud credentials) and anything you add to `blockedCommands` in `.zrun/harness.json`. It matches text, so a determined or confused agent can get around it. For real isolation, run the agent in a container or VM.

## Recipe (starting point, not tested by us)

Mount only the workspace, keep your home directory out, and pass the API key in as an environment variable:

```bash
docker run --rm -it \
  -v "$PWD":/work -w /work \
  -e ANTHROPIC_API_KEY \
  --cap-drop ALL --security-opt no-new-privileges \
  your-agent-image zrun run claude
```

Give the container network access only to the model API host if your setup allows it. The zrun daemon socket lives in your home directory, so for coordination between containers mount it explicitly or run the daemon inside the same container.

Use one workspace per container (`zrun workspace new <name>`), so a container can only damage its own branch.
