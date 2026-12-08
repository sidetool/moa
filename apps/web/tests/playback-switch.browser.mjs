import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const { chromium } = createRequire(import.meta.url)(process.env.MOA_PLAYWRIGHT_PATH || 'playwright-core');
const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'error',
  server: { host: '127.0.0.1', port: 0, hmr: false },
  plugins: [{ name: 'isolated-api', configureServer(server) {
    server.middlewares.use('/api', (_, res) => { res.statusCode = 503; res.end(); });
  } }],
});
// A seekable silent PCM track exercises the browser media clock without external fixtures.
const wave = Buffer.alloc(44 + 8000 * 2 * 30);
wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
wave.writeUInt32LE(8000, 24); wave.writeUInt32LE(16000, 28);
wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34);
wave.write('data', 36); wave.writeUInt32LE(wave.length - 44, 40);
await server.listen();
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.MOA_BROWSER_EXECUTABLE, args: ['--autoplay-policy=no-user-gesture-required'] });
  for (const scenario of ['manual', 'automatic', 'refresh-open-error', 'refresh-media-error', 'refresh-ok']) {
    const automatic = scenario !== 'manual', reused = scenario.startsWith('refresh');
    const page = await browser.newPage(), posts = [], retired = [];
    await page.route('**/fixture/*.wav', route => {
      const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? '');
      const start = Number(range?.[1] ?? 0), end = Number(range?.[2] || wave.length - 1);
      return route.fulfill({ status: range ? 206 : 200, contentType: 'audio/wav', body: wave.subarray(start, end + 1),
        headers: { 'Accept-Ranges': 'bytes', ...(range && { 'Content-Range': `bytes ${start}-${end}/${wave.length}` }) } });
    });
    await page.route(url => url.pathname.startsWith('/api/'), route => {
      const req = route.request(), path = new URL(req.url()).pathname;
      if (path === '/api/playback' && req.method() === 'POST') {
        const body = req.postDataJSON();
        posts.push(body);
        const n = posts.length;
        if (body.refreshRejectedCandidate && scenario === 'refresh-open-error') return route.fulfill({ status: 502, json: { error: 'no-streams' } });
        const streamId = n === 1 ? '0' : n === 2 || body.refreshRejectedCandidate ? '2' : '1';
        const streams = (n === 1 ? ['0', '1'] : ['1', '2']).map(id => ({ id, label: 'Candidate ' + id }));
        return route.fulfill({ json: { sessionId: 's' + n, episodeId: body.episodeId, mediaId: 'm', mediaType: 'movie',
          mediaTitle: 'Fixture', mode: 'direct', mime: 'audio/wav', url: '/fixture/' + n + '.wav',
          duration: 30, startPosition: body.startPosition ?? 0, audioTracks: [], subtitles: [], streams, streamId, reusedCandidate: n === 2 && reused } });
      }
      if (req.method() === 'DELETE') retired.push(path.split('/').pop());
      if (path === '/api/plugin-runtime' || path.endsWith('/subtitles/translations')) return route.fulfill({ json: [] });
      if (path === '/api/media/m') return route.fulfill({ json: { id: 'm', title: 'Fixture', seasons: [] } });
      return req.method() === 'GET' ? route.fulfill({ json: {} }) : route.fulfill({ status: 204 });
    });
    const playing = n => page.waitForFunction(n => {
      const v = document.querySelector('.player-video');
      return v?.currentSrc.includes('/' + n + '.wav') && !v.paused && v.currentTime > (n === 1 ? 0 : 4);
    }, n, { timeout: 15000 });
    const settings = () => page.getByRole('button', { name: '재생 설정', exact: true }).dispatchEvent('click');
    const choose = () => page.getByRole('button', { name: 'Candidate 1', exact: true }).dispatchEvent('click');
    await page.goto(new URL('tests/fixtures/player.html', server.resolvedUrls.local[0]).href);
    await playing(1);
    await page.locator('.player-video').evaluate(v => { v.currentTime = 5; });
    await settings(); await choose(); await playing(2);
    await settings();
    assert.match(await page.getByRole('button', { name: 'Candidate 2' }).getAttribute('class'), /is-active/);
    if (automatic) await page.locator('.player-video').dispatchEvent('error');
    else await choose();
    if (scenario !== 'refresh-open-error') await playing(3);
    if (scenario === 'refresh-media-error') await page.locator('.player-video').dispatchEvent('error');
    const fallback = scenario.endsWith('-error');
    if (fallback) await playing(4);
    const expected = [undefined, '1', reused ? '2' : '1'];
    if (fallback) expected.push('1');
    assert.deepEqual(posts.map(p => p.streamId), expected);
    assert.equal(posts[1].previousSessionId, 's1');
    assert.equal(posts[2].previousSessionId, automatic && !reused ? undefined : 's2');
    assert.equal(posts.filter(p => p.refreshRejectedCandidate).length, reused ? 1 : 0);
    assert.ok(posts.at(-1).startPosition >= 4);
    assert.deepEqual(retired.sort(), scenario === 'refresh-media-error' ? ['s1', 's2', 's3'] : ['s1', 's2']);
    await page.close();
    console.log('PASS ' + scenario);
  }
} finally { await browser?.close(); await server.close(); }
