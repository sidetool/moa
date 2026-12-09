import { atTime } from './preview-playlists';
import type { LevelDetails } from 'hls.js';

export function sessionAsset(uri: string, base: string, sessionId: string) {
  try {
    const url = new URL(uri, base);
    const prefix = '/api/playback/' + encodeURIComponent(sessionId) + '/remote/';
    if (url.origin === location.origin && !url.username && !url.password && !url.hash && url.pathname.startsWith(prefix)
      && /^[\w-]+$/.test(url.pathname.slice(prefix.length))) return url.href;
  } catch { /* Unusable optional rendition. */ }
}

function attributes(line: string) {
  const attrs = new Map<string, string>();
  const pattern = /([A-Z0-9-]+)=("[^"]*"|[^,"]+)(?:,|$)/gy;
  let i = 0;
  while (i < line.length) {
    const match = pattern.exec(line);
    if (!match || attrs.has(match[1])) return new Map<string, string>();
    attrs.set(match[1], match[2].replace(/^"|"$/g, ''));
    i = pattern.lastIndex;
  }
  return attrs;
}

export function imagePlaylistUri(master: string, base: string, sessionId: string) {
  for (const line of master.split(/\r?\n/)) {
    if (!line.startsWith('#EXT-X-IMAGE-STREAM-INF:')) continue;
    const attrs = attributes(line.slice(line.indexOf(':') + 1));
    if (attrs.has('CODECS') && attrs.get('CODECS')?.toLowerCase() !== 'jpeg') continue;
    const uri = attrs.get('URI');
    const url = uri && sessionAsset(uri, base, sessionId);
    if (url) return url;
  }
}

export type TileSheet = {
  url: string; start: number; end: number; step: number; cols: number; rows: number; width: number; height: number;
};
export function parseImagePlaylist(text: string, base: string, sessionId: string) {
  const lines = text.trim().split(/\r?\n/);
  if (lines[0] !== '#EXTM3U' || !lines.includes('#EXT-X-IMAGES-ONLY') || !lines.includes('#EXT-X-ENDLIST')) return;
  const sheets: TileSheet[] = [];
  let start = 0, duration = 0, cc = 0, epoch: number | undefined;
  let tiles: Pick<TileSheet, 'step' | 'cols' | 'rows' | 'width' | 'height'> | undefined;
  for (const line of lines) {
    if (line.startsWith('#EXTINF:')) {
      if (duration) return;
      duration = Number(line.slice(8).split(',')[0]);
      if (!Number.isFinite(duration) || duration <= 0) return;
    } else if (line.startsWith('#EXT-X-TILES:')) {
      const attrs = attributes(line.slice(13));
      const layout = /^(\d+)x(\d+)$/.exec(attrs.get('LAYOUT') || '');
      const size = /^(\d+)x(\d+)$/.exec(attrs.get('RESOLUTION') || '');
      if (!layout || !size || tiles) return;
      const [, cols, rows] = layout.map(Number), [, width, height] = size.map(Number);
      const step = Number(attrs.get('DURATION') ?? (cols * rows === 1 ? duration : NaN));
      if (![cols, rows, width, height, step].every(n => Number.isFinite(n) && n > 0) || cols * rows * width * height > 4_194_304) return;
      tiles = { step, cols, rows, width, height };
    } else if (line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
      cc = Number(line.split(':')[1]);
      if (start || !Number.isSafeInteger(cc) || cc < 0) return;
    } else if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      const origin = Date.parse(line.slice(line.indexOf(':') + 1)) - start * 1000;
      if (!Number.isFinite(origin) || (epoch !== undefined && Math.abs(origin - epoch) > 250)) return;
      epoch = origin;
    } else if (line.startsWith('#EXT-X-') && !/^#EXT-X-(?:VERSION:|TARGETDURATION:|MEDIA-SEQUENCE:|PLAYLIST-TYPE:VOD$|ENDLIST$|INDEPENDENT-SEGMENTS$|IMAGES-ONLY$)/.test(line)) {
      return; // Encrypted, partial, gapped or discontinuous timelines need extra mapping.
    } else if (line && !line.startsWith('#')) {
      const url = sessionAsset(line, base, sessionId);
      if (!url || !duration || sheets.length >= 4096) return;
      const grid = tiles ?? { step: duration, cols: 1, rows: 1, width: 0, height: 0 };
      if (duration > grid.step * grid.cols * grid.rows + .001) return;
      sheets.push({ url, start, end: start + duration, ...grid });
      start += duration;
      duration = 0;
      tiles = undefined;
    }
  }
  if (duration || tiles || !sheets.length) return;
  return { sheets, cc, duration: start, epoch };
}

type Timeline = { start: number; end: number; cc: number; epoch?: number | null; requireEpoch?: boolean };
export function vodTimeline(main?: LevelDetails | null): Timeline | undefined {
  if (!main?.PTSKnown || main.live || main.startCC !== main.endCC) return;
  return { start: main.fragmentStart, end: main.fragmentEnd, cc: main.startCC, epoch: main.fragments[0]?.programDateTime };
}
export function alignedTile(index: NonNullable<ReturnType<typeof parseImagePlaylist>>, timeline: ReturnType<typeof vodTimeline>, at: number) {
  if (!timeline || index.cc !== timeline.cc || Math.abs(timeline.end - timeline.start - index.duration) > .25) return;
  const { epoch } = timeline;
  if (timeline.requireEpoch && index.epoch === undefined) return;
  if (index.epoch !== undefined && (epoch == null || Math.abs(index.epoch - epoch) > 250)) return;
  const offset = at - timeline.start;
  const sheet = atTime(index.sheets, offset);
  if (!sheet) return;
  const cell = Math.floor((offset - sheet.start) / sheet.step);
  if (cell >= sheet.cols * sheet.rows) return;
  const position = timeline.start + sheet.start + cell * sheet.step;
  return { sheet, cell, position };
}

// Reject oversized JPEGs before asking the browser to allocate decoded pixels.
export function sheetDimensions(bytes: Uint8Array) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return;
  for (let i = 2; i + 8 < bytes.length;) {
    if (bytes[i++] !== 0xff) return;
    while (bytes[i] === 0xff) i++;
    const marker = bytes[i++];
    const length = bytes[i] * 256 + bytes[i + 1];
    if (length < 2 || i + length > bytes.length || marker === 0xda || marker === 0xd9) return;
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      const height = bytes[i + 3] * 256 + bytes[i + 4];
      const width = bytes[i + 5] * 256 + bytes[i + 6];
      if (length >= 8 && width && height && width * height <= 4_194_304) return { width, height };
      return;
    }
    i += length;
  }
}

export async function fetchPreviewAsset(url: string, signal: AbortSignal, limit: number, image: boolean) {
  const response = await fetch(url, { signal, credentials: 'same-origin', mode: 'same-origin', redirect: 'error' });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit ||
      (image && response.headers.get('content-type')?.split(';')[0] !== 'image/jpeg')) {
    await response.body?.cancel();
    throw Error('invalid-preview-asset');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel(); throw Error('preview-asset-limit'); }
    chunks.push(value);
  }
  return new Blob(chunks, { type: image ? 'image/jpeg' : 'application/vnd.apple.mpegurl' });
}
