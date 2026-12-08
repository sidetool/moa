import assert from 'node:assert/strict';
import test from 'node:test';
import { trailerSearchTitle } from '../src/metadata/tmdb-trailers.js';
import { shortlist, verifiedTrailer } from '../src/shorts/korean-trailer.js';

const target = { title: '푸른 밤: 파트 2', year: 2024, publishers: ['Example Pictures'] };
const video = { id: 'A'.repeat(11), title: '[푸른 밤: 파트2] 공식 예고편', duration: 240, channel: 'Example Korea',
  channel_is_verified:true, availability:'public', has_drm:false, age_limit:0, live_status:'not_live',
  vcodec:'h264', upload_date:'20240203' };
const matches = (patch: Record<string,unknown>) => verifiedTrailer(target,video.id,{ ...video, ...patch });

test('match requires exact work, Korean trailer marker, channel evidence and consistent year', () => {
  assert.ok(matches({}));
  assert.ok(matches({channel:'가상배급사', channel_is_verified:false, description:'배급: 가상배급사'}));
  assert.equal(matches({channel:'가상배급사',channel_is_verified:false,description:'배급: 다른회사'}),false);
  assert.ok(matches({ title: '[푸른 밤: 파트 2] (2024) 한글자막 티저', upload_date:'20231201' }));
  for (const patch of [
    {title:'푸른 밤 예고편'}, {title:'푸른 밤: 파트 20 공식 예고편'}, {title:'푸른 밤: 파트2 시즌2 예고편'},
    {title:'푸른 밤: 파트2 제작기'}, {title:video.title+' 2023'}, {release_year:2022},
    {upload_date:'20220101'}, {upload_date:undefined}, {channel:'Unrelated Korea',channel_is_verified:false}, {channel:'Example Reviews Korea'},
    {id:'B'.repeat(11)}, {duration:0}, {duration:241}, {duration:NaN},
    {availability:'unlisted'}, {availability:undefined}, {has_drm:true}, {has_drm:undefined}, {_has_drm:true},
    {live_status:'was_live'}, {live_status:'is_upcoming'}, {age_limit:18}, {age_limit:undefined}, {vcodec:'none'},
    ...['리뷰', '해석', '결말', '리 액션', '요약', '팬메이드', 'reaction'].map(word => ({ title:video.title+' '+word })),
  ]) assert.equal(matches(patch),false,JSON.stringify(patch));
});

test('badge, issuer credit or 50k followers independently qualify; a prior-year trailer can match', () => {
  const fan = {channel:'한글예고편', channel_is_verified:undefined, upload_date:'20230105'};
  assert.ok(matches({...fan,channel_is_verified:true}));
  assert.ok(matches({...fan,channel:video.channel}));
  assert.ok(matches({...fan,channel_follower_count:50_000}));
  assert.ok(matches({...fan,description:'배급: 한글예고편'}));
  assert.equal(matches({...fan,channel_follower_count:49_999}),false);
  assert.equal(matches({...fan,channel_follower_count:'50000'}),false);
  assert.equal(matches({...fan,channel_follower_count:90_000,title:video.title+' (2023)'}),false);
  const details = {...video,...fan};
  assert.ok(verifiedTrailer(target,video.id,details,{...details,channel_follower_count:50_000}));
  assert.equal(verifiedTrailer(target,video.id,details,{...video,channel_is_verified:true}),false);
});

test('flat results only select a bounded set of IDs for individual inspection', () => {
  const teaser = { ...video, id:'B'.repeat(11), title:'푸른 밤: 파트2 티저' };
  assert.deepEqual(shortlist(target,[teaser,{...video,id:'https://example.invalid'},video,video,teaser]),[video.id,teaser.id]);
  assert.equal(verifiedTrailer(target,video.id,{id:video.id,title:video.title,duration:60,channel:video.channel}),false);
});

test('search identity uses non-adult localized TMDB metadata and excludes incomplete and URL-like titles', () => {
  const data = { title:target.title, release_date:'2024-01-01', adult:false, production_companies:[{name:'Example Pictures'}] };
  assert.deepEqual(trailerSearchTitle(data),target);
  for (const patch of [{adult:true},{adult:undefined},{title:'English'},{title:'주소 https://example.invalid'},
    {title:'작품 example.invalid'},{title:'작품\n숨김'},{release_date:''}])
    assert.equal(trailerSearchTitle({...data,...patch}),undefined);
});
