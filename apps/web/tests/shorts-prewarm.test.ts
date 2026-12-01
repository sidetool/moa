import test from 'node:test';
import assert from 'node:assert/strict';

Object.assign(globalThis, { document: { querySelector: () => null }, window: Object.assign(new EventTarget(), { setTimeout, clearTimeout }) });
const { NativePool } = await import('../src/features/shorts/shorts-native-pool.js');
const tick = () => new Promise(resolve => setImmediate(resolve));

test('first mount takes the pending ticket; next preparation overlaps media, warm and +2 wait for playing', async t => {
  const paths: string[] = [];
  let resolveFirst!: () => void;
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    paths.push(path);
    if (path.endsWith('one/native')) await new Promise<void>(resolve => { resolveFirst = resolve; });
    return Response.json({ sessionId: path.split('/')[3], url: '/media', mime: 'video/mp4' });
  });
  const pool = new NativePool();
  pool.prime('one', ['two','three']);
  const ticket = pool.take('one', ['two','three']);
  resolveFirst(); await ticket.promise;
  pool.prepareNext(['two','three']);
  await tick();
  assert.deepEqual(paths, ['/api/shorts/one/native','/api/shorts/two/native']);
  pool.prefetch(['two','three']); await tick();
  assert.deepEqual(paths.slice(2), ['/api/shorts/native/two/warm','/api/shorts/three/native','/api/shorts/native/three/warm']);
  NativePool.close(ticket); pool.dispose();
});
