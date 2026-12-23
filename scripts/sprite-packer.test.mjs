import test from 'node:test';
import assert from 'node:assert/strict';
import { packSprites } from './sprite-packer.mjs';

test('packs every item into a square sheet without overlaps', () => {
  const items = [
    { width: 238, height: 40 },
    { width: 229, height: 40 },
    { width: 90, height: 40 },
    { width: 50, height: 16 },
    { width: 36, height: 16 },
    { width: 21, height: 16 },
  ];
  const { width, height, items: packed } = packSprites(items);

  assert.equal(width, height);
  assert.equal(packed.length, items.length);
  assert.deepEqual(
    packed.map((item) => item.width),
    [238, 229, 90, 50, 36, 21],
  );

  for (const item of packed) {
    assert.ok(Number.isInteger(item.x) && Number.isInteger(item.y));
    assert.ok(item.x >= 0 && item.y >= 0);
    assert.ok(item.x + item.width <= width);
    assert.ok(item.y + item.height <= height);
  }

  for (let i = 0; i < packed.length; i++) {
    for (let j = i + 1; j < packed.length; j++) {
      const a = packed[i];
      const b = packed[j];
      const overlaps =
        a.x < b.x + b.width &&
        b.x < a.x + a.width &&
        a.y < b.y + b.height &&
        b.y < a.y + a.height;
      assert.ok(!overlaps, `${a.width}×${a.height} overlaps ${b.width}×${b.height}`);
    }
  }
});

test('an empty sheet has no size', () => {
  assert.deepEqual(packSprites([]), { width: 0, height: 0, items: [] });
});
