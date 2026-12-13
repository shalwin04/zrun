---
title: Privacy and security
description: What zrun stores and what leaves your machine.
---
# Privacy and security

Everything is local. The daemon socket is owner-only and each session has its own token. `zrun init` shows what is stored before creating `.zrun/`. `zrun integrate` merges locally and never pushes. Token and cost figures are read from agent transcripts on your disk. `zrun uninstall --all` deletes zrun's data.
