import {
  prepare,
  buildInstances,
  forEachActiveTrip,
  tripPosition,
  trackBearing,
  createTrainOverlay,
  localX,
  localY,
  FADE,
  RAMP,
  RAMP_SHARE,
  INSTANCE_STRIDE,
} from './gpu-trains';
import { loadTimetable } from './timetable.mjs';
import { contrastInk, lightenColor } from './line-color.mjs';
import {
  clock,
  runningServices,
  scheduledDayType,
  serviceWeekday,
  SERVICE_DAY_CUTOFF,
} from './service-day.mjs';
import { RENDER_QUALITY } from './render-quality.mjs';

// Following the real clock, a train's per-tick pixel step depends on zoom: a
// fixed ~12 m/s is well under a pixel per tick zoomed out but many pixels
// zoomed in. The live view therefore picks its rate from zoom so the step
// stays roughly constant and invisible, while avoiding compositing work the
// eye cannot see at low zoom. Playback and scrubbing update on every animation
// frame instead (the overlay draw is cheap).
const NOW_FAST_MS = 1000 / 60; // zoomed right in
const NOW_MID_MS = 1000 / 30; // mid zoom
const NOW_SLOW_MS = 1000 / 10; // zoomed out
const NOW_MID_ZOOM = 15; // below this, 10fps is imperceptible
const NOW_FAST_ZOOM = 18; // above this, 60fps keeps the step under a pixel

// Playback speed in simulated seconds per real second. 1 = real time, 15 =
// a quarter-minute per second, 30 = half a minute, 60 = one simulated minute
// per real second. The cycle climbs the list and wraps back to real time.
const PLAY_SPEED_REALTIME = 1;
const PLAY_SPEED_QUARTER = 15;
const PLAY_SPEED_SLOW = 30;
const PLAY_SPEED_MEDIUM = 60;
const PLAY_SPEED_FAST = 120;
const PLAY_SPEED_FASTER = 240;
const PLAY_SPEED_FASTEST = 480;
const PLAY_SPEEDS = [
  PLAY_SPEED_REALTIME,
  PLAY_SPEED_QUARTER,
  PLAY_SPEED_SLOW,
  PLAY_SPEED_MEDIUM,
  PLAY_SPEED_FAST,
  PLAY_SPEED_FASTER,
  PLAY_SPEED_FASTEST,
];
// Following is a close-up mode, so it only offers these calmer speeds.
const FOLLOW_PLAY_SPEEDS = [
  PLAY_SPEED_REALTIME,
  PLAY_SPEED_QUARTER,
  PLAY_SPEED_SLOW,
  PLAY_SPEED_MEDIUM,
];
// Share of a leg the acceleration ramp may use once playback is too fast for a
// wall-clock ramp to read at all. 0.5 is a full triangular profile.
const RAMP_SHARE_MAX = 0.5;
const END_HOLD_MS = 1500;

function nextPlaySpeed(speed) {
  const index = PLAY_SPEEDS.indexOf(speed);
  return PLAY_SPEEDS[(index + 1) % PLAY_SPEEDS.length];
}

const DEBUG_TRAINS = new URLSearchParams(location.search).has('trainsdebug');
// Wall-clock interval between overlay active-trip list rebuilds.
const REBUILD_MS = 100;
// Trains fade in when the layer is first shown.
const REVEAL_MS = 700;
// When the clock is frozen (paused/scrubbed) there is no time for a fade to
// play in, so use a fade this short: trains are either present or not.
const STATIC_FADE = 0.05;
// Tapping within this many CSS pixels of a car follows it. The car is at most
// about 40 px long on screen, so this reaches its edge without grabbing a
// neighbour at the next platform.
const PICK_RADIUS = 24;
// Following glides the camera onto the train rather than cutting to it. The pan
// is an offset from the train that decays with this wall-clock time constant,
// so the intro feels the same at any tick rate and leaves no lag once it is
// gone. Zoom and tilt ease on their own time constants.
const FOLLOW_PAN_SECONDS = 0.45;
const FOLLOW_ZOOM = 16.5;
const FOLLOW_PITCH = 65;
const FOLLOW_ZOOM_SECONDS = 0.45;
const FOLLOW_PITCH_SECONDS = 0.55;
// Zoom or tilt the user asks for while following (wheel, double-click,
// shift+arrows) eases on this shorter time constant so it feels responsive
// without stepping.
const FOLLOW_USER_ZOOM_SECONDS = 0.12;
const FOLLOW_USER_PITCH_SECONDS = 0.12;
// Zoom levels per wheel pixel. A normal 100 px notch is half a level, close to
// MapLibre's own feel.
const FOLLOW_WHEEL_ZOOM_RATE = 1 / 200;
// Tilt degrees per shift+arrow press, matching MapLibre's keyboard handler.
const FOLLOW_PITCH_STEP = 10;
// Heading smoothing continues for as long as the map follows. It is
// deliberately slow: a small turn takes about 1.5 s to settle, and a big one
// longer, so the view drifts after the train instead of snapping round. The
// rate cap keeps a sharp corner or a terminus turnaround from whipping the
// view, and the rate itself is eased on FOLLOW_TURN_ACCEL_SECONDS so a bend
// that reverses between frames does not flip the rotation direction in a
// single step.
const FOLLOW_TURN_SECONDS = 0.7;
const FOLLOW_TURN_ACCEL_SECONDS = 0.32;
const FOLLOW_TURN_RATE = 45; // degrees per second
// If the eased rate is still high when the remaining turn runs out, landing in
// one step would stop the rotation dead. Instead the applied step is capped by
// an exponential approach inside the last few degrees.
const FOLLOW_TURN_LANDING_SECONDS = 0.22;
// Heading errors below this (degrees) are invisible; snap rather than crawl.
const FOLLOW_TURN_EPSILON = 0.2;
// Camera changes below this (degrees/zoom levels) do not need a jump or a
// basemap repaint. A train dwelling at a platform would otherwise force a
// repaint every tick for a view that has not moved.
const FOLLOW_CAMERA_EPSILON = 1e-9;
// Pan offsets below this (degrees, about a centimetre) count as arrived.
const FOLLOW_EPSILON = 1e-7;

// Fraction of the remaining distance an exponential ease covers in `dt`
// seconds. Time-based, so 10 fps and 60 fps ticks feel the same.
const followEase = (dt, seconds) => 1 - Math.exp(-dt / seconds);

// The five LRT loops share #748477. A low-chroma line colour like that gets a
// single chart band, so the five indistinguishable grays don't stack five times.
function isGrayColor(hex) {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  const max = Math.max(r, g, b);
  return max === 0 || (max - Math.min(r, g, b)) / max < 0.2;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

// Service-day seconds -> "HH:MM:SS" on a 24-hour clock. Times past midnight
// (a service day runs on to ~25:00) wrap, so 24:30:15 renders as "00:30:15".
function toTimeValue(seconds) {
  const total = Math.round(seconds) % (24 * 60 * 60);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

// The follow panel shows a read-only clock with AM/PM, from service-day
// seconds (post-midnight trips wrap to AM).
function formatFollowTime(seconds) {
  const total = Math.round(seconds) % (24 * 60 * 60);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return `${hours % 12 || 12}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(
    2,
    '0',
  )} ${hours < 12 ? 'AM' : 'PM'}`;
}

// "HH:MM" or "HH:MM:SS" from an <input type="time"> -> service-day seconds.
// The service day starts just after midnight, so early-morning wall-clock
// times belong to the same (previous) service day and count past 86400, exactly
// like the clock.
function fromTimeValue(value) {
  const [hours, minutes, seconds = 0] = value.split(':').map(Number);
  const total = hours * 3600 + minutes * 60 + seconds;
  // SERVICE_DAY_CUTOFF is in seconds; compare in the same unit.
  return total < SERVICE_DAY_CUTOFF ? total + 86400 : total;
}

// onDisable runs when the panel's X turns the layer off; index.js owns the
// #trains hash, so it clears it from its side of the callback.
export function createLiveTrains(map, { onDisable } = {}) {
  let overlay = null;
  // Active trips written by buildInstances, INSTANCE_STRIDE floats each.
  let instanceData = new Float32Array(4096 * INSTANCE_STRIDE);
  let instanceCount = 0;
  const state = {
    visible: false,
    loading: null,
    data: null,
    prepared: null,
    services: new Set(),
    holidays: new Set(),
    // The timetable day currently shown ('weekdays', 'saturdays' or
    // 'holidays'), and a user override that wins over the calendar.
    dayType: '',
    dayOverride: null,
    serviceKey: '',
    raf: 0,
    nextTick: 0,
    // 'now' follows the clock, 'manual' stays put, 'playing' advances on its
    // own, and 'holding' pauses at the end before rewinding.
    mode: 'now',
    picked: 0,
    rendered: null,
    lastAdvance: 0,
    holdUntil: 0,
    nowMinute: -1,
    // Last whole-minute value written to the scrubber and last whole-second
    // value written to the time field, so per-frame updates do not touch the
    // DOM when the displayed value has not changed.
    shownMinute: -1,
    shownSecond: -1,
    nowHasTrains: true,
    window: { start: 0, end: 86400 },
    // Minutes of the first departure and last arrival, for the scale labels.
    endMarks: null,
    // The same, restricted to MRT/LRT services, for the secondary scale marks.
    mrtEndMarks: null,
    // Simulated seconds per real second; 30x is the default pace.
    speed: PLAY_SPEED_SLOW,
    // True while not following the real clock; drives hiding of crowd markers.
    busy: false,
    // Wall-clock start of the reveal fade when the layer is shown.
    revealStart: 0,
    // When the overlay's active-trip list was last rebuilt (sim second and
    // wall clock), so the loop does not rebuild it every frame.
    rebuildSecond: -1,
    rebuildAt: 0,
    lastFade: -1,
    // Ramp profile for new legs, and the previous one that legs already under
    // way keep using so a speed change never moves a train mid-leg.
    ease: {
      ramp: RAMP,
      share: RAMP_SHARE,
      fromRamp: RAMP,
      fromShare: RAMP_SHARE,
      switchAt: 0,
    },
    lastSeconds: 0,
    // Train the camera is following: { path, trip, offset, zoom, pitch,
    // zooming, tilting, zoomTarget, pitchTarget, turnRate, settling, lastNow,
    // handlers, bearingPath, bearingDistance, bearing }. `offset` is the
    // distance the camera still has to glide to reach the train; it decays to
    // zero. The bearing cache is only refreshed when the car moves along its
    // path, so a dwell at a platform costs no smoothing work per frame.
    follow: null,
    // The station sheet owns the camera while it is open, so a tap there must
    // not start a follow. index.js turns this off on mount and back on close.
    followEnabled: true,
  };

  const ui = {
    panel: document.getElementById('trains-time'),
    slider: document.getElementById('trains-time-slider'),
    sliderWrap: document.getElementById('trains-time-slider-wrap'),
    sliderChart: document.getElementById('trains-time-slider-chart'),
    sliderLabels: document.getElementById('trains-time-slider-labels'),
    day: document.getElementById('trains-time-day'),
    field: document.getElementById('trains-time-field'),
    reset: document.getElementById('trains-time-now'),
    close: document.getElementById('trains-time-close'),
    play: document.getElementById('trains-time-play'),
    speed: document.getElementById('trains-time-speed'),
    total: document.getElementById('trains-time-total'),
    pills: document.getElementById('trains-time-pills'),
  };
  const followUi = {
    panel: document.getElementById('follow-panel'),
    time: document.getElementById('follow-time'),
    reset: document.getElementById('follow-live'),
    close: document.getElementById('follow-close'),
    play: document.getElementById('follow-play'),
    speedButtons: [...document.querySelectorAll('#follow-speeds button')],
    minimap: document.getElementById('follow-minimap'),
  };

  const syncDayUi = () => {
    if (!ui.day || !state.dayType) return;
    if (ui.day.value !== state.dayType) ui.day.value = state.dayType;
  };

  const sliderBounds = () => {
    if (!ui.slider) return null;
    const min = Number(ui.slider.min);
    const max = Number(ui.slider.max);
    return max > min ? { min, max } : null;
  };

  // The two attractions' people movers run longer than the rail network and
  // would stretch the MRT/LRT service window to theirs. Their schedules are
  // simulated, so the chart and counts leave them out.
  const isNonRailLine = (name) => /Skytrain|Sentosa/i.test(name);

  // Draw the day's running-train profile behind the scale. Trips are bucketed
  // per minute into a difference array, then accumulated into stacked bands
  // (one per line, with the gray LRT loops merged) so the chart's top edge is
  // the fleet total at that minute.
  const buildSliderChart = () => {
    const chart = ui.sliderChart;
    if (!chart || !state.prepared) return;
    const { start, end } = state.window;
    const minutes = Math.max(1, Math.round((end - start) / 60));

    const groups = new Map();
    for (const key of state.prepared.lineKeys) {
      const line = state.prepared.lines[key];
      if (isNonRailLine(line.name)) continue;
      const groupKey = isGrayColor(line.color) ? 'gray' : key;
      const group = groups.get(groupKey);
      if (group) {
        group.order = Math.min(group.order, line.order);
      } else {
        groups.set(groupKey, {
          color: line.color,
          order: line.order,
          values: new Float32Array(minutes + 1),
        });
      }
    }

    const offsetMinutes = start / 60;
    for (const path of state.prepared.paths) {
      const line = state.prepared.lines[path.key];
      if (!line || isNonRailLine(line.name)) continue;
      const group = groups.get(isGrayColor(line.color) ? 'gray' : path.key);
      if (!group) continue;
      for (const trip of path.trips) {
        if (!state.services.has(trip.service)) continue;
        const from = Math.max(0, Math.min(minutes, Math.floor(trip.start / 60 - offsetMinutes)));
        const to = Math.max(
          0,
          Math.min(minutes, Math.ceil((trip.start + trip.duration) / 60 - offsetMinutes)),
        );
        if (to <= from) continue;
        group.values[from] += 1;
        group.values[to] -= 1;
      }
    }

    const series = [...groups.values()].sort((a, b) => a.order - b.order);
    const totals = new Float32Array(minutes + 1);
    for (const group of series) {
      let running = 0;
      for (let i = 0; i <= minutes; i++) {
        running += group.values[i];
        group.values[i] = running;
        totals[i] += running;
      }
    }
    let peak = 0;
    for (let i = 0; i <= minutes; i++) if (totals[i] > peak) peak = totals[i];
    if (!peak) {
      chart.replaceChildren();
      return;
    }

    // About sixty samples is plenty for a strip this wide; keeping the path
    // coordinates whole numbers keeps the markup compact.
    const stride = Math.max(1, Math.round(minutes / 60));
    const xs = [];
    for (let x = 0; x < minutes; x += stride) xs.push(x);
    xs.push(minutes);

    const height = 100;
    const headroom = 6;
    const y = (value) => Math.round(height - (value / peak) * (height - headroom));
    const fragment = document.createDocumentFragment();
    const below = new Float32Array(minutes + 1);
    const above = new Float32Array(minutes + 1);
    for (const group of series) {
      let banded = false;
      for (let i = 0; i <= minutes; i++) {
        above[i] = below[i] + group.values[i];
        if (group.values[i]) banded = true;
      }
      if (banded) {
        let d = '';
        for (const x of xs) d += `${d ? 'L' : 'M'}${x},${y(above[x])}`;
        for (let i = xs.length - 1; i >= 0; i--) d += `L${xs[i]},${y(below[xs[i]])}`;
        const area = document.createElementNS(SVG_NS, 'path');
        area.setAttribute('d', `${d}Z`);
        area.setAttribute('fill', group.color);
        area.setAttribute('fill-opacity', '0.5');
        fragment.append(area);
      }
      below.set(above);
    }
    chart.setAttribute('viewBox', `0 0 ${minutes} ${height}`);
    chart.replaceChildren(fragment);
  };

  // A clock-time label for the scale, e.g. "5am", "12pm" or "6:30pm".
  const formatMark = (minutes) => {
    const total = minutes % (24 * 60);
    const hours = Math.floor(total / 60);
    const mins = total % 60;
    const hour12 = hours % 12 === 0 ? 12 : hours % 12;
    const suffix = hours < 12 ? 'am' : 'pm';
    return mins === 0 ? `${hour12}${suffix}` : `${hour12}:${String(mins).padStart(2, '0')}${suffix}`;
  };

  // The scale inside the bar: the service's first and last train plus noon,
  // 6pm and midnight when they fall inside it. Labels are placed by value, so
  // they move with the window if the feed changes.
  const buildSliderLabels = () => {
    if (!ui.sliderLabels) return;
    const bounds = sliderBounds();
    if (!bounds) {
      ui.sliderLabels.replaceChildren();
      return;
    }
    const span = bounds.max - bounds.min;
    const ends = state.endMarks || { start: bounds.min, end: bounds.max };
    const marks = [];
    const add = (minute, edge, secondary = false) => {
      if (minute < bounds.min || minute > bounds.max) return;
      const percent = ((minute - bounds.min) / span) * 100;
      // Skip a label that would collide with one already placed. Primary and
      // secondary labels sit on opposite edges of the bar, so they only compete
      // within their own row.
      if (
        marks.some(
          (mark) =>
            mark.secondary === secondary && Math.abs(mark.percent - percent) < 3,
        )
      ) {
        return;
      }
      marks.push({ percent, label: formatMark(minute), edge, secondary });
    };
    add(ends.start, 'start');
    add(ends.end, 'end');
    if (state.mrtEndMarks) {
      add(state.mrtEndMarks.start, 'start', true);
      add(state.mrtEndMarks.end, 'end', true);
    }
    add(12 * 60);
    add(18 * 60);
    add(24 * 60);
    marks.sort((a, b) => a.percent - b.percent);
    const fragment = document.createDocumentFragment();
    for (const mark of marks) {
      const el = document.createElement('span');
      el.className = 'trains-slider-mark';
      if (mark.secondary) el.classList.add('is-secondary');
      el.style.left = `${mark.percent}%`;
      if (mark.edge) el.classList.add(`is-${mark.edge}`);
      const tick = document.createElement('i');
      tick.className = 'trains-slider-tick';
      const label = document.createElement('span');
      label.className = 'trains-slider-label';
      label.textContent = mark.label;
      el.append(tick, label);
      fragment.append(el);
    }
    ui.sliderLabels.replaceChildren(fragment);
    cullOverlappingMarks();
  };

  // The reachable part of the day for the services running on the selected
  // timetable, as the raw first departure and last arrival. Different days
  // have different first and last trains, so this cannot come from the whole
  // feed.
  const extentsFor = (services) => {
    const prepared = state.prepared;
    let first = Infinity;
    let last = -Infinity;
    for (const id of services) {
      const extent = prepared.serviceWindows.get(id);
      if (!extent) continue;
      if (extent.first < first) first = extent.first;
      if (extent.last > last) last = extent.last;
    }
    if (!Number.isFinite(first) || !Number.isFinite(last)) return prepared.extent;
    return { first, last };
  };

  // First departure and last arrival across only the MRT/LRT lines, so the
  // secondary scale marks describe the rail network rather than the attractions.
  const railExtentsFor = (services) => {
    let first = Infinity;
    let last = -Infinity;
    for (const path of state.prepared.paths) {
      const line = state.prepared.lines[path.key];
      if (!line || isNonRailLine(line.name)) continue;
      for (const trip of path.trips) {
        if (!services.has(trip.service)) continue;
        if (trip.start < first) first = trip.start;
        const end = trip.start + trip.duration;
        if (end > last) last = end;
      }
    }
    if (!Number.isFinite(first) || !Number.isFinite(last)) return null;
    return { first, last };
  };

  // Point the scrubber at the selected timetable's window and pull the picked
  // time inside it. The window sits a minute either side of the real service
  // ends so both ends start and finish with nothing running; the scale is
  // labelled with the real ends, not the bleed.
  const applyWindow = () => {
    const { first, last } = extentsFor(state.services);
    state.window = {
      start: Math.ceil(first / 60) * 60 - 60,
      end: Math.floor(last / 60) * 60 + 60,
    };
    if (state.window.end <= state.window.start) state.window = state.prepared.window;
    // The scale marks the first departure and last arrival minutes, one minute
    // inside the bleed the bar gives them.
    state.endMarks = { start: Math.ceil(first / 60), end: Math.floor(last / 60) };
    const rail = railExtentsFor(state.services);
    state.mrtEndMarks = rail
      ? { start: Math.ceil(rail.first / 60), end: Math.floor(rail.last / 60) }
      : null;
    if (ui.slider) {
      ui.slider.min = String(Math.floor(state.window.start / 60));
      ui.slider.max = String(Math.ceil(state.window.end / 60));
    }
    if (state.picked < state.window.start || state.picked > state.window.end) {
      state.picked = Math.min(state.window.end, Math.max(state.window.start, state.picked));
      // The loop may already have drawn this frame from the old time, so paint
      // the clamp straight to the controls and resync the next frame.
      state.shownMinute = -1;
      state.shownSecond = -1;
      if (ui.slider) ui.slider.value = String(Math.floor(state.picked / 60));
      if (ui.field && ui.field !== document.activeElement) {
        ui.field.value = toTimeValue(state.picked);
      }
    }
    buildSliderLabels();
  };

  // Once laid out, drop labels that would overlap a neighbour. The window's
  // ends win: a fixed mark next to an edge label is the one removed.
  const cullOverlappingMarks = () => {
    const container = ui.sliderLabels;
    if (!container || !container.getBoundingClientRect().width) return;
    // Primary labels sit at the bottom and secondary ones at the top, so they
    // only overlap with their own row.
    const kept = { primary: [], secondary: [] };
    for (const el of [...container.children]) {
      // Marks are zero-width anchors; the label holds the visible width.
      const label = el.querySelector('.trains-slider-label') || el;
      const rect = label.getBoundingClientRect();
      const row = kept[el.classList.contains('is-secondary') ? 'secondary' : 'primary'];
      while (row.length && rect.left < row[row.length - 1].rect.right + 4) {
        if (el.classList.contains('is-end')) row.pop().el.remove();
        else {
          el.remove();
          break;
        }
      }
      if (el.isConnected) row.push({ el, rect });
    }
  };

  const syncFollowSpeeds = () => {
    for (const button of followUi.speedButtons) {
      const active = Number(button.dataset.speed) === state.speed;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    }
  };
  const syncSpeedButton = () => {
    if (ui.speed) {
      ui.speed.textContent = `${state.speed}x`;
      const title = `Switch to ${nextPlaySpeed(state.speed)}x speed`;
      ui.speed.title = title;
      ui.speed.setAttribute('aria-label', title);
    }
    syncFollowSpeeds();
  };
  syncSpeedButton();
  // Both glyphs live in the button; toggling `hidden` swaps them without
  // replacing the element the pointer is pressed on (which would drop a click).
  const playButtons = [ui.play, followUi.play]
    .filter(Boolean)
    .map((button) => ({
      button,
      play: button.querySelector('.trains-icon-play'),
      pause: button.querySelector('.trains-icon-pause'),
    }));

  // Index of the last trip that has started at or before `seconds`. Trips are
  // stored sorted by start time, so only trips before this index (and within
  // one trip's duration of now) can still be running.
  const lastStartedIndex = (starts, seconds) => {
    let low = 0;
    let high = starts.length - 1;
    let found = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (starts[mid] <= seconds) {
        found = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return found;
  };

  // Is anything running right now? Checked once a minute, not on every frame.
  const hasTrainsAt = (seconds) => {
    for (const path of state.prepared.paths) {
      const last = lastStartedIndex(path.starts, seconds);
      if (last < 0) continue;
      const first = lastStartedIndex(path.starts, seconds - path.maxDuration);
      for (let i = first + 1; i <= last; i++) {
        const trip = path.trips[i];
        if (!state.services.has(trip.service)) continue;
        if (seconds - trip.start <= trip.duration) return true;
      }
    }
    return false;
  };

  // The follow mini map draws only the followed line and a marker, not the
  // basemap or the rest of the fleet. The line is fitted to the canvas once per
  // followed line and cached as a Path2D; each tick only redraws it and moves
  // the marker.
  let mini = null;
  const buildFollowMiniMap = (lineKey, width, height, dpr) => {
    const prepared = state.prepared;
    const line = prepared.lines[lineKey];
    if (!line) return null;
    const seen = new Set();
    const segments = [];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const path of prepared.paths) {
      if (path.key !== lineKey || seen.has(path.poolId)) continue;
      seen.add(path.poolId);
      const offset = prepared.pools[path.poolId * 4];
      const count = prepared.pools[path.poolId * 4 + 1];
      if (!count) continue;
      const segment = [];
      for (let i = 0; i < count; i++) {
        const o = (offset + i) * 4;
        const x = prepared.atlas[o];
        const y = prepared.atlas[o + 1];
        segment.push(x, y);
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      segments.push(segment);
    }
    if (!segments.length || !Number.isFinite(minX)) return null;
    // Leave enough room for the train marker's circle at the line's endpoints.
    const pad = 10;
    const scale = Math.min(
      (width - pad * 2) / Math.max(maxX - minX, 1e-9),
      (height - pad * 2) / Math.max(maxY - minY, 1e-9),
    );
    const left = (width - (maxX - minX) * scale) / 2;
    const top = (height - (maxY - minY) * scale) / 2;
    const path2d = new Path2D();
    for (const segment of segments) {
      for (let i = 0; i < segment.length; i += 2) {
        const px = left + (segment[i] - minX) * scale;
        const py = top + (segment[i + 1] - minY) * scale;
        if (i === 0) path2d.moveTo(px, py);
        else path2d.lineTo(px, py);
      }
    }
    // The line never changes while this line is followed; rasterise it once so
    // each tick only has to blit the image and move the marker.
    const lineCanvas = document.createElement('canvas');
    lineCanvas.width = Math.round(width * dpr);
    lineCanvas.height = Math.round(height * dpr);
    const lineCtx = lineCanvas.getContext('2d');
    if (!lineCtx) return null;
    lineCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    lineCtx.lineCap = 'round';
    lineCtx.lineJoin = 'round';
    lineCtx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
    lineCtx.lineWidth = 4;
    lineCtx.stroke(path2d);
    lineCtx.strokeStyle = line.color;
    lineCtx.lineWidth = 2.5;
    lineCtx.stroke(path2d);
    // Stations are static too; bake them into the same cached image.
    const seenStations = new Set();
    for (const path of prepared.paths) {
      if (path.key !== lineKey) continue;
      const poolOffset = prepared.pools[path.poolId * 4];
      const poolCount = prepared.pools[path.poolId * 4 + 1];
      const poolLength = prepared.pools[path.poolId * 4 + 2];
      const trip = path.trips[0];
      if (!trip || !poolLength) continue;
      for (let i = 0; i < path.stopCount; i++) {
        const distance =
          prepared.profiles[(trip.profileRow * prepared.maxStops + i) * 4 + 2];
        const index = Math.max(
          0,
          Math.min(poolCount - 1, Math.round((distance / poolLength) * (poolCount - 1))),
        );
        const o = (poolOffset + index) * 4;
        const x = prepared.atlas[o];
        const y = prepared.atlas[o + 1];
        const key = `${x.toFixed(6)},${y.toFixed(6)}`;
        if (seenStations.has(key)) continue;
        seenStations.add(key);
        const sx = left + (x - minX) * scale;
        const sy = top + (y - minY) * scale;
        lineCtx.beginPath();
        lineCtx.arc(sx, sy, 1.5, 0, Math.PI * 2);
        lineCtx.fillStyle = '#fff';
        lineCtx.fill();
        lineCtx.lineWidth = 1;
        lineCtx.strokeStyle = line.color;
        lineCtx.stroke();
      }
    }
    return {
      key: lineKey,
      width,
      height,
      lineCanvas,
      scale,
      left,
      top,
      minX,
      minY,
      color: line.color,
      light: lightenColor(line.color),
    };
  };

  const drawFollowMiniMap = (seconds) => {
    const follow = state.follow;
    const canvas = followUi.minimap;
    if (!follow || !canvas) return;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const backingWidth = Math.round(width * dpr);
    const backingHeight = Math.round(height * dpr);
    if (canvas.width !== backingWidth || canvas.height !== backingHeight) {
      canvas.width = backingWidth;
      canvas.height = backingHeight;
      mini = null;
    }
    if (!mini || mini.key !== follow.path.key || mini.width !== width || mini.height !== height) {
      mini = buildFollowMiniMap(follow.path.key, width, height, dpr);
    }
    if (!mini) return;
    const at = tripPosition(state.prepared, follow.path, follow.trip, seconds, state.ease);
    const x = mini.left + (localX(at.lng) - mini.minX) * mini.scale;
    const y = mini.top + (localY(at.lat) - mini.minY) * mini.scale;
    // The line is already cached; a dwelling train leaves the marker still, so
    // skip the whole redraw until it actually moves on screen.
    const marker = `${x.toFixed(1)},${y.toFixed(1)}`;
    if (mini.lastMarker === marker) return;
    mini.lastMarker = marker;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(mini.lineCanvas, 0, 0, width, height);
    ctx.beginPath();
    ctx.arc(x, y, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = mini.light;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#000';
    ctx.stroke();
  };

  const applyFollowMode = () => {
    const following = Boolean(state.follow);
    document.body.classList.toggle('following', following);
    if (ui.panel) ui.panel.hidden = !state.visible || following;
    if (followUi.panel) followUi.panel.hidden = !state.visible || !following;
  };

  const syncTimeUi = (time, seconds) => {
    if (!ui.panel) return;
    const following = Boolean(state.follow);
    const oldHidden = !state.visible || following;
    if (ui.panel.hidden !== oldHidden) ui.panel.hidden = oldHidden;
    if (followUi.panel) {
      const followHidden = !state.visible || !following;
      if (followUi.panel.hidden !== followHidden) followUi.panel.hidden = followHidden;
    }
    if (!state.visible) return;
    // The slider only moves in whole minutes, while the time field shows
    // seconds, so each is updated on its own boundary. Writing every frame is
    // wasted layout/paint work.
    const shownMinute = Math.floor(seconds / 60);
    if (shownMinute !== state.shownMinute) {
      state.shownMinute = shownMinute;
      ui.slider.value = String(shownMinute);
    }
    const shownSecond = Math.floor(seconds);
    if (shownSecond !== state.shownSecond) {
      state.shownSecond = shownSecond;
      const value = toTimeValue(seconds);
      // Do not clobber a field the user is editing.
      if (ui.field && ui.field.value !== value && ui.field !== document.activeElement) {
        ui.field.value = value;
      }
      if (following && followUi.time) followUi.time.textContent = formatFollowTime(seconds);
    }
    const minute = Math.floor(time.seconds / 60);
    if (minute !== state.nowMinute) {
      state.nowMinute = minute;
      state.nowHasTrains = hasTrainsAt(time.seconds);
    }
    const playing = state.mode === 'playing';
    const atNow = state.mode === 'now' && !state.dayOverride;
    const setLiveButton = (button) => {
      if (!button) return;
      // Disabled when already live, or when nothing runs at the real current
      // time. A day override always leaves it enabled so the user can get back
      // to the live timetable.
      const disabled = atNow || (!state.dayOverride && !state.nowHasTrains);
      const title = atNow
        ? 'Showing live trains'
        : state.dayOverride
          ? 'Back to the live timetable'
          : state.nowHasTrains
            ? 'Back to live trains'
            : 'No trains are running right now';
      if (button.disabled !== disabled) button.disabled = disabled;
      if (button.title !== title) button.title = title;
      button.classList.toggle('is-live', atNow);
      button.classList.toggle('is-off', !atNow && !state.nowHasTrains && !state.dayOverride);
    };
    setLiveButton(ui.reset);
    setLiveButton(followUi.reset);
    for (const { button, play, pause } of playButtons) {
      // `.hidden` is not reflected on SVG elements, so use a class.
      play?.classList.toggle('is-hidden', playing);
      pause?.classList.toggle('is-hidden', !playing);
      // Idle is a white chip with a teal glyph; playing flips to a filled chip.
      button.classList.toggle('is-playing', playing);
      const playTitle = playing ? 'Pause' : 'Play through the day';
      if (button.title !== playTitle) {
        button.title = playTitle;
        button.setAttribute('aria-label', playTitle);
      }
    }
    if (following) {
      drawFollowMiniMap(seconds);
    }
    // Crowd markers only clutter the map when trains are playing or scrubbed to
    // some other time; while following the real clock, keep them visible.
    const busy = state.mode !== 'now';
    if (busy !== state.busy) {
      state.busy = busy;
      document.body.classList.toggle('trains-busy', busy);
    }
  };

  // The overlay owns its own canvas inside the map container, so it does not
  // depend on the style being loaded and, crucially, never makes MapLibre
  // repaint the basemap for train movement.
  const ensureOverlay = () => {
    if (overlay) return;
    overlay = createTrainOverlay(map, state.prepared);
    if (DEBUG_TRAINS) window.$trainsGL = overlay;
  };

  // Per-line train counts as coloured pills on the rows under the fleet total,
  // which shares its line with the timetable footnote. Every line is always
  // shown (a zero still renders, dimmed) so the row neither reflows nor hides a
  // line that later wakes up.
  // `counts` maps line key -> running count; missing keys read as 0.
  // The pill row is rebuilt only when the line set changes. Counts change every
  // frame while playing, and recreating ~7 nodes per line each time churned
  // thousands of DOM nodes a second, so existing pills are updated in place.
  let countPills = null;

  const buildCounts = (keys) => {
    const lines = state.prepared.lines;
    const fragment = document.createDocumentFragment();
    const colorCounts = new Map();
    for (const key of keys) {
      const color = lines[key].color;
      colorCounts.set(color, (colorCounts.get(color) || 0) + 1);
    }
    const pills = new Map();
    for (const key of keys) {
      const line = lines[key];
      const pill = document.createElement('span');
      pill.className = 'trains-count-pill';
      pill.style.setProperty('--line-color', line.color);
      pill.style.setProperty('--line-fg', contrastInk(line.color));
      const value = document.createElement('span');
      value.className = 'trains-count-value';
      if (colorCounts.get(line.color) > 1) {
        // Shared-colour lines need their names to distinguish otherwise
        // identical count pills.
        const badge = document.createElement('span');
        badge.className = 'trains-count-badge';
        badge.textContent = line.code;
        pill.append(badge, value);
      } else {
        pill.append(value);
      }
      fragment.append(pill);
      pills.set(key, { pill, value, last: -1 });
    }
    ui.pills.replaceChildren(fragment);
    countPills = { pills, keys, total: -1 };
  };

  const renderCounts = (counts) => {
    if (!ui.pills || !ui.total) return;
    const lines = state.prepared.lines;
    const keys = Object.keys(lines)
      .filter((key) => !isNonRailLine(lines[key].name))
      .sort((a, b) => lines[a].order - lines[b].order);
    const sameSet =
      countPills &&
      countPills.keys.length === keys.length &&
      countPills.keys.every((key, i) => key === keys[i]);
    if (!sameSet) buildCounts(keys);

    const zoom = map.getZoom();
    let total = 0;
    for (const key of keys) {
      const count = (lines[key].minzoom ?? 0) > zoom ? 0 : counts[key] || 0;
      total += count;
      const entry = countPills.pills.get(key);
      // Writing textContent is the expensive part, so only do it when the
      // number actually changed.
      if (entry.last !== count) {
        entry.last = count;
        entry.value.textContent = String(count);
        entry.pill.classList.toggle('is-empty', count === 0);
        entry.pill.setAttribute('aria-label', `${lines[key].code}: ${count} on the ${lines[key].name}`);
        entry.pill.title = `${count} on the ${lines[key].name}`;
      }
    }
    if (countPills.total !== total) {
      countPills.total = total;
      ui.total.textContent = `${total} ${total === 1 ? 'train' : 'trains'}`;
    }
  };

  // Reused; buildInstances zeroes it before counting per line.
  const counts = {};

  // The map is following a train: `jumpCamera` marks the camera changes we
  // made ourselves, and `userCamera` counts zoom gestures that run their own
  // ease. Those must not be interrupted by our per-frame jumpTo, so the follow
  // waits for them to finish. Pinching and tilting do not pause it: they pivot
  // around the map centre (the train), and the follow keeps re-centring through
  // them.
  let selfCamera = false;
  let userCamera = 0;

  const shortestTurn = (degrees) => (((degrees % 360) + 540) % 360) - 180;
  // MapLibre stores bearings in (-180, 180]. Passing the same form avoids a
  // spurious rotate event on every frame whose heading has not changed.
  const wrapBearing = (degrees) => ((((degrees + 180) % 360) + 360) % 360) - 180;

  const jumpCamera = (options) => {
    selfCamera = true;
    try {
      map.jumpTo(options);
    } finally {
      selfCamera = false;
    }
  };

  // MapLibre anchors wheel zoom at the cursor and double-click zoom at the
  // clicked point, and its zoom ease freezes the camera for its duration. While
  // following, the train has to stay the thing being zoomed into, even while it
  // moves, so the wheel and mouse double-click are taken over here and applied
  // by followCamera. Pinch stays MapLibre's, centred on the map (the train).
  const captureZoomHandlers = () => {
    const handlers = {
      scroll: map.scrollZoom.isEnabled(),
      touch: map.touchZoomRotate.isEnabled(),
    };
    if (handlers.scroll) map.scrollZoom.disable();
    if (handlers.touch) {
      map.touchZoomRotate.disable();
      map.touchZoomRotate.enable({ around: 'center' });
    }
    return handlers;
  };

  const restoreZoomHandlers = (handlers) => {
    if (!handlers) return;
    if (handlers.scroll) map.scrollZoom.enable();
    if (handlers.touch) {
      map.touchZoomRotate.disable();
      map.touchZoomRotate.enable();
    }
  };

  const setFollowZoomTarget = (target) => {
    const follow = state.follow;
    if (!follow) return;
    follow.zooming = false;
    follow.zoomTarget = Math.min(map.getMaxZoom(), Math.max(map.getMinZoom(), target));
    follow.settling = true;
    startLoop();
  };

  const setFollowPitchTarget = (target) => {
    const follow = state.follow;
    if (!follow) return;
    follow.tilting = false;
    follow.pitchTarget = Math.min(map.getMaxPitch(), Math.max(map.getMinPitch(), target));
    follow.settling = true;
    startLoop();
  };

  // Wheel and double-click only act on the followed train; otherwise MapLibre
  // keeps the interactions it was given.
  map.getContainer().addEventListener(
    'wheel',
    (event) => {
      if (!state.follow) return;
      event.preventDefault();
      let value =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * 40 : event.deltaY;
      if (event.shiftKey) value /= 4;
      if (!value) return;
      // Accumulate on the pending target so a trackpad burst does not restart
      // the ease from the rendered zoom on every event.
      const base = state.follow.zoomTarget ?? map.getZoom();
      setFollowZoomTarget(base - value * FOLLOW_WHEEL_ZOOM_RATE);
    },
    { passive: false },
  );
  map.getContainer().addEventListener(
    'dblclick',
    (event) => {
      if (!state.follow) return;
      event.preventDefault();
      // Keep MapLibre's cursor-anchored double-click zoom out of it.
      event.stopPropagation();
      const base = state.follow.zoomTarget ?? map.getZoom();
      setFollowZoomTarget(base + (event.shiftKey ? -1 : 1));
    },
    true,
  );

  // Shift+arrows tilt, but MapLibre applies that with a camera ease, which the
  // follow's per-frame jumpTo would cancel. Turn it into a tilt target instead,
  // like the wheel's zoom target, so the tilt sticks to the centre.
  map.getCanvas().addEventListener(
    'keydown',
    (event) => {
      if (!state.follow) return;
      if (!event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const base = state.follow.pitchTarget ?? map.getPitch();
      const step = event.key === 'ArrowUp' ? FOLLOW_PITCH_STEP : -FOLLOW_PITCH_STEP;
      setFollowPitchTarget(base + step);
    },
    { capture: true },
  );

  // The compass button resets north and pitch through a camera ease, which the
  // follow would cancel. While following, a click flattens the tilt instead and
  // leaves the bearing with the train.
  map.getContainer().addEventListener(
    'click',
    (event) => {
      if (!state.follow) return;
      if (!event.target.closest?.('.maplibregl-ctrl-compass')) return;
      event.preventDefault();
      event.stopPropagation();
      setFollowPitchTarget(0);
    },
    true,
  );

  const stopFollowing = () => {
    const follow = state.follow;
    if (!follow) return;
    restoreZoomHandlers(follow.handlers);
    state.follow = null;
    applyFollowMode();
  };

  // Ease the camera onto the followed train and keep its heading up. The pan
  // starts as an offset from the train and decays, so a tap glides in instead
  // of cutting. During the intro the zoom, tilt and bearing ease on wall-clock
  // time constants; afterwards the zoom and tilt are the user's and the bearing
  // keeps easing with a capped rate so corners never whip the view.
  const followCamera = (seconds, now = performance.now()) => {
    const follow = state.follow;
    if (!follow) return;
    let { path, trip } = follow;
    // At a terminus the shader holds a train until its paired departure leaves;
    // walk that pairing so the camera keeps following the same vehicle as it
    // turns back. Only a train with no continuing trip really ends.
    while (seconds - trip.start > trip.duration) {
      if (!trip.nextTrip) {
        stopFollowing();
        return;
      }
      trip = trip.nextTrip;
      path = trip.path;
    }
    follow.path = path;
    follow.trip = trip;
    // A timetable day change can retire the followed trip's service.
    if (!state.services.has(trip.service)) {
      stopFollowing();
      return;
    }
    // A user zoom owns the camera until it finishes; keep the elapsed time
    // current so the follow does not jump when it resumes.
    const dt = Math.min(Math.max((now - follow.lastNow) / 1000, 0.001), 0.1);
    follow.lastNow = now;
    if (userCamera > 0) return;

    const at = tripPosition(state.prepared, path, trip, seconds, state.ease);
    const startCenter = map.getCenter();

    // Pan: decay the offset from wherever the map was. Once it reaches zero the
    // centre is the train's position itself, so tracking has no lag.
    const pan = followEase(dt, FOLLOW_PAN_SECONDS);
    follow.offset.lng *= 1 - pan;
    follow.offset.lat *= 1 - pan;
    if (Math.abs(follow.offset.lng) < FOLLOW_EPSILON) follow.offset.lng = 0;
    if (Math.abs(follow.offset.lat) < FOLLOW_EPSILON) follow.offset.lat = 0;

    // Zoom: a user target (wheel/double-click) wins and eases quickly; the
    // intro otherwise takes the camera to the follow level. Both work off the
    // rendered zoom so the centre can track the moving train on every frame.
    const startZoom = map.getZoom();
    let zoom = startZoom;
    if (follow.zoomTarget !== null) {
      zoom += (follow.zoomTarget - zoom) * followEase(dt, FOLLOW_USER_ZOOM_SECONDS);
      if (Math.abs(follow.zoomTarget - zoom) < 0.005) {
        zoom = follow.zoomTarget;
        follow.zoomTarget = null;
      }
    } else if (follow.zooming) {
      zoom += (follow.zoom - zoom) * followEase(dt, FOLLOW_ZOOM_SECONDS);
      if (Math.abs(follow.zoom - zoom) < 0.005) {
        zoom = follow.zoom;
        follow.zooming = false;
      }
    }

    // Tilt: a user target (shift+arrows, compass click) wins and eases quickly;
    // the intro otherwise takes the camera to the follow level. Native pitch
    // gestures (touch, compass drag) update the map directly and are carried
    // through by reading the rendered pitch below.
    const startPitch = map.getPitch();
    let pitch = startPitch;
    if (follow.pitchTarget !== null) {
      pitch += (follow.pitchTarget - pitch) * followEase(dt, FOLLOW_USER_PITCH_SECONDS);
      if (Math.abs(follow.pitchTarget - pitch) < 0.05) {
        pitch = follow.pitchTarget;
        follow.pitchTarget = null;
      }
    } else if (follow.tilting) {
      pitch += (follow.pitch - pitch) * followEase(dt, FOLLOW_PITCH_SECONDS);
      if (Math.abs(follow.pitch - pitch) < 0.05) {
        pitch = follow.pitch;
        follow.tilting = false;
      }
    }

    // Heading: aim the view at the track's average direction over a wide
    // stretch either side of the car (trackBearing), then ease the angular
    // speed itself, not just the angle. At high playback the heading can
    // reverse between frames; easing only the angle flips the rotation
    // direction at the cap instantly, which reads as a lurch. The speed is
    // capped so a sharp corner or terminus turnaround rotates calmly, and the
    // step never passes the target.
    const startBearing = map.getBearing();
    // Smoothing the aim reads thirteen samples of the atlas. A dwelling train
    // sits on the same distance for many frames, so hold the result until the
    // car actually moves along its path (or hands over to another one).
    if (follow.bearingPath !== path || follow.bearingDistance !== at.distance) {
      follow.bearingPath = path;
      follow.bearingDistance = at.distance;
      follow.bearing = trackBearing(state.prepared, path, at.distance);
    }
    const targetBearing = follow.bearing;
    let bearing = startBearing;
    let turn = shortestTurn(targetBearing - bearing);
    let wanted = turn / FOLLOW_TURN_SECONDS;
    if (wanted > FOLLOW_TURN_RATE) wanted = FOLLOW_TURN_RATE;
    else if (wanted < -FOLLOW_TURN_RATE) wanted = -FOLLOW_TURN_RATE;
    follow.turnRate += (wanted - follow.turnRate) * followEase(dt, FOLLOW_TURN_ACCEL_SECONDS);
    let step = follow.turnRate * dt;
    // The eased rate is still high when only a few degrees are left, so the
    // step would land on the target and stop dead. Inside that last stretch the
    // step is capped by an exponential approach, so the rotation eases into the
    // heading instead. The cap is only taken while the rate is moving the same
    // way as the error; a reversed heading keeps the existing coast-and-brake.
    if (follow.turnRate * turn > 0) {
      const landing = turn * followEase(dt, FOLLOW_TURN_LANDING_SECONDS);
      if (Math.abs(landing) < Math.abs(step)) step = landing;
    }
    if (Math.abs(step) >= Math.abs(turn)) {
      // The target is already inside one step (coasting the other way, or down
      // to the snap threshold); landing keeps it from overshooting.
      bearing = wrapBearing(targetBearing);
    } else {
      bearing = wrapBearing(bearing + step);
    }
    turn = shortestTurn(targetBearing - bearing);

    follow.settling =
      follow.zooming ||
      follow.zoomTarget !== null ||
      follow.tilting ||
      follow.pitchTarget !== null ||
      follow.offset.lng !== 0 ||
      follow.offset.lat !== 0 ||
      Math.abs(turn) > FOLLOW_TURN_EPSILON;

    const centerLng = at.lng + follow.offset.lng;
    const centerLat = at.lat + follow.offset.lat;
    // A dwelling train (or an already-settled ease) leaves the camera where it
    // is; skipping the jump and the forced basemap repaint then saves a frame
    // of map work per tick. The overlay still draws the rest of the fleet.
    if (
      Math.abs(centerLng - startCenter.lng) > FOLLOW_CAMERA_EPSILON ||
      Math.abs(centerLat - startCenter.lat) > FOLLOW_CAMERA_EPSILON ||
      Math.abs(zoom - startZoom) > FOLLOW_CAMERA_EPSILON ||
      Math.abs(pitch - startPitch) > FOLLOW_CAMERA_EPSILON ||
      Math.abs(shortestTurn(bearing - startBearing)) > FOLLOW_CAMERA_EPSILON
    ) {
      jumpCamera({ center: [centerLng, centerLat], zoom, pitch, bearing });
      // Paint the basemap for this camera in the same display frame as the
      // trains. MapLibre would otherwise paint it on its next animation frame,
      // leaving the overlay one camera step ahead: at high playback speed that
      // shows up as the cars sliding along their lines.
      map.redraw();
    }
  };

  const startFollowing = ({ path, trip }) => {
    // The camera starts where it is and glides onto the train; the offset is
    // measured now, before the loop moves anything.
    const at = tripPosition(state.prepared, path, trip, state.lastSeconds, state.ease);
    const center = map.getCenter();
    const previous = state.follow;
    // Following is a close-up: cap the playback speed so the view doesn't fly
    // past stops. The previous speed is restored by the normal panel later.
    if (!FOLLOW_PLAY_SPEEDS.includes(state.speed)) state.speed = PLAY_SPEED_MEDIUM;
    state.follow = {
      path,
      trip,
      offset: { lng: center.lng - at.lng, lat: center.lat - at.lat },
      zoom: Math.max(map.getZoom(), FOLLOW_ZOOM),
      pitch: Math.max(map.getPitch(), FOLLOW_PITCH),
      zooming: true,
      tilting: true,
      zoomTarget: null,
      pitchTarget: null,
      turnRate: 0,
      settling: true,
      lastNow: performance.now(),
      bearingPath: null,
      bearingDistance: NaN,
      bearing: 0,
      // Changing to another train keeps the input modes already captured.
      handlers: previous ? previous.handlers : captureZoomHandlers(),
    };
    state.shownSecond = -1;
    applyFollowMode();
    syncSpeedButton();
    // The loop's next tick starts the glide; jumping here would be the abrupt
    // cut the pan offset exists to avoid.
    startLoop();
  };

  // Nearest train to a screen point, or null. Uses the same active-trip walk as
  // the instance builder, so only cars that are actually drawn can be picked.
  const pickTrain = (point) => {
    if (!state.visible || !state.prepared) return null;
    const prepared = state.prepared;
    const seconds = state.lastSeconds;
    const fade = state.lastFade > 0 ? state.lastFade : FADE;
    const zoom = map.getZoom();
    let best = null;
    let bestDistance = PICK_RADIUS;
    forEachActiveTrip(prepared, seconds, state.services, fade, 0, (path, trip, elapsed) => {
      // Skip the fading tail of a finished trip that is not handing over.
      if ((elapsed < 0 || elapsed > trip.duration) && !trip.nextTrip) return;
      if (zoom < (path.minZoom || 0)) return;
      const at = tripPosition(prepared, path, trip, seconds, state.ease);
      const p = map.project([at.lng, at.lat]);
      const distance = Math.hypot(p.x - point.x, p.y - point.y);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = { path, trip };
      }
    });
    return best;
  };

  // Returns true when the point hit a train, so the station handlers can let
  // the train win instead of opening the station sheet underneath it. The same
  // click event reaches both the station delegates and our bare listener, and
  // following moves the camera, so remember handled events: a second pick at
  // the same screen point would miss (and wrongly open the station).
  const handledClicks = new WeakSet();
  const followAt = (event) => {
    if (handledClicks.has(event)) return true;
    if (!state.followEnabled) return false;
    // While following, map taps are inert: they must not switch to another
    // train or open the station sheet under the one being followed.
    if (state.follow) return true;
    const hit = pickTrain(event.point);
    if (!hit) return false;
    handledClicks.add(event);
    startFollowing(hit);
    return true;
  };

  // MapLibre pans with the average of every touch, so a two-finger pinch also
  // reports a pan. That drift must not end the follow: a pinch is a zoom
  // gesture, and the follow keeps re-centring through it while preserving the
  // zoom the fingers produce.
  let pinching = false;
  const cameraGestureStart = (event) => {
    if (selfCamera) return;
    if ((event.originalEvent?.touches?.length ?? 0) > 1) {
      pinching = true;
      // The pinch takes over the intro zoom even though the follow keeps
      // running.
      if (state.follow) {
        state.follow.zooming = false;
        state.follow.zoomTarget = null;
      }
      return;
    }
    userCamera++;
    // The user has taken over zoom (keyboard, controls, tap-drag); stop the
    // intro ease and drop any pending wheel/double-click target.
    if (state.follow) {
      state.follow.zooming = false;
      state.follow.zoomTarget = null;
    }
  };
  const cameraGestureEnd = () => {
    if (selfCamera) return;
    if (pinching) {
      pinching = false;
      return;
    }
    if (userCamera > 0) userCamera--;
    // Re-centre once the gesture's own ease has ended. Defer it out of this
    // event handler: a jumpTo made here would queue its own move events until
    // after the handler returns, when `selfCamera` is no longer set.
    if (!userCamera && state.follow) {
      requestAnimationFrame(() => {
        if (state.follow && !userCamera) redraw();
      });
    }
  };
  // Rotation is the train's while following, so only zoom owns the camera.
  // A pitch gesture or control (touch pitch, compass drag/reset) does not pause
  // the follow; it only takes the tilt over from the intro or a pending target.
  const userPitch = () => {
    if (selfCamera) return;
    if (!state.follow) return;
    state.follow.tilting = false;
    state.follow.pitchTarget = null;
  };
  map.on('zoomstart', cameraGestureStart);
  map.on('zoomend', cameraGestureEnd);
  map.on('pitch', userPitch);
  map.on('click', (event) => {
    followAt(event);
  });
  // A two-finger pinch/pitch also pans by the average of its touches, so only a
  // one-finger (or mouse/pen) pan hands the camera back. Leaving during a
  // pinch would defeat the whole zoom lock.
  map.on('dragstart', (event) => {
    const touches = event.originalEvent?.touches;
    if (touches && touches.length > 1) return;
    stopFollowing();
  });

  // Pointer over a car that a click would follow. The class is toggled on the
  // canvas so the station/walk labels' inline pointer is left alone. Picking is
  // deferred to one animation frame per burst of mousemoves.
  let hoverPoint = null;
  let hoverFrame = 0;
  const clearTrainHover = () => {
    hoverPoint = null;
    if (hoverFrame) {
      cancelAnimationFrame(hoverFrame);
      hoverFrame = 0;
    }
    map.getCanvas().classList.remove('train-hover');
  };
  map.on('mousemove', (event) => {
    if (
      !state.visible ||
      !state.followEnabled ||
      state.follow ||
      event.originalEvent?.buttons
    ) {
      clearTrainHover();
      return;
    }
    hoverPoint = event.point;
    if (hoverFrame) return;
    hoverFrame = requestAnimationFrame(() => {
      hoverFrame = 0;
      if (!hoverPoint) return;
      map.getCanvas().classList.toggle('train-hover', Boolean(pickTrain(hoverPoint)));
    });
  });
  map.on('mouseout', clearTrainHover);
  map.on('dragstart', clearTrainHover);

  // Everything time-dependent is evaluated on the GPU. The CPU only refills
  // the active-trip list when it can change, and hands the overlay a time
  // uniform plus a fade duration each frame.
  const renderAt = (seconds) => {
    if (!overlay) return;
    const now = performance.now();
    const speedFactor = state.mode === 'playing' ? state.speed : 1;
    // Fades are wall-clock in this app; the shader works in simulated seconds,
    // so scale by the playback rate. With a frozen clock there is no fade time
    // to spend, so make fades effectively instant.
    const fadeSeconds =
      state.mode === 'now' ? FADE : state.mode === 'playing' ? FADE * speedFactor : STATIC_FADE;
    // Acceleration and braking are wall-clock too, otherwise the ease is over
    // in a blink of simulated time at playback speeds. Past 2x the ramp starts
    // eating the leg instead, so widen the share toward a triangular profile
    // as the leg shortens in wall time. Pausing and scrubbing keep the
    // playback pace so resuming does not retune the legs either.
    const rampSpeed = state.mode === 'now' ? 1 : state.speed;
    const rampTarget = RAMP * rampSpeed;
    const shareTarget =
      RAMP_SHARE +
      (RAMP_SHARE_MAX - RAMP_SHARE) *
        Math.min(1, Math.max(0, (rampSpeed - PLAY_SPEED_SLOW) / 90));
    const ease = state.ease;
    // A clock jump (switching back to live, a scrub) already repositions every
    // train, so retune all legs at once rather than dragging the old ramp into
    // the new timeline; otherwise only legs still in flight keep the old ramp.
    const jumped = Math.abs(seconds - state.lastSeconds) > speedFactor * 0.5 + 1;
    if (rampTarget !== ease.ramp || shareTarget !== ease.share) {
      ease.fromRamp = jumped ? rampTarget : ease.ramp;
      ease.fromShare = jumped ? shareTarget : ease.share;
      ease.switchAt = jumped ? 0 : seconds;
      ease.ramp = rampTarget;
      ease.share = shareTarget;
    } else if (jumped && ease.switchAt !== 0) {
      // The jump can land a frame after the rate change; retune then too.
      ease.fromRamp = ease.ramp;
      ease.fromShare = ease.share;
      ease.switchAt = 0;
    }
    state.lastSeconds = seconds;
    overlay.setTime(seconds, fadeSeconds, ease);
    if (fadeSeconds !== state.lastFade) {
      // A different playback rate changes how long a finished trip has to stay
      // resident for its fade, so refill the list.
      state.lastFade = fadeSeconds;
      state.rebuildSecond = -1;
      state.rebuildAt = 0;
    }

    if (state.revealStart) {
      const reveal = Math.min(1, (now - state.revealStart) / REVEAL_MS);
      overlay.setReveal(reveal);
      if (reveal >= 1) state.revealStart = 0;
    }

    const second = Math.floor(seconds);
    const rebuildInterval = Math.max(REBUILD_MS, 1000 / speedFactor);
    if (
      state.mode === 'manual' ||
      state.rebuildSecond !== second ||
      now - state.rebuildAt >= rebuildInterval
    ) {
      state.rebuildSecond = second;
      state.rebuildAt = now;
      const prefetch = speedFactor * (rebuildInterval / 1000) + 1;
      instanceCount = buildInstances(
        state.prepared,
        seconds,
        state.services,
        instanceData,
        fadeSeconds,
        prefetch,
        counts,
      );
      overlay.setInstances(instanceData, instanceCount);
    }
    if (state.follow) followCamera(seconds, now);
    overlay.draw();
  };

  const update = (time, seconds) => {
    const dayType = state.dayOverride || scheduledDayType(time.day, time.weekday, state.holidays);
    const serviceKey = `${time.day}:${dayType}`;
    if (serviceKey !== state.serviceKey) {
      state.serviceKey = serviceKey;
      state.services = runningServices(state.data.services, {
        day: time.day,
        weekday: serviceWeekday(dayType, time.weekday),
      });
      state.dayType = dayType;
      // The live "anything running now?" check follows the selected timetable.
      state.nowMinute = -1;
      state.rebuildSecond = -1;
      state.rebuildAt = 0;
      applyWindow();
      buildSliderChart();
      syncDayUi();
      // The clamp may have moved the picked time; the caller computed `seconds`
      // before that, so recompute it now to keep this frame's UI in step.
      seconds = currentSeconds(time);
    }
    renderAt(seconds);
    renderCounts(counts);
    state.rendered = state.mode === 'manual' ? seconds : null;
    return seconds;
  };

  const currentSeconds = (time) => (state.mode === 'now' ? time.seconds : state.picked);

  const startLoop = () => {
    if (state.raf) return;
    state.nextTick = performance.now();
    state.lastAdvance = state.nextTick;
    state.raf = requestAnimationFrame(tick);
  };

  const redraw = () => {
    const time = clock();
    const seconds = update(time, currentSeconds(time));
    syncTimeUi(time, seconds);
    startLoop();
  };

  const advance = (now) => {
    const delta = Math.min((now - state.lastAdvance) / 1000, 0.5);
    state.lastAdvance = now;
    if (state.mode === 'playing') {
      state.picked += delta * state.speed;
      if (state.picked >= state.window.end) {
        state.picked = state.window.end;
        state.mode = 'holding';
        state.holdUntil = now + END_HOLD_MS;
      }
    } else if (state.mode === 'holding' && now >= state.holdUntil) {
      // Back to the first train, ready to play again.
      state.mode = 'manual';
      state.picked = state.window.start;
      state.rendered = null;
    }
  };

  const tick = () => {
    if (!state.visible) return;
    const now = performance.now();
    if (
      state.mode === 'manual' &&
      state.rendered !== null &&
      !(state.follow && state.follow.settling)
    ) {
      // Nothing changes until the user scrubs or presses play/now; those
      // handlers redraw and restart the loop themselves. The overlay still
      // tracks pan/zoom on its own while the loop is stopped. A follow that is
      // still gliding onto the train keeps the loop alive until it settles.
      state.raf = 0;
      return;
    }
    // Live mode picks its rate from zoom (coarse steps are invisible zoomed
    // out, obvious zoomed in). Playback and scrubbing update every animation
    // frame: gating them to a fixed interval can skip a frame whenever the rAF
    // cadence and the interval drift, and the skipped frame is a doubled camera
    // step that is very visible while following at speed.
    let interval = 0;
    if (state.mode === 'now') {
      const zoom = map.getZoom();
      interval = zoom >= NOW_FAST_ZOOM ? NOW_FAST_MS : zoom >= NOW_MID_ZOOM ? NOW_MID_MS : NOW_SLOW_MS;
      // Low-power phones do not need 60 train-overlay composites per second
      // while following the live clock. Playback still renders every frame.
      interval = Math.max(interval, 1000 / RENDER_QUALITY.maxNowFps);
      // The follow moves the camera on every tick, so keep it smoother than the
      // zoom-based live rate, which is 10 fps while zoomed out.
      if (state.follow && interval > NOW_MID_MS) interval = NOW_MID_MS;
    }
    // When the rate rises after a zoom change, the old deadline can be up to a
    // slow tick away; pull it in so the faster rate starts immediately. Coming
    // from a tiered live rate, the every-frame modes need the same treatment.
    if (interval) {
      if (state.nextTick - now > interval) state.nextTick = now + interval;
    } else if (state.nextTick > now) {
      state.nextTick = now;
    }
    if (now >= state.nextTick) {
      // Step the deadline rather than resetting it to now, so a frame that
      // lands slightly late doesn't drag the whole rate down. If we fall a
      // few frames behind (a slow frame, a hidden tab), resync instead of
      // bursting to catch up.
      if (interval) {
        state.nextTick += interval;
        if (now - state.nextTick > interval * 4) state.nextTick = now + interval;
      } else {
        state.nextTick = now;
      }
      advance(now);
      const time = clock();
      let seconds = currentSeconds(time);
      const started = DEBUG_TRAINS ? performance.now() : 0;
      seconds = update(time, seconds);
      syncTimeUi(time, seconds);
      if (DEBUG_TRAINS) {
        state.frameMs = (state.frameMs || 0) * 0.9 + (performance.now() - started) * 0.1;
        state.frameCount = (state.frameCount || 0) + 1;
        if (now - (state.debugAt || 0) > 2000) {
          state.debugAt = now;
          console.log(
            `[trains] update ${state.frameMs.toFixed(2)}ms, ${instanceCount} instances, ${(state.frameCount / 2).toFixed(0)} updates/s`,
          );
          state.frameCount = 0;
        }
      }
    }
    state.raf = requestAnimationFrame(tick);
  };

  // Freeze the clock at the time on screen. Picking a day or starting to edit
  // the time field should not let the value move underneath the user; the Live
  // button is the way back to the real clock. Returns whether anything changed;
  // callers redraw once with their new state.
  const pausePlayback = () => {
    if (state.mode === 'manual') return false;
    if (state.mode === 'now') state.picked = clock().seconds;
    state.mode = 'manual';
    state.rendered = null;
    return true;
  };

  if (ui.slider) {
    ui.slider.addEventListener('input', () => {
      state.mode = 'manual';
      state.picked = Number(ui.slider.value) * 60;
      state.rendered = null;
      redraw();
    });
  }
  // Pick a time directly. The field covers 00:00–23:59 while the timetable
  // window is only part of that, so an out-of-hours (or blank/invalid) value
  // is clamped to the nearest end the slider can actually reach.
  if (ui.field) {
    const pick = () => {
      const value = ui.field.value;
      const valid = /^\d{2}:\d{2}(:\d{2})?$/.test(value);
      const raw = valid ? fromTimeValue(value) : clock().seconds;
      const clamped = Math.min(state.window.end, Math.max(state.window.start, raw));
      state.mode = 'manual';
      state.picked = clamped;
      // Force the next sync to repaint the slider and field, even if the whole
      // minute happens to match the last one shown.
      state.shownMinute = -1;
      state.shownSecond = -1;
      state.rendered = null;
      redraw();
    };
    ui.field.addEventListener('change', pick);
    // Focusing the field means the user is about to change the time; stop the
    // clock first so the value they are editing stays put.
    ui.field.addEventListener('focus', () => {
      if (pausePlayback()) redraw();
    });
  }
  if (ui.day) {
    ui.day.addEventListener('change', () => {
      const dayType = ui.day.value;
      if (dayType !== 'weekdays' && dayType !== 'saturdays' && dayType !== 'holidays') return;
      pausePlayback();
      state.dayOverride = dayType;
      state.serviceKey = '';
      state.rendered = null;
      redraw();
    });
  }
  const goLive = () => {
    state.dayOverride = null;
    state.serviceKey = '';
    state.mode = 'now';
    state.rendered = null;
    redraw();
  };
  const togglePlayback = () => {
    if (state.mode === 'playing') {
      state.mode = 'manual';
    } else {
      if (state.mode === 'now') state.picked = clock().seconds;
      if (state.picked < state.window.start || state.picked >= state.window.end) {
        state.picked = state.window.start;
      }
      state.mode = 'playing';
    }
    state.lastAdvance = performance.now();
    state.rendered = null;
    redraw();
  };
  if (ui.reset) ui.reset.addEventListener('click', goLive);
  if (followUi.reset) followUi.reset.addEventListener('click', goLive);
  if (followUi.close) followUi.close.addEventListener('click', stopFollowing);
  if (ui.speed) {
    ui.speed.addEventListener('click', () => {
      state.speed = nextPlaySpeed(state.speed);
      syncSpeedButton();
    });
  }
  for (const button of followUi.speedButtons) {
    button.addEventListener('click', () => {
      state.speed = Number(button.dataset.speed);
      syncSpeedButton();
    });
  }
  if (ui.play) ui.play.addEventListener('click', togglePlayback);
  if (followUi.play) followUi.play.addEventListener('click', togglePlayback);

  const load = () => {
    if (!state.loading) {
      state.loading = loadTimetable()
        .then(({ data, holidays }) => {
          state.data = data;
          state.prepared = prepare(data);
          state.holidays = holidays;
          if (holidays.size === 0) {
            console.warn('Public holidays unavailable; only Sundays use the Sunday timetable.');
          }
          const feedEnd = data.feed && data.feed.end;
          if (feedEnd && feedEnd < clock().day) {
            console.warn(`Timetable expired on ${feedEnd}; trains are no longer current.`);
          }
          state.window = state.prepared.window;
          state.serviceKey = '';
          state.dayType = '';
          state.dayOverride = null;
          state.picked = state.window.start;
          applyWindow();
          return data;
        })
        .catch((error) => {
          state.loading = null;
          throw error;
        });
    }
    return state.loading;
  };

  const enable = async () => {
    await load();
    if (state.visible) return true;
    state.visible = true;
    state.mode = 'now';
    state.rendered = null;
    state.dayOverride = null;
    state.serviceKey = '';
    state.dayType = '';
    state.nowMinute = -1;
    state.shownMinute = -1;
    state.shownSecond = -1;
    state.busy = false;
    document.body.classList.remove('trains-busy');
    // Start with a short reveal fade so the whole fleet does not pop in.
    ensureOverlay();
    state.revealStart = performance.now();
    overlay.setReveal(0);
    state.rebuildSecond = -1;
    state.rebuildAt = 0;
    applyFollowMode();
    redraw();
    // The panel is visible now, so labels can be measured and de-overlapped.
    buildSliderLabels();
    return true;
  };

  const disable = () => {
    stopFollowing();
    clearTrainHover();
    state.visible = false;
    state.rendered = null;
    state.mode = 'now';
    state.dayOverride = null;
    state.serviceKey = '';
    state.nowMinute = -1;
    state.busy = false;
    document.body.classList.remove('trains-busy');
    cancelAnimationFrame(state.raf);
    state.raf = 0;
    state.shownMinute = -1;
    state.shownSecond = -1;
    instanceCount = 0;
    state.revealStart = 0;
    if (overlay) {
      overlay.remove();
      overlay = null;
    }
    if (DEBUG_TRAINS && window.$trainsGL) delete window.$trainsGL;
    applyFollowMode();
    return false;
  };

  // The map button only ever turns the layer on, so this X is the one way to
  // turn it back off (and to dismiss the panel).
  ui.close?.addEventListener('click', () => {
    disable();
    onDisable?.();
  });

  // The GPU hides a line's trains below its minzoom every frame, but the count
  // pills are DOM and need a nudge when that threshold is crossed.
  let zoomMask = '';
  const syncZoomCounts = () => {
    if (!state.visible || !state.prepared) return;
    const zoom = map.getZoom();
    const mask = state.prepared.lineKeys
      .map((key) => (zoom >= (state.prepared.lines[key].minzoom ?? 0) ? '1' : '0'))
      .join('');
    if (mask === zoomMask) return;
    zoomMask = mask;
    renderCounts(counts);
  };
  map.on('zoom', syncZoomCounts);

  return {
    enable,
    disable,
    // Allow or refuse starting a follow; disabling also stops the current one.
    setFollowEnabled: (enabled) => {
      state.followEnabled = !!enabled;
      if (!enabled) {
        stopFollowing();
        clearTrainHover();
      }
    },
    // Follow the train under a screen point, if there is one.
    followAt,
    stopFollowing,
    get visible() {
      return state.visible;
    },
    toggle: async () => (state.visible ? disable() : enable()),
  };
}

