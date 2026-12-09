import test from 'node:test';
import assert from 'node:assert/strict';

Object.assign(globalThis, { document: { querySelector: () => null }, window: Object.assign(new EventTarget(), { setTimeout, clearTimeout }) });
const { TrailerLists } = await import('../src/features/shorts/trailer-lists.js');

const reply = (trailers: string[]) => Response.json({ trailers, checked: true });

test('a prefetched list is reused by the visit, and a caller giving up does not cancel the shared request', async t => {
  const paths: string[] = [];
  let release!: () => void;
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    paths.push(path);
    await new Promise<void>(resolve => { release = resolve; });
    return reply(['aaaaaaaaaaa']);
  });
  const lists = new TrailerLists();
  lists.prefetch(['tv:1']);
  const gaveUp = new AbortController();
  const first = lists.get('tv:1', gaveUp.signal);
  gaveUp.abort();
  await assert.rejects(first);
  const second = lists.get('tv:1', new AbortController().signal);
  release();
  assert.deepEqual((await second).trailers, ['aaaaaaaaaaa']);
  assert.equal(paths.length, 1);
  lists.dispose();
});

test('a failed list is forgotten, and an explicit retry always asks again', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return calls === 1 ? new Response('{}', { status: 503 }) : reply(['bbbbbbbbbbb']);
  });
  const lists = new TrailerLists();
  await assert.rejects(lists.get('movie:2', new AbortController().signal));
  assert.deepEqual((await lists.get('movie:2', new AbortController().signal)).trailers, ['bbbbbbbbbbb']);
  await lists.get('movie:2', new AbortController().signal, true);
  assert.equal(calls, 3);
  lists.dispose();
});

test('only a few lists are kept; the oldest is dropped first', async t => {
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string) => { paths.push(path); return reply([]); });
  const lists = new TrailerLists();
  lists.prefetch(['tv:1', 'tv:2', 'tv:3', 'tv:4', 'tv:5']);
  await new Promise(resolve => setImmediate(resolve));
  await lists.get('tv:5', new AbortController().signal);
  await lists.get('tv:1', new AbortController().signal);
  assert.equal(paths.filter(path => path.includes('tv%3A1')).length, 2);
  assert.equal(paths.filter(path => path.includes('tv%3A5')).length, 1);
  lists.dispose();
});
