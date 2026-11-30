import type {PluginNews} from './news.js';
import type {PluginBoxOffice} from './boxoffice.js';
import type {PluginSchedule} from './schedule.js';
import { WatchlistReader } from '../profiles/watchlist.js';
import type { PluginReviews } from './reviews.js';
import type { ProfilePins } from '../profiles/pin.js';
import { HistoryReader } from '../profiles/history.js';
import type { PluginPeople } from './people.js';
import type { PluginDiscovery } from './discovery.js';
import { compatibilityHttp, publicUrl } from '../sources/extensions/index.js';
import { safeZipPath } from '../subtitles/korean/index.js';
import { PLUGIN_API_VERSION, type ReviewProvider, type WebsitePlugin, type WebsitePluginPackage, type WebsitePluginRuntime } from '@moa/shared';
import type { FastifyInstance } from 'fastify';
import { bundledPluginPackages } from './bundled.js';
import yauzl, { type Entry, type ZipFile } from 'yauzl';
import type { Store } from '../db.js';
import { ApiFailure, hash } from '../util.js';
import { ImageCache, IMAGE_CACHE_TTL } from '../metadata/image-cache.js';

const semver = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
export function pluginCompatibility(p: WebsitePluginPackage, current = process.env.MOA_VERSION): NonNullable<WebsitePlugin['compatibility']> {
  const actual = typeof current === 'string' && current.length <= 80 ? current.match(semver) : null;
  let supported = p.apiVersion <= PLUGIN_API_VERSION;
  if (p.minMoaVersion) {
    const minimum = p.minMoaVersion.match(semver)!;
    const compare = actual ? [1, 2, 3].map(i => BigInt(actual[i]) - BigInt(minimum[i])).find(value => value !== 0n) : undefined;
    if (!actual || compare !== undefined && compare < 0n) supported = false;
    else if (compare === undefined && actual[4]) {
      const left = actual[4].split('.'), right = minimum[4]?.split('.');
      if (!right) supported = false;
      else for (let i = 0; i < Math.max(left.length, right.length); i++) {
        if (left[i] === right[i]) continue;
        supported &&= right[i] === undefined || left[i] !== undefined && (/^\d+$/.test(left[i]) && /^\d+$/.test(right[i]) ? BigInt(left[i]) > BigInt(right[i]) : /^\d+$/.test(left[i]) ? false : /^\d+$/.test(right[i]) || left[i] > right[i]);
        break;
      }
    }
  }
  return { supported, apiVersion: PLUGIN_API_VERSION, moaVersion: actual ? current!.replace(/^v/, '') : null };
}

export function pluginPackage(value: unknown): WebsitePluginPackage {
  const p = value as WebsitePluginPackage;
  const list = (items: unknown, allowed: string[]) => Array.isArray(items) && items.length <= allowed.length && new Set(items).size === items.length && items.every(item => allowed.includes(item));
  if (!p || typeof p !== 'object' || Object.keys(p).some(key => !['apiVersion', 'minMoaVersion', 'hooks', 'id', 'name', 'version', 'description', 'placements', 'permissions', 'connect', 'html', 'script', 'actions', 'updateUrl'].includes(key)) ||
    !Number.isSafeInteger(p.apiVersion) || p.apiVersion < 1 || p.apiVersion > 1000 || p.minMoaVersion !== undefined && (typeof p.minMoaVersion !== 'string' || p.minMoaVersion.length > 80 || !semver.test(p.minMoaVersion)) || typeof p.id !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(p.id) || typeof p.name !== 'string' || !p.name.trim() || p.name.length > 80 ||
    typeof p.version !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/.test(p.version) || p.version.length > 40 ||
    typeof p.description !== 'string' || p.description.length > 500 || !list(p.placements, ['app', 'settings', 'player', 'home', 'detail']) || !p.placements.length ||
    !list(p.permissions, ['app.context', 'app.navigate', 'ui', 'player.context', 'player.control', 'subtitles.import', 'storage', 'notifications', 'catalog.modify', 'discovery.read', 'metadata.read', 'history.read', 'schedule.read', 'watchlist.read', 'boxoffice.read', 'reviews.read']) || !Array.isArray(p.connect) || p.connect.length > 10 || new Set(p.connect).size !== p.connect.length ||
    p.hooks !== undefined && (!list(p.hooks, ['catalog.transform', 'title.people', 'title.reviews']) || p.hooks.includes('catalog.transform') && !p.permissions.includes('catalog.modify') || p.hooks.includes('title.people') && !p.permissions.includes('metadata.read') || p.hooks.includes('title.reviews') && !p.permissions.includes('reviews.read') || !p.script || p.apiVersion < 2) || p.placements.includes('detail') && p.apiVersion < 2 ||
    (p.html !== undefined && typeof p.html !== 'string') || (p.script !== undefined && typeof p.script !== 'string') || (typeof p.html === 'string') === (typeof p.script === 'string') || typeof (p.html ?? p.script) !== 'string' || !(p.html ?? p.script)!.trim() || Buffer.byteLength((p.html ?? p.script)!) > 200 * 1024 ||
    p.actions !== undefined && (!p.script || !Array.isArray(p.actions) || p.actions.length > 8 || new Set(p.actions.map(action => action?.id)).size !== p.actions.length || p.actions.some(action => !action || Object.keys(action).some(key => !['id', 'label'].includes(key)) || typeof action.id !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(action.id) || typeof action.label !== 'string' || !action.label.trim() || action.label.length > 60))) throw new ApiFailure(400, 'invalid-plugin');
  for (const origin of p.connect) {
    try {
      const url = new URL(origin);
      if (typeof origin !== 'string' || origin.length > 250 || url.protocol !== 'https:' || url.origin !== origin || url.username || url.password) throw new Error();
    } catch { throw new ApiFailure(400, 'invalid-plugin-origin'); }
  }
  if (p.updateUrl !== undefined) pluginUrl(p.updateUrl);
  return p;
}

function pluginUrl(value: unknown): string {
  try { return publicUrl(value); }
  catch { throw new ApiFailure(400, 'plugin-url-invalid'); }
}

type PluginFile = { name: string; content: string };
const packageFile = /(?:^|\/)(?:manifest\.json|plugin\.js|index\.html)$|\.moa-plugin\.json$/i;
const packageLimit = 4 * 1024 * 1024;
const pluginLimit = 32;

export async function unpackPlugin(value: unknown): Promise<WebsitePluginPackage> {
  try {
    const input = value as { archive?: string; files?: PluginFile[] };
    let files: PluginFile[];
    if (typeof input?.archive === 'string' && input.files === undefined) {
      if (input.archive.length > Math.ceil(packageLimit / 3) * 4) throw new ApiFailure(413, 'plugin-package-too-large');
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(input.archive) || input.archive.length % 4) throw new Error();
      const zip = await new Promise<ZipFile>((resolve, reject) => yauzl.fromBuffer(Buffer.from(input.archive!, 'base64'), { lazyEntries: true, strictFileNames: true, validateEntrySizes: true }, (error, file) => error || !file ? reject(error) : resolve(file)));
      try {
        files = await new Promise<PluginFile[]>((resolve, reject) => {
          const found: PluginFile[] = [], names = new Set<string>();
          let count = 0, size = 0;
          zip.once('error', reject);
          zip.once('end', () => resolve(found));
          zip.on('entry', (entry: Entry) => {
            const name = entry.fileName;
            if (++count > 256 || (size += entry.uncompressedSize) > packageLimit) { reject(new ApiFailure(413, 'plugin-package-too-large')); return; }
            if (name.startsWith('__MACOSX/')) { zip.readEntry(); return; }
            if (!safeZipPath(name) || names.has(name) || entry.isEncrypted() || (entry.externalFileAttributes >>> 16 & 0xf000) === 0xa000) { reject(new Error()); return; }
            names.add(name);
            if (!packageFile.test(name)) { zip.readEntry(); return; }
            if (entry.uncompressedSize > 256 * 1024 || entry.uncompressedSize / Math.max(1, entry.compressedSize) > 250) { reject(new ApiFailure(413, 'plugin-package-too-large')); return; }
            zip.openReadStream(entry, (error, stream) => {
              if (error || !stream) { reject(error); return; }
              const chunks: Buffer[] = [];
              let bytes = 0;
              stream.on('data', (chunk: Buffer) => {
                bytes += chunk.length;
                if (bytes > entry.uncompressedSize || bytes > 256 * 1024) stream.destroy(new Error());
                else chunks.push(chunk);
              });
              stream.once('error', reject);
              stream.once('end', () => {
                try { found.push({ name, content: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)) }); zip.readEntry(); }
                catch (error) { reject(error); }
              });
            });
          });
          zip.readEntry();
        });
      } finally { zip.close(); }
    } else if (Array.isArray(input?.files) && input.archive === undefined) files = input.files;
    else throw new Error();
    if (!files.length || files.length > 256 || new Set(files.map(file => file?.name)).size !== files.length) throw new Error();
    let total = 0;
    for (const file of files) {
      if (!file || typeof file.name !== 'string' || file.name.length > 512 || !safeZipPath(file.name) || file.name.includes('\\') || typeof file.content !== 'string') throw new Error();
      if ((total += Buffer.byteLength(file.content)) > packageLimit || Buffer.byteLength(file.content) > 256 * 1024) throw new ApiFailure(413, 'plugin-package-too-large');
    }
    const manifests = files.filter(file => /(?:^|\/)manifest\.json$/i.test(file.name));
    const candidates = (manifests.length ? manifests : files.filter(file => /\.moa-plugin\.json$/i.test(file.name))).sort((a, b) => a.name.split('/').length - b.name.split('/').length);
    const manifest = candidates[0];
    if (!manifest || candidates[1]?.name.split('/').length === manifest.name.split('/').length) throw new ApiFailure(400, 'plugin-manifest-missing');
    const p = JSON.parse(manifest.content.replace(/^\uFEFF/, ''));
    if (p.script === undefined && p.html === undefined) {
      const root = manifest.name.slice(0, manifest.name.lastIndexOf('/') + 1);
      const sources = files.filter(file => file.name === `${root}plugin.js` || file.name === `${root}index.html`);
      if (sources.length !== 1) throw new ApiFailure(400, 'plugin-entry-missing');
      p[sources[0].name.endsWith('.js') ? 'script' : 'html'] = sources[0].content;
    }
    if (Buffer.byteLength(JSON.stringify(p)) > 256 * 1024) throw new ApiFailure(413, 'plugin-package-too-large');
    return pluginPackage(p);
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    throw new ApiFailure(400, 'invalid-plugin-package');
  }
}

export async function fetchPluginPackage(raw: unknown, signal: AbortSignal, request = compatibilityHttp): Promise<WebsitePluginPackage> {
  const updateUrl = pluginUrl(raw);
  let url = updateUrl;
  try {
    for (let redirects = 0; redirects <= 5; redirects++) {
      const response = await request({ url, options: { timeout: 20, followRedirects: false } }, signal, [], packageLimit, undefined, false);
      if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
        url = pluginUrl(new URL(response.headers.location, url).href);
        continue;
      }
      if (response.statusCode !== 200) throw new ApiFailure(502, 'plugin-fetch-failed');
      if (response.bytes.length > packageLimit) throw new ApiFailure(413, 'plugin-package-too-large');
      const p = response.bytes.subarray(0, 4).toString('hex') === '504b0304'
        ? await unpackPlugin({ archive: response.bytes.toString('base64') })
        : pluginPackage(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(response.bytes).replace(/^\uFEFF/, '')));
      return { ...p, updateUrl };
    }
    throw new ApiFailure(502, 'plugin-fetch-failed');
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    throw new ApiFailure(502, 'plugin-fetch-failed');
  }
}

export function registerWebsitePlugins(app: FastifyInstance, db: Store, discovery?: PluginDiscovery, people?: PluginPeople, schedule?:PluginSchedule, news?:PluginNews, boxoffice?:PluginBoxOffice, reviewRuntime?: { reviews: PluginReviews; pins: ProfilePins }, request = compatibilityHttp, imageCache?: ImageCache) {
  db.db.exec('CREATE TABLE IF NOT EXISTS website_plugins(id TEXT PRIMARY KEY,package TEXT NOT NULL,enabled INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS website_plugin_data(plugin_id TEXT REFERENCES website_plugins(id) ON DELETE CASCADE,profile_id TEXT REFERENCES profiles(id) ON DELETE CASCADE,value TEXT NOT NULL,PRIMARY KEY(plugin_id,profile_id))');
  db.transaction(() => {
    const key = 'website-plugin-starter-pack-v1';
    if (db.get('SELECT 1 FROM admin_settings WHERE key=?', key)) return;
    let slots = pluginLimit - db.get('SELECT count(*) AS n FROM website_plugins')!.n;
    for (const source of bundledPluginPackages()) {
      if (slots <= 0) break;
      const plugin = pluginPackage(source);
      const inserted = db.run('INSERT INTO website_plugins(id,package,enabled) VALUES(?,?,0) ON CONFLICT(id) DO NOTHING', plugin.id, JSON.stringify(plugin));
      slots -= Number(inserted.changes);
    }
    db.run('INSERT INTO admin_settings(key,value) VALUES(?,?)', key, 'true');
  });
  const metadata = (row: Record<string, any>): WebsitePlugin => {
    const { html, script, ...p } = JSON.parse(row.package) as WebsitePluginPackage;
    const storage = db.get('SELECT count(*) AS profiles,coalesce(sum(length(CAST(value AS BLOB))),0) AS bytes FROM website_plugin_data WHERE plugin_id=?', p.id)!;
    return { ...p, kind: script === undefined ? 'html' : 'script', revision: hash(row.package), enabled: Boolean(row.enabled), compatibility: pluginCompatibility(p), storage: { bytes: storage.bytes, profiles: storage.profiles } };
  };
  const get = (id: string, enabled = true) => {
    const row = db.get('SELECT * FROM website_plugins WHERE id=?', id);
    if (!row || enabled && !row.enabled) throw new ApiFailure(404, 'plugin-not-found');
    if (enabled && !pluginCompatibility(JSON.parse(row.package)).supported) throw new ApiFailure(409, 'plugin-update-required');
    return row;
  };
  const history = new HistoryReader(db);
  const watchlist = new WatchlistReader(db);
  const pending = new Map<string, number>(), abort = new AbortController();
  let activeRequests = 0;
  app.addHook('onClose', async () => {abort.abort();schedule?.close();boxoffice?.close();reviewRuntime?.reviews.close();});
  app.get('/api/plugins', async () => db.all('SELECT * FROM website_plugins ORDER BY id').map(metadata));
  app.get('/api/plugin-runtime', async (): Promise<WebsitePluginRuntime[]> => db.all('SELECT * FROM website_plugins WHERE enabled=1 ORDER BY id').map(metadata).filter(p => p.compatibility!.supported).map(({ id, name, revision, kind, placements, permissions, actions, hooks, enabled }) => ({ id, name, revision, kind, placements, permissions, actions, hooks, enabled })));
  app.get('/api/plugins/:id', async req => { const row = get((req.params as { id: string }).id); return { ...JSON.parse(row.package), revision: hash(row.package) }; });
  app.get('/api/plugin-runtime/:id', async req => { const row = get((req.params as { id: string }).id), p = JSON.parse(row.package) as WebsitePluginPackage; return { html: p.html, script: p.script, revision: hash(row.package) }; });
  app.post('/api/admin/plugins/preview', { bodyLimit: 6 * 1024 * 1024 }, async req => {
    const body = req.body as { url?: unknown };
    if (body?.url === undefined) return unpackPlugin(body);
    if (Object.keys(body).some(key => key !== 'url')) throw new ApiFailure(400, 'invalid-plugin-package');
    return fetchPluginPackage(body.url, AbortSignal.any([abort.signal, AbortSignal.timeout(20000)]));
  });
  app.post('/api/admin/plugins/:id/preview', async req => {
    const row = get((req.params as { id: string }).id, false);
    const current = JSON.parse(row.package) as WebsitePluginPackage;
    const p = await fetchPluginPackage(current.updateUrl, AbortSignal.any([abort.signal, AbortSignal.timeout(20000)]));
    if (p.id !== current.id) throw new ApiFailure(409, 'plugin-id-mismatch');
    return p;
  });
  app.get('/api/admin/plugins/:id/data', async (req, reply) => {
    const id = (req.params as { id: string }).id; get(id, false);
    return reply.header('Cache-Control', 'private, no-store').send(db.all('SELECT profile_id AS profileId,profiles.name AS profileName,length(CAST(value AS BLOB)) AS bytes,value FROM website_plugin_data JOIN profiles ON profiles.id=profile_id WHERE plugin_id=? ORDER BY profiles.name,profile_id', id).map(row => ({ ...row, value: JSON.parse(row.value) })));
  });
  app.post('/api/admin/plugins', { bodyLimit: 256 * 1024 }, async req => {
    const p = pluginPackage(req.body);
    if (!db.get('SELECT 1 FROM website_plugins WHERE id=?', p.id) && db.get('SELECT count(*) AS n FROM website_plugins')!.n >= pluginLimit) throw new ApiFailure(409, 'plugin-limit');
    db.run('INSERT INTO website_plugins VALUES(?,?,1) ON CONFLICT(id) DO UPDATE SET package=excluded.package', p.id, JSON.stringify(p));
    return metadata(get(p.id, false));
  });
  app.patch('/api/admin/plugins/:id', { schema: { body: { type: 'object', additionalProperties: false, required: ['enabled'], properties: { enabled: { type: 'boolean' } } } } }, async req => {
    const id = (req.params as { id: string }).id; get(id, false);
    db.run('UPDATE website_plugins SET enabled=? WHERE id=?', Number((req.body as { enabled: boolean }).enabled), id);
    return metadata(get(id, false));
  });
  app.delete('/api/admin/plugins/:id', async (req, reply) => { db.run('DELETE FROM website_plugins WHERE id=?', (req.params as { id: string }).id); return reply.code(204).send(); });
  for (const base of ['/api/plugins', '/api/plugin-runtime']) {
    app.post(`${base}/:id/history`, { bodyLimit:4096 }, async (req,reply) => {
      const row=get((req.params as {id:string}).id),p=JSON.parse(row.package) as WebsitePluginPackage;
      const body=req.body as {revision?:string;query?:import('@moa/shared').HistoryQuery};
      if(!body||typeof body!=='object'||Object.keys(body).some(k=>!['revision','query'].includes(k)))throw new ApiFailure(400,'invalid-history-query');
      if(body.revision!==hash(row.package))throw new ApiFailure(409,'plugin-updated');
      if(!p.permissions.includes('history.read'))throw new ApiFailure(403,'plugin-permission-denied');
      return reply.header('Cache-Control','private, no-store').send(history.list(req.moaProfile!,body.query));
    });
    app.post(`${base}/:id/watchlist`, { bodyLimit:4096 }, async (req,reply) => {
      const row=get((req.params as {id:string}).id),p=JSON.parse(row.package) as WebsitePluginPackage;
      const body=req.body as {revision?:string;query?:import('@moa/shared').WatchlistQuery};
      if(!body||typeof body!=='object'||Object.keys(body).some(k=>!['revision','query'].includes(k)))throw new ApiFailure(400,'invalid-watchlist-query');
      if(body.revision!==hash(row.package))throw new ApiFailure(409,'plugin-updated');
      if(!p.permissions.includes('watchlist.read'))throw new ApiFailure(403,'plugin-permission-denied');
      return reply.header('Cache-Control','private, no-store').send(watchlist.list(req.moaProfile!,body.query));
    });

    app.post(`${base}/:id/reviews`, {bodyLimit:4096}, async (req,reply) => {
      const body = req.body as {revision: string; mediaId: string; provider: ReviewProvider; selection?: string; translate?: boolean};
      const id = (req.params as {id: string}).id;
      if (!body || typeof body !== 'object' || Array.isArray(body) ||
          Object.keys(body).some(key => !['revision','mediaId','provider','selection','translate'].includes(key)) ||
          typeof body.revision !== 'string' || typeof body.mediaId !== 'string' || !body.mediaId || body.mediaId.length > 256 ||
          !['tmdb','anilist'].includes(body.provider) || (body.translate !== undefined && typeof body.translate !== 'boolean') ||
          (body.selection !== undefined && (typeof body.selection !== 'string' || !/^[1-9][0-9]{0,8}$/.test(body.selection) || body.provider !== 'anilist'))) {
        throw new ApiFailure(400,'invalid-review-request');
      }
      if (!reviewRuntime) throw new ApiFailure(503,'reviews-unavailable');
      const { reviews, pins } = reviewRuntime;
      const check = () => {
        const row = get(id), p = JSON.parse(row.package) as WebsitePluginPackage;
        if (body.revision !== hash(row.package)) throw new ApiFailure(409,'plugin-updated');
        if (!p.permissions.includes('reviews.read')) throw new ApiFailure(403,'plugin-permission-denied');
        pins.assertOwner(req.moaProfile!, req);
      };
      check();
      const translate = body.translate === true && req.moaAccount.permissions.includes('subtitles.translate');
      const result = await reviews.list(req.moaProfile!, body.mediaId, body.provider, body.selection, translate ? check : undefined);
      check();
      return reply.header('Cache-Control','private, no-store').send(result);
    });

    app.post(`${base}/:id/metadata/lookup`, {
      bodyLimit: 4096,
      preValidation: async req => {
        const body = req.body as any;
        if (typeof body?.revision !== 'string' || typeof body?.query?.title !== 'string' || !body.query.title.trim() || body.query.type !== undefined && typeof body.query.type !== 'string') throw new ApiFailure(400, 'invalid-metadata-query');
      },
      schema: { body: { type: 'object', additionalProperties: false, required: ['revision', 'query'], properties: {
        revision: { type: 'string', pattern: '^[a-f0-9]{32}$' },
        query: { type: 'object', additionalProperties: false, required: ['title'], properties: {
          title: { type: 'string', minLength: 1, maxLength: 200 }, type: { type: 'string', enum: ['anime', 'movie', 'series'] }
        } }
      } } }
    }, async (req, reply) => {
      const id = (req.params as { id: string }).id, body = req.body as { revision: string; query: import('@moa/shared').MetadataLookupQuery };
      const check = () => {
        const row = get(id), plugin = JSON.parse(row.package) as WebsitePluginPackage;
        if (body.revision !== hash(row.package)) throw new ApiFailure(409, 'plugin-updated');
        if (!plugin.permissions.includes('metadata.read')) throw new ApiFailure(403, 'plugin-permission-denied');
        if (!db.get('SELECT 1 FROM profiles WHERE id=? AND account_id=?', req.moaProfile!, req.moaAccount!.id)) throw new ApiFailure(401, 'profile-required');
      };
      check();
      if (!people) throw new ApiFailure(503, 'plugin-metadata-unavailable');
      const result = await people.lookup(req.moaProfile!, body.query);
      check();
      return reply.header('Cache-Control', 'private, no-store').send(result);
    });

    for (const action of ['credits','person','details'] as const) app.post(`${base}/:id/metadata/${action}`, {
      bodyLimit:4096,
      preValidation: async req => {
        // The app's general validator coerces scalar types; opaque identities must not be coerced.
        const b = req.body as any;
        if (typeof b?.revision !== 'string' || typeof b?.mediaId !== 'string' || action === 'person' && (typeof b?.person?.provider !== 'string' || typeof b?.person?.id !== 'string')) throw new ApiFailure(400,'invalid-request');
      },
      schema:{body:{type:'object',additionalProperties:false,required:['revision','mediaId',...(action === 'person' ? ['person'] : [])],properties:{
        revision:{type:'string',pattern:'^[a-f0-9]{32}$'}, mediaId:{type:'string',minLength:1,maxLength:256},
        ...(action === 'person' ? {person:{type:'object',additionalProperties:false,required:['provider','id'],properties:{provider:{type:'string',minLength:1,maxLength:64},id:{type:'string',minLength:1,maxLength:256}}}} : {})
      }}}
    }, async (req,reply) => {
      const id = (req.params as {id:string}).id, body = req.body as {revision:string;mediaId:string;person:{provider:string;id:string}};
      const check = () => {
        const row=get(id), p=JSON.parse(row.package) as WebsitePluginPackage;
        if (body.revision !== hash(row.package)) throw new ApiFailure(409,'plugin-updated');
        if (!p.permissions.includes('metadata.read')) throw new ApiFailure(403,'plugin-permission-denied');
      };
      check();
      if (!people) throw new ApiFailure(503,'plugin-metadata-unavailable');
      const result = action === 'credits' ? await people.credits(req.moaProfile!,body.mediaId) : action === 'details' ? await people.details(req.moaProfile!,body.mediaId) : await people.person(req.moaProfile!,body.mediaId,body.person);
      check();
      return reply.header('Cache-Control','private, no-store').send(result);
    });

    app.post(`${base}/:id/discovery/trending`, { bodyLimit: 4096, schema: { body: {
      type: 'object', additionalProperties: false, required: ['revision', 'query'], properties: {
        revision: { type: 'string', pattern: '^[a-f0-9]{32}$' },
        query: { type: 'object', additionalProperties: false, required: ['kind', 'window'], properties: {
          kind: { type: 'string', enum: ['movie', 'tv'] }, window: { type: 'string', enum: ['day', 'week'] }
        } }
      }
    } } }, async (req, reply) => {
      const id = (req.params as { id: string }).id;
      const body = req.body as { revision: string; query: import('@moa/shared').TrendingQuery };
      const check = () => {
        const row = get(id), p = JSON.parse(row.package) as WebsitePluginPackage;
        if (body.revision !== hash(row.package)) throw new ApiFailure(409, 'plugin-updated');
        if (!p.permissions.includes('discovery.read')) throw new ApiFailure(403, 'plugin-permission-denied');
      };
      check();
      if (!discovery) throw new ApiFailure(503, 'plugin-discovery-unavailable');
      const result = await discovery.trending(req.moaProfile!, body.query);
      check(); // Permission revocation or a package update during the provider request wins.
      return reply.header('Cache-Control', 'private, no-store').send(result);
    });
    app.post(`${base}/:id/discovery/schedule`, { bodyLimit: 4096, schema: { body: {
      type: 'object', additionalProperties: false, required: ['revision', 'query'], properties: {
        revision: { type: 'string', pattern: '^[a-f0-9]{32}$' },
        query: { type: 'object', additionalProperties: false, required: ['kind', 'date'], properties: {
          kind: { type: 'string', enum: ['movie', 'tv'] }, date: {type:'string',pattern:'^\\d{4}-\\d{2}-\\d{2}$'}
        } }
      }
    } } }, async (req, reply) => {
      const id = (req.params as { id: string }).id;
      const body = req.body as { revision: string; query: import('@moa/shared').ScheduleQuery };
      const check = () => {
        const row = get(id), p = JSON.parse(row.package) as WebsitePluginPackage;
        if (body.revision !== hash(row.package)) throw new ApiFailure(409, 'plugin-updated');
        if (!p.permissions.includes('schedule.read')) throw new ApiFailure(403, 'plugin-permission-denied');
      };
      check();
      if (!schedule) throw new ApiFailure(503, 'plugin-discovery-unavailable');
      const result = await schedule.list(req.moaProfile!, body.query);
      check(); // Permission revocation or a package update during the provider request wins.
      return reply.header('Cache-Control', 'private, no-store').send(result);
    });
    for(const endpoint of ['watchlist/news','discovery/boxoffice'] as const){
      app.post(`${base}/:id/${endpoint}`,{bodyLimit:4096,schema:{body:{type:'object',additionalProperties:false,required:['revision','query'],properties:{
        revision:{type:'string',pattern:'^[a-f0-9]{32}$'},query:endpoint==='watchlist/news'?{type:'object',additionalProperties:false}:{type:'object',additionalProperties:false,required:['period'],properties:{period:{type:'string',enum:['day','week']}}}
      }}}},async(req,reply)=>{
        const id=(req.params as {id:string}).id,body=req.body as {revision:string;query:{period:'day'|'week'}};
        const check=()=>{const row=get(id),p=JSON.parse(row.package) as WebsitePluginPackage;
          if(body.revision!==hash(row.package))throw new ApiFailure(409,'plugin-updated');
          const required=endpoint==='watchlist/news'?['watchlist.read','schedule.read']:['boxoffice.read'];
          if(required.some(x=>!p.permissions.includes(x as any)))throw new ApiFailure(403,'plugin-permission-denied');
        };check();
        if(endpoint==='watchlist/news'?!news:!boxoffice)throw new ApiFailure(503,'plugin-discovery-unavailable');
        const result=endpoint==='watchlist/news'?await news!.list(req.moaProfile!):await boxoffice!.list(req.moaProfile!,body.query.period);
        check();return reply.header('Cache-Control','private, no-store').send(result);
      });
    }
    app.post(`${base}/:id/storage`, { bodyLimit: 20 * 1024, schema: { body: { type: 'object', additionalProperties: false, required: ['revision'], properties: { revision: { type: 'string', pattern: '^[a-f0-9]{32}$' }, value: { type: 'object', maxProperties: 128 } } } } }, async req => {
      const id = (req.params as { id: string }).id, row = get(id), p = JSON.parse(row.package) as WebsitePluginPackage;
      const body = req.body as { revision: string; value?: Record<string, unknown> };
      if (body.revision !== hash(row.package)) throw new ApiFailure(409, 'plugin-updated');
      if (!p.permissions.includes('storage')) throw new ApiFailure(403, 'plugin-permission-denied');
      if (body.value !== undefined) {
        const value = JSON.stringify(body.value);
        if (Buffer.byteLength(value) > 16 * 1024) throw new ApiFailure(413, 'plugin-storage-too-large');
        db.run('INSERT INTO website_plugin_data VALUES(?,?,?) ON CONFLICT(plugin_id,profile_id) DO UPDATE SET value=excluded.value', id, req.moaProfile!, value);
      }
      return JSON.parse(db.get('SELECT value FROM website_plugin_data WHERE plugin_id=? AND profile_id=?', id, req.moaProfile!)?.value || '{}');
    });
    app.post(`${base}/:id/request`, { schema: { body: { type: 'object', additionalProperties: false, required: ['url', 'revision'], properties: { url: { type: 'string', maxLength: 2048 }, revision: { type: 'string', pattern: '^[a-f0-9]{32}$' } } } } }, async req => {
      const id = (req.params as { id: string }).id, row = get(id), p = JSON.parse(row.package) as WebsitePluginPackage;
      const { url: raw, revision } = req.body as { url: string; revision: string };
      if (hash(row.package) !== revision) throw new ApiFailure(409, 'plugin-updated');
      let url: URL;
      try { url = new URL(raw); } catch { throw new ApiFailure(400, 'plugin-url-invalid'); }
      if (url.username || url.password || !p.connect.includes(url.origin)) throw new ApiFailure(403, 'plugin-origin-denied');
      const key = `${req.moaProfile}:${id}`;
      if ((pending.get(key) ?? 0) >= 4 || activeRequests >= 16) throw new ApiFailure(429, 'plugin-busy');
      pending.set(key, (pending.get(key) ?? 0) + 1); activeRequests++;
      try {
        const image = imageCache && raw === url.href && /^https:\/\/image\.tmdb\.org\/t\/p\/(?:w\d+|original)\/[a-zA-Z0-9_-]+\.(jpg|png|webp)$/.exec(raw);
        const load = async () => {
          const result = await request({ url: url.href, method: 'GET', options: { timeout: 15, followRedirects: false } }, abort.signal, [], 4 * 1024 * 1024, undefined, false);
          if (result.statusCode < 200 || result.statusCode >= 300 || image && (result.statusCode !== 200 || !/^image\/(?:jpeg|png|webp)(?:;|$)/i.test(result.contentType))) throw new ApiFailure(502, 'plugin-fetch-failed');
          return Buffer.from(result.bytes);
        };
        // Reuse the shared image budget without changing the downloaded bytes.
        const bytes = image ? await imageCache!.get(`tmdb-${hash(raw)}.${image[1]}`, IMAGE_CACHE_TTL, load) : await load();
        if (hash(get(id).package) !== revision) throw new ApiFailure(409, 'plugin-updated');
        return { base64: bytes.toString('base64') };
      } catch (error) { if (error instanceof ApiFailure) throw error; throw new ApiFailure(502, 'plugin-fetch-failed'); }
      finally {
        const remaining = pending.get(key)! - 1;
        if (remaining) pending.set(key, remaining); else pending.delete(key);
        activeRequests--;
      }
    });
  }
}
