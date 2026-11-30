import test from 'node:test';
import assert from 'node:assert/strict';
import { frameDiffScore, MOTION_FLOOR } from './motion.js';

test('frame difference is the mean absolute change, capped at 100', () => {
  assert.equal(MOTION_FLOOR, 8);
  assert.equal(frameDiffScore([10, 20, 30], [10, 20, 30]), 0);
  assert.equal(frameDiffScore([30, 30, 30], [10, 10, 10]), 20);
  assert.equal(frameDiffScore([255], [0]), 100);
  assert.equal(frameDiffScore([1, 2], [1]), 0);
  assert.equal(frameDiffScore([4, 8], null), 0);
});
