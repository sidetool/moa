import type Hls from 'hls.js';
import type { HlsConfig, LevelDetails, LoaderCallbacks, LoaderConfiguration, LoaderContext, PlaylistLoaderContext } from 'hls.js';

type Manifest = { source: string; request: string; url: string; text: string };
type Playback = { main: Hls; master: Manifest };
const sessions = new Map<string, () => Playback | undefined>();

type NativePlayback = { media: HTMLVideoElement; observedImage?: string | null };
const nativeSessions = new Map<string, NativePlayback>();
export function bindNativePreview(sessionId: string, media: HTMLVideoElement) {
  const playback = { media };
  nativeSessions.set(sessionId, playback);
  return () => { if (nativeSessions.get(sessionId) === playback) nativeSessions.delete(sessionId); };
}
export function previewNative(sessionId: string) { return nativeSessions.get(sessionId); }

export function atTime<T extends { start: number; end: number }>(entries: T[], seconds: number) {
  let lo = 0, hi = entries.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const entry = entries[mid];
    if (seconds < entry.start) hi = mid;
    else if (seconds >= entry.end) lo = mid + 1;
    else return entry;
  }
}

export function completeVod(details?: LevelDetails | null): details is LevelDetails {
  return !!details && !details.live && !details.playlistParsingError && !details.skippedSegments && !details.deltaUpdateFailed &&
    !details.canBlockReload && !details.canSkipUntil &&
    !details.partList?.length && !details.fragmentHint && details.type !== 'EVENT' && !!details.fragments.length;
}

// Keep only the original text. Mutable levels, fragments, loaders and their stats belong to each player.
export function recordPreviewMaster(sessionId: string, Base: HlsConfig['loader']) {
  let master: Manifest | undefined;
  let generation = 0;
  let main: Hls | undefined;
  const current = () => main && master && main.url === master.source && completeVod(main.latestLevelDetails)
    ? { main, master } : undefined;
  return {
    pLoader: class extends Base {
      declare context: PlaylistLoaderContext | null;
      load(context: PlaylistLoaderContext, config: LoaderConfiguration, callbacks: LoaderCallbacks<LoaderContext>) {
        if (context.type !== 'manifest') return super.load(context, config, callbacks);
        master = undefined;
        const version = ++generation, source = main?.url;
        super.load(context, config, { ...callbacks, onSuccess(response, stats, ctx, network) {
          if (source && source === main?.url && version === generation && typeof response.data === 'string' && response.data.length <= 512 * 1024) {
            master = { source, request: context.url, url: response.url || context.url, text: response.data };
          }
          callbacks.onSuccess(response, stats, ctx, network);
        } });
      }
    },
    bind(hls: Hls) { main = hls; sessions.set(sessionId, current); },
    release() {
      if (sessions.get(sessionId) === current) sessions.delete(sessionId);
      main = undefined;
      master = undefined;
    },
  };
}

export function previewPlayback(sessionId: string) { return sessions.get(sessionId)?.(); }

export function previewPlaylistLoader(sessionId: string, Base: HlsConfig['loader'], target: number, onHit: () => void) {
  const playback = previewPlayback(sessionId);
  if (!playback) return;
  const { main, master } = playback;
  if (master.text.includes('#EXT-X-CONTENT-STEERING:')) return;
  function lookup(ctx: PlaylistLoaderContext) {
    if (previewPlayback(sessionId)?.master !== master || ctx.deliveryDirectives) return;
    if (ctx.type === 'manifest' && ctx.url === master.request) return { url: master.url, data: master.text };
    if (ctx.type !== 'level') return;
    const level = main.levels.find(l => l.uri === ctx.url && l.pathwayId === (ctx.pathwayId || '.'));
    const details = level?.details;
    if (!completeVod(details)) return;
    const current = main.latestLevelDetails!;
    // Across discontinuities, compare sequence domains at the requested playback time.
    if (current !== details) {
      const cc = atTime(current.fragments, target)?.cc;
      if (cc === undefined || cc !== atTime(details.fragments, target)?.cc) return;
    }
    return { url: details.url, data: details.m3u8 };
  }
  return class extends Base {
    declare context: PlaylistLoaderContext | null;
    private cancelHit?: () => void;
    load(ctx: PlaylistLoaderContext, config: LoaderConfiguration, callbacks: LoaderCallbacks<LoaderContext>) {
      if (!lookup(ctx)) return super.load(ctx, config, callbacks);
      this.context = ctx;
      this.cancelHit = () => { this.stats.aborted = true; callbacks.onAbort?.(this.stats, ctx, null); };
      queueMicrotask(() => {
        if (!this.cancelHit) return;
        this.cancelHit = undefined;
        const hit = lookup(ctx);
        if (!hit) return super.load(ctx, config, callbacks);
        const stats = this.stats;
        stats.loading.start = stats.loading.first = stats.loading.end = performance.now();
        stats.total = stats.loaded = hit.data.length;
        onHit();
        callbacks.onSuccess({ ...hit, code: 200 }, stats, ctx, null);
      });
    }
    abort() {
      const cancel = this.cancelHit;
      this.cancelHit = undefined;
      if (cancel) cancel(); else super.abort();
    }
    destroy() { this.cancelHit = undefined; super.destroy(); }
  };
}
