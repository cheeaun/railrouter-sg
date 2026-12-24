#!/usr/bin/env node
// Capture new README screenshots in light and dark themes.
//
// Screenshots are numbered and append-only: previously committed
// `screenshots/screenshot-N*.jpg` files are never deleted or overwritten.
// The next number is one past the highest number in HEAD. If a set with that
// number exists locally but is still uncommitted (untracked or modified), it
// is overwritten, so re-running before committing is idempotent.
//
// Requires the `agent-browser` CLI. The Parcel dev server on port 1987 is
// started automatically when it is not already running. Chrome captures JPEGs
// at quality 90 and mozjpeg re-encodes them as optimised progressive JPEGs at
// quality 78; at 2x retina the extra encode is not noticeable.

import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import mozjpeg from 'mozjpeg';

const ROOT = path.resolve(import.meta.dirname, '..');
const SCREENSHOTS_DIR = path.join(ROOT, 'screenshots');
const INIT_SCRIPT = path.join(ROOT, 'scripts/screenshots-init.js');
const APP_URL = 'http://localhost:1987/';
const VIEWPORT = [568, 320, 2];
const CAPTURE_QUALITY = 90;
// Matches the existing README screenshots: progressive mozjpeg at quality 78.
const JPEG_QUALITY = 78;

const THEMES = ['light', 'dark'];

const STATION_VIEW = {
  center: [103.8454, 1.2852],
  zoom: 14.1,
};

const TRAINS_3D_VIEW = {
  center: [103.846, 1.2845],
  zoom: 14.4,
  pitch: 60,
  bearing: 0,
};

const SCENES = [
  {
    name: 'overview',
    prepare: null,
  },
  {
    name: 'stations',
    prepare: `window.$map.jumpTo(${JSON.stringify({
      ...STATION_VIEW,
      pitch: 0,
      bearing: 0,
    })}); true`,
  },
  {
    name: 'trains-3d',
    // The timetable runs on a fixed weekday 18:00:00 snapshot in manual mode so
    // train positions do not depend on the wall clock. The timetable panel is
    // hidden for the capture so it does not cover the trains in this small
    // frame, matching the previous 3D README screenshot.
    prepare: `(async () => {
      const button = document.querySelector('.maplibregl-ctrl-trains button');
      button.click();
      const panel = document.getElementById('trains-time');
      const total = document.getElementById('trains-time-total');
      for (let i = 0; i < 150; i++) {
        if (!panel.hidden && /\\d/.test(total.textContent)) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (panel.hidden || !/\\d/.test(total.textContent)) {
        throw new Error('Train timetable did not load');
      }
      // Let the fleet's 700ms reveal fade finish while the live loop is running;
      // manual mode stops the loop, so a frozen frame would stay half-faded.
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const day = document.getElementById('trains-time-day');
      day.value = 'weekdays';
      day.dispatchEvent(new Event('change', { bubbles: true }));
      const field = document.getElementById('trains-time-field');
      field.value = '18:00:00';
      field.dispatchEvent(new Event('change', { bubbles: true }));
      window.$map.jumpTo(${JSON.stringify(TRAINS_3D_VIEW)});
      panel.hidden = true;
      return { day: day.value, time: field.value, total: total.textContent };
    })()`,
  },
];

const optimizeJpeg = (jpegPath) => {
  const result = spawnSync(
    mozjpeg,
    [
      '-quality',
      String(JPEG_QUALITY),
      '-progressive',
      '-optimize',
      jpegPath,
    ],
    { maxBuffer: 32 * 1024 * 1024 },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const output = result.stderr.toString().trim();
    throw new Error(`mozjpeg failed${output ? `\n${output}` : ''}`);
  }
  if (!result.stdout.length) throw new Error('mozjpeg produced no output');
  writeFileSync(jpegPath, result.stdout);
};

const ab = (session, ...args) => {
  const result = spawnSync(
    'agent-browser',
    ['--session', session, ...args],
    { cwd: ROOT, encoding: 'utf8' },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    throw new Error(
      `agent-browser ${args[0]} failed${output ? `\n${output}` : ''}`,
    );
  }
  return result.stdout.trim();
};

const serverIsUp = async () => {
  try {
    const response = await fetch(APP_URL, { signal: AbortSignal.timeout(2000) });
    if (!response.ok) return false;
    const html = await response.text();
    return html.includes('RailRouter SG');
  } catch {
    return false;
  }
};

const ensureServer = async () => {
  if (await serverIsUp()) return null;
  const child = spawn('npm', ['start'], {
    cwd: ROOT,
    detached: true,
    stdio: 'ignore',
  });
  let exited = false;
  child.once('exit', () => {
    exited = true;
  });
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (await serverIsUp()) return child;
    if (exited) break;
    await sleep(500);
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {}
  throw new Error(`Dev server did not start on ${APP_URL}. Run \`npm start\` and retry.`);
};

const stopServer = (child) => {
  if (!child) return;
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {}
};

const highestCommittedScreenshot = () => {
  const result = spawnSync(
    'git',
    ['ls-tree', '-r', '--name-only', 'HEAD', '--', 'screenshots'],
    { cwd: ROOT, encoding: 'utf8' },
  );
  if (result.status !== 0) return 0;
  let highest = 0;
  for (const line of result.stdout.split('\n')) {
    const match = /^screenshots\/screenshot-(\d+)(?:-dark)?\.jpg$/.exec(line.trim());
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return highest;
};

const waitForMap = (session) => {
  ab(
    session,
    'eval',
    `(async () => {
      const map = window.$map;
      const ready = () =>
        map &&
        map.loaded() &&
        map.areTilesLoaded() &&
        !map.isMoving() &&
        document.fonts.status === 'loaded';
      for (let i = 0; i < 100 && !ready(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!ready()) throw new Error('Map did not settle');
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        map.once('idle', finish);
        setTimeout(finish, 2000);
        map.triggerRepaint();
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      return true;
    })()`,
  );
};

const captureTheme = async ({ theme, startNumber }) => {
  const session = `rr-shots-${theme}-${process.pid}`;
  try {
    ab(
      session,
      '--init-script',
      INIT_SCRIPT,
      'set',
      'viewport',
      ...VIEWPORT.map(String),
    );
    ab(session, 'set', 'media', theme, 'reduced-motion');
    ab(session, 'open', `${APP_URL}?screenshot-theme=${theme}`);
    await waitForMap(session);

    const captures = [];
    for (let index = 0; index < SCENES.length; index++) {
      const scene = SCENES[index];
      const number = startNumber + index;
      const lightName = `screenshot-${number}.jpg`;
      const darkName = `screenshot-${number}-dark.jpg`;
      const name = theme === 'dark' ? darkName : lightName;
      const targetPath = path.join(SCREENSHOTS_DIR, name);

      if (scene.prepare) {
        const prepared = ab(session, 'eval', scene.prepare);
        if (!prepared) throw new Error(`Scene ${scene.name} did not prepare`);
        if (scene.name === 'trains-3d') {
          const state = JSON.parse(prepared);
          if (state.day !== 'weekdays' || state.time !== '18:00:00') {
            throw new Error(`Unexpected trains-3d state: ${prepared}`);
          }
        }
        await waitForMap(session);
        if (scene.name === 'trains-3d') {
          await sleep(1200);
        }
      }

      const output = ab(
        session,
        'screenshot',
        '--screenshot-format',
        'jpeg',
        '--screenshot-quality',
        String(CAPTURE_QUALITY),
        targetPath,
      );
      if (!output.includes('Screenshot saved')) {
        throw new Error(`Screenshot for ${scene.name} (${theme}) did not save`);
      }
      if (!existsSync(targetPath)) {
        throw new Error(`Missing screenshot for ${scene.name} (${theme})`);
      }
      captures.push({ name, path: targetPath });
    }
    return captures;
  } finally {
    try {
      ab(session, 'close');
    } catch {}
  }
};

const main = async () => {
  if (!spawnSync('agent-browser', ['--version'], { encoding: 'utf8' }).stdout) {
    throw new Error(
      'agent-browser CLI not found. Install it with `npm i -g agent-browser && agent-browser install`.',
    );
  }
  mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  const server = await ensureServer();
  try {
    const startNumber = highestCommittedScreenshot() + 1;
    const captures = [];
    for (const theme of THEMES) {
      captures.push(...(await captureTheme({ theme, startNumber })));
    }
    for (const capture of captures) {
      optimizeJpeg(capture.path);
      const size = (statSync(capture.path).size / 1024).toFixed(1);
      console.log(`Wrote screenshots/${capture.name} (${size} KB)`);
    }
    console.log(
      `\nScreenshots ${startNumber}-${startNumber + SCENES.length - 1} captured (light and dark).`,
    );
  } finally {
    stopServer(server);
  }
};

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
