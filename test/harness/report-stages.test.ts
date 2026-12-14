import { test } from "node:test";
import assert from "node:assert/strict";
import { summarize, renderReport } from "../../src/runlog/report.js";

test("report: time per stage and how changes ended", () => {
  const ev: any[] = [
    { t: 1, kind: "session", agent: "claude", role: "builder", label: "a" },
    { t: 2, kind: "turn_end", label: "a", ms: 40_000, files: 1, lines: 5 },
    { t: 3, kind: "turn_end", label: "a", ms: 20_000, files: 1, lines: 5 },
    { t: 4, kind: "turn_end", label: "a", ms: 20_000, files: 1, lines: 5 },
    { t: 5, kind: "stage", builder: "a", stage: "tests", ms: 60_000 },
    { t: 6, kind: "stage", builder: "a", stage: "review", ms: 30_000 },
    { t: 7, kind: "gate", label: "a", failed: ["x"], attempt: 2, giveUp: true },
    { t: 8, kind: "stuck", builder: "a", stage: "tests", round: 2 },
  ];
  const r = summarize(ev);
  assert.deepEqual(r.stages.map((s) => [s.stage, s.avgSec]), [["build", 27], ["tests", 60], ["review", 30]]);
  assert.deepEqual(r.endings, { passed: 1, gatedOut: 1, budgetOut: 0, stuck: 1, humanStopped: 0 });
  assert.match(renderReport(r), /how changes ended: 1 passed, 1 gated out/);
});
