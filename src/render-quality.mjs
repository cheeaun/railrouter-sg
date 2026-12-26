// Keep the train overlay lighter on mobile Safari and devices reporting low
// memory, few CPU cores, or data saver. Mobile Safari does not expose
// navigator.deviceMemory, so all iPhone and iPad Safari sessions use this
// conservative profile.
const nav = globalThis.navigator;
const isMobileSafari =
  /iPhone|iPad|iPod/.test(nav?.userAgent || '') ||
  (nav?.platform === 'MacIntel' && (nav?.maxTouchPoints || 0) > 1);
const isLowPower =
  isMobileSafari ||
  (typeof nav?.hardwareConcurrency === 'number' && nav.hardwareConcurrency <= 4) ||
  (typeof nav?.deviceMemory === 'number' && nav.deviceMemory <= 4) ||
  nav?.connection?.saveData === true;

export const RENDER_QUALITY = isLowPower
  ? { pixelRatioLimit: 1.5, mapPixelRatioLimit: 2, maxNowFps: 30 }
  : { pixelRatioLimit: 2, mapPixelRatioLimit: null, maxNowFps: 60 };
