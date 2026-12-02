import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { HomeResponse, PlaybackSession } from '@moa/shared';
import { buildApp } from '../src/app.js';
import { reserveResumeScene, validateResumeScene } from '../src/profiles/resume-scenes.js';

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), 'moa-resume-scenes-'));
  const { app, db } = await buildApp({ dataDir: directory, mediaRoot: directory }, false, { tmdb: { token: '', key: '' } });
  const member = { 'x-moa-account': 'other', 'x-moa-role': 'member' };
  const profile = async (headers = {}) => (await app.inject({ method: 'POST', url: '/api/profiles', headers, payload: { name: 'Viewer' } })).json().id as string;
  const viewer = await profile(), sibling = await profile(), other = await profile(member);
  const headers = { 'x-moa-profile': viewer };
  function episode(id: string, title = id) {
    db.run('INSERT INTO media VALUES(?,NULL,?,?,?,?)', id, title, 'movie', '{}', '2026');
    db.run('INSERT INTO episodes VALUES(?,?,?,?,?,?,NULL)', id + '-ep', id, 1, 1, 'Episode', 1200);
  }
  async function save(id: string, position: number, scene?: unknown, watchRevision?: string) {
    const response = await app.inject({ method: 'POST', url: '/api/progress', headers, payload: { episodeId: id + '-ep', position, duration: 1200, scene, watchRevision } });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  }
  async function home(active = headers) {
    const response = await app.inject({ url: '/api/home?providers=local&continueScope=all', headers: active });
    assert.equal(response.statusCode, 200, response.body);
    return (response.json() as HomeResponse).rows.find(row => row.kind === 'continue')?.items ?? [];
  }
  const get = (url: string, active: Record<string, string> = headers) => app.inject({ url, headers: active });
  const jpeg = await sharp({ create: { width: 16, height: 9, channels: 3, background: '#2255cc' } }).jpeg().toBuffer();
  const image = 'data:image/jpeg;base64,' + jpeg.toString('base64');
  const close = async () => { await app.close(); await rm(directory, { recursive: true, force: true }); };
  return { app, db, viewer, sibling, other, headers, member, directory, episode, save, home, get, jpeg, image, close };
}

test('independent devices load the watched edition and only its current, authorized frame', async () => {
  const env = await fixture();
  const { app, viewer, sibling, other, member, episode, save, home, get, jpeg, image } = env;
  try {
    episode('a', 'Same title'); episode('b', 'Same title');
    const accepted = await save('b', 102.75, { second: 102, image });
    const secondDevice = { 'x-moa-profile': viewer, cookie: 'moa_session=device-b' };
    const [card] = await home(secondDevice);
    assert.equal(card.id, 'a'); assert.equal(card.resumeMediaId, 'b');
    assert.equal(card.resume?.episodeId, 'b-ep');
    assert.equal(card.resume?.position, accepted.position);
    assert.equal(card.resume?.updatedAt, accepted.updatedAt);
    const url = card.resume!.sceneUrl!;
    assert.match(url, /^\/api\/resume-scenes\//);
    const response = await get(url, secondDevice);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.rawPayload, jpeg);
    assert.equal(response.headers['content-type'], 'image/jpeg');
    assert.equal(response.headers['cache-control'], 'private, no-store');
    assert.equal((await get(url, {})).statusCode, 401);
    assert.equal((await get(url, { 'x-moa-profile': sibling })).statusCode, 404);
    assert.equal((await get(url, { ...member, 'x-moa-profile': viewer })).statusCode, 401);
    assert.equal((await get(url, { ...member, 'x-moa-profile': other })).statusCode, 404);

    // Teardown may repeat the stop position without a JPEG. A rewind inside that same
    // integer second still covers exactly the same Home seek target.
    await save('b', 102.75);
    const duplicate = (await home())[0].resume!.sceneUrl!;
    assert.notEqual(duplicate, url);
    assert.equal((await get(url)).statusCode, 404);
    assert.deepEqual((await get(duplicate)).rawPayload, jpeg);
    await save('b', 102.1);
    const rewind = (await home())[0].resume!.sceneUrl!;
    assert.deepEqual((await get(rewind)).rawPayload, jpeg);
    assert.equal((await get(duplicate)).statusCode, 404);
    await save('b', 101.8);
    assert.equal((await home())[0].resume?.sceneUrl, undefined);
    assert.equal((await get(rewind)).statusCode, 404);
    await save('b', 102.75, { second: 102, image });
    const replacement = (await home())[0].resume!.sceneUrl!;
    assert.notEqual(url, replacement);
    const hide = await app.inject({ method: 'PUT', url: '/api/home/continue/b/hidden', headers: env.headers });
    assert.equal(hide.statusCode, 200);
    assert.deepEqual(await home(), []);
    assert.equal((await get(replacement)).statusCode, 404);
    assert.equal(env.db.get('SELECT position FROM progress WHERE profile_id=?', viewer)?.position, 102.75);
  } finally { await env.close(); }
});

test('absent, invalid and completed captures preserve progress and revoke earlier pictures', async () => {
  const env = await fixture();
  const { app, db, viewer, headers, episode, save, home, get, jpeg, image } = env;
  try {
    episode('m');
    const oversized = await sharp({ create: { width: 641, height: 8, channels: 3, background: 'white' } }).jpeg().toBuffer();
    for (const scene of [
      { second: 101, image }, { second: 102, image: 'https://image.test/still.jpg' },
      { second: 102, image: 'data:image/jpeg;base64,' + 'a'.repeat(128 * 1024) },
      { second: 102, image: 'data:image/jpeg;base64,/9j/2Q==' },
      { second: 102, image: 'data:image/jpeg;base64,' + oversized.toString('base64') },
    ]) {
      const progress = await save('m', 102.75, scene);
      assert.equal(progress.position, 102.75);
      assert.equal((await home())[0].resume?.sceneUrl, undefined);
    }
    const scene = { second: 102, image };
    await save('m', 102.75, scene);
    const url = (await home())[0].resume!.sceneUrl!;
    const setScenes = async (showResumeScene: boolean) => {
      const result = await app.inject({ method: 'PATCH', url: '/api/settings', headers, payload: { showResumeScene } });
      assert.equal(result.statusCode, 200);
    };
    await setScenes(false);
    await save('m', 102.75, scene); // An already-playing device still has the old preference.
    await setScenes(true);
    assert.equal((await home())[0].resume?.sceneUrl, undefined);
    assert.equal((await get(url)).statusCode, 404);
    await save('m', 102.75, scene);
    const unfinished = (await home())[0].resume!.sceneUrl!;
    assert.equal((await save('m', 1199.5, { second: 1199, image })).completed, true);
    assert.equal((await get(unfinished)).statusCode, 404);
    assert.deepEqual(await home(), []);

    const latest = await save('m', 102.75);
    const decoding = reserveResumeScene(db, viewer, 'm', 'm-ep', latest.updatedAt, 102.75);
    await save('m', 102.2);
    await validateResumeScene(db, decoding, jpeg);
    assert.deepEqual((await get((await home())[0].resume!.sceneUrl!)).rawPayload, jpeg);
    await save('m', 101.2);

    const file = path.join(env.directory, 'fixture.mp4');
    await writeFile(file, 'fixture');
    db.run('INSERT INTO files VALUES(?,?,?,?,?,?,?)', 'm-ep', file, 7, 0, '', JSON.stringify({
      duration: 1200, container: 'mp4', streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', width: 640, height: 360 }],
    }), '[]');
    const open = async () => {
      const res = await app.inject({ method: 'POST', url: '/api/playback', headers,
        payload: { episodeId: 'm-ep', capabilities: { h264: true, hevc: false, av1: false } } });
      assert.equal(res.statusCode, 200, res.body);
      return res.json<PlaybackSession>();
    };
    const legacySave = (session: PlaybackSession) => app.inject({ method: 'POST', url: '/api/progress', headers,
      payload: { episodeId: 'm-ep', position: 102.75, duration: 1200, continueVisibility: session.continueVisibility } });
    let player = await open();
    for (const deletion of ['/api/history/m-ep', '/api/history/media/m']) {
      const progress = await save('m', 102.75, undefined, player.watchRevision);
      const pending = reserveResumeScene(db, viewer, 'm', 'm-ep', progress.updatedAt, 102.75);
      assert.equal((await app.inject({ method: 'DELETE', url: deletion, headers })).statusCode, 204);
      // A delayed final save from the old player (including a legacy client with no revision) cannot restore history.
      const late = await app.inject({ method: 'POST', url: '/api/progress', headers,
        payload: { episodeId: 'm-ep', position: 102.75, duration: 1200, scene, watchRevision: player.watchRevision } });
      assert.equal(late.statusCode, 409);
      assert.equal(late.json().error, 'watch-status-changed');
      assert.equal((await legacySave(player)).statusCode, 409);
      assert.deepEqual(await home(), []);
      const fresh = await open();
      assert.ok(fresh.watchRevision);
      assert.notEqual(fresh.watchRevision, player.watchRevision);
      assert.equal(fresh.startPosition, 0);
      // Retrying a deletion whose response was lost does not invalidate the fresh session.
      assert.equal((await app.inject({ method: 'DELETE', url: deletion, headers })).statusCode, 204);
      player = fresh;
      assert.equal((await legacySave(player)).statusCode, 200);
      // A decode finishing after deletion and recreation cannot overwrite the new history.
      await validateResumeScene(db, pending, jpeg);
      assert.equal((await home())[0].resume?.sceneUrl, undefined);
    }
    await save('m', 102.75, scene, player.watchRevision);
    const removed = (await home())[0].resume!.sceneUrl!;
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/profiles/' + viewer, headers })).statusCode, 204);
    assert.equal((await get(removed)).statusCode, 401);
    assert.equal(db.get('SELECT count(*) AS n FROM resume_scenes')?.n, 0);
  } finally { await env.close(); }
});

test('resume scenes retain the newest 24 captures per profile', async () => {
  const env = await fixture();
  try {
    let oldest = '';
    for (let i = 0; i < 25; i++) {
      const id = 'title-' + i;
      env.episode(id);
      await env.save(id, 101.5, { second: 101, image: env.image });
      if (!i) oldest = (await env.home())[0].resume!.sceneUrl!;
    }
    assert.equal((await env.get(oldest)).statusCode, 404);
    assert.equal(env.db.get('SELECT COUNT(*) AS n FROM resume_scenes')?.n, 24);
    assert.equal(env.db.get('SELECT COUNT(*) AS n FROM progress')?.n, 25);
  } finally { await env.close(); }
});
