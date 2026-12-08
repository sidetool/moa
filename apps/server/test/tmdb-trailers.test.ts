import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { Tmdb, overlayDetail } from '../src/metadata/tmdb.js';
import { trailerCandidates } from '../src/metadata/tmdb-trailers.js';
import type { MediaDetail } from '@moa/shared';

const video=(key:string,fields:Record<string,unknown>={})=>({key,site:'YouTube',type:'Trailer',official:true,iso_639_1:'en',...fields});
test('trailer candidates validate, prioritize language/official, deduplicate and cap without treating language as region',()=>{
  assert.deepEqual(trailerCandidates([null,video('bad'),video('Z'.repeat(11),{site:'Vimeo'}),video('Y'.repeat(11),{type:'Clip'}),
    video('E'.repeat(11)),video('K'.repeat(11),{iso_639_1:'ko',official:false}),video('T'.repeat(11),{iso_639_1:'ko',type:'Teaser'}),
    video('E'.repeat(11)),video('J'.repeat(11),{iso_639_1:'ja'}),video('N'.repeat(11),{official:false}),video('Q'.repeat(11),{official:false})]),
    ['T'.repeat(11),'K'.repeat(11),'E'.repeat(11),'J'.repeat(11),'N'.repeat(11)]);
  assert.deepEqual(trailerCandidates(null),[]);
});
async function fixture(fetcher:typeof fetch){
  const dir=await mkdtemp(join(tmpdir(),'moa-trailers-')),db=new Store(dir);
  db.run('INSERT INTO media VALUES(?,NULL,?,?,?,?)','movie','Example','movie','{}','2026');
  db.run("INSERT INTO tmdb_links VALUES('movie','movie',10,NULL,'manual',100,?)",Date.now());
  db.run("INSERT INTO tmdb_titles VALUES('movie',10,?,?,?)",JSON.stringify({title:'Example',seasons:{}}),JSON.stringify({people:[],similar:[],trailer:'O'.repeat(11)}),Date.now());
  const tmdb=new Tmdb(db,()=>{},{token:'fixture',fetch:fetcher});
  const detail=()=>overlayDetail(db,{id:'movie',type:'movie',title:'Example',seasons:[],playTarget:null} as unknown as MediaDetail,false,true);
  return{db,tmdb,detail,close:async()=>{tmdb.close();db.close();await rm(dir,{recursive:true,force:true});}};
}
test('legacy cache preserves video until detail access, then fetches candidates once for concurrent viewers',async()=>{
  let calls=0;
  const f=await fixture(async input=>{
    const u=new URL(String(input));assert.equal(u.pathname,'/3/movie/10/videos');assert.equal(u.searchParams.get('include_video_language'),'ko,en,ja,null');calls++;
    await new Promise(r=>setTimeout(r,10));return Response.json({results:[video('N'.repeat(11)),video('K'.repeat(11),{iso_639_1:'ko'})]});
  });
  try{
    assert.deepEqual(f.detail().trailers,['O'.repeat(11)]);
    await Promise.all([f.tmdb.ensureDetail('movie',1000),f.tmdb.ensureDetail('movie',1000)]);
    await f.tmdb.ensureDetail('movie',1000);assert.equal(calls,1);
    assert.deepEqual(f.detail().trailers,['K'.repeat(11),'N'.repeat(11)]);assert.equal(f.detail().trailer,'K'.repeat(11));
  }finally{await f.close();}
});
test('failed video refresh retains legacy trailer and backs off; empty successful list clears stale video',async()=>{
  let calls=0;
  const f=await fixture(async()=>{calls++;return calls===1?Response.json({unexpected:true}):Response.json({results:[]});});
  try{
    await f.tmdb.ensureDetail('movie',1000);await f.tmdb.ensureDetail('movie',1000);assert.equal(calls,1);assert.equal(f.detail().trailer,'O'.repeat(11));
    const row=JSON.parse(f.db.get("SELECT detail FROM tmdb_titles WHERE kind='movie' AND tmdb_id=10")!.detail);delete row.trailerCheckedAt;
    f.db.run("UPDATE tmdb_titles SET detail=? WHERE kind='movie' AND tmdb_id=10",JSON.stringify(row));
    await f.tmdb.ensureDetail('movie',1000);assert.deepEqual(f.detail().trailers,[]);assert.equal(f.detail().trailer,undefined);
    await f.tmdb.ensureDetail('movie',1000);assert.equal(calls,2);
  }finally{await f.close();}
});
test('normal metadata refresh stores multiple candidates while preserving first-video compatibility',async()=>{
  const f=await fixture(async input=>{assert.equal(new URL(String(input)).pathname,'/3/movie/10');return Response.json({title:'Example',genres:[],videos:{results:[video('A'.repeat(11)),video('B'.repeat(11))]}});});
  try{
    await f.tmdb.change('movie',{action:'link',kind:'movie',tmdbId:10});
    assert.equal(f.detail().trailer,'A'.repeat(11));assert.deepEqual(f.detail().trailers,['A'.repeat(11),'B'.repeat(11)]);
  }finally{await f.close();}
});

test('recognizes explicitly labelled official Korean trailers filed among supplemental videos', () => {
  const clip = (id: string, name: string, fields = {}) => video(id.repeat(11), {
    type: 'Clip', iso_639_1: 'ko', name, ...fields,
  });
  assert.deepEqual(trailerCandidates([clip('A', '공식 티저 예고편', {type:'Featurette'}), clip('B', '메인 예고편'),
    clip('C', '메인 예고편 제작기'), clip('D', '인터뷰'), clip('E', '예고편', { official:false }),
    clip('F', '예고편', { iso_639_1:'en' }), video('G'.repeat(11))]), ['A','B','G'].map(id => id.repeat(11)));
});

test('shorts keep legacy playback usable while upgrading issuer evidence once in the background',async()=>{
  const gate=Promise.withResolvers<Response>();
  let calls=0;
  const f=await fixture(async()=>{calls++;return gate.promise;});
  try {
    const old='O'.repeat(11),en='E'.repeat(11);
    f.db.run('UPDATE tmdb_titles SET card=?,detail=?',JSON.stringify({title:'별의 노래',adult:false}),JSON.stringify({trailers:[old]}));
    const first=await f.tmdb.shortTrailers('movie',10);
    assert.deepEqual(first.trailers,[old]);assert.equal(first.search,undefined);
    await f.tmdb.shortTrailers('movie',10);assert.equal(calls,1);
    gate.resolve(Response.json({title:'별의 노래',adult:false,release_date:'2024-01-01',production_companies:[{name:'Example Pictures'}],
      videos:{results:[video(en)]}}));
    await new Promise<void>(resolve=>setImmediate(resolve));
    const fresh=await f.tmdb.shortTrailers('movie',10);
    assert.deepEqual(fresh.search,{title:'별의 노래',year:2024,publishers:['Example Pictures']});
    assert.deepEqual(fresh.trailers,[en]);assert.equal(fresh.englishFallback,en);assert.equal(calls,1);
  } finally {await f.close();}
});

test('existing official Korean clips suppress external search on cold shorts metadata',async()=>{
  const ko='K'.repeat(11);
  const f=await fixture(async()=>Response.json({name:'별의 노래',adult:false,first_air_date:'2024-03-01',
    networks:[{name:'Example'}], videos:{results:[video(ko,{iso_639_1:'ko',type:'Clip',name:'공식 예고편'})]}}));
  try {
    const result=await f.tmdb.shortTrailers('tv',11);
    assert.deepEqual(result.trailers,[ko]);assert.equal(result.search,undefined);
  } finally {await f.close();}
});
