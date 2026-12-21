"""Harbor agent adapter for `zrun code` (modeled on the pi adapter).

Run:  harbor run -d terminal-bench@2.0 --agent-import-path zrun_harbor:ZrunCodeAgent -m anthropic/<model> -n 4

Environment (host side): the provider key (ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY / OPENROUTER_API_KEY),
ZRUN_NPM_SPEC (what to npm-install in the container, default @zlock/zrun@next), and optional per-run limits:
ZRUN_EVAL_MAX_CALLS, ZRUN_EVAL_MAX_MINUTES, ZRUN_EVAL_MAX_COST, ZRUN_EVAL_PRICE ("in,out[,cacheRead[,cacheWrite]]", $/Mtok).
Harbor's API changes between releases: this was written against the pi adapter's interface and has not run against a live Harbor yet.
"""

import json
import os
import shlex
from pathlib import Path

from harbor.agents.installed.base import BaseInstalledAgent, ExecInput
from harbor.models.agent.context import AgentContext
from harbor.models.trial.paths import EnvironmentPaths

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


class ZrunCodeAgent(BaseInstalledAgent):
    @staticmethod
    def name() -> str:
        return "zrun-code"

    @property
    def _install_agent_template_path(self) -> Path:
        return Path(__file__).parent / "install-zrun.sh.j2"

    def _parse_model_name(self, model_name: str) -> tuple[str, str]:
        if "/" in model_name:
            prefix, model = model_name.split("/", 1)
            return prefix, model
        return "anthropic", model_name

    def create_run_agent_commands(self, instruction: str) -> list[ExecInput]:
        env = {k: os.environ[k] for k in KEYS if k in os.environ}
        prefix, model = self._parse_model_name(self.model_name or "anthropic/unset")
        provider, base_url, key_var = PROVIDERS.get(prefix, ("openai", None, "OPENAI_API_KEY"))
        if key_var in os.environ:
            env["ZRUN_API_KEY"] = os.environ[key_var]
        out = EnvironmentPaths.agent_dir
        log = out / "zrun-code.jsonl"
        args = [
            "zrun", "code", shlex.quote(instruction),
            "--provider", provider,
            "--model", shlex.quote(model),
            "--cwd", '"$PWD"',
            "--allow-outside",  # the container is the sandbox
            "--log", str(log),
            "--max-calls", os.environ.get("ZRUN_EVAL_MAX_CALLS", "120"),
            "--max-minutes", os.environ.get("ZRUN_EVAL_MAX_MINUTES", "25"),
        ]
        if base_url:
            args += ["--base-url", base_url]
        if os.environ.get("ZRUN_EVAL_PRICE"):
            args += ["--price", os.environ["ZRUN_EVAL_PRICE"]]
            if os.environ.get("ZRUN_EVAL_MAX_COST"):
                args += ["--max-cost", os.environ["ZRUN_EVAL_MAX_COST"]]
        return [
            ExecInput(command=f"mkdir -p {out}", env=env),
            ExecInput(command=" ".join(args) + f" 2>&1 | tee {out / 'zrun-code.out'}", env=env),
        ]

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
        context.n_input_tokens = inp
        context.n_output_tokens = outp
        context.n_cache_tokens = cache_read + cache_write
        price = os.environ.get("ZRUN_EVAL_PRICE")
        if price:
            p = [float(x) for x in price.split(",")]
            while len(p) < 4:
                p.append(p[0])  # unspecified cache prices default to the input price (as zrun code does)
            context.cost_usd = (inp * p[0] + outp * p[1] + cache_read * p[2] + cache_write * p[3]) / 1_000_000
