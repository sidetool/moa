import { drawStill } from './resume-scene';
import type { SeekFrames } from './seek-frames';

export type ReadyFrame = { position: number; exactAt?: number; surface: 'canvas' | 'video' };
const MAX_JPEG_BYTES = 32 * 1024;

/** Freeze the displayed pixels before the decoder moves. JPEG work has one active
 * snapshot and at most one pending snapshot (the latest pixels on the canvas). */
export function previewSurface(video: HTMLVideoElement, canvas: HTMLCanvasElement, cache: SeekFrames,
  show: (frame?: ReadyFrame) => void, stored: () => void) {
  const view = video.ownerDocument.defaultView ?? window;
  let frame: ReadyFrame | undefined;
  let pending: ReadyFrame | undefined;
  let objectUrl: string | undefined;
  let paint = 0;
  let encoding = false;
  let disposed = false;
  let readable = true;
  let frozen = false;
  let parked = false;

  function nativeFallback() {
    readable = false;
    pending = undefined;
    if (parked && frame) {
      frame = { ...frame, surface: 'video' };
      show(frame);
    }
  }

  async function store(blob: Blob, sample: ReadyFrame) {
    const url = URL.createObjectURL(blob);
    objectUrl = url;
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      if (disposed) return;
      objectUrl = undefined;
      cache.add({ image: url, position: sample.position }, sample.exactAt !== undefined, sample.exactAt);
      stored();
    } finally {
      if (objectUrl === url) { URL.revokeObjectURL(url); objectUrl = undefined; }
    }
  }

  function queueEncode() {
    if (disposed || !pending || paint || encoding) return;
    paint = view.requestAnimationFrame(() => {
      paint = 0;
      const sample = pending;
      pending = undefined;
      if (!sample) return;
      encoding = true;
      // toBlob snapshots the pixels at invocation. A later seek can now reuse the canvas.
      try {
        canvas.toBlob(async blob => {
          if (disposed) return;
          try {
            if (!blob) nativeFallback();
            else if (blob.type === 'image/jpeg' && blob.size && blob.size <= MAX_JPEG_BYTES) await store(blob, sample);
          } catch { /* The frozen frame remains available if the cache copy fails. */ }
          finally { encoding = false; queueEncode(); }
        }, 'image/jpeg', .65);
      } catch {
        encoding = false;
        nativeFallback();
      }
    });
  }

  return {
    get frame() { return frame; },
    get readable() { return readable; },
    present(position: number, exactAt?: number) {
      pending = undefined;
      frozen = false;
      try {
        frozen = !video.mediaKeys && video.videoWidth > 0 && video.videoHeight > 0 && drawStill(video, canvas);
      } catch { /* Protected surfaces may only be displayed by the native video. */ }
      parked = true;
      frame = { position, exactAt, surface: frozen && readable ? 'canvas' : 'video' };
      show(frame);
      if (frozen && readable) { pending = frame; queueEncode(); }
    },
    beforeSeek() {
      parked = false;
      if (frame?.surface === 'video') {
        frame = frozen ? { ...frame, surface: 'canvas' } : undefined;
        show(frame);
      }
    },
    dispose() {
      disposed = true;
      pending = undefined;
      view.cancelAnimationFrame(paint);
      if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = undefined; }
    }
  };
}
