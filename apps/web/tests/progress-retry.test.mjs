import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.document = { cookie: '', querySelector: () => null };
globalThis.window = new EventTarget();
const storage = new Map();
globalThis.localStorage = { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) };
const { postProgress, setCurrentProfileId } = await import('../src/lib/api.ts');
const scene = { data: 'preview' };
const update = { episodeId: 'episode', position: 25, duration: 90, watchRevision: 'rev',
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

test('413 retries once with the original viewing and profile, dropping only the scene', async t => {
  const calls = fixture(t, n => n === 1 ? tooLarge() : ok());
  await postProgress({ ...update, scene }, true);
  assert.deepEqual(calls.map(c => c.body), [{ ...update, scene }, update]);
  assert.deepEqual(calls.map(c => c.headers.get('x-moa-profile')), ['viewer', 'viewer']);
  assert.ok(calls.every(c => c.keepalive));
});

test('a delayed 413 after newer progress, including a backward seek, cannot issue a stale retry', async t => {
  const pending = Promise.withResolvers();
  const calls = fixture(t, n => n === 1 ? pending.promise : ok());
  const first = postProgress({ ...update, scene }, false);
  await postProgress({ ...update, position: 3 }, true);
  pending.resolve(tooLarge()); await first;
  assert.deepEqual(calls.map(c => c.body.position), [25, 3]);
});

test('later saves wait for an already sent retry and only the newest waiting position is sent', async t => {
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  const calls = fixture(t, n => {
    if (n === 1) return tooLarge();
    if (n === 2) { started.resolve(); return pending.promise; }
    return ok();
  });
  const first = postProgress({ ...update, scene }, false);
  await started.promise;
  const next = postProgress({ ...update, position: 40 }, false);
  const last = postProgress({ ...update, position: 5 }, true);
  assert.equal(calls.length, 2);
  pending.resolve(ok()); await Promise.all([first, next, last]);
  assert.deepEqual(calls.map(c => c.body.position), [25, 25, 5]);
});

test('switching profiles suppresses the pending scene retry', async t => {
  const pending = Promise.withResolvers();
  const calls = fixture(t, () => pending.promise);
  const first = postProgress({ ...update, scene }, false);
  setCurrentProfileId('other');
  pending.resolve(tooLarge()); await first;
  assert.equal(calls.length, 1);
});

test('a second 413 propagates without another retry', async t => {
  const calls = fixture(t, tooLarge);
  await assert.rejects(postProgress({ ...update, scene }, false), { status: 413 });
  assert.equal(calls.length, 2);
});
