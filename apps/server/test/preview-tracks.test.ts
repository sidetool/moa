import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import type { PlaybackSession } from '@moa/shared';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import sharp from 'sharp';
import { buildApp } from '../src/app.js';
import { readPreviewImage, rewritePlaylist, type PreviewTrack } from '../src/playback/preview-tracks.js';
import type { StreamPool } from '../src/sources/extensions/stream-pool.js';
import { publicStream } from '../src/sources/extensions/stream.js';

const tile = '#EXT-X-TILES:RESOLUTION=160x90,LAYOUT=4x3,DURATION=1.0';
const master = [
  '#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=999999', 'https://other.invalid/main.m3u8',
  '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=60000,CODECS="avc1.42e01e",URI="video-index"',
  '#EXT-X-IMAGE-STREAM-INF:RESOLUTION=160x90,URI="https://other.invalid/sheet-index",CODECS="jpeg",BANDWIDTH=10000',
  '#EXT-X-I-FRAME-STREAM-INF:CODECS="mjpg",URI="jpeg-index"',
  '#EXT-X-IMAGE-STREAM-INF:URI="file:///unusable"',
].join('\n');
const jpeg = await sharp({create:{width:4,height:3,channels:3,background:'#c36'}}).jpeg().toBuffer();
const box = (tag: string, payload = Buffer.alloc(0)) => {
  const header=Buffer.alloc(8); header.writeUInt32BE(8+payload.length); header.write(tag,4);
  return Buffer.concat([header,payload]);
};
const init = box('ftyp', Buffer.from('iso6'));
const fragment = Buffer.concat([box('moof'),box('mdat',jpeg)]);
const sheetRange = `bytes=8-${7 + jpeg.length}`;
const sheetContentRange = `bytes 8-${7 + jpeg.length}/${8 + jpeg.length}`;
const images = ['#EXTM3U','#EXT-X-IMAGES-ONLY','#EXT-X-KEY:METHOD=AES-128,URI="key"',tile,`#EXT-X-BYTERANGE:${jpeg.length}@8`,'#EXTINF:12,','https://media.invalid/sheet','#EXT-X-ENDLIST'].join('\n');
const original = 'https://media.invalid/root/master.m3u8';
const prefix = '/api/playback/fixture/remote/';
function incoming(chunks: Buffer[], headers: Record<string,string>, status = 200) {
  const response = Readable.from(chunks) as IncomingMessage;
  response.headers = headers;
  response.statusCode = status;
  return response;
}

test('observed renditions stay in the playback session, including extensionless playlists, keys and Range images', async t => {
  const dir = await mkdtemp(join(tmpdir(),'moa-tracks-'));
  const {app,remotePlayback} = await buildApp({ dataDir:dir,mediaRoot:dir,webDir:dir,requireAccount:true },false);
  t.after(async () => { await app.close(); await rm(dir,{recursive:true,force:true}); });
  const owner = {'x-moa-account':'owner','x-moa-role':'admin'};
  const other = {'x-moa-account':'other','x-moa-role':'admin'};
  const create = async (headers: typeof owner) => (await app.inject({method:'POST',url:'/api/profiles',headers,payload:{name:'Viewer'}})).json().id;
  const profile = await create(owner), sibling = await create(owner), foreign = await create(other);
  const headers = {...owner,'x-moa-profile':profile};
  const assetHeaders = {Cookie:'local=1',Authorization:'Bearer fixture','X-Provider-Token':'fixture',Referer:'https://media.invalid/player?sig=fixture'};
  const state = {profile,touched:Date.now(),assets:new Map([['root',{url:original,headers:assetHeaders}]]),reverse:new Map(),
    proxy:'socks5://proxy.invalid',abort:new AbortController(),response:{url:prefix+'root'} as PlaybackSession};
  remotePlayback.sessions.set('fixture',state);
  const calls: string[] = [];
  let currentMaster = master, stripped = false, expectedPool: unknown;
  let gatedStatus: number | undefined;
  t.mock.method(remotePlayback as unknown as {transport:typeof publicStream},'transport',async (url: string, sent: Record<string,string>, _signal: AbortSignal, proxy?: string, pool?:StreamPool, purpose?: 'playback' | 'preview') => {
    calls.push(url);
    assert.equal(proxy,state.proxy); assert.ok(pool); expectedPool ??= pool; assert.equal(pool,expectedPool);
    if (new URL(url).hostname === '127.0.0.1') return publicStream(url,sent,_signal,proxy,pool,purpose);
    const path = new URL(url).pathname;
    const preview = !['/root/master.m3u8','/main.m3u8','/main-key','/segment'].includes(path);
    assert.equal(purpose, preview ? 'preview' : 'playback');
    const crossed = new URL(url).origin !== new URL(original).origin ||
      ['/sheet','/main-key','/segment'].includes(path) || stripped && url !== original;
    assert.equal(sent.Referer, preview && crossed ? 'https://media.invalid/' : assetHeaders.Referer);
    assert.equal(sent['X-Provider-Token'], preview && crossed ? undefined : 'fixture');
    assert.equal(sent.Cookie,crossed ? undefined : assetHeaders.Cookie);
    assert.equal(sent.Authorization,crossed ? undefined : assetHeaders.Authorization);
    let body: Buffer | string, status = 200;
    const h: Record<string,string> = {'content-type':'application/octet-stream'};
    switch (new URL(url).pathname) {
      case '/root/master.m3u8': body=currentMaster; break;
      case '/root/video-index': body='#EXTM3U\n#EXT-X-I-FRAMES-ONLY\n#EXT-X-MAP:URI="init"\n#EXTINF:2,\nframe\n#EXT-X-ENDLIST'; break;
      case '/root/frame': body='video bytes'; h['content-type']='video/mp4'; break;
      case '/root/jpeg-index':
        body=`#EXTM3U\n#EXT-X-I-FRAMES-ONLY\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2,\n#EXT-X-BYTERANGE:${fragment.length}@20\nfragment\n#EXT-X-ENDLIST`; break;
      case '/root/init.mp4': body=init; h['content-type']='video/mp4'; break;
      case '/root/fragment':
        assert.equal(sent.Range,`bytes=20-${19+fragment.length}`);
        status=206; body=fragment; h['content-range']=`bytes 20-${19+fragment.length}/${40+fragment.length}`; break;
      case '/main.m3u8':
        body = '#EXTM3U\n#EXT-X-I-FRAME-STREAM-INF:URI="gated"\n#EXT-X-KEY:METHOD=AES-128,URI="https://media.invalid/main-key"\n#EXTINF:2,\nhttps://media.invalid/segment';
        break;
      case '/gated': body=''; gatedStatus = status = sent['X-Provider-Token'] ? 200 : 403; break;
      case '/main-key': case '/segment': body=Buffer.from('media'); break;
      case '/sheet-index': body=images; break;
      case '/key': body=Buffer.alloc(16); break;
      case '/sheet':
        if (sent.Range === 'bytes=9-11') {
          status=206; body=jpeg.subarray(1,4); h['content-type']='image/jpeg'; h['content-range']=`bytes 9-11/${8+jpeg.length}`;
        } else if (sent.Range === sheetRange) {
          status=206; body=jpeg; h['content-range']=sheetContentRange;
        } else { assert.fail('unexpected upstream range'); }
        h['accept-ranges']='bytes'; break;
      default: assert.fail('unexpected upstream request');
    }
    return {url,response:incoming([Buffer.from(body)],h,status), credentialsStripped: stripped && url === original};
  });
  const info = '/api/playback/fixture/preview-tracks';
  const get = (url: string, more: Record<string,string> = {}) => app.inject({url,headers:{...headers,...more}});
  assert.deepEqual((await get(info)).json(),{observed:false,tracks:[]});
  assert.equal(calls.length,0);
  const result = await get(prefix+'root');
  assert.equal(result.statusCode,200,result.body);
  assert.doesNotMatch(result.body,/https?:|file:|unusable/);
  const snapshot = await get(info);
  assert.equal(snapshot.headers['cache-control'],'private, no-store');
  const {observed,tracks} = snapshot.json() as {observed:boolean;tracks:PreviewTrack[]};
  assert.ok(observed); assert.equal(tracks.length,3); assert.equal(calls.length,1);
  assert.deepEqual(tracks.map(t=>t.kind),['iframe','image','iframe']);
  assert.deepEqual(tracks[1],{kind:'image',codecs:'jpeg',bandwidth:10000,width:160,height:90,url:tracks[1].url});
  for (const t of tracks) { assert.ok(t.url.startsWith(prefix)); assert.ok(result.body.includes('URI="'+t.url+'"')); }
  const mainUrl = result.body.split('\n').find(line => line.startsWith(prefix))!;
  const main = await get(mainUrl);
  assert.equal(main.statusCode,200);
  const gated = /#EXT-X-I-FRAME-STREAM-INF:URI="([^"]+)"/.exec(main.body)![1];
  assert.equal((await get(gated)).statusCode,502);
  assert.equal(gatedStatus,403);
  const mainKey = /#EXT-X-KEY:[^\n]*URI="([^"]+)"/.exec(main.body)![1];
  const segment = main.body.split('\n').find(line => line.startsWith(prefix))!;
  for (const url of [mainKey, segment]) assert.equal((await get(url)).body, 'media');
  const list = await get(tracks[1].url);
  assert.match(list.headers['content-type'] as string,/mpegurl/); assert.ok(list.body.includes(tile)); assert.ok(list.body.includes(`#EXT-X-BYTERANGE:${jpeg.length}@8`));
  const keyUrl = /URI="([^"]+)"/.exec(list.body)![1];
  assert.deepEqual((await get(keyUrl)).rawPayload,Buffer.alloc(16)); // Encryption key is a binary asset.
  const sheet = list.body.split('\n').find(line=>line.startsWith(prefix))!;
  const image = await get(sheet,{range:sheetRange});
  assert.equal(image.statusCode,206); assert.deepEqual(image.rawPayload,jpeg);
  assert.equal(image.headers['content-type'],'image/jpeg'); assert.equal(image.headers['content-range'],sheetContentRange);
  assert.equal(image.headers['content-length'],String(jpeg.length)); assert.equal(image.headers['accept-ranges'],'bytes');
  assert.equal(image.headers['cache-control'],'private, no-store'); assert.equal(image.headers['x-content-type-options'],'nosniff');
  const pixels = await sharp(image.rawPayload).raw().toBuffer({resolveWithObject:true});
  assert.deepEqual([pixels.info.width,pixels.info.height],[4,3]);
  assert.deepEqual((await get(sheet,{range:'bytes=9-11'})).rawPayload,jpeg.subarray(1,4));
  assert.equal((await get(sheet,{range:'bytes=1-2,5-6'})).statusCode,416);
  const frameList = (await get(tracks[0].url)).body;
  const frame = frameList.split('\n').find(line=>line.startsWith(prefix))!;
  assert.equal((await get(frame)).headers['content-type'],'video/mp4');
  const mjpgList = (await get(tracks[2].url)).body;
  const mapUrl = /#EXT-X-MAP:URI="([^"]+)"/.exec(mjpgList)![1];
  assert.deepEqual((await get(mapUrl)).rawPayload,init);
  const media = mjpgList.split('\n').find(line=>line.startsWith(prefix))!;
  const mediaRange = await get(media,{range:`bytes=20-${19+fragment.length}`});
  assert.equal(mediaRange.statusCode,206); assert.deepEqual(mediaRange.rawPayload,fragment);
  assert.equal(mediaRange.headers['content-type'],'application/octet-stream');
  assert.equal(mediaRange.headers['content-range'],`bytes 20-${19+fragment.length}/${40+fragment.length}`);
  assert.deepEqual((await get(info)).json().tracks,tracks);
  const count = calls.length;
  assert.equal((await get(info,{'x-moa-profile':sibling})).statusCode,403);
  assert.equal((await get(sheet,{...other,'x-moa-profile':foreign})).statusCode,403);
  assert.equal((await get(info,{...other,'x-moa-profile':foreign})).statusCode,403);
  assert.equal(calls.length,count);

  // Same final origin after a cross-origin redirect chain must still drop the old credentials.
  stripped=true;
  await get(prefix+'root');
  const updated = (await get(info)).json().tracks;
  assert.notEqual(updated[0].url,tracks[0].url);
  assert.equal((await get(updated[0].url)).statusCode,200);
  currentMaster='#EXTM3U\n#EXT-X-IMAGE-STREAM-INF:URI="https://127.0.0.1/deny"';
  await get(prefix+'root');
  const denied = (await get(info)).json().tracks[0].url;
  assert.equal((await get(denied)).statusCode,502);
  currentMaster='#EXTM3U\n#EXTINF:2,\nstream.ts';
  await get(prefix+'root');
  assert.deepEqual((await get(info)).json(),{observed:true,tracks:[]});
  await remotePlayback.remove('fixture');
  assert.equal((await get(info)).statusCode,404);
});

test('preview declarations require a single quoted URI and preserve other renditions and attributes', () => {
  const tracks: PreviewTrack[] = [];
  const list = rewritePlaylist(['#EXTM3U',
    '#EXT-X-I-FRAME-STREAM-INF:URI="one",CODECS="avc1.4d401e,mp4a.40.2",X-URI="extra"',
    '#EXT-X-IMAGE-STREAM-INF:URI="one",URI="two"', '#EXT-X-IMAGE-STREAM-INF:URI=bare',
    '#EXT-X-IMAGE-STREAM-INF:NAME="a,URI=x"', '#EXT-X-IMAGE-STREAM-INF:URI=""', '#EXTINF:1,','main.ts'].join('\n'),
    original, u=>'/local/'+new URL(u).pathname.split('/').pop(), undefined, tracks);
  assert.deepEqual(tracks,[{kind:'iframe',codecs:'avc1.4d401e,mp4a.40.2',url:'/local/one'}]);
  assert.match(list,/X-URI="\/local\/extra"/);
  assert.doesNotMatch(list,/IMAGE-STREAM-INF/); assert.ok(list.endsWith('/local/main.ts'));
  assert.throws(()=>rewritePlaylist('#EXTM3U\n#EXT-X-DEFINE:NAME="x",VALUE="x"',original,u=>u),/unsupported-playlist-variables/);
});

test('preview images allow bounded raster formats and reject ambiguous or inconsistent upstream data', async () => {
  const url='https://fixture.invalid/image';
  const read = (bytes: Buffer, headers: Record<string,string>, status=200) => readPreviewImage(incoming([bytes],headers,status),url);
  for (const [type,bytes] of [
    ['image/jpeg',jpeg],['image/png',Buffer.from([137,80,78,71,13,10,26,10])],
    ['image/webp',Buffer.from('RIFF0000WEBP')],
  ] as const) assert.equal((await read(bytes,{'content-type':'application/octet-stream'})).type,type);
  for (const mime of ['text/html','image/svg+xml','image/gif'])
    await assert.rejects(read(jpeg,{'content-type':mime}),/unsupported-preview-image/);
  await assert.rejects(read(Buffer.from('<html>'),{'content-type':'image/jpeg'}),/invalid-preview-image/);
  await assert.rejects(read(jpeg,{'content-type':'image/png'}),/invalid-preview-image/);
  await assert.rejects(read(jpeg,{'content-length':'8388609'}),/preview-image-limit/);
  await assert.rejects(read(Buffer.alloc(8388609),{}),/preview-image-limit/);
  await assert.rejects(read(jpeg,{'content-range':'bytes 9-8/40'},206),/invalid-preview-range/);
  await assert.rejects(read(jpeg,{'content-range':'bytes 9-15/40'},206),/invalid-preview-image/);
});
