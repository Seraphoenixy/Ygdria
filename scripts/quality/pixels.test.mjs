import assert from "node:assert/strict";
import test from "node:test";
import { comparePixels } from "./pixels.cjs";

// 工程检查 视觉差异计算
test("pixel comparison counts a changed pixel once and ignores small channel differences", () => {
  const base = Buffer.from([0, 0, 0, 255, 0, 0, 0, 255]);
  assert.equal(comparePixels(base, base).ratio, 0);
  const actual = Buffer.from([24, 1, 8, 255, 25, 30, 40, 255]);
  const result = comparePixels(base, actual);
  assert.equal(result.changed, 1);
  assert.equal(result.ratio, 0.5);
  assert.equal(result.diff[6], 255);
});

// 工程检查 视觉差异计算
test("invalid screenshots fail instead of producing a zero difference", () => {
  for (const length of [0, 3, 8]) {
    assert.throws(() => comparePixels(Buffer.alloc(4), Buffer.alloc(length)));
  }
});
