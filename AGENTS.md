# AGENTS.md

Guidance for coding agents working in this repo. See `README.md` for what the
project is; this file covers how to work in it without breaking things.

## Commands

```sh
npm i            # install
npm start        # dev server on http://localhost:1987 (port is pinned, do not change)
npm run build    # production build into dist/
npm test         # node --test scripts/*.test.mjs
npm run gtfs     # rebuild src/gtfs-trains.json from LTA's GTFS feed + other schedules
npm run holidays # rebuild src/public-holidays.json from data.gov.sg
npm run gen-style # regenerate src/basemap-style.json + src/basemap-dark-style.json from OpenFreeMap's Bright style
npm run links    # rebuild src/station-links.json from the external station pages
npm run stations # rebuild src/stations.png + src/stations.json from the rail geometry
npm run screenshots # append new README screenshots (light + dark) to screenshots/
```

There is no lint or format script wired up, even though `.oxfmtrc.json` exists
(single quotes, otherwise defaults). Match the surrounding style by hand.

**Parcel runs with `--no-hmr`.** Every source edit needs a dev-server restart
before the browser shows it. Worse: Parcel can serve a **stale bundle** after a
restart, so if a change appears not to take effect, check the bundle hash in the
page (`index-<hash>.js`) changed, or hard-reload with a fresh `?v=` query param,
before debugging your code.

## README screenshots

`npm run screenshots` appends a new numbered set to `screenshots/`: three scenes
in light and dark, as `screenshot-N.jpg` and `screenshot-N-dark.jpg`. It never
deletes or overwrites committed screenshots. The next number is one past the
highest in `HEAD`; a locally generated set that is still uncommitted is
overwritten, so rerunning before committing is idempotent. Update the
`<picture>` paths in `README.md` after committing a new set. The script needs the
`agent-browser` CLI, auto-starts `npm start`, captures JPEGs at 568x320 @2x with
reduced motion, re-encodes them as optimised progressive mozjpeg JPEGs at
quality 78, and pins the 3D trains shot to weekday 18:00 with the timetable panel
hidden for the capture. Basemap tiles and labels come from OpenFreeMap at capture
time, so identical bytes across runs are not guaranteed even though the viewport,
theme, and timetable are fixed.

## Layout

- `src/index.js` — map setup, layers, stations/exits/search/crowd UI. Imports and wires `createLiveTrains`. Owns the light/dark/auto theme switcher (`localStorage` key `railrouter-sg:theme`, default `auto`); an inline script in `index.html` sets `data-theme` to the preference and updates the `theme-color` meta before CSS paints to avoid a flash. CSS tokens use `light-dark()`, and a `prefers-color-scheme` media query resolves the non-colour dark overrides for `auto`. MapLibre clears sources, layers and images on `setStyle()`, so `installMapLayers(theme)` re-adds the cached app images, sources and layers on every `style.load` after a theme switch; layer click/hover listeners are registered once and survive the reset. The generated `src/basemap-dark-style.json` is the dark basemap, with `mapLayerThemes` in `index.js` matching the app's own label/halo colours.
- `src/live-trains.js` — the scheduled-trains feature: service-day clock, playback/mode state, active-trip list, the trains panel UI, and wiring for the GPU overlay.
- `src/gpu-trains.js` — the GPU renderer: 10 m path resampling, baked headings, the stop/profile textures, the active-instance builder, and the separate overlay canvas.
- `src/gtfs-codec.mjs` — encode/decode for the packed timetable. **Shared by both the build script and the browser app.** Must stay `Buffer`-free (`btoa`/`atob` only) or Parcel's bundle breaks.
- `src/service-day.mjs` — maps a service date to weekday/Saturday/Sunday-and-holiday timetable, and holds the shared service-day clock and `runningServices`. Imported by the browser app and its tests.
- `src/timetable.mjs` — the one loader for `gtfs-trains.json` + `public-holidays.json`. Both the trains layer and the station sidebar call it, so the JSON is fetched and parsed once per session.
- `src/timetable-data.mjs` — pure timetable queries (station → boarding points, next arrivals). No fetch or JSON imports, so Node tests import it directly.
- `src/station-arrivals.js` — the station sidebar's Arrival times table, under Exits.
- `src/line-color.mjs` — `contrastInk()`, the black-or-white ink for a line colour, shared by the trains panel and the arrival badges.
- `scripts/download-gtfs.mjs` — downloads the feed and writes `src/gtfs-trains.json`.
- `scripts/rail-graph.mjs` — the track graph: vertices from the line geometry, joined loop ends, and the leg-detour rule shared with the tests.
- `scripts/build-other-timetable.mjs` — appends Changi Skytrain and Sentosa Express to `src/gtfs-trains.json`. They publish hours/frequencies, not GTFS, so this script derives geometry/stations/colours from `sg-rail-other.geo.json` and generates trips from the sourced windows/headways in its `SCHEDULES` block. Must run after `download-gtfs.mjs`; `npm run gtfs` chains both.
- `scripts/download-holidays.mjs` — downloads Singapore public holidays from data.gov.sg and writes `src/public-holidays.json`.
- `scripts/build-station-links.mjs` — scrapes the external sources and writes `src/station-links.json`, keyed by `station_codes`. A station only gets a source when that source really has a page for it. SGTrains has no per-station pages: its line pages read the station from the URL hash (`network-<line>.html#<CODE>`), so that is the deep link. SBS Transit only covers the lines it operates (DTL/NEL/SK/PG LRT) and SMRT only its own (NS/EW/CC/TE/BP), so those two keys are absent for most stations.
- `scripts/gen-stations-sprite.mjs` — builds the station-code badge sprite. It reads the station `station_codes` and `station_colors` from `src/sg-rail.geo.json`, draws one full badge per code plus one mini colour-combination symbol per `station_colors` value, packs them with `scripts/sprite-packer.mjs`, and writes both `src/stations.png` (quantised to an indexed palette with `pngquant`) and `src/stations.json`. The font is the bundled [LTAIdentity](https://github.com/jglim/IdentityFont) (`scripts/fonts/LTAIdentity-Medium.ttf`), inlined as paths, so the output does not depend on system fonts; reruns must stay byte-identical. Badge corners are elliptical (`10px` horizontal radius, half-height vertical), and the spans use the original badge CSS's `0.3em`/`0.4em` padding and `-0.15em` word spacing — not a circular `rx` or centred text. The sprite is 1x (not retina), matching the old "Uncheck Export for retina" step.
- `scripts/sprite-packer.mjs` — the Facet Studios binary-tree guillotine packer (descending width, first-fit left/right, split axis chosen by leftover width vs height, square canvas grown one pixel at a time), documented in-file. Kept separate so a different packer can be swapped in without touching badge drawing.
- `scripts/sprite-packer.test.mjs` — checks the packer places every item inside a square sheet without overlaps.
- `scripts/gen-stations-sprite.test.mjs` — checks every station code and mini colour combination has a sprite slice, and that the slices stay inside the image without overlapping.
- `scripts/screenshots.mjs` — captures the README screenshots in light and dark as JPEG via the `agent-browser` CLI, then re-encodes them with `mozjpeg` (progressive mozjpeg JPEG, quality 78). It writes directly into `screenshots/` (uncommitted numbers are safe to overwrite), is append-only (see "README screenshots" above), overwrites only an uncommitted number, auto-starts the dev server, and hides the timetable panel for the 3D trains capture. `scripts/screenshots-init.js` is the `agent-browser --init-script` that presets the theme/locale before the app loads.
- `scripts/gtfs-codec.test.mjs` — codec round-trip tests.
- `scripts/timetable-data.test.mjs` — arrival-board query tests.
- `scripts/rail-graph.test.mjs` — loop closure, including a loop whose start is shared with a branch.
- `scripts/timetable-path.test.mjs` — every committed stop-to-stop leg stays plausible (plus the Circle Line loop at Promenade/Bayfront).
- `src/gtfs-trains.json` — **generated, but committed.** Never hand-edit; rerun `npm run gtfs`.

## Data pipeline

- `data/` is git-ignored. It holds the 3.3 MB raw `gtfs-schedule.zip`, which is re-downloadable. Only the built `src/gtfs-trains.json` is committed.
- `.github/workflows/update-gtfs.yml` reruns the builders twice a month, commits both JSON files, and needs the `LTA_ACCOUNT_KEY` secret.
- **The build must stay deterministic.** A build carries no timestamp, so an unchanged feed produces a byte-identical JSON and the CI job's `git diff --staged --quiet` guard skips the commit. Adding anything time- or run-dependent to the output breaks that guard and rewrites the whole ~550 KB blob every run. Provenance goes in `data/gtfs-meta.json` (git-ignored), and the commit date says when the timetable last changed. Verify with two `GTFS_OFFLINE=1 npm run gtfs` runs and `cmp`.
- Locally, the account key comes from `LTA_ACCOUNT_KEY` or `scripts/config.json` (`{ "accountKey": "..." }`, git-ignored). `GTFS_OFFLINE=1` rebuilds from the cached ZIP with no network.
- `src/public-holidays.json` is also generated and committed. The browser overlays holiday dates on the GTFS calendar at runtime: a holiday service date uses the Sunday/PH timetable, including observed Monday holidays. The output has no timestamp so reruns stay byte-identical.
- **Never suggest an assumption-based fix, and never base one on an old dataset.** The feed is the source of truth, including its errors. Before claiming anything is wrong, re-fetch the current live feed from DataMall — the cached ZIP in `data/`, the committed `src/gtfs-trains.json` and old web pages are snapshots, not evidence about today. When the feed contradicts itself, report the facts (trip IDs, field values, counts, times) and stop there: do not pick a field to trust, re-tag trips, adjust headways, or add a "correction" to `scripts/download-gtfs.mjs` unless the maintainer asks. Only LTA's upstream correction is assumption-free. Known upstream quirk: 82 `PGLRT_EO_WE_171`–`252` trips carry `SERVICE_PH` while their IDs say `WE` — leave them exactly as the feed states them.
- **Judge size by the compressed size, not the raw size.** The file is always served gzip/brotli: ~553 KB raw (2-space indented for readable diffs) but ~73 KB gzipped and ~58 KB brotli, because whitespace compresses away. Optimisations that shrink raw JSON while adding many small unique strings (profile dedup, time quantisation) have previously made gzip *worse* — they were prototyped and reverted. Do not relitigate without measuring gzip.
- **The codec's character alphabet matters more than its bit width.** `encodeInts` packs zig-zag varints into 5-bit chunks over the contiguous ASCII range 63–126 (the Google-polyline trick) instead of base64. Base64 carries 6 bits per character but splits them across three disjoint ranges, which brotli compresses ~35% worse on this data. Coordinates are quantised to 1e-5 degrees (~1.1 m) rather than 1e-6; a full rebuild measured 105 KB → 63 KB brotli when both changed. Do not switch back to base64 or 1e-6 without measuring gzip and brotli.
- **Loop ends are joined by part endpoint, not by degree-1 node.** A loop drawn as an open polyline can start where a branch also starts, which gives that node two edges; a loose-end check then leaves the loop open and trains go the long way round (this shipped once: Promenade→Bayfront routed 35 km instead of 1.4 km). `buildGraph` in `scripts/rail-graph.mjs` joins any two part ends within 40 m, and `scripts/rail-graph.test.mjs` covers the shared-start case.
- **Every stop-to-stop leg must stay within `MAX_LEG_DETOUR` (3.5×) of its straight-line distance** (and at least 1 km beyond it). `download-gtfs.mjs` throws when a leg exceeds that, so an unclosed loop cannot be committed; `scripts/timetable-path.test.mjs` rechecks the committed JSON in `npm test` and CI. Raise the threshold only with a real pattern that needs it.
- Trip polylines are Douglas-Peucker simplified at 1 m with every stop vertex pinned, then stop distances are recomputed and delta-encoded. The drawn layer uses the unsimplified `src/sg-rail.geo.json` geometry, so simplification only affects train positions. At 3 m the corner-cutting was visible when zoomed in, so don't raise the tolerance back without checking that; the extra 1 m vertices cost ~2.5 KB gzipped.
- **Path geometry is stored once per line, not once per path.** Each line has a `verts` table (unique coordinates, `encodeCoords`) and each path has a `ci` delta-coded run of indices into it. Both directions, short-turns and every Circle Line pattern therefore share vertices; do not go back to embedding a full encoded polyline per path (it was 35k decoded vertices for only ~3.4k unique coordinates, and cost ~6 KB more brotli).
- **Station identity is a separate table.** A path's `s` is only stop *distances* along the track; it says nothing about which station a stop is. The builder therefore also emits a sorted `stations` array (combined `station_codes` keys) and a per-path `st` list of station indices, delta-coded like `s`. That is what the sidebar's arrival board reads. It costs ~3.4 KB gzipped; keep the table sorted so the output stays deterministic.
- **A headsign is a terminus, not a direction.** The builder also emits a sorted `headsigns` table and a per-path `h` index (~0.8 KB gzipped). Do not group arrivals by headsign: southbound from Ang Mo Kio, trains terminate at Ang Mo Kio, Toa Payoh *and* Marina South Pier while all running the same way, which split one direction into three rows. Group by the **next station** along the path and use the headsign of the pattern with the most trips as the label.
- **Loop direction copy follows LTA's wayfinding.** The Circle Line is the only full-loop MRT line, so its direction is Clockwise/Anticlockwise, decided by the **signed area** of the path geometry — the GTFS headsign is unreliable there (sometimes the compass direction, sometimes the terminus). Under the direction, LTA shows `via <next interchange>` for a through (closed-path) service and `ends at <terminus>` for a terminating one. Both are derived, never hardcoded. The two trains shown per direction can carry different copy, so rows are keyed by direction *and* qualifier.
- **The LRT loops do not use Clockwise/Anticlockwise.** Bukit Panjang, Sengkang and Punggol LRT are loops too, but LTA's platform copy is localised: `towards <hub> via <next station>` at intermediate stops, and `via <first station>` at the hub. Both parts are derived from the stop order (the hub is the path's first/last stop) and rows group by the next station, since both ways round share the `towards <hub>` label. Do not hardcode "Service A" or "Outer/Inner"; the feed headsigns there are not what the signage says.

## live-trains.js gotchas

- **Service day, not calendar day.** The clock returns seconds along a service day that rolls at 03:00 SGT (`SERVICE_DAY_CUTOFF`), so post-midnight trips run past 86400 and the date/weekday point at the previous day. `SERVICE_DAY_CUTOFF` is in **seconds** — compare it against seconds, not hours.
- **Rotation is baked, not eased.** `gpu-trains.js` resamples each path at 10 m and reads its heading from a ±30 m chord, so corners swing over a short arc instead of snapping at a vertex. Do not reintroduce temporal heading easing: it lags the rotation behind the position.
- **The follow camera's heading is a wide average, not the car's heading.** `trackBearing` in `gpu-trains.js` averages the baked tangents over ±60 m of track around the car. Reading the car's own ±30 m heading made the horizon zig-zag with any alignment that steps left and right; the average also starts a bend slightly before the car reaches it, like looking through a corner. Average unit tangents, not the window's endpoints, or a tight bend/loop aims across its chord instead of along the track.
- **Speed is eased, position is not.** `legProgress` in the vertex shader runs a trapezoidal velocity profile over each stop-to-stop leg (ramps from `uRamp`, capped at a share of the leg that widens from 35% toward a full triangular profile as playback speeds up, so short hops become triangular) so trains pull out of and brake into platforms instead of starting and stopping dead. `live-trains.js` scales `uRamp` by the playback rate, like the fades, so the ease keeps the same wall-clock length at every speed instead of vanishing in fast playback. A new rate only applies to legs that start after it: the shader holds `uRampFrom`/`uRampShareFrom` for legs already under way, so changing speed never slides trains mid-leg. Clock jumps (back to live, scrubbing) retune every leg, since the jump already repositions the fleet. It must stay a monotonic 0→1 function of time within the leg, since the timetable still owns the schedule.
- **The GPU resolves the timetable.** Three static RGBA32F textures hold path vertices/headings, per-pool metadata and stop profiles. The vertex shader walks the profile from `uTime`; the CPU writes one time uniform per frame and refills the active-trip instance list at most once per simulated second (10×/s at high playback, with the look-ahead scaled to match). Never rebuild or upload per-train data per frame.
- **The trains are a separate canvas.** `createTrainOverlay` appends a transparent WebGL2 canvas over the map (`pointer-events: none`, `z-index: 1`), so moving trains never make MapLibre repaint the basemap. Camera sync is a homography fitted from four public `map.project()` samples around the centre; it is exact for the Mercator plane with bearing and pitch, and is recomputed only when the camera or canvas size changes. The map is not redrawn for train movement, so do not call `triggerRepaint()` from the train loop.
- **Fades are simulated-time.** The shader fades over `uFade` seconds of simulated time, so playback scales it by `PLAY_SPEED * speed` to stay ~0.7 s wall-clock. Modes with a frozen clock use a near-zero fade, otherwise trains would freeze half-transparent. Turning the layer on uses `uReveal` to fade the whole fleet in.
- **Frame rate tiers by zoom** in `now` mode (10 / 30 / 60 fps), capped at 30 fps on low-power devices; playback and scrubbing draw every frame. Low-power devices also cap the map canvas at 2× and the train overlay at 1.5× pixel ratio. The loop stops entirely in `manual` mode and while paused; the overlay still redraws on pan/zoom itself.
- **Per-frame DOM writes are guarded.** The scrubber/time field only update when the whole minute changes; the count pills are built once and updated in place.

## UI conventions

- Do not hide an unavailable control to save space. Keep it in the layout and show it disabled/faded so spacing never jumps.
- Give elements with changing text a fixed/min width (`min-width: 2ch` for counts) so rows never shift.
- Two-state toggles are a single button, not a `<select>`.
- Use real SVG icons for play/pause, not glyphs.
- Overlay panels sit pinned to the left edge, stacked in one flow, left-aligned, with an explicit `max-width`.
- Inputs bounded by a control's min/max should clamp to the nearest bound rather than reject or error.
- `hidden` is not reflected on SVG elements in Chrome — toggle a class (`is-hidden`) instead.
- **The trains button draws the map's own cars, not an emoji.** Both icons are SVG files in `src/icons/` (`train-car-2d.svg`, `train-car-3d.svg`), inlined at build time with `bundle-text:` rather than loaded as `<img>` or referenced with `<use>`, so `currentColor` inherits from the button and the livery animation paints them. (Safari does not pass `currentColor` into the shadow tree of an external `<use>`, which rendered both icons solid black there; keep them inlined.) Page CSS cannot select into an `<img>`, so each file carries its own fills in a `<style>` block. The 2D one copies `flatIcon` in `gpu-trains.js` at 38:16 — black ring, body, window bar at the nose — and is CSS-rotated 135° so the nose heads bottom-left (the nose is at +x). The 3D one is that same car (38×16, r4.5, height 11) projected isometrically with the nose bottom-left and shaded by the shader's own rules, so a change to `buildCarMesh` means re-projecting it by hand. `.is-3d` on the button picks between them and follows `map.getPitch() > 5`, the renderer's own flat/model threshold. Both icons stay in the layout and cross-fade on `opacity` (180ms) — a `display` swap snapped between two silhouettes.
- **The livery animates on the button, not on the icons.** `train-livery` runs on `button` and paints `color`: the six MRT line colours lifted by the shader's `ROOF_LIFT` (1.18), holding 8s and cross-fading 7s over a 90s loop, starting on NSL red; LRT/Skytrain/Sentosa colours are excluded on purpose. The interpolation is polar Oklch: `--livery-l`, `--livery-c` and `--livery-h` are registered properties animated separately and recombined as `color: oklch(...)`, because a colour animation between two `oklch()` values runs in rectangular Oklab and dips through near-grey between opposing hues (yellow → blue would pass through `#949fa7`). `--livery-h` is unwrapped past 360° so each segment takes the short way round. The 2D body and 3D roof use `currentColor` and each 3D face darkens it with an inline `color-mix()` at the shader's own factor. Animating a `display:none` icon instead would restart it from red every time it came back, and the two icons would disagree.
- **The trains button never turns the layer off.** The first tap enables the layer; every tap after that eases the camera between pitch 0 and 60 (the station sheet's 3D angle), which is what moves the cars between their 2D and 3D drawings. The `#trains-time` panel's X is the only off switch: it calls `disable()` in `live-trains.js` and clears `#trains` through the `onDisable` callback, because index.js owns the hash. There is no `.active` state on the button, so its title always describes what the next tap does.
- **The trains toggle stays usable while a station sheet is open.** The general `.sheet.open ~ #map` rule hides the map controls, and `.maplibregl-ctrl-trains` is exempted from it; the trains *panel* (`#bottom-left #trains-time`) is still hidden, since the sheet owns that corner. On narrow screens the sheet is a bottom sheet, so the bottom-right control stack is lifted above it (50vh, or 100px when the sheet is collapsed) or the toggle would sit underneath the sheet.

## Verify before finishing

`npm test` and `npm run build` must both pass. For anything touching train
positions, rotation, or the render loop, also load the page, toggle the trains
button, and check the trains animate and stay on the lines while panning and
zooming — `?trainsdebug` prints the update time and
`window.$trainsGL.getDebug()` exposes counts, textures and the camera key.
