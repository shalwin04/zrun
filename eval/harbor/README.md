# zrun code on Terminal-Bench (Harbor adapter)

Runs `zrun code` as a Harbor "installed agent". Not yet run against a live Harbor: the first step is the smoke test below.

```
uv tool install harbor
cd eval/harbor && uv venv && source .venv/bin/activate && uv pip install -e .

# 0. validate the setup with Harbor's oracle (no model, no cost)
harbor run -d terminal-bench@2.0 -a oracle --task-ids <one-task>

# 1. smoke: one task, one attempt, capped
export ANTHROPIC_API_KEY=...            # API key with a spend limit set in the provider console
export ZRUN_NPM_SPEC=@zlock/zrun@next   # must be a build that includes `zrun code`
export ZRUN_EVAL_PRICE="3,15,0.3,3.75"  # $/Mtok for the model; enables cost and the cap
export ZRUN_EVAL_MAX_COST=1.50
harbor run -d terminal-bench@2.0 --agent-import-path zrun_harbor:ZrunCodeAgent \
  -m anthropic/<model> --task-ids <one-task>
```

Models are `provider/model` (anthropic, openai, gemini, openrouter). Spend control: set a hard limit on the key, then the per-task `ZRUN_EVAL_MAX_COST`, then the run size. See docs/internal/BENCHMARK-IDEATION.md (phases E0 to E4).
