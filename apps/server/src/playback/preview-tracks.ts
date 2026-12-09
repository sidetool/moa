import type { IncomingMessage } from 'node:http';
import { ApiFailure } from '../util.js';

export type PreviewAsset = 'image-list' | 'iframe-list' | 'image' | 'iframe-segment' | 'preview-resource';
export interface PreviewTrack {
  kind: 'image' | 'iframe';
  url: string;
  codecs?: string;
  bandwidth?: number;
  width?: number;
  height?: number;
}
export type HlsResource = 'variant' | 'auxiliary';
type Mapper = (url: string, role?: PreviewAsset, resource?: HlsResource) => string;

function positive(value?: string) {
  if (!value || !/^\d{1,15}$/.test(value)) return undefined;
  const n = Number(value);
  return n > 0 ? n : undefined;
}

/** A quoted CODECS field can contain commas. Only an actual URI attribute identifies a track. */
function previewDeclaration(line: string, base: string, map: Mapper, kind: PreviewTrack['kind'], tracks?: PreviewTrack[]) {
  const start = line.indexOf(':') + 1;
  const attrs = new Map<string,string>();
  const fields = /[ \t]*([A-Z0-9-]+)[ \t]*=[ \t]*("[^"\r\n]*"|[^,"\s]+)[ \t]*(,|$)/gy;
  fields.lastIndex = start;
  const uris: { name: string; start: number; end: number; target: string }[] = [];
  while (fields.lastIndex < line.length) {
    const field = fields.exec(line);
    if (!field || attrs.has(field[1]) || attrs.size >= 64) return '';
    const [, name, raw] = field;
    const quoted = raw.startsWith('"');
    const value = quoted ? raw.slice(1,-1) : raw;
    attrs.set(name, value);
    if (name === 'URI' || name.endsWith('-URI')) {
      if (!quoted || !value || value.length > 16_384) return '';
      const target = URL.parse(value, base);
      if (!target) return '';
      const pos = field.index + field[0].indexOf('"') + 1;
      uris.push({ name, start: pos, end: pos + value.length, target: target.href });
    }
  }
  if (!attrs.has('URI')) return '';
  const codecs = attrs.get('CODECS');
  // mjpg is also an I-frame codec in fMP4. The declaration selects the playlist format.
  const role = kind === 'image' ? 'image-list' : 'iframe-list';
  let url = '', rewritten = '', pos = 0;
  try {
    for (const uri of uris) {
      const primary = uri.name === 'URI';
      const local = map(uri.target, primary ? role : 'preview-resource');
      if (primary) url = local;
      rewritten += line.slice(pos, uri.start) + local;
      pos = uri.end;
    }
  } catch (err) {
    // An unusable optional rendition must not prevent playback of the regular variants.
    if (err instanceof ApiFailure && err.error === 'unsupported-stream-url') return '';
    throw err;
  }
  if (tracks && tracks.length < 32 && !tracks.some(track => track.kind === kind && track.url === url)) {
    const resolution = /^(\d{1,5})x(\d{1,5})$/.exec(attrs.get('RESOLUTION') ?? '');
    const bandwidth = positive(attrs.get('BANDWIDTH'));
    tracks.push({ kind, url,
      ...(codecs && /^[\w., -]{1,128}$/.test(codecs) && { codecs }),
      ...(bandwidth && { bandwidth }),
      ...(resolution && positive(resolution[1]) && positive(resolution[2]) && {width:Number(resolution[1]),height:Number(resolution[2])}) });
  }
  return rewritten + line.slice(pos);
}

/** Rewrite segments, variants, keys, maps, subtitles and optional preview renditions. */
export function rewritePlaylist(body: string, base: string, map: Mapper, role?: PreviewAsset, tracks?: PreviewTrack[]) {
  if (!body.trimStart().startsWith('#EXTM3U')) throw new ApiFailure(502, 'invalid-playlist');
  if (/#EXT-X-DEFINE|\{\$/.test(body)) throw new ApiFailure(502, 'unsupported-playlist-variables');
  const variants = /^#EXT-X-STREAM-INF:/m.test(body);
  const imageSegments = role === 'image-list' || /^#EXT-X-(?:IMAGES-ONLY\s*$|TILES:)/m.test(body);
  const frameSegments = (role === 'iframe-list' || /^#EXT-X-I-FRAMES-ONLY[ \t]*$/m.test(body)) && !/^#EXT-X-MAP:/m.test(body);
  return body.split(/\r?\n/).map(line => {
    if (!line.trim()) return line;
    if (!line.startsWith('#')) return map(new URL(line.trim(), base).href, imageSegments ? 'image' : frameSegments ? 'iframe-segment' : undefined, variants ? 'variant' : undefined);
    if (line.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) return previewDeclaration(line, base, map, 'iframe', tracks);
    if (line.startsWith('#EXT-X-IMAGE-STREAM-INF:')) return previewDeclaration(line, base, map, 'image', tracks);
    // Keys, initialization maps and alternate rendition URIs can arrive before a video segment.
    const part = line.startsWith('#EXT-X-PART:') || (line.startsWith('#EXT-X-PRELOAD-HINT:') && /[:,]TYPE=PART(?:,|$)/.test(line));
    return line.replace(/\bURI="([^"]+)"/g, (_all, uri) => `URI="${map(new URL(uri, base).href, undefined, part ? undefined : 'auxiliary')}"`);
  }).join('\n');
}

const imageLimit = 8 * 1024 * 1024;
const imageTypes = new Set(['image/jpeg','image/png','image/webp']);
const pngSignature = Buffer.from([137,80,78,71,13,10,26,10]);

function signature(bytes: Buffer) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.subarray(0,8).equals(pngSignature)) return 'image/png';
  if (bytes.toString('latin1',0,4) === 'RIFF' && bytes.toString('latin1',8,12) === 'WEBP') return 'image/webp';
}

function imageSuffix(url: string) {
  const ext = /\.(jpe?g|png|webp)$/i.exec(new URL(url).pathname)?.[1].toLowerCase();
  return ext && ('image/' + (ext === 'jpg' ? 'jpeg' : ext));
}

export function isPreviewImage(role: PreviewAsset | undefined, url: string, type: string) {
  return role === 'image' || (role === 'iframe-segment' && (/^image\//i.test(type) || !!imageSuffix(url)));
}

export async function readPreviewImage(response: IncomingMessage, url: string) {
  const declared = String(response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (declared && declared !== 'application/octet-stream' && !imageTypes.has(declared)) throw new ApiFailure(502,'unsupported-preview-image');
  const length = response.headers['content-length'];
  if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > imageLimit)) throw new ApiFailure(502,'preview-image-limit');

  const range = response.statusCode === 206 ? /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(String(response.headers['content-range'])) : null;
  const start = Number(range?.[1] ?? 0), end = Number(range?.[2] ?? 0);
  const total = range && range[3] !== '*' ? Number(range[3]) : undefined;
  if (response.statusCode === 206 && (!range || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start ||
      (total !== undefined && (!Number.isSafeInteger(total) || total <= end)))) throw new ApiFailure(502,'invalid-preview-range');
  if (range && end - start + 1 > imageLimit) throw new ApiFailure(502,'preview-image-limit');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > imageLimit) throw new ApiFailure(502,'preview-image-limit');
    chunks.push(chunk);
  }
  if (!size || (length !== undefined && Number(length) !== size) || (range && end - start + 1 !== size)) throw new ApiFailure(502,'invalid-preview-image');
  const bytes = Buffer.concat(chunks, size);
  let type = signature(bytes);
  // A byte slice may start inside an image, or end before its complete signature.
  if (!type && range && (start > 0 || (size < 12 && (total === undefined || end + 1 < total)))) {
    type = imageTypes.has(declared) ? declared : imageSuffix(url);
  }
  if (!type || (imageTypes.has(declared) && type !== declared)) throw new ApiFailure(502,'invalid-preview-image');
  return { bytes, type };
}
