import { MAX_RESUME_SCENE_LENGTH, type ResumeSceneUpload, type Settings } from '@moa/shared';

const PREFIX = 'moa.resumeScene:';
const LOGOUT = 'moa.resumeSceneLogout';
const CHANGE = 'moa:resume-scene-changed';

function purgeScenes(generation: string) {
  try {
    localStorage.setItem(LOGOUT, generation);
  } catch (error) {
    // A full origin store may have no room for its first logout marker.
    const frame = Object.keys(localStorage).find(name => name.startsWith(PREFIX));
    if (!frame) throw error;
    localStorage.removeItem(frame);
    localStorage.setItem(LOGOUT, generation);
  }
  for (const name of Object.keys(localStorage)) if (name.startsWith(PREFIX)) localStorage.removeItem(name);
}

// Both the native auth page and the app consume markers for ended and newly issued sessions.
function pendingLogout() {
  return document.cookie.match(/(?:^|;\s*)moa_scene_reset=([a-f0-9-]{36})(?:;|$)/)?.[1];
}
function documentLogoutGeneration() {
  try {
    const reset = pendingLogout();
    if (reset) {
      purgeScenes(reset);
      document.cookie = 'moa_scene_reset=; Path=/; SameSite=Lax; Max-Age=0' + (location.protocol === 'https:' ? '; Secure' : '');
    }
    return localStorage.getItem(LOGOUT);
  } catch { return undefined; }
}
const documentGeneration = documentLogoutGeneration();
// An unavailable store can prevent scene capture. Only a confirmed session change should stop progress writes.
export function sceneSessionState(): 'current' | 'ended' | 'unknown' {
  if (documentGeneration === undefined) return 'unknown';
  try { return !pendingLogout() && documentGeneration === localStorage.getItem(LOGOUT) ? 'current' : 'ended'; }
  catch { return 'unknown'; }
}

// Wait for this profile's settings. Older responses without the field use the original enabled behavior.
export function resumeSceneEnabled(settings?: Pick<Settings, 'showResumeScene'>) {
  return Boolean(settings && settings.showResumeScene !== false);
}

export interface VideoStill { position: number; image: string }

function localFrame(video: HTMLVideoElement) {
  return video.readyState >= 2 && !video.seeking && !video.ended && !video.mediaKeys && video.videoWidth > 0 && video.videoHeight > 0
    && !(video as HTMLVideoElement & { webkitCurrentPlaybackTargetIsWireless?: boolean }).webkitCurrentPlaybackTargetIsWireless;
}

export function drawStill(video: HTMLVideoElement, canvas: HTMLCanvasElement) {
  const scale = Math.min(320 / video.videoWidth, 180 / video.videoHeight, 1);
  const width = Math.max(1, Math.round(video.videoWidth * scale)), height = Math.max(1, Math.round(video.videoHeight * scale));
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) return false;
  context.drawImage(video, 0, 0, width, height);
  return true;
}
function encodeStill(canvas: HTMLCanvasElement) {
  for (const quality of [0.65, 0.4]) {
    const image = canvas.toDataURL('image/jpeg', quality);
    if (image.startsWith('data:image/jpeg;base64,') && image.length <= MAX_RESUME_SCENE_LENGTH) return image;
  }
}

export function captureVideoStill(video: HTMLVideoElement, position: number): VideoStill | undefined {
  if (!localFrame(video)) return;
  try {
    const canvas = document.createElement('canvas');
    const image = drawStill(video, canvas) && encodeStill(canvas);
    if (image) return { position, image };
  } catch { /* Device or video policy disallows frame capture. */ }
}

/** Retain the displayed frame covering the integer Home will actually seek to. Only encode on a save. */
export function sampleResumeSeconds(video: HTMLVideoElement) {
  const slots = Array.from({ length: 2 }, () => ({ canvas: document.createElement('canvas'), second: -1, image: '' }));
  let pending: { second: number; frame: number; dropped: number | undefined } | undefined;
  let lastTime: number | undefined;
  let callback: number | undefined;
  let blocked = false;

  function draw(second: number, confirmed: boolean) {
    if (blocked || second < 1 || !localFrame(video) || second >= video.duration * .9 || video.duration - second < 120) return false;
    const slot = slots[second % 2];
    if (slot.second === second) return false;
    slot.second = -1;
    slot.image = '';
    try {
      if (!drawStill(video, slot.canvas)) return false;
      if (confirmed) slot.second = second;
      return true;
    } catch { blocked = true; return false; }
  }

  // Non-integer frame rates can place the boundary between two presentation timestamps.
  // Sample the likely predecessor, then require consecutive presented frames to confirm its interval.
  function onFrame(_now: number, { mediaTime, presentedFrames }: VideoFrameCallbackMetadata) {
    if (localFrame(video)) {
      if (pending && presentedFrames === pending.frame + 1 && mediaTime > pending.second
        && video.getVideoPlaybackQuality?.().droppedVideoFrames === pending.dropped) {
        slots[pending.second % 2].second = pending.second;
      }
      pending = undefined;
      const second = Math.ceil(mediaTime);
      if (mediaTime === second) draw(second, true);
      else if (lastTime !== undefined && second - mediaTime <= (mediaTime - lastTime) * 1.25 && draw(second, false)) {
        pending = { second, frame: presentedFrames, dropped: video.getVideoPlaybackQuality?.().droppedVideoFrames };
      }
      lastTime = mediaTime;
    } else resetInterval();
    if (!blocked) callback = video.requestVideoFrameCallback(onFrame);
  }
  function resetInterval() { lastTime = undefined; pending = undefined; }
  function atSeek() {
    resetInterval();
    // A seek to an integer explicitly decodes that instant, including variable-rate video.
    if (Number.isInteger(video.currentTime)) draw(video.currentTime, true);
  }
  atSeek();
  video.addEventListener('loadeddata', atSeek);
  video.addEventListener('seeking', resetInterval);
  video.addEventListener('seeked', atSeek);
  if (typeof video.requestVideoFrameCallback === 'function') callback = video.requestVideoFrameCallback(onFrame);
  return {
    sceneFor(position: number): ResumeSceneUpload | undefined {
      if (!localFrame(video) || blocked) return;
      const second = Math.floor(position), slot = slots[second % 2];
      if (second === position && video.currentTime === position) draw(second, true);
      if (slot.second !== second) return;
      try {
        const image = slot.image || encodeStill(slot.canvas);
        if (image) {
          slot.image = image;
          return { second, image };
        }
      } catch { blocked = true; } // A protected/tainted surface cannot be read back.
    },
    stop() {
      if (callback !== undefined) video.cancelVideoFrameCallback(callback);
      video.removeEventListener('loadeddata', atSeek);
      video.removeEventListener('seeking', resetInterval);
      video.removeEventListener('seeked', atSeek);
    }
  };
}

export function clearResumeScenes(profile?: string, target?: { episodeId: string } | { mediaId: string }) {
  try {
    if (!profile) {
      const reset = pendingLogout();
      // A delayed login-required response from an old tab must not invalidate a newer session.
      if (!reset && documentGeneration !== localStorage.getItem(LOGOUT)) return;
      purgeScenes(reset ?? Date.now().toString(36) + Math.random().toString(36));
    } else for (const name of Object.keys(localStorage)) {
      if (!name.startsWith(PREFIX)) continue;
      const [, , viewer, episode] = JSON.parse(name.slice(PREFIX.length));
      if (viewer !== profile) continue;
      if (target && ('episodeId' in target ? episode !== target.episodeId : JSON.parse(localStorage.getItem(name) || '{}').mediaId !== target.mediaId)) continue;
      localStorage.removeItem(name);
    }
    window.dispatchEvent(new Event(CHANGE));
  } catch { /* Storage access is optional. */ }
}

export function subscribeResumeScenes(notify: () => void) {
  const changed = (event: StorageEvent) => {
    if (!event.key || event.key === LOGOUT || event.key === 'moa.profile') notify();
  };
  window.addEventListener(CHANGE, notify);
  window.addEventListener('storage', changed);
  return () => {
    window.removeEventListener(CHANGE, notify);
    window.removeEventListener('storage', changed);
  };
}
