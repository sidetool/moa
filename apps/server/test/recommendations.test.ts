import { Tmdb } from '../src/metadata/tmdb.js';
import { Shorts } from '../src/shorts/service.js';
import { Catalog } from '../src/catalog/service.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/db.js';
import { Recommendations } from '../src/profiles/recommendations.js';
import type { MetadataCandidate } from '@moa/shared';

const clock = Date.parse('2026-10-11T12:00:00.000Z');
const candidate = (id: number, title = `Candidate ${id}`): MetadataCandidate => ({ kind: 'movie', id, title });
async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'moa-recommendations-'));
  const db = new Store(dir, new DatabaseSync(':memory:'));
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  for (const id of ['viewer', 'other', 'kids']) db.run('INSERT INTO profiles(id,name,color,kids,created_at) VALUES(?,?,?,?,?)', id, id, '#fff', Number(id === 'kids'), '2026');
  const catalog = new Catalog(db);
  const tmdb = { enabled: true, titleRefreshing: () => false, warmRecommendationTitle: async (_kind: string, _id: number) => {} };
  const service = new Recommendations(catalog, tmdb, () => clock);
  const detail = (id: number, similar: unknown[] = [], certification = 'ALL') => db.run('INSERT OR REPLACE INTO tmdb_titles VALUES(?,?,?,?,?)', 'movie', id, JSON.stringify({ certification }), JSON.stringify({ similar }), clock);
  const title = (id: string, externalId: number, profile = 'viewer', position = 400, updated = '2026-10-10T00:00:00.000Z') => {
    db.run('INSERT INTO media VALUES(?,NULL,?,?,?,?)', id, id, 'movie', '{}', updated);
    db.run('INSERT INTO episodes VALUES(?,?,?,?,?,?,?)', id, id, 1, 1, 'Episode', 1200, null);
    db.run("INSERT INTO tmdb_links(media_id,kind,tmdb_id,status,checked_at) VALUES(?,'movie',?,'manual',?)", id, externalId, clock);
    if (position >= 0) db.run('INSERT INTO progress VALUES(?,?,?,?,?,?)', profile, id, position, 1200, 0, updated);
  };
  return { catalog, db, service, tmdb, title, detail };
}
const keys = (service: Recommendations, profile = 'viewer') => service.get(profile).items.map(r => r.key);

test('recommendations use recent substantial confirmed history and deduplicate source aliases', async t => {
  const { db, service, title, detail } = await fixture(t);
  title('seed', 1); title('alias', 1); title('brief', 2, 'viewer', 10);
  title('old', 3, 'viewer', 500, '2026-01-01T00:00:00.000Z'); title('ambiguous', 4); title('live', 5);
  db.run("UPDATE tmdb_links SET status='ambiguous' WHERE media_id='ambiguous'");
  db.run("UPDATE media SET metadata=? WHERE id='live'", JSON.stringify({ live: true }));
  for (let n = 1; n <= 5; n++) detail(n, [candidate(100 + n)]);
  assert.deepEqual(keys(service), ['movie:101']);
  assert.match(service.get('viewer').items[0].reason, /seed|alias/);
  assert.equal(service.get('other').status, 'insufficient-history');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM progress')!.n, 6, 'recommendation dedupe never merges stored progress');
});

test('seen exclusions and dismiss/undo/reset apply immediately and stay profile scoped', async t => {
  const { db, service, title, detail } = await fixture(t);
  title('seed', 1); title('seen-alias', 2, 'viewer', 1); title('available', 3, 'viewer', -1);
  detail(1, [candidate(2), candidate(3), candidate(4)]);
  db.run('INSERT INTO progress SELECT ?,episode_id,position,duration,completed,updated_at FROM progress WHERE episode_id=?', 'other', 'seed');
  assert.deepEqual(keys(service), ['movie:3', 'movie:4']);
  assert.equal(service.get('viewer').items[0].href, '/title/available');
  assert.equal(service.get('viewer').items[1].href, '/search?q=Candidate%204');
  service.dismiss('viewer', 'movie:3'); service.dismiss('viewer', 'movie:3');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM recommendation_feedback')!.n, 1);
  assert.deepEqual(keys(service), ['movie:4']); assert.ok(keys(service, 'other').includes('movie:3'));
  service.dismiss('viewer', 'movie:3', true); assert.ok(keys(service).includes('movie:3'));
  service.dismiss('viewer', 'movie:4'); service.reset('viewer'); assert.ok(keys(service).includes('movie:4'));
  assert.throws(() => service.dismiss('viewer', 'movie:0'), { error: 'invalid-recommendation' });
  db.run("DELETE FROM progress WHERE profile_id='viewer'");
  assert.deepEqual(service.get('viewer'), { items: [], status: 'insufficient-history' });
});

test('recommendation reasons and candidates reuse Korean TMDB titles without changing history or fetching', async t => {
  const { db, service, tmdb, title, detail } = await fixture(t);
  title('English history title', 1); title('English saved title', 2, 'viewer', -1);
  detail(1, [candidate(10, 'English candidate'), candidate(11, 'Original fallback')]); detail(2, [candidate(20)]); detail(10);
  for (const [id, title] of [[1, '시청 작품'], [2, '저장 작품'], [10, '한국어 추천 작품']] as const)
    db.run('UPDATE tmdb_titles SET card=? WHERE tmdb_id=?', JSON.stringify({ title }), id);
  db.run('INSERT INTO watchlist VALUES(?,?,?)', 'viewer', 'English saved title', '2026-10-10');
  const progress = db.all('SELECT * FROM progress'), media = db.all('SELECT * FROM media');
  let calls = 0; tmdb.warmRecommendationTitle = async () => { calls++; };
  const items = service.get('viewer').items;
  assert.equal(items[0].title, '한국어 추천 작품');
  assert.equal(items[0].href, `/search?q=${encodeURIComponent('한국어 추천 작품')}`);
  assert.equal(items[0].reason, '시청 작품 시청 기록을 바탕으로 추천');
  assert.equal(items.find(item => item.id === 11)?.title, 'Original fallback');
  assert.equal(items.find(item => item.id === 20)?.reason, '내 목록의 저장 작품 기반 추천');
  db.run('INSERT INTO watchlist VALUES(?,?,?)', 'viewer', 'English history title', '2026-10-10');
  assert.equal(service.get('viewer').items[0].reason, '시청 작품 시청 기록과 내 목록을 바탕으로 추천');
  assert.equal(service.get('other').status, 'insufficient-history');
  assert.equal(calls, 0);
  assert.deepEqual(db.all('SELECT * FROM progress'), progress);
  assert.deepEqual(db.all('SELECT * FROM media'), media);
});

test('existing metadata warmup supplies Korean titles when a watched work has no cached detail', async t => {
  const { db, service, tmdb, title, detail } = await fixture(t);
  title('Uncached original', 1);
  let calls = 0;
  tmdb.warmRecommendationTitle = async () => {
    calls++;
    await new Promise<void>(resolve => setImmediate(resolve));
    detail(1, [candidate(10, '한국어 추천')]);
    db.run('UPDATE tmdb_titles SET card=? WHERE tmdb_id=1', JSON.stringify({ title: '새 한국어 제목' }));
  };
  assert.deepEqual(service.get('viewer'), { items: [], status: 'ready', refreshAfterMs: 3000 });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(service.get('viewer').items[0].reason, '새 한국어 제목 시청 기록을 바탕으로 추천');
  assert.equal(calls, 1);
});

test('kids recommendations filter both seed reasons and external candidates using cached ratings', async t => {
  const { service, title, detail } = await fixture(t);
  title('safe-seed', 1, 'kids'); title('adult-seed', 2, 'kids');
  detail(1, [candidate(10), candidate(11), candidate(12)]); detail(2, [candidate(13)], '19');
  detail(10); detail(11, [], '19'); detail(13);
  assert.deepEqual(keys(service, 'kids'), ['movie:10'], 'unknown rating and adult seed evidence are excluded');
  assert.match(service.get('kids').items[0].reason, /safe-seed/);
});

test('disabled/unconfigured states and background TMDB failures do not block cached results', async t => {
  const { db, service, tmdb, title, detail } = await fixture(t);
  title('seed', 1); detail(1, [candidate(10)]);
  db.run('INSERT INTO settings VALUES(?,?)', 'viewer', JSON.stringify({ recommendationsEnabled: false }));
  assert.deepEqual(service.get('viewer'), { items: [], status: 'disabled' });
  db.run('DELETE FROM settings'); tmdb.enabled = false;
  assert.equal(service.get('viewer').status, 'unconfigured'); tmdb.enabled = true;
  db.run('UPDATE tmdb_titles SET fetched_at=0');
  let calls = 0; tmdb.warmRecommendationTitle = async () => { calls++; throw Error('synthetic outage'); };
  assert.deepEqual(keys(service), ['movie:10']); assert.equal(calls, 1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(keys(service), ['movie:10']); assert.equal(calls, 1, 'failed warmup is bounded');
});

test('candidate validation and duplicate entries cannot produce repeated recommendations', async t => {
  const { service, title, detail } = await fixture(t);
  title('seed', 1);
  detail(1, [candidate(10), candidate(10), { kind: 'movie', id: -1, title: 'Invalid' }, { kind: 'tv', id: 0, title: 'Invalid' }, { kind: 'movie', id: 11, title: ' ' }, { kind: 'url', id: 12, title: 'Invalid' }, candidate(13)]);
  assert.deepEqual(keys(service), ['movie:10', 'movie:13']);
  assert.deepEqual(keys(service), keys(service), 'ordering is stable across repeated reads');
});

test('watchlist alone creates recommendations, excludes saved works and updates immediately on removal',async t=>{
  const {db,service,title,detail}=await fixture(t);
  title('saved',1,'viewer',-1);title('later',2,'viewer',-1);title('foreign',3,'other',-1);
  for(const [owner,id] of [['viewer','saved'],['viewer','later'],['other','foreign']])db.run('INSERT INTO watchlist VALUES(?,?,?)',owner,id,'2026-10-10');
  detail(1,[candidate(1),candidate(2),candidate(10)]);detail(2,[]);detail(3,[candidate(30)]);
  assert.deepEqual(keys(service),['movie:10']);assert.match(service.get('viewer').items[0].reason,/내 목록/);
  assert.deepEqual(keys(service,'other'),['movie:30']);
  service.dismiss('viewer','movie:10');assert.deepEqual(keys(service),[]);service.reset('viewer');
  db.run("DELETE FROM watchlist WHERE profile_id='viewer'");assert.equal(service.get('viewer').status,'insufficient-history');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM progress')!.n,0);
});

test('duplicate saved aliases cannot boost a candidate and history overlap is counted once',async t=>{
  const {db,service,title,detail}=await fixture(t);
  title('watched',1);title('saved',2,'viewer',-1);detail(1,[candidate(10)]);detail(2,[candidate(20)]);
  db.run('INSERT INTO watchlist VALUES(?,?,?)','viewer','saved','2026-10-10');
  assert.deepEqual(keys(service),['movie:10','movie:20']);
  for(let i=0;i<6;i++){title(`alias-${i}`,2,'viewer',-1);db.run('INSERT INTO watchlist VALUES(?,?,?)','viewer',`alias-${i}`,'2026-10-10');}
  assert.deepEqual(keys(service),['movie:10','movie:20']);
  db.run('INSERT INTO watchlist VALUES(?,?,?)','viewer','watched','2026-10-11');
  assert.deepEqual(keys(service),['movie:10','movie:20']);assert.match(service.get('viewer').items[0].reason,/시청 기록과 내 목록/);
});

test('saved seeds honor confirmed matching, live exclusion and kids policy',async t=>{
  const {db,service,title,detail}=await fixture(t);
  for(const [id,n] of [['safe',1],['adult',2],['unknown',3],['live',4],['ambiguous',5]] as const){
    title(id,n,'kids',-1);db.run('INSERT INTO watchlist VALUES(?,?,?)','kids',id,'2026-10-10');
    if(id!=='unknown')detail(n,[candidate(n+10)],id==='adult'?'19':'ALL');detail(n+10);
  }
  db.run("UPDATE media SET metadata=? WHERE id='live'",JSON.stringify({live:true}));
  db.run("UPDATE tmdb_links SET status='ambiguous' WHERE media_id='ambiguous'");
  assert.deepEqual(keys(service,'kids'),['movie:11']);
});

test('recommendations return up to forty distinct items without increasing the seed/candidate budgets',async t=>{
  const {service,title,detail}=await fixture(t);
  for(let s=1;s<=5;s++){title(`seed-${s}`,s);detail(s,Array.from({length:18},(_,i)=>candidate(100+s*20+i)));}
  const result=service.get('viewer');
  assert.equal(result.items.length,40);assert.equal(new Set(result.items.map(r=>r.key)).size,40);
});

test('uncached lower-ranked seeds are warmed without bypassing the two-request concurrency bound',async t=>{
  const {service,tmdb,title,detail}=await fixture(t);
  const calls:number[]=[];const releases:Array<()=>void>=[];
  for(let s=1;s<=8;s++){title(`seed-${s}`,s,'viewer',400,`2026-10-${String(11-s).padStart(2,'0')}T00:00:00.000Z`);if(s<=5)detail(s,[]);}
  tmdb.warmRecommendationTitle=async (_kind,id)=>{calls.push(id);await new Promise<void>(resolve=>releases.push(resolve));};
  service.get('viewer');assert.deepEqual(calls,[6,7]);
  service.get('viewer');assert.equal(calls.length,2);
  releases.splice(0).forEach(resolve=>resolve());await new Promise<void>(resolve=>setImmediate(resolve));
  service.get('viewer');assert.deepEqual(calls,[6,7,8]);
  releases.splice(0).forEach(resolve=>resolve());await new Promise<void>(resolve=>setImmediate(resolve));
});

test('AniList is opt-in supplementation, preserves TMDB order/IDs and obeys per-profile exclusions',async t=>{
  const {catalog,db,tmdb,title,detail}=await fixture(t);title('seed',1);detail(1,[candidate(10)]);
  db.run('UPDATE tmdb_titles SET card=? WHERE tmdb_id=1',JSON.stringify({genreIds:[16],title:'한국어 애니 제목',originalTitle:'Synthetic Anime',year:2024,certification:'ALL'}));
  let calls=0;const supplemental={refreshing:()=>false,close(){},lookup(){calls++;return [candidate(10),{...candidate(20),genreIds:[16]},candidate(30)];}};
  const service=new Recommendations(catalog,tmdb,()=>clock,supplemental);
  assert.deepEqual(keys(service),['movie:10']);assert.equal(calls,0);
  db.run('INSERT INTO settings VALUES(?,?)','viewer',JSON.stringify({anilistRecommendationsEnabled:true}));
  assert.deepEqual(keys(service),['movie:10','movie:20','movie:30']);assert.equal(service.get('viewer').items[1].reason,'한국어 애니 제목 기반 애니 추천 · AniList');
  service.dismiss('viewer','movie:20');assert.deepEqual(keys(service),['movie:10','movie:30']);
  title('saved',30,'viewer',-1);db.run("INSERT INTO watchlist VALUES('viewer','saved','2026-10-10')");
  assert.deepEqual(keys(service),['movie:10']);
  const before=calls;assert.equal(service.get('other').status,'insufficient-history');assert.equal(calls,before);
  db.run("UPDATE profiles SET kids=1 WHERE id='viewer'");detail(10,[],'ALL');service.get('viewer');assert.equal(calls,before);
  assert.equal(db.get("SELECT tmdb_id FROM tmdb_links WHERE media_id='seed'")!.tmdb_id,1);
  service.close();
});

test('AniList is not consulted for season-specific and unidentified evidence',async t=>{
  const {catalog,db,tmdb,title,detail}=await fixture(t);title('seed',1);detail(1,[candidate(10)]);
  db.run('INSERT INTO settings VALUES(?,?)','viewer',JSON.stringify({anilistRecommendationsEnabled:true}));
  let calls=0;const service=new Recommendations(catalog,tmdb,()=>clock,{refreshing:()=>false,close(){},lookup(){calls++;return[];}});
  service.get('viewer');assert.equal(calls,0);
  db.run('UPDATE tmdb_titles SET card=? WHERE tmdb_id=1',JSON.stringify({genreIds:[16],title:'Localized',originalTitle:'Synthetic Anime',year:2024}));
  db.run("UPDATE tmdb_links SET season=2 WHERE media_id='seed'");service.get('viewer');assert.equal(calls,0);
  service.close();
});

test('home and shorts choose a detail-visible edition with available episodes before a newer alias', async t => {
  const { catalog, db, service, title, detail } = await fixture(t);
  title('seed', 1);
  detail(1, [{...candidate(10), genreIds:[18]}]);
  detail(10);
  db.db.exec(`CREATE TABLE source_entries(id TEXT PRIMARY KEY, enabled INTEGER, code TEXT);
    CREATE TABLE source_media(media_id TEXT PRIMARY KEY, source_id TEXT);
    INSERT INTO source_entries VALUES ('a',1,'fixture'),('b',0,'fixture'),('c',1,NULL);`);
  for (const [index, source] of ['a','a','a','b','c'].entries()) {
    const id = 'edition-' + index;
    title(id, 10, 'viewer', -1, '2026-10-0' + (index + 1));
    db.run('INSERT INTO source_media VALUES(?,?)', id, source);
  }
  // A retained progress row for a withdrawn episode is not evidence of availability.
  catalog.details.observe('edition-1', [], false);
  db.run('DELETE FROM episodes WHERE media_id=?', 'edition-2');
  assert.throws(() => catalog.assertDetailAvailable('edition-3'), {statusCode:404});
  assert.throws(() => catalog.assertDetailAvailable('edition-4'), {statusCode:404});
  db.run("INSERT INTO settings VALUES('viewer',?)", JSON.stringify({shortsEnabled:true, shortsMode:'personal'}));
  const shorts = new Shorts(catalog, {
    enabled:true, configurationRevision:0, shortPopular:async () => [], shortTrailers:async () => ({adult:false, trailers:[]})
  }, service, {check:async () => ({checked:true, trailers:[]})});
  t.after(() => shorts.close());
  const targets = async () => [service.get('viewer').items[0].href, (await shorts.feed('viewer')).items[0].href];
  assert.deepEqual(await targets(), ['/title/edition-0','/title/edition-0']);
  db.run("INSERT INTO progress SELECT 'kids',episode_id,position,duration,completed,updated_at FROM progress WHERE profile_id='viewer'");
  db.run('UPDATE media SET metadata=? WHERE id=?', JSON.stringify({adult:true}), 'edition-0');
  assert.equal(service.get('kids').items[0].href, '/title/edition-2');
  catalog.removingSources = new Set(['a']);
  assert.throws(() => catalog.assertDetailAvailable('edition-0'), {statusCode:409});
  assert.deepEqual(await targets(), ['/search?q=Candidate%2010','/search?q=Candidate%2010']);
});

for (const stale of [false,true]) test(`recommendation polls through the title cache write (${stale ? 'expired' : 'missing'})`, async t => {
  t.mock.timers.enable({apis:['Date'], now:clock});
  const { catalog, db, title, detail } = await fixture(t);
  title('seed', 1);
  title('independent', 2, 'other');
  detail(2);
  if (stale) {
    detail(1, [candidate(9)]);
    db.run('UPDATE tmdb_titles SET fetched_at=? WHERE tmdb_id=1', clock - 86400_000);
  }
  db.run("INSERT INTO admin_settings VALUES('catalogRefreshMinutes','1')");
  let release!: (response: Response) => void;
  const paths: string[] = [];
  const tmdb = new Tmdb(db, () => {}, {token:'fixture', fetch:async url => {
    paths.push(new URL(String(url)).pathname);
    return new Promise<Response>(resolve => { release = resolve; });
  }});
  t.after(() => tmdb.close());
  const service = new Recommendations(catalog, tmdb);
  const first = service.get('viewer');
  assert.equal(first.refreshAfterMs, 3000);
  assert.deepEqual(first.items.map(item => item.id), stale ? [9] : []);
  t.mock.timers.tick(3000);
  assert.equal(service.get('viewer').refreshAfterMs, 3000);
  assert.equal(service.get('other').refreshAfterMs, undefined);
  assert.deepEqual(paths, ['/3/movie/1']);
  release(Response.json({title:'Fresh title', recommendations:{results:[{id:10,title:'Fresh neighbor',poster_path:'/poster'}]}}));
  await new Promise<void>(resolve => setImmediate(resolve));
  const fresh = service.get('viewer');
  assert.deepEqual(fresh.items.map(item => item.id), [10]);
  assert.equal(fresh.refreshAfterMs, undefined);
  assert.deepEqual(paths, ['/3/movie/1']);
});

test('a stalled title stops polling and a failed title observes the retry interval', async t => {
  const { catalog, tmdb, title } = await fixture(t);
  title('seed', 1);
  let now = clock, attempts = 0, reject!: (error: Error) => void;
  tmdb.warmRecommendationTitle = async () => {
    attempts++;
    await new Promise<void>((_, fail) => { reject = fail; });
  };
  const service = new Recommendations(catalog, tmdb, () => now);
  assert.equal(service.get('viewer').refreshAfterMs, 3000);
  now += 30_000;
  assert.equal(service.get('viewer').refreshAfterMs, undefined);
  reject(new Error('outage'));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(service.get('viewer').refreshAfterMs, undefined);
  assert.equal(attempts, 1);
  now = clock + 3600_000;
  assert.equal(service.get('viewer').refreshAfterMs, 3000);
  assert.equal(attempts, 2);
  reject(new Error('outage'));
});

test('four later votes totaling 1.894 outrank the first 108 distinct neighbors', async t => {
  const { service, title, detail } = await fixture(t);
  for (let index = 0; index < 10; index++) {
    const id = index + 1;
    title(`seed-${id}`, id, 'viewer', 400, new Date(clock - (index + 1) * 60_000).toISOString());
    detail(id, index < 6
      ? Array.from({length:18}, (_, rank) => candidate(100 + index * 18 + rank))
      : [candidate(999)]);
  }
  const items = service.get('viewer').items;
  assert.equal(items.length, 40);
  assert.equal(items[0].id, 999);
  assert.match(items[0].reason, /seed-7.*추가 근거 3편/);
  assert.equal(items[1].id, 100);
});

test('the recommendation reason follows the largest individual vote', async t => {
  const { service, title, detail } = await fixture(t);
  title('first', 1);
  title('strongest', 2, 'viewer', 400, '2026-10-09');
  detail(1, [candidate(10),candidate(11),candidate(12),candidate(20)]);
  detail(2, [candidate(20),candidate(20)]);
  const [top] = service.get('viewer').items;
  assert.equal(top.id, 20);
  assert.match(top.reason, /strongest.*추가 근거 1편/);
});

test('genre diversity uses neighbor IDs without a card and falls back to legacy cards', async t => {
  const { db, service, title, detail } = await fixture(t);
  title('seed', 1);
  const items = Array.from({length:6}, (_, index) => ({...candidate(10+index), genreIds:[index === 5 ? 35 : 18]}));
  const order = () => service.get('viewer').items.map(item => item.id);
  detail(1, items);
  assert.deepEqual(order(), [10,11,12,13,15,14]);
  for (const item of items) {
    detail(item.id);
    db.run('UPDATE tmdb_titles SET card=? WHERE tmdb_id=?', JSON.stringify({genreIds:[35]}), item.id);
  }
  assert.deepEqual(order(), [10,11,12,13,15,14], 'candidate IDs take precedence over a disagreeing card');
  detail(1, items.map(item => candidate(item.id)));
  for (const item of items)
    db.run('UPDATE tmdb_titles SET card=? WHERE tmdb_id=?', JSON.stringify({genres:[item.id === 15 ? 'Comedy' : 'Drama']}), item.id);
  assert.deepEqual(order(), [10,11,12,13,15,14]);
});

test('excluded and kids-blocked candidates do not consume top-100 places', async t => {
  const { service, title, detail } = await fixture(t);
  for (let index = 0; index < 10; index++) {
    const id = index + 1;
    title(`seed-${id}`, id, 'kids', 400, new Date(clock - (index + 1) * 60_000).toISOString());
    const items = Array.from({length:18}, (_, rank) => candidate(100 + index * 18 + rank));
    detail(id, items);
    for (const item of items) {
      if (item.id < 160) service.dismiss('kids', `movie:${item.id}`);
      detail(item.id, [], item.id < 220 ? '19' : 'ALL');
    }
  }
  const items = service.get('kids').items;
  assert.equal(items.length, 40);
  assert.ok(items.every(item => item.id >= 220));
});

test('a detail retry fills the shared recommendation title without waiting for its season', async t => {
  const { catalog, db, title } = await fixture(t);
  title('seed', 1);
  db.run("UPDATE tmdb_links SET kind='tv' WHERE media_id='seed'");
  let calls = 0, finishTitle!: (r: Response) => void, finishSeason!: (r: Response) => void;
  const tmdb = new Tmdb(db, () => {}, {token:'fixture', fetch:async url => {
    if (String(url).includes('/season/')) return new Promise<Response>(resolve => { finishSeason = resolve; });
    if (++calls === 1) return new Response(null, {status:503});
    return new Promise<Response>(resolve => { finishTitle = resolve; });
  }});
  t.after(() => tmdb.close());
  const service = new Recommendations(catalog, tmdb, () => clock);
  assert.equal(service.get('viewer').refreshAfterMs, 3000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(service.get('viewer').refreshAfterMs, undefined);

  const detailWork = tmdb.refreshDetail('seed');
  assert.equal(service.get('viewer').refreshAfterMs, 3000);
  assert.equal(calls, 2);
  finishTitle(Response.json({name:'Fresh seed', recommendations:{results:[{id:10,name:'Neighbor',poster_path:'/poster'}]}}));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(tmdb.detailRefreshing('seed'));
  assert.deepEqual(keys(service), ['tv:10']);
  assert.equal(service.get('viewer').refreshAfterMs, undefined);
  finishSeason(Response.json({episodes:[]}));
  await detailWork;
});
