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
  await tick(); resolveFirst(); await ticket.promise;
  pool.prepareNext(['two','three']);
  await tick();
  assert.deepEqual(paths, ['/api/shorts/one/native','/api/shorts/two/native']);
  pool.prefetch(['two','three']); await tick();
  assert.deepEqual(paths.slice(2), ['/api/shorts/native/two/warm','/api/shorts/three/native','/api/shorts/native/three/warm']);
  NativePool.close(ticket); pool.dispose();
});

test('home transfers an in-flight reservation only to its matching key and keeps the warmed lease', async t => {
  const { HomePrewarm } = await import('../src/features/shorts/home-prewarm.js');
  const home = new HomePrewarm();
  const calls: string[] = [];
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => 'p', setItem() {} } });
  let finish!: () => void;
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    calls.push(`${init.method || 'GET'} ${path}`);
    if (path === '/api/shorts') return Response.json({status:'ready',items:[{key:'one'}]});
    if (path.endsWith('one/native')) {
      await new Promise<void>(resolve => { finish = resolve; });
      return Response.json({sessionId:'held',url:'/media/held',mime:'video/mp4',keepForMs:120000});
    }
    return Response.json({ok:true});
  });
  try {
    home.start('p','scope'); await tick();
    const claim = home.take('one',new AbortController().signal);
    finish(); assert.equal((await claim)?.sessionId,'held');
    assert.equal(await home.take('one',new AbortController().signal),null);
    assert.deepEqual(calls, ['GET /api/shorts','POST /api/shorts/one/native','POST /api/shorts/native/held/warm','POST /api/shorts/native/held/claim']);
    home.start('p','scope'); await tick(); finish(); await tick();
    assert.equal(await home.take('other',new AbortController().signal),null);
    assert.equal(calls.at(-1),'DELETE /api/shorts/native/held');
  } finally { home.clear(); }
});

test('leaving Home during prepare cancels and releases a late reply under its original profile', async t => {
  const { HomePrewarm } = await import('../src/features/shorts/home-prewarm.js');
  const { PROFILE_HEADER } = await import('@moa/shared');
  const home = new HomePrewarm();
  let profile = 'old', releaseOwner = '', finish!: () => void, signal!: AbortSignal;
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => profile, setItem() {} } });
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path === '/api/shorts') return Response.json({status:'ready',items:[{key:'one'}]});
    if (init.method === 'DELETE') { releaseOwner = (init.headers as Record<string,string>)[PROFILE_HEADER]; return Response.json({ok:true}); }
    assert.equal(path,'/api/shorts/one/native');
    signal = init.signal!;
    await new Promise<void>(resolve => { finish = resolve; });
    return Response.json({sessionId:'late',keepForMs:120000});
  });
  home.start(profile,'scope'); await tick(); profile = 'new'; home.clear();
  assert.equal(signal.aborted,true); finish(); await tick();
  assert.equal(releaseOwner,'old');
  assert.equal(await home.take('one',new AbortController().signal),null);
});

test('home speculation respects data saver, slow connections and low device capacity', async () => {
  const { allowsHomePrewarm } = await import('../src/features/shorts/home-prewarm.js');
  const device = { hardwareConcurrency: 8, deviceMemory: 4 };
  assert.equal(allowsHomePrewarm(device),true);
  assert.equal(allowsHomePrewarm({...device,connection:Object.assign(new EventTarget(),{saveData:true})}),false);
  assert.equal(allowsHomePrewarm({...device,connection:Object.assign(new EventTarget(),{effectiveType:'2g'})}),false);
  assert.equal(allowsHomePrewarm({...device,hardwareConcurrency:2}),false);
  assert.equal(allowsHomePrewarm({...device,deviceMemory:2}),false);
});

test('standby borrows the existing lease and cleanup respects a later transfer or replacement', async t => {
  const closed: string[] = [];
  let serial = 0;
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (init.method === 'DELETE') closed.push(path);
    return Response.json({ sessionId: String(++serial), url: '/media', mime: 'video/mp4' });
  });
  const pool = new NativePool();
  pool.prepareNext(['two']);
  const preview = pool.peek('two')!;
  await preview.promise;
  assert.ok(pool.remaining(preview) > 0);
  assert.equal(pool.claim(preview, []), true);
  assert.equal(pool.claim(preview, []), false);
  pool.discard(preview);
  assert.deepEqual(closed, []);
  pool.prepareNext(['two']);
  const replacement = pool.peek('two')!;
  await replacement.promise;
  NativePool.close(preview);
  pool.discard(preview);
  assert.equal(pool.peek('two'), replacement);
  pool.discard(replacement);
  pool.dispose();
  assert.equal(closed.length, 2);
});

test('standby decoder requires capacity and skips TV and current heap pressure', async () => {
  const { allowsStandby } = await import('../src/features/shorts/useNativeStandby.js');
  const device = { hardwareConcurrency: 8, deviceMemory: 8 };
  assert.equal(allowsStandby(device, false), true);
  assert.equal(allowsStandby(device, true), false);
  assert.equal(allowsStandby({ ...device, deviceMemory: 2 }, false), false);
  assert.equal(allowsStandby({ ...device, connection: Object.assign(new EventTarget(), { saveData: true }) }, false), false);
  assert.equal(allowsStandby(device, false, { usedJSHeapSize: 90, jsHeapSizeLimit: 100 }), false);
});

test('an expired preview cannot be claimed, and profile switches release the original lease', async t => {
  const { PROFILE_HEADER } = await import('@moa/shared');
  let profile = 'original', releasedBy = '';
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => profile } });
  t.mock.method(globalThis, 'fetch', async (_path: string, init: RequestInit) => {
    if (init.method === 'DELETE') releasedBy = (init.headers as Record<string, string>)[PROFILE_HEADER];
    return Response.json({ sessionId: 'lease', url: '/media', mime: 'video/mp4' });
  });
  const pool = new NativePool();
  pool.prepareNext(['next']);
  const preview = pool.peek('next')!;
  await preview.promise;
  t.mock.method(Date, 'now', () => preview.settledAt! + 120000);
  profile = 'other';
  assert.equal(pool.remaining(preview), 0);
  assert.equal(pool.claim(preview, []), false);
  pool.dispose();
  assert.equal(releasedBy, 'original');
});
