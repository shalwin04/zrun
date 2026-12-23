# zrun code on Terminal-Bench (Harbor adapter)

Runs `zrun code` as a Harbor installed agent. Written against Harbor's current custom-agent docs; the first live run may need small fixes.

The Harbor process must be able to import the package, so put it on `PYTHONPATH` (no install needed):

```
# 0. Harbor itself (verified): harbor run -t hello-world/hello-world -a oracle

# 1. oracle on the benchmark, one task (no model, no cost). Task filters: -l <max tasks>, -i "<glob>", -x "<name>"
harbor run -d terminal-bench@2.0 -a oracle -l 1
#    (if the dataset name is rejected: harbor datasets list)

# 2. check the adapter imports (free)
PYTHONPATH=eval/harbor python -c "import zrun_harbor; print(zrun_harbor.ZrunCodeAgent.name())"

# 3. one real task, capped
export GEMINI_API_KEY=...               # a key with a spend limit set in the provider console
export ZRUN_NPM_SPEC=@zlock/zrun@next   # must be a build that includes `zrun code` (0.3.0-beta.1 or later)
export ZRUN_EVAL_PRICE="<in>,<out>"     # $/Mtok for the model; enables cost and the cap
export ZRUN_EVAL_MAX_COST=1.00
PYTHONPATH=eval/harbor harbor run -d terminal-bench@2.0 -a zrun_harbor:ZrunCodeAgent -m gemini/<model> -l 1
harbor view jobs
```

Models are `provider/model` (anthropic, openai, gemini, openrouter). Spend control: a hard limit on the key, then the per-task `ZRUN_EVAL_MAX_COST`, then the run size. The agent log is `agent/zrun-code.jsonl` inside each trial folder; `zrun code inspect <file>` prints it. See docs/internal/BENCHMARK-IDEATION.md (phases E0 to E4).
