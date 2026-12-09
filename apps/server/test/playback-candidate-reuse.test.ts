import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import type { PlaybackSession } from '@moa/shared';
import type { SourceBrowser } from '../src/sources/browser.js';
import { buildApp } from '../src/app.js';

async function fixture(t: TestContext, format = 'mp4') {
  const dir = await mkdtemp(join(tmpdir(), 'moa-candidates-'));
  const { app, db, downloads, remotePlayback, sources } = await buildApp({ dataDir: dir, mediaRoot: dir, webDir: dir }, false);
  t.after(async () => { await app.close(); await rm(dir, { recursive: true }); });
  const viewer = async () => (await app.inject({ method: 'POST', url: '/api/profiles', payload: { name: 'Viewer' } })).json().id as string;
  const headers = { 'x-moa-profile': await viewer(), 'x-moa-device': randomUUID() };
  const entry = JSON.stringify({ id: 's', name: 'Fixture', format: 'mangayomi-js', baseUrl: 'https://fixture.invalid' });
  db.run('INSERT INTO source_entries(id,repository,entry,installed_entry,code,enabled) VALUES(?,?,?,?,?,1)', 's','fixture',entry,entry,'fixture');
  for (const id of ['a','b']) {
    db.run("INSERT INTO media VALUES(?,NULL,'Title','series','{}','2026')",id);
    db.run("INSERT INTO episodes VALUES(?,?,1,1,'Episode',100,NULL)",'ep-'+id,id);
    db.run('INSERT INTO source_media VALUES(?,?,?,0)',id,'s','/title/'+id);
    db.run('INSERT INTO source_episodes VALUES(?,?)','ep-'+id,'/episode/'+id);
  }
  const state = { calls: 0, now: 1_800_000_000_000, subtitleQuery: '', status: 200, invalidAlternate: false, qualities: ['720p','1080p'] };
  t.mock.method(remotePlayback as unknown as { clock: () => number }, 'clock', () => state.now);
  t.mock.method(sources as unknown as { runtime: () => unknown }, 'runtime', async () => {
    const extraction = ++state.calls;
    return { changes: {}, result: state.qualities.map((quality,i) => ({
      quality, url: `${state.invalidAlternate && i === 1 ? 'http' : 'https'}://fixture.invalid/${extraction}/${i}.${format}`, headers: { Referer: 'https://fixture.invalid/' },
      subtitles: [{ label: 'Subtitle '+i, file: 'https://fixture.invalid/track.vtt'+state.subtitleQuery }]
    })) };
  });
  t.mock.method(remotePlayback as unknown as { transport: () => unknown }, 'transport', async () => ({
    response: Object.assign(Readable.from([Buffer.from('media')]), { statusCode: state.status, headers: {} }), url: 'https://fixture.invalid/video.mp4'
  }));
  const play = async (patch: Record<string,unknown> = {}, identity: Record<string,string> = headers) => {
    const response = await app.inject({ method: 'POST', url: '/api/playback', headers: identity,
      payload: { episodeId: 'ep-a', capabilities: { h264: true, hevc: false, av1: false }, ...patch } });
    assert.equal(response.statusCode,200,response.body);
    return response.json<PlaybackSession>();
  };
  const release = async (session: PlaybackSession) => {
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/playback/'+session.sessionId, headers })).statusCode,204);
  };
  return { app, db, downloads, remotePlayback, sources, viewer, headers, state, play, release };
}

test('manual switches reuse exactly one session list with fresh assets, tracks and resume position', async t => {
  const { play, release, state, remotePlayback } = await fixture(t);
  const first = await play();
  const second = await play({ previousSessionId: first.sessionId, streamId: '1', startPosition: 42 });
  assert.equal(state.calls,1);
  assert.equal(second.startPosition,42);
  assert.equal(second.streamId,'1');
  assert.equal(second.subtitles[0].label,'Subtitle 1');
  assert.ok(second.subtitles[0].url.includes(second.sessionId));
  assert.notEqual(second.sessionId,first.sessionId);
  assert.deepEqual(remotePlayback.get(second.sessionId).assets.get(second.url.split('/').pop()!), {
    headers: { Referer: 'https://fixture.invalid/' }, url: 'https://fixture.invalid/1/1.mp4'
  });
  await release(first);
  const third = await play({ previousSessionId: second.sessionId, streamId:'0' });
  assert.equal(state.calls,1);
  await release(second);
  await play({ previousSessionId: first.sessionId, streamId:'1' });
  await play({ streamId:'1' }); // Failure recovery and ordinary new starts omit the handoff.
  assert.equal(state.calls,3);
  assert.ok(remotePlayback.sessions.has(third.sessionId));
});

test('the earliest track expiry and unknown-URL lifetime do not slide across switches', async t => {
  const { play, release, state } = await fixture(t);
  for (const signed of [true,false]) {
    state.subtitleQuery = signed ? '?exp='+(state.now+20_000) : '';
    const first = await play();
    const calls = state.calls;
    state.now += (signed ? 15_000 : 300_000) - 1;
    const second = await play({ previousSessionId:first.sessionId,streamId:'1' });
    assert.equal(state.calls,calls);
    await release(first);
    state.now++;
    const third = await play({ previousSessionId:second.sessionId,streamId:'0' });
    assert.equal(state.calls,calls+1);
    await release(second);
    await release(third);
  }
});

test('profile, device, edition, settings generations and upstream failures require fresh extraction', async t => {
  const { app, play, release, sources, headers, viewer, state } = await fixture(t);
  const sibling = await viewer();
  for (const patch of [{ 'x-moa-profile': sibling }, { 'x-moa-device': randomUUID() }]) {
    const first = await play();
    const calls = state.calls;
    await play({ previousSessionId:first.sessionId,streamId:'1' }, { ...headers, ...patch });
    assert.equal(state.calls,calls+1);
    await release(first);
  }
  const first = await play();
  const before = state.calls;
  const other = await play({ previousSessionId:first.sessionId,streamId:'1',episodeId:'ep-b' });
  assert.equal(state.calls,before+1);
  await release(first);
  await release(other);
  for (const reason of ['network','device settings','403','410']) {
    const previous = await play();
    const calls = state.calls;
    if (reason === 'network') sources.saveNetwork('',sources.network().revision);
    else if (reason === 'device settings') {
      const result = await app.inject({ method:'PATCH',url:'/api/settings/device',headers,payload:{settings:{seekStep:15}} });
      assert.equal(result.statusCode,200);
    } else {
      state.status = Number(reason);
      assert.equal((await app.inject({url:previous.url,headers})).statusCode,502);
    }
    const next = await play({ previousSessionId:previous.sessionId,streamId:'1' });
    assert.equal(state.calls,calls+1,reason);
    await release(previous);
    await release(next);
  }
});

test('a switch reuses its own slot with six active sessions', async t => {
  const { play, remotePlayback, state } = await fixture(t);
  const first = await play();
  for (let i=1;i<6;i++) await play();
  await play({ previousSessionId:first.sessionId,streamId:'1' });
  assert.equal(remotePlayback.sessions.size,6);
  assert.equal(state.calls,6);
});

test('fresh extraction maps a moved server label and uses the profile default for a withdrawn one', async t => {
  const { play, release, sources, state } = await fixture(t);
  const first = await play();
  for (const [qualities, prior, index] of [
    [['360p','720p','1080p'],first,'2'],
    [['360p'],first,'0']
  ] as const) {
    state.qualities = [...qualities];
    sources.invalidate('s');
    const next = await play({ previousSessionId:prior.sessionId,streamId:'1' });
    assert.equal(next.streamId,index);
    await release(next);
  }
  assert.equal(state.calls,3);
});

test('a browser credential refresh invalidates candidates without changing the network settings', async t => {
  const { db, sources, play, state } = await fixture(t);
  db.run("INSERT INTO source_network(source_id,browser) VALUES('s',1)");
  const { sessions } = (sources as unknown as { browser: SourceBrowser }).browser;
  const capture = (value: string) => sessions.capture('s',undefined,'https://fixture.invalid/',{
    userAgent:'fixture',engine:'fixture',cookies:[{name:'fixture',value,domain:'fixture.invalid',path:'/',secure:true,httpOnly:true,expires:-1}]
  });
  capture('first');
  const first = await play();
  const second = await play({ previousSessionId:first.sessionId,streamId:'1' });
  assert.equal(state.calls,1);
  capture('second');
  await play({ previousSessionId:second.sessionId,streamId:'0' });
  assert.equal(state.calls,2);
});

test('a cached stream that cannot open is resolved once more', async t => {
  const { play, state } = await fixture(t);
  state.invalidAlternate = true;
  const first = await play();
  state.invalidAlternate = false;
  const next = await play({ previousSessionId:first.sessionId,streamId:'1' });
  assert.equal(next.streamId,'1');
  assert.equal(state.calls,2);
});

test('only a reused selection rejected on its first media GET can be refreshed, once', async t => {
  const { app, play, release, state, headers } = await fixture(t);
  for (const status of [403, 410, 502, 200]) {
    state.qualities = ['720p', '1080p'];
    const first = await play();
    const reused = await play({ previousSessionId: first.sessionId, streamId: '1' });
    await release(first);
    assert.equal(reused.reusedCandidate, true);
    const calls = state.calls;
    state.status = status;
    await app.inject({ url: reused.subtitles[0].url, headers });
    await app.inject({ url: reused.url, headers });
    state.status = 403;
    await app.inject({ url: reused.url, headers }); // A later denial cannot arm another refresh.
    state.qualities = ['1080p', '720p'];
    const refresh = () => app.inject({ method: 'POST', url: '/api/playback', headers, payload: {
      episodeId: 'ep-a', capabilities: { h264: true, hevc: false, av1: false }, previousSessionId: reused.sessionId,
      streamId: '1', startPosition: 27, refreshRejectedCandidate: true
    } });
    if (status === 403 || status === 410) {
      const response = await refresh();
      assert.equal(response.statusCode, 200, response.body);
      const fresh = response.json<PlaybackSession>();
      assert.equal(fresh.streamId, '0');
      assert.equal(fresh.startPosition, 27);
      assert.equal(fresh.reusedCandidate, undefined);
      assert.equal(state.calls, calls + 1);
      await release(fresh);
    } else assert.equal(state.calls, calls);
    const before = state.calls;
    assert.equal((await refresh()).statusCode, 409);
    assert.equal(state.calls, before);
    await release(reused);
  }
});

test('refresh preserves the selected index for candidates with generated server labels', async t => {
  const { app, downloads, play, state, headers } = await fixture(t);
  state.qualities = ['', ''];
  const first = await play();
  const selected = first.streamId === '0' ? '1' : '0';
  const reused = await play({ previousSessionId: first.sessionId, streamId: selected });
  state.status = 410;
  await app.inject({ url: reused.url, headers });
  t.mock.method(downloads, 'withSaved', () => assert.fail('refresh must reopen the rejected remote selection'));
  const fresh = await play({ previousSessionId: reused.sessionId, streamId: selected, refreshRejectedCandidate: true });
  assert.equal(fresh.streamId, selected);
  assert.equal(state.calls, 2);
});

test('a reused HLS selection can recover once until its first main media segment succeeds', async t => {
  const { app, remotePlayback, play, release, state, headers } = await fixture(t, 'm3u8');
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=640000\nvariant';
  const variant = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXT-X-MAP:URI="init"\n#EXTINF:2,\nsegment\n#EXT-X-ENDLIST';
  let denied = '', status = 403;
  t.mock.method(remotePlayback as unknown as { transport: () => unknown }, 'transport', async (url: string) => {
    const name = new URL(url).pathname.split('/').pop()!;
    const body = name.endsWith('.m3u8') ? master : name === 'variant' ? variant : 'bytes';
    return { url, response: Object.assign(Readable.from([Buffer.from(body)]), {
      statusCode: name === denied ? status : 200, headers: { 'content-type': 'application/octet-stream' }
    }) };
  });
  const get = (url: string) => app.inject({ url, headers });
  const childUrl = (list: string) => list.split('\n').find(line => line.startsWith('/api/'))!;
  for (const failure of ['variant', 'segment', 'after-start']) {
    for (const denial of [403, 410]) {
      denied = ''; status = denial;
      const first = await play(), calls = state.calls;
      const reused = await play({ previousSessionId: first.sessionId, streamId: '1' });
      await release(first);
      assert.equal(reused.reusedCandidate, true);
      const variantUrl = childUrl((await get(reused.url)).body);
      let target = variantUrl;
      if (failure !== 'variant') {
        const media = await get(variantUrl);
        assert.equal(media.statusCode, 200);
        for (const [, url] of media.body.matchAll(/URI="([^"]+)"/g)) assert.equal((await get(url)).body, 'bytes');
        target = childUrl(media.body);
        if (failure === 'after-start') assert.equal((await get(target)).body, 'bytes');
      }
      denied = failure === 'variant' ? 'variant' : 'segment';
      assert.equal((await get(target)).statusCode, 502);
      // A master reload while the player reports the fatal error cannot consume or rearm recovery.
      assert.equal((await get(reused.url)).statusCode, 200);
      const refresh = () => app.inject({ method: 'POST', url: '/api/playback', headers, payload: {
        episodeId: 'ep-a', capabilities: { h264: true, hevc: false, av1: false }, previousSessionId: reused.sessionId,
        streamId: reused.streamId, startPosition: 27, refreshRejectedCandidate: true
      } });
      if (failure !== 'after-start') {
        const opened = await refresh();
        assert.equal(opened.statusCode, 200, opened.body);
        const fresh = opened.json<PlaybackSession>();
        assert.equal(fresh.reusedCandidate, undefined);
        assert.equal(fresh.streamId, reused.streamId);
        assert.equal(fresh.startPosition, 27);
        await release(fresh);
      }
      assert.equal((await refresh()).statusCode, 409);
      assert.equal(state.calls, calls + Number(failure !== 'after-start'));
      await release(reused);
    }
  }
});
