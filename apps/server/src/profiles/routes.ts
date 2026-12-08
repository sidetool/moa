import type { ProgressUpdate, Profile } from '@moa/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import type { Catalog } from '../catalog/service.js';
import type { TitleGroups } from '../catalog/title-groups.js';
import type { Config } from '../config.js';
import type { Store } from '../db.js';
import { idParams, object, pageQuery, params, profile, query, requestDevice, string } from '../http.js';
import type { RemotePlayback } from '../playback/remote.js';
import type { Playback } from '../playback/service.js';
import type { Sources } from '../sources/service.js';
import type { OnlineSubtitles } from '../subtitles/online.js';
import type { Translations } from '../translation/service.js';
import { ApiFailure, now } from '../util.js';
import type { ProfilePins } from './pin.js';
import { encodePhoto, maxPhotoBytes, photoMime } from './photos.js';
import { hashPin } from './pin.js';
import { deleteHistory, watchRevision } from './watch-status.js';
import { completion } from './progress.js';
import { readResumeScene, renewResumeScene, reserveResumeScene, resumeJpeg, validateResumeScene } from './resume-scenes.js';
import { WatchlistRefresh } from './watchlist-refresh.js';
import { watchlistUpdates } from './watchlist-updates.js';
import type { Recommendations } from './recommendations.js';

const COLORS = ['red', 'blue', 'green', 'amber', 'violet', 'teal'];
const profileFields = { pin: { type: ['string', 'null'], pattern: '^[0-9]{4,8}$' }, avatar: { type: ['string', 'null'], pattern: '^(?:[a-z]+-[0-9]{1,2}|photo:[0-9a-f]{16})$', maxLength: 64 }, name: { ...string, pattern: '\\S' }, color: { type: 'string', enum: COLORS }, kids: { type: 'boolean' } };
const toProfile = (p: Record<string, any>): Profile => ({ id: p.id, name: p.name, color: p.color, kids: Boolean(p.kids), createdAt: p.created_at, avatar: p.avatar ?? null, hasPin: Boolean(p.pin_hash) });

export function registerProfileRoutes(app: FastifyInstance, { db, cfg, pins, online, translations, remotePlayback, playback, recommendations, catalog, groups, sources }: {
  db: Store; cfg: Config; pins: ProfilePins; online: OnlineSubtitles; translations: Translations; remotePlayback: RemotePlayback; playback: Playback; recommendations: Recommendations; catalog: Catalog; groups: TitleGroups; sources: Sources;
}) {
  const watchlistRefresh = new WatchlistRefresh(db, sources, groups);
  app.get('/api/watchlist/refresh-status', async (req, reply) => {
    return reply.header('Cache-Control', 'private, no-store').send(watchlistRefresh.request(profile(req)));
  });
  app.get('/api/recommendations', async (req,reply) => reply.header('Cache-Control','private, no-store').send(recommendations.get(profile(req))));
  app.put('/api/recommendations/dismissals/:key', async req => { recommendations.dismiss(profile(req),params(req).key); return {ok:true}; });
  app.delete('/api/recommendations/dismissals/:key', async req => { recommendations.dismiss(profile(req),params(req).key,true); return {ok:true}; });
  app.delete('/api/recommendations/dismissals', async req => { recommendations.reset(profile(req)); return {ok:true}; });
  async function removeProfile(id: string) {
    watchlistRefresh.forget(id);
    pins.invalidate(id);
    // Delete the ownership row before awaiting process cleanup so concurrent asset requests fail closed.
    db.run('DELETE FROM profiles WHERE id=?', id);
    online.removeProfile(id);
    translations.removeProfile(id);
    for (const [sid, s] of remotePlayback.sessions) if (s.profile === id) remotePlayback.remove(sid);
    for (const [sid, s] of playback.sessions) if (s.profile === id) await playback.remove(sid);
  }
  app.delete('/api/admin/accounts/:id/data', { schema: { params: idParams() } }, async (req, reply) => {
    for (const row of db.all('SELECT id FROM profiles WHERE account_id=?', params(req).id)) await removeProfile(row.id);
    return reply.code(204).send();
  });
  function editableProfile(id: string, req: FastifyRequest) {
    const row = db.get('SELECT * FROM profiles WHERE id=? AND account_id=?', id, req.moaAccount.id);
    if (!row) throw new ApiFailure(404, 'profile-not-found');
    pins.assert(id, req);
    return row;
  }
  app.register(async upload => {
    upload.addContentTypeParser(/^image\//i, { parseAs: 'buffer' }, (_req, bytes, done) => done(null, bytes));
    upload.setErrorHandler((error, _req, reply) => {
      if ((error as { code?: string }).code === 'FST_ERR_CTP_BODY_TOO_LARGE') return reply.code(413).send({ error: 'image-too-large' });
      throw error;
    });
    upload.put('/api/profiles/:id/photo', {
      bodyLimit: maxPhotoBytes, schema: { params: idParams() },
      onRequest: async req => {
        editableProfile(params(req).id, req);
        if (!photoMime.test(req.headers['content-type']?.split(';')[0].trim() ?? '')) throw new ApiFailure(415, 'unsupported-image');
      },
    }, async req => {
      const id = params(req).id;
      const { data, hash } = await encodePhoto(req.body as Buffer, req.headers['content-type']!.split(';')[0].trim().toLowerCase());
      db.transaction(() => {
        editableProfile(id, req); // The owner or PIN grant can change while sharp decodes.
        db.run(`INSERT INTO profile_photos(profile_id,hash,mime,image,updated_at) VALUES(?,?,'image/webp',?,?)
          ON CONFLICT(profile_id) DO UPDATE SET hash=excluded.hash,mime=excluded.mime,image=excluded.image,updated_at=excluded.updated_at`, id, hash, data, now());
        db.run('UPDATE profiles SET avatar=? WHERE id=?', 'photo:' + hash, id);
      });
      return toProfile(db.get('SELECT * FROM profiles WHERE id=?', id)!);
    });
  });
  app.get('/api/profiles/:id/photo', { schema: { params: idParams() } }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store').header('Vary', 'Cookie, X-Moa-Account');
    const row = db.get(`SELECT f.hash,f.mime,f.image FROM profile_photos f JOIN profiles p ON p.id=f.profile_id
      WHERE p.id=? AND p.account_id=?`, params(req).id, req.moaAccount.id);
    const version = query(req).v;
    if (!row || (version !== undefined && version !== row.hash)) throw new ApiFailure(404, 'photo-not-found');
    if (version === row.hash) reply.header('Cache-Control', 'private, max-age=31536000, immutable');
    const etag = '"' + row.hash + '"';
    reply.header('ETag', etag).header('X-Content-Type-Options', 'nosniff');
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    return reply.type(row.mime).send(Buffer.from(row.image));
  });
  app.delete('/api/profiles/:id/photo', { schema: { params: idParams() } }, async (req, reply) => {
    const id = params(req).id;
    db.transaction(() => {
      const row = editableProfile(id, req);
      db.run('DELETE FROM profile_photos WHERE profile_id=?', id);
      if (row.avatar?.startsWith('photo:')) db.run('UPDATE profiles SET avatar=NULL WHERE id=?', id);
    });
    return reply.code(204).send();
  });
  app.get('/api/profiles', async req => db.all('SELECT * FROM profiles WHERE account_id=? ORDER BY created_at,id', req.moaAccount.id).map(toProfile));
  app.post('/api/profiles/lock', async (req, reply) => { pins.lock(req, reply); remotePlayback.preparations.profileChanged(req.moaAccount.id, '', requestDevice(req)); return reply.code(204).send(); });
  app.post('/api/profiles/:id/unlock', { schema: { params: idParams(), body: object({ pin: { type: 'string', pattern: '^[0-9]{4,8}$' } }, ['pin']) } }, async (req, reply) => {
    const id = params(req).id;
    if (!db.get('SELECT id FROM profiles WHERE id=? AND account_id=?', id, req.moaAccount.id)) throw new ApiFailure(404, 'profile-not-found');
    await pins.unlock(id, (req.body as { pin: string }).pin, req, reply);
    remotePlayback.preparations.profileChanged(req.moaAccount.id, id, requestDevice(req));
    return reply.code(204).send();
  });
  app.post('/api/profiles', { schema: { body: object(profileFields, ['name']) } }, async (req, reply) => {
    const body = req.body as { name: string; color?: string; kids?: boolean; avatar?: string | null; pin?: string | null };
    if (body.avatar?.startsWith('photo:')) throw new ApiFailure(400, 'invalid-avatar');
    const pinHash = body.pin ? await hashPin(body.pin) : null;
    const id = randomUUID();
    db.transaction(() => {
      const count = db.get('SELECT count(*) AS n FROM profiles WHERE account_id=?', req.moaAccount.id)!.n;
      if (count >= 5) throw new ApiFailure(409, 'profile-limit');
      db.run('INSERT INTO profiles(id,name,color,kids,created_at,account_id,avatar,pin_hash) VALUES(?,?,?,?,?,?,?,?)', id, body.name.trim(), body.color || COLORS[count % COLORS.length], body.kids ? 1 : 0, now(), req.moaAccount.id, body.avatar ?? null, pinHash);
      const navigation = db.defaultNavigation();
      if (navigation || cfg.shortsExtractor) db.run('INSERT INTO settings VALUES(?,?)', id, JSON.stringify({
        ...(navigation ? { navigation: db.availableNavigation(navigation) } : {}),
        ...(cfg.shortsExtractor ? { shortsPlayback: 'native' } : {}),
      }));
    });
    if (pinHash) pins.grant(id, req, reply);
    return reply.code(201).send(toProfile(db.get('SELECT * FROM profiles WHERE id=?', id)!));
  });
  app.patch('/api/profiles/:id', { schema: { params: idParams(), body: object(profileFields) } }, async (req, reply) => {
    const id = params(req).id;
    editableProfile(id, req);
    const body = req.body as Partial<Profile> & { pin?: string | null };
    const pinHash = body.pin ? await hashPin(body.pin) : null;
    db.transaction(() => {
      const old = editableProfile(id, req);
      if (body.avatar?.startsWith('photo:')) {
        if (!db.get('SELECT 1 FROM profile_photos WHERE profile_id=? AND hash=?', id, body.avatar.slice(6))) throw new ApiFailure(400, 'invalid-avatar');
      } else if (body.avatar !== undefined) db.run('DELETE FROM profile_photos WHERE profile_id=?', id);
      db.run('UPDATE profiles SET name=?,color=?,kids=?,avatar=?,pin_hash=? WHERE id=?', body.name?.trim() ?? old.name,
        body.color ?? old.color, body.kids !== undefined ? Number(body.kids) : old.kids,
        body.avatar === undefined ? old.avatar : body.avatar, body.pin === undefined ? old.pin_hash : pinHash, id);
    });
    if (body.pin !== undefined) { pins.invalidate(id); pins.grant(id, req, reply); }
    return toProfile(db.get('SELECT * FROM profiles WHERE id=?', id)!);
  });
  app.delete('/api/profiles/:id', { schema: { params: idParams() } }, async (req, reply) => {
    if (!db.get('SELECT 1 FROM profiles WHERE id=? AND account_id=?', params(req).id, req.moaAccount.id)) throw new ApiFailure(404, 'profile-not-found');
    pins.assert(params(req).id, req);
    await removeProfile(params(req).id);
    return reply.code(204).send();
  });
  app.get('/api/watchlist', { schema: { querystring: object({ sort: { type: 'string', enum: ['saved', 'updated'], default: 'saved' } }) } }, async (req, reply) => {
    const result = watchlistUpdates(db, groups.saved(profile(req)), profile(req));
    if (query(req).sort === 'updated') result.sort((a,b) => (b.episodesUpdatedAt ?? '').localeCompare(a.episodesUpdatedAt ?? ''));
    return reply.header('Cache-Control', 'private, no-store').send(result);
  });
  const groupWatchlistSchema = { params: idParams('mediaId'), querystring: object({ savedEdition: string }, ['savedEdition']) };
  app.get('/api/watchlist/:mediaId/group', { schema: groupWatchlistSchema }, async (req, reply) => {
    const members = groups.savedMembers(profile(req), params(req).mediaId, query(req).savedEdition);
    return reply.header('Cache-Control', 'private, no-store').send({ grouped: Boolean(members), inWatchlist: Boolean(members?.length) });
  });
  app.route({ method: ['PUT', 'DELETE'], url: '/api/watchlist/:mediaId/group', schema: groupWatchlistSchema, handler: async (req, reply) => {
    const viewer = profile(req), anchor = query(req).savedEdition;
    db.transaction(() => {
      const members = groups.savedMembers(viewer, params(req).mediaId, anchor);
      if (!members) throw new ApiFailure(409, 'watchlist-group-changed');
      if (req.method === 'DELETE') {
        db.run('DELETE FROM watchlist WHERE profile_id=? AND media_id IN (SELECT value FROM json_each(?))', viewer, JSON.stringify(members));
      } else if (!members.length) db.run('INSERT INTO watchlist VALUES(?,?,?)', viewer, anchor, now());
    });
    return reply.code(204).send();
  } });
  app.put('/api/watchlist/:mediaId', { schema: { params: idParams('mediaId') } }, async (req, reply) => {
    const id = params(req).mediaId; if (!db.get('SELECT id FROM media WHERE id=?', id)) throw new ApiFailure(404, 'media-not-found');
    db.run('INSERT OR IGNORE INTO watchlist VALUES(?,?,?)', profile(req), id, now()); return reply.code(204).send();
  });
  app.delete('/api/watchlist/:mediaId', { schema: { params: idParams('mediaId') } }, async (req, reply) => {
    db.run('DELETE FROM watchlist WHERE profile_id=? AND media_id=?', profile(req), params(req).mediaId); return reply.code(204).send();
  });
  app.get('/api/history', { schema: { querystring: object({ page: pageQuery, groupHistory: { type: 'boolean' } }) } }, async req => {
    const { page, groupHistory } = query(req);
    return catalog.history(profile(req), page, groupHistory);
  });
  app.delete('/api/history/media/:mediaId', { schema: { params: idParams('mediaId') } }, async (req, reply) => {
    deleteHistory(db, profile(req), 'media', params(req).mediaId);
    return reply.code(204).send();
  });
  app.delete('/api/history/:episodeId', { schema: { params: idParams('episodeId') } }, async (req, reply) => {
    deleteHistory(db, profile(req), 'episode', params(req).episodeId); return reply.code(204).send();
  });
  app.get('/api/resume-scenes/:id', { schema: { params: idParams() } }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff');
    const scene = readResumeScene(db, profile(req), params(req).id);
    if (!scene) throw new ApiFailure(404, 'scene-not-found');
    catalog.kids.assert(scene.media_id, profile(req));
    sources.assertDetailAvailable(scene.media_id);
    return reply.type('image/jpeg').send(Buffer.from(scene.jpeg));
  });
  app.post('/api/progress', { bodyLimit: 160 * 1024, schema: { body: object({ episodeId: string, position: { type: 'number', minimum: 0 }, duration: { type: 'number', exclusiveMinimum: 0 },
    scene: {}, watchRevision: string, continueVisibility: object({ token: string, watchRevision: string, startPosition: { type: 'number', minimum: 0 } }, ['token','startPosition']) }, ['episodeId', 'position', 'duration']) } }, async req => {
    const body = req.body as ProgressUpdate;
    const episode = db.get('SELECT media_id FROM episodes WHERE id=?', body.episodeId);
    if (!episode) throw new ApiFailure(404, 'episode-not-found');
    const remote = sources.remoteEpisode(body.episodeId, true);
    if (remote && sources.row(remote.source_id).live) throw new ApiFailure(400, 'live-progress-unavailable');
    const position = Math.min(body.position, body.duration);
    const viewer = profile(req), completed = completion(position, body.duration), updatedAt = now();
    let sceneId: string | undefined, bytes: Buffer | undefined;
    db.transaction(() => {
      if ((body.watchRevision ?? body.continueVisibility?.watchRevision) !== watchRevision(db, viewer, body.episodeId)) throw new ApiFailure(409, 'watch-status-changed');
      const enabled = !completed && position >= 1 && db.settings(viewer).showResumeScene;
      bytes = enabled ? resumeJpeg(body.scene, position) : undefined;
      if (enabled && (body.scene === undefined || bytes) &&
        renewResumeScene(db, viewer, episode.media_id, body.episodeId, Math.floor(position), body.duration, updatedAt, bytes)) {
        db.run('UPDATE progress SET position=?,updated_at=? WHERE profile_id=? AND episode_id=?', position, updatedAt, viewer, body.episodeId);
      } else {
        db.run('INSERT OR REPLACE INTO progress VALUES(?,?,?,?,?,?)', viewer, body.episodeId, position, body.duration, Number(completed), updatedAt);
        if (bytes) sceneId = reserveResumeScene(db, viewer, episode.media_id, body.episodeId, updatedAt, position);
      }
      const visibility = body.continueVisibility;
      if (visibility && position >= 1 && Math.abs(position - visibility.startPosition) >= 1) {
        db.run('DELETE FROM hidden_continue WHERE profile_id=? AND media_id=? AND token=?', profile(req), episode.media_id, visibility.token);
      }
    });
    if (sceneId && bytes) await validateResumeScene(db, sceneId, bytes);
    return { position, duration: body.duration, completed, updatedAt };
  });
  return watchlistRefresh;
}
