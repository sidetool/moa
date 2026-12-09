import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { buildApp } from '../src/app.js';
import { PlaybackPreparations } from '../src/playback/preparations.js';
import type { invokeMangayomi } from '../src/sources/extensions/index.js';

const body = { episodeId: 'e', capabilities: { h264: true, hevc: false, av1: false } };
function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { release, promise };
}

test('prepare and in-flight adoption use one extraction and create a session only upon playback', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'moa-prepare-'));
  const { app, db, sources, remotePlayback } = await buildApp({ dataDir: dir, mediaRoot: dir, webDir: dir }, false);
  const entered = gate(), pending = gate(), adopting = gate();
  t.after(async () => { pending.release(); await app.close(); await rm(dir, { recursive: true }); });
  const profile = (await app.inject({ method: 'POST', url: '/api/profiles', payload: { name: 'Viewer' } })).json().id;
  const headers = { 'x-moa-profile': profile };
  const entry = JSON.stringify({ id:'s', name:'Source', format:'mangayomi-js', lang:'en', baseUrl:'https://fixture.invalid' });
  db.run('INSERT INTO source_entries(id,repository,entry,installed_entry,code,enabled) VALUES(?,?,?,?,?,1)', 's','fixture',entry,entry,'fixture');
  db.run("INSERT INTO media VALUES('m',NULL,'Title','series','{}','2026')");
  db.run("INSERT INTO episodes VALUES('e','m',1,1,'Episode',0,NULL)");
  db.run("INSERT INTO source_media VALUES('m','s','/title',0)");
  db.run("INSERT INTO source_episodes VALUES('e','/episode')");
  let calls = 0;
  t.mock.method(sources as unknown as { runtime: typeof invokeMangayomi }, 'runtime', async () => {
    calls++; entered.release(); await pending.promise;
    return { result:[{url:'https://fixture.invalid/stream.mp4',quality:'720p'}], changes:{ seen:'yes' } };
  });
  const prepare = () => app.inject({method:'POST',url:'/api/playback/prepare',headers,payload:body});
  const play = (prepareId: string) => app.inject({method:'POST',url:'/api/playback',headers,payload:{...body,prepareId,startPosition:42}});
  const { prepareId, expiresAt } = (await prepare()).json();
  assert.equal(typeof prepareId,'string');
  assert.ok(expiresAt > Date.now());
  await entered.promise;
  assert.equal((await prepare()).json().prepareId,prepareId);
  assert.equal(remotePlayback.sessions.size,0);
  assert.equal(db.get('SELECT count(*) AS n FROM progress')?.n,0);
  assert.equal(sources.row('s').preferences,'{}');
  const adopt = remotePlayback.preparations.adopt.bind(remotePlayback.preparations);
  t.mock.method(remotePlayback.preparations,'adopt',(...args:Parameters<typeof adopt>)=>{
    const result=adopt(...args); adopting.release(); return result;
  });
  const playback = play(prepareId).then(response=>response);
  await adopting.promise;
  assert.equal((await app.inject({method:'DELETE',url:'/api/playback/prepare/'+prepareId,headers})).statusCode,204);
  pending.release();
  const response=await playback;
  assert.equal(response.statusCode,200,response.body);
  assert.equal(response.json().startPosition,42);
  assert.equal(remotePlayback.sessions.size,1);
  assert.equal(calls,1);
  assert.equal(JSON.parse(sources.row('s').preferences).seen,'yes');
  assert.equal((await play(prepareId)).statusCode,200);
  assert.equal(calls,2,'consumed handle falls back to normal extraction');
  for (const patch of [{episodeId:'local'}, {location:'saved'}]) {
    const res=await app.inject({method:'POST',url:'/api/playback/prepare',headers,payload:{...body,...patch}});
    assert.deepEqual(res.json(),{prepareId:null});
  }
  const discarded = (await prepare()).json().prepareId;
  assert.ok(discarded);
  const changed = await app.inject({method:'PATCH',url:'/api/settings',headers,payload:{preferredQuality:'480'}});
  assert.equal(changed.statusCode,200);
  assert.equal((await play(discarded)).statusCode,200);
  assert.equal(calls,4,'settings change retires even a completed preparation');

  db.run("INSERT INTO source_network(source_id,browser) VALUES('s',1)");
  assert.deepEqual((await prepare()).json(),{prepareId:null});
  db.run("DELETE FROM source_network WHERE source_id='s'");
  db.run("UPDATE source_entries SET installed_entry=json_set(installed_entry,'$.format','aniyomi-apk') WHERE id='s'");
  assert.deepEqual((await prepare()).json(),{prepareId:null});
  assert.equal(calls,4);
});

test('prepared candidates expire after completion, honor signed URLs and reject stale or foreign claims', async () => {
  let now=1_800_000_000_000, revision='first', quality='720', saved=false, url='https://fixture.invalid/media';
  let commits=0, signal:AbortSignal | undefined;
  const db={get(sql:string){return sql.includes('download_assets') ? saved : {kids:0};},settings:()=>({preferredQuality:quality})};
  const sources={ videoPreparationKey:()=>revision, tryPrepareVideos(_id:string,cancel:AbortSignal){
    signal=cancel;
    return Promise.resolve({ videos:[{url}],commit:()=>{commits++;} });
  } };
  const tickets=new PlaybackPreparations(db as any,sources as any,()=>now);
  const prepare=async()=>{
    const ticket=tickets.prepare('account','profile',body);
    assert.ok(ticket.prepareId);
    await new Promise(resolve=>setImmediate(resolve));
    return ticket.prepareId;
  };
  const adopt=(ticket:string)=>tickets.adopt('account','profile',body,ticket);
  try{
    let id=await prepare();
    assert.deepEqual(tickets.prepare('other','other',body),{prepareId:null});
    tickets.cancel('other','profile',id);
    assert.equal(await tickets.adopt('other','profile',body,id),undefined);
    assert.equal(await adopt('stale-handle'),undefined);
    now+=14_999;
    assert.equal((await adopt(id))?.()?.length,1);
    id=await prepare(); now+=15_000;
    assert.equal(await adopt(id),undefined);
    url='https://fixture.invalid/media?Expires='+String(Math.floor(now/1000)+8);
    id=await prepare(); now+=3001;
    assert.equal(await adopt(id),undefined);
    const stamp=new Date(now).toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'Z');
    url='https://fixture.invalid/media?X-Amz-Date='+stamp+'&X-Amz-Expires=3';
    id=await prepare(); assert.equal(await adopt(id),undefined);
    url='https://fixture.invalid/media';
    for(const change of [()=>{revision='second';},()=>{quality='480';},()=>{saved=true;}]){
      id=await prepare();change();assert.equal(await adopt(id),undefined);assert.ok(signal?.aborted);
    }
    saved=false;id=await prepare();
    assert.equal(await tickets.adopt('account','profile',{...body,streamId:'1'},id),undefined);
    id=await prepare();tickets.cancel('account','profile',id);
    assert.ok(signal?.aborted);assert.equal(await adopt(id),undefined);
    id=tickets.prepare('account','profile',body,'tv').prepareId!;
    assert.ok(id);
    tickets.profileChanged('account','second-profile','phone');
    assert.deepEqual(tickets.prepare('account','second-profile',body,'phone'),{prepareId:null});
    assert.equal(await tickets.adopt('account','second-profile',body,undefined,'phone'),undefined);
    assert.ok(!signal?.aborted);
    tickets.profileChanged('account','second-profile','tv');
    assert.ok(signal?.aborted);
    assert.equal(commits,1);
  }finally{tickets.close();}
});
