import type { PlaybackSession } from '@moa/shared';
import type Hls from 'hls.js';
import { hasPreviewFragments, previewBufferedFragment, previewBufferedLevel, previewFragmentOptions } from './preview-fragments';
import { drawStill } from './resume-scene';
import type { SeekFrames } from './seek-frames';

export const NEAR_SECONDS = 8;
export const EXACT_SECONDS = .001;
const GRID = 4;
type Goal = { at: number; settled: boolean };
export type ReadyFrame = { position: number; exactAt?: number; surface: 'canvas' | 'video' };

// Moving targets in one short segment share a representative frame. Long segments and
// progressive files use a small grid so the representative stays inside the nearby window.
export function movingPosition(at: number, fragment?: { start: number; end: number }) {
  if (fragment && fragment.end - fragment.start <= NEAR_SECONDS) return (fragment.start + fragment.end) / 2;
  return Math.max(fragment?.start ?? 0, Math.floor(at / GRID) * GRID);
}

/** One auxiliary media pipeline for this interaction. Only the most recent goal is queued. */
export function gestureDecoder(video: HTMLVideoElement, canvas: HTMLCanvasElement, session: PlaybackSession, cache: SeekFrames,
  show: (ready?: ReadyFrame) => void, failed: (position: number) => void) {
  let hls: Hls | undefined;
  let attached = false;
  let disposed = false;
  let latest: Goal | undefined;
  let active: number | undefined;
  let landed = 0;
  let requested = 0;
  let lastAttempt: number | undefined;
  let lastExact = false;
  let ready: ReadyFrame | undefined;
  let kick = 0, timeout = 0, presentationWait = 0;
  let callback: number | undefined;
  let encodePaint = 0;
  let encoding = false;
  let readable = true;
  let frozen = false;
  let warming = false;
  let warmedFor: number | undefined;
  let pendingUrl: string | undefined;
  const view = video.ownerDocument.defaultView ?? window;
  const isHls = session.mime === 'application/vnd.apple.mpegurl' || /\.m3u8(?:\?|$)/i.test(session.url);

  function clearJob() {
    view.clearTimeout(timeout);
    view.clearTimeout(presentationWait);
    if (callback !== undefined) video.cancelVideoFrameCallback(callback);
    callback = undefined;
    active = undefined;
  }
  function detach() {
    clearJob();
    hls?.destroy();
    hls = undefined;
    if (attached) { video.removeAttribute('src'); video.load(); }
    attached = false;
  }
  function fail() {
    if (disposed || active === undefined) return;
    const attempted = active;
    detach();
    if (!warming && latest?.settled && latest.at === attempted) failed(attempted);
    schedule();
  }
  function present(position: number, exactAt?: number) {
    frozen = false;
    try {
      frozen = !video.mediaKeys && video.videoWidth > 0 && video.videoHeight > 0 && drawStill(video, canvas);
    } catch { /* Protected surfaces may only be displayed by the native video. */ }
    ready = { position, exactAt, surface: frozen && readable ? 'canvas' : 'video' };
    show(ready);
    if (!frozen || !readable) return;
    encoding = true;
    // Keep the paused surface visible and its pixels fixed while the browser encodes a cache copy.
    encodePaint = view.requestAnimationFrame(() => {
      const finish = () => { encoding = false; schedule(); };
      const nativeFallback = () => {
        readable = false;
        ready = { position, exactAt, surface: 'video' };
        show(ready);
      };
      try {
        canvas.toBlob(async blob => {
          if (disposed) return;
          if (blob?.type === 'image/jpeg' && blob.size && blob.size <= 32 * 1024) {
            const url = URL.createObjectURL(blob);
            pendingUrl = url;
            try {
              const image = new Image();
              image.src = url;
              await image.decode();
              if (disposed) return;
              pendingUrl = undefined;
              cache.add({ image: url, position }, exactAt !== undefined, exactAt);
            } catch { /* Keep displaying the prepared surface if this JPEG cannot be decoded. */ }
            finally {
              if (pendingUrl === url) { URL.revokeObjectURL(url); pendingUrl = undefined; }
            }
          } else if (!blob) nativeFallback();
          finish();
        }, 'image/jpeg', .65);
      } catch {
        nativeFallback();
        finish();
      }
    });
  }
  function complete(mediaTime?: number) {
    if (active === undefined || video.seeking || video.readyState < 2 || Math.abs(video.currentTime - landed) > EXACT_SECONDS) return;
    const target = active;
    const exact = latest?.settled && latest.at === target;
    clearJob();
    hls?.pauseBuffering();
    // Without presentation timestamps only publish a verified seek for the current target.
    if (latest && (exact || ((mediaTime !== undefined || latest.at === requested) && Math.abs((mediaTime ?? video.currentTime) - latest.at) <= NEAR_SECONDS))) {
      const position = mediaTime ?? video.currentTime;
      present(position, exact ? target : undefined);
    }
    schedule();
  }
  function loaded() {
    if (active === undefined || video.seeking || video.readyState < 2 || Math.abs(video.currentTime - landed) > EXACT_SECONDS) return;
    // Some paused/native decoders do not submit another frame when seeking within the same sample.
    if (callback === undefined) complete();
    else if (!presentationWait) presentationWait = view.setTimeout(() => complete(), 100);
  }
  function seek() {
    if (active === undefined || !Number.isFinite(video.duration)) return;
    if (active > video.duration + EXACT_SECONDS) { fail(); return; }
    landed = Math.min(active, Math.max(0, video.duration - EXACT_SECONDS));
    if (typeof video.requestVideoFrameCallback === 'function') {
      const presented: VideoFrameRequestCallback = (_, frame) => {
        callback = undefined;
        if (active === undefined || disposed) return;
        if (!video.seeking && Math.abs(video.currentTime - landed) <= EXACT_SECONDS && video.readyState >= 2) complete(frame.mediaTime);
        else callback = video.requestVideoFrameCallback(presented);
      };
      callback = video.requestVideoFrameCallback(presented);
    }
    video.currentTime = landed;
    loaded();
  }
  async function attach(position: number) {
    attached = true;
    if (isHls && (hasPreviewFragments(session.sessionId) || !video.canPlayType('application/vnd.apple.mpegurl'))) {
      const { default: HlsClass } = await import('hls.js');
      if (disposed || active !== position) return;
      if (HlsClass.isSupported()) {
        hls = new HlsClass({
          ...previewFragmentOptions(session.sessionId, HlsClass.DefaultConfig.loader),
          startLevel: previewBufferedLevel(session.sessionId, position) ?? 0, startPosition: position,
          audioTrackController: undefined, audioStreamController: undefined,
          subtitleTrackController: undefined, subtitleStreamController: undefined,
          maxBufferLength: 2, maxMaxBufferLength: 4, backBufferLength: 0, maxBufferSize: 2 * 1024 * 1024
        });
        hls.on(HlsClass.Events.ERROR, (_, data) => { if (data.fatal) fail(); });
        hls.loadSource(session.url);
        hls.attachMedia(video);
        return;
      }
      if (!video.canPlayType('application/vnd.apple.mpegurl')) { fail(); return; }
    }
    video.src = session.url;
  }
  function pump() {
    kick = 0;
    if (disposed || !latest || active !== undefined || encoding) return;
    const { at, settled } = latest;
    const cached = cache.nearest(at, settled ? 0 : NEAR_SECONDS, settled);
    warming = false;
    let position = at;
    if (cached) {
      // One adjacent grid point from bytes already in the auxiliary MSE buffer. Keep
      // HLS segment loading paused; a native MP4 seek could issue another Range request.
      if (!settled || !hls || !readable || warmedFor === at) return;
      warmedFor = at;
      position = (Math.floor(at / GRID) + 1) * GRID;
      if (cache.nearest(position, .25) || !Array.from({ length: video.buffered.length }, (_, i) =>
        video.buffered.start(i) <= position && position + .25 < video.buffered.end(i)).some(Boolean)) return;
      warming = true;
    } else {
      if (ready && (settled ? ready.exactAt === at : Math.abs(ready.position - at) <= NEAR_SECONDS)) return;
      if (!settled) {
        const fragment = isHls ? hls?.latestLevelDetails?.fragments.find(f => f.start <= at && at < f.end)
          ?? previewBufferedFragment(session.sessionId, at) : undefined;
        position = movingPosition(at, fragment);
      }
      if (position === lastAttempt && settled === lastExact) return;
      lastAttempt = position;
      lastExact = settled;
    }
    if (ready?.surface === 'video') {
      ready = frozen ? { ...ready, surface: 'canvas' } : undefined;
      show(ready);
    }
    active = position;
    requested = at;
    landed = position;
    presentationWait = 0;
    timeout = view.setTimeout(fail, warming ? 350 : 10_000);
    if (!attached) { void attach(position).catch(fail); return; }
    if (!warming) hls?.resumeBuffering();
    seek();
  }
  function schedule() {
    if (!disposed && !kick && !encoding && active === undefined) kick = view.setTimeout(pump, 32);
  }
  video.addEventListener('loadedmetadata', seek);
  video.addEventListener('loadeddata', loaded);
  video.addEventListener('seeked', loaded);
  video.addEventListener('error', fail);
  return {
    update(at: number, settled: boolean) { latest = { at, settled }; schedule(); },
    dispose() {
      disposed = true;
      view.clearTimeout(kick);
      view.cancelAnimationFrame(encodePaint);
      if (pendingUrl) { URL.revokeObjectURL(pendingUrl); pendingUrl = undefined; }
      video.removeEventListener('loadedmetadata', seek);
      video.removeEventListener('loadeddata', loaded);
      video.removeEventListener('seeked', loaded);
      video.removeEventListener('error', fail);
      detach();
    }
  };
}
