---
title: Review, tests and autonomy
description: Reviewer, tester, the autonomy dial and the board.
---
# Review, tests and autonomy

```bash
zrun autonomy supervised|gated|autonomous
zrun review off|on|auto|commit
zrun tester off|auto
zrun test            # send the latest change to the tester now
```

- **supervised**: you review; agents advise.
- **gated**: review runs each turn and blocks commits until approved.
- **autonomous**: tester then reviewer, then landing, without you.

One reviewer serves several builders through a queue. Round limits (`review.maxRounds`, `tester.maxRounds`) escalate to the board's NEEDS YOU: `s` waive review, `c` allow one more round.

`zrun report` shows turns, first-pass rate, retries, review results and token cost per role (estimates; override prices in `<data dir>/prices.json`). `zrun receipts` shows what each turn passed.

Reviewer and tester start each change from a clean conversation and see only the tools they need, which keeps their cost per change flat. `zrun report` shows the effect (the `prefix/turn` column and the "zrun tax" line).

The reviewer is shown automatic flags when a change skips or deletes tests, silences a check, or removes assertions. If the tests or the review report the same problem twice in a row, zrun stops the automatic rounds and asks you instead of repeating them.
