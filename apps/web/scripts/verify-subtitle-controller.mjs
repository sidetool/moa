// Run: node --experimental-vm-modules apps/web/scripts/verify-subtitle-controller.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import { preferredResolutionIndex } from '../../../packages/shared/src/index.ts';
import { SourceTextModule, SyntheticModule, createContext } from 'node:vm';

const source = stripTypeScriptTypes(await readFile(new URL('../src/player/playback/engine.ts', import.meta.url), 'utf8'), { mode: 'transform' });
const fragments = stripTypeScriptTypes(await readFile(new URL('../src/player/playback/preview-fragments.ts', import.meta.url), 'utf8'), { mode: 'transform' });
const playlists = stripTypeScriptTypes(await readFile(new URL('../src/player/playback/preview-playlists.ts', import.meta.url), 'utf8'), { mode: 'transform' });
const turn = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const vtt = { format: 'vtt', label: 'VTT', url: '/test.vtt' };
const ass = { format: 'ass', label: 'ASS', url: '/test.ass' };
const cue = (startTime = 2, endTime = 4) => ({ startTime, endTime, line: 'auto' });

async function harness({ importGate, readyGate, constructorError, destroyError, swapGates, styles = [], events = [] } = {}) {
  const tracks = [], renderers = [], swaps = [], styleWrites = [], eventWrites = [];
  const video = {
    append(el) { tracks.push(el); },
    get textTracks() { return tracks.map(el => el.track); }
  };
  class Renderer {
    constructor(options) {
      if (constructorError) throw constructorError;
      this.timeOffset = options.timeOffset;
      this.ready = readyGate?.promise ?? Promise.resolve();
      this.destroyed = 0;
      this.renderer = {
        getStyles: async () => styles, setStyle: async (style, index) => styleWrites.push({ style, index }),
        getEvents: async () => events, setEvent: async (event, index) => eventWrites.push({ event, index }),
        setTrackByUrl: async url => { await swapGates?.[url]?.promise; swaps.push(url); }
      };
      this._demandRender = async()=>{};
      this.frames = [];
      this.manualRender = async frame => this.frames.push([frame.mediaTime, this.timeOffset]);
      renderers.push(this);
    }
    destroy() {
      this.destroyed++;
      // Like installed JASSUB, cleanup can reject when ready rejects.
      return destroyError ? Promise.reject(destroyError) : this.ready;
    }
  }
  const context = createContext({ performance, setTimeout, clearTimeout, document: {
    createElement() {
      const el = new EventTarget();
      el.LOADED = 2;
      el.readyState = 0;
      el.addEventListener('load', () => { el.readyState = el.LOADED; });
      el.track = { mode: 'disabled', cues: null };
      el.track.removeCue = cue => el.track.cues.splice(el.track.cues.indexOf(cue), 1);
      el.track.addCue = cue => el.track.cues.push(cue);
      el.remove = () => { const i = tracks.indexOf(el); if (i >= 0) tracks.splice(i, 1); el.removed = true; };
      return el;
    }
  } });
  const rendererModule = new SyntheticModule(['default'], function () { this.setExport('default', Renderer); }, { context });
  const fontModule = new SyntheticModule(['default'], function () { this.setExport('default', '/local-font.woff2'); }, { context });
  for (const module of [rendererModule, fontModule]) { await module.link(() => {}); await module.evaluate(); }
  const module = new SourceTextModule(source, {
    context,
    importModuleDynamically: async specifier => {
      if (specifier === 'jassub') {
        if (importGate) await importGate.promise;
        return rendererModule;
      }
      return fontModule;
    }
  });
  const shared = new SyntheticModule(['preferredResolutionIndex'], function () {
    this.setExport('preferredResolutionIndex', preferredResolutionIndex);
  }, { context });
  await module.link(specifier => {
    if (specifier === '@moa/shared') return shared;
    if (specifier === './preview-fragments') return new SourceTextModule(fragments, { context });
    if (specifier === './preview-playlists') return new SourceTextModule(playlists, { context });
    throw new Error('Unexpected static import: ' + specifier);
  });
  await module.evaluate();
  return { controller: new module.namespace.SubtitleController(video), video, tracks, renderers, swaps, styleWrites, eventWrites };
}

test('VTT restores native cue placement after controls lift or custom height is reset', async () => {
  const { controller, tracks } = await harness();
  controller.setLift(true);
  await controller.show(vtt);
  tracks[0].track.cues = [cue()];
  tracks[0].dispatchEvent(new Event('load'));
  assert.equal(tracks[0].track.cues[0].line, -3);
  controller.setLift(false);
  assert.equal(tracks[0].track.cues[0].line, 'auto');
  controller.setHeight(25);
  assert.equal(tracks[0].track.cues[0].line,-5);
  controller.setHeight(0);
  assert.equal(tracks[0].track.cues[0].line, 'auto');
  const positioned = { ...cue(), line: 20, snapToLines: false, lineAlign: 'center' };
  tracks[0].track.cues = [positioned];
  controller.setLift(true);
  assert.equal(positioned.line, 20);
  assert.equal(positioned.snapToLines, false);
  controller.setHeight(25);
  assert.ok(positioned.line < 0);
  controller.setHeight(0);
  assert.equal(positioned.line, 20);
});

test('only the current VTT element can report a failure, once per attempt', async () => {
  const { controller, tracks } = await harness();
  const failures = [];
  await controller.show(vtt, () => failures.push('superseded'));
  const old = tracks[0];
  await controller.show(vtt, () => failures.push('active'));
  old.dispatchEvent(new Event('error'));
  tracks[0].dispatchEvent(new Event('error'));
  tracks[0].dispatchEvent(new Event('error'));
  await controller.show(vtt, () => failures.push('disposed'));
  const disposed = tracks[0];
  controller.destroy();
  disposed.dispatchEvent(new Event('error'));
  assert.deepEqual(failures, ['active']);
});

test('ASS defaults preserve authored styles and background overrides restore inline tags exactly', async () => {
  const style = { FontSize: 32, BorderStyle: 1, Outline: 3, Shadow: 1, OutlineColour: 0xff, BackColour: 0xff, Alignment: 8, MarginV: 24 };
  const event = { Text: '{\\pos(60,40)\\bord0\\shad0\\3a&HFF&\\alpha&H80&}SIGN{\\rDefault\\3c&HFFFFFF&} subtitle', Start: 0, Duration: 3000 };
  const { controller, styleWrites, eventWrites } = await harness({ styles: [style], events: [event] });
  await controller.show(ass);
  await controller.setAppearance({ size: 'medium', background: 'original' });
  assert.equal(styleWrites.length, 0);
  assert.equal(eventWrites.length, 0);
  await controller.setAppearance({ size: 'medium', background: 'soft' });
  assert.equal(styleWrites.at(-1).style.BorderStyle, 4);
  assert.equal(styleWrites.at(-1).style.BackColour, 0x80);
  assert.equal(styleWrites.at(-1).style.Alignment, 8);
  assert.equal(eventWrites.at(-1).event.Text, '{\\pos(60,40)\\1a&H80&\\2a&H80&}SIGN{\\rDefault} subtitle');
  await controller.setAppearance({ size: 'large', background: 'solid' });
  assert.equal(styleWrites.at(-1).style.FontSize, 32 * 1.3);
  assert.equal(styleWrites.at(-1).style.BackColour, 0);
  await controller.setAppearance({ size: 'medium', background: 'original' });
  assert.equal(JSON.stringify(styleWrites.at(-1).style), JSON.stringify(style));
  assert.equal(eventWrites.at(-1).event.Text, event.Text);
  const writes = styleWrites.length;
  await controller.setAppearance({ size: 'medium', background: 'original' });
  assert.equal(styleWrites.length, writes);
});

test('ASS original toggle overrides custom styles and restores authored effects without losing preferences', async () => {
  const style = { FontSize: 32, BorderStyle: 1, Outline: 2, Shadow: 1, Alignment: 8 };
  const event = { Text: '{\\pos(60,40)\\bord0\\t(0,500,\\shad4)}Text' };
  const { controller, styleWrites, eventWrites } = await harness({ styles: [style], events: [event] });
  const custom = { size: 'large', background: 'solid', scale: 150, outline: 3, shadow: 2 };
  await controller.setAppearance({ ...custom, preserveAss: true });
  await controller.show(ass);
  assert.equal(styleWrites.length, 0);
  assert.equal(eventWrites.length, 0);
  await controller.setAppearance({ ...custom, preserveAss: false });
  assert.equal(styleWrites.at(-1).style.FontSize, 48);
  assert.notEqual(eventWrites.at(-1).event.Text, event.Text);
  await controller.setAppearance({ ...custom, preserveAss: true });
  assert.equal(JSON.stringify(styleWrites.at(-1).style), JSON.stringify(style));
  assert.equal(eventWrites.at(-1).event.Text, event.Text);
  await controller.setAppearance({ ...custom, preserveAss: false });
  assert.equal(styleWrites.at(-1).style.FontSize, 48);
  assert.equal(styleWrites.at(-1).style.BorderStyle, 4);
});

test('VTT positive/negative offsets are absolute, survive switches, and apply after load', async () => {
  const { controller, tracks } = await harness();
  controller.setOffset(1);
  await controller.show(vtt);
  const cues = [cue(), cue(5, 6)];
  tracks[0].track.cues = cues;
  tracks[0].dispatchEvent(new Event('load'));
  assert.deepEqual(cues.map(c => [c.startTime, c.endTime]), [[3, 5], [6, 7]]);
  controller.setOffset(1);
  controller.setOffset(-3);
  assert.deepEqual(cues.map(c => [c.startTime, c.endTime]), [[-1, 1], [2, 3]]);
  controller.setOffset(0);
  assert.deepEqual(cues.map(c => [c.startTime, c.endTime]), [[2, 4], [5, 6]]);
  await controller.show(vtt);
  tracks[0].track.cues = [cue()];
  tracks[0].dispatchEvent(new Event('load'));
  assert.equal(tracks[0].track.cues[0].startTime, 2);
  await controller.show(null);
  assert.equal(tracks.length, 0);
});

test('a saved VTT offset waits for all cues before applying to the first track', async () => {
  const { controller, tracks } = await harness();
  controller.setOffset(-1.5);
  await controller.show(vtt);
  const el = tracks[0];
  el.readyState = 1;
  el.track.cues = [];
  controller.setOffset(-1.5);
  el.track.cues.push(cue(10.135, 12));
  controller.setOffset(-1.5);
  el.track.cues.push(cue(13, 15));
  el.dispatchEvent(new Event('load'));
  assert.deepEqual(el.track.cues.map(c => [c.startTime, c.endTime]), [[8.635, 10.5], [11.5, 13.5]]);
  controller.setOffset(0);
  assert.deepEqual(el.track.cues.map(c => [c.startTime, c.endTime]), [[10.135, 12], [13, 15]]);
});

test('ASS shadow and outline controls preserve unrelated overrides and restore authored effects', async () => {
  const style = { FontSize: 32, BorderStyle: 1, Outline: 2, Shadow: 1, OutlineColour: 0xff, BackColour: 0xff };
  const event = { Text: '{\\pos(60,40)\\bord0\\shad0\\3c&HFFFFFF&\\4a&HFF&}Text' };
  const { controller, styleWrites, eventWrites } = await harness({ styles: [style], events: [event] });
  await controller.show(ass);
  await controller.setAppearance({ size: 'medium', background: 'original', shadow: 'strong' });
  assert.equal(styleWrites.at(-1).style.Shadow, 4);
  assert.equal(styleWrites.at(-1).style.Outline, 2);
  assert.equal(eventWrites.at(-1).event.Text, '{\\pos(60,40)\\bord0\\3c&HFFFFFF&}Text');
  await controller.setAppearance({ size: 'medium', background: 'original', shadow: 'none', outline: 'thick' });
  assert.equal(styleWrites.at(-1).style.Shadow, 0);
  assert.equal(styleWrites.at(-1).style.Outline, 3);
  assert.equal(eventWrites.at(-1).event.Text, '{\\pos(60,40)}Text');
  await controller.setAppearance({ size: 'medium', background: 'original' });
  assert.equal(JSON.stringify(styleWrites.at(-1).style), JSON.stringify(style));
  assert.equal(eventWrites.at(-1).event.Text, event.Text);
});

test('numeric subtitle appearance preserves zero overrides and restores authored styles', async () => {
  const original = { FontSize: 32, BorderStyle: 1, Outline: 3, Shadow: 2, OutlineColour: 0xff, BackColour: 0xff };
  const { controller, styleWrites } = await harness({ styles: [original] });
  await controller.show(ass);
  await controller.setAppearance({ size: 'medium', scale: 125, background: 'original', shadow: 2.5, outline: 1.2 });
  assert.equal(styleWrites.at(-1).style.FontSize, 40);
  assert.equal(styleWrites.at(-1).style.Shadow, 2.5);
  assert.equal(styleWrites.at(-1).style.Outline, 1.2);
  await controller.setAppearance({ size: 'medium', background: 'original', shadow: 0, outline: 0 });
  assert.equal(styleWrites.at(-1).style.Shadow, 0);
  assert.equal(styleWrites.at(-1).style.Outline, 0);
  await controller.setAppearance({ size: 'medium', background: 'soft', padding: 8 });
  assert.equal(styleWrites.at(-1).style.Shadow, 8);
  await controller.setAppearance({ size: 'medium', background: 'original' });
  assert.equal(JSON.stringify(styleWrites.at(-1).style), JSON.stringify(original));
});

for (const action of ['clear', 'destroy', 'off', 'vtt']) {
  test(`pending ASS import cannot reattach after ${action}`, async () => {
    const importGate = deferred();
    const { controller, tracks, renderers } = await harness({ importGate });
    const pending = controller.show(ass);
    if (action === 'off') await controller.show(null);
    else if (action === 'vtt') await controller.show(vtt);
    else controller[action]();
    importGate.resolve();
    await pending;
    assert.equal(renderers.length, 0);
    assert.equal(tracks.length, action === 'vtt' ? 1 : 0);
  });
}

test('ASS show waits for readiness and uses the latest offset during preparation', async () => {
  const readyGate = deferred();
  const { controller, renderers } = await harness({ readyGate });
  controller.setOffset(1);
  let settled = false;
  const pending = controller.show(ass).then(() => { settled = true; });
  await turn();
  assert.equal(renderers.length, 1);
  assert.equal(settled, false);
  assert.equal(renderers[0].timeOffset, -1);
  controller.setOffset(-0.5);
  assert.equal(renderers[0].timeOffset, 0.5);
  readyGate.resolve();
  await pending;
  controller.destroy();
  assert.equal(renderers[0].destroyed, 1);
});

test('ASS preparation failure rejects show and cleans up without an unhandled destroy rejection', async () => {
  const readyGate = deferred(), failure = new Error('renderer failed');
  const { controller, renderers } = await harness({ readyGate });
  const pending = controller.show(ass);
  const rejected = assert.rejects(pending, error => error === failure);
  await turn();
  readyGate.reject(failure);
  await rejected;
  await turn();
  assert.equal(renderers[0].destroyed, 1);
  controller.clear();
  assert.equal(renderers[0].destroyed, 1);
});

test('a stale ASS readiness failure cannot remove the replacement VTT track', async () => {
  const readyGate = deferred();
  const { controller, tracks, renderers } = await harness({ readyGate });
  const pending = controller.show(ass);
  await turn();
  await controller.show(vtt);
  readyGate.reject(new Error('old renderer failed'));
  await pending;
  await turn();
  assert.equal(tracks.length, 1);
  assert.equal(renderers[0].destroyed, 1);
});

test('only the last of rapid ASS requests is constructed', async () => {
  const importGate = deferred();
  const { controller, renderers } = await harness({ importGate });
  const first = controller.show(ass), second = controller.show(ass);
  importGate.resolve();
  await Promise.all([first, second]);
  assert.equal(renderers.length, 1);
  controller.destroy();
});

test('active import/constructor failures reject; stale import failures are ignored', async () => {
  const failure = new Error('import failed'), importGate = deferred();
  const active = await harness({ importGate });
  const pending = active.controller.show(ass);
  const rejected = assert.rejects(pending, error => error === failure);
  importGate.reject(failure);
  await rejected;
  const staleGate = deferred(), stale = await harness({ importGate: staleGate });
  const stalePending = stale.controller.show(ass);
  await stale.controller.show(vtt);
  staleGate.reject(failure);
  await stalePending;
  assert.equal(stale.tracks.length, 1);
  const broken = await harness({ constructorError: failure });
  await assert.rejects(broken.controller.show(ass), error => error === failure);
});

test('failed ASS teardown cannot interfere with the new track', async () => {
  const { controller, tracks, renderers } = await harness({ destroyError: new Error('destroy failed') });
  await controller.show(ass);
  await controller.show(vtt);
  await turn();
  assert.equal(tracks.length, 1);
  assert.equal(renderers[0].destroyed, 1);
});

/* Live AI translation revisions arrive while older ones may still be loading. */
const revision = n => ({ format: 'vtt', label: 'AI', url: `/translation.vtt?revision=${n}` });
const loadTrack = (tracks, url, cues = [cue()]) => {
  const el = tracks.find(item => item.src === url);
  el.track.cues = cues;
  el.dispatchEvent(new Event('load'));
};

for (const order of ['newer first', 'older first']) {
  test(`overlapping VTT revisions keep only the newest (${order} load)`, async () => {
    const { controller, tracks } = await harness();
    await controller.show(revision(1));
    loadTrack(tracks, revision(1).url);
    const a = controller.replace(revision(2)), b = controller.replace(revision(3));
    if (order === 'newer first') { loadTrack(tracks, revision(3).url); await b; loadTrack(tracks, revision(2).url); await a; }
    else { loadTrack(tracks, revision(2).url); await a; loadTrack(tracks, revision(3).url); await b; }
    assert.deepEqual(tracks.map(el => el.src), [revision(3).url], 'only the newest revision stays attached');
    assert.equal(tracks[0].track.mode, 'showing');
  });
}

test('a VTT revision still loading cannot attach after the subtitle changes', async () => {
  const { controller, tracks } = await harness();
  await controller.show(revision(1));
  loadTrack(tracks, revision(1).url);
  const pending = controller.replace(revision(2));
  const loading = tracks.find(el => el.src === revision(2).url);
  await controller.show(vtt);
  loading.track.cues = [cue()];
  loading.dispatchEvent(new Event('load'));
  await pending;
  assert.deepEqual(tracks.map(el => el.src), [vtt.url]);
});

test('VTT revision swap keeps the shown cues until the new ones load and keeps the offset', async () => {
  const { controller, tracks } = await harness();
  controller.setOffset(1);
  await controller.show(revision(1));
  loadTrack(tracks, revision(1).url);
  const pending = controller.replace(revision(2));
  assert.equal(tracks.find(el => el.src === revision(1).url).track.mode, 'showing', 'old revision stays visible while loading');
  const cues = [cue()];
  loadTrack(tracks, revision(2).url, cues);
  await pending;
  assert.deepEqual(cues.map(c => [c.startTime, c.endTime]), [[3, 5]]);
});

test('overlapping ASS revisions are applied in request order, newest last', async () => {
  const gates = { '/a?revision=2': deferred(), '/a?revision=3': deferred() };
  const { controller, swaps } = await harness({ swapGates: gates });
  await controller.show({ format: 'ass', label: 'AI', url: '/a?revision=1' });
  const older = controller.replace({ format: 'ass', label: 'AI', url: '/a?revision=2' });
  await turn();
  const newer = controller.replace({ format: 'ass', label: 'AI', url: '/a?revision=3' });
  gates['/a?revision=3'].resolve();
  await turn();
  assert.deepEqual(swaps, [], 'the newer swap waits for the older one');
  gates['/a?revision=2'].resolve();
  await Promise.all([older, newer]);
  assert.deepEqual(swaps, ['/a?revision=2', '/a?revision=3']);
});

test('queued stale ASS revisions are skipped', async () => {
  const gates = { '/a?revision=2': deferred() };
  const { controller, swaps } = await harness({ swapGates: gates });
  await controller.show({ format: 'ass', label: 'AI', url: '/a?revision=1' });
  const first = controller.replace({ format: 'ass', label: 'AI', url: '/a?revision=2' });
  await turn();
  const skipped = controller.replace({ format: 'ass', label: 'AI', url: '/a?revision=3' });
  const last = controller.replace({ format: 'ass', label: 'AI', url: '/a?revision=4' });
  gates['/a?revision=2'].resolve();
  await Promise.all([first, skipped, last]);
  assert.deepEqual(swaps, ['/a?revision=2', '/a?revision=4']);
});

test('a corrected ASS track finishing while paused paints that frame and repaints for manual offsets', async () => {
  const readyGate = deferred();
  const { controller, video, renderers } = await harness({ readyGate });
  Object.assign(video, { paused: true, currentTime: 17.25, videoWidth: 640, videoHeight: 360 });
  const pending = controller.show(ass);
  await turn();
  readyGate.resolve();
  await pending;
  controller.setOffset(1.5);
  controller.setOffset(-.5);
  assert.deepEqual(renderers[0].frames, [[17.25, -0], [17.25, -1.5], [17.25, .5]]);
});
