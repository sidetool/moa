import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildApp } from '../src/app.js';

test('manual watch status follows available episodes of the selected season and edition', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'moa-watch-status-'));
  const { app, db, catalog } = await buildApp({ dataDir: dir, mediaRoot: dir }, false, { tmdb: { key: '', token: '' } });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const create = async (kids = false) => (await app.inject({ method: 'POST', url: '/api/profiles', payload: { name: 'Viewer', kids } })).json().id as string;
  const viewer = await create(), other = await create(), kids = await create(true);
  const headers = { 'x-moa-profile': viewer };
  const put = (payload: Record<string, unknown>, id = 'a', profile = viewer) =>
    app.inject({ method: 'PUT', url: '/api/media/' + id + '/watch-status', headers: { 'x-moa-profile': profile }, payload });
  const get = async (url: string) => {
    const response = await app.inject({ url, headers });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  for (const id of ['a', 'b', 'live', 'movie']) {
    db.run('INSERT INTO media VALUES(?,NULL,?,?,?,?)', id, id === 'b' ? 'a' : id, id === 'movie' ? 'movie' : 'series', id === 'live' ? '{"live":true}' : '{}', '2025');
  }
  const add = (id: string, media: string, season: number, number: number, duration: number) =>
    db.run('INSERT INTO episodes VALUES(?,?,?,?,?,?,NULL)', id, media, season, number, String(number), duration);
  add('a1', 'a', 1, 1, 0);
  add('z', 'a', 1, 3, 0);
  add('delisted', 'a', 1, 4, 1800);
  add('a9', 'a', 1, 9, 2000);
  add('a2s', 'a', 2, 1, 1800);
  add('b1', 'b', 1, 1, 1800);
  add('live1', 'live', 1, 1, 0);
  add('film', 'movie', 1, 1, 0);
  catalog.details.observe('a', [{ id: 'a1', number: 1 }, { id: 'z', number: 3 }, { id: 'a9', number: 9 }, { id: 'a2s', number: 1 }], false);
  db.run('INSERT INTO progress VALUES(?,?,?,?,?,?)', viewer, 'z', 450, 1700, 0, '2025');
  db.run('INSERT INTO progress VALUES(?,?,?,?,?,?)', other, 'z', 120, 1700, 0, '2025');
  db.run('INSERT INTO resume_scenes VALUES(?,?,?,?,?,?,NULL)', 'scene', viewer, 'z', 'a', '2025', 450);
  db.run('INSERT INTO uploaded_subtitles VALUES(?,?,?,?,?,?,?,?)', 'upload', 'z', viewer, 'captions.vtt', 'vtt', 'WEBVTT', 'digest', 1);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/watchlist/a', headers })).statusCode, 204);
  const season = { scope: 'season', season: 1 };
  const through = { ...season, throughEpisodeId: 'z' };
  const state = (profile = viewer) => db.all('SELECT * FROM progress WHERE profile_id=? ORDER BY episode_id', profile);
  for (const anchor of ['missing', 'delisted', 'b1', 'a2s']) {
    assert.equal((await put({ ...season, throughEpisodeId: anchor })).statusCode, 404);
  }
  assert.equal((await put({ scope: 'episode', episodeId: 'delisted', watched: true })).statusCode, 404);
  assert.equal((await put({ ...through, watched: false })).statusCode, 400);
  assert.equal((await put({ scope: 'episode', episodeId: 'z', watched: null })).statusCode, 400);
  assert.equal((await put({ scope: 'season', season: 8 })).statusCode, 404);
  assert.equal((await put(through, 'a', kids)).statusCode, 403);
  assert.equal((await put(through, 'a', 'missing')).statusCode, 401);
  assert.equal((await put(season, 'live')).statusCode, 400);
  assert.equal((await put(season, 'movie')).statusCode, 400);
  assert.equal(state().length, 1);

  const play = async () => {
    const response = await app.inject({ method: 'POST', url: '/api/playback', headers,
      payload: { episodeId: 'z', capabilities: { h264: true, hevc: false, av1: false } } });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const file = path.join(dir, 'fixture.mp4');
  await writeFile(file, 'fixture');
  db.run('INSERT INTO files VALUES(?,?,?,?,?,?,?)', 'z', file, 7, 0, '', JSON.stringify({
    duration: 1700, container: 'mp4', streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', width: 640, height: 360 }],
  }), '[]');
  const save = (revision?: string) => app.inject({ method: 'POST', url: '/api/progress', headers,
    payload: { episodeId: 'z', position: 600, duration: 1700, watchRevision: revision } });
  const oldPlayer = await play();
  assert.equal((await put(through)).statusCode, 204);
  const completed = state();
  assert.deepEqual(completed.map(r => [r.episode_id, r.position, r.duration, r.completed]), [['a1', 0, 0, 1], ['z', 1700, 1700, 1]]);
  assert.equal(db.get('SELECT 1 FROM resume_scenes WHERE id=?', 'scene'), undefined);
  assert.equal((await put(through)).statusCode, 204);
  assert.deepEqual(state(), completed);
  assert.equal((await get('/api/history')).items[0].episode.id, 'z');
  assert.equal((await get('/api/media/a')).playTarget.episodeId, 'a9');
  assert.equal((await get('/api/home?providers=local')).rows.find((r: { kind: string }) => r.kind === 'continue').items[0].resume.episodeId, 'a9');
  assert.equal((await get('/api/watchlist'))[0].unseenEpisodeCount, 2);
  assert.equal((await save(oldPlayer.watchRevision)).statusCode, 409);
  const current = await play();
  assert.ok(current.watchRevision);
  assert.equal(current.startPosition, 0);
  assert.equal((await save(current.watchRevision)).statusCode, 200);
  const legacySave = (episodeId: string, continueVisibility: unknown) => app.inject({ method: 'POST', url: '/api/progress', headers,
    payload: { episodeId, position: 600, duration: 1700, continueVisibility } });
  assert.equal((await legacySave('z', current.continueVisibility)).statusCode, 200);
  assert.equal((await legacySave('b1', current.continueVisibility)).statusCode, 409, 'another edition cannot use this episode revision');
  assert.equal((await put(through)).statusCode, 204);
  assert.equal((await legacySave('z', current.continueVisibility)).statusCode, 409);
  const rewatch = await play();

  assert.equal((await put({ ...season, watched: true })).statusCode, 204);
  assert.deepEqual(state().map(row => row.episode_id), ['a1', 'a9', 'z']);
  assert.equal((await save(rewatch.watchRevision)).statusCode, 409, 'season action supersedes even a rewatch of an already complete episode');
  const afterSeason = await play();
  assert.equal((await put(season)).statusCode, 204);
  assert.equal((await play()).watchRevision, afterSeason.watchRevision);
  assert.equal((await get('/api/history')).items[0].episode.id, 'a9');
  assert.equal((await get('/api/media/a')).playTarget.episodeId, 'a2s');
  const mark = (episodeId: string, watched: boolean) => ({ scope: 'episode', episodeId, watched });
  assert.equal((await put(mark('a2s', true))).statusCode, 204);
  assert.equal((await put(mark('b1', true), 'b')).statusCode, 204);
  assert.equal((await put({ ...season, watched: false })).statusCode, 204);
  assert.equal((await put({ ...season, watched: false })).statusCode, 204);
  assert.deepEqual(state().map(row => row.episode_id), ['a2s', 'b1']);
  assert.equal((await save(current.watchRevision)).statusCode, 409);
  assert.equal((await legacySave('z', rewatch.continueVisibility)).statusCode, 409);
  assert.deepEqual(state(other).map(row => [row.episode_id, row.position]), [['z', 120]]);
  assert.ok(db.get('SELECT 1 FROM uploaded_subtitles WHERE id=?', 'upload'));
  assert.equal((await put(mark('film', true), 'movie')).statusCode, 204);
  assert.equal((await get('/api/media/movie')).playTarget.label, '다시 보기');
  assert.equal((await put(mark('film', false), 'movie')).statusCode, 204);
  assert.equal((await get('/api/media/movie')).playTarget.label, '재생');
  db.run("INSERT INTO source_entries(id,repository,entry) VALUES('disabled','fixture','{}')");
  db.run("INSERT INTO source_media(media_id,source_id,url) VALUES('a','disabled','/fixture')");
  assert.equal((await put(season)).statusCode, 404);
  db.run("UPDATE source_entries SET code='fixture',enabled=1,live=1 WHERE id='disabled'");
  assert.equal((await put(season)).statusCode, 400);
  assert.deepEqual(state().map(row => row.episode_id), ['a2s', 'b1']);
});
