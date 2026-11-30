import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Store} from '../src/db.js';
import {Tmdb} from '../src/metadata/tmdb.js';
import {PluginReviews} from '../src/plugins/reviews.js';
import {buildApp} from '../src/app.js';
import {pluginPackage} from '../src/plugins/service.js';
const candidate={id:1,isAdult:false,title:{native:'例',english:'Example',romaji:'Rei'},startDate:{year:2023},format:'TV'};
const reviews={Media:{id:1,isAdult:false,reviews:{nodes:[{mediaId:1,summary:'<b>Review</b>',body:'<p>Text</p>',siteUrl:'https://anilist.co/review/12',user:{name:'Writer'}},{mediaId:2,summary:'Wrong title',siteUrl:'https://anilist.co/review/13'},{mediaId:1,siteUrl:'javascript:alert(1)'}]}}};
async function fixture(){const dir=await mkdtemp(path.join(tmpdir(),'moa-reviews-'));const db=new Store(dir);db.run("INSERT INTO profiles(id,name,color,kids,created_at) VALUES('p','P','blue',0,'2026')");db.run("INSERT INTO media VALUES('m',NULL,'예제 애니','anime','{}','2026')");const tmdb=new Tmdb(db,()=>{},{});return {db,tmdb,close:async()=>{tmdb.close();db.close();await rm(dir,{recursive:true,force:true});}};}
test('AniList needs no credentials, requires candidate selection, caps/sanitizes replies and caches only public data',async()=>{
 const f=await fixture();let calls=0;const r=new PluginReviews(f.db,f.tmdb,{fetch:async(input,init)=>{
 assert.equal(String(input),'https://graphql.anilist.co');assert.equal(new Headers(init?.headers).has('Authorization'),false);assert.equal(init?.redirect,'error');calls++;
 const b=JSON.parse(String(init?.body));return Response.json({data:b.variables.search?{Page:{media:[candidate,{...candidate,id:2,isAdult:true}]}}:reviews});}});
 try{
 const first=await r.list('p','m','anilist');assert.equal(first.status,'select');assert.equal(first.candidates.length,1);assert.deepEqual(first.items,[]);
 assert.equal((await r.list('p','m','anilist','99')).status,'select');assert.equal(calls,1,'unrelated ID never fetched');
 const [a,b]=await Promise.all([r.list('p','m','anilist','1'),r.list('p','m','anilist','1')]);assert.deepEqual(a,b);assert.equal(calls,2);assert.equal(a.items.length,1);assert.equal(a.items[0].title,'Review');assert.equal(a.items[0].excerpt,'Text');
 f.db.run("UPDATE profiles SET kids=1 WHERE id='p'");const denied=await r.list('p','m','anilist','1');assert.equal(denied.status,'restricted');assert.deepEqual(denied.candidates,[]);assert.equal(denied.query,'');assert.equal(calls,2);
 }finally{r.close();await f.close();}
});
test('stale title/profile and remapped TMDB identity cannot return pending AniList results',async()=>{
 const f=await fixture();let release:(()=>void)|undefined;const r=new PluginReviews(f.db,f.tmdb,{fetch:async()=>{await new Promise<void>(x=>release=x);return Response.json({data:{Page:{media:[candidate]}}});}});
 try{const pending=r.list('p','m','anilist');await Promise.resolve();f.db.run("UPDATE media SET title='Changed' WHERE id='m'");release!();assert.equal((await pending).status,'unavailable');
 const next=r.list('p','m','anilist');await Promise.resolve();f.db.run("UPDATE profiles SET kids=1 WHERE id='p'");release!();assert.equal((await next).status,'restricted');
 }finally{release?.();r.close();await f.close();}
});
test('provider errors back off, oversized/GraphQL error responses fail closed',async()=>{
 const f=await fixture();try{for(const response of [()=>new Response('',{status:429}),()=>Response.json({errors:[{message:'error'}]}),()=>new Response('x'.repeat(512*1024+1))]){
 let calls=0;const r=new PluginReviews(f.db,f.tmdb,{fetch:async()=>{calls++;return response();}});
 assert.equal((await r.list('p','m','anilist')).status,'unavailable');assert.equal((await r.list('p','m','anilist')).status,'unavailable');assert.equal(calls,1);r.close();
 }}finally{await f.close();}
});
test('AniList rate limit applies across different titles and respects retry-after',async()=>{
 const f=await fixture();let calls=0,now=100_000;
 const r=new PluginReviews(f.db,f.tmdb,{fetch:async()=>{calls++;return new Response('',{status:429,headers:{'retry-after':'120'}});}},()=>now);
 try{
  assert.equal((await r.list('p','m','anilist')).status,'unavailable');
  f.db.run("UPDATE media SET title='Second' WHERE id='m'");assert.equal((await r.list('p','m','anilist')).status,'unavailable');assert.equal(calls,1);
  now+=121_000;assert.equal((await r.list('p','m','anilist')).status,'unavailable');assert.equal(calls,2);
 }finally{r.close();await f.close();}
});
test('TMDB reuses configured credentials, queries Korean first and falls back to English only when empty',async()=>{
 const f=await fixture();const languages:string[]=[];const tmdb=new Tmdb(f.db,()=>{},{token:'synthetic',fetch:async(input,init)=>{const u=new URL(String(input));assert.equal(u.pathname,'/3/tv/1/reviews');assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer synthetic');languages.push(u.searchParams.get('language')!);return Response.json({results:languages.length===1?[]:[{url:'https://www.themoviedb.org/review/abcdef',content:'良い作品でした。',author:'Writer'},{url:'https://evil.example/review/x',content:'Bad'}]});}});
 try{assert.equal((await new PluginReviews(f.db,f.tmdb).list('p','m','tmdb')).status,'unconfigured');f.db.run("INSERT INTO tmdb_links VALUES('m','tv',1,NULL,'manual',100,?)",Date.now());const r=await new PluginReviews(f.db,tmdb).list('p','m','tmdb');assert.equal(r.status,'ready');assert.equal(r.items.length,1);assert.equal(r.items[0].language,'unknown','the fallback locale does not identify the source text');assert.deepEqual(languages,['ko-KR','en-US']);}finally{tmdb.close();await f.close();}
});
test('TMDB Korean originals preserve readable paragraph breaks and skip the English page', async () => {
  const f = await fixture();
  let calls = 0;
  const tmdb = new Tmdb(f.db, () => {}, {token: 'synthetic', fetch: async input => {
    assert.equal(new URL(String(input)).searchParams.get('language'), 'ko-KR');
    calls++;
    const row = {url: 'https://www.themoviedb.org/review/abc', author: '<b>예시</b>', content: '<p>**첫 장면**이 좋았다.</p><p>다시 보고 싶다.</p>'};
    return Response.json({results: [row, row]});
  }});
  const reviews = new PluginReviews(f.db, tmdb);
  try {
    f.db.run("INSERT INTO tmdb_links VALUES('m','tv',1,NULL,'manual',100,?)", Date.now());
    const response = await reviews.list('p', 'm', 'tmdb');
    assert.deepEqual(response.items, [{title: '사용자 리뷰', excerpt: '첫 장면이 좋았다. 다시 보고 싶다.', author: '예시', date: '', url: 'https://www.themoviedb.org/review/abc', kind: 'review', language: 'ko'}]);
    assert.equal(calls, 1);
  } finally { reviews.close(); tmdb.close(); await f.close(); }
});
test('runtime rejects undeclared permission/revision/selection and checks disable after lookup',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'moa-review-api-'));let release:(()=>void)|undefined;
 const env=await buildApp({dataDir:dir,mediaRoot:dir,requireAccount:false},false,{reviews:{fetch:async()=>{await new Promise<void>(r=>release=r);return Response.json({data:{Page:{media:[candidate]}}});}}});
 try{
 env.db.run("INSERT INTO media VALUES('m',NULL,'예제','anime','{}','2026')");const profile=(await env.app.inject({method:'POST',url:'/api/profiles',payload:{name:'P'}})).json();
 const pkg=pluginPackage({apiVersion:2,id:'review-test',name:'Reviews',version:'0.1.0',description:'',placements:['app'],permissions:['reviews.read'],hooks:['title.reviews'],connect:[],script:'// test'});assert.throws(()=>pluginPackage({...pkg,permissions:[]}));
 const installed=(await env.app.inject({method:'POST',url:'/api/admin/plugins',payload:pkg})).json();
 const request=(body:object)=>env.app.inject({method:'POST',url:'/api/plugin-runtime/review-test/reviews',headers:{'x-moa-profile':profile.id},payload:body});const body={revision:installed.revision,mediaId:'m',provider:'anilist'};
 for(const invalid of [{provider:'naver'},{selection:1},{selection:'https://anilist.co/1'},{provider:'tmdb',selection:'1'}])assert.equal((await request({...body,...invalid})).statusCode,400);
 assert.equal((await request({...body,revision:'bad'})).statusCode,409);
 const pending=request(body).then(r=>r);await new Promise<void>(resolve=>{const limit=Date.now()+2000;const tick=()=>release||Date.now()>limit?resolve():setTimeout(tick,5);tick();});assert.ok(release);
 env.db.run("UPDATE website_plugins SET enabled=0 WHERE id='review-test'");release();assert.equal((await pending).statusCode,404);
 }finally{release?.();await env.app.close();await rm(dir,{recursive:true,force:true});}
});

test('inline Korean reviews use only authorized public fields, deduplicate generation and fall back to originals', {timeout: 15_000}, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'moa-inline-reviews-'));
  const source = {Media: {id: 1, isAdult: false, reviews: {nodes: [
    {mediaId: 1, summary: '<b>A quiet ending</b>', body: '<p>The final scene stayed with me.</p>', siteUrl: 'https://anilist.co/review/1', user: {name: 'Example writer'}},
    {mediaId: 1, summary: '여운이 남는 장면', body: '<p>정말 <em>인상적인</em> 장면이었다.</p><p>다시 보고 싶다.</p><script>hidden</script>', siteUrl: 'https://anilist.co/review/2', user: {name: '작가'}},
  ]}}};
  let calls = 0, rejectProvider = false;
  let gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const env = await buildApp({dataDir: dir, mediaRoot: dir, requireAccount: false}, false, {
    reviews: {fetch: async (_url, init) => Response.json({data: JSON.parse(String(init?.body)).variables.search ? {Page: {media: [candidate]}} : source})},
    translationFetch: async (_url, init) => {
      calls++;
      const request = JSON.parse(String(init?.body));
      const lines = JSON.parse(request.contents[0].parts[0].text);
      assert.deepEqual(lines, {lines: [{id: 0, text: 'A quiet ending'}, {id: 1, text: 'The final scene stayed with me.'}]});
      assert.match(request.systemInstruction.parts[0].text, /review/i);
      entered.resolve();
      await gate.promise;
      if (rejectProvider) return new Response('synthetic failure', {status: 503});
      return Response.json({candidates: [{finishReason: 'STOP', content: {parts: [{text: JSON.stringify({lines: [{id: 0, text: '잔잔한 결말'}, {id: 1, text: '<b>마지막 장면</b>이 오래도록 마음에 남았다.'}]})}]}}]});
    },
  });
  try {
    env.db.run("INSERT INTO media VALUES('private-title-id',NULL,'프로필에만 있는 제목','anime','{}','2026')");
    const member = {'x-moa-account': 'member', 'x-moa-role': 'member'};
    const profile = (await env.app.inject({method: 'POST', url: '/api/profiles', headers: member, payload: {name: '비공개 프로필'}})).json();
    const pkg = pluginPackage({apiVersion: 2, id: 'inline-reviews', name: 'Reviews', version: '0.1.0', description: '', placements: ['app'], permissions: ['reviews.read'], hooks: ['title.reviews'], connect: [], script: '// test'});
    const installed = (await env.app.inject({method: 'POST', url: '/api/admin/plugins', payload: pkg})).json();
    const request = (translate?: unknown, permission = 'subtitles.translate') => env.app.inject({
      method: 'POST', url: '/api/plugin-runtime/inline-reviews/reviews',
      headers: {...member, 'x-moa-profile': profile.id, 'x-moa-permissions': permission},
      payload: {revision: installed.revision, mediaId: 'private-title-id', provider: 'anilist', selection: '1', ...(translate !== undefined ? {translate} : {})},
    }).then(response => response);
    assert.equal((await request('yes')).statusCode, 400);
    const originals = (await request(true)).json().items;
    assert.equal(originals[0].title, 'A quiet ending');
    assert.equal(originals[1].excerpt, '정말 인상적인 장면이었다. 다시 보고 싶다.');
    assert.equal(originals[1].language, 'ko');
    assert.equal(originals[1].translated, undefined);

    env.translations.configure({apiKey: 'synthetic-test-key', enabled: true, requestIntervalMs: 0, retryCount: 0});
    assert.deepEqual((await request()).json().items, originals);
    assert.deepEqual((await request(true, '')).json().items, originals);
    assert.equal(calls, 0);
    const first = request(true);
    await entered.promise;
    assert.ok(env.translations.updaterBusy);
    const duplicate = request(true);
    gate.resolve();
    const localized = (await first).json().items;
    assert.deepEqual((await duplicate).json().items, localized);
    assert.deepEqual(localized[1], originals[1]);
    assert.deepEqual(localized[0], {...originals[0], title: '잔잔한 결말', excerpt: '마지막 장면이 오래도록 마음에 남았다.', language: 'ko', translated: true});
    assert.deepEqual((await request(true)).json().items, localized);
    assert.deepEqual((await request(true, '')).json().items, originals);
    assert.equal(calls, 1);
    assert.equal(env.db.get('SELECT count(*) AS n FROM translation_cache')!.n, 0);

    env.translations.configure({model: 'synthetic-model-two'});
    rejectProvider = true;
    assert.deepEqual((await request(true)).json().items, originals);
    assert.deepEqual((await request(true)).json().items, originals);
    assert.equal(calls, 2);

    rejectProvider = false;
    env.translations.configure({model: 'synthetic-model-three'});
    gate = Promise.withResolvers<void>(); entered = Promise.withResolvers<void>();
    const disabled = request(true);
    await entered.promise;
    env.translations.configure({enabled: false});
    gate.resolve();
    assert.deepEqual((await disabled).json().items, originals);
    env.translations.configure({enabled: true});
    gate = Promise.withResolvers<void>(); entered = Promise.withResolvers<void>();
    const pending = request(true);
    await entered.promise;
    env.db.run('UPDATE profiles SET kids=1 WHERE id=?', profile.id);
    gate.resolve();
    const restricted = (await pending).json();
    assert.equal(restricted.status, 'restricted');
    assert.deepEqual(restricted.items, []);
    assert.equal((await request(true)).json().status, 'restricted');
    assert.equal(calls, 4);

    env.db.run('UPDATE profiles SET kids=0 WHERE id=?', profile.id);
    env.translations.configure({model: 'synthetic-model-four'});
    gate = Promise.withResolvers<void>(); entered = Promise.withResolvers<void>();
    const locking = request(true);
    await entered.promise;
    const protectedProfile = await env.app.inject({method: 'PATCH', url: `/api/profiles/${profile.id}`, headers: member, payload: {pin: '1234'}});
    assert.equal(protectedProfile.statusCode, 200);
    gate.resolve();
    const locked = await locking;
    assert.equal(locked.statusCode, 401);
    assert.equal(locked.json().error, 'profile-locked');
  } finally {
    gate.resolve();
    await env.app.close();
    await rm(dir, {recursive: true, force: true});
  }
});
