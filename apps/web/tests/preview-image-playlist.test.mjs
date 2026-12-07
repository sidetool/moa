import assert from 'node:assert/strict';
import test from 'node:test';
import { alignedTile, imagePlaylistUri, parseImagePlaylist, sheetDimensions } from '../src/player/playback/preview-image-playlist.ts';

const base = 'https://fixture.invalid/api/playback/one/remote/master';
const vod = '#EXTM3U\n#EXT-X-IMAGES-ONLY\n#EXTINF:11,\n#EXT-X-TILES:RESOLUTION=160x90,LAYOUT=3x2,DURATION=2\nsheet\n#EXT-X-ENDLIST';
test('selects a session asset and maps the final partial cell to its start on the main PTS timeline', t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('discovery must use the received master'));
  globalThis.location = new URL(base);
  t.after(() => delete globalThis.location);
  const tag = '#EXT-X-IMAGE-STREAM-INF:CODECS="jpeg",URI=';
  assert.equal(imagePlaylistUri(tag + '"https://other.invalid/path"', base, 'one'), undefined);
  assert.equal(imagePlaylistUri(tag + '"/api/playback/two/remote/index"', base, 'one'), undefined);
  assert.equal(imagePlaylistUri(tag + '"index"', base, 'one'), new URL('index', base).href);
  const index = parseImagePlaylist(vod, base, 'one');
  const timeline = { start: .1, end: 11.1, cc: 0 };
  const cell = alignedTile(index, timeline, 10.98);
  assert.equal(cell.position, 10.1);
  assert.equal(cell.cell, 5);
  assert.equal(alignedTile(index, { ...timeline, cc: 2 }, 6), undefined);
  assert.equal(alignedTile(index, { ...timeline, end: 13 }, 6), undefined);
  assert.equal(alignedTile(index, { ...timeline, requireEpoch: true }, 6), undefined);
  assert.equal(alignedTile({ ...index, epoch: 2000 }, { ...timeline, epoch: 9000 }, 6), undefined);
  for (const malformed of [
    vod.replace('#EXT-X-ENDLIST', ''), vod.replace('LAYOUT=3x2', 'LAYOUT=1x1'),
    vod.replace('sheet\n', '#EXT-X-DISCONTINUITY\nsheet\n'),
    vod.replace('sheet\n', 'https://other.invalid/sheet\n'),
    vod.replace('160x90', '8192x8192'),
  ]) assert.equal(parseImagePlaylist(malformed, base, 'one'), undefined);
});

test('rejects oversized or truncated JPEGs before decoding a sheet', () => {
  const header = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0, 3, 0, 0xff, 0xc0, 0, 8, 8, 0, 90, 0, 160, 1);
  assert.deepEqual(sheetDimensions(header), { width: 160, height: 90 });
  assert.equal(sheetDimensions(header.subarray(0, -1)), undefined);
  header[12] = header[14] = 0xff;
  assert.equal(sheetDimensions(header), undefined);
});
