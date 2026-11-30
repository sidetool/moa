import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildApp } from '../src/app.js';
import type { SubtitleTrack } from '@moa/shared';

test('saved uploads survive restart and preserve profile ownership; admins manage uploaded, AI and online subtitles', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'moa-subtitle-library-'));
  let server = await buildApp({ dataDir: directory, mediaRoot: directory }, false);
  const content = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000 line:20%\n저장 자막\n';
  try {
    const { app, db } = server;
    const owner = (await app.inject({ method: 'POST', url: '/api/profiles', payload: { name: '소유자' } })).json().id;
    const other = (await app.inject({ method: 'POST', url: '/api/profiles', payload: { name: '다른 프로필' } })).json().id;
    const member = { 'x-moa-account': 'member', 'x-moa-role': 'member' };
    const foreign = (await app.inject({ method: 'POST', url: '/api/profiles', headers: member, payload: { name: '다른 계정' } })).json().id;
    db.run("INSERT INTO media VALUES('m',NULL,'저장 작품','movie','{}','2026')");
    db.run("INSERT INTO episodes VALUES('e','m',1,1,'1화',600,NULL)");
    const payload = { episodeId: 'e', filename: '한글.vtt', data: Buffer.from(content).toString('base64') };
    const headers = { 'x-moa-profile': owner };
    const imported = await app.inject({ method: 'POST', url: '/api/subtitles/import', headers, payload });
    assert.equal(imported.statusCode, 200, imported.body);
    const [track] = imported.json();
    assert.equal(track.source, 'upload');
    assert.equal((await app.inject({ method: 'POST', url: '/api/subtitles/import', headers, payload })).json()[0].id, track.id);
    assert.equal((await app.inject({ url: track.url, headers })).body, content);
    assert.equal((await app.inject({ url: track.url, headers: { 'x-moa-profile': other } })).statusCode, 403);
    assert.equal((await app.inject({ url: track.url, headers: member })).statusCode, 403);
    assert.deepEqual((await app.inject({ url: '/api/episodes/e/subtitles/uploads', headers: { ...member, 'x-moa-profile': foreign } })).json(), []);
    assert.equal((await app.inject({ url: '/api/episodes/e/subtitles/uploads', headers })).json()[0].id, track.id);
    assert.equal((await app.inject({ method: 'POST', url: '/api/subtitles/import', headers, payload: { ...payload, episodeId: 'missing' } })).statusCode, 404);
    await app.close();
    server = await buildApp({ dataDir: directory, mediaRoot: directory }, false);
    assert.equal((await server.app.inject({ url: track.url, headers })).body, content);
    assert.equal((await server.app.inject({ url: '/api/episodes/e/subtitles/uploads', headers })).json()[0].id, track.id);
    server.db.run("INSERT INTO translation_cache(key,format,chunks,content,touched,complete) VALUES('translated','vtt','[]',?,?,1)", content, Date.now());
    server.db.run("INSERT INTO translated_subtitles(episode_id,cache_key,created_at) VALUES('e','translated',?)", Date.now());
    server.db.run("INSERT INTO media VALUES('m2',NULL,'다른 작품','anime','{}','2026')");
    server.db.run("INSERT INTO episodes VALUES('e2','m2',2,3,'귀환',600,NULL),('removed','m2',2,4,'삭제한 회차',600,NULL)");
    server.db.run("INSERT INTO translated_subtitles(episode_id,cache_key,created_at) VALUES('e2','translated',?)", Date.now());
    server.db.run("INSERT INTO translation_cache(key,format,chunks,content,touched,complete) VALUES('orphan','vtt','[]',?,?,1)", content, Date.now());
    server.db.run("INSERT INTO translated_subtitles(episode_id,cache_key,created_at) VALUES('removed','orphan',?)", Date.now());
    server.db.run("DELETE FROM episodes WHERE id='removed'");
    server.db.run("INSERT INTO online_subtitles VALUES('online','e','제작자','https://example.com/sub','vtt',?,'hash','token',?)", content, Date.now());
    const listing = await server.app.inject('/api/admin/subtitles');
    assert.equal(listing.statusCode, 200, listing.body);
    assert.equal(listing.json().length, 4);
    assert.equal(listing.json().find((row: any) => row.source === 'upload').profile, '소유자');
    const episode = { id: 'e', mediaId: 'm', season: 1, number: 1, title: '1화', mediaTitle: '저장 작품' };
    assert.deepEqual(listing.json().find((row: any) => row.source === 'upload').episodes, [episode]);
    assert.deepEqual(listing.json().find((row: any) => row.source === 'online').episodes, [episode]);
    assert.deepEqual(listing.json().find((row: any) => row.id === 'translated').episodes, [{ id: 'e2', mediaId: 'm2', season: 2, number: 3, title: '귀환', mediaTitle: '다른 작품' }, episode]);
    assert.deepEqual(listing.json().find((row: any) => row.id === 'orphan').episodes, []);
    for (const row of listing.json()) {
      const url = `/api/admin/subtitles/${row.source}/${row.id}`;
      assert.equal((await server.app.inject({ url: '/api/admin/subtitles', headers: member })).statusCode, 403);
      assert.equal((await server.app.inject({ url: `${url}/content`, headers: member })).statusCode, 403);
      assert.equal((await server.app.inject({ method: 'DELETE', url, headers: member })).statusCode, 403);
      assert.equal((await server.app.inject(`${url}/content`)).body, content);
      if (row.source === 'translation') {
        const work = (server.translations as unknown as { work: Map<string, unknown> }).work;
        work.set(row.id, {});
        assert.equal((await server.app.inject({ method: 'DELETE', url })).statusCode, 409);
        work.delete(row.id);
      }
      assert.equal((await server.app.inject({ method: 'DELETE', url })).statusCode, 204);
      assert.equal((await server.app.inject(`${url}/content`)).statusCode, 404);
    }
    assert.equal((await server.app.inject(track.url)).statusCode, 404);
    assert.equal(server.db.get('SELECT count(*) AS n FROM translated_subtitles')!.n, 0);
    assert.equal(server.db.get('SELECT count(*) AS n FROM online_subtitles')!.n, 0);
    assert.deepEqual((await server.app.inject('/api/admin/subtitles')).json(), []);
    const again = (await server.app.inject({ method: 'POST', url: '/api/subtitles/import', headers, payload })).json()[0];
    await server.app.inject({ method: 'DELETE', url: `/api/profiles/${owner}` });
    assert.equal((await server.app.inject(again.url)).statusCode, 404);
  } finally { await server.app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('grouped episodes reuse saved tracks and profile subtitle choices across devices and restarts', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'moa-subtitle-groups-'));
  const services = { tmdb: { token: '', key: '' }, aniSkip: { async lookup() { return { match: null, intervals: [], markers: null }; } } };
  let server = await buildApp({ dataDir: directory, mediaRoot: directory }, false, services);
  const content = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n공유 자막\n';
  try {
    const { app, db } = server;
    const owner = (await app.inject({ method: 'POST', url: '/api/profiles', payload: { name: '시청자' } })).json().id;
    const other = (await app.inject({ method: 'POST', url: '/api/profiles', payload: { name: '다른 시청자' } })).json().id;
    const headers = { 'x-moa-profile': owner };
    db.run("INSERT INTO media VALUES('a',NULL,'원본 작품','anime','{}','2026'),('b',NULL,'묶은 작품','anime','{}','2026'),('c',NULL,'별개 작품','anime','{}','2026')");
    db.run("INSERT INTO episodes VALUES('a1','a',1,1,'1화',600,NULL),('b1','b',1,1,'1화',600,NULL),('b2','b',1,2,'2화',600,NULL),('b3','b',2,1,'시즌 2',600,NULL),('special','b',0,1,'특별편',600,NULL),('c1','c',1,1,'1화',600,NULL)");
    assert.equal((await app.inject({ method: 'PATCH', url: '/api/media/a/group', headers, payload: { action: 'merge', otherId: 'b' } })).statusCode, 200);
    const uploaded = (await app.inject({ method: 'POST', url: '/api/subtitles/import', headers, payload: { episodeId: 'a1', filename: 'saved.vtt', data: Buffer.from(content).toString('base64') } })).json()[0];
    db.run("INSERT INTO translation_cache(key,format,chunks,content,touched,complete) VALUES('shared','vtt','[]',?,?,1)", content, Date.now());
    db.run("INSERT INTO translated_subtitles(episode_id,cache_key,created_at) VALUES('a1','shared',?)", Date.now());
    db.run("INSERT INTO online_subtitles VALUES('online','a1','제작자','https://example.com/sub','vtt',?,'hash','token',?)", content, Date.now());
    const uploadList = (id: string, profile = owner) => server.app.inject({ url: `/api/episodes/${id}/subtitles/uploads`, headers: { 'x-moa-profile': profile } });
    assert.equal((await uploadList('b1')).json()[0].id, uploaded.id);
    for (const id of ['b2', 'b3', 'special', 'c1']) assert.deepEqual((await uploadList(id)).json(), []);
    assert.deepEqual((await uploadList('b1', other)).json(), []);
    const translated = (await app.inject({ url: '/api/episodes/b1/subtitles/translations', headers })).json()[0];
    assert.equal(translated.id, 'translation-shared');
    assert.equal((await app.inject({ url: translated.url, headers })).body, content);
    assert.equal((await app.inject({ url: translated.url, headers: { 'x-moa-profile': other } })).statusCode, 403);
    const file = path.join(directory, 'b1.mp4');
    await writeFile(file, 'video');
    db.run('INSERT INTO files VALUES(?,?,?,?,?,?,?)', 'b1', file, 5, Date.now(), '', JSON.stringify({ duration: 600, container: 'mp4', streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 }] }), '[]');
    const playback = await app.inject({ method: 'POST', url: '/api/playback', headers, payload: { episodeId: 'b1', capabilities: { h264: true, hevc: false, av1: false } } });
    assert.equal(playback.statusCode, 200, playback.body);
    const tracks: SubtitleTrack[] = playback.json().subtitles;
    assert.deepEqual(new Set(tracks.map(track => track.source)), new Set(['upload', 'translation', 'online']));
    for (const track of tracks) assert.equal((await app.inject({ url: track.url, headers })).body, content);
    assert.equal(db.get('SELECT count(*) AS n FROM uploaded_subtitles')!.n, 1);
    assert.equal(db.get('SELECT count(*) AS n FROM online_subtitles')!.n, 1);
    assert.equal(db.get('SELECT count(*) AS n FROM translated_subtitles')!.n, 1);
    const get = (id: string, profile = owner) => server.app.inject({ url: `/api/episodes/${id}/subtitles/preference`, headers: { 'x-moa-profile': profile, 'user-agent': 'second-device' } });
    const put = (id: string, choice: unknown, profile = owner) => server.app.inject({ method: 'PUT', url: `/api/episodes/${id}/subtitles/preference`, headers: { 'x-moa-profile': profile }, payload: { choice } });
    assert.deepEqual((await get('b1')).json(), {});
    const choice = { id: uploaded.id, source: 'upload', label: uploaded.label, format: uploaded.format, episodeId: 'b1' };
    const remembered = await put('b1', choice);
    assert.equal(remembered.statusCode, 200, remembered.body);
    assert.deepEqual((await get('a1')).json(), { choice: { ...choice, episodeId: 'a1' } });
    assert.deepEqual((await get('b1', other)).json(), {});
    assert.equal((await put('b1', choice, other)).statusCode, 404);
    assert.equal((await put('c1', choice)).statusCode, 404);
    assert.equal((await put('b1', { ...choice, format: 'html' })).statusCode, 400);
    assert.equal((await put('b1', { ...choice, url: 'https://example.com/private' })).statusCode, 400);
    assert.equal((await put('b2', null)).statusCode, 200);
    assert.deepEqual((await get('b3')).json(), { choice: null });
    assert.deepEqual((await get('b1')).json(), remembered.json());
    await app.close();
    server = await buildApp({ dataDir: directory, mediaRoot: directory }, false, services);
    assert.deepEqual((await get('b1')).json(), remembered.json());
    assert.deepEqual((await get('b2')).json(), { choice: null });
    assert.deepEqual((await get('b1', other)).json(), {});
    assert.equal((await uploadList('b1')).json()[0].id, uploaded.id);
    server.db.run("INSERT INTO source_entries(id,repository,entry,enabled) VALUES('source','fixture','{}',1)");
    server.db.run("INSERT INTO media VALUES('remote',NULL,'묶은 작품 2기','anime','{}','2026')");
    server.db.run("INSERT INTO source_media(media_id,source_id,url) VALUES('remote','source','https://example.com/show')");
    server.db.run("INSERT INTO episodes VALUES('remote1','remote',1,1,'1화',600,NULL)");
    assert.equal((await server.app.inject({ method: 'PATCH', url: '/api/media/b/group', headers, payload: { action: 'merge', otherId: 'remote' } })).statusCode, 200);
    const seasonTwo = (await server.app.inject({ method: 'POST', url: '/api/subtitles/import', headers, payload: { episodeId: 'b3', filename: 'season-2.vtt', data: Buffer.from(content).toString('base64') } })).json()[0];
    assert.deepEqual((await uploadList('remote1')).json().map((track: SubtitleTrack) => track.id), [seasonTwo.id]);
    assert.equal((await server.app.inject({ method: 'PATCH', url: '/api/media/b/group', headers, payload: { action: 'separate' } })).statusCode, 200);
    assert.deepEqual((await uploadList('b1')).json(), []);
    await server.app.inject({ method: 'DELETE', url: `/api/profiles/${owner}` });
    assert.equal(server.db.get('SELECT count(*) AS n FROM subtitle_preferences')!.n, 0);
  } finally { await server.app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('a member can delete their upload from a grouped episode and clear its assets, sessions and remembered choices', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'moa-own-upload-'));
  const { app, db, playback } = await buildApp({ dataDir: directory, mediaRoot: directory }, false, { tmdb: { token: '', key: '' } });
  try {
    const account = { 'x-moa-account': 'viewer', 'x-moa-role': 'member', 'x-moa-permissions': 'video.watch,subtitles.add' };
    const create = await app.inject({ method: 'POST', url: '/api/profiles', headers: account, payload: { name: 'Uploader', pin: '1234' } });
    const owner = create.json().id;
    const locked = { ...account, 'x-moa-profile': owner };
    const headers = { ...locked, cookie: String(create.headers['set-cookie']).split(';')[0] };
    const sibling = (await app.inject({ method: 'POST', url: '/api/profiles', headers: account, payload: { name: 'Sibling' } })).json().id;
    const siblingHeaders = { ...account, 'x-moa-profile': sibling };
    db.run("INSERT INTO media VALUES('a',NULL,'Edition A','anime','{}','2026'),('b',NULL,'Edition B','anime','{}','2026')");
    db.run("INSERT INTO episodes VALUES('a1','a',1,1,'1',600,NULL),('b1','b',1,1,'1',600,NULL),('a2','a',1,2,'2',600,NULL)");
    assert.equal((await app.inject({ method: 'PATCH', url: '/api/media/a/group', headers, payload: { action: 'merge', otherId: 'b' } })).statusCode, 200);
    const content = 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nUpload\n';
    const payload = { episodeId: 'a1', filename: 'own.vtt', data: Buffer.from(content).toString('base64') };
    const upload = (await app.inject({ method: 'POST', url: '/api/subtitles/import', headers, payload })).json()[0] as SubtitleTrack;
    const other = (await app.inject({ method: 'POST', url: '/api/subtitles/import', headers: siblingHeaders, payload })).json()[0] as SubtitleTrack;
    const choice = { source: 'upload', id: upload.id, episodeId: 'a1', format: 'vtt', label: upload.label };
    const getChoice = (episode: string, h = headers) => app.inject({ url: `/api/episodes/${episode}/subtitles/preference`, headers: h });
    const putChoice = (episode: string, value: unknown) => app.inject({ method: 'PUT', url: `/api/episodes/${episode}/subtitles/preference`, headers, payload: { choice: value } });
    assert.equal((await putChoice('b1', choice)).statusCode, 200);
    // An older client stored the origin episode with a missing source tag.
    const legacy = { ...choice, source: undefined };
    db.run("INSERT INTO subtitle_preferences VALUES(?,'a1',?,?)", owner, JSON.stringify(legacy), Date.now());
    assert.deepEqual((await app.inject({ url: '/api/episodes/a1/subtitles/preference', headers: siblingHeaders })).json(), {});
    const file = path.join(directory, 'b1.mp4');
    await writeFile(file, 'video');
    db.run('INSERT INTO files VALUES(?,?,?,?,?,?,?)', 'b1', file, 5, Date.now(), '', JSON.stringify({ duration: 600, container: 'mp4', streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', width: 1280, height: 720 }] }), '[]');
    const open = await app.inject({ method: 'POST', url: '/api/playback', headers, payload: { episodeId: 'b1', capabilities: { h264: true, hevc: false, av1: false } } });
    assert.equal(open.statusCode, 200, open.body);
    const session = playback.sessions.get(open.json().sessionId)!;
    assert.ok(session.response.subtitles.some(track => track.id === upload.id));
    const remove = (episode: string, h: Record<string, string>, trackId = upload.id) => app.inject({ method: 'DELETE', url: `/api/episodes/${episode}/subtitles/uploads/${trackId}`, headers: h });
    assert.equal((await remove('a1', locked)).json().error, 'profile-locked');
    assert.equal((await remove('a1', { ...headers, 'x-moa-account': 'foreign' })).json().error, 'profile-required');
    assert.equal((await remove('a1', { ...headers, 'x-moa-permissions': 'video.watch' })).json().error, 'permission-denied');
    assert.equal((await remove('a1', siblingHeaders)).statusCode, 404);
    assert.equal((await remove('a2', headers)).statusCode, 404);
    for (const id of ['translation-example', 'online-example', 'local-0', 'extension-0', upload.id.slice(7)]) {
      assert.equal((await remove('a1', headers, id)).statusCode, 404);
    }
    assert.equal((await remove('b1', headers)).statusCode, 204);
    assert.equal((await remove('a1', headers)).statusCode, 404);
    assert.ok(!session.response.subtitles.some(track => track.id === upload.id));
    assert.equal((await app.inject({ url: upload.url, headers })).statusCode, 404);
    assert.equal((await app.inject({ url: other.url, headers: siblingHeaders })).body, content);
    for (const episode of ['a1', 'b1']) {
      assert.deepEqual((await app.inject({ url: `/api/episodes/${episode}/subtitles/uploads`, headers })).json(), []);
      assert.deepEqual((await getChoice(episode)).json(), {});
    }
    assert.equal((await putChoice('b1', choice)).statusCode, 404);
    assert.equal((await putChoice('b1', legacy)).statusCode, 404);
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('legacy choice migration fills missing choices without overwriting another device or grouped episode', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'moa-subtitle-migration-'));
  const { app, db } = await buildApp({ dataDir: directory, mediaRoot: directory }, false);
  try {
    const id = (await app.inject({ method: 'POST', url: '/api/profiles', payload: { name: 'Viewer' } })).json().id;
    const headers = { 'x-moa-profile': id };
    db.run("INSERT INTO media VALUES('a',NULL,'A','anime','{}','2026'),('b',NULL,'B','anime','{}','2026')");
    db.run("INSERT INTO episodes VALUES('a1','a',1,1,'1',600,NULL),('b1','b',1,1,'1',600,NULL)");
    await app.inject({ method: 'PATCH', url: '/api/media/a/group', headers, payload: { action: 'merge', otherId: 'b' } });
    const put = (episode: string, choice: unknown, migrate = true) => app.inject({ method: 'PUT', url: `/api/episodes/${episode}/subtitles/preference`, headers, payload: { choice, migrate } });
    const choice = { id: 'embedded-1', episodeId: 'a1', label: 'English', lang: 'en', format: 'vtt', source: 'embedded' };
    const first = await put('a1', choice);
    assert.equal(first.statusCode, 200, first.body);
    assert.deepEqual(first.json(), { choice });
    assert.deepEqual((await put('b1', null)).json(), { choice });
    assert.equal(db.get('SELECT count(*) AS n FROM subtitle_preferences')!.n, 1);
    assert.deepEqual((await put('a1', null, false)).json(), { choice: null });
    assert.deepEqual((await put('b1', choice)).json(), { choice: null });
    db.run('DELETE FROM subtitle_preferences');
    assert.deepEqual((await put('a1', null)).json(), { choice: null });
    assert.equal((await put('missing', null)).statusCode, 404);
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('subtitle memory expires and recommends the most selected accessible track without sharing private uploads', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'moa-subtitle-memory-'));
  const { app, db } = await buildApp({ dataDir: directory, mediaRoot: directory }, false);
  try {
    const profiles: string[] = [];
    for (const name of ['First', 'Second', 'Third', 'Viewer']) profiles.push((await app.inject({ method: 'POST', url: '/api/profiles', payload: { name } })).json().id);
    db.run("INSERT INTO media VALUES('a',NULL,'A','anime','{}','2026'),('b',NULL,'B','anime','{}','2026')");
    db.run("INSERT INTO episodes VALUES('a1','a',1,1,'1',600,NULL),('a2','a',1,2,'2',600,NULL),('a3','a',2,1,'1',600,NULL),('b1','b',1,1,'1',600,NULL)");
    const content = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n공유 자막\n';
    db.run("INSERT INTO online_subtitles VALUES('online','a1','제작자','https://example.com/sub','vtt',?,'hash','token',?)", content, Date.now());
    const choice = { id: 'online', episodeId: 'a1', source: 'online', format: 'vtt', label: '한국어', lang: 'ko' };
    const get = (episode = 'a1', profile = profiles[3]) => app.inject({ url: `/api/episodes/${episode}/subtitles/preference`, headers: { 'x-moa-profile': profile } });
    const put = (profile: string, value: unknown, episode = 'a1') => app.inject({ method: 'PUT', url: `/api/episodes/${episode}/subtitles/preference`, headers: { 'x-moa-profile': profile }, payload: { choice: value } });
    await put(profiles[0], choice); await put(profiles[1], choice);
    await put(profiles[2], { ...choice, id: 'embedded-english', source: 'embedded', label: 'English', lang: 'en' });
    assert.deepEqual((await get()).json(), { recommendation: choice });
    for (const episode of ['a2', 'a3', 'b1']) assert.deepEqual((await get(episode)).json(), {});
    await put(profiles[3], null);
    assert.deepEqual((await get()).json(), { choice: null });
    await put(profiles[3], { ...choice, id: 'embedded-personal', source: 'embedded', label: 'Japanese', lang: 'ja' });
    assert.equal((await get()).json().choice.id, 'embedded-personal');
    const privateTrack = (await app.inject({ method: 'POST', url: '/api/subtitles/import', headers: { 'x-moa-profile': profiles[0] }, payload: { episodeId: 'a2', filename: 'private.vtt', data: Buffer.from(content).toString('base64') } })).json()[0];
    await put(profiles[0], { id: privateTrack.id, episodeId: 'a2', source: 'upload', format: 'vtt', label: 'private.vtt' }, 'a2');
    assert.deepEqual((await get('a2')).json(), {});
    const member = { 'x-moa-account': 'member', 'x-moa-role': 'member' };
    for (const method of ['GET', 'PATCH', 'DELETE'] as const) assert.equal((await app.inject({ method, url: '/api/admin/subtitle-memory', headers: member, ...(method === 'PATCH' ? { payload: { retentionDays: 30 } } : {}) })).statusCode, 403);
    for (const retentionDays of [0, -1, 3651, 1.5]) assert.equal((await app.inject({ method: 'PATCH', url: '/api/admin/subtitle-memory', payload: { retentionDays } })).statusCode, 400);
    db.run('UPDATE subtitle_preferences SET updated_at=? WHERE profile_id=?', Date.now() - 31 * 86_400_000, profiles[0]);
    const retention = await app.inject({ method: 'PATCH', url: '/api/admin/subtitle-memory', payload: { retentionDays: 30 } });
    assert.equal(retention.json().retentionDays, 30);
    assert.equal(db.get('SELECT count(*) AS count FROM subtitle_preferences WHERE profile_id=?', profiles[0])!.count, 0);
    const clear = await app.inject({ method: 'DELETE', url: '/api/admin/subtitle-memory' });
    assert.deepEqual(clear.json(), { retentionDays: 30, count: 0 });
    assert.deepEqual((await get()).json(), {});
    assert.equal(db.get('SELECT count(*) AS count FROM uploaded_subtitles')!.count, 1);
    assert.equal(db.get('SELECT count(*) AS count FROM online_subtitles')!.count, 1);
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }); }
});
