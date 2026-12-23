import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import opentype from 'opentype.js';
import pngquant from 'pngquant-bin';
import { Resvg } from '@resvg/resvg-js';
import { packSprites } from './sprite-packer.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RAIL_FILE = path.join(ROOT, 'src/sg-rail.geo.json');
const OUT_IMAGE = path.join(ROOT, 'src/stations.png');
const OUT_SPRITE = path.join(ROOT, 'src/stations.json');
const FONT_FILE = path.join(ROOT, 'scripts/fonts/LTAIdentity-Medium.ttf');

const HEIGHT = 40;
const CORNER_X = 10;
const BORDER = 1;
const FONT_SIZE = 24;
const SPAN_PADDING = 0.3 * FONT_SIZE;
const EDGE_PADDING = 0.4 * FONT_SIZE;
const WORD_SPACING = -0.15 * FONT_SIZE;
const MINI_HEIGHT = 16;

const COLORS = {
  NS: '#d42e12',
  EW: '#009645',
  CG: '#009645',
  NE: '#9900aa',
  CC: '#fa9e0d',
  CE: '#fa9e0d',
  DT: '#005ec4',
  TE: '#9d5b25',
  BP: '#748477',
  SE: '#748477',
  SW: '#748477',
  PE: '#748477',
  PW: '#748477',
  PTC: '#748477',
  STC: '#748477',
};

const SMALL_COLORS = {
  red: COLORS.NS,
  green: COLORS.EW,
  purple: COLORS.NE,
  yellow: COLORS.CC,
  blue: COLORS.DT,
  brown: COLORS.TE,
  gray: COLORS.BP,
};

const inkFor = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  const toLinear = (v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const l =
    0.2126 * toLinear((n >> 16) & 255) +
    0.7152 * toLinear((n >> 8) & 255) +
    0.0722 * toLinear(n & 255);
  return l > 0.4 ? '#000' : '#fff';
};

const labelFor = (code) => code.replace(/^([A-Z]+)(\d+)$/, '$1 $2');
const colorFor = (code) => COLORS[code.match(/^[A-Z]+/)[0]] || COLORS.BP;

const fontBuffer = fs.readFileSync(FONT_FILE);
const font = opentype.parse(
  fontBuffer.buffer.slice(
    fontBuffer.byteOffset,
    fontBuffer.byteOffset + fontBuffer.byteLength,
  ),
);
const fontScale = FONT_SIZE / font.unitsPerEm;
const ascent = font.ascender * fontScale;
const descent = -font.descender * fontScale;
const BASELINE =
  BORDER + SPAN_PADDING + (FONT_SIZE - ascent - descent) / 2 + ascent;

const textAdvance = (label) =>
  font.getAdvanceWidth(label, FONT_SIZE, { kerning: false }) +
  (label.includes(' ') ? WORD_SPACING : 0);

const textPathData = (label, x, y) => {
  const space = label.indexOf(' ');
  if (space === -1) {
    return [font.getPath(label, x, y, FONT_SIZE, { kerning: false }).toPathData(2)];
  }
  const before = label.slice(0, space);
  const after = label.slice(space + 1);
  const beforeAdvance = font.getAdvanceWidth(before, FONT_SIZE, {
    kerning: false,
  });
  const spaceAdvance = font.getAdvanceWidth(' ', FONT_SIZE, {
    kerning: false,
  });
  return [
    font.getPath(before, x, y, FONT_SIZE, { kerning: false }).toPathData(2),
    font
      .getPath(
        after,
        x + beforeAdvance + spaceAdvance + WORD_SPACING,
        y,
        FONT_SIZE,
        { kerning: false },
      )
      .toPathData(2),
  ];
};

const rail = JSON.parse(fs.readFileSync(RAIL_FILE, 'utf8'));
const stationFeatures = rail.features.filter(
  (f) => f.properties.stop_type === 'station' && f.properties.station_codes,
);
const codes = [
  ...new Set(stationFeatures.map((f) => f.properties.station_codes)),
].sort();
const smallCodes = [
  ...new Set(
    stationFeatures
      .map((f) => f.properties.station_colors)
      .filter(Boolean),
  ),
].sort();

const badges = codes.map((code) => {
  const rawParts = code.split('-');
  const parts = rawParts.map((part, index) => {
    const label = labelFor(part);
    const left = index === 0 ? EDGE_PADDING : SPAN_PADDING;
    const right = index === rawParts.length - 1 ? EDGE_PADDING : SPAN_PADDING;
    const advance = textAdvance(label);
    return {
      label,
      advance,
      left,
      right,
      width: left + advance + right,
      color: colorFor(part),
    };
  });
  const width =
    2 * BORDER + parts.reduce((sum, part) => sum + part.width, 0);
  return {
    code,
    parts,
    width: Math.round(width),
    height: HEIGHT,
  };
});

const minis = smallCodes.map((name) => {
  const rawParts = name.split('-');
  const parts = rawParts.map((part, index) => ({
    color: SMALL_COLORS[part] || COLORS.BP,
    left: index === 0 ? EDGE_PADDING : SPAN_PADDING,
    right: index === rawParts.length - 1 ? EDGE_PADDING : SPAN_PADDING,
  }));
  const width =
    2 * BORDER +
    parts.reduce((sum, part) => sum + part.left + part.right, 0);
  return {
    code: name,
    parts,
    width: Math.round(width),
    height: MINI_HEIGHT,
  };
});

const { width, height, items } = packSprites([...badges, ...minis]);

const svg = [];
svg.push(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
);

badges.forEach((badge, index) => {
  const { x, y, width, height, parts } = badge;
  const boundaries = [x];
  let cursor = BORDER;
  for (let i = 0; i < parts.length - 1; i++) {
    cursor += parts[i].width;
    boundaries.push(x + Math.round(cursor));
  }
  boundaries.push(x + width);
  svg.push(
    `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${CORNER_X}" ry="${height / 2}" fill="#fff"/>`,
    `<clipPath id="c${index}"><rect x="${x + 1}" y="${y + 1}" width="${width - 2}" height="${height - 2}" rx="${CORNER_X - 1}" ry="${height / 2 - 1}"/></clipPath>`,
    `<g clip-path="url(#c${index})">`,
  );
  parts.forEach((part, partIndex) => {
    svg.push(
      `<rect x="${boundaries[partIndex]}" y="${y}" width="${boundaries[partIndex + 1] - boundaries[partIndex]}" height="${height}" fill="${part.color}"/>`,
    );
  });
  parts.forEach((part, partIndex) => {
    const spanStart = partIndex === 0 ? x + BORDER : boundaries[partIndex];
    const textX = spanStart + part.left;
    const d = textPathData(part.label, textX, y + BASELINE).join(' ');
    svg.push(`<path d="${d}" fill="${inkFor(part.color)}"/>`);
  });
  svg.push('</g>');
});

minis.forEach((mini, index) => {
  const { x, y, width, height, parts } = mini;
  const boundaries = [x];
  let cursor = BORDER;
  for (let i = 0; i < parts.length - 1; i++) {
    cursor += parts[i].left + parts[i].right;
    boundaries.push(x + Math.round(cursor));
  }
  boundaries.push(x + width);
  svg.push(
    `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${CORNER_X}" ry="${height / 2}" fill="#fff"/>`,
    `<clipPath id="m${index}"><rect x="${x + 1}" y="${y + 1}" width="${width - 2}" height="${height - 2}" rx="${CORNER_X - 1}" ry="${height / 2 - 1}"/></clipPath>`,
    `<g clip-path="url(#m${index})">`,
  );
  parts.forEach((part, partIndex) => {
    svg.push(
      `<rect x="${boundaries[partIndex]}" y="${y}" width="${boundaries[partIndex + 1] - boundaries[partIndex]}" height="${height}" fill="${part.color}"/>`,
    );
  });
  svg.push('</g>');
});
svg.push('</svg>');

const png = new Resvg(svg.join(''), {
  fitTo: { mode: 'original' },
}).render().asPng();

fs.writeFileSync(OUT_IMAGE, png);
// Quantise to an indexed palette; the raw resvg RGBA output is ~4x larger.
execFileSync(
  pngquant,
  ['--force', '--strip', '--quality=80-100', '--output', OUT_IMAGE, OUT_IMAGE],
  { stdio: 'inherit' },
);
fs.writeFileSync(
  OUT_SPRITE,
  JSON.stringify(
    items.map((item) => [
      item.code,
      item.x,
      item.y,
      item.width,
      item.height,
    ]),
    null,
    '\t',
  ),
);

console.log(
  `Wrote ${OUT_IMAGE} (${width}×${height}) and ${OUT_SPRITE} (${badges.length} badges, ${minis.length} mini symbols)`,
);
