import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.document = { cookie: '', querySelector: () => null };
globalThis.window = new EventTarget();
const storage = new Map();
globalThis.localStorage = { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) };
const { postProgress, progressSceneLimit, setCurrentProfileId } = await import('../src/lib/api.ts');
const scene = { second: 25, image: 'a'.repeat(90 * 1024) };
const update = { position: 25, duration: 90 };
const viewing = { episodeId: 'episode', watchRevision: 'rev',
  continueVisibility: { token: 'hidden', startPosition: 0, watchRevision: 'rev' } };
const tooLarge = () => new Response('', { status: 413 });
const ok = () => new Response(null, { status: 204 });
function fixture(t, respond) {
  setCurrentProfileId('viewer');
  const calls = [];
  t.mock.method(globalThis, 'fetch', (_url, init) => {
    calls.push({ body: JSON.parse(init.body), headers: new Headers(init.headers), keepalive: init.keepalive });
    return respond(calls.length);
  });
  return calls;
}

test('413 reduces only this session’s future scene budget without resending rejected progress', async t => {
  const session = { ...viewing };
  const calls = fixture(t, n => n === 1 ? tooLarge() : ok());
  const limit = progressSceneLimit(session, false);
  await assert.rejects(postProgress(session, { ...update, scene }, false), { status: 413 });
  assert.ok(progressSceneLimit(session, false) < limit);
  assert.equal(progressSceneLimit(session, false), progressSceneLimit(session, true));
  assert.equal(progressSceneLimit({ ...session }, false), limit);
  // Even an oversized cached still cannot take the next position over the legacy body limit.
  await postProgress(session, { ...update, position: 35, scene }, false);
  await postProgress(session, { ...update, position: 45, scene: { second: 45, image: 'jpeg' } }, true);
  assert.deepEqual(calls.map(c => c.body.position), [25, 35, 45]);
  assert.equal(calls[1].body.scene, undefined);
  assert.equal(calls[2].body.scene.second, 45);
  assert.ok(calls.every(c => c.headers.get('x-moa-profile') === 'viewer' && c.body.watchRevision === 'rev'));
});

test('exit immediately sends a newer backward seek even while the previous response is pending', async t => {
  const session = { ...viewing };
  const pending = Promise.withResolvers();
  const calls = fixture(t, n => n === 1 ? pending.promise : ok());
  const first = postProgress(session, { ...update, scene }, false);
  await postProgress(session, { ...update, position: 3 }, true);
  pending.resolve(tooLarge());
  await assert.rejects(first, { status: 413 });
  assert.deepEqual(calls.map(c => [c.body.position, c.keepalive]), [[25, false], [3, true]]);
});

test('an in-flight keepalive reserves room for the next exit position', async t => {
  const session = { ...viewing }, pending = Promise.withResolvers();
  const calls = fixture(t, n => n === 1 ? pending.promise : ok());
  const small = { second: 25, image: 'a'.repeat(54 * 1024) };
  const first = postProgress(session, { ...update, scene: small }, true);
  await postProgress(session, { ...update, position: 30, scene: small }, true);
  assert.ok(calls[0].body.scene);
  assert.equal(calls[1].body.scene, undefined);
  pending.resolve(ok()); await first;
});

test('a 413 on a position-only save also caps future scenes for the same playback', async t => {
  const session = { ...viewing };
  fixture(t, tooLarge);
  await assert.rejects(postProgress(session, update, true), { status: 413 });
  assert.equal(progressSceneLimit(session, false), progressSceneLimit(session, true));
});
