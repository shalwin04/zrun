"""Harbor agent adapter for `zrun code`.

Written against Harbor's current custom-agent docs (BaseInstalledAgent with install() and run()); the first live run may still
need small fixes. Run it with the package on PYTHONPATH:

  PYTHONPATH=eval/harbor harbor run -d terminal-bench@2.0 -a zrun_harbor:ZrunCodeAgent -m gemini/<model> -l 1

Host environment: the provider key (ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY), ZRUN_NPM_SPEC (what to
npm-install in the container, default @zlock/zrun@next), and optional limits: ZRUN_EVAL_MAX_CALLS, ZRUN_EVAL_MAX_MINUTES,
ZRUN_EVAL_VERIFY=1 (add the verification round), ZRUN_EVAL_PRICE ("in,out[,cacheRead[,cacheWrite]]" dollars per million tokens) with ZRUN_EVAL_MAX_COST.
"""

import json
import os
import re
import shlex

from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

KEYS = [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "OPENROUTER_API_KEY",
    "ZRUN_API_KEY",
]

# Harbor model prefix -> (zrun provider, base url or None, key env var for that endpoint)
PROVIDERS = {
    "anthropic": ("anthropic", None, "ANTHROPIC_API_KEY"),
    "openai": ("openai", None, "OPENAI_API_KEY"),
    "gemini": ("gemini", None, "GEMINI_API_KEY"),
    "google": ("gemini", None, "GEMINI_API_KEY"),
    "openrouter": ("openai", "https://openrouter.ai/api/v1", "OPENROUTER_API_KEY"),
}

LOG_DIR = "/logs/agent"
LOG_FILE = f"{LOG_DIR}/zrun-code.jsonl"

NODE_INSTALL = (
    'if ! command -v node >/dev/null 2>&1 || [ "$(node -p \'process.versions.node.split(".")[0]\')" -lt 20 ]; then '
    "if command -v apt-get >/dev/null 2>&1; then "
    "apt-get update -qq && apt-get install -y -qq curl ca-certificates && "
    "curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y -qq nodejs; "
    'else echo "node 20+ is required and apt-get is not available" >&2; exit 1; fi; fi'
)


def valid_price(raw: str | None) -> str | None:
    """A usable "in,out[,cacheRead[,cacheWrite]]" string, else None (a placeholder such as <in>,<out> is ignored with a warning)."""
    if not raw:
        return None
    try:
        parts = [float(x) for x in raw.split(",")]
    except ValueError:
        print(f"ZRUN_EVAL_PRICE={raw!r} is not numbers; ignoring it (no cost shown, no dollar cap)")
        return None
    return raw if 2 <= len(parts) <= 4 else None


class ZrunCodeAgent(BaseInstalledAgent):
    @staticmethod
    def name() -> str:
        return "zrun-code"

    async def install(self, environment: BaseEnvironment) -> None:
        await self.exec_as_root(environment, command=NODE_INSTALL)
        spec = os.environ.get("ZRUN_NPM_SPEC", "@zlock/zrun@next")
        await self.exec_as_root(environment, command=f"npm install -g {shlex.quote(spec)} && zrun --version")

    def _parse_model_name(self, model_name: str) -> tuple[str, str]:
        if "/" in model_name:
            prefix, model = model_name.split("/", 1)
            return prefix, model
        return "anthropic", model_name

    @with_prompt_template
    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        env = {k: os.environ[k] for k in KEYS if k in os.environ}
        prefix, model = self._parse_model_name(self.model_name or "anthropic/unset")
        provider, base_url, key_var = PROVIDERS.get(prefix, ("openai", None, "OPENAI_API_KEY"))
        if key_var in os.environ:
            env["ZRUN_API_KEY"] = os.environ[key_var]
        if "ZRUN_API_KEY" not in env and not any(k in env for k in KEYS):
            # fail here, with the reason, instead of a trial that scores 0 after the agent exits on a missing key
            raise RuntimeError(f"{key_var} is not set in the environment of the harbor process; export it before `harbor run`")
        args = [
            "zrun", "code", shlex.quote(instruction),
            "--provider", provider,
            "--model", shlex.quote(model),
            "--cwd", '"$PWD"',
            "--allow-outside",  # the container is the sandbox
            "--log", LOG_FILE,
            "--max-calls", shlex.quote(os.environ.get("ZRUN_EVAL_MAX_CALLS", "120")),
            "--max-minutes", shlex.quote(os.environ.get("ZRUN_EVAL_MAX_MINUTES", "25")),
        ]
        if os.environ.get("ZRUN_EVAL_VERIFY") == "1":
            args.append("--verify")
        if base_url:
            args += ["--base-url", shlex.quote(base_url)]
        price = valid_price(os.environ.get("ZRUN_EVAL_PRICE"))
        if price:
            args += ["--price", shlex.quote(price)]  # quoted: an unquoted "<in>,<out>" is a shell redirect
            if os.environ.get("ZRUN_EVAL_MAX_COST"):
                args += ["--max-cost", shlex.quote(os.environ["ZRUN_EVAL_MAX_COST"])]
        await self.exec_as_agent(environment, command=f"mkdir -p {LOG_DIR}", env=env)
        # a run that ends on a budget exits 1; that is a result, not a harness error, so the verifier still runs
        result = await self.exec_as_agent(environment, command=" ".join(args) + f" 2>&1 | tee {LOG_DIR}/zrun-code.out || true", env=env)
        # a provider error (quota, auth, outage) is an infrastructure failure, not an agent result: surface it as an exception
        # so it is not counted as the agent failing the task
        if re.search(r"^error \(", getattr(result, "stdout", "") or "", re.M):
            raise RuntimeError("zrun code ended on a provider error; see agent/zrun-code.out")

    def populate_context_post_run(self, context: AgentContext) -> None:
        log = self.logs_dir / "zrun-code.jsonl"
        if not log.exists():
            print(f"zrun code log not found: {log}")
            return
        inp = outp = cache_read = cache_write = 0
        for line in log.read_text().splitlines():
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                continue
            if ev.get("kind") == "response":
                u = ev.get("response", {}).get("usage", {})
                inp += u.get("input", 0)
                outp += u.get("output", 0)
                cache_read += u.get("cacheRead", 0)
                cache_write += u.get("cacheWrite", 0)
        ending = next((json.loads(l).get("ending") for l in reversed(log.read_text().splitlines()) if '"kind":"end"' in l), None)
        calls = sum(1 for l in log.read_text().splitlines() if '"kind":"response"' in l)
        context.metadata = {"ending": ending, "model_calls": calls, "verify": os.environ.get("ZRUN_EVAL_VERIFY") == "1"}
        context.n_input_tokens = inp
        context.n_output_tokens = outp
        context.n_cache_tokens = cache_read + cache_write
        price = valid_price(os.environ.get("ZRUN_EVAL_PRICE"))
        if price:
            p = [float(x) for x in price.split(",")]
            while len(p) < 4:
                p.append(p[0])  # unspecified cache prices default to the input price, as zrun code does
            context.cost_usd = (inp * p[0] + outp * p[1] + cache_read * p[2] + cache_write * p[3]) / 1_000_000
