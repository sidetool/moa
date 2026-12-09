import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)(process.env.MOA_PLAYWRIGHT_PATH || 'playwright-core');
const base = process.env.MOA_TEST_BASE || 'http://127.0.0.1:5137';
assert.equal(new URL(base).hostname, '127.0.0.1');
const browser = await chromium.launch({ executablePath: process.env.MOA_BROWSER_EXECUTABLE });
const cards = ['a','b','c','known','group'].map(id => ({
  id, title: 'Title ' + id, provider: { id: 's', kind: 'mangayomi-js', name: 'Fixture' }, type: 'movie',
  ...(id === 'known' ? { episodePreview: { episodes: [] } } : {}),
  ...(id === 'group' ? { resumeMediaId: 'edition' } : {}),
}));
async function fixture({ mode = 'off', busy = false, saver = false, touch = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: touch });
  await context.addInitScript(({ mode, saver }) => {
    localStorage.setItem('moa.profile', 'test');
    localStorage.setItem('moa.remoteMode', mode);
    const fetch = window.fetch.bind(window);
    window.abortedIntents = [];
    window.abortedOpens = [];
    window.fetch = (path, init) => {
      if (typeof path === 'string' && /^\/api\/media\/[^/]+$/.test(path)) {
        const aborted = new Headers(init?.headers).has('x-moa-detail-intent') ? window.abortedIntents : window.abortedOpens;
        init?.signal?.addEventListener('abort', () => aborted.push(path.split('/').at(-1)), { once: true });
      }
      return fetch(path, init);
    };
    if (saver) Object.defineProperty(navigator, 'connection', { value: { saveData: true, addEventListener() {} } });
  }, { mode, saver });
  const calls = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await context.route(url => url.pathname.startsWith('/api/'), async route => {
    const path = new URL(route.request().url()).pathname;
    let data = [];
    if (path === '/api/watchlist') data = cards;
    if (path === '/api/watchlist/refresh-status') data = { running: false, revision: 'initial' };
    if (path === '/api/settings') data = { navigation: [] };
    if (path === '/api/settings/device') data = { settings: {} };
    if (path === '/api/me') data = { role: 'member' };
    if (path === '/api/profiles') data = [{ id: 'test', name: 'Test' }];
    if (path.endsWith('/group')) data = { members: [] };
    const match = /^\/api\/media\/([^/]+)$/.exec(path);
    if (match) {
      const id = match[1], headers = route.request().headers();
      const speculative = headers['x-moa-detail-intent'] === '1';
      assert.equal(headers['x-moa-profile'], 'test');
      calls.push([id, speculative]);
      if (speculative) {
        await gate;
        if (busy) return route.fulfill({ status: 429, json: { error: 'source-busy' } });
      }
      data = { ...cards[0], id, title: 'Read ' + id, seasons: [], overview: 'Full detail ' + id };
    }
    await route.fulfill({ json: data });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(base + '/my-list');
  const card = id => page.getByRole('link', { name: 'Title ' + id, exact: true });
  await card('a').waitFor({ timeout: 30_000 });
  const waitCall = async n => {
    const end = Date.now() + 4000;
    while (calls.length < n && Date.now() < end) await page.waitForTimeout(20);
    assert.equal(calls.length, n);
  };
  async function checkOpen(id, speculative, normal, cold = false) {
    const expected = [...Array(speculative).fill([id, true]), ...Array(normal).fill([id, false])];
    if (cold && calls.length === expected.length + 1) {
      // StrictMode probes a normal cold mount by aborting it and subscribing again.
      const probe = await page.evaluate(id => document.querySelector('script[src="/@vite/client"]') && window.abortedOpens.includes(id), id);
      if (probe) expected.push([id, false]);
    }
    assert.deepEqual(calls, expected);
  }
  return { page, calls, card, release, waitCall, checkOpen, close: () => { release(); return context.close(); } };
}
try {
  for (const scenario of ['pending','ready','busy','busy-before-click']) {
    const f = await fixture({ busy: scenario.startsWith('busy') });
    try {
      await f.card('group').hover(); await f.waitCall(1);
      if (scenario === 'ready' || scenario === 'busy-before-click') { f.release(); await f.page.waitForLoadState('networkidle'); }
      await f.card('group').click();
      await f.page.waitForURL('**/title/edition');
      await f.page.locator('.title-page').waitFor();
      f.release();
      await f.page.getByText('Full detail edition', { exact: true }).waitFor();
      await f.checkOpen('edition', 1, scenario.startsWith('busy') ? 1 : 0, scenario === 'busy-before-click');
    } finally { await f.close(); }
  }
  const f = await fixture();
  try {
    await f.card('a').hover(); await f.page.mouse.move(1,1);
    await f.card('known').hover(); await f.page.waitForTimeout(230);
    assert.deepEqual(f.calls, []);
    await f.card('a').hover(); await f.waitCall(1);
    await f.card('b').hover(); await f.waitCall(2);
    await f.card('c').hover(); await f.page.waitForTimeout(250);
    assert.deepEqual(f.calls, [['a',true],['b',true]]);
    assert.deepEqual(await f.page.evaluate(() => window.abortedIntents), ['a', 'b']);
    f.release();
    await f.card('c').click(); await f.page.getByText('Full detail c', { exact: true }).waitFor();
    assert.deepEqual(f.calls.at(-1), ['c',false]);
  } finally { await f.close(); }
  const tv = await fixture({ mode: 'on' });
  try {
    await tv.card('a').focus(); await tv.page.waitForTimeout(350);
    assert.deepEqual(tv.calls, []);
    await tv.page.keyboard.press('ArrowRight'); await tv.waitCall(1);
    const id = tv.calls[0][0];
    await tv.page.keyboard.press('Enter'); tv.release();
    await tv.page.getByText('Full detail ' + id, { exact: true }).waitFor();
    assert.deepEqual(tv.calls, [[id,true]]);
  } finally { await tv.close(); }
  const mobile = await fixture({ touch: true });
  try {
    const cdp = await mobile.page.context().newCDPSession(mobile.page);
    const box = await mobile.card('a').boundingBox(), point = { x: box.x + 5, y: box.y + 5 };
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await mobile.waitCall(1);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await mobile.page.waitForURL('**/title/a'); mobile.release();
    await mobile.page.getByText('Full detail a', { exact: true }).waitFor();
    assert.deepEqual(mobile.calls, [['a',true]]);
  } finally { await mobile.close(); }
  const active = await fixture();
  try {
    await active.page.evaluate(() => {
      const video = document.createElement('video');
      Object.defineProperty(video, 'paused', { value: false });
      document.body.append(video);
    });
    await active.card('a').hover(); await active.page.waitForTimeout(250);
    assert.deepEqual(active.calls, []);
    await active.card('a').click(); await active.page.getByText('Full detail a', { exact: true }).waitFor();
    await active.checkOpen('a', 0, 1, true);
  } finally { await active.close(); }
  const limited = await fixture({ saver: true });
  try {
    await limited.card('a').hover(); await limited.page.waitForTimeout(250);
    assert.deepEqual(limited.calls, []);
    await limited.card('a').click(); await limited.page.getByText('Full detail a', { exact: true }).waitFor();
    await limited.checkOpen('a', 0, 1, true);
  } finally { await limited.close(); }
  console.log('Detail intent verified: pending and completed handoff, busy fallback, edition, dwell, budget, TV, touch and Save-Data.');
} finally { await browser.close(); }
