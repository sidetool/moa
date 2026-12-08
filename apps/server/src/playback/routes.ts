import { watchRevision } from '../profiles/watch-status.js';
import type { ProfilePins } from '../profiles/pin.js';
import type { PlaybackRequest } from './preparations.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Catalog } from '../catalog/service.js';
import type { Store } from '../db.js';
import type { Downloads } from '../downloads/service.js';
import { idParams, object, params, profile, query, requestDevice, sendFile, string } from '../http.js';
import type { Sources } from '../sources/service.js';
import type { SubtitleLibrary } from '../subtitles/library.js';
import type { OnlineSubtitles } from '../subtitles/online.js';
import type { Translations } from '../translation/service.js';
import { ApiFailure, safePath } from '../util.js';
import type { Casting } from './casting.js';
import type { Enrichment, MarkerFile } from './enrichment.js';
import type { GeneralMarkers } from './general-markers.js';
import type { RemotePlayback } from './remote.js';
import type { Playback } from './service.js';

export function registerPlaybackRoutes(app: FastifyInstance, { db, pins, catalog, sources, playback, remotePlayback, downloads, subtitleLibrary, online, translations, casting, enrichment, generalMarkers }: {
  db: Store; pins: ProfilePins; catalog: Catalog; sources: Sources; playback: Playback; remotePlayback: RemotePlayback; downloads: Downloads; subtitleLibrary: SubtitleLibrary; online: OnlineSubtitles; translations: Translations; casting: Casting; enrichment: Enrichment; generalMarkers: GeneralMarkers;
}) {
  app.get('/api/episodes/:id/markers', { schema: { params: idParams(), querystring: object({ duration: {type:'number',minimum:60,maximum:21600},sessionId:string }, ['duration']) } }, async (req,reply) => {
    reply.header('Cache-Control','private, no-store');
    const episode=db.get('SELECT e.media_id,m.type FROM episodes e JOIN media m ON m.id=e.media_id WHERE e.id=?',params(req).id);
    if(!episode)throw new ApiFailure(404,'episode-not-found');
    catalog.kids.assert(episode.media_id,profile(req));
    const {duration,sessionId}=req.query as {duration:number;sessionId?:string};
    let file: MarkerFile | undefined;
    let anime = episode.type === 'anime';
    if (sessionId) {
      const remote = remotePlayback.sessions.has(sessionId);
      const session = remote ? remotePlayback.get(sessionId,profile(req)) : playback.get(sessionId,profile(req));
      if (session.response.episodeId !== params(req).id || session.response.live) throw new ApiFailure(400,'marker-session-mismatch');
      if ('markerFile' in session && session.markerFile) {
        file = session.markerFile;
        anime = session.response.mediaType === 'anime';
      }
    } else if (anime) {
      file = db.get<MarkerFile>('SELECT path,size,mtime FROM files WHERE episode_id=? AND NOT EXISTS (SELECT 1 FROM source_media WHERE media_id=?)', params(req).id, episode.media_id);
    }
    if (file) {
      const general = !anime && sessionId && db.settings(profile(req)).generalSkipEnabled !== false
        ? () => generalMarkers.get(params(req).id, sessionId, duration) : undefined;
      const markers = await enrichment.markers(params(req).id, file, duration, general);
      return { markers, status: markers ? 'matched' : 'unavailable' };
    }
    if(episode.type==='anime')return enrichment.remoteMarkers(params(req).id,duration);
    if(!sessionId||db.settings(profile(req)).generalSkipEnabled===false)return {markers:null,status:'unsupported'};
    const markers=await generalMarkers.get(params(req).id,sessionId,duration);
    return {markers,status:markers?'matched':'unavailable'};
  });
  const playbackFields = { episodeId: string, location: {type:'string',enum:['auto','saved','source']}, capabilities: object({ h264: { type: 'boolean' }, hevc: { type: 'boolean' }, av1: { type: 'boolean' }, vp9: { type: 'boolean' }, audioCodecs: { type: 'array', items: { type: 'string', maxLength: 32 }, maxItems: 32 }, maxHeight: { type: 'integer', minimum: 2 } }, ['h264', 'hevc', 'av1']), audioTrackId: string, streamId: string, startPosition: { type: 'number', minimum: 0 } };
  const required = ['episodeId','capabilities'];
  app.post('/api/playback/prepare', { schema: { body: object(playbackFields, required) } }, async (req, reply) => {
    const body = req.body as PlaybackRequest;
    const episode = db.get('SELECT media_id FROM episodes WHERE id=?', body.episodeId);
    if (episode) catalog.kids.assert(episode.media_id, profile(req));
    return reply.header('Cache-Control', 'private, no-store').send(remotePlayback.preparations.prepare(req.moaAccount.id, profile(req), body, requestDevice(req)));
  });
  app.delete('/api/playback/prepare/:prepareId', { schema: { params: idParams('prepareId') } }, async (req, reply) => {
    remotePlayback.preparations.cancel(req.moaAccount.id, profile(req), params(req).prepareId);
    return reply.code(204).send();
  });
  app.post('/api/playback', { schema: { body: object({ ...playbackFields, prepareId: string, previousSessionId: string, refreshRejectedCandidate: { type: 'boolean' } }, required) } }, async req => {
    const body = req.body as PlaybackRequest & { prepareId?: string; previousSessionId?: string; refreshRejectedCandidate?: boolean };
    const episode = db.get('SELECT media_id FROM episodes WHERE id=?', body.episodeId);
    if (episode) catalog.kids.assert(episode.media_id, profile(req));
    // Capture before opening a slow source. A hide while this request is in flight wins.
    const revision = watchRevision(db, profile(req), body.episodeId);
    const hidden = episode && db.get('SELECT token FROM hidden_continue WHERE profile_id=? AND media_id=?', profile(req), episode.media_id);
    const prepared = body.refreshRejectedCandidate ? undefined : await remotePlayback.preparations.adopt(req.moaAccount.id, profile(req), body, body.prepareId, requestDevice(req));
    if (body.prepareId) {
      pins.assertOwner(profile(req), req);
      if (episode) catalog.kids.assert(episode.media_id, profile(req));
    }
    const openSource = () => (body.refreshRejectedCandidate || sources.remoteEpisode(body.episodeId))
      ? remotePlayback.create(profile(req), body.episodeId, body.startPosition, body.streamId, prepared, {
        account: req.moaAccount.id, device: requestDevice(req), location: body.location ?? 'auto', previousSessionId: body.previousSessionId, refreshRejectedCandidate: body.refreshRejectedCandidate
      })
      : playback.create(profile(req), body.episodeId, body.capabilities, body.audioTrackId, body.startPosition);
    const sourceOnly = body.refreshRejectedCandidate || body.location === 'source';
    const result = sourceOnly ? await openSource() : await downloads.withSaved(body.episodeId, async asset => {
      if(asset)return playback.create(profile(req),body.episodeId,body.capabilities,body.audioTrackId,body.startPosition,asset);
      if(body.location==='saved')throw new ApiFailure(404,'download-file-missing');
      return openSource();
    });
    const saved = subtitleLibrary.tracks(body.episodeId, profile(req));
    result.subtitles.push(...saved.filter(track => !result.subtitles.some(existing => existing.id === track.id)));
    // Pre-revision clients already echo continueVisibility unchanged, including on their final save.
    // With no matching hide, using the revision as the token leaves later hide actions intact.
    const token = hidden?.token ?? revision;
    return { ...result, ...(revision && { watchRevision: revision }),
      ...(token && { continueVisibility: { token, startPosition: result.startPosition, ...(revision && { watchRevision: revision }) } }) };
  });
  app.post('/api/playback/:sessionId/heartbeat', { schema: { params: idParams('sessionId') } }, async (req, reply) => {
    remotePlayback.heartbeat(params(req).sessionId, profile(req));
    return reply.code(204).send();
  });
  app.delete('/api/playback/:sessionId', { schema: { params: idParams('sessionId') } }, async (req, reply) => {
    if (remotePlayback.sessions.has(params(req).sessionId)) { remotePlayback.get(params(req).sessionId, profile(req)); await remotePlayback.remove(params(req).sessionId); return reply.code(204).send(); }
    if (online.removeAsset(params(req).sessionId, profile(req))) return reply.code(204).send();
    playback.get(params(req).sessionId, profile(req)); await playback.remove(params(req).sessionId); return reply.code(204).send();
  });
  casting.asset(app, '/api/playback/:sessionId/remote/:asset', async (req, reply) => remotePlayback.proxy(req, reply, params(req).sessionId, params(req).asset));
  const session = (req: FastifyRequest) => playback.get(params(req).sessionId, req.moaProfile);
  app.get('/api/playback/:sessionId/preview-tracks', { schema: { params: idParams('sessionId') } }, async (req, reply) =>
    reply.header('Cache-Control', 'private, no-store').send(remotePlayback.previewTracks(params(req).sessionId, req.moaProfile)));
  app.get('/api/playback/:sessionId/preview', { schema: { params: idParams('sessionId'), querystring: object({ at: { type: 'number', minimum: 0, maximum: 864000 }, exact: { type: 'integer', enum: [0, 1] } }, ['at']) } }, async (req, reply) => {
    const exact = query(req).exact === 1;
    const controller = new AbortController(), disconnect = () => controller.abort();
    reply.raw.once('close', disconnect);
    try {
      const frame = await playback.preview(session(req), query(req).at, exact, controller.signal);
      return reply.type('image/jpeg').header('Cache-Control', exact ? 'private, no-store' : 'private, max-age=1800').send(frame);
    } finally { reply.raw.off('close', disconnect); }
  });
  app.get('/api/playback/:sessionId/preview-sheet', { schema: { params: idParams('sessionId'), querystring: object({ index: { type: 'integer', minimum: 0 } }, ['index']) } }, async (req, reply) => {
    const sheet = await playback.previewSheets.get(session(req), query(req).index);
    return reply.type('image/jpeg').header('Cache-Control', 'private, no-store').send(sheet);
  });
  casting.asset(app, '/api/playback/:sessionId/index.m3u8', async (req, reply) => {
    const s = session(req); if (s.response.mode === 'direct') throw new ApiFailure(404, 'not-hls');
    return reply.type('application/vnd.apple.mpegurl').header('Cache-Control', 'no-store').send(playback.playlist(s));
  });
  casting.asset(app, '/api/playback/:sessionId/original', async (req, reply) => {
    const s = session(req); if (s.response.mode !== 'direct') throw new ApiFailure(404, 'not-direct');
    const safe = await safePath(s.root, s.file); return sendFile(reply, safe, s.response.mime, req.headers.range);
  });
  casting.asset(app, '/api/playback/:sessionId/:asset', async (req, reply) => {
    const s = session(req), asset = params(req).asset, match = /^(seg-(\d+)\.m4s|init\.mp4)$/.exec(asset);
    if (!match || s.response.mode === 'direct') throw new ApiFailure(404, 'not-found');
    const file = asset === 'init.mp4' ? await playback.initialization(s) : await playback.segment(s, Number(match[2]));
    return sendFile(reply.header('Cache-Control', 'private, max-age=1800'), file, 'video/mp4');
  });
  app.get('/api/playback/:sessionId/subtitles/:track', async (req, reply) => {
    const uploaded = subtitleLibrary.asset(params(req).sessionId, params(req).track, req.moaProfile);
    if (uploaded) return reply.type(uploaded.format === 'ass' ? 'text/x-ssa; charset=utf-8' : 'text/vtt; charset=utf-8').header('Cache-Control', 'private, no-store').send(uploaded.content);
    const translated = translations.asset(params(req).sessionId, params(req).track, req.moaProfile);
    if (translated) return reply.type(translated.format === 'ass' ? 'text/x-ssa; charset=utf-8' : 'text/vtt; charset=utf-8').header('Cache-Control', 'private, no-store').send(translated.content);
    if (remotePlayback.sessions.has(params(req).sessionId)) {
      const row = remotePlayback.savedSubtitle(params(req).sessionId,params(req).track,req.moaProfile);
      return reply.type(row.format === 'ass' ? 'text/x-ssa; charset=utf-8' : 'text/vtt; charset=utf-8').header('Cache-Control','private, no-store').send(row.content);
    }
    const applied = online.asset(params(req).sessionId, params(req).track, req.moaProfile);
    if (applied) return reply.type(applied.format === 'ass' ? 'text/x-ssa; charset=utf-8' : 'text/vtt; charset=utf-8').header('Cache-Control', 'private, no-store').send(applied.content);
    const s = session(req), track = params(req).track, source = s.subtitleSources.get(track.replace(/\.(ass|vtt)$/, ''));
    if (!source || !track.endsWith(`.${source.format}`)) throw new ApiFailure(404, 'subtitle-not-found');
    if (source.onlineId) {
      const row = online.content(s.response.episodeId, source.onlineId, undefined, s.profile);
      return reply.type(row.format === 'ass' ? 'text/x-ssa; charset=utf-8' : 'text/vtt; charset=utf-8').header('Cache-Control', 'private, no-store').send(row.content);
    }
    const safe = await safePath(s.root, source.file);
    // Preserve external ASS exactly, including styles, embedded drawings, and timing.
    if (source.stream === undefined && source.format === 'ass') return sendFile(reply, safe, 'text/x-ssa; charset=utf-8');
    if (source.stream === undefined && /\.vtt$/i.test(safe)) return sendFile(reply, safe, 'text/vtt; charset=utf-8');
    const cached = await playback.subtitleCache.get(safe, source.stream, source.format);
    return sendFile(reply, cached, source.format === 'ass' ? 'text/x-ssa; charset=utf-8' : 'text/vtt; charset=utf-8');
  });
  app.get('/api/playback/:sessionId/fonts/:font', async (req, reply) => {
    const s = session(req), index = s.fontSources.get(params(req).font); if (index === undefined) throw new ApiFailure(404, 'font-not-found');
    const file = await playback.subtitleCache.font(await safePath(s.root, s.file), index);
    return sendFile(reply, file, 'application/octet-stream');
  });
}
