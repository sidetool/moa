import { crossOriginHeaders } from '../sources/extensions/stream.js';
import { isPreviewImage, readPreviewImage, rewritePlaylist, type HlsResource, type PreviewAsset, type PreviewTrack } from './preview-tracks.js';
export { rewritePlaylist } from './preview-tracks.js';
import { StreamPool } from '../sources/extensions/stream-pool.js';
import { candidateUrlDeadline, PlaybackPreparations } from './preparations.js';
import type { ExtractedVideos } from '../sources/apk-bridge.js';
import { parseInlineHls } from './inline-hls.js';
import { preferredSourceIndex, sourceVideoHeight } from './quality.js';
import { APK_RELAY } from '../sources/apk-bridge.js';
import { playbackMediaType } from '../metadata/tmdb.js';
import { parseEdl, edlPlaylist, edlMaster } from './edl.js';
import { randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { publicStream, type SourceVideo } from '../sources/extensions/index.js';
import type { PlaybackSession, SubtitleTrack } from '@moa/shared';
import { decodeSubtitleBuffer } from '../subtitles/korean/index.js';
import { Store } from '../db.js';
import { Catalog } from '../catalog/service.js';
import { Sources } from '../sources/service.js';
import type { OnlineSubtitles } from '../subtitles/online.js';
import { ApiFailure } from '../util.js';

const token = () => randomBytes(24).toString('base64url');
interface Asset { hlsResource?: HlsResource; role?: PreviewAsset; crossedOrigin?: boolean; url: string; headers: Record<string,string>; subtitle?: 'ass' | 'vtt'; playlist?: string; subtitleText?: string; binary?: Buffer }
type RemoteEpisode = NonNullable<ReturnType<Sources['remoteEpisode']>>;
interface SwitchContext { account: string; device?: string; location?: string; previousSessionId?: string; refreshRejectedCandidate?: boolean }
interface CandidateList { videos: ExtractedVideos; key: string; until: number }
interface RemoteSession { firstMedia?: 'pending' | 'rejected'; owner?: SwitchContext; candidates?: CandidateList; previewTracks?: PreviewTrack[]; pool?: StreamPool; leaseLost?: boolean; renewAt?: number; renewing?: boolean; renewFailures?: number; apkLease?: string; proxy?: string; profile: string; touched: number; assets: Map<string,Asset>; reverse: Map<string,string>; abort: AbortController; response: PlaybackSession }
function streamLabel(video: SourceVideo, index: number) {
  return video.quality || `서버 ${index + 1}`;
}
function sourceChild(item: SourceVideo, url: string, fallbackOrigin?: string): Asset {
  const headers = item.headers || {};
  const source = URL.parse(item.url.startsWith('https:') ? item.url : item.originalUrl || fallbackOrigin || '');
  return source?.protocol === 'https:' && !source.username && !source.password && source.origin === new URL(url).origin
    ? { url, headers } : { url, headers: crossOriginHeaders(headers, 'playback'), crossedOrigin: true };
}
/** Parse cue boundaries even when an extension removes blank lines while decrypting SRT. */
function subtitleVtt(text: string) {
  const body=text.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n').trimStart();
  if(/^WEBVTT(?:\s|$)/.test(body))return body;
  const cues=[...body.matchAll(/^(?:\d+[ \t]*\n)?[ \t]*(\d{2}:\d{2}:\d{2}[,.]\d{3}[ \t]+-->[ \t]+\d{2}:\d{2}:\d{2}[,.]\d{3})[^\n]*\n/gm)];
  if(!cues.length)throw new ApiFailure(502,'unsupported-subtitle-format');
  return 'WEBVTT\n\n'+cues.map((cue,i)=>cue[1].replace(/,/g,'.')+'\n'+body.slice(cue.index!+cue[0].length,cues[i+1]?.index).trim()+'\n').join('\n');
}
export class RemotePlayback {
  sessions = new Map<string,RemoteSession>();
  readonly preparations: PlaybackPreparations;
  private settingsRevision = 0;
  private timer: NodeJS.Timeout;
  constructor(private db: Store, private catalog: Catalog, private sources: Sources, private transport = publicStream, private online?: OnlineSubtitles, private clock = Date.now) {
    this.preparations = new PlaybackPreparations(db,sources,clock);
    this.timer = setInterval(() => { void this.maintain(); }, 15_000); this.timer.unref();
  }
  async maintain() {
    const now = this.clock(), pending: Promise<void>[] = [];
    for (const [id,s] of this.sessions) {
      if (s.candidates && now >= s.candidates.until) s.candidates = undefined;
      if (now - s.touched > (s.apkLease ? 3 : 30) * 60_000) { this.remove(id); continue; }
      if (!s.apkLease || s.leaseLost || s.renewing || now < (s.renewAt ?? 0)) continue;
      s.renewing = true;
      pending.push(this.sources.apk.renew(s.apkLease).then(() => {
        if (this.sessions.get(id) !== s) return;
        s.renewFailures = 0; s.renewAt = this.clock() + 45_000;
      }).catch(error => {
        if (this.sessions.get(id) !== s) return;
        if (error instanceof Error && /^(apk_lease_expired|apk_asset_not_found)$/.test(error.message)) s.leaseLost = true;
        // A transport timeout is not proof that the stream died. Keep serving it and retry control traffic.
        else { s.renewFailures = (s.renewFailures ?? 0) + 1; s.renewAt = this.clock() + Math.min(30_000, 5_000 * 2 ** Math.min(s.renewFailures, 3)); }
      }).finally(() => { s.renewing = false; }));
    }
    await Promise.all(pending);
  }
  heartbeat(id:string, profile:string) {
    const s=this.get(id,profile);
    if(s.leaseLost)throw new ApiFailure(409,'playback-restart-required');
  }
  get(id: string, profile?: string) { const s = this.sessions.get(id); if (!s) throw new ApiFailure(404, 'session-expired'); if (profile && profile !== s.profile) throw new ApiFailure(403, 'session-forbidden'); s.touched = this.clock(); return s; }
  previewTracks(id: string, profile?: string) {
    const session = this.get(id, profile);
    if (session.leaseLost) throw new ApiFailure(410, 'playback-restart-required');
    return { observed: session.previewTracks !== undefined, tracks: session.previewTracks ?? [] };
  }
  remove(id: string) { const s = this.sessions.get(id); s?.abort.abort(); s?.pool?.close(); this.sessions.delete(id); return this.sources.apk?.release(s?.apkLease); }
  close() { this.preparations.close(); clearInterval(this.timer); for (const id of this.sessions.keys()) this.remove(id); }
  private asset(id: string, s: RemoteSession, asset: Asset) {
    const u = new URL(asset.url);
    if (u.protocol !== 'https:' || u.username || u.password) throw new ApiFailure(502, 'unsupported-stream-url');
    const identity = JSON.stringify(asset); let key = s.reverse.get(identity);
    if (!key) {
      if (s.assets.size > 50_000) throw new ApiFailure(502, 'stream-asset-limit');
      key = token(); s.assets.set(key, asset); s.reverse.set(identity, key);
    }
    return `/api/playback/${id}/remote/${key}`;
  }
  private inlineHls(id: string, s: RemoteSession, item: SourceVideo) {
    let parsed: ReturnType<typeof parseInlineHls>;
    try { parsed = parseInlineHls(item.url); } catch { throw new ApiFailure(502, 'unsupported-inline-hls'); }
    const keys = new Map<string,string>();
    for (const [url, binary] of parsed.keys) {
      const key = token(); s.assets.set(key, { url: '', headers: {}, binary });
      keys.set(url, `/api/playback/${id}/remote/${key}`);
    }
    // Inline playlists have no network base; every remote URI was required to be absolute HTTPS.
    const body = rewritePlaylist(parsed.body, 'https://inline.invalid/', (url, _role, hlsResource) => {
      const key = keys.get(url); if (key) return key;
      return this.asset(id,s,{ ...sourceChild(item, url), hlsResource });
    });
    const key = token(); s.assets.set(key, { url: '', headers: {}, playlist: body });
    return `/api/playback/${id}/remote/${key}`;
  }
  private edl(id: string, s: RemoteSession, item: SourceVideo, streams: ReturnType<typeof parseEdl>) {
    const playlist = (body: string) => {
      const key = token(); s.assets.set(key, { url: '', headers: {}, playlist: body });
      return `/api/playback/${id}/remote/${key}`;
    };
    if (streams[0].type === 'audio' || streams.slice(1).some(t => t.type !== 'audio')) throw new ApiFailure(502, 'unsupported-edl-streams');
    const media = (stream: ReturnType<typeof parseEdl>[number]) => playlist(edlPlaylist(stream, url => this.asset(id,s,{
      ...sourceChild(item, url, streams[0].segments[0].url), hlsResource: stream === streams[0] ? undefined : 'auxiliary'
    })));
    const audio = streams.slice(1).map((stream,i) => ({ url: media(stream), label: `Audio ${i+1}` }));
    for (const track of (item.audios || []).slice(0,16)) {
      if (!track.file.startsWith('edl://')) throw new ApiFailure(502, 'unsupported-edl-audio');
      const parsed = parseEdl(track.file);
      if (parsed.length !== 1 || parsed[0].type === 'video') throw new ApiFailure(502, 'unsupported-edl-audio');
      audio.push({ url: media(parsed[0]), label: track.label || 'Audio' });
    }
    return playlist(edlMaster(media(streams[0]), audio));
  }
  settingsChanged(account: string, profile: string, device?: string) {
    this.preparations.settingsChanged(account, profile, device);
    this.settingsRevision++;
    for (const session of this.sessions.values()) {
      if (session.profile === profile && session.owner?.account === account && (!device || session.owner.device === device)) {
        session.candidates = undefined;
      }
    }
  }
  private candidateKey(profile: string, mapping: RemoteEpisode | undefined, owner: SwitchContext) {
    const source = mapping && this.sources.videoCandidateKey(mapping);
    if (!source) return;
    const policy = this.db.get('SELECT kids,pin_hash FROM profiles WHERE id=? AND account_id=?', profile, owner.account);
    if (!policy) return;
    const device = owner.device && this.db.get('SELECT value FROM device_settings WHERE account_id=? AND profile_id=? AND device_id=?',
      owner.account, profile, owner.device)?.value;
    return JSON.stringify([source, policy, this.db.settings(profile), device]);
  }

  async create(profile: string, episodeId: string, startOverride?: number, requestedStream?: string,
    prepared?: () => ExtractedVideos | undefined, owner?: SwitchContext): Promise<PlaybackSession> {
    const mapping = this.sources.remoteEpisode(episodeId);
    if (!mapping) throw new ApiFailure(404, 'episode-not-found');
    const key = owner && this.candidateKey(profile, mapping, owner);
    const previousId = owner?.previousSessionId;
    const previous = previousId && this.sessions.get(previousId);
    let candidates: CandidateList | undefined;
    let replacing: string | undefined;
    let selectedLabel: string | undefined;
    if (previous && owner && requestedStream !== undefined && !previous.apkLease &&
        previous.profile === profile && previous.response.episodeId === episodeId &&
        previous.owner?.account === owner.account && previous.owner.device === owner.device &&
        previous.owner.location === owner.location) {
      const selected = previous.response.streams?.find(stream => stream.id === requestedStream);
      if (!selected) throw new ApiFailure(400, 'invalid-stream');
      selectedLabel = selected.label;
      if (owner.refreshRejectedCandidate && (previous.firstMedia !== 'rejected' || requestedStream !== previous.response.streamId))
        throw new ApiFailure(409, 'candidate-refresh-unavailable');
      previous.firstMedia = undefined;
      if (!owner.refreshRejectedCandidate && previous.candidates && previous.candidates.key === key && this.clock() < previous.candidates.until) {
        candidates = previous.candidates;
      }
      previous.candidates = undefined;
      replacing = previousId;
    }
    if (owner?.refreshRejectedCandidate && !replacing) throw new ApiFailure(409, 'candidate-refresh-unavailable');
    this.checkCapacity(profile, replacing);
    if (candidates) {
      try {
        return this.open(profile, episodeId, mapping, candidates.videos, startOverride, requestedStream, owner, candidates, replacing, true);
      } catch (error) {
        if (error instanceof ApiFailure && error.statusCode < 500) throw error;
        candidates = undefined;
      }
    }
    const revision = this.settingsRevision;
    const videos = (owner?.refreshRejectedCandidate ? undefined : prepared?.()) ?? await this.sources.videos(episodeId, owner ? { account: owner.account, profile } : undefined);
    if (owner && key && !videos.apkLease && videos.length > 1 && revision === this.settingsRevision &&
        key === this.candidateKey(profile, this.sources.remoteEpisode(episodeId), owner) && Buffer.byteLength(JSON.stringify(videos)) <= 4 * 1024 * 1024) {
      try {
        const until = Math.min(this.clock() + 5 * 60_000, candidateUrlDeadline(videos));
        if (this.clock() < until) candidates = { videos, key, until };
      } catch { /* Malformed optional candidates must not prevent opening the selected stream. */ }
    }
    // Indices belong to one extraction. A refreshed list can reorder or withdraw the selected server.
    if (selectedLabel !== undefined) {
      const labels = videos.map(streamLabel);
      if (labels[Number(requestedStream)] !== selectedLabel) {
        const matches = labels.flatMap((label, i) => label === selectedLabel ? [i] : []);
        requestedStream = matches.length === 1 ? String(matches[0]) : undefined;
      }
    }
    return this.open(profile, episodeId, mapping, videos, startOverride, requestedStream, owner, candidates, replacing);
  }

  private checkCapacity(profile: string, replacing?: string) {
    if ([...this.sessions.values()].filter(session => session.profile === profile).length < 6) return;
    if (replacing && this.sessions.get(replacing)?.profile === profile) this.remove(replacing);
    else throw new ApiFailure(429, 'too-many-playback-sessions');
  }

  private open(profile: string, episodeId: string, mapping: RemoteEpisode,
    videos: ExtractedVideos, startOverride?: number, requestedStream?: string, owner?: SwitchContext,
    candidates?: CandidateList, replacing?: string, reusedCandidate = false): PlaybackSession {
    try {
    this.checkCapacity(profile, replacing);
    if (!videos.length) throw new ApiFailure(502, 'no-streams');
    const heights = videos.map(video => sourceVideoHeight(video.quality));
    const index = requestedStream === undefined ? preferredSourceIndex(heights, this.db.settings(profile).preferredQuality) : Number(requestedStream);
    if (!Number.isInteger(index) || index < 0 || index >= videos.length) throw new ApiFailure(400, 'invalid-stream');
    const item: SourceVideo = videos[index];
    const detail = this.catalog.detail(mapping.media_id, profile), source = this.sources.row(mapping.source_id);
    const episodes = detail.seasons.flatMap(s => s.episodes);
    const indexOfEpisode = episodes.findIndex(e => e.id === episodeId);
    if (indexOfEpisode < 0) throw new ApiFailure(404, 'episode-not-found');
    const ep = episodes[indexOfEpisode], next = episodes[indexOfEpisode + 1];
    const live = Boolean(source.live), id = token();
    const state: RemoteSession = { firstMedia: reusedCandidate ? 'pending' : undefined, owner, candidates, apkLease: videos.apkLease, proxy: this.sources.proxy(mapping.source_id), profile, touched: this.clock(), renewAt: this.clock()+45_000, assets: new Map(), reverse: new Map(), abort: new AbortController(), response: {} as PlaybackSession };
    const headers = item.headers || {};
    const edlStreams = item.url.startsWith('edl://') ? parseEdl(item.url) : undefined;
    const mime = item.url.startsWith('edl://') ? 'application/vnd.apple.mpegurl' : /\.mp4(?:\?|$)/i.test(item.url) ? 'video/mp4' : /\.webm(?:\?|$)/i.test(item.url) ? 'video/webm' : 'application/vnd.apple.mpegurl';
    let inlineBytes=0;
    const subtitles: SubtitleTrack[] = (item.subtitles || []).slice(0,32).flatMap((track,i) => {
      if (typeof track?.file !== 'string' || !track.file) return [];
      if (!/^https:\/\//.test(track.file)) {
        const size=Buffer.byteLength(track.file);if(size>1024*1024 || inlineBytes+size>4*1024*1024)return [];
        let body=track.file.replace(/^\uFEFF/,'').trimStart();
        const format: 'ass'|'vtt' = /^\[Script Info\]/i.test(body) && /^\[Events\]/im.test(body) ? 'ass' : 'vtt';
        if(format==='vtt'&&!/^WEBVTT(?:\s|$)/.test(body)){
          if(!/^\d{2}:\d{2}:\d{2}[,.]\d{3}\s+-->/m.test(body))return [];
          try { body=subtitleVtt(body); } catch { return []; }
        }
        inlineBytes+=size;const key=token();state.assets.set(key,{url:'',headers:{},subtitle:format,subtitleText:body});
        return [{id:`extension-${i}`,label:track.label||`자막 ${i+1}`,lang:/한국|korean|\bko\b/i.test(track.label)?'ko':undefined,format,source:'extension',url:`/api/playback/${id}/remote/${key}`}];
      }
      const format = /\.(ass|ssa)(?:\?|$)/i.test(track.file) ? 'ass' : 'vtt';
      // HLS subtitle renditions are handled by hls.js, not a standalone <track>.
      if (/\.m3u8(?:\?|$)/i.test(track.file)) return [];
      return [{ id: `extension-${i}`, label: track.label || `자막 ${i+1}`, lang: /한국|korean|\bko\b/i.test(track.label) ? 'ko' : undefined, format, source: 'extension', url: this.asset(id,state,{ ...sourceChild(item, track.file, edlStreams?.[0].segments[0].url), subtitle: format }) }];
    });
    const saved = this.online?.saved(episodeId) || [];
    subtitles.unshift(...saved.map((row,i) => ({ ...this.online!.track(row, `/api/playback/${id}/subtitles/${row.id}.${row.format}`), default: i === 0 })));
    state.response = { ...(reusedCandidate && { reusedCandidate }), supportsResumeScenes: !live, ...(videos.apkLease ? { runtimeDependent: true } : {}), sessionId: id, episodeId, mediaId: detail.id, mediaTitle: detail.title, mediaType: playbackMediaType(this.db, detail.id, detail.type), episodeTitle: ep.title, ...(live || detail.type === 'movie' ? {} : { episodeLabel: `S${ep.season}:E${ep.number}` }), live, streams: videos.map((v,i) => ({ id: String(i), label: streamLabel(v, i), ...(heights[i] === undefined ? {} : { height: heights[i] }) })), streamId: String(index), mode: 'direct', mime, url: item.url.startsWith('data:') ? this.inlineHls(id,state,item) : edlStreams ? this.edl(id,state,item,edlStreams) : this.asset(id,state,{ url: item.url, headers }), duration: ep.duration || 0, startPosition: live ? 0 : startOverride ?? (ep.progress?.completed ? 0 : ep.progress?.position || 0), subtitles, audioTracks: [], next: !live && next ? { episodeId: next.id, title: detail.title, label: next.title, thumb: next.thumb } : null };
    this.sessions.set(id,state); return state.response;
    } catch(error) { this.sources.apk?.release(videos.apkLease); throw error; }
  }
  savedSubtitle(id: string, track: string, profile?: string) {
    const s = this.get(id,profile);
    const sub = s.response.subtitles.find(t => t.source === 'online' && `${t.id}.${t.format}` === track);
    if (!sub) throw new ApiFailure(404,'subtitle-not-found');
    return this.online!.content(s.response.episodeId,sub.id,undefined,s.profile);
  }
  async proxy(req: FastifyRequest, reply: FastifyReply, id: string, assetId: string) {
    const s = this.get(id,req.moaProfile);
    if(s.leaseLost)throw new ApiFailure(410,'playback-restart-required');
    const asset = s.assets.get(assetId);
    if (!asset) throw new ApiFailure(404,'asset-not-found');
    if(asset.subtitleText!==undefined)return reply.header('Cache-Control','private, no-store').header('X-Content-Type-Options','nosniff').type(asset.subtitle==='ass'?'text/x-ssa; charset=utf-8':'text/vtt; charset=utf-8').send(asset.subtitleText);
    if (asset.binary) return reply.header('Cache-Control','private, no-store').header('X-Content-Type-Options','nosniff').type('application/octet-stream').send(asset.binary);
    const rootAsset = s.response.url === `/api/playback/${id}/remote/${assetId}`;
    if (asset.playlist && rootAsset) s.previewTracks = [];
    if (asset.playlist) return reply.header('Cache-Control','private, no-store').type('application/vnd.apple.mpegurl').send(asset.playlist);
    if (req.headers.range && !/^bytes=\d*-\d*$/.test(req.headers.range)) return reply.code(416).send();
    const abort = new AbortController(), signal = AbortSignal.any([s.abort.signal,abort.signal]);
    const close = () => { if (!reply.raw.writableEnded) abort.abort(); };
    reply.raw.once('close',close);
    const playbackGet = req.method === 'GET' && !asset.subtitle && !asset.role;
    let upstream: Awaited<ReturnType<typeof publicStream>>;
    try {
      const headers = { ...asset.headers, ...(req.headers.range ? { Range: req.headers.range } : {}) };
      upstream = new URL(asset.url).origin === APK_RELAY
        ? await this.sources.apk.stream(asset.url, s.apkLease, req.headers.range, signal)
        : await this.transport(asset.url, headers, signal, s.proxy, s.pool ??= new StreamPool(), asset.role ? 'preview' : 'playback');
    } catch {
      if (!signal.aborted) s.candidates = undefined;
      reply.raw.off('close',close);
      throw new ApiFailure(502,'stream-unavailable');
    }
    const { response, url } = upstream, status = response.statusCode || 502;
    if (![200,206].includes(status)) {
      if (playbackGet && !signal.aborted && s.firstMedia === 'pending') {
        if (status === 403 || status === 410) s.firstMedia = 'rejected';
        else if (status !== 416) s.firstMedia = undefined;
      }
      if (status !== 416) s.candidates = undefined;
      response.destroy(); reply.raw.off('close',close);
      return reply.code(status === 416 ? 416 : 502).send({ error: 'stream-unavailable' });
    }
    const type = String(response.headers['content-type'] || '');
    const playlist = asset.hlsResource === 'variant' || asset.role === 'image-list' || asset.role === 'iframe-list' || /mpegurl/i.test(type) || /\.m3u8(?:\?|$)/i.test(url);
    reply.header('Cache-Control','private, no-store').header('X-Content-Type-Options','nosniff');
    if (isPreviewImage(asset.role, url, type)) {
      try {
        const image = await readPreviewImage(response, url);
        if (status === 206) reply.header('Content-Range', response.headers['content-range']!);
        if (response.headers['accept-ranges']) reply.header('Accept-Ranges', response.headers['accept-ranges']);
        return reply.code(status).type(image.type).send(image.bytes);
      } finally { response.destroy(); reply.raw.off('close',close); }
    }
    if (playlist || asset.subtitle) {
      try {
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of response) { size += chunk.length; if (size > (playlist ? 2 : 8) * 1024 * 1024) throw new Error('asset-limit'); chunks.push(Buffer.from(chunk)); }
        const buffer = Buffer.concat(chunks);
        let body = asset.subtitle ? decodeSubtitleBuffer(buffer, type.match(/charset=["']?([^\s;"']+)/i)?.[1]) : buffer.toString('utf8');
        if (playlist) {
          const tracks: PreviewTrack[] | undefined = rootAsset ? [] : undefined;
          const origin = new URL(url).origin;
          const crossedBefore = asset.crossedOrigin || upstream.credentialsStripped || new URL(asset.url).origin !== origin;
          const playbackHeaders = crossOriginHeaders(asset.headers, 'playback');
          const previewHeaders = crossOriginHeaders(asset.headers, 'preview');
          body = rewritePlaylist(body,url,(target, childRole, resource) => {
            // Keys, maps and ordinary segment lines inherit the preview redirect policy too.
            const role = childRole ?? (asset.role ? 'preview-resource' : undefined);
            const crossedOrigin = crossedBefore || new URL(target).origin !== origin;
            const headers = crossedOrigin ? (role ? previewHeaders : playbackHeaders) : asset.headers;
            const hlsResource = asset.hlsResource === 'auxiliary' ? 'auxiliary' : resource;
            return this.asset(id,s,{ url: target, headers, role, hlsResource, ...(crossedOrigin && { crossedOrigin }) });
          }, asset.role, tracks);
          if (tracks) s.previewTracks = tracks;
        } else if (asset.subtitle === 'vtt' && !body.trimStart().startsWith('WEBVTT')) {
          body = subtitleVtt(body);
        }
        return reply.type(playlist ? 'application/vnd.apple.mpegurl' : asset.subtitle === 'ass' ? 'text/x-ssa; charset=utf-8' : 'text/vtt; charset=utf-8').send(body);
      } finally { response.destroy(); reply.raw.off('close',close); }
    }
    for (const name of ['content-length','content-range','accept-ranges']) if (response.headers[name]) reply.header(name,response.headers[name]);
    // Do not serve provider HTML/script under MOA's origin.
    reply.type(/^(video|audio)\//.test(type) ? type : 'application/octet-stream');
    // Playlist, key, init and preview successes cannot establish that the chosen stream plays.
    if (playbackGet && !asset.hlsResource && s.firstMedia && !signal.aborted && response.headers['content-length'] !== '0') {
      // A direct file GET can span the entire episode. Keep its existing first-response boundary.
      if (rootAsset) s.firstMedia = undefined;
      else response.once('end', () => { if (!signal.aborted) s.firstMedia = undefined; });
    }
    response.once('close',() => reply.raw.off('close',close));
    return reply.code(status).send(response);
  }
}
