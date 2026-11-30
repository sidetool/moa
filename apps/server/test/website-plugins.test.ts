import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import { fetchPluginPackage, pluginCompatibility, pluginPackage, registerWebsitePlugins, unpackPlugin } from '../src/plugins/service.js';
import { Store } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { ImageCache, IMAGE_CACHE_TTL } from '../src/metadata/image-cache.js';
import { hash } from '../src/util.js';

const template = { ...JSON.parse(await readFile(new URL('../../../plugins/template/examples/subtitle-helper/manifest.json', import.meta.url), 'utf8')), html: '<p>Plugin test</p>' };

test('plugin TMDB images reuse the shared disk cache across refresh and restart without bypassing permissions', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'moa-plugin-images-')), directory = path.join(root, 'images'), db = new Store(root);
  const origin = 'https://image.tmdb.org', poster = `${origin}/t/p/w342/poster.jpg`, bytes = Buffer.from([255, 216, 255, 0, 1, 2]);
  const requests: string[] = [];
  let status = 200, contentType = 'image/jpeg', gate: Promise<void> | undefined, release = () => {}, revision = '';
  const transport: NonNullable<Parameters<typeof registerWebsitePlugins>[8]> = async (input, _signal, privateOrigins, maximum, proxy, redirects) => {
    requests.push(input.url);
    assert.deepEqual(input.options, { timeout: 15, followRedirects: false });
    assert.deepEqual(privateOrigins, []); assert.equal(maximum, 4 * 1024 * 1024); assert.equal(proxy, undefined); assert.equal(redirects, false);
    if (gate) await gate;
    return { bytes, statusCode: status, headers: {}, url: input.url, contentType };
  };
  const start = () => {
    const server = Fastify(), images = new ImageCache(directory);
    server.addHook('onRequest', async req => { req.moaProfile = String(req.headers['x-moa-profile'] || 'one'); });
    registerWebsitePlugins(server, db, undefined, undefined, undefined, undefined, undefined, undefined, transport, images);
    server.addHook('onClose', () => images.close());
    return server;
  };
  let app = start();
  const install = async (connect = [origin]) => {
    const response = await app.inject({ method: 'POST', url: '/api/admin/plugins', payload: { ...template, id: 'image-cache', connect } });
    assert.equal(response.statusCode, 200, response.body); revision = response.json().revision;
  };
  const call = (url = poster, profile = 'one', base = '/api/plugin-runtime') => Promise.resolve(app.inject({ method: 'POST', url: `${base}/image-cache/request`, headers: { 'x-moa-profile': profile }, payload: { revision, url } }));
  const received = (response: Awaited<ReturnType<typeof call>>) => {
    assert.equal(response.statusCode, 200, response.body); assert.deepEqual(response.json(), { base64: bytes.toString('base64') });
  };
  const entered = async (count: number) => {
    for (let attempt = 0; requests.length < count && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(requests.length, count);
  };
  try {
    await install();
    gate = new Promise(resolve => { release = resolve; });
    const simultaneous = Array.from({ length: 4 }, () => call());
    await entered(1); release(); await Promise.all(simultaneous.map(async response => received(await response))); gate = undefined;
    received(await call()); received(await call(poster, 'other', '/api/plugins')); assert.equal(requests.length, 1);
    assert.deepEqual(await readFile(path.join(directory, `tmdb-${hash(poster)}.jpg`)), bytes);
    await app.close(); app = start(); received(await call()); assert.equal(requests.length, 1);
    const expired = new Date(Date.now() - IMAGE_CACHE_TTL - 1000);
    await utimes(path.join(directory, `tmdb-${hash(poster)}.jpg`), expired, expired);
    received(await call()); assert.equal(requests.length, 2);
    for (const extension of ['png', 'webp']) {
      contentType = `image/${extension}`; const url = `${origin}/t/p/original/poster.${extension}`;
      received(await call(url)); received(await call(url));
    }
    assert.equal(requests.length, 4); contentType = 'image/jpeg';
    const cached = (await readdir(directory)).sort();
    for (const url of [`${poster}?v=1`, `${poster}#preview`, poster.replace(origin, `${origin}:443`), `${origin}/t/p/w342/poster.svg`, poster.replace('poster', '%70oster'), 'https://example.org/poster.jpg']) {
      await install([origin, 'https://example.org']); const before = requests.length;
      received(await call(url)); received(await call(url)); assert.equal(requests.length, before + 2);
    }
    assert.deepEqual((await readdir(directory)).sort(), cached);
    for (const url of [poster.replace('https://', 'https://user@'), poster.replace(origin, 'https://127.0.0.1'), poster.replace(origin, 'https://image.tmdb.org.evil.test'), poster.replace('https:', 'http:')]) {
      const before = requests.length; assert.equal((await call(url)).statusCode, 403); assert.equal(requests.length, before);
    }
    for (const failure of [{ status: 503, contentType: 'image/jpeg' }, { status: 206, contentType: 'image/jpeg' }, { status: 200, contentType: 'text/html' }]) {
      ({ status, contentType } = failure); const url = `${origin}/t/p/w342/failure-${status}-${contentType.replace('/', '-')}.jpg`, before = requests.length;
      assert.equal((await call(url)).statusCode, 502); assert.equal((await call(url)).statusCode, 502); assert.equal(requests.length, before + 2);
      assert.deepEqual((await readdir(directory)).sort(), cached);
      status = 200; contentType = 'image/jpeg'; received(await call(url)); received(await call(url)); assert.equal(requests.length, before + 3);
      await rm(path.join(directory, `tmdb-${hash(url)}.jpg`));
    }
    const before = requests.length;
    await install([]); assert.equal((await call()).statusCode, 403); assert.equal(requests.length, before);
    await install(); db.run("UPDATE website_plugins SET enabled=0 WHERE id='image-cache'"); assert.equal((await call()).statusCode, 404);
    db.run("UPDATE website_plugins SET enabled=1 WHERE id='image-cache'"); received(await call()); assert.equal(requests.length, before);
    gate = new Promise(resolve => { release = resolve; }); const revoked = call(`${origin}/t/p/w342/revoked.jpg`);
    await entered(before + 1); await install([]); release(); assert.equal((await revoked).statusCode, 409); gate = undefined;
  } finally { release(); await app.close(); db.close(); await rm(root, { recursive: true, force: true }); }
});

test('plugin fetches bound parallel work per profile and plugin, release slots, and honor revocation', async () => {
  const app = Fastify(), db = new Store(tmpdir(), new DatabaseSync(':memory:'));
  const waiting: Array<() => void> = [];
  const transport: NonNullable<Parameters<typeof registerWebsitePlugins>[8]> = async (input, signal, privateOrigins, maximum, proxy, redirects) => {
    assert.equal(input.method, 'GET'); assert.deepEqual(input.options, { timeout: 15, followRedirects: false });
    assert.deepEqual(privateOrigins, []); assert.equal(maximum, 4 * 1024 * 1024); assert.equal(proxy, undefined); assert.equal(redirects, false);
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(new Error('cancelled'));
      signal.addEventListener('abort', abort, { once: true });
      waiting.push(() => { signal.removeEventListener('abort', abort); resolve(); });
    });
    if (input.url.endsWith('/failure')) throw new Error('synthetic-network-failure');
    return { bytes: Buffer.from('poster'), statusCode: 200, headers: {}, url: input.url, contentType: 'image/jpeg' };
  };
  app.addHook('onRequest', async req => { req.moaProfile = String(req.headers['x-moa-profile']); });
  registerWebsitePlugins(app, db, undefined, undefined, undefined, undefined, undefined, undefined, transport);
  const versions: Record<string, string> = {};
  const install = async (id: string, connect = ['https://example.org']) => {
    const response = await app.inject({ method: 'POST', url: '/api/admin/plugins', payload: { ...template, id, connect } });
    assert.equal(response.statusCode, 200, response.body); versions[id] = response.json().revision;
  };
  const call = (profile = 'one', id = 'network-one', path = '/poster', base = '/api/plugin-runtime') => Promise.resolve(app.inject({
    method: 'POST', url: `${base}/${id}/request`, headers: { 'x-moa-profile': profile }, payload: { revision: versions[id], url: `https://example.org${path}` },
  }));
  const entered = async (count: number) => {
    for (let attempts = 0; waiting.length !== count && attempts < 100; attempts++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(waiting.length, count);
  };
  try {
    await install('network-one'); await install('network-two');
    const first = Array.from({ length: 4 }, (_, index) => call('one', 'network-one', '/poster', index % 2 ? '/api/plugins' : '/api/plugin-runtime'));
    await entered(4);
    assert.equal((await call()).statusCode, 429);
    const others = [['two', 'network-one'], ['one', 'network-two'], ['three', 'network-one']].flatMap(([profile, id]) => Array.from({ length: 4 }, () => call(profile, id)));
    await entered(16);
    assert.equal((await call('four')).statusCode, 429);
    waiting.shift()!(); assert.equal((await first[0]).statusCode, 200);
    const replacement = call('four'); await entered(16);
    waiting.splice(0).forEach(finish => finish());
    for (const response of await Promise.all([...first, ...others, replacement])) {
      assert.equal(response.statusCode, 200, response.body); assert.equal(Buffer.from(response.json().base64, 'base64').toString(), 'poster');
    }
    const failed = call('one', 'network-one', '/failure'); await entered(1); waiting.shift()!();
    assert.equal((await failed).statusCode, 502);
    const afterFailure = Array.from({ length: 4 }, () => call()); await entered(4); waiting.splice(0).forEach(finish => finish());
    assert.ok((await Promise.all(afterFailure)).every(response => response.statusCode === 200));
    const revoked = call(); await entered(1); await install('network-one', []); waiting.shift()!();
    assert.equal((await revoked).statusCode, 409);
    assert.equal((await call()).statusCode, 403);
    await install('network-one');
    const disabled = call(); await entered(1);
    await app.inject({ method: 'PATCH', url: '/api/admin/plugins/network-one', payload: { enabled: false } });
    waiting.shift()!(); assert.equal((await disabled).statusCode, 404);
    await app.inject({ method: 'PATCH', url: '/api/admin/plugins/network-one', payload: { enabled: true } });
    const restored = Array.from({ length: 4 }, () => call()); await entered(4); waiting.splice(0).forEach(finish => finish());
    assert.ok((await Promise.all(restored)).every(response => response.statusCode === 200));
  } finally { waiting.splice(0).forEach(finish => finish()); await app.close(); db.close(); }
});

test('plugin packages validate permissions, sizes, origins and API versions', () => {
  assert.deepEqual(pluginPackage(template), template);
  for (const patch of [{ apiVersion: 0 }, { id: '../x' }, { permissions: ['admin'] }, { permissions: ['player.context', 'player.context'] }, { placements: [] }, { connect: ['http://example.org'] }, { connect: ['https://example.org/path'] }, { connect: ['https://user:pass@example.org'] }, { html: 'x'.repeat(200 * 1024 + 1) }, { future: true }]) {
    assert.throws(() => pluginPackage({ ...template, ...patch }));
  }
  assert.doesNotThrow(() => pluginPackage({ ...template, connect: ['https://example.org'] }));
  assert.doesNotThrow(() => pluginPackage({ ...template, updateUrl: 'https://example.org/plugin.zip' }));
  for (const updateUrl of ['http://example.org/plugin.zip', 'file:///tmp/plugin.zip', 'https://user:pass@example.org/plugin.zip', 'https://example.org/plugin.zip#fragment', null, 1]) assert.throws(() => pluginPackage({ ...template, updateUrl }));
  const { html: _, ...manifest } = template;
  const script = { ...manifest, script: 'moa.on("ready", () => {});', placements: ['app', 'player'], permissions: ['app.context', 'app.navigate', 'ui', 'storage', 'notifications', 'player.control'], actions: [{ id: 'bookmark', label: '책갈피' }] };
  assert.deepEqual(pluginPackage(script), script);
  assert.deepEqual(pluginPackage({ ...script, placements: ['home'] }).placements, ['home']);
  assert.deepEqual(pluginPackage({ ...script, placements: ['app', 'home'] }).placements, ['app', 'home']);
  assert.throws(() => pluginPackage({ ...script, placements: ['homepage'] }));
  for (const patch of [{ html: '<p>Mixed</p>' }, { script: '' }, { script: '가'.repeat(70 * 1024) }, { actions: [{ id: 'bad/id', label: 'Bad' }] }, { actions: [{ id: 'valid', label: '' }] }, { actions: [{ id: 'one', label: 'One' }, { id: 'one', label: 'Two' }] }, { actions: Array.from({ length: 9 }, (_, i) => ({ id: `action-${i}`, label: 'Action' })) }]) assert.throws(() => pluginPackage({ ...script, ...patch }));
  assert.throws(() => pluginPackage({ ...template, actions: script.actions }));
  const hooked = { ...script, apiVersion: 2, placements: ['app', 'detail'], permissions: ['catalog.modify'], hooks: ['catalog.transform'], minMoaVersion: '1.2.0-beta.2' };
  assert.deepEqual(pluginPackage(hooked), hooked);
  for (const patch of [{ apiVersion: 1 }, { permissions: [] }, { hooks: ['server.exec'] }, { minMoaVersion: 'latest' }, { minMoaVersion: '1.2.0-01' }, { minMoaVersion: '01.2.0' }]) assert.throws(() => pluginPackage({ ...hooked, ...patch }));
  for (const current of ['1.2.0-beta.2', '1.2.0-beta.10', 'v1.2.0', '1.2.0+build.5', '1.3.0', '9007199254740993.0.0']) assert.equal(pluginCompatibility(pluginPackage(hooked), current).supported, true);
  for (const current of ['1.2.0-beta.1', '1.1.9', 'unknown', 'latest']) assert.equal(pluginCompatibility(pluginPackage(hooked), current).supported, false);
  assert.equal(pluginCompatibility(pluginPackage({ ...hooked, minMoaVersion: '1.2.0' }), '1.2.0-beta.10').supported, false);
  assert.equal(pluginCompatibility(pluginPackage({ ...template, apiVersion: 3 })).supported, false);
  assert.equal(pluginCompatibility(pluginPackage({ ...hooked, minMoaVersion: '9007199254740993.0.0' }), '9007199254740992.0.0').supported, false);
  assert.equal(pluginCompatibility(pluginPackage({ ...hooked, minMoaVersion: '1.2.0-9007199254740993' }), '1.2.0-9007199254740992').supported, false);
  assert.equal(pluginCompatibility(pluginPackage({ ...hooked, minMoaVersion: '1.2.0+build.1' }), '1.2.0+build.2').supported, true);
});

test('metadata lookup examples require a host that provides the API', async () => {
  for (const folder of ['anime-schedule', 'template/examples/page-notes']) {
    const directory = new URL(`../../../plugins/${folder}/`, import.meta.url);
    const manifest = JSON.parse(await readFile(new URL('manifest.json', directory), 'utf8'));
    const plugin = pluginPackage({ ...manifest, script: await readFile(new URL('plugin.js', directory), 'utf8') });
    assert.equal(pluginCompatibility(plugin, '0.1.2').supported, false, folder);
    assert.equal(pluginCompatibility(plugin, '0.1.3-beta.1').supported, true, folder);
  }
});

test('whole plugin folders and ZIPs select their root manifest and reject unsafe or incomplete packages', async () => {
  const { html, ...manifest } = template;
  const files = [{ name: 'root/manifest.json', content: '\uFEFF' + JSON.stringify(manifest) }, { name: 'root/index.html', content: html }, { name: 'root/examples/manifest.json', content: JSON.stringify({ ...manifest, id: 'example' }) }, { name: 'root/examples/index.html', content: '<p>Example</p>' }];
  assert.deepEqual(await unpackPlugin({ files }), template);
  assert.deepEqual(await unpackPlugin({ files: [{ name: 'old.moa-plugin.json', content: JSON.stringify(template) }] }), template);
  const script = files.slice(0, 2).map(file => file.name.endsWith('index.html') ? { name: 'root/plugin.js', content: 'moa.on("ready", () => {});' } : file);
  assert.equal((await unpackPlugin({ files: script })).script, script[1].content);
  for (const invalid of [null, {}, { files: [] }, { files: [files[0]] }, { files: [files[1]] }, { files: [...files, files[0]] }, { files: [...files, { name: 'root/plugin.js', content: 'void 0;' }] }, { files: [{ name: '../manifest.json', content: '{}' }] }, { files: [{ name: 'manifest.json', content: '{' }] }, { files: [{ name: 'plugin.moa-plugin.json', content: 'null' }] }, { files: [{ ...files[0], content: 'x'.repeat(256 * 1024 + 1) }] }, { archive: '!!!!' }, { archive: Buffer.from('not zip').toString('base64') }]) await assert.rejects(unpackPlugin(invalid));
  const directory = await mkdtemp(path.join(tmpdir(), 'moa-plugin-package-'));
  try {
    for (const file of files) { await mkdir(path.dirname(path.join(directory, file.name)), { recursive: true }); await writeFile(path.join(directory, file.name), file.content); }
    await writeFile(path.join(directory, 'root/README.md'), 'Package documentation');
    const archive = (...names: string[]) => { const output = path.join(directory, 'test.zip'); execFileSync('bsdtar', ['-cf', output, '--format', 'zip', '-C', directory, ...names]); return readFileSync(output); };
    const zip = archive('root');
    assert.deepEqual(await unpackPlugin({ archive: zip.toString('base64') }), template);
    await mkdir(path.join(directory, '__MACOSX/root'), { recursive: true });
    await writeFile(path.join(directory, '__MACOSX/root/._manifest.json'), 'Finder metadata');
    assert.deepEqual(await unpackPlugin({ archive: archive('root', '__MACOSX').toString('base64') }), template);
    await assert.rejects(unpackPlugin({ archive: archive('root/manifest.json').toString('base64') }), { error: 'plugin-entry-missing' });
    await assert.rejects(unpackPlugin({ archive: archive('root/manifest.json', 'root/manifest.json', 'root/index.html').toString('base64') }));
    await assert.rejects(unpackPlugin({ archive: Buffer.from(zip.toString('latin1').replaceAll('root/', '../x/'), 'latin1').toString('base64') }));
    await symlink('index.html', path.join(directory, 'root/link.html'));
    await assert.rejects(unpackPlugin({ archive: archive('root').toString('base64') }));
    const templateRoot = new URL('../../../plugins/template/', import.meta.url).pathname;
    execFileSync(process.execPath, [path.join(templateRoot, 'build.mjs')]);
    const built = await unpackPlugin({ archive: (await readFile(path.join(templateRoot, 'dist/playback-bookmark.zip'))).toString('base64') });
    assert.equal(built.id, 'playback-bookmark');
    assert.equal(built.script, await readFile(path.join(templateRoot, 'plugin.js'), 'utf8'));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('plugin update links fetch bounded packages, preserve the source and reject unsafe redirects', async () => {
  const requests: string[] = [];
  const request: Parameters<typeof fetchPluginPackage>[2] = async (input, _signal, privateOrigins, maximum, _proxy, followRedirects) => {
    requests.push(input.url);
    assert.deepEqual(privateOrigins, []);
    assert.equal(maximum, 4 * 1024 * 1024);
    assert.equal(followRedirects, false);
    return { bytes: Buffer.from(JSON.stringify(template)), statusCode: requests.length === 1 ? 302 : 200, headers: requests.length === 1 ? { location: '/download/plugin.json' } : {}, url: input.url, contentType: 'application/json' };
  };
  const result = await fetchPluginPackage('https://example.org/latest', AbortSignal.timeout(1000), request);
  assert.deepEqual(requests, ['https://example.org/latest', 'https://example.org/download/plugin.json']);
  assert.deepEqual(result, { ...template, updateUrl: 'https://example.org/latest' });
  const directory = await mkdtemp(path.join(tmpdir(), 'moa-plugin-link-'));
  try {
    await writeFile(path.join(directory, 'package.moa-plugin.json'), JSON.stringify(template));
    execFileSync('bsdtar', ['-cf', path.join(directory, 'plugin.zip'), '--format', 'zip', '-C', directory, 'package.moa-plugin.json']);
    const bytes = await readFile(path.join(directory, 'plugin.zip'));
    const zipped = await fetchPluginPackage('https://example.org/plugin.zip', AbortSignal.timeout(1000), async input => ({ bytes, statusCode: 200, headers: {}, url: input.url, contentType: 'application/zip' }));
    assert.equal(zipped.id, template.id);
    assert.equal(zipped.updateUrl, 'https://example.org/plugin.zip');
  } finally { await rm(directory, { recursive: true, force: true }); }
  for (const location of ['http://example.org/plain.zip', 'https://user:pass@example.org/plugin.zip']) {
    await assert.rejects(fetchPluginPackage('https://example.org/latest', AbortSignal.timeout(1000), async input => ({ bytes: Buffer.alloc(0), statusCode: 302, headers: { location }, url: input.url, contentType: '' })), { error: 'plugin-url-invalid' });
  }
  await assert.rejects(fetchPluginPackage('https://127.0.0.1/plugin.zip', AbortSignal.timeout(1000)), { error: 'plugin-fetch-failed' });
  await assert.rejects(fetchPluginPackage('https://example.org/latest', AbortSignal.timeout(1000), async input => ({ bytes: Buffer.alloc(4 * 1024 * 1024 + 1), statusCode: 200, headers: {}, url: input.url, contentType: '' })), { error: 'plugin-package-too-large' });
});

test('script plugin storage enforces permission, revision, profile boundaries, size and deletion', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'moa-plugin-storage-'));
  let env = await buildApp({ dataDir: directory, mediaRoot: directory, requireAccount: true }, false);
  const admin = { 'x-moa-account': 'owner', 'x-moa-role': 'admin' }, viewer = { 'x-moa-account': 'viewer', 'x-moa-role': 'admin' };
  const { html: _, ...manifest } = template;
  const script = { ...manifest, script: 'moa.on("ready", () => {});', permissions: ['storage'], actions: [{ id: 'mark', label: '책갈피' }] };
  try {
    const profiles = [];
    for (const name of ['First', 'Second']) profiles.push((await env.app.inject({ method: 'POST', url: '/api/profiles', headers: viewer, payload: { name } })).json());
    const headers = profiles.map(profile => ({ ...viewer, 'x-moa-profile': profile.id }));
    const endpoint = `/api/plugins/${script.id}/storage`;
    const install = async (payload: object) => (await env.app.inject({ method: 'POST', url: '/api/admin/plugins', headers: admin, payload })).json();
    let revision = (await install(script)).revision;
    const storage = (profile: number, value?: unknown, version = revision) => env.app.inject({ method: 'POST', url: endpoint, headers: headers[profile], payload: { revision: version, ...(value === undefined ? {} : { value }) } });
    const listing = (await env.app.inject({ url: '/api/plugins', headers: headers[0] })).json().find((p: { id: string }) => p.id === script.id);
    assert.equal(listing.kind, 'script'); assert.equal(listing.script, undefined); assert.deepEqual(listing.actions, script.actions);
    assert.deepEqual((await storage(0)).json(), {});
    assert.deepEqual((await storage(0, { position: 42, name: '첫 프로필' })).json(), { position: 42, name: '첫 프로필' });
    assert.deepEqual((await storage(1)).json(), {});
    assert.deepEqual((await storage(1, { position: 7 })).json(), { position: 7 });
    assert.deepEqual((await storage(0)).json(), { position: 42, name: '첫 프로필' });
    const storedData = await env.app.inject({ url: `/api/admin/plugins/${script.id}/data`, headers: admin });
    assert.equal(storedData.statusCode, 200);
    assert.equal(storedData.headers['cache-control'], 'private, no-store');
    assert.deepEqual(storedData.json(), [
      { profileId: profiles[0].id, profileName: 'First', bytes: Buffer.byteLength(JSON.stringify({ position: 42, name: '첫 프로필' })), value: { position: 42, name: '첫 프로필' } },
      { profileId: profiles[1].id, profileName: 'Second', bytes: Buffer.byteLength(JSON.stringify({ position: 7 })), value: { position: 7 } },
    ]);
    const savedListing = (await env.app.inject({ url: '/api/plugins', headers: headers[0] })).json().find((p: { id: string }) => p.id === script.id);
    assert.deepEqual(savedListing.storage, { profiles: 2, bytes: storedData.json().reduce((sum: number, row: { bytes: number }) => sum + row.bytes, 0) });
    assert.equal((await env.app.inject({ url: `/api/admin/plugins/${script.id}/data`, headers: { 'x-moa-account': 'member', 'x-moa-role': 'member' } })).statusCode, 403);
    assert.equal((await env.app.inject({ method: 'POST', url: endpoint, headers: viewer, payload: { revision } })).statusCode, 401);
    assert.equal((await env.app.inject({ method: 'POST', url: endpoint, headers: { ...admin, 'x-moa-profile': profiles[0].id }, payload: { revision } })).statusCode, 401);
    assert.equal((await storage(0, { text: '가'.repeat(5500) })).statusCode, 413);
    assert.equal((await storage(0, Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`k${i}`, i])))).statusCode, 400);
    for (const value of [null, [], 'text']) assert.equal((await storage(0, value)).statusCode, 400);
    const previous = revision;
    revision = (await install({ ...script, version: '1.0.1' })).revision;
    assert.equal((await storage(0, { overwritten: true }, previous)).statusCode, 409);
    assert.deepEqual((await storage(0)).json(), { position: 42, name: '첫 프로필' });
    revision = (await install({ ...script, permissions: [] })).revision;
    assert.equal((await storage(0)).statusCode, 403);
    assert.equal((await storage(0, {})).statusCode, 403);
    revision = (await install(script)).revision;
    await env.app.inject({ method: 'PATCH', url: `/api/admin/plugins/${script.id}`, headers: admin, payload: { enabled: false } });
    assert.equal((await storage(0)).statusCode, 404);
    await env.app.inject({ method: 'PATCH', url: `/api/admin/plugins/${script.id}`, headers: admin, payload: { enabled: true } });
    await env.app.close(); env = await buildApp({ dataDir: directory, mediaRoot: directory, requireAccount: true }, false);
    assert.deepEqual((await storage(0)).json(), { position: 42, name: '첫 프로필' });
    await env.app.inject({ method: 'DELETE', url: `/api/profiles/${profiles[0].id}`, headers: viewer });
    assert.equal(env.db.get('SELECT count(*) AS n FROM website_plugin_data')!.n, 1);
    assert.deepEqual((await storage(1)).json(), { position: 7 });
    await env.app.inject({ method: 'DELETE', url: `/api/admin/plugins/${script.id}`, headers: admin });
    assert.equal(env.db.get('SELECT count(*) AS n FROM website_plugin_data')!.n, 0);
    assert.equal((await storage(1)).statusCode, 404);
  } finally { await env.app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('plugin installation persists, admin controls are protected and network access is limited', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'moa-plugin-'));
  let env = await buildApp({ dataDir: directory, mediaRoot: directory, requireAccount: true }, false);
  const admin = { 'x-moa-account': 'owner', 'x-moa-role': 'admin' }, member = { 'x-moa-account': 'member', 'x-moa-role': 'member' };
  try {
    const p = (await env.app.inject({ method: 'POST', url: '/api/profiles', headers: admin, payload: { name: 'Admin' } })).json();
    const memberProfile = (await env.app.inject({ method: 'POST', url: '/api/profiles', headers: member, payload: { name: 'Member' } })).json();
    const runtimeHeaders = { ...member, 'x-moa-profile': memberProfile.id };
    const profile = { ...admin, 'x-moa-profile': p.id };
    assert.equal((await env.app.inject({ method: 'POST', url: '/api/admin/plugins', headers: member, payload: template })).statusCode, 403);
    const preview = { files: [{ name: 'package.moa-plugin.json', content: JSON.stringify(template) }] };
    assert.equal((await env.app.inject({ method: 'POST', url: '/api/admin/plugins/preview', headers: member, payload: preview })).statusCode, 403);
    assert.equal((await env.app.inject({ method: 'POST', url: '/api/admin/plugins/preview', headers: admin, payload: { url: 'http://example.org/plugin.zip' } })).statusCode, 400);
    assert.equal((await env.app.inject({ method: 'POST', url: '/api/admin/plugins/preview', headers: admin, payload: { url: 'https://example.org/plugin.zip', files: [] } })).statusCode, 400);
    assert.deepEqual((await env.app.inject({ method: 'POST', url: '/api/admin/plugins/preview', headers: admin, payload: preview })).json(), template);
    assert.equal(env.db.get('SELECT * FROM website_plugins WHERE id=?', template.id), undefined);
    assert.equal((await env.app.inject({ method: 'POST', url: '/api/admin/plugins', payload: template })).statusCode, 401);
    assert.equal((await env.app.inject({ method: 'POST', url: '/api/admin/plugins', headers: admin, payload: template })).statusCode, 200);
    assert.equal((await env.app.inject({ method: 'POST', url: `/api/admin/plugins/${template.id}/preview`, headers: member })).statusCode, 403);
    assert.equal((await env.app.inject({ method: 'POST', url: `/api/admin/plugins/${template.id}/preview`, headers: admin })).statusCode, 400);
    assert.equal((await env.app.inject({ url: '/api/plugins', headers: member })).statusCode, 403);
    const installedPlugin = async () => (await env.app.inject({ url: '/api/plugins', headers: profile })).json().find((p: { id: string }) => p.id === template.id);
    const listing = await installedPlugin();
    assert.equal(listing.id, template.id); assert.equal(listing.html, undefined);
    const runtime = await env.app.inject({ url: '/api/plugin-runtime', headers: runtimeHeaders });
    assert.equal(runtime.statusCode, 200, runtime.body);
    assert.equal(runtime.json()[0].id, template.id);
    for (const field of ['version', 'description', 'connect', 'minMoaVersion', 'compatibility', 'html']) assert.equal(runtime.json()[0][field], undefined);
    assert.equal((await env.app.inject({ url: `/api/plugin-runtime/${template.id}`, headers: runtimeHeaders })).json().html, template.html);
    assert.equal((await env.app.inject({ method: 'POST', url: `/api/plugin-runtime/${template.id}/storage`, headers: runtimeHeaders, payload: { revision: listing.revision, value: {} } })).statusCode, 403);
    const endpoint = `/api/plugins/${template.id}`;
    for (const url of ['/api/plugins', endpoint]) assert.equal((await env.app.inject({ url, headers: member })).statusCode, 403);
    for (const url of [endpoint + '/storage', endpoint + '/request']) assert.equal((await env.app.inject({ method: 'POST', url, headers: member, payload: {} })).statusCode, 403);
    let revision = listing.revision;
    assert.equal((await env.app.inject({ url: endpoint, headers: profile })).json().html, template.html);
    assert.equal((await env.app.inject({ method: 'POST', url: endpoint + '/request', headers: profile, payload: { url: 'https://example.org/file.srt', revision } })).statusCode, 403);
    await env.app.inject({ method: 'POST', url: '/api/admin/plugins', headers: admin, payload: { ...template, connect: ['https://127.0.0.1'] } });
    assert.equal((await env.app.inject({ method: 'POST', url: endpoint + '/request', headers: profile, payload: { url: 'https://127.0.0.1/file.srt', revision } })).statusCode, 409);
    revision = (await env.app.inject({ url: endpoint, headers: profile })).json().revision;
    assert.equal((await env.app.inject({ method: 'POST', url: endpoint + '/request', headers: profile, payload: { url: 'https://127.0.0.1/file.srt', revision } })).statusCode, 502);
    assert.equal((await env.app.inject({ method: 'POST', url: endpoint + '/request', headers: profile, payload: { url: 'https://127.0.0.1/file.srt', method: 'POST' } })).statusCode, 400);
    assert.equal((await env.app.inject({ method: 'PATCH', url: `/api/admin/plugins/${template.id}`, headers: member, payload: { enabled: false } })).statusCode, 403);
    await env.app.inject({ method: 'PATCH', url: `/api/admin/plugins/${template.id}`, headers: admin, payload: { enabled: false } });
    await env.app.inject({ method: 'POST', url: '/api/admin/plugins', headers: admin, payload: { ...template, version: '1.0.1' } });
    assert.equal((await env.app.inject({ url: endpoint, headers: profile })).statusCode, 404);
    assert.deepEqual((await env.app.inject({ url: '/api/plugin-runtime', headers: runtimeHeaders })).json(), []);
    assert.equal((await installedPlugin()).enabled, false);
    await env.app.close();
    env = await buildApp({ dataDir: directory, mediaRoot: directory, requireAccount: true }, false);
    const saved = env.db.get('SELECT * FROM website_plugins WHERE id=?', template.id)!;
    assert.equal(JSON.parse(saved.package).version, '1.0.1'); assert.equal(saved.enabled, 0);
    await env.app.inject({ method: 'PATCH', url: `/api/admin/plugins/${template.id}`, headers: admin, payload: { enabled: true } });
    assert.equal((await env.app.inject({ url: endpoint, headers: profile })).statusCode, 200);
    await env.app.inject({ method: 'POST', url: '/api/admin/plugins', headers: admin, payload: { ...template, apiVersion: 3 } });
    const future = await installedPlugin();
    assert.equal(future.compatibility.supported, false);
    assert.equal(future.compatibility.apiVersion, 2);
    assert.deepEqual((await env.app.inject({ url: '/api/plugin-runtime', headers: runtimeHeaders })).json(), []);
    assert.equal((await env.app.inject({ url: `/api/plugin-runtime/${template.id}`, headers: runtimeHeaders })).statusCode, 409);
    await env.app.inject({ method: 'DELETE', url: `/api/admin/plugins/${template.id}`, headers: admin });
    assert.equal((await env.app.inject({ url: endpoint, headers: profile })).statusCode, 404);
  } finally { await env.app.close(); await rm(directory, { recursive: true, force: true }); }
});
