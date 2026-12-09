import type { PlaybackSession } from '@moa/shared';
import type Hls from 'hls.js';
import { hasPreviewFragments, previewBufferedFragment, previewBufferedLevel, previewFragmentOptions } from './preview-fragments';
import { previewPlaylistLoader } from './preview-playlists';
import { previewSurface, type ReadyFrame } from './seek-preview-surface';
import type { SeekFrames } from './seek-frames';

export const NEAR_SECONDS = 8;
export const EXACT_SECONDS = .001;
const GRID = 4;
type Goal = { at: number; settled: boolean };

// Moving targets in one short segment share a representative frame. Long segments and
// progressive files use a small grid so the representative stays inside the nearby window.
export function movingPosition(at: number, fragment?: { start: number; end: number }) {
  if (fragment && fragment.end - fragment.start <= NEAR_SECONDS) return (fragment.start + fragment.end) / 2;
  return Math.max(fragment?.start ?? 0, Math.floor(at / GRID) * GRID);
}

/** One auxiliary media pipeline for this interaction. Only the most recent goal is queued. */
export function gestureDecoder(video: HTMLVideoElement, canvas: HTMLCanvasElement, session: PlaybackSession, cache: SeekFrames,
  show: (ready?: ReadyFrame) => void, failed: (position: number) => void, hasSourceFrame?: (position: number) => boolean) {
  let hls: Hls | undefined;
  let attached = false;
  let releaseVideoTrack: (() => void) | undefined;
  let disposed = false;
  let latest: Goal | undefined;
  let active: number | undefined;
  let landed = 0;
  let requested = 0;
  let seekComplete = false;
  let presentedTime: number | undefined;
  let generation = 0;
  let lastAttempt: number | undefined;
  let lastExact = false;
  const surface = previewSurface(video, canvas, cache, show, schedule);
  let kick = 0, timeout = 0, presentationWait = 0;
  let callback: number | undefined;
  let usedPlaylist = false, retryFresh = false;
  let warming = false;
  let warmedFor: number | undefined;
  const view = video.ownerDocument.defaultView ?? window;
  const isHls = session.mime === 'application/vnd.apple.mpegurl' || /\.m3u8(?:\?|$)/i.test(session.url);
  const isMp4 = !isHls && (/^video\/mp4\b/i.test(session.mime ?? '') || /\.mp4(?:[?#]|$)/i.test(session.url));

  function clearJob() {
    generation++;
    seekComplete = false;
    presentedTime = undefined;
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
    if (usedPlaylist && !retryFresh) {
      retryFresh = true;
      lastAttempt = undefined;
    } else if (!warming && latest?.settled && latest.at === attempted) failed(attempted);
    schedule();
  }
  function complete(mediaTime?: number) {
    if (active === undefined || !seekComplete || video.seeking || video.readyState < 2 || Math.abs(video.currentTime - landed) > EXACT_SECONDS) return;
    const target = active;
    const exact = latest?.settled && latest.at === target;
    clearJob();
    hls?.pauseBuffering();
    // Without presentation timestamps only publish a verified seek for the current target.
    const position = mediaTime ?? video.currentTime;
    const nearby = latest && (mediaTime !== undefined || latest.at === requested) && Math.abs(position - latest.at) <= NEAR_SECONDS;
    if (exact || nearby) surface.present(position, exact ? target : undefined);
    schedule();
  }
  function loaded() {
    if (active === undefined || !seekComplete || video.seeking || video.readyState < 2 || Math.abs(video.currentTime - landed) > EXACT_SECONDS) return;
    // A settled MP4 target is verified by seeked and currentTime. A stale target
    // still needs a presentation timestamp to qualify as a nearby frame.
    if (presentedTime !== undefined || callback === undefined || (isMp4 && latest?.settled && latest.at === active)) complete(presentedTime);
    else if (!presentationWait) presentationWait = view.setTimeout(() => complete(), 100);
  }
  function seeked() {
    seekComplete = true;
    loaded();
  }
  function seek() {
    if (active === undefined || !Number.isFinite(video.duration)) return;
    // Metadata can arrive after the pointer moved. Keep the attached file, but
    // avoid opening a Range for the abandoned target.
    if (isMp4 && (!latest?.settled || latest.at !== active)) {
      clearJob();
      lastAttempt = undefined;
      schedule();
      return;
    }
    if (active > video.duration + EXACT_SECONDS) { fail(); return; }
    const version = ++generation;
    seekComplete = false;
    presentedTime = undefined;
    if (callback !== undefined) video.cancelVideoFrameCallback(callback);
    landed = Math.min(active, Math.max(0, video.duration - EXACT_SECONDS));
    if (typeof video.requestVideoFrameCallback === 'function') {
      const presented: VideoFrameRequestCallback = (_, frame) => {
        if (version !== generation || disposed || active === undefined) return;
        callback = undefined;
        if (!video.seeking && Math.abs(video.currentTime - landed) <= EXACT_SECONDS && video.readyState >= 2) {
          presentedTime = frame.mediaTime;
          if (seekComplete) complete(frame.mediaTime);
        } else callback = video.requestVideoFrameCallback(presented);
      };
      callback = video.requestVideoFrameCallback(presented);
    }
    if (!video.seeking && video.readyState >= 2 && video.currentTime === landed) {
      seeked();
    } else video.currentTime = landed;
  }
  async function attach(position: number, version: number) {
    attached = true;
    if (isHls && (hasPreviewFragments(session.sessionId) || !video.canPlayType('application/vnd.apple.mpegurl'))) {
      const { default: HlsClass } = await import('hls.js');
      if (disposed || generation !== version || active !== position) return;
      if (HlsClass.isSupported()) {
        const pLoader = !retryFresh && previewPlaylistLoader(session.sessionId, HlsClass.DefaultConfig.loader, position, () => { usedPlaylist = true; });
        hls = new HlsClass({
          ...(pLoader && { pLoader }),
          ...(!retryFresh && previewFragmentOptions(session.sessionId, HlsClass.DefaultConfig.loader)),
          startLevel: previewBufferedLevel(session.sessionId, position) ?? 0, startPosition: position,
          audioTrackController: undefined, audioStreamController: undefined,
          subtitleTrackController: undefined, subtitleStreamController: undefined,
          maxBufferLength: 2, maxMaxBufferLength: 4, backBufferLength: 0, maxBufferSize: 2 * 1024 * 1024
        });
        hls.on(HlsClass.Events.ERROR, (_, data) => { if (data.fatal || (usedPlaylist && !retryFresh && (data.response?.code ?? 0) >= 400)) fail(); });
        hls.loadSource(session.url);
        hls.attachMedia(video);
        return;
      }
      if (!video.canPlayType('application/vnd.apple.mpegurl')) { fail(); return; }
    }
    video.src = session.url;
  }
  function alreadyBuffered(position: number) {
    const ranges = video.buffered;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= position && position + .25 < ranges.end(i)) return true;
    }
    return false;
  }
  function pump() {
    kick = 0;
    if (disposed || !latest || active !== undefined) return;
    const { at, settled } = latest;
    // Progressive MP4 seeks can each open a remote Range. While moving, use only
    // existing frames; after a dwell seek straight to the fractional target.
    if (!settled && (isMp4 || releaseVideoTrack || hasSourceFrame?.(at))) return;
    const cached = cache.nearest(at, settled ? 0 : NEAR_SECONDS, settled);
    warming = false;
    let position = at;
    if (cached) {
      // One adjacent grid point from bytes already in the auxiliary MSE buffer. Keep
      // HLS segment loading paused; a native MP4 seek could issue another Range request.
      if (!settled || !hls || !surface.readable || warmedFor === at) return;
      warmedFor = at;
      position = (Math.floor(at / GRID) + 1) * GRID;
      if (cache.nearest(position, .25) || !alreadyBuffered(position)) return;
      warming = true;
    } else {
      const ready = surface.frame;
      if (ready && (settled ? ready.exactAt === at : Math.abs(ready.position - at) <= NEAR_SECONDS)) return;
      if (!settled) {
        const fragment = isHls ? hls?.latestLevelDetails?.fragments.find(f => f.start <= at && at < f.end)
          ?? previewBufferedFragment(session.sessionId, at) : undefined;
        position = isHls && !fragment ? at : movingPosition(at, fragment);
      }
      if (position === lastAttempt && settled === lastExact) return;
      lastAttempt = position;
      lastExact = settled;
    }
    releaseVideoTrack?.();
    surface.beforeSeek();
    active = position;
    requested = at;
    landed = position;
    presentationWait = 0;
    timeout = view.setTimeout(fail, warming ? 350 : 10_000);
    if (!attached) {
      const version = generation;
      void attach(position, version).catch(() => { if (generation === version) fail(); });
      return;
    }
    seek();
    if (hls && !warming && active !== undefined && !alreadyBuffered(position)) hls.resumeBuffering();
  }
  function schedule() {
    if (disposed || kick || active !== undefined || (isMp4 && !latest?.settled)) return;
    kick = view.setTimeout(pump, isMp4 ? 0 : 32);
  }
  video.addEventListener('loadedmetadata', seek);
  video.addEventListener('loadeddata', loaded);
  video.addEventListener('seeked', seeked);
  video.addEventListener('error', fail);
  return {
    isMp4,
    borrowVideo(release: () => void) {
      if (disposed || attached || latest?.settled || releaseVideoTrack) return;
      releaseVideoTrack = release;
      return () => {
        if (releaseVideoTrack !== release) return;
        releaseVideoTrack = undefined;
        schedule();
      };
    },
    update(at: number, settled: boolean) {
      if (latest?.at !== at && !attached) lastAttempt = undefined;
      latest = { at, settled };
      schedule();
    },
    dispose() {
      disposed = true;
      releaseVideoTrack?.();
      view.clearTimeout(kick);
      surface.dispose();
      video.removeEventListener('loadedmetadata', seek);
      video.removeEventListener('loadeddata', loaded);
      video.removeEventListener('seeked', seeked);
      video.removeEventListener('error', fail);
      detach();
    }
  };
}
