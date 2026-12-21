import assert from 'node:assert/strict';
import test from 'node:test';
import { runCase } from './runner.mjs';

test('exact-name target survives list reorder in 50/50 local fixture trials', async () => {
  let passed = 0;
  for (let trial = 0; trial < 50; trial++) {
    const result = await runCase();
    assert.equal(result.ok, true, `trial ${trial + 1} should succeed`);
    assert.equal(result.successes, 2);
    assert.equal(result.selected, 'alex-chen');
    assert.ok(result.elapsedMs >= 0);
    passed++;
  }
  assert.equal(passed, 50);
});

test('stale positional index reproduces wrong contact after reorder', async () => {
  const result = await runCase({ race: true });
  assert.equal(result.reproducedWrongClick, true);
  assert.equal(result.expected, 'alex-chen');
  assert.equal(result.actual, 'alex-cheng');
});

test('delayed-loading fixture reports wall-clock latency', async () => {
  const result = await runCase({ delayed: true });
  assert.equal(result.ok, true);
  assert.ok(result.elapsedMs >= 600);
});
