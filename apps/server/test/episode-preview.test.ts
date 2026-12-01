import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { Catalog } from '../src/catalog/service.js';
import { Store } from '../src/db.js';

const id = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24);

test('card previews use the visible edition, profile and play-target season with bounded payload and batch queries', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'moa-episode-preview-'));
  const db = new Store(dir, new DatabaseSync(':memory:')), catalog = new Catalog(db);
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  for (const profile of ['viewer', 'other', 'kids'])
    db.run('INSERT INTO profiles(id,name,color,kids,created_at) VALUES(?,?,?,?,?)', profile, profile, 'blue', Number(profile === 'kids'), '2026');
  const ids = Array.from({ length: 24 }, (_, i) => id('show-' + i));
  for (const [i, media] of ids.entries())
    db.run('INSERT INTO media VALUES(?,NULL,?,?,?,?)', media, '합성 작품 ' + i, 'series', JSON.stringify({ poster: '/art/' + media }), '2026');
  const assertBatch = (episodeCount: number) => {
    const get = t.mock.method(db, 'get'), all = t.mock.method(db, 'all');
    catalog.cardsById([ids[0]], 'viewer');
    const single = get.mock.callCount() + all.mock.callCount();
    get.mock.resetCalls(); all.mock.resetCalls();
    const cards = catalog.cardsById(ids, 'viewer');
    assert.equal(get.mock.callCount() + all.mock.callCount(), single);
    get.mock.restore(); all.mock.restore();
    for (const card of cards) {
      assert.equal(card.episodePreview?.episodes.length ?? 0, Math.min(episodeCount, 12));
      assert.equal(Object.hasOwn(card, 'episodePreview'), episodeCount > 0);
    }
    const envelope = (items: unknown[]) => gzipSync(JSON.stringify({ items, page: 1, hasNextPage: false })).length;
    const before = envelope(cards.map(({ episodePreview, ...card }) => card));
    t.diagnostic(`24 cards × ${episodeCount} episodes: gzip ${before} -> ${envelope(cards)} bytes, ${single} SQL reads`);
  };
  assertBatch(0);
  const insert = db.db.prepare('INSERT INTO episodes VALUES(?,?,2,?,?,?,?)');
  for (const [from, to] of [[1,12],[13,500]]) {
    db.transaction(() => {
      for (const media of ids) for (let n = from; n <= to; n++) {
        const ep = id(media + '-' + n);
        insert.run(ep, media, n, `합성 회차 ${n}`, 1200 + n, '/art/' + id(ep));
      }
    });
    assertBatch(to);
  }
  const media = ids[0], episode = (n: number) => id(media + '-' + n);
  db.run('INSERT INTO episodes VALUES(?,?,1,1,?,1200,NULL)', 'season-one', media, 'Season one');
  db.run('INSERT INTO progress VALUES(?,?,?,?,?,?)', 'viewer', episode(250), 150, 1450, 0, '2026');
  db.run('INSERT INTO progress VALUES(?,?,?,?,?,?)', 'other', episode(500), 100, 1500, 0, '2026');
  const preview = (profile: string) => catalog.cardsById([media], profile)[0].episodePreview!;
  const middle = preview('viewer');
  assert.equal(middle.season, 2);
  assert.deepEqual(middle.playTarget, catalog.detail(media, 'viewer').playTarget);
  assert.deepEqual(middle.episodes.map(e => e.number), Array.from({length:12}, (_, i) => 245 + i));
  assert.equal(middle.episodes[5].progress?.position, 150);
  assert.deepEqual(preview('other').episodes.map(e => e.number), Array.from({length:12}, (_, i) => 489 + i));
  assert.equal(catalog.cardsById(ids, 'kids').length, 0);
  db.run('INSERT INTO withdrawn_episodes(episode_id) VALUES(?)', episode(250));
  assert.deepEqual(preview('viewer').playTarget, catalog.detail(media, 'viewer').playTarget);
  assert.equal(preview('viewer').playTarget!.episodeId, episode(251));
  assert.ok(preview('viewer').episodes.every(e => e.id !== episode(250)));
});

test('preview episodes retain display and progress fields when their listing contains full detail metadata', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'moa-preview-fields-'));
  const db = new Store(dir, new DatabaseSync(':memory:')), catalog = new Catalog(db);
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  db.run("INSERT INTO profiles(id,name,color,kids,created_at) VALUES('viewer','Viewer','blue',0,'2026')");
  db.run("INSERT INTO media VALUES('show',NULL,'합성 작품','series','{}','2026')");
  db.run("INSERT INTO episodes VALUES('ep','show',2,1,'1화',1200,'/art/ep')");
  db.run("INSERT INTO progress VALUES('viewer','ep',180,1200,0,'2026')");
  db.run("INSERT INTO tmdb_links(media_id,kind,tmdb_id,status,checked_at) VALUES('show','tv',1,'manual',1)");
  db.run("INSERT INTO tmdb_titles VALUES('tv',1,?,?,1)", JSON.stringify({ title: '합성 작품' }), JSON.stringify({ people: [], similar: [] }));
  db.run('INSERT INTO tmdb_seasons VALUES(1,2,?,1)', JSON.stringify([{ number: 1, name: '첫 장면', overview: '회차 줄거리', airDate: '2026-01-01' }]));

  const [episode] = catalog.detail('show', 'viewer').seasons[0].episodes;
  assert.equal(episode.overview, '회차 줄거리');
  assert.equal(episode.airDate, '2026-01-01');
  const listings = new Map([['show', { available: [Object.freeze(episode)], history: [episode] }]]);
  const preview = catalog.cardsById(['show'], 'viewer', { listings })[0].episodePreview!;
  assert.deepEqual(preview.episodes, [{
    id: 'ep', mediaId: 'show', season: 2, number: 1, title: '1화', name: '첫 장면', thumb: '/art/ep', duration: 1200,
    progress: { position: 180, duration: 1200, completed: false, updatedAt: '2026' },
  }]);
});
