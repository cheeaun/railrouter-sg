import * as maplibregl from 'maplibre-gl';
import { createLiveTrains } from './live-trains';
import { stationArrivals } from './station-arrivals';
import { RENDER_QUALITY } from './render-quality.mjs';
import lightStyle from './basemap-style.json';
import darkStyle from './basemap-dark-style.json';
import tamilFont from './fonts/NotoSansTamil-Regular.woff2' with {type: 'url'};
import trainIcon2d from 'bundle-text:./icons/train-car-2d.svg';
import trainIcon3d from 'bundle-text:./icons/train-car-3d.svg';
// Let Parcel bundle MapLibre's worker (with a hashed filename for caching).
maplibregl.setWorkerUrl(
  new URL('../node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs', import.meta.url).toString(),
);

const $ = (id) => document.getElementById(id);
const $home = $('home');
const $btnCloseHome = $('btn-close-home');
const $station = $('station');
const $search = $('search');
const $searchField = $('search-field');
const $searchCancel = $('search-cancel');
const $searchResults = $('search-results');
const $crowdedTiming = $('crowded-timing');

$btnCloseHome.onclick = (e) => {
  e.preventDefault();
  localStorage['railrouter-sg:about'] = 1;
  $home.classList.remove('open');
};
if (!localStorage['railrouter-sg:about']) {
  $home.classList.add('open');
}
$('logo').onclick = () => {
  $home.classList.toggle('open');
};

const THEME_STORAGE_KEY = 'railrouter-sg:theme';
const THEME_CHOICES = ['light', 'dark', 'auto'];
const darkMedia = window.matchMedia('(prefers-color-scheme: dark)');
const $themeChoices = [...document.querySelectorAll('[data-theme-choice]')];
const themeColorMeta = document.querySelector('meta[name="theme-color"]');

const readStoredTheme = () => {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    return THEME_CHOICES.includes(stored) ? stored : 'auto';
  } catch {
    return 'auto';
  }
};

let themePreference = readStoredTheme();
const resolveTheme = (preference = themePreference) =>
  preference === 'auto' ? (darkMedia.matches ? 'dark' : 'light') : preference;
let resolvedTheme = resolveTheme();
const themeListeners = new Set();

const onThemeChange = (listener) => {
  themeListeners.add(listener);
  return () => themeListeners.delete(listener);
};
const notifyThemeChange = () => {
  for (const listener of themeListeners) listener(resolvedTheme);
};
const applyDocumentTheme = () => {
  document.documentElement.dataset.theme = themePreference;
  if (themeColorMeta) {
    themeColorMeta.content = resolvedTheme === 'dark' ? '#11161c' : '#faf8f5';
  }
};
const syncThemeSwitcher = () => {
  for (const button of $themeChoices) {
    const selected = button.dataset.themeChoice === themePreference;
    button.setAttribute('aria-pressed', String(selected));
  }
};
const setThemePreference = (preference) => {
  if (!THEME_CHOICES.includes(preference)) return;
  themePreference = preference;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {}
  syncThemeSwitcher();
  const next = resolveTheme();
  const resolvedChanged = next !== resolvedTheme;
  resolvedTheme = next;
  applyDocumentTheme();
  if (resolvedChanged) notifyThemeChange();
};
for (const button of $themeChoices) {
  button.addEventListener('click', () => setThemePreference(button.dataset.themeChoice));
}
applyDocumentTheme();
syncThemeSwitcher();

const onSystemThemeChange = () => {
  if (themePreference !== 'auto') return;
  const next = resolveTheme();
  if (next === resolvedTheme) return;
  resolvedTheme = next;
  applyDocumentTheme();
  notifyThemeChange();
};
if (typeof darkMedia.addEventListener === 'function') {
  darkMedia.addEventListener('change', onSystemThemeChange);
} else if (typeof darkMedia.addListener === 'function') {
  darkMedia.addListener(onSystemThemeChange);
}

import Fuse from 'fuse.js';
import geojsonUrl from './sg-rail.geo.json' with {type: 'url'};
import otherGeojsonUrl from './sg-rail-other.geo.json' with {type: 'url'};
import walksGeojsonUrl from './sg-rail-walks.geo.json' with {type: 'url'};
let fuse;

let stationsData;
const exitsData = {};
// Combined station_codes -> display name, for the departure direction labels
// ("via Bishan", "ends at Prince Edward Road").
const stationNames = new Map();

const geojsonFetch = fetch(geojsonUrl).then((res) => res.json());
// Non-MRT/LRT networks (Changi Skytrain, Sentosa Express) live in their own
// file. They keep the same shape but their station codes have no sprite, so
// they are drawn with normal circle markers instead.
const otherGeojsonFetch = fetch(otherGeojsonUrl)
  .then((res) => res.json())
  .catch(() => ({ type: 'FeatureCollection', features: [] }));
// Populate the direction-label names as soon as the geometry arrives, so a
// station opened before the map finishes loading still resolves names.
for (const fetchPromise of [geojsonFetch, otherGeojsonFetch]) {
  fetchPromise
    .then((data) => {
      for (const feature of data.features) {
        if (feature.properties.stop_type === 'station') {
          stationNames.set(feature.properties.station_codes, feature.properties.name);
        }
      }
    })
    .catch(() => {});
}

import stationsSprite from './stations.json';
import stationLinks from './station-links.json';

const center = [103.8475, 1.3011];
const lowerLat = 1.23,
  upperLat = 1.475,
  lowerLong = 103.59,
  upperLong = 104.05;
const bounds = [lowerLong, lowerLat, upperLong, upperLat];

const supportedLanguages = [
  'ar',
  'de',
  'en',
  'es',
  'fr',
  'it',
  'ja',
  'ko',
  'mul',
  'pt',
  'ru',
  'vi',
  'zh-Hans',
  'zh-Hant',
];
function browserLanguage() {
  const language = navigator.languages
    ? navigator.languages[0]
    : navigator.language || navigator.userLanguage;
  if (!language) return null;
  if (supportedLanguages.includes(language)) return language;
  const code = language.split('-')[0];
  if (supportedLanguages.includes(code)) return code;
  return supportedLanguages.find((l) => l.startsWith(code)) || null;
}

// OpenMapTiles labels carry `name:<lang>` fields. Prefer the browser language
// with a fallback to the original label expression (replaces MapboxLanguage).
function localizeStyle(style, language) {
  if (!language || language === 'en' || language === 'mul') return style;
  const nameKeys =
    language === 'zh-Hans'
      ? ['name:zh-Hans', 'name:zh']
      : language === 'zh-Hant'
        ? ['name:zh-Hant', 'name:zh']
        : [`name:${language}`];
  return {
    ...style,
    layers: style.layers.map((layer) => {
      const field = layer.layout && layer.layout['text-field'];
      if (layer.type !== 'symbol' || !field) return layer;
      if (!JSON.stringify(field).includes('name')) return layer; // road shields use `ref`
      return {
        ...layer,
        layout: {
          ...layer.layout,
          'text-field': ['coalesce', ...nameKeys.map((key) => ['get', key]), field],
        },
      };
    }),
  };
}

// Rasterize Tamil a grapheme cluster at a time with the browser's own text
// engine instead of pre-shaping labels with HarfBuzz into custom PGF glyphs.
const tamilFace = { url: tamilFont, 'unicode-range': ['U+0B80-0BFF'] };
const localizedBasemapStyle = (basemapStyle) => ({
  ...localizeStyle(basemapStyle, browserLanguage()),
  'font-faces': {
    'Noto Sans Regular': [tamilFace],
    'Noto Sans Bold': [tamilFace],
    'Noto Sans Italic': [tamilFace],
  },
});
const basemapStyles = {
  light: localizedBasemapStyle(lightStyle),
  dark: localizedBasemapStyle(darkStyle),
};
const mapStyleFor = (theme) => JSON.parse(JSON.stringify(basemapStyles[theme]));

let currentMapTheme = resolvedTheme;
const map = (window.$map = new maplibregl.Map({
  container: 'map',
  style: mapStyleFor(currentMapTheme),
  center,
  bounds,
  maxZoom: 20,
  maxPitch: 70,
  renderWorldCopies: false,
  boxZoom: false,
  bearingSnap: 15,
  ...(RENDER_QUALITY.mapPixelRatioLimit
    ? { pixelRatio: Math.min(window.devicePixelRatio || 1, RENDER_QUALITY.mapPixelRatioLimit) }
    : {}),
  // Browser fallback for Chinese glyphs missing from the OFM font PBFs.
  // Covers Simplified + Traditional Chinese across macOS/iOS, Windows, Linux
  // and Android; Tamil is shaped by MapLibre's `font-faces` below.
  localIdeographFontFamily:
    '"PingFang SC", "Hiragino Sans GB", "Heiti SC", "Microsoft YaHei", "SimHei", "Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC", "WenQuanYi Micro Hei", "Droid Sans Fallback", "PingFang TC", "Microsoft JhengHei", "Noto Sans CJK TC", "Noto Sans TC", sans-serif',
}));
const mapCanvas = map.getCanvas();

// Native MapLibre sky/fog: a theme-matched horizon haze drawn by MapLibre's own
// WebGL fog pass (Mercator ground quad, no terrain needed in 6.23). fog-ground-
// blend < 1 enables it above 60 deg of pitch; atmosphere-blend 0 keeps it cheap
// on mobile. Train rendering uses a reduced backing scale and live frame rate
// on lower-powered devices.
const skyForTheme = (theme) => ({
  'sky-color': theme === 'dark' ? '#11161c' : '#faf8f5',
  'horizon-color': theme === 'dark' ? '#11161c' : '#ffffff',
  'fog-color': theme === 'dark' ? '#11161c' : '#faf8f5',
  'fog-ground-blend': 0.35,
  'horizon-fog-blend': 0.8,
  'sky-horizon-blend': 0.8,
  'atmosphere-blend': 0,
});

map.addControl(
  new maplibregl.GeolocateControl({
    positionOptions: {
      enableHighAccuracy: true,
    },
    trackUserLocation: true,
  }),
  'bottom-right',
);

const mapLoaded = new Promise((res) => {
  map.once('load', () => {
    console.timeStamp('Map load');
    res();
  });
});

const lineColors = {
  orangered: '#d42e12',
  mediumseagreen: '#009645',
  orange: '#fa9e0d',
  saddlebrown: '#9D5B25',
  darkmagenta: '#9900aa',
  darkslateblue: '#005ec4',
  deeppink: '#ff1493',
  gray: '#748477',
};
const colorExpression = (property) => [
  'match',
  ['get', property],
  ...Object.keys(lineColors)
    .map((c) => [c, lineColors[c]])
    .flat(),
  '#748477',
];
const lineColorsExpression = colorExpression('line_color');
const stationColorsExpression = colorExpression('station_colors');

const mapLayerThemes = {
  light: {
    lineHalo: '#fff',
    exitText: '#000',
    exitHalo: '#ffe600',
    stationText: '#000',
    stationTextMuted: 'rgba(0, 0, 0, .5)',
    stationHaloMuted: 'rgba(255, 255, 255, .5)',
    stationHalo: '#fff',
    walkCase: 'rgba(255, 255, 255, .75)',
    walkLine: 'skyblue',
    walkLabel: 'dodgerblue',
    walkHalo: 'rgba(255, 255, 255, .75)',
    buildingFill: 'hsla(6, 63%, 60%, 0.3)',
    buildingOutline: '#d96659',
    buildingExtrusion: '#d96659',
    buildingExtrusionOpacity: 0.3,
  },
  dark: {
    lineHalo: '#0e1319',
    exitText: '#000',
    exitHalo: '#ffe600',
    stationText: '#f1f5f9',
    stationTextMuted: 'rgba(241, 245, 249, .68)',
    stationHaloMuted: 'rgba(14, 19, 25, .75)',
    stationHalo: '#0e1319',
    walkCase: 'rgba(14, 19, 25, .8)',
    walkLine: '#7dd3fc',
    walkLabel: '#8bd3ff',
    walkHalo: 'rgba(14, 19, 25, .8)',
    buildingFill: 'hsla(6, 70%, 62%, 0.32)',
    buildingOutline: '#e17a6c',
    buildingExtrusion: '#d96659',
    buildingExtrusionOpacity: 0.45,
  },
};

// Only the MRT/LRT networks have the per-line station-code pills and their
// colours. The other networks (Changi Skytrain, Sentosa Express) use plain
// circle markers, so their stations show the line name instead in the header
// and search results.
const stationLabel = (properties, mini = false) => {
  const network = properties.network || '';
  const size = mini ? ' mini' : '';
  if (!network.startsWith('singapore-')) {
    const name = network
      .split('-')
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ');
    return name ? `<span class="station-line${size}">${name}</span>` : '';
  }
  const { station_codes, station_colors = 'gray' } = properties;
  return `<span class="pill${size}">
          ${station_codes
        .split('-')
        .map(
          (c, i) =>
            `<span class="${station_colors.split('-')[i]}">${c.replace(
              /^([a-z]+)/i,
              '$1 ',
            )}</span>`,
        )
        .join('')}
        </span>`;
};

const origTitle = document.title;
let currentStation;
const stationView = {
  mount: (feature) => {
    // The station view owns the camera while it is open: stop a train follow
    // and refuse a new one until the sheet is closed.
    liveTrains.setFollowEnabled(false);
    // set title
    const { properties, geometry } = feature;
    const {
      name,
      'name_zh-Hans': name_zh_Hans,
      name_ta = '',
      station_codes,
      wikipedia_slug,
    } = properties;

    const subtitle = [name_zh_Hans, name_ta].filter(Boolean).join(' / ');
    document.title = `${subtitle ? `${name} / ${subtitle}` : name} (${station_codes}) – RailRouter SG`;

    $station.classList.remove('min');

    const zoom = map.getZoom();
    const isScreenLarge = window.innerWidth >= 640;
    const padding = isScreenLarge ? { left: 320 } : { bottom: window.innerHeight / 2 };
    if (zoom <= 13) {
      map.jumpTo({
        center: geometry.coordinates,
        zoom: 16.5,
        pitch: 60,
        padding,
      });
    } else {
      map.easeTo({
        center: geometry.coordinates,
        zoom: 16.5,
        pitch: 60,
        padding,
        duration: 500,
      });
    }

    if (station_codes === currentStation) return;

    currentStation = station_codes;
    $station.innerHTML = `
      <header>
        ${stationLabel(properties)}
        <h2>
          ${name}${subtitle ? `<br>${name_zh_Hans ? `<span lang="zh" class="ib">${name_zh_Hans}</span>` : ''}${name_zh_Hans && name_ta ? '&nbsp;&nbsp;&nbsp;' : ''}${name_ta ? `<span lang="ta" class="ib">${name_ta}</span>` : ''}` : ''}
        </h2>
      </header>
      <div class="scrollable">
        <div class="exits"></div>
        <div class="arrivals"></div>
        <div class="station-info"></div>
        <div class="external-links"></div>
      </div>
      `;
    $station.classList.add('open');
    stationsExits.mount(exitsData[station_codes], feature);
    stationArrivals.mount(station_codes, stationNames);
    stationInfo.mount(wikipedia_slug, feature);
    externalLinks.mount(station_codes);
  },
  unmount: () => {
    liveTrains.setFollowEnabled(true);
    document.title = origTitle;
    currentStation = null;
    $station.classList.remove('open');
    $station.classList.remove('min');
    stationArrivals.unmount();

    const zoom = map.getZoom();
    const isScreenLarge = window.innerWidth >= 800;
    map.easeTo({
      zoom: zoom - 1,
      pitch: 0,
      bearing: 0,
      padding: isScreenLarge ? { left: 0 } : { bottom: 0 },
      duration: 500,
    });
  },
};

const LTG_API = 'https://landtransportguru.net/wp-json/wp/v2';
const ltgStationSlug = (name) =>
  `${String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')}-station`;
const escapeHtml = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
  );

let stationInfoRequest = 0;

const stationInfo = {
  mount: (slug, feature) => {
    const $info = $station.querySelector('.station-info');
    if (!$info) return;

    // Fetches can overlap when the user opens another station quickly; only the
    // latest one is allowed to write into the panel.
    const requestId = ++stationInfoRequest;
    $info.hidden = true;
    $info.innerHTML = '';
    const show = (html) => {
      if (requestId !== stationInfoRequest) return;
      $info.innerHTML = html;
      $info.hidden = false;
    };

    if (slug) {
      fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(slug)}`)
        .then((res) => res.json())
        .then((res) => {
          const page = res.content_urls?.desktop?.page;
          if (!page) return;
          const imageSource = res.thumbnail?.source || res.originalimage?.source || '';
          const imageWidth = res.thumbnail?.width || res.originalimage?.width || '';
          const imageHeight = res.thumbnail?.height || res.originalimage?.height || '';
          const imgHtml = imageSource
            ? `<img src="${imageSource}" width="${imageWidth}" height="${imageHeight}" style="aspect-ratio: ${imageWidth} / ${imageHeight}" alt="">`
            : '';
          show(`<div>
            ${imgHtml}
            <div class="extract">${res.extract_html || ''}</div>
            <div class="more"><a href="${page}" target="_blank">Read more on Wikipedia</a></div>
          </div>`);
        })
        .catch(() => {});
      return;
    }

    // No Wikipedia article for the other networks. Land Transport Guru has
    // per-station WordPress pages, exposed through its REST API.
    const name = feature?.properties?.name;
    if (!name) return;
    fetch(
      `${LTG_API}/posts?slug=${encodeURIComponent(ltgStationSlug(name))}&_fields=title,excerpt,content,link`,
    )
      .then((res) => res.json())
      .then((posts) => {
        if (!Array.isArray(posts) || !posts.length) return;
        const post = posts[0];
        const content = new DOMParser().parseFromString(post.content?.rendered || '', 'text/html');
        const imageSource = content.querySelector('img')?.getAttribute('src') || '';
        const excerpt = new DOMParser()
          .parseFromString(post.excerpt?.rendered || '', 'text/html')
          .body.textContent.replace(/\s+/g, ' ')
          .trim();
        if (!excerpt) return;
        const imgHtml = imageSource ? `<img src="${escapeHtml(imageSource)}" alt="">` : '';
        show(`<div>
          ${imgHtml}
          <div class="extract"><p>${escapeHtml(excerpt)}</p></div>
          <div class="more"><a href="${escapeHtml(post.link)}" target="_blank" rel="noopener noreferrer">Read more on Land Transport Guru</a></div>
        </div>`);
      })
      .catch(() => {});
  },
};

// Deep links to the station's page on other reputable sources, built by
// scripts/build-station-links.mjs. Only the sources that actually have a page
// for the station are listed, so the section is left out when there are none.
const EXTERNAL_LINK_SOURCES = [
  ['ltg', 'Land Transport Guru'],
  ['sgtrains', 'SGTrains'],
  ['sbs', 'SBS Transit'],
  ['smrt', 'SMRT'],
];

const externalLinks = {
  mount: (stationCodes) => {
    const $links = $station.querySelector('.external-links');
    $links.hidden = true;
    $links.innerHTML = '';
    const links = stationLinks[stationCodes];
    if (!links) return;
    const items = EXTERNAL_LINK_SOURCES.filter(([key]) => links[key]).map(
      ([key, label]) =>
        `<li><a href="${links[key].replace(/&/g, '&amp;')}" target="_blank" rel="noopener noreferrer">${label}</a></li>`,
    );
    if (!items.length) return;
    $links.innerHTML = `<h3>External links</h3><ul>${items.join('')}</ul>`;
    $links.hidden = false;
  },
};

const stationsExits = {
  onExitClick: (e) => {
    const $exit = e.target.closest('.exit-btn');
    if (!$exit) return;
    const coords = $exit.dataset.coords.split(',').map(parseFloat);
    const angle = $exit.dataset.angle;
    map.flyTo({
      center: coords,
      zoom: 20,
      bearing: angle,
    });
  },
  mount: (exits, feature) => {
    const $exits = $station.querySelector('.exits');
    if (!$exits) return;
    if (!exits || !exits.length) {
      $exits.innerHTML = '';
      $exits.hidden = true;
      return;
    }
    $exits.hidden = false;
    const sortedExits = exits.sort((a, b) => {
      if (isNaN(a.properties.name)) {
        if (a.properties.name < b.properties.name) return -1;
        if (a.properties.name > b.properties.name) return 1;
        return 0;
      }
      return a.properties.name - b.properties.name;
    });
    const { coordinates: stationCoords } = feature.geometry;
    const hasDups = sortedExits.some(
      (exit, i) => exit.properties.name == sortedExits[i + 1]?.properties.name,
    );

    // check missing exits by comparing total exits to last exit number, only for numbered exits
    const hasMissingExits =
      !isNaN(sortedExits[0].properties.name) &&
      sortedExits.length < sortedExits[sortedExits.length - 1].properties.name;

    const html = sortedExits
      .map(({ properties: { name }, geometry: { coordinates } }) => {
        // angle between stationCoords and coordinates, relative to north, in degrees
        const angle = Math.atan2(
          stationCoords[0] - coordinates[0],
          stationCoords[1] - coordinates[1],
        );
        const angleDeg = (angle * 180) / Math.PI;
        return `
          <button type="button" data-coords="${coordinates.join(
          ',',
        )}" data-angle="${angleDeg}" class="exit-btn">${name}</button>
        `;
      })
      .join('');
    $exits.innerHTML = `<h3>${exits.length} Exit${exits.length === 1 ? '' : 's'}</h3>
      <div class="exits-container">
      ${html}
      </div>
      ${hasDups
        ? '<p class="note"><small>Note: The data unfortunately contains duplicated exits. Please check your surroundings before proceeding.</small></p>'
        : ''
      }
      ${hasMissingExits
        ? '<p class="note"><small>Note: The data unfortunately contains missing exits. They could also be under construction or not opened yet.</small></p>'
        : ''
      }
      `;
    $station.addEventListener('click', stationsExits.onExitClick);
  },
  unmount: () => {
    $station.removeEventListener('click', stationsExits.onExitClick);
  },
};

// format HH:MM for startTime and endTime
const formatTime = (datetime, showAMPM = false) => {
  const date = new Date(datetime);
  let hours = date.getHours();
  let minutes = date.getMinutes();
  const ampm = hours >= 12 ? 'pm' : 'am';
  hours = hours % 12;
  hours = hours ? hours : 12; // the hour '0' should be '12'
  minutes = minutes < 10 ? `0${minutes}` : minutes;
  const strTime = `${hours}:${minutes}${showAMPM ? ampm : ''}`;
  return strTime;
};

// Only Changi needs a namespace: its station names are single letters (A–F).
// Use station_codes there instead of the display name, since names can change.
// Every other network keeps the existing name-based URL.
const stationHash = (properties) => {
  if (properties.network === 'changi-skytrain') {
    return `stations/changi-skytrain/${encodeURIComponent(properties.station_codes)}`;
  }
  return `stations/${encodeURIComponent(properties.name)}`;
};

(async () => {
  await mapLoaded;

  // MapLibre clears images, sources and layers whenever the style is replaced,
  // so the app's map assets and custom layers are cached once and re-applied
  // on every style load (initial load and each theme switch).
  let mapAssetsPromise;
  const loadMapAssets = () => {
    if (mapAssetsPromise) return mapAssetsPromise;
    mapAssetsPromise = (async () => {
      const assets = {};
      await Promise.all([
        (async () => {
          try {
            const { data: img } = await map.loadImage(require('./exit.png'));
            assets.exit = img;
          } catch (e) {
            console.warn('Could not load exit image', e);
          }
        })(),
        (async () => {
          try {
            const { data: img } = await map.loadImage(require('./stations.png'));
            const canvas = document.createElement('canvas');
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            if (!ctx) return;
            canvas.width = img.width;
            canvas.height = img.height;
            ctx.drawImage(img, 0, 0);
            assets.stations = stationsSprite.map(([code, ...args]) => [
              code,
              ctx.getImageData(...args),
            ]);
          } catch (e) {
            console.warn('Could not load station sprite', e);
          }
        })(),
        (async () => {
          try {
            const { data: img } = await map.loadImage(require('./walk.png'));
            assets.walk = img;
          } catch (e) {
            console.warn('Could not load walk image', e);
          }
        })(),
      ]);
      return assets;
    })();
    return mapAssetsPromise;
  };

  const [assets, data, otherData] = await Promise.all([
    loadMapAssets(),
    geojsonFetch,
    otherGeojsonFetch,
  ]);

  const addMapImage = (id, image) => {
    if (map.hasImage(id)) return;
    map.addImage(id, image); // HTMLImageElement or ImageData both work
  };
  const addMapImages = () => {
    if (assets.exit) addMapImage('exit', assets.exit);
    if (assets.walk) addMapImage('walk', assets.walk);
    for (const [code, image] of assets.stations ?? []) {
      addMapImage(code, image);
    }
  };

  const searchableFeatures = [...data.features, ...otherData.features];
  const exitsFeatures = data.features.filter((f) => {
    return f.properties.stop_type === 'entrance';
  });
  // Group entrances by station_codes
  exitsFeatures.forEach((f) => {
    const {
      properties: { station_codes },
    } = f;
    if (!exitsData[station_codes]) exitsData[station_codes] = [];
    exitsData[station_codes].push(f);
  });

  const addMapSource = (id, source) => {
    if (!map.getSource(id)) map.addSource(id, source);
  };
  const addMapLayer = (layer, beforeId) => {
    if (!map.getLayer(layer.id)) map.addLayer(layer, beforeId);
  };

  const installMapLayers = (theme) => {
    const palette = mapLayerThemes[theme];
    addMapImages();

    const layers = map.getStyle().layers;
    const labelLayerId = layers.find((l) => l.type === 'symbol' && l.layout?.['text-field'])?.id;

    addMapSource('rail', {
      type: 'geojson',
      data,
      buffer: 0,
    });

    // LINES
    addMapLayer(
      {
        id: 'lines-case',
        source: 'rail',
        filter: ['==', ['geometry-type'], 'LineString'],
        type: 'line',
        minzoom: 11,
        layout: {
          'line-cap': 'round',
          'line-join': 'round',
        },
        paint: {
          'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1, 22, 30],
          'line-color': lineColorsExpression,
          'line-opacity': 0.25,
          'line-blur': ['interpolate', ['linear'], ['zoom'], 10, 0, 22, 14],
        },
      },
      'building-3d',
    );
    addMapLayer(
      {
        id: 'lines',
        source: 'rail',
        filter: ['==', ['geometry-type'], 'LineString'],
        type: 'line',
        layout: {
          'line-cap': 'round',
          'line-join': 'round',
        },
        paint: {
          'line-width': ['interpolate', ['linear'], ['zoom'], 0, 1, 22, 2],
          'line-color': lineColorsExpression,
        },
      },
      labelLayerId,
    );
    addMapLayer({
      id: 'lines-label',
      source: 'rail',
      filter: ['==', ['geometry-type'], 'LineString'],
      type: 'symbol',
      minzoom: 13,
      layout: {
        'symbol-placement': 'line',
        'text-field': ['get', 'name'],
        'text-font': ['Noto Sans Regular'],
        'text-letter-spacing': 0.1,
        'text-size': ['interpolate', ['linear'], ['zoom'], 13, 12, 22, 16],
        'text-pitch-alignment': 'viewport',
        'text-rotation-alignment': 'map',
        'text-max-angle': 30,
        'text-padding': 1,
      },
      paint: {
        'text-color': lineColorsExpression,
        'text-halo-blur': 1,
        'text-halo-color': palette.lineHalo,
        'text-halo-width': 2,
      },
    });

    // EXITS
    addMapLayer({
      id: 'exits',
      source: 'rail',
      filter: ['==', ['get', 'stop_type'], 'entrance'],
      type: 'symbol',
      minzoom: 14,
      layout: {
        'icon-image': 'exit',
        'icon-size': ['interpolate', ['linear'], ['zoom'], 14, 0.25, 17, 0.6],
        'icon-allow-overlap': true,
      },
    });
    addMapLayer({
      id: 'exits-label',
      source: 'rail',
      filter: ['==', ['get', 'stop_type'], 'entrance'],
      type: 'symbol',
      minzoom: 14,
      layout: {
        'text-field': ['get', 'name'],
        'text-font': ['Noto Sans Regular'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 14, 5, 17, 13],
        'text-ignore-placement': true,
        'text-allow-overlap': true,
      },
      paint: {
        'text-color': palette.exitText,
        'text-halo-color': palette.exitHalo,
        'text-halo-width': 3,
        'text-halo-blur': 1,
        'text-translate-anchor': 'viewport',
        'text-translate': [
          'interpolate',
          ['linear'],
          ['zoom'],
          14,
          ['literal', [0, 1]],
          16,
          ['literal', [0, 2]],
        ],
      },
    });

    // STATIONS
    addMapLayer({
      id: 'stations-point',
      source: 'rail',
      filter: ['==', ['get', 'stop_type'], 'station'],
      type: 'symbol',
      minzoom: 10,
      maxzoom: 14,
      layout: {
        'icon-image': ['get', 'station_colors'],
        'icon-size': ['interpolate', ['exponential', 2], ['zoom'], 10, 0.2, 14, 1],
        'icon-allow-overlap': true,
      },
    });
    addMapLayer({
      id: 'stations-point-label',
      source: 'rail',
      filter: ['all', ['==', ['get', 'stop_type'], 'station'], ['in', '-', ['get', 'station_codes']]],
      type: 'symbol',
      minzoom: 10,
      maxzoom: 13,
      layout: {
        'symbol-avoid-edges': true,
        'text-field': ['get', 'name'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 10, 10, 13, 12],
        'text-font': ['Noto Sans Bold'],
        'text-variable-anchor': ['left', 'right'],
        'text-radial-offset': [
          'interpolate',
          ['linear'],
          ['zoom'],
          10,
          ['*', 0.25, ['get', 'network_count']],
          13,
          ['*', 0.5, ['get', 'network_count']],
        ],
        'text-max-width': 20,
        'text-optional': true,
      },
      paint: {
        'text-color': palette.stationTextMuted,
        'text-halo-color': palette.stationHaloMuted,
        'text-halo-width': 1,
        'text-halo-blur': 1,
      },
    });
    addMapLayer({
      id: 'stations-label-non-en',
      source: 'rail',
      filter: ['==', ['get', 'stop_type'], 'station'],
      type: 'symbol',
      minzoom: 13,
      layout: {
        'text-field': [
          'format',
          ['get', 'name_zh-Hans'],
          {},
          '\n',
          {},
          ['get', 'name_ta'],
          {},
        ],
        'text-size': ['interpolate', ['linear'], ['zoom'], 13, 12, 16, 16],
        'text-font': ['Noto Sans Bold'],
        'text-anchor': 'top',
        'text-offset': [0, 0.8],
        'text-max-width': 20,
        'text-optional': true,
      },
      paint: {
        'text-color': palette.stationText,
        'text-halo-color': palette.stationHalo,
        'text-halo-width': 2,
        'text-halo-blur': 1,
      },
    });
    addMapLayer({
      id: 'stations-label',
      source: 'rail',
      filter: ['==', ['get', 'stop_type'], 'station'],
      type: 'symbol',
      minzoom: 13,
      layout: {
        'text-field': ['get', 'name'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 13, 12, 16, 16],
        'text-font': ['Noto Sans Bold'],
        'text-anchor': 'bottom',
        'text-offset': [0, -0.8],
        'text-max-width': 20,
        // 'text-allow-overlap': true,
        'icon-image': ['get', 'station_codes'],
        'icon-size': ['interpolate', ['linear'], ['zoom'], 13, 0.3, 15, 0.5],
        'icon-ignore-placement': true,
        'icon-allow-overlap': true,
      },
      paint: {
        'text-color': palette.stationText,
        'text-halo-color': palette.stationHalo,
        'text-halo-width': 2,
        'text-halo-blur': 1,
      },
    });

    // STATION BUILDINGS
    addMapLayer(
      {
        id: 'buildings-underground',
        source: 'rail',
        filter: ['all', ['==', ['get', 'type'], 'subway'], ['==', ['get', 'underground'], true]],
        type: 'fill',
        minzoom: 14,
        paint: {
          'fill-antialias': false,
          'fill-color': palette.buildingFill,
          'fill-outline-color': palette.buildingOutline,
        },
      },
      'building-3d',
    );
    addMapLayer(
      {
        id: 'buildings-aboveground',
        source: 'rail',
        filter: ['all', ['==', ['get', 'type'], 'subway'], ['==', ['get', 'underground'], false]],
        type: 'fill-extrusion',
        minzoom: 14,
        paint: {
          'fill-extrusion-color': palette.buildingExtrusion,
          'fill-extrusion-height': 20,
          'fill-extrusion-opacity': palette.buildingExtrusionOpacity,
        },
      },
      'building-3d',
    );

    // OTHER RAIL (Changi Skytrain, Sentosa Express)
    // A separate source keeps the MRT sprite icons and stop_type filters intact.
    addMapSource('rail-other', {
      type: 'geojson',
      data: otherData,
      buffer: 0,
    });

    addMapLayer(
      {
        id: 'other-lines-case',
        source: 'rail-other',
        filter: ['==', ['geometry-type'], 'LineString'],
        type: 'line',
        // Match the zoom where the MRT/LRT Chinese/Tamil station labels appear.
        minzoom: 13,
        layout: {
          'line-cap': 'round',
          'line-join': 'round',
        },
        paint: {
          'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1, 22, 30],
          'line-color': lineColorsExpression,
          'line-opacity': 0.25,
          'line-blur': ['interpolate', ['linear'], ['zoom'], 10, 0, 22, 14],
        },
      },
      'lines-case',
    );
    addMapLayer(
      {
        id: 'other-lines',
        source: 'rail-other',
        filter: ['==', ['geometry-type'], 'LineString'],
        type: 'line',
        minzoom: 13,
        layout: {
          'line-cap': 'round',
          'line-join': 'round',
        },
        paint: {
          'line-width': ['interpolate', ['linear'], ['zoom'], 0, 1, 22, 2],
          'line-color': lineColorsExpression,
        },
      },
      'lines-case',
    );
    addMapLayer(
      {
        id: 'other-lines-label',
        source: 'rail-other',
        filter: ['==', ['geometry-type'], 'LineString'],
        type: 'symbol',
        minzoom: 13,
        layout: {
          'symbol-placement': 'line',
          'text-field': ['get', 'name'],
          'text-font': ['Noto Sans Regular'],
          'text-letter-spacing': 0.1,
          'text-size': ['interpolate', ['linear'], ['zoom'], 13, 12, 22, 16],
          'text-pitch-alignment': 'viewport',
          'text-rotation-alignment': 'map',
          'text-max-angle': 30,
          'text-padding': 1,
        },
        paint: {
          'text-color': lineColorsExpression,
          'text-halo-blur': 1,
          'text-halo-color': palette.lineHalo,
          'text-halo-width': 2,
        },
      },
      'lines-label',
    );

    // The station codes (`A`, `A South`, `S1`…) have no entry in stations.png,
    // so these are plain circle markers instead of the MRT station sprite. They
    // sit below the MRT/LRT layers so those keep collision priority. A larger
    // transparent circle makes the small marker easy to click. Like the line
    // layers, they only appear once the MRT/LRT non-English labels do.
    addMapLayer(
      {
        id: 'other-stations-hit',
        source: 'rail-other',
        filter: ['==', ['get', 'stop_type'], 'station'],
        type: 'circle',
        minzoom: 13,
        paint: {
          'circle-radius': 12,
          'circle-color': '#000',
          'circle-opacity': 0,
        },
      },
      'exits',
    );
    addMapLayer(
      {
        id: 'other-stations-point',
        source: 'rail-other',
        filter: ['==', ['get', 'stop_type'], 'station'],
        type: 'circle',
        minzoom: 13,
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 1.25, 14, 2.75, 18, 5.5],
          'circle-color': stationColorsExpression,
          'circle-stroke-color': '#fff',
          'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 10, 0.75, 16, 1.5],
        },
      },
      'exits',
    );
    addMapLayer(
      {
        id: 'other-stations-label',
        source: 'rail-other',
        filter: ['==', ['get', 'stop_type'], 'station'],
        type: 'symbol',
        minzoom: 13,
        layout: {
          'text-field': ['get', 'name'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 13, 12, 16, 16],
          'text-font': ['Noto Sans Bold'],
          'text-anchor': 'bottom',
          'text-offset': [0, -0.45],
          'text-max-width': 20,
          'text-optional': true,
        },
        paint: {
          'text-color': palette.stationText,
          'text-halo-color': palette.stationHalo,
          'text-halo-width': 2,
          'text-halo-blur': 1,
        },
      },
      'exits',
    );
    addMapLayer(
      {
        id: 'other-stations-label-non-en',
        source: 'rail-other',
        filter: ['==', ['get', 'stop_type'], 'station'],
        type: 'symbol',
        minzoom: 13,
        layout: {
          'text-field': ['get', 'name_zh-Hans'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 13, 12, 16, 16],
          'text-font': ['Noto Sans Bold'],
          'text-anchor': 'top',
          'text-offset': [0, 0.45],
          'text-max-width': 20,
          'text-optional': true,
        },
        paint: {
          'text-color': palette.stationText,
          'text-halo-color': palette.stationHalo,
          'text-halo-width': 2,
          'text-halo-blur': 1,
        },
      },
      'exits',
    );

    // Monorail station footprints (`type: monorail`, not `subway`).
    addMapLayer(
      {
        id: 'other-buildings-underground',
        source: 'rail-other',
        filter: ['all', ['==', ['get', 'type'], 'monorail'], ['==', ['get', 'underground'], true]],
        type: 'fill',
        minzoom: 13,
        paint: {
          'fill-antialias': false,
          'fill-color': palette.buildingFill,
          'fill-outline-color': palette.buildingOutline,
        },
      },
      'buildings-underground',
    );
    addMapLayer(
      {
        id: 'other-buildings-aboveground',
        source: 'rail-other',
        filter: ['all', ['==', ['get', 'type'], 'monorail'], ['==', ['get', 'underground'], false]],
        type: 'fill-extrusion',
        minzoom: 13,
        paint: {
          'fill-extrusion-color': palette.buildingExtrusion,
          'fill-extrusion-height': 20,
          'fill-extrusion-opacity': palette.buildingExtrusionOpacity,
        },
      },
      'buildings-underground',
    );

    addMapSource('walks', {
      type: 'geojson',
      data: walksGeojsonUrl,
      buffer: 0,
    });
    addMapLayer(
      {
        id: 'walks-case',
        source: 'walks',
        filter: ['==', ['geometry-type'], 'LineString'],
        type: 'line',
        minzoom: 14,
        layout: {
          'line-cap': 'round',
          'line-join': 'round',
        },
        paint: {
          'line-width': ['interpolate', ['linear'], ['zoom'], 15, 3, 22, 15],
          'line-color': palette.walkCase,
        },
      },
      'building-3d',
    );
    addMapLayer(
      {
        id: 'walks',
        source: 'walks',
        filter: ['==', ['geometry-type'], 'LineString'],
        type: 'line',
        minzoom: 14,
        layout: {
          'line-cap': 'round',
          'line-join': 'round',
        },
        paint: {
          'line-width': ['interpolate', ['linear'], ['zoom'], 15, 1, 22, 5],
          'line-color': palette.walkLine,
          'line-dasharray': [0.5, 2],
        },
      },
      'building-3d',
    );
    addMapLayer(
      {
        id: 'walks-label',
        source: 'walks',
        filter: ['==', ['geometry-type'], 'Point'],
        type: 'symbol',
        minzoom: 15.5,
        layout: {
          'text-field': ['concat', ['get', 'duration_min'], ' mins'],
          'text-font': ['Noto Sans Regular'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 15, 12, 22, 16],
          'text-anchor': 'top',
          'text-offset': [0, 0.8],
          'icon-image': 'walk',
          'icon-size': 0.5,
        },
        paint: {
          'text-color': palette.walkLabel,
          'text-halo-color': palette.walkHalo,
          'text-halo-width': 2,
          'icon-halo-color': palette.walkHalo,
          'icon-halo-width': 2,
        },
      },
      'exits-label',
    );
  };

  installMapLayers(currentMapTheme);
  map.setSky(skyForTheme(currentMapTheme));

  let mapStyleToken = 0;
  const switchMapStyle = (theme) => {
    if (theme === currentMapTheme && map.getLayer('lines')) return;
    currentMapTheme = theme;
    const token = ++mapStyleToken;
    map.once('style.load', () => {
      if (token !== mapStyleToken) return;
      installMapLayers(theme);
      map.setSky(skyForTheme(theme));
    });
    map.setStyle(mapStyleFor(theme), { diff: false });
  };

  if (resolvedTheme !== currentMapTheme) {
    switchMapStyle(resolvedTheme);
  }
  onThemeChange((theme) => {
    switchMapStyle(theme);
  });

  // const handleSource = (e) => {
  //   if (e.sourceId !== 'rail' || e.sourceDataType === 'metadata') return;
  //   map.off('sourcedata', handleSource);

  //   const lineFeatures = map.querySourceFeatures('rail', {
  //     filter: ['==', ['geometry-type'], 'LineString'],
  //   });

  //   const linesBounds = {};
  //   lineFeatures.forEach((l) => {
  //     const {
  //       properties: { name },
  //       geometry: { type, coordinates },
  //     } = l;
  //     if (!linesBounds[name]) linesBounds[name] = new maplibregl.LngLatBounds();
  //     coordinates.flat(type === 'LineString' ? 0 : 1).forEach((c) => {
  //       linesBounds[name].extend(c);
  //     });
  //   });
  //   console.log(lineFeatures, linesBounds);
  // };
  // map.on('sourcedata', handleSource);

  map.on('click', 'stations-label', (e) => {
    // A train drawn on top of a station wins the tap.
    if (liveTrains.followAt(e)) return;
    location.hash = stationHash(e.features[0].properties);
    // stationView.mount(e.features[0]);
  });
  for (const layerId of [
    'other-stations-hit',
    'other-stations-point',
    'other-stations-label',
    'other-stations-label-non-en',
  ]) {
    map.on('click', layerId, (e) => {
      if (liveTrains.followAt(e)) return;
      location.hash = stationHash(e.features[0].properties);
    });
    map.on('mouseenter', layerId, () => {
      mapCanvas.style.cursor = 'pointer';
    });
    map.on('mouseleave', layerId, () => {
      mapCanvas.style.cursor = '';
    });
  }

  // Handle onhashchange
  const onHashChange = () => {
    // #stations/<name-or-code>, or #stations/changi-skytrain/<station_codes>.
    const hash = decodeURIComponent(location.hash.replace(/^#/, ''));
    const parts = hash.split('/');
    const isStation = parts[0] === 'stations';
    const hasNamespace = isStation && parts.length >= 3;
    const namespace = hasNamespace ? parts[1] : '';
    const value = isStation ? (hasNamespace ? parts.slice(2).join('/') : parts[1] || '') : '';
    const stationData =
      value &&
      searchableFeatures.find((f) => {
        if (f.properties.stop_type !== 'station') return false;
        const network = f.properties.network || '';
        if (namespace) {
          return (
            network === namespace &&
            f.properties.station_codes.toLowerCase() === value.toLowerCase()
          );
        }
        // Changi always uses its namespace; #stations/C must not open it.
        if (network === 'changi-skytrain') return false;
        const { name: fName, station_codes } = f.properties;
        if ((fName || '').toLowerCase() === value.toLowerCase()) return true;
        // #stations/NS1 still resolves an MRT/LRT station by code.
        return station_codes
          .split('-')
          .some((code) => code.toLowerCase() === value.toLowerCase());
      });
    if (stationData) {
      stationView.mount(stationData);
    } else if (currentStation) {
      // Only step back out when a station is actually open. Other hashes
      // (`#trains`, an empty hash from toggling the layer) must not move the
      // camera, otherwise each toggle zooms out.
      stationView.unmount();
    }
  };
  window.addEventListener('hashchange', onHashChange);
  requestAnimationFrame(onHashChange);

  document.querySelector('.sheet-close').onclick = (e) => {
    e.preventDefault();
    location.hash = '';
    // stationView.unmount();
  };

  map.on('movestart', (e) => {
    if (!e.originalEvent) return; // Not initiated by humans
    if (!currentStation) return;
    $station.classList.add('min');
  });

  $station.onclick = (e) => {
    if ($station.classList.contains('min')) {
      e.preventDefault();
      e.stopPropagation();
      $station.classList.remove('min');
    }
  };

  map.on('mouseenter', 'stations-label', () => {
    mapCanvas.style.cursor = 'pointer';
  });
  map.on('mouseleave', 'stations-label', () => {
    mapCanvas.style.cursor = '';
  });

  setTimeout(() => {
    stationsData = searchableFeatures.filter((f) => {
      return f.properties.stop_type === 'station';
    });
    fuse = new Fuse(stationsData, {
      distance: 5,
      includeMatches: true,
      includeScore: true,
      keys: [
        'properties.name',
        'properties.name_zh-Hans',
        'properties.name_ta',
        {
          name: 'properties.network',
          getFn: (obj) => {
            const network = obj.properties.network || '';
            // Only other networks: "changi" / "sentosa" should find them.
            if (network.startsWith('singapore-')) return [];
            // Index the words and the display name.
            return [
              ...network.split('-'),
              network
                .split('-')
                .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
                .join(' '),
            ];
          },
          weight: 0.05,
        },
        {
          name: 'station_codes',
          getFn: (obj) => {
            return obj.properties.station_codes.split('-');
          },
          weight: 0.5,
        },
      ],
    });

    map.on('mouseenter', 'walks-label', () => {
      mapCanvas.style.cursor = 'pointer';
    });
    map.on('mouseleave', 'walks-label', () => {
      mapCanvas.style.cursor = '';
    });
    map.on('click', 'walks-label', (e) => {
      if (liveTrains.followAt(e)) return;
      const f = e.features[0];
      const { duration_min, station_codes_1, station_codes_2, exit_name_1, exit_name_2 } =
        f.properties;
      const station1 = stationsData.find((d) => d.properties.station_codes === station_codes_1);
      const station2 = stationsData.find((d) => d.properties.station_codes === station_codes_2);
      alert(
        `${duration_min}-min walk between ${station1.properties.name} (Exit ${exit_name_1}) and ${station2.properties.name} (Exit ${exit_name_2})`,
      );
    });
  }, 300);

  let markers = [];
  map.on('zoomend', () => {
    const zoom = map.getZoom();
    const large = zoom >= 12;
    const larger = zoom >= 15;
    markers.forEach((m) => {
      m.getElement().classList.toggle('large', large);
      m.getElement().classList.toggle('larger', larger);
      m.getElement().style.cursor = zoom >= 13 ? 'pointer' : '';
    });
  });
  // TODO: Remove this start-time check for the new stations after 26 Dec 2026 SGT.
  // Opening day for the new stations is 26 Dec 2026 SGT, starting at 12pm.
  // Crowd density stays hidden until then, then shows permanently.
  const CROWD_START = new Date('2026-12-26T12:00:00+08:00').getTime();
  const crowdStartStations = new Set(['DT37', 'TE31', 'DT36', 'TE30']);

  // A one-hour grace period after the opening time: opening-day service can
  // start late or run unsettled, so showing crowd readings in that window
  // would be misleading.
  const CROWD_START_BUFFER = 60 * 60 * 1000;

  const renderCrowd = () => {
    markers.forEach((m) => {
      m.remove();
    });

    fetch('https://sg-rail-crowd.cheeaun.workers.dev/')
      .then((res) => res.json())
      .then((results) => {
        const now = Date.now();
        const zoom = map.getZoom();
        const large = zoom >= 12;
        const larger = zoom >= 15;
        // Interchange stations appear once per line code in the feed (e.g.
        // EW16, NE3 and TE17), but share one feature/location. Keep one marker
        // per station, using the highest crowd level reported for any of its
        // codes, so markers don't stack on top of each other.
        const byStation = new Map();
        results.data.forEach((r) => {
          const { station, crowdLevel } = r;
          if (crowdLevel !== 'h' && crowdLevel !== 'm') return;
          if (crowdStartStations.has(station) && now < CROWD_START + CROWD_START_BUFFER) return;
          const f = data.features.find(
            (f) => f.properties.station_codes && f.properties.station_codes.split('-').includes(station),
          );
          if (!f) return;

          const key = f.properties.station_codes;
          const current = byStation.get(key);
          if (!current || (current.crowdLevel === 'm' && crowdLevel === 'h')) {
            byStation.set(key, { ...r, crowdLevel, feature: f });
          }
        });

        const crowdedData = [...byStation.values()];
        crowdedData.forEach(({ crowdLevel, feature }) => {
          const el = document.createElement('div');
          const width = 50;
          const height = 50;
          el.className = [
            'crowd-marker',
            `crowd-marker-${crowdLevel}`,
            large && 'large',
            larger && 'larger',
          ].filter(Boolean).join(' ');
          el.style.width = `${width}px`;
          el.style.height = `${height}px`;

          const marker = new maplibregl.Marker({ element: el })
            .setLngLat(feature.geometry.coordinates)
            .addTo(map);
          markers.push(marker);
        });

        if (crowdedData.length) {
          const startTime = formatTime(crowdedData[0].startTime);
          const endTime = formatTime(crowdedData[0].endTime);
          console.log({ startTime, endTime });
          console.table(
            crowdedData.map((d) => ({
              station: d.station,
              crowdLevel: d.crowdLevel,
            })),
          );
        }

        if (results.data.length) {
          $crowdedTiming.innerHTML = `Crowded time interval: <b>${formatTime(
            results.data[0].startTime,
          )} - ${formatTime(results.data[0].endTime, true)}</b>`;
        } else {
          $crowdedTiming.innerHTML = 'Crowded time interval: N/A';
        }
      })
      .catch((e) => {
        console.warn('Could not load crowd data', e);
        $crowdedTiming.innerHTML = 'Crowded time interval: N/A';
      })
      .finally(() => {
        setTimeout(() => {
          requestAnimationFrame(renderCrowd);
        }, 1000 * 60); // 1 minute
      });
  };
  renderCrowd();
})();

class SearchControl {
  options = {
    onClick: () => { },
  };

  constructor(options) {
    Object.assign(this.options, options);
  }

  onAdd(map) {
    this._map = map;
    const container = document.createElement('div');
    container.className = 'maplibregl-ctrl maplibregl-ctrl-group maplibregl-ctrl-search';
    container.innerHTML = `
      <button class="maplibregl-ctrl-emoji" type="button">
        <span>🔍</span>
      </button>
    `;
    container.querySelector('button').onclick = this.options.onClick;
    this._container = container;
    return this._container;
  }
  onRemove() {
    this._container.parentNode.removeChild(this._container);
    this._map = undefined;
  }
}
function focusSearchField() {
  $search.hidden = false;
  $searchField.focus();
  setTimeout(() => {
    $searchField.focus();
  }, 1500);
}
const searchControl = new SearchControl({
  onClick: focusSearchField,
});
map.addControl(searchControl, 'bottom-right');

// The panel's X is the layer's only off switch now, and it lives inside
// live-trains.js, so the hash has to be cleared from out here.
const liveTrains = createLiveTrains(map, {
  // Also refresh the button's title: the layer went off, so the next tap
  // turns it on again rather than tilting the camera.
  onDisable: () => {
    syncTrainsHash(false);
    trainsControl.syncLabel();
  },
});

// The renderer swaps the flat icon for the car model above this pitch
// (gpu-trains.js switches at 5 deg), so the button's icon follows the same
// threshold. 60 is the angle the station sheet tilts to, so "3D" means the
// same thing wherever it is triggered.
const TILT_PITCH = 5;
const THREE_D_PITCH = 60;

// The map's own cars: src/icons/train-car-2d.svg copies flatIcon in
// gpu-trains.js at 38:16, and src/icons/train-car-3d.svg is that same car
// projected isometrically. Both are inlined rather than loaded as <img> or
// referenced with <use>, so their `currentColor` fills receive the button's
// train-livery animation. Inlining also matters on Safari: it does not pass
// `currentColor` into the shadow tree of an <use> pointing at another file, so
// the icons rendered solid black there.
class TrainsControl {
  constructor(options) {
    this.options = { onClick: async () => { }, isOn: () => false, ...options };
  }

  onAdd(map) {
    this._map = map;
    const container = document.createElement('div');
    container.className = 'maplibregl-ctrl maplibregl-ctrl-group maplibregl-ctrl-trains';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'maplibregl-ctrl-emoji';
    button.innerHTML = trainIcon2d + trainIcon3d;
    button.onclick = async () => {
      button.disabled = true;
      try {
        await this.options.onClick();
      } catch (error) {
        console.warn('Could not load the train timetable', error);
      } finally {
        button.disabled = false;
        this.syncLabel();
      }
    };
    this._button = button;
    this._container = container;
    // The icon and the title both follow the camera: level shows the flat car,
    // tilted shows the model — the same switch the renderer makes.
    this._syncTilt = () => {
      button.classList.toggle('is-3d', map.getPitch() > TILT_PITCH);
      this.syncLabel();
    };
    map.on('pitch', this._syncTilt);
    this._syncTilt();
    container.appendChild(button);
    return this._container;
  }

  // The title always says what the next tap does; there is no pressed state,
  // since the button only ever turns the layer on.
  syncLabel() {
    if (!this._button) return;
    let title = 'Show trains on the published timetable';
    if (this.options.isOn()) {
      title = this._button.classList.contains('is-3d')
        ? 'Flatten the map to see the trains in 2D'
        : 'Tilt the map to see the trains in 3D';
    }
    // `pitch` fires every frame of a drag, so only touch the DOM when the
    // label actually changes.
    if (title === this._label) return;
    this._label = title;
    this._button.title = title;
    this._button.setAttribute('aria-label', title);
  }

  onRemove() {
    this._map.off('pitch', this._syncTilt);
    this._container.parentNode.removeChild(this._container);
    this._map = undefined;
    this._button = undefined;
    this._syncTilt = undefined;
    this._label = undefined;
  }
}
const isTrainsHash = () => location.hash.replace(/^#/, '') === 'trains';

// Keep the URL in sync with the layer, without stepping on the station hash
// (`#stations/<code>`), which shares the same slot. Only write `#trains` when
// the hash is free, and remember that we own it so turning the layer off
// does not clear a hash another view has since taken over.
let ownsTrainsHash = false;

// `replaceState` keeps toggling out of the history stack and, unlike setting
// `location.hash`, does not fire `hashchange`, so the station view is not
// re-evaluated (and the camera is not moved) on every toggle.
const setTrainsHash = (on) => {
  history.replaceState(
    null,
    '',
    on ? '#trains' : location.pathname + location.search,
  );
  ownsTrainsHash = on;
};

const syncTrainsHash = (active) => {
  if (active) {
    if (isTrainsHash()) {
      ownsTrainsHash = true;
    } else if (!location.hash || location.hash === '#') {
      setTrainsHash(true);
    }
  } else if (ownsTrainsHash) {
    ownsTrainsHash = false;
    if (isTrainsHash()) setTrainsHash(false);
  }
};

const trainsControl = new TrainsControl({
  isOn: () => liveTrains.visible,
  // The first tap turns the layer on. Every tap after that flips the camera
  // between level and tilted, which is what moves the cars between their 2D
  // and 3D drawings — so the button never turns the layer off again.
  onClick: async () => {
    if (!liveTrains.visible) {
      syncTrainsHash(await liveTrains.enable());
      return;
    }
    map.easeTo({
      pitch: map.getPitch() > TILT_PITCH ? 0 : THREE_D_PITCH,
      duration: 500,
    });
  },
});
map.addControl(trainsControl, 'bottom-right');
// Keep the trains toggle directly below the search button.
searchControl._container.after(trainsControl._container);

// `/#trains` opens the layer straight away, so the URL can be shared or
// bookmarked into the trains view.
const enableTrainsFromHash = async () => {
  if (liveTrains.visible || !isTrainsHash()) return;
  try {
    await liveTrains.enable();
    ownsTrainsHash = true;
    trainsControl.syncLabel();
  } catch (error) {
    console.warn('Could not load the train timetable', error);
  }
};
window.addEventListener('hashchange', enableTrainsFromHash);
enableTrainsFromHash();

// Closing a station clears the hash while the trains layer may still be on.
// Put `#trains` back so the URL keeps describing what is on screen.
const restoreTrainsHash = () => {
  if (!liveTrains.visible || isTrainsHash()) return;
  if (location.hash && location.hash !== '#') return;
  setTrainsHash(true);
};
window.addEventListener('hashchange', restoreTrainsHash);
document.onkeydown = (e) => {
  if (/(input|textarea|select)/i.test(e.target.tagName)) return;
  if (document.body.classList.contains('following')) return;
  if (e.code.toLowerCase() === 'slash' || e.key === '/' || e.keyCode === 191 || e.which === 191) {
    e.preventDefault();
    focusSearchField();
  }
};

$searchField.oninput = () => {
  if (!fuse) return;
  const value = $searchField.value.trim();
  const results = fuse.search(value);
  // Prioritise MRT/LRT among relevant matches. Weak fuzzy matches stay last,
  // so "sentosa" / "skytrain" still surface their own stations first.
  const strong = results.filter((r) => r.score < 0.6);
  const weak = results.filter((r) => r.score >= 0.6);
  const isMRTOrLRT = (r) => (r.item.properties.network || '').startsWith('singapore-');
  const ordered = [
    ...strong.filter(isMRTOrLRT),
    ...strong.filter((r) => !isMRTOrLRT(r)),
    ...weak,
  ];
  $searchResults.innerHTML = ordered
    .slice(0, 10)
    .map((r) => {
      const {
        item: { properties },
        matches,
      } = r;
      const firstNameMatch = matches.find((m) => /name/i.test(m.key));
      const { station_codes } = properties;
      const name = properties[firstNameMatch ? firstNameMatch.key.replace(/.+\./, '') : 'name'];
      const html = `<li data-codes="${station_codes}" tabindex="-1">
      <a href="#${stationHash(properties)}">
        ${stationLabel(properties, true)}
        ${name}
      </a>
    </li>`;
      return html;
    })
    .join('');
};

$searchField.onkeydown = (e) => {
  // Enter
  if (e.code.toLowerCase() === 'enter' || e.keyCode === 13 || e.which === 13) {
    $searchField.blur();
    $searchResults.querySelector('a')?.click();
  }
};

$searchCancel.onclick = () => {
  $search.hidden = true;
  $searchField.value = '';
};

$searchResults.onclick = (e) => {
  // const { target } = e;
  // if (target.tagName.toLowerCase() !== 'li') return;
  // const { codes } = target.dataset;
  // const feature = stationsData.find(
  //   (d) => d.properties.station_codes === codes,
  // );
  // stationView.mount(feature);
  $search.hidden = true;
  $searchField.value = '';
  document.body.scrollTo(0, 0);
};

if ('serviceWorker' in navigator) {
  if (process.env.NODE_ENV === 'development') {
    // A worker left over from an earlier dev session would serve stale
    // bundles through its caches, so drop it while Parcel is serving.
    navigator.serviceWorker
      .getRegistrations()
      .then((regs) => regs.forEach((reg) => reg.unregister()));
  } else {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register(new URL('./sw.js', import.meta.url), {
        type: 'module',
      });
    });
  }
}

map.addControl(
  new maplibregl.NavigationControl({
    showZoom: false,
    visualizePitch: true,
  }),
  'bottom-right',
);
