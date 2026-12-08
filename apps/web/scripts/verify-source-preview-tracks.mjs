import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const { chromium } = createRequire(import.meta.url)(process.env.MOA_PLAYWRIGHT_PATH || 'playwright-core');
const fixture = await mkdtemp(join(tmpdir(), 'moa-source-tracks-'));
const hits = new Map();
let browser, server;
const picture = rate => `color=c=red:s=160x90:r=${rate},drawbox=color=blue:t=fill:enable='gte(t,8)'`;
function ffmpeg(input, output, cwd) {
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', input, '-threads', '1', ...output], { cwd });
}

async function asset(mode, key) {
  const prefix = '/api/playback/' + mode + '/remote/';
  let type = 'application/vnd.apple.mpegurl', body;
  if (key === 'master') {
    const tag = mode === 'tile' || mode === 'expired' ? '#EXT-X-IMAGE-STREAM-INF:CODECS="jpeg",BANDWIDTH=5000' :
      mode === 'none' || mode === 'renewed' ? '' : '#EXT-X-I-FRAME-STREAM-INF:RESOLUTION=160x90,BANDWIDTH=30000,CODECS="' + (mode === 'mjpg' ? 'mjpg' : 'avc1.64000a') + '"';
    body = '#EXTM3U\n' + (tag && tag + ',URI="' + prefix + 'track"\n') +
      '#EXT-X-STREAM-INF:BANDWIDTH=256000,RESOLUTION=160x90,CODECS="avc1.64000a"\n' + prefix + 'level\n';
  } else if (key === 'track' && (mode === 'tile' || mode === 'native')) {
    body = '#EXTM3U\n#EXT-X-IMAGES-ONLY\n#EXT-X-TARGETDURATION:24\n#EXTINF:24,\n#EXT-X-TILES:RESOLUTION=160x90,LAYOUT=3x2,DURATION=4\n' + prefix + 'sheet\n#EXT-X-ENDLIST\n';
    if (mode === 'native') body = body.replace('#EXTINF:', '#EXT-X-PROGRAM-DATE-TIME:2020-01-01T00:00:00Z\n#EXTINF:');
  } else if (key === 'sheet') {
    type = 'image/jpeg';
    body = await readFile(join(fixture, 'tile.jpg'));
  } else if (key === 'level' || key === 'track') {
    const dir = key === 'level' ? 'main' : mode === 'slow' ? 'video' : mode;
    body = (await readFile(join(fixture, dir, 'index.m3u8'), 'utf8'))
      .replace('init.mp4', prefix + dir + '-init').replace(/seg(\d+)\.m4s/g, prefix + dir + '-$1');
    if (key === 'track') body = body.replace('#EXTM3U', '#EXTM3U\n#EXT-X-I-FRAMES-ONLY');
  } else {
    const [dir, id] = key.split('-');
    type = 'video/mp4';
    body = await readFile(join(fixture, dir, id === 'init' ? 'init.mp4' : 'seg' + id + '.m4s'));
    if (dir === 'mjpg' && id === 'init') {
      // FFmpeg labels the MJPEG sample entry mp4v. Declare the image codec used by this rendition.
      const entry = body.indexOf('mp4v');
      if (entry >= 0) body.write('mjpg', entry);
    }
  }
  return { type, body };
}

try {
  for (const dir of ['main', 'video', 'mjpg']) {
    const cwd = join(fixture, dir);
    await mkdir(cwd);
    ffmpeg(picture(dir === 'main' ? 5 : '1/2'), ['-t', '24', '-c:v', dir === 'mjpg' ? 'mjpeg' : 'libx264',
      '-g', dir === 'main' ? '10' : '1', '-bf', '0', '-hls_playlist_type', 'vod', '-hls_time', '2',
      '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4', '-hls_segment_filename', 'seg%d.m4s', 'index.m3u8'], cwd);
  }
  ffmpeg(picture('1/4'), ['-frames:v', '1', '-vf', 'tile=3x2', 'tile.jpg'], fixture);
  server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, hmr: false },
    plugins: [{ name: 'source-track-fixture', configureServer(vite) {
      vite.middlewares.use(async (req, res, next) => {
        if (req.url === '/fixture') { res.setHeader('Content-Type', 'text/html'); res.end('<video muted playsinline></video>'); return; }
        if (req.url === '/api/playback/native/preview-tracks') {
          hits.set('native/metadata', (hits.get('native/metadata') || 0) + 1);
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ observed: true, tracks: [{ kind: 'image', url: '/api/playback/native/remote/track' }] }));
          return;
        }
        const m = /^\/api\/playback\/(none|renewed|expired|tile|video|mjpg|native|slow|denied-video)\/remote\/([\w-]+)$/.exec(req.url);
        if (!m) return next();
        const [, mode, key] = m;
        hits.set(mode + '/' + key, (hits.get(mode + '/' + key) || 0) + 1);
        try {
          // RemotePlayback returns 502 when the preview origin rejects the restricted headers.
          if ((mode === 'expired' || mode === 'denied-video') && key === 'track') {
            res.statusCode = 502;
            res.end();
            return;
          }
          if (mode === 'slow' && key === 'track') await new Promise(resolve => setTimeout(resolve, 800));
          const { type, body } = await asset(mode, key);
          res.setHeader('Content-Type', type);
          res.end(body);
        } catch { res.statusCode = 404; res.end(); }
      });
    } }],
  });
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.MOA_BROWSER_EXECUTABLE, args: ['--autoplay-policy=no-user-gesture-required'] });
  for (const mode of ['none', 'renewed', 'expired', 'tile', 'mjpg', 'video', 'slow', 'denied-video']) {
    const page = await browser.newPage();
    await page.goto(server.resolvedUrls.local[0] + 'fixture');
    const result = await page.evaluate(async mode => {
      const { attach } = await import('/src/player/playback/engine.ts');
      const { sourceTrack } = await import('/src/player/playback/preview-source-track.ts');
      const { gestureDecoder } = await import('/src/player/playback/seek-preview-decoder.ts');
      const { SeekFrames } = await import('/src/player/playback/seek-frames.ts');
      const media = document.querySelector('video');
      const session = { sessionId: mode, url: '/api/playback/' + mode + '/remote/master', mime: 'application/vnd.apple.mpegurl', mode: 'direct' };
      const engine = await attach(media, session, 0, reason => { throw Error(reason); });
      const canvas = document.createElement('canvas'), cache = new SeekFrames(), frames = [];
      const until = async predicate => {
        const deadline = performance.now() + 4500;
        while (!predicate()) {
          if (performance.now() >= deadline) throw Error(mode + ' timed out');
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      };
      let track, decoder, exact;
      const attachments = [];
      let restore;
      try {
        await media.play();
        await until(() => media.currentTime > .1);
        media.pause();
        if (mode === 'renewed') {
          // The main player parsed a signed playlist that now points at expired assets.
          // A fresh request to the same endpoint supplies the renewed asset URLs.
          const { previewPlayback } = await import('/src/player/playback/preview-playlists.ts');
          const details = previewPlayback(mode).main.latestLevelDetails;
          details.m3u8 = details.m3u8.replaceAll('/remote/main-', '/remote/expired-');
        }
        if (mode === 'slow') {
          const { previewPlayback } = await import('/src/player/playback/preview-playlists.ts');
          const prototype = previewPlayback(mode).main.constructor.prototype;
          const attachMedia = prototype.attachMedia, players = new Set();
          prototype.attachMedia = function (...args) {
            const result = attachMedia.apply(this, args);
            players.add(this);
            attachments.push([...players].filter(player => player.media).length);
            return result;
          };
          restore = () => { prototype.attachMedia = attachMedia; };
        }
        decoder = gestureDecoder(document.createElement('video'), document.createElement('canvas'), session, cache,
          frame => { exact = frame?.exactAt; }, at => { throw Error('Failed exact seek to ' + at); });
        track = sourceTrack(mode, canvas, at => {
          const [r, , b] = canvas.getContext('2d').getImageData(80, 45, 1, 1).data;
          frames.push([at, r > b ? 'red' : 'blue']);
        }, decoder.borrowVideo);
        track?.update(15.1);
        if (mode === 'expired' || mode === 'denied-video') {
          const trackUrl = new URL('/api/playback/' + mode + '/remote/track', location.href);
          await until(() => performance.getEntriesByName(trackUrl.href).length > 0);
        }
        if (mode === 'tile' || mode === 'mjpg' || mode === 'video') {
          await until(() => frames.length);
          track.update(5.1);
          await until(() => frames.length === 2);
        }
        if (mode === 'slow') {
          decoder.update(5.1, false);
          await new Promise(resolve => setTimeout(resolve, 180));
        }
        decoder.update(5.1, true);
        await until(() => exact === 5.1);
        return { frames, exact, attachments };
      } finally { decoder?.dispose(); track?.dispose(); restore?.(); cache.clear(); engine.destroy(); }
    }, mode);
    const expected = mode === 'tile' ? [[12, 'blue'], [4, 'red']] :
      mode === 'mjpg' || mode === 'video' ? [[14, 'blue'], [4, 'red']] : [];
    assert.deepEqual(result.frames, expected);
    assert.equal(result.exact, 5.1);
    if (mode === 'slow') assert.deepEqual(result.attachments, [1, 1]);
    for (const key of ['master', 'level']) assert.equal(hits.get(mode + '/' + key), mode === 'renewed' ? 2 : 1, mode + ' ' + key);
    if (mode === 'renewed') assert.ok(hits.get('renewed/expired-init') > 0);
    if (mode === 'tile') assert.equal(hits.get('tile/sheet'), 1);
    console.log(mode, 'passed', JSON.stringify(result));
    await page.close();
  }
  const page = await browser.newPage();
  await page.goto(server.resolvedUrls.local[0] + 'fixture');
  const nativeFrame = await page.evaluate(async () => {
    const { bindNativePreview } = await import('/src/player/playback/preview-playlists.ts');
    const { sourceTrack } = await import('/src/player/playback/preview-source-track.ts');
    const media = { duration: 24, seekable: { length: 1, start: () => 0, end: () => 24 },
      getStartDate: () => new Date('2020-01-01T00:00:00Z') };
    const release = bindNativePreview('native', media);
    let track;
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('native metadata timed out')), 4500);
        track = sourceTrack('native', document.createElement('canvas'), at => { clearTimeout(timer); resolve(at); });
        track.update(15.1);
      });
    } finally { track?.dispose(); release(); }
  });
  assert.equal(nativeFrame, 12);
  assert.equal(hits.get('native/metadata'), 1);
  console.log('native metadata and matching program date passed');
  await page.close();
} finally { await browser?.close(); await server?.close(); await rm(fixture, { recursive: true, force: true }); }
