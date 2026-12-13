import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const root = join(import.meta.dirname, "..", "..", "..");
const site = join(root, "docs", "site");
const page = (n: string) => readFileSync(join(site, n + ".md"), "utf8");
const help = () => execFileSync("node", [join(root, "dist", "src", "cli.js"), "help"], { encoding: "utf8" });

test("every CLI command is in the CLI reference", () => {
  const cli = page("cli");
  for (const line of help().split("\n")) {
    const m = line.match(/^\s+zrun (\w+)/);
    if (m) assert.ok(cli.includes("zrun " + m[1]) , `cli.md missing ${m[1]}`);
  }
});

test("every config key is documented", async () => {
  const mod: any = await import(join(root, "dist", "src", "core", "config.js"));
  const cfg = page("configuration");
  for (const k of mod.configKeys()) assert.ok(cfg.includes("`" + k + "`") || cfg.includes(k), `configuration.md missing ${k}`);
});

test("every env var is documented", () => {
  const env = page("environment");
  for (const v of ["ZRUN_HOME","ZRUN_SOCKET","ZRUN_TMUX_SOCKET","ZRUN_TOKEN","ZRUN_NO_SETUP","ZRUN_REVIEW","ZRUN_AGENT_ARGS","ZRUN_HOOK_DUMP","ZRUN_WORKSPACE","ZRUN_WORKSPACE_INDEX"]) assert.ok(env.includes(v), v);
});

test("pages have frontmatter and appear in navigation", () => {
  const nav = JSON.parse(readFileSync(join(site, "navigation.json"), "utf8"));
  const slugs = nav.flatMap((s: any) => s.items.map((i: any) => i.slug));
  for (const f of readdirSync(site).filter((x) => x.endsWith(".md") && x !== "README.md")) {
    const slug = f.replace(/\.md$/, "");
    assert.match(page(slug), /^---\ntitle: .+\ndescription: .+\n---/, slug);
    assert.ok(slugs.includes(slug), `${slug} not in navigation`);
  }
  for (const s of slugs) assert.ok(existsSync(join(site, s + ".md")), s);
});
