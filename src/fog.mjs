// Fog strength for the current camera pitch and zoom. A tilted overview sees
// far more distant ground than a close follow view, so the fog starts at a
// lower pitch when zoomed out. Once the view is close enough that even the top
// of the screen is nearby, the fog disappears entirely.
// Shared by the CSS fog over the map and the train overlay's far-car cull, so
// the cull always sits behind the fog.
export const FOG_PITCH_START = 55;
export const FOG_PITCH_NEAR_START = 60;
export const FOG_PITCH_FULL = 65;
export const FOG_ZOOM_FAR = 10;
export const FOG_ZOOM_NEAR = 16.5;
// Beyond the follow view the fog fades out: the top of the screen no longer
// shows ground far enough away to need it.
export const FOG_ZOOM_FADE_START = 16.5;
export const FOG_ZOOM_FADE_END = 17.5;

export function fogAmount(pitch, zoom = FOG_ZOOM_FAR) {
  const fade =
    zoom <= FOG_ZOOM_FADE_START
      ? 1
      : zoom >= FOG_ZOOM_FADE_END
        ? 0
        : (FOG_ZOOM_FADE_END - zoom) / (FOG_ZOOM_FADE_END - FOG_ZOOM_FADE_START);
  if (fade <= 0) return 0;
  const nearness =
    zoom <= FOG_ZOOM_FAR
      ? 0
      : zoom >= FOG_ZOOM_NEAR
        ? 1
        : (zoom - FOG_ZOOM_FAR) / (FOG_ZOOM_NEAR - FOG_ZOOM_FAR);
  const start = FOG_PITCH_START + (FOG_PITCH_NEAR_START - FOG_PITCH_START) * nearness;
  if (!(pitch > start)) return 0;
  if (pitch >= FOG_PITCH_FULL) return fade;
  return ((pitch - start) / (FOG_PITCH_FULL - start)) * fade;
}
