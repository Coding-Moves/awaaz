import assert from "node:assert/strict";
import test from "node:test";
import {
  audioDurationSeconds,
  nextProgressPercent,
  progressPercent,
  realTimeFactor,
} from "../lib/tts-metrics.mjs";

test("converts generated sample counts to audio duration", () => {
  assert.equal(audioDurationSeconds(77_400, 24_000), 3.225);
  assert.equal(audioDurationSeconds(1, 0), 0);
  assert.equal(audioDurationSeconds(Number.NaN, 24_000), 0);
});

test("calculates real-time factor and rejects unusable measurements", () => {
  assert.equal(realTimeFactor(3_225, 3.225), 1);
  assert.equal(realTimeFactor(47_328, 3.225), 14.675348837209303);
  assert.equal(realTimeFactor(100, 0), null);
  assert.equal(realTimeFactor(-1, 1), null);
});

test("quantizes progress to changed whole percentages", () => {
  assert.equal(progressPercent(0, 10_000), 0);
  assert.equal(progressPercent(9_999, 10_000), 99);
  assert.equal(progressPercent(10_000, 10_000), 100);
  assert.equal(progressPercent(1, 0), null);
  assert.equal(nextProgressPercent(1_000, 10_000, -1), null);
  assert.equal(nextProgressPercent(44, 44, -1), null);
  assert.equal(nextProgressPercent(1_000_000, 10_000_000, 10), null);
  assert.equal(nextProgressPercent(2_000_000, 10_000_000, 10), 20);
});

test("keeps progress worker messages proportional to visible progress", () => {
  const total = 92_364_770;
  const networkRead = 16_384;
  let lastPercent = -1;
  let reportCount = 0;

  for (let loaded = 0; loaded <= total; loaded += networkRead) {
    const next = nextProgressPercent(loaded, total, lastPercent);
    if (next !== null) {
      lastPercent = next;
      reportCount++;
    }
  }
  const final = nextProgressPercent(total, total, lastPercent);
  if (final !== null) {
    lastPercent = final;
    reportCount++;
  }

  assert.equal(lastPercent, 100);
  assert.ok(reportCount <= 101, `expected at most 101 progress updates, got ${reportCount}`);
});
