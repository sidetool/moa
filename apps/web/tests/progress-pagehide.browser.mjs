import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'vite';

const { chromium } = createRequire(import.meta.url)(process.env.MOA_PLAYWRIGHT_PATH || 'playwright-core');
const dir = await mkdtemp(join(tmpdir(), 'moa-progress-close-'));
let browser, server, release;
const saves = [];
let position;
try {
  // Detailed pixels force the normal JPEG above the old server's 64 KiB body limit.
  const file = join(dir, 'noise.mp4');
  execFileSync(process.env.MOA_FFMPEG || 'ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i',
    'nullsrc=s=640x360:r=1:d=1,geq=random(1)*255:128:128,loop=loop=210:size=1:start=0,setpts=N/TB',
    '-t','210','-threads','1','-c:v','libx264','-preset','ultrafast','-crf','12','-movflags','+faststart',file]);
  const video = await readFile(file);
  server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'error', cacheDir: join(dir, 'vite'),
    server: { host: '127.0.0.1', port: 0, hmr: false },
    plugins: [{ name: 'legacy-progress', configureServer(vite) {
      vite.middlewares.use('/fixture.mp4', (req, res) => {
        const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
        const start = Number(range?.[1] ?? 0), end = Number(range?.[2] || video.length - 1);
        res.writeHead(range ? 206 : 200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes',
          ...(range && { 'Content-Range': `bytes ${start}-${end}/${video.length}` }) });
        res.end(video.subarray(start, end + 1));
      });
      vite.middlewares.use('/api', async (req, res) => {
        const path = req.url.split('?')[0];
        res.setHeader('Content-Type', 'application/json');
        if (path === '/progress') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const bytes = Buffer.concat(chunks), body = JSON.parse(bytes);
          saves.push({ position: body.position, bytes: bytes.length, scene: !!body.scene,
            profile: req.headers['x-moa-profile'], revision: body.watchRevision });
          if (bytes.length > 64 * 1024) { res.writeHead(413).end('{}'); return; }
          position = body.position;
          if (position === 35) await new Promise(resolve => { release = resolve; });
          res.writeHead(204).end();
          return;
        }
        const data = path === '/playback' ? { sessionId: 'view', mediaTitle: 'Fixture', mediaType: 'movie',
          mediaId: 'movie', episodeId: 'e1', mime: 'video/mp4', mode: 'direct', url: '/fixture.mp4',
          startPosition: 0, duration: 210, supportsResumeScenes: true, watchRevision: 'rev', subtitles: [], audioTracks: [] }
          : path === '/me' ? { id: 'account' }
          : path === '/settings' ? { showResumeScene: true }
          : path === '/media/movie' ? { id: 'movie', title: 'Fixture', seasons: [] }
          : path === '/plugin-runtime' || path.endsWith('/translations') ? [] : {};
        res.end(JSON.stringify(data));
      });
    } }],
  });
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.MOA_BROWSER_EXECUTABLE, args: ['--autoplay-policy=no-user-gesture-required'] });
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.addInitScript(() => {
    localStorage.setItem('moa.profile', 'viewer');
    // Choose the periodic save times deterministically. The real pagehide handler owns the exit save.
    for (const type of ['timeupdate','pause']) document.addEventListener(type, event => {
      if (event.isTrusted) event.stopImmediatePropagation();
    }, true);
  });
  await page.goto(new URL('tests/fixtures/player.html', server.resolvedUrls.local[0]).href);
  await page.waitForFunction(() => document.querySelector('.player-video')?.readyState >= 2);
  const seek = (at, periodic) => page.locator('.player-video').evaluate(async (v, [at, periodic]) => {
    v.pause();
    const landed = new Promise(resolve => v.addEventListener('seeked', resolve, { once: true }));
    v.currentTime = at;
    await landed;
    if (periodic) v.dispatchEvent(new Event('timeupdate', { bubbles: true }));
  }, [at, periodic]);
  const rejected = page.waitForResponse(res => res.url().endsWith('/api/progress') && res.status() === 413);
  await seek(25, true);
  await (await rejected).finished();
  await seek(35, true);
  async function until(check) {
    for (let i = 0; i < 150; i++) { if (check()) return; await delay(40); }
    assert.fail('Timed out waiting for progress: ' + JSON.stringify(saves));
  }
  await until(() => !!release);
  await seek(7, false);
  assert.equal(position, 35);
  await page.close();
  await until(() => position === 7);
  release();
  assert.deepEqual(saves.map(s => s.position), [25, 35, 7]);
  assert.ok(saves.every(s => s.scene && s.profile === 'viewer' && s.revision === 'rev'));
  assert.ok(saves[0].bytes > 64 * 1024 && saves.slice(1).every(s => s.bytes <= 60 * 1024));
  console.log('PASS Chromium tab close: 25 rejected, 35 response held, final server position 7');
} finally {
  release?.(); await browser?.close(); await server?.close(); await rm(dir, { recursive: true, force: true });
}
