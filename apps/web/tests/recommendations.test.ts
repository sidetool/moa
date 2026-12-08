import test from 'node:test';
import assert from 'node:assert/strict';
import { QueryClient } from '@tanstack/react-query';
import { PROFILE_HEADER } from '@moa/shared';

test('late recommendations, dismiss and undo belong to the profile that requested the cards', async t => {
  Object.assign(globalThis, {document:{querySelector:() => null}, window:new EventTarget()});
  let profile = 'first';
  Object.defineProperty(globalThis, 'localStorage', {configurable:true, value:{getItem:() => profile}});
  const { recommendationQuery, dismissRecommendation, undoDismissRecommendation } = await import('../src/api/recommendations.js');
  const client = new QueryClient();
  t.after(() => client.clear());
  const requests: string[] = [];
  let release!: () => void;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const owner = new Headers(init.headers).get(PROFILE_HEADER);
    requests.push(`${init.method} ${owner}`);
    if (init.method !== 'GET') return new Response(null, {status:204});
    if (owner === 'first') await new Promise<void>(resolve => { release = resolve; });
    return Response.json({status:'ready',items:[{title:owner}]});
  });
  const first = recommendationQuery(profile);
  const pending = client.fetchQuery(first);
  profile = 'second';
  const second = recommendationQuery(profile);
  await client.fetchQuery(second);
  release();
  await pending;
  assert.equal(client.getQueryData(first.queryKey)?.items[0].title, 'first');
  assert.equal(client.getQueryData(second.queryKey)?.items[0].title, 'second');
  await dismissRecommendation('first', 'movie:1');
  await undoDismissRecommendation('first', 'movie:1');
  assert.deepEqual(requests, ['GET first','GET second','PUT first','DELETE first']);
});
