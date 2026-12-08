import type { WatchStatusUpdate } from '@moa/shared';
import { setWatchStatus } from '../profiles/watch-status.js';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Store } from '../db.js';
import { idParams, object, pageQuery, params, profile, query, string, typeQuery } from '../http.js';
import type { Tmdb } from '../metadata/tmdb.js';
import type { YouTubeTrailers } from '../metadata/youtube-trailers.js';
import type { ProfilePins } from '../profiles/pin.js';
import type { Sources } from '../sources/service.js';
import { ApiFailure } from '../util.js';
import type { Franchises } from './franchise.js';
import type { Catalog } from './service.js';
import type { TitleGroups } from './title-groups.js';

export function registerCatalogRoutes(app: FastifyInstance, { db, catalog, groups, tmdb, sources, franchises, youtube, pins }: {
  db: Store; catalog: Catalog; groups: TitleGroups; tmdb: Tmdb; sources: Sources; franchises: Franchises; youtube: YouTubeTrailers; pins: ProfilePins;
}) {
  const assertProfileMedia = (id: string, req: FastifyRequest) => {
    const viewer = profile(req);
    pins.assertOwner(viewer,req);
    if (!db.get('SELECT 1 FROM media WHERE id=?', id)) throw new ApiFailure(404, 'media-not-found');
    catalog.kids.assert(id, viewer);
  };
  const assertVisible = (id: string, req: FastifyRequest) => {
    assertProfileMedia(id, req);
    catalog.assertDetailAvailable(id);
  };
  app.get('/api/home', { schema: { querystring: object({ type: typeQuery, providers: { type: 'string', maxLength: 4096 }, continueScope: { type: 'string', enum: ['tab', 'all'], default: 'tab' }, watchlistScope: { type: 'string', enum: ['tab', 'all'], default: 'tab' }, titleGrouping: { type: 'string', enum: ['true', 'false'], default: 'true' } }) } }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const homeForProfile = () => catalog.home(profile(req), query(req).type, query(req).providers?.split(',').filter(Boolean), query(req).continueScope, query(req).watchlistScope, query(req).titleGrouping === 'false' ? undefined : (recent, candidates) => groups.continueWatching(recent, candidates, profile(req)));
    let home=homeForProfile();
    const visible = [...new Set([...home.hero,...home.rows.flatMap(row=>row.items)].map(card=>card.id))];
    if (tmdb.enabled && visible.length) {
      const cold = visible.every(id => !db.get('SELECT 1 FROM tmdb_links WHERE media_id=?',id));
      await tmdb.ensure(visible, cold ? 1500 : 0, cold ? 'foreground' : 'background');
      if (cold) { pins.assertOwner(profile(req),req); home = homeForProfile(); }
    }
    return {...home, refreshing:visible.some(id=>tmdb.detailRefreshing(id)), rows:home.rows.map(row=>row.kind === 'watchlist' && query(req).titleGrouping !== 'false' ? {...row,items:groups.saved(profile(req),row.items.map(c=>c.id),1)} : row)};
  });
  app.put('/api/home/continue/:mediaId/hidden', { schema: { params: idParams('mediaId'), querystring: object({ groupId: string, resumeMediaId: string }) } }, async req => {
    const id = params(req).mediaId, viewer = profile(req);
    const { groupId, resumeMediaId } = query(req);
    assertProfileMedia(id, req);
    let mediaIds = [id];
    db.transaction(() => {
      if (groupId) {
        const mapping = groups.mapping(viewer, true);
        // Older grouped requests omit the watched edition and cannot identify a split card.
        if (!resumeMediaId || mapping.get(id) !== groupId || mapping.get(resumeMediaId) !== groupId)
          throw new ApiFailure(409, 'continue-group-changed');
        mediaIds = [...mapping].filter(([, group]) => group === groupId).map(([member]) => member);
      }
      const ids = JSON.stringify(mediaIds);
      const hidden = db.get('SELECT COUNT(*) AS count FROM hidden_continue WHERE profile_id=? AND media_id IN (SELECT value FROM json_each(?))', viewer, ids);
      if (hidden?.count !== mediaIds.length) {
        db.run('INSERT OR REPLACE INTO hidden_continue(profile_id,media_id,token) SELECT ?,value,? FROM json_each(?)', viewer, randomUUID(), ids);
      }
    });
    return { mediaIds };
  });
  app.get('/api/media', { schema: { querystring: object({ type: typeQuery, genre: string, provider: string, sort: { type: 'string', enum: ['recent', 'title', 'year'], default: 'recent' }, page: pageQuery }) } }, async req => {
    const q = query(req); let cards = catalog.cards(profile(req), q.type);
    if (q.genre) cards = cards.filter(c => c.genres?.includes(q.genre));
    if (q.provider) cards = cards.filter(c => c.provider.id === q.provider);
    if (q.sort === 'title') cards.sort((a, b) => a.title.localeCompare(b.title, 'ko'));
    if (q.sort === 'year') cards.sort((a, b) => (b.year || 0) - (a.year || 0) || a.title.localeCompare(b.title));
    const page = catalog.page(cards, q.page);
    if (tmdb.enabled) await tmdb.ensure(page.items.map(card=>card.id),0,'background');
    return { ...page, refreshing:page.items.some(card=>tmdb.detailRefreshing(card.id)) };
  });
  app.post('/api/media/popular', {schema:{body:object({lists:{type:'array',maxItems:32,items:object({sourceId:{type:'string',minLength:1,maxLength:128},ids:{type:'array',maxItems:20,items:{type:'string',minLength:1,maxLength:512}}},['sourceId','ids'])}},['lists'])}}, async req=>groups.popular((req.body as {lists:{sourceId:string;ids:string[]}[]}).lists,profile(req)));
  app.post('/api/media/groups/resolve', { schema: { body: object({ids:{type:'array',maxItems:1000,items:string},query:{type:'string',maxLength:500}},['ids']) } }, async req => groups.resolve((req.body as {ids:string[]}).ids,profile(req),(req.body as {query?:string}).query));
  app.get('/api/media/groups/candidates', { schema: {querystring:object({q:{type:'string',maxLength:200,default:''}})} }, async req => groups.candidates(query(req).q,profile(req)));
  app.get('/api/media/:id/group', {schema:{params:idParams()}}, async req => groups.group(params(req).id,profile(req)));
  app.patch('/api/media/:id/group', {schema:{params:idParams(),body:object({action:{type:'string',enum:['merge','separate','reset']},otherId:string},['action'])}}, async req => {
    const b = req.body as {action:string;otherId?:string}; return groups.change(params(req).id,profile(req),b.action,b.otherId);
  });
  app.get('/api/episodes/:id/context', {schema:{params:idParams()}}, async req=>{const e=db.get('SELECT media_id,season,number FROM episodes WHERE id=?',params(req).id);if(!e)throw new ApiFailure(404,'episode-not-found');return {mediaId:e.media_id,season:e.season,number:e.number};});
  app.get('/api/media/:id/franchise', { schema: { params: idParams() } }, async req => franchises.get(params(req).id, profile(req)));
  // A speculative GET can join the source cache, but may only start new work in B's spare lane.
  const nextIntent = new Map<string, number>();
  app.get('/api/media/:id', { schema: { params: idParams() } }, async (req, reply) => {
    const id = params(req).id, viewer = profile(req);
    assertVisible(id,req);
    const intent = req.headers['x-moa-detail-intent'] === '1';
    reply.header('Cache-Control', 'private, no-store');
    if (intent && req.headers['save-data'] === 'on') throw new ApiFailure(412, 'detail-intent-disabled');
    if (intent && !sources.detailRefreshing(id)) {
      const source = db.get('SELECT source_id FROM source_media WHERE media_id=?', id)?.source_id ?? 'local';
      const key = JSON.stringify([req.moaAccount.id, source]);
      const now = Date.now();
      for (const [key, until] of nextIntent) if (until <= now) nextIntent.delete(key);
      if (nextIntent.has(key)) throw new ApiFailure(429, 'detail-intent-busy');
      nextIntent.set(key, now + 30_000);
    }
    await sources.detail(id, false, intent ? 'background' : 'interactive', { account: req.moaAccount.id, profile: viewer });
    if (intent && reply.raw.destroyed) return;
    await tmdb.ensureDetail(id, intent ? 0 : 5000, intent ? 'background' : undefined);
    assertVisible(id,req);
    return { ...catalog.detail(id,viewer), refreshing:sources.detailRefreshing(id) || tmdb.detailRefreshing(id) };
  });
  app.put('/api/media/:id/watch-status', { schema: { params: idParams(), body: { oneOf: [
    object({ scope: { const: 'episode' }, episodeId: string, watched: { enum: [true, false] } }, ['scope', 'episodeId', 'watched']),
    object({ scope: { const: 'season' }, season: { type: 'integer' }, watched: { const: true }, throughEpisodeId: string }, ['scope', 'season']),
    object({ scope: { const: 'season' }, season: { type: 'integer' }, watched: { const: false } }, ['scope', 'season', 'watched']),
  ] } } }, async (req, reply) => {
    const id = params(req).id;
    assertVisible(id, req);
    setWatchStatus(db, profile(req), id, req.body as WatchStatusUpdate);
    return reply.code(204).send();
  });
  app.post('/api/media/:id/refresh', { schema: { params: idParams() } }, async (req, reply) => {
    const id = params(req).id, viewer = profile(req);
    assertVisible(id, req);
    const errors: string[] = [];
    try { await sources.detail(id, true); } catch { errors.push('source'); }
    assertVisible(id, req);
    try { await tmdb.refreshDetail(id); } catch { errors.push('metadata'); }
    assertVisible(id, req);
    return reply.header('Cache-Control', 'private, no-store').send({ detail: catalog.detail(id,viewer), errors });
  });
  app.get('/api/media/:id/trailers', { schema: { params: idParams() } }, async (req, reply) => {
    // Read existing metadata only; do not re-run source extraction or title matching for a precheck.
    const detail = catalog.detail(params(req).id, profile(req));
    return reply.header('Cache-Control', 'private, no-store').send(await youtube.check([...(detail.trailers ?? []), detail.trailer]));
  });
  app.get('/api/genres', { schema: { querystring: object({ type: typeQuery }) } }, async req => [...new Set(catalog.cards(profile(req), query(req).type).flatMap(c => c.genres || []))].sort());
  app.get('/api/search', { schema: { querystring: object({ q: { type: 'string', maxLength: 200, default: '' } }) } }, async req => {
    const q = query(req).q, found = catalog.search(profile(req), q);
    if (!tmdb.enabled || q.trim().length < 2) return found;
    if (found.groups.some(group => group.items.length)) {
      const visible = found.groups.flatMap(group => group.items.filter(card => !card.genreMatch).map(card => card.id));
      if (visible.length) await tmdb.ensure(visible,0,'background');
      return {...found,refreshing:visible.some(id=>tmdb.detailRefreshing(id))};
    }
    const matches = await tmdb.search(q).catch(()=>[]);
    pins.assertOwner(profile(req),req);
    return {...catalog.search(profile(req),q,matches),refreshing:tmdb.searchRefreshing(q)};
  });
}
