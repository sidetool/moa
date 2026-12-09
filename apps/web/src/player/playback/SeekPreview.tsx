import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { PROFILE_HEADER, type PlaybackSession } from '@moa/shared';
import { Spinner } from '../../components/ui';
import { currentProfileId } from '../../lib/api';
import { cx } from '../../lib/format';
import { EXACT_SECONDS, NEAR_SECONDS, gestureDecoder } from './seek-preview-decoder';
import { previewNative, previewPlayback } from './preview-playlists';
import type { sourceTrack } from './preview-source-track';
import type { ReadyFrame } from './seek-preview-surface';
import type { SeekFrames } from './seek-frames';

const DWELL_MS = 180;
const MP4_DWELL_MS = 120; // MP4 starts its only seek after the pointer rests.
// Only a frame stored for the exact requested time is final; 1ms away can already be across a cut.
const FINAL_SECONDS = 0;
class PreviewBusy extends Error {}

async function jpeg(url: string, signal: AbortSignal, limit: number) {
  const profile = currentProfileId();
  const response = await fetch(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
    credentials: 'same-origin',
    headers: profile ? { [PROFILE_HEADER]: profile } : {}
  });
  if (response.status === 429) throw new PreviewBusy();
  if (!response.ok) throw new Error('preview-unavailable');
  const blob = await response.blob();
  if (blob.type !== 'image/jpeg' || !blob.size || blob.size > limit) throw new Error('invalid-preview');
  const image = new Image();
  const objectUrl = URL.createObjectURL(blob);
  try {
    image.src = objectUrl;
    await image.decode();
    signal.throwIfAborted();
    return objectUrl;
  } catch (error) {
    URL.revokeObjectURL(objectUrl);
    throw error;
  }
}

export function SeekPreview({ session, seconds, duration, cache, buffering }: { session: PlaybackSession; seconds: number; duration: number; cache: SeekFrames; buffering: boolean }) {
  const video = useRef<HTMLVideoElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const trackCanvas = useRef<HTMLCanvasElement>(null);
  const track = useRef<ReturnType<typeof sourceTrack>>(undefined);
  const updateTrack = useRef<(at: number) => void>(undefined);
  const [trackTime, setTrackTime] = useState<number>();
  const at = Math.max(0, Math.min(seconds, duration - EXACT_SECONDS));
  const [ready, setReady] = useState<ReadyFrame>();
  const decoder = useRef<ReturnType<typeof gestureDecoder> | null>(null);
  const [failedAt, setFailedAt] = useState<number>();
  const [settledAt, setSettledAt] = useState<number>();
  useSyncExternalStore(cache.subscribe, cache.version);
  const sheet = session.previewSheet;
  const tile = sheet ? Math.floor(at / sheet.interval) : 0;
  const cells = sheet ? sheet.columns * sheet.rows : 1;
  const index = Math.floor(tile / cells);
  const sheetImage = cache.sheet(index);
  const precise = cache.nearest(at, FINAL_SECONDS, true);
  const frame = precise ?? cache.nearest(at);
  const exact = Boolean(precise);
  const server = Boolean(sheet) || session.mode !== 'direct';
  const yieldDecoder = !server && buffering;

  useLayoutEffect(() => {
    setReady(undefined);
    setTrackTime(undefined);
    setFailedAt(undefined);
    if (server || yieldDecoder || !video.current || !canvas.current) return;
    let disposed = false, attempted = false, latest = 0;
    updateTrack.current = at => {
      latest = at;
      if (cache.nearest(at, 0, true)) return;
      if (track.current) { track.current.update(at); return; }
      if (attempted) return;
      const playback = previewPlayback(session.sessionId);
      const native = previewNative(session.sessionId);
      if (!native && !playback) return;
      attempted = true;
      if (!native && !playback?.main.iframeVariants.length && !playback?.master.text.includes('#EXT-X-IMAGE-STREAM-INF:')) return;
      void import('./preview-source-track').then(({ sourceTrack }) => {
        if (disposed || !trackCanvas.current || cache.nearest(latest, 0, true)) return;
        track.current = sourceTrack(session.sessionId, trackCanvas.current, setTrackTime, gesture.borrowVideo);
        track.current?.update(latest);
      }).catch(() => {});
    };
    const gesture = gestureDecoder(video.current, canvas.current, session, cache, setReady, setFailedAt,
      at => track.current?.has(at) ?? false);
    decoder.current = gesture;
    return () => {
      disposed = true;
      updateTrack.current = undefined;
      track.current?.dispose();
      track.current = undefined;
      gesture.dispose();
      decoder.current = null;
    };
  }, [server, yieldDecoder, session, cache]);

  useLayoutEffect(() => {
    updateTrack.current?.(at);
    setSettledAt(undefined);
    setFailedAt(undefined);
    decoder.current?.update(at, false);
    const timer = window.setTimeout(() => {
      setSettledAt(at);
      decoder.current?.update(at, true);
    }, decoder.current?.isMp4 ? MP4_DWELL_MS : DWELL_MS);
    return () => window.clearTimeout(timer);
  }, [at, yieldDecoder, cache, session]);

  useEffect(() => {
    if (!sheet || sheetImage || exact) return;
    const abort = new AbortController();
    // Moving within a sheet keeps the same request and yields its other seven cells for free.
    const timer = window.setTimeout(() => {
      void jpeg(`${sheet.url}?index=${index}`, abort.signal, 512 * 1024)
        .then(url => { if (abort.signal.aborted) URL.revokeObjectURL(url); else cache.addSheet(index, url); })
        .catch(() => {});
    }, 40);
    return () => { window.clearTimeout(timer); abort.abort(); };
  }, [cache, sheet, sheetImage, index, exact]);

  useEffect(() => {
    if (!server || settledAt !== at || cache.nearest(at, FINAL_SECONDS, true)) return;
    const abort = new AbortController();
    let retry: number | undefined;
    const fetchPrecise = (attempt: number) => {
      void jpeg(`/api/playback/${encodeURIComponent(session.sessionId)}/preview?at=${at}&exact=1`, abort.signal, 64 * 1024)
        .then(image => { if (abort.signal.aborted) URL.revokeObjectURL(image); else cache.add({ image, position: at }, true); })
        .catch(error => {
          if (abort.signal.aborted) return;
          if (error instanceof PreviewBusy && attempt < 3) retry = window.setTimeout(() => fetchPrecise(attempt + 1), 300 * (2 ** attempt));
          else setFailedAt(at);
        });
    };
    fetchPrecise(0);
    return () => { window.clearTimeout(retry); abort.abort(); };
  }, [at, settledAt, cache, session, server]);

  const sheetDistance = sheet && sheetImage ? at - tile * sheet.interval : Infinity;
  const showSheet = sheet && sheetImage && (!frame || sheetDistance < Math.abs(frame.position - at)) && !exact;
  const showTrack = !exact && ready?.exactAt !== at && trackTime !== undefined && track.current?.has(at) &&
    (!frame || Math.abs(trackTime - at) <= Math.abs(frame.position - at));
  const prepared = !exact && !showTrack && ready && (ready.exactAt === at ||
    (Math.abs(ready.position - at) <= NEAR_SECONDS && (!frame || Math.abs(ready.position - at) < Math.abs(frame.position - at)))) ? ready : undefined;
  // Moving shows the nearby picture as is. Once the pointer rests, it only stands in, dimmed with a
  // spinner, until the exact frame replaces it; a distant one is dropped rather than shown as this time.
  const waiting = settledAt === at && !exact && prepared?.exactAt !== at;
  const nearbyAt = exact ? at : showSheet ? tile * sheet.interval : frame?.position;
  const nearby = nearbyAt !== undefined && Math.abs(nearbyAt - at) <= (sheet ? sheet.interval : NEAR_SECONDS);
  const image = waiting && !nearby ? undefined : showSheet ? sheetImage : frame?.image;
  const style: CSSProperties | undefined = showSheet ? {
    position: 'absolute', width: `${sheet.columns * 100}%`, height: `${sheet.rows * 100}%`, maxWidth: 'none',
    left: `${-(tile % sheet.columns) * 100}%`, top: `${-Math.floor(tile % cells / sheet.columns) * 100}%`
  } : undefined;
  const preparedTime = showTrack ? trackTime : prepared?.exactAt === at ? at : prepared?.position;
  if (server && failedAt === at && !exact) return null;
  return <span className={cx("seek-preview", waiting && (image || prepared || showTrack) && "is-approximate")} data-frame-time={preparedTime ?? (image ? nearbyAt : undefined)} style={failedAt === at && !exact && !showTrack ? { display: 'none' } : undefined} aria-hidden="true">
    {image && !prepared && !showTrack && <img src={image} alt="" style={style} />}
    {!server && <>
      <video ref={video} muted playsInline preload="metadata" style={{ position: 'absolute', opacity: prepared?.surface === 'video' ? undefined : 0 }} />
      <canvas ref={canvas} style={{ position: 'absolute', visibility: prepared?.surface === 'canvas' ? 'visible' : 'hidden' }} />
      <canvas ref={trackCanvas} style={{ position: 'absolute', visibility: showTrack ? 'visible' : 'hidden' }} />
    </>}
    {((!image && !prepared && !showTrack) || waiting) && <Spinner size={18} />}
  </span>;
}
