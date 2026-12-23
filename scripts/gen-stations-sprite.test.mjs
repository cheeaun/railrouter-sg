import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rail = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'src/sg-rail.geo.json'), 'utf8'),
);
const sprite = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'src/stations.json'), 'utf8'),
);
const png = fs.readFileSync(path.join(ROOT, 'src/stations.png'));

const stationFeatures = rail.features.filter(
  (feature) =>
    feature.properties.stop_type === 'station' &&
    feature.properties.station_codes,
);

const expectedCodes = new Set(
  stationFeatures.map((feature) => feature.properties.station_codes),
);
const expectedColors = new Set(
  stationFeatures
    .map((feature) => feature.properties.station_colors)
    .filter(Boolean),
);

test('every station and mini-symbol colour has a sprite entry', () => {
  const actual = new Set(sprite.map(([code]) => code));
  assert.deepEqual(
    [...actual].sort(),
    [...new Set([...expectedCodes, ...expectedColors])].sort(),
  );
});

test('sprite slices stay inside the image and never overlap', () => {
  assert.equal(png.toString('ascii', 1, 4), 'PNG');
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);

  for (const [code, x, y, w, h] of sprite) {
    assert.ok(w > 0 && h > 0, `${code} has an empty box`);
    assert.ok(
      x >= 0 && y >= 0 && x + w <= width && y + h <= height,
      `${code} falls outside the ${width}×${height} sprite`,
    );
  }

  for (let i = 0; i < sprite.length; i++) {
    const [, ax, ay, aw, ah] = sprite[i];
    for (let j = i + 1; j < sprite.length; j++) {
      const [code, bx, by, bw, bh] = sprite[j];
      const overlaps =
        ax < bx + bw && bx < ax + aw && ay < by + bh && by < ay + ah;
      assert.ok(!overlaps, `${sprite[i][0]} overlaps ${code}`);
    }
  }
});
