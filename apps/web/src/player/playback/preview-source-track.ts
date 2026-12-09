import type Hls from 'hls.js';
import { PROFILE_HEADER } from '@moa/shared';
import { currentProfileId } from '../../lib/api';
import { NEAR_SECONDS } from './seek-preview-decoder';
import type { Fragment, HlsConfig, LoaderCallbacks, LoaderConfiguration, LoaderContext } from 'hls.js';
import { alignedTile, fetchPreviewAsset, imagePlaylistUri, parseImagePlaylist, sessionAsset, sheetDimensions, vodTimeline } from './preview-image-playlist';
import { atTime, completeVod, previewNative, previewPlayback } from './preview-playlists';

type Playback = NonNullable<ReturnType<typeof previewPlayback>>;
type Crop = [number, number, number, number];
type BorrowVideo = (dispose: () => void) => (() => void) | undefined;
type Paint = (source: CanvasImageSource, crop: Crop, position: number) => void;

const tileCaches = new WeakMap<object, {
  index?: ReturnType<typeof parseImagePlaylist>; images: Map<string, HTMLImageElement>;
}>();

function tileTrack(owner: object, sessionId: string, uri: string, paint: Paint, current: () => boolean,
  timeline: () => ReturnType<typeof vodTimeline>) {
  const abort = new AbortController();
  const cache = tileCaches.get(owner) ?? { images: new Map<string, HTMLImageElement>() };
  tileCaches.set(owner, cache);
  let latest = 0, busy = false, failed = false;

  async function render() {
    if (busy || failed || !current()) return;
    busy = true;
    let target = latest;
    try {
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(3500)]);
      if (!cache.index) {
        const text = await (await fetchPreviewAsset(uri, signal, 256 * 1024, false)).text();
        cache.index = parseImagePlaylist(text, uri, sessionId);
        if (!cache.index) throw Error('invalid-image-playlist');
      }
      target = latest;
      const details = timeline();
      if (!current() || !details) return;
      const tile = alignedTile(cache.index, details, target);
      if (!tile || Math.abs(tile.position - target) > NEAR_SECONDS) return;
      const { sheet } = tile;
      let image = cache.images.get(sheet.url);
      if (!image) {
        const blob = await fetchPreviewAsset(sheet.url, signal, 1024 * 1024, true);
        const dimensions = sheetDimensions(new Uint8Array(await blob.arrayBuffer()));
        if (!dimensions || (sheet.width && dimensions.width !== sheet.width * sheet.cols) ||
            (sheet.height && dimensions.height !== sheet.height * sheet.rows)) throw Error('invalid-sheet-dimensions');
        const url = URL.createObjectURL(blob);
        try {
          image = new Image();
          image.src = url;
          await image.decode();
          signal.throwIfAborted();
          if (!current() || image.naturalWidth * image.naturalHeight > 4_194_304) return;
          if (cache.images.size >= 2) cache.images.delete(cache.images.keys().next().value!);
          cache.images.set(sheet.url, image);
        } finally { URL.revokeObjectURL(url); }
      }
      const width = sheet.width || image.naturalWidth, height = sheet.height || image.naturalHeight;
      if (image.naturalWidth !== width * sheet.cols || image.naturalHeight !== height * sheet.rows) return;
      const main = timeline();
      const now = main && alignedTile(cache.index, main, latest);
      if (current() && now?.sheet === sheet && Math.abs(now.position - latest) <= NEAR_SECONDS) {
        paint(image, [(now.cell % sheet.cols) * width, Math.floor(now.cell / sheet.cols) * height, width, height], now.position);
      }
    } catch { failed = true; }
    finally {
      busy = false;
      if (target !== latest && current()) void render();
    }
  }
  return { update(at: number) { latest = at; void render(); }, dispose() { abort.abort(); } };
}

// An optional rendition may only load the same rewritten playback assets as its parent.
function trackConfig(main: Hls, valid: (url: string) => boolean): Partial<HlsConfig> {
  const Base = main.config.loader;
  return {
    fLoader: undefined, pLoader: undefined, iframeCacheLimit: 1024 * 1024, backBufferLength: 4,
    loader: class extends Base {
      load(ctx: LoaderContext, config: LoaderConfiguration, cb: LoaderCallbacks<LoaderContext>) {
        if (valid(ctx.url)) return super.load(ctx, config, cb);
        cb.onError({ code: 403, text: 'invalid-preview-asset' }, ctx, null, this.stats);
      }
    },
  };
}

function iframeTrack(playback: Playback, sessionId: string, paint: Paint, current: () => boolean, borrowVideo?: BorrowVideo) {
  const { main, master } = playback;
  const valid = (url: string) => !!sessionAsset(url, master.url, sessionId);
  const variants = main.iframeVariants;
  if (!variants.length || !variants.every(v => valid(v.url))) return;
  const imageMode = variants.some(v => v.imageCodec === 'mjpg');
  const config = trackConfig(main, valid);
  const imagePlayer = imageMode ? main.createImageIFramePlayer(config) : null;
  const videoPlayer = !imagePlayer && variants.some(v => !v.imageCodec && (v.videoCodec || !v.unknownCodecs?.length)) ? main.createIFramePlayer(config) : null;
  const player = imagePlayer || videoPlayer;
  if (!player) return;
  const events = (main.constructor as typeof Hls).Events;
  const image = imagePlayer ? new Image() : undefined;
  const video = videoPlayer ? document.createElement('video') : undefined;
  let latest = 0, requested: number | undefined, lastFrag: Fragment | undefined, stopped = false;
  let callback: number | undefined, timer = 0;
  let mediaAttached = false;
  let returnVideo: (() => void) | undefined;
  const dispose = () => {
    if (stopped) return;
    stopped = true;
    window.clearTimeout(timer);
    if (callback !== undefined) video?.cancelVideoFrameCallback(callback);
    imagePlayer?.detachImage();
    try { player.destroy(); } finally { returnVideo?.(); }
  };
  function request(at: number) {
    latest = at;
    if (stopped || requested !== undefined || !current() || (lastFrag && lastFrag.start <= at && at < lastFrag.end)) return;
    requested = at;
    timer = window.setTimeout(dispose, 3500);
    if (!video || mediaAttached) player!.loadMediaAt(at);
  }
  function finish() {
    const previous = requested;
    requested = undefined;
    window.clearTimeout(timer);
    if (previous !== latest) request(latest);
  }
  function validFrame(frag: Fragment, pts: number) {
    const mainDetails = main.latestLevelDetails;
    const iframeDetails = player!.levels[frag.level]?.details;
    if (!current() || !completeVod(mainDetails) || !mainDetails.PTSKnown || !completeVod(iframeDetails) || !iframeDetails.iframesOnly ||
        !Number.isFinite(pts) || Math.abs(pts - latest) > NEAR_SECONDS || frag.gap || frag.encrypted) return false;
    const mainFrag = atTime(mainDetails.fragments, pts);
    const targetFrag = atTime(mainDetails.fragments, latest);
    if (Math.abs(iframeDetails.fragmentEnd - mainDetails.fragmentEnd) > .5 || Math.abs(iframeDetails.fragmentStart - mainDetails.fragmentStart) > .5) return false;
    if (!mainFrag || !targetFrag || mainFrag.cc !== frag.cc || targetFrag.cc !== frag.cc || mainFrag.gap || targetFrag.gap) return false;
    if (frag.programDateTime != null && mainFrag.programDateTime != null) {
      const expected = mainFrag.programDateTime + (pts - mainFrag.start) * 1000;
      if (Math.abs(frag.programDateTime - expected) > 250) return false;
    }
    return true;
  }
  videoPlayer?.once(events.MEDIA_ATTACHED, () => {
    mediaAttached = true;
    if (requested !== undefined) videoPlayer.loadMediaAt(requested);
  });
  player.on(events.ERROR, dispose);
  player.on(events.FRAG_BUFFERED, (_, { frag }) => {
    if (stopped || requested === undefined) return;
    const streams = frag.elementaryStreams;
    const pts = (streams.video || streams.audiovideo)?.startPTS ?? frag.startPTS;
    if (pts === undefined || !validFrame(frag, pts)) { finish(); return; }
    if (image && image.naturalWidth && image.naturalHeight) {
      lastFrag = frag;
      paint(image, [0, 0, image.naturalWidth, image.naturalHeight], pts);
      finish();
    } else if (video && typeof video.requestVideoFrameCallback === 'function') {
      if (callback !== undefined) video.cancelVideoFrameCallback(callback);
      callback = video.requestVideoFrameCallback((_, frame) => {
        callback = undefined;
        if (!stopped && validFrame(frag, frame.mediaTime) && Math.abs(frame.mediaTime - pts) < .25) {
          lastFrag = frag;
          paint(video, [0, 0, video.videoWidth, video.videoHeight], frame.mediaTime);
        }
        finish();
      });
    } else finish();
  });
  if (image) imagePlayer!.attachImage(image);
  if (video) {
    returnVideo = borrowVideo?.(dispose);
    if (!returnVideo) { dispose(); return; }
    video.muted = true;
    video.playsInline = true;
    try { videoPlayer!.attachMedia(video); } catch { dispose(); return; }
  }
  return { update: request, dispose };
}

function nativeImageTrack(playback: NonNullable<ReturnType<typeof previewNative>>, sessionId: string, paint: Paint, current: () => boolean) {
  const video = playback.media as HTMLVideoElement & { getStartDate?: () => Date };
  const epoch = video.getStartDate?.()?.getTime();
  // Native HLS exposes no parsed CC/PTS. Require a common wall-clock anchor and
  // a complete, contiguous seekable VOD before mapping an image timestamp.
  if (!Number.isFinite(epoch) || !Number.isFinite(video.duration) || playback.observedImage === null) return;
  const abort = new AbortController();
  let latest: number | undefined, track: ReturnType<typeof tileTrack> | undefined;
  async function discover() {
    if (playback.observedImage === undefined) {
      const profile = currentProfileId();
      const response = await fetch('/api/playback/' + encodeURIComponent(sessionId) + '/preview-tracks', {
        credentials: 'same-origin', redirect: 'error', headers: profile ? { [PROFILE_HEADER]: profile } : {},
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(2000)])
      });
      if (!response.ok) return;
      const metadata: { observed: boolean; tracks: {kind: string; url: string; codecs?: string}[] } = await response.json();
      if (!current() || !metadata.observed || profile !== currentProfileId()) return;
      const image = metadata.tracks.find(t => t.kind === 'image' && (!t.codecs || t.codecs === 'jpeg') && sessionAsset(t.url, location.href, sessionId));
      playback.observedImage = image ? sessionAsset(image.url, location.href, sessionId) : null;
    }
    if (playback.observedImage && current()) {
      track = tileTrack(playback, sessionId, playback.observedImage, paint, current, () => {
        if (video.seekable.length !== 1 || video.seekable.start(0) > .25 || Math.abs(video.seekable.end(0) - video.duration) > .25) return;
        return { start: 0, end: video.duration, cc: 0, epoch, requireEpoch: true };
      });
      if (latest !== undefined) track.update(latest);
    }
  }
  void discover().catch(() => {});
  return { update(at: number) { latest = at; track?.update(at); }, dispose() { abort.abort(); track?.dispose(); } };
}

/** Lazily discover tracks from the main player's already loaded master. The normal
 * decoder runs on its usual schedule whenever the optional track has no picture. */
export function sourceTrack(sessionId: string, canvas: HTMLCanvasElement, show: (position?: number) => void, borrowVideo?: BorrowVideo) {
  const playback = previewPlayback(sessionId);
  const native = previewNative(sessionId);
  if (!playback && !native) return;
  let disposed = false, latest = 0, shown: number | undefined;
  const current = () => !disposed && (playback ? previewPlayback(sessionId)?.master === playback.master : previewNative(sessionId) === native);
  function nearby(position: number, at: number) {
    if (!current() || Math.abs(position - at) > NEAR_SECONDS) return false;
    const details = playback?.main.latestLevelDetails;
    if (!details) return true;
    const frame = atTime(details.fragments, position);
    const goal = atTime(details.fragments, at);
    return !!frame && !!goal && !frame.gap && !goal.gap && frame.cc === goal.cc;
  }
  const paint: Paint = (source, crop, position) => {
    if (!nearby(position, latest) || !crop[2] || !crop[3]) return;
    const scale = Math.min(1, 320 / crop[2], 180 / crop[3]);
    canvas.width = Math.max(1, Math.round(crop[2] * scale));
    canvas.height = Math.max(1, Math.round(crop[3] * scale));
    const context = canvas.getContext('2d');
    if (!context) return;
    context.drawImage(source, ...crop, 0, 0, canvas.width, canvas.height);
    shown = position;
    show(position);
  };
  const uri = playback && imagePlaylistUri(playback.master.text, playback.master.url, sessionId);
  const track = playback
    ? uri ? tileTrack(playback.master, sessionId, uri, paint, current, () => vodTimeline(playback.main.latestLevelDetails))
      : iframeTrack(playback, sessionId, paint, current, borrowVideo)
    : nativeImageTrack(native!, sessionId, paint, current);
  if (!track) return;
  return {
    has(at: number) { return shown !== undefined && nearby(shown, at); },
    update(at: number) {
      latest = at;
      try { track.update(at); } catch { disposed = true; track.dispose(); }
    },
    dispose() { disposed = true; track.dispose(); }
  };
}
