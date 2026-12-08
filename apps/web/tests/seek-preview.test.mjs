import assert from 'node:assert/strict';
import test from 'node:test';
import { gestureDecoder, movingPosition } from '../src/player/playback/seek-preview-decoder.ts';
import { SeekFrames } from '../src/player/playback/seek-frames.ts';

function gesture(t, mime = 'video/mp4') {
  const url = mime === 'video/mp4' ? '/media' : '/stream.m3u8';
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const view = { setTimeout, clearTimeout, requestAnimationFrame: cb => setTimeout(cb, 16), cancelAnimationFrame: clearTimeout };
  const seeks = [], shown = [], encodes = [];
  class Video extends EventTarget {
    ownerDocument = { defaultView: view };
    duration = 100;
    videoWidth = 160;
    videoHeight = 90;
    readyState = 2;
    canPlayType() { return 'probably'; }
    get currentTime() { return this.time; }
    set currentTime(time) { this.time = time; this.seeking = true; seeks.push(time); }
    requestVideoFrameCallback(cb) { this.frame = cb; return 1; }
    cancelVideoFrameCallback() { this.frame = undefined; }
    land(mediaTime) {
      this.seeking = false;
      this.dispatchEvent(new Event('seeked'));
      this.frame?.(0, { mediaTime });
    }
    removeAttribute() { this.src = ''; }
    load() {}
  }
  const video = new Video();
  const canvas = { getContext: () => ({ drawImage() {} }), toBlob: cb => encodes.push(cb) };
  const cache = new SeekFrames();
  const decoder = gestureDecoder(video, canvas, { mime, url }, cache,
    frame => shown.push(frame), at => assert.fail('unexpected seek failure at ' + at));
  t.after(() => decoder.dispose());
  return { video, decoder, seeks, shown, encodes, cache };
}

test('moving goals in one fragment or short grid interval share a representative', () => {
  assert.equal(movingPosition(12.1), movingPosition(15.9));
  const frag = { start: 10.5, end: 16.5 };
  assert.equal(movingPosition(10.501, frag), movingPosition(16.49, frag));
  assert.equal(movingPosition(11, { start: 10.5, end: 45 }), 10.5);
});

test('an HLS gesture starts while moving, drops distant landings and only seeks the latest pending goal', t => {
  const { video, decoder, seeks, shown, encodes, cache } = gesture(t, 'application/vnd.apple.mpegurl');
  decoder.update(32, false);
  t.mock.timers.tick(16);
  decoder.update(41, false);
  t.mock.timers.tick(16);
  assert.equal(video.src, '/stream.m3u8');
  video.dispatchEvent(new Event('loadedmetadata'));
  decoder.update(53, false);
  decoder.update(47.75, false);
  // The seek target (41) is nearby, but the actual presentation (39.5) is too old.
  video.land(39.5);
  assert.deepEqual(shown, []);
  t.mock.timers.tick(32);
  assert.deepEqual(seeks, [41, 47.75]);
  decoder.update(51.25, false);
  video.land(43.5);
  assert.deepEqual(shown.at(-1), { position: 43.5, exactAt: undefined, surface: 'canvas' });
  assert.equal(encodes.length, 0, 'present the pixels before JPEG starts');
  t.mock.timers.tick(16);
  assert.equal(encodes.length, 1);
  decoder.update(51.25, true);
  t.mock.timers.tick(32);
  assert.deepEqual(seeks, [41, 47.75, 51.25], 'JPEG completion must not block an exact seek');
  video.seeking = false;
  video.frame(0, { mediaTime: 51.2 });
  assert.equal(shown.at(-1).exactAt, undefined, 'presentation alone does not confirm an unfinished seek');
  video.dispatchEvent(new Event('seeked'));
  assert.deepEqual(shown.at(-1), { position: 51.2, exactAt: 51.25, surface: 'canvas' });
  t.mock.timers.tick(32);
  assert.equal(encodes.length, 1, 'only one encoder runs at a time');
  decoder.dispose();
  encodes[0](new Blob(['ignored'], { type: 'image/jpeg' }));
  assert.equal(cache.nearest(43.5), undefined);
  assert.equal(video.src, '');
});

test('MP4 movement opens no source and a rest seeks directly to the exact fractional target', t => {
  const { video, decoder, seeks, shown } = gesture(t);
  for (let at = 30; at < 55; at++) {
    decoder.update(at, false);
    t.mock.timers.tick(40);
  }
  assert.equal(video.src, undefined);
  decoder.update(55.53, true);
  t.mock.timers.tick(1);
  assert.equal(video.src, '/media');
  video.dispatchEvent(new Event('loadedmetadata'));
  video.seeking = false;
  video.dispatchEvent(new Event('seeked'));
  assert.deepEqual(shown, [{ position: 55.53, exactAt: 55.53, surface: 'canvas' }]);
  decoder.update(90, false);
  t.mock.timers.tick(180);
  assert.deepEqual(seeks, [55.53]);
});

test('MP4 skips an abandoned range seek when metadata arrives during movement', t => {
  const { video, decoder, seeks } = gesture(t);
  decoder.update(55.53, true);
  t.mock.timers.tick(1);
  decoder.update(75, false);
  video.dispatchEvent(new Event('loadedmetadata'));
  t.mock.timers.tick(180);
  assert.deepEqual(seeks, []);
  decoder.update(55.53, true);
  t.mock.timers.tick(1);
  assert.deepEqual(seeks, [55.53], 'returning to the abandoned target reuses the attached file');
});

test('leaving before work starts never attaches media', t => {
  const { video, decoder } = gesture(t, 'application/vnd.apple.mpegurl');
  decoder.update(8, false);
  decoder.dispose();
  t.mock.timers.tick(180);
  assert.equal(video.src, undefined);
});

test('exact lookup uses the verified seek and nearby lookup uses the presentation time', () => {
  const cache = new SeekFrames();
  cache.add({ position: 31.95, image: 'still' }, true, 32);
  assert.equal(cache.nearest(32, 0, true)?.image, 'still');
  assert.equal(cache.nearest(31.95, 0, true), undefined);
  assert.equal(cache.nearest(40), undefined);
});

test('a slow video I-frame track yields its decoder before the settled seek attaches', async t => {
  const { video, decoder } = gesture(t, 'application/vnd.apple.mpegurl');
  const attached = new Set(), counts = [];
  function attach(element) { attached.add(element); counts.push(attached.size); }
  Object.defineProperty(video, 'src', { set(value) { if (value) attach(video); else attached.delete(video); } });
  globalThis.window = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
  globalThis.location = new URL('https://player.invalid/');
  globalThis.document = { cookie: '', querySelector: () => null, createElement: () => ({}) };
  t.after(() => { delete globalThis.window; delete globalThis.location; delete globalThis.document; });
  const { sourceTrack } = await import('../src/player/playback/preview-source-track.ts');
  const { recordPreviewMaster } = await import('../src/player/playback/preview-playlists.ts');
  const url = new URL('/api/playback/slow/remote/master', location).href;
  class Loader {
    load(ctx, config, cb) { cb.onSuccess({ data: '#EXTM3U', url }, {}, ctx); }
  }
  class Main {
    static Events = {};
    url = url;
    config = { loader: Loader };
    latestLevelDetails = { fragments: [{}] };
    iframeVariants = [{ url: url.replace('master', 'iframes'), videoCodec: 'avc1' }];
    createIFramePlayer() {
      let media;
      return {
        once() {}, on() {}, // Deliberately never signal MEDIA_ATTACHED or deliver a frame.
        attachMedia(el) { media = el; attach(el); },
        destroy() { attached.delete(media); }
      };
    }
  }
  const manifest = recordPreviewMaster('slow', Loader);
  manifest.bind(new Main());
  new manifest.pLoader().load({ type: 'manifest', url }, {}, { onSuccess() {} });
  t.after(manifest.release);
  const track = sourceTrack('slow', {}, () => assert.fail('unexpected frame'), decoder.borrowVideo);
  track.update(12);
  decoder.update(12, false);
  t.mock.timers.tick(32);
  assert.equal(attached.size, 1);
  assert.ok(!attached.has(video));
  decoder.update(12, true);
  t.mock.timers.tick(32);
  assert.ok(attached.has(video));
  assert.deepEqual(counts, [1, 1]);
  // Late discovery after the precise pipeline has started cannot take the decoder back.
  assert.equal(sourceTrack('slow', {}, () => {}, decoder.borrowVideo), undefined);
  track.dispose(); decoder.dispose();
  assert.equal(attached.size, 0);
});
