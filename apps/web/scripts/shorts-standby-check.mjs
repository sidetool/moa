// Runs inside verify-shorts-native's routed browser. The timing starts at a trusted touchend
// and ends at the expected display time of the first advancing video frame.
import assert from 'node:assert/strict';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const nextVideo = '.shorts-slide:nth-child(2) video';
const readyPreview = 'video[data-standby].is-on';

async function swipe(page, context, standby) {
  await page.evaluate(() => {
    const second = document.querySelector('.shorts-slide:nth-child(2)');
    const feed = document.querySelector('.shorts');
    const sample = window.__sample = {};
    const observeScroll = () => {
      const preview = second.querySelector('video[data-standby]');
      if (!preview || !preview.paused) return;
      const rect = preview.getBoundingClientRect(), viewport = feed.getBoundingClientRect();
      const top = Math.max(viewport.top, rect.top), bottom = Math.min(viewport.bottom, rect.bottom);
      if (bottom - top > 20 && document.elementFromPoint(rect.left + rect.width / 2, (top + bottom) / 2) === preview) {
        sample.previewVisible = true;
        feed.removeEventListener('scroll', observeScroll);
      }
    };
    feed.addEventListener('scroll', observeScroll, { passive: true });
    feed.addEventListener('touchend', e => { sample.release = e.timeStamp; }, { once: true });
    feed.addEventListener('scrollend', e => { sample.settle = e.timeStamp; }, { once: true });
    const record = video => {
      const firstTime = video.currentTime;
      const frame = (_, meta) => {
        if (sample.release && meta.mediaTime > firstTime && !video.paused) sample.motion = meta.expectedDisplayTime;
        else video.requestVideoFrameCallback(frame);
      };
      video.requestVideoFrameCallback(frame);
    };
    const video = second.querySelector('video');
    if (video) {
      window.__original = video;
      const play = video.play.bind(video);
      video.play = () => { sample.play = performance.now(); return play(); };
      record(video);
    }
    else {
      const observer = new MutationObserver(() => {
        const active = second.querySelector('video');
        if (active) { record(active); observer.disconnect(); }
      });
      observer.observe(second, { subtree: true, childList: true });
    }
  });
  const cdp = await context.newCDPSession(page);
  const touch = (type, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: y ? [{ x: 130, y }] : [] });
  try {
    await touch('touchStart', 660);
    for (let y = 625; y >= 135; y -= 35) { await touch('touchMove', y); await pause(14); }
    await touch('touchEnd');
    await page.waitForFunction(() => window.__sample.motion && window.__sample.settle, undefined, { timeout: 8000 });
    return await page.evaluate(checkIdentity => {
      const { motion, release, settle } = window.__sample;
      if (checkIdentity && document.querySelector('.is-active video') !== window.__original) throw Error('standby element replaced');
      if (checkIdentity && !window.__sample.previewVisible) throw Error('paused frame never exposed during swipe');
      return { releaseToMotion: Math.round(motion - release), settleToMotion: Math.round(motion - settle),
        ...(checkIdentity && { settleToPlay: Math.round(window.__sample.play - settle) }) };
    }, standby);
  } finally { await cdp.detach(); }
}

export async function verifyStandby({ base, open, until, reset, fragmented, fixtureType }) {
  const offset = fragmented.indexOf(Buffer.from('moof')) - 4;
  assert.ok(offset > 0, 'fragmented AVC MP4 has an initialization section');
  for (const mode of ['progressive', 'progressive', 'progressive', 'hls', 'hls', 'hls', 'saveData', 'saveData', 'saveData', 'error', 'promotionError', 'autoplay', 'pressure', 'reverse', 'hidden', 'tv', 'profile']) {
    const log = reset();
    const { page, context } = await open(390, 844);
    try {
      await page.addInitScript(saveData => {
        Object.defineProperty(navigator, 'hardwareConcurrency', { value: 8 });
        Object.defineProperty(navigator, 'deviceMemory', { value: 8 });
        Object.defineProperty(navigator.connection, 'saveData', { value: saveData });
        window.__standbyPlays = 0;
        document.addEventListener('play', e => { if (e.target.matches('video[data-standby]')) window.__standbyPlays++; }, true);
      }, mode === 'saveData');
      if (mode === 'pressure') await page.emulateMedia({ reducedMotion: 'reduce' });
      const requests = [];
      if (mode === 'hls') {
        await page.route('**/shorts/tv%3A2/native', async r => {
          log.prepare.push('tv:2'); await pause(300);
          await r.fulfill({ json: { sessionId: 's2', url: '/api/playback/s2/master.m3u8', mime: 'application/vnd.apple.mpegurl' } });
        });
        await page.route('**/api/playback/s2/*', async r => {
          const file = new URL(r.request().url()).pathname.split('/').pop();
          requests.push(file); await pause(120);
          const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=200000,CODECS="avc1.42E01E"\nlevel.m3u8\n';
          const level = '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:7\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:7,\nmedia.m4s\n#EXT-X-DISCONTINUITY\n#EXTINF:7,\nfollowing.m4s\n#EXT-X-ENDLIST\n';
          const body = { 'master.m3u8': master, 'level.m3u8': level, 'init.mp4': fragmented.subarray(0, offset), 'media.m4s': fragmented.subarray(offset), 'following.m4s': fragmented.subarray(offset) }[file];
          await r.fulfill({ body, contentType: file.endsWith('m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4' });
        });
      }
      if (mode === 'error') await page.route('**/api/playback/s2/**', r => r.fulfill({ body: 'broken media', contentType: 'video/mp4' }), { times: 1 });
      await page.goto(base + 'shorts');
      await until(() => log.warm.includes('s2'), 'next ticket prepared');
      if (mode === 'error') {
        await until(() => log.closed.includes('s2'), 'failed preview lease released');
        assert.deepEqual(log.failures, []);
        await page.keyboard.press('j');
        await page.waitForFunction(() => document.querySelector('.shorts-slide:nth-child(2).is-active video')?.currentTime > .1);
        assert.equal(log.prepare.filter(k => k === 'tv:2').length, 2, 'fresh foreground attempt');
        continue;
      }
      assert.equal(log.nextCaptions, 0, 'next captions stay idle until promotion');
      if (mode === 'saveData') {
        assert.equal(await page.locator('video[data-standby]').count(), 0);
      } else {
        await page.locator(readyPreview).waitFor({ state: 'attached', timeout: 9000 });
        assert.deepEqual(await page.locator(nextVideo).evaluate(v => [v.paused, v.muted, v.currentTime, getComputedStyle(v).opacity]), [true, true, 0, '1']);
        assert.equal(await page.locator('video').count(), 2);
        assert.equal(await page.locator('.shorts-slide:nth-child(2) :is(.shorts-seek,.shorts-captions)').count(), 0);
        assert.ok(!log.seen.includes('tv:2') && !log.skips.includes('tv:2'));
      }
      if (mode === 'promotionError' || mode === 'autoplay') {
        if (mode === 'autoplay' && await page.locator('.is-active video').evaluate(v => v.muted)) {
          await page.locator('.is-active').getByRole('button', { name: '소리 켜기' }).click();
          assert.equal(await page.locator(nextVideo).evaluate(v => v.muted), true);
        }
        await page.locator(nextVideo).evaluate((v, mode) => {
          const play = v.play.bind(v);
          window.__attempts = [];
          v.play = () => {
            window.__attempts.push(v.muted);
            if (window.__attempts.length === 1) {
              if (mode === 'autoplay') return Promise.reject(new DOMException('gesture required', 'NotAllowedError'));
              return Promise.reject(new DOMException('decoder failed', 'NotSupportedError'));
            }
            return play();
          };
        }, mode);
        await page.keyboard.press('j');
        await page.waitForFunction(() => document.querySelector('.shorts-slide:nth-child(2).is-active video')?.currentTime > .1);
        if (mode === 'promotionError') {
          assert.equal(log.prepare.filter(k => k === 'tv:2').length, 2);
          assert.ok(log.closed.includes('s2'));
          assert.deepEqual(log.failures, []);
        } else {
          assert.deepEqual(await page.evaluate(() => window.__attempts), [false, true]);
          assert.equal(log.prepare.filter(k => k === 'tv:2').length, 1);
        }
        continue;
      }
      if (['pressure', 'hidden', 'reverse', 'tv', 'profile'].includes(mode)) {
        let leaseProfile;
        page.on('request', req => {
          if (req.method() === 'DELETE' && new URL(req.url()).pathname === '/api/shorts/native/s2') leaseProfile = req.headers()['x-moa-profile'];
        });
        await page.evaluate(reason => {
          if (reason === 'profile') {
            localStorage.setItem('moa.profile', 'other');
            window.dispatchEvent(new Event('moa:profile-required'));
          }
          if (reason === 'pressure') window.dispatchEvent(new Event('memorypressure'));
          if (reason === 'hidden') window.dispatchEvent(new Event('pagehide'));
          if (reason === 'tv') document.documentElement.setAttribute('data-tv', '');
          if (reason === 'reverse') {
            const feed = document.querySelector('.shorts');
            feed.style.scrollSnapType = 'none';
            feed.scrollTop = 130;
            feed.dispatchEvent(new Event('scroll'));
            feed.scrollTop = 40;
            feed.dispatchEvent(new Event('scroll'));
          }
        }, mode);
        await until(() => log.closed.includes('s2'), mode + ' releases preview');
        if (mode === 'profile') assert.equal(leaseProfile, 'test');
        assert.equal(await page.locator('video[data-standby]').count(), 0);
        continue;
      }
      const originalSrc = await page.locator(nextVideo).count() ? await page.locator(nextVideo).evaluate(v => v.currentSrc) : '';
      if (mode === 'hls') assert.ok(!requests.includes('following.m4s'), 'standby stops after its first segment');
      const times = await swipe(page, context, mode !== 'saveData');
      console.log('standby timing (ms)', mode === 'progressive' ? fixtureType : mode, times);
      assert.equal(log.prepare.filter(k => k === 'tv:2').length, 1);
      assert.ok(!log.closed.includes('s2'));
      if (mode !== 'hls') await until(() => log.nextCaptions > 0, 'promoted captions loaded');
      if (mode === 'hls') {
        await until(() => requests.includes('following.m4s'), 'same HLS resumes loading');
        assert.ok(originalSrc.startsWith('blob:'));
        assert.equal(await page.locator(nextVideo).evaluate(v => v.currentSrc), originalSrc);
        assert.equal(requests.filter(file => file === 'master.m3u8').length, 1);
      }
      assert.equal(await page.evaluate(() => window.__standbyPlays), 0);
    } finally { await context.close(); }
  }
}
