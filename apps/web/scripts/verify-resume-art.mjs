import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, request as httpRequest } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createAuthServer } from '../../../deploy/auth/server.mjs';
import { passwordHash } from '../../../deploy/auth/accounts.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.MOA_PLAYWRIGHT_PATH || 'playwright-core');
const frontend = new URL(process.env.MOA_TEST_BASE || 'http://127.0.0.1:5173');
const browser = await chromium.launch({ executablePath: process.env.MOA_BROWSER_EXECUTABLE, args: ['--autoplay-policy=no-user-gesture-required'] });
const db = new DatabaseSync(':memory:');
const password = 'local-fixture-password', salt = 'ab'.repeat(30);
const auth = createAuthServer({ database: db, credentials: { users: [{ username: 'viewer', salt, hash: await passwordHash(password, salt) }], csrfSecret: 'fixture' }, origin: 'http://localhost', allowAnyHost: true, secure: false });
// Native navigations, redirects and device mutations share one browser origin with the app.
const gateway = createServer((req, res) => {
  if (req.url.startsWith('/__moa/')) return auth.emit('request', req, res);
  const proxy = httpRequest(frontend, { method: req.method, path: req.url, headers: { ...req.headers, host: frontend.host } }, upstream => {
    res.writeHead(upstream.statusCode, upstream.headers);
    upstream.pipe(res);
  });
  proxy.on('error', () => res.destroy());
  req.pipe(proxy);
});
let scratch;
try {
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${gateway.address().port}`;
  scratch = await mkdtemp(join(tmpdir(), 'moa-resume-scene-'));
  const path = process.env.MOA_TEST_VIDEO || join(scratch, 'sample.mp4');
  if (!process.env.MOA_TEST_VIDEO) execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', "color=red:size=240x136:rate=4,drawbox=color=blue:t=fill:enable='gte(t,30.5)'", '-t', '210', '-c:v', 'libx264', '-threads', '1', '-preset', 'ultrafast', '-movflags', '+faststart', path]);
  const bytes = await readFile(path);
  const context = await browser.newContext();
  await context.route(url => url.pathname === '/settings', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace('</head>', '<meta name="moa-auth" content="enabled"></head>') });
  });
  await context.addInitScript(() => {
    localStorage.setItem('moa.profile', 'viewer');
    window.capturedPositions = [];
    // Keepalive is a fetch option, so the mock server needs a tag to identify the exit save.
    const fetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (init?.keepalive && init.method === 'POST' && new URL(input instanceof Request ? input.url : input, location.href).pathname === '/api/progress') {
        const headers = new Headers(init.headers);
        headers.set('x-test-exit-save', '1');
        return fetch(input, { ...init, headers });
      }
      return fetch(input, init);
    };
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function(source, ...args) {
      const result = draw.call(this, source, ...args);
      // The player scales its snapshots. The verifier's two-argument pixel probes are independent.
      if (source instanceof HTMLVideoElement && source.classList.contains('player-video') && args.length === 4) window.capturedPositions.push(source.currentTime);
      return result;
    };
    // The fixture supplies a preview sheet, so only the resume sampler draws the video inside frame callbacks.
    window.sampledSeconds = new WeakMap();
    const pending = new WeakMap();
    const requestFrame = HTMLVideoElement.prototype.requestVideoFrameCallback;
    HTMLVideoElement.prototype.requestVideoFrameCallback = function(callback) {
      return requestFrame.call(this, (now, frame) => {
        const before = window.capturedPositions.length;
        callback(now, frame);
        const prior = pending.get(callback);
        pending.delete(callback);
        const dropped = this.getVideoPlaybackQuality().droppedVideoFrames;
        if (!this.seeking && prior && frame.presentedFrames === prior.presented + 1 && dropped === prior.dropped && frame.mediaTime > prior.second)
          window.sampledSeconds.set(this, prior.second);
        if (window.capturedPositions.length === before) return;
        if (Number.isInteger(frame.mediaTime)) window.sampledSeconds.set(this, frame.mediaTime);
        else pending.set(callback, { presented: frame.presentedFrames, second: Math.ceil(frame.mediaTime), dropped });
      });
    };
  });
  const page = await context.newPage();
  const errors = [], diagnostics = [];
  page.on('console', message => { if (message.type() === 'error') diagnostics.push(message.text()); });
  page.on('response', response => { if (response.status() >= 400) diagnostics.push(response.status() + ' ' + response.url()); });
  page.on('pageerror', error => errors.push(error.message));
  const episodeId = 'watched-edition:1', mediaId = 'watched-edition';
  const picture = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aakMAAAAASUVORK5CYII=';
  const card = { id: 'representative', title: '합성 시리즈', type: 'series', provider: { id: 'local', kind: 'local', name: '로컬' }, poster: picture };
  const backdrop = picture + '#backdrop', episodeThumb = picture + '#episode';
  card.backdrop = backdrop;
  const settings = { autoplayNext: false, autoFetchSubtitles: false, recommendationsEnabled: false };
  let account = 'local', count = 0, mediaRequests = 0, revision = 0, kind = 'resume', thumb = episodeThumb;
  let heldSave, heldSettings, serverScene, sceneReadFailure = false;
  let sceneReads = 0;
  let checkVisibility = true, supportsResumeScenes = true;
  const isExitSave = request => request.headers()['x-test-exit-save'] === '1';
  let progress = { position: 28, duration: 210, completed: false, updatedAt: '2026-10-01T00:00:00.000Z' };
  await context.route('**/fixture/video.mp4', route => {
    mediaRequests++;
    const range = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
    const start = Number(range?.[1] || 0), end = Math.min(bytes.length - 1, range?.[2] ? Number(range[2]) : bytes.length - 1);
    return route.fulfill({ status: range ? 206 : 200, contentType: 'video/mp4', body: bytes.subarray(start, end + 1), headers: { 'accept-ranges': 'bytes', ...(range && { 'content-range': `bytes ${start}-${end}/${bytes.length}` }) } });
  });
  const apiRoute = async route => {
    const url = new URL(route.request().url()).pathname;
    const profile = route.request().headers()['x-moa-profile'];
    const currentScene = kind === 'resume' && settings.showResumeScene !== false && serverScene?.profile === profile && serverScene?.account === account
      && serverScene.updatedAt === progress.updatedAt && serverScene.second === Math.floor(progress.position) ? serverScene : undefined;
    if (url.startsWith('/api/resume-scenes/')) {
      sceneReads++;
      assert.equal(profile, 'viewer');
      if (sceneReadFailure || currentScene?.url !== url) return route.fulfill({ status: 404 });
      return route.fulfill({ contentType: 'image/jpeg', body: Buffer.from(currentScene.image.split(',')[1], 'base64') });
    }
    if (url === '/api/home') return route.fulfill({ json: { hero: [], rows: [{ id: 'continue', kind: 'continue', title: '이어보기', layout: 'landscape', items: [{ ...card, resume: { episodeId, position: kind === 'resume' ? progress.position : 0, label: '이어보기', kind, updatedAt: progress.updatedAt, thumb, sceneUrl: currentScene?.url }, ...(kind === 'resume' && { progress: { episodeId, ratio: progress.position / progress.duration, label: '1화' } }) }] }] } });
    if (url === '/api/playback' && route.request().method() === 'POST') {
      count++;
      const request = route.request().postDataJSON();
      const startPosition = (request.startPosition ?? progress.position) + (checkVisibility && request.audioTrackId ? 4 : 0);
      return route.fulfill({ json: { sessionId: 'session-' + count, ...(supportsResumeScenes && { supportsResumeScenes }), episodeId, mediaId, mediaTitle: card.title, mediaType: 'series', mode: 'direct', mime: 'video/mp4', url: '/fixture/video.mp4', previewSheet: { url: '/fixture/sheet', interval: 8, columns: 5, rows: 5, width: 160, height: 90 }, duration: 210, startPosition, subtitles: [],
        ...(checkVisibility && { continueVisibility: { token: 'hide-' + count, startPosition } }),
        audioTracks: checkVisibility ? [{ id: 'a', label: '기본 음성', default: true }, { id: 'b', label: '다른 음성' }] : [] } });
    }
    if (url === '/api/progress') {
      const { duration, position, scene } = route.request().postDataJSON();
      if (scene) {
        assert.ok(supportsResumeScenes, 'legacy progress schemas reject unknown fields');
        assert.equal(scene.second, Math.floor(position));
        assert.ok(scene.image.startsWith('data:image/jpeg;base64,') && scene.image.length <= 128 * 1024);
        if (isExitSave(route.request())) assert.ok(scene.image.length <= 56 * 1024 && route.request().postDataBuffer().length < 60 * 1024);
      }
      const image = scene?.image ?? (currentScene?.second === Math.floor(position) && duration === progress.duration ? currentScene.image : undefined);
      progress = { duration, position, completed: false, updatedAt: new Date(Date.UTC(2026, 10, 1) + ++revision).toISOString() };
      serverScene = image && settings.showResumeScene !== false ? { image, second: Math.floor(position), updatedAt: progress.updatedAt, url: '/api/resume-scenes/' + crypto.randomUUID(), account, profile } : undefined;
      // Another Home read can observe the committed revision before this HTTP acknowledgement arrives.
      const saved = { ...progress };
      if (heldSave && isExitSave(route.request())) {
        heldSave.committed.resolve();
        await heldSave.ack.promise;
      } else {
        await new Promise(resolve => setTimeout(resolve, 750));
      }
      return route.fulfill({ json: saved });
    }
    if (url === '/api/me') return route.fulfill({ json: { id: account, role: 'admin', permissions: [] } });
    if (url === '/api/profiles') return route.fulfill({ json: [{ id: 'viewer', name: '테스트' }] });
    if (url === '/api/settings') {
      if (route.request().method() === 'PATCH') {
        Object.assign(settings, route.request().postDataJSON());
        if (settings.showResumeScene === false) serverScene = undefined;
      }
      else if (heldSettings) await heldSettings.promise;
      return route.fulfill({ json: settings });
    }
    if (url === '/api/media/' + mediaId) return route.fulfill({ json: { ...card, id: mediaId, seasons: [], playTarget: null } });
    if (url.endsWith('/markers')) return route.fulfill({ json: { status: 'unavailable' } });
    if (url === '/api/plugin-runtime' || url === '/api/sources') return route.fulfill({ json: [] });
    if (url === '/api/translation/config') return route.fulfill({ json: { enabled: false } });
    if (/\/preview$/.test(url)) errors.push('Unexpected scrub preview on Home');
    return route.fulfill({ status: 204 });
  };
  await context.route(url => url.pathname.startsWith('/api/'), apiRoute);

  await page.goto(base);
  // The scene fades in over the title art, so the shown image is the last visible layer.
  const image = page.locator('.landscape-card img').first();
  const waitForArt = src => page.waitForFunction(url => [...document.querySelectorAll('.landscape-card img')].reverse().find(img => !img.classList.contains('art-overlay') || img.classList.contains('is-shown'))?.getAttribute('src') === url, src);
  await image.waitFor({ timeout: 12_000 }).catch(async err => { throw new Error([err.message, errors.join(' '), diagnostics.slice(0, 12).join(' '), (await page.locator('body').innerText()).slice(0, 800)].join('\n')); });
  await waitForArt(backdrop);
  const waitForScene = async (tab, expected) => {
    assert.ok(expected?.startsWith('data:image/jpeg;base64,'), 'the server has the exact JPEG');
    await tab.waitForFunction(async data => {
      const img = [...document.querySelectorAll('.landscape-card img')].reverse().find(img => !img.classList.contains('art-overlay') || img.classList.contains('is-shown'));
      if (!img?.src.startsWith('blob:') || !img.complete || !img.naturalWidth) return false;
      const blob = await fetch(img.src).then(response => response.blob()).catch(() => null);
      if (!blob) return false;
      const encoded = await new Promise(resolve => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.readAsDataURL(blob);
      });
      return encoded === data;
    }, expected);
  };
  // Pre-upgrade captures used the paused fractional instant even with an identical history revision.
  const legacy = 'moa.resumeScene:' + JSON.stringify([progress.updatedAt, account, 'viewer', episodeId, progress.position]);
  await page.evaluate(({ key, mediaId }) => {
    const image = document.createElement('canvas').toDataURL('image/jpeg');
    localStorage.setItem(key, JSON.stringify({ mediaId, image }));
  }, { key: legacy, mediaId });
  await page.reload();
  await waitForArt(backdrop);
  assert.equal(count + mediaRequests + sceneReads, 0);
  // In-page Back during active playback and after a manual pause both preserve a real decoded frame.
  let lastVisibility;
  const opened = () => page.waitForResponse(r => new URL(r.url()).pathname === '/api/playback' && r.request().method() === 'POST');
  const backButton = page.getByRole('button', { name: '뒤로', exact: true });
  const sampledAction = async action => {
    await page.bringToFront();
    return backButton.evaluate((button, action) => new Promise((resolve, reject) => {
      const video = document.querySelector('.player-video');
      const first = Math.floor(video.currentTime) + 1;
      const deadline = performance.now() + 15_000;
      function check() {
        const position = video.currentTime, second = Math.floor(position);
        // Presentation can lead the playback clock. Act inside this render task when both agree.
        if (!video.paused && !video.seeking && second >= first && second === window.sampledSeconds.get(video) && position - second < .65) {
          if (action === 'pause') video.pause();
          else button.click();
          return resolve(second);
        }
        if (performance.now() >= deadline) return reject(new Error(`No sampled boundary for ${action} at ${position} (sample ${window.sampledSeconds.get(video)})`));
        requestAnimationFrame(check);
      }
      check();
    }), action);
  };
  for (const mode of ['playing', 'paused', 'resumed']) {
    const inspectResume = mode === 'resumed' && !process.env.MOA_TEST_VIDEO;
    if (inspectResume) await page.evaluate(() => {
      // Hold the player's own fragment seek at the first play event so a slow test driver cannot miss the opening frame.
      document.addEventListener('play', event => {
        event.target.pause();
        window.heldResumeVideo = event.target;
      }, { capture: true, once: true });
    });
    const opening = opened();
    await page.locator('.landscape-card .card-frame').click();
    await page.waitForFunction(hold => {
      const v = document.querySelector('.player-video');
      return v && v.paused === hold && (!hold || window.heldResumeVideo === v) && !v.seeking && v.readyState >= 2 && v.currentTime > 26;
    }, inspectResume);
    const initialVisibility = (await (await opening).json()).continueVisibility;
    assert.notEqual(initialVisibility.token, lastVisibility, 'entering playback again receives a new visibility generation');
    lastVisibility = initialVisibility.token;
    if (mode === 'playing') {
      // A stream replacement returns another start/token if the title was hidden again elsewhere.
      await page.mouse.move(200, 200);
      await page.getByRole('button', { name: '자막 및 음성', exact: true }).click();
      const replacement = opened();
      const retiring = page.waitForResponse(r => isExitSave(r.request()));
      await page.getByRole('button', { name: '다른 음성' }).click();
      const switched = await (await replacement).json();
      await (await retiring).finished();
      assert.notEqual(switched.continueVisibility.token, initialVisibility.token);
      assert.notEqual(switched.startPosition, initialVisibility.startPosition);
      await page.waitForFunction(start => { const v = document.querySelector('.player-video'); return v && !v.paused && !v.seeking && v.currentTime >= start; }, switched.startPosition);
    }
    if (mode === 'paused' && process.env.MOA_TEST_VIDEO) await sampledAction('pause');
    if (mode === 'paused' && !process.env.MOA_TEST_VIDEO) {
      // Decode both sides of the cut while paused, even if rendering skipped a frame during playback.
      const [atResume, atPause] = await page.locator('.player-video').evaluate(async video => {
        video.pause();
        const canvas = document.createElement('canvas'), context = canvas.getContext('2d');
        const pixelAt = async position => {
          const decoded = new Promise(resolve => video.addEventListener('seeked', resolve, { once: true }));
          video.currentTime = position;
          await decoded;
          context.drawImage(video, 0, 0);
          return [...context.getImageData(1, 1, 1, 1).data];
        };
        const resumePixel = await pixelAt(30);
        const pausedPixel = await pixelAt(30.75);
        return [resumePixel, pausedPixel];
      });
      assert.ok(atResume[0] > 200 && atResume[2] < 50, 'expected the red frame at the 30-second resume target');
      assert.ok(atPause[2] > 200 && atPause[0] < 50, 'expected the blue frame at the 30.75-second pause');
    }
    if (inspectResume) {
      assert.equal(new URL(page.url()).searchParams.get('t'), '30');
      assert.equal(initialVisibility.startPosition, 30);
      const { position, pixel: [red, , blue] } = await page.locator('.player-video').evaluate(video => {
        const canvas = document.createElement('canvas'), context = canvas.getContext('2d');
        context.drawImage(video, 0, 0);
        return { position: video.currentTime, pixel: [...context.getImageData(1, 1, 1, 1).data] };
      });
      assert.equal(Math.floor(position), 30, 'the decoded opening frame belongs to the requested resume second');
      assert.ok(red > 200 && blue < 50, 'resumed playback opens on the same red frame as the card');
    }
    if (mode === 'resumed') await page.locator('.player-video').evaluate(video => video.play());
    const finalSave = page.waitForResponse(response => isExitSave(response.request()));
    const expectedSecond = mode === 'paused' ? undefined : await sampledAction('back');
    if (mode === 'paused') await backButton.click({ force: true });
    const response = await finalSave;
    assert.deepEqual(response.request().postDataJSON().continueVisibility, initialVisibility, 'the current viewing keeps its original hide generation and start position');
    const uploaded = response.request().postDataJSON().scene;
    const savedSecond = Math.floor((await response.json()).position);
    if (expectedSecond !== undefined) assert.equal(savedSecond, expectedSecond, mode + ' Back must save the observed boundary');
    assert.equal(uploaded?.second, savedSecond, mode + ' Back must upload the saved frame');
    await waitForScene(page, uploaded.image);
    assert.equal(await page.locator('video').count(), 0);
    if (mode === 'paused' && !process.env.MOA_TEST_VIDEO) {
      assert.equal(progress.position, 30.75, 'progress preserves fractional precision');
      assert.ok((await page.locator('.landscape-card .card-frame').getAttribute('href')).endsWith('?t=30&resume=1'));
      const [red, , blue] = await page.locator('.landscape-card img[src^="blob:"]').first().evaluate(async img => {
        await img.decode();
        const canvas = document.createElement('canvas'), context = canvas.getContext('2d');
        context.drawImage(img, 0, 0);
        return [...context.getImageData(1, 1, 1, 1).data];
      });
      assert.ok(red > 200 && blue < 50, 'home shows the frame at 30 seconds, before the blue scene starts');
    }
  }
  checkVisibility = false;
  await page.reload();
  await waitForScene(page, serverScene.image);
  // Device B has its own origin storage, no player, and no previously decoded media.
  const deviceB = await browser.newContext();
  await deviceB.addInitScript(() => localStorage.setItem('moa.profile', 'viewer'));
  await deviceB.route(url => url.pathname.startsWith('/api/'), apiRoute);
  const unexpectedMedia = [];
  deviceB.on('request', request => {
    if (request.resourceType() === 'media' || request.url().includes('/api/playback')) unexpectedMedia.push(request.url());
  });
  const otherHome = await deviceB.newPage();
  const coldRequests = mediaRequests;
  await otherHome.goto(base);
  await waitForScene(otherHome, serverScene.image);
  assert.equal(await otherHome.locator('video').count(), 0);
  assert.equal(await otherHome.evaluate(() => Object.keys(localStorage).some(key => key.startsWith('moa.resumeScene:'))), false);
  assert.equal(coldRequests, mediaRequests);
  // Refocusing a fresh Home must revalidate even inside the normal query-cache freshness window.
  const savedProgress = progress;
  progress = { ...progress, updatedAt: '2026-11-02T00:00:00.000Z', position: 8 };
  await otherHome.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
  });
  await otherHome.waitForFunction(url => [...document.querySelectorAll('.landscape-card img')].reverse().find(img => !img.classList.contains('art-overlay') || img.classList.contains('is-shown'))?.getAttribute('src') === url
    && document.querySelector('.landscape-card .card-frame')?.href.endsWith('?t=8&resume=1'), backdrop);
  progress = savedProgress;
  account = 'other';
  await otherHome.reload();
  await otherHome.waitForFunction(url => [...document.querySelectorAll('.landscape-card img')].reverse().find(img => !img.classList.contains('art-overlay') || img.classList.contains('is-shown'))?.getAttribute('src') === url, backdrop);
  account = 'local';
  sceneReadFailure = true;
  const missingScene = otherHome.waitForResponse(response => response.url().includes('/api/resume-scenes/') && response.status() === 404);
  await otherHome.reload();
  await missingScene;
  await otherHome.waitForFunction(url => [...document.querySelectorAll('.landscape-card img')].reverse().find(img => !img.classList.contains('art-overlay') || img.classList.contains('is-shown'))?.getAttribute('src') === url, backdrop);
  sceneReadFailure = false;
  assert.deepEqual(unexpectedMedia, []);
  await deviceB.close();
  const settingsTab = await context.newPage();
  await settingsTab.goto(base + '/settings#tabs');
  const toggle = settingsTab.getByRole('switch', { name: '이어보기에 마지막 장면 표시', exact: true });
  assert.equal(await toggle.getAttribute('aria-checked'), 'true', 'existing profiles default to showing scenes');
  const setShowResumeScene = async value => {
    const response = settingsTab.waitForResponse(r => r.url().endsWith('/api/settings') && r.request().method() === 'PATCH');
    await toggle.click();
    assert.ok((await response).ok());
    assert.equal(settings.showResumeScene, value);
  };
  await setShowResumeScene(false);
  await waitForArt(backdrop); // Disable purges the server frame and hides already-mounted artwork.
  const requests = mediaRequests;
  await setShowResumeScene(true);
  progress = { ...progress, position: 8, updatedAt: '2026-11-02T00:00:00.000Z' };
  await page.reload();
  await waitForArt(backdrop);
  kind = 'next'; thumb = '/unseen-episode.png';
  await page.reload();
  await waitForArt(backdrop);
  assert.equal(await page.locator('.landscape-card .card-progress').count(), 0);
  assert.equal(mediaRequests, requests);
  assert.equal(count, 4, 'only three player visits and one audio replacement open sessions');
  // Disable in a second tab after the player captured a frame and left, before its progress response arrives.
  kind = 'resume'; thumb = episodeThumb;
  await page.reload();
  await waitForArt(backdrop);
  const playerReady = (tab = page) => tab.waitForFunction(() => {
    const v = document.querySelector('.player-video');
    return v && !v.paused && !v.seeking && v.readyState >= 2 && v.currentTime > 1;
  });
  const back = () => page.getByRole('button', { name: '뒤로', exact: true }).click({ force: true });
  const sceneKey = saved => 'moa.resumeScene:' + JSON.stringify([saved.updatedAt, account, 'viewer', episodeId, saved.position]);
  // Seeking directly into an unseen second has no decoded frame for its start.
  await page.locator('.landscape-card .card-frame').click();
  await playerReady();
  await page.locator('.player-video').evaluate(async video => {
    video.pause();
    video.currentTime = 14.75;
    await new Promise(resolve => video.addEventListener('seeked', resolve, { once: true }));
  });
  const jumpedExit = page.waitForResponse(r => isExitSave(r.request()));
  await back();
  const jumpedResponse = await jumpedExit;
  assert.equal(jumpedResponse.request().postDataJSON().scene, undefined);
  const jumped = await jumpedResponse.json();
  assert.equal(jumped.position, 14.75);
  await waitForArt(backdrop);
  assert.equal(await page.evaluate(key => localStorage.getItem(key), sceneKey(jumped)), null);
  await page.locator('.landscape-card .card-frame').click();
  await playerReady();
  heldSave = { committed: Promise.withResolvers(), ack: Promise.withResolvers() };
  await sampledAction('back');
  await heldSave.committed.promise;
  assert.ok(await page.evaluate(() => window.capturedPositions.length > 0));
  const lateKey = sceneKey(progress);
  await setShowResumeScene(false);
  await waitForArt(backdrop);
  const afterLateSave = page.waitForResponse(r => new URL(r.url()).pathname === '/api/home');
  heldSave.ack.resolve();
  await afterLateSave;
  assert.equal(await page.evaluate(key => localStorage.getItem(key), lateKey), null);
  heldSave = undefined;

  // A cold player still saves progress while settings are pending, and after the opt-out is confirmed.
  await page.locator('.landscape-card .card-frame').click();
  await playerReady();
  heldSettings = Promise.withResolvers();
  await page.reload();
  await playerReady();
  const pausedSave = page.waitForResponse(r => new URL(r.url()).pathname === '/api/progress' && !isExitSave(r.request()));
  await page.locator('.player-video').evaluate(v => v.pause());
  assert.ok((await pausedSave).ok());
  assert.deepEqual(await page.evaluate(() => window.capturedPositions), []);
  const settingsLoaded = page.waitForResponse(r => new URL(r.url()).pathname === '/api/settings');
  heldSettings.resolve();
  heldSettings = undefined;
  await settingsLoaded;
  await page.locator('.player-video').evaluate(v => v.play());
  await playerReady();
  const disabledExit = page.waitForResponse(r => isExitSave(r.request()));
  await back();
  const disabledResponse = await disabledExit;
  assert.equal(disabledResponse.request().postDataJSON().scene, undefined);
  const disabledProgress = await disabledResponse.json();
  await waitForArt(backdrop);
  assert.deepEqual(await page.evaluate(() => window.capturedPositions), []);
  assert.equal(await page.evaluate(key => localStorage.getItem(key), sceneKey(disabledProgress)), null);
  const frame = page.locator('.landscape-card .card-frame');
  await page.waitForFunction(position => document.querySelector('.landscape-card .card-frame')?.href.endsWith(`?t=${position}&resume=1`), Math.floor(disabledProgress.position));
  assert.equal(await page.locator('.landscape-card .card-progress').count(), 1);
  delete card.backdrop;
  await page.reload();
  await waitForArt(picture); // With the preference off, a poster outranks even a valid episode thumbnail.
  kind = 'next';
  await page.reload();
  await waitForArt(picture);
  assert.ok((await frame.getAttribute('href')).endsWith('?t=0'));
  assert.equal(await page.locator('.landscape-card .card-progress').count(), 0);
  card.backdrop = backdrop;
  kind = 'resume';
  await page.reload();
  await waitForArt(backdrop);
  await setShowResumeScene(true);
  await waitForArt(backdrop);
  // A new player's first settings read was already on the wire when another tab disabled scenes.
  const coldTab = await context.newPage();
  const requested = Promise.withResolvers(), release = Promise.withResolvers();
  await coldTab.route('**/api/settings', async route => {
    const snapshot = { ...settings };
    if (snapshot.showResumeScene) {
      requested.resolve();
      await release.promise;
    }
    await route.fulfill({ json: snapshot });
  });
  // This player loads subtitle preferences only after its full profile settings are available.
  const coldSettingsApplied = coldTab.waitForResponse(r => r.url().endsWith('/subtitles/preference'));
  await coldTab.goto(base + '/watch/' + encodeURIComponent(episodeId));
  await requested.promise;
  await playerReady(coldTab);
  await coldTab.evaluate(() => {
    window.addEventListener('storage', event => {
      if (event.key === 'moa.showResumeScene:viewer' && event.newValue === 'false') window.receivedOptOut = true;
    });
  });
  await setShowResumeScene(false);
  await coldTab.waitForFunction(() => window.receivedOptOut);
  release.resolve();
  await coldSettingsApplied;
  const coldPause = coldTab.waitForResponse(r => r.url().endsWith('/api/progress') && !isExitSave(r.request()));
  await coldTab.locator('.player-video').evaluate(v => v.pause());
  assert.ok((await coldPause).ok());
  const coldExit = coldTab.waitForResponse(r => isExitSave(r.request()));
  await coldTab.getByRole('button', { name: '뒤로', exact: true }).click({ force: true });
  const confirmedColdExit = await coldExit;
  assert.ok(confirmedColdExit.ok());
  assert.deepEqual(await coldTab.evaluate(() => window.capturedPositions), [], 'a stale enabled response cannot override a confirmed opt-out');
  const coldKey = sceneKey(await confirmedColdExit.json());
  assert.equal(await coldTab.evaluate(key => localStorage.getItem(key), coldKey), null);
  await coldTab.close();
  await waitForArt(backdrop);
  await setShowResumeScene(true);
  await waitForArt(backdrop);
  await settingsTab.close();

  // A second already-open Home learns about the player's confirmed save through the storage event.
  const passiveHome = await context.newPage();
  await passiveHome.goto(base);
  await passiveHome.locator('.landscape-card .card-frame').waitFor();
  await frame.click();
  await playerReady();
  const enabledExit = page.waitForResponse(r => isExitSave(r.request()));
  await sampledAction('back');
  const enabledResponse = await enabledExit;
  await waitForScene(page, enabledResponse.request().postDataJSON().scene.image);
  await waitForScene(passiveHome, enabledResponse.request().postDataJSON().scene.image);
  await passiveHome.close();

  const authTab = await context.newPage();
  const scenes = () => authTab.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('moa.resumeScene:')).length);
  const generation = () => authTab.evaluate(() => localStorage.getItem('moa.resumeSceneLogout'));
  const login = async () => {
    await authTab.getByLabel('아이디').fill('viewer');
    await authTab.locator('#password').fill(password);
    await authTab.getByRole('button', { name: '로그인', exact: true }).click();
    await authTab.waitForURL(base + '/');
    await authTab.locator('.landscape-card img').first().waitFor();
  };
  await authTab.goto(base + '/__moa/login');
  assert.ok(await scenes(), 'visiting the form alone preserves scenes');
  await login();
  assert.equal(await scenes(), 0, 'issuing a new session resets artwork even if the old session expired with no app open');

  const saveScene = async () => {
    await page.reload();
    await frame.click();
    await playerReady();
    const exit = page.waitForResponse(r => isExitSave(r.request()));
    await sampledAction('back');
    const response = await exit;
    await waitForScene(page, response.request().postDataJSON().scene.image);
    // Exercise migration cleanup for images retained by a previous app version.
    await page.evaluate(key => localStorage.setItem(key, '{"image":"legacy"}'), legacy);
  };
  const holdExit = async () => {
    await frame.click();
    await playerReady();
    heldSave = { committed: Promise.withResolvers(), ack: Promise.withResolvers() };
    await sampledAction('back');
    await heldSave.committed.promise;
    await image.waitFor();
  };
  const releaseExit = async () => {
    const refreshed = page.waitForResponse(r => new URL(r.url()).pathname === '/api/home');
    const response = page.waitForResponse(r => isExitSave(r.request()));
    heldSave.ack.resolve();
    assert.ok((await response).ok());
    await refreshed;
    heldSave = undefined;
    assert.equal(await scenes(), 0, 'a late player acknowledgement cannot recreate images from the old session');
  };
  await saveScene();
  await authTab.evaluate(() => localStorage.setItem('test.unrelated', 'keep'));
  await holdExit();
  await authTab.goto(base + '/__moa/account');
  await authTab.getByRole('button', { name: '이 브라우저에서 로그아웃' }).click();
  await authTab.waitForURL(base + '/__moa/login');
  assert.equal(await scenes(), 0);
  assert.equal(await authTab.evaluate(() => localStorage.getItem('moa.profile')), 'viewer');
  await releaseExit();
  await login();
  await saveScene();

  // Use real account-scoped device DELETEs, including a retryable failure in the same dialog.
  const owner = db.prepare("SELECT id FROM accounts WHERE username='viewer'").get().id;
  const addDevice = name => {
    const tokenHash = crypto.randomUUID(), id = crypto.randomUUID();
    db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?)').run(tokenHash, owner, Date.now() + 3600000, Date.now(), 0);
    db.prepare('INSERT INTO session_devices(id,token_hash,name,created_at,last_seen) VALUES(?,?,?,?,?)').run(id, tokenHash, name, Date.now(), Date.now());
  };
  addDevice('다른 브라우저');
  addDevice('다른 TV');
  await authTab.goto(base + '/settings#account');
  const sessionGroup = authTab.locator('.settings-group').filter({ has: authTab.getByRole('heading', { name: '로그인 기기' }) });
  const deviceLogout = label => sessionGroup.locator('.setting').filter({ hasText: label }).getByRole('button', { name: '로그아웃', exact: true });
  const confirm = authTab.getByRole('alertdialog').getByRole('button', { name: '로그아웃', exact: true });
  const before = await generation();
  await deviceLogout('다른 TV').click();
  await confirm.click();
  await deviceLogout('다른 TV').waitFor({ state: 'detached' });
  await sessionGroup.getByRole('button', { name: '다른 기기 모두 로그아웃' }).click();
  await confirm.click();
  await deviceLogout('다른 브라우저').waitFor({ state: 'detached' });
  assert.equal(await generation(), before);
  assert.ok(await scenes());

  await holdExit();
  await deviceLogout('현재 기기').click();
  await authTab.route('**/__moa/api/sessions/*', route => route.fulfill({ status: 503, json: { error: 'temporarily-unavailable' } }), { times: 1 });
  await confirm.click();
  await authTab.getByRole('alert').filter({ hasText: '다시 시도' }).waitFor();
  assert.equal(await generation(), before);
  assert.ok(await scenes());
  await confirm.click();
  await authTab.waitForURL(base + '/__moa/login');
  assert.notEqual(await generation(), before);
  assert.equal(await scenes(), 0);
  await login();
  await releaseExit();
  assert.equal(await authTab.evaluate(() => localStorage.getItem('test.unrelated')), 'keep');
  await waitForArt(backdrop);

  // Both protected settings queries discover the same revocation. Keep a second
  // tab's actual 401s pending until a new login has saved fresh artwork.
  await saveScene();
  db.prepare('DELETE FROM sessions WHERE account_id=?').run(owner);
  const staleTab = await context.newPage();
  const release401 = Promise.withResolvers();
  const protectedSettings = /\/__moa\/api\/(?:sessions|session-settings)$/;
  await staleTab.route(protectedSettings, async route => {
    const response = await route.fetch();
    assert.equal(response.status(), 401);
    await release401.promise;
    await route.fulfill({ response });
  });
  const staleRequests = ['sessions', 'session-settings'].map(path =>
    staleTab.waitForRequest(req => new URL(req.url()).pathname === '/__moa/api/' + path, { timeout: 15_000 })
  );
  await Promise.all([staleTab.goto(base + '/settings#account'), ...staleRequests]);

  // Hold both responses until both have arrived, so both API error handlers can run.
  const both401 = Promise.withResolvers();
  let failures = 0, loginRequests = 0;
  await authTab.route(protectedSettings, async route => {
    const response = await route.fetch();
    assert.equal(response.status(), 401);
    if (++failures === 2) both401.resolve();
    await both401.promise;
    await route.fulfill({ response });
  });
  const loginDocument = req => req.isNavigationRequest() && new URL(req.url()).pathname === '/__moa/login';
  const countLogin = req => { if (loginDocument(req)) loginRequests++; };
  authTab.on('request', countLogin);
  await authTab.goto(base + '/settings#account', { waitUntil: 'commit' });
  await authTab.getByLabel('아이디').waitFor();
  const loginUrl = new URL(authTab.url());
  assert.equal(loginUrl.pathname, '/__moa/login');
  assert.equal(loginUrl.searchParams.get('next'), '/settings#account');
  assert.equal(loginRequests, 1, 'concurrent login-required errors navigate to a single login document');
  assert.equal(failures, 2);
  authTab.off('request', countLogin);
  await authTab.unroute(protectedSettings);
  assert.equal(await scenes(), 0);
  await waitForArt(backdrop);

  await authTab.goto(base + '/__moa/login');
  await login();
  assert.equal(await scenes(), 0);
  await saveScene();
  const freshGeneration = await generation();
  const staleRedirect = staleTab.waitForRequest(loginDocument);
  release401.resolve();
  await staleRedirect;
  assert.equal(await generation(), freshGeneration);
  assert.ok(await scenes(), 'a late 401 from an old tab preserves the new session’s artwork');
  await staleTab.close();

  // If scripts were disabled throughout the native logout/login, the next app load
  // receives the uncleared marker even when it never visited the scripted login form.
  await authTab.evaluate(() => {
    localStorage.setItem('moa.resumeScene:old', 'previous');
    document.cookie = 'moa_scene_reset=9769a57d-dd70-4601-96c7-13fbd53dadfe; Path=/';
  });
  await page.reload();
  await image.waitFor();
  assert.equal(await scenes(), 0);
  assert.equal(await authTab.evaluate(() => document.cookie.includes('moa_scene_reset=')), false);
  assert.equal(await authTab.evaluate(() => localStorage.getItem('moa.profile')), 'viewer');
  // Old servers reject extra POST fields. A playback response without the capability keeps plain progress working.
  supportsResumeScenes = false;
  await frame.click();
  await playerReady();
  await page.bringToFront();
  const legacyStart = await page.locator('.player-video').evaluate(v => v.currentTime);
  await page.waitForFunction(start => document.querySelector('.player-video').currentTime >= start + 1, legacyStart);
  const legacyExit = page.waitForResponse(r => isExitSave(r.request()));
  await back();
  const legacyResponse = await legacyExit;
  assert.ok(legacyResponse.ok());
  assert.ok(legacyResponse.request().postDataJSON().position >= 1);
  assert.equal(legacyResponse.request().postDataJSON().scene, undefined);
  assert.deepEqual(await page.evaluate(() => window.capturedPositions), []);
  assert.deepEqual(errors, []);
  console.log('Resume artwork verified for active Back, paused Back, integer resume artwork across a mid-second cut, exact fractional progress, a fresh second device, already-open tabs, refocus, a rejected scene URL, legacy progress writes, reload, account isolation, rewind and unseen next episode, disabling and re-enabling in another tab, pending and stale settings, progress with capture disabled, native and current-device logout, revocation failure/retry, other devices, remote revocation, reauthentication and delayed progress after logout.');
} finally {
  await browser.close();
  if (gateway.listening) await new Promise(resolve => gateway.close(resolve));
  auth.close();
  db.close();
  if (scratch) await rm(scratch, { recursive: true, force: true });
}
