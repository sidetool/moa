import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { SourceDocuments, type DocumentContext } from '../src/sources/documents.js';
import type { CompatibilityHttpInput, compatibilityHttp } from '../src/sources/extensions/http.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SourceBrowser } from '../src/sources/browser.js';
import { Sources } from '../src/sources/service.js';
import { invokeMangayomi } from '../src/sources/extensions/runtime.js';
import { Catalog } from '../src/catalog/service.js';
import { Store } from '../src/db.js';
import { SourceSessions } from '../src/sources/session.js';

type Response = Awaited<ReturnType<typeof compatibilityHttp>>;
const request = { url: 'https://fixture.test/work?id=1', headers: { 'Accept-Language': 'ko' } };
const detail = { account: 'a', profile: 'p', version: 'v1', seed: true };
const video = { ...detail, seed: false };
const signal = new AbortController().signal;
function response(text = 'document', extra: Partial<Response> = {}): Response {
  return { url: request.url, bytes: Buffer.from(text), statusCode: 200, contentType: 'text/html',
    headers: { 'cache-control': 'public, max-age=60', vary: 'Accept-Language' }, ...extra };
}
function fixture(t: TestContext, limits?: ConstructorParameters<typeof SourceDocuments>[0]) {
  const docs = new SourceDocuments(limits);
  t.after(() => docs.clear());
  let calls = 0;
  const read = (context: DocumentContext = detail, input: CompatibilityHttpInput = request,
    load = async (n: number) => response(String(n)), source = 'source', proxy?: string, abort = signal) =>
    docs.request(source, proxy, context, input, abort, () => load(++calls));
  return { read, docs, count: () => calls };
}

test('detail hands off only an identical viewer, source generation, proxy and representation', async t => {
  const { read, count } = fixture(t);
  const first = await read();
  first.bytes.fill(0);
  first.headers.vary = '*';
  assert.equal((await read(video, { ...request, headers: { 'accept-language': 'ko' } })).bytes.toString(), '1');
  for (const context of [{ ...video, profile: 'other' }, { ...video, account: 'other' }, { ...video, version: 'v2' }]) await read(context);
  await read(video, request, undefined, 'another');
  await read(video, request, undefined, 'source', 'socks5://proxy.test:1080');
  await read(video, { ...request, headers: { 'Accept-Language': 'en' } });
  await read(video, { ...request, headers: {} });
  await read(video, { ...request, options: { followRedirects: false } });
  await read(video, { ...request, url: request.url + '0' });
  assert.equal(count(), 10);
  assert.equal((await read(video)).bytes.toString(), '1');
});

test('credentialed, conditional and non-GET requests bypass the broker cache on both paths', async t => {
  const { read, count } = fixture(t);
  for (const input of [
    { method: 'POST' }, { method: 'HEAD' }, { body: '' }, { headers: { Cookie: '' } },
    { headers: { AUTHORIZATION: 'Bearer synthetic' } }, { headers: { 'Proxy-Authorization': 'credential' } },
    { headers: { 'X-Fixture-Secret': 'credential' } }, { headers: { Range: 'bytes=0-10' } },
    { headers: { 'If-None-Match': '"v1"' } }, { headers: { 'Cache-Control': 'no-cache' } },
    { url: 'https://fixture.test/?signature=abc' }, { url: 'https://u:p@fixture.test/' },
    { options: { browserSession: { url: request.url } } },
  ]) {
    const start = count();
    await read(detail, { ...request, ...input });
    await read(video, { ...request, ...input });
    assert.equal(count() - start, 2);
  }
});

test('disallowed responses never reach concurrent followers or later readers', async t => {
  const headers = (h: Response['headers']) => ({ headers: { 'cache-control': 'public,max-age=5', ...h } });
  for (const extra of [
    headers({ 'set-cookie': ['id=x'] }), headers({ 'set-cookie2': 'id=x' }),
    ...['no-store', 'Private', 'no-cache', 'max-age=0', 'max-age=2,max-age=3', 'public, max-age=5, s-maxage=0'].map(value => headers({ 'cache-control': value })),
    headers({ 'www-authenticate': 'Bearer' }), headers({ 'cf-mitigated': 'challenge' }), headers({ vary: '*' }), headers({ vary: 'Cookie' }), headers({ pragma: 'no-cache' }), headers({ age: '5' }),
    headers({ date: 'Thu, 01 Jan 1970 00:00:00 GMT' }), { headers: {} },
    { headers: { expires: 'Thu, 01 Jan 1970 00:00:00 GMT' } },
    { statusCode: 403 }, { statusCode: 500 }, { statusCode: 206 }, { statusCode: 302 },
    { redirected: true }, { contentType: 'video/mp4' }, { bytes: Buffer.alloc(512 * 1024 + 1) },
  ]) {
    const { read, count } = fixture(t);
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const first = read(detail, request, async () => { await gate; return response('owner', extra); });
    const next = read(video);
    release();
    await first;
    assert.equal((await next).bytes.toString(), '2');
    await read(video);
    assert.equal(count(), 3);
  }
});

test('overlapping requests share only a successful seed; cancellation and clear isolate other readers', async t => {
  const { read, docs, count } = fixture(t);
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const owner = read(detail, request, async () => { await gate; return response('shared'); });
  const follower = read(video);
  const cancel = new AbortController();
  const cancelled = read(video, request, undefined, 'source', undefined, cancel.signal);
  cancel.abort();
  await assert.rejects(cancelled);
  release();
  for (const result of await Promise.all([owner, follower])) assert.equal(result.bytes.toString(), 'shared');
  assert.equal(count(), 1);
  docs.clear('source');
  let finish!: () => void;
  const inFlight = read(detail, request, async () => {
    await new Promise<void>(r => { finish = r; });
    return response('old');
  });
  const waiter = read(video);
  docs.clear('source');
  assert.equal((await waiter).bytes.toString(), '3');
  await read();
  finish();
  assert.equal((await inFlight).bytes.toString(), 'old');
  assert.equal((await read(video)).bytes.toString(), '4');
  docs.clear();
  const failed = read(detail, request, async () => { throw new Error('source_connection_failed'); });
  const retry = read(video);
  await assert.rejects(failed, /source_connection_failed/);
  assert.equal((await retry).bytes.toString(), '6');
});

test('entries expire without another request and respect aggregate byte and count limits', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { read, count } = fixture(t, { ttl: 30, body: 512, bytes: 650, entries: 2 });
  const one = { url: 'https://fixture.test/1' }, two = { url: 'https://fixture.test/2' }, three = { url: 'https://fixture.test/3' };
  await read(detail, one);
  await read(detail, two);
  await read(detail, three);
  await read(video, one);
  await read(video, three);
  assert.equal(count(), 4);
  await read(detail, one, async () => response('x'.repeat(400)));
  await read(video, three);
  assert.equal(count(), 6);
  t.mock.timers.tick(31);
  await read(video, one);
  assert.equal(count(), 7);
});

test('browser injection and sanitized Set-Cookie stay outside sharing, including across capture and clear', async t => {
  let calls = 0;
  const sent: CompatibilityHttpInput[] = [];
  const sessions = new SourceSessions(async () => { throw new Error('unexpected authentication'); }, async input => {
    sent.push(input);
    return response(String(++calls), input.options?.browserSession ? { headers: { 'cache-control': 'public', 'set-cookie': ['id=two; Path=/; Secure'] } } : {});
  });
  t.after(() => sessions.close());
  const capture = () => sessions.capture('source', undefined, request.url, { engine: 'fixture', userAgent: 'fixture',
    cookies: [{ name: 'id', value: 'one', domain: 'fixture.test', path: '/', secure: true, httpOnly: true, expires: -1 }] });
  const read = (context: DocumentContext, input: CompatibilityHttpInput = request) =>
    sessions.request('source', undefined, input, signal, undefined, context);
  await read(detail);
  capture();
  assert.equal((await read(video)).bytes.toString(), '2');
  await read(detail);
  const opted = { ...request, options: { browserSession: { url: request.url } } };
  assert.equal((await read(detail, opted)).headers['set-cookie'], undefined);
  await read(video, opted);
  assert.deepEqual(sent.slice(-2).map(s => s.headers?.cookie), ['id=one', 'id=two']);
  assert.equal((await read(video)).bytes.toString(), '6');
  await read(detail);
  sessions.clear('source');
  assert.equal((await read(video)).bytes.toString(), '8');
});

test('independent detail and video guests reuse the document and obtain new playback approvals', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'moa-source-doc-'));
  const db = new Store(dir);
  let documents = 0, approvals = 0;
  const transport: typeof compatibilityHttp = async input => {
    if (input.url === 'https://fixture.test/work') return response(String(++documents));
    assert.equal(input.url, 'https://fixture.test/approve');
    return response('https://fixture.test/video-' + ++approvals);
  };
  const browser = new SourceBrowser({});
  // Replace the wire transport only. Service dispatch, browser policy and QuickJS use the host implementation.
  Object.assign(browser.sessions, { transport });
  const sources = new Sources(db, new Catalog(db), invocation => invokeMangayomi(invocation, transport),
    undefined, undefined, undefined, browser);
  t.after(async () => { await sources.close(); db.close(); await rm(dir, { recursive: true, force: true }); });
  const entry = JSON.stringify({ id: 'fixture', name: 'Fixture', version: '1', baseUrl: 'https://fixture.test', format: 'mangayomi-js' });
  const guest = `class DefaultExtension extends MProvider {
    async getPopular() { return {list:[{name:'Work',link:'/work'}],hasNextPage:false}; }
    async getDetail(url) {
      const client = new Client();
      const a = await client.get('https://fixture.test/work');
      const b = await client.get('https://fixture.test/work');
      return {name:a.body + b.body,link:url,chapters:[{name:'1',url:'/episode/1'}]};
    }
    async getVideoList() {
      const client = new Client();
      const doc = await client.get('https://fixture.test/work');
      const approval = await client.get('https://fixture.test/approve');
      return [{url:approval.body,quality:doc.body}];
    }
  }`;
  db.run('INSERT INTO source_entries(id,repository,entry,installed_entry,code,sha256,enabled) VALUES(?,?,?,?,?,?,1)',
    'source', 'https://repo.test', entry, entry, guest, 'fixture-digest');
  db.run('INSERT INTO profiles(id,name,color,kids,created_at) VALUES(?,?,?,?,?)', 'p', 'p', 'blue', 0, '2026');
  const media = (await sources.browse('source', 'p')).items[0].id;
  const viewer = { account: 'a', profile: 'p' };
  await sources.detail(media, false, 'interactive', viewer);
  const episode = db.get('SELECT id FROM episodes WHERE media_id=?', media)!.id;
  for (const n of [1, 2]) {
    const [stream] = await sources.videos(episode, viewer);
    assert.equal(stream.quality, '1');
    assert.equal(stream.url, 'https://fixture.test/video-' + n);
  }
  assert.deepEqual([documents, approvals], [1, 2]);
  assert.equal((await sources.videos(episode, { ...viewer, profile: 'other' }))[0].quality, '2');
  assert.equal((await sources.videos(episode))[0].quality, '3');
  // Old installations may not have a digest. The installed script still identifies the version.
  db.run("UPDATE source_entries SET sha256=NULL WHERE id='source'");
  sources.invalidate('source');
  db.run("DELETE FROM source_detail_observations WHERE media_id=?", media);
  await sources.detail(media, false, 'interactive', viewer);
  assert.equal((await sources.videos(episode, viewer))[0].quality, '4');
  await sources.detail(media, true);
  assert.equal((await sources.videos(episode, viewer))[0].quality, '7');
});
