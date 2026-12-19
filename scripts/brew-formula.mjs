#!/usr/bin/env node
// Prints the Homebrew formula for a zrun release, from the release's .sha256 files.
//   node scripts/brew-formula.mjs 0.2.0 > Formula/zrun.rb      (run from anywhere; needs network)
// For tests or offline use: ZRUN_SHA_DIR=<dir containing the four .sha256 files>
import fs from 'node:fs';
import path from 'node:path';

const version = process.argv[2];
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error('usage: node scripts/brew-formula.mjs <version, e.g. 0.2.0>');
  process.exit(1);
}
const repo = 'shalwin04/zrun';
const platforms = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'];

async function sha(p) {
  const file = `zrun-${p}.tar.gz.sha256`;
  const text = process.env.ZRUN_SHA_DIR
    ? fs.readFileSync(path.join(process.env.ZRUN_SHA_DIR, file), 'utf8')
    : await (async () => {
        const r = await fetch(`https://github.com/${repo}/releases/download/v${version}/${file}`);
        if (!r.ok) throw new Error(`${file}: HTTP ${r.status}`);
        return r.text();
      })();
  const h = text.trim().split(/\s+/)[0];
  if (!/^[0-9a-f]{64}$/.test(h)) throw new Error(`${file}: not a sha256 (${h.slice(0, 20)})`);
  return h;
}

const h = Object.fromEntries(await Promise.all(platforms.map(async (p) => [p, await sha(p)])));
const url = (p) => `https://github.com/${repo}/releases/download/v${version}/zrun-${p}.tar.gz`;

process.stdout.write(`class Zrun < Formula
  desc "Local-first coordination, review and landing layer for Claude Code and Codex agents"
  homepage "https://run.zerolock.si"
  version "${version}"
  license "Apache-2.0"

  on_macos do
    on_arm do
      url "${url('darwin-arm64')}"
      sha256 "${h['darwin-arm64']}"
    end
    on_intel do
      url "${url('darwin-x64')}"
      sha256 "${h['darwin-x64']}"
    end
  end

  on_linux do
    on_arm do
      url "${url('linux-arm64')}"
      sha256 "${h['linux-arm64']}"
    end
    on_intel do
      url "${url('linux-x64')}"
      sha256 "${h['linux-x64']}"
    end
  end

  depends_on "git"
  depends_on "tmux"

  def install
    bin.install "zrun"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/zrun --version")
  end
end
`);
