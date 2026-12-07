import test from 'node:test';
import assert from 'node:assert/strict';
import { previewPlaylistLoader, recordPreviewMaster } from '../src/player/playback/preview-playlists.ts';

test('only replays the current VOD generation, signed variant and discontinuity', async () => {
  class Network {
    stats = { loading: {} };
    load(ctx, _, cb) { cb.onSuccess({ url: ctx.url, data: 'network' }, this.stats, ctx, {}); }
  }
  const master = recordPreviewMaster('one', Network);
  const details = { live: false, fragments: [{ start: 0, end: 30, cc: 0 }], url: '/media?v=1', m3u8: '#EXTM3U' };
  const main = { url: 'https://fixture.invalid/master?v=1', latestLevelDetails: details, levels: [{ uri: details.url, pathwayId: '.', details }] };
  const read = (Loader, ctx) => new Promise(resolve => new Loader().load(ctx, {}, { onSuccess: (r, _s, _c, network) => resolve(network === null ? r.data : 'miss') }));
  master.bind(main);
  const root = { type: 'manifest', url: '/master?v=1' };
  const level = { type: 'level', url: details.url };
  try {
    await read(master.pLoader, root);
    const Loader = previewPlaylistLoader('one', Network, 12, () => {});
    assert.equal(await read(Loader, root), 'network');
    assert.equal(await read(Loader, level), '#EXTM3U');
    assert.equal(await read(Loader, { ...level, url: '/media?v=2' }), 'miss');
    assert.equal(await read(Loader, { ...level, deliveryDirectives: {} }), 'miss');
    main.latestLevelDetails = { ...details, fragments: [{ start: 0, end: 30, cc: 2 }] };
    assert.equal(await read(Loader, level), 'miss');
    main.latestLevelDetails = { ...details, live: true };
    assert.equal(await read(Loader, root), 'miss');
    main.latestLevelDetails = details;
    await read(master.pLoader, root);
    assert.equal(await read(Loader, root), 'miss');
    assert.equal(previewPlaylistLoader('other', Network, 12, () => {}), undefined);
  } finally { master.release(); }
});
